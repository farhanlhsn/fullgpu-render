// Traductor de valores CSS de `style={{...}}` a números y estructuras que entiende el layout. Lo que el motor no sabe
// pintar (rotaciones, sombras interiores, calc()...) lanza un error con el nombre de la propiedad: el layout lo convierte
// en un aviso y sigue sin ese efecto.
import { parseColor } from "../animation.mjs";
import * as mat from "../matrix.mjs";

/** Divide por comas (o espacios) de primer nivel, sin partir lo que hay dentro de paréntesis. */
export function splitTop(s, sep = ",") {
  const out = [];
  let depth = 0;
  let cur = "";
  for (const ch of s) {
    if (ch === "(") depth++;
    if (ch === ")") depth--;
    const isSep = sep === " " ? /\s/.test(ch) : ch === sep;
    if (isSep && depth === 0) {
      if (cur.trim()) out.push(cur.trim());
      cur = "";
    } else cur += ch;
  }
  if (cur.trim()) out.push(cur.trim());
  return out;
}

/** Longitud CSS -> px (número), { percent }, "auto" o undefined. `fontSize` para em. */
export function length(v, { fontSize = 16 } = {}) {
  if (v == null || v === "") return undefined;
  if (typeof v === "number") return v;
  const s = String(v).trim();
  if (s === "auto") return "auto";
  const m = s.match(/^([-+]?[\d.]+(?:e[-+]?\d+)?)(px|%|em|rem)?$/i);
  if (!m) throw new Error(`length "${s}" is not supported (use px, %, em or rem)`);
  const n = Number(m[1]);
  switch (m[2]?.toLowerCase()) {
    case "%":
      return { percent: n };
    case "em":
      return n * fontSize;
    case "rem":
      return n * 16;
    default:
      return n;
  }
}

/** Color CSS -> [r, g, b, a] (0..255, alfa 0..1). Añade hsl()/hsla() a lo que entiende parseColor. */
export function color(css) {
  const m = String(css).trim().match(/^hsla?\(([^)]+)\)$/i);
  if (!m) return parseColor(String(css));
  const [h, s, l, a = 1] = m[1].split(/[\s,/]+/).filter(Boolean).map((p) => (p.endsWith("%") ? Number(p.slice(0, -1)) / 100 : Number(p.replace("deg", ""))));
  const c = (1 - Math.abs(2 * l - 1)) * s;
  const hp = (((h % 360) + 360) % 360) / 60;
  const x = c * (1 - Math.abs((hp % 2) - 1));
  const [r, g, b] = hp < 1 ? [c, x, 0] : hp < 2 ? [x, c, 0] : hp < 3 ? [0, c, x] : hp < 4 ? [0, x, c] : hp < 5 ? [x, 0, c] : [c, 0, x];
  const k = l - c / 2;
  return [r, g, b].map((v) => Math.round((v + k) * 255)).concat(a);
}

const SIDES = { top: 0, right: 90, bottom: 180, left: 270 };

/** Longitud en px de un lado que mide `size` (para los porcentajes). */
export const along = (v, size, opts) => {
  const l = length(v, opts);
  if (l === "auto") throw new Error(`length "${v}" is not supported here`);
  return typeof l === "object" ? (size * l.percent) / 100 : l;
};

/** Un <position> de CSS ("left 20%", "center", "10px 50%") en una caja -> [x, y]. */
function position(v, w, h, opts) {
  const at = { left: "0%", top: "0%", center: "50%", right: "100%", bottom: "100%" };
  let [x, y = "center"] = splitTop(v.trim(), " ");
  if (/^(top|bottom)$/.test(x) || /^(left|right)$/.test(y)) [x, y] = [y, x];
  return [along(at[x] ?? x, w, opts), along(at[y] ?? y, h, opts)];
}

/** Lo que va entre los paréntesis de `name(...)`, si `s` es solo esa función. */
const inside = (s, name) => s.match(new RegExp(`^${name}\\((.*)\\)$`, "is"))?.[1].trim();

/** Distancias de un punto a los lados de la caja: [[izquierda, derecha], [arriba, abajo]]. */
const reach = ([x, y], w, h) => [[Math.abs(x), Math.abs(w - x)], [Math.abs(y), Math.abs(h - y)]];

/**
 * clip-path en una caja de w x h -> { clip: { x, y, width, height, radius } } o { mask } con la forma, como los lleva un group
 * del SDK. null si no recorta.
 */
export function clipPath(v, w, h, opts) {
  const s = String(v ?? "none").trim();
  if (s === "none" || s === "") return null;
  const [, name, args] = s.match(/^(\w+)\((.*)\)$/s) ?? [];
  const [shape, at] = (args ?? "").split(/(?:^|\s+)at\s+/);
  const center = () => (at ? position(at, w, h, opts) : [w / 2, h / 2]);
  if (name === "inset") {
    const [sides, round] = args.split(/\s*\bround\b\s*/);
    const [t, r = t, b = t, l = r] = splitTop(sides, " ");
    const [top, right, bottom, left] = [along(t, h, opts), along(r, w, opts), along(b, h, opts), along(l, w, opts)];
    const radius = round ? along(splitTop(round, " ")[0], Math.min(w, h), opts) : 0;
    return { clip: { x: left, y: top, width: Math.max(0, w - left - right), height: Math.max(0, h - top - bottom), radius } };
  }
  if (name === "circle") {
    const c = center();
    const sides = reach(c, w, h).flat();
    const r = !shape || shape === "closest-side" ? Math.min(...sides) : shape === "farthest-side" ? Math.max(...sides) : along(shape, Math.hypot(w, h) / Math.SQRT2, opts);
    return { mask: { kind: "ellipse", center: c, radius: [r, r] } };
  }
  if (name === "ellipse") {
    const c = center();
    const given = shape ? splitTop(shape, " ") : ["closest-side", "closest-side"];
    const radius = reach(c, w, h).map((sides, i) => (given[i] === "closest-side" ? Math.min(...sides) : given[i] === "farthest-side" ? Math.max(...sides) : along(given[i], i ? h : w, opts)));
    return { mask: { kind: "ellipse", center: c, radius } };
  }
  if (name === "polygon") {
    const points = splitTop(args).filter((p) => !/^(nonzero|evenodd)$/.test(p.trim()));
    return { mask: { kind: "polygon", points: points.map((p) => splitTop(p, " ").map((c, i) => along(c, i ? h : w, opts))) } };
  }
  throw new Error(`clipPath "${s.slice(0, 40)}" is not supported (use inset, circle, ellipse or polygon)`);
}

/** Ángulo de un linear-gradient en una caja de w x h (90deg hacia la derecha), o null si no lo dice. */
function gradientAngle(first, w, h) {
  if (/^-?[\d.]+(deg|rad|turn|grad)$/.test(first)) return angle(first);
  if (!/^to\s/.test(first)) return null;
  const dirs = first.slice(3).trim().split(/\s+/);
  if (dirs.length === 1) return SIDES[dirs[0]];
  // Hacia una esquina: la línea del 50 % pasa por las otras dos.
  const [dx, dy] = [dirs.includes("right") ? 1 : -1, dirs.includes("bottom") ? 1 : -1];
  return (Math.atan2(dx * h, -dy * w) * 180) / Math.PI;
}

/** Paradas de un degradado de `size` px -> [[posición (0 a 1), opacidad]], con las que no dicen dónde van ya repartidas. */
function alphaStops(parts, size, opts) {
  const stops = parts.flatMap((p) => {
    const [c, ...at] = splitTop(p, " ");
    return (at.length ? at : [null]).map((v) => [v == null ? null : size ? along(v, size, opts) / size : 0, color(c)[3]]);
  });
  stops[0][0] ??= 0;
  stops.at(-1)[0] ??= 1;
  let last = 0;
  for (let i = 1; i < stops.length; i++) {
    if (stops[i][0] == null) continue;
    stops[i][0] = Math.max(stops[i][0], stops[last][0]);
    for (let k = last + 1; k < i; k++) stops[k][0] = stops[last][0] + ((stops[i][0] - stops[last][0]) * (k - last)) / (i - last);
    last = i;
  }
  return stops;
}

/** mask-image en una caja de w x h -> máscara de un group del SDK: el alfa de un degradado. null si no hay. */
export function maskImage(v, w, h, opts) {
  const s = String(v ?? "none").trim();
  if (s === "none" || s === "") return null;
  const one = splitTop(s).length === 1;
  const linear = one && inside(s, "linear-gradient");
  if (linear) {
    const parts = splitTop(linear);
    const turn = gradientAngle(parts[0].trim(), w, h);
    if (turn != null) parts.shift();
    const a = ((turn ?? 180) * Math.PI) / 180;
    const [dx, dy] = [Math.sin(a), -Math.cos(a)];
    const size = Math.abs(w * dx) + Math.abs(h * dy);
    const end = (k) => [w / 2 + (k * dx * size) / 2, h / 2 + (k * dy * size) / 2].map((n) => Math.round(n * 1e4) / 1e4);
    return { kind: "linear", from: end(-1), to: end(1), stops: alphaStops(parts, size, opts) };
  }
  const radial = one && inside(s, "radial-gradient");
  if (radial) {
    const parts = splitTop(radial);
    const [, shape = "", at] = parts[0].trim().match(/^(circle\b|ellipse\b|closest-|farthest-|at\s|[\d.]+(?:px|em|rem|%))/) ? parts.shift().trim().match(/^(.*?)(?:\s*\bat\s+(.*))?$/) : [];
    const center = at ? position(at, w, h, opts) : [w / 2, h / 2];
    const words = shape ? splitTop(shape, " ") : [];
    const extent = words.find((t) => /^(closest|farthest)-/.test(t)) ?? "farthest-corner";
    const sizes = words.filter((t) => /^[\d.]/.test(t));
    const circle = words.includes("circle") || sizes.length === 1;
    const [x, y] = reach(center, w, h).map((sides) => (extent.startsWith("closest") ? Math.min(...sides) : Math.max(...sides)));
    let radius;
    if (sizes.length) radius = [along(sizes[0], w, opts), along(sizes[1] ?? sizes[0], sizes[1] ? h : w, opts)];
    else if (circle) radius = Array(2).fill(extent.endsWith("corner") ? Math.hypot(x, y) : extent.startsWith("closest") ? Math.min(x, y) : Math.max(x, y));
    else radius = [x, y].map((r) => (extent.endsWith("corner") ? r * Math.SQRT2 : r));
    return { kind: "radial", center, radius, stops: alphaStops(parts, radius[0], opts) };
  }
  throw new Error(`maskImage "${s.slice(0, 40)}" is not supported (use one linear-gradient or radial-gradient)`);
}

/** background / backgroundColor / backgroundImage -> { color } o { gradient: { from, to, angle } } o null. */
export function background(v) {
  if (v == null) return null;
  const s = String(v).trim();
  if (s === "none" || s === "") return null;
  const g = s.match(/^linear-gradient\((.*)\)$/i);
  if (!g) {
    if (/gradient\(|url\(/i.test(s)) throw new Error(`background "${s.slice(0, 40)}" is not supported (only colors and linear-gradient)`);
    return { color: s };
  }
  const parts = splitTop(g[1]);
  let angle = 180;
  const first = parts[0];
  if (/^-?[\d.]+(deg|turn)$/.test(first)) {
    angle = first.endsWith("turn") ? parseFloat(first) * 360 : parseFloat(first);
    parts.shift();
  } else if (first.startsWith("to ")) {
    const dirs = first.slice(3).trim().split(/\s+/).map((d) => SIDES[d]);
    angle = dirs.length === 2 ? (dirs.includes(0) && dirs.includes(270) ? 315 : (dirs[0] + dirs[1]) / 2) : dirs[0];
    parts.shift();
  }
  const stop = (p) => splitTop(p, " ")[0];
  return { gradient: { from: stop(parts[0]), to: stop(parts.at(-1)), angle } };
}

/** box-shadow -> { x, y, blur, spread, color } (solo la primera sombra) o null. */
export function boxShadow(v) {
  if (v == null || String(v).trim() === "none") return null;
  const first = splitTop(String(v))[0];
  if (/\binset\b/.test(first)) throw new Error("boxShadow inset is not supported");
  const tokens = splitTop(first, " ");
  const nums = [];
  let col = "rgba(0,0,0,1)";
  for (const t of tokens) {
    if (/^-?[\d.]+(px)?$/.test(t)) nums.push(parseFloat(t));
    else col = t;
  }
  const [x = 0, y = 0, blur = 0, spread = 0] = nums;
  return { x, y, blur, spread, color: col };
}

/** Longitud en px, o un error si es un porcentaje. */
const px = (v, opts) => {
  const l = length(v, opts);
  if (typeof l !== "number") throw new Error(`length "${v}" is not supported here (use px, em or rem)`);
  return l;
};
const isLength = (t) => /^[-+]?[\d.]+(px|em|rem)?$/.test(t);

/** text-shadow -> [{ x, y, blur, color? }], la primera encima; sin color es la del texto. */
export function textShadow(v, opts) {
  if (v == null || String(v).trim() === "none") return [];
  return splitTop(String(v)).map((one) => {
    const tokens = splitTop(one, " ");
    const [x = 0, y = 0, blur = 0] = tokens.filter(isLength).map((t) => px(t, opts));
    const color = tokens.find((t) => !isLength(t));
    return color && !/^currentcolor$/i.test(color) ? { x, y, blur, color } : { x, y, blur };
  });
}

const LINES = ["underline", "overline", "line-through"];
const LINE_STYLES = ["solid", "double", "dotted", "dashed", "wavy"];

/** text-decoration y sus longhands -> { lines, style, color?, thickness? (px) }. */
export function textDecoration(style, opts) {
  const out = { lines: [], style: "solid" };
  const read = (v) => {
    for (const t of splitTop(String(v), " ")) {
      if (LINES.includes(t)) out.lines.push(t);
      else if (LINE_STYLES.includes(t)) out.style = t;
      else if (isLength(t)) out.thickness = px(t, opts);
      else if (!/^(none|auto|from-font|currentcolor)$/i.test(t)) out.color = t;
    }
  };
  for (const k of ["textDecoration", "textDecorationLine", "textDecorationStyle", "textDecorationColor", "textDecorationThickness"]) if (style[k] != null) read(style[k]);
  return out;
}

const TURN = { deg: 1, rad: 180 / Math.PI, turn: 360, grad: 0.9 };

/** Ángulo CSS -> grados. */
export function angle(v) {
  const m = String(v).trim().match(/^([-+]?[\d.]+(?:e[-+]?\d+)?)(deg|rad|turn|grad)?$/i);
  if (!m || (!m[2] && Number(m[1]) !== 0)) throw new Error(`angle "${v}" is not supported (use deg, rad, turn or grad)`);
  return Number(m[1]) * (m[2] ? TURN[m[2].toLowerCase()] : 1);
}

/** filter -> { blur: sigma en px, unsupported: nombres de las demás funciones }. */
export function filter(v) {
  const out = { blur: 0, unsupported: [] };
  if (v == null || String(v).trim() === "none") return out;
  for (const fn of splitTop(String(v).trim(), " ")) {
    const [, name, arg] = fn.match(/^([\w-]+)\((.*)\)$/s) ?? [null, fn, ""];
    if (name === "blur") out.blur = Math.hypot(out.blur, length(arg.trim() || 0)); // dos seguidos suman varianzas
    else out.unsupported.push(name);
  }
  return out;
}

/** Funciones de un valor CSS ("a(1) b(2, c(3))") -> [[nombre, argumentos], ...]. */
export function functions(v) {
  const out = [];
  let rest = String(v).trim();
  while (rest) {
    const open = rest.indexOf("(");
    let [depth, end] = [0, open];
    do {
      if (rest[end] === "(") depth++;
      else if (rest[end] === ")") depth--;
      end++;
    } while (depth > 0 && end < rest.length);
    const name = rest.slice(0, open).trim();
    if (open < 0 || depth > 0 || !/^[\w-]+$/.test(name)) throw new Error(`"${String(v).slice(0, 60)}" is not a list of functions`);
    out.push([name, rest.slice(open + 1, end - 1).trim()]);
    rest = rest.slice(end).trim();
  }
  return out;
}

/** Número o porcentaje ("50%" es 0.5). */
const ratio = (v) => {
  const n = /^[-+]?[\d.]+(e[-+]?\d+)?%?$/i.test(v) ? parseFloat(v) / (v.endsWith("%") ? 100 : 1) : NaN;
  if (Number.isNaN(n)) throw new Error(`"${v}" is not a number`);
  return n;
};

/**
 * transform -> { tx, ty, scale, rotate }: p' = t + scale * R(rotate) * p (alrededor del transform-origin, que aplica el
 * layout), con rotate en grados. Si hace algo más (escala desigual o negativa, skew, 3D...), { matrix }: 16 números como los de
 * matrix3d(). Las funciones se componen en orden, como en CSS. `w`, `h`: tamaño de la caja, para los porcentajes.
 */
export function transform(v, w, h, opts) {
  const out = { tx: 0, ty: 0, scale: 1, rotate: 0 };
  if (v == null || String(v).trim() === "none") return out;
  const steps = functions(v).map(([name, raw]) => {
    try {
      return transformStep(name, splitTop(raw), w, h, opts);
    } catch (e) {
      throw new Error(`transform ${name}(${raw}): ${e.message}`);
    }
  });
  if (!steps.every((s) => s.move || s.scale || s.turn != null)) return { matrix: mat.multiply(mat.IDENTITY, ...steps.map(stepMatrix)) };
  for (const { move, scale, turn } of steps) {
    if (move) {
      const a = (out.rotate * Math.PI) / 180;
      out.tx += out.scale * (Math.cos(a) * move[0] - Math.sin(a) * move[1]);
      out.ty += out.scale * (Math.sin(a) * move[0] + Math.cos(a) * move[1]);
    } else if (scale) out.scale *= scale;
    else out.rotate += turn;
  }
  return out;
}

const stepMatrix = ({ move, scale, turn, matrix }) => matrix ?? (move ? mat.translation(...move) : scale ? mat.scaling(scale) : mat.rotation(turn));

/** Una función de transform: { move: [x, y] }, { scale }, { turn: grados } o, si no es ninguna de esas, { matrix }. */
function transformStep(name, args, w, h, opts) {
  const move = (x, y = "0", z = "0") => {
    const [dx, dy, dz] = [along(x, w, opts), along(y, h, opts), px(z, opts)];
    return dz ? { matrix: mat.translation(dx, dy, dz) } : { move: [dx, dy] };
  };
  const size = (x, y = x, z = "1") => {
    const [sx, sy, sz] = [x, y, z].map(ratio);
    return sx > 0 && Math.abs(sx - sy) <= 1e-6 && (sz === 1 || sz === sx) ? { scale: sx } : { matrix: mat.scaling(sx, sy, sz) };
  };
  const numbers = (count) => {
    if (args.length !== count) throw new Error(`it takes ${count} numbers`);
    return { matrix: mat.matrix4(args.map(ratio)) };
  };
  switch (name) {
    case "translate":
    case "translate3d":
      return move(...args);
    case "translateX":
      return move(args[0]);
    case "translateY":
      return move("0", args[0]);
    case "translateZ":
      return move("0", "0", args[0]);
    case "scale":
    case "scale3d":
      return size(...args);
    case "scaleX":
      return size(args[0], "1");
    case "scaleY":
      return size("1", args[0]);
    case "scaleZ":
      return { matrix: mat.scaling(1, 1, ratio(args[0])) };
    case "rotate":
    case "rotateZ":
      return { turn: angle(args[0]) };
    case "rotateX":
      return { matrix: mat.rotation(angle(args[0]), 1, 0, 0) };
    case "rotateY":
      return { matrix: mat.rotation(angle(args[0]), 0, 1, 0) };
    case "rotate3d": {
      const [x, y, z] = args.slice(0, 3).map(ratio);
      return { matrix: mat.rotation(angle(args[3]), x, y, z) };
    }
    case "skew":
      return { matrix: mat.skewing(angle(args[0]), angle(args[1] ?? "0")) };
    case "skewX":
      return { matrix: mat.skewing(angle(args[0])) };
    case "skewY":
      return { matrix: mat.skewing(0, angle(args[0])) };
    case "matrix":
      return numbers(6);
    case "matrix3d":
      return numbers(16);
    case "perspective":
      return { matrix: args[0] === "none" ? mat.IDENTITY : mat.perspective(px(args[0], opts)) };
    default:
      throw new Error("it is not supported");
  }
}

const WEIGHTS = { normal: 400, bold: 700, lighter: 300, bolder: 700 };
export const fontWeight = (v) => (typeof v === "number" ? v : WEIGHTS[v] ?? Number(v));

/** Atajo `font: [style] [weight] size[/line-height] family`. */
export function font(v) {
  const tokens = splitTop(String(v), " ");
  const out = {};
  let i = 0;
  for (; i < tokens.length; i++) {
    const t = tokens[i];
    if (t === "italic" || t === "oblique") out.fontStyle = t;
    else if (t in WEIGHTS || /^[1-9]00$/.test(t)) out.fontWeight = fontWeight(t);
    else if (t === "normal" || t === "small-caps") continue;
    else break;
  }
  const [size, lh] = tokens[i].split("/");
  out.fontSize = length(size);
  if (lh) out.lineHeight = /^[\d.]+$/.test(lh) ? Number(lh) : lh;
  out.fontFamily = tokens.slice(i + 1).join(" ");
  return out;
}

/** Atajo `border: width style color` -> { width, color } o null. */
export function border(v) {
  if (v == null || String(v).trim() === "none" || String(v).trim() === "0") return null;
  const out = { width: 3, color: "#000000" };
  for (const t of splitTop(String(v), " ")) {
    if (/^-?[\d.]+(px)?$/.test(t)) out.width = parseFloat(t);
    else if (!/^(solid|dashed|dotted|double|none|hidden)$/.test(t)) out.color = t;
  }
  return out;
}
