// Sustituto de `@remotion/layout-utils`: mide con el mismo layout que luego coloca los textos, así que lo que sale de aquí
// cabe donde dice. Los resultados (redondeos, qué hace una palabra que no cabe) son los que se ven en Remotion 4.0.552.
import { measurerNow, layoutScale, warn } from "./env.mjs";
import { elementSize } from "./layout.mjs";

const PROBE = 100; // px a los que se mide para saber cuánto crece un texto con su tamaño
const MAX_FONT_SIZE = 2000;
const MIN_FONT_SIZE = 0.1;

const size = (text, style) => elementSize({ type: "div", props: { style }, children: [{ type: "#text", text, children: [] }] }, { measure: measurerNow(), warn, scale: layoutScale() });

function styleOf({ fontFamily, fontSize, fontWeight, letterSpacing, fontVariantNumeric, textTransform, additionalStyles }) {
  const own = { fontFamily, fontSize, fontWeight, letterSpacing, fontVariantNumeric, textTransform };
  return { ...additionalStyles, whiteSpace: "pre", ...Object.fromEntries(Object.entries(own).filter(([, v]) => v != null)) };
}

export function measureText({ text, validateFontIsLoaded, ...font }) {
  if (typeof text !== "string") throw new TypeError(`measureText() needs a text, got ${JSON.stringify(text)}`);
  if (text === "") return { width: 0, height: 0 };
  const style = styleOf(font);
  const res = size(text, style);
  if (validateFontIsLoaded && font.fontFamily) {
    // Si la fuente está, da igual cuál venga detrás.
    const [serif, mono] = ["serif", "monospace"].map((f) => size(text, { ...style, fontFamily: `${font.fontFamily}, ${f}` }).width);
    if (serif !== mono) throw new Error(`measureText() was called with fontFamily ${font.fontFamily}, but that font is not loaded or not installed: the text would be drawn with another one`);
  }
  return { width: Math.ceil(res.width * 64 * layoutScale()) / 64 / layoutScale(), height: res.height }; // los navegadores miden en 1/64 de píxel
}

export function fitText({ text, withinWidth, ...font }) {
  const { width } = measureText({ ...font, text, fontSize: PROBE });
  return { fontSize: (withinWidth / width) * PROBE };
}

function checkLines(maxLines) {
  if (!(Number.isInteger(maxLines) && maxLines > 0)) throw new TypeError(`maxLines must be a positive integer, got ${maxLines}`);
}

/** Palabras que caben en `maxLines` líneas de `maxBoxWidth`. Una que no cabe no ocupa sitio. */
export function fillTextBox({ maxBoxWidth, maxLines }) {
  checkLines(maxLines);
  const lines = [[]];
  // Lo seguido con el mismo estilo se mide junto, como se pinta. Los espacios del final cuentan; los del principio de una
  // línea nueva, no.
  const width = (words) => {
    const runs = [];
    for (const { text, ...font } of words) {
      const key = JSON.stringify(font);
      if (runs.at(-1)?.key === key) runs.at(-1).text += text;
      else runs.push({ key, text, font });
    }
    return runs.reduce((w, { text, font }) => w + measureText({ ...font, text }).width, 0);
  };
  return {
    add(word) {
      const line = lines.at(-1);
      if (Math.ceil(width([...line, word])) <= maxBoxWidth) {
        line.push(word);
        return { exceedsBox: false, newLine: false };
      }
      const start = { ...word, text: word.text.trimStart() };
      if (lines.length === maxLines || Math.ceil(width([start])) > maxBoxWidth) return { exceedsBox: true, newLine: false };
      lines.push([start]);
      return { exceedsBox: false, newLine: true };
    },
  };
}

export function fitTextOnNLines({ text, maxLines, maxBoxWidth, maxFontSize = MAX_FONT_SIZE, ...font }) {
  checkLines(maxLines);
  const words = text.split(" ");
  /** Las líneas del texto a ese tamaño, o null si no cabe. */
  const at = (fontSize) => {
    const box = fillTextBox({ maxBoxWidth, maxLines });
    const lines = [""];
    for (const [i, w] of words.entries()) {
      const { exceedsBox, newLine } = box.add({ ...font, text: i ? ` ${w}` : w, fontSize });
      if (exceedsBox) return null;
      if (newLine) lines.push(w);
      else lines[lines.length - 1] += i ? ` ${w}` : w;
    }
    return lines.map((l) => l.trimEnd());
  };
  // En centésimas de píxel: el mayor tamaño que cabe.
  let [low, high, lines] = [0, Math.floor(maxFontSize * 100), null];
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    const res = at(mid / 100);
    if (res) [low, lines] = [mid, res];
    else high = mid - 1;
  }
  return { fontSize: lines ? low / 100 : MIN_FONT_SIZE, lines: lines ?? [] };
}
