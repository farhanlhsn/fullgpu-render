// Reencuadrar un vídeo (`reframe`): de quién sale en él y dónde (lo mira native/src/subjects.rs unas veces por segundo) a qué trozo se ve en
// cada fotograma, para pasarlo de ancho a alto o al revés. Vale también en un navegador.
//
// En cada escena se sigue a uno: el que más se ve, sumando lo grande que sale, lo centrado y lo seguro que es; una cara cuenta más que una
// espalda, y una persona más que un animal o un coche. Si caben más con él, también se ven. El encuadre está quieto siempre que puede.

import { fitted } from "./paint.mjs";
import { calm, frameAt, paceOf } from "./steady.mjs";

/** Lo seguro que tiene que estar el motor para que algo cuente. */
const SURE = { face: 0.6, person: 0.4 };
const OTHER = 0.35;
/** Lo que vale la cabeza de alguien de espaldas al lado de una cara, y su lado, en partes del de la persona entera. */
const BACK = 0.5;
const HEAD = 0.3;
/** Lo que pierde de su valor lo que está en un borde. */
const EDGE = 0.4;
/** Lo que hay que ver alrededor de una cara, en caras: a cada lado, por encima y por debajo. */
const AROUND = { side: 0.25, above: 0.6, below: 1.4 };
/** Segundos que se espera a quien ha dejado de verse, y los que alguien tiene que ganar al que se sigue para que se cambie a él. */
const WAIT = 1.5;
const SWITCH = 1.5;
/** Lo que cuesta de eso si el que se sigue ya no está. */
const GONE = 0.3;
/** Con menos veces que estas no cuenta, si la escena da para más. */
const TIMES = 3;
/** Quien vale menos que esta parte del principal no hace falta que se vea, y quien vale menos que la otra ni se dice que falta. */
const WITH = 0.35;
const MISSED = 0.6;
/** De lo que se ve, lo que pueden ocupar juntos, y las veces que tienen que caber. */
const TOGETHER = 0.92;
const MOSTLY = 0.9;
/** De lo que le sobra a cada lado a quien se sigue, lo que se puede apartar del centro. */
const FREE = 0.8;
/** En la misma escena, a menos de esta parte de lo que se ve se va de un sitio a otro; más lejos, de golpe. */
const NEAR = 0.8;
/**
 * Lo más que se empuja el encuadre, en anchos del vídeo por segundo al cuadrado. Donde haría falta más, y en estos segundos a cada lado, se le
 * deja apartarse más: cada vez, esta parte de lo que se ve.
 */
const PUSH = 1;
const NEARBY = 0.4;
const LOOSER = 0.12;
const TURNS = 12;

const middle = (list) => [...list].sort((a, b) => a - b)[list.length >> 1];
const sum = (list) => list.reduce((a, b) => a + b, 0);
const between = (v, low, high) => Math.min(high, Math.max(low, v));

/** Las partes del ancho y del alto de un vídeo con forma `from` (ancho entre alto) que se ven en una caja con forma `to`. */
export const cropOf = (from, to) => [Math.min(1, to / from), Math.min(1, from / to)];

/** Lo que cuenta de lo que se ve en un fotograma: { x, y, box: lo que hay que ver, worth }. */
function counted(seen) {
  const at = ([, , a, b, c, d]) => ({ x: (a + c) / 2, y: (b + d) / 2, w: c - a, h: d - b });
  const centred = (x) => 1 - EDGE * Math.abs(2 * x - 1);
  const faces = seen.filter(([kind, score]) => kind === "face" && score >= SURE.face).map((s) => {
    const { x, y, w, h } = at(s);
    return { x, y, box: [x - w * (0.5 + AROUND.side), y - h * (0.5 + AROUND.above), x + w * (0.5 + AROUND.side), y + h * (0.5 + AROUND.below)], worth: s[1] * Math.sqrt(w * h) * centred(x) };
  });
  const others = (kinds, sure, part) => seen.filter(([kind, score]) => kinds.includes(kind) && score >= sure).map((s) => {
    const { x, y, w, h } = at(s);
    return { x, y, box: s.slice(2), worth: part * s[1] * Math.sqrt(w * h) * centred(x) };
  });
  const people = others(["person"], SURE.person, BACK * HEAD).filter(({ box: [a, b, c, d] }) => !faces.some((f) => f.x > a && f.x < c && f.y > b && f.y < d));
  return { people: [...faces, ...people], things: others(["animal", "vehicle", "ball"], OTHER, HEAD) };
}

/** Quién es cada uno de una vez a otra: listas de { look, ...lo que se vio }. */
function followed(looks, wait) {
  const tracks = [];
  looks.forEach((all, look) => {
    const pairs = [];
    for (const track of tracks) {
      const last = track.at(-1);
      if (look - last.look > wait) continue;
      for (const one of all) {
        const reach = Math.max(one.box[2] - one.box[0], last.box[2] - last.box[0]) / 2 + 0.05;
        const far = Math.hypot(one.x - last.x, (one.y - last.y) / 2);
        if (far < reach) pairs.push({ track, one, far: far / reach });
      }
    }
    const taken = new Set();
    for (const { track, one } of pairs.sort((a, b) => a.far - b.far)) {
      if (taken.has(track) || taken.has(one)) continue;
      taken.add(track).add(one);
      track.push({ look, ...one });
    }
    for (const one of all) if (!taken.has(one)) tracks.push([{ look, ...one }]);
  });
  return tracks;
}

/** A quién se sigue en cada vez: el que más suma, contando lo que cuesta cambiar. */
function chosen(tracks, count, cost) {
  const worth = tracks.map((t) => {
    const all = new Float64Array(count);
    for (const { look, worth: w } of t) all[look] = w;
    return all;
  });
  let best = worth.map(() => 0);
  const from = [];
  for (let i = 0; i < count; i++) {
    const left = best.map((v, k) => v - cost * (tracks[k].at(-1).look < i ? GONE : 1));
    const top = left.indexOf(Math.max(...left));
    from.push(best.map((v, k) => (left[top] > v ? top : k)));
    best = best.map((v, k) => Math.max(v, left[top]) + worth[k][i]);
  }
  const who = new Array(count);
  let k = best.indexOf(Math.max(...best));
  for (let i = count - 1; i >= 0; i--) (who[i] = k), (k = from[i][k]);
  return who;
}

/** Los trozos seguidos con el mismo valor: { value, from, to }. */
function runs(list) {
  const out = [];
  list.forEach((value, i) => (out.at(-1)?.value === value ? (out.at(-1).to = i + 1) : out.push({ value, from: i, to: i + 1 })));
  return out;
}

/** El valor en cada fotograma de [from, to) de lo que se sabe en algunos: [[fotograma, valor]]. */
function filled(points, from, to) {
  const out = new Float64Array(to - from);
  let k = 0;
  for (let i = from; i < to; i++) {
    while (k + 1 < points.length && points[k + 1][0] <= i) k++;
    const [[a, u], [b, v]] = [points[k], points[Math.min(k + 1, points.length - 1)]];
    out[i - from] = b > a ? u + (v - u) * between((i - a) / (b - a), 0, 1) : u;
  }
  return out;
}

/**
 * El centro del encuadre en los fotogramas [from, to), para lo que hay en `points` ([fotograma, centro, lo que se puede apartar]). Quieto si
 * así no deja de verse, desde un píxel entero de los `pixels` que mide el vídeo; si no, siguiéndolo despacio.
 */
function eased(points, size, [from, to], fps, pixels) {
  const inside = (v) => between(v, size / 2, 1 - size / 2);
  const wanted = points.map(([i, v, free]) => [i, inside(v), free]);
  // Sin las pocas veces que más se apartan: suelen ser un error al mirar.
  const skip = Math.floor(wanted.length * 0.03);
  const least = wanted.map(([, v, free]) => v - free).sort((a, b) => b - a)[skip];
  const most = wanted.map(([, v, free]) => v + free).sort((a, b) => a - b)[skip];
  if (least <= most) {
    const edge = between(middle(wanted.map((p) => p[1])), least, most) - size / 2;
    return new Float64Array(to - from).fill(inside(Math.round(edge * pixels) / pixels + size / 2));
  }
  const smooth = wanted.map(([i], k) => [i, middle(wanted.slice(Math.max(0, k - 1), k + 2).map((p) => p[1]))]);
  const path = Array.from(filled(smooth, from, to));
  const room = Array.from(filled(wanted.map(([i, , free]) => [i, free]), from, to));
  const near = Math.round(NEARBY * fps);
  for (let turn = 0; ; turn++) {
    const out = calm(path, room, fps).map(inside);
    const hard = new Set();
    for (let i = 1; i + 1 < out.length; i++) {
      if (Math.abs(out[i - 1] - 2 * out[i] + out[i + 1]) * fps * fps > PUSH) for (let j = Math.max(0, i - near); j <= Math.min(out.length - 1, i + near); j++) hard.add(j);
    }
    if (!hard.size || turn === TURNS) return out;
    for (const j of hard) room[j] += LOOSER * size;
  }
}

/** Lo que se ve de una escena, los fotogramas [from, to): sus centros, si no hay a quién seguir y qué parte tiene a alguien fuera. */
function scene(looks, [from, to], [w, h], fps, [width, height]) {
  const nobody = { centres: Array.from({ length: to - from }, () => [0.5, 0.5]), empty: true, apart: 0 };
  if (!looks.length) return nobody;
  const pace = looks.length > 1 ? (fps * (looks.length - 1)) / (looks.at(-1).at - looks[0].at) : 1; // veces por segundo
  const all = looks.map((l) => counted(l.seen));
  const enough = Math.min(TIMES, Math.ceil(looks.length / 3));
  const tracksOf = (what) => followed(all.map((a) => a[what]), WAIT * pace).filter((t) => t.length >= enough);
  const people = tracksOf("people");
  const tracks = people.length ? people : tracksOf("things");
  if (!tracks.length) return nobody;
  const strongest = Math.max(...tracks.map((t) => middle(t.map((o) => o.worth))));
  const parts = runs(chosen(tracks, looks.length, SWITCH * pace * strongest));

  const shots = []; // lo que se ve seguido, sin saltos: { from, points: [los de x, los de y] }
  let apart = 0;
  for (const { value, from: first, to: last } of parts) {
    const during = (t) => t.filter((o) => o.look >= first && o.look < last);
    const main = during(tracks[value]);
    if (!main.length) continue;
    const worth = (t) => sum(t.map((o) => o.worth));
    const others = tracks.map(during).filter((t, i) => i !== value && t.length >= 0.6 * main.length && worth(t) >= WITH * worth(main)).sort((a, b) => worth(b) - worth(a));
    // Lo que hay que ver en cada vez, con todos los que quepan.
    let boxes = new Map(main.map((o) => [o.look, o.box]));
    for (const other of others) {
      const both = other.filter((o) => boxes.has(o.look)).map(({ look, box: b }) => {
        const a = boxes.get(look);
        return [look, [Math.min(a[0], b[0]), Math.min(a[1], b[1]), Math.max(a[2], b[2]), Math.max(a[3], b[3])]];
      });
      const fit = both.filter(([, b]) => (w === 1 || b[2] - b[0] <= TOGETHER * w) && (h === 1 || b[3] - b[1] <= TOGETHER * h));
      if (both.length && fit.length >= MOSTLY * both.length) boxes = new Map(both);
      else if (worth(other) >= MISSED * worth(main)) apart = Math.max(apart, (last - first) / looks.length);
    }
    const along = (i, size) => {
      const half = middle([...boxes.values()].map((b) => (b[i + 2] - b[i]) / 2));
      const free = FREE * Math.max(0.05 * size, size / 2 - half);
      // De quien no cabe de pie se ve lo de arriba.
      const centre = (b) => (i === 1 && b[3] - b[1] > TOGETHER * size ? b[1] + (TOGETHER * size) / 2 : (b[i] + b[i + 2]) / 2);
      return [...boxes].map(([look, b]) => [looks[look].at, between(centre(b), size / 2, 1 - size / 2), free]);
    };
    const points = [along(0, w), along(1, h)];
    const before = shots.at(-1)?.points;
    // A quien está al lado se va moviendo el encuadre: un salto corto parece un fallo.
    if (before && [w, h].every((size, i) => size === 1 || Math.abs(points[i][0][1] - before[i].at(-1)[1]) < NEAR * size)) before.forEach((list, i) => list.push(...points[i]));
    else shots.push({ from: shots.length ? looks[first].at : from, points });
  }
  if (!shots.length) return nobody;
  const centres = shots.flatMap(({ from: start, points: [x, y] }, k) => {
    const span = [start, shots[k + 1]?.from ?? to];
    const along = (list, size, pixels) => (size === 1 ? new Float64Array(span[1] - start).fill(0.5) : eased(list, size, span, fps, pixels));
    const ys = along(y, h, height);
    return Array.from(along(x, w, width), (v, i) => [v, ys[i]]);
  });
  return { centres, empty: false, apart };
}

const round = (v) => Math.round(v * 1e5) / 1e5;

/**
 * De lo que ve el motor ({ fps, width, height, frames, cuts, looks }) al centro de lo que se ve en cada fotograma, en partes del ancho y del
 * alto del vídeo: { frames: [[x, y]], empty, apart }. `aspect`: la forma que se busca, ancho entre alto. `empty`: la parte del vídeo sin
 * nadie a quien seguir, que se queda en el medio; `apart`: en la que hay alguien más que importa y no cabe.
 */
export function followOf({ fps, times, width, height, frames: count, cuts = [], looks }, { aspect }) {
  const size = cropOf(width / height, aspect).map((v) => (v > 0.999 ? 1 : v));
  const edges = [0, ...cuts.map(({ from, to }) => Math.round((from + to) / 2)).filter((i) => i > 0 && i < count), count];
  const pace = paceOf({ fps, times });
  const out = { frames: [], empty: 0, apart: 0 };
  if (size.every((v) => v === 1)) return { ...out, frames: Array.from({ length: count }, () => [0.5, 0.5]) };
  let k = 0;
  for (let i = 1; i < edges.length; i++) {
    const [from, to] = [edges[i - 1], edges[i]];
    const own = [];
    for (; k < looks.length && looks[k].at < to; k++) own.push(looks[k]);
    const { centres, empty, apart } = scene(own, [from, to], size, pace, [width, height]);
    for (const [x, y] of centres) out.frames.push([round(x), round(y)]);
    out.empty += empty ? (to - from) / count : 0;
    out.apart += (apart * (to - from)) / count;
  }
  return out;
}

/** El centro de lo que se ve en el segundo `at` del archivo de un vídeo con `reframe`: ver frameAt. */
export const reframedAt = (data, at, options) => frameAt(data, at, options, { numbers: 2, jump: 1.5, wrong: 'reframe takes the contents of the .json that "fullgpu reframe" writes' });

/** Un nodo de vídeo o de imagen de tamaño `natural` que llena su caja con el punto `centre` en el medio, o lo más cerca que se puede. */
export function reframed(node, natural, [x, y]) {
  const { width, height } = fitted("cover", null, node.width, node.height, natural);
  const place = (box, size, at) => between(box / 2 - at * size, box - size, 0);
  return { ...node, fit: "cover", position: [place(node.width, width, x), place(node.height, height, y)] };
}
