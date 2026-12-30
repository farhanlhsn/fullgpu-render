//! Cómo se mueve la cámara de un vídeo de un fotograma al siguiente (`--motion`), para estabilizarlo; qué se hace con ello lo decide
//! sdk/steady.mjs. En una versión pequeña se siguen unos cientos de esquinas (Lucas-Kanade por pirámides) y se busca el movimiento, giro y
//! cambio de tamaño que más explica. Lo que se mueve por su cuenta delante del fondo no cuenta, aunque llegue a ser casi todo el cuadro:
//! cada zona vale según lo que lleva haciendo lo mismo que la cámara.

use crate::scenes::{Finder, Thumb};
use crate::skim::{self, many};
use crate::source::Source;
use crate::{ffmpeg, probe};
use serde_json::{json, Value};
use std::io::Write;
use std::sync::Arc;
use std::time::Instant;

/// Cuántas veces más grande que las miniaturas de las escenas es lo que se mira: unos 624 x 336.
const BY: u32 = 6;
/// Lado de las celdas en las que se busca una esquina, y lo que tiene que destacar.
const CELL: usize = 24;
const CORNER: f32 = 75.0;
/// La ventana que se sigue mide 2 * R + 1.
const R: usize = 7;
const SIDE: usize = 2 * R + 1;
const WINDOW: usize = SIDE * SIDE;
/// Lo que se puede apartar una esquina, en píxeles, al seguirla de vuelta.
const RETURN: f32 = 0.5;
/// Lo que se puede apartar una esquina del movimiento de la cámara, en píxeles.
const CLOSE: f64 = 1.0;
/// Con menos esquinas que estas, o si menos de esta parte dice lo mismo, no se sabe cómo se ha movido.
const FEWEST: usize = 8;
const AGREE: f64 = 0.2;

/// Un plano de luma, con decimales.
struct Plane {
    w: usize,
    h: usize,
    px: Vec<f32>,
}

impl Plane {
    /// A la mitad, desenfocando con 1-3-3-1 en cada eje.
    fn half(&self) -> Self {
        let (w, h) = (self.w / 2, self.h / 2);
        let near = |i: usize, by: isize, n: usize| (2 * i as isize + by).clamp(0, n as isize - 1) as usize;
        let mut wide = vec![0.0; w * self.h];
        for (to, row) in wide.chunks_exact_mut(w).zip(self.px.chunks_exact(self.w)) {
            for (x, v) in to.iter_mut().enumerate() {
                *v = (row[near(x, -1, self.w)] + 3.0 * row[2 * x] + 3.0 * row[2 * x + 1] + row[near(x, 2, self.w)]) / 8.0;
            }
        }
        let mut px = vec![0.0; w * h];
        for (y, to) in px.chunks_exact_mut(w).enumerate() {
            let [a, b, c, d] = [-1, 0, 1, 2].map(|i| &wide[near(y, i, self.h) * w..][..w]);
            for (x, v) in to.iter_mut().enumerate() {
                *v = (a[x] + 3.0 * b[x] + 3.0 * c[x] + d[x]) / 8.0;
            }
        }
        Self { w, h, px }
    }

    /// Si una ventana de `r` píxeles a cada lado de (x, y) cabe entera.
    fn holds(&self, x: f32, y: f32, r: usize) -> bool {
        let r = r as f32 + 1.0;
        x >= r && y >= r && x < self.w as f32 - 1.0 - r && y < self.h as f32 - 1.0 - r
    }

    /// Los píxeles de una ventana de lado `n` centrada en (x, y), que puede caer entre dos.
    fn window(&self, x: f32, y: f32, n: usize, out: &mut [f32]) {
        let (u, v) = (x.fract(), y.fract());
        let from = (y as usize - n / 2) * self.w + x as usize - n / 2;
        let [a, b, c, d] = [(1.0 - u) * (1.0 - v), u * (1.0 - v), (1.0 - u) * v, u * v];
        for (j, to) in out.chunks_exact_mut(n).enumerate() {
            let p = &self.px[from + j * self.w..][..n + 1];
            let q = &self.px[from + (j + 1) * self.w..][..n + 1];
            for i in 0..n {
                to[i] = a * p[i] + b * p[i + 1] + c * q[i] + d * q[i + 1];
            }
        }
    }
}

/// La suma de los 7 x 7 de alrededor de cada píxel.
fn around(a: &[f32], w: usize, h: usize) -> Vec<f32> {
    const K: usize = 3;
    // Primero por filas y luego por columnas.
    let line = |from: &[f32], to: &mut [f32], start: usize, step: usize, n: usize| {
        let mut sum: f32 = (0..K).map(|i| from[start + i * step]).sum();
        for i in 0..n {
            if i + K < n {
                sum += from[start + (i + K) * step];
            }
            if i > K {
                sum -= from[start + (i - K - 1) * step];
            }
            to[start + i * step] = sum;
        }
    };
    let (mut wide, mut out) = (vec![0.0; w * h], vec![0.0; w * h]);
    (0..h).for_each(|y| line(a, &mut wide, y * w, 1, w));
    (0..w).for_each(|x| line(&wide, &mut out, x, w, h));
    out
}

/// Un fotograma listo para compararlo con otro.
struct View {
    /// Cada uno a la mitad que el anterior.
    levels: Vec<Plane>,
    corners: Vec<[f32; 2]>,
}

impl View {
    fn new(w: usize, h: usize, luma: &[u8]) -> Self {
        let mut levels = vec![Plane { w, h, px: luma[..w * h].iter().map(|v| *v as f32).collect() }];
        while levels.len() < 5 && levels.last().is_some_and(|p| p.w.min(p.h) >= 80) {
            levels.push(levels[levels.len() - 1].half());
        }
        // A la mitad de tamaño se encuentran las mismas en la cuarta parte de tiempo.
        let corners = corners(&levels[1]).into_iter().map(|[x, y]| [x * 2.0 + 0.5, y * 2.0 + 0.5]).collect();
        Self { levels, corners }
    }
}

/// La mejor esquina de cada celda: donde la imagen cambia en todas direcciones (el menor autovalor de su tensor de estructura).
fn corners(p: &Plane) -> Vec<[f32; 2]> {
    let (w, h, cell) = (p.w, p.h, CELL / 2);
    let mut tensor = [(); 3].map(|_| vec![0.0; w * h]);
    for y in 1..h - 1 {
        for k in y * w + 1..(y + 1) * w - 1 {
            let (gx, gy) = ((p.px[k + 1] - p.px[k - 1]) * 0.5, (p.px[k + w] - p.px[k - w]) * 0.5);
            (tensor[0][k], tensor[1][k], tensor[2][k]) = (gx * gx, gx * gy, gy * gy);
        }
    }
    let [xx, xy, yy] = tensor.map(|t| around(&t, w, h));
    let edge = R / 2 + 3;
    let mut out = Vec::new();
    for top in (0..h / cell).map(|j| j * cell) {
        for left in (0..w / cell).map(|i| i * cell) {
            let mut best = (CORNER, None);
            for y in top.max(edge)..(top + cell).min(h - edge) {
                for x in left.max(edge)..(left + cell).min(w - edge) {
                    let (a, b, c) = (xx[y * w + x], xy[y * w + x], yy[y * w + x]);
                    let least = 0.5 * (a + c - ((a - c).powi(2) + 4.0 * b * b).sqrt());
                    if least > best.0 {
                        best = (least, Some([x as f32, y as f32]));
                    }
                }
            }
            out.extend(best.1);
        }
    }
    out
}

/// Dónde está en `b` lo que en `a` está en `p`.
fn follow(a: &View, b: &View, p: [f32; 2]) -> Option<[f32; 2]> {
    const WIDE: usize = SIDE + 2;
    let mean = |v: &[f32; WINDOW]| v.iter().sum::<f32>() / WINDOW as f32;
    let mut moved = [0.0f32; 2];
    for level in (0..a.levels.len()).rev() {
        let (pa, pb) = (&a.levels[level], &b.levels[level]);
        let k = 1.0 / (1 << level) as f32;
        let (x, y) = ((p[0] + 0.5) * k - 0.5, (p[1] + 0.5) * k - 0.5);
        if level + 1 < a.levels.len() {
            moved = moved.map(|v| v * 2.0);
        }
        // En pequeño, una ventana puede no caber cerca del borde: se sigue con la siguiente. En la última, se deja.
        let last = level == 0;
        if !pa.holds(x, y, R + 1) {
            if last { return None } else { continue }
        }
        let mut wide = [0.0; WIDE * WIDE];
        pa.window(x, y, WIDE, &mut wide);
        let (mut was, mut gx, mut gy) = ([0.0; WINDOW], [0.0; WINDOW], [0.0; WINDOW]);
        for i in 0..WINDOW {
            let c = (i / SIDE + 1) * WIDE + i % SIDE + 1;
            (was[i], gx[i], gy[i]) = (wide[c], (wide[c + 1] - wide[c - 1]) * 0.5, (wide[c + WIDE] - wide[c - WIDE]) * 0.5);
        }
        // Sin sus medias, un cambio de luz no es un movimiento.
        for v in [&mut was, &mut gx, &mut gy] {
            let m = mean(v);
            v.iter_mut().for_each(|v| *v -= m);
        }
        let (mut xx, mut xy, mut yy) = (0.0, 0.0, 0.0);
        for (x, y) in gx.iter().zip(&gy) {
            (xx, xy, yy) = (xx + x * x, xy + x * y, yy + y * y);
        }
        let det = xx * yy - xy * xy;
        if det < 1e-4 * (xx + yy).powi(2).max(1.0) {
            if last { return None } else { continue }
        }
        let mut now = [0.0; WINDOW];
        for _ in 0..12 {
            let (u, v) = (x + moved[0], y + moved[1]);
            if !pb.holds(u, v, R) {
                if last { return None } else { break }
            }
            pb.window(u, v, SIDE, &mut now);
            let m = mean(&now);
            let (mut bx, mut by) = (0.0, 0.0);
            for i in 0..WINDOW {
                let d = now[i] - m - was[i];
                (bx, by) = (bx + d * gx[i], by + d * gy[i]);
            }
            let step = [(yy * bx - xy * by) / det, (xx * by - xy * bx) / det];
            moved = [moved[0] - step[0], moved[1] - step[1]];
            if step[0] * step[0] + step[1] * step[1] < 1e-4 {
                break;
            }
        }
    }
    Some([p[0] + moved[0], p[1] + moved[1]])
}

/// Un mismo punto en dos fotogramas, en píxeles desde el centro de lo que se ve.
type Pair = [[f64; 2]; 2];

/// Las esquinas de `a` que se encuentran en `b` y, al buscarlas de vuelta, siguen en su sitio.
fn pairs(a: &View, b: &View, place: impl Fn([f32; 2]) -> [f64; 2]) -> Vec<Pair> {
    let kept = a.corners.iter().filter_map(|&p| {
        let q = follow(a, b, p)?;
        let back = follow(b, a, q)?;
        ((back[0] - p[0]).hypot(back[1] - p[1]) <= RETURN).then(|| [place(p), place(q)])
    });
    kept.collect()
}

/// Un giro con cambio de tamaño (a, b) y un desplazamiento: x' = a x - b y + move.0, y' = b x + a y + move.1.
#[derive(Clone, Copy, Debug)]
pub struct Motion {
    a: f64,
    b: f64,
    shift: [f64; 2],
}

impl Motion {
    /// El que mejor lleva unos puntos a otros, por mínimos cuadrados con pesos.
    fn fit<'a>(pairs: impl Iterator<Item = (&'a Pair, f64)> + Clone) -> Option<Self> {
        let sum: f64 = pairs.clone().map(|p| p.1).sum();
        let mean = |i: usize, k: usize| pairs.clone().map(|(p, w)| w * p[i][k]).sum::<f64>() / sum;
        let [p, q] = [0, 1].map(|i| [mean(i, 0), mean(i, 1)]);
        let (mut n, mut a, mut b) = (0.0, 0.0, 0.0);
        for ([from, to], w) in pairs {
            let ([x, y], [u, v]) = ([from[0] - p[0], from[1] - p[1]], [to[0] - q[0], to[1] - q[1]]);
            (n, a, b) = (n + w * (x * x + y * y), a + w * (x * u + y * v), b + w * (x * v - y * u));
        }
        if !(sum > 1e-9 && n > 1e-9) {
            return None;
        }
        (a, b) = (a / n, b / n);
        Some(Self { a, b, shift: [q[0] - a * p[0] + b * p[1], q[1] - b * p[0] - a * p[1]] })
    }

    /// Como se cuenta: el desplazamiento en anchos, el giro en radianes y el logaritmo de lo que crece.
    fn told(&self, width: f64) -> [f64; 4] {
        [self.shift[0] / width, self.shift[1] / width, self.b.atan2(self.a), self.a.hypot(self.b).ln()].map(|v| (v * 1e7).round() / 1e7)
    }

    /// Lo que se aparta un punto de donde lo pone.
    fn miss(&self, [[x, y], [u, v]]: &Pair) -> f64 {
        (self.a * x - self.b * y + self.shift[0] - u).hypot(self.b * x + self.a * y + self.shift[1] - v)
    }
}

/// Lo que se puede fiar uno de cada zona del cuadro: de 0, siempre va por su cuenta, a 1, siempre va con la cámara.
pub struct Trust {
    size: [f64; 2],
    /// Si todavía no se ha visto nada de esta escena.
    fresh: bool,
    zones: [f64; Self::ACROSS * Self::DOWN],
}

impl Trust {
    const ACROSS: usize = 16;
    const DOWN: usize = 9;
    /// Lo que dura lo que se sabe de un fotograma al siguiente, y lo menos que vale una zona.
    const KEEP: f64 = 0.8;
    const LEAST: f64 = 0.05;
    /// Fotogramas de una escena que se miran por adelantado, para saber ya en el primero qué va por su cuenta.
    const PEEK: usize = 15;

    /// `size`: ancho y alto del cuadro, en los píxeles de los puntos.
    pub fn new(size: [f64; 2]) -> Self {
        Self { size, fresh: true, zones: [1.0; Self::ACROSS * Self::DOWN] }
    }

    fn zone(&self, [x, y]: [f64; 2]) -> usize {
        let at = |v: f64, size: f64, n: usize| ((v / size + 0.5) * n as f64).clamp(0.0, n as f64 - 1.0) as usize;
        at(y, self.size[1], Self::DOWN) * Self::ACROSS + at(x, self.size[0], Self::ACROSS)
    }

    /// Cómo se ha movido la cámara en cada uno de unos fotogramas seguidos, si se puede saber: los puntos seguidos, y cuántos se han buscado.
    pub fn motions(&mut self, all: &[(Vec<Pair>, usize)]) -> Vec<Option<Motion>> {
        let one = |i: usize| {
            if self.fresh {
                let mut ahead = Self::new(self.size);
                for (pairs, corners) in all[i..].iter().take(Self::PEEK) {
                    if ahead.motion(pairs, *corners).is_none() {
                        break;
                    }
                    self.zones = ahead.zones;
                }
            }
            self.motion(&all[i].0, all[i].1)
        };
        (0..all.len()).map(one).collect()
    }

    fn motion(&mut self, pairs: &[Pair], corners: usize) -> Option<Motion> {
        // Casi nada de lo que había sigue ahí: es otro sitio, y lo que se sabía de cada zona ya no vale.
        if pairs.len() < FEWEST || pairs.len() * 4 < corners {
            *self = Self::new(self.size);
            return None;
        }
        self.fresh = false;
        // Al cuadrado: muchos de una zona dudosa no pesan más que unos pocos de una segura.
        let worth: Vec<f64> = pairs.iter().map(|p| self.zones[self.zone(p[0])].max(Self::LEAST).powi(2)).collect();
        let found = agree(pairs, &worth, self.size[0])?;
        let with = |p: &&Pair, near: f64| found.miss(p) < near;
        let (mut all, mut same) = ([0.0; Self::ACROSS * Self::DOWN], [0.0; Self::ACROSS * Self::DOWN]);
        for p in pairs {
            let zone = self.zone(p[1]);
            all[zone] += 1.0;
            same[zone] += f64::from(with(&p, 1.5 * CLOSE));
        }
        for (zone, (all, same)) in self.zones.iter_mut().zip(all.iter().zip(same)) {
            let now = if *all > 0.0 { same / all } else { 0.5 };
            *zone = Self::KEEP * *zone + (1.0 - Self::KEEP) * now;
        }
        let agreed = pairs.iter().filter(|p| with(p, CLOSE)).count();
        (agreed >= FEWEST && agreed as f64 >= AGREE * pairs.len() as f64).then_some(found)
    }
}

/// El movimiento en el que coinciden más puntos, cada uno con lo que vale: se prueba el de muchas parejas al azar, y se afina el mejor.
fn agree(pairs: &[Pair], worth: &[f64], width: f64) -> Option<Motion> {
    const TRIES: usize = 300;
    let upto: Vec<f64> = worth.iter().scan(0.0, |sum, w| { *sum += w; Some(*sum) }).collect();
    // Al azar, más los que más valen, pero siempre los mismos: el mismo vídeo da siempre lo mismo.
    let mut seed = 12345u64;
    let mut dice = || {
        seed ^= seed << 13;
        seed ^= seed >> 7;
        seed ^= seed << 17;
        let at = (seed >> 11) as f64 / (1u64 << 53) as f64 * upto[upto.len() - 1];
        upto.partition_point(|sum| *sum <= at).min(pairs.len() - 1)
    };
    let mut best: Option<(f64, Motion)> = None;
    for _ in 0..TRIES {
        let (p, q) = (&pairs[dice()], &pairs[dice()]);
        // Dos puntos juntos no dicen bien cuánto ha girado.
        if (p[0][0] - q[0][0]).hypot(p[0][1] - q[0][1]) < 0.1 * width {
            continue;
        }
        let Some(m) = Motion::fit([(p, 1.0), (q, 1.0)].into_iter()).filter(|m| (m.a.hypot(m.b) - 1.0).abs() < 0.2) else { continue };
        let cost = pairs.iter().zip(worth).map(|(p, w)| w * (m.miss(p) / CLOSE).powi(2).min(1.0)).sum();
        if best.is_none_or(|b| cost < b.0) {
            best = Some((cost, m));
        }
    }
    let mut found = best?.1;
    for turn in 0..10 {
        // Mínimos cuadrados, contando menos cuanto más se aparta: primero con manga ancha.
        let near = if turn < 4 { 1.5 * CLOSE } else { CLOSE };
        let m = found;
        found = Motion::fit(pairs.iter().zip(worth).map(|(p, w)| (p, w * (1.0 - (m.miss(p) / near).powi(2)).max(0.0).powi(2))))?;
    }
    Some(found)
}

/// Los segundos en los que se empieza a ver cada fotograma, si no son los que tocan a un ritmo fijo.
fn uneven(source: &Source, beats: &[f64]) -> Option<Vec<f64>> {
    const EXACT: f64 = 2e-5;
    let slack = ffmpeg::slack(source);
    let even = |(i, t): (usize, &f64)| (t - source.start - i as f64 / source.fps).abs() <= EXACT;
    (!beats.iter().enumerate().all(even)).then(|| beats.iter().map(|t| ((t - slack) * 1e6).round() / 1e6).collect())
}

/// Cómo se mueve la cámara de un vídeo, y dónde cambia de escena. `told`: cuántos fotogramas se han mirado y, si se sabe, cuántos hay.
/// `motions[i]`: dónde se ve en el fotograma i + 1 el centro del i (en anchos, desde el centro), lo que ha girado la imagen (en radianes) y el
/// logaritmo de lo que ha crecido; null si no se sabe. `times`, si no van a un ritmo fijo, es el segundo de cada fotograma.
pub fn measure(path: &str, mut told: impl FnMut(usize, Option<usize>)) -> anyhow::Result<Value> {
    let source = Arc::new(skim::source(path)?);
    let beats = probe::beats(path, source.track).filter(|b| b.len() > 1);
    let (pace, expected) = match &beats {
        Some(b) => ((b.len() - 1) as f64 / (b[b.len() - 1] - b[0]), Some(b.len())),
        None => (source.fps, source.end.map(|end| ((end - source.start) * source.fps).round() as usize)),
    };
    // Los fotogramas llegan sin enderezar.
    let (w, h, _) = skim::small(source.size, BY);
    let stored = [source.size.0 as f64, source.size.1 as f64];
    let [width, height] = if source.sideways() { [stored[1], stored[0]] } else { stored };
    let scale = if source.sideways() { h } else { w } as f64 / width;
    let turn = source.turn.map(f64::from);
    let place = |[x, y]: [f32; 2]| {
        let [u, v] = [((x as f64 + 0.5) / w as f64 - 0.5) * stored[0] * scale, ((y as f64 + 0.5) / h as f64 - 0.5) * stored[1] * scale];
        [turn[0] * u + turn[2] * v, turn[1] * u + turn[3] * v]
    };
    let size = [width * scale, height * scale];

    let mut finder = Finder::new(pace);
    let mut trust = Trust::new(size);
    let mut views: Vec<View> = Vec::new();
    let mut motions = Vec::new();
    let mut seen = 0;
    skim::read(path, &source, BY, beats.is_some(), |w, h, nv12| (Thumb::shrunk(w, h, BY as usize, nv12), View::new(w, h, nv12)), |part| {
        seen += part.len();
        let (thumbs, more): (Vec<_>, Vec<_>) = part.into_iter().unzip();
        finder.add(thumbs);
        views.extend(more);
        let found = many(1..views.len().max(1), |i| (pairs(&views[i - 1], &views[i], place), views[i - 1].corners.len()));
        motions.extend(trust.motions(&found).into_iter().map(|m| m.map(|m| m.told(size[0]))));
        views.drain(..views.len().saturating_sub(1));
        told(seen, expected);
    })?;
    // Si no salen tantos como dice el archivo (los hay que guardan cada campo aparte), valen los fps que declara.
    let times = beats.filter(|b| b.len() == seen || !source.steady).and_then(|b| uneven(&source, &b));
    let cuts: Vec<_> = finder.finish().iter().map(|c| json!({ "from": c.from, "to": c.to, "kind": c.kind.name() })).collect();
    let mut found = json!({ "fps": source.fps, "start": source.start, "slack": ffmpeg::slack(&source), "width": width, "height": height, "frames": seen, "motions": motions, "cuts": cuts });
    if let Some(mut times) = times {
        times.truncate(seen);
        found["times"] = times.into();
    }
    Ok(found)
}

/// Escribe en `out`, según avanza, líneas { "progress": { "frames", "of" } }, y al final lo que ha medido.
pub fn serve(path: &str, mut out: impl Write) -> anyhow::Result<()> {
    let t = Instant::now();
    let mut found = measure(path, |frames, of| {
        let _ = writeln!(out, "{}", json!({ "progress": { "frames": frames, "of": of } }));
    })?;
    found["ms"] = (t.elapsed().as_secs_f64() * 1000.0).into();
    found["warnings"] = crate::warn::all().into();
    writeln!(out, "{found}")?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::feed::Cancel;

    const W: usize = 640;
    const H: usize = 360;

    /// Una cámara que mira a (x, y), girada `turn` radianes y a `zoom` aumentos.
    #[derive(Clone, Copy)]
    struct Camera {
        x: f64,
        y: f64,
        turn: f64,
        zoom: f64,
    }

    const STILL: Camera = Camera { x: 0.0, y: 0.0, turn: 0.0, zoom: 1.0 };

    /// El pulso de una mano.
    fn hand(i: usize) -> Camera {
        let t = i as f64;
        Camera { x: 5.0 * (t * 0.9).sin() + 7.0 * (t * 0.31).sin(), y: 4.0 * (t * 0.77).cos() + 6.0 * (t * 0.23).sin(), turn: 0.006 * (t * 0.6).sin(), zoom: 1.0 + 0.004 * (t * 0.5).sin() }
    }

    /// Manchas de dos tamaños que dependen de `seed`, en el punto (x, y) de la escena.
    fn spots(seed: u32, x: f64, y: f64) -> f64 {
        let hash = |a: i32, b: i32, k: u32| {
            let mut h = (a as u32).wrapping_mul(0x9E37_79B1) ^ (b as u32).wrapping_mul(0x85EB_CA77) ^ (seed * 8 + k).wrapping_mul(0xC2B2_AE3D);
            h = (h ^ (h >> 15)).wrapping_mul(0x2C1B_3C6D);
            h = (h ^ (h >> 12)).wrapping_mul(0x297A_2D39);
            ((h ^ (h >> 15)) & 0xFFFF) as f64 / 65535.0
        };
        let noise = |x: f64, y: f64, k: u32| {
            let (a, b) = (x.floor(), y.floor());
            let [u, v] = [x - a, y - b].map(|t| t * t * (3.0 - 2.0 * t));
            let at = |i: i32, j: i32| hash(a as i32 + i, b as i32 + j, k);
            (at(0, 0) * (1.0 - u) + at(1, 0) * u) * (1.0 - v) + (at(0, 1) * (1.0 - u) + at(1, 1) * u) * v
        };
        20.0 + 200.0 * (0.6 * noise(x / 37.0, y / 37.0, 0) + 0.4 * noise(x / 9.0, y / 9.0, 1))
    }

    /// Lo que ve la cámara, en grises. `front`: el centro y el radio de algo redondo que hay delante, en el cuadro, y su dibujo.
    fn shot(seed: u32, c: Camera, front: Option<([f64; 2], f64, u32)>) -> Vec<u8> {
        let (cos, sin) = (c.turn.cos() / c.zoom, c.turn.sin() / c.zoom);
        let see = |i: usize| {
            let (u, v) = ((i % W) as f64 + 0.5 - W as f64 / 2.0, (i / W) as f64 + 0.5 - H as f64 / 2.0);
            if let Some(([x, y], r, drawing)) = front {
                if (u - x).hypot(v - y) < r {
                    return spots(drawing, u - x, v - y);
                }
            }
            spots(seed, c.x + cos * u + sin * v, c.y - sin * u + cos * v)
        };
        (0..W * H).map(|i| see(i).round() as u8).collect()
    }

    fn found(film: &[Vec<u8>]) -> Vec<Option<Motion>> {
        let views = many(0..film.len(), |i| View::new(W, H, &film[i]));
        let mut trust = Trust::new([W as f64, H as f64]);
        let place = |[x, y]: [f32; 2]| [x as f64 + 0.5 - W as f64 / 2.0, y as f64 + 0.5 - H as f64 / 2.0];
        trust.motions(&views.windows(2).map(|v| (pairs(&v[0], &v[1], place), v[0].corners.len())).collect::<Vec<_>>())
    }

    /// Lo que se equivoca en las esquinas del cuadro, en píxeles, al pasar de una cámara a otra.
    fn off(m: &Motion, a: Camera, b: Camera) -> f64 {
        let corners = [[-1.0, -1.0], [1.0, -1.0], [-1.0, 1.0], [1.0, 1.0]].map(|[i, j]: [f64; 2]| [i * W as f64 / 2.0, j * H as f64 / 2.0]);
        let misses = corners.map(|[u, v]| {
            let (cos, sin) = (a.turn.cos() / a.zoom, a.turn.sin() / a.zoom);
            let (x, y) = (a.x + cos * u + sin * v - b.x, a.y - sin * u + cos * v - b.y);
            let to = [b.zoom * (b.turn.cos() * x - b.turn.sin() * y), b.zoom * (b.turn.sin() * x + b.turn.cos() * y)];
            m.miss(&[[u, v], to])
        });
        misses.into_iter().fold(0.0, f64::max)
    }

    #[test]
    fn sigue_a_una_camara_en_la_mano() {
        let film: Vec<_> = (0..20).map(|i| shot(1, hand(i), None)).collect();
        for (i, m) in found(&film).iter().enumerate() {
            let off = off(&m.expect("se puede seguir"), hand(i), hand(i + 1));
            assert!(off < 0.1, "fotograma {i}: {off} px");
        }
    }

    #[test]
    fn un_movimiento_rapido_o_un_cambio_de_luz_no_la_pierden() {
        let far = Camera { x: 36.0, y: -15.0, turn: 0.03, zoom: 1.02 };
        let dark: Vec<u8> = shot(2, far, None).iter().map(|v| (*v as f64 * 0.8 + 20.0) as u8).collect();
        let m = found(&[shot(2, STILL, None), dark])[0].expect("se puede seguir");
        assert!(off(&m, STILL, far) < 0.3, "{} px", off(&m, STILL, far));
    }

    #[test]
    fn lo_que_pasa_por_delante_no_es_la_camara() {
        // Entra despacio por un lado, y al final tapa más de la mitad del cuadro.
        let film: Vec<_> = (0..70).map(|i| shot(3, hand(i), Some(([-420.0 + 6.0 * i as f64, 20.0], 235.0, 50)))).collect();
        for (i, m) in found(&film).iter().enumerate() {
            let off = off(&m.expect("se puede seguir"), hand(i), hand(i + 1));
            // Según el dibujo, lo que más se aparta va de 0.02 a 0.1 px; siguiendo a lo de delante serían 13.
            assert!(off < 0.2, "fotograma {i}: {off} px");
        }
    }

    #[test]
    fn se_sabe_que_es_el_fondo_desde_el_primer_fotograma() {
        // Lo de delante tapa más que el fondo. Al principio se mueve entero, y luego cada parte por su lado: ya no se puede seguir.
        let film: Vec<_> = (0..20).map(|i| shot(9, hand(i), Some(([8.0 * i.min(1) as f64, 10.0], 205.0, 50 + i.saturating_sub(1) as u32)))).collect();
        let found = found(&film);
        for (i, m) in found.iter().enumerate() {
            let off = off(&m.expect("se puede seguir"), hand(i), hand(i + 1));
            assert!(off < 0.4, "fotograma {i}: {off} px");
        }
    }

    #[test]
    fn donde_no_hay_nada_que_seguir_no_se_sabe() {
        let grey = vec![90; W * H];
        let film = [grey.clone(), grey, shot(4, STILL, None), shot(5, STILL, None), shot(5, hand(3), None)];
        let found = found(&film);
        assert!(found[..3].iter().all(Option::is_none), "liso, y otro sitio: {found:?}");
        assert!(off(&found[3].unwrap(), STILL, hand(3)) < 0.1);
    }

    /// Una película de 640 x 360 a 30 fps, sin comprimir, y codificada como digan `args`.
    fn clip(name: &str, film: &[Vec<u8>], args: &[&str]) -> String {
        let path = std::env::temp_dir().join(format!("camara-{}-{name}", std::process::id())).to_string_lossy().into_owned();
        let raw = format!("{path}.raw");
        std::fs::write(&raw, film.concat()).unwrap();
        let mut all = ffmpeg::strings(&["-v", "error", "-y", "-f", "rawvideo", "-pix_fmt", "gray", "-s", "640x360", "-r", "30", "-i", &raw]);
        all.extend(ffmpeg::strings(args));
        all.push(path.clone());
        ffmpeg::run(&all, &Cancel::default()).unwrap();
        std::fs::remove_file(raw).unwrap();
        path
    }

    fn measured(path: &str) -> Value {
        let mut told = Vec::new();
        let found = measure(path, |n, of| told.push((n, of)));
        std::fs::remove_file(path).unwrap();
        let found = found.unwrap();
        assert_eq!(told.last().unwrap().0, found["frames"].as_u64().unwrap() as usize);
        found
    }

    /// Dónde dice que está en el siguiente el centro de un fotograma, en píxeles de 640 de ancho.
    fn shift(found: &Value, i: usize) -> [f64; 2] {
        [0, 1].map(|k| found["motions"][i][k].as_f64().unwrap() * found["width"].as_f64().unwrap())
    }

    const X264: [&str; 6] = ["-c:v", "libx264", "-crf", "12", "-pix_fmt", "yuv420p"];

    #[test]
    #[ignore = "necesita ffmpeg"]
    fn da_los_movimientos_y_los_cortes_de_un_archivo() {
        let camera = |i: usize| Camera { x: 2.0 * i as f64, y: -(i as f64), ..STILL };
        let film: Vec<_> = (0..100).map(|i| shot(if i < 60 { 6 } else { 7 }, camera(i), None)).collect();
        let found = measured(&clip("a.mp4", &film, &X264));
        assert_eq!([&found["fps"], &found["start"], &found["width"], &found["height"]], [30.0, 0.0, 640.0, 360.0]);
        assert_eq!(found["frames"], 100);
        assert_eq!(found["cuts"], json!([{ "from": 60, "to": 60, "kind": "cut" }]));
        assert!(found["times"].is_null() && found["motions"].as_array().unwrap().len() == 99 && found["motions"][59].is_null());
        for i in (0..99).filter(|i| *i != 59) {
            let [x, y] = shift(&found, i);
            assert!((x + 2.0).abs() < 0.05 && (y - 1.0).abs() < 0.05, "{i}: {x} {y}");
        }
    }

    #[test]
    #[ignore = "necesita ffmpeg"]
    fn de_un_movil_da_lo_que_se_ve_derecho_y_el_segundo_de_cada_uno() {
        // Guardado tumbado: lo que en el archivo va hacia la derecha, se ve subir.
        let film: Vec<_> = (0..40).map(|i| shot(8, Camera { x: 3.0 * i as f64, ..STILL }, None)).collect();
        let late = "settb=1/90000,setpts='(N/30+if(mod(N,3),0,0.007))/TB'";
        let flat = clip("b.mp4", &film, &[&X264[..], &["-vf", late, "-fps_mode", "vfr", "-enc_time_base", "1/90000", "-video_track_timescale", "90000"]].concat());
        let path = flat.replace("-b.mp4", "-c.mp4");
        ffmpeg::run(&ffmpeg::strings(&["-v", "error", "-y", "-display_rotation", "90", "-i", &flat, "-c", "copy", &path]), &Cancel::default()).unwrap();
        std::fs::remove_file(&flat).unwrap();
        let source = Source::probe(&path).unwrap();
        let found = measured(&path);
        assert_eq!([&found["width"], &found["height"]], [360.0, 640.0]);
        let times = found["times"].as_array().unwrap();
        assert_eq!(times.len(), 40);
        for (i, t) in times.iter().enumerate() {
            let due = i as f64 / 30.0 + if i % 3 == 0 { 0.007 } else { 0.0 } - 0.007;
            assert!((t.as_f64().unwrap() - due).abs() < 2e-3, "{i}: {t} y no {due}");
        }
        // Lo guardado se mueve (-3, 0); derecho, según la matriz del archivo.
        let turn = source.turn.map(f64::from);
        for i in 0..39 {
            let [x, y] = shift(&found, i);
            assert!((x + 3.0 * turn[0]).abs() < 0.05 && (y + 3.0 * turn[1]).abs() < 0.05, "{i}: {x} {y}");
        }
        assert!(turn[1].abs() == 1.0);
    }
}
