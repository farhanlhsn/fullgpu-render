// Un sonido a otra velocidad, fija o que cambia, trozo a trozo y según se va sabiendo por dónde irá: lo mismo que `tape` y `stretch` en
// native/src/audio.rs. Todo se cuenta en muestras.

const GRAIN = 2048; // 43 ms a 48 kHz
const HOP = GRAIN / 2;
/** Cuánto se puede mover un trozo para que encaje con el anterior. */
const SEEK = 480;
/** Una ventana de Hann, que solapada a la mitad suma 1. */
const HANN = Float32Array.from({ length: GRAIN }, (_, k) => 0.5 - 0.5 * Math.cos((2 * Math.PI * (k + 0.5)) / GRAIN));

export class Resampler {
  /**
   * `channels`: un Float32Array por canal. `keep`: conserva el tono; si no, sube y baja con la velocidad, como el de una cinta. `scale`: lo
   * que avanza la fuente por cada muestra de la salida a velocidad 1, si no están a la misma frecuencia (solo como una cinta).
   */
  constructor(channels, { keep = true, scale = 1 } = {}) {
    Object.assign(this, { channels, keep, scale, length: channels[0].length, done: 0, points: [], before: null, tail: null });
    this.mono = !keep || channels.length === 1 ? channels[0] : channels[0].map((v, i) => v + channels[1][i]);
  }

  /** En la muestra `at` de la salida suena la `pos` de la fuente. Los puntos van en orden y entre dos se va en línea recta. */
  point(at, pos) {
    this.points.push([at, pos]);
  }

  /** Muestra de la fuente que toca en la `i` de la salida; pasado el último punto, sigue como iba. */
  pos(i) {
    const { points } = this;
    while (points.length > 2 && points[1][0] <= i) points.shift();
    const [[a, p], [b, q] = [a + 1, p + this.scale]] = points;
    return b === a ? q : p + ((q - p) * (i - a)) / (b - a);
  }

  /** Empieza (o sigue) en la muestra `i` de la salida, sin hacer las de antes: { at, channels } desde ahí hasta `until` o algo más. */
  run(until, i = this.done) {
    if (i !== this.done) this.tail = null;
    this.done = i;
    if (until <= i) return null;
    if (!this.keep) return this.#give(this.#tape(i, until), until - i);
    const blocks = Math.ceil((until - i) / HOP);
    const out = this.channels.map(() => new Float32Array(blocks * HOP));
    if (!this.tail) this.#grain(i);
    for (let b = 0; b < blocks; b++) {
      out.forEach((o, c) => o.set(this.tail[c], b * HOP));
      this.#grain(i + (b + 1) * HOP, out, b * HOP);
    }
    return this.#give(out, blocks * HOP);
  }

  #give(channels, count) {
    this.done += count;
    return { at: this.done - count, channels };
  }

  /** Un trozo con el centro en la muestra `at`: su primera mitad se suma a `out` en `into`, y la otra espera al siguiente. */
  #grain(at, out, into) {
    const want = Math.round(this.pos(at)) - HOP;
    const next = this.tail && this.before + HOP;
    const from = next == null || next === want ? want : want + this.#best(want, next);
    this.before = from;
    this.tail = this.channels.map((src, c) => {
      const get = (k) => src[from + k] ?? 0;
      if (out) for (let k = 0; k < HOP; k++) out[c][into + k] += get(k) * HANN[k];
      return Float32Array.from({ length: HOP }, (_, k) => get(HOP + k) * HANN[HOP + k]);
    });
  }

  /** Cuánto hay que moverse de `want` para parecerse más a lo que seguiría al trozo anterior, `next`. */
  #best(want, next) {
    const { mono } = this;
    const like = (d, step) => {
      let sum = 0;
      for (let k = 0; k < HOP; k += step) sum += (mono[want + d + k] ?? 0) * (mono[next + k] ?? 0);
      return sum;
    };
    const search = (lo, hi, by, step) => {
      let [found, top] = [0, -Infinity];
      for (let d = lo; d <= hi; d += by) {
        const v = like(d, step);
        if (v > top) [found, top] = [d, v];
      }
      return found;
    };
    const near = search(-SEEK, SEEK, 6, 8);
    return search(near - 5, near + 5, 1, 2);
  }

  #tape(lo, hi) {
    const out = this.channels.map(() => new Float32Array(hi - lo));
    for (let i = lo; i < hi; i++) {
      // Deprisa, cada muestra es la media de lo que recorre: así no aparecen agudos que no estaban.
      const p = this.pos(i);
      const step = this.pos(i + 1) - p;
      const n = Math.min(32, Math.max(1, Math.ceil(Math.abs(step) - 1e-6)));
      this.channels.forEach((src, c) => {
        let sum = 0;
        for (let k = 0; k < n; k++) {
          const at = p + (step * k) / n;
          const [whole, part] = [Math.floor(at + 1e-9), Math.max(0, at - Math.floor(at + 1e-9))];
          const a = src[whole] ?? 0;
          sum += a + ((src[whole + 1] ?? 0) - a) * part;
        }
        out[c][i - lo] = sum / n;
      });
    }
    return out;
  }
}

/** Un sonido entero a `rate` veces su velocidad, con su tono. Cede el hilo de vez en cuando con `pause()`: una canción tarda un rato. */
export async function stretch(channels, rate, pause = () => new Promise((r) => setTimeout(r))) {
  if (rate === 1) return channels;
  const total = Math.max(1, Math.round(channels[0].length / rate));
  const out = channels.map(() => new Float32Array(total));
  const sound = new Resampler(channels);
  sound.point(0, 0);
  sound.point(1, rate);
  while (sound.done < total) {
    const { at, channels: part } = sound.run(sound.done + 256 * HOP);
    part.forEach((data, c) => out[c].set(data.subarray(0, total - at), at));
    await pause();
  }
  return out;
}
