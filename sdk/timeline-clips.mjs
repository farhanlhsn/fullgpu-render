// De una composición a los planos de un editor de vídeo (`fullgpu timeline`): qué vídeos, fotos y sonidos puede llevar tal cual, con su
// posición, su opacidad y sus keyframes, y qué hay que pintar aparte como capas con transparencia. Se compila entera sin pintar nada
// y se mira cada fotograma: quien escribe el proyecto da igual (SDK o React), solo cuentan los dibujos.
import { hash } from "node:crypto";
import { basename } from "node:path";
import { bitmapStore } from "./bitmap.mjs";
import { parseColor } from "./color.mjs";
import { LAYER, compile } from "./compose.mjs";
import { turnAbout } from "./extent.mjs";
import * as mat from "./matrix.mjs";

/** Fotogramas que tiene que durar, por lo menos, el trozo editable de un vídeo que antes o después hay que pintar aparte. */
const WORTH = 12;
/** Parte del lienzo que tiene que llegar a tapar una foto para ser un plano y no parte de su capa. */
const BIG = 0.5;
/** Cuánto pueden apartarse los keyframes de la posición (px), el tamaño, la opacidad y los grados que hubo de verdad. */
const EPS = { center: 0.25, scale: 5e-4, opacity: 2e-3, rotation: 0.02, crop: 2e-4, volume: 1e-3 };

const clear = (d) => (d.opacity ?? 1) <= 0;
const isMedia = (d) => d.kind === "video" || d.kind === "image" || (d.kind === "paint" && d.image != null);
const holds = (draws, test) => draws.some((d) => test(d) || holds(insides(d), test));
/** Los dibujos que lleva otro dentro. */
const insides = (d) => [d.draws, d.before, d.after, d.matte?.draws, d.text && typeof d.text === "object" ? [d.text] : null].flatMap((l) => l ?? []);
const videosOf = (draws) => draws.flatMap((d) => (d.kind === "video" ? [d] : videosOf(insides(d))));

/** Si mira lo que tiene detrás: lo que se mezcla con ello o lo desenfoca. */
function looksBehind(d) {
  if (d.kind !== "group") return false;
  if (d.blend || d.backdrop) return true;
  return !(d.isolate || d.blur || d.filters || d.mask || d.matte || (d.opacity ?? 1) < 1) && d.draws.some(looksBehind);
}

/** Un group del que se puede sacar lo que lleva dentro: solo gira, recorta en recto o da opacidad. */
const opens = (d) => !(d.matrix || d.mask || d.matte || d.filters || d.blur || d.backdrop || d.blend) && !(((d.opacity ?? 1) < 1 || d.isolate) && d.draws.some(looksBehind));

/**
 * Los trozos de un fotograma, de abajo arriba: { kind: "video" | "image" | "draw", draws, opacity, group, layer, behind, media, turn, clips }.
 * Cada vídeo y cada imagen es un trozo; lo demás que va seguido en la misma capa, uno solo. `opacity` y `group`: lo que falta por aplicar a
 * `draws`, y el group del que viene. Solo depende de los dibujos: el mismo fotograma, compilado otra vez, da los mismos.
 */
export function piecesOf(draws) {
  const out = [];
  const visit = (list, ctx) => {
    for (const [i, d] of list.entries()) {
      if (clear(d)) continue;
      const layer = d[LAYER] ?? ctx.layer;
      const inner = { layer, opacity: ctx.opacity, group: ctx.group, turn: ctx.turn, clips: ctx.clips, shell: ctx.shell };
      if (d.kind === "group" && opens(d) && holds(d.draws, isMedia) && !alone(d)) {
        const { opacity = 1, isolate, draws: own, ...shape } = d;
        if (opacity < 1) Object.assign(inner, { opacity: ctx.opacity * opacity, group: `${ctx.group}/${i}` });
        if (d.clip) inner.clips = [...ctx.clips, { ...d.clip, turn: d.rotate ? turned(ctx.turn, d.rotate) : ctx.turn }];
        if (d.rotate) inner.turn = turned(ctx.turn, d.rotate);
        if (d.rotate || d.clip) inner.shell = (own) => ctx.shell([{ ...shape, draws: own }]);
        visit(own, inner);
        continue;
      }
      const seen = videosOf([d]);
      const video = d.kind === "video" ? d : alone(d) ? seen[0] : null;
      const kind = video ? "video" : isMedia(d) ? "image" : "draw";
      const piece = { kind, layer, opacity: ctx.opacity, group: ctx.group, turn: ctx.turn, clips: ctx.clips, media: video ?? (kind === "image" ? d : null), plain: d === video || kind === "image", mixed: !video && seen.length > 0, behind: looksBehind(d), draws: ctx.shell([d]) };
      const last = out.at(-1);
      if (kind === "draw" && last?.kind === "draw" && !piece.behind && !last.behind && !piece.mixed && !last.mixed && last.layer === layer && last.group === piece.group && last.shell === ctx.shell) last.draws.push(...piece.draws);
      else out.push(Object.assign(piece, { shell: ctx.shell }));
    }
  };
  visit(draws, { layer: null, opacity: 1, group: "", turn: null, clips: [], shell: (own) => own });
  return out;
}

const turned = (turn, [angle, x, y]) => ({ angle: (turn?.angle ?? 0) + angle, m: mat.compose(turn?.m ?? mat.FLAT, turnAbout(angle, x, y)) });

/** Si lo único que se ve en un dibujo es un vídeo: con un filtro, unas esquinas o un recorte. */
function alone(d) {
  if (d.kind !== "group" || d.backdrop || d.blend || d.matte) return false;
  if (d.draws.length !== 1) return false;
  const [own] = d.draws;
  // Lo que se puede sacar de su group se saca: aquí solo lo que hace falta pintar aparte.
  if (own.kind === "video") return !opens(d);
  return own.kind === "group" && (alone(own) || (!opens(d) && opens(own) && own.draws.length === 1 && own.draws[0].kind === "video"));
}

const within = (a, b, by = 0.5) => a[0] >= b[0] - by && a[1] >= b[1] - by && a[2] <= b[2] + by && a[3] <= b[3] + by;
const sides = ([x, y, w, h]) => [x, y, x + w, y + h];
const cross = (a, b) => [Math.max(a[0], b[0]), Math.max(a[1], b[1]), Math.min(a[2], b[2]), Math.min(a[3], b[3])];
const empty = (b) => !(b[2] - b[0] > 1e-3 && b[3] - b[1] > 1e-3);

/**
 * Dónde pondría un editor un vídeo o una imagen de w x h: { center: [x, y] px desde el centro del lienzo, scale, rotation, crop, area }, o
 * { why } si no sabe ponerlo así.
 */
function placeOf({ media: d, plain, turn, clips }, { w, h }, [W, H]) {
  if (!plain) return { why: "effects" };
  if (d.radius > 0.5 || d.radii) return { why: "rounded corners" };
  if (d.kind === "paint" && (d.border || d.gradient || d.under || d.step || d.shadow || d.text)) return { why: "borders" };
  if (d.softness != null && d.softness !== 1) return { why: "soft edges" };
  const box = d.quad ?? d.rect;
  const [u0, v0, u1, v1] = d.uv ?? [0, 0, 1, 1];
  // La imagen entera, y lo que se ve de ella.
  const whole = d.tile ?? [box[0] - (u0 * box[2]) / (u1 - u0), box[1] - (v0 * box[3]) / (v1 - v0), box[2] / (u1 - u0), box[3] / (v1 - v0)];
  const [sx, sy] = [whole[2] / w, whole[3] / h];
  if (!(sx > 0 && sy > 0) || Math.abs(sx / sy - 1) > 5e-3) return { why: "stretched" };
  const full = sides(whole);
  let seen = cross(full, sides(box));
  const canvas = [0, 0, W, H];
  for (const clip of clips) {
    const rect = sides(clip.rect);
    // Lo que tapa el lienzo entero no recorta nada, gire lo que gire dentro.
    if (!clip.turn && within(canvas, rect)) continue;
    if (clip.turn !== turn) return { why: "a rotated crop" };
    if (clip.radius > 0.5 || clip.radii) return { why: "rounded corners" };
    seen = cross(seen, rect);
  }
  if (empty(seen)) return { why: "nothing" };
  // Lo que se quita fuera del lienzo no hace falta quitarlo.
  const shown = turn ? full : cross(full, canvas);
  const cut = [seen[0] - shown[0] > 0.5, seen[1] - shown[1] > 0.5, shown[2] - seen[2] > 0.5, shown[3] - seen[3] > 0.5];
  const [fw, fh] = [whole[2], whole[3]];
  const crop = cut.some(Boolean) ? [(seen[0] - full[0]) / fw, (seen[1] - full[1]) / fh, (full[2] - seen[2]) / fw, (full[3] - seen[3]) / fh].map((v, i) => (cut[i] ? v : 0)) : null;
  let [cx, cy] = [whole[0] + fw / 2, whole[1] + fh / 2];
  if (turn) [cx, cy] = [0, 3].map((i) => turn.m[i] * cx + turn.m[i + 1] * cy + turn.m[i + 2]);
  const inside = cross(seen, canvas);
  return { center: [cx - W / 2, cy - H / 2], scale: (sx + sy) / 2, rotation: ((turn?.angle ?? 0) * 180) / Math.PI, crop, area: turn ? 1 : empty(inside) ? 0 : ((inside[2] - inside[0]) * (inside[3] - inside[1])) / (W * H), covers: !turn && !crop && within(canvas, full, 0.01) };
}

/** Lo que hay que pintar de unos trozos: { draws, opacity }. La opacidad queda fuera si es la misma para todo. */
export function bake(parts) {
  const [{ opacity, group }] = parts;
  if (parts.every((p) => p.group === group)) {
    const draws = parts.flatMap((p) => p.draws);
    if (draws.length > 1 || !(draws[0].opacity < 1) || looksBehind(draws[0])) return { draws, opacity };
    return { draws: [{ ...draws[0], opacity: 1 }], opacity: opacity * draws[0].opacity };
  }
  return { draws: parts.flatMap((p) => (p.opacity < 1 ? [{ kind: "group", draws: p.draws, opacity: p.opacity }] : p.draws)), opacity: 1 };
}

/** Los fotogramas de `values` (uno por fotograma, desde `from`) que bastan para seguirlos con rectas: [[f, v], ...], o el valor si no cambia. */
export function keyframes(values, from, eps) {
  const list = (v) => (Array.isArray(v) ? v : [v]);
  const first = list(values[0]);
  if (values.every((v) => list(v).every((x, i) => Math.abs(x - first[i]) <= eps))) return values[0];
  const out = [[from, values[0]]];
  let at = 0;
  let cone = first.map(() => [-Infinity, Infinity]);
  for (let i = 1; i < values.length; i++) {
    const slopes = (j, by) => list(values[j]).map((v, k) => (v + by - list(values[at])[k]) / (j - at));
    if (slopes(i, 0).some((s, k) => s < cone[k][0] || s > cone[k][1])) {
      at = i - 1;
      out.push([from + at, values[at]]);
      cone = first.map(() => [-Infinity, Infinity]);
    }
    const [lo, hi] = [slopes(i, -eps), slopes(i, eps)];
    cone = cone.map(([a, b], k) => [Math.max(a, lo[k]), Math.min(b, hi[k])]);
  }
  out.push([from + values.length - 1, values.at(-1)]);
  return out;
}

/** El `track` de una composición React (ver Sequence en react/remotion.mjs) con el que lo que se pinta sabe de qué <Sequence> es: LAYER. */
export function layerTrack(total, path) {
  const track = ({ kind, name, from, to, hidden }) => {
    if (hidden || (kind !== "sequence" && kind !== "loop")) return track;
    const [a, b] = [Math.max(0, from), Math.min(total, to)].map((v) => Math.round(v * 100) / 100);
    return layerTrack(total, [...(path ?? []), { key: `${keyOf(path)}/${name}@${a}+${Math.round((b - a) * 100) / 100}`, name, from: a, to: b }]);
  };
  track.layer = path;
  return track;
}

const seconds = (stream, f, fps) => stream.srcStartSec + ((f - stream.from) / fps) * stream.rate;
const named = (path) => path?.at(-1)?.name ?? "Graphics";
const keyOf = (path) => path?.at(-1)?.key ?? "";

/** Mira todos los fotogramas y apunta de cada uno sus trozos, sin los dibujos. */
async function survey(comp, { facts, compile: options, signal, onFrames }) {
  const { fps } = comp;
  const size = [comp.width, comp.height];
  const [streams, images, known] = [new Map(), new Map(), new Map()];
  const about = async (file) => {
    if (!known.has(file)) known.set(file, await facts(file));
    return known.get(file);
  };
  const frames = [];
  const paths = new Map(); // las listas de <Sequence>, que llegan nuevas en cada fotograma
  const path = (layer) => (layer ? (paths.has(keyOf(layer)) ? paths : paths.set(keyOf(layer), layer)).get(keyOf(layer)) : null);
  let audio = null;
  const opaque = (d) => {
    if ((d.opacity ?? 1) < 1) return false;
    const rect = d.quad ?? d.rect;
    if (d.kind === "group") return !["matrix", "rotate", "mask", "matte", "filters", "blur"].some((k) => d[k]) && (!d.clip || (within([0, 0, ...size], sides(d.clip.rect), 0.01) && !(d.clip.radius > 0))) && d.draws.some(opaque);
    if (!rect || !within([0, 0, ...size], sides(rect), 0.01) || d.radius > 0 || d.radii || d.shadow || d.tile) return false;
    if (d.kind === "shape") return !d.stroke && !(d.softness > 1) && !d.cutout && (d.gradient?.stops ?? [[0, ...d.color]]).every((s) => s[4] >= 1);
    if (d.kind === "paint") return !d.text && !d.image && !d.svg && !d.border && (d.gradient?.stops ?? [[0, ...(d.color ?? [0, 0, 0, 0])]]).every((s) => s[4] >= 1);
    if (d.kind === "image") return known.get(images.get(d.id))?.alpha === false;
    return d.kind === "video" && (streams.get(d.source).opaque || known.get(streams.get(d.source).file)?.alpha === false);
  };
  /** Lo que se ve en unos dibujos, para saber si cambia: con el momento de sus vídeos. */
  const lookOf = (draws, f) => hash("md5", JSON.stringify(draws, (k, v) => {
    if (k !== "source" || !streams.has(v)) return v;
    const s = streams.get(v);
    return `${s.file}@${s.times ? s.times[Math.min(f - s.from, s.times.length - 1)] : seconds(s, f, fps)}`;
  }));

  const look = async (draws, f) => {
    const pieces = [];
    for (const p of piecesOf(draws)) {
      const own = { kind: p.kind, layer: path(p.layer), opacity: p.opacity, group: p.group, behind: p.behind, mixed: p.mixed };
      for (const d of holdsFiles(p.draws)) {
        const file = d.kind === "video" ? streams.get(d.source).file : images.get(d.image ?? d.id);
        if (file) await about(file);
      }
      if (p.kind === "video") {
        const stream = streams.get(p.media.source);
        const { file } = stream;
        const fact = await about(file);
        const at = placeOf(p, fact, size);
        const time = stream.times ? null : seconds(stream, f, fps);
        const why = !fact.editable ? (fact.why ?? "format") : stream.times || !(stream.rate > 0) ? "speed" : stream.smooth ? "smooth slow motion" : stream.raw ? "raw colors" : stream.opaque && fact.alpha ? "ignored transparency" : at.why ?? (time > (fact.seconds ?? Infinity) - 1e-3 ? "end" : null);
        Object.assign(own, { source: p.media.source, file, rate: stream.rate, time, why, at: why ? null : at, own: p.media.opacity });
      } else if (p.kind === "image") {
        const file = images.get(p.media.image ?? p.media.id);
        const fact = file && (await about(file));
        const at = fact?.w ? placeOf(p, fact, size) : { why: "pixels" };
        Object.assign(own, { source: file ?? null, file, why: at.why ?? (fact.editable ? null : "format"), at: at.why ? null : at, own: p.media.opacity });
      }
      own.covers = p.draws.some(opaque) || (own.at?.covers && known.get(own.file)?.alpha === false);
      own.look = lookOf(p.draws, f);
      // Con un solo dibujo, su opacidad también se puede dejar fuera: ver bake().
      if (p.draws.length === 1 && p.draws[0].opacity < 1 && !p.behind) {
        own.one = p.draws[0].opacity;
        const [d] = p.draws;
        own.solid = { look: lookOf([{ ...d, opacity: 1 }], f), covers: opaque({ ...d, opacity: 1 }) || own.covers };
      }
      if (p.kind !== "video") own.marks = marksOf(p.draws);
      pieces.push(own);
    }
    frames.push(pieces);
  };

  await compile(comp, {
    ...options, signal, alpha: true, layers: true, bitmaps: bitmapStore({ discard: true }),
    sink: async (part) => {
      for (const s of part.streams ?? []) streams.set(s.id, s);
      for (const i of part.images ?? []) if (!i.raw) images.set(i.id, i.file);
      for (const { draws } of part.frames ?? []) await look(draws, frames.length);
      if (part.frames) onFrames?.(frames.length);
      if (part.end) audio = part.audio;
    },
  });
  return { frames, audio, about };
}

const holdsFiles = (draws) => draws.flatMap((d) => [...(d.kind === "video" || isMedia(d) ? [d] : []), ...holdsFiles(insides(d))]);

/** A qué capa va cada trozo: la <Sequence> más de fuera que pinta algo suyo, sin contar las que duran todo. */
function layersOf(frames, total) {
  const seen = new Map(); // clave -> { path, frames, own }
  for (const [f, pieces] of frames.entries()) {
    for (const { layer, kind, big } of pieces) {
      for (let i = 1; i <= (layer?.length ?? 0); i++) {
        const key = layer[i - 1].key;
        if (!seen.has(key)) seen.set(key, { path: layer.slice(0, i), last: -1, frames: 0, own: false });
        const s = seen.get(key);
        if (s.last !== f) Object.assign(s, { last: f, frames: s.frames + 1 });
        if (i === layer.length && !(kind === "video" || big)) s.own = true;
      }
    }
  }
  // Una <Sequence> que empieza en otro sitio en cada fotograma no es una capa.
  const families = Map.groupBy(seen.values(), ({ path }) => `${keyOf(path.slice(0, -1))}>${path.at(-1).name}`);
  for (const all of families.values()) if (all.length >= 8 && all.reduce((n, s) => n + s.frames, 0) <= 2 * all.length) for (const s of all) s.fleeting = true;
  const chosen = new Map([[null, null]]);
  return (layer) => {
    if (!chosen.has(layer)) {
      const lasting = [];
      for (let i = 1; i <= layer.length; i++) {
        const s = seen.get(layer[i - 1].key);
        if (s.fleeting) break;
        lasting.push(s);
      }
      const whole = ({ path }) => path.at(-1).from <= 0 && path.at(-1).to >= total;
      const pick = lasting.find((s) => s.own && !whole(s)) ?? lasting.findLast((s) => s.own);
      chosen.set(layer, pick?.path ?? null);
    }
    return chosen.get(layer);
  };
}

/** Las señas de unos dibujos, para reconocerlos en el fotograma siguiente aunque se hayan movido. */
const marksOf = (draws) => draws.flatMap((d) => [d.id ?? d.image ?? d.svg?.id ?? (insides(d).length ? null : `${d.kind}:${d.color ?? ""}:${(d.rect ?? []).slice(2).map(Math.round)}`), ...marksOf(insides(d))]).filter(Boolean);

/**
 * Qué trozo de una capa en un fotograma (`before`) es cada uno de los del siguiente (`now`): el índice, o -1. Los dos van en orden y se
 * emparejan sin cruzarse, los que más se parecen: { marks, below, above }, con la clave de lo que tienen justo debajo y encima.
 */
function matched(before, now) {
  const near = (a, b) => (a != null && a === b ? 1 : 0);
  const score = (a, b) => 4 * b.marks.filter((m) => a.marks.includes(m)).length + near(a.below, b.below) + near(a.above, b.above) + (before.length === 1 && now.length === 1 && a.below === b.below && a.above === b.above ? 1 : 0);
  const best = Array.from({ length: before.length + 1 }, () => Array(now.length + 1).fill(0));
  for (let i = before.length - 1; i >= 0; i--) for (let j = now.length - 1; j >= 0; j--) best[i][j] = Math.max(best[i + 1][j], best[i][j + 1], score(before[i], now[j]) + best[i + 1][j + 1]);
  const out = now.map(() => -1);
  for (let i = 0, j = 0; i < before.length && j < now.length; ) {
    const own = score(before[i], now[j]);
    if (own > 0 && best[i][j] === own + best[i + 1][j + 1]) out[j++] = i++;
    else if (best[i][j] === best[i + 1][j]) i++;
    else j++;
  }
  return out;
}

/** Los trozos de cada fotograma, juntos en lo que será cada plano: { key, kind, name, parts: [índices], at, opacity, look, covers }. */
function entriesOf(frames, total) {
  // Una foto es un plano si llega a taparlo casi todo y siempre se puede poner como tal.
  const photos = new Map();
  const nth = (counts, key) => (counts.set(key, (counts.get(key) ?? -1) + 1), `${key}#${counts.get(key)}`);
  for (const pieces of frames) {
    const counts = new Map();
    for (const p of pieces) {
      if (p.kind === "draw") continue;
      p.key = nth(counts, p.kind === "video" ? `v:${p.source}` : `i:${keyOf(p.layer)}:${p.source}`);
      if (p.kind !== "image") continue;
      const own = photos.get(p.key) ?? { area: 0, fine: true };
      photos.set(p.key, { area: Math.max(own.area, p.at?.area ?? 0), fine: own.fine && !p.why });
    }
  }
  for (const pieces of frames) for (const p of pieces) if (p.kind === "image") p.big = photos.get(p.key).fine && photos.get(p.key).area >= BIG;
  const layerOf = layersOf(frames, total);

  // Los trozos editables de un vídeo que duran muy poco van con lo que se pinta a su lado.
  const runs = new Map();
  for (const [f, pieces] of frames.entries()) {
    for (const p of pieces) {
      if (p.kind !== "video") continue;
      if (!runs.has(p.key)) runs.set(p.key, []);
      const all = runs.get(p.key);
      const last = all.at(-1);
      if (last && last.to === f && last.fine === !p.why) (last.to = f + 1), last.pieces.push(p);
      else all.push({ from: f, to: f + 1, fine: !p.why, pieces: [p] });
    }
  }
  for (const all of runs.values()) {
    for (const [i, r] of all.entries()) {
      const beside = [all[i - 1]?.to === r.from ? all[i - 1] : null, all[i + 1]?.from === r.to ? all[i + 1] : null].filter(Boolean);
      // Si lo de al lado es solo que el archivo se ha acabado, no.
      if (r.fine && r.to - r.from < WORTH && beside.some((b) => b.pieces.some((p) => p.why && p.why !== "end"))) for (const p of r.pieces) p.brief = true;
    }
  }

  let before = new Map(); // capa -> sus trozos en el fotograma anterior
  let count = 0;
  return frames.map((pieces) => {
    const out = [];
    const last = pieces.findLastIndex((p) => p.behind);
    if (last >= 0) {
      const own = pieces.slice(0, last + 1);
      const blender = own.filter((p) => p.behind).at(-1);
      out.push({ key: "flat", kind: "layer", flat: true, name: named(layerOf(blender.layer)), parts: own.map((_, i) => i), opacity: 1, look: own.map((p) => `${p.look}${p.opacity}`).join(), covers: true });
    }
    for (const [i, p] of pieces.entries()) {
      if (i <= last) continue;
      const native = (p.kind === "video" && !p.why && !p.brief) || p.big;
      if (native) {
        out.push({ key: p.key, kind: p.kind === "video" ? "video" : "photo", name: basename(p.file), file: p.file, parts: [i], at: p.at, time: p.time, rate: p.rate, opacity: p.opacity * p.own, group: p.group, covers: p.covers });
        continue;
      }
      if (p.kind === "video") {
        const one = p.one ?? 1;
        out.push({ key: p.key, kind: "layer", name: basename(p.file), parts: [i], opacity: p.opacity * one, look: p.solid?.look ?? p.look, covers: p.solid?.covers ?? p.covers, why: p.why ?? "brief", video: p.file });
        continue;
      }
      const layer = layerOf(p.layer);
      const key = `${p.mixed ? "m" : "l"}:${keyOf(layer)}`;
      const under = out.at(-1);
      if (under?.layered === key) under.pieces.push(p), under.parts.push(i);
      else out.push({ layered: key, key: null, kind: "layer", name: named(layer), parts: [i], pieces: [p] });
    }
    const sections = new Map();
    for (const [i, e] of out.entries()) {
      if (!e.pieces) continue;
      if (!sections.has(e.layered)) sections.set(e.layered, []);
      sections.get(e.layered).push({ e, marks: e.pieces.flatMap((p) => p.marks), below: out[i - 1]?.key ?? out[i - 1]?.layered, above: out[i + 1]?.key ?? out[i + 1]?.layered });
    }
    for (const [key, now] of sections) for (const [j, i] of matched(before.get(key) ?? [], now).entries()) now[j].e.key = i < 0 ? `${key}#${count++}` : before.get(key)[i].e.key;
    before = sections;
    for (const e of out) {
      if (!e.pieces) continue;
      const [{ group, opacity }] = e.pieces;
      const same = e.pieces.every((p) => p.group === group);
      const lone = same && e.pieces.length === 1 && e.pieces[0].solid;
      e.opacity = lone ? opacity * e.pieces[0].one : same ? opacity : 1;
      e.look = lone ? lone.look : e.pieces.map((p) => (same ? p.look : `${p.look}${p.opacity}`)).join();
      e.covers = lone ? lone.covers : e.pieces.some((p) => p.covers && (same || p.opacity >= 1));
      if (e.key.startsWith("m:")) e.why = "effects";
      delete e.pieces;
      delete e.layered;
    }
    return out;
  });
}

/** Planos: los fotogramas seguidos de cada cosa. Si dos cambian de orden, se cortan todos ahí. */
function clipsOf(entries) {
  const clips = [];
  const over = new Map(); // plano -> los que van justo encima en algún fotograma
  const reaches = (a, b, seen = new Set()) => a === b || (!seen.has(a) && (seen.add(a), [...(over.get(a) ?? [])].some((n) => reaches(n, b, seen))));
  let active = new Map();
  for (const [f, list] of entries.entries()) {
    const open = (e) => {
      const c = { key: e.key, kind: e.kind, name: e.name, from: f, to: f, frames: [], ...(e.file && { file: e.file, rate: e.rate, start: e.time }), ...(e.flat && { flat: true }) };
      over.set(c, new Set());
      clips.push(c);
      return c;
    };
    const continues = (c, e) => c && c.to === f && c.kind === e.kind && (e.kind === "layer" || c.file === e.file);
    let now = list.map((e) => (continues(active.get(e.key), e) ? active.get(e.key) : null));
    const chain = now.filter(Boolean);
    if (chain.some((c, i) => i && !over.get(chain[i - 1]).has(c) && reaches(c, chain[i - 1]))) now = now.map(() => null);
    now = now.map((c, i) => c ?? open(list[i]));
    for (const [i, c] of now.entries()) {
      if (i) over.get(now[i - 1]).add(c);
      c.to = f + 1;
      c.frames.push(list[i]);
    }
    active = new Map(now.map((c) => [c.key, c]));
  }
  return clips;
}

/** Si la opacidad de un plano sube en línea recta de 0 a 1 desde que se ve: el fotograma en que ya está del todo, o null. */
function fadesIn({ frames, from }) {
  const n = frames.findIndex((e) => e.opacity >= 0.999);
  if (n < 2) return null;
  const [first, last] = [frames[0].opacity, frames[n - 1].opacity];
  const slope = (last - first) / (n - 1);
  // Lleva como mucho un fotograma de retraso en cada punta: el del 0, que no se ve, y el del 1.
  if (!(slope > 0) || first / slope > 1.5 || Math.abs((1 - last) / slope - 0.5) > 1) return null;
  return frames.slice(0, n).every((e, i) => Math.abs(e.opacity - first - i * slope) < 0.02) ? from + n : null;
}

/**
 * Fundidos entre dos escenas: los planos que entran a la vez subiendo de 0 a 1 mientras los de debajo, que se acaban justo entonces, quedan
 * tapados. Devuelve de cada uno { from, to, in: [planos], out: [planos], pairs: [[sale, entra]] }, de abajo arriba.
 */
function dissolvesOf(clips) {
  const out = [];
  const place = (c, f) => c.frames[f - c.from].place;
  for (const [from, all] of Map.groupBy(clips.filter((c) => c.from > 0), (c) => c.from)) {
    for (const [to, coming] of Map.groupBy(all, fadesIn)) {
      if (to == null) continue;
      coming.sort((a, b) => place(a, from) - place(b, from));
      const [bottom] = coming;
      const under = clips.filter((c) => c.from < to && c.to > from && !coming.includes(c) && place(c, Math.max(c.from, from)) < place(bottom, Math.max(c.from, from)));
      if (!bottom.frames.slice(0, to - from).every((e) => e.covers) || under.some((c) => c.from >= from || c.leaving || c.entered > from)) continue;
      under.sort((a, b) => place(a, from) - place(b, from));
      // Lo que sigue por debajo cuando ya está tapado, si lo que se acaba lo tapaba ya, puede quedarse donde está.
      const leaving = under.filter((c) => c.to <= to);
      const ending = leaving.filter((c) => c.to === to);
      if (!ending.length || (leaving.length < under.length && (under.indexOf(ending[0]) < under.length - leaving.length || !ending[0].frames.slice(from - ending[0].from).every((e) => e.covers && e.opacity >= 0.999)))) continue;
      const pairs = coming.slice(0, ending.length).map((c, i) => [ending[i], c]);
      for (const c of leaving) c.leaving = true;
      for (const c of coming) c.entered = to;
      out.push({ from, to, in: coming, out: leaving, pairs });
    }
  }
  return out;
}

/** Las pistas, de abajo arriba: cada plano va encima de lo que tapa, y los que se funden, en la misma. */
function tracksOf(clips, entries, dissolves) {
  const boss = new Map(clips.map((c) => [c, c]));
  const root = (c) => (boss.get(c) === c ? c : root(boss.get(c)));
  for (const { pairs } of dissolves) for (const [a, b] of pairs) boss.set(root(b), root(a));
  const over = new Map(clips.map((c) => [root(c), new Set()]));
  const at = new Map(clips.map((c) => [c, c.from]));
  const live = entries.map(() => []);
  for (const c of clips) for (let f = c.from; f < c.to; f++) live[f].push(c);
  for (const [f, own] of live.entries()) {
    own.sort((a, b) => a.frames[f - at.get(a)].place - b.frames[f - at.get(b)].place);
    const d = dissolves.find((x) => f >= x.from && f < x.to);
    for (const list of d ? [own.filter((c) => !d.in.includes(c)), own.filter((c) => !d.out.includes(c))] : [own]) for (const [i, c] of list.entries()) if (i) over.get(root(list[i - 1])).add(root(c));
  }
  const levels = new Map();
  const below = new Map([...over.keys()].map((c) => [c, []]));
  for (const [a, all] of over) for (const b of all) below.get(b).push(a);
  const open = new Set();
  const level = (c) => {
    if (levels.has(c)) return levels.get(c);
    if (open.has(c)) return null; // dan la vuelta: ver quien llama
    open.add(c);
    let n = 0;
    for (const b of below.get(c)) {
      const l = level(b);
      if (l == null) return null;
      n = Math.max(n, l + 1);
    }
    levels.set(c, n);
    return n;
  };
  const tracks = [];
  for (const c of clips) {
    const n = level(root(c));
    if (n == null) return null;
    (tracks[n] ??= []).push(c);
  }
  return tracks.map((t) => t.sort((a, b) => a.from - b.from));
}

const WHY = {
  format: "its format, which editors do not open",
  speed: "a speed that changes",
  end: "its last picture, which stays on screen after the file ends",
  brief: "effects",
};

/** Los sonidos: { kind: "sound" | "mix", name, from, to, ... } en pistas. Un "mix" lo tiene que hacer el motor. */
async function soundsOf(audio, video, { fps, frames, about }) {
  const all = [];
  for (const [i, c] of (audio?.clips ?? []).entries()) {
    const file = c.file ?? audio.file;
    const [begin, end] = [c.fromSec * fps, Math.min(frames, (c.fromSec + c.durationSec) * fps)];
    const from = Math.round(begin);
    const fact = await about(file);
    const lasts = fact.soundSeconds ?? fact.seconds ?? Infinity;
    const loud = Array.isArray(c.volume) ? c.volume.map(([, v]) => v) : [c.volume ?? 1];
    const why = (fact.soundEditable ?? fact.editable) === false ? "format"
      : c.effects || c.denoise || c.loudness != null ? "effects" : c.duck ? "ducking" : c.times || (c.rate ?? 1) !== 1 ? "speed" : !(fact.channels >= 1 && fact.channels <= 2) ? "channels"
      : Math.abs(begin - from) > 0.02 ? "timing" : Math.max(...loud) > 3.98 ? "volume" : c.srcStartSec + 1e-3 >= lasts ? "end" : null;
    const own = { name: basename(file), index: i, clip: c, file };
    if (why) {
      all.push({ ...own, kind: "mix", from: Math.floor(begin + 1e-6), to: Math.ceil(end - 1e-6), channels: 2, why });
      continue;
    }
    // El archivo puede acabarse antes: lo que sigue es silencio.
    const to = Math.max(from + 1, Math.min(Math.round(end), from + Math.ceil((lasts - c.srcStartSec) * fps - 1e-6)));
    const volume = Array.isArray(c.volume) ? c.volume.map(([s, v]) => [from + Math.round(s * fps), v]).filter(([f], j, l) => f < to && f !== l[j + 1]?.[0]) : (c.volume ?? 1);
    all.push({ ...own, kind: "sound", from, to, start: c.srcStartSec, rate: 1, channels: fact.channels, volume: Array.isArray(volume) && volume.length === 1 ? volume[0][1] : volume });
  }
  // El sonido de un vídeo, con su imagen.
  const taken = new Set();
  for (const s of all) {
    const own = s.kind === "sound" && video.find((v) => v.kind === "video" && !taken.has(v) && v.file === s.file && v.from === s.from && v.to === s.to && v.rate === 1 && Math.abs(v.start - s.start) < 0.5 / fps);
    if (own) taken.add((s.linked = own));
  }
  const tracks = [];
  for (const s of all.toSorted((a, b) => a.from - b.from)) {
    const free = tracks.find((t) => t.channels === s.channels && t.list.at(-1).to <= s.from);
    if (free) free.list.push(s);
    else tracks.push({ channels: s.channels, list: [s] });
  }
  return tracks.map((t) => t.list);
}

/**
 * Los planos de una composición, en pistas de abajo arriba: { video: [[plano]], audio: [[sonido]], warnings }. `facts(archivo)`: lo que se
 * sabe de un archivo ({ editable, w, h, fps, seconds, channels, alpha }); `compile`: sus opciones (mediaRoot, probe, measure...).
 *
 * Un plano es { kind, name, from, to, opacity, ... }: "video" (`file`, `start` en segundos del archivo, `rate`), "photo" (`file`), "still" (una
 * imagen que hay que pintar) o "layer" (un vídeo que hay que pintar). `draw(fotograma, dibujos)` da, de los de ese fotograma compilado otra
 * vez, los suyos. Lo que cambia viene en keyframes: [[fotograma, valor], ...]. `dissolve`: fotogramas de su fundido con el anterior.
 */
export async function planTimeline(comp, { facts, compile: options = {}, signal, onFrames } = {}) {
  const { fps, durationInFrames: total } = comp;
  const { frames, audio, about } = await survey(comp, { facts, compile: options, signal, onFrames });
  const entries = entriesOf(frames, total);
  for (const list of entries) for (const [i, e] of list.entries()) e.place = i;
  const clips = clipsOf(entries);
  let dissolves = dissolvesOf(clips);
  let tracks = tracksOf(clips, entries, dissolves);
  if (!tracks) tracks = tracksOf(clips, entries, (dissolves = []));

  const [r, g, b, a] = parseColor(comp.background ?? "transparent");
  const filled = (color) => ({ kind: "shape", rect: [0, 0, comp.width, comp.height], quad: [0, 0, comp.width, comp.height], radius: 0, softness: 1, color, opacity: 1 });

  const warnings = new Set();
  const span = (c) => `${c.name}, frames ${c.from}-${c.to - 1}`;
  for (const d of dissolves) {
    const sink = new Set(d.pairs.map(([, b]) => b));
    for (const [, b] of d.pairs) b.dissolve = d.to - d.from;
    for (const c of d.in) if (sink.has(c)) for (let f = d.from; f < d.to; f++) c.frames[f - c.from] = { ...c.frames[f - c.from], opacity: 1 };
    // Lo que sale y no tiene pareja se desvanece por su cuenta.
    for (const c of d.out) if (!d.pairs.some(([a]) => a === c)) for (let f = d.from; f < c.to; f++) c.frames[f - c.from] = { ...c.frames[f - c.from], opacity: c.frames[f - c.from].opacity * (1 - (f - d.from + 1) / (d.to - d.from + 1)) };
    if (d.in.length > 1 || d.out.length > 1) warnings.add("a fade between two scenes is a cross dissolve on each track: where graphics are over a video, the video shows through them a bit more than in the render");
  }
  const groups = new Map();
  for (const c of clips) {
    const { frames: all, from } = c;
    const curve = (of, eps) => keyframes(all.map(of), from, eps);
    c.opacity = curve((e) => (e.opacity > 0.9995 ? 1 : e.opacity), EPS.opacity);
    if (c.kind === "video" || c.kind === "photo") {
      c.center = curve((e) => e.at.center, EPS.center);
      if (!Array.isArray(c.center[0])) c.center = c.center.map((v) => (Math.abs(v) < 1e-3 ? 0 : v));
      c.scale = curve((e) => e.at.scale, EPS.scale);
      c.rotation = curve((e) => e.at.rotation, EPS.rotation);
      c.crop = all.some((e) => e.at.crop) ? curve((e) => e.at.crop ?? [0, 0, 0, 0], EPS.crop) : null;
      if (c.kind === "photo") Object.assign(c, { start: 0, rate: 1 });
    } else {
      Object.assign(c, { center: [0, 0], scale: 1, rotation: 0, crop: null, start: 0, rate: 1 });
      if (all.every((e) => e.look === all[0].look)) c.kind = "still";
      c.opaque = c.flat || all.every((e) => e.covers);
      const parts = all.map((e) => e.parts);
      c.draw = (f, draws) => {
        const pieces = piecesOf(draws);
        const own = parts[f - from].map((i) => pieces[i]);
        // Lo que se mezcla con lo de detrás se pinta entero, con sus opacidades.
        return c.flat ? [filled([r / 255, g / 255, b / 255, 1].map((v, i) => (i < 3 ? v * a : v))), ...own.flatMap((p) => (p.opacity < 1 ? [{ kind: "group", draws: p.draws, opacity: p.opacity }] : p.draws))] : bake(own).draws;
      };
      if (c.flat) warnings.add(`${span(c)}: what blends with the picture behind it (blend modes, backdrop filters) is rendered together with that picture`);
      for (const { video, why } of all) if (video) groups.set(`${video}|${why}`, { video, why, from: Math.min(groups.get(`${video}|${why}`)?.from ?? Infinity, from), to: Math.max(groups.get(`${video}|${why}`)?.to ?? 0, c.to) });
      if (c.key.startsWith("m:")) warnings.add(`${span(c)}: it has a video inside an effect or a transition, so they are rendered together`);
    }
    for (const k of ["frames", "leaving", "entered", "key"]) delete c[k];
  }
  const said = Map.groupBy(groups.values(), (g) => g.video);
  for (const [video, all] of said) {
    const reasons = [...new Set(all.map((g) => WHY[g.why] ?? g.why))];
    warnings.add(`${basename(video)} is a rendered layer in frames ${Math.min(...all.map((g) => g.from))}-${Math.max(...all.map((g) => g.to)) - 1}, because of ${reasons.join(" and ")}`);
  }

  // El fondo, si llega a verse. Negro es lo que hay en un editor cuando no hay nada.
  if (a > 0 && r + g + b > 0 && !entries.every((list) => list.some((e) => e.covers && e.opacity >= 0.999))) {
    tracks.unshift([{ kind: "still", name: "Background", from: 0, to: total, start: 0, rate: 1, center: [0, 0], scale: 1, rotation: 0, crop: null, opacity: 1, opaque: a >= 1, draw: () => [filled([r / 255, g / 255, b / 255, a])] }]);
  }
  const sound = await soundsOf(audio, clips, { fps, frames: total, about });
  for (const s of sound.flat()) if (s.kind === "mix") warnings.add(`${s.name}: its sound is rendered to a file because of ${{ format: "its format", timing: "a start between two frames", channels: "its number of channels", volume: "its volume, over what editors allow", end: "its length" }[s.why] ?? s.why}`);
  if (!tracks.length && !sound.length) throw new Error("there is nothing to see or hear in this composition");
  return { video: tracks, audio: sound, sounds: audio, warnings: [...warnings] };
}
