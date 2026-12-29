// Núcleo de animación con la misma API que Remotion (interpolate, spring, measureSpring, Easing, interpolateColors),
// implementado de cero: muelle amortiguado con solución analítica avanzada fotograma a fotograma y las curvas de
// easing clásicas (cuadrática, cúbica, bezier, elástica, rebote...). Los tests lo comparan con Remotion.

// ── interpolate ────────────────────────────────────────────────────────────────────────────────

const checkRanges = (inputRange, outputRange) => {
  if (!Array.isArray(inputRange) || !Array.isArray(outputRange) || inputRange.length !== outputRange.length) {
    throw new Error("inputRange and outputRange must be arrays of the same length");
  }
  if (inputRange.length < 1) throw new Error("inputRange needs at least 1 value");
  for (let i = 0; i < inputRange.length; i++) {
    if (!Number.isFinite(inputRange[i])) throw new Error("inputRange must contain only finite numbers");
    if (i && !(inputRange[i] > inputRange[i - 1])) throw new Error("inputRange must be strictly increasing");
  }
};

/** `easing` es una función o una por tramo; lanza si no. */
export function assertValidInterpolateEasingOption(easing, inputRangeLength) {
  if (easing === undefined || typeof easing === "function") return;
  const wrong = [...easing].findIndex((e) => typeof e !== "function");
  if (wrong >= 0) throw new TypeError(`easing[${wrong}] must be a function`);
  if (easing.length !== inputRangeLength - 1) throw new TypeError(`easing needs one function per segment (${inputRangeLength - 1}), got ${easing.length}`);
}
/** `posterize` es un número positivo; lanza si no. */
export function assertValidInterpolatePosterizeOption(posterize) {
  if (posterize !== undefined && !(Number.isFinite(posterize) && posterize > 0)) throw new TypeError(`posterize must be a positive finite number, got ${posterize}`);
}

// Escala "perceptual": lo que crece por igual es el área, no el lado.
const toArea = (v) => Math.sign(v) * v * v;
const fromArea = (a) => Math.sign(a) * Math.sqrt(Math.abs(a));

/** Valor entre números. `at` es la entrada ya cuantizada. */
function between(at, inputRange, outputRange, { easing = (t) => t, extrapolateLeft = "extend", extrapolateRight = "extend", output = "linear" }) {
  const [first, last] = [inputRange[0], inputRange.at(-1)];
  if (inputRange.length === 1) return outputRange[0];
  let x = at;
  const mode = x < first ? extrapolateLeft : x > last ? extrapolateRight : "extend";
  if (mode === "identity") return x;
  if (mode === "wrap") x = ((((x - first) % (last - first)) + last - first) % (last - first)) + first;
  // Tramo que contiene la entrada (el primero o el último si se sale del rango).
  let i = 1;
  while (i < inputRange.length - 1 && inputRange[i] < x) i++;
  const values = output === "perceptual-scale" ? outputRange.map(toArea) : outputRange;
  const easeOf = (n) => (typeof easing === "function" ? easing : easing[n - 1]);
  const segment = (n, t) => easeOf(n)(t) * (values[n] - values[n - 1]) + values[n - 1];
  const progress = (n) => (x - inputRange[n - 1]) / (inputRange[n] - inputRange[n - 1]);
  // Un muelle con allowTail sigue moviéndose al acabar su tramo, aunque haya otro detrás o un "clamp".
  const tail = (n) => (easeOf(n).remotionShouldExtendRight ? segment(n, progress(n)) - values[n] : 0);
  let v;
  if (mode === "clamp") v = x < first ? values[0] : values[i] + tail(i);
  else v = values[i] === values[i - 1] ? values[i] : segment(i, progress(i));
  for (let n = 1; n < i; n++) v += tail(n);
  return output === "perceptual-scale" ? fromArea(v) : v;
}

// ── Valores de CSS: "1 2", "10px 50%", "45deg", "left top"

const PLACES = { left: "0%", top: "0%", center: "50%", right: "100%", bottom: "100%" };
const AXES = { x: [1, 0, 0], y: [0, 1, 0], z: [0, 0, 1] };
const NUMBER = /^([+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?)([a-z%]*)$/i;

/** Partes `[número, unidad]` de un valor de CSS y qué propiedad es. */
function parseCss(text, type) {
  let words = String(text).trim().split(/\s+/);
  let axis = null;
  if (type !== "transform-origin" && words.length === 2 && AXES[words[0]]) [axis, words] = [AXES[words[0]], [words[1]]];
  else if (words.length === 4 && /(deg|rad|turn)$/.test(words[3])) [axis, words] = [words.slice(0, 3).map(Number), [words[3]]];
  let kind = null;
  if (type === "transform-origin" || words.some((w) => w in PLACES)) {
    kind = "transform-origin";
    // "top left" es "left top".
    if (/^(top|bottom)$/.test(words[0]) || /^(left|right)$/.test(words[1] ?? "")) words = [words[1] ?? "center", words[0], ...words.slice(2)];
    words = words.map((w) => PLACES[w] ?? w);
  }
  const parts = words.map((w) => w.match(NUMBER)).map((m) => m && [Number(m[1]), m[2]]);
  if (words.length > 3 || parts.some((p) => !p)) return null;
  kind ??= parts.every(([, u]) => !u) ? "scale" : parts.every(([, u]) => /^(deg|rad|grad|turn)$/.test(u)) ? "rotate" : parts.every(([, u]) => u && !/^(deg|rad|grad|turn)$/.test(u)) ? "translate" : null;
  return kind && { kind, parts, axis };
}
const MISSING = { scale: () => [1, ""], translate: (u) => [0, u], rotate: (u) => [0, u], "transform-origin": (u, i) => (i < 2 ? [50, "%"] : [0, u]) };
const tidy = (n) => Number(n.toFixed(6));

function betweenCss(at, inputRange, outputRange, options) {
  const values = outputRange.map((v) => parseCss(v, options.outputType));
  if (values.some((v) => !v)) throw new Error("strings that are not a scale, translate, rotate or transform-origin value can only be interpolated with Easing.step1");
  const { kind } = values[0];
  const other = values.find((v) => v.kind !== kind);
  if (other) throw new Error(`cannot interpolate a ${kind} value with a ${other.kind} value`);
  const units = (i) => values.find((v) => v.parts[i])?.parts[i][1];
  // "2" es "2 2", así que la escala que falta copia a la primera; en lo demás falta el valor inicial de CSS.
  const filled = (v, i) => v.parts[i] ?? (kind === "scale" && i === 1 ? v.parts[0] : MISSING[kind](units(i), i));
  const count = Math.max(...values.map((v) => v.parts.length));
  const out = Array.from({ length: count }, (_, i) => {
    const column = values.map((v) => filled(v, i));
    if (column.some(([, u]) => u !== column[0][1])) throw new Error(`cannot interpolate between different units: ${column.map(([, u]) => u || "no unit").join(", ")}`);
    return `${tidy(between(at, inputRange, column.map(([n]) => n), options))}${column[0][1]}`;
  });
  const axis = values.find((v) => v.axis)?.axis;
  return [...(axis ?? []), ...out].join(" ");
}

const WEIGHTS = { normal: 400, bold: 700 };

export function interpolate(input, inputRange, outputRange, options = {}) {
  if (typeof input !== "number") throw new TypeError("the input of interpolate() must be a number");
  checkRanges(inputRange, outputRange);
  const { easing, posterize, outputType } = options;
  assertValidInterpolateEasingOption(easing, inputRange.length);
  assertValidInterpolatePosterizeOption(posterize);
  const at = posterize ? Math.floor(input / posterize) * posterize : input;
  if (outputType === "font-weight") return between(at, inputRange, outputRange.map((v) => Number(WEIGHTS[v] ?? v)), options);
  if (outputRange.every((v) => typeof v === "number") && (!outputType || outputType === "scale")) return between(at, inputRange, outputRange, options);
  if (outputRange.every(Array.isArray)) {
    if (outputRange.some((v) => v.length !== outputRange[0].length)) throw new Error("the tuples of outputRange must have the same length");
    return outputRange[0].map((_, i) => between(at, inputRange, outputRange.map((v) => v[i]), options));
  }
  // Textos y booleanos cualesquiera: se queda el del último punto por el que se ha pasado.
  const steps = [easing].flat();
  if (steps.length && steps.every((e) => e === Easing.step1)) return outputRange[Math.max(0, inputRange.findLastIndex((v) => v <= at))];
  if (outputRange.some((v) => typeof v === "boolean")) throw new Error("booleans can only be interpolated with Easing.step1");
  return betweenCss(at, inputRange, outputRange, options);
}

// ── spring ─────────────────────────────────────────────────────────────────────────────────────

const DEFAULT_SPRING = { damping: 10, mass: 1, stiffness: 100, overshootClamping: false };
const resolveSpring = (config = {}) => ({ ...DEFAULT_SPRING, ...Object.fromEntries(Object.entries(config).filter(([, v]) => v !== undefined)) });

// Avanza un muelle (posición, velocidad) hacia `to` durante `dtMs` con la solución analítica del oscilador
// amortiguado; con ζ >= 1 se usa la forma críticamente amortiguada. Pasos de 64 ms como máximo.
function step(state, nowMs, { damping: c, mass: m, stiffness: k }) {
  if (c <= 0) throw new Error("spring: damping debe ser mayor que 0");
  const t = Math.min(nowMs - state.time, 64) / 1000;
  const v0 = -state.velocity;
  const x0 = state.to - state.position;
  const zeta = c / (2 * Math.sqrt(k * m));
  const w0 = Math.sqrt(k / m);
  if (zeta < 1) {
    const w1 = w0 * Math.sqrt(1 - zeta * zeta);
    const env = Math.exp(-zeta * w0 * t);
    const sin = Math.sin(w1 * t);
    const cos = Math.cos(w1 * t);
    const frag = env * (sin * ((v0 + zeta * w0 * x0) / w1) + x0 * cos);
    return {
      time: nowMs,
      to: state.to,
      position: state.to - frag,
      velocity: zeta * w0 * frag - env * (cos * (v0 + zeta * w0 * x0) - w1 * x0 * sin),
    };
  }
  const env = Math.exp(-w0 * t);
  return {
    time: nowMs,
    to: state.to,
    position: state.to - env * (x0 + (v0 + w0 * x0) * t),
    velocity: env * (v0 * (t * w0 - 1) + t * x0 * w0 * w0),
  };
}

// Muelle normalizado de 0 a 1 evaluado en un fotograma (admite fracciones).
function springAt(frame, fps, config) {
  const f = Math.max(0, frame);
  let s = { time: 0, to: 1, position: 0, velocity: 0 };
  for (let i = 0; i <= Math.floor(f); i++) s = step(s, (i / fps) * 1000, config);
  if (f % 1 > 0) s = step(s, (f / fps) * 1000, config);
  return s.position;
}

const measureCache = new Map();

/** Fotogramas que tarda el muelle en quedarse (20 fotogramas seguidos) a menos de `threshold` del final. */
export function measureSpring({ fps, config = {}, threshold = 0.005 }) {
  if (threshold === 0) return Infinity;
  if (threshold === 1) return 0;
  if (!(threshold > 0 && threshold < 1)) throw new TypeError("threshold debe estar entre 0 y 1");
  const cfg = resolveSpring(config);
  const key = JSON.stringify([fps, cfg, threshold]);
  if (measureCache.has(key)) return measureCache.get(key);
  // Avance incremental: mismo resultado que springAt fotograma a fotograma, sin repetir el cálculo.
  let s = step({ time: 0, to: 1, position: 0, velocity: 0 }, 0, cfg);
  let frame = 0;
  const next = () => {
    frame++;
    s = step(s, (frame / fps) * 1000, cfg);
    return Math.abs(s.position - 1);
  };
  let diff = Math.abs(s.position - 1);
  while (diff >= threshold) diff = next();
  let finished = frame;
  for (let i = 0; i < 20; i++) {
    if (next() >= threshold) {
      i = 0;
      finished = frame + 1;
    }
  }
  measureCache.set(key, finished);
  return finished;
}

export function spring({ frame, fps, config = {}, from = 0, to = 1, durationInFrames, durationRestThreshold, delay = 0, reverse = false }) {
  if (!(fps > 0)) throw new Error("spring: fps debe ser positivo");
  const cfg = resolveSpring(config);
  const natural = reverse || durationInFrames !== undefined ? measureSpring({ fps, config: cfg, threshold: durationRestThreshold }) : undefined;
  const reversed = reverse ? (durationInFrames ?? natural) - frame : frame;
  const delayed = reversed + (reverse ? delay : -delay);
  if (durationInFrames && delayed > durationInFrames) return to;
  const t = durationInFrames === undefined ? delayed : delayed / (durationInFrames / natural);
  let v = springAt(t, fps, cfg);
  if (cfg.overshootClamping) v = Math.min(v, 1);
  return from === 0 && to === 1 ? v : interpolate(v, [0, 1], [from, to]);
}

// ── Easing ─────────────────────────────────────────────────────────────────────────────────────

// Bezier cúbica (0,0)-(x1,y1)-(x2,y2)-(1,1): resuelve x(t) = x con Newton y, si no converge, bisección.
function bezier(x1, y1, x2, y2) {
  const ax = 3 * x1 - 3 * x2 + 1, bx = 3 * x2 - 6 * x1, cx = 3 * x1;
  const ay = 3 * y1 - 3 * y2 + 1, by = 3 * y2 - 6 * y1, cy = 3 * y1;
  const sx = (t) => ((ax * t + bx) * t + cx) * t;
  const sy = (t) => ((ay * t + by) * t + cy) * t;
  const dx = (t) => (3 * ax * t + 2 * bx) * t + cx;
  const solve = (x) => {
    let t = x;
    for (let i = 0; i < 8; i++) {
      const err = sx(t) - x;
      if (Math.abs(err) < 1e-7) return t;
      const d = dx(t);
      if (Math.abs(d) < 1e-6) break;
      t -= err / d;
    }
    let lo = 0, hi = 1;
    t = x;
    for (let i = 0; i < 60 && hi - lo > 1e-9; i++) {
      if (sx(t) < x) lo = t;
      else hi = t;
      t = (lo + hi) / 2;
    }
    return t;
  };
  return (x) => (x <= 0 ? 0 : x >= 1 ? 1 : x1 === y1 && x2 === y2 ? x : sy(solve(x)));
}

// Muelle como curva: su movimiento natural a 30 fps ocupa todo el tramo.
function springEasing({ allowTail = false, durationRestThreshold, ...config } = {}) {
  const cfg = resolveSpring(config);
  const frames = measureSpring({ fps: 30, config, threshold: durationRestThreshold });
  const ease = (t) => {
    if (t <= 0) return 0;
    if (t >= 1 && !allowTail) return 1;
    const v = springAt(t * frames, 30, cfg);
    return cfg.overshootClamping ? Math.min(v, 1) : v;
  };
  return allowTail ? Object.assign(ease, { remotionShouldExtendRight: true }) : ease;
}

export const Easing = {
  step0: (t) => (t > 0 ? 1 : 0),
  step1: (t) => (t >= 1 ? 1 : 0),
  linear: (t) => t,
  ease: (t) => Easing.bezier(0.42, 0, 1, 1)(t),
  quad: (t) => t * t,
  cubic: (t) => t * t * t,
  poly: (n) => (t) => t ** n,
  sin: (t) => 1 - Math.cos((t * Math.PI) / 2),
  circle: (t) => 1 - Math.sqrt(1 - t * t),
  exp: (t) => 2 ** (10 * (t - 1)),
  elastic: (bounciness = 1) => {
    const p = bounciness * Math.PI;
    return (t) => 1 - Math.cos((t * Math.PI) / 2) ** 3 * Math.cos(t * p);
  },
  back: (s = 1.70158) => (t) => t * t * ((s + 1) * t - s),
  bounce: (t) => {
    if (t < 1 / 2.75) return 7.5625 * t * t;
    if (t < 2 / 2.75) return 7.5625 * (t -= 1.5 / 2.75) * t + 0.75;
    if (t < 2.5 / 2.75) return 7.5625 * (t -= 2.25 / 2.75) * t + 0.9375;
    return 7.5625 * (t -= 2.625 / 2.75) * t + 0.984375;
  },
  bezier,
  spring: springEasing,
  in: (e) => e,
  out: (e) => (t) => 1 - e(1 - t),
  inOut: (e) => (t) => (t < 0.5 ? e(t * 2) / 2 : 1 - e((1 - t) * 2) / 2),
};

// ── Colores ────────────────────────────────────────────────────────────────────────────────────

const NAMED = {
  black: "#000000", white: "#ffffff", red: "#ff0000", green: "#008000", blue: "#0000ff", yellow: "#ffff00",
  orange: "#ffa500", purple: "#800080", gray: "#808080", grey: "#808080", transparent: "#00000000",
};

/** Color CSS (#rgb, #rrggbb, #rrggbbaa, rgb(), rgba(), nombres básicos) -> [r, g, b, a] con r,g,b en 0..255 y a en 0..1. */
export function parseColor(css) {
  const s = (NAMED[css.trim().toLowerCase()] ?? css).trim();
  if (s.startsWith("#")) {
    const h = s.length <= 5 ? [...s.slice(1)].map((c) => c + c).join("") : s.slice(1);
    const n = (i) => parseInt(h.slice(i, i + 2), 16);
    return [n(0), n(2), n(4), h.length >= 8 ? n(6) / 255 : 1];
  }
  const m = s.match(/^rgba?\(([^)]+)\)$/i);
  if (!m) throw new Error(`color no soportado: ${css}`);
  const parts = m[1].split(/[\s,/]+/).filter(Boolean).map(Number);
  return [parts[0], parts[1], parts[2], parts[3] ?? 1];
}

export function interpolateColors(input, inputRange, outputRange, { easing, posterize } = {}) {
  const colors = outputRange.map(parseColor);
  const ch = (k) => interpolate(input, inputRange, colors.map((c) => c[k]), { extrapolateLeft: "clamp", extrapolateRight: "clamp", easing, posterize });
  const [r, g, b] = [0, 1, 2].map((k) => Math.round(ch(k)));
  const a = ch(3);
  return `rgba(${r}, ${g}, ${b}, ${Number(a.toFixed(3))})`;
}
