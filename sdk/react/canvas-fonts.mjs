// Las fuentes que carga el proyecto, en los lienzos que pinta él. Un navegador se las da a cualquier <canvas>, pero aquí
// @napi-rs/canvas y CanvasKit tienen cada uno su lista: antes de pintar un texto se busca qué archivos usa (FontBook) y se añaden.
import { readNow } from "#platform";
import { authored, currentAuthor, projectFonts, statics, warn } from "./env.mjs";

const unquote = (s) => String(s).trim().replace(/^(["'])(.*)\1$/s, "$2");
const same = (a, b) => a.toLowerCase() === b.toLowerCase();
const WEIGHTS = { normal: 400, bold: 700, bolder: 700, lighter: 300 };

/** "italic 700 48px/1.2 Inter, serif" -> { before: "italic 700 48px/1.2", families: ["Inter", "serif"], weight: 700, italic: true } */
export function parseFont(css) {
  const m = /^(.*?[\d.]+(?:px|pt|pc|in|cm|mm|q|em|rem|ex|ch|vw|vh|vmin|vmax|%)(?:\s*\/\s*\S+)?)\s+(\S.*)$/is.exec(css.trim());
  if (!m) return null;
  const words = m[1].toLowerCase().split(/\s+/).slice(0, -1);
  const weight = words.map((w) => WEIGHTS[w] ?? (/^\d+$/.test(w) ? Number(w) : null)).find((w) => w != null) ?? 400;
  return { before: m[1], families: m[2].match(/"[^"]*"|'[^']*'|[^,]+/g).map(unquote).filter(Boolean), weight, italic: words.some((w) => /^(italic|oblique)/.test(w)) };
}

// La fuente que tiene las letras latinas va delante: las otras partes de una familia repartida también traen el espacio o las cifras.
const latin = (f) => !f.unicodeRange || /^u\+0{1,4}(-|,|$)/i.test(f.unicodeRange.trim());
const specOf = (families, { weight, italic, text }) => ({ font: families.map((f) => `"${f}"`).join(", "), weight, italic, text });
/** Archivos del proyecto para un texto: [{ family, file, weight, style, unicodeRange }]. */
function filesFor(families, options) {
  const fonts = projectFonts();
  if (!fonts?.faces()) return [];
  return fonts.files([specOf(families, options)]).sort((a, b) => latin(b) - latin(a));
}

const names = new Map(); // archivo y descriptores -> el nombre con que lo conoce @napi-rs/canvas, o null si no lo lee
/** El nombre con que conoce una fuente del proyecto quien pinta el lienzo. En una página ya lo trae (`name`). */
function nameOf(napi, { family, file, name: known, weight, style = "normal" }) {
  if (known) return known;
  const key = [file, weight, style].join("|");
  if (!names.has(key)) {
    // Un nombre para cada archivo: no entiende unicode-range, y de varios con la misma descripción solo usaría el último.
    const name = `${family.replace(/["\\]/g, "")} #${names.size + 1}`;
    const ok = napi.GlobalFonts.registerFromPath(file, name, { weight: [weight].flat().join(" "), style });
    if (!ok) warn(`the font "${family}" could not be read for a <canvas>: its texts there are drawn with another font`);
    names.set(key, ok ? name : null);
  }
  return names.get(key);
}

const found = new Map(); // lo de cada texto, mientras el proyecto no cargue más fuentes
let faces = null;
/** El `font` de un lienzo 2D con el nombre de las fuentes del proyecto que usa este texto; null si no usa ninguna. */
function own(napi, css, text) {
  const fonts = projectFonts();
  if (!fonts) return null;
  if (faces !== fonts.faces() || found.size > 2000) found.clear();
  faces = fonts.faces();
  const key = `${css}|${text}`;
  if (!found.has(key)) {
    const font = parseFont(css);
    if (font) fonts.note(specOf(font.families, { ...font, text }), currentAuthor()); // si nadie tiene la fuente, el aviso sale al acabar
    const files = font ? filesFor(font.families, { ...font, text }) : [];
    const list = font?.families.flatMap((f) => [...files.filter((x) => same(x.family, f)).map((x) => nameOf(napi, x)).filter(Boolean), f]);
    found.set(key, files.length ? `${font.before} ${list.map((f) => (/^[\w-]+$/.test(f) ? f : `"${f}"`)).join(", ")}` : null);
  }
  return found.get(key);
}
/** Hace que los textos del contexto 2D de un lienzo encuentren las fuentes del proyecto. */
export function withFonts(ctx, napi, el = {}) {
  for (const name of ["fillText", "strokeText", "measureText"]) {
    const native = ctx[name];
    ctx[name] = function (text, ...rest) {
      const css = authored(el.author, () => own(napi, this.font, String(text)));
      if (!css) return native.call(this, text, ...rest);
      const { font } = this;
      this.font = css;
      try {
        return native.call(this, text, ...rest);
      } finally {
        this.font = font;
      }
    };
  }
  return ctx;
}

// ---------- Skia ----------

/** Si una fuente es variable, por la lista de tablas de su archivo, que ni en un woff2 va comprimida. */
export function isVariable(bytes) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.length);
  const text = (from, to) => String.fromCharCode(...bytes.subarray(from, to));
  const kind = text(0, 4);
  if (kind !== "wOF2") {
    const [start, step] = kind === "wOFF" ? [44, 20] : [12, 16];
    const count = view.getUint16(kind === "wOFF" ? 12 : 4);
    return Array.from({ length: count }, (_, i) => text(start + i * step, start + i * step + 4)).includes("fvar");
  }
  let at = 48;
  const skipNumber = () => {
    while (bytes[at++] & 0x80);
  };
  for (let i = view.getUint16(12); i > 0; i--) {
    const flags = bytes[at++];
    const [tag, version] = [flags & 63, flags >> 6];
    if (tag === 47) return true; // fvar en la lista de tablas conocidas de WOFF2
    const name = tag === 63 ? text(at, (at += 4)) : null;
    if (name === "fvar") return true;
    skipNumber();
    const glyphs = tag === 10 || tag === 11; // glyf y loca: transformadas si la versión es 0
    if (glyphs ? version === 0 : version !== 0) skipNumber();
  }
  return false;
}

const typefaces = new Map();
function typefaceOf(Skia, { file }) {
  if (!typefaces.has(file)) {
    const bytes = new Uint8Array(readNow(file));
    typefaces.set(file, { typeface: Skia.Typeface.MakeFreeTypeFaceFromData(Skia.Data.fromBytes(bytes)), variable: isVariable(bytes) });
  }
  return typefaces.get(file);
}

/**
 * matchFont() y los párrafos de @shopify/react-native-skia encuentran las fuentes del proyecto. En su versión web solo valen las de
 * useFonts(): matchFont() sin ellas da un error, y un párrafo sale con otra letra.
 */
export function skiaFonts(Skia) {
  const system = Skia.FontMgr.System.bind(Skia.FontMgr);
  Skia.FontMgr.System = () => {
    const manager = system();
    const match = manager.matchFamilyStyle.bind(manager);
    manager.matchFamilyStyle = (family, style = {}) => {
      const weight = style.weight ?? 400;
      const [file] = filesFor([String(family)], { weight, italic: !!style.slant, text: "" });
      const { typeface, variable } = file ? typefaceOf(Skia, file) : {};
      if (variable && weight !== 400) warn(`matchFont(): "${family}" is a variable font, and Skia draws it with its default weight instead of ${weight}. Use a <Paragraph>, or a font file with that weight`);
      return typeface ?? (statics.dry ? undefined : match(family, style)); // al buscar archivos no se han pedido las fuentes
    };
    return manager;
  };

  let shared = null; // las del proyecto, para los párrafos sin useFonts()
  const make = Skia.ParagraphBuilder.Make.bind(Skia.ParagraphBuilder);
  Skia.ParagraphBuilder.Make = (style = {}, given) => {
    const provider = given ?? (shared ??= Skia.TypefaceFontProvider.Make());
    const has = new Set(Array.from({ length: provider.countFamilies() }, (_, i) => provider.getFamilyName(i).toLowerCase()));
    let used = false;
    /** Un estilo de texto con sus fuentes ya en `provider`, y con el peso puesto en las variables. */
    const prepared = (textStyle, text) => {
      const families = textStyle?.fontFamilies ?? [];
      const missing = families.filter((f) => !has.has(f.toLowerCase()));
      if (!missing.length) return textStyle;
      const weight = textStyle.fontStyle?.weight ?? 400;
      const own = filesFor(missing, { weight, italic: !!textStyle.fontStyle?.slant, text }).map((f) => ({ ...f, ...typefaceOf(Skia, f) })).filter((f) => f.typeface);
      used ||= own.length > 0;
      if (!statics.dry && !own.length && given && missing.length === families.length) warn(`no font called "${families[0]}" was given to a paragraph of @shopify/react-native-skia (useFonts()) or loaded by the project: its text is drawn with another one, or not at all`);
      const list = families.flatMap((f) => {
        const mine = own.filter((x) => same(x.family, f));
        return mine.length ? mine.map((x) => x.file) : [f];
      });
      for (const f of own) {
        // Con su ruta por nombre: varios archivos de una familia no se pisan, y se añade una vez aunque el párrafo se monte en cada fotograma.
        if (!has.has(f.file.toLowerCase())) provider.registerFont(f.typeface, f.file);
        has.add(f.file.toLowerCase());
      }
      const variable = own.some((f) => f.variable);
      return { ...textStyle, fontFamilies: list, ...(variable && { fontVariations: [{ axis: "wght", value: weight }, ...(textStyle.fontVariations ?? [])] }) };
    };
    // Qué partes de una familia hacen falta se sabe con el texto: se apunta todo y se monta al final.
    const steps = [];
    const builder = {};
    const note = (name) => (builder[name] = (...args) => (steps.push([name, args]), builder));
    ["addText", "pushStyle", "pop", "addPlaceholder"].forEach(note);
    builder.reset = () => void steps.splice(0);
    builder.build = () => {
      const text = steps.filter(([n]) => n === "addText").map(([, [t]]) => t).join("");
      const own = { ...style, ...(style.textStyle && { textStyle: prepared(style.textStyle, text) }) };
      const ready = steps.map(([name, [first, ...rest]]) => [name, [name === "pushStyle" ? prepared(first, text) : first, ...rest]]);
      const real = make(own, given ?? (used || statics.dry ? provider : undefined)); // sin ninguna, el error es el del paquete
      for (const [name, args] of ready) real[name](...args);
      return real.build();
    };
    builder.dispose = () => {};
    return builder;
  };
}
