//! Mezcla del audio: ffmpeg decodifica cada archivo a PCM estéreo de 48 kHz y aquí se suman los tramos, cada uno en su sitio y con
//! su volumen. Con un grafo de filtros (atrim + adelay + amix), 260 tramos en 10 minutos tardaban 50 s; así, 5.

use crate::export::Sound;
use crate::feed::{Aborted, Cancel};
use crate::ffmpeg::{self, strings};
use crate::layout::{Audio, Clip, Volume};
use crate::probe::{ahead, probe};
use std::io::Read;
use std::process::{Command, Stdio};

const RATE: f64 = 48000.0;
/// Se mezcla por ventanas de 10 minutos (230 MB) para que la memoria no crezca con la duración del vídeo.
const WINDOW: usize = 600 * RATE as usize;
/// PCM estéreo f32 que se lee de ffmpeg de una vez.
const BLOCK: usize = 1 << 18;

fn sample(sec: f64) -> usize {
    (sec * RATE).round() as usize
}

/// Tramos que salen de una misma decodificación: un archivo a una velocidad.
struct Source<'a> {
    file: &'a str,
    channels: u32,
    /// Segundos del archivo que ffmpeg se salta al leer solo el sonido.
    late: f64,
    rate: f64,
    preserve_pitch: bool,
    /// Segundo del archivo en el que empieza lo que se decodifica.
    seek: f64,
    clips: Vec<&'a Clip>,
}

/// Agrupa los tramos por archivo y velocidad. `channels(archivo)` da sus canales de audio, 0 si no tiene sonido, y lo que se retrasa.
fn sources(audio: &Audio, channels: impl Fn(&str) -> anyhow::Result<(u32, f64)>) -> anyhow::Result<Vec<Source<'_>>> {
    let mut known = std::collections::HashMap::new();
    let mut out: Vec<Source> = Vec::new();
    for c in &audio.clips {
        let file = c.file.as_deref().unwrap_or(&audio.file);
        if !known.contains_key(file) {
            known.insert(file, channels(file)?);
        }
        let (channels, late) = known[file];
        if channels == 0 {
            continue;
        }
        // Uno que cambia de velocidad se decodifica a la suya, solo para él.
        if let Some(times) = &c.times {
            let seek = times.iter().map(|p| p[1]).fold(f64::INFINITY, f64::min).max(0.0);
            out.push(Source { file, channels, late, rate: 1.0, preserve_pitch: c.preserve_pitch, seek, clips: vec![c] });
            continue;
        }
        let same = |s: &&mut Source| s.file == file && s.clips[0].times.is_none() && s.rate == c.rate && (c.rate == 1.0 || s.preserve_pitch == c.preserve_pitch);
        match out.iter_mut().find(same) {
            Some(s) => {
                s.seek = s.seek.min(c.src_start_sec);
                s.clips.push(c);
            }
            None => out.push(Source { file, channels, late, rate: c.rate, preserve_pitch: c.preserve_pitch, seek: c.src_start_sec, clips: vec![c] }),
        }
    }
    Ok(out)
}

fn probed<'a>(root: &str, audio: &'a Audio) -> anyhow::Result<Vec<Source<'a>>> {
    let at = |file: &str| ffmpeg::media_path(root, file);
    ahead(audio.clips.iter().map(|c| at(c.file.as_deref().unwrap_or(&audio.file))).collect());
    sources(audio, |file| probe_channels(&at(file)))
}

/// Muestras de la mezcla: hasta donde llega el último tramo.
fn length(sources: &[Source]) -> usize {
    sources.iter().flat_map(|s| &s.clips).map(|c| sample(c.from_sec + c.duration_sec)).max().unwrap_or(0)
}

/// Mezcla el audio de un layout en `out`, con el códec y la duración de `sound`; false si no hay nada que suene (vídeos sin
/// pista de sonido) y no se ha pedido silencio. `extra`: más argumentos de salida.
pub fn mix(root: &str, audio: Option<&Audio>, out: &str, sound: &Sound, extra: &[String], cancel: &Cancel) -> anyhow::Result<bool> {
    let sources = audio.map_or(Ok(vec![]), |a| probed(root, a))?;
    let heard = length(&sources);
    if heard == 0 && !sound.silence {
        return Ok(false);
    }
    let len = sound.seconds.map_or(heard, sample);
    let mut args = strings(&["-v", "error", "-y", "-f", "f32le", "-ar", "48000", "-ac", "2", "-i", "-"]);
    args.extend(sound.args());
    args.extend_from_slice(extra);
    args.push(out.into());
    let mut enc = ffmpeg::Encoder::spawn(&args)?;
    for start in (0..len).step_by(WINDOW) {
        let mut pcm = vec![0f32; WINDOW.min(len - start) * 2];
        for s in &sources {
            s.add_to(&mut pcm, start, root, cancel)?;
        }
        enc.write(bytemuck::cast_slice(&pcm))?;
    }
    enc.finish(cancel)?;
    Ok(true)
}

/// Muestras [start, start + samples) de la mezcla de un layout, en estéreo f32 de 48 kHz (la vista previa la pide por tramos).
pub fn window(root: &str, audio: &Audio, start: usize, samples: usize) -> anyhow::Result<Vec<f32>> {
    let mut pcm = vec![0f32; samples * 2];
    for s in &probed(root, audio)? {
        s.add_to(&mut pcm, start, root, &Cancel::default())?;
    }
    Ok(pcm)
}

impl Source<'_> {
    /// Suma a `pcm`, que empieza en la muestra `start` de la mezcla, lo que suena en él de estos tramos.
    fn add_to(&self, pcm: &mut [f32], start: usize, root: &str, cancel: &Cancel) -> anyhow::Result<()> {
        let end = start + pcm.len() / 2;
        if let Some(times) = &self.clips[0].times {
            return self.add_ramp(pcm, start, root, times);
        }
        // De cada tramo: su inicio en la mezcla y en lo decodificado, y qué muestras suyas caen en esta ventana.
        let spans: Vec<_> = self
            .clips
            .iter()
            .filter_map(|c| {
                let (at, until) = (sample(c.from_sec), sample(c.from_sec + c.duration_sec));
                let (lo, hi) = (at.max(start), until.min(end));
                (lo < hi).then(|| (c, at, sample((c.src_start_sec - self.seek) / self.rate), lo - at, hi - at))
            })
            .collect();
        let Some(need) = spans.iter().map(|(_, _, src, _, hi)| src + hi).max() else { return Ok(()) };
        let mut child = Command::new("ffmpeg").args(self.decode_args(root, need)).stdout(Stdio::piped()).spawn()?;
        let mut stdout = child.stdout.take().unwrap();
        let mut block = Vec::with_capacity(BLOCK);
        let mut pos = 0usize;
        loop {
            if cancel.is_set() {
                let _ = child.kill();
                child.wait()?;
                return Err(Aborted.into());
            }
            block.clear();
            (&mut stdout).take(BLOCK as u64).read_to_end(&mut block)?;
            let decoded: Vec<[f32; 2]> = block.chunks_exact(8).map(bytemuck::pod_read_unaligned).collect();
            if decoded.is_empty() {
                break;
            }
            for &(c, at, src, lo, hi) in &spans {
                let (a, b) = (lo.max(pos.saturating_sub(src)), hi.min((pos + decoded.len()).saturating_sub(src)));
                if a >= b {
                    continue;
                }
                let heard = &decoded[src + a - pos..src + b - pos];
                for ((out, v), gain) in pcm[(at + a - start) * 2..].chunks_exact_mut(2).zip(heard).zip(Gain::new(&c.volume, a)) {
                    out[0] += v[0] * gain;
                    out[1] += v[1] * gain;
                }
            }
            pos += decoded.len();
        }
        let status = child.wait()?;
        anyhow::ensure!(status.success(), "ffmpeg could not decode the audio of {} ({status})", self.file);
        Ok(())
    }

    /// Lo mismo, de un tramo que cambia de velocidad.
    fn add_ramp(&self, pcm: &mut [f32], start: usize, root: &str, times: &[[f64; 2]]) -> anyhow::Result<()> {
        let c = self.clips[0];
        let (at, until) = (sample(c.from_sec), sample(c.from_sec + c.duration_sec));
        let (lo, hi) = (at.max(start), until.min(start + pcm.len() / 2));
        if lo >= hi {
            return Ok(());
        }
        let last = times.iter().map(|p| p[1]).fold(0.0, f64::max);
        let need = sample((last - self.seek).max(0.0)) + 2 * GRAIN;
        let done = Command::new("ffmpeg").args(self.decode_args(root, need)).stderr(Stdio::inherit()).output()?;
        anyhow::ensure!(done.status.success(), "ffmpeg could not decode the audio of {} ({})", self.file, done.status);
        let src: Vec<[f32; 2]> = done.stdout.chunks_exact(8).map(bytemuck::pod_read_unaligned).collect();
        let heard = if self.preserve_pitch { stretch } else { tape }(&src, |i| (along(times, i as f64 / RATE) - self.seek) * RATE, lo - at, hi - at);
        for ((out, v), gain) in pcm[(lo - start) * 2..].chunks_exact_mut(2).zip(heard).zip(Gain::new(&c.volume, lo - at)) {
            out[0] += v[0] * gain;
            out[1] += v[1] * gain;
        }
        Ok(())
    }

    /// Decodifica `samples` muestras (a la salida, ya con la velocidad) desde `seek` como f32 estéreo de 48 kHz por stdout.
    fn decode_args(&self, root: &str, samples: usize) -> Vec<String> {
        let ext = self.file.rsplit('.').next().unwrap_or("").to_lowercase();
        // Con índice se salta directo a `seek`; en los demás formatos esa búsqueda es una estimación y se lee desde el principio.
        let indexed = self.seek > 0.0 && ["mp4", "m4v", "m4a", "mov", "mkv", "webm"].contains(&ext.as_str());
        let start = if indexed { 0.0 } else { self.seek - self.late };
        let seconds = samples as f64 / RATE;
        let mut f = vec![
            // El remuestreo y atempo miran más allá de cada muestra: se les da algo más de fuente y se corta a la salida.
            format!("atrim=start={}:end={}", start.max(0.0), start + seconds * self.rate + 0.2),
            // Restar el inicio pedido, y no el primer instante con sonido, conserva el hueco de una pista que empieza tarde.
            format!("asetpts=PTS{:+}/TB,aresample=48000:async=1:first_pts=0", -start),
            // De mono a estéreo, ffmpeg baja 3 dB; aquí el sonido va entero a los dos canales, como en un navegador.
            match self.channels {
                1 => "pan=stereo|c0=c0|c1=c0",
                2 => "aformat=channel_layouts=stereo",
                // La suma de varios canales en f32 pasaría de 1 y saturaría.
                _ => "aresample=ochl=stereo:rematrix_maxval=1",
            }
            .to_string(),
        ];
        if self.rate != 1.0 {
            f.push(if self.preserve_pitch { tempo(self.rate) } else { format!("asetrate={},aresample=48000", (RATE * self.rate).round()) });
        }
        f.push(format!("atrim=end_sample={samples}"));
        let mut args = strings(&["-v", "error"]);
        if indexed {
            args.extend(["-ss".into(), self.seek.to_string()]);
        }
        args.extend(["-i".into(), crate::ffmpeg::media_path(root, &self.file)]);
        args.extend(strings(&["-map", "0:a:0", "-af", &f.join(","), "-f", "f32le", "-"]));
        args
    }
}

/// Lo que vale en `t` una línea quebrada; fuera de ella, el extremo.
fn along(points: &[[f64; 2]], t: f64) -> f64 {
    let k = points.partition_point(|p| p[0] <= t);
    match (k.checked_sub(1).map(|k| points[k]), points.get(k)) {
        (Some([t0, v0]), Some([t1, v1])) => v0 + (v1 - v0) * (t - t0) / (t1 - t0),
        (Some([_, v]), None) | (None, Some(&[_, v])) => v,
        (None, None) => 0.0,
    }
}

/// Las muestras `lo..hi` de un sonido que lee `src` en `pos(i)`, como una cinta: el tono sube y baja con la velocidad.
fn tape(src: &[[f32; 2]], pos: impl Fn(usize) -> f64, lo: usize, hi: usize) -> Vec<[f32; 2]> {
    let at = |p: f64| {
        let (k, t) = (p.floor(), p.fract() as f32);
        let get = |k: f64| if k < 0.0 { [0.0; 2] } else { src.get(k as usize).copied().unwrap_or([0.0; 2]) };
        let (a, b) = (get(k), get(k + 1.0));
        [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t]
    };
    (lo..hi)
        .map(|i| {
            // Deprisa, cada muestra es la media de lo que recorre: así no aparecen agudos que no estaban.
            let (p, step) = (pos(i), pos(i + 1) - pos(i));
            let n = (step.abs().ceil() as usize).clamp(1, 32);
            let sum = (0..n).map(|k| at(p + step * k as f64 / n as f64)).fold([0.0; 2], |s, v| [s[0] + v[0], s[1] + v[1]]);
            sum.map(|v| v / n as f32)
        })
        .collect()
}

/// Muestras de cada trozo de `stretch`, y cuánto se puede mover para que encaje con el anterior.
const GRAIN: usize = 2048;
const SEEK: isize = 480;

/// Como `tape`, pero con el tono de la fuente: trozos a su velocidad, solapados por la mitad, cada uno donde mejor sigue al anterior.
fn stretch(src: &[[f32; 2]], pos: impl Fn(usize) -> f64, lo: usize, hi: usize) -> Vec<[f32; 2]> {
    let hop = GRAIN / 2;
    let get = |k: isize| usize::try_from(k).ok().and_then(|k| src.get(k)).copied().unwrap_or([0.0; 2]);
    let mono = |k: isize| get(k).iter().sum::<f32>();
    let mut out = vec![[0f32; 2]; hi - lo];
    let mut before: Option<isize> = None;
    // El primer trozo empieza medio antes: la salida es la suma de dos en todas partes.
    for g in 0..=hi.div_ceil(hop) {
        let begin = g as isize * hop as isize - hop as isize;
        let want = pos(g * hop).round() as isize - hop as isize;
        let from = match before.map(|b| b + hop as isize) {
            None => want,
            Some(next) if next == want => want,
            Some(next) => {
                let like = |d: isize, step: usize| (0..hop as isize).step_by(step).map(|k| mono(want + d + k) * mono(next + k)).sum::<f32>();
                let best = |ds: &mut dyn Iterator<Item = isize>, step| ds.map(|d| (d, like(d, step))).fold((0, f32::MIN), |a, b| if b.1 > a.1 { b } else { a }).0;
                let near = best(&mut (-SEEK..=SEEK).step_by(6), 8);
                want + best(&mut (near - 5..=near + 5), 2)
            }
        };
        before = Some(from);
        for k in 0..GRAIN as isize {
            let Some(o) = usize::try_from(begin + k).ok().and_then(|i| i.checked_sub(lo)).and_then(|i| out.get_mut(i)) else { continue };
            let w = 0.5 - 0.5 * (std::f32::consts::TAU * (k as f32 + 0.5) / GRAIN as f32).cos();
            let v = get(from + k);
            *o = [o[0] + v[0] * w, o[1] + v[1] * w];
        }
    }
    out
}

/// Cambio de velocidad sin cambiar el tono; atempo mezcla bien entre 0,5 y 2, y fuera de ahí se encadena.
fn tempo(rate: f64) -> String {
    if (0.5..=2.0).contains(&rate) {
        return format!("atempo={rate}");
    }
    let half = tempo(rate.sqrt());
    format!("{half},{half}")
}

/// Volumen de un tramo muestra a muestra: recto entre los puntos de la curva y constante fuera de ellos.
struct Gain<'a> {
    points: &'a [[f64; 2]],
    level: f64,
    i: usize,
    /// Primer punto que queda por delante de la muestra `i`.
    next: usize,
}

impl<'a> Gain<'a> {
    fn new(volume: &'a Volume, i: usize) -> Self {
        let (points, level): (&[_], _) = match volume {
            Volume::Level(v) => (&[], *v),
            Volume::Curve(points) => (points, 1.0),
        };
        Self { points, level, i, next: points.partition_point(|p| p[0] <= i as f64 / RATE) }
    }
}

impl Iterator for Gain<'_> {
    type Item = f32;

    fn next(&mut self) -> Option<f32> {
        if self.points.is_empty() {
            return Some(self.level as f32);
        }
        let t = self.i as f64 / RATE;
        self.i += 1;
        while self.points.get(self.next).is_some_and(|p| p[0] <= t) {
            self.next += 1;
        }
        Some(match (self.next.checked_sub(1).map(|k| self.points[k]), self.points.get(self.next)) {
            (Some([t0, v0]), Some([t1, v1])) => v0 + (v1 - v0) * (t - t0) / (t1 - t0),
            (Some([_, v]), None) | (None, Some(&[_, v])) => v,
            (None, None) => unreachable!(),
        } as f32)
    }
}

/// Canales de la primera pista de audio, o 0 si no hay ninguna, y cuánto empieza después que el archivo si ffmpeg quita ese hueco al
/// leer solo esa pista (MPEG-TS y PS).
fn probe_channels(path: &str) -> anyhow::Result<(u32, f64)> {
    let said = probe(path).map_err(|why| anyhow::anyhow!("could not read the audio of {path}: {why}"))?;
    let Some(track) = said["streams"].as_array().and_then(|all| all.iter().find(|s| s["codec_type"] == "audio")) else { return Ok((0, 0.0)) };
    let file = &said["format"];
    let start = |v: &serde_json::Value| v["start_time"].as_str().and_then(|s| s.parse::<f64>().ok());
    let late = match (start(track), start(file), file["format_name"].as_str()) {
        (Some(t), Some(f), Some("mpegts" | "mpeg")) => (t - f).max(0.0),
        _ => 0.0,
    };
    Ok((track["channels"].as_u64().unwrap_or(0) as u32, late))
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Audio de un layout a partir de su JSON, como lo recibe el motor.
    fn audio(json: serde_json::Value) -> Audio {
        serde_json::from_value(json).unwrap()
    }

    #[test]
    fn decodifica_una_vez_cada_archivo_y_velocidad() {
        let a = audio(serde_json::json!({ "file": "a.mp3", "clips": [
            { "fromSec": 0, "srcStartSec": 40, "durationSec": 9 },
            { "file": "b.mp4", "fromSec": 1, "srcStartSec": 3605, "durationSec": 2 },
            { "fromSec": 9, "srcStartSec": 5, "durationSec": 1, "preservePitch": false },
            { "file": "b.mp4", "fromSec": 4, "srcStartSec": 3600, "durationSec": 2 },
            { "fromSec": 9, "srcStartSec": 7, "durationSec": 1, "rate": 2 },
        ] }));
        let s = sources(&a, |f| Ok((if f == "a.mp3" { 1 } else { 2 }, 0.0))).unwrap();
        assert_eq!(s.iter().map(|s| (s.file, s.rate, s.seek, s.clips.len())).collect::<Vec<_>>(), [("a.mp3", 1.0, 5.0, 2), ("b.mp4", 1.0, 3600.0, 2), ("a.mp3", 2.0, 7.0, 1)]);
        let silent = |f: &str| Ok((if f == "a.mp3" { 0 } else { 2 }, 0.0));
        assert_eq!(sources(&a, silent).unwrap().len(), 1, "lo que no tiene pista de sonido no se abre");
    }

    #[test]
    fn busca_solo_en_los_contenedores_con_indice() {
        let args = |file: &str, channels| {
            let json = serde_json::json!({ "file": file, "clips": [{ "fromSec": 0, "srcStartSec": 3600, "durationSec": 2 }] });
            sources(&audio(json), |_| Ok((channels, 0.0))).unwrap()[0].decode_args("m", 96000).join(" ")
        };
        let mp4 = args("charla.MP4", 2);
        assert!(mp4.contains("-ss 3600 -i m/charla.MP4") && mp4.contains("atrim=start=0:end=2.2,") && mp4.contains("aformat=channel_layouts=stereo"), "{mp4}");
        // En un mp3 sin índice la búsqueda es una estimación: se lee desde el principio.
        let mp3 = args("voz.mp3", 1);
        assert!(!mp3.contains("-ss") && mp3.contains("atrim=start=3600:end=3602.2,") && mp3.contains("pan=stereo|c0=c0|c1=c0"), "{mp3}");
        assert!(mp3.ends_with("-f f32le -"), "{mp3}");
    }

    #[test]
    fn encadena_atempo_fuera_de_su_intervalo() {
        assert_eq!(tempo(1.5), "atempo=1.5");
        assert_eq!(tempo(4.0), "atempo=2,atempo=2");
        assert_eq!(tempo(0.25), "atempo=0.5,atempo=0.5");
        assert_eq!(tempo(3.0).matches("atempo=").count(), 2);
    }

    #[test]
    fn el_volumen_va_en_linea_recta_entre_puntos_y_se_queda_en_los_extremos() {
        let curve = Volume::Curve(vec![[1.0, 0.0], [2.0, 1.0], [2.0, 0.5], [4.0, 0.0]]);
        let at = |t: f64| Gain::new(&curve, (t * RATE) as usize).next().unwrap();
        assert_eq!([0.0, 1.0, 1.25, 2.0, 3.0, 9.0].map(at), [0.0, 0.0, 0.25, 0.5, 0.25, 0.0]);
        // Avanzar muestra a muestra da lo mismo que empezar en ella.
        let run: Vec<f32> = Gain::new(&curve, 0).take(5 * RATE as usize).collect();
        for t in [0.5, 1.5, 1.99, 2.5, 3.9, 4.5] {
            assert_eq!(run[(t * RATE) as usize], at(t));
        }
        assert_eq!(Gain::new(&Volume::Level(0.3), 7).next(), Some(0.3));
    }

    fn tmp(name: &str) -> String {
        format!("{}/target/test-{name}", env!("CARGO_MANIFEST_DIR"))
    }

    /// Crea un archivo de prueba con ffmpeg.
    fn make(args: &str, name: &str) {
        let mut a = strings(&["-v", "error", "-y"]);
        a.extend(args.split(' ').map(String::from));
        a.push(tmp(name));
        ffmpeg::run(&a, &Cancel::default()).unwrap();
    }

    /// Mezcla como el motor y devuelve el resultado decodificado (canal izquierdo, canal derecho).
    fn mixed(name: &str, json: serde_json::Value) -> [Vec<f32>; 2] {
        let out = tmp(&format!("{name}.m4a"));
        mix(&format!("{}/target", env!("CARGO_MANIFEST_DIR")), Some(&audio(json)), &out, &Sound::default(), &[], &Cancel::default()).unwrap();
        let raw = Command::new("ffmpeg").args(["-v", "error", "-i", &out, "-f", "f32le", "-ar", "48000", "-"]).output().unwrap().stdout;
        let s: Vec<f32> = raw.chunks_exact(4).map(|b| f32::from_le_bytes(b.try_into().unwrap())).collect();
        [0, 1].map(|c| s.iter().skip(c).step_by(2).copied().collect())
    }

    /// Amplitud del tono de `hz` en los 50 ms alrededor de `t` segundos.
    fn tone(s: &[f32], t: f64, hz: f64) -> f64 {
        let n = RATE as usize / 20;
        let a = (t * RATE) as usize - n / 2;
        let (mut re, mut im) = (0.0, 0.0);
        for i in 0..n {
            let x = s.get(a + i).copied().unwrap_or(0.0) as f64;
            let w = std::f64::consts::TAU * hz * i as f64 / RATE;
            re += x * w.cos();
            im += x * w.sin();
        }
        (re * re + im * im).sqrt() * 2.0 / n as f64
    }

    fn near(got: f64, want: f64, what: &str) {
        assert!((got - want).abs() < 0.015, "{what}: {got:.4}, se esperaba {want}");
    }

    #[test]
    fn un_sonido_a_la_velocidad_de_la_fuente_queda_igual() {
        let src: Vec<[f32; 2]> = (0..9000).map(|i| [(i as f32 * 0.05).sin(), (i as f32 * 0.013).cos()]).collect();
        let pos = |i: usize| i as f64 + 500.0;
        for (name, got) in [("cinta", tape(&src, pos, 100, 7000)), ("tono", stretch(&src, pos, 100, 7000))] {
            assert_eq!(got.len(), 6900);
            assert!(got.iter().zip(&src[600..]).all(|(a, b)| (a[0] - b[0]).abs() < 1e-3 && (a[1] - b[1]).abs() < 1e-3), "{name}");
        }
        assert_eq!([-1.0, 0.5, 1.0, 3.0, 9.0].map(|t| along(&[[0.0, 5.0], [1.0, 7.0], [4.0, 1.0]], t)), [5.0, 6.0, 7.0, 3.0, 1.0]);
    }

    #[test]
    #[ignore = "necesita ffmpeg"]
    fn un_tramo_que_cambia_de_velocidad_con_su_tono_o_como_una_cinta() {
        // 440 Hz los 3 primeros segundos y 1000 Hz después.
        make("-f lavfi -i aevalsrc=0.4*sin(2*PI*if(lt(t\\,3)\\,440\\,1000)*t):s=48000:d=9 -ac 1", "tramos.wav");
        // De la fuente: 0–1 s a velocidad 1, 1–5 s a 2 (en 2 s).
        let clip = |preserve| serde_json::json!({ "file": "test-tramos.wav", "clips": [
            { "fromSec": 1, "srcStartSec": 0, "durationSec": 3, "times": [[0, 0], [1, 1], [3, 5]], "preservePitch": preserve, "volume": 0.5 }] });
        let [l, _] = mixed("rampa-tono", clip(true));
        near(tone(&l, 0.5, 440.0), 0.0, "antes");
        near(tone(&l, 1.5, 440.0), 0.2, "a velocidad 1");
        near(tone(&l, 2.5, 440.0), 0.2, "al doble, el mismo tono");
        near(tone(&l, 3.5, 1000.0), 0.2, "al doble, lo que toca");
        let [l, _] = mixed("rampa-cinta", clip(false));
        near(tone(&l, 1.5, 440.0), 0.2, "cinta a velocidad 1");
        near(tone(&l, 2.5, 880.0), 0.2, "cinta al doble");
        near(tone(&l, 3.5, 2000.0), 0.2, "cinta al doble, lo que toca");
        near(tone(&l, 4.2, 2000.0), 0.0, "al acabar");
    }

    #[test]
    #[ignore = "necesita ffmpeg"]
    fn mezcla_varios_archivos_con_volumen_fundidos_y_velocidad() {
        make("-f lavfi -i aevalsrc=0.4*sin(2*PI*440*t):s=44100:d=6 -ac 1", "mono.wav");
        make("-f lavfi -i aevalsrc=0.4*sin(2*PI*1000*t)|0.2*sin(2*PI*1000*t):s=48000:d=6", "estereo.wav");
        let [l, r] = mixed("mezcla", serde_json::json!({ "file": "test-mono.wav", "clips": [
            { "fromSec": 0, "srcStartSec": 0, "durationSec": 4, "volume": [[0, 0], [1, 1], [3, 1], [4, 0]] },
            { "file": "test-estereo.wav", "fromSec": 1, "srcStartSec": 0.5, "durationSec": 1, "volume": 0.5 },
            { "file": "test-estereo.wav", "fromSec": 2.5, "srcStartSec": 0, "durationSec": 1, "rate": 2 },
            { "file": "test-estereo.wav", "fromSec": 5, "srcStartSec": 0, "durationSec": 1, "rate": 2, "preservePitch": false },
        ] }));
        near(tone(&l, 0.5, 440.0), 0.2, "mitad del fundido de entrada");
        near(tone(&l, 2.2, 440.0), 0.4, "volumen entero");
        near(tone(&r, 2.2, 440.0), 0.4, "un archivo mono suena igual en los dos canales");
        near(tone(&l, 3.75, 440.0), 0.1, "final del fundido de salida");
        near(tone(&l, 0.9, 1000.0), 0.0, "antes de empezar el segundo archivo");
        near(tone(&l, 1.5, 1000.0), 0.2, "segundo archivo a la mitad, a la vez que el primero");
        near(tone(&r, 1.5, 1000.0), 0.1, "conserva el estéreo");
        near(tone(&l, 2.2, 1000.0), 0.0, "entre un tramo y otro");
        near(tone(&l, 3.0, 1000.0), 0.4, "al doble de velocidad con el mismo tono");
        near(tone(&l, 3.6, 1000.0), 0.0, "el tramo acelerado dura lo que se pidió");
        near(tone(&l, 5.5, 2000.0), 0.4, "al doble de velocidad una octava más agudo");
        near(tone(&l, 4.5, 440.0), 0.0, "silencio al acabar");
    }

    #[test]
    #[ignore = "necesita ffmpeg"]
    fn un_video_sin_pista_de_sonido_no_estorba_a_los_demas() {
        make("-f lavfi -i testsrc2=s=64x64:r=30:d=1 -c:v mpeg4", "mudo.mp4");
        make("-f lavfi -i aevalsrc=0.4*sin(2*PI*440*t):s=48000:d=2 -ac 1", "tono.wav");
        let clip = |file: &str| serde_json::json!({ "file": file, "fromSec": 0, "srcStartSec": 0, "durationSec": 1 });
        let [l, _] = mixed("mudo", serde_json::json!({ "file": "test-mudo.mp4", "clips": [clip("test-mudo.mp4"), clip("test-tono.wav")] }));
        near(tone(&l, 0.5, 440.0), 0.4, "suena el que tiene sonido");
        let root = format!("{}/target", env!("CARGO_MANIFEST_DIR"));
        let only = audio(serde_json::json!({ "file": "test-mudo.mp4", "clips": [clip("test-mudo.mp4")] }));
        let nothing = |a: &Audio| mix(&root, Some(a), &tmp("nada.m4a"), &Sound::default(), &[], &Cancel::default());
        assert!(!nothing(&only).unwrap(), "sin nada que suene no hay mezcla");
        let gone = audio(serde_json::json!({ "file": "no-existe.mp3", "clips": [clip("no-existe.mp3")] }));
        assert!(nothing(&gone).unwrap_err().to_string().contains("no-existe.mp3"));
    }

    #[test]
    #[ignore = "necesita ffmpeg"]
    fn el_sonido_que_empieza_tarde_en_su_archivo_sigue_sincronizado() {
        // La pista de audio de una grabación puede empezar después que la imagen: ese hueco no se puede perder.
        for ext in ["mp4", "ts"] {
            let file = format!("tarde.{ext}");
            make("-f lavfi -i testsrc2=s=64x64:r=30:d=3 -itsoffset 0.5 -f lavfi -i aevalsrc=0.4*sin(2*PI*440*t):s=48000:d=2.5 -c:v mpeg4 -c:a aac", &file);
            let [l, _] = mixed("tarde", serde_json::json!({ "file": format!("test-{file}"), "clips": [
                { "fromSec": 1, "srcStartSec": 0, "durationSec": 1.5, "volume": 0.5 },
            ] }));
            near(tone(&l, 1.4, 440.0), 0.0, &format!("el hueco del principio, {ext}"));
            near(tone(&l, 1.6, 440.0), 0.2, &format!("el sonido, en su sitio, {ext}"));
            near(tone(&l, 2.6, 440.0), 0.0, &format!("termina con el tramo, {ext}"));
            let [l, _] = mixed("tarde", serde_json::json!({ "file": format!("test-{file}"), "clips": [
                { "fromSec": 0, "srcStartSec": 0.3, "durationSec": 1.5 },
            ] }));
            near(tone(&l, 0.1, 440.0), 0.0, &format!("el hueco, empezando dentro de él, {ext}"));
            near(tone(&l, 0.3, 440.0), 0.4, &format!("el sonido, empezando en el hueco, {ext}"));
        }
    }

    #[test]
    #[ignore = "necesita ffmpeg"]
    fn el_sonido_envolvente_baja_a_estereo_sin_saturar() {
        make("-f lavfi -i aevalsrc=0.9*sin(2*PI*440*t)|0|0.9*sin(2*PI*440*t)|0|0.9*sin(2*PI*440*t)|0:c=5.1:s=48000:d=2 -c:a pcm_s16le", "envolvente.wav");
        let [l, r] = mixed("envolvente", serde_json::json!({ "file": "test-envolvente.wav", "clips": [{ "fromSec": 0, "srcStartSec": 0, "durationSec": 2 }] }));
        near(tone(&l, 1.0, 440.0), 0.9, "la suma de los canales de la izquierda, sin pasar de lo que cabe");
        near(tone(&r, 1.0, 440.0), 0.9 * 0.2929, "el centro va a los dos lados");
    }

    #[test]
    #[ignore = "necesita ffmpeg"]
    fn muchas_vueltas_seguidas_no_dejan_huecos_ni_se_retrasan() {
        make("-f lavfi -i aevalsrc=0.4*sin(2*PI*440*t):s=44100:d=1 -ac 1", "vuelta.wav");
        make("-f lavfi -i aevalsrc=0.4*sin(2*PI*1000*t):s=48000:d=1 -ac 1", "final.wav");
        // Vueltas de 0,1 s (44 periodos exactos) y, al final, otro archivo.
        let mut clips: Vec<_> = (0..60).map(|i| serde_json::json!({ "fromSec": i as f64 * 0.1, "srcStartSec": 0.2, "durationSec": 0.1 })).collect();
        clips.push(serde_json::json!({ "file": "test-final.wav", "fromSec": 6.5, "srcStartSec": 0, "durationSec": 0.5 }));
        let [l, _] = mixed("vueltas", serde_json::json!({ "file": "test-vuelta.wav", "clips": clips }));
        for i in 1..59 {
            near(tone(&l, i as f64 * 0.1, 440.0), 0.4, &format!("unión {i}"));
        }
        near(tone(&l, 6.25, 440.0), 0.0, "hueco entre las vueltas y el final");
        near(tone(&l, 6.46, 1000.0), 0.0, "el final no se adelanta");
        near(tone(&l, 6.53, 1000.0), 0.4, "ni se retrasa");
    }

    #[test]
    #[ignore = "necesita ffmpeg"]
    fn una_curva_de_volumen_de_miles_de_puntos_cabe() {
        make("-f lavfi -i aevalsrc=0.4*sin(2*PI*440*t):s=48000:d=6 -ac 1", "larga.wav");
        // Zigzag a 1000 puntos por segundo durante 5 s: una curva que cambia en cada fotograma, y más.
        let curve: Vec<[f64; 2]> = (0..=5000).map(|i| [i as f64 / 1000.0, if i % 2 == 0 { 0.4 } else { 0.6 }]).collect();
        let [l, _] = mixed("larga", serde_json::json!({ "file": "test-larga.wav", "clips": [
            { "fromSec": 0, "srcStartSec": 0, "durationSec": 6, "volume": curve },
        ] }));
        near(tone(&l, 2.5, 440.0), 0.2, "media de la curva");
        near(tone(&l, 5.5, 440.0), 0.16, "tras el último punto se queda en su valor");
    }

    #[test]
    #[ignore = "necesita ffmpeg"]
    fn mezclar_por_ventanas_no_cambia_nada() {
        make("-f lavfi -i aevalsrc=0.4*sin(2*PI*440*t):s=44100:d=6 -ac 1", "ventana.wav");
        let a = audio(serde_json::json!({ "file": "test-ventana.wav", "clips": [
            { "fromSec": 0.3, "srcStartSec": 0.1, "durationSec": 3, "volume": [[0, 0], [3, 1]] },
            { "fromSec": 1, "srcStartSec": 2, "durationSec": 1.5, "rate": 1.3, "volume": 0.5 },
        ] }));
        let root = format!("{}/target", env!("CARGO_MANIFEST_DIR"));
        let s = sources(&a, |_| Ok((1, 0.0))).unwrap();
        let mixed = |window: usize| {
            let mut all = Vec::new();
            for start in (0..length(&s)).step_by(window) {
                let mut part = vec![0.0; window.min(length(&s) - start) * 2];
                s.iter().for_each(|s| s.add_to(&mut part, start, &root, &Cancel::default()).unwrap());
                all.extend(part);
            }
            all
        };
        let whole = mixed(usize::MAX / 4);
        assert_eq!(whole.len(), (3.3 * RATE) as usize * 2);
        assert!(whole.iter().any(|v| v.abs() > 0.3));
        let worst = whole.iter().zip(mixed(50_001)).enumerate().map(|(i, (a, b))| ((a - b).abs(), i / 2)).fold((0.0, 0), |m, d| if d.0 > m.0 { d } else { m });
        assert!(worst.0 < 1e-6, "se separan {} en la muestra {}", worst.0, worst.1);
    }
}
