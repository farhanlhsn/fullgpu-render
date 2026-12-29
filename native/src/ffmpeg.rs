//! ffmpeg como E/S de vídeo por hardware: NVDEC (+ scale_cuda) para leer y NVENC para escribir.
//! Los fotogramas cruzan por tuberías en NV12 crudo; la composición la hace wgpu.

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

/// Decodifica un plano: `frames` fotogramas a `fps` desde `start` a velocidad `rate` (setpts + fps), escalado
/// (`fps` es el filtro de `sampling`) en la GPU con scale_cuda y bajado a NV12 crudo por stdout.
#[allow(clippy::too_many_arguments)]
pub fn decode_args(path: &str, start: f64, src_dur: f64, rate: f64, fps: &str, frames: usize, w: u32, h: u32) -> Vec<String> {
    let vf = format!(
        "setpts=(PTS-STARTPTS)/{rate},{fps},scale_cuda=w={w}:h={h}:interp_algo=bicubic:format=nv12,hwdownload,format=nv12"
    );
    [
        "-v", "error", "-hwaccel", "cuda", "-hwaccel_output_format", "cuda",
        "-ss", &start.to_string(), "-t", &src_dur.to_string(), "-i", path,
        "-vf", &vf, "-frames:v", &frames.to_string(), "-f", "rawvideo", "-",
    ]
    .iter()
    .map(|s| s.to_string())
    .collect()
}

/// Ruta de un medio: `file` va desde `root`. En Windows, lo que está en otro disco solo se puede decir con su ruta absoluta.
pub fn media_path(root: &str, file: &str) -> String {
    match file.as_bytes() {
        [d, b':', b'/' | b'\\', ..] if d.is_ascii_alphabetic() => file.to_string(),
        _ => format!("{root}/{file}"),
    }
}

/// Un solo fotograma, sin arrancar CUDA (por CPU tarda la cuarta parte): para buscar en un vídeo arrastrando el cursor.
pub fn quick_args(path: &str, start: f64, w: u32, h: u32) -> Vec<String> {
    strings(&["-v", "error", "-ss", &start.to_string(), "-i", path, "-an", "-vf", &format!("scale={w}:{h}:flags=bicubic,format=nv12"), "-frames:v", "1", "-f", "rawvideo", "-"])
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

/// PNG de 8 bits por canal, sin abrir ffmpeg: da los mismos píxeles y es lo que hay por cada fotograma de una imagen animada.
fn load_png(path: &str) -> Option<crate::text::TextImage> {
    let data = std::fs::read(path).ok()?;
    if !data.starts_with(b"\x89PNG\r\n\x1a\n") || data.get(24) != Some(&8) {
        return None;
    }
    let p = resvg::tiny_skia::Pixmap::decode_png(&data).ok()?;
    Some(crate::text::TextImage { w: p.width(), h: p.height(), rgba: p.take(), bleed: [0, 0] })
}

/// Carga una imagen (PNG, JPEG, WebP...) como RGBA premultiplicado.
pub fn load_image(path: &str) -> anyhow::Result<crate::text::TextImage> {
    match load_png(path) {
        Some(image) => Ok(image),
        None => decode_image(path),
    }
}

fn decode_image(path: &str) -> anyhow::Result<crate::text::TextImage> {
    let probe = Command::new("ffprobe")
        .args(["-v", "error", "-select_streams", "v:0", "-show_entries", "stream=width,height", "-of", "csv=p=0:s=x", path])
        .output()?;
    let dims = String::from_utf8_lossy(&probe.stdout);
    let (w, h) = dims.trim().split_once('x').ok_or_else(|| anyhow::anyhow!("could not read the size of {path}"))?;
    let (w, h): (u32, u32) = (w.parse()?, h.parse()?);
    let out = Command::new("ffmpeg").args(["-v", "error", "-i", path, "-frames:v", "1", "-f", "rawvideo", "-pix_fmt", "rgba", "-"]).output()?;
    anyhow::ensure!(out.status.success() && out.stdout.len() == (w * h * 4) as usize, "ffmpeg could not decode {path}");
    let mut rgba = out.stdout;
    for p in rgba.chunks_mut(4) {
        let a = p[3] as u32;
        for c in &mut p[..3] {
            *c = ((*c as u32 * a + 127) / 255) as u8;
        }
    }
    Ok(crate::text::TextImage { w, h, rgba, bleed: [0, 0] })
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

/// Último fotograma de un vídeo, para un plano que empieza cuando ya ha terminado: un render desde el principio se habría quedado en
/// él. El sonido puede durar más que la imagen, así que se busca cada vez más atrás.
pub fn ending(path: &str, fps: f64, w: u32, h: u32) -> Option<Vec<u8>> {
    let end = probe_duration(path).ok()?;
    for back in [1.0, 10.0, f64::INFINITY] {
        let at = (end - back).max(0.0);
        let mut dec = Decoder::spawn(&decode_args(path, at, end - at + 1.0, 1.0, &sampling(fps, 1), i32::MAX as usize, w, h), w, h).ok()?;
        let mut last = None;
        while let Ok(Some(frame)) = dec.next_frame() {
            last = Some(frame);
        }
        if last.is_some() || at == 0.0 {
            return last;
        }
    }
    None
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
    #[ignore = "necesita ffmpeg"]
    fn un_png_leido_aqui_es_igual_que_con_ffmpeg() {
        let dir = std::env::temp_dir().join(format!("fullgpu-png-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        for format in ["rgba", "rgb24", "gray", "ya8", "pal8", "rgba64be"] {
            let path = dir.join(format!("{format}.png")).to_str().unwrap().to_string();
            let source = "testsrc2=s=97x61,format=rgba,geq=r='r(X,Y)':g='g(X,Y)':b='b(X,Y)':a='mod(X*7+Y*3,256)'";
            run(&strings(&["-v", "error", "-y", "-f", "lavfi", "-i", source, "-frames:v", "1", "-pix_fmt", format, &path]), &Cancel::default()).unwrap();
            assert_eq!(load_png(&path).is_some(), format != "rgba64be", "{format}");
            let (own, reference) = (load_image(&path).unwrap(), decode_image(&path).unwrap());
            assert_eq!((own.w, own.h), (reference.w, reference.h), "{format}");
            assert!(own.rgba == reference.rgba, "{format}");
        }
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn ruta_de_un_medio() {
        assert_eq!(media_path("/a/public", "../b.png"), "/a/public/../b.png");
        assert_eq!(media_path("C:/a", "D:/cache/b.png"), "D:/cache/b.png");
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
        let a = decode_args("in.mp4", 2.0, 7.55, 1.3888, &sampling(30.0, 1), 162, 360, 796).join(" ");
        assert!(a.contains("-hwaccel cuda -hwaccel_output_format cuda"));
        assert!(a.contains("-ss 2 -t 7.55 -i in.mp4"));
        // lanczos de scale_cuda (ffmpeg 8.0.1) deja fantasmas en texto pequeño; bicubic queda como el escalado por CPU.
        assert!(a.contains("setpts=(PTS-STARTPTS)/1.3888,fps=30/1,scale_cuda=w=360:h=796:interp_algo=bicubic"));
        assert!(a.ends_with("-frames:v 162 -f rawvideo -"));
        // A otros fps que los de la composición, el vídeo iría más rápido o más lento de la cuenta.
        assert!(decode_args("in.mp4", 0.0, 1.0, 1.0, &sampling(60.0, 1), 60, 360, 796).join(" ").contains(",fps=60/1,"));
        assert_eq!(sampling(30.0 / 7.0, 7), "fps=30/1,framestep=7");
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
    #[ignore = "necesita una GPU NVIDIA"]
    fn un_plano_que_empieza_tras_el_final_se_queda_en_el_ultimo_fotograma() {
        // La imagen dura 1 s y el sonido 4: el último fotograma no está cerca del final del archivo.
        let path = concat!(env!("CARGO_MANIFEST_DIR"), "/target/test-ending.mp4");
        let made = Command::new("ffmpeg")
            .args(["-v", "error", "-y", "-f", "lavfi", "-i", "testsrc2=s=320x240:r=30:d=1", "-f", "lavfi", "-i", "sine=d=4", "-pix_fmt", "yuv420p", path])
            .status()
            .unwrap();
        assert!(made.success());
        let all = |start: f64| {
            let mut dec = Decoder::spawn(&decode_args(path, start, 9.0, 1.0, "fps=30/1", 999, 320, 240), 320, 240).unwrap();
            std::iter::from_fn(|| dec.next_frame().unwrap()).collect::<Vec<_>>()
        };
        let whole = all(0.0);
        assert_eq!((whole.len(), all(2.0).len()), (30, 0), "tras el final, ffmpeg no da nada");
        assert!(ending(path, 30.0, 320, 240).as_ref() == whole.last(), "no es el último");
        assert!(ending("no-existe.mp4", 30.0, 320, 240).is_none());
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
        assert_eq!((img.w, img.h, img.rgba.len()), (4, 2, 32));
        let p = &img.rgba[..4];
        assert!((p[3] as i32 - 128).abs() <= 1, "alfa {}", p[3]);
        assert!((p[0] as i32 - p[3] as i32).abs() <= 1, "rojo premultiplicado {}", p[0]);
        assert_eq!((p[1], p[2]), (0, 0));
    }
}
