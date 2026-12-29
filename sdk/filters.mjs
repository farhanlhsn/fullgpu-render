// Funciones de `filter` de CSS -> pasos del motor (ver Filter en native/src/layout.rs). Los colores se calculan en sRGB, como
// dice la especificación para las funciones abreviadas y hace Chrome.
import { parseColor } from "./color.mjs";

/** Modos de mix-blend-mode. */
export const BLEND_MODES = ["normal", "multiply", "screen", "overlay", "darken", "lighten", "color-dodge", "color-burn", "hard-light", "soft-light", "difference", "exclusion", "hue", "saturation", "color", "luminosity", "plus-lighter"];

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

const NUMBER = String.raw`[-+]?(?:\d+\.?\d*|\.\d+)(?:e[-+]?\d+)?`;

/** Número o porcentaje ("50%" es 0.5). */
export function ratio(v) {
  const m = String(v).trim().match(new RegExp(`^(${NUMBER})(%?)$`, "i"));
  if (!m) throw new Error(`"${v}" is not a number`);
  return Number(m[1]) / (m[2] ? 100 : 1);
}

const TURN = { deg: 1, rad: 180 / Math.PI, turn: 360, grad: 0.9 };

/** Ángulo CSS -> grados. */
export function angle(v) {
  const m = String(v).trim().match(new RegExp(`^(${NUMBER})(deg|rad|turn|grad)?$`, "i"));
  if (!m || (!m[2] && Number(m[1]) !== 0)) throw new Error(`angle "${v}" is not supported (use deg, rad, turn or grad)`);
  return Number(m[1]) * (m[2] ? TURN[m[2].toLowerCase()] : 1);
}

/** Longitud en px, que es lo que entiende un filtro del SDK. */
function px(v) {
  const m = String(v).trim().match(new RegExp(`^(${NUMBER})(px)?$`, "i"));
  if (!m) throw new Error(`length "${v}" is not supported (use px)`);
  return Number(m[1]);
}

const color = (...matrix) => ({ kind: "color", matrix });
/** Cada canal por `k`, más `add`. */
const linear = (k, add = 0) => color([k, 0, 0, add], [0, k, 0, add], [0, 0, k, add]);
/** Mezcla entre la matriz `m` (con a = 1) y la identidad (con a = 0). */
const toward = (m, a) => color(...m.map((row, i) => [...row.map((v, j) => v * a + (i === j ? 1 - a : 0)), 0]));

const LUMA = [0.2126, 0.7152, 0.0722];
const SEPIA = [[0.393, 0.769, 0.189], [0.349, 0.686, 0.168], [0.272, 0.534, 0.131]];
const GRAY = [0.213, 0.715, 0.072];

function hueRotate(deg) {
  const [c, s] = [Math.cos((deg * Math.PI) / 180), Math.sin((deg * Math.PI) / 180)];
  const spin = [[-0.213, -0.715, 0.928], [0.143, 0.14, -0.283], [-0.787, 0.715, 0.072]];
  return color(...spin.map((row, i) => [...row.map((k, j) => GRAY[j] + c * ((i === j ? 1 : 0) - GRAY[j]) + s * k), 0]));
}

/** Trocea por espacios, sin partir lo que va entre paréntesis. */
const words = (v) => v.match(/(?:[^\s(]+(?:\([^()]*(?:\([^()]*\)[^()]*)*\))?)/g) ?? [];

function step(name, arg, { length, ratio, angle, color: current }) {
  const amount = (max = Infinity) => {
    const n = arg === "" ? 1 : ratio(arg);
    if (n < 0) throw new Error("it cannot be negative");
    return Math.min(n, max);
  };
  switch (name) {
    case "blur": {
      const sigma = arg === "" ? 0 : length(arg);
      if (!(sigma >= 0)) throw new Error("it takes a positive length");
      return { kind: "blur", sigma };
    }
    case "brightness":
      return linear(amount());
    case "contrast":
      return linear(amount(), 0.5 - 0.5 * amount());
    case "invert":
      return linear(1 - 2 * amount(1), amount(1));
    case "opacity":
      return { kind: "opacity", amount: amount(1) };
    case "grayscale":
      return toward([LUMA, LUMA, LUMA], amount(1));
    case "sepia":
      return toward(SEPIA, amount(1));
    case "saturate": {
      const a = 1 - amount();
      return toward([GRAY, GRAY, GRAY], a);
    }
    case "hue-rotate":
      return hueRotate(arg === "" ? 0 : angle(arg));
    case "drop-shadow": {
      const parts = words(arg);
      const sizes = parts.filter((p) => /^([-+.\d]|(calc|min|max|clamp)\()/.test(p));
      const rest = parts.filter((p) => !sizes.includes(p));
      if (sizes.length < 2 || sizes.length > 3 || rest.length > 1) throw new Error("it takes two or three lengths and a color");
      const [x, y, sigma = 0] = sizes.map((p) => length(p));
      if (sigma < 0) throw new Error("its blur cannot be negative");
      const [r, g, b, a] = parseColor(!rest[0] || /^currentcolor$/i.test(rest[0]) ? current : rest[0]);
      return { kind: "shadow", offset: [x, y], sigma, color: [r / 255, g / 255, b / 255, a] };
    }
    default:
      throw new Error("it is not supported");
  }
}

/**
 * Valor de `filter` -> { steps, errors }: los pasos, en orden, y un mensaje por cada función que no se entiende (y se salta).
 * `read`: cómo se leen una longitud (en px), un número y un ángulo (en grados), y el color de `drop-shadow` sin color.
 */
export function parseFilter(v, read = {}) {
  const [steps, errors] = [[], []];
  if (v == null || /^\s*(none)?\s*$/.test(String(v))) return { steps, errors };
  for (const [name, arg] of functions(v)) {
    try {
      steps.push(step(name, arg, { length: px, ratio, angle, color: "#000000", ...read }));
    } catch (e) {
      errors.push(`filter ${name}(${arg}): ${e.message}`);
    }
  }
  return { steps, errors };
}

/** Pasos que solo difuminan -> una sola sigma (dos seguidos suman varianzas); null si hacen algo más. */
export const onlyBlur = (steps) => (steps.every((s) => s.kind === "blur") ? Math.hypot(...steps.map((s) => s.sigma)) : null);

/** Los pasos con sus medidas a escala `s`. */
export const scaleSteps = (steps, s) =>
  steps.map((f) => (f.kind === "blur" ? { ...f, sigma: f.sigma * s } : f.kind === "shadow" ? { ...f, offset: f.offset.map((v) => v * s), sigma: f.sigma * s } : f));
