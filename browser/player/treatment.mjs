// Lo que el reproductor le hace a un sonido entre leerlo y mezclarlo: pasarlo por sus efectos (`denoise`, `loudness` y `effects` de un tramo
// del motor) y bajarlo mientras suenan otros (`duck`). En el motor, native/src/audio.rs. Aquí no se sabe qué viene después de los
// fotogramas ya preparados: lo que tiene que bajar antes de que empiece otro sonido empieza a bajar cuando se le ve venir.
import { tail } from "../../sdk/sound.mjs";
import { twoOf } from "./dsp.mjs";

/** Cada cuántos segundos se mira si suena algo que haga bajar a los demás. */
const STEP = 0.01;

/** El sonido que pasa por una cadena de efectos, un trozo detrás de otro: lo que resuena sigue aunque el tramo acabe o empiece otra vuelta. */
export class Line {
  /** `put(canales, muestra)` pone lo que sale en su sitio; `rate`: muestras por segundo. */
  constructor(clip, { rate, put }) {
    Object.assign(this, { clip, rate, put, tail: tail(clip), chain: null, first: null, next: null, finished: false, powers: new Map() });
  }

  /** Entra un trozo que se oye en la muestra `at` de la salida. */
  feed(at, channels) {
    if (this.next == null) this.first = this.next = at;
    if (at > this.next) this.#run([0, 1].map(() => new Float32Array(at - this.next)));
    const late = this.next - at;
    // Una copia: la cadena escribe encima.
    if (late < channels[0].length) this.#run(twoOf(channels).map((c) => c.slice(late)));
  }

  #run(channels) {
    const at = this.next - this.chain.latency;
    this.next += channels[0].length;
    this.chain.run(channels);
    this.#weigh(channels, at);
    const early = Math.max(0, this.first - at);
    if (early < channels[0].length) this.put(channels.map((c) => c.subarray(early)), at + early);
  }

  /** Apunta la potencia de lo que ha salido, cada STEP segundos. */
  #weigh([l, r], at) {
    const { powers, rate } = this;
    const size = Math.round(rate * STEP);
    for (let i = 0; i < l.length; ) {
      const k = Math.floor((at + i) / size);
      const end = Math.min(l.length, (k + 1) * size - at);
      let sum = 0;
      for (; i < end; i++) sum += l[i] * l[i] + r[i] * r[i];
      powers.set(k, (powers.get(k) ?? 0) + sum / (2 * size));
      this.weighed = at + i; // hasta aquí
      powers.delete(k - 300);
    }
  }

  /** Lo fuerte que suena en el instante `t`, con sus efectos, o null si aún no se sabe. */
  power(t) {
    const k = Math.round(t / STEP);
    return this.weighed >= Math.round((k + 1) * STEP * this.rate) ? (this.powers.get(k) ?? 0) : null;
  }

  /** No entra nada más a partir de la muestra `at`: sale lo que quedaba dentro y lo que resuena. */
  finish(at) {
    this.finished = true;
    if (this.next == null) return; // no ha llegado a sonar
    const left = Math.max(0, at - this.next) + this.chain.latency + Math.ceil(this.tail * this.rate);
    if (left) this.#run([0, 1].map(() => new Float32Array(left)));
  }
}

/** Potencia media de cada STEP segundos de un archivo. */
export function levelsOf(channels, rate) {
  const size = Math.round(rate * STEP);
  const two = twoOf(channels);
  return Float32Array.from({ length: Math.ceil(two[0].length / size) }, (_, k) => {
    let sum = 0;
    for (const c of two[0] === two[1] ? [two[0]] : two) for (let i = k * size; i < Math.min(c.length, (k + 1) * size); i++) sum += c[i] * c[i];
    return sum / (size * (two[0] === two[1] ? 1 : 2));
  });
}

/** Potencia en el segundo `at` de un archivo, con sus niveles ya sabidos. */
export const levelAt = (levels, at) => levels?.[Math.floor(at / STEP)] ?? 0;

/** Cuánto baja un sonido mientras suenan otros, según `duck`: la ganancia de `param` (un AudioParam), siempre algo por delante. */
export class Ducker {
  constructor(duck, param) {
    Object.assign(this, { duck, param, next: null, coming: [], since: Infinity, cut: null, value: 1, set: 0 });
  }

  /** Lo que suena de los demás entre los instantes `from` y `to`: `power(t)` es su potencia, que se mira al decidir. `now`: el instante que se oye ya; `sure`: hasta dónde se sabe del todo. */
  frame(from, to, power, { now, sure = to }) {
    const { threshold, attack, hold, release, amount } = this.duck;
    // Si se ha quedado atrás (nada que lo necesitara), sigue desde aquí.
    if (this.next == null || this.next < from - STEP) this.next = Math.ceil(from / STEP - 1e-6);
    for (; this.next * STEP < to - 1e-9; this.next++) this.coming.push([this.next * STEP, power]);
    const sounds = ([t, power]) => 10 * Math.log10(Math.max(power(t), 1e-20)) > threshold;
    // Se decide cuando ya se sabe qué habrá `attack` segundos después, o cuando no queda más remedio.
    while (this.coming.length && (this.coming[0][0] + attack <= sure || this.coming[0][0] < now + 0.05)) {
      const [t] = this.coming[0];
      const ahead = this.coming.find(sounds);
      const back = 1 - Math.min(1, Math.max(0, (this.since - hold) / Math.max(release, 1e-3)));
      const want = Math.max(back, ahead ? 1 - Math.min(1, (ahead[0] - t) / Math.max(attack, 1e-3)) : 0);
      // Si no se le ha visto venir, baja igual de despacio, pero más tarde.
      const cut = this.cut == null ? want : Math.min(want, this.cut + STEP / Math.max(attack, 1e-3));
      this.#say(10 ** ((-amount * cut) / 20), t);
      this.cut = cut;
      this.since = ahead === this.coming[0] ? 0 : this.since + STEP;
      this.coming.shift();
    }
  }

  #say(value, t) {
    if (Math.abs(value - this.value) < 1e-5) return;
    if (this.cut == null) this.param.setValueAtTime(value, 0); // al empezar a mitad de algo, ya está abajo
    else {
      if (this.set < t - STEP * 1.5) this.param.setValueAtTime(this.value, t - STEP);
      this.param.linearRampToValueAtTime(value, t);
    }
    Object.assign(this, { value, set: t });
  }
}
