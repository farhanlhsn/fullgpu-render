// Pone en cada nodo anfitrión, en su `style`, lo que le dan las hojas de estilos: el layout lee lo mismo que si se hubiera escrito
// a mano. Resuelve la cascada con el `style` propio, la herencia de var(), los atajos y los ::before y ::after.
//
// Un vídeo repite los mismos elementos en miles de fotogramas, así que nada se busca dos veces: cada elemento distinto (por sus
// etiqueta, clases y ancestros) es un solo `Element` con sus reglas, y su estilo calculado se guarda en el contexto de su padre.
import { toColor } from "../color.mjs";
import { fontWeight, four, isLength } from "./css.mjs";
import { FORM_PROPS, formKey, isForm, partStyle } from "./forms.mjs";
import { FONT_SIZES, LISTS, ROOT_TEXT, uaStyle } from "./layout.mjs";
import { listStyle } from "./lists.mjs";
import { SVG_STYLE } from "./svg.mjs";
import { ATTRIBUTES, cellHints, UA as TABLES } from "./table.mjs";
import { pixels, resolveValue, split, substitute } from "./values.mjs";

const SIDES = ["Top", "Right", "Bottom", "Left"];
const box = (a, b = "") => SIDES.map((s) => a + s + b);
const CORNERS = ["TopLeft", "TopRight", "BottomRight", "BottomLeft"].map((c) => `border${c}Radius`);
const INSET = ["top", "right", "bottom", "left"];
const BACKGROUND = ["Color", "Image", "Position", "Size", "Repeat", "Origin", "Clip", "Attachment"].map((k) => `background${k}`);
const DECORATION = ["Line", "Color", "Style", "Thickness"].map((k) => `textDecoration${k}`);
const FONT = ["fontStyle", "fontVariant", "fontWeight", "fontStretch", "fontSize", "lineHeight", "fontFamily"];
const LIST = ["listStyleType", "listStylePosition", "listStyleImage"];
const OUTLINE = ["outlineWidth", "outlineStyle", "outlineColor"];

/** Lo que anula cada atajo al ponerse encima de otro estilo. */
const RESETS = {
  margin: [...box("margin"), "marginInline", "marginBlock"], marginInline: ["marginLeft", "marginRight"], marginBlock: ["marginTop", "marginBottom"],
  padding: [...box("padding"), "paddingInline", "paddingBlock"], paddingInline: ["paddingLeft", "paddingRight"], paddingBlock: ["paddingTop", "paddingBottom"],
  inset: INSET, insetInline: ["left", "right"], insetBlock: ["top", "bottom"],
  border: ["borderWidth", "borderStyle", "borderColor", ...box("border"), ...["Width", "Style", "Color"].flatMap((k) => box("border", k))],
  ...Object.fromEntries(["Width", "Style", "Color"].map((k) => [`border${k}`, box("border", k)])),
  ...Object.fromEntries(box("border").map((b) => [b, [`${b}Width`, `${b}Style`, `${b}Color`]])),
  borderRadius: CORNERS, background: BACKGROUND, gap: ["rowGap", "columnGap"], overflow: ["overflowX", "overflowY"], textDecoration: DECORATION, font: FONT, listStyle: LIST,
  outline: OUTLINE, WebkitTextStroke: ["WebkitTextStrokeWidth", "WebkitTextStrokeColor"], backgroundPosition: ["backgroundPositionX", "backgroundPositionY"],
  fontVariant: ["fontVariantNumeric", "fontVariantCaps", "fontVariantLigatures"],
  flex: ["flexGrow", "flexShrink", "flexBasis"], flexFlow: ["flexDirection", "flexWrap"], placeItems: ["alignItems", "justifyItems"],
  placeContent: ["alignContent", "justifyContent"], placeSelf: ["alignSelf", "justifySelf"],
  mask: ["maskImage", "maskPosition", "maskSize", "maskRepeat", "maskOrigin", "maskClip", "maskComposite", "maskMode"],
  gridArea: ["gridRow", "gridColumn", "gridRowStart", "gridRowEnd", "gridColumnStart", "gridColumnEnd"], gridRow: ["gridRowStart", "gridRowEnd"],
  gridColumn: ["gridColumnStart", "gridColumnEnd"], gridTemplate: ["gridTemplateRows", "gridTemplateColumns", "gridTemplateAreas"],
  grid: ["gridTemplate", "gridTemplateRows", "gridTemplateColumns", "gridTemplateAreas", "gridAutoRows", "gridAutoColumns", "gridAutoFlow"],
};

/** Propiedades lógicas y nombres viejos -> los que lee el layout (de izquierda a derecha y de arriba abajo). */
const RENAMED = {
  wordWrap: "overflowWrap", gridGap: "gap", gridRowGap: "rowGap", gridColumnGap: "columnGap", inlineSize: "width", blockSize: "height", minInlineSize: "minWidth",
  minBlockSize: "minHeight", maxInlineSize: "maxWidth", maxBlockSize: "maxHeight", overflowInline: "overflowX", overflowBlock: "overflowY",
  borderStartStartRadius: "borderTopLeftRadius", borderStartEndRadius: "borderTopRightRadius", borderEndEndRadius: "borderBottomRightRadius", borderEndStartRadius: "borderBottomLeftRadius",
  WebkitBoxAlign: "alignItems", WebkitBoxPack: "justifyContent", textWrapMode: "textWrap", lineClamp: "WebkitLineClamp",
};
for (const [axis, start, end] of [["Inline", "Left", "Right"], ["Block", "Top", "Bottom"]]) {
  for (const [edge, side] of [["Start", start], ["End", end]]) {
    for (const p of ["margin", "padding"]) RENAMED[p + axis + edge] = p + side;
    RENAMED[`inset${axis}${edge}`] = side.toLowerCase();
    for (const k of ["", "Width", "Style", "Color"]) RENAMED[`border${axis}${edge}${k}`] = `border${side}${k}`;
  }
}
const UNPREFIXED = /^Webkit(Mask.*|BackgroundClip|BackdropFilter|BoxShadow|Transform(Origin)?|Filter|BorderRadius|BoxSizing|ClipPath|TextDecoration.*|Flex.*|AlignItems|JustifyContent|UserSelect|PerspectiveOrigin|Perspective|BackfaceVisibility|FontFeatureSettings|Hyphens)$/;

/** Lo que no cambia un fotograma: nada que avisar. */
const NO_EFFECT = /^(cursor|tabSize|MozTabSize|OTabSize|WebkitTapHighlightColor|(Webkit|Moz|ms)?[tT]extSizeAdjust|WebkitFontSmoothing|MozOsxFontSmoothing|textRendering|appearance|Webkit(Appearance|TouchCallout|OverflowScrolling|UserDrag|PrintColorAdjust)|resize|scroll.*|overscroll.*|touchAction|caretColor|contain.*|orphans|widows|break(Before|After|Inside)|page.*|printColorAdjust|unicodeBidi|speak.*|imeMode|fontDisplay|quotes|WebkitLocale|fieldSizing|interpolateSize|viewTransition.*)$/;

/** Valores que ya son los de cualquier elemento: no se le pasan al layout, que tendría que mirarlos (o avisaría de ellos). */
const INITIAL = {
  ...Object.fromEntries([...box("margin"), ...box("padding")].map((k) => [k, "0px"])),
  ...Object.fromEntries(["maxWidth", "maxHeight", "backgroundImage", "boxShadow", "filter", "backdropFilter", "transform", "translate", "scale", "rotate", "clipPath", "maskImage", "textDecorationLine", "float", "clear", "perspective", "WebkitLineClamp", "listStyleImage", ...box("border", "Style")].map((k) => [k, "none"])),
  ...Object.fromEntries(["minWidth", "minHeight", ...INSET, "zIndex", "flexBasis", "alignSelf", "justifySelf", "aspectRatio", "willChange", "isolation", "columns"].map((k) => [k, "auto"])),
  ...Object.fromEntries(["fontVariant", "fontVariantNumeric", "fontVariantCaps", "fontVariantLigatures", "fontStretch", "fontFeatureSettings", "fontVariationSettings", "fontKerning", "wordBreak", "overflowWrap", "mixBlendMode", "backgroundBlendMode", "alignItems", "alignContent", "justifyContent", "justifyItems", "rowGap", "columnGap"].map((k) => [k, "normal"])),
  fontKerning: "auto", fontOpticalSizing: "auto", backgroundColor: "rgba(0, 0, 0, 0)", opacity: "1", position: "static", boxSizing: "border-box", flexGrow: "0", order: "0", visibility: "visible",
  overflow: "visible", verticalAlign: "baseline", textOverflow: "clip", textWrap: "wrap", listStylePosition: "outside", WebkitTextStrokeWidth: "0px", paintOrder: "normal", objectFit: "fill", hyphens: "manual", direction: "ltr", tableLayout: "auto",
  color: "#000000", fontSize: "16px", fontWeight: "400", fontStyle: "normal", backfaceVisibility: "visible", transformStyle: "flat", wordSpacing: "0px", textIndent: "0px",
};
const MARKER = /^(color|font.*|letterSpacing|textTransform)$/; // lo que se puede decir de un ::marker
const initial = (k) => INITIAL[k] ?? ROOT_TEXT[k] ?? undefined;
/** Funciones de transform que no mueven nada. */
const STILL = /(translate|rotate|skew)[XYZ]?\(\s*0(px|deg|%)?\s*(,\s*0(px|deg|%)?\s*)*\)|scale[XYZ]?\(\s*1\s*(,\s*1\s*)*\)/g;
const same = (a, b) => a === b || (b === "0px" && a === "0") || (b === "rgba(0, 0, 0, 0)" && a === "transparent");

/** Propiedades que se heredan y que un `inherit` puede pedir. */
const INHERITED = new Set([...Object.keys(ROOT_TEXT), "fontStretch", "direction", "fill", "stroke", "strokeWidth"]);
const UNITLESS = new Set(["lineHeight", "opacity", "zIndex", "flex", "flexGrow", "flexShrink", "order", "fontWeight", "fillOpacity", "strokeOpacity", "WebkitLineClamp", "scale"]);

/** Dentro de un <svg> solo cuentan estas; las demás (márgenes, fondos...) no hacen nada en un navegador. */
const IN_SVG = new Set([...SVG_STYLE, "x", "y", "cx", "cy", "r", "rx", "ry", "width", "height", "d", "transform", "transformOrigin", "transformBox", "translate", "rotate", "scale", "display"]);

const NUMBER = /^-?(\d+\.?\d*|\.\d+)$/;
const KEYWORD = /^(inherit|initial|unset|revert|revert-layer)$/i;

// ---------- Declaraciones ----------

const BORDER_STYLES = /^(auto|none|hidden|solid|dashed|dotted|double|groove|ridge|inset|outset)$/i;
/** `1px solid red`, en cualquier orden -> [grosor, estilo, color]. */
function borderParts(v) {
  const parts = split(v, " ");
  const style = parts.find((p) => BORDER_STYLES.test(p));
  const width = parts.find((p) => isLength(p) || /^(thin|medium|thick)$/i.test(p));
  return [width ?? "medium", style ?? "none", parts.find((p) => p !== style && p !== width) ?? "currentcolor"];
}

/** Pone una declaración en `out`, con los atajos deshechos en las propiedades que los forman. Las de después mandan. */
function put(out, name, v) {
  const prop = RENAMED[name] ?? (UNPREFIXED.test(name) ? name[6].toLowerCase() + name.slice(7) : name);
  const set = (names, values) => names.forEach((n, i) => (out.delete(n), out.set(n, typeof values === "string" ? values : values[i])));
  const all = KEYWORD.test(v); // inherit, initial... valen para todas las del atajo
  const each = (names, values) => set(names, all ? v : values());
  const pair = () => (([a, b = a]) => [a, b])(split(v, " "));
  switch (prop) {
    case "all":
      return void (out.clear(), /^revert/i.test(v) || out.set("all", v));
    case "margin":
    case "padding":
      return each(box(prop), () => four(v));
    case "inset":
      return each(INSET, () => four(v));
    case "borderWidth":
    case "borderStyle":
    case "borderColor":
      return each(box("border", prop.slice(6)), () => four(v));
    case "borderRadius":
      return each(CORNERS, () => {
        const [h, w] = split(v, "/").map(four);
        return w ? h.map((r, i) => `${r} ${w[i]}`) : h;
      });
    case "border":
    case "borderTop":
    case "borderRight":
    case "borderBottom":
    case "borderLeft":
    case "borderInline":
    case "borderBlock": {
      const sides = prop === "border" ? box("border") : prop === "borderInline" ? ["borderLeft", "borderRight"] : prop === "borderBlock" ? ["borderTop", "borderBottom"] : [prop];
      const parts = all ? [] : borderParts(v);
      return ["Width", "Style", "Color"].forEach((k, i) => set(sides.map((s) => s + k), all ? v : parts[i]));
    }
    case "outline":
      return each(OUTLINE, () => borderParts(v));
    case "listStyle":
      return each(LIST, () => (({ listStyleType = "disc", listStylePosition = "outside", listStyleImage = "none" }) => [listStyleType, listStylePosition, listStyleImage])(listStyle(v)));
    case "gap":
      return each(["rowGap", "columnGap"], pair);
    case "overflow":
      return each(["overflowX", "overflowY"], pair);
    case "placeItems":
    case "placeContent":
    case "placeSelf":
      return each(RESETS[prop], pair);
    case "flexFlow":
      return each(RESETS.flexFlow, () => (([d, w]) => [d ?? "row", w ?? "nowrap"])([split(v, " ").find((p) => /^(row|column)/.test(p)), split(v, " ").find((p) => /wrap/.test(p))]));
    case "textDecoration":
      return each(DECORATION, () => {
        const parts = split(v, " ");
        const line = parts.filter((p) => /^(underline|overline|line-through|blink|none)$/i.test(p));
        const style = parts.find((p) => /^(solid|double|dotted|dashed|wavy)$/i.test(p));
        const thickness = parts.find((p) => isLength(p) || /^(auto|from-font)$/i.test(p));
        const color = parts.find((p) => !line.includes(p) && p !== style && p !== thickness);
        return [line.join(" ") || "none", color ?? "currentcolor", style ?? "solid", thickness ?? "auto"];
      });
    case "font":
      return each(FONT, () => {
        const parts = split(v.replace(/\s*\/\s*/g, "/"), " ");
        const at = parts.findIndex((p) => /^([.\d]|calc\(|clamp\(|min\(|max\()/i.test(p) && !/^\d{1,4}$/.test(p) || p.split("/")[0] in FONT_SIZES || /^(smaller|larger)\b/.test(p));
        const [size = "medium", line = "normal"] = split(parts[at] ?? "", "/");
        const head = parts.slice(0, Math.max(0, at));
        const pick = (re, spare) => head.find((p) => re.test(p)) ?? spare;
        return [pick(/^(italic|oblique)$/, "normal"), pick(/^small-caps$/, "normal"), pick(/^(\d+|bold|bolder|lighter)$/, "400"), pick(/(condensed|expanded)$/, "normal"), size || "medium", line, parts.slice(at + 1).join(" ")];
      });
    case "background": {
      BACKGROUND.forEach((k) => out.delete(k));
      out.delete("background");
      if (all) return void out.set("backgroundColor", v);
      if (!/(gradient|url|image|element|image-set|cross-fade)\(/i.test(v)) {
        // Un color suelto; lo demás (posición, repetición) no pinta nada sin imagen.
        const color = split(v, " ").find((p) => !isLength(p) && !/^(none|repeat.*|no-repeat|space|round|scroll|fixed|local|center|top|bottom|left|right|cover|contain|auto|\/|(border|padding|content)-box|text)$/i.test(p));
        return void out.set("backgroundColor", color ?? "transparent");
      }
      const alone = split(v, ",").every((l) => l.endsWith(")") && split(l, " ").length === 1 && !/^(rgb|hsl|color)/i.test(l));
      return void out.set(alone ? "backgroundImage" : "background", v);
    }
  }
  const pairs = { marginInline: ["marginLeft", "marginRight"], marginBlock: ["marginTop", "marginBottom"], paddingInline: ["paddingLeft", "paddingRight"], paddingBlock: ["paddingTop", "paddingBottom"], insetInline: ["left", "right"], insetBlock: ["top", "bottom"] }[prop];
  if (pairs) return each(pairs, pair);
  const [, axis, what] = prop.match(/^border(Inline|Block)(Width|Style|Color)$/) ?? [];
  if (axis) return each((axis === "Inline" ? ["Left", "Right"] : ["Top", "Bottom"]).map((s) => `border${s}${what}`), pair);
  for (const k of RESETS[prop] ?? []) out.delete(k);
  set([prop], v);
}

/** Pone `top` encima de `base`: sus atajos anulan lo que cubren. */
function over(base, top) {
  const out = { ...base };
  for (const k in top) {
    if (top[k] == null) continue;
    for (const r of RESETS[k] ?? []) if (!(r in top)) delete out[r];
    delete out[k];
    out[k] = top[k];
  }
  return out;
}

// ---------- Elementos y contextos ----------

let ids = 0;

/** Un elemento para los selectores. */
class Element {
  constructor(node, parent, { index = 1, count = 1, previous = null, uses } = {}) {
    const { props = {} } = node;
    Object.assign(this, { serial: ids++, node, parent, index, count, before: previous, uses, first: index === 1, last: index === count });
    this.tag = node.type.toLowerCase();
    this.id = props.id == null ? null : String(props.id);
    this.classes = new Set(String(props.className ?? props.class ?? "").split(/\s+/).filter(Boolean));
    this.cells = this.tag === "table" ? cellHints(props) : (parent?.cells ?? null);
    this.lists = (parent?.lists ?? 0) + (parent && LISTS.has(parent.tag) ? 1 : 0);
    this.form = isForm(node);
    this.off = Boolean(parent?.off || (this.tag === "fieldset" && props.disabled)); // apaga los controles que lleva dentro
    this.inSvg = parent != null && (parent.tag === "svg" || parent.inSvg) && parent.tag !== "foreignobject";
    this.kids = new Map();
    this.rules = null;
  }
  attr(name) {
    return attribute(this.node.props, name);
  }
  previous() {
    return this.before;
  }
  get empty() {
    return !this.node.children?.length;
  }
  /** Los de debajo y los de al lado solo están con selectores que miran dentro (`uses.inside`). */
  children() {
    return (this.all ??= siblings(this.node.children ?? [], this, this.uses));
  }
  siblings() {
    return this.parent?.children() ?? [this];
  }
}

const isElement = (n) => n.type !== "#text";

function siblings(nodes, parent, uses) {
  const list = nodes.filter(isElement);
  let previous = null;
  return list.map((n, i) => (previous = new Element(n, parent, { index: i + 1, count: list.length, previous, uses })));
}

/** Valor de un atributo de HTML a partir de las props de React, o null si no está. */
function attribute(props = {}, name) {
  let v = props[name];
  if (name === "class") v = props.className ?? v;
  else if (name === "for") v = props.htmlFor ?? v;
  else if (v === undefined) {
    const plain = name.replace(/[-:]/g, "");
    for (const k in props) if (k.toLowerCase() === plain) v = props[k];
  }
  if (v == null || typeof v === "function" || typeof v === "object") return null;
  if (typeof v === "boolean") return /^(data|aria)-/.test(name) ? String(v) : v ? "" : null;
  return String(v);
}

/** Lo que un elemento deja a sus hijos: propiedades propias, tamaño de letra y lo demás que se hereda. `made` guarda los estilos ya calculados. */
class Context {
  constructor(parent, own = {}) {
    Object.assign(this, { vars: parent?.vars ?? Object.create(null), fontSize: parent?.fontSize ?? 16, text: parent?.text ?? {}, style: {} }, own);
    this.made = new Map();
  }
}

const FULL = 20000; // estilos calculados que se guardan antes de empezar de nuevo

export class Styler {
  /** `sheets`: un StyleSheets; `ua(nodo, listas)`: los estilos del navegador para una etiqueta (ver uaStyle). */
  constructor(sheets, { width, height, ua = uaStyle, warn = () => {} }) {
    Object.assign(this, { sheets, ua, warn, env: { width, height, rootFontSize: 16, ch: null }, count: 0, defaults: new WeakMap() });
    // La página en la que Remotion monta la composición.
    let [el, ctx] = [null, new Context(null)];
    this.canvas = null;
    for (const node of [{ type: "html" }, { type: "body" }, { type: "div", props: { id: "video-container" } }, { type: "div", props: { id: "remotion-canvas" } }, { type: "div" }]) {
      el = new Element(node, el, { uses: sheets.uses });
      const made = this.#make(el, ctx, null);
      ctx = made.ctx;
      if (node.type === "html") this.env.rootFontSize = ctx.fontSize;
      const { background, backgroundColor, backgroundImage } = made.style;
      const look = Object.fromEntries(Object.entries({ background, backgroundColor, backgroundImage }).filter(([, v]) => v != null));
      if (!this.canvas && (node.type === "html" || node.type === "body") && Object.keys(look).length) this.canvas = look;
    }
    Object.assign(this, { root: el, rootCtx: ctx });
  }

  /** Estilo de texto que las hojas dan a la página (html, body, :root), para la raíz del layout. */
  get text() {
    const out = {};
    for (const k in this.rootCtx.text) out[k] = this.rootCtx.text[k];
    return out;
  }

  /** Da a cada nodo de un fotograma su estilo (cambia los propios nodos). */
  apply(host) {
    if (this.count > FULL) {
      this.count = 0;
      this.root.kids.clear();
      this.rootCtx.made.clear();
    }
    if (this.sheets.uses.inside) Object.assign(this.root, { node: { type: "div", children: host }, all: null });
    this.#children(host, this.root, this.rootCtx);
    if (!this.canvas) return host;
    const { width, height } = this.env;
    // El fondo de la página queda por debajo de cualquier capa.
    return [{ type: "div", props: { style: { position: "absolute", zIndex: -(2 ** 31), top: 0, left: 0, width, height, ...this.canvas } }, children: [] }, ...host];
  }

  #children(nodes, parent, ctx) {
    const { uses } = this.sheets;
    const fresh = uses.inside ? parent.children() : null;
    const count = uses.last || uses.index ? nodes.filter(isElement).length : 0;
    let index = 0;
    let previous = null;
    for (const n of nodes) {
      if (!isElement(n)) continue;
      const el = fresh ? fresh[index++] : this.#element(n, parent, ++index, count, previous);
      previous = el;
      this.#style(n, el, ctx);
    }
  }

  /** El Element de un nodo: el mismo para todos los que los selectores no pueden distinguir. */
  #element(n, parent, index, count, previous) {
    const { uses } = this.sheets;
    const { props } = n;
    let key = `${n.type}|${props.className ?? props.class ?? ""}|${props.id ?? ""}`;
    for (const a of uses.attributes) {
      const v = a === "class" || a === "id" ? null : attribute(props, a);
      if (v != null) key += `|${a}=${v}`;
    }
    if (n.type === "a" && props.href != null) key += "|link";
    if (isForm(n)) key += `|${formKey(n)}`;
    if (n.type in TABLES) for (const a of ATTRIBUTES) if (props[a] != null) key += `|${a}=${props[a]}`;
    if (uses.index) key += `|${index}/${count}`;
    else {
      if (uses.first && index === 1) key += "|first";
      if (uses.last && index === count) key += "|last";
    }
    if (uses.previous) key += `|${previous?.serial ?? ""}`;
    let el = parent.kids.get(key);
    if (!el) {
      el = new Element(n, parent, { index, count, previous, uses });
      parent.kids.set(key, el);
      this.count++;
    }
    return el;
  }

  #style(n, el, ctx) {
    const inline = n.props.style ?? null;
    // De su `style`, lo que cambia el cálculo: propiedades propias y lo que heredan sus hijos.
    let key = String(el.serial);
    let own = null;
    for (const k in inline) {
      if (inline[k] == null || !(k.startsWith("--") || k === "font" || INHERITED.has(k))) continue;
      (own ??= {})[k] = inline[k];
      key += `|${k}:${inline[k]}`;
    }
    let made = ctx.made.get(key);
    if (!made) {
      made = this.#make(el, ctx, own);
      if (!made.once && !this.sheets.uses.inside) {
        ctx.made.set(key, made);
        this.count++;
      }
    }
    let style = made.style;
    if (inline) {
      style = over(style, this.#inline(inline, made.ctx));
      if (made.urgent) style = over(style, made.urgent);
    }
    n.props.style = style;
    if (style.display === "none" || n.props.dangerouslySetInnerHTML) return;
    this.#children(n.children, el, made.ctx);
    if (made.marker) n.marker = made.marker;
    if (made.parts) n.parts = made.parts;
    if (made.styled) n.styled = true;
    for (const [which, at] of [["before", 0], ["after", Infinity]]) {
      const p = made[which];
      if (p) n.children.splice(at, 0, { type: "span", props: { style: p.style }, children: p.text ? [{ type: "#text", text: p.text, children: [] }] : [] });
    }
  }

  /** El `style` de React sin sus propiedades propias y con los var() puestos (y los rem, si la página cambia su tamaño). */
  #inline(style, ctx) {
    const odd = this.env.rootFontSize === 16 ? /var\(/i : /var\(|\drem\b/i;
    let out = style;
    for (const k in style) {
      const v = style[k];
      const custom = k.startsWith("--");
      if (!custom && !(typeof v === "string" && odd.test(v))) continue;
      if (out === style) out = { ...style };
      delete out[k];
      if (custom) continue;
      const value = substitute(v, (name) => this.#lookup(ctx, name));
      if (value == null || !value.trim()) this.warn(`style.${k}: "${v}" uses a custom property that is not defined`);
      else out[k] = number(k, resolveValue(value.trim(), { ...this.env, fontSize: ctx.fontSize }));
    }
    return out;
  }

  #lookup(ctx, name) {
    const known = this.sheets.properties.get(name);
    if (known && !known.inherits) return ctx.ownVars?.get(name) ?? known.initial;
    return ctx.vars[name] ?? known?.initial;
  }

  /** Propiedades propias (--x) de un elemento, con sus var() resueltos: las hereda quien las lee por prototipo. */
  #vars(decls, ctx) {
    const raw = new Map();
    for (const [k, v] of decls) if (k.startsWith("--")) raw.set(k, String(v));
    if (!raw.size) return { vars: ctx.vars, ownVars: null };
    const vars = Object.create(ctx.vars);
    const done = new Map();
    const busy = new Set();
    const get = (name) => {
      if (!raw.has(name)) return this.#lookup({ vars: ctx.vars }, name);
      if (done.has(name)) return done.get(name) ?? this.sheets.properties.get(name)?.initial;
      if (busy.has(name)) return undefined; // se nombra a sí misma
      busy.add(name);
      const text = raw.get(name);
      const inherits = this.sheets.properties.get(name)?.inherits !== false;
      const v = /^(inherit|unset|revert|revert-layer)$/i.test(text) && (inherits || /^inherit$/i.test(text)) ? ctx.vars[name] : KEYWORD.test(text) ? null : substitute(text, get);
      done.set(name, v ?? null);
      return v ?? this.sheets.properties.get(name)?.initial;
    };
    for (const name of raw.keys()) {
      get(name);
      vars[name] = done.get(name);
    }
    return { vars, ownVars: done };
  }

  /** Calcula el estilo que las hojas dan a un elemento y lo que deja a sus hijos. `inline`: lo que hereda de su `style`. */
  #make(el, ctx, inline) {
    const rules = (el.rules ??= this.sheets.match(el));
    const { style, urgent, own, once } = this.#cascade(rules.own, ctx, inline, el);
    const made = { style, urgent, ctx: own, once };
    if (el.form) {
      // Con un fondo o un borde de una hoja, aunque sea ninguno, un control pierde el aspecto del navegador (ver forms.mjs).
      made.styled = [...(rules.own?.normal ?? []), ...(rules.own?.urgent ?? [])].some(([k]) => /^(background|border)/.test(k));
      for (const which in rules.parts) (made.parts ??= {})[which] = this.#cascade(rules.parts[which], own, null, { ...el, tag: `::${which}`, attr: (a) => el.attr(a) }).style;
    }
    if (/^(img|video|audio|svg|br|canvas|iframe|hr)$/.test(el.tag) || (el.tag === "input" && !/^(checkbox|radio)$/i.test(el.attr("type"))) || el.inSvg) return made;
    for (const which of ["before", "after"]) {
      const r = rules[which];
      if (!r || !(r.normal.some(([k]) => k === "content") || r.urgent.some(([k]) => k === "content"))) continue;
      const p = this.#cascade(r, own, null, { ...el, tag: `::${which}`, attr: (a) => el.attr(a) });
      const { content, ...rest } = p.style;
      const text = this.#content(content, el);
      if (text != null) made[which] = { style: rest, text };
    }
    if (rules.marker && (el.tag === "li" || style.display === "list-item")) {
      made.marker = {};
      for (const [k, v] of Object.entries(this.#cascade(rules.marker, own, null, { ...el, tag: "::marker", attr: (a) => el.attr(a) }).style)) {
        if (MARKER.test(k)) made.marker[k] = v;
        else this.warn(`::marker: ${k} is not supported yet`);
      }
    }
    return made;
  }

  /** `content` de un ::before o ::after -> su texto, o null si no genera nada. */
  #content(v, el) {
    if (v == null || /^(none|normal)$/i.test(v)) return null;
    let text = "";
    for (const part of split(v.replace(/\s*\/\s*(["']).*$/s, ""), " ")) {
      const quoted = part.match(/^(["'])(.*)\1$/s);
      const attr = part.match(/^attr\(\s*([\w-]+)/i);
      if (quoted) text += quoted[2].replace(/\\([\da-f]{1,6})\s?|\\\n|\\(.)/gi, (_, hex, c) => (hex ? String.fromCodePoint(parseInt(hex, 16)) : (c ?? "")));
      else if (attr) text += el.attr(attr[1].toLowerCase()) ?? "";
      else if (/^(open|close)-quote$/i.test(part)) text += /^open/i.test(part) ? "“" : "”";
      else this.warn(`content: ${part.slice(0, 40)} is not supported yet`);
    }
    return text;
  }

  #cascade(rules, parent, inline, el) {
    const { normal = [], urgent = [] } = rules ?? {};
    const own = new Context(parent, this.#vars([...normal, ...Object.entries(inline ?? {}), ...urgent], parent));
    const collect = (decls) => {
      const out = new Map();
      for (const [prop, raw] of decls) {
        if (prop.startsWith("--")) continue;
        // Sin sentido una vez puestos los var(): como si no se hubiera dicho nada, tampoco lo de antes.
        const v = substitute(raw, (name) => this.#lookup(own, name))?.trim();
        put(out, prop, v || "unset");
      }
      return out;
    };
    let once = false;
    const finish = (map, inlineToo) => {
      const r = this.#finish(map, parent, own, el, inlineToo);
      once ||= r.once;
      return r.style;
    };
    const style = finish(collect(urgent.length ? [...normal, ...urgent] : normal), inline);
    const top = urgent.length && inline !== undefined ? finish(collect(urgent), undefined) : null;
    own.style = style;
    return { style, urgent: top && Object.keys(top).length ? top : null, own, once };
  }

  /** Lo que el navegador da a un elemento, con los atajos deshechos como los de las hojas. */
  #defaults(el) {
    const style = el.tag.startsWith("::") ? partStyle(el.tag.slice(2)) : this.ua(el.node, el.lists, el.parent?.off, el.cells);
    if (!style) return {};
    let out = this.defaults.get(style);
    if (!out) {
      const map = new Map();
      for (const [k, v] of Object.entries(style)) if (typeof v === "string") put(map, k, v);
      else map.set(k, v);
      this.defaults.set(style, (out = Object.fromEntries(map)));
    }
    return out;
  }

  /** Propiedades sueltas -> el `style` que lee el layout. Con `inline`, deja en `own` lo que heredan los hijos. */
  #finish(map, parent, own, el, inline) {
    const ua = this.#defaults(el);
    const { rootFontSize } = this.env;
    const out = {};
    let once = false;
    /** inherit, initial... -> un valor, o undefined si basta con no decir nada. */
    const keyword = (k, v) => {
      const word = v.toLowerCase();
      if (word === "inherit" || (word === "unset" && INHERITED.has(k))) {
        if (INHERITED.has(k)) return parent.text[k] ?? (ua[k] != null ? initial(k) : undefined);
        once ||= Object.keys(parent.style).length > 0;
        return parent.style[k] ?? (ua[k] != null ? initial(k) : undefined);
      }
      if (word === "initial") return INHERITED.has(k) || ua[k] != null ? initial(k) : undefined;
      return word === "unset" && ua[k] != null ? initial(k) : undefined;
    };
    const settle = (k) => {
      const v = map.get(k);
      if (v === undefined || typeof v !== "string" || !KEYWORD.test(v)) return v;
      const r = keyword(k, v);
      if (r === undefined) map.delete(k);
      else map.set(k, r);
      return r;
    };

    // `all: unset` quita también lo que el navegador da a la etiqueta.
    if (map.has("all")) {
      map.delete("all");
      for (const k of Object.keys(ua)) if (!map.has(k)) map.set(k, "unset");
      if (!map.has("display")) map.set("display", "inline");
    }

    // Primero la letra, de la que dependen los em de las demás.
    const env = { ...this.env, fontSize: parent.fontSize };
    const sizeOf = (v) => {
      if (typeof v === "number") return v;
      const s = String(v).trim();
      if (s in FONT_SIZES) return FONT_SIZES[s](parent.fontSize);
      if (/^[\d.]+%$/.test(s)) return (parseFloat(s) / 100) * parent.fontSize;
      return pixels(s, env);
    };
    let size = settle("fontSize");
    if (size != null) {
      const px = sizeOf(size);
      if (px != null) map.set("fontSize", (size = px));
    }
    // En `color`, currentcolor es el de fuera.
    const color = settle("color");
    if (color != null && /currentcolor/i.test(color)) {
      const outer = parent.text.color ?? ROOT_TEXT.color;
      const own = /^currentcolor$/i.test(color) ? outer : toColor(color, outer);
      map.set("color", Array.isArray(own) ? `rgba(${own.join(", ")})` : (own ?? color));
    }
    if (inline !== undefined) {
      const mine = { ...inline };
      for (const k in mine) {
        if (typeof mine[k] === "string" && /var\(/i.test(mine[k])) mine[k] = substitute(mine[k], (name) => this.#lookup(own, name)) ?? undefined;
      }
      if (mine.font != null) {
        const parts = new Map();
        put(parts, "font", String(mine.font));
        for (const [k, v] of parts) mine[k] ??= v;
        delete mine.font;
      }
      own.fontSize = sizeOf(mine.fontSize ?? size ?? ua.fontSize ?? parent.fontSize) ?? parent.fontSize;
      env.fontSize = own.fontSize;
      own.text = Object.create(parent.text);
      for (const k of INHERITED) {
        const v = mine[k] ?? map.get(k) ?? ua[k];
        if (v != null && !KEYWORD.test(v)) own.text[k] = k === "fontSize" ? own.fontSize : k === "fontWeight" ? fontWeight(v, parent.text.fontWeight) : v;
      }
    } else env.fontSize = own.fontSize;
    env.rootFontSize = el.tag === "html" ? own.fontSize : rootFontSize;

    for (const k of [...map.keys()]) {
      if (settle(k) === undefined) map.delete(k);
    }
    for (const [k, raw] of map) {
      if (NO_EFFECT.test(k) && !(el.form && FORM_PROPS.has(k))) continue;
      const where = `<${el.tag}${el.classes?.size ? ` class="${[...el.classes].slice(0, 3).join(" ")}"` : ""}>`;
      if (/^(Webkit)?(animation|transition)/.test(k)) {
        if (/^(Webkit)?(animation|animationName)$/.test(k) && raw !== "none") this.warn(`CSS animations do not run (${where}): animate from useCurrentFrame()`);
        if (/^(Webkit)?(transition|transitionProperty)$/.test(k) && !/^(none|all)\b(?!.*[1-9])/.test(raw)) this.warn(`CSS transitions do nothing in a video (${where}): animate from useCurrentFrame()`);
        continue;
      }
      if (el.inSvg && !IN_SVG.has(k) && k !== "textDecorationLine") continue;
      let v = raw;
      if (typeof v === "string") {
        v = k === "content" ? v : k === "fontFamily" ? v.replace(/\s+/g, " ") : resolveValue(v, env);
        if (!/["']/.test(v)) v = v.replace(/\s+/g, " ").trim();
        if (k === "fill" || k === "stroke") v = v.replace(/^currentcolor$/i, "currentColor"); // como lo escribe SVG
        if (k === "boxShadow" || (k === "textShadow" && v !== "none")) v = shadows(v);
        if (k === "scale" || k === "transform") v = v.replace(/(?<=^|[\s(,])(-?[\d.]+)%/g, (all, n, at, s) => (k === "scale" || /scale[XYZ3d]*\([^)]*$/.test(s.slice(0, at)) ? String(Number((n / 100).toFixed(6))) : all));
        if (k === "transform") v = v.replace(STILL, "").trim() || "none"; // Tailwind 3 los pone siempre todos
        if (v === "") continue;
      }
      if (inline !== undefined && ua[k] == null && same(v, INITIAL[k]) && !(INHERITED.has(k) && parent.text[k] != null)) continue;
      out[el.inSvg && k === "textDecorationLine" ? "textDecoration" : k] = number(k, v);
    }
    // Los hijos heredan el valor ya calculado, salvo lo que cambie el style propio.
    if (inline !== undefined) {
      for (const k in out) {
        if (!INHERITED.has(k) || k === "fontSize" || own.text[k] !== map.get(k)) continue;
        const px = /^(letterSpacing|lineHeight|textIndent|wordSpacing|WebkitTextStrokeWidth)$/.test(k) && /(em|%)$/.test(out[k]) ? (/%$/.test(out[k]) ? (parseFloat(out[k]) / 100) * own.fontSize : pixels(out[k], env)) : null;
        own.text[k] = px == null ? out[k] : `${px}px`;
      }
    }
    if (!el.inSvg) collapse(out, ua, inline === undefined);
    return { style: out, once };
  }
}

/** Lo que Remotion pone en su página. No va en ninguna capa: manda sobre las clases de Tailwind 4. */
const PAGE = "* { box-sizing: border-box }";
const MISSING = "stylesheets need the packages postcss and postcss-selector-parser: npm install postcss postcss-selector-parser";

/** Saca de un árbol los <style>: devuelve los nodos que quedan y apunta sus textos en `found`. */
function takeSheets(nodes, found) {
  if (!nodes.some((n) => n.type === "style" || n.type === "link" || n.children?.length)) return nodes;
  return nodes.filter((n) => {
    if (n.type === "link") {
      const { rel, href } = n.props;
      if (/\bstylesheet\b/i.test(rel ?? "") && href && matchMedia(n)) found.push(`@import url(${JSON.stringify(href)});`);
      return false;
    }
    if (n.type !== "style") {
      if (n.children?.length) n.children = takeSheets(n.children, found);
      return true;
    }
    const text = n.props.dangerouslySetInnerHTML?.__html ?? n.children.map((c) => c.text ?? "").join("");
    if (matchMedia(n)) found.push(text);
    return false;
  });
}
const matchMedia = (n) => !/^\s*print\s*$/i.test(n.props.media ?? "");

const usesClasses = (nodes) => nodes.some((n) => n.props?.className || (n.children?.length > 0 && usesClasses(n.children)));
const usesVars = (nodes) => nodes.some((n) => (n.props?.style && Object.entries(n.props.style).some(([k, v]) => k.startsWith("--") || (typeof v === "string" && v.includes("var(")))) || (n.children?.length > 0 && usesVars(n.children)));

/**
 * Prepara los estilos de una composición: devuelve `host -> { host, text }`, que aplica a los nodos de un fotograma la hoja del
 * proyecto (`css`) y los <style> que haya entre ellos. Sin hojas ni var() los deja como están, y no carga nada. Las fuentes de
 * las hojas van a `fonts`, un FontBook. `unstyled()`: se llama una vez si hay clases y ninguna hoja.
 */
export function frameStyles({ css = "", width, height, warn, fonts, unstyled }) {
  const stylers = new Map();
  let lib = null;
  const env = { width, height };
  /** Declara los @font-face de unas hojas y los de las que importan de la web, que solo se leen para eso. */
  const declare = async ({ fontFaces, imports }, StyleSheets) => {
    for (const url of imports) {
      const text = await fonts.stylesheet(url);
      if (text == null) continue;
      const far = new StyleSheets([text], env, warn);
      far.fontFaces.forEach((f) => fonts.addFontFace(f, url.replace(/^\/\//, "https://")));
      if (far.rules.length) warn(`only the fonts of the stylesheet ${url} are used: its rules are ignored`);
    }
    fontFaces.forEach((f) => fonts.addFontFace(f));
  };
  return async (tree) => {
    const found = [];
    const host = takeSheets(tree, found);
    if (unstyled && !css && !found.length && usesClasses(host)) (unstyled(), (unstyled = null));
    if (!css && !found.length && !usesVars(host)) return { host };
    const { StyleSheets } = await (lib ??= import("./stylesheet.mjs").catch((e) => {
      throw e.code === "ERR_MODULE_NOT_FOUND" ? new Error(MISSING) : e;
    }));
    const key = found.join("\n");
    let styler = stylers.get(key);
    if (!styler) {
      if (stylers.size > 20) stylers.clear(); // un <style> distinto en cada fotograma
      const sheets = new StyleSheets([PAGE, css, ...found], env, warn);
      if (fonts) await declare(sheets, StyleSheets);
      stylers.set(key, (styler = new Styler(sheets, { width, height, warn })));
    }
    return { host: styler.apply(host), text: styler.text };
  };
}

const number = (k, v) => (typeof v === "string" && NUMBER.test(v) && (UNITLESS.has(k) || Number(v) === 0) ? Number(v) : v);

/** Las sombras que se ven: las hojas de Tailwind ponen siempre varias transparentes. */
function shadows(v) {
  const seen = split(v, ",").filter((one) => {
    const parts = split(one, " ");
    const color = parts.find((p) => !isLength(p) && p !== "inset");
    if (color && toColor(color)?.[3] === 0) return false;
    return parts.some((p) => isLength(p) && parseFloat(p) !== 0);
  });
  return seen.join(", ") || "none";
}

const WORDS = { thin: "1px", medium: "3px", thick: "5px" };

/**
 * Junta lo de los cuatro lados cuando es igual, y quita los bordes que no se ven. `ua`: lo que el navegador da a la etiqueta, que hay que
 * quitar también. `partial`: son las declaraciones con !important, que van encima de otras: se deja lo que solo dice una parte.
 */
function collapse(out, ua, partial) {
  const read = (names) => names.map((n) => out[n]);
  const equal = (list) => list.every((v) => v === list[0]);
  if (OUTLINE.some((k) => out[k] != null)) {
    const { outlineWidth: w = "3px", outlineStyle: style = "none", outlineColor: c = "currentcolor" } = out;
    for (const k of OUTLINE) delete out[k];
    if (!/^(none|hidden)$/i.test(style) && parseFloat(WORDS[w] ?? w) !== 0) out.outline = `${WORDS[w] ?? w} ${style} ${c}`;
    else {
      if (partial) out.outline = "none";
      delete out.outlineOffset;
    }
  } else if (!partial) delete out.outlineOffset;
  const over = partial || ua.borderTopStyle != null;
  if (box("border", "Width").some((k) => out[k] != null) || box("border", "Style").some((k) => out[k] != null)) {
    const sides = SIDES.map((s) => {
      const [style, width, color] = [["Style", "none"], ["Width", "3px"], ["Color", "currentcolor"]].map(([k, spare]) => out[`border${s}${k}`] ?? ua[`border${s}${k}`] ?? spare);
      return { side: s, style, width: /^(none|hidden)$/i.test(style) ? "0px" : (WORDS[width] ?? (width === 0 ? "0px" : width)), color };
    });
    if (!partial || SIDES.every((s) => out[`border${s}Style`] != null)) {
      for (const k of RESETS.border) delete out[k];
      const seen = sides.filter((s) => parseFloat(s.width) !== 0);
      const alike = equal(sides.map((s) => `${s.width}|${s.style}|${s.color}`));
      if (seen.length && alike) Object.assign(out, { borderWidth: seen[0].width, borderStyle: seen[0].style, borderColor: seen[0].color });
      else {
        if (over) out.border = "none";
        for (const s of seen) out[`border${s.side}`] = `${s.width} ${s.style} ${s.color}`;
      }
    }
  } else if (!over) for (const k of box("border", "Color")) delete out[k]; // un color sin borde
  const corners = read(CORNERS);
  if (corners.every((v) => v != null) && equal(corners)) {
    CORNERS.forEach((k) => delete out[k]);
    if (corners[0] !== 0 && corners[0] !== "0px") out.borderRadius = typeof corners[0] === "string" ? corners[0].replace(" ", " / ") : corners[0];
  } else if (!partial) for (const k of CORNERS) if (out[k] === 0 || out[k] === "0px") delete out[k];
  if (out.overflowX != null && out.overflowX === out.overflowY) {
    if (out.overflowX !== "visible") out.overflow = out.overflowX;
    delete out.overflowX;
    delete out.overflowY;
  }
}
