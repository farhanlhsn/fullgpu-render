// Fondos, bordes, esquinas, sombras y contornos de CSS -> nodos rect e image del SDK. Lo que no se sabe pintar lanza un error
// con el nombre de la propiedad (el layout lo convierte en un aviso) o llama a `warn`, y se sigue sin ello.
import { along, angle, color, corners, four, isLength, length, inPixels, mixing, pixelSpan, resolve, splitTop } from "./css.mjs";
import { mix, mixSpaces, wideColor } from "../color.mjs";
import { allCorners, cornersOf, grown, MAX_STOPS } from "../paint.mjs";

const SIDES = ["Top", "Right", "Bottom", "Left"];

/** Largo en px de un valor que no admite %; `what` sale en el error. */
function px(v, ts) {
  const l = length(v, ts);
  if (typeof l !== "number") throw new Error(`length "${v}" is not supported here (no percentages)`);
  return l;
}

/** Color listo para el SDK: currentColor es el del texto. Uno que no se entiende es un error. */
function paintable(css, ts) {
  const s = String(css).trim();
  if (/currentcolor/i.test(s)) return `rgba(${color(s, ts.color).join(", ")})`;
  color(s);
  return s;
}

// ---------- Bordes ----------

const STYLES = new Set(["none", "hidden", "solid", "dashed", "dotted", "double", "groove", "ridge", "inset", "outset"]);
const THICKNESS = { thin: 1, medium: 3, thick: 5 };
const thickness = (v, ts) => Math.max(0, THICKNESS[v] ?? px(v, ts));
/** Chrome redondea un grosor hacia abajo a píxeles enteros, con uno como mínimo. */
const whole = (width) => inPixels(width, (v) => Math.max(1, Math.floor(v)));

/** `border: 2px solid red` (en cualquier orden) -> { width, style, color }, con lo que no diga en su valor inicial. */
export function line(v, ts) {
  const out = { width: 3, style: "none", color: "currentColor" };
  if (v === 0) return { ...out, width: 0 };
  for (const t of splitTop(String(v), " ")) {
    if (STYLES.has(t)) out.style = t;
    else if (t in THICKNESS || isLength(t)) out.width = thickness(t, ts);
    else out.color = t;
  }
  return out;
}

const LOGICAL = { Block: ["Top", "Bottom"], Inline: ["Left", "Right"], BlockStart: ["Top"], BlockEnd: ["Bottom"], InlineStart: ["Left"], InlineEnd: ["Right"] };

const RELIEF = new Set(["inset", "outset"]);
/** Color de un lado de un borde inset u outset, que Chrome aclara u oscurece para darle relieve. */
function shaded(css, dark) {
  const [r, g, b, a] = color(css);
  const far = (to) => (r - to) ** 2 + (g - to) ** 2 + (b - to) ** 2;
  if (!dark && far(255) <= 1200) return css; // ya es casi blanco
  const shift = (rgb, by) => {
    const v = Math.max(...rgb) / 255;
    return v ? rgb.map((c) => Math.round((c * Math.min(1, Math.max(0, v + by))) / v)) : [84, 84, 84];
  };
  const rgb = [r, g, b];
  // Lo casi negro se aclara por los dos lados.
  const out = far(0) > 3072 ? shift(rgb, dark ? -0.33 : 0.33) : dark ? shift(rgb, 0.33) : shift(shift(rgb, 0.33), 0.33);
  return `rgba(${out.join(", ")}, ${a})`;
}

/**
 * Lo que dice un estilo del borde de cada lado, { width, style, color }, leyendo las propiedades en el orden en que están escritas (un
 * atajo pisa lo de antes): [arriba, derecha, abajo, izquierda], o null si no dice nada.
 */
export function saidBorders(style, ts, warn = () => {}) {
  let sides = null;
  const set = (names, part, v) => {
    sides ??= Object.fromEntries(SIDES.map((s) => [s, { width: 3, style: "none", color: "currentColor" }]));
    for (const n of names) Object.assign(sides[n], typeof part === "string" ? { [part]: v } : part);
  };
  for (const [k, v] of Object.entries(style)) {
    if (!k.startsWith("border") || v == null) continue;
    const [, where = "", what = ""] = k.match(/^border(Top|Right|Bottom|Left|(?:Block|Inline)(?:Start|End)?)?(Width|Style|Color)?$/) ?? [null, null];
    if (where == null) continue; // borderRadius...
    const names = LOGICAL[where] ?? (where ? [where] : SIDES);
    try {
      if (!what) set(names, line(v, ts));
      else {
        const part = what.toLowerCase();
        const read = part === "width" ? (t) => thickness(t, ts) : (t) => t;
        if (where) set(names, part, read(v));
        else if (part === "color") splitTop(String(v), " ").length > 1 ? four(v).forEach((t, i) => set([SIDES[i]], part, t)) : set(SIDES, part, v);
        else four(v).forEach((t, i) => set([SIDES[i]], part, read(t)));
      }
    } catch (e) {
      warn(`${k}: ${e.message}`);
    }
  }
  return sides && SIDES.map((s) => sides[s]);
}

/** Borde de una caja como se pinta: { width, style, color } de cada lado. null si no hay ninguno. `warn(mensaje)` para lo que se pinta de otra manera. */
export function bordersOf(style, ts, warn = () => {}) {
  const all = saidBorders(style, ts, warn)?.map(({ width, style: look, color: c }, i) => {
    if (look === "none" || look === "hidden" || !STYLES.has(look) || !(width > 0)) return { width: 0, style: "solid", color: "transparent" };
    const out = { width: whole(width), style: look, color: "transparent" };
    try {
      out.color = paintable(c, ts);
    } catch (e) {
      warn(`border: ${e.message}`);
    }
    if (RELIEF.has(look) && /^currentcolor$/i.test(c)) out.color = "#eeeeee"; // el de la letra no vale para estos
    if (look === "inset" || look === "outset") Object.assign(out, { style: "solid", color: shaded(out.color, (look === "inset") === (i === 0 || i === 3)) });
    else if ((look === "groove" || look === "ridge") && !inPixels(out.width / 2, Math.floor)) out.style = "solid"; // no se puede partir
    else if (look === "groove" || look === "ridge") {
      // La mitad de fuera, hundida, y la de dentro, en relieve (o al revés).
      const dark = (look === "groove") === (i === 0 || i === 3);
      Object.assign(out, { style: "solid", color: shaded(out.color, dark), inner: shaded(out.color, !dark) });
    }
    return out;
  });
  return all?.some((s) => s.width) ? all : null;
}

/** El borde de bordersOf como lo toma un rect del SDK: un solo valor si los cuatro lados son iguales. */
export function borderNode(sides) {
  const one = (k) => (sides.every((s) => s[k] === sides[0][k]) ? sides[0][k] : sides.map((s) => s[k]));
  const out = { width: one("width"), color: one("color") };
  return sides.some((s) => s.width && s.style !== "solid") ? { ...out, style: one("style") } : out;
}

/** Las dos mitades de un borde groove o ridge, cada una como la quiere borderNode: la de fuera y la de dentro (null si no hay ninguno). */
export function halves(sides) {
  if (!sides?.some((s) => s.inner)) return [sides, null];
  // La mitad de más, si son impares, es para la de arriba y la izquierda de fuera, y la de abajo y la derecha de dentro.
  const split = sides.map((s, i) => [s, s.inner ? inPixels(s.width / 2, i % 3 ? Math.floor : Math.ceil) : s.width]);
  return [split.map(([{ inner, ...s }, width]) => ({ ...s, width })), split.map(([s, width]) => ({ ...s, width: s.width - width, color: s.inner ?? "transparent" }))];
}

/** outline -> { width, style, color, offset } o null. */
export function outlineOf(style, ts) {
  let out = null;
  const at = () => (out ??= { width: 3, style: "none", color: "currentColor", offset: 0 });
  for (const k in style) {
    const v = style[k];
    if (v == null || !k.startsWith("outline")) continue;
    if (k === "outline") Object.assign(at(), line(String(v).replace(/\bauto\b/, "solid"), ts));
    else if (k === "outlineWidth") at().width = thickness(v, ts);
    else if (k === "outlineStyle") at().style = v === "auto" ? "solid" : v;
    else if (k === "outlineColor") at().color = v;
    else if (k === "outlineOffset") at().offset = px(v, ts);
  }
  if (!out || out.style === "none" || out.style === "hidden" || !(out.width > 0)) return null;
  return { ...out, width: whole(out.width), offset: inPixels(out.offset, Math.trunc), color: paintable(out.color, ts), style: /^(dashed|dotted|double)$/.test(out.style) ? out.style : "solid" };
}

// ---------- Esquinas ----------

const CORNERS = ["TopLeft", "TopRight", "BottomRight", "BottomLeft"];
const START = { StartStart: "TopLeft", StartEnd: "TopRight", EndEnd: "BottomRight", EndStart: "BottomLeft" };

/** border-radius y sus longhands en una caja de w x h: un número si las cuatro esquinas son iguales y redondas, o [[x, y] x 4]. */
export function radiusOf(style, w, h, ts) {
  let r = null;
  let plain = true; // solo borderRadius, y en px
  for (const k in style) {
    const v = style[k];
    if (v == null || !k.endsWith("Radius")) continue;
    plain &&= k === "borderRadius" && typeof v === "number";
    if (plain) {
      r = v;
      continue;
    }
    if (typeof r === "number") r = corners(r, w, h, ts);
    if (k === "borderRadius") {
      r = corners(v, w, h, ts);
      continue;
    }
    const name = k.match(/^border(\w+)Radius$/)?.[1];
    const i = CORNERS.indexOf(START[name] ?? name);
    if (i < 0) continue;
    const [x, y = x] = typeof v === "number" ? [v] : splitTop(String(v), " ");
    (r ??= CORNERS.map(() => [0, 0]))[i] = [along(x, w, ts), along(y, h, ts)].map((n) => Math.max(0, n));
  }
  if (!r) return 0;
  if (plain) return Math.max(0, r);
  return r.every((c) => c[0] === r[0][0] && c[1] === r[0][0]) ? r[0][0] : r;
}

/** Radio de la caja que queda dentro de otra de w x h, a [arriba, derecha, abajo, izquierda] px de sus lados. */
export function insetRadius(radius, w, h, sides) {
  if (typeof radius === "number" && sides.every((v) => v === sides[0])) return Math.max(0, radius - sides[0]);
  const [t, r, b, l] = sides;
  const cut = [[l, t], [r, t], [r, b], [l, b]];
  return allCorners(cornersOf(radius, [0, 0, w, h])).map((c, i) => {
    const inner = c.map((v, k) => v - cut[i][k]);
    return inner[0] > 0 && inner[1] > 0 ? inner : [0, 0];
  });
}

/** Radio de una caja de w x h que crece `by` px por cada lado. */
export function outset(radius, w, h, by) {
  const r = grown(allCorners(cornersOf(radius, [0, 0, w, h])), by);
  return typeof radius === "number" ? r[0][0] : r;
}

export const isRound = (radius) => (typeof radius === "number" ? radius > 0 : radius.some((c) => c[0] > 0 && c[1] > 0));

/** Si una caja con esquinas `own` cabe en otra igual con esquinas `outer`. */
export function atLeast(own, outer) {
  if (typeof own === "number" && typeof outer === "number") return own >= outer;
  const [a, b] = [own, outer].map((r) => (typeof r === "number" ? Array(4).fill([r, r]) : r));
  return a.every((c, i) => c[0] >= b[i][0] && c[1] >= b[i][1]);
}

// ---------- Sombras ----------

/** box-shadow -> [{ x, y, blur, color, spread?, inset? }], la primera encima. */
export function boxShadows(v, ts) {
  if (v == null || /^\s*(none)?\s*$/.test(v)) return [];
  return splitTop(String(v)).map((one) => {
    const tokens = splitTop(one, " ");
    const [x = 0, y = 0, blur = 0, spread = 0] = tokens.filter(isLength).map((t) => px(t, ts));
    const c = tokens.find((t) => !isLength(t) && t !== "inset") ?? "currentColor";
    return { x, y, blur: Math.max(0, blur), color: paintable(c, ts), ...(spread && { spread }), ...(tokens.includes("inset") && { inset: true }) };
  });
}

// ---------- Posiciones ----------

const EDGE = { left: 0, top: 0, right: 1, bottom: 1, center: 0.5 };

/** <position> de CSS ("center", "right 10px bottom 20%", "50% 0") -> [x, y], funciones del hueco libre en px. */
export function positionOf(v, ts) {
  const read = (t, from = 0) => {
    const l = length(t, ts);
    if (l == null || l === "auto") throw new Error(`position "${v}" is not supported`);
    return (free) => (from ? free - resolve(l, free) : resolve(l, free));
  };
  const word = (t) => (free) => EDGE[t] * free;
  const tokens = typeof v === "number" ? [v] : splitTop(String(v ?? "50% 50%"), " ");
  const axis = (t) => (/^(left|right)$/.test(t) ? 0 : /^(top|bottom)$/.test(t) ? 1 : null);
  if (tokens.length > 2) {
    // Un lado con su distancia: "right 10px top", "left 5% bottom 0"...
    const out = [word("center"), word("center")];
    let next = 0;
    for (let i = 0; i < tokens.length; i++) {
      const t = tokens[i];
      if (!(t in EDGE)) throw new Error(`position "${v}" is not supported`);
      const k = axis(t) ?? next;
      out[k] = tokens[i + 1] != null && !(tokens[i + 1] in EDGE) ? read(tokens[++i], EDGE[t]) : word(t);
      next = 1 - k;
    }
    return out;
  }
  let [x, y = "center"] = tokens;
  if (axis(x) === 1 || axis(y) === 0) [x, y] = [y, x];
  return [x, y].map((t) => (t in EDGE ? word(t) : read(t)));
}

// ---------- Degradados ----------

const inside = (s, name) => s.match(new RegExp(`^(repeating-)?${name}\\((.*)\\)$`, "is"));
const LEGACY = /^(#|rgba?\(|hsla?\(|hwb\(|[a-z]+$)/i;

/** Ángulo de un linear-gradient en una caja de w x h (90deg hacia la derecha), o null si no lo dice. */
export function lineAngle(first, w, h) {
  if (/^([-+]?[\d.]+(deg|rad|turn|grad)|0|calc\(.*\))$/i.test(first)) return angle(first);
  if (!/^to\s/.test(first)) return null;
  const dirs = first.slice(3).trim().split(/\s+/);
  if (dirs.length === 1) return { top: 0, right: 90, bottom: 180, left: 270 }[dirs[0]];
  // Hacia una esquina: la línea del 50 % pasa por las otras dos.
  const [dx, dy] = [dirs.includes("right") ? 1 : -1, dirs.includes("bottom") ? 1 : -1];
  return (Math.atan2(dx * h, -dy * w) * 180) / Math.PI;
}

/** Lo que hay entre dos paradas que no se mezclan en sRGB sin más: con una pista, o en otro espacio. */
function between([p, a], [q, b], { hint, space, route, steps }) {
  const out = [];
  const [x, y] = [a, b].map((c) => c.map((v, i) => (i < 3 ? v / 255 : v)));
  for (let k = 1; k < steps; k++) {
    const t = k / steps;
    // La mitad del cambio cae en la pista.
    const c = mix(x, y, hint == null ? t : t ** (Math.log(0.5) / Math.log(hint)), space, route);
    out.push([p + (q - p) * t, c.map((v, i) => (i < 3 ? Math.min(255, Math.max(0, v * 255)) : v))]);
  }
  return out;
}

/**
 * Paradas de un degradado -> [[posición, [r, g, b, a]]] en orden, con las que no dicen dónde van ya repartidas. `place(v)`: posición
 * (1 es el final) de un largo.
 */
export function colorStops(parts, place, ts, { space, route } = {}) {
  let modern = false;
  const stops = parts.flatMap((p) => {
    const tokens = splitTop(p, " ");
    const first = tokens.findIndex((t) => !isLength(t));
    if (first < 0) return [{ hint: place(p) }];
    const [c] = tokens.splice(first, 1);
    if (!LEGACY.test(c)) modern = true;
    return (tokens.length ? tokens : [null]).map((v) => ({ at: v == null ? null : place(v), c: color(c, ts.color), wide: LEGACY.test(c) ? null : wideColor(c, ts.color) }));
  });
  const solid = stops.filter((s) => s.c);
  if (!solid.length) throw new Error("a gradient needs at least 2 stops");
  if (solid.length === 1) return [[0, solid[0].c], [1, solid[0].c]];
  solid[0].at ??= 0;
  solid.at(-1).at ??= 1;
  let last = 0;
  for (let i = 1; i < solid.length; i++) {
    if (solid[i].at == null) continue;
    solid[i].at = Math.max(solid[i].at, solid[last].at);
    for (let k = last + 1; k < i; k++) solid[k].at = solid[last].at + ((solid[i].at - solid[last].at) * (k - last)) / (i - last);
    last = i;
  }
  // Los colores que no son de los de siempre se mezclan en oklab si no se dice otra cosa.
  space ??= modern ? "oklab" : "srgb";
  const hinted = stops.filter((s) => s.hint != null).length;
  const curved = space === "srgb" ? hinted : solid.length - 1;
  const steps = curved ? Math.max(2, Math.min(16, Math.floor((MAX_STOPS - solid.length) / curved) + 1)) : 1;
  const out = [];
  let hint = null;
  let prev = null;
  for (const s of stops) {
    if (s.hint != null) {
      hint = s.hint;
      continue;
    }
    if (prev && s.at > prev.at && (hint != null || space !== "srgb")) {
      const h = hint == null ? null : Math.min(0.999, Math.max(0.001, (hint - prev.at) / (s.at - prev.at)));
      out.push(...between([prev.at, prev.wide ?? prev.c], [s.at, s.wide ?? s.c], { hint: h, space, route, steps }));
    }
    out.push([s.at, s.c]);
    [prev, hint] = [s, null];
  }
  return out;
}

const css = (c) => `rgba(${c.map((v) => Math.round(v * 1e4) / 1e4).join(", ")})`;

/** Un degradado de CSS en una caja de w x h -> gradient del SDK, o null si `s` no es un degradado. */
export function gradientOf(s, w, h, ts, warn = () => {}) {
  for (const type of ["linear", "radial", "conic"]) {
    const m = inside(s, `${type}-gradient`);
    if (!m) continue;
    const repeat = m[1] != null;
    const parts = splitTop(m[2]);
    const how = mixing(parts);
    if (how.space && !mixSpaces.includes(how.space)) throw new Error(`gradient color space ${how.space} is not supported`);
    const out = { type, ...(repeat && { repeat }) };
    let place;
    if (type === "linear") {
      const turn = lineAngle(parts[0].trim(), w, h);
      if (turn != null) parts.shift();
      out.angle = turn ?? 180;
      const a = (out.angle * Math.PI) / 180;
      const size = Math.abs(w * Math.sin(a)) + Math.abs(h * Math.cos(a));
      place = (v) => (size ? resolve(length(v, ts), size) / size : 0);
    } else if (type === "radial") {
      const { center, radius } = radialShape(parts, w, h, ts);
      Object.assign(out, { center, radius });
      place = (v) => (radius[0] ? resolve(length(v, ts), radius[0]) / radius[0] : 0);
    } else {
      const [, from, at] = parts[0].match(/^(?:from\s+(\S+(?:\(.*?\))?))?\s*(?:at\s+(.*))?$/) ?? [];
      if (from || at) parts.shift();
      out.angle = from ? angle(from) : 0;
      out.center = at ? positionOf(at, ts).map((f, i) => f(i ? h : w)) : [w / 2, h / 2];
      place = (v) => (/%$/.test(v) ? parseFloat(v) / 100 : angle(v) / 360);
    }
    let stops = colorStops(parts, place, ts, how);
    if (stops.length > MAX_STOPS) {
      warn(`a gradient with ${stops.length} stops keeps only ${MAX_STOPS} of them`);
      stops = Array.from({ length: MAX_STOPS }, (_, i) => stops[Math.round((i * (stops.length - 1)) / (MAX_STOPS - 1))]);
    }
    if (type !== "radial" && !repeat) {
      // El de dos colores de siempre: lo pinta el dibujo más sencillo.
      const [a, b] = stops;
      if (type === "linear" && stops.length === 2 && a[0] === 0 && b[0] === 1 && a[1][3] === 1 && b[1][3] === 1) return { from: css(a[1]), to: css(b[1]), angle: out.angle };
    }
    return { ...out, stops: stops.map(([at, c]) => [Math.round(at * 1e6) / 1e6, css(c)]) };
  }
  return null;
}

/** Forma, tamaño y centro de un radial-gradient; quita de `parts` lo que lo dice. */
export function radialShape(parts, w, h, ts) {
  const m = parts[0].trim().match(/^(circle\b|ellipse\b|closest-|farthest-|at\s|[\d.]+(?:px|em|rem|%|v\w+)|calc\()/) ? parts.shift().trim().match(/^(.*?)(?:\s*\bat\s+(.*))?$/) : [];
  const [, shape = "", at] = m;
  const center = at ? positionOf(at, ts).map((f, i) => f(i ? h : w)) : [w / 2, h / 2];
  const words = shape ? splitTop(shape, " ") : [];
  const extent = words.find((t) => /^(closest|farthest)-/.test(t)) ?? "farthest-corner";
  const sizes = words.filter(isLength);
  const circle = words.includes("circle") || sizes.length === 1;
  const reach = [[Math.abs(center[0]), Math.abs(w - center[0])], [Math.abs(center[1]), Math.abs(h - center[1])]];
  const [x, y] = reach.map((s) => (extent.startsWith("closest") ? Math.min(...s) : Math.max(...s)));
  if (sizes.length) return { center, radius: [resolve(length(sizes[0], ts), w), resolve(length(sizes[1] ?? sizes[0], ts), sizes[1] ? h : w)] };
  if (circle) return { center, radius: Array(2).fill(extent.endsWith("corner") ? Math.hypot(x, y) : extent.startsWith("closest") ? Math.min(x, y) : Math.max(x, y)) };
  return { center, radius: [x, y].map((r) => (extent.endsWith("corner") ? r * Math.SQRT2 : r)) };
}

// ---------- Fondos ----------

const REPEATS = { "repeat-x": ["repeat", "no-repeat"], "repeat-y": ["no-repeat", "repeat"] };
const BOXES = new Set(["border-box", "padding-box", "content-box", "text"]);
const LAYER = { image: "none", position: "0% 0%", size: "auto", repeat: "repeat", origin: "padding-box", clip: "border-box" };
const MASK = { ...LAYER, origin: "border-box", mode: "match-source", composite: "add" };

const isImage = (t) => /gradient\(|^url\(|^image-set\(|^-webkit-/i.test(t);

/** Una capa del atajo `background` o, con `base` MASK, de `mask`. */
const [readLayers, readMasks] = [new Map(), new Map()]; // casi todos los fondos se repiten de un fotograma a otro
function layerOf(v, base) {
  const known = base === MASK ? readMasks : readLayers;
  let out = known.get(v);
  if (!out) {
    if (known.size > 5000) known.clear();
    known.set(v, (out = readLayer(v, base)));
  }
  return out;
}

function readLayer(v, base) {
  const out = { ...base };
  const position = [];
  const size = [];
  const boxes = [];
  const repeat = [];
  let to = position;
  for (const t of splitTop(v.replace(/\/(?![^(]*\))/g, " / "), " ")) {
    if (t === "/") to = size;
    else if (isImage(t)) out.image = t;
    else if (/^(no-repeat|repeat|repeat-x|repeat-y|space|round)$/.test(t)) repeat.push(t);
    else if (BOXES.has(t)) boxes.push(t);
    else if (/^(scroll|fixed|local)$/.test(t)) out.attachment = t;
    else if (base === MASK && /^(add|subtract|intersect|exclude)$/.test(t)) out.composite = t;
    else if (base === MASK && /^(alpha|luminance|match-source)$/.test(t)) out.mode = t;
    else if (t in EDGE || isLength(t) || /^(cover|contain|auto)$/.test(t)) to.push(t);
    else if (base === MASK && /^(no-clip|(fill|stroke|view)-box)$/.test(t)) continue; // son de un SVG o, en una caja, casi border-box
    else if (t !== "none") out[base === MASK ? "image" : "color"] = t;
  }
  if (position.length) out.position = position.join(" ");
  if (size.length) out.size = size.join(" ");
  if (repeat.length) out.repeat = repeat.join(" ");
  if (boxes.length) [out.origin, out.clip] = [boxes[0], boxes[1] ?? boxes[0]];
  return out;
}

/** Fondo de una caja, leyendo sus propiedades en orden -> { color, layers } con la primera capa encima. */
export const backgroundOf = (style) => layersOf(style, /^(?:background|WebkitBackground)(?=[A-Z]|$)/, LAYER);

/** Cómo se juntan dos máscaras, con los nombres de antes. */
const COMPOSITES = { "source-over": "add", "source-in": "intersect", "source-out": "subtract", xor: "exclude" };

/** Capas de `mask` y de sus propiedades, con la primera encima; null si no hay ninguna. */
export function masksOf(style) {
  const masks = layersOf(style, /^(?:mask|WebkitMask)(?=[A-Z]|$)/, MASK);
  return masks?.layers.length ? masks.layers.map((l) => ({ ...l, composite: COMPOSITES[l.composite] ?? l.composite })) : null;
}

function layersOf(style, name, base) {
  let bg = null;
  const lists = {};
  const at = () => (bg ??= { color: null, images: ["none"], layers: [base] });
  for (const k in style) {
    const v = style[k];
    if (v == null || !name.test(k)) continue;
    const what = k.replace(name, "");
    if (!what) {
      const layers = splitTop(String(v)).map((l) => layerOf(l, base));
      if (!layers.length) continue;
      bg = { color: layers.at(-1)?.color ?? null, layers };
      for (const name of Object.keys(lists)) delete lists[name];
    } else if (what === "Color") at().color = v;
    else if (/^(Image|Position|Size|Repeat|Origin|Clip|PositionX|PositionY|Attachment|Mode|Composite)$/.test(what)) {
      at();
      const list = splitTop(String(v));
      if (list.length) lists[what.toLowerCase()] = list;
    }
  }
  if (!bg) return null;
  const images = lists.image ?? bg.layers.map((l) => l.image);
  const layers = images.map((image, i) => {
    const out = { ...(bg.layers[i % bg.layers.length] ?? base), image };
    for (const [name, list] of Object.entries(lists)) if (name !== "image") out[name] = list[i % list.length];
    const [px, py] = [out.positionx, out.positiony];
    if (px != null || py != null) out.position = `${px ?? "0%"} ${py ?? "0%"}`;
    return out;
  });
  return { color: bg.color, clip: layers.at(-1).clip, layers: layers.filter((l) => !/^none$/i.test(l.image)) };
}

/** Lo que mide y cada cuánto se repite una capa a lo largo de un eje de `room` px, con `size` ya calculado. */
function spread(mode, room, size, offset) {
  if (mode === "repeat" || mode === "round") return { at: offset(room - size), step: size };
  if (mode === "space") {
    const n = Math.floor(room / size + 1e-6);
    if (n > 1) return { at: 0, step: size + (room - n * size) / (n - 1) };
  }
  return { at: offset(room - size), step: 0 };
}

/** Baldosa { x, y, width, height, stepX, stepY } de una capa en su área de posición (x, y, w, h); `natural`: el tamaño de su imagen. */
export function tileOf(layer, [ax, ay, aw, ah], natural, ts) {
  const ratio = natural?.ratio ?? null;
  const modes = REPEATS[layer.repeat] ?? (([a, b = a]) => [a, b])(layer.repeat.split(/\s+/));
  let [w, h] = [aw, ah];
  const fit = layer.size.trim();
  if (fit === "cover" || fit === "contain") {
    if (ratio) [w, h] = aw / ah > ratio === (fit === "contain") ? [ah * ratio, ah] : [aw, aw / ratio];
  } else {
    const read = (t, size) => (t == null || t === "auto" ? null : resolve(length(t, ts), size));
    const [sw, sh] = splitTop(fit, " ");
    [w, h] = [read(sw, aw), read(sh, ah)];
    if (w == null && h == null) {
      if (natural?.w) [w, h] = [natural.w, natural.h];
      else if (ratio) [w, h] = aw / ah > ratio ? [ah * ratio, ah] : [aw, aw / ratio];
      else [w, h] = [aw, ah];
    } else if (w == null) w = ratio ? h * ratio : natural?.w ?? aw;
    else if (h == null) h = ratio ? w / ratio : natural?.h ?? ah;
  }
  if (!(w > 0 && h > 0)) return null;
  // round: un número entero de veces; el otro lado sigue la proporción si era auto.
  const fitting = (size, room) => room / Math.max(1, Math.round(room / size));
  const auto = splitTop(fit, " ");
  const [w0, h0] = [w, h];
  if (modes[0] === "round") w = fitting(w, aw);
  if (modes[1] === "round") h = fitting(h, ah);
  if (modes[0] === "round" && modes[1] !== "round" && (auto[1] ?? "auto") === "auto") h = (h0 * w) / w0;
  if (modes[1] === "round" && modes[0] !== "round" && auto[0] === "auto") w = (w0 * h) / h0;
  const [px, py] = positionOf(layer.position, ts);
  const [x, y] = [spread(modes[0], aw, w, px), spread(modes[1], ah, h, py)];
  return { x: ax + x.at, y: ay + y.at, width: w, height: h, stepX: x.step, stepY: y.step };
}

/** Una baldosa suelta, con sus lados en píxeles enteros: así Chrome no emborrona la imagen. */
export function snapped(tile) {
  if (tile.stepX || tile.stepY) return tile;
  const [[x, width], [y, height]] = [pixelSpan(tile.x, tile.width), pixelSpan(tile.y, tile.height)];
  return { ...tile, x, y, width, height };
}

/** src de un url(...) */
export const urlOf = (s) => s.match(/^url\(\s*(["']?)(.*)\1\s*\)$/s)?.[2].replace(/\\(.)/g, "$1");

/** Zona de una caja de w x h a la que llega una capa, con sus esquinas. */
function areaOf(name, { w, h, radius, border, padding }) {
  const cut = name === "border-box" || name === "text" ? [0, 0, 0, 0] : name === "content-box" ? border.map((v, i) => v + padding[i]) : border;
  return { x: cut[3], y: cut[0], width: Math.max(0, w - cut[1] - cut[3]), height: Math.max(0, h - cut[0] - cut[2]), radius: cut.some((v) => v) ? insetRadius(radius, w, h, cut) : radius };
}

/** Nodo del SDK de una capa de backgroundOf o de masksOf, o null si no llega a verse; lanza si no se sabe pintar. */
function layerNode(layer, opts) {
  const { ts, sizeOf, warn } = opts;
  const box = areaOf(layer.clip, opts);
  const o = areaOf(layer.origin === "text" ? "border-box" : layer.origin, opts);
  const from = [o.x, o.y, o.width, o.height];
  const put = (node, tile) => {
    // Una sola baldosa que llena justo la caja no hace falta decirla.
    const [x, y] = [tile.x - box.x, tile.y - box.y];
    const near = (a, b) => Math.abs(a - b) < 1e-6;
    const whole = near(tile.width, box.width) && near(tile.height, box.height) && near(x, 0) && near(y, 0);
    return box.width > 0 && box.height > 0 ? { ...node, ...box, ...(!whole && { tile: { ...tile, x, y } }) } : null;
  };
  const src = urlOf(layer.image);
  if (src != null) {
    const file = /^[a-z]+:/i.test(src) ? src : src.replace(/^\/+/, "");
    const natural = sizeOf(file);
    const tile = tileOf(layer, from, natural, ts);
    return tile && put({ type: "image", src: file }, snapped(tile));
  }
  const tile = tileOf(layer, from, null, ts);
  if (!tile) return null;
  const gradient = gradientOf(layer.image, tile.width, tile.height, ts, warn);
  if (!gradient) throw new Error(`"${layer.image.slice(0, 40)}" is not supported (use colors, gradients and url())`);
  return put({ type: "rect", gradient }, tile);
}

/**
 * Nodos del SDK de los fondos de una caja de w x h, de atrás adelante. `border` y `padding`: sus anchos [arriba,
 * derecha, abajo, izquierda]. Cada uno: { node, clip } con el área en la que se ve ("text": solo a través de su texto).
 */
export function backgroundNodes(bg, opts) {
  const { ts, warn } = opts;
  const out = [];
  const guard = (fn) => {
    try {
      fn();
    } catch (e) {
      warn(`background: ${e.message}`);
    }
  };
  if (bg.color != null) guard(() => {
    const c = paintable(bg.color, ts);
    if (color(c)[3] > 0) out.push({ clip: bg.clip, node: { type: "rect", ...areaOf(bg.clip, opts), color: c } });
  });
  for (const layer of bg.layers.toReversed()) guard(() => {
    if (layer.attachment === "fixed") warn("background-attachment fixed is drawn like scroll");
    const node = layerNode(layer, opts);
    if (node) out.push({ clip: layer.clip, node });
  });
  return out;
}

/** Unos nodos por donde los dejan ver otros o, con `invert`, por donde no. */
const seenBy = (by, children, invert) => ({ type: "group", matte: { by, ...(invert && { invert }) }, children });

/** Si una capa deja ver la caja entera, y nada más. */
const isOpen = (node, clip) => clip === "border-box" && !node.tile && node.type === "rect" && [node.gradient.stops?.map(([, c]) => c) ?? [node.gradient.from, node.gradient.to]].flat().every((c) => color(c)[3] === 1);

/**
 * Capas de masksOf -> `matte` de un group del SDK ({ by, mode }), o null si ninguna se sabe pintar. `opts`, como en backgroundNodes.
 * De abajo arriba, cada una se junta con todo lo que tiene debajo como dice su `mask-composite`.
 */
export function maskMatte(layers, opts) {
  const drawn = layers.flatMap((layer) => {
    try {
      if (/^url\(\s*["']?#/.test(layer.image)) throw new Error("");
      const node = layerNode(layer, opts);
      return { node, luma: layer.mode === "luminance", composite: layer.composite, open: node != null && isOpen(node, layer.clip) };
    } catch {
      return (opts.warn(`mask: "${layer.image.slice(0, 40)}" is not supported (use gradients and the url() of an image)`), []);
    }
  });
  if (!drawn.length) return null;
  if (drawn.length === 1) return { by: drawn[0].node ? [drawn[0].node] : [], ...(drawn[0].luma && { mode: "luma" }) };
  const shapes = drawn.map(({ node, luma, composite, open }) => {
    // Lo que cuenta por lo claro que es, como alfa.
    const own = node && luma ? { type: "group", matte: { by: node, mode: "luma" }, children: { type: "rect", x: 0, y: 0, width: opts.w, height: opts.h, color: "#ffffff" } } : node;
    return { nodes: own ? [own] : [], composite, open: open && !luma };
  });
  const joined = shapes.reduceRight((under, { nodes, composite, open }) => {
    if (composite === "intersect") return open ? under : { nodes: under.open ? nodes : [seenBy(under.nodes, nodes)] };
    if (composite === "subtract") return { nodes: under.open ? [] : [seenBy(under.nodes, nodes, true)] };
    if (composite === "exclude") {
      if (under.open || open) return { nodes: [under.open ? seenBy(nodes, under.nodes, true) : seenBy(under.nodes, nodes, true)] };
      return { nodes: [seenBy(under.nodes, nodes, true), { ...seenBy(nodes, under.nodes, true), blend: "plus-lighter" }] };
    }
    return { nodes: [...under.nodes, ...nodes], open: open || under.open };
  });
  return { by: joined.nodes };
}
