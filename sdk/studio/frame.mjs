// Lo que el Studio manda al motor (`--serve`, ver native/src/serve.rs): layouts de un solo fotograma cuyos ids dependen del
// contenido, así que un texto, una imagen o un vídeo que ya está en la GPU no se vuelve a preparar, y tramos del sonido.
import { createHash } from "node:crypto";
import { tail, treated } from "../sound.mjs";

const hash = (...parts) => createHash("sha1").update(JSON.stringify(parts)).digest("base64url").slice(0, 16);
const round = (v) => Math.round(v * 1e4) / 1e4;

/**
 * Id de un vídeo que en el fotograma `frame` va por `srcStartSec`: el mismo en todos sus fotogramas. De uno que cambia de velocidad
 * (`times`) no se sabe de dónde viene: es el `nth` de su archivo en ese fotograma.
 */
export const streamId = ({ file, rate, srcStartSec, times, opaque = false, raw = false, smooth = false }, { frame, fps, stamp, nth = 0 }) =>
  hash("v", file, stamp(file), ...(times ? ["ramp", nth] : [rate, round(srcStartSec - (frame * rate) / fps)]), opaque, raw, smooth);

/**
 * Layout de un fotograma, `compile(comp, { range: [frame, frame + 1] })`, listo para el motor: { json, streams, files }. `json` son los
 * campos del layout menos `streams`, que van aparte porque su tamaño puede cambiar al pedirlo. `stamp(archivo)` cambia cuando
 * cambia el archivo.
 */
export function packFrame(layout, { frame, stamp }) {
  const ids = new Map();
  const files = new Set();
  const { streams, frames, audio, scene, fonts = [], ...lists } = layout;
  // Un texto o un SVG que nombra una fuente del proyecto es otro si cambia ella: el motor lo guarda ya pintado.
  const faces = fonts.map((f) => (f.file && files.add(f.file), [f.family.toLowerCase(), hash(f, f.file ? stamp(f.file) : null)]));
  const facesOf = (spec) => {
    if (!faces.length || spec.file) return [];
    const said = JSON.stringify(spec).toLowerCase();
    return faces.filter(([family]) => said.includes(family)).map(([, own]) => own);
  };
  const named = (list) =>
    list.map(({ id, ...spec }) => {
      if (spec.raw) {
        // Los píxeles de un lienzo: cada archivo se escribe una sola vez, así que su ruta basta, y no es del proyecto.
        const own = hash("p", spec.file);
        ids.set(id, own);
        return { id: own, ...spec };
      }
      if (spec.file) files.add(spec.file);
      const own = hash(spec, spec.file ? stamp(spec.file) : null, ...facesOf(spec));
      ids.set(id, own);
      return { id: own, ...spec };
    });
  const out = { ...(fonts.length && { fonts }), scene: { ...scene, texts: named(scene.texts) } };
  // images, svgs y cualquier otra lista de cosas con id que dibujen los fotogramas.
  for (const [k, v] of Object.entries(lists)) out[k] = Array.isArray(v) ? named(v) : v;
  const own = streams.map((s, i) => {
    files.add(s.file);
    const nth = s.times ? streams.slice(0, i).filter((o) => o.times && o.file === s.file).length : 0;
    const id = streamId(s, { frame, fps: scene.fps, stamp, nth });
    ids.set(s.id, id);
    return { ...s, id };
  });
  const rename = (v) => {
    if (Array.isArray(v)) {
      if (typeof v[0] === "object") v.forEach(rename);
    } else if (v && typeof v === "object") {
      for (const k of ["id", "source", "image"]) if (ids.has(v[k])) v[k] = ids.get(v[k]);
      for (const x of Object.values(v)) if (typeof x === "object") rename(x);
    }
  };
  rename(frames);
  return { json: JSON.stringify({ ...out, audio: null, frames }).slice(1, -1), streams: own, files: [...files] };
}

/** Los tamaños a los que se decodifican los vídeos según van saliendo: `grow(plano)` lo apunta y `largest(plano)` lo da con el mayor que ha tenido. */
export function growing() {
  const sizes = new Map();
  // Por debajo de la mitad (`shrink`) se decodifica a más tamaño del que se ve: manda cuánto encoge.
  const rank = ({ w, shrink }) => (shrink ? -shrink : w);
  const own = {
    grow(s) {
      const { id, w, h, halve, shrink } = s;
      if (!sizes.has(id) || rank(s) > rank(sizes.get(id))) sizes.set(id, { w, h, halve, shrink });
      return own.largest(s);
    },
    largest: (s) => ({ ...s, ...sizes.get(s.id) }),
  };
  return own;
}

/**
 * Archivos que de un fotograma al siguiente (o al revés) no siguen a su velocidad, pero casi: un vídeo que la cambia en cada uno. De un
 * solo fotograma no se sabe, y parecería otro vídeo cada vez.
 */
export function ramps(a, b) {
  const alone = (own, other) => own.streams.filter((s) => !other.streams.some((o) => o.id === s.id));
  const before = alone(a, b);
  return alone(b, a).filter((s) => before.some((o) => o.file === s.file && Math.abs(o.srcStartSec - s.srcStartSec) < 1)).map((s) => s.file);
}

/** El fotograma con los vídeos de `files` puestos por momentos (`times`): los mismos en todos sus fotogramas, vayan a la velocidad que vayan. */
export function alongTimes(packed, { files, stamp }) {
  if (!packed.streams.some((s) => files.has(s.file))) return packed;
  const count = new Map();
  let { json } = packed;
  const streams = packed.streams.map((s) => {
    if (!files.has(s.file)) return s;
    const nth = count.get(s.file) ?? 0;
    count.set(s.file, nth + 1);
    const moved = { ...s, rate: 1, frames: 1, times: [s.srcStartSec] };
    moved.id = streamId(moved, { stamp, nth });
    json = json.replaceAll(`"${s.id}"`, `"${moved.id}"`);
    return moved;
  });
  return { ...packed, json, streams };
}

const LEAD = 0.5;

/** Tramos de `audio` que suenan entre los segundos `from` y `to`, para mezclar solo ese trozo; null si no suena nada. */
export function soundWindow(audio, from, to) {
  const all = audio?.clips ?? [];
  if (!all.some((c) => c.fromSec < to && c.fromSec + c.durationSec + tail(c) > from)) return null;
  // Lo que baja a los demás cuenta desde un poco antes, y hasta un poco después de lo que se oye.
  const far = (seconds) => Math.max(0, ...all.map((c) => (c.duck ? seconds(c.duck) + 0.02 : 0)));
  [from, to] = [from - far((d) => d.hold + d.release), to + far((d) => d.attack)];
  const clips = all.flatMap((c) => {
    // Los efectos dependen de lo que ha sonado antes: el motor necesita el tramo entero, y ya decodifica solo lo que hace falta.
    if (treated(c)) return [c];
    const end = Math.min(c.fromSec + c.durationSec, to);
    if (c.fromSec >= to || end <= from) return [];
    // El motor decodifica desde el principio del tramo: se le acerca. Con otra velocidad, fija o no, no se puede sin que se note la unión.
    const skip = (c.rate ?? 1) === 1 && !c.times ? Math.max(0, from - LEAD - c.fromSec) : 0;
    const start = c.fromSec + skip;
    const out = { ...c, fromSec: start, srcStartSec: c.srcStartSec + skip, durationSec: end - start };
    if (skip && Array.isArray(c.volume)) out.volume = c.volume.map(([t, v]) => [t - skip, v]);
    return [out];
  });
  return { ...audio, clips };
}
