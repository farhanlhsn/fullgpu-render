// Lo que se pega a algo que se mueve en un vídeo (`tracked()` y `<Tracked>`): de lo que ha seguido el motor (native/src/track.rs) a lo que se
// guarda, y de ahí a dónde está cada cosa en lo que se ve. Vale también en un navegador.
import { fitted } from "./paint.mjs";
import { momentAt, paceOf } from "./steady.mjs";

/** Segundos en los que se reparte lo que tiembla la caja de una cara, que la red encuentra cada vez un poco distinta. */
const CALM = 0.07;

const rounded = (digits) => (v) => Math.round(v * 10 ** digits) / 10 ** digits;
const [place, times] = [rounded(5), rounded(4)];

/** `list` sin temblar: cada uno es la media de los de su alrededor. En los extremos sigue como iba, y así no se queda corto. */
function settled(list, sigma) {
  const reach = Math.min(list.length - 1, Math.ceil(2.5 * sigma));
  if (reach < 1) return list;
  const last = list.length - 1;
  const at = (i) => (i < 0 ? 2 * list[0] - list[-i] : i > last ? 2 * list[last] - list[2 * last - i] : list[i]);
  const worth = Array.from({ length: 2 * reach + 1 }, (_, k) => Math.exp(-((k - reach) ** 2) / (2 * sigma * sigma)));
  const all = worth.reduce((a, b) => a + b);
  return list.map((_, i) => worth.reduce((sum, w, k) => sum + w * at(i + k - reach), 0) / all);
}

const middle = (list) => [...list].sort((a, b) => a - b)[list.length >> 1];

/** Una cara: su caja, siempre con la misma forma, lo que crece y por dónde va. */
function faceOf({ from, frames }, { w, h }, pace) {
  const size = [middle(frames.map((f) => f[2])), middle(frames.map((f) => f[3]))];
  const [x, y, scale] = [frames.map((f) => f[0]), frames.map((f) => f[1]), frames.map((f) => Math.max(f[2] / size[0], f[3] / size[1]))].map((l) => settled(l, CALM * pace));
  return { kind: "face", from, size: [place(size[0] * w), place(size[1] * h)], frames: frames.map((f, i) => [place(x[i]), place(y[i]), times(Math.max(scale[i], f[2] / size[0], f[3] / size[1]))]) };
}

/**
 * Lo que ha seguido el motor, como lo quieren `tracked()` y `<Tracked>`. `natural`: lo que mide el vídeo con la forma de sus píxeles, que el
 * motor no mira. `names`: los nombres de los recuadros marcados.
 */
export function pathsOf({ fps, start, slack, times: shown, width, height, frames, marks = [], faces = [] }, natural = { w: width, h: height }, names = []) {
  const [kx, ky] = [natural.w / width, natural.h / height];
  const boxes = marks.map(({ from, size, frames }, i) => ({
    kind: "box",
    ...(names[i] != null && { name: names[i] }),
    from,
    size: [place(size[0] * kx), place(size[1] * ky)],
    frames: frames.map((f) => f && [place(f[0]), place(f[1]), times(f[2]), times(f[3])]),
  }));
  const pace = paceOf({ fps, times: shown });
  return { fps, start, ...(slack && { slack }), width: natural.w, height: natural.h, frames, ...(shown && { times: shown }), tracks: [...boxes, ...faces.map((f) => faceOf(f, natural, pace))] };
}

const isPaths = (data) => data?.fps > 0 && data.width > 0 && data.height > 0 && data.frames > 0 && Array.isArray(data.tracks);

/**
 * Lo que se ve en el segundo `at` del archivo de `data` (`options`, como en momentAt): [{ index, kind, name, x, y, scale, turn, width, height }].
 * `x` e `y`: dónde está su centro, de 0 a 1; `turn`, en radianes; `width` y `height`, lo que mide sin ampliar, en píxeles del vídeo.
 */
export function trackedAt(data, at, options) {
  if (!isPaths(data)) throw new Error('by takes the contents of the .json that "fullgpu track" writes');
  const where = momentAt(data, data.frames, at, options);
  const [now, part] = [Math.floor(where), where % 1];
  return data.tracks.flatMap(({ kind, name, from, size: [width, height], frames }, index) => {
    const a = frames[now - from];
    if (!a) return [];
    // A medias solo si sigue ahí en el siguiente: si no, ha cambiado la escena.
    const b = (part && frames[now - from + 1]) || a;
    const [x, y, scale] = [0, 1, 2].map((k) => a[k] + (b[k] - a[k]) * part);
    const [turn, next] = [a[3] ?? 0, b[3] ?? 0];
    const short = Math.atan2(Math.sin(next - turn), Math.cos(next - turn));
    return [{ index, kind, ...(name != null && { name }), x, y, scale, turn: turn + short * part, width, height }];
  });
}

/** Si `only` (un nombre, "face", "box", un índice o varios de ellos) nombra a `track`. */
const isWanted = (only, track) => only == null || [only].flat().some((o) => o === track.index || o === track.name || o === track.kind);
/** De lo que se ve, lo que quiere un nodo. */
export const wanted = (tracks, only) => tracks.filter((t) => isWanted(only, t));

/**
 * Lo que lleva un nodo `tracked` en un momento: un group del SDK que ocupa lo mismo que su vídeo y se recorta con él. Dentro, un píxel es
 * uno del vídeo, y cada cosa empieza en la esquina de lo que sigue.
 */
export function attached({ x = 0, y = 0, width, height, fit = "cover", position, radius, resize = true, turn = true, opacity, children }, natural, tracks) {
  const t = fitted(fit, position, width, height, natural);
  const [left, top] = [Math.max(0, t.x), Math.max(0, t.y)];
  const clip = { x: left, y: top, width: Math.min(width, t.x + t.width) - left, height: Math.min(height, t.y + t.height) - top, radius };
  const [kx, ky] = [t.width / natural.w, t.height / natural.h];
  const inside = tracks.map((track) => ({
    type: "group",
    x: track.x * natural.w,
    y: track.y * natural.h,
    ...(turn && track.turn && { rotate: (track.turn * 180) / Math.PI }),
    ...(resize && { scale: track.scale }),
    children: [{ type: "group", x: -track.width / 2, y: -track.height / 2, children: typeof children === "function" ? children(track) : children }],
  }));
  const scale = Math.abs(kx - ky) < 1e-9 ? kx : [kx, ky];
  return { type: "group", x, y, ...(opacity != null && { opacity }), clip, children: [{ type: "group", x: t.x, y: t.y, scale, children: inside }] };
}
