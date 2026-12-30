//! Mezcla del audio: ffmpeg decodifica cada archivo a PCM estéreo de 48 kHz y aquí se suman los tramos, cada uno en su sitio y con
//! su volumen. Con un grafo de filtros (atrim + adelay + amix), 260 tramos en 10 minutos tardaban 50 s; así, 5.
//! Los que llevan efectos (dsp.rs) pasan antes por ellos, y los que tienen `duck` se bajan según lo que suman los demás.

use crate::dsp::{self, Chain, Limiter, Meter, Noise, Stereo};
use crate::export::Sound;
use crate::feed::{Aborted, Cancel};
use crate::ffmpeg::{self, strings};
use crate::layout::{Audio, Clip, Duck, Volume};
use crate::probe::{ahead, probe};
use std::collections::HashMap;
use std::io::{Read, Seek, Write};
use std::process::{Command, Stdio};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::SystemTime;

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

/// Canales de audio de un archivo, 0 si no tiene sonido, y lo que se retrasa.
type Channels<'c> = dyn Fn(&str) -> anyhow::Result<(u32, f64)> + 'c;

/// Agrupa los tramos por archivo y velocidad.
fn sources<'a>(file: &'a str, clips: impl IntoIterator<Item = &'a Clip>, channels: &Channels) -> anyhow::Result<Vec<Source<'a>>> {
    let mut out: Vec<Source> = Vec::new();
    for c in clips {
        let file = c.file.as_deref().unwrap_or(file);
        let (channels, late) = channels(file)?;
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

/// Dónde empieza y acaba un tramo en la mezcla.
fn span(c: &Clip) -> (usize, usize) {
    (sample(c.from_sec), sample(c.from_sec + c.duration_sec))
}

/// Tramos con los mismos efectos que van uno detrás de otro (las vueltas de un bucle): pasan por ellos como un solo sonido, sin que
/// se note la unión, y lo que resuena de uno sigue en el siguiente.
struct Voice<'a> {
    file: &'a str,
    channels: u32,
    clips: Vec<&'a Clip>,
    /// Hasta dónde se oye, con lo que resuena.
    end: usize,
}

/// Unos tramos que se suman: los que van tal cual y los que tienen efectos.
struct Bus<'a> {
    plain: Vec<Source<'a>>,
    voices: Vec<Voice<'a>>,
}

impl<'a> Bus<'a> {
    fn new(audio: &'a Audio, wanted: impl Fn(&Clip) -> bool, channels: &Channels) -> anyhow::Result<Self> {
        let treated = |c: &Clip| c.denoise.is_some() || c.loudness.is_some() || !c.effects.is_empty();
        let clips = || audio.clips.iter().filter(|c| wanted(c));
        let mut voices: Vec<Voice> = Vec::new();
        let mut rest: Vec<_> = clips().filter(|c| treated(c)).collect();
        rest.sort_by(|a, b| a.from_sec.total_cmp(&b.from_sec));
        for c in rest {
            let file = c.file.as_deref().unwrap_or(&audio.file);
            let (channels, _) = channels(file)?;
            if channels == 0 {
                continue;
            }
            let (from, to) = span(c);
            let ring = sample(dsp::tail(&c.effects)).min(audio.end_sec.map_or(usize::MAX, sample).saturating_sub(to));
            let same = |v: &&mut Voice| {
                let last = v.clips[v.clips.len() - 1];
                let tape = |c: &Clip| !c.preserve_pitch && (c.rate != 1.0 || c.times.is_some());
                v.file == file && span(last).1 <= from + 1 && (last.denoise, last.loudness, &last.effects, last.rate, tape(last)) == (c.denoise, c.loudness, &c.effects, c.rate, tape(c))
            };
            match voices.iter_mut().find(same) {
                Some(v) => {
                    v.clips.push(c);
                    v.end = to + ring;
                }
                None => voices.push(Voice { file, channels, clips: vec![c], end: to + ring }),
            }
        }
        Ok(Self { plain: sources(&audio.file, clips().filter(|c| !treated(c)), channels)?, voices })
    }

    /// Muestras hasta donde llega lo último que suena.
    fn length(&self) -> usize {
        let plain = self.plain.iter().flat_map(|s| &s.clips).map(|c| span(c).1);
        plain.chain(self.voices.iter().map(|v| v.end)).max().unwrap_or(0)
    }

    fn sounds(&self, start: usize, end: usize) -> bool {
        let clips = self.plain.iter().flat_map(|s| &s.clips).map(|c| span(c));
        clips.chain(self.voices.iter().map(|v| (span(v.clips[0]).0, v.end))).any(|(a, b)| a < end && b > start)
    }

    fn add_to(&self, pcm: &mut [f32], start: usize, root: &str, cancel: &Cancel) -> anyhow::Result<()> {
        for s in &self.plain {
            s.add_to(pcm, start, root, cancel)?;
        }
        for v in &self.voices {
            v.add_to(pcm, start, root, cancel)?;
        }
        Ok(())
    }
}

impl Voice<'_> {
    /// Los mismos tramos a todo volumen, y sin lo que acaba antes de `begin` o empieza después de `end`.
    fn dry(&self, begin: usize, end: usize) -> Vec<Clip> {
        let near = |c: &&&Clip| span(c).1 > begin && span(c).0 < end;
        let cut = |c: &&Clip| {
            let mut c = Clip { volume: Volume::default(), ..(*c).clone() };
            // Con otra velocidad no se puede empezar en medio sin que cambie lo que se oye.
            let skip = (begin as f64 / RATE - 0.05 - c.from_sec).floor();
            if skip > 0.0 && c.rate == 1.0 && c.times.is_none() {
                (c.from_sec, c.src_start_sec, c.duration_sec) = (c.from_sec + skip, c.src_start_sec + skip, c.duration_sec - skip);
            }
            c
        };
        self.clips.iter().filter(near).map(cut).collect()
    }

    fn chain(&self, root: &str, cancel: &Cancel) -> anyhow::Result<Chain> {
        let c = self.clips[0];
        let path = ffmpeg::media_path(root, self.file);
        let noise = match c.denoise {
            None => None,
            Some(amount) => {
                let noise = noise(&path, self.channels, cancel)?;
                // Como una cinta, el ruido cambia de tono con lo demás.
                let speed = if c.preserve_pitch { 1.0 } else { c.rate };
                let at = |k: usize| noise.get((k as f64 / speed).round() as usize).copied().unwrap_or(0.0);
                Some(((0..noise.len()).map(at).collect(), amount))
            }
        };
        let gain = match c.loudness {
            None => 0.0,
            Some(want) => loudness(&path, self.channels, cancel)?.map_or(0.0, |is| want - is),
        };
        Ok(Chain::new(noise, gain, &c.effects, RATE))
    }

    /// Como el de `Source`. Los efectos empiezan antes de `start` lo justo para sonar igual que si vinieran desde el principio.
    fn add_to(&self, pcm: &mut [f32], start: usize, root: &str, cancel: &Cancel) -> anyhow::Result<()> {
        let first = span(self.clips[0]).0;
        let (lo, hi) = (first.max(start), self.end.min(start + pcm.len() / 2));
        if lo >= hi {
            return Ok(());
        }
        let mut chain = self.chain(root, cancel)?;
        let late = chain.latency();
        let before = sample(dsp::memory(&self.clips[0].effects)) + late;
        let begin = first + (lo - first).saturating_sub(before) / dsp::HOP * dsp::HOP;
        let mut sound = vec![[0f32; 2]; hi - begin + late];
        let dry = self.dry(begin, begin + sound.len());
        for s in sources(self.file, &dry, &|file| probe_channels(&ffmpeg::media_path(root, file)))? {
            s.add_to(bytemuck::cast_slice_mut(&mut sound), begin, root, cancel)?;
        }
        chain.run(&mut sound);
        // El volumen es el del tramo que toca; el último sigue con lo que resuena.
        for (k, c) in self.clips.iter().enumerate() {
            let at = span(c).0;
            let (a, b) = (at.max(lo), self.clips.get(k + 1).map_or(hi, |next| span(next).0.min(hi)));
            if a >= b {
                continue;
            }
            for ((out, v), gain) in pcm[(a - start) * 2..(b - start) * 2].chunks_exact_mut(2).zip(&sound[a - begin + late..]).zip(Gain::new(&c.volume, a - at)) {
                out[0] += v[0] * gain;
                out[1] += v[1] * gain;
            }
        }
        Ok(())
    }
}

/// Cada cuántas muestras se mira si suena algo que haga bajar a los que tienen `duck`.
const STEP: usize = 480;

/// Los tramos con el mismo `duck` y lo que los hace bajar: sin `key`, todos los que no lo tienen.
struct Ducked<'a> {
    duck: &'a Duck,
    bus: Bus<'a>,
    key: Option<Bus<'a>>,
}

/// Todo lo que suena en un layout.
struct Mix<'a> {
    main: Bus<'a>,
    ducked: Vec<Ducked<'a>>,
}

impl<'a> Mix<'a> {
    fn new(root: &str, audio: &'a Audio) -> anyhow::Result<Self> {
        let at = |file: &str| ffmpeg::media_path(root, file);
        ahead(audio.clips.iter().map(|c| at(c.file.as_deref().unwrap_or(&audio.file))).collect());
        Self::with(audio, &|file| probe_channels(&at(file)))
    }

    fn with(audio: &'a Audio, channels: &Channels) -> anyhow::Result<Self> {
        let known = std::cell::RefCell::new(HashMap::new());
        let channels = |file: &str| {
            if let Some(&c) = known.borrow().get(file) {
                return Ok(c);
            }
            let c = channels(file)?;
            known.borrow_mut().insert(file.to_string(), c);
            Ok(c)
        };
        let mut kinds: Vec<&Duck> = Vec::new();
        for d in audio.clips.iter().filter_map(|c| c.duck.as_ref()) {
            if !kinds.contains(&d) {
                kinds.push(d);
            }
        }
        let ducked = |duck: &'a Duck| -> anyhow::Result<Ducked<'a>> {
            let key = duck.under.as_ref().map(|files| Bus::new(audio, |c| c.duck.as_ref() != Some(duck) && files.iter().any(|f| f == c.file.as_ref().unwrap_or(&audio.file)), &channels));
            Ok(Ducked { duck, bus: Bus::new(audio, |c| c.duck.as_ref() == Some(duck), &channels)?, key: key.transpose()? })
        };
        Ok(Self { main: Bus::new(audio, |c| c.duck.is_none(), &channels)?, ducked: kinds.into_iter().map(ducked).collect::<anyhow::Result<_>>()? })
    }

    /// Muestras de la mezcla: hasta donde llega el último tramo.
    fn length(&self) -> usize {
        self.ducked.iter().map(|d| d.bus.length()).fold(self.main.length(), usize::max)
    }

    /// Suma a `pcm`, que empieza en la muestra `start` de la mezcla, lo que suena en él.
    fn add_to(&self, pcm: &mut [f32], start: usize, root: &str, cancel: &Cancel) -> anyhow::Result<()> {
        let end = start + pcm.len() / 2;
        let ducked: Vec<_> = self.ducked.iter().filter(|d| d.bus.sounds(start, end)).collect();
        if ducked.is_empty() {
            return self.main.add_to(pcm, start, root, cancel);
        }
        // Lo que baja a los demás también cuenta un poco antes y un poco después.
        let far = |of: fn(&Duck) -> f64| ducked.iter().map(|d| sample(of(d.duck)) + STEP).max().unwrap_or(0);
        let begin = start.saturating_sub(far(|d| d.hold + d.release)) / STEP * STEP;
        let len = (end + far(|d| d.attack) - begin).next_multiple_of(STEP);
        let heard = |bus: &Bus| -> anyhow::Result<Vec<f32>> {
            let mut all = vec![0f32; len * 2];
            bus.add_to(&mut all, begin, root, cancel)?;
            Ok(all)
        };
        let main = heard(&self.main)?;
        pcm.iter_mut().zip(&main[(start - begin) * 2..]).for_each(|(o, v)| *o += v);
        for d in ducked {
            let curve = match &d.key {
                None => ducking(d.duck, &main),
                Some(key) => ducking(d.duck, &heard(key)?),
            };
            let mut own = vec![0f32; pcm.len()];
            d.bus.add_to(&mut own, start, root, cancel)?;
            for (i, (out, v)) in pcm.chunks_exact_mut(2).zip(own.chunks_exact(2)).enumerate() {
                let (k, t) = ((i + start - begin) / STEP, ((i + start - begin) % STEP) as f32 / STEP as f32);
                let gain = curve[k] + (curve[k + 1] - curve[k]) * t;
                out[0] += v[0] * gain;
                out[1] += v[1] * gain;
            }
        }
        Ok(())
    }
}

/// Lo que hay que bajar cuando suena `key`: la ganancia al principio de cada STEP muestras, y al final.
fn ducking(duck: &Duck, key: &[f32]) -> Vec<f32> {
    let loud = |b: &[f32]| 10.0 * (b.iter().map(|v| (*v as f64).powi(2)).sum::<f64>() / b.len() as f64).max(1e-20).log10() > duck.threshold;
    let sounds: Vec<bool> = key.chunks(STEP * 2).map(loud).collect();
    // Segundos desde lo último que sonó y hasta lo próximo que sonará.
    let step = STEP as f64 / RATE;
    let mut cut = vec![0f64; sounds.len() + 1];
    let mut since = f64::INFINITY;
    for (k, c) in cut.iter_mut().enumerate() {
        since = if k > 0 && sounds[k - 1] { 0.0 } else { since + step };
        *c = 1.0 - ((since - duck.hold) / duck.release.max(1e-3)).clamp(0.0, 1.0);
    }
    let mut until = f64::INFINITY;
    for (k, c) in cut.iter_mut().enumerate().rev() {
        until = if sounds.get(k) == Some(&true) { 0.0 } else { until + step };
        *c = c.max(1.0 - (until / duck.attack.max(1e-3)).min(1.0));
    }
    cut.into_iter().map(|c| dsp::from_db(-duck.amount * c) as f32).collect()
}

/// Lo que se averigua de un archivo entero se guarda mientras no cambie: la vista previa lo pide en cada trozo.
fn learnt<T: Clone>(known: &Mutex<HashMap<(String, Option<SystemTime>), T>>, path: &str, learn: impl FnOnce() -> anyhow::Result<T>) -> anyhow::Result<T> {
    let key = (path.to_string(), std::fs::metadata(path).and_then(|m| m.modified()).ok());
    if let Some(v) = known.lock().unwrap().get(&key) {
        return Ok(v.clone());
    }
    let v = learn()?;
    known.lock().unwrap().insert(key, v.clone());
    Ok(v)
}

type Learnt<T> = OnceLock<Mutex<HashMap<(String, Option<SystemTime>), T>>>;

/// LUFS de un archivo, como se oye aquí; None si está en silencio.
fn loudness(path: &str, channels: u32, cancel: &Cancel) -> anyhow::Result<Option<f64>> {
    static KNOWN: Learnt<Option<f64>> = OnceLock::new();
    learnt(KNOWN.get_or_init(Default::default), path, || {
        let mut meter = Meter::new(RATE);
        whole(path, channels, cancel, |block| meter.add(block))?;
        Ok(meter.loudness())
    })
}

/// El ruido de fondo de un archivo.
fn noise(path: &str, channels: u32, cancel: &Cancel) -> anyhow::Result<Arc<Vec<f64>>> {
    static KNOWN: Learnt<Arc<Vec<f64>>> = OnceLock::new();
    learnt(KNOWN.get_or_init(Default::default), path, || {
        let mut noise = Noise::new();
        whole(path, channels, cancel, |block| noise.add(block))?;
        Ok(Arc::new(noise.profile()))
    })
}

/// Decodifica todo el sonido de un archivo.
fn whole(path: &str, channels: u32, cancel: &Cancel, each: impl FnMut(&[Stereo])) -> anyhow::Result<()> {
    let args = ["-v", "error", "-i", path, "-map", "0:a:0", "-af", &format!("aresample=48000,{}", stereo(channels)), "-f", "f32le", "-"];
    let done = decode(&strings(&args), cancel, each)?;
    anyhow::ensure!(done.success(), "ffmpeg could not decode the audio of {path} ({done})");
    Ok(())
}

/// Lanza ffmpeg y da lo que decodifica, a trozos.
fn decode(args: &[String], cancel: &Cancel, mut each: impl FnMut(&[Stereo])) -> anyhow::Result<std::process::ExitStatus> {
    let mut child = Command::new("ffmpeg").args(args).stdin(Stdio::null()).stdout(Stdio::piped()).spawn()?;
    let mut stdout = child.stdout.take().unwrap();
    let mut block = Vec::with_capacity(BLOCK);
    loop {
        if cancel.is_set() {
            let _ = child.kill();
            child.wait()?;
            return Err(Aborted.into());
        }
        block.clear();
        (&mut stdout).take(BLOCK as u64).read_to_end(&mut block)?;
        if block.len() < 8 {
            return Ok(child.wait()?);
        }
        each(&block.chunks_exact(8).map(bytemuck::pod_read_unaligned).collect::<Vec<_>>());
    }
}

/// Lo que ha salido de una mezcla.
#[derive(Default)]
pub struct Mixed {
    /// false si no hay nada que suene (vídeos sin pista de sonido) y no se ha pedido silencio: no se ha escrito.
    pub audible: bool,
    /// Con `Sound::loudness`: los LUFS de antes y los de después, y el pico real en dBTP.
    pub loudness: Option<serde_json::Value>,
}

/// Mezcla el audio de un layout en `out`, con el códec y la duración de `sound`. `extra`: más argumentos de salida.
pub fn mix(root: &str, audio: Option<&Audio>, out: &str, sound: &Sound, extra: &[String], cancel: &Cancel) -> anyhow::Result<Mixed> {
    let empty = Audio { file: String::new(), clips: vec![], end_sec: None };
    let mix = Mix::new(root, audio.unwrap_or(&empty))?;
    let heard = mix.length();
    if heard == 0 && !sound.silence {
        return Ok(Mixed::default());
    }
    let len = sound.seconds.map_or(heard, sample);
    let mut args = strings(&["-v", "error", "-y", "-f", "f32le", "-ar", "48000", "-ac", "2", "-i", "-"]);
    args.extend(sound.args());
    args.extend_from_slice(extra);
    args.push(out.into());
    let mut enc = ffmpeg::Encoder::spawn(&args)?;
    let mut windows = (0..len).step_by(WINDOW).map(|start| {
        let mut pcm = vec![0f32; WINDOW.min(len - start) * 2];
        mix.add_to(&mut pcm, start, root, cancel)?;
        Ok(pcm)
    });
    let mut loudness = None;
    match sound.loudness {
        None => windows.try_for_each(|pcm: anyhow::Result<_>| enc.write(bytemuck::cast_slice(&pcm?)))?,
        Some(want) => {
            let mut store = Store::new(out);
            windows.try_for_each(|pcm| store.push(pcm?))?;
            loudness = store.leveled(want, cancel, &mut |pcm| enc.write(bytemuck::cast_slice(pcm)))?;
        }
    }
    enc.finish(cancel)?;
    Ok(Mixed { audible: true, loudness })
}

/// Dónde se guarda la mezcla de `out` hasta saber cuánto hay que subirla, si es larga.
pub fn unmixed(out: &str) -> String {
    format!("{out}.pcm")
}

/// Una mezcla entera que se recorre varias veces: la primera ventana en memoria y, si hay más, todas en un archivo.
struct Store {
    path: String,
    first: Vec<f32>,
    file: Option<std::fs::File>,
}

/// Lo que se puede subir de más, en dB, para compensar lo que quita el limitador.
const EXTRA: f64 = 3.0;

impl Store {
    fn new(out: &str) -> Self {
        Self { path: unmixed(out), first: vec![], file: None }
    }

    fn push(&mut self, pcm: Vec<f32>) -> anyhow::Result<()> {
        if self.first.is_empty() {
            self.first = pcm;
            return Ok(());
        }
        if self.file.is_none() {
            let mut file = std::fs::File::options().read(true).write(true).create(true).truncate(true).open(&self.path)?;
            file.write_all(bytemuck::cast_slice(&self.first))?;
            self.file = Some(file);
        }
        Ok(self.file.as_mut().unwrap().write_all(bytemuck::cast_slice(&pcm))?)
    }

    fn each(&mut self, cancel: &Cancel, each: &mut dyn FnMut(&[f32]) -> anyhow::Result<()>) -> anyhow::Result<()> {
        let Some(file) = &mut self.file else { return each(&self.first) };
        file.rewind()?;
        loop {
            anyhow::ensure!(!cancel.is_set(), Aborted);
            let mut pcm = vec![0f32; BLOCK];
            let mut bytes = Vec::with_capacity(BLOCK * 4);
            (&mut *file).take(BLOCK as u64 * 4).read_to_end(&mut bytes)?;
            if bytes.is_empty() {
                return Ok(());
            }
            pcm.truncate(bytes.len() / 4);
            bytemuck::cast_slice_mut(&mut pcm).copy_from_slice(&bytes);
            each(&pcm)?;
        }
    }

    /// La mezcla `gain` dB más alta y sin que sus picos pasen de -1 dBTP.
    fn limited(&mut self, gain: f64, cancel: &Cancel, out: &mut dyn FnMut(&[f32]) -> anyhow::Result<()>) -> anyhow::Result<()> {
        let mut limiter = Limiter::new(-1.0, 0.1, RATE);
        let (g, late) = (dsp::from_db(gain), limiter.latency());
        let mut skip = late;
        let mut push = |pcm: &[Stereo]| {
            let mut part: Vec<Stereo> = pcm.iter().map(|v| limiter.run(v.map(|v| v as f64 * g)).map(|v| v as f32)).collect();
            let early = skip.min(part.len());
            part.drain(..early);
            skip -= early;
            out(bytemuck::cast_slice(&part))
        };
        self.each(cancel, &mut |pcm| push(bytemuck::cast_slice(pcm)))?;
        push(&vec![[0.0; 2]; late])
    }

    /// Da la mezcla a `want` LUFS y dice cómo era y cómo ha quedado; None si está en silencio, y entonces sale como estaba.
    fn leveled(mut self, want: f64, cancel: &Cancel, out: &mut dyn FnMut(&[f32]) -> anyhow::Result<()>) -> anyhow::Result<Option<serde_json::Value>> {
        let mut meter = Meter::new(RATE);
        self.each(cancel, &mut |pcm| (meter.add(bytemuck::cast_slice(pcm)), Ok(())).1)?;
        let Some(before) = meter.loudness() else {
            self.each(cancel, out)?;
            return Ok(None);
        };
        let first = want - before;
        let mut gain = first;
        // El limitador baja algo la sonoridad: se sube lo que falte y se vuelve a medir.
        if meter.peak() + gain > -1.0 {
            for _ in 0..3 {
                let mut meter = Meter::new(RATE);
                self.limited(gain, cancel, &mut |pcm| (meter.add(bytemuck::cast_slice(pcm)), Ok(())).1)?;
                let short = want - meter.loudness().unwrap_or(want);
                if short < 0.05 || gain >= first + EXTRA {
                    break;
                }
                gain = (gain + short).min(first + EXTRA);
            }
        }
        let mut after = Meter::new(RATE);
        self.limited(gain, cancel, &mut |pcm| {
            after.add(bytemuck::cast_slice(pcm));
            out(pcm)
        })?;
        let round = |v: f64| (v * 10.0).round() / 10.0;
        Ok(Some(serde_json::json!({ "input": round(before), "output": after.loudness().map(round), "peak": round(after.peak()) })))
    }
}

impl Drop for Store {
    fn drop(&mut self) {
        if self.file.take().is_some() {
            let _ = std::fs::remove_file(&self.path);
        }
    }
}

/// Muestras [start, start + samples) de la mezcla de un layout, en estéreo f32 de 48 kHz (la vista previa la pide por tramos).
pub fn window(root: &str, audio: &Audio, start: usize, samples: usize) -> anyhow::Result<Vec<f32>> {
    let mut pcm = vec![0f32; samples * 2];
    Mix::new(root, audio)?.add_to(&mut pcm, start, root, &Cancel::default())?;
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
        let mut pos = 0usize;
        let status = decode(&self.decode_args(root, need), cancel, |decoded| {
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
        })?;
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
            stereo(self.channels).to_string(),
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

/// El filtro de ffmpeg que deja en dos canales un sonido.
fn stereo(channels: u32) -> &'static str {
    match channels {
        // De mono a estéreo, ffmpeg baja 3 dB; aquí el sonido va entero a los dos canales, como en un navegador.
        1 => "pan=stereo|c0=c0|c1=c0",
        2 => "aformat=channel_layouts=stereo",
        // La suma de varios canales en f32 pasaría de 1 y saturaría.
        _ => "aresample=ochl=stereo:rematrix_maxval=1",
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
        let s = sources(&a.file, &a.clips, &|f| Ok((if f == "a.mp3" { 1 } else { 2 }, 0.0))).unwrap();
        assert_eq!(s.iter().map(|s| (s.file, s.rate, s.seek, s.clips.len())).collect::<Vec<_>>(), [("a.mp3", 1.0, 5.0, 2), ("b.mp4", 1.0, 3600.0, 2), ("a.mp3", 2.0, 7.0, 1)]);
        let silent = |f: &str| Ok((if f == "a.mp3" { 0 } else { 2 }, 0.0));
        assert_eq!(sources(&a.file, &a.clips, &silent).unwrap().len(), 1, "lo que no tiene pista de sonido no se abre");
    }

    #[test]
    fn busca_solo_en_los_contenedores_con_indice() {
        let args = |file: &str, channels| {
            let json = serde_json::json!({ "file": file, "clips": [{ "fromSec": 0, "srcStartSec": 3600, "durationSec": 2 }] });
            let a = audio(json);
            let s = sources(&a.file, &a.clips, &|_| Ok((channels, 0.0))).unwrap();
            s[0].decode_args("m", 96000).join(" ")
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

    /// La mezcla entera hecha en trozos de `window` muestras.
    fn windows(root: &str, a: &Audio, window: usize) -> Vec<f32> {
        let mix = Mix::new(root, a).unwrap();
        let mut all = Vec::new();
        for start in (0..mix.length()).step_by(window) {
            let mut part = vec![0.0; window.min(mix.length() - start) * 2];
            mix.add_to(&mut part, start, root, &Cancel::default()).unwrap();
            all.extend(part);
        }
        all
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
        assert!(!nothing(&only).unwrap().audible, "sin nada que suene no hay mezcla");
        let gone = audio(serde_json::json!({ "file": "no-existe.mp3", "clips": [clip("no-existe.mp3")] }));
        assert!(nothing(&gone).err().unwrap().to_string().contains("no-existe.mp3"));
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
        let mixed = |window| windows(&root, &a, window);
        let whole = mixed(usize::MAX / 4);
        assert_eq!(whole.len(), (3.3 * RATE) as usize * 2);
        assert!(whole.iter().any(|v| v.abs() > 0.3));
        let worst = whole.iter().zip(mixed(50_001)).enumerate().map(|(i, (a, b))| ((a - b).abs(), i / 2)).fold((0.0, 0), |m, d| if d.0 > m.0 { d } else { m });
        assert!(worst.0 < 1e-6, "se separan {} en la muestra {}", worst.0, worst.1);
    }

    /// La mezcla entera, como [izquierdo, derecho].
    fn all(json: serde_json::Value) -> [Vec<f32>; 2] {
        let pcm = windows(&format!("{}/target", env!("CARGO_MANIFEST_DIR")), &audio(json), usize::MAX / 4);
        [0, 1].map(|c| pcm.iter().skip(c).step_by(2).copied().collect())
    }

    #[test]
    fn las_vueltas_de_un_bucle_pasan_juntas_por_sus_efectos() {
        let clip = |from: f64, more: serde_json::Value| {
            let mut c = serde_json::json!({ "fromSec": from, "srcStartSec": 0, "durationSec": 1, "loudness": -16, "effects": [{ "type": "reverb", "decay": 2, "mix": 0.5, "damping": 0.5, "preDelay": 0 }] });
            c.as_object_mut().unwrap().extend(more.as_object().unwrap().clone());
            c
        };
        let of = |json: serde_json::Value| {
            let a = audio(json);
            let mix = Mix::with(&a, &|_| Ok((2, 0.0))).unwrap();
            let voices: Vec<_> = mix.main.voices.iter().map(|v| (v.clips.len(), v.end as f64 / RATE)).collect();
            (voices, mix.main.plain.len(), mix.length() as f64 / RATE)
        };
        let none = serde_json::json!({});
        let turns = [clip(0.0, none.clone()), clip(1.0, none.clone()), clip(2.5, none.clone())];
        assert_eq!(of(serde_json::json!({ "file": "a.wav", "endSec": 4, "clips": turns })), (vec![(3, 4.0)], 0, 4.0), "lo que resuena llega al final del vídeo, no más");
        let other = [clip(0.0, none.clone()), clip(0.5, none.clone()), clip(1.0, serde_json::json!({ "loudness": -20 })), clip(1.0, serde_json::json!({ "file": "b.wav" }))];
        assert_eq!(of(serde_json::json!({ "file": "a.wav", "endSec": 9, "clips": other })).0.len(), 4, "a la vez, con otros efectos o de otro archivo van aparte");
        let past = serde_json::json!({ "file": "a.wav", "endSec": 0.5, "clips": [clip(0.0, none)] });
        assert_eq!(of(past).2, 1.0, "un tramo más largo que el vídeo sigue entero, como sin efectos");
    }

    #[test]
    fn un_sonido_baja_antes_de_que_empiece_otro_y_aguanta_en_las_pausas() {
        let duck = Duck { amount: 20.0, threshold: -40.0, attack: 0.1, hold: 0.3, release: 0.5, under: None };
        // Suena de 1 a 2 s y de 2,2 a 3 s.
        let key: Vec<f32> = (0..6 * 48000).flat_map(|i| [if (48000..96000).contains(&i) || (105600..144000).contains(&i) { 0.1f32 } else { 0.001 }; 2]).collect();
        let curve = ducking(&duck, &key);
        assert_eq!(curve.len(), 601);
        let at = |t: f64| 20.0 * (curve[(t * 100.0).round() as usize] as f64).log10();
        for (t, want) in [(0.0, 0.0), (0.9, 0.0), (0.95, -10.0), (1.0, -20.0), (2.1, -20.0), (3.3, -20.0), (3.55, -10.0), (3.8, 0.0), (6.0, 0.0)] {
            assert!((at(t) - want).abs() < 0.01, "en {t} s: {} dB", at(t));
        }
    }

    #[test]
    #[ignore = "necesita ffmpeg"]
    fn los_efectos_van_con_su_tramo_y_antes_de_su_volumen() {
        make("-f lavfi -i aevalsrc=0.2*sin(2*PI*100*t)+0.2*sin(2*PI*3000*t):s=48000:d=4 -ac 1", "dos-tonos.wav");
        let hp = serde_json::json!([{ "type": "highpass", "frequency": 1000, "q": 0.707 }, { "type": "highpass", "frequency": 1000, "q": 0.707 }]);
        let [l, _] = all(serde_json::json!({ "file": "test-dos-tonos.wav", "clips": [
            { "fromSec": 1, "srcStartSec": 0.5, "durationSec": 2, "volume": [[0, 0.5], [1, 0.5], [1, 1], [2, 1]], "effects": hp },
        ] }));
        near(tone(&l, 0.9, 3000.0), 0.0, "antes");
        near(tone(&l, 1.5, 3000.0), 0.1, "agudos, a medio volumen");
        near(tone(&l, 2.5, 3000.0), 0.2, "agudos, a todo volumen");
        near(tone(&l, 2.5, 100.0), 0.0, "graves");
        assert_eq!(l.len(), 3 * 48000);
        // Un limitador retrasa el sonido por dentro; fuera no se nota.
        let mute = |effects: serde_json::Value| all(serde_json::json!({ "file": "test-dos-tonos.wav", "clips": [{ "fromSec": 0.25, "srcStartSec": 1, "durationSec": 1, "effects": effects }, { "fromSec": 0.25, "srcStartSec": 1, "durationSec": 1, "volume": -1 }] }))[0].clone();
        let worst = mute(serde_json::json!([{ "type": "limiter", "ceiling": -1, "release": 0.1 }])).iter().fold(0f32, |m, v| m.max(v.abs()));
        assert!(worst < 1e-5, "{worst}");
    }

    #[test]
    #[ignore = "necesita ffmpeg"]
    fn cada_archivo_a_su_sonoridad_y_la_musica_por_debajo_de_la_voz() {
        make("-f lavfi -i aevalsrc=0.02*sin(2*PI*1000*t):s=44100:d=5 -ac 1", "voz-floja.wav");
        make("-f lavfi -i aevalsrc=0.5*sin(2*PI*200*t)|0.5*sin(2*PI*200*t):s=48000:d=9", "musica.wav");
        let duck = serde_json::json!({ "amount": 12, "threshold": -40, "attack": 0.2, "hold": 0.2, "release": 0.4 });
        let layout = |under: Option<&str>| {
            let mut duck = duck.clone();
            if let Some(f) = under {
                duck["under"] = serde_json::json!([f]);
            }
            serde_json::json!({ "file": "test-musica.wav", "clips": [
                { "fromSec": 0, "srcStartSec": 0, "durationSec": 9, "duck": duck },
                { "file": "test-voz-floja.wav", "fromSec": 3, "srcStartSec": 1, "durationSec": 2, "loudness": -20 },
            ] })
        };
        let [l, _] = all(layout(None));
        // Un tono de 1 kHz de pico -20 dBFS en los dos canales son -20 LUFS.
        near(tone(&l, 4.0, 1000.0), 0.1, "la voz, a -20 LUFS");
        for (t, want, what) in [(2.5, 0.5, "antes"), (2.9, 0.5 * 10f64.powf(-6.0 / 20.0), "bajando"), (4.0, 0.5 * 10f64.powf(-12.0 / 20.0), "con la voz"), (7.0, 0.5, "después")] {
            near(tone(&l, t, 200.0), want, &format!("la música {what}"));
        }
        let [same, _] = all(layout(Some("test-voz-floja.wav")));
        assert!(same.iter().zip(&l).all(|(a, b)| (a - b).abs() < 1e-6), "diciendo cuál");
        let [never, _] = all(layout(Some("otra.wav")));
        near(tone(&never, 4.0, 200.0), 0.5, "por debajo de un archivo que no suena");
    }

    #[test]
    #[ignore = "necesita ffmpeg"]
    fn mezclar_por_ventanas_no_cambia_nada_tampoco_con_efectos() {
        make("-f lavfi -i anoisesrc=r=48000:d=7:a=0.05:seed=3 -f lavfi -i aevalsrc=0.4*sin(2*PI*330*t)*gt(sin(2*PI*0.7*t)\\,0):s=48000:d=7 -filter_complex amix=inputs=2:normalize=0 -ac 1", "grabacion.wav");
        make("-f lavfi -i aevalsrc=0.4*sin(2*PI*110*t)|0.3*sin(2*PI*170*t):s=48000:d=2", "base.wav");
        let effects = serde_json::json!([
            { "type": "highpass", "frequency": 80, "q": 0.707 }, { "type": "peak", "frequency": 3000, "gain": 4, "q": 1 },
            { "type": "compressor", "threshold": -24, "ratio": 3, "attack": 0.005, "release": 0.15, "knee": 6, "makeup": 4 },
            { "type": "reverb", "decay": 0.8, "mix": 0.2, "damping": 0.5, "preDelay": 0.02 }, { "type": "limiter", "ceiling": -3, "release": 0.1 }]);
        let bed = serde_json::json!([{ "type": "highpass", "frequency": 60, "q": 0.707 }]);
        let duck = serde_json::json!({ "amount": 9, "threshold": -35, "attack": 0.2, "hold": 0.3, "release": 0.6 });
        let mut clips = vec![serde_json::json!({ "file": "test-grabacion.wav", "fromSec": 1.2, "srcStartSec": 0.3, "durationSec": 6, "denoise": 12, "loudness": -18, "effects": effects, "volume": [[0, 0], [0.5, 1]] })];
        clips.extend((0..5).map(|i| serde_json::json!({ "fromSec": i as f64 * 1.7, "srcStartSec": 0.2, "durationSec": 1.7, "effects": bed, "duck": duck, "volume": 0.5 })));
        let a = audio(serde_json::json!({ "file": "test-base.wav", "endSec": 9, "clips": clips }));
        let root = format!("{}/target", env!("CARGO_MANIFEST_DIR"));
        let whole = windows(&root, &a, usize::MAX / 4);
        assert_eq!(whole.len(), (8.5 * RATE) as usize * 2);
        let worst = whole.iter().zip(windows(&root, &a, 50_001)).enumerate().map(|(i, (a, b))| ((a - b).abs(), i / 2)).fold((0.0, 0), |m, d| if d.0 > m.0 { d } else { m });
        assert!(worst.0 < 2e-4, "se separan {} en la muestra {}", worst.0, worst.1);
    }

    /// LUFS y pico real de un archivo según ffmpeg.
    fn ebur128(path: &str) -> (f64, f64) {
        let done = Command::new("ffmpeg").args(["-hide_banner", "-nostats", "-i", path, "-af", "ebur128=peak=true:framelog=quiet", "-f", "null", "-"]).output().unwrap();
        let said = String::from_utf8_lossy(&done.stderr).into_owned();
        let of = |name: &str| said.rsplit(name).next().unwrap().split_whitespace().next().unwrap().parse::<f64>().unwrap_or(f64::NEG_INFINITY);
        (of("I:"), of("Peak:"))
    }

    #[test]
    #[ignore = "necesita ffmpeg"]
    fn la_mezcla_sale_a_la_sonoridad_pedida_segun_ffmpeg() {
        // Ruido rosa que sube y baja, con golpes fuertes.
        make("-f lavfi -i anoisesrc=r=48000:d=20:a=0.3:c=pink:seed=7 -af volume='0.1+0.3*abs(sin(t))+0.5*lt(mod(t\\,2)\\,0.02)':eval=frame -ac 2", "programa.wav");
        let root = format!("{}/target", env!("CARGO_MANIFEST_DIR"));
        let a = audio(serde_json::json!({ "file": "test-programa.wav", "clips": [{ "fromSec": 0, "srcStartSec": 0, "durationSec": 20 }] }));
        let (was, _) = ebur128(&tmp("programa.wav"));
        for want in [-14.0, -23.0, -35.0] {
            let sound = Sound { encoder: "pcm_f32le".into(), options: vec![], container: "wav".into(), loudness: Some(want), ..Default::default() };
            let said = mix(&root, Some(&a), &tmp("nivel.wav"), &sound, &[], &Cancel::default()).unwrap().loudness.unwrap();
            let (got, peak) = ebur128(&tmp("nivel.wav"));
            assert!((got - want).abs() < 0.15 && peak < -0.85, "{want}: {got} LUFS, {peak} dBTP");
            assert!((said["input"].as_f64().unwrap() - was).abs() < 0.11 && (said["output"].as_f64().unwrap() - got).abs() < 0.11, "{said}, según ffmpeg {was} y {got}");
        }
        // En silencio no hay nada que subir.
        let hush = audio(serde_json::json!({ "file": "test-programa.wav", "clips": [{ "fromSec": 0, "srcStartSec": 0, "durationSec": 2, "volume": 0 }] }));
        assert!(mix(&root, Some(&hush), &tmp("nivel.wav"), &Sound { loudness: Some(-14.0), ..Default::default() }, &[], &Cancel::default()).unwrap().loudness.is_none());
    }

    #[test]
    fn una_mezcla_larga_se_guarda_en_un_archivo_y_sale_igual() {
        let part = |k: usize| -> Vec<f32> { (0..200_000).map(|i| ((i + k * 200_000) as f32 * 0.03).sin() * 0.2).collect() };
        let leveled = |parts: Vec<Vec<f32>>, name: &str| {
            let mut store = Store::new(&tmp(name));
            parts.into_iter().for_each(|p| store.push(p).unwrap());
            let mut out = Vec::new();
            let on_disk = std::path::Path::new(&unmixed(&tmp(name))).exists();
            let said = store.leveled(-14.0, &Cancel::default(), &mut |pcm| Ok(out.extend_from_slice(pcm))).unwrap();
            assert!(!std::path::Path::new(&unmixed(&tmp(name))).exists());
            (out, said, on_disk)
        };
        let long = leveled((0..4).map(part).collect(), "larga-disco");
        let short = leveled(vec![(0..4).flat_map(part).collect()], "larga-memoria");
        assert!(long.2 && !short.2);
        assert_eq!((long.0.len(), long.1), (800_000, short.1));
        assert!(long.0 == short.0);
    }
}
