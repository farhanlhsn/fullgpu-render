//! Seguir un trozo de la imagen de un fotograma al siguiente: dónde está, cuánto ha girado y cuánto ha crecido. Dos cosas a la vez: hacia
//! dónde van sus esquinas (motion.rs), que aguanta los cambios de aspecto pero se va desviando, y dónde encaja lo que se veía al principio, que
//! no se desvía. Si algo lo tapa se le espera, y se le vuelve a buscar.

use crate::motion::{agree, pairs, Motion, Plane, View, CLOSE};
use std::sync::Arc;

/// Muestras del lado largo de un trozo, y cuántas veces se parten por la mitad para empezar en grande.
const SAMPLES: f64 = 40.0;
const GRIDS: usize = 3;
/// Lo que se tiene que parecer a algo ya visto para darlo por bueno, para volver a encontrarlo, y para guardarlo como otra cara suya.
const ALIKE: f64 = 0.75;
const AGAIN: f64 = 0.9;
const CHANGED: f64 = 0.88;
/// Las caras suyas que se guardan, con la primera.
const LOOKS: usize = 6;
/// Lo que puede corregir de una vez lo que encaja a lo que dicen las esquinas, en partes de su tamaño.
const NUDGE: f64 = 0.25;
/// Menos esquinas que estas, o menos de esta parte de acuerdo, no dicen nada.
const FEWEST: usize = 6;
const AGREE: f64 = 0.3;
/// Lo que tiene que quedar dentro del cuadro para reconocerlo.
const INSIDE: f64 = 0.35;
/// Fotogramas que se sigue solo por sus esquinas antes de darlo por perdido.
const PATIENCE: usize = 10;

/// Un fotograma en grises, derecho.
pub struct Picture {
    pub w: usize,
    pub h: usize,
    pub px: Vec<u8>,
}

impl Picture {
    /// Un trozo de w x h con la esquina en (x, y); lo que cae fuera repite el borde.
    fn crop(&self, [x, y]: [isize; 2], w: usize, h: usize) -> Vec<u8> {
        let mut out = Vec::with_capacity(w * h);
        for j in 0..h as isize {
            let row = &self.px[(y + j).clamp(0, self.h as isize - 1) as usize * self.w..][..self.w];
            out.extend((0..w as isize).map(|i| row[(x + i).clamp(0, self.w as isize - 1) as usize]));
        }
        out
    }
}

/// Un trozo de un fotograma: su esquina está en `at`.
struct Seen {
    view: View,
    at: [f64; 2],
    /// Lo que mide el fotograma entero.
    size: [f64; 2],
}

impl Seen {
    fn of(p: &Picture, centre: [f64; 2], side: [f64; 2], cell: usize) -> Self {
        let [w, h] = side.map(|v| (v.round() as usize).max(96).next_multiple_of(2));
        let at = [centre[0] - w as f64 / 2.0, centre[1] - h as f64 / 2.0].map(|v| v.round() as isize);
        Self { view: View::new(w, h, &p.crop(at, w, h), cell), at: at.map(|v| v as f64), size: [p.w as f64, p.h as f64] }
    }

    /// Lo claro que es un punto del fotograma en el nivel `l`, que puede caer entre dos; None si cae fuera del cuadro o del trozo.
    fn light(&self, l: f64, p: [f64; 2]) -> Option<f64> {
        let part = l.fract();
        let low = self.light_in(l as usize, p)?;
        if part < 1e-3 { Some(low) } else { Some(low + (self.light_in(l as usize + 1, p)? - low) * part) }
    }

    fn light_in(&self, l: usize, [x, y]: [f64; 2]) -> Option<f64> {
        // En pequeño, lo que está pegado al borde del cuadro ya lleva mezclado lo de fuera, que no existe.
        let edge = ((1u32 << l) - 1) as f64;
        if !(x >= edge && y >= edge && x <= self.size[0] - edge && y <= self.size[1] - edge) {
            return None;
        }
        let Plane { w, h, px } = &self.view.levels[l];
        let k = 1.0 / (1u32 << l) as f64;
        let [u, v] = [(x - self.at[0]) * k - 0.5, (y - self.at[1]) * k - 0.5];
        if !(u >= 0.0 && v >= 0.0 && u < (*w - 1) as f64 && v < (*h - 1) as f64) {
            return None;
        }
        let (i, j) = (u as usize, v as usize);
        let (fu, fv) = (u - i as f64, v - j as f64);
        let at = |i: usize, j: usize| px[j * w + i] as f64;
        Some((at(i, j) * (1.0 - fu) + at(i + 1, j) * fu) * (1.0 - fv) + (at(i, j + 1) * (1.0 - fu) + at(i + 1, j + 1) * fu) * fv)
    }
}

/// El trozo visto alguna vez, muestreado en rejillas cada vez más finas, sin su media y con su contraste a 1.
struct Look {
    grids: Vec<Grid>,
}

struct Grid {
    n: [usize; 2],
    /// Lo que hay de una muestra a otra, en píxeles del trozo.
    step: f64,
    values: Vec<f64>,
}

impl Grid {
    /// Dónde cae una muestra, desde el centro del trozo.
    fn place(&self, i: isize, j: isize) -> [f64; 2] {
        [(i as f64 - (self.n[0] - 1) as f64 / 2.0) * self.step, (j as f64 - (self.n[1] - 1) as f64 / 2.0) * self.step]
    }

    /// Lo que cuenta: más en el centro, que en las esquinas suele verse ya el fondo.
    fn worth(&self, i: usize, j: usize) -> f64 {
        let [x, y] = [(i, 0), (j, 1)].map(|(v, k)| (2 * v + 1) as f64 / self.n[k] as f64 - 1.0);
        (-0.9 * (x * x + y * y)).exp()
    }
}

/// La media y el contraste de unas muestras.
fn spread(all: impl Iterator<Item = (f64, f64)> + Clone) -> (f64, f64) {
    let sum: f64 = all.clone().map(|(_, w)| w).sum();
    let mean = all.clone().map(|(v, w)| v * w).sum::<f64>() / sum;
    (mean, (all.map(|(v, w)| w * (v - mean).powi(2)).sum::<f64>() / sum).sqrt())
}

const NOTHING: f64 = f64::NEG_INFINITY;

impl Look {
    /// Cómo se ve en `seen` un trozo de `size` puesto en `pose`. None si no cabe en el cuadro o es liso.
    fn new(seen: &Seen, pose: &Motion, size: [f64; 2]) -> Option<Self> {
        let grids = (0..GRIDS).rev().map(|g| {
            let step = (size[0].max(size[1]) / SAMPLES).max(1.0) * (1 << g) as f64;
            let n = size.map(|v| ((v / step).round() as usize).max(4));
            let mut grid = Grid { n, step, values: Vec::new() };
            let level = level(seen, step * pose.a.hypot(pose.b));
            let cells = || (0..n[1]).flat_map(|j| (0..n[0]).map(move |i| (i, j)));
            grid.values = cells().map(|(i, j)| seen.light(level, onto(pose, grid.place(i as isize, j as isize))).unwrap_or(NOTHING)).collect();
            let all = || cells().map(|(i, j)| grid.worth(i, j)).zip(&grid.values);
            let inside: f64 = all().filter(|(_, v)| **v != NOTHING).map(|(w, _)| w).sum();
            if inside < 0.9 * all().map(|(w, _)| w).sum::<f64>() {
                return None;
            }
            let (mean, contrast) = spread(all().filter(|(_, v)| **v != NOTHING).map(|(w, v)| (*v, w)));
            grid.values.iter_mut().filter(|v| **v != NOTHING).for_each(|v| *v = (*v - mean) / contrast);
            (contrast > 2.0).then_some(grid)
        });
        Some(Self { grids: grids.collect::<Option<_>>()? })
    }

    /// Dónde encaja en `seen`, empezando en `pose`, y cuánto se parece allí (de -1 a 1).
    fn fit(&self, seen: &Seen, mut pose: Motion, from: usize) -> Option<(Motion, f64)> {
        for g in from..self.grids.len() {
            for _ in 0..12 {
                let step = self.nudge(seen, &pose, &self.grids[g])?;
                pose = after(&pose, &step);
                let size = self.grids[g].step;
                if step.shift[0].hypot(step.shift[1]) < 0.01 * size && (step.a - 1.0).abs().max(step.b.abs()) * self.grids[g].n[0] as f64 * 0.5 < 0.01 {
                    break;
                }
            }
        }
        Some((pose, self.likeness(seen, &pose, self.grids.last()?)?))
    }

    /// Lo que hay que mover, girar y ampliar el trozo para que encaje mejor (Gauss-Newton), contando menos lo que no se parece: lo que lo tapa.
    fn nudge(&self, seen: &Seen, pose: &Motion, grid: &Grid) -> Option<Motion> {
        let [nx, ny] = grid.n;
        let level = level(seen, grid.step * pose.a.hypot(pose.b));
        // Con una muestra más a cada lado, para las pendientes.
        let wide = nx + 2;
        let light: Vec<f64> = (0..(ny + 2) * wide).map(|k| seen.light(level, onto(pose, grid.place((k % wide) as isize - 1, (k / wide) as isize - 1))).unwrap_or(NOTHING)).collect();
        let cells = || (0..ny).flat_map(|j| (0..nx).map(move |i| (i, j)));
        let known = |i: usize, j: usize| {
            let k = (j + 1) * wide + i + 1;
            let around = [k - 1, k + 1, k - wide, k + wide].map(|k| light[k]);
            let was = grid.values[j * nx + i];
            (was != NOTHING && light[k] != NOTHING && around.iter().all(|v| *v != NOTHING)).then_some((was, light[k], around))
        };
        let shown = || cells().filter_map(|(i, j)| Some((i, j, known(i, j)?)));
        let (all, inside) = cells().fold((0.0, 0.0), |(all, inside), (i, j)| (all + grid.worth(i, j), inside + known(i, j).map_or(0.0, |_| grid.worth(i, j))));
        if inside < INSIDE * all {
            return None;
        }
        // Cada uno sin su media y con su contraste a 1, en lo que se ve de los dos.
        let (mean, contrast) = spread(shown().map(|(i, j, (_, now, _))| (now, grid.worth(i, j))));
        let (was_mean, was_contrast) = spread(shown().map(|(i, j, (was, ..))| (was, grid.worth(i, j))));
        if contrast < 1.0 || was_contrast < 0.05 {
            return None;
        }
        let miss = |was: f64, now: f64| (now - mean) / contrast - (was - was_mean) / was_contrast;
        let mut off: Vec<f64> = shown().map(|(_, _, (was, now, _))| miss(was, now).abs()).collect();
        let middle = off.len() / 2;
        let far = 4.0 * off.select_nth_unstable_by(middle, f64::total_cmp).1.max(0.05);
        // Cuatro incógnitas: lo que crece, lo que gira y lo que se mueve en cada eje.
        let (mut h, mut g) = ([[0.0; 4]; 4], [0.0; 4]);
        for (i, j, (was, now, [left, right, up, down])) in shown() {
            let e = miss(was, now);
            let w = grid.worth(i, j) * (1.0 - (e / far).powi(2)).max(0.0).powi(2);
            let k = 0.5 / (grid.step * contrast);
            let ([x, y], [gx, gy]) = (grid.place(i as isize, j as isize), [(right - left) * k, (down - up) * k]);
            let by = [gx * x + gy * y, gy * x - gx * y, gx, gy];
            for a in 0..4 {
                g[a] += w * by[a] * e;
                (0..4).for_each(|b| h[a][b] += w * by[a] * by[b]);
            }
        }
        let [grow, turn, x, y] = solve(h, g)?;
        Some(Motion { a: 1.0 - grow.clamp(-0.1, 0.1), b: -turn.clamp(-0.1, 0.1), shift: [-x, -y] })
    }

    fn likeness(&self, seen: &Seen, pose: &Motion, grid: &Grid) -> Option<f64> {
        let level = level(seen, grid.step * pose.a.hypot(pose.b));
        let (mut both, mut all) = (Vec::with_capacity(grid.values.len()), 0.0);
        for (k, was) in grid.values.iter().enumerate() {
            let (i, j) = (k % grid.n[0], k / grid.n[0]);
            let w = grid.worth(i, j);
            all += w;
            if let Some(now) = seen.light(level, onto(pose, grid.place(i as isize, j as isize))).filter(|_| *was != NOTHING) {
                both.push((*was, now, w));
            }
        }
        if both.iter().map(|b| b.2).sum::<f64>() < INSIDE * all {
            return None;
        }
        let (p, dp) = spread(both.iter().map(|b| (b.0, b.2)));
        let (q, dq) = spread(both.iter().map(|b| (b.1, b.2)));
        let sum: f64 = both.iter().map(|b| b.2).sum();
        Some(if dp * dq > 1e-6 { both.iter().map(|b| b.2 * (b.0 - p) * (b.1 - q)).sum::<f64>() / (sum * dp * dq) } else { 0.0 })
    }
}

/// El cuadro entero visto en una rejilla como la de un trozo, girada y ampliada como él: así, ponerlo en otro sitio es saltar unas muestras.
struct Net {
    turned: Motion,
    step: f64,
    n: [usize; 2],
    values: Vec<f32>,
    /// 1 si la muestra cae en el cuadro.
    inside: Vec<f32>,
}

impl Net {
    fn of(seen: &Seen, turned: Motion, grid: &Grid) -> Self {
        let Motion { a, b, .. } = turned;
        let half = seen.size.map(|v| v / 2.0);
        let long = |x: f64, y: f64| (a.abs() * x + b.abs() * y) / (a * a + b * b) / grid.step;
        let reach = [long(half[0], half[1]), long(half[1], half[0])];
        let n = [0, 1].map(|k| 2 * reach[k] as usize + 1 + grid.n[k]);
        let (turned, level) = (Motion { shift: half, ..turned }, level(seen, grid.step * a.hypot(b)));
        let mut net = Self { turned, step: grid.step, n, values: Vec::with_capacity(n[0] * n[1]), inside: Vec::with_capacity(n[0] * n[1]) };
        for k in 0..n[0] * n[1] {
            let light = seen.light(level, net.at((k % n[0]) as f64, (k / n[0]) as f64));
            net.values.push(light.unwrap_or(0.0) as f32);
            net.inside.push(light.is_some() as u8 as f32);
        }
        net
    }

    /// Dónde cae en el cuadro la muestra (i, j).
    fn at(&self, i: f64, j: f64) -> [f64; 2] {
        onto(&self.turned, [(i - (self.n[0] - 1) as f64 / 2.0) * self.step, (j - (self.n[1] - 1) as f64 / 2.0) * self.step])
    }

    /// Dónde se parece a `grid` más que `least`, y cuánto.
    fn places(&self, grid: &Grid, least: f64) -> Vec<(Motion, f64)> {
        let [nx, ny] = grid.n;
        let known = |k: usize| grid.values[k] != NOTHING;
        let worth: Vec<f32> = (0..nx * ny).map(|k| if known(k) { grid.worth(k % nx, k / nx) as f32 } else { 0.0 }).collect();
        let was: Vec<f32> = grid.values.iter().map(|v| if *v != NOTHING { *v as f32 } else { 0.0 }).collect();
        let all: f32 = (0..nx * ny).map(|k| grid.worth(k % nx, k / nx) as f32).sum();
        let mut out = Vec::new();
        // Una fila de sitios a la vez, muestra a muestra: así el compilador hace varios sitios de una vez.
        let many = self.n[0].saturating_sub(nx - 1);
        let mut sums = vec![[0.0f32; 6]; 0];
        for y in 0..self.n[1].saturating_sub(ny - 1) {
            sums.clear();
            sums.resize(many, [0.0; 6]);
            for k in 0..nx * ny {
                let from = (y + k / nx) * self.n[0] + k % nx;
                let (now, inside) = (&self.values[from..][..many], &self.inside[from..][..many]);
                let (worth, was) = (worth[k], was[k]);
                for ((sums, now), inside) in sums.iter_mut().zip(now).zip(inside) {
                    let part = worth * inside;
                    let new = [part, part * was, part * was * was, part * now, part * now * now, part * was * now];
                    (0..6).for_each(|i| sums[i] += new[i]);
                }
            }
            for (x, [w, p, pp, q, qq, pq]) in sums.iter().copied().enumerate() {
                let (dp, dq) = (w * pp - p * p, w * qq - q * q);
                // Con menos contraste que un nivel de gris no hay nada que comparar.
                if w < INSIDE as f32 * all || dp < 1e-3 * w * w || dq < w * w {
                    continue;
                }
                let like = ((w * pq - p * q) / (dp * dq).sqrt()) as f64;
                if like > least {
                    let shift = self.at(x as f64 + (nx - 1) as f64 / 2.0, y as f64 + (ny - 1) as f64 / 2.0);
                    out.push((Motion { shift, ..self.turned }, like));
                }
            }
        }
        out
    }
}

/// El nivel en el que un píxel mide lo que `step` píxeles del fotograma.
fn level(seen: &Seen, step: f64) -> f64 {
    step.max(1.0).log2().clamp(0.0, (seen.view.levels.len() - 1) as f64)
}

/// Un punto del trozo, contado desde su centro, en el fotograma.
pub fn onto(m: &Motion, [x, y]: [f64; 2]) -> [f64; 2] {
    [m.a * x - m.b * y + m.shift[0], m.b * x + m.a * y + m.shift[1]]
}

/// Primero `next` y luego `m`.
fn after(m: &Motion, next: &Motion) -> Motion {
    Motion { a: m.a * next.a - m.b * next.b, b: m.a * next.b + m.b * next.a, shift: onto(m, next.shift) }
}

/// La solución de h x = g, por Cholesky.
fn solve(mut h: [[f64; 4]; 4], g: [f64; 4]) -> Option<[f64; 4]> {
    let least = 1e-6 * (0..4).map(|i| h[i][i]).fold(0.0, f64::max);
    (0..4).for_each(|i| h[i][i] *= 1.0 + 1e-4);
    let mut l = [[0.0; 4]; 4];
    for i in 0..4 {
        for j in 0..=i {
            let rest = h[i][j] - (0..j).map(|k| l[i][k] * l[j][k]).sum::<f64>();
            l[i][j] = if i == j { if rest <= least.min(1e-9) { return None } else { rest.sqrt() } } else { rest / l[j][j] };
        }
    }
    let mut x = [0.0; 4];
    for i in 0..4 {
        x[i] = (g[i] - (0..i).map(|k| l[i][k] * x[k]).sum::<f64>()) / l[i][i];
    }
    for i in (0..4).rev() {
        x[i] = (x[i] - (i + 1..4).map(|k| l[k][i] * x[k]).sum::<f64>()) / l[i][i];
    }
    Some(x)
}

/// Lo que se sabe de un trozo en un fotograma.
#[derive(Clone, Copy, Debug)]
pub struct Found {
    /// De sus píxeles en el fotograma en el que se marcó, contados desde su centro, a los de este.
    pub pose: Motion,
    /// Si se le ha reconocido; si no, es por donde iba.
    pub sure: bool,
}

/// Alguien que sigue un trozo.
pub struct Tracker {
    size: [f64; 2],
    looks: Vec<Look>,
    last: Arc<Picture>,
    pose: Motion,
    /// Cómo estaba la última vez que se le reconoció.
    known: Motion,
    /// Lo que se movió la última vez.
    speed: [f64; 2],
    /// Los fotogramas que lleva sin reconocerlo; más de `PATIENCE`: está perdido.
    unsure: usize,
}

impl Tracker {
    /// Lo que se ve en `size` píxeles alrededor de `centre`. None si no hay nada que seguir: es liso o está fuera.
    pub fn new(first: Arc<Picture>, centre: [f64; 2], size: [f64; 2]) -> Option<Self> {
        let pose = Motion { a: 1.0, b: 0.0, shift: centre };
        let look = Look::new(&Seen::of(&first, centre, size.map(|v| 1.5 * v + 16.0), 24), &pose, size)?;
        Some(Self { size, looks: vec![look], last: first, pose, known: pose, speed: [0.0; 2], unsure: 0 })
    }

    /// Lo que ocupa ahora: el lado de la caja que lo rodea, y el ancho y el alto del trozo.
    fn extent(&self) -> ([f64; 2], [f64; 2]) {
        let ([w, h], Motion { a, b, .. }) = (self.size, self.pose);
        ([a.abs() * w + b.abs() * h, b.abs() * w + a.abs() * h], self.size.map(|v| v * a.hypot(b)))
    }

    /// Lo que mide ahora, de ancho y de alto.
    pub fn grown(&self) -> [f64; 2] {
        self.extent().1
    }

    /// La parte del trozo que cae dentro del cuadro.
    fn inside(&self, p: &Picture) -> f64 {
        const N: usize = 8;
        let part = |i: usize, size: f64| ((i as f64 + 0.5) / N as f64 - 0.5) * size;
        let within = (0..N * N).filter(|k| {
            let [x, y] = onto(&self.pose, [part(k % N, self.size[0]), part(k / N, self.size[1])]);
            x >= 0.0 && y >= 0.0 && x < p.w as f64 && y < p.h as f64
        });
        within.count() as f64 / (N * N) as f64
    }

    /// Dónde está en el fotograma siguiente. None: no se sabe, o ya no se ve.
    pub fn step(&mut self, now: Arc<Picture>) -> Option<Found> {
        let found = if self.unsure > PATIENCE { self.search(&now) } else { self.follow(&now) };
        self.last = now;
        found
    }

    fn follow(&mut self, now: &Picture) -> Option<Found> {
        let (around, own) = self.extent();
        let long = around[0].max(around[1]);
        let side = around.map(|v| v + 1.2 * long.min(160.0) + 32.0);
        let cell = ((own[0] * own[1] / 160.0).sqrt() as usize).clamp(6, 24).next_multiple_of(2);
        let from = self.pose.shift;
        let ahead = [from[0] + self.speed[0], from[1] + self.speed[1]];
        let (was, is) = (Seen::of(&self.last, from, side, cell), Seen::of(now, ahead, side, cell));
        let seen_now = self.moved(&was, &is, own);
        let pose = seen_now.unwrap_or(Motion { shift: ahead, ..self.pose });

        // Lo que se corrige si encaja con lo de antes: con el principio, si se puede, que es lo que no se desvía.
        let reach = NUDGE * own[0].min(own[1]).max(16.0);
        let close = |m: &Motion| (m.shift[0] - pose.shift[0]).hypot(m.shift[1] - pose.shift[1]) < reach && (m.a.hypot(m.b) / pose.a.hypot(pose.b)).ln().abs() < 0.15;
        let fits = |look: &Look| look.fit(&is, pose, 1).filter(|(m, like)| *like >= ALIKE && close(m));
        let first = fits(&self.looks[0]);
        let best = first.or_else(|| self.looks[1..].iter().filter_map(fits).max_by(|a, b| a.1.total_cmp(&b.1)));
        let gone = |pose: &Motion| [pose.shift[0] - self.pose.shift[0], pose.shift[1] - self.pose.shift[1]];
        if let Some((fitted, like)) = best {
            self.speed = gone(&fitted);
            (self.pose, self.known) = (fitted, fitted);
            self.unsure = 0;
            if like < CHANGED {
                self.remember(&is);
            }
            return Some(Found { pose: self.pose, sure: true });
        }
        let within = self.inside(now);
        if within < 0.02 {
            self.unsure = PATIENCE + 1;
            return None;
        }
        self.speed = gone(&pose);
        self.pose = pose;
        // Saliendo del cuadro no se le reconoce, pero se sabe por dónde va.
        let leaving = within < 0.6;
        if !leaving {
            self.unsure += 1;
        }
        Some(Found { pose, sure: leaving })
    }

    /// Adónde van las esquinas del trozo.
    fn moved(&self, was: &Seen, is: &Seen, own: [f64; 2]) -> Option<Motion> {
        let k = 1.0 / self.pose.a.hypot(self.pose.b).powi(2);
        let centre = self.pose.shift;
        let from = |p: [f32; 2]| [p[0] as f64 + 0.5 + was.at[0] - centre[0], p[1] as f64 + 0.5 + was.at[1] - centre[1]];
        // Lo que cuenta cada punto, según dónde cae en el trozo; 0 fuera de él.
        let worth = |[u, v]: [f64; 2]| {
            let [x, y] = [(self.pose.a * u + self.pose.b * v) * k * 2.0 / self.size[0], (self.pose.a * v - self.pose.b * u) * k * 2.0 / self.size[1]];
            if x.abs() < 1.0 && y.abs() < 1.0 { (-0.9 * (x * x + y * y)).exp() } else { 0.0 }
        };
        let inside = |[u, v]: [f64; 2]| {
            let [x, y] = [u + centre[0], v + centre[1]];
            x > 2.0 && y > 2.0 && x < was.size[0] - 2.0 && y < was.size[1] - 2.0
        };
        let corners: Vec<_> = was.view.corners.iter().copied().filter(|p| worth(from(*p)) > 0.0 && inside(from(*p))).collect();
        let shift = [is.at[0] - was.at[0], is.at[1] - was.at[1]];
        let found = pairs(&was.view, &is.view, &corners, from);
        let found: Vec<_> = found.into_iter().map(|[p, q]| [p, [q[0] + shift[0], q[1] + shift[1]]]).collect();
        if found.len() < FEWEST {
            return None;
        }
        let worths: Vec<f64> = found.iter().map(|p| worth(p[0])).collect();
        let m = agree(&found, &worths, own[0].max(own[1]))?;
        let agreed = found.iter().filter(|p| m.miss(p) < CLOSE).count();
        if agreed < FEWEST || (agreed as f64) < AGREE * found.len() as f64 {
            return None;
        }
        let turned = after(&Motion { shift: [0.0; 2], ..m }, &Motion { shift: [0.0; 2], ..self.pose });
        Some(Motion { shift: [centre[0] + m.shift[0], centre[1] + m.shift[1]], ..turned })
    }

    /// Guarda cómo se ve ahora.
    fn remember(&mut self, is: &Seen) {
        if let Some(look) = Look::new(is, &self.pose, self.size) {
            if self.looks.len() == LOOKS {
                self.looks.remove(1);
            }
            self.looks.push(look);
        }
    }

    /// Lo busca por todo el cuadro.
    fn search(&mut self, now: &Picture) -> Option<Found> {
        let whole = Seen::of(now, [now.w as f64 / 2.0, now.h as f64 / 2.0], [now.w as f64, now.h as f64], 24);
        let mut best: Option<(Motion, f64)> = None;
        let grid = &self.looks[0].grids[0];
        let nets: Vec<Net> = [0.8, 1.0, 1.25].iter().map(|grow| Net::of(&whole, Motion { a: self.known.a * grow, b: self.known.b * grow, ..self.known }, grid)).collect();
        for look in &self.looks {
            let mut spots: Vec<(Motion, f64)> = nets.iter().flat_map(|net| net.places(&look.grids[0], 0.5)).collect();
            spots.sort_by(|a, b| b.1.total_cmp(&a.1));
            for (pose, _) in spots.into_iter().take(4) {
                if let Some(found) = look.fit(&whole, pose, 0).filter(|f| f.1 >= AGAIN && best.is_none_or(|b| f.1 > b.1)) {
                    best = Some(found);
                }
            }
        }
        let (pose, _) = best?;
        (self.pose, self.known) = (pose, pose);
        self.speed = [0.0; 2];
        self.unsure = 0;
        Some(Found { pose, sure: true })
    }
}

/// Por dónde ha ido un trozo, fotograma a fotograma.
pub struct Trail {
    tracker: Tracker,
    found: Vec<Option<Motion>>,
}

impl Trail {
    pub fn new(tracker: Tracker) -> Self {
        Self { found: vec![Some(tracker.pose)], tracker }
    }

    pub fn add(&mut self, next: Arc<Picture>) {
        let found = self.tracker.step(next);
        self.found.push(found.filter(|f| f.sure).map(|f| f.pose));
    }

    /// Los fotogramas que lleva sin verse.
    pub fn lost(&self) -> usize {
        self.found.iter().rev().take_while(|f| f.is_none()).count()
    }

    /// Dónde está en cada uno, empezando por el primero; None donde no se ve. Si es solo un momento (hasta `gap` fotogramas), a medias entre
    /// lo de antes y lo de después.
    pub fn finish(self, gap: usize) -> Vec<Option<Motion>> {
        let mut out = self.found;
        let mut before = 0;
        for i in 1..out.len() {
            let Some(to) = out[i] else { continue };
            let missed = i - before - 1;
            if let Some(from) = out[before].filter(|_| (1..=gap).contains(&missed)) {
                for k in 1..=missed {
                    let t = k as f64 / (missed + 1) as f64;
                    let part = |a: f64, b: f64| a + (b - a) * t;
                    out[before + k] = Some(Motion { a: part(from.a, to.a), b: part(from.b, to.b), shift: [0, 1].map(|k| part(from.shift[k], to.shift[k])) });
                }
            }
            before = i;
        }
        out
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::motion::spots;

    const W: usize = 480;
    const H: usize = 270;

    /// Un cartel de 90 x 60 en `pose` delante de un fondo que se mueve por su cuenta, y otro encima si lo hay.
    fn shot(i: usize, sign: Motion, light: f64, cover: Option<[f64; 2]>) -> Arc<Picture> {
        let k = 1.0 / sign.a.hypot(sign.b).powi(2);
        let see = |n: usize| {
            let (x, y) = ((n % W) as f64 + 0.5, (n / W) as f64 + 0.5);
            if let Some([cx, cy]) = cover.filter(|[cx, cy]| (x - cx).abs() < 60.0 && (y - cy).abs() < 90.0) {
                return spots(77, x - cx, y - cy);
            }
            let (u, v) = (x - sign.shift[0], y - sign.shift[1]);
            let (p, q) = ((sign.a * u + sign.b * v) * k, (sign.a * v - sign.b * u) * k);
            if p.abs() < 45.0 && q.abs() < 30.0 { light * spots(5, p, q) } else { spots(9, x - 1.5 * i as f64, y + 0.4 * i as f64) }
        };
        Arc::new(Picture { w: W, h: H, px: (0..W * H).map(|n| see(n).round().clamp(0.0, 255.0) as u8).collect() })
    }

    fn turned(x: f64, y: f64, angle: f64, scale: f64) -> Motion {
        Motion { a: scale * angle.cos(), b: scale * angle.sin(), shift: [x, y] }
    }

    /// Lo que se equivoca en la peor esquina, en píxeles. `first`: cómo estaba cuando se marcó, derecho y a su tamaño.
    fn off(found: &Motion, due: &Motion) -> f64 {
        let corners = [[-45.0, -30.0], [45.0, -30.0], [-45.0, 30.0], [45.0, 30.0]];
        corners.map(|c| { let (p, q) = (onto(found, c), onto(due, c)); (p[0] - q[0]).hypot(p[1] - q[1]) }).into_iter().fold(0.0, f64::max)
    }

    fn follow(film: &[Arc<Picture>], first: Motion) -> Vec<Option<Motion>> {
        let mut trail = Trail::new(Tracker::new(film[0].clone(), first.shift, [90.0, 60.0]).expect("hay algo que seguir"));
        film[1..].iter().for_each(|p| trail.add(p.clone()));
        trail.finish(15)
    }

    #[test]
    fn sigue_lo_que_se_mueve_gira_y_crece() {
        let at = |i: usize| { let t = i as f64; turned(150.0 + 2.2 * t, 130.0 + 25.0 * (t * 0.09).sin(), 0.35 * (t * 0.05).sin(), 1.0 + 0.006 * t) };
        let film: Vec<_> = (0..80).map(|i| shot(i, at(i), 1.0 - 0.004 * i as f64, None)).collect();
        for (i, m) in follow(&film, at(0)).iter().enumerate() {
            let off = off(&m.expect("se ve"), &at(i));
            assert!(off < 1.0, "fotograma {i}: {off} px");
        }
    }

    #[test]
    fn aguanta_un_aceleron() {
        let at = |i: usize| { let t = i.saturating_sub(4) as f64; turned(110.0 + 14.0 * t, 130.0, 0.0, 1.0) };
        let film: Vec<_> = (0..24).map(|i| shot(i, at(i), 1.0, None)).collect();
        for (i, m) in follow(&film, at(0)).iter().enumerate() {
            let off = off(&m.expect("se ve"), &at(i));
            assert!(off < 1.0, "fotograma {i}: {off} px");
        }
    }

    #[test]
    fn lo_que_pasa_por_delante_no_se_lo_lleva() {
        // Lo tapa del todo unos 0,4 s y sigue su camino.
        let at = |i: usize| turned(200.0 + 0.8 * i as f64, 135.0, 0.0, 1.0);
        let cover = |i: usize| Some([-80.0 + 9.0 * i as f64, 135.0]);
        let film: Vec<_> = (0..80).map(|i| shot(i, at(i), 1.0, cover(i))).collect();
        let found = follow(&film, at(0));
        for (i, m) in found.iter().enumerate() {
            if let Some(m) = m {
                assert!(off(m, &at(i)) < 6.0, "fotograma {i}: {} px", off(m, &at(i)));
            }
        }
        assert!(found[60..].iter().enumerate().all(|(i, m)| off(&m.expect("ha vuelto"), &at(60 + i)) < 0.5));
        assert!(found[..20].iter().all(Option::is_some));
    }

    #[test]
    fn se_va_del_cuadro_y_vuelve() {
        let at = |i: usize| turned(420.0 + 110.0 * (i as f64 * 0.05).sin(), 135.0, 0.0, 1.0);
        let film: Vec<_> = (0..70).map(|i| shot(i, at(i), 1.0, None)).collect();
        let found = follow(&film, at(0));
        for (i, m) in found.iter().enumerate() {
            let x = at(i).shift[0];
            if x < 480.0 {
                assert!(off(&m.expect("se ve"), &at(i)) < 2.0, "fotograma {i}: {:?} y no {x}", m.unwrap().shift);
            } else if let Some(m) = m {
                assert!(off(m, &at(i)) < 25.0, "fotograma {i}: {:?} y no {x}", m.shift);
            }
        }
    }

    #[test]
    fn otra_escena_no_es_lo_mismo() {
        let at = turned(200.0, 135.0, 0.0, 1.0);
        let mut film: Vec<_> = (0..10).map(|i| shot(i, at, 1.0, None)).collect();
        film.extend((0..30).map(|i| Arc::new(Picture { w: W, h: H, px: (0..W * H).map(|n| spots(31, (n % W) as f64 + i as f64, (n / W) as f64) as u8).collect() })));
        let found = follow(&film, at);
        assert!(found[..10].iter().all(Option::is_some) && found[10..].iter().all(Option::is_none), "{:?}", found.iter().map(Option::is_some).collect::<Vec<_>>());
    }

    #[test]
    fn en_una_pared_lisa_no_hay_nada_que_seguir() {
        let flat = Arc::new(Picture { w: W, h: H, px: vec![90; W * H] });
        assert!(Tracker::new(flat, [200.0, 100.0], [80.0, 80.0]).is_none());
    }
}
