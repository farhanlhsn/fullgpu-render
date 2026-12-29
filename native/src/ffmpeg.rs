//! ffmpeg como E/S de vídeo por hardware: NVDEC (+ scale_cuda) para leer y NVENC para escribir.
//! Los fotogramas cruzan por tuberías en NV12 crudo; la composición la hace wgpu.

use crate::picture;
use std::io::{Read, Write};
use std::process::{Child, ChildStdin, ChildStdout, Command, ExitStatus, Stdio};
use std::time::Duration;

use crate::feed::{Aborted, Cancel};
use crate::layout::rational;

pub fn nv12_size(w: u32, h: u32) -> usize {
    (w * h * 3 / 2) as usize
}

/// wgpu exige que cada fila copiada a un buffer ocupe un múltiplo de 256 bytes.
pub fn padded_row(bytes: u32) -> u32 {
    bytes.div_ceil(256) * 256
}

/// Quita el relleno de fila de una lectura de GPU y lo añade a `dst`.
pub fn strip_rows(src: &[u8], row: usize, padded: usize, rows: usize, dst: &mut Vec<u8>) {
    for r in 0..rows {
        dst.extend_from_slice(&src[r * padded..r * padded + row]);
    }
}

/// Filtro que muestrea una fuente a `fps`; con `step`, a `fps * step`, y se queda uno de cada `step` fotogramas.
pub fn sampling(fps: f64, step: usize) -> String {
    let (n, d) = rational(fps * step as f64);
    if step > 1 { format!("fps={n}/{d},framestep={step}") } else { format!("fps={n}/{d}") }
}

/// Filtro que deja la fuente en `w` x `h`, en la GPU. Con `halve`, partiéndola por la mitad ese número de veces, cada píxel la media de
/// cuatro, como los mipmaps de una imagen: de golpe, por debajo de la mitad se saltaría píxeles.
pub fn scaling(w: u32, h: u32, halve: u32) -> String {
    if halve == 0 {
        return format!("scale_cuda=w={w}:h={h}:interp_algo=bicubic:format=nv12");
    }
    let half = "scale_cuda=w=ceil(iw/4)*2:h=ceil(ih/4)*2:interp_algo=bilinear,".repeat(halve as usize - 1);
    format!("{half}scale_cuda=w={w}:h={h}:interp_algo=bilinear:format=nv12")
}

/// Decodifica un plano: `frames` fotogramas a `fps` (el filtro de `sampling`) desde `start` a velocidad `rate` (setpts + fps),
/// escalado en la GPU (`scale`, el de `scaling`) y bajado a NV12 crudo por stdout.
pub fn decode_args(path: &str, start: f64, src_dur: f64, rate: f64, fps: &str, frames: usize, scale: &str) -> Vec<String> {
    let vf = format!("setpts=(PTS-STARTPTS)/{rate},{fps},{scale},hwdownload,format=nv12");
    [
        "-v", "error", "-hwaccel", "cuda", "-hwaccel_output_format", "cuda",
        "-ss", &start.to_string(), "-t", &src_dur.to_string(), "-i", path,
        "-vf", &vf, "-frames:v", &frames.to_string(), "-f", "rawvideo", "-",
    ]
    .iter()
    .map(|s| s.to_string())
    .collect()
}

/// Un solo fotograma, sin arrancar CUDA (por CPU tarda la cuarta parte): para buscar en un vídeo arrastrando el cursor.
pub fn quick_args(path: &str, start: f64, w: u32, h: u32, halve: u32) -> Vec<String> {
    let how = if halve > 0 { "area" } else { "bicubic" };
    strings(&["-v", "error", "-ss", &start.to_string(), "-i", path, "-an", "-vf", &format!("scale={w}:{h}:flags={how},format=nv12"), "-frames:v", "1", "-f", "rawvideo", "-"])
}

pub fn strings(v: &[&str]) -> Vec<String> {
    v.iter().map(|s| s.to_string()).collect()
}

/// Espera a que acabe un proceso; si entretanto se cancela el render, lo mata.
fn wait(child: &mut Child, cancel: &Cancel) -> anyhow::Result<ExitStatus> {
    loop {
        if let Some(status) = child.try_wait()? {
            return Ok(status);
        }
        if cancel.is_set() {
            let _ = child.kill();
            child.wait()?;
            return Err(Aborted.into());
        }
        std::thread::sleep(Duration::from_millis(5));
    }
}

/// Ejecuta ffmpeg hasta el final y falla si no termina bien.
pub fn run(args: &[String], cancel: &Cancel) -> anyhow::Result<()> {
    let status = wait(&mut Command::new("ffmpeg").args(args).stdin(Stdio::null()).spawn()?, cancel)?;
    anyhow::ensure!(status.success(), "ffmpeg terminó con {status}");
    Ok(())
}

/// Carga una imagen (PNG, JPEG, WebP...) con ffmpeg como RGBA premultiplicado, derecha y con sus versiones reducidas detrás
/// (ver picture.rs).
pub fn load_image(path: &str) -> anyhow::Result<crate::text::TextImage> {
    let probe = Command::new("ffprobe")
        .args(["-v", "error", "-select_streams", "v:0", "-show_entries", "stream=width,height", "-of", "csv=p=0:s=x", path])
        .output()?;
    let dims = String::from_utf8_lossy(&probe.stdout);
    let (w, h) = dims.trim().split_once('x').ok_or_else(|| anyhow::anyhow!("could not read the size of {path}"))?;
    let (w, h): (u32, u32) = (w.parse()?, h.parse()?);
    // Girarla según su EXIF es cosa nuestra: no todos los ffmpeg lo hacen, y ffprobe da el tamaño sin girar.
    let turn = std::fs::read(path).map_or(1, |bytes| picture::orientation(&bytes));
    let out = Command::new("ffmpeg").args(["-v", "error", "-noautorotate", "-i", path, "-frames:v", "1", "-f", "rawvideo", "-pix_fmt", "rgba", "-"]).output()?;
    anyhow::ensure!(out.status.success() && out.stdout.len() == (w * h * 4) as usize, "ffmpeg could not decode {path}");
    let mut rgba = out.stdout;
    for p in rgba.chunks_mut(4) {
        let a = p[3] as u32;
        for c in &mut p[..3] {
            *c = ((*c as u32 * a + 127) / 255) as u8;
        }
    }
    Ok(picture::with_levels(picture::upright(crate::text::TextImage { w, h, rgba, bleed: [0, 0] }, turn)))
}

/// true si la fuente es de rango completo (color_range=pc, p. ej. yuvj420p).
pub fn probe_full_range(path: &str) -> anyhow::Result<bool> {
    let out = Command::new("ffprobe")
        .args(["-v", "error", "-select_streams", "v:0", "-show_entries", "stream=color_range,pix_fmt", "-of", "csv=p=0", path])
        .output()?;
    anyhow::ensure!(out.status.success(), "ffprobe falló con {path}");
    let s = String::from_utf8_lossy(&out.stdout);
    Ok(s.contains("pc") || s.contains("yuvj"))
}

/// Segundos que dura un archivo.
pub fn probe_duration(path: &str) -> anyhow::Result<f64> {
    let out = Command::new("ffprobe").args(["-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", path]).output()?;
    String::from_utf8_lossy(&out.stdout).trim().parse().map_err(|_| anyhow::anyhow!("could not read the duration of {path}"))
}

pub struct Decoder {
    child: Child,
    out: ChildStdout,
    frame_bytes: usize,
}

impl Decoder {
    pub fn spawn(args: &[String], w: u32, h: u32) -> anyhow::Result<Self> {
        let mut child = Command::new("ffmpeg").args(args).stdout(Stdio::piped()).spawn()?;
        let out = child.stdout.take().unwrap();
        Ok(Self { child, out, frame_bytes: nv12_size(w, h) })
    }

    /// Siguiente fotograma NV12, o None al final del archivo.
    pub fn next_frame(&mut self) -> anyhow::Result<Option<Vec<u8>>> {
        let mut buf = vec![0u8; self.frame_bytes];
        let mut got = 0;
        while got < buf.len() {
            let n = self.out.read(&mut buf[got..])?;
            if n == 0 {
                return Ok(None);
            }
            got += n;
        }
        Ok(Some(buf))
    }
}

impl Drop for Decoder {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait(); // en un proceso que dura (serve.rs) se acumularían los terminados
    }
}

/// Un ffmpeg que codifica lo que se le escribe. Si se suelta sin `finish`, se mata.
pub struct Encoder {
    child: Child,
    stdin: Option<ChildStdin>,
}

impl Encoder {
    pub fn spawn(args: &[String]) -> anyhow::Result<Self> {
        let mut child = Command::new("ffmpeg").args(args).stdin(Stdio::piped()).stdout(Stdio::null()).spawn()?;
        let stdin = child.stdin.take();
        Ok(Self { child, stdin })
    }

    pub fn write(&mut self, bytes: &[u8]) -> anyhow::Result<()> {
        Ok(self.stdin.as_mut().unwrap().write_all(bytes)?)
    }

    pub fn finish(mut self, cancel: &Cancel) -> anyhow::Result<()> {
        drop(self.stdin.take());
        let status = wait(&mut self.child, cancel)?;
        anyhow::ensure!(status.success(), "ffmpeg terminó de codificar con {status}");
        Ok(())
    }
}

impl Drop for Encoder {
    fn drop(&mut self) {
        let _ = self.child.kill(); // no hace nada si ya ha terminado
        let _ = self.child.wait();
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    #[ignore = "necesita ffprobe y media/ (tools/make-sample-media.sh)"]
    fn detecta_el_rango_de_color_de_las_entradas() {
        let media = concat!(env!("CARGO_MANIFEST_DIR"), "/../media/");
        assert!(probe_full_range(&format!("{media}tablet.mp4")).unwrap(), "tablet es yuvj420p (pc)");
        assert!(!probe_full_range(&format!("{media}phone.mp4")).unwrap(), "phone es tv");
    }

    #[test]
    fn tamanos_nv12_y_relleno_de_fila() {
        assert_eq!(nv12_size(1920, 1080), 3_110_400);
        assert_eq!(padded_row(1920), 2048);
        assert_eq!(padded_row(2048), 2048);
    }

    #[test]
    fn quita_el_relleno_de_cada_fila() {
        let src = [1, 2, 0, 0, 3, 4, 0, 0];
        let mut dst = vec![9];
        strip_rows(&src, 2, 4, 2, &mut dst);
        assert_eq!(dst, [9, 1, 2, 3, 4]);
    }

    #[test]
    fn decodifica_un_plano_a_su_velocidad_y_escala_en_la_gpu_nvidia() {
        let a = decode_args("in.mp4", 2.0, 7.55, 1.3888, &sampling(30.0, 1), 162, &scaling(360, 796, 0)).join(" ");
        assert!(a.contains("-hwaccel cuda -hwaccel_output_format cuda"));
        assert!(a.contains("-ss 2 -t 7.55 -i in.mp4"));
        // lanczos de scale_cuda (ffmpeg 8.0.1) deja fantasmas en texto pequeño; bicubic queda como el escalado por CPU.
        assert!(a.contains("setpts=(PTS-STARTPTS)/1.3888,fps=30/1,scale_cuda=w=360:h=796:interp_algo=bicubic"));
        assert!(a.ends_with("-frames:v 162 -f rawvideo -"));
        // A otros fps que los de la composición, el vídeo iría más rápido o más lento de la cuenta.
        assert!(decode_args("in.mp4", 0.0, 1.0, 1.0, &sampling(60.0, 1), 60, &scaling(360, 796, 0)).join(" ").contains(",fps=60/1,"));
        assert_eq!(sampling(30.0 / 7.0, 7), "fps=30/1,framestep=7");
        // Muy pequeño se parte por la mitad varias veces, también en la GPU.
        assert_eq!(scaling(480, 270, 1), "scale_cuda=w=480:h=270:interp_algo=bilinear:format=nv12");
        assert_eq!(scaling(240, 136, 3).matches("scale_cuda=w=ceil(iw/4)*2").count(), 2);
    }

    #[test]
    #[ignore = "necesita una GPU NVIDIA"]
    fn nvenc_conserva_el_color_exacto() {
        // #F4F1EC en BT.709 de rango limitado: un fondo plano debe salir con los mismos Y, U, V que entran.
        let (w, h, yuv) = (640u32, 360u32, [223u8, 126, 130]);
        let mut frame = vec![yuv[0]; (w * h) as usize];
        frame.extend([yuv[1], yuv[2]].repeat((w * h / 4) as usize));
        let path = concat!(env!("CARGO_MANIFEST_DIR"), "/target/test-color.mp4");
        let (export, cancel) = (crate::export::Export::default(), Cancel::default());
        let temps = crate::export::Temps::new(path, &export).unwrap();
        let mut enc = Encoder::spawn(&export.encode_args(w, h, 30.0, &temps)).unwrap();
        for _ in 0..10 {
            enc.write(&frame).unwrap();
        }
        enc.finish(&cancel).unwrap();
        export.finish(&temps, path, false, &cancel).unwrap();
        let out = Command::new("ffmpeg")
            .args(["-v", "error", "-i", path, "-frames:v", "1", "-f", "rawvideo", "-pix_fmt", "nv12", "-"])
            .output()
            .unwrap();
        let center = (h / 2 * w + w / 2) as usize;
        let uv = (w * h + h / 4 * w + w / 2) as usize;
        assert_eq!([out.stdout[center], out.stdout[uv], out.stdout[uv + 1]], yuv);
    }

    #[test]
    #[ignore = "necesita ffmpeg"]
    fn carga_derecha_una_foto_guardada_de_lado() {
        let path = concat!(env!("CARGO_MANIFEST_DIR"), "/target/test-exif.jpg");
        // Roja a la izquierda y azul a la derecha, y luego un EXIF que dice que hay que girarla 90 grados.
        let args = ["-v", "error", "-y", "-f", "lavfi", "-i", "color=c=red:s=16x16[a];color=c=blue:s=16x16[b];[a][b]hstack", "-frames:v", "1", "-q:v", "1", path];
        assert!(Command::new("ffmpeg").args(args).status().unwrap().success());
        let mut bytes = std::fs::read(path).unwrap();
        let exif = b"\xff\xe1\0\x22Exif\0\0MM\0*\0\0\0\x08\0\x01\x01\x12\0\x03\0\0\0\x01\0\x06\0\0\0\0\0\0";
        bytes.splice(2..2, exif.iter().copied());
        std::fs::write(path, bytes).unwrap();
        let img = load_image(path).unwrap();
        assert_eq!((img.w, img.h), (16, 32));
        let at = |y: usize| &img.rgba[(y * 16 + 8) * 4..][..3];
        assert!(at(4)[0] > 200 && at(4)[2] < 60 && at(28)[2] > 200 && at(28)[0] < 60, "{:?} {:?}", at(4), at(28));
    }

    #[test]
    #[ignore = "necesita ffmpeg"]
    fn carga_una_imagen_como_rgba_premultiplicado() {
        let path = concat!(env!("CARGO_MANIFEST_DIR"), "/target/test-half-red.png");
        let ok = Command::new("ffmpeg")
            .args(["-v", "error", "-y", "-f", "lavfi", "-i", "color=c=red@0.5:s=4x2,format=rgba", "-frames:v", "1", path])
            .status()
            .unwrap();
        assert!(ok.success());
        let img = load_image(path).unwrap();
        assert_eq!((img.w, img.h, img.rgba.len()), (4, 2, 32 + 8)); // y la mitad, 2 x 1
        let p = &img.rgba[..4];
        assert!((p[3] as i32 - 128).abs() <= 1, "alfa {}", p[3]);
        assert!((p[0] as i32 - p[3] as i32).abs() <= 1, "rojo premultiplicado {}", p[0]);
        assert_eq!((p[1], p[2]), (0, 0));
    }
}
