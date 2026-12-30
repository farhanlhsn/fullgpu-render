// Layout de un fotograma: nodos anfitrión (div, img, video, audio, texto) con estilos CSS -> flexbox con Yoga -> nodos
// del SDK (rect, text, image, video, audio, group). Los textos se miden con el mismo rasterizador que los pinta
// (`fullgpu-render --measure`), en rondas: Yoga pide tamaños, los que faltan se miden y se vuelve a calcular.
// Lo que el motor no sabe pintar se avisa una vez por `warn` y se omite.
import Yoga, { Align, Direction, Display, Edge, FlexDirection, Gutter, Justify, MeasureMode, Overflow, PositionType, Unit, Wrap } from "yoga-layout";
import { isData, isRemote } from "#platform";
import * as css from "./css.mjs";
import * as forms from "./forms.mjs";
import * as look from "./paint.mjs";
import * as lists from "./lists.mjs";
import * as margins from "./margins.mjs";
import { localMedia } from "./assets.mjs";
import { authored } from "./env.mjs";
import { share } from "./flex.mjs";
import { SVG_STYLE, svgMarkup, svgNatural, svgSize } from "./svg.mjs";
import { measureSpec, HOLE } from "../compose.mjs";
import { fitted } from "../paint.mjs";
import { gradeProps } from "../grade.mjs";
import { soundProps } from "../sound.mjs";
import { reframed } from "../follow.mjs";
import { steadied } from "../steady.mjs";
import { Cells } from "./cells.mjs";
import { EFFECT_PROPS, looks, placement, stacks, TRANSFORMS, unmoved, viewOf } from "./effects.mjs";
import { expand, GRID_PROPS, isGrid } from "./grid.mjs";
import { frameStyle, natural as naturalFrame, pageNode } from "./iframe.mjs";
import * as tables from "./table.mjs";
import * as wrapping from "./wrap.mjs";

/** Estilo de texto inicial, y con él las propiedades que se heredan. */
export const ROOT_TEXT = { color: "#000000", fontFamily: '"Times New Roman", serif', fontSize: 16, fontStyle: "normal", fontWeight: 400, letterSpacing: 0, lineHeight: "normal", textAlign: "left", textShadow: [], textTransform: "none", textUnderlineOffset: null, whiteSpace: "normal",
  WebkitTextFillColor: null, WebkitTextStrokeWidth: 0, WebkitTextStrokeColor: null, paintOrder: null, wordSpacing: 0, textIndent: 0, visibility: "visible", overflowWrap: "normal", wordBreak: "normal", textWrap: "wrap",
  fontVariant: null, fontVariantNumeric: null, fontVariantCaps: null, fontVariantLigatures: null, fontFeatureSettings: null, fontKerning: null,
  listStyleType: "disc", listStylePosition: "outside", listStyleImage: "none", accentColor: "auto", colorScheme: "normal",
  borderCollapse: "separate", borderSpacing: [0, 0], captionSide: "top", emptyCells: "show" };
const INHERITED = Object.keys(ROOT_TEXT);
// Hoja de estilos del navegador para las etiquetas que más se usan en vídeos (ver uaStyle).
const UA = {
  h1: { fontSize: "2em", fontWeight: 700, marginTop: "0.67em", marginBottom: "0.67em" },
  h2: { fontSize: "1.5em", fontWeight: 700, marginTop: "0.83em", marginBottom: "0.83em" },
  h3: { fontSize: "1.17em", fontWeight: 700, marginTop: "1em", marginBottom: "1em" },
  h4: { fontWeight: 700, marginTop: "1.33em", marginBottom: "1.33em" },
  h5: { fontSize: "0.83em", fontWeight: 700, marginTop: "1.67em", marginBottom: "1.67em" },
  h6: { fontSize: "0.67em", fontWeight: 700, marginTop: "2.33em", marginBottom: "2.33em" },
  p: { marginTop: "1em", marginBottom: "1em" },
  blockquote: { marginTop: "1em", marginRight: 40, marginBottom: "1em", marginLeft: 40 },
  figure: { marginTop: "1em", marginRight: 40, marginBottom: "1em", marginLeft: 40 },
  pre: { fontFamily: "monospace", whiteSpace: "pre", marginTop: "1em", marginBottom: "1em" },
  hr: { color: "#808080", border: "1px solid", borderColor: "#9a9a9a #eeeeee #eeeeee #9a9a9a", marginTop: "0.5em", marginBottom: "0.5em" },
  dl: { marginTop: "1em", marginBottom: "1em" },
  dd: { marginLeft: 40 },
  address: { fontStyle: "italic" },
  center: { textAlign: "center" },
  ul: { marginTop: "1em", marginBottom: "1em", paddingLeft: 40, listStyleType: "disc" },
  // Una lista dentro de otra no lleva márgenes, y cambia de punto.
  "ul ul": { paddingLeft: 40, listStyleType: "circle" },
  "ul ul ul": { paddingLeft: 40, listStyleType: "square" },
  ol: { marginTop: "1em", marginBottom: "1em", paddingLeft: 40, listStyleType: "decimal" },
  "ul ol": { paddingLeft: 40, listStyleType: "decimal" },
  "a[href]": { color: "#0000ee", textDecorationLine: "underline" },
  strong: { fontWeight: "bolder" },
  b: { fontWeight: "bolder" },
  em: { fontStyle: "italic" },
  i: { fontStyle: "italic" },
  small: { fontSize: `${1 / 1.2}em` },
  big: { fontSize: "larger" },
  code: { fontFamily: "monospace" },
  kbd: { fontFamily: "monospace" },
  samp: { fontFamily: "monospace" },
  tt: { fontFamily: "monospace" },
  cite: { fontStyle: "italic" },
  dfn: { fontStyle: "italic" },
  var: { fontStyle: "italic" },
  strike: { textDecorationLine: "line-through" },
  u: { textDecorationLine: "underline" },
  ins: { textDecorationLine: "underline" },
  s: { textDecorationLine: "line-through" },
  del: { textDecorationLine: "line-through" },
  mark: { backgroundColor: "#ffff00", color: "#000000" },
  sup: { verticalAlign: "super", fontSize: "smaller" },
  sub: { verticalAlign: "sub", fontSize: "smaller" },
};
const INLINE = new Set(["span", "strong", "b", "em", "i", "a", "small", "code", "u", "ins", "s", "del", "mark", "sup", "sub", "label", "br", "big", "kbd", "samp", "tt", "cite", "dfn", "var", "strike", "abbr", "time", "data", "output", "bdi", "q", "font"]);
export const LISTS = new Set(["ul", "ol", "menu"]);

/**
 * Estilos del navegador de una etiqueta. `depth`: dentro de cuántas listas está; `off`: si está en un <fieldset disabled>;
 * `cells`: lo que su tabla dice de sus celdas (ver cellHints en table.mjs). Las hojas de estilos (styles.mjs) van encima de ellos.
 */
export function uaStyle(n, depth = 0, off = false, cells = null) {
  const { type, props } = n;
  if (type in tables.UA) return tables.uaOf(n, cells);
  if (type === "a") return props?.href == null ? undefined : UA["a[href]"];
  if (type === "iframe") return frameStyle(props ?? {});
  if (!LISTS.has(type)) return UA[type] ?? forms.formStyle(n, off);
  if (type === "ol") return depth ? UA["ul ol"] : UA.ol;
  return UA[["ul", "ul ul", "ul ul ul"][Math.min(depth, 2)]];
}

// Propiedades relativas al sentido de escritura (siempre de izquierda a derecha) -> los lados que fijan.
const LOGICAL = {
  inset: ["top", "right", "bottom", "left"], insetInline: ["left", "right"], insetBlock: ["top", "bottom"],
  insetInlineStart: ["left"], insetInlineEnd: ["right"], insetBlockStart: ["top"], insetBlockEnd: ["bottom"],
  ...Object.fromEntries(["margin", "padding"].flatMap((p) => [
    [`${p}Inline`, [`${p}Left`, `${p}Right`]], [`${p}Block`, [`${p}Top`, `${p}Bottom`]],
    [`${p}InlineStart`, [`${p}Left`]], [`${p}InlineEnd`, [`${p}Right`]], [`${p}BlockStart`, [`${p}Top`]], [`${p}BlockEnd`, [`${p}Bottom`]],
  ])),
  inlineSize: ["width"], blockSize: ["height"], minInlineSize: ["minWidth"], minBlockSize: ["minHeight"], maxInlineSize: ["maxWidth"], maxBlockSize: ["maxHeight"],
};

const LAYOUT_PROPS = new Set([
  "display", "position", "top", "left", "right", "bottom", "width", "height", "minWidth", "minHeight", "maxWidth", "maxHeight",
  "margin", "marginTop", "marginRight", "marginBottom", "marginLeft",
  "padding", "paddingTop", "paddingRight", "paddingBottom", "paddingLeft", ...Object.keys(LOGICAL),
  "flex", "flexGrow", "flexShrink", "flexBasis", "flexDirection", "flexWrap", "justifyContent", "alignItems", "alignSelf", "alignContent", "order",
  "gap", "rowGap", "columnGap", "aspectRatio", "overflow", "boxSizing", "verticalAlign", "tableLayout", ...GRID_PROPS,
]);
const DECORATION = ["textDecoration", "textDecorationLine", "textDecorationColor", "textDecorationStyle", "textDecorationThickness"];
const sidesOf = (...names) => names.flatMap((n) => ["", "Width", "Style", "Color"].map((w) => `border${n}${w}`));
const BACKGROUND = ["", "Color", "Image", "Position", "PositionX", "PositionY", "Size", "Repeat", "Origin", "Clip", "Attachment"].map((k) => `background${k}`);
const MASKS = ["mask", "WebkitMask"].flatMap((k) => ["", "Image", "Position", "PositionX", "PositionY", "Size", "Repeat", "Origin", "Clip", "Mode", "Composite"].map((what) => k + what));
const PAINT_PROPS = new Set([
  ...BACKGROUND, "WebkitBackgroundClip", "WebkitBackgroundSize", "boxShadow", "outline", "outlineWidth", "outlineStyle", "outlineColor", "outlineOffset",
  ...sidesOf("", "Top", "Right", "Bottom", "Left", "Inline", "InlineStart", "InlineEnd", "Block", "BlockStart", "BlockEnd"),
  "borderRadius", ...["TopLeft", "TopRight", "BottomRight", "BottomLeft", "StartStart", "StartEnd", "EndEnd", "EndStart"].map((c) => `border${c}Radius`),
  "opacity", "transform", "transformOrigin", "rotate", "filter", "objectFit", "objectPosition", "font", "zIndex", "pointerEvents", "userSelect", "willChange", "overflowX", "overflowY", "clipPath", ...MASKS, "textOverflow", "WebkitLineClamp", "lineClamp", "WebkitBoxOrient", "WebkitTextStroke", "wordWrap", "listStyle", ...DECORATION, ...INHERITED, ...EFFECT_PROPS,
]);

// Lo que se aplica a un trozo dentro de una línea de texto, y lo que ahí no cambia nada.
const INLINE_PROPS = new Set(["font", "opacity", "display", "position", "textAlign", "verticalAlign", "zIndex", "pointerEvents", "userSelect", "willChange", ...DECORATION, ...INHERITED]);
// Lo que da una caja a un elemento en línea: su fondo y su borde van detrás de sus letras, y sus huecos las separan de las demás.
const INLINE_BOX = [/^(margin|padding)(Top|Right|Bottom|Left|Inline|Block)?$/, /^(background|WebkitBackground)/, /^border/, /^boxShadow$/, /^outline/];
const isBoxProp = (k) => INLINE_BOX.some((r) => r.test(k));

// Etiquetas que un navegador pinta de una manera que aquí no se sabe: sin avisar faltaría algo en el vídeo.
const UNDRAWN = new Set(["object", "embed", "math", "picture", "ruby"]);
const EMPTY = new Set(["object", "embed"]); // ni su contenido

const MEDIA = new Set(["img", "video", "canvas", "svg", "iframe"]);

/** Propiedades de `style` que el layout lee; el resto se avisa como no soportado. */
export const SUPPORTED_STYLE = [...LAYOUT_PROPS, ...PAINT_PROPS];

const caches = new WeakMap();
const ROUNDS = 20;
/** Componente que ha escrito la caja que se está mirando: cada paso lo pone al empezar con ella. */
let author;

/**
 * Calcula el layout de un fotograma y devuelve nodos del SDK.
 * `measure(specs)` -> Promise<[{ width, lines, normalLineHeight, height, baseline, boxes }]> para specs como las de `textSpec`, sin
 * colores: `baseline` es la de la última línea y `boxes`, dónde queda cada hueco.
 * `sizeOf(src)` da el tamaño natural de una imagen ({ w, h, ratio }), o null. `text`: estilo de texto que la página da a la
 * composición (letra, color...). `pages`: quien hace las fotos de los <iframe> (sdk/pages.mjs). `scale`: cuánto se amplía la salida; `density`: los píxeles por px a los que se redondea. `warn(mensaje, componente)`: el componente es el que ha escrito el elemento, si se sabe.
 */
export async function layoutFrame(host, { width, height, fps, measure, warn = () => {}, sizeOf = () => null, text, scale = 1, density = scale, pages = null }) {
  const tell = warn;
  warn = (m) => tell(m, author);
  css.setViewport(width, height);
  css.setDensity(density);
  if (!caches.has(measure)) caches.set(measure, new Map());
  const texts = new TextCache(measure, caches.get(measure), warn, sizeOf);
  const root = { kind: "element", tag: "#root", style: { width, height }, tall: true, ts: text ? inherit(ROOT_TEXT, text, warn) : { ...ROOT_TEXT }, children: [] };
  root.children = host.flatMap((n) => box(n, root, warn));
  // Cada nivel de cajas dentro de un texto gasta dos o tres rondas: primero se miden ellas y luego el texto que las lleva.
  for (let round = 0; round < ROUNDS; round++) {
    texts.round++;
    css.setViewport(width, height); // mientras se medía puede haber empezado otro render
    css.setDensity(density);
    const late = [];
    const node = yogaTree(root, texts, warn, late);
    author = undefined;
    calculate(node, late, width, height);
    const stack = shuffled(root) ? [] : null;
    const out = stacked(stack, root.children.flatMap((b) => emit(b, 0, texts, { fps, warn, tell, sizeOf, scale, pages, turn: 0, paint }, stack)));
    for (const n of texts.nodes.splice(0)) n.free();
    if (!(await texts.flush())) return out;
  }
  throw new Error(`text layout did not settle after ${ROUNDS} measuring rounds`);
}

/** Tamaño { width, height } de un elemento suelto, tan ancho como su contenido. `measure(specs)` responde sin esperar. */
export function elementSize(host, { measure, warn = () => {}, scale = 1 }) {
  css.setDensity(scale);
  if (!caches.has(measure)) caches.set(measure, new Map());
  const texts = new TextCache(measure, caches.get(measure), warn, () => null);
  const root = { kind: "element", tag: "#root", style: {}, ts: { ...ROOT_TEXT }, children: [] };
  root.children = box(host, root, warn);
  for (let round = 0; round < ROUNDS; round++) {
    texts.round++;
    const late = [];
    const node = yogaTree(root, texts, warn, late);
    node.setAlignItems(Align.FlexStart);
    calculate(node, late, undefined, undefined);
    const [b] = root.children;
    const size = { width: b?.node.getComputedWidth() ?? 0, height: b?.node.getComputedHeight() ?? 0 };
    for (const n of texts.nodes.splice(0)) n.free();
    if (!texts.pending.size) return size;
    const specs = texts.take();
    texts.store(specs, measure(specs));
  }
  throw new Error(`text layout did not settle after ${ROUNDS} measuring rounds`);
}

class TextCache {
  constructor(measure, cache, warn, sizeOf) {
    // nodes: los nodos de Yoga de esta ronda, para liberarlos; guesses: cuántas veces se ha contestado a ojo.
    Object.assign(this, { measure, cache, warn, sizeOf, pending: new Map(), round: 0, nodes: [], guesses: 0 });
  }
  static guess = (spec) => ({ width: spec.text.length * spec.fontSize * 0.55, lines: 1, normalLineHeight: spec.fontSize * 1.2 });
  // Un texto se mide varias veces en cada fotograma, con la misma spec.
  static keys = new WeakMap();
  static key(s) {
    let k = TextCache.keys.get(s);
    if (k === undefined) TextCache.keys.set(s, (k = JSON.stringify(s)));
    return k;
  }
  /** Si ya está medido (get da mientras tanto una estimación). */
  knows(spec) {
    return this.cache.has(TextCache.key(spec));
  }
  get(spec) {
    const k = TextCache.key(spec);
    if (this.cache.has(k)) return this.cache.get(k);
    this.pending.set(k, spec);
    return this.guess(spec);
  }
  guess(spec) {
    this.guesses++;
    return TextCache.guess(spec);
  }
  /** Lo que falta por medir, que deja de estar pendiente. */
  take() {
    const specs = [...this.pending.values()];
    this.pending.clear();
    return specs;
  }
  store(specs, res) {
    specs.forEach((s, i) => this.cache.set(TextCache.key(s), res[i]));
  }
  async flush() {
    if (!this.pending.size) return false;
    const specs = this.take();
    this.store(specs, await this.measure(specs));
    return true;
  }
}

// ---------- 1. Árbol de cajas: estilos normalizados, herencia de texto y textos en línea juntados ----------

const KEYWORDS = new Set(["inherit", "initial", "unset", "revert", "revert-layer"]);

// Lo que CSS no admite en negativo.
const UNSIGNED = new Set(["width", "height", "minWidth", "minHeight", "maxWidth", "maxHeight", "gap", "rowGap", "columnGap", "gridGap", "gridRowGap", "gridColumnGap",
  "padding", "paddingTop", "paddingRight", "paddingBottom", "paddingLeft", ...Object.keys(LOGICAL).filter((k) => /^padding|Size$/.test(k))]);
const isNegative = (v) => (typeof v === "number" ? v < 0 : v[0] === "-" && parseFloat(v) < 0);

const FONT = ["fontFamily", "fontSize", "fontWeight", "fontStyle", "lineHeight", "fontVariant", "fontVariantNumeric", "fontFeatureSettings"];

/** `ua`: los estilos del navegador para esa etiqueta; `parent`: el estilo de la caja que lo contiene, para lo que dice "inherit". */
function normalize(style = {}, ua, parent = {}, warn = () => {}) {
  const out = { ...ua };
  // Un atajo del autor (margin: 0) anula los longhands de la hoja del navegador (marginTop de h1).
  if (ua) {
    for (const k of ["margin", "padding"]) {
      if (style[k] != null) for (const side of ["Top", "Right", "Bottom", "Left"]) delete out[k + side];
    }
    if (style.textDecoration != null) delete out.textDecorationLine;
    if (style.border != null) delete out.borderColor;
    if (KEYWORDS.has(style.font)) for (const k of FONT) delete out[k];
  }
  for (const k in style) {
    const v = style[k];
    // Como React: un booleano no es nada, y un número imposible se avisa.
    if (v == null || v === "" || typeof v === "boolean" || (Array.isArray(v) && !v.length)) continue;
    if (k === "fontFamily" && typeof v !== "string") continue;
    if (typeof v === "number" && !Number.isFinite(v)) {
      warn(`style.${k}: ${v} is not a valid value`);
      continue;
    }
    if (UNSIGNED.has(k) && isNegative(v)) continue; // como si no se dijera
    if (KEYWORDS.has(v)) {
      // Lo que se hereda solo ya lo hace al no decirlo.
      if (v === "revert" || v === "revert-layer") continue;
      delete out[k];
      if (v === "initial" ? k in ROOT_TEXT : !(k in ROOT_TEXT) && v === "inherit") out[k] = v === "initial" ? ROOT_TEXT[k] : parent[k];
      if (out[k] == null) delete out[k];
      continue;
    }
    if (k === "font") Object.assign(out, css.font(v));
    else if (k === "WebkitTextStroke") {
      const parts = css.splitTop(String(v), " ");
      const isWidth = (t) => css.isLength(t) || /^(thin|medium|thick)$/.test(t);
      out.WebkitTextStrokeWidth = parts.find(isWidth) ?? 0;
      out.WebkitTextStrokeColor = parts.find((t) => !isWidth(t)) ?? "currentColor";
    } else if (k === "wordWrap") out.overflowWrap = v;
    else if (k === "listStyle") Object.assign(out, lists.listStyle(v));
    else if (k === "opacity") {
      try {
        out.opacity = css.opacity(v);
      } catch (e) {
        warn(`opacity: ${e.message}`);
      }
    }
    else if (LOGICAL[k]) {
      const names = LOGICAL[k];
      const parts = names.length > 1 ? css.four(v) : [v];
      // Con dos lados, el segundo valor es el del final.
      names.forEach((name, i) => (out[name] = parts[i]));
    }
    else if (expand(k, v)) Object.assign(out, expand(k, v));
    else out[k] = v;
  }
  return out;
}

// Tamaños de letra con nombre, los de Chrome.
export const FONT_SIZES = { ...Object.fromEntries(Object.entries({ "xx-small": 9, "x-small": 10, small: 13, medium: 16, large: 18, "x-large": 24, "xx-large": 32, "xxx-large": 48 }).map(([k, v]) => [k, () => v])), smaller: (v) => v / 1.2, larger: (v) => v * 1.2 };

// Propiedades del texto que se heredan ya calculadas, y cómo se leen.
const colorOf = (v, ts) => (/currentcolor/i.test(v) ? `rgba(${css.color(v, ts.color).join(", ")})` : (css.color(v), v));
const fixed = (v, ts) => (v === "normal" ? 0 : css.along(v, 0, ts));
const MEASURED = {
  WebkitTextFillColor: colorOf,
  WebkitTextStrokeColor: colorOf,
  WebkitTextStrokeWidth: (v, ts) => ({ thin: 1, medium: 3, thick: 5 })[v] ?? fixed(v, ts),
  wordSpacing: fixed,
  textIndent: (v, ts) => {
    if (/%/.test(v)) throw new Error("percentages are not supported yet");
    return fixed(v, ts);
  },
  borderSpacing: (v, ts) => {
    if (Array.isArray(v)) return v;
    const [x, y = x] = (typeof v === "number" ? [v] : css.splitTop(String(v), " ")).map((l) => Math.max(0, fixed(l, ts)));
    return [x, y];
  },
};

// El atributo `align` de HTML mueve también las cajas que no llenan la suya.
const PUSH = { "-webkit-center": Align.Center, "-webkit-right": Align.FlexEnd };

/** Un elemento con `lang` lo pone en su texto y en el de dentro. */
const langOf = (n, ts) => (typeof n.props?.lang === "string" ? { ...ts, lang: n.props.lang } : ts);

function inherit(parentTs, style, warn) {
  const ts = { ...parentTs };
  for (const k of INHERITED) {
    if (style[k] == null) continue;
    if (k === "textAlign") {
      // Un <th> se centra si nadie de fuera ha dicho cómo se alinea.
      if (style.textAlign === "-internal-center") ts.textAlign = ts.aligned ? ts.textAlign : "center";
      else Object.assign(ts, { textAlign: String(style.textAlign).replace("-webkit-", ""), aligned: true, push: PUSH[style.textAlign] });
    } else if (k === "color") {
      if (/^currentcolor$/i.test(style.color)) continue;
      try {
        // currentColor dentro de otro color es el que se hereda.
        ts.color = /currentcolor/i.test(style.color) ? `rgba(${css.color(style.color, parentTs.color).join(", ")})` : (css.color(style.color), style.color);
      } catch (e) {
        warn(`color: ${e.message}`);
      }
    } else if (k === "fontSize") {
      try {
        const size = FONT_SIZES[style.fontSize]?.(parentTs.fontSize) ?? css.along(style.fontSize, parentTs.fontSize, { fontSize: parentTs.fontSize });
        if (!(size < 0)) ts.fontSize = size;
      } catch (e) {
        warn(`fontSize: ${e.message}`);
      }
    } else if (k === "fontWeight") ts.fontWeight = css.fontWeight(style.fontWeight, parentTs.fontWeight);
    else if (k === "fontStyle") ts.fontStyle = /^(italic|oblique)\b/.test(style.fontStyle) ? "italic" : "normal";
    else if (k === "letterSpacing") {
      try {
        ts.letterSpacing = style.letterSpacing === "normal" ? 0 : css.along(style.letterSpacing, ts.fontSize, { fontSize: ts.fontSize });
      } catch (e) {
        warn(`letterSpacing: ${e.message}`);
      }
    } else if (k === "lineHeight") {
      const v = style.lineHeight;
      try {
        // Un número va con la letra de cada uno; un largo se hereda ya calculado.
        if (typeof v === "number" || v === "normal" || /^\d+(\.\d+)?px$/.test(v)) ts.lineHeight = v;
        else ts.lineHeight = /^[\d.]+$/.test(v) ? Number(v) : `${css.along(v, ts.fontSize, { fontSize: ts.fontSize })}px`;
      } catch (e) {
        warn(`lineHeight: ${e.message}`);
      }
    }
    else if (k === "textShadow") {
      try {
        ts.textShadow = css.textShadow(style.textShadow, { fontSize: ts.fontSize, color: ts.color });
      } catch (e) {
        warn(`textShadow: ${e.message}`);
      }
    } else if (MEASURED[k]) {
      try {
        ts[k] = MEASURED[k](style[k], ts);
      } catch (e) {
        warn(`${k}: ${e.message}`);
      }
    } else ts[k] = style[k];
  }
  ts.lines = decorate(parentTs, ts, style, warn);
  return ts;
}

/** Color con el que se rellenan las letras, y trazo de su contorno (o null). */
const fillOf = (ts) => ts.WebkitTextFillColor ?? ts.color;
const strokeOf = (ts) => (ts.WebkitTextStrokeWidth > 0 ? { width: ts.WebkitTextStrokeWidth, color: ts.WebkitTextStrokeColor ?? ts.color, ...(/^\s*stroke/.test(ts.paintOrder) && { under: true }) } : null);
/** El de una línea de text-decoration que no dice el suyo: el del trazo, si se ve, o el del relleno. */
function lineColor(ts) {
  const stroke = strokeOf(ts);
  return stroke && css.color(stroke.color)[3] > 0 ? stroke.color : fillOf(ts);
}

/**
 * Líneas de text-decoration que pintan los textos de un elemento: las de sus ancestros y las suyas, cada una con el color y
 * el tamaño de quien la pone. No pasan a las cajas en línea ni a lo que sale del flujo.
 */
function decorate(parentTs, ts, style, warn) {
  const lines = isOut(style) || isInlineBox(style) ? [] : (parentTs.lines ?? []);
  if (!DECORATION.some((k) => style[k] != null)) return lines;
  try {
    const d = css.textDecoration(style, { fontSize: ts.fontSize });
    if (!d.lines.length) return lines;
    if (d.style !== "solid") warn(`textDecoration ${d.style} is drawn as a solid line`);
    const offset = ts.textUnderlineOffset == null || ts.textUnderlineOffset === "auto" ? null : css.length(ts.textUnderlineOffset, { fontSize: ts.fontSize });
    if (d.color) css.color(d.color, ts.color);
    const own = { color: d.color ?? lineColor(ts), size: ts.fontSize, ...(d.thickness != null && { thickness: d.thickness }) };
    return [...lines, ...d.lines.map((line) => ({ line, ...own, ...(line === "underline" && typeof offset === "number" && { offset }) }))];
  } catch (e) {
    warn(`textDecoration: ${e.message}`);
    return lines;
  }
}

// Como en CSS: inline-block (o inline-flex) es una caja dentro de la línea; display: block, flex... o fuera del flujo, una
// caja aparte; y lo demás, un trozo del texto.
const isInlineBox = (style) => /^inline-/.test(style?.display) && !isOut(style);
const isOut = (style) => style?.position === "absolute" || style?.position === "fixed";
const isBlock = (style) => isOut(style) || (style?.display != null && !/^(inline|none)/.test(style.display));
// Un <svg> es como una letra grande: va en la línea salvo que su display diga otra cosa.
const isInlineSvg = (n) => n.type === "svg" && !isBlock(n.props.style);
// Una imagen, un vídeo o un <canvas>, también, apoyado en la línea base; un <svg>, si su alto depende de su caja.
const isPicture = (n) => MEDIA.has(n.type) && (n.type !== "svg" || /%/.test(n.props.style?.height ?? n.props.height)) && !isBlock(n.props.style);
const isInlineText = (n) => n.type === "#text" || isInlineBox(n.props?.style) || forms.isInlineForm(n) || isInlineSvg(n) || isPicture(n) || (INLINE.has(n.type) && !isBlock(n.props?.style) && n.children.every(isInlineText));

// <br> se marca aparte: con white-space normal los saltos del texto son espacios, pero un <br> siempre parte la línea.
const BR = " ";

/**
 * Trozos { text, ts, opacity, box?, wraps } de unos nodos en línea, en orden y sin tocar los espacios. `box`: caja en línea;
 * `wraps`: los elementos en línea con fondo, borde o huecos que lo envuelven, de fuera adentro.
 */
function collectRuns(nodes, ts, opacity, warn, parent, wraps = [], out = []) {
  for (const n of nodes) {
    if (n.type === "#text" || n.type === "br") {
      out.push({ text: n.type === "br" ? BR : n.text, ts, opacity, wraps });
      continue;
    }
    author = n.owner;
    let style = {};
    try {
      style = normalize(n.props?.style, uaStyle(n, ts.lists, ts.off), parent, warn);
    } catch (e) {
      warn(e.message);
    }
    if (style.display === "none") continue;
    if (isInlineBox(style) || isInlineSvg(n) || isPicture(n) || forms.isInlineForm(n)) {
      const [b] = box(n, { ts, style: parent }, warn);
      Object.assign(b, { rise: ts.rise, outer: ts });
      out.push({ text: HOLE, ts, opacity, box: b, wraps });
      continue;
    }
    for (const k of Object.keys(gradeProps(n.props ?? {}))) warn(`${k} has no effect on an inline <${n.type}>: add display: "inline-block"`);
    for (const k of Object.keys(style)) {
      if (TRANSFORMS.has(k)) warn(`style.${k} has no effect on an inline <${n.type}>, as in a browser: add display: "inline-block"`);
      else if (isBoxProp(k)) continue;
      else if (!INLINE_PROPS.has(k) || (k === "whiteSpace" && style[k] !== ts.whiteSpace)) {
        const hint = LAYOUT_PROPS.has(k) || PAINT_PROPS.has(k) ? ': add display: "inline-block"' : "";
        warn(`style.${k} on <${n.type}> inside a line of text is not supported yet${hint}`);
      }
    }
    const [own, o] = [{ ...langOf(n, inherit(ts, style, warn)), whiteSpace: ts.whiteSpace }, opacity * Number(style.opacity ?? 1)];
    if (style.verticalAlign != null) own.rise = (ts.rise ?? 0) + risen(style.verticalAlign, ts, own, warn);
    if (o > 0 && o < 1 && Object.keys(style).some((k) => PAINTS.test(k))) warn(`opacity on <${n.type}> with a background or a border inside a line of text: they show through its letters; add display: "inline-block"`);
    const wrap = Object.keys(style).some(isBoxProp) ? [...wraps, inlineBox(style, own, o, warn)] : wraps;
    collectRuns(quoted(n, own), own, o, warn, style, wrap, out);
  }
  return out;
}

/** Hijos de un elemento; los de un <q>, entre comillas (las inglesas, como Chrome: dobles, y simples las de dentro). */
function quoted({ type, children }, ts) {
  if (type !== "q") return children;
  const [open, close] = (ts.quotes = (ts.quotes ?? 0) + 1) % 2 ? "“”" : "‘’";
  return [{ type: "#text", text: open }, ...children, { type: "#text", text: close }];
}

/** Cuánto sube un trozo de texto sobre la línea base de la letra de fuera (`ts`), en px; `own`: su propia letra. */
function risen(v, ts, own, warn) {
  if (v === "baseline") return 0;
  if (v === "super") return ts.fontSize / 3 + 1;
  if (v === "sub") return -(ts.fontSize / 5 + 1);
  try {
    return css.along(v, lineHeightPx(own, own.fontSize * 1.2), own);
  } catch {
    warn(`verticalAlign ${v} is not supported yet: the text sits on the baseline`);
    return 0;
  }
}

let wrapId = 0;

/** Elemento en línea con caja: lo que ocupan a cada lado su margen y su borde más su padding. */
function inlineBox(style, ts, opacity, warn) {
  const sides = (prop) => {
    const out = { Top: 0, Right: 0, Bottom: 0, Left: 0 };
    try {
      for (const [side, v] of Object.entries(boxSides(style, prop))) {
        const l = v === "auto" ? 0 : css.length(v, { fontSize: ts.fontSize });
        if (typeof l === "number") out[side] = l;
        else warn(`${prop} in % on an element inside a line of text is not supported yet`);
      }
    } catch (e) {
      warn(`${prop}: ${e.message}`);
    }
    return out;
  };
  const [margin, padding] = [sides("margin"), sides("padding")];
  const border = borderWidths({ style, ts });
  const inset = Object.fromEntries(Object.entries(padding).map(([k, v]) => [k, v + border[k]]));
  return { id: wrapId++, style, ts, opacity, margin, inset };
}

const NUMERIC = { "tabular-nums": "tnum", "proportional-nums": "pnum", "lining-nums": "lnum", "oldstyle-nums": "onum", "slashed-zero": "zero", ordinal: "ordn", "diagonal-fractions": "frac", "stacked-fractions": "afrc" };
const LIGATURES = {
  none: { liga: 0, clig: 0, dlig: 0, hlig: 0, calt: 0 }, "no-common-ligatures": { liga: 0, clig: 0 }, "discretionary-ligatures": { dlig: 1 }, "historical-ligatures": { hlig: 1 }, "no-contextual": { calt: 0 },
  "common-ligatures": { liga: 1, clig: 1 }, "no-discretionary-ligatures": { dlig: 0 }, "no-historical-ligatures": { hlig: 0 }, contextual: { calt: 1 },
};

/** Funciones OpenType que piden font-variant*, font-kerning y font-feature-settings -> { etiqueta: valor }, o null. */
function featuresOf(ts) {
  const { fontVariant, fontVariantNumeric, fontVariantLigatures, fontFeatureSettings, fontKerning } = ts;
  if (!fontVariant && !fontVariantNumeric && !fontVariantLigatures && !fontFeatureSettings && !fontKerning) return null;
  const out = {};
  for (const word of [fontVariant, fontVariantNumeric, fontVariantLigatures].filter(Boolean).join(" ").split(/\s+/)) {
    if (NUMERIC[word]) out[NUMERIC[word]] = 1;
    else Object.assign(out, LIGATURES[word]);
  }
  if (fontKerning === "none") out.kern = 0;
  for (const [, tag, value] of String(fontFeatureSettings ?? "").matchAll(/["']([\w ]{4})["']\s*(on|off|\d+)?/g)) out[tag] = value === "off" ? 0 : value == null || value === "on" ? 1 : Number(value);
  return Object.keys(out).length ? out : null;
}

/** Con small-caps, las minúsculas son mayúsculas a siete décimos de tamaño: las parte en trozos aparte, como Chrome si la fuente no las trae. */
function smallCaps(runs) {
  return runs.flatMap((r) => {
    const caps = `${r.ts.fontVariantCaps ?? ""} ${r.ts.fontVariant ?? ""}`.match(/\b(all-)?small-caps\b/);
    if (!caps || r.box) return [r];
    const small = { ...r.ts, fontSize: r.ts.fontSize * 0.7 };
    return (r.text.match(/\p{Ll}+|[^\p{Ll}]+/gu) ?? []).map((text) => ({ ...r, text: text.toUpperCase(), ts: (caps[1] ? /\p{L}/u : /\p{Ll}/u).test(text) ? small : r.ts }));
  });
}

const lookOf = ({ ts, opacity, wraps }) =>
  JSON.stringify([ts.color, ts.fontFamily, ts.fontSize, ts.fontWeight, ts.fontStyle, ts.letterSpacing, ts.lineHeight, ts.textShadow, ts.lines ?? [], ts.rise ?? 0, strokeOf(ts), ts.WebkitTextFillColor, ts.wordSpacing, ts.visibility, featuresOf(ts), ts.lang, opacity, wraps?.map((w) => w.id) ?? []]);

/** Si dos trozos se ven igual a primera vista, que es lo corriente: así no hay que comparar sus `lookOf`. */
const alike = (a, b) => a.ts === b.ts && a.opacity === b.opacity && !a.wraps?.length && !b.wraps?.length;

/** Junta los trozos seguidos con el mismo estilo y quita los vacíos. */
function mergeRuns(runs, key) {
  const out = [];
  for (const r of runs) {
    if (!r.text) continue;
    const last = out.at(-1);
    if (last && !last.box && !r.box && (alike(last, r) || key(last) === key(r))) last.text += r.text;
    else out.push({ ...r });
  }
  return out;
}

/** white-space normal: los espacios seguidos, aunque estén en trozos distintos, son uno (del primero); al borde de una línea, ninguno. */
function collapse(runs) {
  const out = runs.map(() => "");
  let gap = null;
  let ink = false;
  runs.forEach((r, i) => {
    for (const part of r.text.match(/\s+|\S+/g) ?? []) {
      if (/\S/.test(part)) {
        if (gap && ink) out[gap.at] += "\n".repeat(gap.breaks) || " ";
        gap = null;
        ink = true;
        out[i] += part;
      } else {
        gap ??= { at: i, breaks: 0 };
        gap.breaks += part.split(BR).length - 1;
      }
    }
  });
  return runs.map((r, i) => ({ ...r, text: out[i] }));
}

function caseOf(text, transform) {
  if (transform === "uppercase") return text.toUpperCase();
  if (transform === "lowercase") return text.toLowerCase();
  if (transform === "capitalize") return text.replace(/\b\p{L}/gu, (c) => c.toUpperCase());
  return text;
}

/** Texto de unos nodos en línea: `text` entero y, si algún trozo no es como la caja, `runs` con el estilo de cada uno. */
function inlineText(nodes, ts, warn, parent) {
  let runs = mergeRuns(collectRuns(nodes, ts, 1, warn, parent), (r) => lookOf(r) + r.ts.textTransform);
  if (/^(pre|pre-wrap|break-spaces)$/.test(ts.whiteSpace)) runs = runs.map((r) => ({ ...r, text: r.text.split(BR).join("\n") }));
  else runs = collapse(ts.whiteSpace === "pre-line" ? runs.map((r) => ({ ...r, text: r.text.replace(/\r?\n/g, BR) })) : runs);
  runs = mergeRuns(smallCaps(runs.map((r) => ({ ...r, text: caseOf(r.text, r.ts.textTransform) }))), lookOf);
  const own = { ts, opacity: 1 };
  const plain = runs.every((r) => !r.box && (alike(r, own) || lookOf(r) === lookOf(own)));
  // Cada elemento con caja empieza en su primer trozo y acaba en el último: ahí van sus huecos.
  runs.forEach((r, i) => {
    if (!r.wraps.length) return;
    r.opens = r.wraps.filter((w) => !runs[i - 1]?.wraps.includes(w));
    r.closes = r.wraps.filter((w) => !runs[i + 1]?.wraps.includes(w));
    r.pad = [r.opens.reduce((n, w) => n + w.margin.Left + w.inset.Left, 0), r.closes.reduce((n, w) => n + w.margin.Right + w.inset.Right, 0)];
  });
  return { text: runs.map((r) => r.text).join(""), runs: plain ? null : runs };
}

function box(n, parent, warn) {
  if (n.type === "#text") {
    const { text } = inlineText([n], parent.ts, warn, parent.style);
    return text ? [{ kind: "text", text, ts: parent.ts, style: {}, children: [] }] : [];
  }
  author = n.owner;
  let style;
  try {
    style = normalize(n.props.style, uaStyle(n, parent.ts.lists, parent.ts.off, parent.ts.cells), parent.style, warn);
  } catch (e) {
    warn(e.message);
    style = {};
  }
  if (style.display === "none") return [];
  const form = forms.isForm(n) && forms.control(n, style, parent, inherit(parent.ts, style, warn), warn);
  if (form) ({ n, style } = form);
  const tabular = /table/.test(style.display);
  if (tabular) style = tables.blockified(style, isOut(style) || parent.tag === "#root" || (parent.kind != null && (isFlex(parent.style) || isGrid(parent.style))));
  if (UNDRAWN.has(n.type)) warn(EMPTY.has(n.type) ? `<${n.type}> is not drawn yet: only its box is` : `<${n.type}> is laid out like a plain <div>: its default look is not supported yet`);
  if (n.media?.paused) warn(n.type === "audio" ? "a plain <audio> is not heard: use <Audio> from @remotion/media" : "a plain <video> is drawn paused on its first frame: use <Video> from @remotion/media");
  if (n.type === "audio") return n.media?.paused ? [] : [{ kind: "audio", host: n, style, children: [] }];
  const isSvg = n.type === "svg";
  for (const k of Object.keys(style)) if (!LAYOUT_PROPS.has(k) && !PAINT_PROPS.has(k) && !(isSvg && SVG_STYLE.has(k)) && !(k === "colorScheme" && n.type === "iframe")) warn(`style.${k} is not supported yet`);
  if (isSvg) {
    const { width, height, ...rest } = style;
    style = { ...svgSize(n.props, style), ...rest };
  }
  // Entre dos lados, lo que tiene su propio tamaño no se estira: manda el primero.
  if (n.type === "iframe" && isOut(style) && style.aspectRatio == null) {
    for (const [size, from, to] of [["width", "left", "right"], ["height", "top", "bottom"]]) if ((style[size] ?? "auto") === "auto" && (style[from] ?? "auto") !== "auto") delete style[to];
  }
  const b = { kind: "element", tag: n.type, host: n, style, ts: langOf(n, inherit(parent.ts, style, warn)), children: [] };
  // Una caja en línea es su propia raíz, y lo de una rejilla se calcula aparte.
  if (parent.kind && !isGrid(parent.style)) Object.assign(b, { parent, parentFlex: isFlex(parent.style) });
  if (b.ts.rise) b.ts.rise = 0; // sube la caja entera, no lo que lleva dentro
  if (n.off) b.ts.off = true;
  b.grade = gradingOf(n.props);
  b.layer = layerOf(style, parent, warn, b.grade);
  if (LISTS.has(n.type)) b.ts.lists = (parent.ts.lists ?? 0) + 1;
  if (n.type === "li" ? style.display == null || style.display === "list-item" : style.display === "list-item") b.marker = markerOf(b, warn);
  if (MEDIA.has(n.type) || EMPTY.has(n.type)) return [b];
  const flex = isFlex(style) || isGrid(style);
  const inside = quoted(n, b.ts);
  if (n.type === "table") b.ts.cells = tables.cellHints(n.props);
  const parts = tabular ? tables.partsOf(style.display, inside) : null;
  if (parts) {
    b.children = parts.flatMap((c) => box(c, b, warn));
    if (tables.isTable(style)) tables.shape(b, holds(style), warn);
    return [b];
  }
  if (!flex && inside.length && inside.every(isInlineText)) {
    line(b, inside, warn);
    return [b];
  }
  b.children = flex ? joined(inside).flatMap((c) => box(c, b, warn)) : flow(inside, b, warn);
  if (LISTS.has(n.type)) number(b, warn);
  if (flex) b.children = ordered(b.children, warn);
  return [b];
}

/** Los hijos de un flex o de una rejilla: los textos seguidos («Hola {n}» son dos) van en la misma caja. */
const joined = (nodes) =>
  nodes.reduce((all, n) => {
    const last = all.at(-1);
    if (n.type === "#text" && last?.type === "#text") all[all.length - 1] = { ...last, text: last.text + n.text };
    else all.push(n);
    return all;
  }, []);

/** Tamaño de un <canvas> en píxeles: es también el que tiene en la página si el CSS no dice otro. */
function canvasSize({ props: { width, height }, media }) {
  const [w, h] = media?.size?.() ?? [Number(width ?? 300) || 300, Number(height ?? 150) || 150];
  return { w, h, ratio: w / h };
}
const isFlex = (style) => style.display === "flex" || style.display === "inline-flex";

/** Los hijos de un flex o de una rejilla en el orden que dice su `order`: el de colocarse y el de pintarse. */
function ordered(children, warn) {
  if (!children.some((c) => c.style.order != null)) return children;
  const at = ({ style: { order = 0 } }) => {
    if (Number.isInteger(Number(order))) return Number(order);
    warn(`order: ${order} is not a whole number`);
    return 0;
  };
  return children.map((c) => [at(c), c]).sort((a, b) => a[0] - b[0]).map(([, c]) => c);
}

const MARKER_TEXT = { fontVariantNumeric: "tabular-nums", lines: [] };

/** Marca de un elemento de lista, o null; su número lo pone la lista (ver number), y su letra es la del elemento con lo que diga su ::marker. */
function markerOf(b, warn) {
  let { listStyleType: type, listStylePosition: place, listStyleImage: image } = b.ts;
  if (set(image)) warn("listStyleImage is not supported yet: the item gets the marker of listStyleType");
  if (!lists.isMarker(type)) {
    warn(`listStyleType: ${type} is not supported yet: the items are numbered 1, 2, 3`);
    type = "decimal";
  }
  return type === "none" ? null : { type, inside: place === "inside", number: 1, ts: b.host.marker ? inherit(b.ts, b.host.marker, warn) : b.ts };
}

/** Numera los elementos de una lista, y escribe la marca de los que la llevan dentro del texto. */
function number(list, warn) {
  const items = [];
  const visit = (b) => {
    if (b.tag === "li") items.push(b);
    else if (!LISTS.has(b.tag)) b.children.forEach(visit);
  };
  list.children.forEach(visit);
  const all = lists.numbers(list.host.props, items.map((b) => b.host.props));
  items.forEach((b, i) => {
    const { marker: m } = b;
    if (!m) return;
    m.number = all[i];
    if (m.inside && b.text == null) {
      if (b.children.length) warn("listStylePosition: inside is only supported on items with nothing but text: the marker is drawn outside");
      m.inside = false;
    }
    if (!m.inside || lists.SYMBOLS.has(m.type)) return;
    const text = lists.label(m.type, m.number);
    const run = (t, ts) => ({ text: t, ts, opacity: 1, wraps: [] });
    b.runs = [run(text, { ...m.ts, ...MARKER_TEXT }), ...(b.runs ?? [run(b.text, b.ts)])];
    b.text = text + b.text;
    b.marker = null;
  });
}

/** Lo que lleva dentro una caja con todo en línea: un texto con sus trozos o, si solo hay una imagen, ella (`sole`: ver settle). */
function line(b, nodes, warn) {
  const ink = nodes.filter((n) => n.type !== "#text" || /\S/.test(n.text) || /^(pre|break)/.test(b.ts.whiteSpace));
  if (ink.length === 1 && isPicture(ink[0])) {
    b.children = box(ink[0], b, warn);
    [b.sole] = b.children;
  } else Object.assign(b, inlineText(nodes, b.ts, warn, b.style));
}

/** Hijos de un bloque: lo que va seguido en línea forma una línea entre los demás bloques. */
function flow(nodes, b, warn) {
  const out = [];
  let row = [];
  const close = () => {
    const ink = row.filter((n) => n.type !== "#text" || /\S/.test(n.text));
    // Un solo texto, o un elemento que solo le cambia la letra, da igual que sea un bloque.
    const [n] = ink;
    if (ink.length === 1 && (n.type === "#text" || (INLINE.has(n.type) && !isInlineBox(n.props.style) && !Object.keys(n.props.style ?? {}).some(isBoxProp) && n.children.every((c) => c.type === "#text")))) out.push(...box(n, b, warn));
    else if (ink.length) {
      const inner = { kind: "element", tag: "#line", host: { props: {} }, style: {}, ts: b.ts, children: [] };
      line(inner, row, warn);
      if (inner.text || inner.sole) out.push(inner);
    }
    row = [];
  };
  for (const n of tables.adopt(nodes, b)) {
    if (isInlineText(n)) row.push(n);
    else {
      close();
      out.push(...box(n, b, warn));
    }
  }
  close();
  return out;
}

// ---------- 2. Yoga ----------

const config = Yoga.Config.create();
config.setPointScaleFactor(0); // sin redondeo a píxel entero, como el layout fraccionario de Chrome

// Cada llamada a Yoga cruza a su WASM, y son muchas por caja y fotograma: lo que ya vale por defecto no se pone, y los huecos
// de una caja que no tiene no se preguntan.
const AROUND = [Edge.Left, Edge.Top, Edge.Right, Edge.Bottom];
const NOTHING = Object.freeze([0, 0, 0, 0]);
/** Padding y borde ya calculados de una caja: [izquierda, arriba, derecha, abajo]. */
const paddingOf = (b) => (b.padded ? AROUND.map((e) => b.node.getComputedPadding(e)) : NOTHING);
const edgesOf = (b) => (b.border ? AROUND.map((e) => b.node.getComputedBorder(e)) : NOTHING);

/**
 * Aplica con `put` una longitud a un nodo. Yoga solo entiende px y %: las que mezclan los dos ("calc(100% - 20px)") se apuntan en
 * `late` y se ponen en px cuando se sabe cuánto mide la caja que lo contiene (ver calculate). `axis`: 0 a lo ancho, 1 a lo alto.
 * `space`: es un margen o un padding, que mientras no se sabe cuentan sin su %; un tamaño es entonces `auto`.
 */
function putLength(b, v, axis, put, late, { px = false, space = false } = {}) {
  if (typeof v === "number") return put(v);
  const l = css.length(v, b.ts);
  if (l instanceof css.Mixed) late.push({ b, l, axis, put, space });
  else if (px && typeof l === "object") late.push({ b, l: { at: (size) => (l.percent * size) / 100 }, axis, put, space }); // aquí no vale un %
  else put(typeof l === "object" ? `${l.percent}%` : l);
}

/** Si los descendientes con position: absolute se colocan respecto a esta caja. */
const HOLDS = ["transform", "rotate", "scale", "translate", "filter", "backdropFilter", "perspective"];
const holds = (s) => s.transformStyle === "preserve-3d" || (s.position != null && s.position !== "static") || HOLDS.some((k) => set(s[k])) || (s.willChange != null && /transform|filter|perspective/.test(s.willChange));

/** La caja en la que está otra; la de una rejilla se calcula aparte, y es `inside` (ver cells.mjs). */
const outOf = (b) => b.parent ?? b.inside;

/** La caja respecto a la que se mide y se coloca otra: su padre o, fuera del flujo, el ancestro que la sujeta. */
function holder(b) {
  let p = b.parent;
  if (isOut(b.style)) while (p && outOf(p) && !holds(p.style)) p = outOf(p);
  else if (p?.tag === "#line") return p.parent;
  return p;
}

/**
 * Hace el árbol de una caja y lo mete en el de la que la lleva dentro. Si está en una rejilla, fuera del flujo y la sujeta otra de más
 * afuera (`from`), va en el de esa, y en su sitio queda una marca.
 */
function hang(c, b, texts, warn, i = b.node.getChildCount()) {
  const by = c.kind === "element" && isOut(c.style) ? holder(c) : b;
  const over = b.tag === "#over";
  let to = b;
  c.from = c.mark = null;
  if (by !== b && by.turns !== b.turns) to = by.grid ? by.grid.over : by;
  if (to !== b) {
    c.from = by;
    if (!over) {
      c.mark = Yoga.Node.create(config);
      texts.nodes.push(c.mark);
      c.mark.setPositionType(PositionType.Absolute);
      b.node.insertChild(c.mark, i);
      b.turns.margins = true;
    }
    i = to.node.getChildCount();
  }
  if (over || to !== b) (to.turns.guests ??= []).push(c);
  to.node.insertChild(yogaTree(c, texts, warn, to.turns), i);
}

/** Coloca lo que lleva dentro una caja que Yoga no sabe colocar del todo: una rejilla, una tabla o un flex que parte en líneas. */
export function settled(b) {
  if (b.grid) b.grid.settle();
  else if (b.style && wrapping.wraps(b.style)) wrapping.settle(b, isOut);
}

/** Desde la caja con la que se calculó otra (`from`) hasta la que la lleva dentro. */
function apart(b) {
  const path = [];
  for (let p = b.parent; p !== b.from; p = outOf(p)) if (p.tag !== "#over") path.push(p);
  settled(b.from);
  return path.reverse().reduce(([x, y], p) => {
    const [px, py] = spotOf(p);
    settled(p);
    return [x + px, y + py];
  }, [0, 0]);
}

/** Qué parte de lo que sobra queda delante de una caja fuera del flujo que no dice dónde va, a lo ancho (0) o a lo alto (1). */
function leaning({ style: s, parent: p }, i) {
  const { style: box } = p.tag === "#over" ? p.inside : p;
  const main = p.tag !== "#over" && i === (isColumn(box) ? 1 : 0);
  if (p.tag !== "#over" && !/flex$/.test(box.display)) return 0;
  const own = p.tag === "#over" && i === 0 ? s.justifySelf : s.alignSelf;
  const how = String(main ? box.justifyContent : own != null && own !== "auto" ? own : p.tag === "#over" && i === 0 ? box.justifyItems : box.alignItems);
  return /center|space-(around|evenly)/.test(how) ? 0.5 : /end$|right$/.test(how) ? 1 : 0;
}

/** Dónde cae una caja dentro de la que la lleva. */
function spotOf(b) {
  const { node: n, from, parent } = b;
  const at = [(b.cell?.[0] ?? 0) + n.getComputedLeft(), (b.cell?.[1] ?? 0) + n.getComputedTop()];
  const over = parent?.tag === "#over";
  if (b.kind !== "element" || (!from && !over)) return [at[0], at[1] + fallen(b)];
  const s = b.style;
  const said = [[s.left, s.right], [s.top, s.bottom]].map((sides) => sides.some((v) => (v ?? "auto") !== "auto"));
  const off = from && (said[0] || said[1]) ? apart(b) : [0, 0];
  return at.map((v, i) => (said[i] ? v - off[i] : resting(b, i)));
}

/** Dónde cae a lo ancho (0) o a lo alto (1), en la caja que la lleva, otra fuera del flujo que no lo dice y se calculó con otro árbol. */
function resting(b, i) {
  const [start, end] = SIDES[i].map((k) => EDGES[k]);
  const size = (n) => (i ? n.getComputedHeight() : n.getComputedWidth());
  const margin = (e) => b.node.getComputedMargin(e);
  const takes = size(b.node) + margin(start) + margin(end);
  if (b.parent.tag !== "#over") return (i ? b.mark.getComputedTop() + fallen(b) : b.mark.getComputedLeft()) + margin(start) - leaning(b, i) * takes;
  // En la rejilla que lo sujeta cuenta también el padding, como en Chrome.
  const by = b.parent.inside.node;
  const inset = (e) => by.getComputedBorder(e) + (b.from ? by.getComputedPadding(e) : 0);
  return inset(start) + margin(start) + leaning(b, i) * (size(by) - inset(start) - inset(end) - takes);
}

/** Si una caja es un bloque dentro de otro: ahí no valen las propiedades flex y los márgenes se funden. La raíz de Remotion es un flex. */
const inBlock = (b) => b.parent != null && !b.parentFlex && b.parent.tag !== "#root" && !isOut(b.style);

const nothing = (v) => v == null || parseFloat(v) === 0;
const clips = (s) => ["overflow", "overflowX", "overflowY"].some((k) => s[k] != null && !/^(visible|clip)\b/.test(s[k]));
/** Lo que margins.collapse necesita saber de una caja. */
function flowOf(b) {
  const { style: s } = b;
  const own = b.margin ?? [0, 0];
  const display = s.display ?? "block";
  const block = b.kind === "element" && b.text == null && !b.sole && !MEDIA.has(b.tag) && !EMPTY.has(b.tag) && !/flex|grid/.test(display) && !b.table && !b.part;
  if (!block) return { block, own, leaf: b.grid != null || b.part };
  // Un contexto de formato propio guarda dentro los márgenes de sus hijos.
  const apart = !inBlock(b) || clips(s) || /^(flow-root|inline-|table)/.test(display);
  const pad = boxSides(s, "padding");
  const border = borderOf(b, () => {});
  const auto = (s.height == null || s.height === "auto" || (/%/.test(s.height) && !hasHeight(b))) && s.aspectRatio == null;
  const closed = [apart || !nothing(pad.Top) || border?.[0].width > 0, apart || !nothing(pad.Bottom) || border?.[2].width > 0 || !auto];
  const flow = b.children.filter((c) => c.kind !== "audio");
  for (const c of flow) c.out = c.kind === "element" && isOut(c.style);
  const empty = !closed[0] && (!closed[1] || (nothing(s.height) && !(!nothing(pad.Bottom) || border?.[2].width > 0))) && nothing(s.minHeight) && b.marker == null;
  return { block, flow, closed, empty, own, drop: b.fold?.grown || (!apart && !auto) };
}

/**
 * Si el alto de una caja vale para los % de sus hijos; si no (null), cuentan como `auto`. Cuando sale del reparto de un flex que antes ha
 * mirado lo que lleva dentro, devuelve la caja que mide eso: ver tall. Lo de una celda de una rejilla no se sabe hasta colocarla: antes
 * vale, y es Yoga quien cuenta un % como `auto` mientras le falta el alto.
 */
function heightBy(b) {
  const { style: s, parent, parentFlex, area } = b;
  const said = s.height != null && s.height !== "auto" && !isHug(s.height);
  if (area && !isOut(s)) return !area.known || s.aspectRatio != null || (said ? !/%/.test(s.height) || area.size[1] != null : area.tall) || null;
  // Sin padre: la raíz (sin alto al medir un elemento suelto), o una caja en línea, que solo lo sabe si lo dice.
  if (!parent) return (b.tag === "#root" ? s.height != null : b.tag.startsWith("#")) || (said && !/%/.test(s.height)) || null;
  if (s.aspectRatio != null && s.aspectRatio !== "auto") return true;
  if (isOut(s)) return said || (s.top != null && s.bottom != null) || null;
  if (parentFlex && isColumn(parent.style)) {
    // Lo que mide en una columna con alto, después de repartir el sitio, vale para los % de los suyos.
    const up = heightBy(parent);
    if (fromZero(b)) return up;
    if (up != null) return said ? (/%/.test(s.height) ? up : true) : b;
  }
  if (said) return !/%/.test(s.height) || heightBy(holder(b));
  if (!parentFlex || isColumn(parent.style) || !/^(stretch|normal)$/.test(s.alignSelf ?? parent.style.alignItems ?? "stretch")) return null;
  return heightBy(parent) ?? (/^wrap/.test(parent.style.flexWrap) ? true : b);
}
const hasHeight = (b) => heightBy(b) != null;
/** Apunta que dentro de unas cajas (las de heightBy) hay altos en %: para repartir cuentan como `auto`, y luego salen de lo que midan. */
const tall = (b) => {
  for (; b?.kind; b = b.parent && heightBy(b.parent)) b.tall = true;
};

/** Lo que una columna flex no estira a lo ancho. */
const loose = ({ style: s, parent, parentFlex, tag }) => parentFlex && isColumn(parent.style) && !isOut(s) && (s.width ?? "auto") === "auto" && !MEDIA.has(tag) && tag !== "svg"
  && !/^(stretch|normal|auto)$/.test((s.alignSelf === "auto" ? null : s.alignSelf) ?? parent.style.alignItems ?? "stretch");

/**
 * Apunta las cajas tan anchas como su contenido (`fit`) que tienen dentro un ancho en %: para medirlas cuenta como `auto`, y luego sale
 * de ellas. Yoga lo saca de todo el sitio que tenían.
 */
function loosen(b) {
  const auto = (v) => v == null || v === "auto" || isHug(v);
  for (let p = b.parent; p != null && p.tag !== "#root" && auto(p.style.width); p = p.parent) {
    const { style: s, parent } = p;
    const out = isOut(s);
    if (out) p.fit = s.left == null || s.right == null;
    else if (p.parentFlex && isColumn(parent.style)) p.fit = loose(p);
    else if (p.parentFlex) p.fit = flexOf(s).basis === "auto";
    if (out) return;
  }
}

/** Con `flex: 1` una caja parte de 0 %: en una columna sin alto cuenta como el contenido, diga lo que diga `height`. */
const fromZero = ({ style: s }) => s.flex != null && s.flexBasis == null && flexOf(s).basis === 0;

/**
 * Una fila sin alto mide lo que la caja más alta, contando como `auto` los altos en % de dentro; esos % salen luego de lo que miden
 * las que estira, y si no caben se salen. Yoga las haría crecer: aquí se les pone el alto antes de que lo miren.
 */
function stretchRow(b, texts, late) {
  const items = inFlow(b);
  const known = new Map();
  late.push({ b, check() {
    const outer = (c) => (c.kind === "text" ? 0 : c.node.getComputedMargin(Edge.Top) + c.node.getComputedMargin(Edge.Bottom));
    const edges = insetOf(b, 1);
    const [min, max] = [sizeAt(b.style.minHeight, b.ts) ?? 0, sizeAt(b.style.maxHeight, b.ts) ?? Infinity];
    const high = Math.max(Math.min(Math.max(0, ...items.map((c) => contentHeight(c, texts) + outer(c))), max - edges), min - edges);
    let moved = false;
    for (const c of items) {
      if (!c.tall) continue;
      const v = Math.max(0, high - outer(c));
      if (Math.abs(v - (known.get(c) ?? -1)) < 0.01) continue;
      known.set(c, v);
      c.node.setHeight(v);
      moved = true;
    }
    return moved;
  } });
}

/** calculateLayout, y otra vez hasta que lo que depende de otras cajas (`late`) deje de moverse. */
function calculate(node, late, width, height) {
  // Sin márgenes que fundir ni cajas que los busquen no hace falta mirar.
  const fold = () => [node.box, ...(late.guests ?? [])].forEach((b) => margins.collapse(b, flowOf));
  if (late.margins) fold();
  node.calculateLayout(width, height, Direction.LTR);
  for (let turn = 0; late.length && turn < 10; turn++) {
    let moved = false;
    for (const e of late) {
      if (e.check) {
        moved = e.check() || moved;
        continue;
      }
      if (e.b.area) {
        // En una rejilla, la caja que lo contiene es su celda; mientras no se sabe cuánto mide, es como `auto`.
        const size = e.b.area.size[e.axis];
        if (e.size === size) continue;
        e.size = size;
        e.put(size == null && !e.space ? undefined : e.l.at(size ?? 0));
        moved = true;
        continue;
      }
      const parent = holder(e.b);
      const p = parent?.node;
      // Lo que está fuera del flujo se calcula al final: para él, el alto siempre se sabe.
      if (e.axis && !isOut(e.b.style) && !(parent && hasHeight(parent))) continue;
      const side = e.axis ? [Edge.Top, Edge.Bottom] : [Edge.Left, Edge.Right];
      // Fuera del flujo cuenta también el padding.
      const inner = (n) => side.reduce((v, k) => v - n.getComputedBorder(k) - (isOut(e.b.style) ? 0 : n.getComputedPadding(k)), e.axis ? n.getComputedHeight() : n.getComputedWidth());
      const size = p ? inner(p) : width ?? 0;
      if (e.size != null && Math.abs(size - e.size) < 0.01) continue;
      e.size = size;
      e.put(e.l.at(size));
      moved = true;
    }
    if (!moved) return;
    if (late.margins) fold();
    node.calculateLayout(width, height, Direction.LTR);
  }
}

const FLEX_DIR = { row: FlexDirection.Row, column: FlexDirection.Column, "row-reverse": FlexDirection.RowReverse, "column-reverse": FlexDirection.ColumnReverse };
const JUSTIFY = { "flex-start": Justify.FlexStart, start: Justify.FlexStart, center: Justify.Center, "flex-end": Justify.FlexEnd, end: Justify.FlexEnd, left: Justify.FlexStart, right: Justify.FlexEnd, "space-between": Justify.SpaceBetween, "space-around": Justify.SpaceAround, "space-evenly": Justify.SpaceEvenly };
const ALIGN = { auto: Align.Auto, "flex-start": Align.FlexStart, start: Align.FlexStart, center: Align.Center, "flex-end": Align.FlexEnd, end: Align.FlexEnd, stretch: Align.Stretch, baseline: Align.Baseline, "space-between": Align.SpaceBetween, "space-around": Align.SpaceAround, "space-evenly": Align.SpaceEvenly };
const WRAP = { nowrap: Wrap.NoWrap, wrap: Wrap.Wrap, "wrap-reverse": Wrap.WrapReverse };
const EDGES = { Top: Edge.Top, Right: Edge.Right, Bottom: Edge.Bottom, Left: Edge.Left };

/** margin/padding: atajo de 1-4 valores y longhands (los lógicos ya son de un lado: ver normalize). */
function boxSides(style, prop) {
  const sides = {};
  const all = style[prop];
  if (all != null) {
    const [Top, Right, Bottom, Left] = typeof all === "number" ? [all, all, all, all] : css.four(all);
    Object.assign(sides, { Top, Right, Bottom, Left });
  }
  for (const [s, name] of SIDE_NAMES[prop]) if (style[name] != null) sides[s] = style[name];
  return sides;
}
const SIDE_NAMES = Object.fromEntries(["margin", "padding"].map((prop) => [prop, ["Top", "Right", "Bottom", "Left"].map((s) => [s, prop + s])]));

/** Lados del borde de una caja (ver bordersOf); se leen una vez. */
function borderOf(b, warn) {
  if (b.border === undefined) b.border = Object.keys(b.style).some((k) => k.startsWith("border")) ? look.bordersOf(b.style, b.ts, warn) : null;
  return b.border;
}
const borderWidths = (b, warn) => Object.fromEntries(Object.keys(EDGES).map((side, i) => [side, borderOf(b, warn)?.[i].width ?? 0]));

/** Eje principal de la caja flex que contiene a otra. */
const along = (b) => (/^column/.test(b.parent?.style.flexDirection) ? 1 : 0);

/** Lo que baja una caja absoluta sin top ni bottom: se queda donde estaría en el flujo, y Yoga la deja arriba del todo. */
function fallen(b) {
  if (!b.fold?.before || !isOut(b.style) || (b.style.top ?? "auto") !== "auto" || (b.style.bottom ?? "auto") !== "auto") return 0;
  const { prev, gap } = b.fold.before;
  if (!prev) return gap;
  const n = b.parent.node;
  // Lo que `position: relative` mueve a la de antes no mueve a las que la siguen.
  const { style: s, ts } = prev;
  const moved = s?.position === "relative" ? (sizeAt(s.top, ts, n.getComputedHeight()) ?? -(sizeAt(s.bottom, ts, n.getComputedHeight()) ?? 0)) : 0;
  return prev.node.getComputedTop() - moved + prev.node.getComputedHeight() + gap - n.getComputedPadding(Edge.Top) - n.getComputedBorder(Edge.Top);
}

/** Mira después de calcular si a una caja en bloque le ha pasado algo que cambia cómo se calcula (como mucho una vez). */
function watch(b, late) {
  const { style: s, node } = b;
  const fold = margins.foldOf(b);
  fold.watched = true;
  let flat = false;
  late.push({ b, check() {
    let changed = false;
    const last = fold.last?.node;
    if (!last) return false;
    const [top, bottom] = [Edge.Top, Edge.Bottom].map((e) => node.getComputedPadding(e) + node.getComputedBorder(e));
    const height = node.getComputedHeight();
    // Con márgenes negativos puede quedarse sin alto: ver setOverflow en applyStyle.
    if (!flat && height - top - bottom < 0.01) changed = flat = (node.setOverflow(Overflow.Scroll), true);
    // Si min-height la hace más alta que lo que lleva dentro, el último margen no sale.
    if (!fold.grown && !nothing(s.minHeight) && height - bottom - last.getComputedTop() - last.getComputedHeight() - last.getComputedMargin(Edge.Bottom) > 0.01) changed = fold.grown = true;
    return changed;
  } });
}

/** Una medida de estilo en px; `room`: de qué se calcula un %. null si no la dice (auto, o un % de algo que no se sabe). */
function sizeAt(v, ts, room = null) {
  if (v == null || typeof v === "number") return v;
  try {
    const l = /auto|none|content/.test(v) ? null : css.length(v, ts);
    if (l == null || typeof l === "number") return l;
    return room == null ? null : l instanceof css.Mixed ? l.at(room) : (l.percent * room) / 100;
  } catch {
    return null; // ya se avisa al aplicarlo
  }
}
const marginsOf = (b, i) => {
  const m = b.kind === "text" ? {} : boxSides(b.style, "margin");
  return (sizeAt(m[SIDES[i][0]], b.ts) ?? 0) + (sizeAt(m[SIDES[i][1]], b.ts) ?? 0);
};
const SIDES = [["Left", "Right"], ["Top", "Bottom"]];
const insetOf = ({ node }, i) => {
  // Cada lectura cruza a WebAssembly, y casi ninguna caja tiene los dos.
  const { padded = true, border = true } = node.box ?? {};
  return SIDES[i].reduce((v, k) => v + (padded ? node.getComputedPadding(EDGES[k]) : 0) + (border ? node.getComputedBorder(EDGES[k]) : 0), 0);
};
const inFlow = (b) => b.children.filter((c) => c.kind !== "audio" && !isOut(c.style));
const isColumn = (s) => /^column/.test(s.flexDirection);

/**
 * Ancho de una caja (con padding y borde) según lo que lleva dentro: con `max`, sin partir ninguna línea; sin él, partiéndolas todas.
 * `loose`: un texto que ya cabe entero cuenta entero; así solo se miden sus palabras si hace falta. Después de calcular.
 */
function contentWidth(b, texts, max, loose = false, own = true) {
  if (b.kind === "text") return textWidth(b, texts, max, loose);
  const { style: s, ts } = b;
  if (b.elastic && !max) return sizeAt(s.minWidth, ts) ?? 0;
  const edges = insetOf(b, 0);
  let w = own ? sizeAt(s.width, ts) : null;
  if (w != null) w = Math.max(w, edges, b.table ? edges + b.grid.across(false) : 0);
  else if (MEDIA.has(b.tag)) w = !/%/.test(s.width) ? b.node.getComputedWidth() : b.elastic ? naturalWidth(b, texts) : 0;
  else if (b.grid) w = edges + b.grid.across(max);
  else if (b.text != null) w = edges + textWidth(b, texts, max, loose);
  else {
    const flow = inFlow(b);
    const all = flow.map((c) => contentWidth(c, texts, max, loose) + marginsOf(c, 0));
    const line = /flex$/.test(s.display) && !isColumn(s) && (max || !/^wrap/.test(s.flexWrap));
    w = edges + (line ? all.reduce((x, y) => x + y, (sizeAt(s.columnGap ?? s.gap, ts) ?? 0) * Math.max(0, all.length - 1)) : Math.max(0, ...all));
  }
  return Math.max(Math.min(w, sizeAt(s.maxWidth, ts) ?? Infinity), sizeAt(s.minWidth, ts) ?? 0);
}

/** Lo que mide de largo un texto entero, o su palabra más larga. */
function textWidth(b, texts, max, loose) {
  let all = measureText(b, texts, null).width;
  for (const { box } of b.runs ?? []) if (max && box?.elastic) all = Math.max(all, contentWidth(box, texts, true));
  if (max || nowrap(b.ts) || (loose && all <= b.node.getComputedWidth() - insetOf(b, 0) + 0.01)) return all;
  const boxes = (b.runs ?? []).filter((r) => r.box).map((r) => contentWidth(r.box, texts, false) + marginsOf(r.box, 0));
  // Un poco más, en 1/64 px como Chrome: que al redondear no se parta la palabra.
  return Math.min(all, (Math.ceil(Math.max(measureText(b, texts, 1).width, ...boxes) * 64) + 1) / 64);
}

/** Alto de una caja según lo que lleva dentro, con los anchos ya calculados. */
function contentHeight(b, texts, own = true) {
  const { style: s, ts, node } = b;
  const edges = b.kind === "text" ? 0 : insetOf(b, 1);
  const px = own && b.kind !== "text" && !(b.parentFlex && s.flex != null && along(b) && fromZero(b) && heightBy(b.parent) !== true) ? sizeAt(s.height, ts) : null;
  let h;
  if (px != null && !b.table) h = Math.max(px, edges);
  else if (MEDIA.has(b.tag)) h = b.high ? edges + Math.max(0, b.high()) : node.getComputedHeight();
  else if (b.grid) h = Math.max(px ?? 0, edges + b.grid.size(Math.max(0, node.getComputedWidth() - insetOf(b, 0)), b.table && !own ? 0 : null).height);
  else if (b.text != null) h = edges + measureText(b, texts, nowrap(ts) ? null : node.getComputedWidth() - (b.kind === "text" ? 0 : insetOf(b, 0))).height;
  else {
    const all = inFlow(b).map((c) => contentHeight(c, texts) + c.node.getComputedMargin(Edge.Top) + c.node.getComputedMargin(Edge.Bottom));
    const flex = /flex$/.test(s.display);
    if (flex && !isColumn(s) && /^wrap/.test(s.flexWrap)) return node.getComputedHeight();
    h = edges + (flex && !isColumn(s) ? Math.max(0, ...all) : all.reduce((x, y) => x + y, flex ? (sizeAt(s.rowGap ?? s.gap, ts) ?? 0) * Math.max(0, all.length - 1) : 0));
  }
  return b.kind === "text" ? h : Math.max(Math.min(h, sizeAt(s.maxHeight, ts) ?? Infinity), sizeAt(s.minHeight, ts) ?? 0);
}

/**
 * Una caja absoluta sin ancho mide lo que su contenido, pero no más que el sitio que queda desde su `left` (o `right`) hasta el otro
 * lado de la que la sujeta; Yoga le deja todo el ancho. Con `left: 50%`, por ejemplo, el texto se parte a la mitad.
 */
function keepInside(b, texts, late) {
  const { style: s, ts, node } = b;
  const auto = (v) => v == null || v === "auto";
  b.kept = false;
  if (!isOut(s) || !auto(s.width) || (!auto(s.left) && !auto(s.right)) || MEDIA.has(b.tag)) return;
  // En su sitio del flujo, solo si está pegada a la izquierda.
  const centred = b.parentFlex && !/^(flex-start|start|left|stretch|normal)$/.test(isColumn(b.parent.style) ? (s.alignSelf ?? b.parent.style.alignItems ?? "stretch") : (b.parent.style.justifyContent ?? "start"));
  if (auto(s.left) && auto(s.right) && (centred || (b.parent.tag === "#over" && leaning(b, 0)))) return;
  let [room, full] = [null, null];
  b.kept = true;
  late.push({ b, check() {
    const by = holder(b).node;
    const width = by.getComputedWidth() - by.getComputedBorder(Edge.Left) - by.getComputedBorder(Edge.Right);
    let start = sizeAt(auto(s.left) ? s.right : s.left, ts, width);
    if (start == null) {
      const over = b.parent.tag === "#over";
      start = (b.from || over ? resting(b, 0) : node.getComputedLeft()) - node.getComputedMargin(Edge.Left) - by.getComputedBorder(Edge.Left);
      if (b.from) start += apart(b)[0];
      else if (!over) for (let p = b.parent; p.node !== by; p = p.parent) start += p.node.getComputedLeft();
    }
    const left = width - start - marginsOf(b, 0);
    const most = sizeAt(s.maxWidth, ts, width) ?? Infinity;
    if (room != null && Math.abs(left - room) < 0.01) return false;
    if (room == null && !b.fit) {
      // Ya cabe; y si llena el sitio justo, puede que alguna palabra no.
      const now = node.getComputedWidth();
      if (now < Math.min(most, left) - 0.01 || (most > left && now < left + 0.01 && contentWidth(b, texts, false, false, false) < now + 0.01)) return false;
    }
    // Como ancho, y no como máximo: con un máximo, Yoga deja el alto que tenía sin él.
    full ??= b.fit ? contentWidth(b, texts, true, false, false) : node.getComputedWidth();
    room = left;
    node.setWidth(Math.min(most, Math.max(Math.min(full, room), contentWidth(b, texts, false, false, false))));
    return true;
  } });
}

/** Con los dos lados puestos, los márgenes automáticos de lo que está fuera del flujo se reparten lo que le sobra a la caja que lo sujeta. */
function centre(b, late) {
  const { style: s, ts, node } = b;
  if (!isOut(s) || s.margin == null && s.marginLeft == null && s.marginRight == null && s.marginTop == null && s.marginBottom == null) return;
  const m = boxSides(s, "margin");
  SIDES.forEach(([from, to], i) => {
    const auto = [m[from] === "auto", m[to] === "auto"];
    const sides = [s[from.toLowerCase()], s[to.toLowerCase()]];
    if ((!auto[0] && !auto[1]) || sides.some((v) => v == null || v === "auto") || (s[i ? "height" : "width"] ?? "auto") === "auto") return;
    let known = null;
    late.push({ b, check() {
      if (b.from || !b.parent || b.parent.tag === "#over") return false;
      const by = holder(b).node;
      const size = (n) => (i ? n.getComputedHeight() : n.getComputedWidth());
      const room = size(by) - by.getComputedBorder(EDGES[from]) - by.getComputedBorder(EDGES[to]);
      const rest = room - size(node) - sides.reduce((v, side) => v + (sizeAt(side, ts, room) ?? 0), 0) - (auto[0] ? 0 : (sizeAt(m[from], ts) ?? 0)) - (auto[1] ? 0 : (sizeAt(m[to], ts) ?? 0));
      // Si no cabe, a lo ancho se queda a la izquierda.
      const v = auto[0] && auto[1] ? (i || rest > 0 ? rest / 2 : 0) : rest;
      if (Math.abs(v - (known ?? 0)) < 0.01) return false;
      known = v;
      if (auto[0]) node.setMargin(EDGES[from], v);
      if (auto[1]) node.setMargin(EDGES[to], auto[0] ? rest - v : v);
      return true;
    } });
  });
}

const isHug = (v) => typeof v === "string" && /^(-webkit-)?(fit|max|min)-content$/.test(v);

const isContent = (basis) => basis === "content" || isHug(basis);

const same = (k, now, v) => (k.startsWith("min") ? now >= v - 0.01 : k.startsWith("max") ? now <= v + 0.01 : Math.abs(v - now) < 0.01);

/** Más de lo que puede medir la palabra más larga de un texto, sin medirla. */
const longest = (b) => (b.runs?.some((r) => r.box) ? Infinity : Math.max(...b.text.split(/\s+/).map((w) => w.length)) * Math.max(...(b.runs ?? [b]).map(({ ts }) => ts.fontSize * 1.3 + (ts.letterSpacing || 0))));

/** Medidas que se piden por lo que lleva dentro la caja (min-content, max-content, fit-content): se ponen después de calcular. */
function hug(b, texts, late, fit = false) {
  const { style: s, node } = b;
  if (fit) {
    if (b.kept || isHug(s.width) || (b.parentFlex && !isOut(s) && !along(b))) return; // ya lo miran keepInside, este mismo o keepContent
    // Yoga no deja que lo que no se estira pase del ancho de su columna: solo hay que mirarlo si lo llena.
    if (!b.fit) return late.push({ b, check() {
      const room = b.parent.node.getComputedWidth() - insetOf(b.parent, 0) - marginsOf(b, 0);
      if (b.fit || node.getComputedWidth() < room - 0.01 || (b.text != null && longest(b) < room - insetOf(b, 0))) return false;
      const least = contentWidth(b, texts, false, false, false);
      if (least <= node.getComputedWidth() + 0.01) return false;
      node.setWidth(least);
      return true;
    } });
  } else if (!(isHug(s.width) || isHug(s.minWidth) || isHug(s.maxWidth) || isHug(s.minHeight) || isHug(s.maxHeight))) return;
  // El ancho de un elemento de una rejilla ya lo pone ella.
  const asked = fit ? [["width", 0]] : [["width", 0], ["minWidth", 0], ["maxWidth", 0], ["minHeight", 1], ["maxHeight", 1]].filter(([k]) => isHug(s[k]) && !(b.area && k === "width"));
  const known = [null, null];
  late.push({ b, check() {
    let moved = false;
    for (const [k, i] of asked) {
      const now = i ? node.getComputedHeight() : node.getComputedWidth();
      let v;
      if (i) v = contentHeight(b, texts, false);
      else {
        const by = holder(b)?.node;
        const [min, max] = [false, true].map((max) => contentWidth(b, texts, max, false, false));
        const room = () => (by ? by.getComputedWidth() - (isOut(s) ? by.getComputedBorder(Edge.Left) + by.getComputedBorder(Edge.Right) : insetOf({ node: by }, 0)) - marginsOf(b, 0) : Infinity);
        v = /min-c/.test(s[k]) ? min : /max-c/.test(s[k]) ? max : Math.min(max, Math.max(min, room()));
      }
      // Como medida y no como mínimo o máximo, que Yoga aplica tarde: el alto sería el de antes. Con `fit`, aunque ya mida eso: de ahí salen los %.
      if (known[i] != null ? Math.abs(v - known[i]) < 0.01 : !fit && same(k, now, v)) continue;
      known[i] = v;
      if (i) node.setHeight(v);
      else node.setWidth(v);
      moved = true;
    }
    return moved;
  } });
}

/** Cómo crece y encoge una caja dentro de un flex: { grow, shrink, basis }. */
function flexOf(s) {
  let [grow, shrink, basis] = [0, 1, "auto"];
  if (s.flex === "none") shrink = 0;
  else if (s.flex != null) {
    const parts = css.splitTop(String(s.flex), " ");
    const isNumber = (v) => !Number.isNaN(Number(v));
    const numbers = parts.filter(isNumber).map(Number);
    [grow = 1, shrink = 1] = numbers;
    basis = parts.find((v) => !isNumber(v)) ?? numbers[2] ?? 0;
  }
  return { grow: Number(s.flexGrow ?? grow), shrink: Number(s.flexShrink ?? shrink), basis: s.flexBasis ?? basis };
}

/**
 * En CSS lo que va en un flex no encoge por debajo de su contenido (min-width: auto) salvo que recorte lo que se sale; en Yoga, sí.
 * Se mira después de calcular: si a alguno le ha pasado, el reparto se hace aquí (ver flex.mjs) y Yoga recibe lo que mide cada uno.
 */
function keepContent(b, texts, late) {
  const i = isColumn(b.style) ? 1 : 0;
  const [size, min, max] = [["width", "minWidth", "maxWidth"], ["height", "minHeight", "maxHeight"]][i];
  const auto = (v) => v == null || v === "auto";
  const items = inFlow(b);
  // Una columna con el alto de su contenido no aprieta a nadie.
  if (!items.length || (i && b.style.maxHeight == null && !hasHeight(b))) return;
  const free = (c) => auto(c.style[min]) && !clips(c.style) && c.tag !== "svg";
  // El alto de lo que no dice el suyo ya es el de su contenido.
  if (i) for (const c of items) if (free(c) && auto(c.style.height) && auto(c.style.flexBasis) && c.style.flex == null && c.style.maxHeight == null) c.node.setFlexShrink(0);
  const single = !/^wrap/.test(b.style.flexWrap);
  const content = (c, loose) => (i ? contentHeight(c, texts, false) : contentWidth(c, texts, false, loose, false));
  const natural = (c) => {
    if (c.tag === "iframe") return naturalFrame(i);
    const n = c.tag === "canvas" ? canvasSize(c.host) : texts.sizeOf(c.host.props.src);
    if (!n?.ratio) return 0;
    const cross = i ? "width" : "height";
    const stretched = single && auto(c.style[cross]) && (i || hasHeight(b)) && /^(stretch|normal|auto)$/.test(c.style.alignSelf ?? b.style.alignItems ?? "stretch");
    const other = stretched ? (i ? c.node.getComputedWidth() : c.node.getComputedHeight()) : sizeAt(c.style[cross], c.ts);
    return other != null ? other * (i ? 1 / n.ratio : n.ratio) : ((i ? n.h : n.w) ?? 0);
  };
  const now = (c) => (i ? c.node.getComputedHeight() : c.node.getComputedWidth());
  const isMedia = (c) => MEDIA.has(c.tag) && c.tag !== "svg";
  // Los que hay que medir aquí por lo que llevan dentro: Yoga contaría los % de otra manera, y no sabe de min-content.
  const inner = (c) => c.kind !== "text" && ((i ? c.tall : c.fit) || (!i && flexOf(c.style).basis === "min-content"));
  /** Tamaño del que parte una caja antes de repartir. */
  const start = (c, room) => {
    const { basis } = flexOf(c.style);
    const said = isContent(basis) ? null : (sizeAt(basis, c.ts, room) ?? sizeAt(c.style[size], c.ts, room));
    if (said != null) return said;
    if (isMedia(c) || c.tag === "svg") return now(c);
    return i ? contentHeight(c, texts, false) : contentWidth(c, texts, basis !== "min-content", false, false);
  };
  // Ni deja que un texto parta de más que el contenedor, y así no se sale con `flexShrink: 0` ni encoge lo que le toca.
  const crowded = (room) => !i && single && items.some((c) => !isMedia(c) && c.tag !== "svg" && sizeAt(c.style.width, c.ts, room) == null && flexOf(c.style).basis === "auto" && now(c) > 0)
    && items.reduce((v, c) => v + now(c) + marginsOf(c, 0), 0) > room - 0.01 && items.some((c) => start(c, room) > room + 0.01);
  // Al encoger, Yoga cuenta también el padding de cada uno.
  const padded = () => single && items.length > 1 && items.some((c) => c.kind !== "text" && insetOf(c, i) > 0) && items.some((c) => c.kind !== "text" && flexOf(c.style).shrink > 0 && now(c) < (sizeAt(c.style[size], c.ts) ?? 0) - 0.01);
  let [shared, given, was] = [false, null, []];
  // Lo que se repartió para otro sitio (en una rejilla o en una línea, una caja se calcula varias veces) no vale para el siguiente.
  const reset = () => {
    for (const [n, basis, grow, shrink] of was) {
      n.setFlexBasis(basis.unit === Unit.Percent ? `${basis.value}%` : basis.unit === Unit.Point ? basis.value : "auto");
      n.setFlexGrow(grow);
      n.setFlexShrink(shrink);
    }
    if (shared && !single) for (const c of items) if (c.kind !== "text" && free(c)) i ? c.node.setMinHeight(undefined) : c.node.setMinWidth(undefined);
    [shared, given, was] = [false, null, []];
  };
  const pin = ({ node: n }, v) => {
    if (!given) was.push([n, n.getFlexBasis(), n.getFlexGrow(), n.getFlexShrink()]);
    n.setFlexBasis(v);
    n.setFlexGrow(0);
    n.setFlexShrink(0);
  };
  late.push({ b, reset, check() {
    const room = (i ? b.node.getComputedHeight() : b.node.getComputedWidth()) - insetOf(b, i);
    const at = (c, k) => sizeAt(c.style[k], c.ts, room);
    /** Mínimo de una caja; con `loose`, basta con que no pase de lo que mide si ya le vale. */
    const least = (c, loose) => (free(c) ? Math.min(at(c, size) ?? Infinity, at(c, max) ?? Infinity, isMedia(c) ? natural(c) : content(c, loose)) : (at(c, min) ?? 0));
    if (!shared) {
      const short = items.filter((c) => (free(c) ? now(c) < Math.min(at(c, size) ?? Infinity, at(c, max) ?? Infinity) - 0.01 && least(c, true) > now(c) + 0.01 : single && at(c, min) > 0 && flexOf(c.style).grow > 0));
      if (!short.length && !items.some(inner) && !padded() && !crowded(room)) return false;
      if (!single) {
        for (const c of items) if (inner(c)) {
          const { node: n } = c;
          was.push([n, n.getFlexBasis(), n.getFlexGrow(), n.getFlexShrink()]);
          n.setFlexBasis(start(c, room));
        }
        for (const c of short) i ? c.node.setMinHeight(least(c)) : c.node.setMinWidth(least(c));
        return (shared = true);
      }
    } else if (!single) return false;
    const gaps = (sizeAt((i ? b.style.rowGap : b.style.columnGap) ?? b.style.gap, b.ts, room) ?? 0) * (items.length - 1);
    const outer = items.reduce((v, c) => {
      const m = c.kind === "text" ? {} : boxSides(c.style, "margin");
      return SIDES[i].reduce((w, k) => w + (m[k] == null || m[k] === "auto" ? 0 : c.node.getComputedMargin(EDGES[k])), v);
    }, gaps);
    shared = true;
    const lines = items.map((c) => {
      const { grow, shrink } = flexOf(c.style);
      const frame = c.kind === "text" ? 0 : insetOf(c, i);
      return { base: Math.max(start(c, room), frame), min: Math.max(least(c), frame), max: at(c, max) ?? Infinity, grow, shrink, frame };
    });
    const sizes = share(lines, room - outer);
    if (sizes.every((v, k) => Math.abs(v - (given?.[k] ?? now(items[k]))) < 0.01)) return false;
    items.forEach((c, k) => pin(c, sizes[k]));
    given = sizes;
    return true;
  } });
}

/** En CSS un mínimo gana a un máximo y al propio tamaño; en Yoga, no siempre. Lo que hay que corregir, si está todo en px. */
function bounds(s) {
  if (s.minWidth == null && s.minHeight == null) return null;
  const out = {};
  for (const k of ["Width", "Height"]) {
    const [min, max, own] = [s[`min${k}`], s[`max${k}`], s[k.toLowerCase()]].map((v) => (typeof v === "number" ? v : typeof v === "string" && /^[\d.]+px$/.test(v) ? parseFloat(v) : null));
    if (min == null) continue;
    if (max != null && max < min) out[`max${k}`] = min;
    if (own != null && own < min) out[k.toLowerCase()] = min;
  }
  return out;
}

const SIZES = [["width", "setWidth", 0], ["height", "setHeight", 1], ["minWidth", "setMinWidth", 0], ["minHeight", "setMinHeight", 1], ["maxWidth", "setMaxWidth", 0], ["maxHeight", "setMaxHeight", 1]];

function applyStyle(node, b, warn, late) {
  const s = b.style;
  const set = (what, fn) => {
    try {
      fn();
    } catch (e) {
      warn(`${what}: ${e.message}`);
    }
  };
  const flex = s.display === "flex" || s.display === "inline-flex";
  // Un bloque se comporta como una columna flex cuyos hijos no encogen; las propiedades flex solo valen con display: flex.
  if (flex) node.setFlexDirection(FLEX_DIR[s.flexDirection ?? "row"]);
  if (b.parentFlex) node.setFlexShrink(1);
  const pick = (what, values, fallback) => {
    const v = String(s[what] ?? "normal").replace(/^(un)?safe /, "");
    if (!(v in values) && v !== "normal") warn(`${what} ${v} is not supported yet`);
    return values[v] ?? fallback;
  };
  if (flex) node.setAlignItems(pick("alignItems", ALIGN, Align.Stretch));
  if (flex && s.justifyContent) node.setJustifyContent(pick("justifyContent", JUSTIFY, Justify.FlexStart));
  const block = inBlock(b);
  // Yoga da por vacío lo que va dentro de una caja sin alto; con scroll no mira el de fuera, que en un bloque no cuenta.
  if (b.text == null && (!flex ? (s.height ?? "auto") !== "auto" || b.parentFlex : isColumn(s) && parseFloat(s.height) < 1)) node.setOverflow(Overflow.Scroll);
  // Una rejilla alinea lo suyo (y avisa de lo que no sabe: ver parse en grid.mjs).
  if (s.alignSelf && !b.area && (b.parentFlex || (!block && !isOut(s)))) node.setAlignSelf(pick("alignSelf", ALIGN, Align.Auto));
  if (flex) pick("alignContent", ALIGN);
  if (flex) node.setAlignContent(wrapping.packing(s.alignContent));
  if (s.flexWrap) node.setFlexWrap(pick("flexWrap", WRAP, Wrap.NoWrap));
  if (isOut(s)) {
    node.setPositionType(PositionType.Absolute);
    if (!b.parentFlex && s.top == null && s.bottom == null) late.margins = true; // hay que saber dónde caería
  }
  else if (b.parent != null && !holds(s)) node.setPositionType(PositionType.Static);
  // Sin `position` no cuentan, y una caja sticky, sin nada que se desplace, no se mueve de su sitio.
  if (s.position != null && !/^(static|sticky)$/.test(s.position)) for (const side of ["top", "right", "bottom", "left"]) {
    if (s[side] != null) set(side, () => putLength(b, s[side], side === "top" || side === "bottom" ? 1 : 0, (v) => node.setPosition(EDGES[side[0].toUpperCase() + side.slice(1)], v), late));
  }
  const bound = bounds(s);
  const free = b.parentFlex && !isOut(s) && along(b) === 1 && fromZero(b) && !hasHeight(b.parent);
  // Y con `flex-basis: content` se parte de lo que lleva dentro, diga lo que diga su tamaño.
  const content = b.parentFlex && !isOut(s) && isContent(flexOf(s).basis) ? ["width", "height"][along(b)] : null;
  for (const [prop, fn, axis] of SIZES) {
    const v = bound?.[prop] ?? s[prop];
    if ((free && prop === "height") || prop === content) continue;
    if (v == null || (v === "none" || v === "auto") && prop.startsWith("m")) continue;
    if (isHug(v)) {
      // Tan ancha como lo que lleva dentro: en una columna, sin estirarse; y en una fila, un alto así tampoco se estira. Ver hug.
      const across = b.parentFlex && !along(b);
      if (prop === "width" ? s.alignSelf == null && !across : prop === "height" && across && /^(stretch|normal|auto)$/.test(s.alignSelf ?? b.parent.style.alignItems ?? "stretch")) node.setAlignSelf(Align.FlexStart);
      continue;
    }
    const part = typeof v === "string" && v.includes("%") && b.parent != null;
    const by = part && axis ? heightBy(holder(b)) : true;
    tall(by);
    if (part && !axis && !isOut(s)) loosen(b);
    // Un % de un alto que no se sabe no dice nada: como `auto`, y como 0 o ninguno en los mínimos y máximos.
    const loose = by == null;
    if (loose && !isOut(s)) {
      // Pero al no ser `auto`, un flex no la estira.
      if (prop === "height" && b.parentFlex && !along(b) && /^(stretch|normal|auto)$/.test(s.alignSelf ?? b.parent.style.alignItems ?? "stretch")) node.setAlignSelf(Align.FlexStart);
      continue;
    }
    // Los mínimos y máximos en % del eje en que se reparte el sitio, Yoga los saca de la caja de más afuera.
    const px = loose || (axis && b.parent?.tag === "#line") || (prop[0] === "m" && axis === (b.parentFlex ? along(b) : 1));
    set(prop, () => putLength(b, v, axis, (l) => node[fn](typeof l === "number" ? Math.max(0, l) : l), late, { px }));
  }
  const margin = boxSides(s, "margin");
  if (block && b.parent.ts.push && (b.table || !/^(auto|undefined)$/.test(s.width))) node.setAlignSelf(b.parent.ts.push);
  if (block) {
    // Los de arriba y abajo se funden con los de las cajas vecinas (ver margins.mjs); los automáticos son 0.
    b.margin = [0, 0];
    for (const [i, side] of ["Top", "Bottom"].entries()) {
      const v = margin[side];
      if (v == null) continue;
      late.margins = true;
      delete margin[side];
      if (v !== "auto") set("margin", () => putLength(b, v, 0, (l) => (b.margin[i] = l), late, { px: true, space: true }));
      if (typeof v === "number" ? v < 0 : /-/.test(v)) for (let p = b.parent; p?.parent && !p.fold?.watched; p = p.parent) watch(p, late);
    }
    if (!nothing(s.minHeight) && !flex && b.text == null) watch(b, late);
    // Sin ancho, una caja en bloque llena la suya aunque sus márgenes sean automáticos: solo la centran si max-width la encoge.
    if (!b.table && (s.width == null || s.width === "auto") && (margin.Left === "auto" || margin.Right === "auto")) {
      const other = [margin.Left, margin.Right].find((v) => v != null && v !== "auto");
      set("margin", () => putLength(b, other == null ? "100%" : `calc(100% - ${typeof other === "number" ? `${other}px` : other})`, 0, (l) => node.setWidth(l), late));
    }
  }
  for (const [side, v] of Object.entries(margin)) {
    set("margin", () => (v === "auto" ? node.setMarginAuto(EDGES[side]) : putLength(b, v, 0, (l) => node.setMargin(EDGES[side], l), late, { space: true })));
  }
  const padding = Object.entries(boxSides(s, "padding"));
  b.padded = padding.length > 0;
  for (const [side, v] of padding) set("padding", () => putLength(b, v, 0, (l) => node.setPadding(EDGES[side], l), late, { space: true }));
  if (borderOf(b, warn)) for (const [side, w] of Object.entries(borderWidths(b, warn))) node.setBorder(EDGES[side], w);
  if (!block && !b.area && !isOut(s) && (s.flex ?? s.flexGrow ?? s.flexShrink ?? s.flexBasis) != null) {
    const { grow, shrink, basis } = flexOf(s);
    node.setFlexGrow(grow);
    if (b.parentFlex || s.flex != null || s.flexShrink != null) node.setFlexShrink(shrink);
    // Para medir el contenedor cuenta lo que lleva dentro, aunque luego se reparta desde 0.
    if (b.parentFlex && !along(b) && basis !== "auto") loosen(b);
    if (basis !== "auto" && !isContent(basis)) set("flexBasis", () => putLength(b, basis, along(b), (l) => node.setFlexBasis(l), late));
  }
  const gap = (v) => (v === "normal" ? 0 : css.along(v, 0, b.ts));
  b.gaps = null; // [entre filas, entre columnas]
  if (s.gap != null) {
    set("gap", () => {
      const [row, column = row] = typeof s.gap === "number" ? [s.gap] : css.splitTop(String(s.gap), " ");
      b.gaps = [gap(row), gap(column)];
      node.setGap(Gutter.Row, b.gaps[0]);
      node.setGap(Gutter.Column, b.gaps[1]);
    });
  }
  if (s.rowGap != null) set("rowGap", () => node.setGap(Gutter.Row, ((b.gaps ??= [0, 0])[0] = gap(s.rowGap))));
  if (s.columnGap != null) set("columnGap", () => node.setGap(Gutter.Column, ((b.gaps ??= [0, 0])[1] = gap(s.columnGap))));
  if (s.aspectRatio != null && s.aspectRatio !== "auto") {
    const [w, h = 1] = String(s.aspectRatio).replace(/\bauto\b/, "").split("/").map(Number);
    if (w > 0 && h > 0) node.setAspectRatio(w / h);
    else warn(`aspectRatio "${s.aspectRatio}" is not supported`);
  }
}

/** Ancho de una imagen, un vídeo o un dibujo sin que nada lo diga: lo que pide a una tabla aunque el suyo sea un %. */
function naturalWidth({ tag, host }, texts) {
  const size = tag === "svg" ? svgNatural(host.props) : tag === "canvas" ? canvasSize(host) : texts.sizeOf(host.props.src);
  return size?.w ?? 300;
}

/** Un <img>, un <video> o un <canvas> sin ancho o sin alto: lo que falta sale del tamaño de su archivo o de sus píxeles, sin deformarlo. */
function naturalSize(node, b, natural) {
  const s = b.style;
  const loose = b.parent != null && !isOut(s) && /%/.test(s.height) && !hasHeight(holder(b));
  const auto = (k) => s[k] == null || s[k] === "auto" || (loose && k === "height");
  const part = /%/.test(s.height);
  if ((!auto("width") && !auto("height") && !part) || s.aspectRatio != null) return;
  const size = natural();
  if (!size?.ratio) return;
  const { ratio } = size;
  // Lo que mide de alto si su % cuenta como `auto`: ver contentHeight.
  if (part) b.high = () => (auto("width") && size.w != null ? size.w : node.getComputedWidth() - insetOf(b, 0)) / ratio;
  if (!auto("width") && !auto("height")) return;
  // Lo que lo estira su línea no cambia su otro lado, salvo en una caja de una sola línea que ya sabe lo que mide.
  const line = b.parentFlex && !isOut(s) ? along(b) : null;
  const pulled = (i) => line === 1 - i && auto(i ? "height" : "width") && (wrapping.wraps(b.parent.style) || (i === 1 && !hasHeight(b.parent))) && wrapping.alignOf(b, b.parent) === "stretch";
  node.setMeasureFunc((w, wMode, h, hMode) => {
    const [wide, high] = [wMode === MeasureMode.Exactly, hMode === MeasureMode.Exactly];
    if (wide) return { width: w, height: high ? h : pulled(0) && size.w != null ? size.w / ratio : w / ratio };
    if (high) return { width: pulled(1) && size.w != null ? size.w : h * ratio, height: h };
    // Solo un max-width (o max-height) lo encoge: sin él se sale de su caja, como en CSS. Un SVG sin medidas la llena.
    let width = size.w ?? (wMode === MeasureMode.Undefined ? 300 : w);
    if (s.maxWidth != null && wMode === MeasureMode.AtMost) width = Math.min(width, w);
    if (s.maxHeight != null && hMode === MeasureMode.AtMost) width = Math.min(width, h * ratio);
    return { width, height: width / ratio };
  });
  // En flex no encoge por debajo de su tamaño; en un bloque no se estira.
  if (s.flexShrink == null && s.flex == null && !clips(s) && auto(along(b) ? "height" : "width") && s[along(b) ? "minHeight" : "minWidth"] == null) node.setFlexShrink(0);
  if (!b.parentFlex && s.alignSelf == null) node.setAlignSelf(Align.FlexStart);
}

/** Un <iframe> sin ancho o sin alto tiene los suyos, que no guardan proporción. Solo lo estira un flex, que no lo encoge por debajo de ellos. */
function frameSize(node, b, warn) {
  const s = b.style;
  if (s.aspectRatio != null) return;
  const auto = (k) => (s[k] ?? "auto") === "auto";
  if (b.parentFlex && !isOut(s)) {
    const i = along(b);
    const [side, k] = i ? ["Height", "height"] : ["Width", "width"];
    const [border, padding] = [borderOf(b, warn) ? borderWidths(b, warn) : {}, boxSides(s, "padding")];
    const inset = (i ? ["Top", "Bottom"] : ["Left", "Right"]).reduce((n, e) => n + (border[e] ?? 0) + (sizeAt(padding[e], b.ts) ?? 0), 0);
    const least = naturalFrame(i) + inset;
    const own = auto(k) ? least : sizeAt(s[k], b.ts);
    if (s[`min${side}`] == null && own != null) node[`setMin${side}`](Math.min(own, least));
  } else if (s.alignSelf == null) node.setAlignSelf(Align.FlexStart);
  node.setMeasureFunc((w, wMode, h, hMode) => ({
    width: wMode === MeasureMode.Exactly ? w : Math.min(naturalFrame(0), s.maxWidth != null && wMode === MeasureMode.AtMost ? w : Infinity),
    height: hMode === MeasureMode.Exactly ? h : Math.min(naturalFrame(1), s.maxHeight != null && hMode === MeasureMode.AtMost ? h : Infinity),
  }));
}

function lineHeightPx(ts, normal) {
  const v = ts.lineHeight;
  if (v === "normal" || v == null) return normal;
  if (typeof v === "number") return v * ts.fontSize;
  const l = css.length(v, { fontSize: ts.fontSize });
  return typeof l === "object" ? (l.percent / 100) * ts.fontSize : l;
}

const round2 = (v) => Math.round(v * 100) / 100;

/** Altura de línea para el SDK: px, o "normal" (la calcula el motor con las fuentes que use cada línea). */
const lineHeightOf = (ts) => (ts.lineHeight == null || ts.lineHeight === "normal" ? "normal" : lineHeightPx(ts));

/** Con la salida ampliada, Chrome mide y coloca los textos en sus píxeles: el motor tiene que saber cuántos hay en cada px. */
const dense = () => (css.pixelRatio() === 1 ? null : { density: css.pixelRatio() });

/** Propiedades de un nodo text del SDK que deciden su tamaño. Las del texto con estilos incluyen la altura de línea. */
function textProps(b) {
  const { ts, runs } = b;
  // exact: con las medidas de Chrome (ascendente y descendente redondeados uno a uno), también si la altura de línea es fija.
  const node = { text: b.text, size: ts.fontSize, weight: ts.fontWeight, font: ts.fontFamily, exact: true, ...dense() };
  if (ts.fontStyle === "italic") node.italic = true;
  if (ts.lang) node.lang = ts.lang;
  if (ts.letterSpacing) node.letterSpacing = ts.letterSpacing;
  const features = featuresOf(ts);
  const stroke = strokeOf(ts);
  if (features) node.features = features;
  if (ts.wordSpacing) node.wordSpacing = ts.wordSpacing;
  if (ts.textIndent) node.indent = ts.textIndent;
  if (stroke) node.stroke = stroke;
  const lineHeight = lineHeightOf(ts);
  if (runs) {
    node.text = runs.map((r) => {
      const p = { text: r.text };
      if (r.pad) p.pad = r.pad;
      if (r.box) return { ...p, box: r.hole };
      if (r.ts.fontSize !== ts.fontSize) p.size = r.ts.fontSize;
      if (r.ts.fontWeight !== ts.fontWeight) p.weight = r.ts.fontWeight;
      if (r.ts.fontFamily !== ts.fontFamily) p.font = r.ts.fontFamily;
      if (r.ts.fontStyle !== ts.fontStyle) p.italic = r.ts.fontStyle === "italic";
      if (r.ts.lang !== ts.lang) p.lang = r.ts.lang;
      if (r.ts.letterSpacing !== ts.letterSpacing) p.letterSpacing = r.ts.letterSpacing;
      if (lineHeightOf(r.ts) !== lineHeight) p.lineHeight = lineHeightOf(r.ts);
      if (r.ts.wordSpacing !== ts.wordSpacing) p.wordSpacing = r.ts.wordSpacing;
      if (r.ts.rise) p.rise = r.ts.rise;
      const own = featuresOf(r.ts);
      if (JSON.stringify(own) !== JSON.stringify(features)) p.features = own ?? {};
      return p;
    });
  }
  return { ...node, lineHeight };
}

const nowrap = (ts) => ts.whiteSpace === "nowrap" || ts.whiteSpace === "pre" || /\bnowrap\b/.test(ts.textWrap);

/** Cómo se parte (o se recorta) un texto que no cabe en su caja: lo que hay que añadir a su nodo, con maxWidth. */
function breaking(b) {
  const { ts, style: s } = b;
  if (b.breaks) return b.breaks;
  const hides = /\b(hidden|clip|auto|scroll)\b/.test(`${s.overflow ?? ""} ${s.overflowX ?? ""}`);
  const lines = Math.floor(Number(s.WebkitLineClamp ?? s.lineClamp ?? 0));
  const out = {};
  if (nowrap(ts)) return (b.breaks = hides && /\bellipsis\b/.test(s.textOverflow) ? { ellipsis: true } : {});
  // Sin nada que lo diga, CSS solo parte entre palabras: una muy larga se sale.
  if (ts.wordBreak === "break-all") out.wrap = "glyph";
  else if (ts.wordBreak !== "break-word" && !/^(break-word|anywhere)$/.test(ts.overflowWrap)) out.wrap = "word";
  if (/\bbalance\b/.test(ts.textWrap)) out.balance = true;
  if (lines > 0) out.maxLines = lines;
  return (b.breaks = out);
}

const alignOf = (ts) => (ts.textAlign === "start" ? "left" : ts.textAlign === "end" ? "right" : ts.textAlign);

/** vertical-align: top y bottom van con lo más alto de la línea, que puede ser otra caja (aquí, cualquiera del texto). */
function toEdges(inline, b, texts) {
  const edge = (r) => /^(top|bottom)$/.exec(r.box.style.verticalAlign)?.[0];
  const rest = inline.filter((r) => !edge(r));
  if (!rest.length || rest.length === inline.length) return;
  const { up, down } = strut(b, texts);
  const [above, below] = [Math.max(up, ...rest.map((r) => r.hole[2])), Math.max(down, ...rest.map((r) => r.hole[1] - r.hole[2]))];
  for (const r of inline) if (edge(r)) r.hole[2] = round2(edge(r) === "top" ? above : r.hole[1] - below);
}

/** Medida de un texto dado el ancho disponible (o sin límite). `boxes`: dónde queda cada caja en línea. */
function measureText(b, texts, maxWidth) {
  const inline = b.runs?.filter((r) => r.box) ?? [];
  for (const r of inline) {
    const { guesses } = texts;
    r.hole = layInline(r.box, maxWidth, texts, b);
    if (texts.guesses > guesses) r.box.unsure = texts.round;
  }
  toEdges(inline, b, texts);
  // La alineación solo cambia dónde quedan las cajas y los fondos: sin ellos no se pide (y no se mide dos veces lo mismo).
  const base = inline.length || b.runs?.some((r) => r.pad) ? { ...measureSpec(textProps(b)), textAlign: alignOf(b.ts) } : (b.spec ??= measureSpec(textProps(b)));
  // Con algo por medir en sus cajas, no tienen aún su tamaño: el texto que las lleva espera a la ronda siguiente.
  const waits = inline.some((r) => r.box.unsure === texts.round);
  const get = (spec) => (waits ? texts.guess(spec) : texts.get(spec));
  const natural = get(base);
  const lh = lineHeightPx(b.ts, natural.normalLineHeight);
  const how = maxWidth == null ? null : breaking(b);
  // Los anchos se cuentan en 1/64 px: lo que falte de uno no es que no quepa.
  const over = how != null && natural.width > maxWidth + 1 / 64;
  const wraps = over && (!nowrap(b.ts) || how.ellipsis);
  // Sin partirse también puede tener más líneas de la cuenta, por saltos explícitos.
  const cut = !wraps && how?.maxLines < natural.lines;
  const res = wraps ? get({ ...base, maxWidth: round2(maxWidth), ...how }) : cut ? get({ ...base, maxLines: how.maxLines }) : natural;
  return { width: b.host?.whole && b.ts.fontSize > 0 ? Math.ceil((res.width * Math.floor(b.ts.fontSize * 64)) / 64 / b.ts.fontSize - 0.01) : res.width, lines: res.lines, lh, height: res.height || res.lines * lh, wraps, extra: wraps ? how : cut ? { maxLines: how.maxLines } : null, baseline: res.baseline ?? b.ts.fontSize, boxes: res.boxes ?? [], parts: res.parts ?? [] };
}

/** Línea base de una caja en línea de alto `h` según su vertical-align; `base`: la suya. */
function raised(b, h, base, texts) {
  const v = b.style.verticalAlign ?? "baseline";
  if (/^(text-)?(top|bottom)$/.test(v)) {
    // Como si en la línea no hubiera nada más alto.
    const { up, down, over, under } = strut({ ts: b.outer ?? b.ts }, texts);
    return v === "top" ? up : v === "bottom" ? h - down : v === "text-top" ? over : h - under;
  }
  if (v === "baseline") return base;
  if (v === "middle") return h / 2 + (b.outer ?? b.ts).fontSize / 4; // a media altura de una x de la línea, que suele ser de medio em
  if (v === "super") return base + (b.outer ?? b.ts).fontSize / 3 + 1;
  if (v === "sub") return base - (b.outer ?? b.ts).fontSize / 5 - 1;
  try {
    return base + css.along(v, lineHeightPx(b.ts, b.ts.fontSize * 1.2), b.ts);
  } catch {
    texts.warn(`verticalAlign ${v} is not supported yet: the box sits on the baseline`);
    return base;
  }
}

/** Lo que una línea sube y baja de su línea base con la letra de `b` aunque no haya nada escrito. */
function strut(b, texts) {
  const { height, baseline } = fontBox(b, texts);
  const up = (lineHeightPx(b.ts, height) - height) / 2 + baseline;
  return { up, down: lineHeightPx(b.ts, height) - up, over: baseline, under: height - baseline };
}

/** La única imagen de una caja se apoya en la línea base de su letra: debajo queda el hueco de las letras que bajan. */
function settle(b, texts, late) {
  const c = b.sole;
  const { node, style: s } = c;
  const m = boxSides(s, "margin");
  const align = alignOf(b.ts);
  if (align === "center" || align === "right") {
    if (m.Left == null || m.Left === "auto") node.setMarginAuto(Edge.Left);
    if (align === "center" && (m.Right == null || m.Right === "auto")) node.setMarginAuto(Edge.Right);
  }
  const [mt, mb] = ["Top", "Bottom"].map((k) => sizeAt(m[k], c.ts) ?? 0);
  let gap = [0, 0];
  // Con el alto ya dicho, el hueco de debajo no mueve nada.
  const firm = heightBy(b) === true && (!b.area || !["auto", undefined].includes(b.style.height));
  const put = (height) => {
    const h = height + mt + mb;
    const { up, down } = strut(b, texts);
    const above = raised(Object.assign(c, { outer: b.ts }), h, h, texts);
    const next = [Math.max(up, above) - above, Math.max(down, h - above) - (h - above)];
    if (firm) next[1] = 0;
    if (next.every((v, i) => Math.abs(v - gap[i]) < 0.01)) return false;
    gap = next;
    node.setMargin(Edge.Top, mt + gap[0]);
    node.setMargin(Edge.Bottom, mb + gap[1]);
    return true;
  };
  const known = sizeAt(s.height, c.ts);
  if (known != null && s.maxHeight == null) put(Math.max(known, sizeAt(s.minHeight, c.ts) ?? 0));
  else late.push({ b: c, check: () => put(node.getComputedHeight()) });
}

/** Coloca una caja en línea: tan ancha como su contenido, sin pasar del ancho de la línea. -> [ancho, alto, línea base], con márgenes. */
function layInline(b, avail, texts, around) {
  if (b.round !== texts.round) {
    b.round = texts.round;
    yogaTree(b, texts, texts.warn, (b.late = []));
  }
  const n = b.node;
  const outer = () => n.getComputedWidth() + n.getComputedMargin(Edge.Left) + n.getComputedMargin(Edge.Right);
  // Un alto en % sale del de la caja que lleva el texto, si lo dice en px.
  const { height } = around.style;
  const pad = boxSides(around.style, "padding");
  const edges = () => ["Top", "Bottom"].reduce((v, k) => v + (sizeAt(pad[k], around.ts) ?? 0) + borderWidths(around)[k], 0);
  const high = /%/.test(b.style.height) && sizeAt(height, around.ts) != null ? sizeAt(height, around.ts) - edges() : undefined;
  if (/%/.test(b.style.height) && high == null && /%/.test(height)) texts.warn(`style.height ${b.style.height} on <${b.tag}> in a line of text is only supported in a box with a height in px`);
  for (const e of b.late) e.reset?.();
  calculate(n, b.late, undefined, high);
  if (avail != null && (outer() > avail + 0.01 || /%/.test(`${b.style.width} ${b.style.maxWidth} ${b.style.minWidth}`))) calculate(n, b.late, avail, high);
  // Yoga no aplica la proporción a una raíz, y aquí la caja lo es.
  if (b.tag === "svg" && b.style.aspectRatio && (b.style.height ?? "auto") === "auto") {
    n.setHeight(n.getComputedWidth() / b.style.aspectRatio);
    calculate(n, b.late, avail ?? undefined, high);
  }
  const top = n.getComputedMargin(Edge.Top);
  const h = top + n.getComputedHeight() + n.getComputedMargin(Edge.Bottom);
  const base = baselineOf(b, texts);
  return [outer(), h, raised(b, h, base == null ? h : top + base, texts) + (b.rise ?? 0)].map(round2);
}

/** Línea base de una caja desde su borde superior: la de su última línea de texto (en flex, la del primer hijo), o null si no tiene. */
function baselineOf(b, texts) {
  const n = b.node;
  const last = b.host?.base; // la de un control que no lleva texto: ver forms.mjs
  if (b.style.overflow != null && b.style.overflow !== "visible" && last !== "content") return last === "end" ? n.getComputedHeight() : null;
  const inset = (e) => (b.kind === "text" ? 0 : n.getComputedPadding(e) + n.getComputedBorder(e));
  if (b.text) {
    const m = measureText(b, texts, nowrap(b.ts) ? null : n.getComputedWidth() - inset(Edge.Left) - inset(Edge.Right));
    return inset(Edge.Top) + m.baseline;
  }
  const flow = b.children.filter((c) => c.kind !== "audio" && !isOut(c.style));
  settled(b);
  if (b.table) return b.grid.baseline();
  // En un bloque cuenta la última línea, y una tabla no lo es.
  if (!/flex$|grid$/.test(b.style.display)) flow.reverse();
  for (const c of flow) {
    if (c.table && !/flex$|grid$/.test(b.style.display)) continue;
    const y = baselineOf(c, texts);
    if (y != null) return (c.cell?.[1] ?? 0) + c.node.getComputedTop() + y;
  }
  return last == null ? null : n.getComputedHeight() - (last === "content" ? inset(Edge.Bottom) : last === "end" ? 0 : last);
}

/** Un punto de dentro empuja la primera línea, y un elemento vacío tiene el alto de una línea. */
function roomForMarker(node, b, texts) {
  const { height } = fontBox(b, texts);
  if (b.marker.inside) {
    const indent = (b.marker.indent ??= b.ts.textIndent) + lists.bullet(fontBox(b.marker, texts).baseline).size + 1 + b.marker.ts.fontSize;
    if (indent !== b.ts.textIndent) Object.assign(b, { ts: { ...b.ts, textIndent: indent }, spec: undefined });
  } else if (b.text == null && !b.children.length && !hasHeight(b)) node.setMinHeight(lineHeightPx(b.ts, height));
}

/** Alto de una línea `normal` con la letra de una caja, y dónde queda en ella su línea base. */
function fontBox({ ts }, texts) {
  const ratio = css.pixelRatio();
  const key = `font ${ts.fontSize} ${ts.fontWeight} ${ts.fontStyle} ${ratio} ${ts.fontFamily}`;
  if (texts.cache.has(key)) return texts.cache.get(key);
  const spec = measureSpec({ text: "x", size: ts.fontSize, weight: ts.fontWeight, font: ts.fontFamily, italic: ts.fontStyle === "italic", lineHeight: "normal", ...dense() });
  const { height, baseline, normalLineHeight } = texts.get(spec);
  const out = { height: height ?? normalLineHeight, baseline: css.toPixel(baseline ?? ts.fontSize * 0.9) };
  if (texts.knows(spec)) texts.cache.set(key, out);
  return out;
}

/** Lo que pinta la marca de un elemento de lista cuyo contenido empieza en (x, y). */
function markerNodes(b, [x, y, W], texts, opts) {
  // Va en la primera línea de lo que haya dentro, que puede tener otra letra.
  let [line, top] = [b, y];
  while (line.text == null) {
    const next = line.children.find((c) => c.kind !== "audio" && !isOut(c.style));
    if (!next) {
      line = b;
      top = y;
      break;
    }
    line = next;
    top += next.node.getComputedTop() + (next.kind === "text" ? 0 : next.node.getComputedPadding(Edge.Top) + next.node.getComputedBorder(Edge.Top));
  }
  const [own, first] = [fontBox(b.marker, texts), fontBox(line, texts)];
  const base = top + css.inPixels((lineHeightPx(line.ts, first.height) - first.height) / 2, Math.floor) + first.baseline;
  const { type, inside, number: n, ts: letter } = b.marker;
  if (!lists.SYMBOLS.has(type)) {
    const ts = { ...letter, ...MARKER_TEXT, whiteSpace: "pre", textIndent: 0, textAlign: "left", lineHeight: "normal" };
    const text = { kind: "text", text: lists.label(type, n), ts, style: {}, children: [], page: b.page };
    return textNode(text, x - measureText(text, texts, null).width, base - own.baseline, W, 0, texts, opts);
  }
  const { size, left, down } = lists.bullet(own.baseline);
  const [bx, by] = [css.toPixel(inside ? x : x - left), css.toPixel(base - own.baseline + down)];
  // La circunferencia es un trazo de 1 px a caballo del borde del punto.
  if (type === "circle") return [{ type: "rect", x: bx - 0.5, y: by - 0.5, width: size + 1, height: size + 1, radius: (size + 1) / 2, border: { width: 1, color: letter.color } }];
  return [{ type: "rect", x: bx, y: by, width: size, height: size, radius: type === "disc" ? size / 2 : 0, color: letter.color }];
}

/** Lo que miden `ch`, `lh` y `rlh` sale de la letra: solo se mide si alguien los usa. */
function measureUnits(b, texts) {
  if (b.units === undefined) {
    b.units = null;
    for (const k in b.style) {
      const v = b.style[k];
      if (typeof v === "string" && /[\d.](ch|r?lh)\b/.test(v)) b.units = (b.units ?? []).concat(v.match(/(?<=[\d.])(ch|r?lh)\b/g));
    }
  }
  if (!b.units) return;
  const { ts } = b;
  if (b.units.includes("ch")) ts.ch = texts.get(measureSpec(textProps({ ts, text: "0" }))).width;
  // Como Chrome, que redondea lo que mide una línea normal.
  const line = (ts) => (ts.lineHeight === "normal" ? css.toPixel(fontBox({ ts }, texts).height) : lineHeightPx(ts));
  if (b.units.includes("lh")) ts.lh = line(ts);
  if (b.units.includes("rlh")) ts.rlh = line(ROOT_TEXT);
}

function yogaTree(b, texts, warn, late) {
  const node = Yoga.Node.create(config);
  texts.nodes.push(node);
  // Lo que se va sabiendo al calcular vale para este nodo: cada ronda empieza de cero.
  b.node = node;
  b.turns = late;
  b.fold = null;
  b.tall = b.fit = false;
  node.box = b;
  author = b.host?.owner;
  if (b.tag === "#root") {
    node.setWidth(b.style.width);
    node.setHeight(b.style.height);
  } else if (b.kind === "audio") {
    node.setPositionType(PositionType.Absolute);
    node.setDisplay(Display.None);
    return node;
  } else if (b.kind === "text") {
    if (b.parentFlex) node.setFlexShrink(1);
  } else {
    measureUnits(b, texts);
    applyStyle(node, b, warn, late);
    if (b.tag === "img" || b.tag === "video") naturalSize(node, b, () => texts.sizeOf(b.host.props.src));
    if (b.tag === "canvas") naturalSize(node, b, () => canvasSize(b.host));
    if (b.tag === "iframe") frameSize(node, b, warn);
    if (b.tag === "svg" && /%/.test(b.style.height)) naturalSize(node, b, () => svgNatural(b.host.props)); // si el % no vale, su proporción
    if (b.marker) roomForMarker(node, b, texts);
  }

  if (b.kind === "element" && b.tag !== "#root") {
    keepInside(b, texts, late);
    hug(b, texts, late);
    if (loose(b)) hug(b, texts, late, true);
    centre(b, late);
  }
  if (b.kind === "text" || b.text != null) {
    node.setMeasureFunc((w, wMode) => {
      const m = measureText(b, texts, wMode === MeasureMode.Undefined ? null : w);
      // Un texto que se parte ocupa todo el ancho que tenía, aunque ninguna de sus líneas llegue.
      const width = wMode === MeasureMode.Exactly || (wMode === MeasureMode.AtMost && m.wraps) ? w : wMode === MeasureMode.AtMost ? Math.min(w, m.width) : m.width;
      return { width, height: m.height };
    });
    return node;
  }
  if (isGrid(b.style)) {
    new Cells(b, texts, warn, { yogaTree, hang, calculate, measureText, contentWidth, boxSides, nowrap }); // se queda en b.grid
    node.setMeasureFunc((...given) => b.grid.measure(...given));
    return node;
  }
  if (b.table && b.tag !== "#rows") {
    const grid = new tables.Table(b, texts, warn, { yogaTree, hang, calculate, measureText, contentWidth, boxSides, nowrap, heightBy, holder, sizeAt });
    node.setMeasureFunc((...given) => grid.measure(...given));
    // En un bloque no lo llena: mide lo que su contenido.
    if (inBlock(b) && (b.style.width ?? "auto") === "auto" && !b.parent.ts.push) node.setAlignSelf(Align.FlexStart);
    late.push({ b, check: () => grid.grow() });
    return node;
  }
  const flex = isFlex(b.style);
  b.children.forEach((c, i) => {
    c.parentFlex = flex;
    c.parent = b;
    hang(c, b, texts, warn, i);
  });
  if (flex) {
    if (!isColumn(b.style) && b.children.some((c) => c.tall)) stretchRow(b, texts, late);
    keepContent(b, texts, late);
    if (wrapping.wraps(b.style)) texts.nodes.push(...wrapping.prepare(b, config, late, isOut));
  }
  if (b.fit && !b.kept) hug(b, texts, late, true);
  if (b.sole) settle(b, texts, late);
  return node;
}

// ---------- 3. Nodos del SDK ----------

const hex = (c) => "#" + c.slice(0, 3).map((v) => Math.round(v).toString(16).padStart(2, "0")).join("");

function radiusOf({ style, ts }, w, h, warn) {
  try {
    return look.radiusOf(style, w, h, ts);
  } catch (e) {
    warn(`borderRadius: ${e.message}`);
    return 0;
  }
}

/**
 * Si todo lo que hay dentro de una caja que recorta la llena sin salirse, así que con heredar su radio basta. `rest`: dónde está la
 * esquina de la caja respecto del píxel del que sale.
 */
function filled(b, { x, y, width, height, radius }, rest) {
  if (b.text != null || b.extra) return false;
  settled(b);
  return b.children.every((c) => {
    if (c.kind === "audio") return true;
    if (c.kind === "text") return false;
    const [n, s] = [c.node, c.style];
    const [cx, cy] = c.cell ?? [0, 0];
    const [left, top, w, h] = [cx + n.getComputedLeft(), cy + n.getComputedTop(), n.getComputedWidth(), n.getComputedHeight()];
    // Tienen que acabar en los mismos píxeles.
    const near = [[left, x, 0], [top, y, 1], [left + w, x + width, 0], [top + h, y + height, 1]].every(([a, b, i]) => Math.abs(css.toPixel(rest[i] + a) - css.toPixel(rest[i] + b)) < 1e-6);
    const round = radiusOf(c, width, height, () => {});
    const own = !look.isRound(round) || look.atLeast(round, radius);
    const still = ["transform", "rotate", "scale", "translate", "boxShadow", "outline", "filter", "backdropFilter", "clipPath"].every((k) => s[k] == null || s[k] === "none");
    return near && own && still && !c.grade && filled(c, { x: 0, y: 0, width: w, height: h, radius }, [rest[0] + left, rest[1] + top]);
  });
}

/** Un clip-path de css.clipPath desplazado: cuenta desde la esquina de verdad de su caja, y sus bordes no se ajustan al píxel. */
function shifted(cut, [dx, dy]) {
  if (!cut || !(dx || dy)) return cut;
  const { clip, mask } = cut;
  if (clip) return { clip: { ...clip, x: clip.x + dx, y: clip.y + dy } };
  const move = ([x, y]) => [x + dx, y + dy];
  return { mask: { ...mask, ...(mask.center && { center: move(mask.center) }), ...(mask.points && { points: mask.points.map(move) }) } };
}

/** Pone en el group de una caja su clip-path y su máscara. Devuelve la lista en la que van sus hijos. */
function masked(group, b, { W, H, w, h, radius }, rest, { warn, sizeOf }) {
  const { style: s, ts } = b;
  const read = (parse, v) => {
    try {
      return parse(v, W, H, ts);
    } catch (e) {
      warn(e.message);
      return null;
    }
  };
  const cut = shifted(read(css.clipPath, s.clipPath), rest);
  const layers = look.masksOf(s);
  let mask = null;
  if (layers) {
    const [[bl, bt, br, bb], [pl, pt, pr, pb]] = [edgesOf(b), paddingOf(b)];
    const matte = look.maskMatte(layers, { w, h, radius, border: [bt, br, bb, bl], padding: [pt, pr, pb, pl], ts, sizeOf, warn });
    // Un degradado que llena la caja lo hace el motor de una vez, sin pintarlo aparte.
    const [{ clip, image }] = layers;
    const plain = layers.length === 1 && clip === "border-box" && matte?.mode == null && matte?.by[0] && !matte.by[0].tile && /^(-webkit-)?(linear|radial)-gradient\(/.test(image);
    if (plain) mask = read(css.maskImage, image);
    else if (matte) group.matte = matte;
    // Fuera de la caja no hay máscara, así que no se ve nada.
    if (mask) group.clip = { x: 0, y: 0, width: w, height: h, radius };
  }
  if (mask && cut?.mask) {
    // CSS difumina, recorta y luego enmascara.
    if (group.backdrop) warn("backdropFilter with both a mask and a clipPath that is not a rectangle: the clipPath does not cut the backdrop");
    const inner = { type: "group", blur: group.blur, ...(group.filter && { filter: group.filter }), ...gradeProps(group), ...cut, children: [] };
    for (const k of ["filter", "grade", "chromaKey"]) delete group[k];
    Object.assign(group, { blur: 0, mask }).children.push(inner);
    return inner.children;
  }
  Object.assign(group, cut, mask && { mask });
  return group.children;
}

// ---------- 3. Orden de pintura (CSS 2.1, apéndice E) ----------

const set = (v) => v != null && v !== "none";

/** `grade` y `chromaKey` de un elemento (ver sdk/grade.mjs), con sus LUT desde la carpeta de los medios; o null. */
function gradingOf(props) {
  const { grade, ...rest } = gradeProps(props);
  // Los que hay que descargar o escribir los trae compile().
  const local = (src) => (typeof src === "string" && !isRemote(src) && !isData(src) ? localMedia(src) : src);
  const own = (g) => (g?.lut ? { ...g, lut: typeof g.lut === "object" ? { ...g.lut, src: local(g.lut.src) } : local(g.lut) } : g);
  if (grade) rest.grade = Array.isArray(grade) ? grade.map(own) : own(grade);
  return grade || rest.chromaKey ? rest : null;
}

/**
 * Capa de una caja que no se pinta con lo que la rodea: { z, own }, o null. `own`: es un contexto de apilado, y lo que lleva dentro no
 * se mezcla con lo de fuera; si no lo es (`position` sin `zIndex`), las capas que lleve dentro se ordenan con las de fuera.
 */
function layerOf(s, parent, warn, grade) {
  const placed = s.position != null && s.position !== "static";
  let z = null;
  // En una caja que no está colocada ni es hija de un flex, CSS no hace caso de zIndex.
  if (s.zIndex != null && s.zIndex !== "auto" && (placed || /flex|grid/.test(parent.style.display))) {
    z = Number(s.zIndex);
    if (!Number.isInteger(z)) {
      warn(`zIndex: ${s.zIndex} is not a whole number`);
      z = null;
    }
  }
  const own = z != null || s.position === "fixed" || s.position === "sticky" || grade != null || stacks(s);
  return own || placed ? { z: z ?? 0, own } : null;
}

const PAINTS = /^(background|WebkitBackground|border|boxShadow|outline)/;
function paints(b) {
  if (b.text != null || b.marker != null || MEDIA.has(b.tag) || b.host?.skin || b.host?.art) return true;
  return Boolean(familiesOf(b.style) & PAINTED);
}

/** Las cajas que van en las líneas de un texto. Las que están colocadas (`position`) son capas como las demás. */
const inLine = (b) => (b.runs ?? []).filter((r) => r.box).map((r) => r.box);

/** Si lo que hay en un contexto de apilado no se pinta en el orden del árbol. Lo normal es que sí, y entonces no se mueve nada. */
function shuffled(root) {
  let last = [-Infinity, 0];
  let turn = 0;
  const layered = (b) => inLine(b).some((c) => c.layer) || b.children.some((c) => c.layer || layered(c));
  if (!layered(root)) return false;
  const late = (key) => {
    if (key[0] < last[0] || (key[0] === last[0] && key[1] < last[1])) return true;
    last = key;
    return false;
  };
  const visit = (b, owner) => {
    for (const c of inLine(b)) if (late(c.layer ? [c.layer.z, ++turn] : owner)) return true;
    for (const c of b.children) {
      if (c.kind === "audio") continue;
      const key = c.layer ? [c.layer.z, ++turn] : owner;
      if ((c.layer?.own || paints(c)) && late(key)) return true;
      if (!c.layer?.own && visit(c, key)) return true;
    }
    if (b.joined && b.extra && late(owner)) return true; // los bordes fundidos van encima de las celdas
    return false;
  };
  return visit(root, [0, 0]);
}

/** Lo que se pinta en un contexto de apilado: capas por debajo de cero, lo que no es capa (`flow`) y las demás. */
function stacked(stack, flow) {
  if (!stack?.length) return flow;
  stack.sort((a, b) => a.z - b.z || a.turn - b.turn);
  const nodes = (keep) => stack.filter((l) => keep(l.z)).flatMap((l) => l.nodes);
  return [...nodes((z) => z < 0), ...flow, ...nodes((z) => z >= 0)];
}

/**
 * Nodos del SDK de una caja; `corners`: el radio que hereda de un padre que la recorta y al que llena (ver filled). `stack`: las capas
 * del contexto de apilado en el que está, si hay que ordenarlas (null: van bien en el orden del árbol; sin él, la caja empieza uno).
 */
function emit(b, corners, texts, opts, stack) {
  if (b.layer && stack) {
    const layer = { z: b.layer.z, turn: opts.turn++ };
    layer.nodes = emitBox(b, corners, texts, opts, stack);
    stack.push(layer);
    return [];
  }
  return emitBox(b, corners, texts, opts, stack);
}

// Familias de propiedades: si un estilo no tiene ninguna de una, no hace falta mirar lo que harían.
const PAINTED = 1;
const MOVED = 2;
const SEEN = 4; // cómo se ve la caja entera, con lo que lleva dentro
const families = new Map();
const familyOf = (k) => (PAINTS.test(k) ? PAINTED : 0) | (TRANSFORMS.has(k) || k === "WebkitBackfaceVisibility" ? MOVED : 0) | (/^(filter|clipPath|mixBlendMode|(Webkit)?(Mask|mask|[bB]ackdropFilter))/.test(k) ? SEEN : 0);
function familiesOf(style) {
  let all = 0;
  for (const k in style) {
    let own = families.get(k);
    if (own === undefined) families.set(k, (own = familyOf(k)));
    all |= own;
  }
  return all;
}

const hidesOf = (s) => ["overflow", "overflowX", "overflowY"].some((k) => s[k] != null && !/^visible\b/.test(s[k]));
/** Lo que recorta una caja, por dentro de su borde. `y` y `h`: de píxel a píxel; `W` y `H`: lo que mide. */
function clipOf(b, y, w, h, W, H, radius) {
  const [bl, bt, br, bb] = b.trim ?? edgesOf(b);
  return { x: bl, y: y + bt, width: w - bl - br, height: h - bt - bb, radius: look.insetRadius(radius ?? radiusOf(b, W, H, () => {}), w, h, [bt, br, bb, bl]) };
}

function emitBox(b, corners, texts, opts, stack) {
  const { warn } = opts;
  const n = b.node;
  author = b.host?.owner;
  // `corner`: la esquina de verdad de su padre. Como cada group sale de un píxel entero (ver placement), lo que se pinta dentro solo
  // tiene que redondear sus propias coordenadas.
  const [L, T] = spotOf(b).map((v, i) => v + (b.corner?.[i] ?? 0));
  const [W, H] = [n.getComputedWidth(), n.getComputedHeight()];
  settled(b);
  if (b.kind === "audio") return audioNode(b, opts);
  // Dónde está en la página, sin contar lo que mueven los transform: ahí se ajustan los textos (ver onPixel).
  b.page = b.pageAt ?? [0, 0];
  if (b.kind === "text") return textNode(b, 0, 0, W, H, texts, opts, { L, T });

  const s = b.style;
  const radius = radiusOf(b, W, H, warn) || corners;
  const has = familiesOf(s);
  const { place, rest, page } = has & MOVED || b.view ? placement(s, { L, T, W, H, from: b.page }, b.view, b.ts, warn) : unmoved(L, T, W, H, b.page);
  const [dx, dy] = rest;
  // Lo que miden su fondo, su borde, su sombra y lo que recorta: de píxel a píxel.
  const [[, w], [, h]] = [css.pixelSpan(dx, W), css.pixelSpan(dy, H)];
  const group = { type: "group", ...place, ...(has & SEEN ? looks(s, w, h, radius, b.ts, warn, b.layer?.own) : b.layer?.own ? { blur: 0, isolate: "auto" } : { blur: 0 }), opacity: s.opacity == null ? 1 : Number(s.opacity), ...b.grade, ...(b.host?.layer && { layer: b.host.layer }), children: [] };
  b.page = page;

  const kids = has & SEEN ? masked(group, b, { W, H, w, h, radius }, rest, opts) : group.children;

  const edges = edgesOf(b);
  const bw = paddingOf(b).map((v, i) => v + edges[i]);
  const content = [dx + bw[0], dy + bw[1], W - bw[0] - bw[2], H - bw[1] - bw[3]];
  // Una caja oculta no pinta lo suyo, pero guarda su sitio y se ven los hijos que digan `visible`.
  const hidden = b.ts.visibility !== "visible";
  if (hidden) delete group.backdrop;
  const { behind, front, through } = hidden || !(has & PAINTED || b.host?.skin) ? { behind: [], front: [], through: [] } : b.host?.skin ? skinned(b, w, h, dy, opts) : (b.paint ?? paint)(b, w, h, radius, opts, rest);
  kids.push(...behind);
  if (b.host?.art && !hidden) kids.push(...b.host.art(w, h));

  if (MEDIA.has(b.tag)) {
    const fine = bw.map(css.toUnit);
    const content = [dx + fine[0], dy + fine[1], css.toUnit(W) - fine[0] - fine[2], css.toUnit(H) - fine[1] - fine[3]];
    const inner = bw.some((v) => v) ? look.insetRadius(radius, w, h, [bw[1], bw[2], bw[3], bw[0]]) : radius;
    if (b.tag === "video") kids.push({ ...videoNode(b, content, inner, opts), ...(hidden && { opacity: 0 }) }); // se sigue oyendo
    else if (!hidden) kids.push(...(b.tag === "svg" ? svgNode(b, content, inner, warn) : b.tag === "iframe" ? frameNode(b, content, inner, opts) : b.tag === "canvas" ? canvasNode(b, content, inner, opts) : [imageNode(b, content, inner, opts)]));
    kids.push(...front);
    return [group];
  }
  const hides = hidesOf(s);
  // Una tabla con leyenda son dos cajas (ver split en table.mjs): el `overflow` de la de sus filas recorta la tabla entera.
  const whole = hides && b.inside?.table?.core === b ? b.inside.node.getComputedHeight() : null;
  const over = whole == null ? null : css.pixelSpan(dy - spotOf(b)[1], whole);
  const pad = !over ? clipOf(b, 0, w, h, W, H, radius) : clipOf(b, over[0], w, over[1], W, whole);
  const legend = b.table && b.table.core !== b && hidesOf(b.table.core.style) ? clipOf(b.table.core, 0, w, h, W, H) : null;
  // Una caja con esquinas llena de otra (una pantalla con su vídeo) no hace falta recortarla: basta con que herede el radio.
  const [bl, bt, br, bb] = b.trim ?? edges;
  const inherits = hides ? whole == null && filled(b, { ...pad, width: W - bl - br, height: H - bt - bb }, rest) : look.isRound(corners);
  const extra = hidden ? null : b.extra?.(b, rest, opts);
  const inner = extra ? [...extra.under] : [];
  if (b.marker && !hidden) inner.push(...markerNodes(b, content, texts, opts));
  b.looks = viewOf(s, W, H, b.ts, warn);
  if (b.looks) Object.assign(b.looks, { x: b.looks.x + dx, y: b.looks.y + dy });
  for (const c of b.children) {
    c.corner = rest;
    c.pageAt = b.page;
    c.view = b.looks;
  }
  const own = stack === undefined || b.layer?.own;
  const layers = own ? (shuffled(b) ? [] : null) : stack;
  const from = layers?.length;
  if (b.text != null) inner.push(...textNode(b, ...content, texts, opts, undefined, layers));
  const { matte, tracked } = b.host?.props ?? {};
  // <Tracked> (tracked.mjs): cada hijo va con lo que sigue, así que se pinta como si estuviera solo, desde su esquina.
  const attached = tracked?.by && new Map();
  const by = matte?.mode && b.children.find((c) => c.host?.props.matte === "by");
  for (const c of b.children) {
    if (c === by) continue;
    if (attached) {
      Object.assign(c, { corner: spotOf(c).map((v) => -v), pageAt: [0, 0], view: null });
      attached.set(c.host.props.tracked, emit(c, 0, texts, opts));
      continue;
    }
    const nodes = emit(c, inherits ? (hides ? pad.radius : corners) : 0, texts, opts, layers);
    inner.push(...(legend && c !== b.table.core && nodes.length ? [{ type: "group", clip: legend, children: nodes }] : nodes));
  }
  if (attached) inner.push({ type: "tracked", ...tracked, ...inPlace(...content), radius: pad.radius, ...fitOf(b, "contain", warn), children: (t) => attached.get(t.index) });
  if (extra) inner.push(...extra.over);
  const clips = hides && !inherits;
  if (own) inner.splice(0, inner.length, ...stacked(layers, inner));
  // Las capas que salen de aquí para ordenarse fuera se llevan el sitio de la caja, y lo que recorta.
  else for (const l of layers?.slice(from) ?? []) l.nodes = [{ type: "group", x: group.x, y: group.y, children: clips ? [{ type: "group", clip: pad, children: l.nodes }] : l.nodes }];
  // El fondo que solo se ve a través del texto va justo detrás de él.
  for (const fill of through) kids.push(...throughText(inner, fill));
  if (clips && inner.length) kids.push({ type: "group", clip: pad, children: inner });
  else kids.push(...inner);
  kids.push(...front);
  const { around } = b.host?.media ?? {};
  if (around) {
    // Lo de dentro pasa por un lienzo (html-canvas.mjs): lo pinta `media.paint` a partir de sus píxeles.
    const { paint } = b.host.media;
    group.children = [{ type: "painted", ...around, x: 0, y: 0, width: w, height: h, paint: (pictures) => authored(b.host.owner, () => paint(pictures)), children: group.children }];
  }
  // <Matte> (matte.mjs): uno de sus hijos dice por dónde se ve todo lo demás.
  if (by) group.children = [{ type: "group", matte: { ...matte, by: emit(by, 0, texts, opts) }, children: group.children }];
  if (b.host?.props.transition) {
    // Una de las dos escenas de una transición: compile las junta por su `pair`.
    const { side, ...rest } = b.host.props.transition;
    group.children = [{ type: "transition", ...rest, width: w, height: h, [side]: group.children }];
  }
  return [group];
}

/** Lo mismo que paint para un control con el aspecto del navegador, o para un <fieldset>, cuyo borde baja con su leyenda. */
function skinned(b, w, h, dy, opts) {
  const { skin, aura, legend } = b.host;
  const draw = (style, high) => {
    const own = { style, ts: b.ts };
    return paint(own, w, high, radiusOf(own, w, high, opts.warn), opts);
  };
  if (legend) return forms.framed(b, w, h, dy, (high) => draw(skin, high));
  const [main, around] = [draw(skin, h), aura ? draw(aura, h) : null];
  return around ? { ...main, behind: [...around.behind, ...main.behind], front: [...main.front, ...around.front] } : main;
}

/**
 * Lo que pinta una caja además de su contenido, en nodos del SDK: `behind` va detrás (sombras, fondos y borde), `front` encima
 * (el contorno) y `through` son los fondos que solo se ven a través de su texto (`background-clip: text`).
 */
function paint(b, W, H, radius, { warn, sizeOf }) {
  const { style: s, ts } = b;
  const read = (what, fn, or) => {
    try {
      return fn();
    } catch (e) {
      warn(`${what}: ${e.message}`);
      return or;
    }
  };
  const border = borderOf(b, warn);
  const widths = border ? border.map((e) => e.width) : [0, 0, 0, 0];
  const bg = look.backgroundOf(s);
  let fills = [];
  if (bg) {
    const [left, top, right, bottom] = bg.layers.length && b.node ? paddingOf(b) : NOTHING;
    const padding = [top, right, bottom, left];
    fills = look.backgroundNodes(bg, { w: W, h: H, radius, border: widths, padding, ts, sizeOf, warn });
  }
  const through = fills.filter((f) => f.clip === "text").map((f) => f.node);
  fills = fills.filter((f) => f.clip !== "text");
  const shadows = read("boxShadow", () => look.boxShadows(s.boxShadow, ts), []);
  const outline = read("outline", () => look.outlineOf(s, ts), null);

  const behind = [];
  const box = { type: "rect", x: 0, y: 0, width: W, height: H, radius: typeof radius === "number" ? Math.min(radius, W / 2, H / 2) : radius };
  // El borde es un trazo encima del fondo y la sombra se recorta bajo la caja, así que también vale sin fondo.
  const [outer, inner] = [shadows.filter((e) => !e.inset).map((e) => ({ ...e, clip: true })), shadows.filter((e) => e.inset)];
  const list = (all) => (all.length === 1 ? all[0] : all);
  const first = fills[0];
  const plain = first && first.node.type === "rect" && first.clip === "border-box";
  const last = fills.length <= (plain ? 1 : 0); // todo cabe en un solo nodo
  const [ring, groove] = look.halves(border);
  const over = { ...(ring && { border: look.borderNode(ring) }) };
  // El borde se pinta aparte, encima de todos los fondos: los que llegan a su canto tienen que saberlo.
  if (border && !last && look.isRound(radius)) for (const f of fills) if (f.clip === "border-box") f.node.under = over.border;
  const base = { ...box, ...(plain ? { ...first.node, radius: box.radius } : { color: "transparent" }) };
  if (outer.length || (last && inner.length)) base.shadow = list(last ? [...outer, ...inner] : outer);
  if (last && border) {
    Object.assign(base, over);
    if (!plain) delete base.color;
  }
  if (plain || base.shadow || (last && border)) behind.push(base);
  if (!last) {
    behind.push(...fills.slice(plain ? 1 : 0).map((f) => f.node));
    if (inner.length || border) behind.push({ ...box, ...(inner.length && { shadow: list(inner), color: "transparent" }), ...over });
  }
  if (groove) {
    const [t, r, b, l] = ring.map((e) => e.width);
    behind.push({ type: "rect", x: l, y: t, width: W - l - r, height: H - t - b, radius: look.insetRadius(radius, W, H, [t, r, b, l]), border: look.borderNode(groove) });
  }
  const front = [];
  if (outline) {
    const by = outline.offset + outline.width;
    const round = look.isRound(radius) ? look.outset(radius, W, H, by) : 0;
    front.push({ type: "rect", x: -by, y: -by, width: W + 2 * by, height: H + 2 * by, radius: round, border: { width: outline.width, color: outline.color, ...(outline.style !== "solid" && { style: outline.style }) } });
  }
  return { behind, front, through };
}

/** Un texto como hueco por el que se ve `fill`: cuentan sus letras y sus líneas enteras, sean del color que sean, y no sus sombras. */
function seenThrough({ shadow, ...n }, fill) {
  const text = Array.isArray(n.text) ? n.text.map((p) => (p?.shadow ? (({ shadow, ...rest }) => rest)(p) : p)) : n.text;
  return { ...n, text, opacity: 1, through: fill };
}

/** Un fondo visto a través de los textos de unos nodos: una copia de cada uno que solo deja pasar `fill` por sus letras. */
function throughText(nodes, fill, dx = 0, dy = 0) {
  return nodes.flatMap((n) => {
    if (n.type === "text") return [seenThrough(n, { ...fill, x: fill.x - dx, y: fill.y - dy })];
    // Lo que se mueve o se funde por su cuenta no cuenta, como en Chrome.
    const still = n.type === "group" && !["rotate", "matrix", "blur", "filter", "backdrop", "blend", "mask", "matte", "grade", "chromaKey"].some((k) => n[k]) && (n.scale ?? 1) === 1 && (n.opacity ?? 1) === 1;
    if (!still) return [];
    const [x, y] = [n.x ?? 0, n.y ?? 0];
    const children = throughText([].concat(n.children), fill, dx + x, dy + y);
    return children.length ? [{ ...n, children }] : [];
  });
}

/**
 * Chrome pone cada línea base en un píxel entero de la página. Un texto cuya caja empieza en `y0`, en un elemento que está en `page`
 * -> dónde empieza de verdad y, si sus líneas no miden un número entero de píxeles, `snap`: la fracción de píxel que tiene que
 * contar el motor al redondear cada una.
 */
function onPixel(page, y0, { lines, lh, height }) {
  const ratio = css.pixelRatio();
  const whole = (v) => Math.abs(v * ratio - Math.round(v * ratio)) < 1e-3;
  if (lines === 1 || (whole(lh) && whole(height))) return { top: css.toPixel(page + y0) - page };
  const y = css.inPixels(page + y0, Math.floor);
  // En 1/64 de píxel, como Chrome. Al moverse, el texto solo cambia cuando salta alguna línea: así se pinta lo justo.
  const units = (v) => Math.floor(v * ratio * 64 + 1e-3);
  const [from, line] = [units(page + y0 - y), units(lh)];
  const jumps = Array.from({ length: lines }, (_, i) => (((32 - i * line) % 64) + 64) % 64);
  const same = Math.abs(lines * lh - height) < 0.05;
  return { top: y - page, snap: (same ? Math.max(0, ...jumps.filter((j) => j <= from)) : from) / 64 / ratio };
}

function textNode(b, x, y, W, H, texts, opts, at = { L: 0, T: 0 }, stack = null) {
  if (!b.text) return [];
  const hidden = b.ts.visibility !== "visible";
  if (hidden && !b.runs) return [];
  const m = measureText(b, texts, nowrap(b.ts) && !breaking(b).ellipsis ? null : W);
  const fill = fillOf(b.ts);
  const [r, g, bl, a] = css.color(fill);
  // Una línea que no cabe empieza por la izquierda, diga lo que diga text-align.
  const align = !m.wraps && m.width > W + 0.01 && W > 0 ? "left" : alignOf(b.ts);
  const left = at.L + x;
  const cx = m.wraps ? left + W / 2 : align === "center" ? left + W / 2 : align === "right" ? left + W - m.width / 2 : left + m.width / 2;
  // Esquina de la caja del texto. El motor redondea su tamaño hacia arriba y la centra en (x, y).
  const [x0, y0] = [m.wraps ? left : cx - m.width / 2, at.T + y];
  const { top, snap } = onPixel(b.page[1], y0, m);
  const center = { x: x0 + Math.ceil(m.wraps ? round2(W) : m.width) / 2, y: top + Math.ceil(m.height) / 2 };
  const node = { type: "text", ...center, ...(snap != null && { snap }), color: hex([r, g, bl]), lineHeight: m.lh, opacity: a, ...textProps(b) };
  node.measured = [m.wraps ? W : m.width, m.height]; // lo que ocupa, sin sombras (ver overlaps en extent.mjs)
  const { textShadow: shadow, lines = [] } = b.ts;
  if (shadow.length) node.shadow = shadow.map((s) => (s.color == null && fill !== b.ts.color ? { ...s, color: b.ts.color } : s));
  if (lines.length) node.decoration = linesOf(lines, b.ts);
  // El alfa del color es solo de las letras: ni la sombra, ni el trazo, ni una línea de otro color lo llevan.
  if (a < 1 && (shadow.length || lines.length || node.stroke)) Object.assign(node, { color: fill, opacity: 1 });
  let seen = false; // si se ve algún trozo
  if (b.runs) {
    // Cada trozo lleva su color con su alfa; la opacidad del nodo es de todos.
    node.opacity = 1;
    node.text = node.text.map((p, i) => {
      const run = b.runs[i];
      if (run.box) return p;
      if (run.ts.visibility !== "visible") return { ...p, opacity: 0, shadow: [], decoration: undefined };
      const own = (run.ts.lines ?? []).slice(lines.length);
      const [ink, edge] = [fillOf(run.ts), strokeOf(run.ts)];
      const c = css.color(ink);
      if (ink !== fill || c[3] < 1) p.color = `rgba(${c.join(", ")})`;
      if (run.opacity !== 1) p.opacity = run.opacity;
      if (run.ts.textShadow !== shadow) p.shadow = run.ts.textShadow;
      if (own.length) p.decoration = linesOf(own, run.ts);
      if (JSON.stringify(edge) !== JSON.stringify(node.stroke ?? null)) p.stroke = edge ?? { width: 0, color: "transparent" };
      seen ||= c[3] > 0 || run.ts.textShadow.length > 0 || lines.length > 0 || own.length > 0 || edge != null;
      return Object.keys(p).length > 1 ? p : p.text;
    });
    if (!seen) node.opacity = 0;
  }
  const boxes = [];
  let hole = 0;
  for (const r of b.runs ?? []) {
    if (!r.box) continue;
    const at = m.boxes[hole++];
    if (at === null && m.extra) continue; // cae en lo que se recorta
    const [bx, by] = at ?? [0, 0];
    // El motor da dónde empieza el tramo: la caja va detrás de los huecos que abren sus <span>.
    Object.assign(r.box, { corner: [x0 + bx + (r.pad?.[0] ?? 0), y0 + by], pageAt: b.page, view: b.looks });
    const layer = r.box.layer && stack && { z: r.box.layer.z, turn: opts.turn++ };
    const group = { type: "group", opacity: r.opacity, isolate: "auto", children: emit(r.box, 0, texts, opts) };
    if (layer) stack.push(Object.assign(layer, { nodes: [group] }));
    else boxes.push(group);
  }
  if (m.wraps) Object.assign(node, { maxWidth: round2(W), textAlign: align });
  if (m.extra) Object.assign(node, m.extra);
  if (!m.wraps && m.extra) node.textAlign = align;
  else if (b.text.includes("\n")) node.textAlign = align; // líneas por saltos explícitos: se alinean entre sí
  boxes.unshift(...inlineBoxes(b, m.parts, x0, y0, node, opts));
  if ((hole || boxes.length) && !b.runs.some((r) => !r.box && r.text.trim())) return boxes;
  const behind = boxes.filter((n) => n.behind);
  return [...behind, node, ...boxes.filter((n) => !n.behind)];
}

/** Líneas de text-decoration para un nodo text (o un trozo) con el estilo `ts`: solo dicen lo que no es suyo. */
const linesOf = (lines, ts) =>
  lines.map(({ color, size, ...d }) => ({ ...d, ...(color !== fillOf(ts) && { color }), ...(size !== ts.fontSize && { size }) }));

/**
 * Fondo, borde y sombra de los elementos en línea con caja, detrás del texto: del ascendente al descendente de su letra. Uno
 * partido en líneas es una sola caja cortada (`box-decoration-break: slice`), así que cada línea enseña su parte. `text`: el
 * nodo del texto, para los fondos que solo se ven a través de sus letras.
 */
function inlineBoxes(b, parts, x0, y0, text, opts) {
  const { warn } = opts;
  const runs = b.runs ?? [];
  const wraps = [...new Set(runs.flatMap((r) => r.wraps))];
  const sum = (list, side) => list.reduce((n, w) => n + w.margin[side] + w.inset[side], 0);
  return wraps.flatMap((w) => {
    const mine = parts.filter(([i]) => runs[i]?.wraps.includes(w));
    if (!mine.length) return [];
    const same = (r) => !r.box && r.ts.fontSize === w.ts.fontSize && r.ts.fontFamily === w.ts.fontFamily && r.ts.fontWeight === w.ts.fontWeight;
    const [, , , , up, down] = mine.find(([i]) => same(runs[i])) ?? mine[0];
    const rows = [...new Set(mine.map((p) => p[3]))].map((base, k, all) => {
      const row = mine.filter((p) => p[3] === base);
      let [left, right] = [Math.min(...row.map((p) => p[1])), Math.max(...row.map((p) => p[2]))];
      // Los huecos de los elementos de fuera que empiezan (o acaban) en el mismo trozo quedan fuera de este.
      const outer = (list) => list.slice(0, list.indexOf(w));
      if (k === 0) left += sum(outer(runs[mine[0][0]].opens), "Left") + w.margin.Left;
      if (k === all.length - 1) right -= sum(outer(runs[mine.at(-1)[0]].closes), "Right") + w.margin.Right;
      return { base, left: css.toPixel(x0 + left), right: css.toPixel(x0 + right) };
    });
    const total = rows.reduce((n, r) => n + r.right - r.left, 0);
    const upright = (base) => css.pixelSpan(y0 + base - up - w.inset.Top, up + down + w.inset.Top + w.inset.Bottom);
    const [, height] = upright(rows[0].base);
    if (w.ts.visibility !== "visible") return [];
    const { behind, front, through } = paint(w, total, height, radiusOf(w, total, height, warn), opts);
    const drawn = [...behind, ...front];
    if (!drawn.length && !through.length) return [];
    let used = 0;
    return rows.map((r, k) => {
      const [x, y] = [r.left - used, upright(r.base)[0]];
      used += r.right - r.left;
      const nodes = drawn.map((n) => ({ ...n, x: x + n.x, y: y + n.y }));
      if (through.length) {
        // Solo cuentan sus letras; los demás trozos guardan el sitio.
        const own = text.text.map((p, i) => (runs[i].box || runs[i].wraps.includes(w) ? p : { ...(typeof p === "string" ? { text: p } : p), opacity: 0 }));
        nodes.push(...through.map((fill) => seenThrough({ ...text, text: own }, { ...fill, x: x + fill.x, y: y + fill.y })));
      }
      if (rows.length === 1) return { type: "group", behind: true, opacity: w.opacity, children: nodes };
      // Lo que sobresale (la sombra) solo se ve por los extremos de verdad.
      const far = 1e4;
      const [from, to] = [k === 0 ? r.left - far : r.left, k === rows.length - 1 ? r.right + far : r.right];
      return { type: "group", behind: true, opacity: w.opacity, clip: { x: from, y: y - far, width: to - from, height: height + 2 * far }, children: nodes };
    });
  });
}

/** object-fit y object-position -> { fit, position } de un nodo del SDK. */
function fitOf(b, fallback, warn) {
  const s = b.style;
  const out = {};
  if (s.objectFit == null || /^(fill|cover|contain|none|scale-down)$/.test(s.objectFit)) out.fit = s.objectFit ?? fallback;
  else {
    warn(`objectFit ${s.objectFit} is not supported`);
    out.fit = fallback;
  }
  if (s.objectPosition != null && out.fit !== "fill") {
    try {
      out.position = look.positionOf(s.objectPosition, b.ts);
    } catch (e) {
      warn(`objectPosition: ${e.message}`);
    }
  }
  return out;
}

/** Dónde se pinta un contenido (una imagen, un vídeo...) de w x h en (x, y): de píxel a píxel. */
function inPlace(x, y, w, h) {
  const [[left, width], [top, height]] = [css.pixelSpan(x, w), css.pixelSpan(y, h)];
  return { x: left, y: top, width, height };
}

function videoNode(b, [x, y, w, h], radius, { warn }) {
  const { media, props } = b.host;
  if (!w || !h) warn("<Video> needs a width and height (for example style={{ width: '100%', height: '100%' }})");
  const kept = { ...(props.transparent === false && { transparent: false }), ...(props.toneMapped === false && { toneMapped: false }), ...(props.smooth && { smooth: true }), ...(props.stabilize && { stabilize: props.stabilize }), ...(props.reframe && { reframe: props.reframe }) };
  return { type: "video", src: props.src, ...inPlace(x, y, w, h), radius, ...fitOf(b, "contain", warn), ...kept, from: media.start, durationInFrames: media.end - media.start, startFrom: media.startFromSec, playbackRate: media.rate, ...(media.at != null && { at: media.at }), ...(media.slack && { slack: media.slack }), ...sound(b, warn) };
}

function imageNode(b, [x, y, w, h], radius, { warn, sizeOf }) {
  if (!w || !h) warn("<Img> needs a width and height");
  const { src, steady, centre } = b.host.props; // los de un vídeo congelado con stabilize o con reframe
  const node = { type: "image", src, ...inPlace(x, y, w, h), radius };
  const { fit, position } = centre && w && h ? reframed(node, sizeOf(src), centre) : fitOf(b, "fill", warn);
  if (steady && w && h) return steadied({ ...node, fit, position }, sizeOf(src), steady);
  if (fit === "fill" || !w || !h) return node;
  const natural = sizeOf(src);
  if (!natural) return { ...node, fit, ...(position && { position }) };
  const tile = fitted(fit, position, w, h, natural);
  const { x: left, y: top, ...size } = look.snapped({ ...tile, x: x + tile.x, y: y + tile.y });
  return { ...node, tile: { ...size, x: left - node.x, y: top - node.y } };
}

/** Un <canvas>: lo que han pintado los efectos del proyecto, o la biblioteca que lo lleva (`media.paint`), como un mapa de bits. */
function canvasNode(b, [x, y, w, h], radius, { warn, scale }) {
  const { paint, fluid } = b.host.media ?? {};
  if (!paint || !(w > 0 && h > 0)) return [];
  // `fluid`: tiene los píxeles que ocupa en la salida. Los demás, los suyos: si la salida es mayor, los amplía el motor.
  const own = canvasSize(b.host);
  const spot = inPlace(x, y, w, h);
  const [pixelWidth, pixelHeight] = fluid ? [spot.width, spot.height].map((v) => Math.max(1, Math.round(v * scale))) : [own.w, own.h];
  const { fit, position } = fitOf(b, "fill", warn);
  // Se pinta al compilar el fotograma, no aquí: el layout puede dar varias vueltas.
  const node = { type: "bitmap", data: () => authored(b.host.owner, () => paint(pixelWidth, pixelHeight, scale)), pixelWidth, pixelHeight, ...spot, radius };
  if (fit === "fill" || fluid) return [node];
  const inside = { ...node, ...fitted(fit, position, w, h, own), radius: 0 };
  return [{ type: "group", x: node.x, y: node.y, clip: { x: 0, y: 0, width: node.width, height: node.height, radius }, children: [inside] }];
}

function frameNode(b, [x, y, w, h], radius, { scale, pages, tell }) {
  if (!(w > 0 && h > 0)) return [];
  let colorScheme;
  for (let p = b; p && colorScheme == null; p = p.parent) colorScheme = p.style.colorScheme;
  // Los avisos de la foto llegan cuando este fotograma ya está colocado.
  return pageNode(b.host, inPlace(x, y, w, h), radius, { pages, scale, colorScheme, say: (m) => tell(m, b.host.owner) });
}

/** Un <svg>: Chrome pinta su contenido desde un píxel entero. */
function svgNode(b, [x, y, w, h], radius, warn) {
  const [width, height] = [round2(w), round2(h)];
  if (!(width > 0 && height > 0)) return [];
  const { style } = b;
  const shown = [style.overflow ?? b.host.props.overflow, style.overflowX, style.overflowY].some((v) => /^visible\b/.test(v));
  // `draw`: lo de dentro depende de lo que mida la caja (rough-notation.mjs).
  const { draw, ...props } = b.host.props;
  const host = draw ? { ...b.host, props, children: draw(width, height) } : b.host;
  const node = { type: "svg", svg: svgMarkup(host, { ts: b.ts, width, height, warn }), x: css.toPixel(x), y: css.toPixel(y), width, height };
  return [{ ...node, ...(shown ? { overflow: true } : look.isRound(radius) && { radius }) }];
}

/** Sonido de un <Audio> o un <Video> en este fotograma: solo se oye en los fotogramas en los que está. */
function sound(b, warn) {
  const { media, props } = b.host;
  const tag = b.host.type === "video" ? "Video" : "Audio";
  if (media.unknownLoop) warn(`<${tag} loop> plays once: the duration of ${props.src} could not be read`);
  if (media.muted) return null;
  if ((props.toneFrequency ?? 1) !== 1) warn(`<${tag} toneFrequency> is not supported yet: the pitch does not change`);
  if (props.audioStreamIndex) warn(`<${tag} audioStreamIndex> is not supported yet: the first audio track plays`);
  return { volume: media.volume, preservePitch: media.preservePitch, whileShown: true, ...soundProps(props) };
}

function audioNode(b, { fps, warn }) {
  const { media, props } = b.host;
  const heard = sound(b, warn);
  if (!heard) return [];
  return [{ type: "audio", src: props.src, from: media.start, startFrom: media.startFromSec, durationInSeconds: (media.end - media.start) / fps, playbackRate: media.rate, ...(media.at != null && { at: media.at }), ...heard }];
}
