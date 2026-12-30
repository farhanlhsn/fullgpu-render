//! Dónde cambia de escena un vídeo: cortes, fundidos encadenados y fundidos por negro (`--scenes`). La GPU decodifica y encoge los
//! fotogramas, y aquí se comparan esas miniaturas. Se compara siguiendo el movimiento y con la luz igualada, así que ni una cámara que se
//! mueve ni un destello parecen otra escena. Los umbrales salen de dos películas marcadas a mano (una de 2012 y otra de 1935);
//! lo de los destellos, de una de 1951.

use crate::ffmpeg::{from_frame, Frames};
use crate::layout::Stream;
use crate::probe;
use crate::source::{Packing, Source};
use std::io::Write;
use std::ops::Range;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::mpsc::sync_channel;
use std::sync::Arc;
use std::thread;
use std::time::Instant;

/// Un cambio de escena: `from` es el primer fotograma que ya no es solo de la escena de antes, y `to`, el primero limpio de la siguiente.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Change {
    pub from: usize,
    pub to: usize,
    pub kind: Kind,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord)]
pub enum Kind {
    Cut,
    Dissolve,
    /// Por negro, o por cualquier otro color liso.
    Fade,
}

impl Kind {
    fn name(self) -> &'static str {
        match self {
            Self::Cut => "cut",
            Self::Dissolve => "dissolve",
            Self::Fade => "fade",
        }
    }
}

/// Lado de los bloques que se buscan de un fotograma a otro, y hasta dónde se buscan.
const BLOCK: usize = 8;
const REACH: isize = 8;
/// Lado de las celdas de la versión reducida.
const CELL: usize = 4;
/// Lo que se le suma al contraste de una miniatura al dividir por él: en una casi lisa, el ruido no es un cambio.
const FLOOR: f32 = 5.0;

/// Un fotograma en miniatura.
pub struct Thumb {
    w: usize,
    h: usize,
    /// La luma, un poco desenfocada: el grano y los bordes que caen entre dos píxeles no son un cambio.
    y: Vec<u8>,
    /// U y V alternados, a la mitad de tamaño.
    uv: Vec<u8>,
    mean: f32,
    /// Contraste: lo que se aparta de media un píxel de la media.
    spread: f32,
    /// Detalle: lo que cambia de media un píxel respecto a sus vecinos.
    detail: f32,
    /// Luma, U y V por celdas, para reconocer una mezcla de dos.
    cells: Vec<f32>,
    /// Si no hay nada: negro, blanco o cualquier otro color liso.
    blank: bool,
}

impl Thumb {
    /// `w` y `h`, múltiplos de 8.
    pub fn new(w: usize, h: usize, nv12: &[u8]) -> Self {
        let (raw, uv) = nv12.split_at(w * h);
        let y = soften(raw, w, h);
        let mean = y.iter().map(|v| *v as u32).sum::<u32>() as f32 / y.len() as f32;
        let spread = y.iter().map(|v| (*v as f32 - mean).abs()).sum::<f32>() / y.len() as f32;
        let across: u32 = raw.chunks_exact(w).map(|row| apart(&row[1..], &row[..w - 1])).sum();
        let detail = (across + apart(&raw[w..], &raw[..w * (h - 1)])) as f32 / (2 * w * h) as f32;
        let mut cells = Vec::with_capacity(w * h / CELL / CELL * 3 / 2);
        for at in cell_corners(w, h) {
            cells.push((0..CELL).flat_map(|r| &y[at + r * w..][..CELL]).map(|v| *v as u32).sum::<u32>() as f32 / 16.0);
        }
        for channel in 0..2 {
            // Celdas del mismo número de muestras: abarcan cuatro veces más, y cuentan el doble.
            for at in cell_corners(w, h / 2).filter(|at| at / CELL % 2 == 0) {
                cells.push((0..CELL).flat_map(|r| uv[at + r * w..][..2 * CELL].iter().skip(channel).step_by(2)).map(|v| *v as u32).sum::<u32>() as f32 / 8.0);
            }
        }
        Self { w, h, mean, spread, detail, cells, blank: blank(&y), y, uv: uv.to_vec() }
    }
}

/// Las esquinas de las celdas de un plano de `w` bytes de ancho.
fn cell_corners(w: usize, h: usize) -> impl Iterator<Item = usize> {
    (0..h / CELL).flat_map(move |r| (0..w / CELL).map(move |c| r * CELL * w + c * CELL))
}

/// Media de cada píxel con sus vecinos, con pesos 1-2-1.
fn soften(y: &[u8], w: usize, h: usize) -> Vec<u8> {
    let mut wide = vec![0u16; w * h];
    for (row, out) in y.chunks_exact(w).zip(wide.chunks_exact_mut(w)) {
        for x in 0..w {
            out[x] = row[x.max(1) - 1] as u16 + 2 * row[x] as u16 + row[(x + 1).min(w - 1)] as u16;
        }
    }
    let row = |r: usize| &wide[r * w..][..w];
    (0..h)
        .flat_map(|r| {
            let (up, here, down) = (row(r.max(1) - 1), row(r), row((r + 1).min(h - 1)));
            (0..w).map(move |x| ((up[x] + 2 * here[x] + down[x] + 8) / 16) as u8)
        })
        .collect()
}

/// Si es un color liso, sin contar unos pocos píxeles: el polvo de una película vieja, el logotipo de una cadena.
fn blank(y: &[u8]) -> bool {
    let mut count = [0usize; 256];
    y.iter().for_each(|v| count[*v as usize] += 1);
    let few = y.len() / 150;
    // El primer valor que tienen más de unos pocos.
    let edge = |upward: bool| {
        let mut seen = 0;
        (0..256).map(|v| if upward { v } else { 255 - v }).find(|v| {
            seen += count[*v];
            seen > few
        })
    };
    let (low, high) = (edge(true), edge(false));
    high.zip(low).is_none_or(|(high, low)| high - low < 20)
}

/// Suma de diferencias.
fn apart(a: &[u8], b: &[u8]) -> u32 {
    a.iter().zip(b).map(|(a, b)| a.abs_diff(*b) as u32).sum()
}

/// Lo que queda de `b` al hacerlo con bloques de `a`, por píxel. `y`: la luma de `b`, que puede llevar la luz cambiada.
fn leftover(a: &Thumb, b: &Thumb, y: &[u8]) -> f32 {
    let (w, h) = (a.w, a.h);
    let mut all = 0;
    for (by, bx) in (0..h / BLOCK).flat_map(|r| (0..w / BLOCK).map(move |c| (r * BLOCK, c * BLOCK))) {
        let mut best = u32::MAX;
        let mut look = |dy: isize, dx: isize| {
            let (Some(ay), Some(ax)) = (by.checked_add_signed(dy), bx.checked_add_signed(dx)) else { return };
            if ay + BLOCK > h || ax + BLOCK > w {
                return;
            }
            let mut sum: u32 = (0..BLOCK).map(|r| apart(&y[(by + r) * w + bx..][..BLOCK], &a.y[(ay + r) * w + ax..][..BLOCK])).sum();
            if sum < best {
                sum += (0..BLOCK / 2).map(|r| apart(&b.uv[(by / 2 + r) * w + bx..][..BLOCK], &a.uv[(ay / 2 + r) * w + ax / 2 * 2..][..BLOCK])).sum::<u32>();
                best = best.min(sum);
            }
        };
        look(0, 0);
        for dy in -REACH..=REACH {
            for dx in -REACH..=REACH {
                look(dy, dx);
            }
        }
        all += best;
    }
    all as f32 / (w * h) as f32
}

/// Cuánto de `b` no se explica con `a` moviéndose o cambiando de luz: 0 si es lo mismo, y desde 0,3 o así, otra cosa.
fn change(a: &Thumb, b: &Thumb) -> f32 {
    if a.y == b.y && a.uv == b.uv {
        return 0.0;
    }
    let as_is = leftover(a, b, &b.y) / (a.spread.max(b.spread) + FLOOR);
    let gain = (a.spread + 1.0) / (b.spread + 1.0);
    if as_is < 0.08 || !(0.4..2.5).contains(&gain) {
        return as_is;
    }
    let level: Vec<u8> = (0..256).map(|v| ((v as f32 - b.mean) * gain + a.mean).round().clamp(0.0, 255.0) as u8).collect();
    let y: Vec<u8> = b.y.iter().map(|v| level[*v as usize]).collect();
    as_is.min(leftover(a, b, &y) / (a.spread + FLOOR))
}

/// Distancia al cuadrado entre dos versiones reducidas.
fn gap(a: &Thumb, b: &Thumb) -> f32 {
    a.cells.iter().zip(&b.cells).map(|(a, b)| (a - b) * (a - b)).sum()
}

/// `x` como mezcla de `a` y `b`: qué parte es de `b`, y lo que no cuadra, en partes de lo que distan los dos.
fn blend(a: &Thumb, b: &Thumb, x: &Thumb) -> (f32, f32) {
    let (mut far, mut along, mut own) = (1.0, 0.0, 0.0);
    for ((a, b), x) in a.cells.iter().zip(&b.cells).zip(&x.cells) {
        let (d, e) = (b - a, x - a);
        far += d * d;
        along += d * e;
        own += e * e;
    }
    let part: f32 = (along / far).clamp(0.0, 1.0);
    (part, (own - 2.0 * part * along + part * part * far) / far)
}

/// Menos que esto no es otra escena, por mucho que destaque.
const LEAST: f32 = 0.22;
/// Lo que destaca un corte sobre lo que cambian los fotogramas de al lado, y lo que tienen que dar las dos cosas multiplicadas.
const ABOVE: f32 = 2.0;
const BOTH: f32 = 0.85;
/// Fotogramas de al lado que se miran.
const SIDE: usize = 7;
/// Lo que hay que retroceder y avanzar desde un corte para ver que la escena de antes no vuelve: un destello, una explosión.
const RETURNS: [(usize, usize); 8] = [(1, 1), (2, 0), (3, 1), (2, 2), (4, 4), (1, 7), (6, 0), (6, 7)];
/// Medias longitudes de los fundidos que se prueban, en fotogramas de 1/30 s, de la más larga a la más corta.
const HALVES: [usize; 10] = [48, 36, 27, 20, 15, 11, 8, 6, 4, 3];
/// Lo que puede durar un destello, en fotogramas de 1/30 s: si después sigue la misma escena, no ha cambiado.
const FLASH: usize = 16;
/// Lo que se mira a los lados de un corte, y a los de un fundido, en fotogramas de 1/30 s.
const NEAR: usize = 8;
const AROUND: usize = HALVES[0] + AHEAD;
/// Lo que hay que ver después de un corte para saber que lo es.
const AHEAD: usize = FLASH + 16;

/// Busca los cambios de escena según llegan los fotogramas.
pub struct Finder {
    /// Fotogramas en 1/30 s.
    step: usize,
    /// Los que aún hacen falta, el primero de ellos el número `base`, y lo que cambia cada uno respecto al anterior.
    kept: Vec<Thumb>,
    changes: Vec<f32>,
    base: usize,
    /// Hasta dónde se han buscado los cortes y los fundidos.
    cut_until: usize,
    mixed_until: usize,
    /// Los cortes, con los fotogramas que mezclan las dos escenas y lo grandes que son.
    cuts: Vec<(Range<usize>, f32)>,
    /// Los trozos en los que se ven dos escenas a la vez y lo claro que está.
    mixed: Vec<(Range<usize>, f32)>,
    blank: Vec<bool>,
}

impl Finder {
    pub fn new(fps: f64) -> Self {
        let step = (fps / 30.0).round().max(1.0) as usize;
        Self { step, kept: Vec::new(), changes: Vec::new(), base: 0, cut_until: 1, mixed_until: 0, cuts: Vec::new(), mixed: Vec::new(), blank: Vec::new() }
    }

    fn end(&self) -> usize {
        self.base + self.kept.len()
    }

    fn at(&self, i: usize) -> &Thumb {
        &self.kept[i - self.base]
    }

    /// Lo que cambia el fotograma `i` respecto al anterior.
    fn step_to(&self, i: usize) -> f32 {
        self.changes[i - self.base]
    }

    pub fn add(&mut self, more: Vec<Thumb>) {
        let old = self.kept.len();
        self.blank.extend(more.iter().map(|t| t.blank));
        self.kept.extend(more);
        let kept = &self.kept;
        self.changes.extend(many(old..kept.len(), |i| if i == 0 { 0.0 } else { change(&kept[i - 1], &kept[i]) }));
        self.search(self.end().saturating_sub(AHEAD * self.step), false);
    }

    /// Busca hasta donde ya se sabe todo lo que hay alrededor.
    fn search(&mut self, until: usize, over: bool) {
        if until > self.cut_until {
            let found = many(self.cut_until..until, |i| self.is_cut(i).then(|| (self.cut_around(i), self.step_to(i))));
            self.cuts.extend(found.into_iter().flatten());
            self.cut_until = until;
        }
        let around = AROUND * self.step;
        let until = if over { self.end() } else { self.cut_until.saturating_sub(around) };
        if until > self.mixed_until {
            // De uno en uno los pasos: los centros son los mismos se parta como se parta el vídeo.
            let centers: Vec<usize> = (self.mixed_until..until).filter(|c| c % self.step == 0).collect();
            self.mixed.extend(many(0..centers.len(), |k| self.mix_around(centers[k])).into_iter().flatten());
            self.mixed_until = until;
            let old = until.saturating_sub(around).saturating_sub(self.base).min(self.kept.len());
            self.kept.drain(..old);
            self.changes.drain(..old);
            self.base += old;
        }
    }

    /// Si en el fotograma `i` empieza otra escena.
    fn is_cut(&self, i: usize) -> bool {
        let here = self.step_to(i);
        if here < LEAST {
            return false;
        }
        let near = NEAR * self.step;
        // Lo que cambian normalmente los fotogramas de un lado; None si no se sabe.
        let side = |all: &mut dyn Iterator<Item = usize>| {
            let (mut seen, mut clipped, mut looked) = (Vec::new(), false, 0);
            for j in all {
                let c = self.step_to(j);
                // Al otro lado de un cambio mayor ya es otra escena.
                if c > 1.5 * here {
                    clipped = true;
                    break;
                }
                looked += 1;
                // Los repetidos no dicen nada.
                if c > 0.0 {
                    seen.push(c);
                }
                if seen.len() == SIDE {
                    break;
                }
            }
            if seen.is_empty() && looked > 1 {
                return Some(0.0);
            }
            seen.sort_by(f32::total_cmp);
            (seen.len() > 1 || (!clipped && looked > 1)).then(|| seen[seen.len() / 2])
        };
        let before = side(&mut (i.saturating_sub(near).max(1).max(self.base)..i).rev());
        let after = side(&mut (i + 1..(i + near).min(self.end())));
        // Basta con que destaque en un lado: puede haber mucha acción en el otro.
        let Some(calm) = before.into_iter().chain(after).reduce(f32::min) else { return self.end() - self.base <= 2 };
        let above = here / (calm + 0.03);
        if above < ABOVE || here * above.min(6.0) < BOTH || self.blinks(i - 1, i) {
            return false;
        }
        RETURNS.iter().map(|(back, on)| (back * self.step, on * self.step)).all(|(back, on)| {
            let Some(a) = (i - 1).checked_sub(back).filter(|a| *a >= self.base) else { return true };
            i + on >= self.end() || change(self.at(a), self.at(i + on)) >= LEAST * 0.9
        })
    }

    /// Si entre `a` y `b` se llega a algo liso, o se sale de ello, sin cambiar de escena: un destello, o que se va la luz un momento.
    fn blinks(&self, a: usize, b: usize) -> bool {
        let flat = match (self.at(a).blank, self.at(b).blank) {
            (true, false) => a,
            (false, true) => b,
            _ => return false,
        };
        let far = FLASH * self.step;
        let before = (flat.saturating_sub(far).max(self.base)..flat).rev().find(|i| !self.at(*i).blank);
        let after = (flat + 1..(flat + far).min(self.end())).find(|i| !self.at(*i).blank);
        let Some((before, after)) = before.zip(after).filter(|(before, after)| after - before <= far + 1) else { return false };
        // Tras una explosión la escena vuelve quemada, y tarda en verse bien. Pero dos escenas oscuras tampoco son la misma.
        [before, before.saturating_sub(3 * self.step).max(self.base), a].iter().filter(|i| !self.at(**i).blank).any(|x| {
            let same = 0.35f32.min(0.5 * change(self.at(flat), self.at(*x)));
            [0, 3, 7, 15].iter().any(|on| change(self.at(*x), self.at((after + on * self.step).min(self.end() - 1))) < same)
        })
    }

    /// El corte del fotograma `i`, con los que mezclen las dos escenas, si los hay: pasa al cambiar de fps un vídeo ya montado.
    fn cut_around(&self, i: usize) -> Range<usize> {
        let mixed = |r: &Range<usize>| {
            r.start > self.base && r.end < self.end() && r.clone().all(|x| {
                let (part, off) = blend(self.at(r.start - 1), self.at(r.end), self.at(x));
                off < 0.08 && (0.15..0.85).contains(&part)
            })
        };
        (1..=3 * self.step).rev().find_map(|n| (i.saturating_sub(n)..=i).map(|from| from..from + n).find(mixed)).unwrap_or(i..i)
    }

    /// Los fotogramas alrededor de `center` en los que se ven dos escenas a la vez, si es así.
    fn mix_around(&self, center: usize) -> Option<(Range<usize>, f32)> {
        HALVES.iter().find_map(|half| {
            // Las ventanas largas, en menos sitios.
            if (center / self.step) % (half / 4).max(1) != 0 {
                return None;
            }
            let half = half * self.step;
            let a = center.checked_sub(half).filter(|a| *a >= self.base)?;
            let b = Some(center + half).filter(|b| *b < self.end())?;
            let crosses = |a: usize, b: usize| self.cuts[self.cuts.partition_point(|(c, _)| c.end <= a)..].first().is_some_and(|(c, _)| c.start <= b);
            if crosses(a, b) {
                return None;
            }
            let (first, last) = (self.at(a), self.at(b));
            let far = gap(first, last);
            if far < 0.15 * first.cells.len() as f32 * (first.spread.max(last.spread) + FLOOR).powi(2) {
                return None;
            }
            // Antes y después, cada escena ya está sola: si sigue cambiando es la cámara, o la luz.
            let rest = (half / 2).max(2 * self.step);
            let still = |x: usize, y: usize| crosses(x.min(y), x.max(y)) || gap(self.at(x), self.at(y)) < 0.5 * far;
            let (before, after) = (a.saturating_sub(rest).max(self.base), (b + rest).min(self.end() - 1));
            if !still(a, before) || !still(b, after) || self.blinks(a, b) {
                return None;
            }
            // Dentro, cada fotograma es una mezcla de los dos de los extremos, cada vez más del segundo.
            let points = (2 * half / self.step).min(8);
            let mut last_part = 0.0;
            for p in 1..points {
                let (part, off) = blend(first, last, self.at(a + p * 2 * half / points));
                if off > 0.35 || (part - p as f32 / points as f32).abs() > 0.25 || part + 0.03 < last_part {
                    return None;
                }
                last_part = part;
            }
            let parts: Vec<(f32, f32)> = (a..=b).map(|i| blend(first, last, self.at(i))).collect();
            // Todos: entre los de antes se podía escapar un destello.
            if parts.iter().any(|(_, off)| *off > 0.35) {
                return None;
            }
            let parts: Vec<f32> = parts.into_iter().map(|(part, _)| part).collect();
            // Y al mismo paso: si salta de golpe, es la luz.
            let pace = 3.0 * self.step as f32 / (b - a) as f32 + 0.08;
            if parts.iter().zip(&parts[self.step..]).any(|(p, next)| (next - p).abs() > pace) {
                return None;
            }
            let from = a + parts.iter().rposition(|p| *p < 0.04).unwrap_or(0);
            let to = a + parts.iter().position(|p| *p > 0.96).unwrap_or(b - a);
            if to < from + 2 {
                return None;
            }
            let sure = self.sure(from, to);
            (sure > 0.0).then_some((from + 1..to, sure))
        })
    }

    /// Lo claro que está que entre `a` y `b` una escena se funde con otra; si no es más que 0, no lo está. En un fundido los extremos no se
    /// parecen, lo de en medio es una mezcla y, como los detalles de las dos se tapan entre sí, es más borroso. Los pesos separan los
    /// fundidos de los movimientos de cámara en las películas marcadas a mano y en otras montadas con trozos de ellas.
    fn sure(&self, a: usize, b: usize) -> f32 {
        let (first, last) = (self.at(a), self.at(b));
        let mut off = 0.0f32;
        let mut detail = [0.0; 7];
        for (p, detail) in (1..8).zip(&mut detail) {
            let x = self.at(a + (b - a) * p / 8);
            let (part, o) = blend(first, last, x);
            off = off.max(o);
            *detail = (x.detail + 0.5) / ((1.0 - part) * first.detail + part * last.detail + 0.5);
        }
        if first.blank || last.blank {
            // Que se vaya a negro poco a poco ya lo dice todo. Cuanto más largo, mejor: un trozo de un fundido también lo parece.
            return 10.0 + ((b - a) / self.step) as f32;
        }
        // El segundo: un destello también lo hunde, pero en un solo sitio.
        detail.sort_by(f32::total_cmp);
        let other = change(first, last).min(change(last, first)).min(0.6);
        5.27 * (other + 0.05).ln() - 2.17 * (off + 0.01).ln() - 21.71 * detail[1] + 18.34
    }

    /// Ya no hay más fotogramas: los cambios de escena, en orden.
    pub fn finish(mut self) -> Vec<Change> {
        self.search(self.end(), true);
        let near = 2 * self.step;
        // De los cortes que se tocan vale el mayor, y de los fundidos que se pisan, el más claro.
        let mut cuts: Vec<(Range<usize>, f32)> = Vec::new();
        for cut in self.cuts {
            match cuts.last_mut() {
                Some(last) if cut.0.start <= last.0.end + near => {
                    if cut.1 > last.1 {
                        *last = cut;
                    }
                }
                _ => cuts.push(cut),
            }
        }
        let mut found: Vec<Change> = cuts.into_iter().map(|(r, _)| Change { from: r.start, to: r.end, kind: Kind::Cut }).collect();
        let mut mixes: Vec<Range<usize>> = Vec::new();
        self.mixed.sort_by(|a, b| b.1.total_cmp(&a.1));
        for (range, _) in self.mixed {
            if mixes.iter().all(|r| range.end < r.start || range.start > r.end) {
                mixes.push(range);
            }
        }
        found.extend(mixes.into_iter().map(|r| Change { from: r.start, to: r.end, kind: Kind::Dissolve }));
        // Lo liso no es de ninguna escena: al principio, al final, si dura o si algo cambia al llegar a ello o al dejarlo.
        let n = self.blank.len();
        let mut at = 0;
        for run in self.blank.chunk_by(|a, b| a == b) {
            let (from, to) = (at, at + run.len());
            at = to;
            let touched = || found.iter().any(|c| c.kind != Kind::Fade && c.from <= to + near && c.to + near >= from);
            if run[0] && run.len() < n && (from == 0 || to == n || run.len() > FLASH * self.step || touched()) {
                found.push(Change { from, to, kind: Kind::Fade });
            }
        }
        // Lo que se toca es un solo cambio.
        found.sort_by_key(|c| (c.from, c.to));
        let mut out: Vec<Change> = Vec::new();
        for c in found {
            match out.last_mut() {
                Some(last) if c.from <= last.to + near => {
                    last.to = last.to.max(c.to);
                    last.kind = last.kind.max(c.kind);
                }
                _ => out.push(c),
            }
        }
        out
    }
}

/// `work` de cada número, repartido entre los núcleos.
fn many<T: Send>(range: Range<usize>, work: impl Fn(usize) -> T + Sync) -> Vec<T> {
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

/// Píxeles de una miniatura.
const AREA: f64 = 6000.0;
/// Miniaturas que se comparan de una vez.
const AT_ONCE: usize = 512;

/// Tamaño de las miniaturas de una imagen de `w` x `h`, y cuántas veces hay que partirla por la mitad para llegar.
fn small((w, h): (u32, u32)) -> (u32, u32, u32) {
    let shape = (w.max(1) as f64 / h.max(1) as f64).clamp(1.0 / 6.0, 6.0);
    let side = |v: f64| ((v / 8.0).round() * 8.0) as u32;
    let (to_w, to_h) = (side((AREA * shape).sqrt()), side((AREA / shape).sqrt()));
    let times = (w as f64 / to_w as f64).min(h as f64 / to_h as f64);
    (to_w, to_h, times.log2().ceil().max(0.0) as u32)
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

/// El segundo del archivo en el que empieza a verse el fotograma `i` de los que se miran, que van a un ritmo fijo. Los del archivo pueden no
/// ir así (los móviles los guardan según llegan): es el del último que ya ha llegado, de los `beats`.
fn second(source: &Source, beats: &[f64], i: usize) -> f64 {
    let even = source.start + i as f64 / source.fps;
    let come = beats.partition_point(|t| *t <= even + 0.5 / source.fps);
    match beats[..come].last() {
        // Lo que se aparta por el redondeo del contenedor no es un ritmo irregular.
        Some(t) if come < beats.len() && (t - even).abs() > source.tick() => *t,
        _ => even,
    }
}

/// Los cambios de escena de un vídeo, en segundos del archivo. `told`: cuántos se han mirado y, si se sabe, cuántos hay.
pub fn scan(path: &str, mut told: impl FnMut(usize, Option<usize>)) -> anyhow::Result<serde_json::Value> {
    let source = Source::probe(path)?.opaque().raw();
    // El 4:2:2 y el 4:4:4 también valen con el color a la mitad.
    let source = Arc::new(Source { rich: false, ..source });
    let (w, h, halve) = small(source.size);
    let stream = Stream { file: path.into(), halve, source: source.clone(), ..Default::default() };
    let stream = if source.sideways() { Stream { w: h, h: w, ..stream } } else { Stream { w, h, ..stream } };
    let stream = from_frame(&stream, 0, i32::MAX as usize, source.fps);
    let expected = source.end.map(|end| ((end - source.start) * source.fps).round() as usize);
    let (w, h) = (w as usize, h as usize);

    let mut finder = Finder::new(source.fps);
    let mut frames = Frames::open(path, &stream, source.fps)?;
    let beats = thread::spawn({
        let (path, track) = (path.to_string(), source.track);
        move || probe::beats(&path, track)
    });
    let (tx, rx) = sync_channel(2);
    let reader = thread::spawn(move || loop {
        let part: anyhow::Result<Vec<_>> = frames.by_ref().take(AT_ONCE).collect();
        let last = part.as_ref().map_or(true, |p| p.len() < AT_ONCE);
        if tx.send(part).is_err() || last {
            break;
        }
    });
    for part in rx {
        let part = part?;
        let thumbs = many(0..part.len(), |i| match source.packing() {
            Packing::Rgba => Thumb::new(w, h, &nv12(&part[i], w, h)),
            _ => Thumb::new(w, h, &part[i]),
        });
        finder.add(thumbs);
        told(finder.end(), expected);
    }
    reader.join().map_err(|_| anyhow::anyhow!("the reader of {path} stopped"))?;
    let beats = beats.join().ok().flatten().unwrap_or_default();
    let at = |i| second(&source, &beats, i);
    let total = finder.end();
    let changes: Vec<_> = finder.finish().iter().map(|c| serde_json::json!({ "from": at(c.from), "to": at(c.to), "kind": c.kind.name() })).collect();
    Ok(serde_json::json!({ "fps": source.fps, "start": source.start, "end": at(total), "changes": changes }))
}

/// Escribe en `out`, según avanza, líneas { "progress": { "frames", "of" } }, y al final lo que ha encontrado.
pub fn serve(path: &str, mut out: impl Write) -> anyhow::Result<()> {
    let t = Instant::now();
    let mut found = scan(path, |frames, of| {
        let _ = writeln!(out, "{}", serde_json::json!({ "progress": { "frames": frames, "of": of } }));
    })?;
    found["ms"] = (t.elapsed().as_secs_f64() * 1000.0).into();
    found["warnings"] = crate::warn::all().into();
    writeln!(out, "{found}")?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    const W: usize = 104;
    const H: usize = 56;

    /// Una escena inventada: manchas de varios tamaños que dependen de `seed`, vistas desde (x, y).
    fn place(seed: u32, x: f32, y: f32) -> Vec<f32> {
        let hash = |a: i32, b: i32, k: u32| {
            let mut h = (a as u32).wrapping_mul(0x9E37_79B1) ^ (b as u32).wrapping_mul(0x85EB_CA77) ^ seed.wrapping_mul(0xC2B2_AE3D) ^ k.wrapping_mul(0x27D4_EB2F);
            h = (h ^ (h >> 15)).wrapping_mul(0x2C1B_3C6D);
            h = (h ^ (h >> 12)).wrapping_mul(0x297A_2D39);
            ((h ^ (h >> 15)) & 0xFFFF) as f32 / 65535.0
        };
        let noise = |x: f32, y: f32, k: u32| {
            let (a, b) = (x.floor(), y.floor());
            let (u, v) = (x - a, y - b);
            let at = |i: i32, j: i32| hash(a as i32 + i, b as i32 + j, k);
            (at(0, 0) * (1.0 - u) + at(1, 0) * u) * (1.0 - v) + (at(0, 1) * (1.0 - u) + at(1, 1) * u) * v
        };
        let spots = |i: f32, j: f32, k: u32| 0.6 * noise((x + i) / 21.0, (y + j) / 21.0, k) + 0.4 * noise((x + i) / 6.0, (y + j) / 6.0, k + 1);
        let luma = (0..W * H).map(|p| 30.0 + 190.0 * spots((p % W) as f32, (p / W) as f32, 0));
        let color = (0..W * H / 2).map(|p| 90.0 + 76.0 * spots((p % W / 2 * 2) as f32, (p / W * 2) as f32, 2 + 2 * (p % 2) as u32));
        luma.chain(color).collect()
    }

    fn black() -> Vec<f32> {
        let mut p = vec![16.0; W * H * 3 / 2];
        p[W * H..].fill(128.0);
        p
    }

    fn blend(a: &[f32], b: &[f32], t: f32) -> Vec<f32> {
        a.iter().zip(b).map(|(a, b)| a + (b - a) * t).collect()
    }

    /// Una escena que se desplaza despacio, `n` fotogramas.
    fn shot(seed: u32, n: usize) -> Vec<Vec<f32>> {
        (0..n).map(|i| place(seed, i as f32 * 0.4, i as f32 * 0.1)).collect()
    }

    fn found_at(film: &[Vec<f32>], fps: f64, block: usize) -> Vec<Change> {
        let mut finder = Finder::new(fps);
        for part in film.chunks(block) {
            finder.add(part.iter().map(|p| Thumb::new(W, H, &p.iter().map(|v| v.round().clamp(0.0, 255.0) as u8).collect::<Vec<_>>())).collect());
        }
        finder.finish()
    }

    fn found(film: &[Vec<f32>]) -> Vec<Change> {
        found_at(film, 30.0, 512)
    }

    fn cut(at: usize) -> Change {
        Change { from: at, to: at, kind: Kind::Cut }
    }

    #[test]
    fn un_corte_se_encuentra_en_su_fotograma() {
        let film = [shot(1, 40), shot(2, 25), shot(3, 60)].concat();
        assert_eq!(found(&film), [cut(40), cut(65)]);
        assert_eq!(found(&shot(1, 90)), [], "una escena sola");
        assert_eq!(found(&[]), []);
        assert_eq!(found(&shot(1, 1)), []);
    }

    #[test]
    fn una_camara_rapida_no_es_un_corte() {
        let film: Vec<_> = (0..60).map(|i| place(4, (i as f32 - 30.0).max(0.0) * 6.5, 0.0)).collect();
        assert_eq!(found(&film), []);
    }

    #[test]
    fn un_destello_no_es_un_corte() {
        let mut film = shot(5, 80);
        for p in &mut film[40..43] {
            p[..W * H].iter_mut().for_each(|v| *v = 200.0 + *v * 0.2);
        }
        film[60] = black();
        assert_eq!(found(&film), []);
    }

    #[test]
    fn un_destello_largo_tampoco() {
        // Blanco, y la escena vuelve quemada y se va calmando: una explosión.
        let mut film = shot(5, 120);
        for (i, p) in film[50..75].iter_mut().enumerate() {
            let burnt = (1.0 - (i as f32 - 10.0).max(0.0) / 15.0).min(1.0);
            p[..W * H].iter_mut().for_each(|v| *v = if i < 10 { 235.0 } else { (*v * (1.0 + burnt) + 40.0 * burnt).min(235.0) });
            p[W * H..].iter_mut().for_each(|v| *v = if i < 10 { 128.0 } else { *v });
        }
        assert_eq!(found(&film), []);
        // Y si se va la luz medio segundo.
        let mut film = shot(6, 120);
        film[50..65].fill(black());
        assert_eq!(found(&film), []);
        // Pero no si detrás hay otra escena, o si lo negro dura más.
        let other = [shot(5, 50), vec![black(); 15], shot(6, 50)].concat();
        assert_eq!(found(&other), [Change { from: 50, to: 65, kind: Kind::Fade }]);
        let long = [shot(5, 50), vec![black(); 60], shot(5, 50)].concat();
        assert_eq!(found(&long), [Change { from: 50, to: 110, kind: Kind::Fade }]);
    }

    #[test]
    fn un_cambio_de_luz_no_es_un_corte() {
        let mut film = shot(6, 80);
        for p in &mut film[40..] {
            p[..W * H].iter_mut().for_each(|v| *v = 20.0 + *v * 0.6);
        }
        assert_eq!(found(&film), []);
    }

    #[test]
    fn un_fundido_encadenado_acaba_donde_la_escena_ya_esta_limpia() {
        let (a, b) = (shot(7, 80), shot(8, 80));
        // Del 60 al 79 se ven las dos.
        let mixed = (0..20).map(|t| blend(&a[60 + t], &b[t], (t + 1) as f32 / 21.0));
        let film: Vec<_> = a[..60].iter().cloned().chain(mixed).chain(b[20..].iter().cloned()).collect();
        let all = found(&film);
        assert!(matches!(all[..], [Change { kind: Kind::Dissolve, .. }]), "{all:?}");
        assert!(all[0].from.abs_diff(60) <= 2 && all[0].to.abs_diff(80) <= 2, "{all:?}");
    }

    #[test]
    fn por_negro_es_un_solo_cambio() {
        let (a, b) = (shot(9, 60), shot(10, 60));
        let mut film = a[..40].to_vec();
        film.extend((0..20).map(|t| blend(&a[40 + t], &black(), (t + 1) as f32 / 21.0)));
        film.extend((0..12).map(|_| black()));
        film.extend((0..15).map(|t| blend(&black(), &b[t], (t + 1) as f32 / 16.0)));
        film.extend_from_slice(&b[15..]);
        let all = found(&film);
        assert!(matches!(all[..], [Change { kind: Kind::Fade, .. }]), "{all:?}");
        assert!(all[0].from.abs_diff(40) <= 2 && all[0].to.abs_diff(87) <= 2, "{all:?}");
    }

    #[test]
    fn el_negro_del_principio_y_del_final_no_es_de_ninguna_escena() {
        let film = [vec![black(); 10], shot(11, 50), vec![black(); 12]].concat();
        assert_eq!(found(&film), [Change { from: 0, to: 10, kind: Kind::Fade }, Change { from: 60, to: 72, kind: Kind::Fade }]);
        assert_eq!(found(&vec![black(); 30]), [], "todo negro: una escena");
    }

    #[test]
    fn un_rotulo_sobre_negro_es_una_escena() {
        let mut title = black();
        for y in 24..32 {
            for x in (30..74).filter(|x| x % 4 < 2) {
                title[y * W + x] = 210.0;
            }
        }
        let film = [shot(12, 40), vec![title; 40], shot(13, 40)].concat();
        assert_eq!(found(&film), [cut(40), cut(80)]);
    }

    #[test]
    fn lo_que_mezcla_dos_escenas_en_un_corte_no_es_de_ninguna() {
        // Al pasar de 24 a 30 fps, en el corte sale un fotograma con las dos.
        let (a, b) = (shot(14, 40), shot(15, 40));
        let film = [a.clone(), vec![blend(&a[39], &b[0], 0.4)], b].concat();
        assert_eq!(found(&film), [Change { from: 40, to: 41, kind: Kind::Cut }]);
        // Y con cada fotograma repetido, dos.
        let (a, b) = (&shot(14, 20), &shot(15, 20));
        let twice = |shot: &[Vec<f32>]| shot.iter().flat_map(|p| [p.clone(), p.clone()]).collect::<Vec<_>>();
        let film = [twice(a), twice(&[blend(&a[19], &b[0], 0.6)]), twice(b)].concat();
        assert_eq!(found(&film), [Change { from: 40, to: 42, kind: Kind::Cut }]);
    }

    #[test]
    fn los_fotogramas_repetidos_no_cuentan() {
        // Un vídeo de 30 fps mirado a 240: cada fotograma, ocho veces.
        let film: Vec<_> = [shot(16, 30), shot(17, 30)].concat();
        let moving: Vec<_> = film.iter().enumerate().map(|(i, _)| if i < 30 { place(16, i as f32 * 5.0, 0.0) } else { place(17, i as f32 * 5.0, 0.0) }).collect();
        let slow: Vec<_> = moving.iter().flat_map(|p| vec![p.clone(); 8]).collect();
        assert_eq!(found_at(&slow, 240.0, 512), [cut(240)]);
        // Dos diapositivas quietas.
        assert_eq!(found(&[vec![place(18, 0.0, 0.0); 40], vec![place(19, 0.0, 0.0); 40]].concat()), [cut(40)]);
    }

    #[test]
    fn da_lo_mismo_por_partes() {
        let (a, b) = (shot(20, 300), shot(21, 300));
        let mixed: Vec<_> = (0..40).map(|t| blend(&a[260 + t], &b[t], (t + 1) as f32 / 41.0)).collect();
        let film = [a[..260].to_vec(), mixed, b[40..].to_vec(), shot(22, 100), shot(23, 30)].concat();
        let whole = found_at(&film, 30.0, film.len());
        assert_eq!(whole.len(), 3, "{whole:?}");
        for block in [1, 37, 64, 300] {
            assert_eq!(found_at(&film, 30.0, block), whole, "de {block} en {block}");
        }
    }

    #[test]
    fn las_miniaturas_guardan_la_forma() {
        assert_eq!(small((1920, 1080)), (104, 56, 5));
        assert_eq!(small((1080, 1920)), (56, 104, 5));
        assert_eq!(small((640, 480)), (88, 64, 3));
        assert_eq!(small((64, 64)), (80, 80, 0), "una más pequeña que su miniatura");
        assert_eq!(small((4000, 10)), (192, 32, 0), "una tira");
    }

    /// Un segundo de cada uno de tres dibujos, a 30 fps, codificado como digan `args`.
    fn clip(name: &str, args: &[&str]) -> String {
        let path = std::env::temp_dir().join(format!("escenas-{}-{name}", std::process::id())).to_string_lossy().into_owned();
        let parts = "testsrc2=s=320x180:r=30:d=1,format=rgba[a];mandelbrot=s=320x180:r=30,trim=end_frame=30,format=rgba[b];smptebars=s=320x180:r=30:d=1,format=rgba[c];[a][b][c]concat=n=3,setsar=1";
        let mut all = crate::ffmpeg::strings(&["-v", "error", "-y", "-filter_complex", parts]);
        all.extend(crate::ffmpeg::strings(args));
        all.push(path.clone());
        crate::ffmpeg::run(&all, &crate::feed::Cancel::default()).unwrap();
        path
    }

    #[test]
    #[ignore = "necesita ffmpeg"]
    fn lee_cualquier_formato() {
        let cases: [(&str, &[&str]); 5] = [
            ("a.mp4", &["-c:v", "libx264", "-pix_fmt", "yuv420p"]),
            ("b.mov", &["-c:v", "prores_ks", "-profile:v", "3", "-pix_fmt", "yuv422p10le"]),
            ("c.mov", &["-c:v", "png"]),
            ("d.mov", &["-c:v", "prores_ks", "-profile:v", "4", "-pix_fmt", "yuva444p10le"]),
            ("e.mkv", &["-c:v", "libx264", "-pix_fmt", "yuv444p"]),
        ];
        for (name, args) in cases {
            let path = clip(name, args);
            let mut told = Vec::new();
            let found = scan(&path, |n, of| told.push((n, of)));
            let _ = std::fs::remove_file(&path);
            let found = found.unwrap();
            assert_eq!([&found["start"], &found["end"]], [0.0, 3.0], "{name}: {found}");
            assert_eq!(found["fps"], 30.0, "{name}");
            assert_eq!(found["changes"], serde_json::json!([{ "from": 1.0, "to": 1.0, "kind": "cut" }, { "from": 2.0, "to": 2.0, "kind": "cut" }]), "{name}");
            assert_eq!(told.last().unwrap().0, 90, "{name}");
        }
    }

    #[test]
    #[ignore = "necesita ffmpeg"]
    fn a_ritmo_irregular_da_el_segundo_en_que_se_ve_cada_escena() {
        // La segunda escena llega 11 ms antes de lo que le tocaría a 30 fps, y la tercera, 9 ms después: como en un móvil.
        let late = "setpts='if(lt(N,30),N/30,if(lt(N,60),N/30-0.011,N/30+0.009))/TB'";
        let even = clip("regular.mp4", &["-c:v", "libx264", "-pix_fmt", "yuv420p"]);
        let path = even.replace("regular", "irregular");
        let args = ["-v", "error", "-y", "-i", &even, "-vf", late, "-fps_mode", "vfr", "-enc_time_base", "1/90000", "-video_track_timescale", "90000", "-c:v", "libx264", &path];
        crate::ffmpeg::run(&crate::ffmpeg::strings(&args), &crate::feed::Cancel::default()).unwrap();
        let found = scan(&path, |_, _| ());
        for file in [&even, &path] {
            std::fs::remove_file(file).unwrap();
        }
        let found = found.unwrap();
        let at: Vec<f64> = found["changes"].as_array().unwrap().iter().map(|c| c["to"].as_f64().unwrap()).collect();
        assert!(at.len() == 2 && (at[0] - 0.989).abs() < 1e-3 && (at[1] - 2.009).abs() < 1e-3, "{found}");
    }

    #[test]
    #[ignore = "necesita ffmpeg"]
    fn un_archivo_sin_video_lo_dice() {
        let e = scan("/no/existe.mp4", |_, _| ()).unwrap_err().to_string();
        assert!(e.contains("/no/existe.mp4"), "{e}");
    }
}
