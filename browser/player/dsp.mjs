// Tratamiento del sonido en el reproductor: las mismas cuentas que native/src/dsp.rs (si cambia algo aquí, cambia allí; el test
// «igual que el motor» lo comprueba en los dos). Un sonido son dos Float32Array, izquierdo y derecho.

const db = (gain) => 20 * Math.log10(gain);
const fromDb = (v) => 10 ** (v / 20);
/** Lo que avanza por muestra una media exponencial que tarda `seconds`. */
const pace = (seconds, rate) => 1 - Math.exp(-1 / Math.max(seconds * rate, 1e-9));

/** Filtro de segundo orden, el mismo para los dos canales. */
class Biquad {
  constructor(b, a) {
    this.b = b.map((v) => v / a[0]);
    this.a = [a[1] / a[0], a[2] / a[0]];
    this.s = [[0, 0], [0, 0]];
  }

  /** Los del «Audio EQ Cookbook» de Robert Bristow-Johnson. */
  static effect({ type, frequency, gain, q }, rate) {
    const w = (2 * Math.PI * Math.min(frequency, rate * 0.49)) / rate;
    const [c, al, g] = [Math.cos(w), Math.sin(w) / (2 * q), 10 ** ((gain ?? 0) / 40)];
    if (type === "lowpass") return new Biquad([(1 - c) / 2, 1 - c, (1 - c) / 2], [1 + al, -2 * c, 1 - al]);
    if (type === "highpass") return new Biquad([(1 + c) / 2, -1 - c, (1 + c) / 2], [1 + al, -2 * c, 1 - al]);
    if (type === "peak") return new Biquad([1 + al * g, -2 * c, 1 - al * g], [1 + al / g, -2 * c, 1 - al / g]);
    // La de agudos es la de graves del revés.
    const way = type === "lowshelf" ? 1 : -1;
    const [k, up, down, r] = [way * c, g + 1, g - 1, 2 * Math.sqrt(g) * al];
    return new Biquad([g * (up - down * k + r), way * 2 * g * (down - up * k), g * (up - down * k - r)], [up + down * k + r, way * -2 * (down + up * k), up + down * k - r]);
  }

  run(channels) {
    const [[b0, b1, b2], [a1, a2]] = [this.b, this.a];
    channels.forEach((x, c) => {
      let [s0, s1] = this.s[c];
      for (let i = 0; i < x.length; i++) {
        const v = x[i];
        const y = b0 * v + s0;
        s0 = b1 * v - a1 * y + s1;
        s1 = b2 * v - a2 * y;
        x[i] = y;
      }
      this.s[c] = [s0, s1];
    });
  }
}

/** Compresor con los dos canales unidos: baja lo que pasa de `threshold`, con la rodilla repartida a los dos lados. */
class Compressor {
  constructor({ threshold, ratio, attack, release, knee, makeup }, rate) {
    Object.assign(this, { threshold, slope: 1 - 1 / ratio, knee, makeup, attack: pace(attack, rate), release: pace(release, rate), cut: 0 });
  }

  run([l, r]) {
    const { threshold, slope, knee, makeup, attack, release } = this;
    let { cut } = this;
    for (let i = 0; i < l.length; i++) {
      const over = db(Math.max(Math.abs(l[i]), Math.abs(r[i]), 1e-6)) - threshold;
      const want = 2 * over <= -knee ? 0 : 2 * over >= knee ? over * slope : ((over + knee / 2) ** 2 / (2 * knee)) * slope;
      cut += (want - cut) * (want > cut ? attack : release);
      const g = fromDb(makeup - cut);
      l[i] *= g;
      r[i] *= g;
    }
    this.cut = cut;
  }
}

/** Coeficientes con los que se calcula lo que vale el sonido entre dos muestras, en 1/4, 1/2 y 3/4 (BS.1770, picos reales). */
const TAPS = 24;
const BETWEEN = [1, 2, 3].map((quarter) => {
  const at = TAPS / 2 - 1 + quarter / 4;
  const taps = Float64Array.from({ length: TAPS }, (_, k) => {
    const d = k - at;
    return (Math.sin(Math.PI * d) / (Math.PI * d)) * (0.5 + 0.5 * Math.cos((Math.PI * d) / (TAPS / 2)));
  });
  const sum = taps.reduce((a, b) => a + b);
  return taps.map((t) => t / sum);
});

/** Limitador que ve venir los picos: baja antes de que lleguen, así que ninguno pasa de `ceiling`. */
class Limiter {
  constructor({ ceiling, release }, rate) {
    const ahead = Math.round(0.005 * rate);
    this.latency = ahead + TAPS / 2;
    Object.assign(this, { ceiling: fromDb(ceiling), release: pace(release, rate), ahead, i: 0, level: 1, sum: ahead });
    this.past = [0, 1].map(() => new Float64Array(2 * TAPS)); // las últimas, dos veces seguidas
    this.line = [0, 1].map(() => new Float64Array(this.latency));
    this.lows = []; // [muestra, ganancia] que piden las de la ventana, de menor a mayor
    this.recent = new Float64Array(ahead).fill(1);
  }

  /** El pico real entre la muestra de hace TAPS / 2 y la siguiente. */
  peak(l, r) {
    const at = this.i % TAPS;
    let top = 0;
    for (let c = 0; c < 2; c++) {
      const past = this.past[c];
      past[at] = past[at + TAPS] = c ? r : l;
      top = Math.max(top, Math.abs(past[at + TAPS / 2]));
      for (const taps of BETWEEN) {
        let sum = 0;
        for (let k = 0; k < TAPS; k++) sum += taps[k] * past[at + 1 + k];
        top = Math.max(top, Math.abs(sum));
      }
    }
    return top;
  }

  run([l, r]) {
    const { ahead, lows, recent, line, latency } = this;
    for (let i = 0; i < l.length; i++) {
      const top = this.peak(l[i], r[i]);
      const want = top > this.ceiling ? this.ceiling / top : 1;
      while (lows.length && lows.at(-1)[1] >= want) lows.pop();
      lows.push([this.i, want]);
      if (lows[0][0] + ahead + 1 < this.i) lows.shift();
      const low = lows[0][1];
      this.level = low < this.level ? low : this.level + (low - this.level) * this.release;
      const [n, k] = [this.i % ahead, this.i % latency];
      this.sum += this.level - recent[n];
      recent[n] = this.level;
      const g = this.sum / ahead;
      const [a, b] = [line[0][k], line[1][k]];
      [line[0][k], line[1][k]] = [l[i], r[i]];
      [l[i], r[i]] = [a * g, b * g];
      this.i++;
    }
  }
}

/** Muestras a 48 kHz de cada línea de la reverberación. */
const LINES = [1433, 1601, 1867, 2053, 2251, 2399, 2617, 2797];
const SPREAD = [[142, 379], [107, 277]];
const ring = (samples) => ({ data: new Float32Array(Math.max(1, Math.round(samples))), i: 0 });

/** Reverberación: ocho ecos que se mezclan entre ellos (una matriz de Householder) y pierden 60 dB en `decay` segundos. */
class Reverb {
  constructor({ decay, mix, damping, preDelay }, rate) {
    const lines = LINES.map((n) => ring((n * rate) / 48000));
    this.keep = lines.map((l) => 10 ** ((-3 * l.data.length) / (decay * rate)));
    const kept = this.keep.reduce((s, k) => s + k * k, 0) / 8;
    Object.assign(this, { mix, level: Math.sqrt((1 - kept) / (4 * kept)), damping: damping * 0.7, lines, soft: new Float64Array(8), heard: new Float64Array(8) });
    this.wait = [0, 1].map(() => ring(preDelay * rate + 1));
    this.spread = SPREAD.map((two) => two.map((n) => ring((n * rate) / 48000)));
  }

  run(channels) {
    const { mix, level, damping, lines, keep, soft, heard } = this;
    const fed = [0, 0];
    const push = (r, v) => {
      r.data[r.i] = v;
      if (++r.i === r.data.length) r.i = 0;
    };
    for (let i = 0; i < channels[0].length; i++) {
      for (let c = 0; c < 2; c++) {
        const wait = this.wait[c];
        let v = wait.data[wait.i];
        push(wait, channels[c][i]);
        for (const r of this.spread[c]) {
          const old = r.data[r.i];
          const fresh = v - 0.6 * old;
          push(r, fresh);
          v = old + 0.6 * fresh;
        }
        fed[c] = v;
      }
      let shared = 0;
      for (let k = 0; k < 8; k++) {
        const { data, i: at } = lines[k];
        soft[k] += (data[at] - soft[k]) * (1 - damping);
        heard[k] = soft[k] * keep[k];
        shared += heard[k];
      }
      shared /= 4;
      const wet = [0, 0];
      for (let k = 0; k < 8; k++) {
        push(lines[k], fed[k % 2] + heard[k] - shared);
        wet[k % 2] += k % 4 < 2 ? heard[k] : -heard[k];
      }
      for (let c = 0; c < 2; c++) channels[c][i] = channels[c][i] * (1 - mix) + wet[c] * level * mix;
    }
  }
}

/** Ventana y paso con los que se mira el ruido. */
const FRAME = 2048;
const HOP = FRAME / 4;
const BINS = FRAME / 2 + 1;
const TURNS = Array.from({ length: FRAME / 2 }, (_, k) => [Math.cos((-2 * Math.PI * k) / FRAME), Math.sin((-2 * Math.PI * k) / FRAME)]);
const [COS, SIN] = [0, 1].map((c) => Float64Array.from(TURNS, (t) => t[c]));
const ORDER = Uint16Array.from({ length: FRAME }, (_, k) => {
  let [out, bits] = [0, Math.log2(FRAME)];
  while (bits--) [out, k] = [(out << 1) | (k & 1), k >> 1];
  return out;
});
const WINDOW = Float64Array.from({ length: FRAME }, (_, k) => Math.sqrt(0.5 - 0.5 * Math.cos((2 * Math.PI * k) / FRAME)));

/** Transformada rápida de Fourier de FRAME muestras. */
function fft(re, im) {
  for (let k = 0; k < FRAME; k++) {
    const j = ORDER[k];
    if (k < j) [re[k], re[j], im[k], im[j]] = [re[j], re[k], im[j], im[k]];
  }
  for (let half = 1; half < FRAME; half *= 2) {
    const step = FRAME / (2 * half);
    for (let start = 0; start < FRAME; start += 2 * half) {
      for (let k = 0; k < half; k++) {
        const [c, s, a, b] = [COS[k * step], SIN[k * step], start + k, start + k + half];
        const x = re[b] * c - im[b] * s;
        const y = re[b] * s + im[b] * c;
        re[b] = re[a] - x;
        im[b] = im[a] - y;
        re[a] += x;
        im[a] += y;
      }
    }
  }
}

/** El sonido en trozos solapados, ya en frecuencias: el canal izquierdo en la parte real y el derecho en la otra. */
class Spectrum {
  constructor() {
    Object.assign(this, { past: [0, 1].map(() => new Float64Array(FRAME)), re: new Float64Array(FRAME), im: new Float64Array(FRAME), power: new Float64Array(BINS), i: 0 });
  }

  /** Guarda una muestra; cada HOP da true y deja en `re`, `im` y `power` las últimas FRAME. */
  push(l, r) {
    const { past, re, im, power } = this;
    past[0][this.i % FRAME] = l;
    past[1][this.i % FRAME] = r;
    this.i++;
    if (this.i % HOP) return false;
    for (let k = 0; k < FRAME; k++) {
      const at = (this.i + k) % FRAME;
      re[k] = past[0][at] * WINDOW[k];
      im[k] = past[1][at] * WINDOW[k];
    }
    fft(re, im);
    for (let k = 0; k < BINS; k++) {
      const j = (FRAME - k) % FRAME;
      power[k] = (re[k] * re[k] + im[k] * im[k] + re[j] * re[j] + im[j] * im[j]) / 2;
    }
    return true;
  }
}

/** Baja en cada frecuencia, como mucho `amount` dB, lo que no sobresale del ruido de fondo (Wiener, con la estimación de Ephraim y Malah). */
class Denoise {
  latency = FRAME;

  constructor(noise, amount) {
    Object.assign(this, { spectrum: new Spectrum(), noise, floor: fromDb(-amount), before: new Float64Array(BINS), out: [0, 1].map(() => new Float64Array(FRAME)), i: 0 });
  }

  run([l, r]) {
    const { spectrum, noise, floor, before, out } = this;
    const { re, im, power } = spectrum;
    for (let i = 0; i < l.length; i++) {
      const at = this.i % FRAME;
      const [a, b] = [out[0][at], out[1][at]];
      out[0][at] = out[1][at] = 0;
      this.i++;
      if (spectrum.push(l[i], r[i])) {
        for (let k = 0; k < BINS; k++) {
          if (!(noise[k] > 0)) continue;
          const above = power[k] / noise[k];
          const signal = 0.97 * before[k] + 0.03 * Math.max(0, above - 1);
          const wiener = signal / (1 + signal);
          before[k] = wiener * wiener * above;
          const g = Math.max(wiener, floor);
          re[k] *= g;
          im[k] *= g;
          if (k > 0 && k < FRAME / 2) {
            re[FRAME - k] *= g;
            im[FRAME - k] *= g;
          }
        }
        // La inversa es la directa con las partes real e imaginaria cambiadas. Las ventanas solapadas suman 2.
        fft(im, re);
        for (let k = 0; k < FRAME; k++) {
          const [n, w] = [(this.i + k) % FRAME, WINDOW[k] / (2 * FRAME)];
          out[0][n] += re[k] * w;
          out[1][n] += im[k] * w;
        }
      }
      l[i] = a;
      r[i] = b;
    }
  }
}

const STAGES = { compressor: Compressor, limiter: Limiter, reverb: Reverb };

/** Lo que se le hace a un sonido, en orden: limpiarlo de ruido (`noise`, de noiseOf(), y los dB que se baja), `gain` dB y sus efectos. */
export class Chain {
  constructor({ noise, denoise, gain = 0, effects = [], rate }) {
    this.stages = effects.map((e) => (STAGES[e.type] ? new STAGES[e.type](e, rate) : Biquad.effect(e, rate)));
    const g = fromDb(gain);
    if (gain !== 0) this.stages.unshift({ run: (channels) => channels.forEach((x) => x.forEach((v, i) => (x[i] = v * g))) });
    if (noise) this.stages.unshift(new Denoise(noise, denoise));
    /** Muestras que sale más tarde de lo que entra. */
    this.latency = this.stages.reduce((sum, s) => sum + (s.latency ?? 0), 0);
  }

  /** Pasa un trozo, [izquierdo, derecho], y lo deja ahí mismo. */
  run(channels) {
    for (const s of this.stages) s.run(channels);
  }
}

/** Un sonido en dos canales, como el motor: el mono va entero a los dos, y el envolvente se suma. */
export function twoOf(channels) {
  if (channels.length === 1) return [channels[0], channels[0]];
  if (channels.length < 6) return channels.slice(0, 2);
  const [l, r, center, , left, right] = channels; // los graves (el cuarto) no se suman, como en un navegador
  const mix = (front, back) => front.map((v, i) => v + Math.SQRT1_2 * (center[i] + back[i]));
  return [mix(l, left), mix(r, right)];
}

/** Recorre un sonido a trozos de un segundo, cediendo el hilo entre ellos. */
async function bySeconds([l, r], rate, pause, each) {
  for (let i = 0; i < l.length; i += rate) {
    each(l.subarray(i, i + rate), r.subarray(i, i + rate));
    await pause();
  }
}
const yielding = () => new Promise((resolve) => setTimeout(resolve));

/** LUFS de un sonido entero sin contar los silencios (BS.1770-4); null si no suena nada, o menos de 0,4 s. */
export async function loudnessOf(channels, rate, pause = yielding) {
  // La norma da los coeficientes para 48 kHz; estos son los filtros de los que salen, a cualquier frecuencia.
  let [k, q] = [Math.tan((Math.PI * 1681.974450955533) / rate), 0.7071752369554196];
  const vh = 10 ** (3.999843853973347 / 20);
  const vb = vh ** 0.4996667741545416;
  const head = new Biquad([vh + (vb * k) / q + k * k, 2 * (k * k - vh), vh - (vb * k) / q + k * k], [1 + k / q + k * k, 2 * (k * k - 1), 1 - k / q + k * k]);
  [k, q] = [Math.tan((Math.PI * 38.13547087602444) / rate), 0.5003270373238773];
  const low = new Biquad([1, -2, 1], [1 + k / q + k * k, 2 * (k * k - 1), 1 - k / q + k * k]);
  low.b = [1, -2, 1];
  const step = Math.round(rate / 10);
  const steps = [];
  let [sum, n] = [0, 0];
  await bySeconds(channels, rate, pause, (l, r) => {
    const two = [Float64Array.from(l), Float64Array.from(r)];
    head.run(two);
    low.run(two);
    for (let i = 0; i < l.length; i++) {
      sum += two[0][i] ** 2 + two[1][i] ** 2;
      if (++n === step) {
        steps.push(sum / step);
        [sum, n] = [0, 0];
      }
    }
  });
  const lufs = (power) => -0.691 + 10 * Math.log10(power);
  const mean = (list) => list.reduce((a, b) => a + b, 0) / list.length;
  const blocks = steps.slice(3).map((_, i) => mean(steps.slice(i, i + 4))).filter((p) => p > 0 && lufs(p) > -70);
  if (!blocks.length) return null;
  const gate = lufs(mean(blocks)) - 10;
  return lufs(mean(blocks.filter((p) => lufs(p) > gate)));
}

const STEPS = 200;
const LOWEST = -140;

/** El ruido de fondo de una grabación: en cada frecuencia, la potencia que queda en los momentos más callados. */
export async function noiseOf(channels, rate, pause = yielding) {
  const spectrum = new Spectrum();
  const seen = new Uint32Array(BINS * STEPS);
  const { power } = spectrum;
  let [smooth, frames] = [null, 0];
  await bySeconds(channels, rate, pause, (l, r) => {
    for (let i = 0; i < l.length; i++) {
      if (!spectrum.push(l[i], r[i])) continue;
      // El silencio digital (una voz sintética, un montaje) no dice nada del ruido.
      if (power.reduce((a, b) => a + b) < 1e-6) {
        smooth = null;
        continue;
      }
      if (smooth) for (let k = 0; k < BINS; k++) smooth[k] += (power[k] - smooth[k]) * 0.2;
      else smooth = Float64Array.from(power);
      frames++;
      for (let k = 0; k < BINS; k++) seen[k * STEPS + Math.min(STEPS - 1, Math.max(0, Math.floor(10 * Math.log10(Math.max(smooth[k], 1e-20)) - LOWEST)))]++;
    }
  });
  const want = frames * 0.1; // el momento más callado de cada diez
  return Float64Array.from({ length: BINS }, (_, k) => {
    let below = 0;
    for (let s = 0; s < STEPS; s++) {
      const n = seen[k * STEPS + s];
      // Se sube 3 dB para llegar a la media de un ruido constante.
      if (n > 0 && below + n >= want) return 10 ** ((LOWEST + s + (want - below) / n) / 10) * 2;
      below += n;
    }
    return 0;
  });
}
