// Valores de CSS tal como salen de una hoja de estilos: sustituye var(), calcula calc() y compañía, pasa a px las unidades de la
// ventana y a rgba() los colores modernos, para que el layout reciba lo mismo que se escribiría a mano en `style`.
import { parseColor } from "../animation.mjs";

/** Posición del paréntesis que cierra el de `s[open]`, sin contar los de dentro ni los de los textos; -1 si no se cierra. */
export function closing(s, open) {
  let depth = 0;
  for (let i = open; i < s.length; i++) {
    const c = s[i];
    if (c === "\\") i++;
    else if (c === '"' || c === "'") {
      while (++i < s.length && s[i] !== c) if (s[i] === "\\") i++;
    } else if (c === "(") depth++;
    else if (c === ")" && --depth === 0) return i;
  }
  return -1;
}

/** Parte por un separador de primer nivel (`","`, `"/"`, o `" "` para cualquier espacio), sin tocar paréntesis ni textos. */
export function split(s, sep) {
  const out = [];
  let cur = "";
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    let end = i;
    if (c === "\\") end = i + 1;
    else if (c === "(") end = closing(s, i);
    else if (c === '"' || c === "'") {
      while (++end < s.length && s[end] !== c) if (s[end] === "\\") end++;
    }
    if (end < 0) end = s.length;
    if (end === i && (sep === " " ? /\s/.test(c) : c === sep)) {
      out.push(cur.trim());
      cur = "";
    } else cur += s.slice(i, end + 1);
    i = end;
  }
  out.push(cur.trim());
  return sep === " " ? out.filter(Boolean) : out;
}

/** Cambia las funciones cuyo nombre acepta `pick`, de izquierda a derecha y de fuera adentro: `fn(nombre, argumentos)` -> texto. */
function replaceCalls(s, pick, fn) {
  let out = "";
  let from = 0;
  const re = /"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|(?<![\w-])(-?[a-z][\w-]*)\(/gi;
  for (let m; (m = re.exec(s)); ) {
    if (!m[1] || !pick(m[1].toLowerCase())) {
      if (m[1]?.toLowerCase() === "url") re.lastIndex = Math.max(re.lastIndex, closing(s, re.lastIndex - 1));
      continue;
    }
    const open = re.lastIndex - 1;
    const end = closing(s, open);
    if (end < 0) break;
    out += s.slice(from, m.index) + fn(m[1].toLowerCase(), s.slice(open + 1, end));
    from = re.lastIndex = end + 1;
  }
  return from ? out + s.slice(from) : s;
}

// ---------- var() ----------

const INVALID = Symbol("invalid");

/** Sustituye los var() de un valor. `lookup(nombre)` da el de una propiedad, o undefined. null si el valor queda sin sentido. */
export function substitute(value, lookup) {
  if (!/var\(/i.test(value)) return value;
  try {
    return replaceCalls(value, (n) => n === "var", (_, args) => {
      const comma = split(args, ",")[0].length;
      const at = args.indexOf(",", args.search(/\S|$/) + comma);
      const found = lookup((at < 0 ? args : args.slice(0, at)).trim());
      if (found != null) return found;
      const spare = at < 0 ? null : substitute(args.slice(at + 1).trim(), lookup);
      if (spare == null) throw INVALID;
      return spare;
    });
  } catch (e) {
    if (e === INVALID) return null;
    throw e;
  }
}

// ---------- calc() ----------

const MATH = new Set("calc min max clamp abs sign round mod rem pow sqrt hypot exp log sin cos tan asin acos atan atan2 -webkit-calc".split(" "));
const CONSTANTS = { pi: Math.PI, e: Math.E, infinity: Infinity, "-infinity": -Infinity, nan: NaN };
const ANGLES = { deg: 1, grad: 0.9, rad: 180 / Math.PI, turn: 360 };
const ABSOLUTE = { px: 1, in: 96, cm: 96 / 2.54, mm: 96 / 25.4, q: 96 / 101.6, pt: 96 / 72, pc: 16 };
const DIMENSION = /^([-+]?(?:\d+\.?\d*|\.\d+)(?:e[-+]?\d+)?)([a-z%]*)$/i;

/** Un número con su unidad: { n } sin ella, { px, pct } de longitud o { deg }. null si la unidad no se conoce. */
function quantity(v, unit, env) {
  const u = unit.toLowerCase();
  if (!u) return { n: v };
  if (u === "%") return { px: 0, pct: v };
  if (ANGLES[u]) return { deg: v * ANGLES[u] };
  if (ABSOLUTE[u]) return { px: v * ABSOLUTE[u], pct: 0 };
  if (u === "em") return { px: v * env.fontSize, pct: 0 };
  if (u === "rem") return { px: v * env.rootFontSize, pct: 0 };
  if (u === "ms" || u === "s") return { sec: u === "s" ? v : v / 1000 };
  const view = u.match(/^[sld]?(vw|vh|vi|vb|vmin|vmax)$/)?.[1];
  if (!view) return null;
  const { width: w, height: h } = env;
  const side = { vw: w, vi: w, vh: h, vb: h, vmin: Math.min(w, h), vmax: Math.max(w, h) }[view];
  return { px: (v * side) / 100, pct: 0 };
}

const kind = (q) => Object.keys(q).filter((k) => k !== "pct")[0];
const scale = (q, k) => Object.fromEntries(Object.entries(q).map(([u, v]) => [u, v * k]));
const fail = (why) => {
  throw new Error(why);
};
function add(a, b, sign) {
  if (kind(a) !== kind(b)) fail("mixed units");
  return Object.fromEntries(Object.keys(a).map((u) => [u, a[u] + sign * b[u]]));
}
/** Valor comparable de una longitud: las que mezclan px y % no se pueden comparar sin saber el tamaño de la caja. */
function plain(q) {
  if (q.pct && q.px) fail("percentages");
  return q.pct || (q.n ?? q.deg ?? q.sec ?? q.px);
}
function same(list) {
  const unit = (q) => (q.pct ? "%" : q.px === 0 ? "" : kind(q));
  const units = new Set(list.map(unit).filter(Boolean));
  if (units.size > 1) fail("percentages");
}
const like = (q, v) => (q.pct ? { px: 0, pct: v } : { ...Object.fromEntries(Object.keys(q).map((k) => [k, 0])), [kind(q)]: v });
const radians = (q) => (q.deg != null ? (q.deg * Math.PI) / 180 : q.n);

function mathCall(name, args, env) {
  if (name.endsWith("calc")) return sum(args, env);
  let strategy = "nearest";
  let list = split(args, ",");
  if (name === "round" && /^(nearest|up|down|to-zero)$/.test(list[0])) strategy = list.shift();
  if (name === "clamp" && list.includes("none")) {
    const [lo, v, hi] = list;
    return mathCall(lo === "none" ? "min" : "max", lo === "none" ? `${v},${hi}` : `${lo},${v}`, env);
  }
  list = list.map((a) => sum(a, env));
  const [a, b] = list;
  const nums = list.map((q) => q.n);
  switch (name) {
    case "min":
    case "max": {
      same(list);
      const best = Math[name](...list.map(plain));
      return list.find((q) => plain(q) === best) ?? like(a, best);
    }
    case "clamp":
      return mathCall("max", `${write(a)},min(${write(b)},${write(list[2])})`, env);
    case "abs":
      return like(a, Math.abs(plain(a)));
    case "sign":
      return { n: Math.sign(plain(a)) };
    case "mod":
    case "rem": {
      same(list);
      const [x, y] = [plain(a), plain(b)];
      return like(a, name === "rem" ? x % y : x - y * Math.floor(x / y));
    }
    case "round": {
      if (b) same(list);
      const step = b ? plain(b) : 1;
      const by = { nearest: Math.round, up: Math.ceil, down: Math.floor, "to-zero": Math.trunc }[strategy];
      return like(a, by(plain(a) / step) * step);
    }
    case "hypot":
      same(list);
      return like(a, Math.hypot(...list.map(plain)));
    case "log":
      return { n: Math.log(a.n) / (b ? Math.log(b.n) : 1) };
    case "sin":
    case "cos":
    case "tan":
      return { n: Math[name](radians(a)) };
    case "asin":
    case "acos":
    case "atan":
      return { deg: (Math[name](a.n) * 180) / Math.PI };
    case "atan2":
      return { deg: (Math.atan2(plain(a), plain(b)) * 180) / Math.PI };
    default:
      return { n: Math[name](...nums) };
  }
}

const TOKEN = /\s*(?:((?:\d+\.?\d*|\.\d+)(?:e[-+]?\d+)?)([a-z%]*)|(-?[a-z][\w-]*)(\()?|([-+*/(])|(\S))/iy;

/** Evalúa una suma de productos: { n } | { px, pct } | { deg }. */
function sum(text, env) {
  let at = 0;
  const peek = () => {
    TOKEN.lastIndex = at;
    return TOKEN.exec(text);
  };
  const unary = () => {
    const m = peek() ?? fail("unexpected end");
    at = TOKEN.lastIndex;
    if (m[1] != null) return quantity(Number(m[1]), m[2], env) ?? fail(`unit ${m[2]}`);
    if (m[5] === "-" || m[5] === "+") return scale(unary(), m[5] === "-" ? -1 : 1);
    if (m[5] === "(" || m[4]) {
      const end = closing(text, at - 1);
      if (end < 0) fail("unbalanced parentheses");
      const inside = text.slice(at, end);
      at = end + 1;
      return m[4] ? (MATH.has(m[3].toLowerCase()) ? mathCall(m[3].toLowerCase(), inside, env) : fail(`${m[3]}()`)) : sum(inside, env);
    }
    const c = m[3] != null ? CONSTANTS[m[3].toLowerCase()] : null;
    return c == null ? fail(`"${m[0].trim()}"`) : { n: c };
  };
  const product = () => {
    let a = unary();
    for (let m; (m = peek()) && (m[5] === "*" || m[5] === "/"); ) {
      at = TOKEN.lastIndex;
      const b = unary();
      if (m[5] === "*") a = b.n != null ? scale(a, b.n) : a.n != null ? scale(b, a.n) : fail("two units multiplied");
      else if (b.n != null) a = scale(a, 1 / b.n);
      else {
        same([a, b]);
        a = { n: plain(a) / plain(b) };
      }
    }
    return a;
  };
  let a = product();
  for (let m; (m = peek()) && (m[5] === "+" || m[5] === "-"); ) {
    at = TOKEN.lastIndex;
    a = add(a, product(), m[5] === "+" ? 1 : -1);
  }
  if (text.slice(at).trim()) fail(`"${text.slice(at).trim()}"`);
  return a;
}

const HUGE = 1e7; // calc(infinity * 1px): cabe de sobra en cualquier caja y se puede seguir operando con ello
const tidy = (v) => (Number.isNaN(v) ? 0 : Math.round(Math.min(HUGE, Math.max(-HUGE, v)) * 1e5) / 1e5 || 0);
function write(q) {
  if (q.n != null) return String(tidy(q.n));
  if (q.deg != null) return `${tidy(q.deg)}deg`;
  if (q.sec != null) return `${tidy(q.sec)}s`;
  if (!q.pct) return `${tidy(q.px)}px`;
  return q.px ? `calc(${tidy(q.pct)}% + ${tidy(q.px)}px)` : `${tidy(q.pct)}%`;
}

/** Calcula las funciones matemáticas de un valor. Las que dependen del tamaño de la caja se quedan como `calc(a% + b px)` o como estaban. */
function calculate(s, env) {
  return replaceCalls(s, (n) => MATH.has(n), (name, args) => {
    try {
      return write(mathCall(name, args, env));
    } catch {
      return `${name}(${args})`;
    }
  });
}

/** Longitud suelta en px, o null si no lo es o depende de algo más. */
export function pixels(s, env) {
  const text = calculate(String(s).trim(), env);
  const [, v, unit] = text.match(DIMENSION) ?? [];
  const q = v == null ? null : quantity(Number(v), unit, env);
  if (!q || q.pct || (q.n != null && q.n !== 0)) return null;
  return q.px ?? (q.n === 0 ? 0 : null);
}

// ---------- Colores ----------

const COLORS = /^(rgba?|hsla?|hwb|lab|lch|oklab|oklch|color|color-mix|light-dark)$/;
const MODERN = /(?<![\w-])(lab|lch|oklab|oklch|color|color-mix)\(/i;
const clamp = (v, lo = 0, hi = 1) => Math.min(hi, Math.max(lo, v));
const times = (m, [a, b, c]) => m.map(([x, y, z]) => x * a + y * b + z * c);
const toLinear = (v) => (Math.abs(v) <= 0.04045 ? v / 12.92 : Math.sign(v) * ((Math.abs(v) + 0.055) / 1.055) ** 2.4);
const toGamma = (v) => (Math.abs(v) <= 0.0031308 ? v * 12.92 : Math.sign(v) * (1.055 * Math.abs(v) ** (1 / 2.4) - 0.055));
const oklabToRgb = ([L, a, b]) => {
  const lms = [L + 0.3963377774 * a + 0.2158037573 * b, L - 0.1055613458 * a - 0.0638541728 * b, L - 0.0894841775 * a - 1.291485548 * b].map((v) => v ** 3);
  return times([[4.0767416621, -3.3077115913, 0.2309699292], [-1.2684380046, 2.6097574011, -0.3413193965], [-0.0041960863, -0.7034186147, 1.707614701]], lms).map(toGamma);
};
const rgbToOklab = (rgb) => {
  const lms = times([[0.4122214708, 0.5363325363, 0.0514459929], [0.2119034982, 0.6806995451, 0.1073969566], [0.0883024619, 0.2817188376, 0.6299787005]], rgb.map(toLinear)).map(Math.cbrt);
  return times([[0.2104542553, 0.793617785, -0.0040720468], [1.9779984951, -2.428592205, 0.4505937099], [0.0259040371, 0.7827717662, -0.808675766]], lms);
};
const labToRgb = ([L, a, b]) => {
  const y = (L + 16) / 116;
  const xyz = [a / 500 + y, y, y - b / 200].map((f, i) => [0.9642956, 1, 0.8251046][i] * (f > 6 / 29 ? f ** 3 : (116 * f - 16) / 903.2963));
  return times([[3.1338561, -1.6168667, -0.4906146], [-0.9787684, 1.9161415, 0.033454], [0.0719453, -0.2289914, 1.4052427]], xyz).map(toGamma);
};
const p3ToRgb = (v) => times([[1.2249402, -0.2249402, 0], [-0.0420569, 1.0420569, 0], [-0.0196376, -0.0786361, 1.0982736]], v.map(toLinear)).map(toGamma);
const hslToRgb = ([h, s, l]) => [0, 8, 4].map((n) => {
  const k = (n + (((h % 360) + 360) % 360) / 30) % 12;
  return l - s * Math.min(l, 1 - l) * Math.max(-1, Math.min(k - 3, 9 - k, 1));
});
const cartesian = ([l, c, h]) => [l, c * Math.cos((h * Math.PI) / 180), c * Math.sin((h * Math.PI) / 180)];

/** Color de CSS -> [r, g, b, a] de 0 a 1 (sin recortar), o null si no se sabe leer. */
function readColor(css, env) {
  const s = css.trim();
  const [, fn, body] = s.match(/^([a-z-]+)\((.*)\)$/is) ?? [];
  if (!fn) {
    if (/^currentcolor$/i.test(s)) return env.color == null ? null : readColor(env.color, { ...env, color: null });
    try {
      const [r, g, b, a] = parseColor(s);
      return [r / 255, g / 255, b / 255, a].every(Number.isFinite) ? [r / 255, g / 255, b / 255, a] : null;
    } catch {
      return null;
    }
  }
  const name = fn.toLowerCase();
  if (name === "light-dark") return readColor(split(body, ",")[0], env);
  if (name === "color-mix") return mixColors(split(body, ","), env);
  if (!COLORS.test(name) || /^\s*from\s/i.test(body)) return null;
  const legacy = split(body, ",");
  const [main, slash] = legacy.length > 1 ? [legacy.slice(0, 3), legacy[3]] : (([l, a]) => [split(l, " "), a])(split(body, "/"));
  const space = name === "color" ? main.shift()?.toLowerCase() : null;
  const num = (t, full) => (t === "none" || t == null ? 0 : t.endsWith("%") ? (parseFloat(t) / 100) * full : Number(t));
  const angle = (t) => (t === "none" ? 0 : (([, v, u]) => Number(v) * (ANGLES[u.toLowerCase()] ?? 1))(t.match(DIMENSION) ?? [0, NaN, ""]));
  const [x, y, z] = main;
  let rgb;
  if (name.startsWith("rgb")) rgb = main.map((v) => clamp(num(v, 255) / 255));
  else if (name.startsWith("hsl")) rgb = hslToRgb([angle(x), ...[y, z].map((v) => clamp(parseFloat(v) / 100))]);
  else if (name === "hwb") {
    const [w, b] = [y, z].map((v) => parseFloat(v) / 100);
    rgb = hslToRgb([angle(x), 1, 0.5]).map((v) => (w + b >= 1 ? w / (w + b) : v * (1 - w - b) + w));
  } else if (name === "oklab") rgb = oklabToRgb([clamp(num(x, 1)), num(y, 0.4), num(z, 0.4)]);
  else if (name === "oklch") rgb = oklabToRgb(cartesian([clamp(num(x, 1)), Math.max(0, num(y, 0.4)), angle(z)]));
  else if (name === "lab") rgb = labToRgb([clamp(num(x, 100), 0, 100), num(y, 125), num(z, 125)]);
  else if (name === "lch") rgb = labToRgb(cartesian([clamp(num(x, 100), 0, 100), Math.max(0, num(y, 150)), angle(z)]));
  else if (space === "srgb") rgb = main.map((v) => num(v, 1));
  else if (space === "srgb-linear") rgb = main.map((v) => toGamma(num(v, 1)));
  else if (space === "display-p3") rgb = p3ToRgb(main.map((v) => num(v, 1)));
  else return null;
  const out = [...rgb, slash == null ? 1 : clamp(num(slash, 1))];
  return out.length === 4 && out.every(Number.isFinite) ? out : null;
}

/** color-mix(): una mezcla de dos colores en el espacio que diga. */
function mixColors([how, ...rest], env) {
  const [, space, hue] = how.match(/^in\s+([\w-]+)(?:\s+(\w+)\s+hue)?$/i) ?? [];
  if (!SPACES[space?.toLowerCase()] || rest.length !== 2) return null;
  const parts = rest.map((p) => {
    const at = p.match(/^([\d.]+)%\s+|\s+([\d.]+)%$/);
    return { c: readColor(at ? p.replace(at[0], "") : p, env), p: at ? Number(at[1] ?? at[2]) / 100 : null };
  });
  if (parts.some((v) => !v.c)) return null;
  let [p, q] = parts.map((v) => v.p);
  p ??= q == null ? 0.5 : 1 - q;
  q ??= 1 - p;
  if (!(p + q > 0)) return null;
  const mixed = blend(parts[0].c, parts[1].c, q / (p + q), space.toLowerCase(), hue);
  mixed[3] *= Math.min(1, p + q);
  return mixed;
}

const polar = ([l, a, b]) => [l, Math.hypot(a, b), Math.hypot(a, b) < 1e-4 ? null : (Math.atan2(b, a) * 180) / Math.PI];
const rgbToHsl = ([r, g, b]) => {
  const [hi, lo] = [Math.max(r, g, b), Math.min(r, g, b)];
  const [l, d] = [(hi + lo) / 2, hi - lo];
  if (d < 1e-6) return [null, 0, l];
  const h = hi === r ? ((g - b) / d) % 6 : hi === g ? (b - r) / d + 2 : (r - g) / d + 4;
  return [h * 60, d / (1 - Math.abs(2 * l - 1)), l];
};
/** Espacios en que se mezclan colores: de sRGB, a sRGB y qué componente es un tono. */
const SPACES = {
  srgb: [(v) => v, (v) => v],
  "srgb-linear": [(v) => v.map(toLinear), (v) => v.map(toGamma)],
  oklab: [rgbToOklab, oklabToRgb],
  oklch: [(v) => polar(rgbToOklab(v)), (v) => oklabToRgb(cartesian(v)), 2],
  hsl: [rgbToHsl, hslToRgb, 0],
};
// Casi iguales a la vista, y sin su propia cuenta.
Object.assign(SPACES, { lab: SPACES.oklab, lch: SPACES.oklch, hwb: SPACES.hsl });

/** Mezcla [r, g, b, a] con el alfa premultiplicado, como CSS. `hue`: por qué lado va el tono (shorter, longer...). */
function blend(a, b, t, space, hue = "shorter") {
  const [to, from, tone = -1] = SPACES[space];
  const [x, y] = [to(a.slice(0, 3)), to(b.slice(0, 3))];
  const alpha = a[3] * (1 - t) + b[3] * t;
  if (tone >= 0) {
    // Un gris o un transparente no tiene tono: vale el del otro.
    if (a[3] === 0 || x[tone] == null) x[tone] = y[tone] ?? 0;
    if (b[3] === 0 || y[tone] == null) y[tone] = x[tone];
    const d = ((y[tone] - x[tone]) % 360 + 360) % 360; // siempre hacia delante
    const far = d > 180 || (d === 180 && y[tone] < x[tone]);
    const back = { shorter: far, longer: !far && d > 0, increasing: false, decreasing: d > 0 }[hue.toLowerCase()] ?? far;
    y[tone] = x[tone] + (back ? d - 360 : d);
  }
  const mix = (v, i) => (i === tone ? v * (1 - t) + y[i] * t : alpha ? (v * a[3] * (1 - t) + y[i] * b[3] * t) / alpha : 0);
  return [...from(x.map(mix)), alpha];
}

const byte = (v) => Math.round(clamp(v) * 255);
const writeColor = ([r, g, b, a]) => `rgba(${byte(r)}, ${byte(g)}, ${byte(b)}, ${Math.round(a * 1e4) / 1e4})`;

/** Pasa a rgba() las funciones de color de un valor; las que no sabe leer se quedan como están (y el layout avisa). */
function colors(s, env) {
  const out = replaceCalls(s, (n) => COLORS.test(n), (name, args) => {
    const c = readColor(`${name}(${args})`, env);
    return c ? writeColor(c) : `${name}(${args})`;
  });
  return env.color == null ? out : out.replace(/(?<![\w-])currentcolor(?![\w-])/gi, env.color);
}

const STEPS = 8;

/**
 * Degradados que no se mezclan en sRGB (`in oklab`, o con colores que lo piden por defecto): las mismas paradas y otras entre
 * medias, para que en sRGB den lo mismo.
 */
function gradients(s, env) {
  if (!/gradient\(/i.test(s)) return s;
  return replaceCalls(s, (n) => n.endsWith("gradient"), (name, args) => {
    const parts = split(args, ",");
    const space = parts[0].match(/(?:^|\s)in\s+([\w-]+)(\s+(shorter|longer|increasing|decreasing)\s+hue)?/i);
    if (space) parts[0] = parts[0].replace(space[0], "").trim();
    if (!parts[0]) parts.shift();
    const how = (space?.[1] ?? (MODERN.test(args) ? "oklab" : "srgb")).toLowerCase();
    if (how === "srgb" || !SPACES[how]) return `${name}(${parts.join(", ")})`;
    const steps = SPACES[how][2] == null ? STEPS : 2 * STEPS;
    const out = [];
    let last = null;
    for (const p of parts) {
      const [c, ...at] = split(p, " ");
      const rgba = readColor(c, env);
      const spots = at.map((v) => (/^-?[\d.]+%$/.test(v) ? parseFloat(v) : null));
      const stop = rgba && { rgba, at: spots.length ? spots : [undefined] };
      // Solo entre dos colores seguidos cuyo sitio se sabe: 0 % y 100 % en los extremos si no lo dicen.
      if (stop && !last && spots.length === 0) stop.at = [0];
      if (stop && p === parts.at(-1) && spots.length === 0) stop.at = [100];
      if (stop && last && last.at.at(-1) != null && stop.at[0] != null) {
        const [from, to] = [last.at.at(-1), stop.at[0]];
        for (let k = 1; k < steps && to > from; k++) out.push(`${writeColor(blend(last.rgba, rgba, k / steps, how, space?.[3]))} ${tidy(from + ((to - from) * k) / steps)}%`);
      }
      out.push(p);
      last = stop;
    }
    return `${name}(${out.join(", ")})`;
  });
}

const VIEWPORT = /(?<![\w.#-])([-+]?(?:\d+\.?\d*|\.\d+))([sld]?v(?:w|h|i|b|min|max)|in|cm|mm|q|pt|pc|rem)(?![\w-])/gi;

/** Valor de una declaración, ya sin var(), como lo lee el layout. `env`: { width, height, fontSize, rootFontSize, color }. */
export function resolveValue(value, env) {
  let s = value;
  if (s.includes("(")) s = calculate(s, env);
  if (/["']|url\(/i.test(s)) return s.includes("(") && !/^["']/.test(s) ? colors(s, env) : s;
  s = s.replace(VIEWPORT, (all, v, unit) => (unit.toLowerCase() === "rem" && env.rootFontSize === 16 ? all : `${tidy(quantity(Number(v), unit, env).px)}px`));
  return colors(gradients(s, env), env);
}

/** Si un color se ve; true con los que no se saben leer. */
export const visible = (css, env = {}) => readColor(css, env)?.[3] !== 0;
