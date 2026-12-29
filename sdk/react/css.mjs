
// Traductor de valores CSS de `style={{...}}` a números y estructuras que entiende el layout (fondos, bordes y sombras, en
// paint.mjs). Lo que el motor no sabe pintar lanza un error con el nombre de la propiedad: el layout lo convierte en un aviso
// y sigue sin ese efecto.
import { parseColor } from "../color.mjs";
import * as plain from "../filters.mjs";
import * as mat from "../matrix.mjs";

/** Divide por comas (o espacios) de primer nivel, sin partir lo que hay dentro de paréntesis o de comillas. */
export function splitTop(s, sep = ",") {
  const seen = sep === " " ? words : pieces;
  let out = seen.get(s);
  if (!out) {
    if (seen.size > 5000) seen.clear(); // un valor animado es uno nuevo por fotograma
    seen.set(s, (out = split(s, sep)));
  }
  return out.slice();
}
const [words, pieces] = [new Map(), new Map()];

function split(s, sep) {
  const out = [];
  let depth = 0;
  let quote = "";
  let cur = "";
  for (const ch of s) {
    if (quote || ch === '"' || ch === "'") {
      quote = quote === ch ? "" : quote || ch;
      cur += ch;
      continue;
    }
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

// Tamaño de la composición, para vw, vh...: lo pone layoutFrame antes de leer estilos.
let view = [1920, 1080];
export const setViewport = (w, h) => {
  view = [w, h];
};

/** px que mide una unidad de longitud, o undefined si no se conoce. */
function unitPx(unit, fontSize, ch = fontSize / 2) {
  switch (unit) {
    case "px":
      return 1;
    case "em":
      return fontSize;
    case "rem":
      return 16;
    case "vw":
      return view[0] / 100;
    case "vh":
      return view[1] / 100;
    case "vmin":
      return Math.min(...view) / 100;
    case "vmax":
      return Math.max(...view) / 100;
    case "pt":
      return 4 / 3;
    case "pc":
      return 16;
    case "in":
      return 96;
    case "cm":
      return 96 / 2.54;
    case "mm":
      return 9.6 / 2.54;
    case "q":
      return 2.4 / 2.54;
    case "ch":
      return ch;
    case "ex":
      return fontSize / 2; // lo que mide en casi todas las letras; Chrome lo lee de la fuente
  }
  return /^[sld]v(w|h|min|max)$/.test(unit) ? unitPx(unit.slice(1), fontSize) : undefined;
}

const TURN = { deg: 1, rad: 180 / Math.PI, turn: 360, grad: 0.9 };
const MATH = /(?:^|[^\w-])(?:calc|min|max|clamp|abs|sign|round|mod|rem|sin|cos|tan|asin|acos|atan|atan2|pow|sqrt|hypot|log|exp)\(/i;
export const isMath = (s) => MATH.test(s);
const steps = { nearest: (v, s) => Math.floor(v / s + 0.5) * s, up: (v, s) => Math.ceil(v / s) * s, down: (v, s) => Math.floor(v / s) * s, "to-zero": (v, s) => Math.trunc(v / s) * s };
const FUNCS = {
  calc: (v) => v, min: Math.min, max: Math.max, clamp: (lo, v, hi) => Math.max(lo, Math.min(v, hi)), abs: Math.abs, sign: Math.sign,
  mod: (a, b) => a - b * Math.floor(a / b), rem: (a, b) => a % b, pow: Math.pow, sqrt: Math.sqrt, hypot: Math.hypot, exp: Math.exp,
  log: (v, base) => (base == null ? Math.log(v) : Math.log(v) / Math.log(base)),
  // Los ángulos se cuentan en grados; un número suelto son radianes, y eso no se distingue: ver `angles`.
  asin: (v) => (Math.asin(v) * 180) / Math.PI, acos: (v) => (Math.acos(v) * 180) / Math.PI, atan: (v) => (Math.atan(v) * 180) / Math.PI, atan2: (y, x) => (Math.atan2(y, x) * 180) / Math.PI,
};

/** Valor de una expresión de CSS (calc, min, clamp...) en px o en grados. `size`: lo que mide el 100 %. */
function calculate(s, { fontSize = 16, ch } = {}, size = 0) {
  const tokens = s.toLowerCase().match(/[-+]?(?:\d+\.?\d*|\.\d+)(?:e[-+]?\d+)?(?:%|[a-z]+)?|[a-z][\w-]*\(?|[-+*/(),]|\S/g) ?? [];
  let at = 0;
  let angles = false;
  const fail = () => {
    throw new Error(`"${s}" is not supported`);
  };
  const expect = (t) => (tokens[at++] === t ? null : fail());
  const args = () => {
    const out = [sum()];
    while (tokens[at] === ",") at++, out.push(sum());
    expect(")");
    return out;
  };
  const value = () => {
    const t = tokens[at++] ?? fail();
    if (t === "(") return args()[0];
    if (t === "-") return -value();
    if (t.endsWith("(")) {
      const name = t.slice(0, -1);
      if (name === "round") {
        const how = steps[tokens[at]] && tokens[at + 1] === "," ? steps[tokens[at]] : null;
        if (how) at += 2;
        const [v, step = 1] = args();
        return (how ?? steps.nearest)(v, step);
      }
      if (/^(sin|cos|tan)$/.test(name)) {
        angles = false;
        const [v] = args();
        return Math[name](angles ? (v * Math.PI) / 180 : v);
      }
      return FUNCS[name] ? FUNCS[name](...args()) : fail();
    }
    if (t === "pi") return Math.PI;
    if (t === "e") return Math.E;
    if (t === "infinity") return Infinity;
    const [, n, unit] = t.match(/^([-+]?[\d.]+(?:e[-+]?\d+(?![a-z]))?)(%|[a-z]*)$/) ?? fail();
    if (unit === "%") return (Number(n) * size) / 100;
    if (TURN[unit]) angles = true;
    return Number(n) * (unit ? TURN[unit] ?? unitPx(unit, fontSize, ch) ?? fail() : 1);
  };
  const product = () => {
    let v = value();
    while (tokens[at] === "*" || tokens[at] === "/") v = tokens[at++] === "*" ? v * value() : v / value();
    return v;
  };
  const sum = () => {
    let v = product();
    for (;;) {
      if (tokens[at] === "+" || tokens[at] === "-") v = tokens[at++] === "+" ? v + product() : v - product();
      else return v;
    }
  };
  const v = sum();
  if (at < tokens.length || Number.isNaN(v)) fail();
  return v;
}

/** Longitud que mezcla px con el tamaño de otra caja ("calc(100% - 20px)"): solo se sabe al colocarla. */
export class Mixed {
  constructor(at) {
    /** px, si el 100 % mide `size`. */
    this.at = at;
  }
}

/** Longitud CSS -> px (número), { percent }, un Mixed, "auto" o undefined. `fontSize` para em y `ch`, lo que mide un "0". */
export function length(v, opts = {}) {
  if (v == null || v === "") return undefined;
  if (typeof v === "number") return v;
  const { fontSize = 16, ch } = opts;
  const s = String(v).trim();
  if (s === "auto") return "auto";
  const m = s.match(/^([-+]?(?:\d+\.?\d*|\.\d+)(?:e[-+]?\d+)?)(%|[a-z]*)$/i);
  if (m) {
    if (m[2] === "%") return { percent: Number(m[1]) };
    const px = m[2] ? unitPx(m[2].toLowerCase(), fontSize, ch) : 1;
    if (px != null && Number.isFinite(Number(m[1]) * px)) return Number(m[1]) * px;
  }
  if (!isMath(s)) throw new Error(`length "${s}" is not supported`);
  if (!s.includes("%")) return calculate(s, opts);
  calculate(s, opts, 1); // si está mal escrita, que se diga ya
  return new Mixed((size) => calculate(s, opts, size));
}

/** px de una longitud ya leída, si el 100 % mide `size`. */
export const resolve = (l, size) => (typeof l === "number" ? l : l instanceof Mixed ? l.at(size) : (size * l.percent) / 100);

/** Color CSS -> [r, g, b, a] (0..255, alfa 0..1). `current`: el valor de currentColor. */
export const color = (css, current) => parseColor(css, current);

const SIDES = { top: 0, right: 90, bottom: 180, left: 270 };

/** Longitud en px de un lado que mide `size` (para los porcentajes). */
export const along = (v, size, opts) => {
  const l = length(v, opts);
  if (l == null || l === "auto") throw new Error(`length "${v}" is not supported here`);
  return resolve(l, size);
};

/** De un valor de 1 a 4 partes, la de cada lado (o esquina): arriba, derecha, abajo e izquierda. */
export function four(v) {
  const [t, r = t, b = t, l = r] = typeof v === "number" ? [v] : splitTop(String(v), " ");
  return [t, r, b, l];
}

/** Valor de border-radius en una caja de w x h -> [x, y] de cada esquina, desde la de arriba a la izquierda y en sentido horario. */
export function corners(v, w, h, opts) {
  const [x, y = x] = typeof v === "number" ? [v] : splitTop(String(v), "/");
  const [xs, ys] = [four(x), four(y)];
  return xs.map((c, i) => [along(c, w, opts), along(ys[i], h, opts)].map((n) => Math.max(0, n)));
}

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
    const all = round ? corners(round, w, h, opts) : [[0, 0]];
    const radius = all.every((c) => c[0] === all[0][0] && c[1] === all[0][0]) ? all[0][0] : all;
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

/** Longitud en px, o un error si es un porcentaje. */
const px = (v, opts) => {
  const l = length(v, opts);
  if (typeof l !== "number") throw new Error(`length "${v}" is not supported here (no percentages)`);
  return l;
};
/** Si un trozo de un valor es un largo (y no un color ni una palabra). */
export const isLength = (t) => /^[-+]?(\d|\.\d)/.test(t) || isMath(t);

/** text-shadow -> [{ x, y, blur, color? }], la primera encima; sin color es la del texto. */
/** opacity: un número o un porcentaje, entre 0 y 1. */
export function opacity(v) {
  const n = typeof v === "string" && /^[-+.\d]+%$/.test(v.trim()) ? parseFloat(v) / 100 : Number(v);
  if (Number.isNaN(n)) throw new Error(`${v} is not a number`);
  return Math.min(1, Math.max(0, n));
}

export function textShadow(v, opts) {
  if (v == null || String(v).trim() === "none") return [];
  return splitTop(String(v)).map((one) => {
    const tokens = splitTop(one, " ");
    const [x = 0, y = 0, blur = 0] = tokens.filter(isLength).map((t) => px(t, opts));
    const color = tokens.find((t) => !isLength(t));
    if (!color || /^currentcolor$/i.test(color)) return { x, y, blur };
    const c = parseColor(color, opts?.color); // si no se entiende, que se diga ya
    return { x, y, blur, color: /currentcolor/i.test(color) ? `rgba(${c.join(", ")})` : color };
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

/** Ángulo CSS -> grados. */
export const angle = (v) => (isMath(String(v)) ? calculate(String(v)) : plain.angle(v));
/** Número o porcentaje (50 % es 0.5). */
const ratio = (v) => (isMath(String(v)) ? calculate(String(v), {}, 1) : plain.ratio(v));

/**
 * filter (o backdrop-filter) -> { blur, steps, unsupported }: con solo desenfoques, su sigma en px; si no, todos los pasos en
 * orden (ver filters.mjs). `unsupported`: un mensaje por cada función que se salta.
 */
export function filter(v, opts = {}) {
  const { steps, errors } = plain.parseFilter(v, { length: (l) => px(l, opts), ratio, angle, ...(opts.color && { color: opts.color }) });
  const blur = plain.onlyBlur(steps);
  return blur == null ? { blur: 0, steps, unsupported: errors } : { blur, steps: [], unsupported: errors };
}

/**
 * transform -> { tx, ty, scale, rotate }: p' = t + scale * R(rotate) * p (alrededor del transform-origin, que aplica el
 * layout), con rotate en grados. Si hace algo más (escala desigual o negativa, skew, 3D...), { matrix }: 16 números como los de
 * matrix3d(). Las funciones se componen en orden, como en CSS. `w`, `h`: tamaño de la caja, para los porcentajes.
 */
export function transform(v, w, h, opts) {
  const out = { tx: 0, ty: 0, scale: 1, rotate: 0 };
  if (v == null || String(v).trim() === "none") return out;
  const steps = plain.functions(v).map(([name, raw]) => {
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
/** font-weight -> número. `from`: el de la caja de fuera, para bolder y lighter. */
export function fontWeight(v, from = 400) {
  if (typeof v === "number") return v;
  if (v === "bolder") return from < 350 ? 400 : from < 550 ? 700 : 900;
  if (v === "lighter") return from < 550 ? 100 : from < 750 ? 400 : 700;
  return WEIGHTS[v] ?? Number(v);
}

/** Atajo `font: [style] [weight] size[/line-height] family`. */
export function font(v) {
  const key = String(v);
  let out = fonts.get(key);
  if (!out) {
    if (fonts.size > 5000) fonts.clear();
    fonts.set(key, (out = readFont(key)));
  }
  return out;
}
const fonts = new Map();

function readFont(v) {
  const tokens = splitTop(v, " ");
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
  out.fontSize = /^[\d.]+(px)?$/.test(size) ? length(size) : size; // los demás dependen de la letra de fuera
  if (lh) out.lineHeight = /^[\d.]+$/.test(lh) ? Number(lh) : lh;
  out.fontFamily = tokens.slice(i + 1).join(" ");
  return out;
}
