// Marcas de lista: qué número lleva cada <li>, cómo se escribe y qué medidas tiene un punto.
import * as css from "./css.mjs";

export const SYMBOLS = new Set(["disc", "circle", "square"]);
const POSITIONS = new Set(["inside", "outside"]);
const ROMAN = [[1000, "m"], [900, "cm"], [500, "d"], [400, "cd"], [100, "c"], [90, "xc"], [50, "l"], [40, "xl"], [10, "x"], [9, "ix"], [5, "v"], [4, "iv"], [1, "i"]];

/** 1, 2... 27 -> a, b... aa, con las letras de `alphabet`. */
function letters(n, alphabet) {
  let out = "";
  for (; n > 0; n = Math.floor((n - 1) / alphabet.length)) out = alphabet[(n - 1) % alphabet.length] + out;
  return out;
}

function roman(n) {
  let out = "";
  for (const [value, sign] of ROMAN) for (; n >= value; n -= value) out += sign;
  return out;
}

const LATIN = "abcdefghijklmnopqrstuvwxyz";
const STYLES = {
  decimal: String,
  "decimal-leading-zero": (n) => (n < 0 ? "-" : "") + String(Math.abs(n)).padStart(2, "0"),
  "lower-alpha": (n) => letters(n, LATIN),
  "upper-alpha": (n) => letters(n, LATIN).toUpperCase(),
  "lower-greek": (n) => letters(n, "αβγδεζηθικλμνξοπρστυφχψω"),
  "lower-roman": (n) => (n < 4000 ? roman(n) : ""),
  "upper-roman": (n) => (n < 4000 ? roman(n).toUpperCase() : ""),
};
STYLES["lower-latin"] = STYLES["lower-alpha"];
STYLES["upper-latin"] = STYLES["upper-alpha"];

/** Si list-style-type `type` se sabe pintar. */
export const isMarker = (type) => type === "none" || SYMBOLS.has(type) || type in STYLES || /^(["']).*\1$/s.test(type);

/** Texto de la marca del elemento número `n`, con el espacio que la separa: "3. ". */
export function label(type, n) {
  const quoted = /^(["'])(.*)\1$/s.exec(type);
  if (quoted) return quoted[2];
  // Los sistemas que no llegan a un número lo escriben en decimal.
  return `${STYLES[type]?.(n) || n}. `;
}

/** list-style: "square inside" -> { listStyleType, listStylePosition, listStyleImage }. */
export function listStyle(value) {
  const out = { listStyleType: "disc", listStylePosition: "outside", listStyleImage: "none" };
  for (const part of css.splitTop(String(value).trim(), " ").filter(Boolean)) {
    if (POSITIONS.has(part)) out.listStylePosition = part;
    else if (/^url\(/i.test(part)) out.listStyleImage = part;
    else out.listStyleType = part;
  }
  return out;
}

/** Números de los `items` de una lista: los de su `value`, y seguidos de uno en uno desde `start` (hacia atrás con `reversed`). */
export function numbers({ start, reversed }, items) {
  const step = reversed ? -1 : 1;
  let next = Number(start ?? (reversed ? items.length : 1));
  return items.map(({ value }) => {
    const n = value == null || Number.isNaN(Number(value)) ? next : Number(value);
    next = n + step;
    return n;
  });
}

/** Un punto para una letra de `ascent` px: su lado, lo que queda a la izquierda del texto y lo que baja desde lo alto de la letra. */
export function bullet(ascent) {
  const part = Math.floor((ascent * 2) / 3);
  return { size: Math.floor((part + 1) / 2), left: part + 7, down: Math.floor((3 * (ascent - part)) / 2) };
}
