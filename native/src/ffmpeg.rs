//! ffmpeg como E/S de vídeo por hardware: NVDEC (+ scale_cuda) para leer y NVENC para escribir.
//! Los fotogramas cruzan por tuberías en NV12 crudo; la composición la hace wgpu.

use crate::picture;
use std::collections::HashSet;
use std::io::{BufRead, Read, Write};
use std::process::{Child, ChildStdin, ChildStdout, Command, ExitStatus, Stdio};
use std::sync::Mutex;
use std::thread::{self, JoinHandle};
use std::time::{Duration, Instant};

use crate::feed::{Aborted, Cancel};
use crate::layout::{rational, Stream};
use crate::moments::{deal, plan, Shown};
use crate::probe::probe;
use crate::source::{complaints, reason, Packing, Source};
use crate::warn::warn;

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

/// Filtro que muestrea una fuente a `fps` desde el tiempo 0: en cada instante, el último fotograma que ya haya llegado, como un
/// reproductor. Con `step`, a `fps * step`, y se queda uno de cada `step` fotogramas.
pub fn sampling(fps: f64, step: usize) -> String {
    let (n, d) = rational(fps * step as f64);
    let fps = format!("fps={n}/{d}:start_time=0:round=up");
    if step > 1 { format!("{fps},framestep={step}") } else { fps }
}

/// Un plano que enseña los fotogramas de la fuente uno a uno, desde el `first`.
pub fn from_frame(s: &Stream, first: usize, frames: usize, fps: f64) -> Stream {
    let src = &s.source;
    // En medio de cada uno: así da igual cómo estén redondeados sus tiempos.
    Stream { src_start_sec: src.start + (first as f64 + 0.5) / src.fps, rate: fps / src.fps, step: 1, frames, times: None, ..s.clone() }
}

/// Decodifica un plano entero por una tubería y da a `send` lo que hace falta para cada fotograma de la salida, hasta que devuelva false.
pub fn play(path: &str, s: &Stream, fps: f64, mut send: impl FnMut(Shown<Vec<u8>>) -> bool) {
    let (all, moments) = plan(s, fps);
    match Frames::open(path, &all, fps) {
        Ok(frames) => deal(&moments, frames, send),
        Err(e) => {
            send(Err(e));
        }
    }
}

/// Tamaño al que se decodifica un plano: el suyo, tumbado si la fuente está guardada así.
pub fn stored_size(s: &Stream) -> (u32, u32) {
    if s.source.sideways() { (s.h, s.w) } else { (s.w, s.h) }
}

/// Ruta de un medio: `file` va desde `root`. En Windows, lo que está en otro disco solo se puede decir con su ruta absoluta.
pub fn media_path(root: &str, file: &str) -> String {
    match file.as_bytes() {
        [d, b':', b'/' | b'\\', ..] if d.is_ascii_alphabetic() => file.to_string(),
        _ => format!("{root}/{file}"),
    }
}

/// Si un 4:2:2 sale de la CPU a su tamaño, con U y V a la mitad de ancho: el color lo repite la GPU, y va un tercio menos por la tubería.
fn paired(s: &Stream, gpu: bool) -> bool {
    !gpu && s.source.pairs && s.source.size == stored_size(s) && matches!(s.source.packing(), Packing::Planes { .. })
}

/// Bytes de cada fotograma decodificado.
pub fn frame_bytes(s: &Stream, gpu: bool) -> usize {
    match s.source.packing() {
        Packing::Nv12 => nv12_size(s.w, s.h),
        Packing::Rgba => (s.w * s.h * 4) as usize,
        Packing::Planes { deep } => (s.w * s.h * if paired(s, gpu) { 2 } else { 3 }) as usize * if deep { 2 } else { 1 },
    }
}

/// En qué segundo de la fuente se empieza a leer un plano, y cuánto falta desde ahí hasta su principio.
pub fn seek(s: &Stream) -> (f64, f64) {
    let at = s.src_start_sec - s.source.late;
    let mut start = (at - s.source.back).max(0.0);
    let tick = s.source.tick();
    if tick > COARSE {
        start = (start / tick).floor() * tick; // ffmpeg redondea el desplazamiento a esta unidad
    }
    (start, at - start)
}

/// Unidad de tiempo, en segundos, de los contenedores que cuentan fotogramas (AVI, Ogg).
const COARSE: f64 = 0.002;

/// En cuántas partes se divide la unidad del contenedor (un tiempo dividido por la velocidad no cabe en una entera), y cuántas de ellas se
/// adelanta cada fotograma: lo que se desvía uno puntual por el redondeo del contenedor (Matroska, a 1 ms) y del desplazamiento.
fn early(source: &Source) -> (u64, u64) {
    let fine = if source.tick.1 <= 2_000_000 { 1000 } else { 1 };
    let slack = match source.tick() {
        t if t > COARSE => 0,
        t if t > 0.0005 => fine,
        _ => fine * 6 / 10,
    };
    (fine, slack)
}

/// Cuántos segundos antes de lo que dice su archivo se empieza a ver un fotograma.
pub fn slack(source: &Source) -> f64 {
    let (fine, slack) = early(source);
    slack as f64 / fine as f64 * source.tick()
}

/// Pone los fotogramas en el tiempo del plano: el 0 es `src_start_sec`, y antes queda lo que se haya leído de más.
fn timing(s: &Stream) -> String {
    let (n, d) = s.source.tick;
    let (fine, slack) = early(&s.source);
    let (_, lead) = seek(s);
    let lead = if lead == 0.0 { String::new() } else { format!("{:+}/TB", -lead) };
    format!("settb={n}/{},setpts=(PTS-{slack}{lead})/{}", d * fine, s.rate)
}

/// Filtro que deja la fuente en `w` x `h`, en la GPU. Con `halve`, partiéndola por la mitad ese número de veces, cada píxel la media de
/// cuatro, como los mipmaps de una imagen: de golpe, por debajo de la mitad se saltaría píxeles.
fn scaling(w: u32, h: u32, halve: u32, format: &str) -> String {
    if halve == 0 {
        return format!("scale_cuda=w={w}:h={h}:interp_algo=bicubic:format={format}");
    }
    let half = "scale_cuda=w=ceil(iw/4)*2:h=ceil(ih/4)*2:interp_algo=bilinear,".repeat(halve as usize - 1);
    format!("{half}scale_cuda=w={w}:h={h}:interp_algo=bilinear:format={format}")
}

/// Formato de los fotogramas de un vídeo sin transparencia ni RGB.
fn yuv(s: &Stream, gpu: bool) -> &'static str {
    match (s.source.packing(), paired(s, gpu)) {
        (Packing::Planes { deep: false }, false) => "yuv444p",
        (Packing::Planes { deep: true }, false) => "yuv444p16le",
        (Packing::Planes { deep: false }, true) => "yuv422p",
        (Packing::Planes { deep: true }, true) => "yuv422p16le",
        _ => "nv12",
    }
}

/// Filtros que sacan los fotogramas de un plano: a su velocidad, a los fps de la composición y a su tamaño, en la GPU con
/// scale_cuda (`gpu`) o en la CPU.
pub fn filters(s: &Stream, fps: f64, gpu: bool) -> String {
    let (src, (w, h)) = (&s.source, stored_size(s));
    let timed = if s.step == 0 { format!("{}{}", timing(s), if s.sharp { ",trim=start=0" } else { "" }) } else { format!("{},{}", timing(s), sampling(fps, s.step)) };
    let (rich, format) = (matches!(src.packing(), Packing::Planes { .. }), yuv(s, gpu));
    if gpu {
        // Primero, un color para cada píxel: el que guarda para él, sin mezclar, como Chrome con los 4:2:2. De un 4:2:0, mezclado con los
        // de al lado, que es como se ve cuando lo lee la composición.
        let full = if rich { format!("scale_cuda=interp_algo={}:format={format},", if src.spread { "bilinear" } else { "nearest" }) } else { String::new() };
        return format!("{timed},{full}{}", scaling(w, h, s.halve, format));
    }
    let how = if s.halve > 0 { "area" } else { "bicubic" };
    let (matrix, range) = (src.matrix.name(), if src.full_range { "full" } else { "limited" });
    let read = format!("in_color_matrix={matrix}:in_range={range}");
    match (src.rgba(), src.alpha) {
        (false, _) if rich => {
            let read = format!("in_h_chr_pos=128:in_v_chr_pos=128:out_h_chr_pos=128:out_v_chr_pos=128:{read}:out_color_matrix={matrix}:out_range={range}");
            // A la mitad o menos ya hay un color para cada píxel, sin repetirlo, y de una vez es más rápido.
            if src.size.0 >= 2 * w || paired(s, gpu) {
                return format!("{timed},scale=w={w}:h={h}:flags={how}:{read},format={format}");
            }
            let repeat = if src.spread { "bilinear" } else { "neighbor" };
            format!("{timed},scale=flags={repeat}:{read},format={format},scale=w={w}:h={h}:flags={how}")
        }
        (false, _) => format!("{timed},scale=w={w}:h={h}:flags={how}:{read}:out_color_matrix={matrix}:out_range={range},format=nv12"),
        // Premultiplicado antes de escalar: si no, asoma en los bordes el color de lo que no se ve.
        (true, true) => format!("{timed},scale={read}:out_range=full:flags=accurate_rnd+full_chroma_int,format=gbrap,premultiply=inplace=1,scale=w={w}:h={h}:flags={how},format=rgba"),
        (true, false) => format!("{timed},scale=w={w}:h={h}:{read}:out_range=full:flags={how}+accurate_rnd+full_chroma_int,format=gbrp,format=rgba"),
    }
}

/// Decodifica un plano con NVDEC (`gpu`) o con la CPU y lo saca crudo por stdout, como diga Source::packing.
pub fn decode_args(path: &str, s: &Stream, fps: f64, gpu: bool) -> Vec<String> {
    let src = &s.source;
    let mut args = strings(&["-v", "error"]);
    if gpu {
        args.extend(strings(&["-hwaccel", "cuda", "-hwaccel_output_format", "cuda"]));
    } else if let Some(decoder) = src.decoder {
        args.extend(strings(&["-c:v", decoder]));
    }
    // La orientación la pone la GPU, venga de donde venga el fotograma.
    args.push("-noautorotate".into());
    // Un WebP animado no da ni un fotograma si se busca en él, aunque sea el principio.
    if src.back.is_finite() {
        args.extend(strings(&["-noaccurate_seek", "-ss", &seek(s).0.to_string()]));
    }
    let download = if gpu { format!(",hwdownload,format={}", yuv(s, gpu)) } else { String::new() };
    let vf = format!("{}{download}", filters(s, fps, gpu));
    args.extend(strings(&["-i", path, "-map", &format!("0:{}", src.track), "-vf", &vf, "-frames:v", &s.frames.to_string()]));
    if s.step == 0 {
        // Con la unidad de tiempo de siempre, 1/fps, dos fotogramas seguidos pueden caer en el mismo instante, y ffmpeg se queja de su propia
        // salida como si el archivo estuviera dañado.
        args.extend(strings(&["-fps_mode", "passthrough", "-enc_time_base", "1:90000"]));
    }
    args.extend(strings(&["-f", "rawvideo", "-"]));
    args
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

/// Si este ffmpeg tiene la opción `name`.
pub fn knows(name: &str) -> bool {
    static HELP: std::sync::OnceLock<String> = std::sync::OnceLock::new();
    let help = HELP.get_or_init(|| Command::new("ffmpeg").args(["-hide_banner", "-h", "long"]).output().map_or_else(|_| String::new(), |o| String::from_utf8_lossy(&o.stdout).into_owned()));
    help.contains(&format!("\n-{name}"))
}

/// PNG de 8 bits por canal, sin abrir ffmpeg: da los mismos píxeles y es lo que hay por cada fotograma de una imagen animada.
fn load_png(data: &[u8]) -> Option<crate::text::TextImage> {
    if !data.starts_with(b"\x89PNG\r\n\x1a\n") || data.get(24) != Some(&8) {
        return None;
    }
    let p = resvg::tiny_skia::Pixmap::decode_png(data).ok()?;
    Some(crate::text::TextImage { w: p.width(), h: p.height(), rgba: p.take(), bleed: [0, 0] })
}

/// Carga una imagen (PNG, JPEG, WebP...) como RGBA premultiplicado, derecha y con sus versiones reducidas detrás (ver picture.rs).
pub fn load_image(path: &str) -> anyhow::Result<crate::text::TextImage> {
    let file = std::fs::read(path).unwrap_or_default();
    let image = match load_png(&file) {
        Some(image) => image,
        None => decode_image(path)?,
    };
    // Girarla según su EXIF es cosa nuestra: no todos los ffmpeg lo hacen, y ffprobe da el tamaño sin girar.
    Ok(picture::with_levels(picture::upright(image, picture::orientation(&file))))
}

fn decode_image(path: &str) -> anyhow::Result<crate::text::TextImage> {
    let probe = Command::new("ffprobe")
        .args(["-v", "error", "-select_streams", "v:0", "-show_entries", "stream=width,height", "-of", "csv=p=0:s=x", path])
        .output()?;
    let dims = String::from_utf8_lossy(&probe.stdout);
    let (w, h) = dims.trim().split_once('x').ok_or_else(|| anyhow::anyhow!("could not read the size of {path}"))?;
    let (w, h): (u32, u32) = (w.parse()?, h.parse()?);
    let out = Command::new("ffmpeg").args(["-v", "error", "-noautorotate", "-i", path, "-frames:v", "1", "-f", "rawvideo", "-pix_fmt", "rgba", "-"]).output()?;
    anyhow::ensure!(out.status.success() && out.stdout.len() == w as usize * h as usize * 4, "ffmpeg could not decode {path}");
    let mut rgba = out.stdout;
    premultiply(&mut rgba);
    Ok(crate::text::TextImage { w, h, rgba, bleed: [0, 0] })
}

/// Multiplica el color de cada píxel RGBA por su alfa.
pub fn premultiply(rgba: &mut [u8]) {
    for p in rgba.chunks_exact_mut(4) {
        let a = p[3] as u32;
        if a == 255 {
            continue;
        }
        for c in &mut p[..3] {
            *c = ((*c as u32 * a + 127) / 255) as u8;
        }
    }
}

/// Segundos que dura un archivo.
pub fn probe_duration(path: &str) -> anyhow::Result<f64> {
    let found = probe(path).ok();
    found.and_then(|p| p["format"]["duration"].as_str()?.parse().ok()).ok_or_else(|| anyhow::anyhow!("could not read the duration of {path}"))
}

/// Último fotograma de un vídeo, para un plano que empieza cuando ya ha terminado: un render desde el principio se habría quedado en
/// él. El sonido puede durar más que la imagen, así que se busca cada vez más atrás.
pub fn ending(path: &str, s: &Stream, fps: f64, gpu: bool) -> Option<Vec<u8>> {
    let end = probe_duration(path).unwrap_or(0.0); // si no se sabe, se recorre entero
    for back in [1.0, 10.0, f64::INFINITY] {
        let at = (end - back).max(0.0);
        let tail = Stream { src_start_sec: at, rate: 1.0, step: 1, frames: i32::MAX as usize, ..s.clone() };
        let mut dec = Decoder::spawn(&decode_args(path, &tail, fps, gpu), frame_bytes(s, gpu)).ok()?;
        let mut last = None;
        while let Ok(Some(frame)) = dec.next_frame() {
            last = Some(frame);
        }
        if last.is_some() {
            return last;
        }
        if at == 0.0 {
            break;
        }
    }
    if gpu { ending(path, s, fps, false) } else { None } // NVDEC no puede con él
}

/// Archivos que NVDEC no ha podido con ellos.
static CPU_ONLY: Mutex<Option<HashSet<String>>> = Mutex::new(None);

/// Los fotogramas de un plano, por una tubería de ffmpeg. Si NVDEC no puede con el archivo, los decodifica la CPU.
pub struct Frames {
    path: String,
    stream: Stream,
    fps: f64,
    gpu: bool,
    dec: Decoder,
    got: usize,
    done: bool,
}

/// Lo que se espera a que se vacíe una GPU llena, entre todos los planos: suele ser cosa de un momento, otro render que está acabando.
const PATIENCE: Duration = Duration::from_secs(4);
const AGAIN: Duration = Duration::from_millis(300);
/// Desde cuándo está llena.
static FULL: Mutex<Option<Instant>> = Mutex::new(None);

impl Frames {
    pub fn open(path: &str, stream: &Stream, fps: f64) -> anyhow::Result<Self> {
        let known = CPU_ONLY.lock().unwrap().as_ref().is_some_and(|all| all.contains(path));
        let gpu = !known && stream.source.cpu_only().is_none();
        if !gpu {
            on_cpu(path, stream);
        }
        let dec = Decoder::spawn(&decode_args(path, stream, fps, gpu), frame_bytes(stream, gpu))?;
        Ok(Self { path: path.into(), stream: stream.clone(), fps, gpu, dec, got: 0, done: false })
    }

    /// Un solo fotograma, sin arrancar CUDA (por CPU tarda la cuarta parte): para buscar en un vídeo arrastrando el cursor.
    pub fn quick(path: &str, stream: &Stream, fps: f64) -> anyhow::Result<Self> {
        let stream = Stream { frames: 1, ..stream.clone() };
        let dec = Decoder::spawn(&decode_args(path, &stream, fps, false), frame_bytes(&stream, false))?;
        Ok(Self { path: path.into(), stream, fps, gpu: false, dec, got: 0, done: false })
    }

    fn pull(&mut self) -> anyhow::Result<Option<Vec<u8>>> {
        loop {
            if let Some(frame) = self.dec.next_frame()? {
                if self.got == 0 && self.gpu {
                    *FULL.lock().unwrap() = None;
                }
                self.got += 1;
                return Ok(Some(frame));
            }
            let (ok, said) = self.dec.finish()?;
            let Self { path, stream: s, fps, gpu, .. } = self;
            if self.got > 0 {
                cut_short(path, s, *fps, self.got);
                damaged(path, s, &said);
                return Ok(None);
            }
            if ok {
                // El plano empieza cuando el vídeo ya ha terminado.
                if let Some(last) = ending(path, s, *fps, *gpu) {
                    return Ok(Some(last));
                }
            } else if *gpu && full(&said) && FULL.lock().unwrap().get_or_insert_with(Instant::now).elapsed() < PATIENCE {
                thread::sleep(AGAIN);
                self.dec = Decoder::spawn(&decode_args(path, s, *fps, true), frame_bytes(s, true))?;
                continue;
            } else if *gpu {
                *gpu = false;
                if full(&said) {
                    // Solo este plano: al archivo no le pasa nada, y el siguiente puede que ya quepa.
                    warn(path, slow_because(path, &s.source, "the GPU has no room left for it"));
                } else {
                    CPU_ONLY.lock().unwrap().get_or_insert_default().insert(path.clone());
                    on_cpu(path, s);
                }
                self.dec = Decoder::spawn(&decode_args(path, s, *fps, false), frame_bytes(s, false))?;
                continue;
            } else if let Some(decoder) = s.source.decoder {
                warn(path, format!("{}: its transparency is lost, because this ffmpeg has no {decoder} decoder", name(path)));
                s.source = std::sync::Arc::new(crate::source::Source { decoder: None, ..(*s.source).clone() });
                self.dec = Decoder::spawn(&decode_args(path, s, *fps, false), frame_bytes(s, false))?;
                continue;
            }
            anyhow::bail!("could not decode any picture of {path} ({}): {}", s.source.format, reason(&said, path));
        }
    }
}

impl Iterator for Frames {
    type Item = anyhow::Result<Vec<u8>>;

    fn next(&mut self) -> Option<Self::Item> {
        if self.done {
            return None;
        }
        let next = self.pull().transpose();
        // Tras un error, o tras el último fotograma de un vídeo ya terminado, no hay más.
        self.done = !matches!(next, Some(Ok(_))) || self.got == 0;
        next
    }
}

/// Nombre de un archivo para los avisos.
pub fn name(path: &str) -> &str {
    path.rsplit(['/', '\\']).next().unwrap_or(path)
}

fn on_cpu(path: &str, s: &Stream) {
    warn(path, slow(path, &s.source));
}

pub fn slow(path: &str, source: &Source) -> String {
    slow_because(path, source, source.cpu_only().unwrap_or("the GPU cannot decode it"))
}

fn slow_because(path: &str, source: &Source, why: &str) -> String {
    format!("{} ({}) is decoded on the CPU, which is slower: {why}", name(path), source.format)
}

/// Si ffmpeg ha fallado porque la GPU está llena, y no por el archivo: no le queda memoria, o no admite a otro programa más.
fn full(said: &str) -> bool {
    ["CUDA_ERROR_OUT_OF_MEMORY", "CUDA_ERROR_ALREADY_ACQUIRED"].iter().any(|e| said.contains(e))
}

/// El archivo ha cambiado: puede que NVDEC ya pueda con él.
pub fn forget(path: &str) {
    CPU_ONLY.lock().unwrap().get_or_insert_default().remove(path);
}

/// Avisa si un plano se acaba bastante antes de lo que dice durar su archivo.
pub fn cut_short(path: &str, s: &Stream, fps: f64, got: usize) {
    let Some(end) = s.source.end.filter(|_| s.step > 0) else { return };
    let each = s.rate / fps;
    let due = (((end - s.src_start_sec) / each) as usize).min(s.frames);
    if (due.saturating_sub(got)) as f64 * each > 0.25 {
        let last = s.src_start_sec + got as f64 * each;
        warn(path, format!("{} is cut short: it ends at {last:.1} s of the {end:.1} s it declares, and its last picture stays on screen", name(path)));
    }
}

/// Avisa si ffmpeg se ha quejado al decodificar un plano.
pub fn damaged(path: &str, s: &Stream, said: &str) {
    // Sin índice se empieza en un fotograma cualquiera, y es normal que falten los de antes.
    if complaints(said).next().is_some() && (s.source.back == 0.0 || s.src_start_sec == 0.0) {
        warn(path, format!("{} is damaged, so some of its pictures may be wrong: {}", name(path), reason(said, path)));
    }
}

pub struct Decoder {
    child: Child,
    out: ChildStdout,
    frame_bytes: usize,
    said: Option<JoinHandle<String>>,
}

/// Líneas de los mensajes de ffmpeg que se guardan.
const SAID: usize = 40;

impl Decoder {
    pub fn spawn(args: &[String], frame_bytes: usize) -> anyhow::Result<Self> {
        let mut child = Command::new("ffmpeg").args(args).stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::piped()).spawn()?;
        let (out, err) = (child.stdout.take().unwrap(), child.stderr.take().unwrap());
        let said = thread::spawn(move || {
            let mut kept = Vec::new();
            for line in std::io::BufReader::new(err).split(b'\n').map_while(Result::ok) {
                if kept.len() < SAID {
                    kept.push(String::from_utf8_lossy(&line).into_owned());
                }
            }
            kept.join("\n")
        });
        Ok(Self { child, out, frame_bytes, said: Some(said) })
    }

    /// Tras el último fotograma: si ffmpeg ha terminado bien, y sus mensajes.
    pub fn finish(&mut self) -> anyhow::Result<(bool, String)> {
        let ok = self.child.wait()?.success();
        Ok((ok, self.said.take().and_then(|t| t.join().ok()).unwrap_or_default()))
    }

    /// Siguiente fotograma, o None al final del archivo.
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
        let mut child = crate::crash::writer(Command::new("ffmpeg").args(args).stdin(Stdio::piped()).stdout(Stdio::null()))?;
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
        crate::crash::wrote(&self.child);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::source::{Matrix, Source};
    use std::sync::Arc;

    #[test]
    #[ignore = "necesita ffmpeg"]
    fn un_png_leido_aqui_es_igual_que_con_ffmpeg() {
        let dir = std::env::temp_dir().join(format!("fullgpu-png-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        for format in ["rgba", "rgb24", "gray", "ya8", "pal8", "rgba64be"] {
            let path = dir.join(format!("{format}.png")).to_str().unwrap().to_string();
            let source = "testsrc2=s=97x61,format=rgba,geq=r='r(X,Y)':g='g(X,Y)':b='b(X,Y)':a='mod(X*7+Y*3,256)'";
            run(&strings(&["-v", "error", "-y", "-f", "lavfi", "-i", source, "-frames:v", "1", "-pix_fmt", format, &path]), &crate::feed::Cancel::default()).unwrap();
            let own = load_png(&std::fs::read(&path).unwrap());
            assert_eq!(own.is_some(), format != "rgba64be", "{format}");
            let Some(own) = own else { continue };
            let reference = decode_image(&path).unwrap();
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

    fn stream(start: f64, rate: f64, frames: usize, w: u32, h: u32, source: Source) -> Stream {
        Stream { src_start_sec: start, rate, frames, w, h, source: Arc::new(source), ..Default::default() }
    }

    #[test]
    fn decodifica_un_plano_a_su_velocidad_y_escala_en_la_gpu_nvidia() {
        let a = decode_args("in.mp4", &stream(2.0, 1.5, 162, 360, 796, Source::default()), 30.0, true).join(" ");
        assert!(a.contains("-hwaccel cuda -hwaccel_output_format cuda"));
        assert!(a.contains("-ss 2 -i in.mp4 -map 0:0"), "{a}");
        // lanczos de scale_cuda (ffmpeg 8.0.1) deja fantasmas en texto pequeño; bicubic queda como el escalado por CPU.
        assert!(a.contains("settb=1/90000000,setpts=(PTS-600)/1.5,fps=30/1:start_time=0:round=up,scale_cuda=w=360:h=796:interp_algo=bicubic"), "{a}");
        assert!(a.ends_with("-frames:v 162 -f rawvideo -"));
        assert_eq!(sampling(30.0 / 7.0, 7), "fps=30/1:start_time=0:round=up,framestep=7");
        // Muy pequeño se parte por la mitad varias veces, también en la GPU.
        assert_eq!(scaling(480, 270, 1, "nv12"), "scale_cuda=w=480:h=270:interp_algo=bilinear:format=nv12");
        assert_eq!(scaling(240, 136, 3, "nv12").matches("scale_cuda=w=ceil(iw/4)*2").count(), 2);
        // A otros fps que los de la composición, el vídeo iría más rápido o más lento de la cuenta.
        assert!(decode_args("in.mp4", &stream(0.0, 1.0, 60, 360, 796, Source::default()), 60.0, true).join(" ").contains(",fps=60/1:"));
    }

    #[test]
    fn decodifica_en_la_cpu_lo_que_no_es_nv12() {
        let args = |source: Source| decode_args("in", &stream(1.0, 1.0, 9, 360, 640, source), 30.0, false).join(" ");
        let turned = args(Source { turn: [0, 1, -1, 0], matrix: Matrix::Bt601, ..Default::default() });
        assert!(!turned.contains("cuda") && turned.contains("-noautorotate"));
        assert!(turned.contains("scale=w=640:h=360:flags=bicubic:in_color_matrix=bt601:in_range=limited:out_color_matrix=bt601:out_range=limited,format=nv12"), "{turned}");
        let film = |tick, back, late| args(Source { tick, back, late, ..Default::default() });
        assert!(film((1, 1000), 0.0, 0.0).contains("settb=1/1000000,setpts=(PTS-1000)/1,fps"));
        let avi = film((3, 10), 0.0, 0.0);
        assert!(avi.contains("-ss 0.89") && avi.contains("settb=3/10000,setpts=(PTS-0-0.1"), "{avi}");
        let ts = film((1, 90000), 10.0, 0.0);
        assert!(ts.contains("-ss 0 -i") && ts.contains("setpts=(PTS-600-1/TB)/1,fps"), "{ts}");
        assert!(film((1, 90000), 10.0, 1.5).contains("setpts=(PTS-600+0.5/TB)/1,fps"));
        let overlay = args(Source { alpha: true, decoder: Some("libvpx-vp9"), ..Default::default() });
        assert!(overlay.contains("-c:v libvpx-vp9") && overlay.contains("premultiply=inplace=1,scale=w=360:h=640") && overlay.contains("format=rgba"), "{overlay}");
    }

    #[test]
    fn un_hdr_de_4_2_0_se_lee_con_sus_10_bits_para_una_salida_hdr() {
        use crate::source::Light;
        let hdr = Source { light: Light::Hlg, wide: true, deep: true, size: (1920, 1080), ..Default::default() };
        let args = |source: Source, gpu: bool| {
            let s = stream(0.0, 1.0, 9, 1280, 720, source);
            (decode_args("in", &s, 30.0, gpu).join(" "), frame_bytes(&s, gpu) / (1280 * 720))
        };
        let (gpu, bytes) = args(hdr.clone().vivid(), true);
        assert!(gpu.contains("scale_cuda=interp_algo=bilinear:format=yuv444p16le,scale_cuda=w=1280:h=720:interp_algo=bicubic") && bytes == 6, "{gpu}");
        let (cpu, _) = args(hdr.clone().vivid(), false);
        assert!(cpu.contains("scale=flags=bilinear:") && cpu.contains("format=yuv444p16le"), "{cpu}");
        assert!(args(hdr.clone(), true).0.contains("format=nv12"), "sin pedirlo, como siempre");
        // Lo que no es HDR no cambia, ni lo que se ha pedido dejar como está.
        assert_eq!(Source { light: Light::Sdr, wide: false, ..hdr.clone() }.vivid().packing(), Packing::Nv12);
        assert_eq!(hdr.raw().vivid().packing(), Packing::Nv12);
    }

    #[test]
    fn el_color_de_mas_se_repite_solo_si_hace_falta() {
        let args = |w: u32, h: u32, gpu: bool| {
            let film = Source { rich: true, pairs: true, deep: true, size: (1920, 1080), ..Default::default() };
            let s = stream(0.0, 1.0, 9, w, h, film);
            (decode_args("in", &s, 30.0, gpu).join(" "), frame_bytes(&s, gpu) / (w * h) as usize)
        };
        let (same, bytes) = args(1920, 1080, false);
        assert!(same.contains("format=yuv422p16le") && !same.contains("neighbor") && bytes == 4, "{same}");
        let (less, bytes) = args(1280, 720, false);
        assert!(less.contains("scale=flags=neighbor:") && less.contains("format=yuv444p16le,scale=w=1280:h=720:flags=bicubic") && bytes == 6, "{less}");
        let (half, bytes) = args(960, 540, false);
        assert!(!half.contains("neighbor") && half.ends_with("format=yuv444p16le -frames:v 9 -f rawvideo -") && bytes == 6, "{half}");
        let (gpu, bytes) = args(1920, 1080, true);
        assert!(gpu.contains("scale_cuda=interp_algo=nearest:format=yuv444p16le,scale_cuda=w=1920") && bytes == 6, "{gpu}");
    }

    fn make(name: &str, args: &[&str]) -> String {
        let path = format!("{}/target/{name}", env!("CARGO_MANIFEST_DIR"));
        let made = Command::new("ffmpeg").args(["-v", "error", "-y", "-f", "lavfi", "-i"]).args(args).arg(&path).status().unwrap();
        assert!(made.success(), "{name}");
        path
    }

    fn frames(path: &str, start: f64, frames: usize, w: u32, h: u32) -> Vec<anyhow::Result<Vec<u8>>> {
        let s = stream(start, 1.0, frames, w, h, Source::probe(path).unwrap());
        Frames::open(path, &s, 30.0).unwrap().collect()
    }

    fn said(file: &str) -> String {
        crate::warn::all().into_iter().filter(|w| w.starts_with(file)).collect::<Vec<_>>().join("|")
    }

    #[test]
    #[ignore = "necesita ffmpeg"]
    fn lo_que_no_puede_nvdec_lo_decodifica_la_cpu_y_avisa() {
        let path = make("test-prores.mov", &["color=c=0x808080:s=320x240:r=30:d=0.5", "-c:v", "prores_ks", "-pix_fmt", "yuv422p10le"]);
        let got = frames(&path, 0.0, 10, 160, 120);
        assert_eq!(got.len(), 10);
        let frame = got[0].as_ref().unwrap();
        assert_eq!((frame.len(), frame[2 * 9000 + 1]), (160 * 120 * 6, 126));
        assert!(said("test-prores.mov").contains("(prores yuv422p10le) is decoded on the CPU"), "{}", said("test-prores.mov"));
    }

    #[test]
    fn distingue_una_gpu_llena_de_un_formato_que_no_puede_leer() {
        assert!(full("[h264 @ 0x55] decoder->cvdl->cuvidCreateDecoder(&decoder->decoder, params) failed -> CUDA_ERROR_OUT_OF_MEMORY: out of memory\n[h264 @ 0x55] Failed setup for format cuda: hwaccel initialisation returned error."));
        // Con muchos a la vez, ni siquiera le deja empezar.
        assert!(full("[CUDA @ 0x55] cu->cuCtxCreate(&hwctx->cuda_ctx, desired_flags, hwctx->internal->cuda_device) failed -> CUDA_ERROR_ALREADY_ACQUIRED: resource already acquired"));
        let broken = "[CUDA @ 0x55] cu->cuCtxCreate(&hwctx->cuda_ctx, desired_flags, hwctx->internal->cuda_device) failed -> CUDA_ERROR_UNKNOWN: unknown error";
        assert!(!full("[AVHWDeviceContext @ 0x55] Cannot load libcuda.so.1") && !full(broken), "si no funciona, no hay nada que esperar");
        assert!(!full("Impossible to convert between the formats supported by the filter 'graph -1 input from stream 0:0' and the filter 'auto_scale_0'"));
    }

    /// Llena la memoria de la GPU con vídeos a medio decodificar: los grandes, y otros como el que se prueba en lo que dejan libre.
    fn fill_the_gpu(paths: [&str; 2]) -> Vec<Decoder> {
        let mut held = Vec::new();
        for path in paths {
            let source = Source::probe(path).unwrap();
            let (w, h) = source.size;
            let s = stream(0.0, 1.0, 300, w, h, source);
            while let Some(dec) = Decoder::spawn(&decode_args(path, &s, 30.0, true), frame_bytes(&s, true)).ok().filter(|_| held.len() < 200) {
                let mut dec = dec;
                if dec.next_frame().unwrap().is_none() {
                    break;
                }
                held.push(dec);
            }
        }
        held
    }

    #[test]
    #[ignore = "necesita ffmpeg y una GPU NVIDIA"]
    fn con_la_gpu_llena_espera_y_si_no_se_libera_lo_dice() {
        let big = make("test-lleno.mp4", &["testsrc2=s=3840x2160:r=30:d=2", "-pix_fmt", "yuv420p", "-c:v", "libx264", "-preset", "ultrafast"]);
        let (waits, gives_up) = (make("test-espera.mp4", &["testsrc2=s=1920x1080:r=30:d=1", "-pix_fmt", "yuv420p"]), make("test-desiste.mp4", &["testsrc2=s=1920x1080:r=30:d=1", "-pix_fmt", "yuv420p"]));
        let alone = frames(&waits, 0.0, 5, 1280, 720);

        let held = fill_the_gpu([&big, &waits]);
        let freed = thread::spawn(move || {
            thread::sleep(Duration::from_millis(400));
            drop(held);
        });
        let got = frames(&waits, 0.0, 5, 1280, 720);
        freed.join().unwrap();
        assert!(got.iter().zip(&alone).all(|(a, b)| a.as_ref().unwrap() == b.as_ref().unwrap()) && got.len() == 5, "los mismos píxeles que a solas");
        assert_eq!(said("test-espera.mp4"), "");

        let held = fill_the_gpu([&big, &waits]);
        assert_eq!(frames(&gives_up, 0.0, 5, 1280, 720).len(), 5);
        assert!(said("test-desiste.mp4").contains("is decoded on the CPU, which is slower: the GPU has no room left for it"), "{}", said("test-desiste.mp4"));
        drop(held);
        let s = stream(0.0, 1.0, 5, 1280, 720, Source::probe(&gives_up).unwrap());
        assert!(Frames::open(&gives_up, &s, 30.0).unwrap().gpu, "la próxima vez vuelve a probar con la GPU");
    }

    #[test]
    #[ignore = "necesita ffmpeg"]
    fn un_video_sano_a_23_976_no_esta_danado() {
        let path = make("test-coverr.mp4", &["testsrc2=s=640x360:r=24000/1001:d=6", "-pix_fmt", "yuv420p", "-video_track_timescale", "15360"]);
        let source = Source::probe(&path).unwrap();
        let every = Stream { step: 0, ..from_frame(&stream(0.0, 1.0, 1, 640, 360, source.clone()), 0, i32::MAX as usize, source.fps) }; // como skim.rs
        assert_eq!(Frames::open(&path, &every, source.fps).unwrap().count(), 144);
        assert_eq!(said("test-coverr.mp4"), "");
    }

    #[test]
    #[ignore = "necesita ffmpeg"]
    fn los_fotogramas_b_de_mpeg4_salen_bien() {
        let path = make("test-xvid.avi", &["testsrc2=s=640x360:r=30:d=2", "-pix_fmt", "yuv420p", "-c:v", "mpeg4", "-vtag", "xvid", "-bf", "2", "-q:v", "2"]);
        let got = frames(&path, 1.0, 25, 640, 360);
        let s = stream(1.0, 1.0, 25, 640, 360, Source::probe(&path).unwrap());
        let mut cpu = Decoder::spawn(&decode_args(&path, &s, 30.0, false), frame_bytes(&s, false)).unwrap();
        for (i, got) in got.iter().enumerate() {
            let (got, cpu) = (got.as_ref().unwrap(), cpu.next_frame().unwrap().unwrap());
            let far = got.iter().zip(&cpu).filter(|(a, b)| a.abs_diff(**b) > 40).count();
            assert!(far < 200, "el fotograma {i} tiene {far} valores de otro");
        }
        assert!(said("test-xvid.avi").contains("B-frames of MPEG-4"), "{}", said("test-xvid.avi"));
    }

    #[test]
    #[ignore = "necesita ffmpeg y una GPU NVIDIA"]
    fn cada_pixel_conserva_su_color_si_el_archivo_lo_tiene() {
        const W: usize = 256;
        const H: usize = 160;
        // Una columna azul y otra roja, y lo mismo en las filas: en NV12 todo saldría morado. En 4:2:2, de dos en dos columnas.
        let film = |pixels: &str| format!("nullsrc=s={W}x{H}:r=30:d=0.3,format={pixels},geq=lum=100*{0}:cb='if(mod(X,2),60,200)*{0}':cr='if(mod(Y,2),70,190)*{0}'", if pixels.ends_with("10le") { 4 } else { 1 });
        let mut on_gpu = 0;
        // NVDEC puede con el HEVC 4:4:4 y, según la GPU, con los 4:2:2.
        for (name, pixels, args) in [
            ("test-444.mp4", "yuv444p", &["-c:v", "libx264", "-qp", "0"][..]),
            ("test-444.mkv", "yuv444p10le", &["-c:v", "ffv1"]),
            ("test-444-hevc.mp4", "yuv444p", &["-c:v", "libx265", "-x265-params", "lossless=1:log-level=error"]),
            ("test-422.mp4", "yuv422p", &["-c:v", "libx264", "-qp", "0", "-bsf:v", "h264_metadata=chroma_sample_loc_type=0"]),
            ("test-422.mkv", "yuv422p10le", &["-c:v", "ffv1"]),
            ("test-422-hevc.mp4", "yuv422p10le", &["-c:v", "libx265", "-x265-params", "lossless=1:log-level=error"]),
        ] {
            let path = make(name, &[&[film(pixels).as_str(), "-pix_fmt", pixels][..], args].concat());
            let s = stream(0.0, 1.0, 5, W as u32, H as u32, Source::probe(&path).unwrap());
            let size = if s.source.deep { 2 } else { 1 };
            assert_eq!([true, false].map(|gpu| frame_bytes(&s, gpu)), [3, if s.source.pairs { 2 } else { 3 }].map(|n| W * H * n * size), "{name}");
            for gpu in [true, false] {
                let mut dec = Decoder::spawn(&decode_args(&path, &s, 30.0, gpu), frame_bytes(&s, gpu)).unwrap();
                let Some(frame) = dec.next_frame().unwrap() else {
                    assert!(gpu, "{name}");
                    continue;
                };
                on_gpu += gpu as usize;
                let wide = if pixels.starts_with("yuv422") { 2 } else { 1 };
                for (x, y) in [(20, 10), (21, 10), (22, 11), (23, 12), (24, 13), (201, 100)] {
                    let half = paired(&s, gpu) as usize + 1; // U y V, a la mitad de ancho
                    let got = [0, 1, 2].map(|k| if k == 0 { y * W + x } else { W * H + ((k - 1) * H + y) * (W / half) + x / half }).map(|i| frame[i * size + size - 1] as i32);
                    let want = [100, if x / wide % 2 == 1 { 60 } else { 200 }, if y % 2 == 1 { 70 } else { 190 }];
                    assert!(got.iter().zip(want).all(|(a, b)| (a - b).abs() <= 1), "{name}, en la GPU {gpu}, ({x}, {y}): {got:?}, no {want:?}");
                }
            }
            assert_eq!(frames(&path, 0.0, 5, W as u32, H as u32).len(), 5, "{name}");
        }
        assert!(on_gpu > 0);
    }

    #[test]
    #[ignore = "necesita ffmpeg con libvpx-vp9"]
    fn la_transparencia_llega_premultiplicada() {
        let path = make("test-alfa.webm", &["color=c=0xff8000@0.5:s=64x64:r=30:d=0.2,format=yuva420p", "-c:v", "libvpx-vp9", "-crf", "5", "-b:v", "0", "-colorspace", "bt709"]);
        let got = frames(&path, 0.0, 3, 64, 64);
        let p = &got[1].as_ref().unwrap()[8000..8004];
        // El conversor de color de lavfi codifica con BT.601: basta con ver que el alfa está y que el rojo no lo supera.
        assert!((p[3] as i32 - 128).abs() <= 2 && (p[0] as i32 - 128).abs() <= 6 && p[2] < 12, "{p:?}");
        assert!(said("test-alfa.webm").contains("it has transparency"));
    }

    #[test]
    #[ignore = "necesita ffmpeg"]
    fn avisa_de_un_video_cortado_y_falla_con_uno_que_no_se_puede_leer() {
        let whole = make("test-entero.mp4", &["testsrc2=s=320x240:r=30:d=3", "-pix_fmt", "yuv420p", "-movflags", "+faststart"]);
        let bytes = std::fs::read(&whole).unwrap();
        let cut = whole.replace("entero", "cortado");
        std::fs::write(&cut, &bytes[..bytes.len() / 2]).unwrap();
        let got = frames(&cut, 0.0, 90, 320, 240).into_iter().filter(|f| f.is_ok()).count();
        assert!((10..85).contains(&got), "{got}");
        assert!(said("test-cortado.mp4").contains("is cut short"), "{}", said("test-cortado.mp4"));
        let cut_third = cut.replace("cortado", "tercio");
        std::fs::copy(&cut, &cut_third).unwrap();
        let third = Stream { step: 3, ..stream(0.0, 1.0, 30, 320, 240, Source::probe(&cut_third).unwrap()) };
        assert!(Frames::open(&cut_third, &third, 10.0).unwrap().count() < 28);
        assert!(said("test-tercio.mp4").contains("is cut short"), "de cada tres fotogramas, uno");
        assert_eq!(frames(&whole, 0.0, 200, 320, 240).len(), 90, "un plano más largo que su vídeo no es un corte");
        assert_eq!(said("test-entero.mp4"), "");
        let text = whole.replace("entero.mp4", "texto.mp4");
        std::fs::write(&text, "no es un vídeo").unwrap();
        assert!(Source::probe(&text).unwrap_err().to_string().contains("could not read the video"));
    }

    #[test]
    #[ignore = "necesita un ffmpeg que lea los WebP animados"]
    fn un_webp_animado_se_lee_sin_buscar_en_el() {
        let path = make("test-animado.webp", &["color=c=black:s=64x64:r=10:d=2,format=yuva420p,geq=lum='20+N*8':cb=128:cr=128:a=255", "-c:v", "libwebp_anim", "-lossless", "1"]);
        let at = |start: f64| frames(&path, start, 10, 64, 64).iter().map(|f| f.as_ref().unwrap()[8000]).collect::<Vec<_>>();
        let (first, later) = (at(0.0), at(1.0));
        assert!(first.len() == 10 && later[0] > first[9], "{first:?} {later:?}");
        assert_eq!(at(9.0)[0], at(1.9)[0], "después del final, el último");
    }

    #[test]
    #[ignore = "necesita ffmpeg"]
    fn en_cada_instante_se_ve_el_ultimo_fotograma_que_ha_llegado() {
        // Cada fotograma tiene su luma: 20 + su número.
        let luma = |r: &str| format!("color=c=black:s=64x64:r={r}:d=3,format=yuv420p,geq=lum='20+N':cb=128:cr=128");
        let level = |f: &anyhow::Result<Vec<u8>>| f.as_ref().unwrap()[2000] as i32 - 20;
        let at = |path: &str, start: f64| frames(path, start, 30, 64, 64).iter().map(level).collect::<Vec<_>>();
        let sound = make("test-tono.wav", &["sine=d=3"]);
        let late = make("test-tarde.mkv", &[&luma("30"), "-c:v", "ffv1", "-output_ts_offset", "0.5"]);
        let both = late.replace("tarde", "tarde-av");
        assert!(Command::new("ffmpeg").args(["-v", "error", "-y", "-i", &sound, "-copyts", "-i", &late, "-map", "0:a", "-map", "1:v", "-c:v", "copy", &both]).status().unwrap().success());
        let got = at(&both, 0.0);
        assert_eq!((got[0], got[14], got[16], got[29]), (0, 0, 1, 14), "hasta 0,5 s se ve el primero");
        assert_eq!(at(&both, 1.0)[0], 15);
        // De 60 fps solo quedan los fotogramas 0, 40, 50, 100...: en 1 s se ve el 50.
        let uneven = make("test-irregular.mkv", &[&format!("{},select='eq(n,0)+eq(n,40)+eq(n,50)+gte(n,100)'", luma("60")), "-fps_mode", "vfr", "-c:v", "ffv1"]);
        let got = at(&uneven, 1.0);
        assert_eq!((got[0], got[19], got[20], got[21]), (50, 50, 100, 102));
        // Con otros fps, lo mismo que vería un reproductor, empiece donde empiece el plano.
        for file in ["test-24.mkv", "test-24.avi", "test-24.mov"] {
            let film = make(file, &[&luma("24"), "-c:v", "ffv1"]);
            let whole = at(&film, 0.0);
            assert_eq!(whole, (0..30).map(|k| k * 24 / 30).collect::<Vec<_>>(), "{file}");
            for k in [1, 7, 13] {
                assert_eq!(at(&film, k as f64 / 30.0)[..10], whole[k..k + 10], "{file} desde el fotograma {k}");
            }
            let fast = stream(0.0, 1.5, 30, 64, 64, Source::probe(&film).unwrap());
            let got: Vec<_> = Frames::open(&film, &fast, 30.0).unwrap().map(|f| level(&f)).collect();
            assert_eq!(got, (0..30).map(|k| k * 36 / 30).collect::<Vec<_>>(), "{file} a 1,5x");
        }
        // Sin índice: el fotograma clave anterior está 6 s antes.
        let ts = make("test-sin-indice.ts", &["color=c=black:s=320x240:r=30:d=9,format=yuv420p,geq=lum='16+219*mod(floor(N/pow(2,floor(X/40))),2)':cb=128:cr=128", "-c:v", "libx264", "-g", "999", "-crf", "12"]);
        let code = |f: &[u8]| (0..8).map(|b| ((f[120 * 320 + b * 40 + 20] > 127) as usize) << b).sum::<usize>();
        let got: Vec<_> = frames(&ts, 6.0, 3, 320, 240).into_iter().map(|f| code(&f.unwrap())).collect();
        assert_eq!(got, [180, 181, 182]);
        assert_eq!(said("test-sin-indice.ts"), "");
    }

    #[test]
    #[ignore = "necesita ffmpeg"]
    fn un_plano_con_momentos_ensena_el_fotograma_de_cada_uno() {
        let luma = |r: &str| format!("color=c=black:s=64x64:r={r}:d=3,format=yuv420p,geq=lum='20+N':cb=128:cr=128");
        let shown = |path: &str, times: &[f64]| {
            let s = Stream { times: Some(times.to_vec()), ..stream(0.0, 1.0, times.len(), 64, 64, Source::probe(path).unwrap()) };
            let mut all: Vec<i32> = vec![];
            play(path, &s, 30.0, |f| {
                all.push(f.unwrap().fresh.first().map_or(-1, |(_, f)| f[2000] as i32 - 20));
                true
            });
            all
        };
        for file in ["test-ritmo.mkv", "test-ritmo.avi", "test-ritmo.mov"] {
            let path = make(file, &[&luma("25"), "-c:v", "ffv1"]);
            // 25 fps: 1,0 s es el fotograma 25; 1,05, el 26; 1,3, el 32.
            assert_eq!(shown(&path, &[1.0, 1.05, 1.07, 1.3]), [25, 26, -1, 32], "{file}");
            assert_eq!(shown(&path, &[1.3, 1.05, 1.07, 1.0]), [32, 26, -1, 25], "{file} hacia atrás");
            assert_eq!(shown(&path, &[2.9, 2.96, 3.1, 4.0]), [72, 74], "{file}: al acabarse se queda en el último");
            assert_eq!(shown(&path, &[5.0, 5.1]), [74], "{file}: después del final");
        }
        // Una pista que empieza tarde, y otra sin un ritmo fijo (de 60 fps, los fotogramas 0, 40, 50, 100...).
        let late = make("test-ritmo-tarde.mkv", &["sine=d=3", "-itsoffset", "0.5", "-f", "lavfi", "-i", &luma("30"), "-c:v", "ffv1", "-c:a", "pcm_s16le"]);
        assert_eq!(shown(&late, &[0.0, 0.4, 0.55, 1.0, 1.5]), [0, -1, 1, 15, 30]);
        let uneven = make("test-ritmo-irregular.mkv", &[&format!("{},select='eq(n,0)+eq(n,40)+eq(n,50)+gte(n,100)'", luma("60")), "-fps_mode", "vfr", "-c:v", "ffv1"]);
        assert_eq!(shown(&uneven, &[0.5, 0.7, 1.0, 1.7]), [0, 40, 50, 102]);
    }

    #[test]
    #[ignore = "necesita ffmpeg"]
    fn un_plano_suave_da_los_dos_fotogramas_entre_los_que_cae() {
        let luma = |r: &str| format!("color=c=black:s=64x64:r={r}:d=3,format=yuv420p,geq=lum='20+N':cb=128:cr=128");
        // Lo que se ve en cada fotograma de la salida, según lo que hay en las dos texturas: el 10,25 es una cuarta parte del 10 al 11.
        let seen = |path: &str, s: Stream| {
            let look = crate::source::Look { smooth: true, ..Default::default() };
            let s = Stream { smooth: true, w: 64, h: 64, source: Arc::new(Source::open(path, look).unwrap()), ..s };
            let (mut textures, mut all) = ([0i32; 2], vec![]);
            play(path, &s, 50.0, |t| {
                let t = t.unwrap();
                t.fresh.iter().for_each(|(lane, f)| textures[*lane] = f[2000] as i32 - 20);
                let (a, b) = (textures[t.lane] as f32, textures[1 - t.lane] as f32);
                all.push(((if t.show.toward > 0.0 { a + (b - a) * t.show.toward } else { a }) * 100.0).round() / 100.0);
                true
            });
            all
        };
        let slow = |start: f64, rate: f64, frames: usize| Stream { src_start_sec: start, rate, frames, ..Default::default() };
        for file in ["test-suave.mkv", "test-suave.avi", "test-suave.mov"] {
            let path = make(file, &[&luma("25"), "-c:v", "ffv1"]);
            assert_eq!(seen(&path, slow(1.0, 0.5, 6)), [25.0, 25.25, 25.5, 25.75, 26.0, 26.25], "{file}");
            assert_eq!(seen(&path, slow(1.0, 1.0, 4)), [25.0, 25.5, 26.0, 26.5], "{file}: 25 fps en un vídeo de 50");
            assert_eq!(seen(&path, slow(2.94, 0.5, 6)), [73.5, 73.75, 74.0], "{file}: del último no se pasa");
            assert_eq!(seen(&path, Stream { times: Some(vec![1.3, 1.05, 1.03, 1.0]), ..slow(0.0, 1.0, 4) }), [32.5, 26.25, 25.75, 25.0], "{file} hacia atrás");
        }
        // Uno sin un ritmo fijo: de 60 por segundo, se quedan los fotogramas 60, 63, 65, 68, 70...
        let uneven = make("test-suave-irregular.mkv", &[&format!("{},select='not(mod(n,5))+not(mod(n-3,5))'", luma("60")), "-fps_mode", "vfr", "-c:v", "ffv1"]);
        let got = seen(&uneven, slow(1.0, 0.5, 7));
        assert!(got.iter().zip([60.0, 60.6, 61.2, 61.8, 62.4, 63.0, 63.6]).all(|(a, b)| (a - b).abs() < 0.05), "{got:?}");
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
        let s = |start: f64| stream(start, 1.0, 999, 320, 240, Source::probe(path).unwrap());
        let all = |start: f64| {
            let mut dec = Decoder::spawn(&decode_args(path, &s(start), 30.0, true), nv12_size(320, 240)).unwrap();
            std::iter::from_fn(|| dec.next_frame().unwrap()).collect::<Vec<_>>()
        };
        let whole = all(0.0);
        assert_eq!((whole.len(), all(2.0).len()), (30, 0), "tras el final, ffmpeg no da nada");
        assert!(ending(path, &s(2.0), 30.0, true).as_ref() == whole.last(), "no es el último");
        assert!(ending("no-existe.mp4", &s(0.0), 30.0, true).is_none());
        assert!(frames(path, 2.0, 5, 320, 240).pop().unwrap().ok().as_ref() == whole.last());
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
