// Lo que se le hace a un sonido antes de mezclarlo: `denoise`, `loudness`, `audioEffects` y `duck`, de audio(), video() y sus
// componentes de React. Aquí se revisan y se completan; las cuentas son del motor (native/src/dsp.rs) y del reproductor web (dsp.mjs).

const list = (items) => (items.length > 1 ? `${items.slice(0, -1).join(", ")} and ${items.at(-1)}` : items[0]);

// De cada valor: [mínimo, máximo, por defecto]. Sin el último hay que decirlo.
const HZ = [10, 24000];
const DB = [-60, 60];
const Q = [0.1, 40, 0.707];
const EFFECTS = {
  highpass: { frequency: HZ, q: Q },
  lowpass: { frequency: HZ, q: Q },
  lowshelf: { frequency: HZ, gain: DB, q: Q },
  highshelf: { frequency: HZ, gain: DB, q: Q },
  peak: { frequency: HZ, gain: DB, q: [0.1, 40, 1] },
  compressor: { threshold: [-100, 0, -24], ratio: [1, 100, 3], attack: [0, 10, 0.005], release: [0, 10, 0.15], knee: [0, 60, 6], makeup: [-60, 60, 0] },
  limiter: { ceiling: [-60, 0, -1], release: [0, 10, 0.1] },
  reverb: { decay: [0.05, 30, 1.5], mix: [0, 1, 0.25], damping: [0, 1, 0.5], preDelay: [0, 1, 0.02] },
};
const DUCK = { amount: [0, 100, 12], threshold: [-100, 0, -40], attack: [0, 60, 0.2], hold: [0, 60, 0.4], release: [0, 60, 0.6] };

function within(value, [min, max], what, also = "") {
  if (typeof value !== "number" || !(value >= min && value <= max)) throw new Error(`${what} must be ${also}a number from ${min} to ${max} (got ${typeof value === "string" ? `"${value}"` : value})`);
  return value;
}

/** Los valores de `given` con los que faltan. `name`: cómo se llama en los errores. */
function filled(given, known, name, src) {
  const extra = Object.keys(given).find((k) => !(k in known));
  if (extra) throw new Error(`${name} of ${src} has no "${extra}" (it has: ${list(Object.keys(known))})`);
  return Object.fromEntries(
    Object.entries(known).map(([k, range]) => {
      const value = given[k] ?? range[2];
      if (value == null) throw new Error(`${name} of ${src} needs ${k}`);
      return [k, within(value, range, `${k} in the ${name} of ${src}`)];
    }),
  );
}

function effect(e, src) {
  const { type, ...given } = e;
  if (!Object.hasOwn(EFFECTS, type)) throw new Error(`audioEffects of ${src}: ${JSON.stringify(type)} is not an effect (there are: ${list(Object.keys(EFFECTS))})`);
  return { type, ...filled(given, EFFECTS[type], type, src) };
}

function duckOf(duck, src) {
  if (duck !== true && (typeof duck !== "object" || Array.isArray(duck))) throw new Error(`duck of ${src} must be true or an object like { amount: 12 } (got ${JSON.stringify(duck)})`);
  const { under, ...given } = duck === true ? {} : duck;
  return { ...filled(given, DUCK, "duck", src), ...(under != null && { under: [under].flat().map(String) }) };
}

/** Lo que recibe el motor en cada tramo de este sonido: { denoise, loudness, effects, duck }, solo lo que tenga. */
export function soundOptions({ src, denoise, loudness, audioEffects, duck }) {
  const out = {};
  if (denoise != null && denoise !== false) out.denoise = denoise === true ? 12 : within(denoise, [0, 40], `denoise of ${src}`, "true or ");
  if (loudness != null) out.loudness = within(loudness, [-70, 0], `loudness of ${src}`);
  if (audioEffects != null && !Array.isArray(audioEffects)) throw new Error(`audioEffects of ${src} must be a list, like [{ type: "highpass", frequency: 80 }]`);
  const effects = (audioEffects ?? []).filter(Boolean).map((e) => effect(e, src));
  if (effects.length) out.effects = effects;
  if (duck) out.duck = duckOf(duck, src);
  return out;
}

/** Las props de un sonido que lee soundOptions(). */
export function soundProps({ denoise, loudness, audioEffects, duck }) {
  return Object.fromEntries(Object.entries({ denoise, loudness, audioEffects, duck }).filter(([, v]) => v != null));
}

/** ¿Pasa un tramo del motor por algún efecto, o va tal cual? */
export const treated = (clip) => clip.denoise != null || clip.loudness != null || !!clip.effects;

/** Segundos que se sigue oyendo un tramo del motor después de acabar. */
export const tail = (clip) => (clip.effects ?? []).reduce((s, e) => (e.type === "reverb" ? s + e.decay + e.preDelay : s), 0);
