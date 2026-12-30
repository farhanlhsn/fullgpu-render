// Estabilizar un vídeo (`stabilize`): de cómo se movió la cámara entre cada dos fotogramas (lo mide native/src/motion.rs) a una cámara
// tranquila, y lo que hay que mover, girar y ampliar cada fotograma para que parezca grabado con ella. Vale también en un navegador.
//
// La cámara tranquila es la que menos cambia de sitio, de velocidad y de aceleración, sumando valores absolutos: así sale quieta del todo, a
// velocidad fija o cambiando poco a poco, como con un trípode o un raíl, y no flotando. Sin alejarse de la de verdad más de lo que tapa la
// ampliación, para que no se vean los bordes. (La idea es de Grundmann, Kwatra y Essa, 2011.)

import { fitted } from "./paint.mjs";

export const MAX_ZOOM = 1.2;
/** Lo que pesan la velocidad, la aceleración y su cambio, a 30 fotogramas por segundo. */
const WEIGHTS = [10, 1, 100];
const ROUNDS = 200;
/** Segundos que se inventan antes y después. */
const PAD = 0.5;
/** Partes de la ampliación permitida que se prueban, y cuánto más puede temblar o irse por ampliar menos: en anchos por fotograma, a 30 por segundo. */
const TRIES = [0.25, 0.375, 0.5, 0.625, 0.75];
const WORSE = 1.2;
const UNSEEN = { shake: 4e-5, jolt: 4e-4, drift: 5e-5 };
/** Yéndose menos que esto está quieta del todo, como con un trípode, y entonces merece la pena ampliar lo que haga falta. */
const LOCKED = 1e-5;
/** Los píxeles que se amplía de más, porque el borde de un vídeo girado se funde en uno, y lo que ya no merece la pena corregir. */
const EDGE = 2.5;
const STILL = 1.001;
/** De lo que tapa la ampliación, lo que puede gastar el giro y lo que puede gastar el cambio de tamaño; el resto es para moverse. */
const TURN = 0.4;
const SIZE = 0.1;

/** Dónde estaba la cámara en cada fotograma respecto al primero: su centro (en anchos), su giro y el logaritmo de lo que abarca. */
function path(motions) {
  const all = [{ x: 0, y: 0, turn: 0, size: 0 }];
  for (const m of motions) {
    const last = all.at(-1);
    const [x, y, turn, zoom] = m ?? [0, 0, 0, 0];
    // El centro del nuevo, visto en el de antes, y de ahí a la escena.
    const [c, n] = [Math.cos(last.turn - turn), Math.sin(last.turn - turn)];
    const k = Math.exp(last.size - zoom);
    all.push({ x: last.x - k * (c * x - n * y), y: last.y - k * (n * x + c * y), turn: last.turn - turn, size: last.size - zoom });
  }
  return all;
}

/** La solución de A x = f, con A simétrica y solo tres diagonales a cada lado: d[k][i] = A[i][i + k]. Estropea `d` y `f`. */
function solve([a, b, c, d], f) {
  const n = f.length;
  for (let i = 0; i < n; i++) {
    const [p, q, r] = [b[i] / a[i], c[i] / a[i], d[i] / a[i]];
    if (i + 1 < n) (a[i + 1] -= p * b[i]), (b[i + 1] -= p * c[i]), (c[i + 1] -= p * d[i]), (f[i + 1] -= p * f[i]);
    if (i + 2 < n) (a[i + 2] -= q * c[i]), (b[i + 2] -= q * d[i]), (f[i + 2] -= q * f[i]);
    if (i + 3 < n) (a[i + 3] -= r * d[i]), (f[i + 3] -= r * f[i]);
  }
  for (let i = n - 1; i >= 0; i--) f[i] = (f[i] - (i + 1 < n ? b[i] * f[i + 1] : 0) - (i + 2 < n ? c[i] * f[i + 2] : 0) - (i + 3 < n ? d[i] * f[i + 3] : 0)) / a[i];
  return f;
}

/**
 * El recorrido más tranquilo que no se aparta de `p` más de `room` (uno por fotograma). Antes y después del vídeo sigue por donde iba, como en un
 * espejo: si no, un paneo frenaría de golpe en el último fotograma.
 */
export function calm(p, room, fps) {
  const more = Math.min(p.length - 1, Math.round(PAD * fps));
  if (more < 1) return p;
  const last = p.length - 1;
  const around = (list, turned) => [
    ...Array.from({ length: more }, (_, i) => turned(list[0], list[more - i])),
    ...list,
    ...Array.from({ length: more }, (_, i) => turned(list[last], list[last - 1 - i])),
  ];
  return calmest(around(p, (edge, v) => 2 * edge - v), around(room, (_, v) => v), fps).slice(more, more + p.length);
}

/** Con ADMM, y los valores absolutos como cuadrados con peso. */
function calmest(p, room, fps) {
  const n = p.length;
  const inside = (v, i) => Math.min(p[i] + room[i], Math.max(p[i] - room[i], v));
  const typical = room.reduce((a, b) => a + b, 0) / n;
  if (n < 4 || !(typical > 0)) return p.map(inside.bind(null, p.reduce((a, b) => a + b, 0) / n));
  const weights = WEIGHTS.map((w, k) => w * (fps / 30) ** k);
  const hold = 3 / typical;
  let [free, held] = [Float64Array.from(p), Float64Array.from(p)];
  const owed = new Float64Array(n);
  const [w1, w2, w3] = weights;
  for (let round = 0; round < ROUNDS; round++) {
    const [a, b, c, d] = Array.from({ length: 4 }, () => new Float64Array(n));
    const least = Math.max(1e-7, typical * 0.1 * 0.9 ** round);
    // Cada diferencia h de unos puntos seguidos suma h·hᵀ, con su peso, a la diagonal y las tres de al lado.
    for (let i = 0; i + 1 < n; i++) {
      const v1 = free[i + 1] - free[i];
      const w = w1 / (Math.abs(v1) + least);
      (a[i] += w), (a[i + 1] += w), (b[i] -= w);
      if (i + 2 >= n) continue;
      const v2 = free[i + 2] - free[i + 1] - v1;
      const u = w2 / (Math.abs(v2) + least);
      (a[i] += u), (a[i + 1] += 4 * u), (a[i + 2] += u), (b[i] -= 2 * u), (b[i + 1] -= 2 * u), (c[i] += u);
      if (i + 3 >= n) continue;
      const v3 = free[i + 3] - 2 * free[i + 2] + free[i + 1] - v2;
      const t = w3 / (Math.abs(v3) + least);
      (a[i] += t), (a[i + 1] += 9 * t), (a[i + 2] += 9 * t), (a[i + 3] += t);
      (b[i] -= 3 * t), (b[i + 1] -= 9 * t), (b[i + 2] -= 3 * t), (c[i] += 3 * t), (c[i + 1] += 3 * t), (d[i] -= t);
    }
    const pull = new Float64Array(n);
    for (let i = 0; i < n; i++) {
      a[i] += hold;
      pull[i] = hold * (held[i] - owed[i]);
    }
    free = solve([a, b, c, d], pull);
    for (let i = 0; i < n; i++) {
      const v = free[i] + owed[i];
      held[i] = inside(v, i);
      owed[i] = v - held[i];
    }
  }
  return held;
}

const CORNERS = [[-0.5, -0.5], [0.5, -0.5], [-0.5, 0.5], [0.5, 0.5]];

/** Lo que hay que ampliar para que un fotograma, movido `x` e `y`, girado y a `scale`, tape el cuadro entero. `tall`: alto entre ancho. */
function cover({ x, y, turn, scale }, tall) {
  const [c, n] = [Math.cos(turn), Math.sin(turn)];
  const moved = [c * x + n * y, -n * x + c * y];
  let zoom = 1;
  for (const [i, j] of CORNERS) {
    const corner = [c * i + n * j * tall, -n * i + c * j * tall];
    for (const k of [0, 1]) {
      const side = Math.sign(corner[k]);
      const free = (k ? 0.5 * tall : 0.5) * scale + side * moved[k];
      zoom = Math.max(zoom, free > 0 ? Math.abs(corner[k]) / free : Infinity);
    }
  }
  return zoom;
}

/** Lo que hay que hacerle a cada fotograma de una escena, sin ampliarlo, con el sitio que da ampliar `zoom`. */
function fixes(real, tall, zoom, fps) {
  const half = 0.5 * (1 - 1 / zoom);
  const room = [half, half * tall];
  const all = (v) => new Float64Array(real.length).fill(v);
  const [x, y, turn, size] = ["x", "y", "turn", "size"].map((k) => real.map((p) => p[k]));
  const to = { size: calm(size, all(2 * SIZE * room[0]), fps), turn: calm(turn, all((TURN * Math.min(...room)) / 0.5), fps) };
  // Lo que queda para moverse, después de lo que gastan los otros dos en este fotograma, y pasado a la escena.
  const left = (k) => real.map((p, i) => {
    const spent = (k ? 0.5 : 0.5 * tall) * Math.abs(to.turn[i] - p.turn) + (k ? 0.5 * tall : 0.5) * Math.abs(to.size[i] - p.size);
    return Math.max(0.1 * room[k], room[k] - spent) * Math.exp(p.size);
  });
  // Con la cámara girada, su horizontal no es la de la escena.
  const mean = turn.reduce((a, b) => a + b, 0) / turn.length;
  const [c, n] = [Math.cos(mean), Math.sin(mean)];
  const along = calm(real.map((_, i) => c * x[i] + n * y[i]), left(0), fps);
  const across = calm(real.map((_, i) => -n * x[i] + c * y[i]), left(1), fps);
  return real.map((p, i) => {
    const [dx, dy] = [p.x - (c * along[i] - n * across[i]), p.y - (n * along[i] + c * across[i])];
    const [k, a, b] = [Math.exp(-to.size[i]), Math.cos(to.turn[i]), Math.sin(to.turn[i])];
    return { x: k * (a * dx + b * dy), y: k * (-b * dx + a * dy), turn: p.turn - to.turn[i], scale: k * Math.exp(p.size) };
  });
}

/** Una escena con la ampliación que se le permite: sus correcciones ya ampliadas, y cuánto. null: ya está quieta. */
function scene(real, { tall, edge }, maxZoom, fps) {
  let allowed = maxZoom;
  for (let tries = 0; ; tries++) {
    const all = fixes(real, tall, allowed, fps);
    const needed = all.reduce((most, f) => Math.max(most, cover(f, tall)), 1);
    if (needed < STILL) return null;
    const zoom = needed * edge;
    // El reparto entre giro, tamaño y sitio es aproximado: si se pasa, con algo menos.
    if (zoom > maxZoom && tries < 8) allowed = 1 + 0.995 * (allowed - 1) * ((maxZoom - 1) / (zoom - 1));
    else return { zoom, frames: all.map(({ x, y, turn, scale }) => ({ x: x * zoom, y: y * zoom, turn, scale: scale * zoom })) };
  }
}

/** Con la menor ampliación que la deja casi tan tranquila como la mayor. */
function framed(motions, frame, maxZoom, fps) {
  const real = path(motions);
  const allow = (part) => {
    const done = scene(real, frame, 1 + (maxZoom - 1) * part, fps) ?? { zoom: 1, frames: real.map(() => ({ x: 0, y: 0, turn: 0, scale: 1 })) };
    const moves = motions.map((m, i) => after(m, done.frames[i], done.frames[i + 1]));
    return { ...done, moves, ...unrest(moves, frame.tall), drift: moves.reduce((sum, m) => sum + Math.hypot(m?.[0] ?? 0, m?.[1] ?? 0), 0) / Math.max(1, moves.length) };
  };
  const most = allow(1);
  const pace = 30 / fps;
  const drift = most.drift <= LOCKED * pace ? LOCKED * pace : WORSE * most.drift + UNSEEN.drift * pace;
  // Un solo tirón apenas cuenta en la media, y se ve.
  const calm = (less, what) => less[what] <= WORSE * most[what] + UNSEEN[what] * pace ** 2;
  const enough = (less) => less.zoom < most.zoom && calm(less, "shake") && calm(less, "jolt") && less.drift <= drift;
  for (const part of most.zoom > 1 ? TRIES : []) {
    const less = allow(part);
    if (enough(less)) return less;
  }
  return most;
}

/** Lo que cambia de un fotograma a otro la velocidad de las esquinas, en anchos, de media y en el peor: `moves` es cómo se mueve la imagen en cada paso. */
function unrest(moves, tall) {
  const speed = moves.map((m) => m && CORNERS.map(([i, j]) => {
    const [x, y, turn, zoom] = m;
    const [c, n] = [Math.exp(zoom) * Math.cos(turn), Math.exp(zoom) * Math.sin(turn)];
    return [c * i - n * j * tall + x - i, n * i + c * j * tall + y - j * tall];
  }));
  const jolts = [];
  for (let k = 1; k < speed.length; k++) {
    if (speed[k] && speed[k - 1]) jolts.push(speed[k].reduce((sum, [x, y], i) => sum + Math.hypot(x - speed[k - 1][i][0], y - speed[k - 1][i][1]), 0) / 4);
  }
  return { shake: jolts.reduce((a, b) => a + b, 0) / Math.max(1, jolts.length), jolt: jolts.reduce((a, b) => Math.max(a, b), 0) };
}

/** Cómo se mueve la imagen ya corregida: deshacer la corrección de antes, el movimiento de verdad y la corrección de ahora. */
function after(m, a, b) {
  if (!m) return null;
  const [x, y, turn, zoom] = m;
  const step = (p, [u, v]) => [p.scale * (Math.cos(p.turn) * u - Math.sin(p.turn) * v), p.scale * (Math.sin(p.turn) * u + Math.cos(p.turn) * v)];
  const centre = step({ scale: 1 / a.scale, turn: -a.turn }, [-a.x, -a.y]);
  const seen = step({ scale: Math.exp(zoom), turn }, centre);
  const [u, v] = step(b, [seen[0] + x, seen[1] + y]);
  return [u + b.x, v + b.y, turn + b.turn - a.turn, zoom + Math.log(b.scale / a.scale)];
}

/** Segundos sin medir en los que se supone que la cámara ha seguido como iba; si son más, que se ha parado. */
const GAP = 1 / 3;

/** Los movimientos de una escena sin huecos cortos: a medias entre el de antes y el de después. */
function filled(motions, fps) {
  const out = [...motions];
  for (let i = 0; i < out.length; i++) {
    if (out[i]) continue;
    const next = motions.findIndex((m, k) => k > i && m);
    const [before, after, n] = [out[i - 1], motions[next], next - i + 1];
    if (next < 0) break;
    if (before && n - 1 <= GAP * fps) for (let k = i; k < next; k++) out[k] = before.map((v, j) => v + ((after[j] - v) * (k - i + 1)) / n);
    i = next;
  }
  return out;
}

/**
 * Los fotogramas en los que empieza una escena. En un corte, siempre; en un fundido, donde se ha perdido a la cámara, y si no se la ha
 * perdido no hace falta: o solo lo parecía, o al seguir de largo no se nota.
 */
function starts(cuts, motions) {
  const all = cuts.map(({ from, to, kind }) => {
    const middle = Math.round((from + to) / 2);
    if (kind === "cut") return middle;
    const lost = motions.flatMap((m, i) => (!m && i + 1 >= from && i < to ? [i + 1] : []));
    return lost.sort((a, b) => Math.abs(a - middle) - Math.abs(b - middle))[0];
  });
  return all.filter((i) => i > 0 && i <= motions.length);
}

const round = (v, digits) => Number(v.toFixed(digits)) + 0; // sin -0

/**
 * De lo que mide el motor ({ fps, width, height, motions, cuts }) a lo que hay que hacerle a cada fotograma: { frames: [[x, y, giro en grados,
 * escala]], zoom, shake: { before, after }, limited }. `x` e `y` van en anchos del vídeo. `motions[i]`: dónde se ve en el fotograma i + 1 el centro del i
 * (x, y), lo que ha girado (en radianes) y el logaritmo de lo que ha crecido la imagen, o null si no se sabe. `cuts`: los cambios de escena,
 * { from, to, kind }. Una escena en la que casi no se sabe nada se queda como estaba.
 */
export function steadyOf({ fps, times, width, height, motions, cuts = [] }, { maxZoom = MAX_ZOOM } = {}) {
  const tall = height / width;
  const pace = paceOf({ fps, times });
  const edges = [0, ...starts(cuts, motions), motions.length + 1];
  const frames = [];
  const moves = { before: [], after: [] };
  let zoom = 1;
  for (let k = 1; k < edges.length; k++) {
    const seen = motions.slice(edges[k - 1], edges[k] - 1);
    const known = seen.filter(Boolean).length * 2 >= seen.length;
    const own = known ? filled(seen, pace) : seen.map(() => null);
    const done = framed(own, { tall, edge: 1 + EDGE / Math.min(width, height) }, maxZoom, pace);
    zoom = Math.max(zoom, done.zoom);
    moves.before.push(null, ...own);
    moves.after.push(null, ...done.moves);
    frames.push(...done.frames);
  }
  const shake = { before: unrest(moves.before, tall).shake * width, after: unrest(moves.after, tall).shake * width };
  return {
    frames: frames.map((f) => [round(f.x, 6), round(f.y, 6), round((f.turn * 180) / Math.PI, 4), round(f.scale, 5)]),
    zoom: Math.ceil(zoom * 1000 - 1e-6) / 1000,
    shake: { before: round(shake.before, 2), after: round(shake.after, 2) },
    limited: zoom > 1 + 0.9 * (maxZoom - 1) && shake.after > 0.3 * shake.before && shake.after > width / 2000,
  };
}

/** Los fotogramas que tiene de media en un segundo. */
export const paceOf = ({ fps, times }) => (times?.length > 1 ? (times.length - 1) / (times.at(-1) - times[0]) : fps);

const numbers = (list, n) => Array.isArray(list) && list.length === n && list.every(Number.isFinite);

/** En fotogramas: el margen de las divisiones, y lo cerca de uno que tiene que caer un instante para que el motor no haga otro en medio. */
const SLACK = 1e-4;
const NEAR = 1 / 64;
/** Entre dos fotogramas más separados, en segundos, tampoco lo hace: es una pausa. */
const PAUSE = 0.25;

/**
 * Cuál de los `count` fotogramas de un archivo se ve en su segundo `at`: el mismo que elige el motor. `smooth`: si el motor hace los que faltan,
 * con decimales entre dos (moments.rs). `grid`: si la velocidad cambia, y los saca de una rejilla a los fps del archivo.
 */
export function momentAt({ fps, start = 0, slack = 0, times }, count, at, { smooth = false, grid = false, step = 0 } = {}) {
  const last = count - 1;
  // Acabado el archivo, se sigue viendo el último que se enseñó.
  const over = at - (times ? times[last] + 1 / paceOf({ fps, times }) : start - slack + count / fps);
  if (step > 0 && over > -SLACK / fps) at -= Math.ceil((over + SLACK / fps) / step) * step;
  const passed = Math.max(0, (at - start) * fps);
  let where = smooth || grid ? passed : passed + slack * fps;
  if (times) {
    const t = grid ? start + (Math.floor(where + SLACK) + 0.5) / fps : at;
    let [low, high] = [0, times.length];
    while (low < high) {
      const middle = (low + high) >> 1;
      if (times[middle] <= t + SLACK / fps) low = middle + 1;
      else high = middle;
    }
    const i = Math.max(0, low - 1);
    const long = times[i + 1] - times[i];
    where = i + (smooth && long <= PAUSE ? Math.min(1, Math.max(0, (at - times[i]) / long)) : 0);
  }
  const part = smooth ? where - Math.floor(where) : 0;
  return Math.min(last, part < NEAR || part > 1 - NEAR ? (smooth ? Math.round(where) : Math.floor(where + SLACK)) : where);
}

/**
 * Los números de `data.frames` que tocan a lo que se ve en el segundo `at` de su archivo (ver momentAt), a medias entre dos donde el motor hace
 * los que faltan. `numbers` son los números de cada fotograma, y `wrong`, lo que se dice si `data` es otra cosa. Si uno cambia más de `jump`
 * por segundo es otra escena: ahí el motor no hace nada en medio, y enseña el de antes.
 */
export function frameAt(data, at, options, { numbers: count, wrong, jump = Infinity }) {
  const { fps, frames } = data ?? {};
  if (!(fps > 0) || !Array.isArray(frames) || !frames.length || !numbers(frames[0], count)) throw new Error(wrong);
  const where = momentAt(data, frames.length, at, options);
  const a = frames[Math.floor(where)];
  const part = where % 1;
  if (!part) return a;
  const b = frames[Math.floor(where) + 1];
  if (a.some((v, k) => Math.abs(b[k] - v) * paceOf(data) > jump)) return a;
  return a.map((v, k) => v + (b[k] - v) * part);
}

/** Lo que mueve, gira y amplía `stabilize` lo que se ve en el segundo `at` de su archivo: [x, y, giro, escala]. Ver frameAt. */
export const steadyAt = (data, at, options) => frameAt(data, at, options, { numbers: 4, wrong: 'stabilize takes the contents of the .json that "fullgpu stabilize" writes' });

/**
 * El segundo de su archivo que enseña un nodo de vídeo en su fotograma `frame`, y las opciones para buscar en los datos `data` de ese archivo.
 * `still`: es una imagen fija de su segundo `at`.
 */
export function shownAt(node, data, frame, fps) {
  const { startFrom = 0, playbackRate: rate = 1, slack = 0, at, still } = node;
  if (still) return [at, {}];
  const ramp = at != null;
  const smooth = Boolean(node.smooth) && isTweened(data, rate, fps, ramp);
  return [at ?? startFrom + (smooth ? 0 : slack) + (frame / fps) * rate, { smooth, grid: ramp, step: ramp ? 0 : rate / fps }];
}

/** Si el motor hará los fotogramas que faltan en un vídeo `smooth` a esa velocidad (is_smooth en moments.rs). `ramp`: si cambia. */
export const isTweened = (data, rate, fps, ramp) => ramp || paceOf(data) * rate < fps * 0.97;

/**
 * Un nodo de vídeo o de imagen de tamaño `natural`, corregido con `fix` ([x, y, giro, escala]): se sigue viendo en la misma caja, o en lo
 * que ocupe dentro de ella con su `fit`.
 */
export function steadied({ x = 0, y = 0, width, height, fit = "cover", position, radius, ...node }, natural, [dx, dy, rotate, scale]) {
  if (dx === 0 && dy === 0 && rotate === 0 && scale === 1) return { ...node, x, y, width, height, fit, ...(position != null && { position }), radius };
  const t = fitted(fit, position, width, height, natural);
  const [left, top] = [Math.max(0, t.x), Math.max(0, t.y)];
  const clip = { x: left, y: top, width: Math.min(width, t.x + t.width) - left, height: Math.min(height, t.y + t.height) - top, radius };
  const inner = { ...node, x: -t.width / 2, y: -t.height / 2, width: t.width, height: t.height, fit: "fill" };
  const moved = { type: "group", x: t.x + t.width / 2 + dx * t.width, y: t.y + t.height / 2 + dy * t.width, rotate, scale, children: [inner] };
  return { type: "group", x, y, clip, children: [moved] };
}
