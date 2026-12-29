// Texto de los valores de CSS: partirlo por donde toca, sustituir var() y calcular calc() y compañía con sus unidades. Es la única
// cuenta de longitudes que hay: la usan los `style` (css.mjs), las hojas de estilos (styles.mjs), los <svg> y los filtros del SDK.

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
const CALL = new RegExp(`(?<![\\w-])(?:${[...MATH].join("|")})\\(`, "i");
/** Si en un valor hay alguna cuenta. */
export const isMath = (s) => CALL.test(s);
const CONSTANTS = { pi: Math.PI, e: Math.E, infinity: Infinity, "-infinity": -Infinity, nan: NaN };
const ANGLES = { deg: 1, grad: 0.9, rad: 180 / Math.PI, turn: 360 };
const ABSOLUTE = { px: 1, in: 96, cm: 96 / 2.54, mm: 96 / 25.4, q: 96 / 101.6, pt: 96 / 72, pc: 16 };
const DIMENSION = /^([-+]?(?:\d+\.?\d*|\.\d+)(?:e[-+]?\d+)?)([a-z%]*)$/i;

// Tamaño de la composición, para vw, vh...: lo pone layoutFrame antes de leer estilos.
let view = [1920, 1080];
export const setViewport = (w, h) => {
  view = [w, h];
};

// Píxeles de la salida que ocupa cada px (--scale): lo ponen layoutFrame y elementSize, como el tamaño.
let density = 1;
export const setDensity = (v) => {
  density = v;
};
export const pixelRatio = () => density;

/** `v` px redondeados con `how` contando en píxeles de la salida. */
export const inPixels = (v, how) => how(v * density) / density;

// Chrome cuenta en 1/64 de píxel, y trunca.
const units = (v) => Math.floor(v * density * 64 + 0.01);
const whole = (units) => Math.floor(units / 64 + 0.5) / density;
export const toUnit = (v) => units(v) / 64 / density;

/** El píxel de la salida en el que Chrome pone lo que está en `v` px: el más cercano, y la mitad va hacia delante. */
export const toPixel = (v) => whole(units(v));

/** Lo que pinta Chrome de algo que va de `at` a `at + size` px -> [principio, largo]: de píxel a píxel, y al menos uno si se llega a ver. */
export function pixelSpan(at, size) {
  const [from, long] = [units(at), units(size)];
  return [whole(from), Math.max(whole(from + long) - whole(from), long > 4 ? 1 / density : 0)];
}

/**
 * Un número con su unidad: { n } sin ella, { px, pct } de longitud, { deg } o { sec }. null si la unidad no se conoce. En `env`:
 * `fontSize` y `rootFontSize`; `ch`, lo que mide un "0" (null: no se sabe todavía); `lh` y `rlh`, una línea; `width` y `height` de la composición, y `size`, lo que
 * mide el 100 %, si se sabe.
 */
function quantity(v, unit, env) {
  const u = unit.toLowerCase();
  if (!u) return { n: v };
  if (u === "%") return env.size == null ? { px: 0, pct: v } : { px: (v * env.size) / 100, pct: 0 };
  if (ANGLES[u]) return { deg: v * ANGLES[u] };
  if (ABSOLUTE[u]) return { px: v * ABSOLUTE[u], pct: 0 };
  const { fontSize = 16, rootFontSize = 16, ch = fontSize / 2, width: w = view[0], height: h = view[1] } = env;
  if (u === "em") return { px: v * fontSize, pct: 0 };
  if (u === "rem") return { px: v * rootFontSize, pct: 0 };
  if (u === "ex") return { px: (v * fontSize) / 2, pct: 0 }; // lo que mide en casi todas las letras; Chrome lo lee de la fuente
  if (u === "ch") return ch == null ? null : { px: v * ch, pct: 0 };
  if (u === "lh" || u === "rlh") return env[u] == null ? null : { px: v * env[u], pct: 0 }; // solo se saben con la letra medida
  if (u === "ms" || u === "s") return { sec: u === "s" ? v : v / 1000 };
  const of = u.match(/^[sld]?(vw|vh|vi|vb|vmin|vmax)$/)?.[1];
  if (!of) return null;
  const side = { vw: w, vi: w, vh: h, vb: h, vmin: Math.min(w, h), vmax: Math.max(w, h) }[of];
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
    case "clamp": {
      same(list);
      const v = Math.max(plain(a), Math.min(plain(b), plain(list[2])));
      return list.find((q) => plain(q) === v) ?? like(a, v);
    }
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

/**
 * Un valor de CSS entero, sea un número con su unidad o una cuenta: ver `quantity`. null si no es ninguna de las dos cosas. Una cuenta que
 * compara px con % sin saber cuánto mide el 100 % (`env.size`) lanza un error, y también una mal escrita.
 */
export function evaluate(s, env = {}) {
  const [, v, unit] = s.match(DIMENSION) ?? [];
  if (v != null) return quantity(Number(v), unit, env);
  if (!isMath(s)) return null;
  const q = sum(s, env);
  for (const k in q) q[k] = Number.isNaN(q[k]) ? 0 : Math.min(HUGE, Math.max(-HUGE, q[k]));
  return q;
}

/** Longitud suelta en px, o null si no lo es o depende de algo más. */
export function pixels(s, env) {
  let q = null;
  try {
    q = evaluate(String(s).trim(), env);
  } catch {
    // mezcla px con %, o está mal escrita
  }
  if (!q || q.pct || (q.n != null && q.n !== 0)) return null;
  return q.px ?? (q.n === 0 ? 0 : null);
}

/** Número sin unidad, también si es una cuenta; NaN si no lo es. */
export function number(v) {
  if (typeof v !== "string" || !isMath(v)) return Number(v);
  try {
    return evaluate(v.trim())?.n ?? NaN;
  } catch {
    return NaN;
  }
}

/** Lo mismo, y un porcentaje es una fracción: "50%" -> 0.5, y "calc(50% * -1)" -> -0.5. */
export function factor(v) {
  if (typeof v !== "string" || !v.includes("%")) return number(v);
  try {
    const q = evaluate(v.trim());
    return q?.px === 0 ? q.pct / 100 : q?.n ?? NaN;
  } catch {
    return NaN;
  }
}

/** Ángulo CSS -> grados. */
export function angle(v) {
  let q = null;
  try {
    q = evaluate(String(v).trim());
  } catch {
    // una cuenta mal escrita: el mismo aviso
  }
  if (q?.deg == null && q?.n !== 0) throw new Error(`angle "${v}" is not supported (use deg, rad, turn or grad)`);
  return q.deg ?? 0;
}

// ---------- Hojas de estilos y SVG ----------

const VIEWPORT = /(?<![\w.#-])([-+]?(?:\d+\.?\d*|\.\d+))([sld]?v(?:w|h|i|b|min|max)|in|cm|mm|q|pt|pc|rem)(?![\w-])/gi;

/**
 * Valor de una declaración, ya sin var(), con sus cuentas hechas y en px las unidades que dependen de la página, que resvg no conoce. Lo
 * que solo se sabe al colocar la caja se queda como está, y los colores también. `env`: ver `quantity`.
 */
export function resolveValue(value, env = {}) {
  const s = value.includes("(") ? calculate(value, env) : value;
  if (/["']|url\(/i.test(s)) return s;
  return s.replace(VIEWPORT, (all, v, unit) => `${tidy(quantity(Number(v), unit, env).px)}px`);
}
