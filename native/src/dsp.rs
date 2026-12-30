//! Tratamiento del sonido: filtros, compresor, limitador, reverberación, limpieza de ruido y medida de la sonoridad (ITU-R BS.1770).
//! El reproductor web hace las mismas cuentas (browser/player/dsp.mjs): si cambia algo aquí, cambia allí. Todo va en estéreo; lo que
//! retrasa el sonido lo dice en `latency` y quien lo llama lo compensa.

use crate::layout::SoundEffect;
use std::collections::VecDeque;
use std::f64::consts::{PI, TAU};

pub type Stereo = [f32; 2];

pub fn db(gain: f64) -> f64 {
    20.0 * gain.log10()
}

pub fn from_db(db: f64) -> f64 {
    10f64.powf(db / 20.0)
}

/// Lo que avanza por muestra una media exponencial que tarda `seconds`.
fn pace(seconds: f64, rate: f64) -> f64 {
    1.0 - (-1.0 / (seconds * rate).max(1e-9)).exp()
}

/// Filtro de segundo orden, el mismo para los dos canales.
#[derive(Clone)]
struct Biquad {
    b: [f64; 3],
    a: [f64; 2],
    s: [[f64; 2]; 2],
}

impl Biquad {
    fn new(b: [f64; 3], a: [f64; 3]) -> Self {
        Self { b: b.map(|v| v / a[0]), a: [a[1] / a[0], a[2] / a[0]], s: Default::default() }
    }

    /// Los del «Audio EQ Cookbook» de Robert Bristow-Johnson; None si no es un filtro.
    fn effect(e: &SoundEffect, rate: f64) -> Option<Self> {
        let turn = |f: f64, q: f64| {
            let w = TAU * f.min(rate * 0.49) / rate;
            (w.cos(), w.sin() / (2.0 * q))
        };
        Some(match *e {
            SoundEffect::Lowpass { frequency, q } => {
                let (c, al) = turn(frequency, q);
                Self::new([(1.0 - c) / 2.0, 1.0 - c, (1.0 - c) / 2.0], [1.0 + al, -2.0 * c, 1.0 - al])
            }
            SoundEffect::Highpass { frequency, q } => {
                let (c, al) = turn(frequency, q);
                Self::new([(1.0 + c) / 2.0, -1.0 - c, (1.0 + c) / 2.0], [1.0 + al, -2.0 * c, 1.0 - al])
            }
            SoundEffect::Peak { frequency, gain, q } => {
                let ((c, al), g) = (turn(frequency, q), 10f64.powf(gain / 40.0));
                Self::new([1.0 + al * g, -2.0 * c, 1.0 - al * g], [1.0 + al / g, -2.0 * c, 1.0 - al / g])
            }
            SoundEffect::Lowshelf { frequency, gain, q } | SoundEffect::Highshelf { frequency, gain, q } => {
                let ((c, al), g) = (turn(frequency, q), 10f64.powf(gain / 40.0));
                // La de agudos es la de graves del revés.
                let (c, way) = if matches!(e, SoundEffect::Lowshelf { .. }) { (c, 1.0) } else { (-c, -1.0) };
                let (up, down, r) = (g + 1.0, g - 1.0, 2.0 * g.sqrt() * al);
                Self::new(
                    [g * (up - down * c + r), way * 2.0 * g * (down - up * c), g * (up - down * c - r)],
                    [up + down * c + r, way * -2.0 * (down + up * c), up + down * c - r],
                )
            }
            _ => return None,
        })
    }

    fn run(&mut self, x: [f64; 2]) -> [f64; 2] {
        let (b, a) = (self.b, self.a);
        let mut out = x;
        for (v, s) in out.iter_mut().zip(&mut self.s) {
            let y = b[0] * *v + s[0];
            s[0] = b[1] * *v - a[0] * y + s[1];
            s[1] = b[2] * *v - a[1] * y;
            *v = y;
        }
        out
    }
}

/// Compresor con los dos canales unidos: baja lo que pasa de `threshold`, con la rodilla repartida a los dos lados.
struct Compressor {
    threshold: f64,
    slope: f64,
    knee: f64,
    makeup: f64,
    attack: f64,
    release: f64,
    /// Lo que está bajando ahora, en dB.
    cut: f64,
}

impl Compressor {
    fn run(&mut self, x: [f64; 2]) -> [f64; 2] {
        let over = db(x[0].abs().max(x[1].abs()).max(1e-6)) - self.threshold;
        let want = if 2.0 * over <= -self.knee {
            0.0
        } else if 2.0 * over >= self.knee {
            over * self.slope
        } else {
            (over + self.knee / 2.0).powi(2) / (2.0 * self.knee) * self.slope
        };
        self.cut += (want - self.cut) * if want > self.cut { self.attack } else { self.release };
        let g = from_db(self.makeup - self.cut);
        x.map(|v| v * g)
    }
}

/// Coeficientes con los que se calcula lo que vale el sonido entre dos muestras, en 1/4, 1/2 y 3/4 (BS.1770, picos reales).
const TAPS: usize = 24;
fn between() -> [[f64; TAPS]; 3] {
    [1.0, 2.0, 3.0].map(|quarter| {
        let at = (TAPS / 2) as f64 - 1.0 + quarter / 4.0;
        let mut taps = [0.0; TAPS];
        for (k, t) in taps.iter_mut().enumerate() {
            let d = k as f64 - at;
            *t = (PI * d).sin() / (PI * d) * (0.5 + 0.5 * (PI * d / (TAPS / 2) as f64).cos());
        }
        let sum: f64 = taps.iter().sum();
        taps.map(|t| t / sum)
    })
}

/// El pico real de cada muestra: el mayor entre ella y la siguiente. Sale con TAPS / 2 muestras de retraso.
struct Peak {
    taps: [[f64; TAPS]; 3],
    /// Las últimas TAPS de cada canal, dos veces seguidas: así siempre hay un trozo sin partir.
    past: [[f64; 2 * TAPS]; 2],
    i: usize,
}

impl Peak {
    const LATE: usize = TAPS / 2;

    fn new() -> Self {
        Self { taps: between(), past: [[0.0; 2 * TAPS]; 2], i: 0 }
    }

    fn run(&mut self, x: [f64; 2]) -> f64 {
        let mut top = 0f64;
        for (past, v) in self.past.iter_mut().zip(x) {
            (past[self.i], past[self.i + TAPS]) = (v, v);
            // De la más vieja a la más nueva.
            let recent: &[f64; TAPS] = past[self.i + 1..][..TAPS].try_into().unwrap();
            top = top.max(recent[TAPS / 2 - 1].abs());
            for taps in &self.taps {
                // En cuatro sumas a la vez: el compilador las hace juntas.
                let mut sums = [0f64; 4];
                for (t, r) in taps.chunks_exact(4).zip(recent.chunks_exact(4)) {
                    for k in 0..4 {
                        sums[k] += t[k] * r[k];
                    }
                }
                top = top.max((sums[0] + sums[1] + sums[2] + sums[3]).abs());
            }
        }
        self.i = (self.i + 1) % TAPS;
        top
    }
}

/// Limitador que ve venir los picos: baja antes de que lleguen, así que ninguno pasa de `ceiling`.
pub struct Limiter {
    ceiling: f64,
    release: f64,
    ahead: usize,
    peak: Peak,
    /// Las que aún no han salido.
    line: VecDeque<[f64; 2]>,
    /// La ganancia que pide cada muestra de la ventana, de menor a mayor: (muestra, ganancia).
    lows: VecDeque<(usize, f64)>,
    i: usize,
    level: f64,
    /// Media de `level` en las últimas `ahead` muestras.
    recent: VecDeque<f64>,
    sum: f64,
}

impl Limiter {
    pub fn new(ceiling: f64, release: f64, rate: f64) -> Self {
        let ahead = (0.005 * rate).round() as usize;
        Self {
            ceiling: from_db(ceiling),
            release: pace(release, rate),
            ahead,
            peak: Peak::new(),
            line: vec![[0.0; 2]; ahead + Peak::LATE].into(),
            lows: VecDeque::new(),
            i: 0,
            level: 1.0,
            recent: vec![1.0; ahead].into(),
            sum: ahead as f64,
        }
    }

    pub fn latency(&self) -> usize {
        self.ahead + Peak::LATE
    }

    pub fn run(&mut self, x: [f64; 2]) -> [f64; 2] {
        let top = self.peak.run(x);
        let want = if top > self.ceiling { self.ceiling / top } else { 1.0 };
        while self.lows.back().is_some_and(|l| l.1 >= want) {
            self.lows.pop_back();
        }
        self.lows.push_back((self.i, want));
        if self.lows[0].0 + self.ahead + 1 < self.i {
            self.lows.pop_front();
        }
        self.i += 1;
        let low = self.lows[0].1;
        self.level = if low < self.level { low } else { self.level + (low - self.level) * self.release };
        self.sum += self.level - self.recent.pop_front().unwrap();
        self.recent.push_back(self.level);
        self.line.push_back(x);
        let g = self.sum / self.ahead as f64;
        self.line.pop_front().unwrap().map(|v| v * g)
    }
}

/// Muestras a 48 kHz de cada línea de la reverberación: primos entre sí, para que los ecos no coincidan.
const LINES: [f64; 8] = [1433.0, 1601.0, 1867.0, 2053.0, 2251.0, 2399.0, 2617.0, 2797.0];
const SPREAD: [[f64; 2]; 2] = [[142.0, 379.0], [107.0, 277.0]];

struct Ring {
    data: Vec<f32>,
    i: usize,
}

impl Ring {
    fn new(samples: f64) -> Self {
        Self { data: vec![0.0; (samples.round() as usize).max(1)], i: 0 }
    }

    /// La que se guardó hace tantas muestras como caben.
    fn old(&self) -> f64 {
        self.data[self.i] as f64
    }

    fn push(&mut self, v: f64) {
        self.data[self.i] = v as f32;
        self.i = (self.i + 1) % self.data.len();
    }
}

/// Reverberación: ocho ecos que se mezclan entre ellos (una matriz de Householder) y pierden 60 dB en `decay` segundos.
struct Reverb {
    mix: f64,
    level: f64,
    damping: f64,
    wait: [Ring; 2],
    spread: [[Ring; 2]; 2],
    lines: [(Ring, f64, f64); 8],
}

impl Reverb {
    fn new(decay: f64, mix: f64, damping: f64, pre_delay: f64, rate: f64) -> Self {
        let scale = rate / 48000.0;
        let lines = LINES.map(|l| {
            let ring = Ring::new(l * scale);
            let keep = 10f64.powf(-3.0 * ring.data.len() as f64 / (decay * rate));
            (ring, keep, 0.0)
        });
        // Con un sonido constante, lo que dan las cuatro líneas de un canal es 4 * kept / (1 - kept) veces lo que entra: se deshace para
        // que suene igual de fuerte con cualquier `decay`.
        let kept = lines.iter().map(|l| l.1 * l.1).sum::<f64>() / 8.0;
        Self {
            mix,
            level: ((1.0 - kept) / (4.0 * kept)).sqrt(),
            damping: damping * 0.7,
            wait: [0; 2].map(|_| Ring::new(pre_delay * rate + 1.0)),
            spread: SPREAD.map(|two| two.map(|l| Ring::new(l * scale))),
            lines,
        }
    }

    fn run(&mut self, x: [f64; 2]) -> [f64; 2] {
        let mut fed = [0.0; 2];
        for c in 0..2 {
            let mut v = self.wait[c].old();
            self.wait[c].push(x[c]);
            for ring in &mut self.spread[c] {
                let old = ring.old();
                let fresh = v - 0.6 * old;
                ring.push(fresh);
                v = old + 0.6 * fresh;
            }
            fed[c] = v;
        }
        let mut heard = [0.0; 8];
        for ((ring, keep, soft), out) in self.lines.iter_mut().zip(&mut heard) {
            *soft += (ring.old() - *soft) * (1.0 - self.damping);
            *out = *soft * *keep;
        }
        let shared = heard.iter().sum::<f64>() / 4.0;
        let mut wet = [0.0; 2];
        for (k, (ring, ..)) in self.lines.iter_mut().enumerate() {
            ring.push(fed[k % 2] + heard[k] - shared);
            wet[k % 2] += if k % 4 < 2 { heard[k] } else { -heard[k] };
        }
        [0, 1].map(|c| x[c] * (1.0 - self.mix) + wet[c] * self.level * self.mix)
    }
}

/// Transformada rápida de Fourier de tamaño fijo.
struct Fft {
    turns: Vec<[f64; 2]>,
    order: Vec<usize>,
}

impl Fft {
    fn new(n: usize) -> Self {
        let bits = n.trailing_zeros();
        Self {
            turns: (0..n / 2).map(|k| (-TAU * k as f64 / n as f64).sin_cos()).map(|(s, c)| [c, s]).collect(),
            order: (0..n).map(|k| k.reverse_bits() >> (usize::BITS - bits)).collect(),
        }
    }

    fn run(&self, x: &mut [[f64; 2]]) {
        let n = x.len();
        for (k, &j) in self.order.iter().enumerate() {
            if k < j {
                x.swap(k, j);
            }
        }
        let mut half = 1;
        while half < n {
            let step = n / (2 * half);
            for start in (0..n).step_by(2 * half) {
                for k in 0..half {
                    let ([c, s], a, b) = (self.turns[k * step], x[start + k], x[start + k + half]);
                    let t = [b[0] * c - b[1] * s, b[0] * s + b[1] * c];
                    x[start + k] = [a[0] + t[0], a[1] + t[1]];
                    x[start + k + half] = [a[0] - t[0], a[1] - t[1]];
                }
            }
            half *= 2;
        }
    }
}

/// Ventana y paso con los que se mira el ruido.
pub const FRAME: usize = 2048;
pub const HOP: usize = FRAME / 4;
const BINS: usize = FRAME / 2 + 1;

/// El sonido en trozos solapados, ya en frecuencias.
struct Spectrum {
    fft: Fft,
    window: Vec<f64>,
    past: Vec<[f64; 2]>,
    i: usize,
}

impl Spectrum {
    fn new() -> Self {
        let window = (0..FRAME).map(|k| (0.5 - 0.5 * (TAU * k as f64 / FRAME as f64).cos()).sqrt()).collect();
        Self { fft: Fft::new(FRAME), window, past: vec![[0.0; 2]; FRAME], i: 0 }
    }

    /// Guarda una muestra; cada HOP, las frecuencias de las últimas FRAME: el canal izquierdo en la parte real y el derecho en la otra.
    fn push(&mut self, x: [f64; 2]) -> Option<Vec<[f64; 2]>> {
        self.past[self.i % FRAME] = x;
        self.i += 1;
        if self.i % HOP != 0 {
            return None;
        }
        let mut f: Vec<_> = (0..FRAME).map(|k| self.past[(self.i + k) % FRAME].map(|v| v * self.window[k])).collect();
        self.fft.run(&mut f);
        Some(f)
    }

    /// Potencia de los dos canales en cada frecuencia.
    fn power(f: &[[f64; 2]]) -> impl Iterator<Item = f64> + '_ {
        let p = |k: usize| f[k][0] * f[k][0] + f[k][1] * f[k][1];
        (0..BINS).map(move |k| (p(k) + p((FRAME - k) % FRAME)) / 2.0)
    }
}

/// Averigua el ruido de fondo de una grabación: en cada frecuencia, lo que queda en los momentos más callados.
pub struct Noise {
    spectrum: Spectrum,
    smooth: Vec<f64>,
    /// Cuántas veces ha tenido cada potencia, de dB en dB.
    seen: Vec<[u32; Self::STEPS]>,
    frames: u32,
}

impl Noise {
    const STEPS: usize = 200;
    const LOWEST: f64 = -140.0;
    /// El momento más callado de cada diez.
    const QUIET: f64 = 0.1;
    /// Lo que hay que subir ese nivel para llegar a la media de un ruido constante.
    const BIAS: f64 = 2.0;

    pub fn new() -> Self {
        Self { spectrum: Spectrum::new(), smooth: vec![], seen: vec![[0; Self::STEPS]; BINS], frames: 0 }
    }

    pub fn add(&mut self, block: &[Stereo]) {
        for x in block {
            let Some(f) = self.spectrum.push(x.map(f64::from)) else { continue };
            let power: Vec<f64> = Spectrum::power(&f).collect();
            // El silencio digital (una voz sintética, un montaje) no dice nada del ruido.
            if power.iter().sum::<f64>() < 1e-6 {
                self.smooth.clear();
                continue;
            }
            if self.smooth.is_empty() {
                self.smooth = power;
            } else {
                for (s, p) in self.smooth.iter_mut().zip(power) {
                    *s += (p - *s) * 0.2;
                }
            }
            self.frames += 1;
            for (s, seen) in self.smooth.iter().zip(&mut self.seen) {
                let step = (10.0 * s.max(1e-20).log10() - Self::LOWEST).floor().clamp(0.0, Self::STEPS as f64 - 1.0);
                seen[step as usize] += 1;
            }
        }
    }

    /// Potencia del ruido en cada frecuencia.
    pub fn profile(&self) -> Vec<f64> {
        let want = self.frames as f64 * Self::QUIET;
        let level = |seen: &[u32; Self::STEPS]| {
            let mut below = 0.0;
            for (k, &n) in seen.iter().enumerate() {
                if n > 0 && below + n as f64 >= want {
                    return 10f64.powf((Self::LOWEST + k as f64 + (want - below) / n as f64) / 10.0) * Self::BIAS;
                }
                below += n as f64;
            }
            0.0
        };
        self.seen.iter().map(level).collect()
    }
}

/// Baja en cada frecuencia, como mucho `amount` dB, lo que no sobresale del ruido de fondo (Wiener, con la estimación de Ephraim y Malah).
struct Denoise {
    spectrum: Spectrum,
    noise: Vec<f64>,
    floor: f64,
    /// Lo que había de señal sobre ruido en el trozo anterior.
    before: Vec<f64>,
    out: Vec<[f64; 2]>,
    i: usize,
}

impl Denoise {
    fn new(noise: Vec<f64>, amount: f64) -> Self {
        Self { spectrum: Spectrum::new(), before: vec![0.0; BINS], noise, floor: from_db(-amount), out: vec![[0.0; 2]; FRAME], i: 0 }
    }

    fn run(&mut self, x: [f64; 2]) -> [f64; 2] {
        let y = std::mem::take(&mut self.out[self.i % FRAME]);
        self.i += 1;
        if let Some(mut f) = self.spectrum.push(x) {
            let power: Vec<f64> = Spectrum::power(&f).collect();
            for (k, p) in power.into_iter().enumerate() {
                if self.noise[k] <= 0.0 {
                    continue;
                }
                let above = p / self.noise[k];
                let signal = 0.97 * self.before[k] + 0.03 * (above - 1.0).max(0.0);
                let wiener = signal / (1.0 + signal);
                self.before[k] = wiener * wiener * above;
                let g = wiener.max(self.floor);
                f[k] = f[k].map(|v| v * g);
                if k > 0 && k < FRAME / 2 {
                    f[FRAME - k] = f[FRAME - k].map(|v| v * g);
                }
            }
            // La inversa es la directa con las partes real e imaginaria cambiadas. Las ventanas solapadas suman 2.
            f.iter_mut().for_each(|v| v.reverse());
            self.spectrum.fft.run(&mut f);
            for (k, v) in f.iter().enumerate() {
                let w = self.spectrum.window[k] / (2 * FRAME) as f64;
                let out = &mut self.out[(self.i + k) % FRAME];
                *out = [out[0] + v[1] * w, out[1] + v[0] * w];
            }
        }
        y
    }
}

enum Stage {
    Denoise(Box<Denoise>),
    Gain(f64),
    Filter(Biquad),
    Compressor(Compressor),
    Limiter(Box<Limiter>),
    Reverb(Box<Reverb>),
}

/// Lo que se le hace a un sonido, en orden: limpiarlo de ruido, ponerlo a su nivel y sus efectos.
pub struct Chain(Vec<Stage>);

impl Chain {
    /// `denoise`: el ruido de fondo y los dB que se baja. `gain`: dB.
    pub fn new(denoise: Option<(Vec<f64>, f64)>, gain: f64, effects: &[SoundEffect], rate: f64) -> Self {
        let mut stages = Vec::new();
        if let Some((noise, amount)) = denoise {
            stages.push(Stage::Denoise(Denoise::new(noise, amount).into()));
        }
        if gain != 0.0 {
            stages.push(Stage::Gain(from_db(gain)));
        }
        stages.extend(effects.iter().map(|e| match *e {
            SoundEffect::Compressor { threshold, ratio, attack, release, knee, makeup } => {
                Stage::Compressor(Compressor { threshold, slope: 1.0 - 1.0 / ratio, knee, makeup, attack: pace(attack, rate), release: pace(release, rate), cut: 0.0 })
            }
            SoundEffect::Limiter { ceiling, release } => Stage::Limiter(Limiter::new(ceiling, release, rate).into()),
            SoundEffect::Reverb { decay, mix, damping, pre_delay } => Stage::Reverb(Reverb::new(decay, mix, damping, pre_delay, rate).into()),
            _ => Stage::Filter(Biquad::effect(e, rate).expect("un filtro")),
        }));
        Self(stages)
    }

    /// Muestras que sale más tarde de lo que entra.
    pub fn latency(&self) -> usize {
        let of = |s: &Stage| match s {
            Stage::Denoise(_) => FRAME,
            Stage::Limiter(l) => l.latency(),
            _ => 0,
        };
        self.0.iter().map(of).sum()
    }

    pub fn run(&mut self, sound: &mut [Stereo]) {
        for stage in &mut self.0 {
            for v in sound.iter_mut() {
                let x = v.map(f64::from);
                let y = match stage {
                    Stage::Denoise(s) => s.run(x),
                    Stage::Gain(g) => x.map(|v| v * *g),
                    Stage::Filter(s) => s.run(x),
                    Stage::Compressor(s) => s.run(x),
                    Stage::Limiter(s) => s.run(x),
                    Stage::Reverb(s) => s.run(x),
                };
                *v = y.map(|v| v as f32);
            }
        }
    }
}

/// Segundos que sigue sonando un sonido con estos efectos cuando se acaba.
pub fn tail(effects: &[SoundEffect]) -> f64 {
    effects.iter().map(|e| if let SoundEffect::Reverb { decay, pre_delay, .. } = e { decay + pre_delay } else { 0.0 }).sum()
}

/// Segundos de antes que todavía influyen en lo que suena.
pub fn memory(effects: &[SoundEffect]) -> f64 {
    let of = |e: &SoundEffect| match *e {
        SoundEffect::Reverb { decay, pre_delay, .. } => 2.0 * decay + pre_delay,
        SoundEffect::Compressor { attack, release, .. } => 12.0 * attack.max(release),
        SoundEffect::Limiter { release, .. } => 12.0 * release,
        SoundEffect::Highpass { frequency, q } | SoundEffect::Lowpass { frequency, q } | SoundEffect::Peak { frequency, q, .. } | SoundEffect::Lowshelf { frequency, q, .. } | SoundEffect::Highshelf { frequency, q, .. } => 12.0 * q.max(1.0) / frequency,
    };
    1.0 + effects.iter().map(of).sum::<f64>()
}

/// Medidor de sonoridad: LUFS de todo lo que se le da, sin contar los silencios (BS.1770-4), y su pico real.
pub struct Meter {
    head: Biquad,
    low: Biquad,
    peak: Peak,
    top: f64,
    /// Muestras de cada 100 ms, y la energía de los que ya están enteros.
    step: usize,
    sum: f64,
    n: usize,
    steps: Vec<f64>,
}

impl Meter {
    pub fn new(rate: f64) -> Self {
        // La norma da los coeficientes para 48 kHz; estos son los filtros de los que salen, a cualquier frecuencia.
        let k = (PI * 1681.974450955533 / rate).tan();
        let (vh, q) = (10f64.powf(3.999843853973347 / 20.0), 0.7071752369554196);
        let vb = vh.powf(0.4996667741545416);
        let head = Biquad::new([vh + vb * k / q + k * k, 2.0 * (k * k - vh), vh - vb * k / q + k * k], [1.0 + k / q + k * k, 2.0 * (k * k - 1.0), 1.0 - k / q + k * k]);
        let (k, q) = ((PI * 38.13547087602444 / rate).tan(), 0.5003270373238773);
        let a = [1.0 + k / q + k * k, 2.0 * (k * k - 1.0), 1.0 - k / q + k * k];
        let low = Biquad { b: [1.0, -2.0, 1.0], a: [a[1] / a[0], a[2] / a[0]], s: Default::default() };
        Self { head, low, peak: Peak::new(), top: 0.0, step: (rate / 10.0).round() as usize, sum: 0.0, n: 0, steps: vec![] }
    }

    pub fn add(&mut self, sound: &[Stereo]) {
        for v in sound {
            let x = v.map(f64::from);
            self.top = self.top.max(self.peak.run(x));
            let y = self.low.run(self.head.run(x));
            self.sum += y[0] * y[0] + y[1] * y[1];
            self.n += 1;
            if self.n == self.step {
                self.steps.push(self.sum / self.step as f64);
                (self.sum, self.n) = (0.0, 0);
            }
        }
    }

    /// LUFS; None si no suena nada, o menos de 0,4 s.
    pub fn loudness(&self) -> Option<f64> {
        let lufs = |power: f64| -0.691 + 10.0 * power.log10();
        let blocks: Vec<f64> = self.steps.windows(4).map(|w| w.iter().sum::<f64>() / 4.0).filter(|p| *p > 0.0 && lufs(*p) > -70.0).collect();
        let mean = |b: &[f64]| b.iter().sum::<f64>() / b.len() as f64;
        if blocks.is_empty() {
            return None;
        }
        let gate = lufs(mean(&blocks)) - 10.0;
        let loud: Vec<f64> = blocks.into_iter().filter(|p| lufs(*p) > gate).collect();
        Some(lufs(mean(&loud)))
    }

    /// dBTP.
    pub fn peak(&self) -> f64 {
        db(self.top.max(1e-9))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const RATE: f64 = 48000.0;

    fn effects(json: serde_json::Value) -> Vec<SoundEffect> {
        serde_json::from_value(json).unwrap()
    }

    fn tone(hz: f64, level: f64, seconds: f64) -> Vec<Stereo> {
        (0..(seconds * RATE) as usize).map(|i| [(level * (TAU * hz * i as f64 / RATE).sin()) as f32; 2]).collect()
    }

    /// Ruido blanco siempre igual, de media cuadrática `level`, distinto en cada canal.
    fn hiss(level: f64, seconds: f64) -> Vec<Stereo> {
        let mut state = 0x2545F4914F6CDD1Du64;
        let mut next = || {
            state ^= state << 13;
            state ^= state >> 7;
            state ^= state << 17;
            ((state >> 11) as f64 / (1u64 << 53) as f64 * 2.0 - 1.0) * level * 3f64.sqrt()
        };
        (0..(seconds * RATE) as usize).map(|_| [next() as f32, next() as f32]).collect()
    }

    /// Media cuadrática en dB de los segundos [a, b).
    fn level(s: &[Stereo], a: f64, b: f64) -> f64 {
        let s = &s[(a * RATE) as usize..(b * RATE) as usize];
        db((s.iter().map(|v| (v[0] as f64).powi(2) + (v[1] as f64).powi(2)).sum::<f64>() / (2 * s.len()) as f64).sqrt())
    }

    /// Pasa un sonido por unos efectos, sin su retraso.
    fn run(mut chain: Chain, sound: &[Stereo]) -> Vec<Stereo> {
        let late = chain.latency();
        let mut out = sound.to_vec();
        out.extend(vec![[0.0; 2]; late]);
        chain.run(&mut out);
        out.split_off(late)
    }

    fn with(json: serde_json::Value, sound: &[Stereo]) -> Vec<Stereo> {
        run(Chain::new(None, 0.0, &effects(json), RATE), sound)
    }

    fn near(got: f64, want: f64, off: f64, what: &str) {
        assert!((got - want).abs() <= off, "{what}: {got:.3}, se esperaba {want}");
    }

    #[test]
    fn cada_filtro_sube_y_baja_lo_que_dice() {
        let gain = |json: serde_json::Value, hz| level(&with(json, &tone(hz, 0.1, 1.0)), 0.5, 1.0) - level(&tone(hz, 0.1, 1.0), 0.5, 1.0);
        let q = std::f64::consts::FRAC_1_SQRT_2;
        for (json, at) in [
            (serde_json::json!([{ "type": "highpass", "frequency": 200, "q": q }]), [(200.0, -3.01), (50.0, -24.1), (2000.0, 0.0)]),
            (serde_json::json!([{ "type": "lowpass", "frequency": 2000, "q": q }]), [(2000.0, -3.01), (100.0, 0.0), (8000.0, -25.7)]),
            (serde_json::json!([{ "type": "peak", "frequency": 1000, "gain": 6, "q": 2 }]), [(1000.0, 6.0), (100.0, 0.0), (10000.0, 0.0)]),
            (serde_json::json!([{ "type": "lowshelf", "frequency": 200, "gain": -9, "q": q }]), [(20.0, -9.0), (200.0, -4.5), (5000.0, 0.0)]),
            (serde_json::json!([{ "type": "highshelf", "frequency": 4000, "gain": 5, "q": q }]), [(100.0, 0.0), (4000.0, 2.5), (20000.0, 5.0)]),
        ] {
            for (hz, want) in at {
                near(gain(json.clone(), hz), want, 0.3, &format!("{json} a {hz} Hz"));
            }
        }
    }

    #[test]
    fn el_compresor_baja_lo_que_pasa_del_umbral_segun_su_proporcion() {
        let json = |makeup| serde_json::json!([{ "type": "compressor", "threshold": -20, "ratio": 4, "attack": 0.001, "release": 0.5, "knee": 6, "makeup": makeup }]);
        let gain = |peak: f64, makeup| level(&with(json(makeup), &tone(1000.0, from_db(peak), 2.0)), 1.0, 2.0) - (peak - 3.01);
        near(gain(-40.0, 0), 0.0, 0.01, "por debajo del umbral no toca nada");
        near(gain(-8.0, 0), -9.0, 0.4, "12 dB por encima deja 3");
        near(gain(-20.0, 0), -0.56, 0.2, "en el umbral, media rodilla");
        near(gain(-8.0, 5), -4.0, 0.4, "y sube lo que se le pida");
        // Tarda en soltar: justo después de algo fuerte, lo flojo sigue bajo.
        let mut both = tone(1000.0, 0.5, 1.0);
        both.extend(tone(1000.0, 0.01, 2.0));
        let out = with(json(0), &both);
        assert!(level(&out, 1.0, 1.1) < level(&out, 2.8, 3.0) - 6.0);
    }

    #[test]
    fn el_limitador_no_deja_pasar_ningun_pico_ni_entre_muestras() {
        let mut loud = hiss(0.5, 1.0);
        // Un tono a un cuarto de la frecuencia de muestreo, a media muestra: su pico real es 3 dB mayor que sus muestras.
        loud.extend((0..48000).map(|i| [((TAU * i as f64 / 4.0 + PI / 4.0).sin() * 0.95) as f32; 2]));
        let mut meter = Meter::new(RATE);
        meter.add(&loud);
        assert!(meter.peak() > 1.0);
        let out = with(serde_json::json!([{ "type": "limiter", "ceiling": -1, "release": 0.05 }]), &loud);
        let mut meter = Meter::new(RATE);
        meter.add(&out);
        near(meter.peak(), -1.0, 0.1, "pico real");
        near(level(&out, 1.5, 2.0), -1.0 - 3.01, 0.1, "un tono constante se queda en el techo");
        let soft = tone(440.0, 0.5, 0.5);
        let same = with(serde_json::json!([{ "type": "limiter", "ceiling": -1, "release": 0.05 }]), &soft);
        assert!(same.iter().zip(&soft).all(|(a, b)| (a[0] - b[0]).abs() < 1e-6), "lo que cabe sale igual, y en su sitio");
    }

    #[test]
    fn la_reverberacion_se_apaga_en_su_tiempo_y_suena_igual_de_fuerte() {
        for decay in [0.6, 1.5, 4.0] {
            let json = serde_json::json!([{ "type": "reverb", "decay": decay, "mix": 1, "damping": 0, "preDelay": 0.02 }]);
            let mut burst = hiss(0.1, 1.0);
            burst.extend(vec![[0.0; 2]; (decay * RATE) as usize + 4800]);
            let out = with(json.clone(), &burst);
            let (a, b) = (level(&out, 1.1, 1.15), level(&out, 1.1 + decay / 2.0, 1.15 + decay / 2.0));
            near(a - b, 30.0, 3.0, &format!("lo que baja en la mitad de {decay} s"));
            let long = with(json, &hiss(0.1, 6.0));
            near(level(&long, 5.0, 6.0), -20.0, 1.5, &format!("con {decay} s suena como lo seco"));
        }
        // Lo que resuena más allá de `tail` no se oye.
        let e = effects(serde_json::json!([{ "type": "reverb", "decay": 1, "mix": 0.3, "damping": 0.5, "preDelay": 0.02 }]));
        near(tail(&e), 1.02, 1e-9, "cola");
    }

    #[test]
    fn la_limpieza_baja_el_ruido_y_respeta_lo_que_suena() {
        // Un segundo sí y otro no de una nota sobre un ruido constante.
        let noise = hiss(0.01, 8.0);
        let note = tone(700.0, 0.3, 8.0);
        let on = |i: usize| (i / 48000) % 2 == 1;
        let dirty: Vec<Stereo> = noise.iter().zip(&note).enumerate().map(|(i, (n, t))| if on(i) { [n[0] + t[0], n[1] + t[1]] } else { *n }).collect();
        let mut found = Noise::new();
        found.add(&dirty);
        let profile = found.profile();
        // El de un ruido blanco: la ventana, que al cuadrado suma FRAME / 2, por la varianza de los dos canales.
        let want = 10.0 * (2.0 * 0.01f64.powi(2) * FRAME as f64 / 2.0).log10();
        let mean = 10.0 * (profile.iter().sum::<f64>() / profile.len() as f64).log10();
        near(mean, want, 1.0, "ruido encontrado");
        let clean = run(Chain::new(Some((profile, 12.0)), 0.0, &[], RATE), &dirty);
        near(level(&clean, 2.2, 2.8) - level(&dirty, 2.2, 2.8), -12.0, 1.0, "en las pausas");
        near(level(&clean, 3.2, 3.8), level(&note, 3.2, 3.8), 0.1, "la nota");
        // Sin ruido (una voz sintética) no cambia nada.
        let mut none = Noise::new();
        none.add(&vec![[0.0; 2]; 48000]);
        let same = run(Chain::new(Some((none.profile(), 12.0)), 0.0, &[], RATE), &dirty);
        assert!(same.iter().zip(&dirty).skip(FRAME).take(300_000).all(|(a, b)| (a[0] - b[0]).abs() < 1e-5 && (a[1] - b[1]).abs() < 1e-5));
    }

    #[test]
    fn la_sonoridad_es_la_de_las_senales_de_la_norma() {
        // EBU Tech 3341: un tono de 1 kHz a -23 dBFS en los dos canales son -23 LUFS, y los silencios largos no cuentan.
        let of = |parts: &[(f64, f64)]| {
            let mut m = Meter::new(RATE);
            parts.iter().for_each(|&(dbfs, seconds)| m.add(&tone(1000.0, from_db(dbfs), seconds)));
            m.loudness()
        };
        near(of(&[(-23.0, 20.0)]).unwrap(), -23.0, 0.1, "caso 1");
        near(of(&[(-33.0, 20.0)]).unwrap(), -33.0, 0.1, "caso 2");
        near(of(&[(-36.0, 10.0), (-23.0, 60.0), (-36.0, 10.0)]).unwrap(), -23.0, 0.1, "caso 3");
        near(of(&[(-72.0, 10.0), (-36.0, 10.0), (-23.0, 60.0), (-36.0, 10.0), (-72.0, 10.0)]).unwrap(), -23.0, 0.1, "caso 4");
        assert_eq!(of(&[(-90.0, 5.0)]), None);
        assert_eq!(of(&[(-23.0, 0.2)]), None);
    }

    /// El mismo sonido y los mismos números que en browser/player/dsp.test.mjs: si cambia uno, tiene que cambiar el otro.
    #[test]
    fn el_reproductor_web_hace_las_mismas_cuentas() {
        let mut seed = 1u32;
        let mut noise = || {
            seed = seed.wrapping_mul(1664525).wrapping_add(1013904223);
            seed as f64 / 4294967296.0 - 0.5
        };
        let sound: Vec<Stereo> = (0..96000)
            .map(|i| {
                let t = i as f64 / RATE;
                let on = if (t * 2.0) as i64 % 2 == 0 { 0.5 } else { 0.0 };
                [(on * (TAU * 220.0 * t).sin() + 0.02 * noise()) as f32, (on * (TAU * 331.0 * t).sin() + 0.02 * noise()) as f32]
            })
            .collect();
        let mut meter = Meter::new(RATE);
        meter.add(&sound);
        let mut noise = Noise::new();
        noise.add(&sound);
        let profile = noise.profile();
        let e = effects(serde_json::json!([
            { "type": "highpass", "frequency": 80, "q": 0.707 }, { "type": "lowshelf", "frequency": 200, "gain": -3, "q": 0.707 }, { "type": "highshelf", "frequency": 6000, "gain": 4, "q": 0.707 },
            { "type": "peak", "frequency": 1000, "gain": 5, "q": 1 }, { "type": "lowpass", "frequency": 12000, "q": 0.707 }, { "type": "compressor", "threshold": -24, "ratio": 3, "attack": 0.005, "release": 0.15, "knee": 6, "makeup": 14 },
            { "type": "reverb", "decay": 1.5, "mix": 0.25, "damping": 0.5, "preDelay": 0.02 }, { "type": "limiter", "ceiling": -3, "release": 0.1 }]));
        let mut out = sound;
        Chain::new(Some((profile.clone(), 12.0)), 4.0, &e, RATE).run(&mut out);
        near(meter.loudness().unwrap(), -8.690281, 1e-6, "sonoridad");
        for (k, want) in [(10, 30.6217492), (100, 0.0863561264), (1000, 0.0636546296)] {
            near(profile[k] / want, 1.0, 1e-6, "ruido");
        }
        for (i, want) in [(10000, [0.158_099_65, 0.366_355_96]), (40000, [0.054_634_71, 0.052_362_286]), (70000, [0.136_844_32, -0.124_711_14]), (95000, [0.025_659_557, 0.012_427_081])] {
            near(out[i][0] as f64, want[0], 2e-6, "izquierdo");
            near(out[i][1] as f64, want[1], 2e-6, "derecho");
        }
    }
}
