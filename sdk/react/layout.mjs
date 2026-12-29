// Layout de un fotograma: nodos anfitrión (div, img, video, audio, texto) con estilos CSS -> flexbox con Yoga -> nodos
// del SDK (rect, text, image, video, audio, group). Los textos se miden con el mismo rasterizador que los pinta
// (`fullgpu-render --measure`), en rondas: Yoga pide tamaños, los que faltan se miden y se vuelve a calcular.
// Lo que el motor no sabe pintar se avisa una vez por `warn` y se omite.
import Yoga, { Align, Direction, Display, Edge, FlexDirection, Gutter, Justify, MeasureMode, PositionType, Wrap } from "yoga-layout";
import * as css from "./css.mjs";
import { SVG_STYLE, svgMarkup, svgSize } from "./svg.mjs";
import { measureSpec, HOLE } from "../compose.mjs";

const ROOT_TEXT = { color: "#000000", fontFamily: '"Times New Roman", serif', fontSize: 16, fontStyle: "normal", fontWeight: 400, letterSpacing: 0, lineHeight: "normal", textAlign: "left", textShadow: [], textTransform: "none", textUnderlineOffset: null, whiteSpace: "normal" };
const INHERITED = Object.keys(ROOT_TEXT);
// Hoja de estilos del navegador para las etiquetas que más se usan en vídeos.
export const UA = {
  h1: { fontSize: "2em", fontWeight: 700, marginTop: "0.67em", marginBottom: "0.67em" },
  h2: { fontSize: "1.5em", fontWeight: 700, marginTop: "0.83em", marginBottom: "0.83em" },
  h3: { fontSize: "1.17em", fontWeight: 700, marginTop: "1em", marginBottom: "1em" },
  p: { marginTop: "1em", marginBottom: "1em" },
  strong: { fontWeight: 700 },
  b: { fontWeight: 700 },
  em: { fontStyle: "italic" },
  i: { fontStyle: "italic" },
  small: { fontSize: `${1 / 1.2}em` },
  code: { fontFamily: "monospace" },
  u: { textDecorationLine: "underline" },
  ins: { textDecorationLine: "underline" },
  s: { textDecorationLine: "line-through" },
  del: { textDecorationLine: "line-through" },
  mark: { backgroundColor: "#ffff00", color: "#000000" },
};
const INLINE = new Set(["span", "strong", "b", "em", "i", "a", "small", "code", "u", "ins", "s", "del", "mark", "sup", "sub", "label", "br"]);
// Etiquetas en línea cuyo aspecto por defecto (más pequeñas, más altas o más bajas) no se sabe pintar.
const INLINE_LOOK = new Set(["sup", "sub"]);
const LAYOUT_PROPS = new Set([
  "display", "position", "top", "left", "right", "bottom", "inset", "width", "height", "minWidth", "minHeight", "maxWidth", "maxHeight",
  "margin", "marginTop", "marginRight", "marginBottom", "marginLeft", "marginInline", "marginBlock",
  "padding", "paddingTop", "paddingRight", "paddingBottom", "paddingLeft", "paddingInline", "paddingBlock",
  "flex", "flexGrow", "flexShrink", "flexBasis", "flexDirection", "flexWrap", "justifyContent", "alignItems", "alignSelf", "alignContent",
  "gap", "rowGap", "columnGap", "aspectRatio", "overflow", "boxSizing", "verticalAlign",
]);
const DECORATION = ["textDecoration", "textDecorationLine", "textDecorationColor", "textDecorationStyle", "textDecorationThickness"];
const PAINT_PROPS = new Set([
  "background", "backgroundColor", "backgroundImage", "borderRadius", "boxShadow", "border", "borderWidth", "borderColor", "borderStyle",
  "opacity", "transform", "transformOrigin", "rotate", "filter", "objectFit", "font", "zIndex", "pointerEvents", "userSelect", "willChange", "overflowX", "overflowY", "clipPath", "mask", "maskImage", "WebkitMask", "WebkitMaskImage", ...DECORATION, ...INHERITED,
]);

// Lo que se aplica a un trozo dentro de una línea de texto, y lo que ahí no cambia nada.
const INLINE_PROPS = new Set(["font", "opacity", "display", "position", "textAlign", "zIndex", "pointerEvents", "userSelect", "willChange", ...DECORATION, ...INHERITED]);
// Lo que da una caja a un elemento en línea: su fondo y su borde van detrás de sus letras, y sus huecos las separan de las demás.
const INLINE_BOX = [/^(margin|padding)(Top|Right|Bottom|Left|Inline|Block)?$/, /^background(Color|Image)?$/, /^border(Radius|Width|Color|Style)?$/, /^boxShadow$/];
const isBoxProp = (k) => INLINE_BOX.some((r) => r.test(k));

const TRANSFORMS = new Set(["transform", "transformOrigin", "rotate"]);

/** Propiedades de `style` que el layout lee; el resto se avisa como no soportado. */
export const SUPPORTED_STYLE = [...LAYOUT_PROPS, ...PAINT_PROPS];

const caches = new WeakMap();
const ROUNDS = 20;

/**
 * Calcula el layout de un fotograma y devuelve nodos del SDK.
 * `measure(specs)` -> Promise<[{ width, lines, normalLineHeight }]> para specs { text, fontSize, weight, font, maxWidth? }.
 * Con cursiva, espaciado o trozos, la spec es la de `textSpec` (sin colores) y la respuesta trae además `height`,
 * `baseline` (de la última línea) y `boxes` (dónde queda cada hueco).
 * `text`: estilo de texto que la página da a la composición (letra, color...). `scale`: cuánto se amplía la salida.
 */
export async function layoutFrame(host, { width, height, fps, measure, warn = () => {}, text, scale = 1 }) {
  if (!caches.has(measure)) caches.set(measure, new Map());
  const texts = new TextCache(measure, caches.get(measure), warn);
  const root = { kind: "element", tag: "#root", style: { width, height }, tall: true, ts: text ? inherit(ROOT_TEXT, text, warn) : { ...ROOT_TEXT }, children: [] };
  root.children = host.flatMap((n) => box(n, root, warn));
  // Cada nivel de cajas dentro de un texto gasta dos o tres rondas: primero se miden ellas y luego el texto que las lleva.
  for (let round = 0; round < ROUNDS; round++) {
    texts.round++;
    const node = yogaTree(root, texts, warn);
    node.calculateLayout(width, height, Direction.LTR);
    const out = root.children.flatMap((b) => emit(b, 0, texts, { fps, warn, scale }));
    for (const n of [node, ...texts.inline.splice(0)]) n.freeRecursive();
    if (!(await texts.flush())) return out;
  }
  throw new Error(`text layout did not settle after ${ROUNDS} measuring rounds`);
}

/** Tamaño { width, height } de un elemento suelto, tan ancho como su contenido. `measure(specs)` responde sin esperar. */
export function sizeOf(host, { measure, warn = () => {} }) {
  if (!caches.has(measure)) caches.set(measure, new Map());
  const texts = new TextCache(measure, caches.get(measure), warn);
  const root = { kind: "element", tag: "#root", style: {}, ts: { ...ROOT_TEXT }, children: [] };
  root.children = box(host, root, warn);
  for (let round = 0; round < ROUNDS; round++) {
    texts.round++;
    const node = yogaTree(root, texts, warn);
    node.setAlignItems(Align.FlexStart);
    node.calculateLayout(undefined, undefined, Direction.LTR);
    const [b] = root.children;
    const size = { width: b?.node.getComputedWidth() ?? 0, height: b?.node.getComputedHeight() ?? 0 };
    for (const n of [node, ...texts.inline.splice(0)]) n.freeRecursive();
    if (!texts.pending.size) return size;
    const specs = texts.take();
    texts.store(specs, measure(specs));
  }
  throw new Error(`text layout did not settle after ${ROUNDS} measuring rounds`);
}

class TextCache {
  constructor(measure, cache, warn) {
    // inline: árboles de Yoga de las cajas en línea de esta ronda, para liberarlos.
    Object.assign(this, { measure, cache, warn, pending: new Map(), round: 0, inline: [] });
  }
  static guess = (spec) => ({ width: spec.text.length * spec.fontSize * 0.55, lines: 1, normalLineHeight: spec.fontSize * 1.2 });
  static key = (s) => JSON.stringify(s);
  get(spec) {
    const k = TextCache.key(spec);
    if (this.cache.has(k)) return this.cache.get(k);
    this.pending.set(k, spec);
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

function normalize(style = {}, tag) {
  const out = { ...UA[tag] };
  // Un atajo del autor (margin: 0) anula los longhands de la hoja del navegador (marginTop de h1).
  for (const k of ["margin", "padding"]) {
    if (style[k] != null) for (const side of ["Top", "Right", "Bottom", "Left"]) delete out[k + side];
  }
  if (style.textDecoration != null) delete out.textDecorationLine;
  for (const [k, v] of Object.entries(style)) {
    if (v == null) continue;
    if (k === "font") Object.assign(out, css.font(v));
    else if (k === "inset") Object.assign(out, { top: v, right: v, bottom: v, left: v });
    else out[k] = v;
  }
  return out;
}

function inherit(parentTs, style, warn) {
  const ts = { ...parentTs };
  for (const k of INHERITED) {
    if (style[k] == null) continue;
    if (k === "fontSize") {
      const v = css.length(style.fontSize, { fontSize: parentTs.fontSize });
      ts.fontSize = typeof v === "object" ? (parentTs.fontSize * v.percent) / 100 : v;
    } else if (k === "fontWeight") ts.fontWeight = css.fontWeight(style.fontWeight);
    else if (k === "fontStyle") ts.fontStyle = /^(italic|oblique)\b/.test(style.fontStyle) ? "italic" : "normal";
    else if (k === "letterSpacing") {
      try {
        const v = style.letterSpacing === "normal" ? 0 : css.length(style.letterSpacing, { fontSize: ts.fontSize });
        ts.letterSpacing = typeof v === "object" ? (ts.fontSize * v.percent) / 100 : v;
      } catch (e) {
        warn(`letterSpacing: ${e.message}`);
      }
    } else if (k === "lineHeight" && /(em|%)$/.test(style.lineHeight)) ts.lineHeight = `${lineHeightPx({ ...ts, lineHeight: style.lineHeight })}px`; // se hereda ya calculada
    else if (k === "textShadow") {
      try {
        ts.textShadow = css.textShadow(style.textShadow, { fontSize: ts.fontSize });
      } catch (e) {
        warn(`textShadow: ${e.message}`);
      }
    } else ts[k] = style[k];
  }
  ts.lines = decorate(parentTs, ts, style, warn);
  if (style.zIndex != null) warn("zIndex is ignored: elements paint in tree order");
  return ts;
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
    const own = { color: d.color ?? ts.color, size: ts.fontSize, ...(d.thickness != null && { thickness: d.thickness }) };
    return [...lines, ...d.lines.map((line) => ({ line, ...own, ...(line === "underline" && typeof offset === "number" && { offset }) }))];
  } catch (e) {
    warn(`textDecoration: ${e.message}`);
    return lines;
  }
}

// Como en CSS: inline-block (o inline-flex) es una caja dentro de la línea; display: block, flex... o fuera del flujo, una
// caja aparte; y lo demás, un trozo del texto.
const isInlineBox = (style) => /^inline-/.test(style?.display) && !isOut(style);
const isOut = (style) => /^(absolute|fixed)$/.test(style?.position);
const isBlock = (style) => isOut(style) || (style?.display != null && !/^(inline|none)/.test(style.display));
// Un <svg> es como una letra grande: va en la línea salvo que su display diga otra cosa.
const isInlineSvg = (n) => n.type === "svg" && !isBlock(n.props.style);
const isInlineText = (n) => n.type === "#text" || isInlineBox(n.props?.style) || isInlineSvg(n) || (INLINE.has(n.type) && !isBlock(n.props?.style) && n.children.every(isInlineText));

// <br> se marca aparte: con white-space normal los saltos del texto son espacios, pero un <br> siempre parte la línea.
const BR = " ";

/**
 * Trozos { text, ts, opacity, box?, wraps } de unos nodos en línea, en orden y sin tocar los espacios. `box`: caja en línea;
 * `wraps`: los elementos en línea con fondo, borde o huecos que lo envuelven, de fuera adentro.
 */
function collectRuns(nodes, ts, opacity, warn, wraps = [], out = []) {
  for (const n of nodes) {
    if (n.type === "#text" || n.type === "br") {
      out.push({ text: n.type === "br" ? BR : n.text, ts, opacity, wraps });
      continue;
    }
    let style = {};
    try {
      style = normalize(n.props?.style, n.type);
    } catch (e) {
      warn(e.message);
    }
    if (style.display === "none") continue;
    if (isInlineBox(style) || isInlineSvg(n)) {
      const [b] = box(n, { ts, exact: true }, warn);
      out.push({ text: HOLE, ts, opacity, box: b, wraps });
      continue;
    }
    if (INLINE_LOOK.has(n.type)) warn(`<${n.type}> inside a line of text is drawn without its default look`);
    for (const k of Object.keys(style)) {
      if (TRANSFORMS.has(k)) warn(`style.${k} has no effect on an inline <${n.type}>, as in a browser: add display: "inline-block"`);
      else if (isBoxProp(k)) continue;
      else if (!INLINE_PROPS.has(k) || (k === "whiteSpace" && style[k] !== ts.whiteSpace)) {
        const hint = LAYOUT_PROPS.has(k) || PAINT_PROPS.has(k) ? ': add display: "inline-block"' : "";
        warn(`style.${k} on <${n.type}> inside a line of text is not supported yet${hint}`);
      }
    }
    const [own, o] = [{ ...inherit(ts, style, warn), whiteSpace: ts.whiteSpace }, opacity * Number(style.opacity ?? 1)];
    const wrap = Object.keys(style).some(isBoxProp) ? [...wraps, inlineBox(style, own, o, warn)] : wraps;
    collectRuns(n.children, own, o, warn, wrap, out);
  }
  return out;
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
  let border = 0;
  try {
    border = borderOf(style)?.width ?? 0;
  } catch {
    // paint() avisa
  }
  const inset = Object.fromEntries(Object.entries(padding).map(([k, v]) => [k, v + border]));
  return { id: wrapId++, style, ts, opacity, margin, inset };
}

const lookOf = ({ ts, opacity, wraps }) =>
  JSON.stringify([ts.color, ts.fontFamily, ts.fontSize, ts.fontWeight, ts.fontStyle, ts.letterSpacing, ts.lineHeight, ts.textShadow, ts.lines ?? [], opacity, wraps?.map((w) => w.id) ?? []]);

/** Junta los trozos seguidos con el mismo estilo y quita los vacíos. */
function mergeRuns(runs, key) {
  const out = [];
  for (const r of runs) {
    if (!r.text) continue;
    const last = out.at(-1);
    if (last && !last.box && !r.box && key(last) === key(r)) last.text += r.text;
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
function inlineText(nodes, ts, warn) {
  let runs = mergeRuns(collectRuns(nodes, ts, 1, warn), (r) => lookOf(r) + r.ts.textTransform);
  if (ts.whiteSpace === "pre" || ts.whiteSpace === "pre-wrap") runs = runs.map((r) => ({ ...r, text: r.text.split(BR).join("\n") }));
  else runs = collapse(runs);
  runs = mergeRuns(runs.map((r) => ({ ...r, text: caseOf(r.text, r.ts.textTransform) })), lookOf);
  const plain = runs.every((r) => !r.box && lookOf(r) === lookOf({ ts, opacity: 1 }));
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
    const { text } = inlineText([n], parent.ts, warn);
    return text ? [{ kind: "text", text, ts: parent.ts, exact: parent.exact, style: {}, children: [] }] : [];
  }
  let style;
  try {
    style = normalize(n.props.style, n.type);
  } catch (e) {
    warn(e.message);
    style = {};
  }
  if (style.display === "none") return [];
  if (n.type === "audio") return [{ kind: "audio", host: n, style, children: [] }];
  const isSvg = n.type === "svg";
  for (const k of Object.keys(style)) if (!LAYOUT_PROPS.has(k) && !PAINT_PROPS.has(k) && !(isSvg && SVG_STYLE.has(k))) warn(`style.${k} is not supported yet`);
  if (isSvg) {
    const { width, height, ...rest } = style;
    style = { ...svgSize(n.props, style), ...rest };
  }
  const b = { kind: "element", tag: n.type, host: n, style, ts: inherit(parent.ts, style, warn), exact: parent.exact, children: [] };
  if (n.type === "img" || n.type === "video" || n.type === "canvas" || isSvg) return [b];
  b.tall = isTall(style, parent);
  const children = n.children.map((c) => fitSvg(c, b));
  const flex = style.display === "flex" || style.display === "inline-flex";
  if (!flex && children.length && children.every(isInlineText)) {
    Object.assign(b, inlineText(children, b.ts, warn));
    return [b];
  }
  b.children = flex ? children.flatMap((c) => box(c, b, warn)) : flow(children, b, warn);
  return [b];
}

/** Tamaño de un <canvas> en píxeles: es también el que tiene en la página si el CSS no dice otro. */
const canvasPixels = ({ props: { width, height }, media }) => media?.size?.() ?? [Number(width ?? 300) || 300, Number(height ?? 150) || 150];
/** ¿Se sabe el alto de una caja sin mirar lo que lleva? De eso depende que un alto en % de sus hijos valga. */
function isTall(style, parent) {
  if (style.height != null && style.height !== "auto") return !/%$/.test(style.height) || parent.tall;
  if (isOut(style)) return style.top != null && style.bottom != null;
  if (!parent.tall || !/flex$/.test(parent.style.display ?? "")) return false;
  if (/^column/.test(parent.style.flexDirection ?? "")) return parseFloat(style.flexGrow ?? style.flex) > 0;
  return /^(stretch|normal|auto)$/.test(style.alignSelf ?? "auto") && /^(stretch|normal)$/.test(parent.style.alignItems ?? "stretch");
}

/** Un <svg> con el alto en %: el de su caja, que ocupa como un bloque, o el de su proporción si la caja no tiene alto. */
function fitSvg(n, b) {
  const style = n.props?.style;
  if (n.type !== "svg" || !/%$/.test(style?.height)) return n;
  return { ...n, props: { ...n.props, style: b.tall ? { display: "block", ...style } : { ...style, height: "auto" } } };
}

const hasSvg = (n) => n.type === "svg" || n.children.some(hasSvg);

/** Hijos de un bloque: lo que va seguido en línea y lleva algún <svg> forma una línea entre los demás bloques. */
function flow(nodes, b, warn) {
  const out = [];
  let line = [];
  const close = () => {
    if (line.some(hasSvg)) out.push({ kind: "element", tag: "#line", host: { props: {} }, style: {}, ts: b.ts, exact: b.exact, children: [], ...inlineText(line, b.ts, warn) });
    else out.push(...line.flatMap((n) => box(n, b, warn)));
    line = [];
  };
  for (const n of nodes) {
    if (isInlineText(n)) line.push(n);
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

const yLen = (v, ts) => {
  const l = css.length(v, { fontSize: ts.fontSize });
  return typeof l === "object" ? `${l.percent}%` : l;
};

const FLEX_DIR = { row: FlexDirection.Row, column: FlexDirection.Column, "row-reverse": FlexDirection.RowReverse, "column-reverse": FlexDirection.ColumnReverse };
const JUSTIFY = { "flex-start": Justify.FlexStart, start: Justify.FlexStart, center: Justify.Center, "flex-end": Justify.FlexEnd, end: Justify.FlexEnd, "space-between": Justify.SpaceBetween, "space-around": Justify.SpaceAround, "space-evenly": Justify.SpaceEvenly };
const ALIGN = { auto: Align.Auto, "flex-start": Align.FlexStart, start: Align.FlexStart, center: Align.Center, "flex-end": Align.FlexEnd, end: Align.FlexEnd, stretch: Align.Stretch, baseline: Align.Baseline, "space-between": Align.SpaceBetween, "space-around": Align.SpaceAround };
const WRAP = { nowrap: Wrap.NoWrap, wrap: Wrap.Wrap, "wrap-reverse": Wrap.WrapReverse };
const EDGES = { Top: Edge.Top, Right: Edge.Right, Bottom: Edge.Bottom, Left: Edge.Left };

/** margin/padding: atajo de 1-4 valores y longhands (también Inline/Block). */
function boxSides(style, prop) {
  const sides = {};
  if (style[prop] != null) {
    const v = typeof style[prop] === "number" ? [style[prop]] : css.splitTop(String(style[prop]), " ");
    const [t, r = t, b = t, l = r] = v;
    Object.assign(sides, { Top: t, Right: r, Bottom: b, Left: l });
  }
  if (style[`${prop}Inline`] != null) sides.Left = sides.Right = style[`${prop}Inline`];
  if (style[`${prop}Block`] != null) sides.Top = sides.Bottom = style[`${prop}Block`];
  for (const s of Object.keys(EDGES)) if (style[prop + s] != null) sides[s] = style[prop + s];
  return sides;
}

function borderOf(style) {
  const b = css.border(style.border) ?? { width: 0, color: "#000000" };
  if (style.borderWidth != null) b.width = css.length(style.borderWidth);
  if (style.borderColor != null) b.color = style.borderColor;
  if (style.borderStyle === "none") b.width = 0;
  return b.width > 0 ? b : null;
}

function applyStyle(node, b, warn) {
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
  node.setFlexDirection(flex ? FLEX_DIR[s.flexDirection ?? "row"] : FlexDirection.Column);
  node.setFlexShrink(b.parentFlex ? 1 : 0);
  node.setAlignItems(flex ? ALIGN[s.alignItems ?? "stretch"] : Align.Stretch);
  if (flex && s.justifyContent) node.setJustifyContent(JUSTIFY[s.justifyContent]);
  if (s.alignSelf) node.setAlignSelf(ALIGN[s.alignSelf]);
  if (s.alignContent) node.setAlignContent(ALIGN[s.alignContent]);
  if (s.flexWrap) node.setFlexWrap(WRAP[s.flexWrap]);
  if (s.position === "absolute" || s.position === "fixed") node.setPositionType(PositionType.Absolute);
  for (const side of ["top", "right", "bottom", "left"]) {
    if (s[side] != null) set(side, () => node.setPosition(EDGES[side[0].toUpperCase() + side.slice(1)], yLen(s[side], b.ts)));
  }
  for (const [prop, fn] of [["width", "setWidth"], ["height", "setHeight"], ["minWidth", "setMinWidth"], ["minHeight", "setMinHeight"], ["maxWidth", "setMaxWidth"], ["maxHeight", "setMaxHeight"]]) {
    if (s[prop] != null && !(s[prop] === "auto" && prop.startsWith("m"))) set(prop, () => node[fn](yLen(s[prop], b.ts)));
  }
  for (const [side, v] of Object.entries(boxSides(s, "margin"))) {
    set("margin", () => (v === "auto" ? node.setMarginAuto(EDGES[side]) : node.setMargin(EDGES[side], yLen(v, b.ts))));
  }
  for (const [side, v] of Object.entries(boxSides(s, "padding"))) set("padding", () => node.setPadding(EDGES[side], yLen(v, b.ts)));
  set("border", () => {
    const br = borderOf(s);
    if (br) node.setBorder(Edge.All, br.width);
  });
  if (s.flex != null) {
    set("flex", () => {
      const parts = typeof s.flex === "number" ? [s.flex] : String(s.flex).trim().split(/\s+/);
      if (parts[0] === "none") return (node.setFlexGrow(0), node.setFlexShrink(0));
      if (parts[0] === "auto") return (node.setFlexGrow(1), node.setFlexShrink(1), node.setFlexBasis("auto"));
      node.setFlexGrow(Number(parts[0]));
      node.setFlexShrink(parts[1] != null ? Number(parts[1]) : 1);
      node.setFlexBasis(parts[2] != null ? yLen(parts[2], b.ts) : 0);
    });
  }
  if (s.flexGrow != null) node.setFlexGrow(Number(s.flexGrow));
  if (s.flexShrink != null) node.setFlexShrink(Number(s.flexShrink));
  if (s.flexBasis != null) set("flexBasis", () => node.setFlexBasis(yLen(s.flexBasis, b.ts)));
  if (s.gap != null) set("gap", () => node.setGap(Gutter.All, css.length(s.gap)));
  if (s.rowGap != null) set("rowGap", () => node.setGap(Gutter.Row, css.length(s.rowGap)));
  if (s.columnGap != null) set("columnGap", () => node.setGap(Gutter.Column, css.length(s.columnGap)));
  if (s.aspectRatio != null) {
    const [w, h = 1] = String(s.aspectRatio).split("/").map(Number);
    node.setAspectRatio(w / h);
  }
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

/** Propiedades de un nodo text del SDK que deciden su tamaño. Las del texto con estilos incluyen la altura de línea. */
function textProps(b) {
  const { ts, runs } = b;
  const node = { text: b.text, size: ts.fontSize, weight: ts.fontWeight, font: ts.fontFamily };
  if (b.exact) node.exact = true; // dentro de una caja en línea hace falta su línea base
  if (ts.fontStyle === "italic") node.italic = true;
  if (ts.letterSpacing) node.letterSpacing = ts.letterSpacing;
  if (!runs && !node.italic && !node.letterSpacing && !b.exact && !ts.lines?.length) return node;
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
      if (r.ts.letterSpacing !== ts.letterSpacing) p.letterSpacing = r.ts.letterSpacing;
      if (lineHeightOf(r.ts) !== lineHeight) p.lineHeight = lineHeightOf(r.ts);
      return p;
    });
  }
  return { ...node, lineHeight };
}

const nowrap = (ts) => ts.whiteSpace === "nowrap" || ts.whiteSpace === "pre";

const alignOf = (ts) => (ts.textAlign === "start" ? "left" : ts.textAlign === "end" ? "right" : ts.textAlign);

/** Medida de un texto dado el ancho disponible (o sin límite). `boxes`: dónde queda cada caja en línea. */
function measureText(b, texts, maxWidth) {
  const inline = b.runs?.filter((r) => r.box) ?? [];
  for (const r of inline) r.hole = layInline(r.box, maxWidth, texts);
  // La alineación solo cambia dónde quedan las cajas y los fondos: sin ellos no se pide (y no se mide dos veces lo mismo).
  const base = inline.length || b.runs?.some((r) => r.pad) ? { ...measureSpec(textProps(b)), textAlign: alignOf(b.ts) } : (b.spec ??= measureSpec(textProps(b)));
  // Con algo por medir, las cajas pueden no tener aún su tamaño: el texto que las lleva espera a la ronda siguiente.
  const get = (spec) => (inline.length && texts.pending.size ? TextCache.guess(spec) : texts.get(spec));
  const natural = get(base);
  const lh = lineHeightPx(b.ts, natural.normalLineHeight);
  const wraps = maxWidth != null && !nowrap(b.ts) && natural.width > maxWidth + 0.01;
  const res = wraps ? get({ ...base, maxWidth: round2(maxWidth) }) : natural;
  const styled = base.normalLineHeight || base.lineHeight;
  return { styled, width: res.width, lines: res.lines, lh, height: (styled && res.height) || res.lines * lh, wraps, baseline: res.baseline ?? b.ts.fontSize, boxes: res.boxes ?? [], parts: res.parts ?? [] };
}

/** Coloca una caja en línea: tan ancha como su contenido, sin pasar del ancho de la línea. -> [ancho, alto, línea base], con márgenes. */
/** Línea base de una caja en línea de alto `h` según su vertical-align; `base`: la suya. */
function raised(b, h, base, warn) {
  const v = b.style.verticalAlign ?? "baseline";
  if (v === "baseline") return base;
  if (v === "middle") return h / 2 + b.ts.fontSize / 4; // a media altura de una x, que suele ser de medio em
  try {
    return base + css.length(v, { fontSize: b.ts.fontSize });
  } catch {
    warn(`verticalAlign ${v} is not supported yet: the box sits on the baseline`);
    return base;
  }
}

function layInline(b, avail, texts) {
  if (b.round !== texts.round) {
    b.round = texts.round;
    texts.inline.push(yogaTree(b, texts, texts.warn));
  }
  const n = b.node;
  const outer = () => n.getComputedWidth() + n.getComputedMargin(Edge.Left) + n.getComputedMargin(Edge.Right);
  n.calculateLayout(undefined, undefined, Direction.LTR);
  if (avail != null && (outer() > avail + 0.01 || /%$/.test(b.style.width))) n.calculateLayout(avail, undefined, Direction.LTR);
  // Yoga no aplica la proporción a una raíz, y aquí la caja lo es.
  if (b.tag === "svg" && b.style.aspectRatio && b.style.height == null) {
    n.setHeight(n.getComputedWidth() / b.style.aspectRatio);
    n.calculateLayout(avail ?? undefined, undefined, Direction.LTR);
  }
  const top = n.getComputedMargin(Edge.Top);
  const h = top + n.getComputedHeight() + n.getComputedMargin(Edge.Bottom);
  const base = baselineOf(b, texts);
  return [outer(), h, raised(b, h, base == null ? h : top + base, texts.warn)].map(round2);
}

/** Línea base de una caja desde su borde superior: la de su última línea de texto (en flex, la del primer hijo), o null si no tiene. */
function baselineOf(b, texts) {
  const n = b.node;
  if (b.style.overflow != null && b.style.overflow !== "visible") return null;
  const inset = (e) => (b.kind === "text" ? 0 : n.getComputedPadding(e) + n.getComputedBorder(e));
  if (b.text) {
    const m = measureText(b, texts, nowrap(b.ts) ? null : n.getComputedWidth() - inset(Edge.Left) - inset(Edge.Right));
    return inset(Edge.Top) + m.baseline;
  }
  const flow = b.children.filter((c) => c.kind !== "audio" && !isOut(c.style));
  if (!/flex$/.test(b.style.display)) flow.reverse();
  for (const c of flow) {
    const y = baselineOf(c, texts);
    if (y != null) return c.node.getComputedTop() + y;
  }
  return null;
}

function yogaTree(b, texts, warn) {
  const node = Yoga.Node.create(config);
  b.node = node;
  if (b.tag === "#root") {
    node.setWidth(b.style.width);
    node.setHeight(b.style.height);
  } else if (b.kind === "audio") {
    node.setPositionType(PositionType.Absolute);
    node.setDisplay(Display.None);
    return node;
  } else if (b.kind === "text") {
    node.setFlexShrink(b.parentFlex ? 1 : 0);
  } else applyStyle(node, b, warn);

  if (b.kind === "text" || b.text != null) {
    const only = b.runs?.length === 1 ? b.runs[0].box : null;
    const natural = only?.tag === "svg" && /%$/.test(only.style.width) ? parseFloat(only.host.props.width ?? 300) : null;
    node.setMeasureFunc((w, wMode) => {
      // Una caja que se ajusta a un <svg> con el ancho en %: el ancho de su atributo.
      if (natural > 0 && wMode === MeasureMode.AtMost) w = Math.min(w, natural);
      const m = measureText(b, texts, wMode === MeasureMode.Undefined ? null : w);
      const width = wMode === MeasureMode.Exactly ? w : wMode === MeasureMode.AtMost ? Math.min(w, m.width) : m.width;
      return { width, height: m.height };
    });
    return node;
  }
  if (b.tag === "canvas") {
    // Con un solo lado dado, el otro guarda la proporción. Fuera de un flex no se estira.
    const [W, H] = canvasPixels(b.host);
    const is = (mode) => mode === MeasureMode.Exactly;
    node.setMeasureFunc((w, wm, h, hm) => (is(wm) ? { width: w, height: is(hm) ? h : (w * H) / W } : is(hm) ? { width: (h * W) / H, height: h } : { width: W, height: H }));
    if (!b.parentFlex && b.style.alignSelf == null) node.setAlignSelf(Align.FlexStart);
    return node;
  }
  const flex = b.style.display === "flex" || b.style.display === "inline-flex";
  b.children.forEach((c, i) => {
    c.parentFlex = flex;
    node.insertChild(yogaTree(c, texts, warn), i);
  });
  return node;
}

// ---------- 3. Nodos del SDK ----------

const hex = (c) => "#" + c.slice(0, 3).map((v) => Math.round(v).toString(16).padStart(2, "0")).join("");

function origin(v, w, h) {
  const words = { left: "0%", top: "0%", center: "50%", right: "100%", bottom: "100%" };
  const parts = (v == null ? "50% 50%" : String(v)).trim().split(/\s+/).map((p) => words[p] ?? p);
  if (parts.length === 1) parts.push("50%");
  if (["top", "bottom"].includes(String(v).split(/\s+/)[0])) parts.reverse();
  const at = (p, size) => (p.endsWith("%") ? (parseFloat(p) / 100) * size : parseFloat(p));
  return [at(parts[0], w), at(parts[1], h)];
}

function radiusOf(style, w, h, warn) {
  if (style.borderRadius == null) return 0;
  try {
    const first = typeof style.borderRadius === "number" ? style.borderRadius : css.splitTop(String(style.borderRadius), " ")[0];
    const r = css.length(first);
    return typeof r === "object" ? (Math.min(w, h) * r.percent) / 100 : r;
  } catch (e) {
    warn(`borderRadius: ${e.message}`);
    return 0;
  }
}

/** Si todo lo que hay dentro de una caja que recorta la llena sin salirse, así que con heredar su radio basta. */
function filled(b, { x, y, width, height, radius }) {
  if (b.text != null) return false;
  return b.children.every((c) => {
    if (c.kind === "audio") return true;
    if (c.kind === "text") return false;
    const [n, s] = [c.node, c.style];
    const near = [[n.getComputedLeft(), x], [n.getComputedTop(), y], [n.getComputedWidth(), width], [n.getComputedHeight(), height]].every(([a, b]) => Math.abs(a - b) < 0.5);
    const own = s.borderRadius == null || radiusOf(s, width, height, () => {}) >= radius;
    const still = ["transform", "rotate", "boxShadow", "filter", "clipPath"].every((k) => s[k] == null || s[k] === "none");
    return near && own && still && filled(c, { x: 0, y: 0, width, height, radius });
  });
}

/** Pone en el group de una caja su clip-path y su máscara. Devuelve la lista en la que van sus hijos. */
function masked(group, s, W, H, ts, warn) {
  const read = (parse, v) => {
    try {
      return parse(v, W, H, { fontSize: ts?.fontSize });
    } catch (e) {
      warn(e.message);
      return null;
    }
  };
  const cut = read(css.clipPath, s.clipPath);
  const mask = read(css.maskImage, s.maskImage ?? s.WebkitMaskImage ?? s.mask ?? s.WebkitMask);
  if (mask && cut?.mask) {
    // CSS difumina, recorta y luego enmascara.
    const inner = { type: "group", blur: group.blur, ...cut, children: [] };
    Object.assign(group, { blur: 0, mask }).children.push(inner);
    return inner.children;
  }
  Object.assign(group, cut, mask && { mask });
  return group.children;
}

/** Nodos del SDK de una caja; `corners`: el radio que hereda de un padre que la recorta y al que llena (ver filled). */
function emit(b, corners, texts, opts) {
  const { warn } = opts;
  const n = b.node;
  const [L, T, W, H] = [n.getComputedLeft(), n.getComputedTop(), n.getComputedWidth(), n.getComputedHeight()];
  if (b.kind === "audio") return audioNode(b, opts);
  // Dónde está en el lienzo (o en el último ancestro con transform): los <svg> se ajustan ahí al píxel.
  const at = b.at ?? [0, 0];
  b.here = at;
  if (b.kind === "text") return textNode(b, 0, 0, W, H, texts, opts, { L, T });

  const s = b.style;
  let t = { tx: 0, ty: 0, scale: 1, rotate: 0 };
  let blur = 0;
  try {
    // La propiedad rotate se aplica por fuera de transform.
    t = css.transform(s.rotate == null || s.rotate === "none" ? s.transform : `rotate(${s.rotate}) ${s.transform ?? ""}`, W, H);
  } catch (e) {
    warn(e.message);
  }
  try {
    const f = css.filter(s.filter);
    blur = f.blur;
    for (const name of f.unsupported) warn(`filter ${name}() is not supported yet`);
  } catch (e) {
    warn(`filter: ${e.message}`);
  }
  // El grupo gira en torno a su propio origen, la esquina de la caja: se desplaza para que lo fijo sea el transform-origin.
  const [ox, oy] = origin(s.transformOrigin, W, H);
  const a = (t.rotate * Math.PI) / 180;
  const [fx, fy] = [Math.cos(a) * ox - Math.sin(a) * oy, Math.sin(a) * ox + Math.cos(a) * oy];
  const group = { type: "group", x: L + ox + t.tx - t.scale * fx, y: T + oy + t.ty - t.scale * fy, scale: t.scale, rotate: t.rotate, blur, opacity: s.opacity == null ? 1 : Number(s.opacity), children: [] };

  b.here = t.tx || t.ty || t.rotate || t.scale !== 1 ? [0, 0] : [at[0] + L, at[1] + T];

  const kids = masked(group, s, W, H, b.ts, warn);

  const radius = radiusOf(s, W, H, warn) || corners;
  const bw = [Edge.Left, Edge.Top, Edge.Right, Edge.Bottom].map((e) => n.getComputedPadding(e) + n.getComputedBorder(e));
  const content = [bw[0], bw[1], W - bw[0] - bw[2], H - bw[1] - bw[3]];

  if (b.tag === "video" || b.tag === "img") {
    kids.push(b.tag === "video" ? videoNode(b, content, radius, opts) : imageNode(b, content, radius, warn));
    return [group];
  }
  kids.push(...paint(b, W, H, radius, warn));
  if (b.tag === "canvas") {
    kids.push(...canvasNode(b, content, Math.max(0, radius - Math.max(...bw)), opts));
    return [group];
  }
  if (b.tag === "svg") {
    kids.push(...svgNode(b, content, Math.max(0, radius - Math.max(...bw)), warn));
    return [group];
  }
  const hides = ["overflow", "overflowX", "overflowY"].some((k) => s[k] != null && !/^visible\b/.test(s[k]));
  const [bl, bt, br, bb] = [Edge.Left, Edge.Top, Edge.Right, Edge.Bottom].map((e) => n.getComputedBorder(e));
  const pad = { x: bl, y: bt, width: W - bl - br, height: H - bt - bb, radius: Math.max(0, radius - Math.max(bl, bt, br, bb)) };
  // Una caja con esquinas llena de otra (una pantalla con su vídeo) no hace falta recortarla: basta con que herede el radio.
  const inherits = hides ? filled(b, pad) : corners > 0;
  const inner = [];
  if (b.text != null) inner.push(...textNode(b, ...content, texts, opts));
  for (const c of b.children) c.at = b.here;
  for (const c of b.children) inner.push(...emit(c, inherits ? (hides ? pad.radius : corners) : 0, texts, opts));
  if (hides && !inherits && inner.length) kids.push({ type: "group", clip: pad, children: inner });
  else kids.push(...inner);
  return [group];
}

function paint(b, W, H, radius, warn) {
  const s = b.style;
  const out = [];
  let bg = null;
  let shadow = null;
  let border = null;
  try {
    bg = css.background(s.background ?? s.backgroundImage ?? s.backgroundColor);
    if (bg?.color && css.color(bg.color)[3] === 0) bg = null;
  } catch (e) {
    warn(e.message);
  }
  try {
    shadow = css.boxShadow(s.boxShadow);
    if (shadow?.spread) warn("boxShadow spread is not supported yet");
  } catch (e) {
    warn(e.message);
  }
  try {
    border = borderOf(s);
  } catch (e) {
    warn(`border: ${e.message}`);
  }
  if (!bg && !border && !shadow) return out;
  // El fondo ocupa la caja del borde (background-clip: border-box) y el borde es un trazo encima, como en CSS. La sombra
  // se recorta bajo la caja, así que también vale sin fondo.
  const node = { type: "rect", x: 0, y: 0, width: W, height: H, radius: Math.min(radius, W / 2, H / 2), ...(bg ?? (border ? {} : { color: "transparent" })) };
  if (shadow) node.shadow = { x: shadow.x, y: shadow.y, blur: shadow.blur, color: shadow.color, clip: true };
  if (border) node.border = border;
  out.push(node);
  return out;
}

function textNode(b, x, y, W, H, texts, opts, at = { L: 0, T: 0 }) {
  if (!b.text) return [];
  const m = measureText(b, texts, nowrap(b.ts) ? null : W);
  const [r, g, bl, a] = css.color(b.ts.color);
  const align = alignOf(b.ts);
  const left = at.L + x;
  const cx = m.wraps ? left + W / 2 : align === "center" ? left + W / 2 : align === "right" ? left + W - m.width / 2 : left + m.width / 2;
  // Esquina de la caja del texto. El motor redondea su tamaño hacia arriba y la centra en (x, y): con eso en cuenta, un texto
  // con estilos cae en píxeles enteros y no se emborrona (los demás se colocan como siempre).
  const [x0, y0] = [m.wraps ? left : cx - m.width / 2, at.T + y];
  const center = m.styled ? { x: x0 + Math.ceil(m.wraps ? round2(W) : m.width) / 2, y: y0 + Math.ceil(m.height) / 2 } : { x: cx, y: y0 + m.height / 2 };
  const node = { type: "text", ...center, color: hex([r, g, bl]), lineHeight: m.lh, opacity: a, ...textProps(b) };
  const { textShadow: shadow, lines = [] } = b.ts;
  if (shadow.length) node.shadow = shadow;
  if (lines.length) node.decoration = linesOf(lines, b.ts);
  // El alfa del color es solo de las letras: ni la sombra ni una línea de otro color lo llevan.
  if (a < 1 && (shadow.length || lines.length)) Object.assign(node, { color: b.ts.color, opacity: 1 });
  if (b.runs) {
    // Cada trozo lleva su color con su alfa; la opacidad del nodo es de todos.
    node.opacity = 1;
    node.text = node.text.map((p, i) => {
      const run = b.runs[i];
      if (run.box) return p;
      const c = css.color(run.ts.color);
      if (run.ts.color !== b.ts.color || c[3] < 1) p.color = `rgba(${c.join(", ")})`;
      if (run.opacity !== 1) p.opacity = run.opacity;
      if (run.ts.textShadow !== shadow) p.shadow = run.ts.textShadow;
      const own = (run.ts.lines ?? []).slice(lines.length);
      if (own.length) p.decoration = linesOf(own, run.ts);
      return Object.keys(p).length > 1 ? p : p.text;
    });
  }
  const boxes = [];
  for (const r of b.runs ?? []) {
    if (!r.box) continue;
    const [bx, by] = m.boxes[boxes.length] ?? [0, 0];
    const [hx, hy] = [x0 + bx, Math.round(y0 + by)];
    r.box.at = [b.here[0] + hx, b.here[1] + hy];
    boxes.push({ type: "group", x: hx, y: hy, opacity: r.opacity, children: emit(r.box, 0, texts, opts) });
  }
  boxes.unshift(...inlineBoxes(b, m.parts, x0, y0, opts.warn));
  if (boxes.length && !b.runs.some((r) => !r.box && r.text.trim())) return boxes;
  if (m.wraps) Object.assign(node, { maxWidth: round2(W), textAlign: align });
  else if (b.text.includes("\n")) node.textAlign = align; // líneas por saltos explícitos: se alinean entre sí
  const behind = boxes.filter((n) => n.behind);
  return [...behind, node, ...boxes.filter((n) => !n.behind)];
}

/** Líneas de text-decoration para un nodo text (o un trozo) con el estilo `ts`: solo dicen lo que no es suyo. */
const linesOf = (lines, ts) =>
  lines.map(({ color, size, ...d }) => ({ ...d, ...(color !== ts.color && { color }), ...(size !== ts.fontSize && { size }) }));

/**
 * Fondo, borde y sombra de los elementos en línea con caja, detrás del texto: del ascendente al descendente de su letra. Uno
 * partido en líneas es una sola caja cortada (`box-decoration-break: slice`), así que cada línea enseña su parte.
 */
function inlineBoxes(b, parts, x0, y0, warn) {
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
      return { base, left: Math.round(x0 + left), right: Math.round(x0 + right) };
    });
    const total = rows.reduce((n, r) => n + r.right - r.left, 0);
    const height = up + down + w.inset.Top + w.inset.Bottom;
    const drawn = paint(w, total, height, radiusOf(w.style, total, height, warn), warn);
    if (!drawn.length) return [];
    let used = 0;
    return rows.map((r, k) => {
      const [x, y] = [r.left - used, Math.round(y0 + r.base - up - w.inset.Top)];
      used += r.right - r.left;
      const nodes = drawn.map((n) => ({ ...n, x, y }));
      if (rows.length === 1) return { type: "group", behind: true, opacity: w.opacity, children: nodes };
      // Lo que sobresale (la sombra) solo se ve por los extremos de verdad.
      const far = 1e4;
      const [from, to] = [k === 0 ? r.left - far : r.left, k === rows.length - 1 ? r.right + far : r.right];
      return { type: "group", behind: true, opacity: w.opacity, clip: { x: from, y: y - far, width: to - from, height: height + 2 * far }, children: nodes };
    });
  });
}

function videoNode(b, [x, y, w, h], radius, { warn }) {
  const { media, props } = b.host;
  const fit = b.style.objectFit ?? "contain";
  if (!["cover", "fill", "contain"].includes(fit)) warn(`objectFit ${fit} is not supported`);
  if (!w || !h) warn("<Video> needs a width and height (for example style={{ width: '100%', height: '100%' }})");
  return { type: "video", src: props.src, x, y, width: w, height: h, radius, fit, from: media.start, durationInFrames: media.end - media.start, startFrom: media.startFromSec, playbackRate: media.rate, ...sound(b, warn) };
}

function imageNode(b, [x, y, w, h], radius, warn) {
  if (b.style.objectFit && b.style.objectFit !== "fill") warn(`objectFit ${b.style.objectFit} on <Img> is not supported yet: the image is stretched`);
  if (!w || !h) warn("<Img> needs a width and height");
  return { type: "image", src: b.host.props.src, x, y, width: w, height: h, radius };
}

/** Un <canvas>: lo que han pintado los efectos del proyecto, o la biblioteca que lo lleva (`media.paint`), como un mapa de bits. */
function canvasNode(b, [x, y, w, h], radius, { warn, scale }) {
  const { paint, fluid } = b.host.media ?? {};
  if (!paint || !(w > 0 && h > 0)) return [];
  // `fluid`: tiene los píxeles que ocupa en la salida. Los demás, los suyos: si la salida es mayor, los amplía el motor.
  const [pixelWidth, pixelHeight] = fluid ? [w, h].map((v) => Math.max(1, Math.round(v * scale))) : canvasPixels(b.host);
  const fit = b.style.objectFit ?? "fill";
  // Se pinta al compilar el fotograma, no aquí: el layout puede dar varias vueltas.
  const node = { type: "bitmap", data: () => paint(pixelWidth, pixelHeight, scale), pixelWidth, pixelHeight, x, y, width: w, height: h, radius };
  if (fit === "contain" || fit === "scale-down" || fit === "none" || fit === "cover") {
    const [width, height] = [pixelWidth, pixelHeight];
    const k = fit === "none" ? 1 : fit === "cover" ? Math.max(w / width, h / height) : Math.min(w / width, h / height, fit === "scale-down" ? 1 : Infinity);
    const inside = { ...node, x: (w - width * k) / 2, y: (h - height * k) / 2, width: width * k, height: height * k, radius: 0 };
    return [{ type: "group", x, y, clip: { x: 0, y: 0, width: w, height: h, radius }, children: [inside] }];
  }
  if (fit !== "fill") warn(`objectFit ${fit} on <canvas> is not supported`);
  return [node];
}

/** Un <svg>: Chrome pinta su contenido desde un píxel entero. */
function svgNode(b, [x, y, w, h], radius, warn) {
  const [width, height] = [round2(w), round2(h)];
  if (!(width > 0 && height > 0)) return [];
  const { style } = b;
  const shown = [style.overflow ?? b.host.props.overflow, style.overflowX, style.overflowY].some((v) => /^visible\b/.test(v));
  const snapped = (v, i) => v + Math.round(b.here[i] + v) - (b.here[i] + v);
  const node = { type: "svg", svg: svgMarkup(b.host, { ts: b.ts, width, height, warn }), x: snapped(x, 0), y: snapped(y, 1), width, height };
  return [{ ...node, ...(shown ? { overflow: true } : radius > 0 && { radius }) }];
}

/** Sonido de un <Audio> o un <Video> en este fotograma: solo se oye en los fotogramas en los que está. */
function sound(b, warn) {
  const { media, props } = b.host;
  const tag = b.host.type === "video" ? "Video" : "Audio";
  if (media.unknownLoop) warn(`<${tag} loop> plays once: the duration of ${props.src} could not be read`);
  if (media.muted) return null;
  if ((props.toneFrequency ?? 1) !== 1) warn(`<${tag} toneFrequency> is not supported yet: the pitch does not change`);
  if (props.audioStreamIndex) warn(`<${tag} audioStreamIndex> is not supported yet: the first audio track plays`);
  return { volume: media.volume, preservePitch: media.preservePitch, whileShown: true };
}

function audioNode(b, { fps, warn }) {
  const { media, props } = b.host;
  const heard = sound(b, warn);
  if (!heard) return [];
  return [{ type: "audio", src: props.src, from: media.start, startFrom: media.startFromSec, durationInSeconds: (media.end - media.start) / fps, playbackRate: media.rate, ...heard }];
}
