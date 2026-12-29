// Traductor de valores CSS de `style={{...}}` a números y estructuras que entiende el layout. Lo que el motor no sabe
// pintar (rotaciones, sombras interiores, calc()...) lanza un error con el nombre de la propiedad: el layout lo convierte
// en un aviso y sigue sin ese efecto.
import { parseColor } from "../color.mjs";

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

// Tamaño de la composición, para vw, vh...: lo pone layoutFrame antes de leer estilos.
let view = [1920, 1080];
export const setViewport = (w, h) => {
  view = [w, h];
};

/** px que mide una unidad de longitud, o undefined si no se conoce. */
function unitPx(unit, fontSize) {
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
    // Lo que miden en casi todas las letras; Chrome lo lee de la fuente.
    case "ex":
    case "ch":
      return fontSize / 2;
  }
  return /^[sld]v(w|h|min|max)$/.test(unit) ? unitPx(unit.slice(1), fontSize) : undefined;
}

const TURN = { deg: 1, rad: 180 / Math.PI, turn: 360, grad: 0.9 };
const MATH = /(?:^|[^\w-])(?:calc|min|max|clamp|abs|sign|round|mod|rem|sin|cos|tan|asin|acos|atan|atan2|pow|sqrt|hypot|log|exp)\(/i;
const isMath = (s) => MATH.test(s);
const steps = { nearest: (v, s) => Math.floor(v / s + 0.5) * s, up: (v, s) => Math.ceil(v / s) * s, down: (v, s) => Math.floor(v / s) * s, "to-zero": (v, s) => Math.trunc(v / s) * s };
const FUNCS = {
  calc: (v) => v, min: Math.min, max: Math.max, clamp: (lo, v, hi) => Math.max(lo, Math.min(v, hi)), abs: Math.abs, sign: Math.sign,
  mod: (a, b) => a - b * Math.floor(a / b), rem: (a, b) => a % b, pow: Math.pow, sqrt: Math.sqrt, hypot: Math.hypot, exp: Math.exp,
  log: (v, base) => (base == null ? Math.log(v) : Math.log(v) / Math.log(base)),
  // Los ángulos se cuentan en grados; un número suelto son radianes, y eso no se distingue: ver `angles`.
  asin: (v) => (Math.asin(v) * 180) / Math.PI, acos: (v) => (Math.acos(v) * 180) / Math.PI, atan: (v) => (Math.atan(v) * 180) / Math.PI, atan2: (y, x) => (Math.atan2(y, x) * 180) / Math.PI,
};

/** Valor de una expresión de CSS (calc, min, clamp...) en px o en grados. `size`: lo que mide el 100 %. */
function calculate(s, { fontSize = 16 } = {}, size = 0) {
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
    return Number(n) * (unit ? TURN[unit] ?? unitPx(unit, fontSize) ?? fail() : 1);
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

/** Longitud CSS -> px (número), { percent }, un Mixed, "auto" o undefined. `fontSize` para em. */
export function length(v, opts = {}) {
  if (v == null || v === "") return undefined;
  if (typeof v === "number") return v;
  const { fontSize = 16 } = opts;
  const s = String(v).trim();
  if (s === "auto") return "auto";
  const m = s.match(/^([-+]?(?:\d+\.?\d*|\.\d+)(?:e[-+]?\d+)?)(%|[a-z]*)$/i);
  if (m) {
    if (m[2] === "%") return { percent: Number(m[1]) };
    const px = m[2] ? unitPx(m[2].toLowerCase(), fontSize) : 1;
    if (px != null) return Number(m[1]) * px;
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
  if (typeof l !== "number") throw new Error(`length "${v}" is not supported here (no percentages)`);
  return l;
};
const isLength = (t) => /^[-+]?(\d|\.\d)/.test(t) || isMath(t);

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

const num = (s, size) => {
  const t = s.trim();
  if (t.endsWith("%")) return (parseFloat(t) / 100) * size;
  return parseFloat(t);
};

/** Ángulo CSS -> grados. */
export function angle(v) {
  if (isMath(String(v))) return calculate(String(v));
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

/**
 * transform -> { tx, ty, scale, rotate }: p' = t + scale * R(rotate) * p (alrededor del transform-origin, que aplica el
 * layout), con rotate en grados. Las funciones se componen en orden, como en CSS. `w`, `h`: tamaño de la caja, para los
 * porcentajes.
 */
export function transform(v, w, h) {
  const out = { tx: 0, ty: 0, scale: 1, rotate: 0 };
  if (v == null || String(v).trim() === "none") return out;
  for (const fn of String(v).matchAll(/([a-zA-Z0-9]+)\(([^)]*)\)/g)) {
    const [, name, raw] = fn;
    const args = raw.split(",").map((a) => a.trim());
    const translate = (x, y) => {
      const a = (out.rotate * Math.PI) / 180;
      out.tx += out.scale * (Math.cos(a) * x - Math.sin(a) * y);
      out.ty += out.scale * (Math.sin(a) * x + Math.cos(a) * y);
    };
    switch (name) {
      case "translate":
      case "translate3d":
        translate(num(args[0], w), args[1] ? num(args[1], h) : 0);
        break;
      case "translateX":
        translate(num(args[0], w), 0);
        break;
      case "translateY":
        translate(0, num(args[0], h));
        break;
      case "scale":
      case "scale3d": {
        const sx = parseFloat(args[0]);
        const sy = args[1] ? parseFloat(args[1]) : sx;
        if (Math.abs(sx - sy) > 1e-6) throw new Error(`transform scale(${raw}) with different x and y is not supported`);
        out.scale *= sx;
        break;
      }
      case "rotate":
      case "rotateZ":
        out.rotate += angle(args[0]);
        break;
      default:
        throw new Error(`transform ${name}() is not supported`);
    }
  }
  return out;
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
