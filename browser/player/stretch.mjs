// Cambiar la velocidad de un sonido sin cambiar su tono (`preservePitch`), como el atempo de ffmpeg que usa el motor: WSOLA. Se
// solapan ventanas de la fuente cada `HOP` muestras y cada una se elige, cerca de donde toca, donde mejor sigue a la anterior.

const WINDOW = 2048; // 43 ms a 48 kHz
const HOP = WINDOW / 2;
const SEARCH = 512;
/** Muestras de cada cuántas se compara: basta para encontrar el periodo de una voz y es ocho veces más rápido. */
const SKIP = 8;

/** Una ventana de Hann, que solapada a la mitad suma 1. */
const HANN = Float32Array.from({ length: WINDOW }, (_, i) => 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / WINDOW));

/**
 * `channels` (Float32Array por canal) a `rate` veces su velocidad. Cede el hilo de vez en cuando con `pause()`: una canción
 * entera tarda cerca de un segundo.
 */
export async function stretch(channels, rate, pause = () => new Promise((r) => setTimeout(r))) {
  if (rate === 1) return channels;
  const length = channels[0].length;
  const total = Math.max(1, Math.round(length / rate));
  const out = channels.map(() => new Float32Array(total + WINDOW));
  const mono = channels.length === 1 ? channels[0] : channels[0].map((v, i) => v + channels[1][i]);
  const at = (i) => (i >= 0 && i < length ? mono[i] : 0);

  /** Desplazamiento respecto a `ideal` con el que la fuente se parece más a la que seguiría a la ventana anterior. */
  const best = (ideal, natural) => {
    let [found, top] = [0, -Infinity];
    for (let shift = -SEARCH; shift <= SEARCH; shift += SKIP / 2) {
      let [sum, energy] = [0, 1e-9];
      for (let i = 0; i < HOP; i += SKIP) {
        const v = at(ideal + shift + i);
        sum += v * at(natural + i);
        energy += v * v;
      }
      const score = sum / Math.sqrt(energy);
      if (score > top) [found, top] = [shift, score];
    }
    return found;
  };

  let from = 0;
  for (let k = 0; k * HOP < total; k++) {
    if (k > 0) {
      const ideal = Math.round(k * HOP * rate);
      from = ideal + best(ideal, from + HOP);
    }
    for (let c = 0; c < channels.length; c++) {
      const [src, dst] = [channels[c], out[c]];
      for (let i = 0; i < WINDOW; i++) {
        const s = from + i;
        // La primera mitad de la primera ventana no tiene con quién solaparse.
        if (s >= 0 && s < length) dst[k * HOP + i] += src[s] * (k === 0 && i < HOP ? 1 : HANN[i]);
      }
    }
    if (k % 256 === 255) await pause();
  }
  return out.map((c) => c.subarray(0, total));
}
