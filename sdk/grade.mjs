// Corrección de color (`grade`) y chroma key (`chromaKey`) de un nodo -> pasos del motor (Filter::Grade en native/src/layout.rs), que se
// calculan en la GPU con shaders/grade.wgsl. Aquí se revisan las opciones y se preparan los números de cada pasada.
import { parseColor } from "./color.mjs";

const list = (items) => (items.length > 1 ? `${items.slice(0, -1).join(", ")} and ${items.at(-1)}` : items[0]);
const shown = (v) => (typeof v === "string" ? `"${v}"` : (JSON.stringify(v) ?? String(v)));
const round = (v) => Math.round(v * 1e6) / 1e6 + 0;

/** Luz de cada canal (BT.709). */
const LUMA = [0.2126, 0.7152, 0.0722];
/** Los colores que se pueden corregir aparte, en el orden de `bands` en grade.wgsl. */
export const COLORS = ["red", "orange", "yellow", "green", "aqua", "blue", "purple", "magenta"];
const CURVES = ["red", "green", "blue", "rgb"];
/** Los que caben en los uniformes de un dibujo, tras la fila que dice cuántos tiene cada curva. */
const MAX_POINTS = 30;

// De cada valor: [mínimo, máximo, por defecto].
const TONES = { exposure: [-10, 10, 0], temperature: [-100, 100, 0], tint: [-100, 100, 0], contrast: [0, 4, 1], saturation: [0, 4, 1], vibrance: [-1, 1, 0] };
const WHEELS = { lift: [-1, 1, 0], gamma: [0.1, 10, 1], gain: [0, 10, 1] };
const BAND = { hue: [-180, 180, 0], saturation: [0, 4, 1], lightness: [-1, 1, 0] };
/** Hasta cuántos px de la pantalla es borde: lo que mezcla una cámara y un vídeo con el color a mitad de tamaño. */
const EDGE = 3;
const KEY = { tolerance: [0, 1, 0.25], softness: [0.01, 1, 0.5], spill: [0, 1, 1], shrink: [0, 20, 0] };

function known(given, names, what) {
  const extra = Object.keys(given).find((k) => !names.includes(k));
  if (extra != null) throw new Error(`${what} has no "${extra}" (it has: ${list(names)})`);
}

function number(value, [min, max, usual], what) {
  if (value == null) return usual;
  if (typeof value !== "number" || !(value >= min && value <= max)) throw new Error(`${what} must be a number from ${min} to ${max} (got ${shown(value)})`);
  return value;
}

const numbers = (given, ranges, what) => Object.fromEntries(Object.entries(ranges).map(([k, range]) => [k, number(given[k], range, `${k} in ${what}`)]));

/** Un número para los tres canales, o uno para cada uno. */
function channels(value, range, what) {
  if (Array.isArray(value) && value.length !== 3) throw new Error(`${what} must be a number or [red, green, blue] (got ${shown(value)})`);
  return (Array.isArray(value) ? value : [value, value, value]).map((v) => number(v, range, what));
}

// ---------- Balance de blancos ----------

const times = (a, b) => a.map((row) => b[0].map((_, j) => row.reduce((n, v, k) => n + v * b[k][j], 0)));
const apply = (m, v) => m.map((row) => row.reduce((n, k, i) => n + k * v[i], 0));

function inverse([[a, b, c], [d, e, f], [g, h, i]]) {
  const det = a * (e * i - f * h) - b * (d * i - f * g) + c * (d * h - e * g);
  return [[e * i - f * h, c * h - b * i, b * f - c * e], [f * g - d * i, a * i - c * g, c * d - a * f], [d * h - e * g, b * g - a * h, a * e - b * d]].map((r) => r.map((v) => v / det));
}

const RGB_TO_XYZ = [[0.4123908, 0.3575843, 0.1804808], [0.212639, 0.7151687, 0.0721923], [0.0193308, 0.1191948, 0.9505322]];
const BRADFORD = [[0.8951, 0.2664, -0.1614], [-0.7502, 1.7135, 0.0367], [0.0389, -0.0685, 1.0296]];
const DAY = 6504;

/** Luz de día de `kelvin` (CIE 15), en (u, v) de CIE 1960. */
function daylight(kelvin) {
  const t = 1000 / kelvin;
  const x = kelvin <= 7000 ? 0.244063 + t * (0.09911 + t * (2.9678 - t * 4.607)) : 0.23704 + t * (0.24748 + t * (1.9018 - t * 2.0064));
  const y = -3 * x * x + 2.87 * x - 0.275;
  const w = -2 * x + 12 * y + 3;
  return [(4 * x) / w, (6 * y) / w];
}

const uvToXyz = ([u, v]) => {
  const w = 2 * u - 8 * v + 4;
  const [x, y] = [(3 * u) / w, (2 * v) / w];
  return [x / y, 1, (1 - x - y) / y];
};

/**
 * Matriz del color lineal que lleva el blanco de día a otro más cálido (`temperature` > 0) o más frío, a lo largo de la luz de día, y
 * hacia el magenta (`tint` > 0) o el verde, en perpendicular. La luz del blanco no cambia.
 */
function whiteBalance(temperature, tint) {
  const mired = 1e6 / DAY + temperature;
  const [[u, v], [u1, v1], [u2, v2]] = [mired, mired - 1, mired + 1].map((m) => daylight(1e6 / m));
  const away = ((tint / 100) * 0.02) / Math.hypot(u2 - u1, v2 - v1);
  const [from, to] = [uvToXyz(daylight(DAY)), uvToXyz([u + (v2 - v1) * away, v - (u2 - u1) * away])].map((white) => apply(BRADFORD, white));
  const adapt = times(inverse(BRADFORD), BRADFORD.map((row, i) => row.map((k) => (k * to[i]) / from[i])));
  return times(inverse(RGB_TO_XYZ), times(adapt, RGB_TO_XYZ));
}

// ---------- Pasos ----------

const step = (effect, values, more) => ({ kind: "grade", effect, values: values.map((r) => r.map(round)), ...more });
const all = (values, usual) => values.every((v) => v === usual);

/** Exposición, balance de blancos, ruedas, contraste, colores, saturación e intensidad, todo en una pasada. */
function balance(grade) {
  const { exposure, temperature, tint, contrast, saturation, vibrance } = numbers(grade, TONES, "grade");
  const [lift, gamma, gain] = Object.entries(WHEELS).map(([k, range]) => channels(grade[k], range, `${k} in grade`));
  known(grade.colors ?? {}, COLORS, "colors in grade");
  const bands = COLORS.map((name) => {
    const given = grade.colors?.[name] ?? {};
    known(given, Object.keys(BAND), `the color "${name}" in grade`);
    const { hue, saturation, lightness } = numbers(given, BAND, `the color "${name}" in grade`);
    return [hue / 360, saturation, lightness, 0];
  });
  const [linear, apart] = [exposure !== 0 || temperature !== 0 || tint !== 0, bands.some(([h, s, l]) => h !== 0 || s !== 1 || l !== 0)];
  if (!linear && !apart && contrast === 1 && saturation === 1 && vibrance === 0 && all(lift, 0) && all(gamma, 1) && all(gain, 1)) return [];
  const matrix = (linear ? whiteBalance(temperature, tint) : [[1, 0, 0], [0, 1, 0], [0, 0, 1]]).map((r) => r.map((v) => v * 2 ** exposure));
  const rows = matrix.map((r, i) => [...r, [contrast, saturation, vibrance][i]]);
  return [step("balance", [...rows, [...lift, apart ? 1 : 0], [...gamma, linear ? 1 : 0], [...gain, 0], ...(apart ? bands : [])])];
}

/** Los puntos de una curva, por orden; [] si no hace nada. */
function curve(name, points) {
  const what = `curve "${name}" in grade`;
  if (points == null) return [];
  const inside = (v) => typeof v === "number" && v >= 0 && v <= 1;
  if (!Array.isArray(points) || !points.every((p) => Array.isArray(p) && p.length === 2 && p.every(inside))) throw new Error(`${what} must be a list of points like [[0, 0], [0.5, 0.6], [1, 1]], from 0 to 1`);
  if (points.length < 2) throw new Error(`${what} needs at least two points`);
  const sorted = [...points].sort((a, b) => a[0] - b[0]);
  const twice = sorted.find((p, i) => i && p[0] === sorted[i - 1][0]);
  if (twice) throw new Error(`${what} has two points at ${twice[0]}`);
  return sorted[0][0] === 0 && sorted.at(-1)[0] === 1 && sorted.every(([x, y]) => x === y) ? [] : sorted;
}

function curves(given) {
  if (given == null) return [];
  known(given, CURVES, "curves in grade");
  const each = CURVES.map((name) => curve(name, given[name]));
  const points = each.flat();
  if (!points.length) return [];
  if (points.length > MAX_POINTS) throw new Error(`the curves in grade have ${points.length} points, and ${MAX_POINTS} is the most`);
  const pairs = Array.from({ length: Math.ceil(points.length / 2) }, (_, i) => [...points[2 * i], ...(points[2 * i + 1] ?? [0, 0])]);
  return [step("curves", [each.map((c) => c.length), ...pairs])];
}

const isCube = (src) => /\.cube($|[?#])/i.test(src) || /^(data|blob):/i.test(src);

/** El archivo de `lut`, o undefined. */
const lutSrc = (lut) => (typeof lut === "object" ? lut?.src : lut);

function lut(given, imageId) {
  if (given == null || given === false) return [];
  const src = lutSrc(given);
  if (typeof given === "object") known(given, ["src", "amount"], "lut in grade");
  if (typeof src !== "string" || !isCube(src)) throw new Error(`lut in grade must be a .cube file (got ${shown(src)})`);
  const amount = number(given.amount, [0, 1, 1], "amount of the lut in grade");
  return amount > 0 ? [step("lut", [[amount, 0, 0, 0]], { image: imageId(src) })] : [];
}

function graded(grade, imageId) {
  if (typeof grade !== "object" || Array.isArray(grade)) throw new Error(`grade must be an object like { exposure: 0.5 } (got ${shown(grade)})`);
  known(grade, [...Object.keys(TONES), ...Object.keys(WHEELS), "colors", "curves", "lut"], "grade");
  return [...balance(grade), ...curves(grade.curves), ...lut(grade.lut, imageId)];
}

/** El tono de la pantalla, en el plano de Cb y Cr: ver gr_key. */
function key(given) {
  const { color = "#00b140", view, ...rest } = given === true ? {} : typeof given === "string" ? { color: given } : given;
  known(rest, Object.keys(KEY), "chromaKey");
  if (view != null && view !== "matte") throw new Error(`view in chromaKey must be "matte" (got ${shown(view)})`);
  const { tolerance, softness, spill, shrink } = numbers(rest, KEY, "chromaKey");
  const [r, g, b] = parseColor(color).map((v) => v / 255);
  const y = LUMA[0] * r + LUMA[1] * g + LUMA[2] * b;
  const [cb, cr] = [(b - y) / 1.8556, (r - y) / 1.5748];
  const size = Math.hypot(cb, cr);
  if (size < 0.05) throw new Error(`chromaKey needs a color that stands out, like "#00b140" (got ${shown(color)})`);
  return [step("key", [[cb / size, cr / size, size, spill], [1 - tolerance, 1 - tolerance - softness, shrink, view ? 1 : 0], [r, g, b, EDGE]])];
}

const gradesOf = ({ grade }) => (Array.isArray(grade) ? grade : [grade]).filter(Boolean);

/** Los pasos de `chromaKey` y `grade` de un nodo, en ese orden. `imageId(src)`: el id en el layout de un archivo. */
export function gradeSteps(node, imageId) {
  return [...(node.chromaKey ? key(node.chromaKey) : []), ...gradesOf(node).flatMap((g) => graded(g, imageId))];
}

/** Los archivos que nombran los `lut` de un nodo. */
export const lutsOf = (node) => (node.grade ? gradesOf(node).map((g) => lutSrc(g.lut)).filter((src) => typeof src === "string") : []);

/** Las props que lee gradeSteps(). */
export const gradeProps = ({ grade, chromaKey }) => ({ ...(grade && { grade }), ...(chromaKey && { chromaKey }) });
