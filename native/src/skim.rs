//! Leer un vídeo entero en pequeño, para mirar qué hay en él (scenes.rs, motion.rs, subjects.rs, track.rs): la GPU decodifica y encoge los fotogramas, y los núcleos
//! se los reparten según llegan.

use crate::ffmpeg::{self, from_frame, Frames};
use crate::layout::Stream;
use crate::patch::Picture;
use crate::probe;
use crate::scenes::Change;
use crate::source::{Packing, Source};
use serde_json::{json, Value};
use std::ops::Range;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::mpsc::sync_channel;
use std::sync::Arc;
use std::thread;

/// Píxeles de una miniatura.
const AREA: f64 = 6000.0;
/// Miniaturas que se leen de una vez.
const AT_ONCE: usize = 512;

/// `work` de cada número, repartido entre los núcleos.
pub fn many<T: Send>(range: Range<usize>, work: impl Fn(usize) -> T + Sync) -> Vec<T> {
    const EACH: usize = 8;
    let workers = thread::available_parallelism().map_or(1, |n| n.get()).min(range.len().div_ceil(EACH));
    if workers < 2 {
        return range.map(work).collect();
    }
    let next = AtomicUsize::new(range.start);
    let mut parts: Vec<(usize, Vec<T>)> = thread::scope(|s| {
        let take = || {
            let mut done = Vec::new();
            loop {
                let from = next.fetch_add(EACH, Ordering::Relaxed);
                if from >= range.end {
                    return done;
                }
                done.push((from, (from..(from + EACH).min(range.end)).map(&work).collect()));
            }
        };
        let all: Vec<_> = (0..workers).map(|_| s.spawn(take)).collect();
        all.into_iter().flat_map(|t| t.join().unwrap()).collect()
    });
    parts.sort_unstable_by_key(|p| p.0);
    parts.into_iter().flat_map(|p| p.1).collect()
}

/// Tamaño de las miniaturas de una imagen de `w` x `h`, y cuántas veces hay que partirla por la mitad para llegar. `by`: cuántas veces
/// más grandes que las de las escenas.
pub fn small((w, h): (u32, u32), by: u32) -> (u32, u32, u32) {
    let shape = (w.max(1) as f64 / h.max(1) as f64).clamp(1.0 / 6.0, 6.0);
    let side = |v: f64| ((v / 8.0).round() * 8.0) as u32 * by;
    let (to_w, to_h) = (side((AREA * shape).sqrt()), side((AREA / shape).sqrt()));
    (to_w, to_h, halvings((w, h), (to_w, to_h)))
}

/// Cuántas veces hay que partir por la mitad una imagen de `w` x `h` para llegar a la de `to`.
fn halvings((w, h): (u32, u32), to: (u32, u32)) -> u32 {
    (w as f64 / to.0 as f64).min(h as f64 / to.1 as f64).log2().ceil().max(0.0) as u32
}

/// De RGBA a NV12, sin más exactitud que la que hace falta para comparar.
fn nv12(rgba: &[u8], w: usize, h: usize) -> Vec<u8> {
    let at = |x: usize, y: usize| {
        let p = &rgba[(y * w + x) * 4..][..3];
        [p[0] as f32, p[1] as f32, p[2] as f32]
    };
    let luma = (0..w * h).map(|i| {
        let [r, g, b] = at(i % w, i / w);
        (0.2126 * r + 0.7152 * g + 0.0722 * b) as u8
    });
    let color = (0..w * h / 2).map(|i| {
        let (x, y) = (i % w / 2 * 2, i / w * 2);
        let [r, g, b] = [(0, 0), (1, 0), (0, 1), (1, 1)].map(|(i, j)| at(x + i, y + j)).into_iter().reduce(|a, b| [0, 1, 2].map(|k| a[k] + b[k])).unwrap().map(|v| v / 4.0);
        let luma = 0.2126 * r + 0.7152 * g + 0.0722 * b;
        (128.0 + if i % 2 == 0 { (b - luma) / 1.8556 } else { (r - luma) / 1.5748 }).clamp(0.0, 255.0) as u8
    });
    luma.chain(color).collect()
}

/// Lo que se mira de un vídeo: sin su transparencia y con sus colores tal cual. El 4:2:2 y el 4:4:4 también valen con el color a la mitad.
pub fn source(path: &str) -> anyhow::Result<Source> {
    Ok(Source { rich: false, ..Source::probe(path)?.opaque().raw() })
}

/// La luma de un fotograma NV12 de `w` x `h`, derecha (ver `Source::turn`).
pub fn upright(nv12: &[u8], w: usize, h: usize, turn: [i8; 4]) -> Picture {
    if turn == [1, 0, 0, 1] {
        return Picture { w, h, px: nv12[..w * h].to_vec() };
    }
    let (wide, tall) = if turn[0] == 0 { (h, w) } else { (w, h) };
    let [a, b, c, d] = turn.map(isize::from);
    // Al doble, para que el centro caiga en un número entero.
    let from = |x: usize, y: usize| {
        let (x, y) = ((2 * x + 1) as isize - wide as isize, (2 * y + 1) as isize - tall as isize);
        (((c * x + d * y + h as isize - 1) / 2) as usize) * w + ((a * x + b * y + w as isize - 1) / 2) as usize
    };
    Picture { w: wide, h: tall, px: (0..wide * tall).map(|i| nv12[from(i % wide, i / wide)]).collect() }
}

/// Unos cuantos fotogramas seguidos (los de `range`), en grises, derechos y a `size` (como está guardado).
pub fn some(path: &str, source: &Arc<Source>, beats: &Beats, size: (u32, u32), range: Range<usize>) -> anyhow::Result<Vec<Arc<Picture>>> {
    let halve = halvings(source.size, size);
    let (w, h) = if source.sideways() { (size.1, size.0) } else { size };
    let stream = from_frame(&Stream { file: path.into(), w, h, halve, source: source.clone(), ..Default::default() }, range.start, range.len(), source.fps);
    let stream = match &beats.list {
        // A medias entre el de antes y el primero.
        Some(list) if (1..list.len()).contains(&range.start) => Stream { step: 0, sharp: true, src_start_sec: (list[range.start - 1] + list[range.start]) / 2.0, ..stream },
        Some(_) => Stream { step: 0, ..stream },
        None => stream,
    };
    let (w, h) = (size.0 as usize, size.1 as usize);
    let one = |frame: anyhow::Result<Vec<u8>>| {
        let frame = frame?;
        Ok(Arc::new(match source.packing() {
            Packing::Rgba => upright(&nv12(&frame, w, h), w, h, source.turn),
            _ => upright(&frame, w, h, source.turn),
        }))
    };
    Frames::open(path, &stream, source.fps)?.take(range.len()).map(one).collect()
}

/// Lee un vídeo entero. `work` hace algo con cada fotograma (su número, ancho, alto y NV12, como está guardado: sin enderezar), y `take`
/// recibe, en orden, un puñado de lo que sale. `every`: todos los del archivo, vayan al ritmo que vayan; si no, los que se ven a sus fps.
pub fn read<T: Send>(path: &str, source: &Arc<Source>, by: u32, every: bool, work: impl Fn(usize, usize, usize, &[u8]) -> T + Sync, mut take: impl FnMut(Vec<T>)) -> anyhow::Result<()> {
    let (w, h, _) = small(source.shape, by);
    let halve = halvings(source.size, (w, h));
    let stream = Stream { file: path.into(), halve, source: source.clone(), ..Default::default() };
    let stream = if source.sideways() { Stream { w: h, h: w, ..stream } } else { Stream { w, h, ..stream } };
    let stream = from_frame(&stream, 0, i32::MAX as usize, source.fps);
    let stream = if every { Stream { step: 0, ..stream } } else { stream };
    let (w, h) = (w as usize, h as usize);

    let at_once = AT_ONCE / by as usize;
    let mut frames = Frames::open(path, &stream, source.fps)?;
    let (tx, rx) = sync_channel(2);
    let reader = thread::spawn(move || loop {
        let part: anyhow::Result<Vec<_>> = frames.by_ref().take(at_once).collect();
        let last = part.as_ref().map_or(true, |p| p.len() < at_once);
        if tx.send(part).is_err() || last {
            break;
        }
    });
    let mut before = 0;
    for part in rx {
        let part = part?;
        take(many(0..part.len(), |i| match source.packing() {
            Packing::Rgba => work(before + i, w, h, &nv12(&part[i], w, h)),
            _ => work(before + i, w, h, &part[i]),
        }));
        before += part.len();
    }
    reader.join().map_err(|_| anyhow::anyhow!("the reader of {path} stopped"))
}

/// El ritmo de un vídeo del que hacen falta todos los fotogramas, vayan como vayan.
pub struct Beats {
    /// El segundo de cada uno, si se sabe.
    list: Option<Vec<f64>>,
    /// Los que tiene de media en un segundo.
    pub pace: f64,
    /// Los que se esperan.
    pub expected: Option<usize>,
}

impl Beats {
    pub fn of(path: &str, source: &Source) -> Self {
        let list = probe::beats(path, source.track).filter(|b| b.len() > 1);
        let (pace, expected) = match &list {
            Some(b) => ((b.len() - 1) as f64 / (b[b.len() - 1] - b[0]), Some(b.len())),
            None => (source.fps, source.end.map(|end| ((end - source.start) * source.fps).round() as usize)),
        };
        Self { list, pace, expected }
    }

    /// El fotograma que se ve en el segundo `at` del archivo.
    pub fn frame_at(&self, source: &Source, at: f64) -> usize {
        const EARLY: f64 = 1e-3;
        match &self.list {
            Some(list) => list.partition_point(|t| *t <= at + EARLY).max(1) - 1,
            None => ((at + EARLY - source.start) * source.fps).max(0.0) as usize,
        }
    }

    /// Si `read` los tiene que dar todos.
    pub fn uneven(&self) -> bool {
        self.list.is_some()
    }

    /// Lo que hace falta para saber qué fotograma se ve en cada momento, el tamaño del vídeo (derecho y con píxeles cuadrados) y dónde cambia de escena: `seen` son los
    /// fotogramas que han salido. `times`, si no van a un ritmo fijo, es el segundo en el que se empieza a ver cada uno.
    pub fn told(self, source: &Source, seen: usize, cuts: &[Change]) -> Value {
        const EXACT: f64 = 2e-5;
        let slack = ffmpeg::slack(source);
        let (w, h) = source.shape;
        let [width, height] = if source.sideways() { [h, w] } else { [w, h] }.map(f64::from);
        let cuts: Vec<_> = cuts.iter().map(|c| json!({ "from": c.from, "to": c.to, "kind": c.kind.name() })).collect();
        let mut found = json!({ "fps": source.fps, "start": source.start, "slack": slack, "width": width, "height": height, "frames": seen, "cuts": cuts });
        // Si no salen tantos como dice el archivo (los hay que guardan cada campo aparte), valen los fps que declara.
        let even = |(i, t): (usize, &f64)| (t - source.start - i as f64 / source.fps).abs() <= EXACT;
        if let Some(list) = self.list.filter(|b| (b.len() == seen || !source.steady) && !b.iter().enumerate().all(even)) {
            found["times"] = list.iter().take(seen).map(|t| ((t - slack) * 1e6).round() / 1e6).collect();
        }
        found
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn las_miniaturas_guardan_la_forma() {
        assert_eq!(small((1920, 1080), 1), (104, 56, 5));
        assert_eq!(small((1080, 1920), 1), (56, 104, 5));
        assert_eq!(small((640, 480), 1), (88, 64, 3));
        assert_eq!(small((64, 64), 1), (80, 80, 0), "una más pequeña que su miniatura");
        assert_eq!(small((4000, 10), 1), (192, 32, 0), "una tira");
        assert_eq!(small((1920, 1080), 6), (624, 336, 2), "seis veces más grandes");
    }
}
