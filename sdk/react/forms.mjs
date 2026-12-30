// Elementos de formulario: los estilos que les da el navegador y cómo se hacen con cajas normales. `control` cambia un <input>, un
// <select>... por el mismo nodo con lo que Chrome lleva dentro (cajas, textos) y, si el autor no le ha puesto fondo ni borde, con el
// aspecto del navegador: `skin` (fondo y borde) y `art` (la marca, la flecha...). Medidas y colores, de Chrome en un render de Remotion.
import * as css from "./css.mjs";
import { bordersOf } from "./paint.mjs";

const LETTER = {
  color: "#000000", fontFamily: "Arial", fontSize: 13.3333, fontWeight: 400, fontStyle: "normal", lineHeight: "normal", letterSpacing: "normal", wordSpacing: "normal",
  textTransform: "none", textIndent: 0, textShadow: "none", textAlign: "start", fontVariant: "normal", fontVariantNumeric: "normal", fontFeatureSettings: "normal",
};
const INLINE = { display: "inline-block" };
const FAINT = "rgba(118, 118, 118, 0.3)";
const BUTTON = { ...INLINE, ...LETTER, textAlign: "center", padding: "1px 6px", border: "2px outset #000000", backgroundColor: "#efefef" };
const FIELD = { ...INLINE, ...LETTER, padding: "1px 2px", border: "2px inset #767676", backgroundColor: "#ffffff" };
const DATE = { ...FIELD, fontFamily: "monospace", padding: "0 0 0 1px" };
const AREA = { ...FIELD, fontFamily: "monospace", padding: "2px", border: "1px solid #767676", whiteSpace: "pre-wrap", overflowWrap: "break-word" };
const SELECT = { ...INLINE, ...LETTER, border: "1px solid #767676", backgroundColor: "#efefef" };
const LIST = { ...SELECT, backgroundColor: "#ffffff", borderRadius: 2.5, verticalAlign: "text-bottom" };
const BLOCK = { display: "block" };
const NONE = { display: "none" };
// Sin tocar, un control apagado cambia de color, de borde y de fondo.
const off = (style, more) => ({ ...style, border: style.border.replace(/#\w+/, FAINT), ...more });

const STYLES = {
  button: BUTTON, "button off": off(BUTTON, { color: "rgba(16, 16, 16, 0.3)", backgroundColor: "rgba(239, 239, 239, 0.3)" }),
  text: FIELD, "text off": off(FIELD, { color: "#545454", backgroundColor: "rgba(239, 239, 239, 0.3)" }),
  date: DATE, "date off": off(DATE, { color: "#545454", backgroundColor: "rgba(239, 239, 239, 0.3)" }),
  textarea: AREA, "textarea off": off(AREA, { color: "#545454", backgroundColor: "rgba(239, 239, 239, 0.3)" }),
  select: SELECT, "select off": off(SELECT, { color: "#808080", backgroundColor: "rgba(239, 239, 239, 0.3)", opacity: 0.7 }),
  list: LIST, "list off": off(LIST, { color: "#808080", backgroundColor: "rgba(239, 239, 239, 0.3)", opacity: 0.7 }),
  checkbox: { ...INLINE, ...LETTER, margin: "3px 3px 3px 4px" },
  radio: { ...INLINE, ...LETTER, margin: "3px 3px 0 5px" },
  range: { ...INLINE, ...LETTER, margin: "2px" },
  color: { ...INLINE, ...LETTER, width: 50, height: 27, padding: "1px 2px", border: "1px solid #000000", backgroundColor: "#efefef" },
  file: { ...INLINE, ...LETTER, color: null },
  image: { ...INLINE, ...LETTER },
  progress: { ...INLINE, width: "10em", height: "1em", verticalAlign: "-0.2em" },
  meter: { ...INLINE, width: "5em", height: "1em", verticalAlign: "-0.2em" },
  option: { ...BLOCK, padding: "0 2px 1px", minHeight: 16, whiteSpace: "nowrap" },
  optgroup: { ...BLOCK, fontWeight: "bolder" },
  fieldset: { ...BLOCK, margin: "0 2px", border: "2px groove #efefef", padding: "0.35em 0.75em 0.625em", minWidth: "min-content" },
  legend: { ...BLOCK, paddingLeft: 2, paddingRight: 2 },
  details: BLOCK,
  summary: { display: "list-item", listStyleType: "disclosure-closed", listStylePosition: "inside" },
  "summary open": { display: "list-item", listStyleType: "disclosure-open", listStylePosition: "inside" },
  dialog: { ...BLOCK, position: "absolute", left: 0, right: 0, margin: "auto", width: "fit-content", height: "fit-content", padding: "1em", border: "3px solid", backgroundColor: "#ffffff", color: "#000000" },
  hidden: NONE, datalist: NONE, "dialog closed": NONE,
};
STYLES.file = Object.fromEntries(Object.entries(STYLES.file).filter(([, v]) => v != null)); // el color sí lo hereda

const TAGS = new Set(["button", "input", "textarea", "select", "option", "optgroup", "progress", "meter", "fieldset", "legend", "details", "summary", "dialog", "datalist"]);
const TYPES = { search: "text", email: "text", url: "text", tel: "text", password: "text", number: "text", text: "text", submit: "button", reset: "button", button: "button", month: "date", week: "date", time: "date", "datetime-local": "date" };
/** Los que van dentro de una línea de texto, como una caja, aunque digan `display: inline`. */
const BOXES = new Set(["button", "input", "textarea", "select", "progress", "meter"]);
/** Propiedades que solo dicen algo en un control. */
export const FORM_PROPS = new Set(["appearance", "WebkitAppearance", "fieldSizing", "resize"]);
const IDLE = new Set([...FORM_PROPS, "MozAppearance", "cursor", "caretColor", "all", "tabSize", "scrollbarWidth", "touchAction"]);

export const isForm = (n) => TAGS.has(n.type);
const { color: _, ...GRIP } = Object.fromEntries(Object.entries(BUTTON).filter(([k]) => !/^(font|line|letter|word|text(?!Align))|display/.test(k)));
const PARTS = {
  "file-selector-button": GRIP, placeholder: { color: "#757575" }, "-webkit-color-swatch": { border: "1px solid #777777" }, "-webkit-color-swatch-wrapper": { padding: "4px 2px" },
  "-webkit-progress-bar": { backgroundColor: "#808080" }, "-webkit-progress-value": { backgroundColor: "#008000" },
};
/** Estilos del navegador de una parte de un control (`::file-selector-button`...), o undefined. */
export const partStyle = (name) => PARTS[name];

/** Si un control va en la línea de texto (el estilo del navegador aún no está puesto). */
export const isInlineForm = (n) => BOXES.has(n.type) && /^(inline|undefined|null|$)/.test(String(n.props?.style?.display)) && !/^(absolute|fixed)$/.test(n.props?.style?.position) && !(n.type === "input" && kindOf(n) === "hidden");

const typeOf = (n) => String(n.props?.type ?? "text").toLowerCase();
function kindOf(n) {
  if (n.type === "input") {
    const type = typeOf(n);
    return TYPES[type] ?? (type in STYLES ? type : "text");
  }
  return n.type === "select" && isList(n.props) ? "list" : n.type;
}
const isList = ({ multiple, size } = {}) => Boolean(multiple) || Number(size) > 1;
const isOff = (n) => Boolean(n.props?.disabled) && /^(button|input|select|textarea|fieldset|option|optgroup)$/.test(n.type);
export const isChecked = (n) => Boolean(n.props?.checked ?? n.props?.defaultChecked);
export const isDisabled = (n, inherited) => isForm(n) && (isOff(n) || (inherited && /^(button|input|select|textarea)$/.test(n.type)));

/** De lo que depende el estilo de un control además de su etiqueta: lo distinguen las hojas de estilos (ver styles.mjs). */
export const formKey = (n) => [kindOf(n), isOff(n), isChecked(n), n.props?.open ?? n.open].join();

/** Estilos del navegador de un elemento de formulario, o undefined. `disabled`: está en un <fieldset> apagado. */
export function formStyle(n, disabled) {
  if (!isForm(n)) return undefined;
  const kind = kindOf(n);
  if (kind === "dialog") return n.props?.open ? STYLES.dialog : STYLES["dialog closed"];
  if (kind === "summary") return n.open ? STYLES["summary open"] : STYLES.summary;
  return (isDisabled(n, disabled) && STYLES[`${kind} off`]) || STYLES[kind];
}

// ---------- Piezas ----------

const isBare = (style) => /^none/.test(style?.appearance ?? style?.WebkitAppearance);
const say = (text) => ({ type: "#text", text, children: [] });
const EMPTY = "\u200b"; // ocupa una línea sin escribir nada
const NAMES = /^(background|border)/;
/** Fondo y borde con los que Chrome pinta un control que nadie ha retocado. */
const skin = (fill, edge, radius = 2.5) => ({ backgroundColor: fill, border: `1px solid ${edge}`, borderRadius: radius });
const plain = ({ look, disabled, ts }) => (disabled && !isDark(ts) ? skin("rgba(239, 239, 239, 0.3)", FAINT) : skin(look.field, look.edge));
const rect = (x, y, width, height, more) => ({ type: "rect", x, y, width, height, radius: 0, ...more });
const drawing = (x, y, width, height, box, body) => ({ type: "svg", x, y, width, height, svg: `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${box}">${body}</svg>` });
const isDark = ({ colorScheme = "" }) => /\bdark\b/.test(colorScheme) && !/\blight\b/.test(colorScheme);

const LOOK = { edge: "#767676", field: "#ffffff", button: "#efefef", buttonEdge: "#767676", accent: "#0075ff", track: "#efefef", line: "rgba(118, 118, 118, 0.5)", pick: "#cecece", mark: "#ffffff", good: "#107c10", fair: "#ffb900", poor: "#d83b01" };
const DARK = { ...LOOK, edge: "#858585", field: "#3b3b3b", button: "#6b6b6b", buttonEdge: "#6b6b6b", accent: "#99c8ff", track: "#3b3b3b", line: "#858585", pick: "#545454", mark: "#3b3b3b", good: "#74b374", fair: "#f2c812", poor: "#e98f6d" };
const FADED = { ...LOOK, buttonEdge: FAINT, edge: "#d1d1d1", field: "#f8f8f8", accent: "#cbcbcb", track: "#fafafa", line: FAINT, mark: "#ededed" };
const FADED_DARK = { ...DARK, edge: "#626262", field: "#3b3b3b", button: "#363636", buttonEdge: "#363636", accent: "#757575", track: "#363636", line: "#626262" };

const light = (rgb) => rgb.slice(0, 3).map((v) => v / 255).map((v) => (v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4)).reduce((s, v, i) => s + v * [0.2126, 0.7152, 0.0722][i], 0);
const contrast = (a, b) => (([x, y]) => (x + 0.05) / (y + 0.05))([light(a), light(b)].sort((x, y) => y - x));

/** Los colores de un control: con un accentColor muy claro, lo que va a su lado se oscurece. */
function colorsOf(ts, disabled, warn) {
  const dark = isDark(ts);
  if (disabled) return dark ? FADED_DARK : FADED;
  const base = dark ? DARK : LOOK;
  if (!ts.accentColor || ts.accentColor === "auto") return base;
  try {
    const accent = css.color(ts.accentColor, ts.color);
    const out = { ...base, accent: ts.accentColor };
    out.mark = contrast(accent, [255, 255, 255]) < 3 ? "#3b3b3b" : "#ffffff";
    if (!dark && contrast(accent, [239, 239, 239]) < 3) Object.assign(out, { track: "#3b3b3b", line: "#858585" });
    return out;
  } catch (e) {
    warn(`accentColor: ${e.message}`);
    return base;
  }
}

// Ancho medio y máximo de las letras de una fuente (en em), de los que Chrome saca lo que mide un <input> que no dice su ancho.
// Detrás, el ascenso y el descenso de las que llevan además un hueco entre líneas, que un <select> no cuenta.
const WIDTHS = {
  sans: [0.5796, 1.8457, 0.9053, 0.2124], serif: [0.5488, 1.8223, 0.8911, 0.2163], mono: [0.6001, 1.2246], inter: [0.6401, 3.3218], "noto sans": [0.577, 3.421], "noto serif": [0.596, 3.49], "noto sans mono": [0.644, 2.416], "open sans": [0.5708, 1.75], "dejavu sans": [0.5068, 2.814],
};
for (const [as, names] of Object.entries({ sans: "arial,helvetica,liberation sans,sans-serif,arimo", serif: "times new roman,times,liberation serif,serif,tinos", mono: "monospace,courier new,courier,liberation mono,cousine", "noto sans": "system-ui,ui-sans-serif" })) for (const f of names.split(",")) WIDTHS[f] = WIDTHS[as];

/** Padding de un lado, en px; uno en % o que no vale no cuenta (de este ya avisa el layout). */
function padOf(v, ts) {
  try {
    const l = css.length(v, ts);
    return typeof l === "number" ? l : 0;
  } catch {
    return 0;
  }
}

const familiesOf = (ts) => css.splitTop(ts.fontFamily).map((f) => f.trim().replace(/^["']|["']$/g, "").toLowerCase());

/** Ancho de `count` letras de un <input> o un <textarea>. */
function columns(ts, count, extra, warn, tag) {
  const names = familiesOf(ts);
  if (!WIDTHS[names[0]]) warn(`<${tag}> without a width in the font ${names[0]}: its default width is an estimate, give it one`);
  const [avg, max] = WIDTHS[names[0]] ?? WIDTHS[names.find((f) => WIDTHS[f])] ?? WIDTHS.sans;
  // Redondea en píxeles de la salida: con --scale 2 no sale lo mismo.
  const ratio = css.pixelRatio();
  const size = Math.round(ts.fontSize * ratio * 64) / 64;
  const one = Math.max(avg * size, Math.round(avg * size));
  return Math.ceil(one * count + (extra != null ? extra * ratio : Math.max(0, Math.round(max * size) - one))) / ratio;
}
const whole = (v, spare) => (Number.isInteger(Number(v)) && Number(v) > 0 ? Number(v) : spare);

/** Texto suelto que hay dentro de unos nodos. */
const textOf = (nodes) => nodes.map((n) => (n.type === "#text" ? n.text : textOf(n.children ?? []))).join("");

// ---------- Controles ----------

/** El <button> de Chrome centra lo suyo a lo alto; si no cabe, se queda arriba. */
function centred(c, children) {
  const full = children.some((k) => /%/.test(k.props?.style?.height));
  return [c.el({ flexGrow: 1, flexShrink: 1, minWidth: 0, marginTop: "auto", marginBottom: "auto", ...(full && { height: "100%" }) }, children)];
}

function button(c, children = c.n.children) {
  const { style, look } = c;
  if (c.native) c.skin = skin(look.button, look.buttonEdge);
  c.base = "content";
  if (/flex|grid/.test(style.display) && c.n.type === "button") return children;
  c.lay();
  return centred(c, children);
}

/** Lo que va en una línea dentro de un control: recortado por los lados y centrado a lo alto. `room`: lo que queda libre a la derecha. */
function single(c, children, { width, room = 0, hidden = [] } = {}) {
  const { ts } = c;
  // Una altura de línea menor que la de la letra no encoge un <input>.
  const px = typeof ts.lineHeight === "number" ? ts.lineHeight * ts.fontSize : parseFloat(ts.lineHeight);
  const strut = px < ts.fontSize * 1.45 ? [{ type: "span", props: { style: { lineHeight: "normal" } }, children: [say(EMPTY)] }] : [];
  const line = c.el({ flexGrow: 1, flexShrink: 0, flexBasis: c.hugs ? "auto" : 0, minWidth: 0, whiteSpace: "pre" }, [...strut, ...children]);
  const view = c.el({ display: "flex", alignItems: "center", flexGrow: 1, flexShrink: 1, minWidth: 0, overflow: "hidden", ...(!c.hugs && width != null && { width }) }, [line], "content");
  c.lay();
  c.base = "content";
  return [...(hidden.length ? [c.el({ flexGrow: 1, flexShrink: 1, minWidth: 0, display: "flex", flexDirection: "column", justifyContent: "center", ...(c.high && { minHeight: c.high }) }, [view, ...hidden.map((h) => c.el({ height: 0, overflow: "hidden", visibility: "hidden", whiteSpace: "pre", flexShrink: 0 }, h, null, true))], "content")] : [view]), ...(room ? [c.el({ width: room, flexShrink: 0 }, [])] : [])];
}

function text(c) {
  const { n: { props }, look, disabled, ts } = c;
  const type = typeOf(c.n);
  const value = String(props.value ?? props.defaultValue ?? "").replace(/[\r\n]/g, "");
  if (c.native) c.skin = plain(c);
  // Las flechas de number y la cruz de search guardan su sitio aunque no se vean.
  const shown = (part) => !isBare(c.part(part)) && c.part(part)?.display !== "none";
  const room = type === "number" ? (shown("-webkit-inner-spin-button") ? 15 : 0) : type === "search" ? (shown("-webkit-search-cancel-button") ? Math.min(25, 0.7 * ts.fontSize + 4) : 0) : 0;
  const width = c.hugs ? null : columns(ts, whole(props.size, 20), null, c.sized ? () => {} : c.warn, "input");
  const inside = value ? [say(type === "password" ? "•".repeat([...value].length) : value)] : placeholder(c, true);
  const out = single(c, inside, { width: width == null ? null : width - room, room });
  if (/\bellipsis\b/.test(c.style.textOverflow)) {
    const [line] = out[0].children;
    line.base = "content";
    Object.assign(line.props.style, { overflow: "hidden", textOverflow: "ellipsis" });
  }
  return out;
}

function placeholder(c, single) {
  const said = c.n.props.placeholder;
  if (said == null || said === "") return [say(EMPTY)];
  const { display, width, height, ...style } = c.part("placeholder") ?? {};
  const words = single ? String(said).replace(/\r?\n/g, "") : String(said);
  return [{ type: "span", props: { style: { color: "#757575", ...style } }, children: [say(words)], owner: c.n.owner }];
}

function textarea(c) {
  const { n: { props, children }, look, disabled, ts, style } = c;
  if (c.native) c.skin = plain(c);
  const value = String(props.value ?? props.defaultValue ?? textOf(children));
  const inside = value ? [say(value.endsWith("\n") ? value + EMPTY : value)] : placeholder(c, false);
  if (!/^none/.test(c.props.resize)) {
    c.over = (w, h) => {
      const [r, b] = c.edges.map((v) => v ?? 0);
      return [drawing(w - r - 10, h - b - 9, 7, 7, "7 7", `<path d="M0 7 7 0M4 7 7 4" stroke="${isDark(ts) ? "#b0b0b0" : "#666666"}" stroke-width="1" fill="none"/>`)];
    };
  }
  c.lay();
  c.base = "end";
  style.overflow ??= "hidden";
  const size = c.hugs ? {} : { width: columns(ts, whole(props.cols, 20), 15, c.sized ? () => {} : c.warn, "textarea"), minHeight: `${whole(props.rows, 2)}lh` };
  return [c.el({ flexGrow: 1, flexShrink: 1, minWidth: 0, alignSelf: "flex-start", ...size }, inside)];
}

/** La marca de una casilla, en un cuadro de 16 de lado. */
const CHECK = '<path d="M11.8 2.38 13.8 4 6.51 13.11 2.29 8.89 4.1 7.08 6.29 9.26z"';

/** Una casilla: 13 px de lado, sin caso del fondo, el borde ni el padding que le pongan. Con `appearance: none`, una caja más. */
function tick(c, art) {
  c.base = "end";
  c.fit();
  if (c.none) return c.n.children;
  for (const k in c.style) if (NAMES.test(k) || k.startsWith("padding")) delete c.style[k];
  c.lay();
  c.art = art;
  return [c.el({ width: 13, height: 13 }, [])];
}

function checkbox(c) {
  const { look, disabled } = c;
  const on = isChecked(c.n);
  return tick(c, (w, h) => {
    const d = Math.min(w, h);
    const [x, y] = [(w - d) / 2, (h - d) / 2];
    if (!on) return [rect(x, y, d, d, { radius: 2, color: look.field, border: { width: 1, color: look.edge } })];
    const box = rect(x, y, d, d, { radius: 2, color: disabled && !isDark(c.ts) ? look.edge : look.accent });
    return [box, drawing(x, y, d, d, "16 16", `${CHECK} fill="${look.mark}"/>`)];
  });
}

function radio(c) {
  const { look, disabled } = c;
  const on = isChecked(c.n);
  const ink = disabled && !isDark(c.ts) ? look.edge : look.accent;
  return tick(c, (w, h) => {
    const d = Math.min(w, h);
    const [x, y] = [(w - d) / 2, (h - d) / 2];
    const ring = rect(x, y, d, d, { radius: d / 2, color: on && (!disabled || isDark(c.ts)) ? look.mark : look.field, border: { width: 1, color: on ? ink : look.edge } });
    return on ? [ring, rect(x + d * 0.2, y + d * 0.2, d * 0.6, d * 0.6, { radius: d * 0.3, color: ink })] : [ring];
  });
}

const number = (v, spare) => (v == null || v === "" || !Number.isFinite(Number(v)) ? spare : Number(v));
/** Qué parte del recorrido lleva un <input type="range">, de 0 a 1. */
function partOf({ min, max, step, value, defaultValue }) {
  const from = number(min, 0);
  const to = Math.max(from, number(max, 100));
  let v = Math.min(to, Math.max(from, number(value ?? defaultValue, from + (to - from) / 2)));
  const by = step === "any" ? 0 : number(step, 1) || 1;
  if (by > 0) {
    v = from + Math.round((v - from) / by + 1e-9) * by;
    if (v > to + 1e-9) v -= by;
  }
  return to > from ? (v - from) / (to - from) : 0;
}

/** Una barra redondeada con su parte llena, como las pintan el deslizador, <progress> y <meter>. */
function track(x, y, w, h, to, fill, look, { line = look.line, inset = 0, round = 0 } = {}) {
  const radius = h / 2;
  const width = w * to;
  const bar = rect(x, y, w, h, { radius, color: look.track });
  const part = { type: "group", clip: { x: x + inset, y: y + inset, width: w - 2 * inset, height: h - 2 * inset, radius: Math.max(0, radius - inset) }, children: [rect(x, y, width, h, { color: fill, radius: round })] };
  return [bar, ...(width > 0 ? [part] : []), rect(x, y, w, h, { radius, color: "transparent", border: { width: 1, color: line } })];
}

function range(c) {
  const { look, none } = c;
  const at = partOf(c.n.props);
  const [rail, thumb] = [c.part("-webkit-slider-runnable-track"), c.part("-webkit-slider-thumb")];
  c.base = "end";
  const own = isBare(thumb);
  const px = 1 / css.pixelRatio();
  const knob = (x, y) => rect(x + px / 2, y + px / 2, 16 - px, 16 - px, { radius: 8 - px / 2, color: look.accent });
  if (!none) c.art = (w, h) => {
    const high = Math.min(8, h);
    const x = 8 + css.toPixel(at * (w - 16)); // el tirador salta de píxel en píxel
    const bar = rail ? [] : track(px, (h - high) / 2, w - 2 * px, high, w > 2 ? (x - px) / (w - 2 * px) : 0, look.accent, look);
    return own || rail ? bar : [...bar, knob(x - 8, h / 2 - 8)];
  };
  const inside = [];
  if (none || own || rail) {
    const { style, props } = c.clean(own ? thumb : { width: 16, height: 16 });
    const grip = c.el({ flexShrink: 0, ...style }, []);
    if (!own) grip.art = () => [knob(0, 0)];
    const space = (grow) => c.el({ flexGrow: grow, flexShrink: 1, flexBasis: 0, minWidth: 0 }, []);
    inside.push(c.el({ minHeight: 0, ...c.clean(rail ?? {}).style, display: "flex", flexGrow: 1, minWidth: 0, alignItems: "flex-start" }, [space(at), grip, space(1 - at)]));
  } else inside.push(c.el({ height: 16 }, []));
  c.lay();
  c.style.alignItems = "center";
  inside[0].props.style = { width: 129, ...inside[0].props.style, flexShrink: 1, minWidth: 0 };
  return inside;
}

function color(c) {
  const { look } = c;
  if (c.native) c.skin = skin(look.button, look.buttonEdge);
  const value = String(c.n.props.value ?? c.n.props.defaultValue ?? "#000000");
  c.lay();
  c.base = 6;
  const fill = /^#[\da-f]{6}$/i.test(value) ? value : "#000000";
  const swatch = { backgroundColor: fill, border: "1px solid #777777", ...c.clean(c.part("-webkit-color-swatch") ?? {}).style, flexGrow: 1 };
  return [c.el({ padding: "4px 2px", ...c.clean(c.part("-webkit-color-swatch-wrapper") ?? {}).style, display: "flex", flexGrow: 1, minWidth: 0 }, [c.el(swatch, [])])];
}

const MONTHS = "January February March April May June July August September October November December".split(" ");
/** Lo que enseña un campo de fecha, en inglés, como el Chrome de Remotion. En una lista, sus partes. */
function dated(type, value, mono) {
  const [, y, m, d] = /(\d{4,})-(\d\d)?(?:-(\d\d))?/.exec(value) ?? [];
  const [, hh, mm] = /(\d\d):(\d\d)/.exec(value) ?? [];
  const date = [[m ?? "mm"], "/", [d ?? "dd"], "/", [y ?? "yyyy"]];
  const gap = { type: "span", props: { style: { paddingLeft: mono ? "0.3em" : "0.2em" } }, children: [say(EMPTY)] }; // un espacio estrecho
  const time = [[hh ? String(Number(hh) % 12 || 12).padStart(2, "0") : "--"], ":", [mm ?? "--"], gap, [hh ? (hh < 12 ? "AM" : "PM") : "--"]];
  if (type === "time") return time;
  if (type === "month") return [[MONTHS[m - 1] ?? "---------"], " ", [y ?? "----"]];
  if (type === "week") return ["Week ", [/W(\d\d)/i.exec(value)?.[1] ?? "--"], ", ", [/^\d{4,}/.exec(value)?.[0] ?? "----"]];
  return type === "datetime-local" ? [...date, ", ", ...time] : date;
}
/** Lo más ancho que puede enseñar cada uno: de ahí sale su ancho, tenga valor o no. */
const WIDEST = { date: "000000-", time: "00:00", month: "000000-09", week: "000000-W00", "datetime-local": "000000- 00:00" };
const CALENDAR = '<path fill-rule="evenodd" d="M5 3h14a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2zM5 8v11h14V8z"/><path d="M6 1h2v3H6zM16 1h2v3h-2z"/>';

function date(c) {
  const { n: { props }, look, disabled, ts } = c;
  const type = typeOf(c.n);
  if (c.native) c.skin = plain(c);
  const value = String(props.value ?? props.defaultValue ?? "");
  const write = (v) => dated(type, v, WIDTHS[familiesOf(ts)[0]] === WIDTHS.mono).map((p) => (Array.isArray(p) ? { type: "span", props: { style: { padding: "0 1px" } }, children: [say(p[0])] } : typeof p === "string" ? say(p) : p));
  const size = ts.fontSize;
  const ink = isDark(ts) ? "#ffffff" : "#000000";
  if (!disabled) c.over = (w, h) => {
    const right = w - (c.edges[0] ?? 0) - (c.pads[0] ?? 0);
    if (type === "time") {
      const d = 0.9 * size;
      return [drawing(css.toPixel(right - (c.high + d) / 2), css.toPixel((h - d) / 2), d, d, "12 12", `<circle cx="6" cy="6" r="5.45" fill="none" stroke="${ink}" stroke-width="1.1"/><path d="M6 3V6.2L8 7.5" fill="none" stroke="${ink}" stroke-width="0.9"/>`)];
    }
    return [drawing(css.toPixel(right - size - 1.5), css.toPixel(h / 2 - size / 2 + 0.1), size, size, "24 24", `<g fill="${ink}">${CALENDAR}</g>`)];
  };
  c.high = type === "time" ? 1.05 * size + 6 : size + 4;
  return single(c, write(value), { room: type === "time" ? c.high + 8 : size + 4, hidden: [write(WIDEST[type])] });
}

function file(c) {
  const { look, disabled } = c;
  const own = c.part("file-selector-button") ?? c.part("-webkit-file-upload-button");
  const { style } = c.clean(own ?? {});
  const said = disabled ? { ...STYLES["button off"], ...Object.fromEntries(Object.keys(LETTER).filter((k) => k !== "color").map((k) => [k, undefined])) } : { ...GRIP, color: isDark(c.ts) ? "#ffffff" : BUTTON.color };
  for (const [all, k] of [["background", "backgroundColor"], ["border", "border"], ["padding", "padding"]]) if (style[all] != null) delete said[k];
  const grip = c.el({ ...said, whiteSpace: "pre", flexShrink: 0, marginRight: 4, ...style, ...(/^none/.test(style.display) ? {} : { display: "block" }) }, [say(c.n.props.multiple ? "Choose Files" : "Choose File")]);
  if (!Object.keys(style).some((k) => NAMES.test(k))) grip.skin = skin(look.button, look.buttonEdge);
  c.lay();
  c.style.alignItems = "flex-start";
  c.base = "content";
  c.style.width ??= "round(up, 34ch, 1px)";
  return [grip, c.el({ flexGrow: 1, flexShrink: 1, minWidth: 0, whiteSpace: "pre", overflow: "hidden", textOverflow: "ellipsis", ...(c.edgesOf(grip.props.style).top && { paddingTop: c.edgesOf(grip.props.style).top }) }, [say("No file chosen")], "content")];
}

// ---------- <select> ----------

/** Las opciones de un <select>, en orden: { n, label, value, group }. */
function optionsOf(nodes, group = null) {
  return nodes.flatMap((n) => (n.type === "option" ? [{ n, group, label: String(n.props.label ?? textOf(n.children)).replace(/\s+/g, " ").trim(), value: String(n.props.value ?? textOf(n.children)) }] : n.type === "#text" ? [] : optionsOf(n.children ?? [], n.type === "optgroup" ? n : group)));
}

function chosen({ props }, options) {
  const said = props.value ?? props.defaultValue;
  if (said != null) {
    const all = [].concat(said).map(String);
    const found = options.filter((o) => all.includes(o.value));
    return props.multiple ? found : found.slice(0, 1);
  }
  const marked = options.filter((o) => o.n.props.selected ?? o.n.props.defaultSelected);
  if (props.multiple) return marked;
  if (marked.length || isList(props)) return marked.slice(-1);
  return [options.find((o) => !o.n.props.disabled && !o.group?.props.disabled) ?? options[0]].filter(Boolean);
}

function select(c) {
  const { n, style, look, ts, disabled } = c;
  const options = optionsOf(n.children);
  const picked = chosen(n, options);
  if (isList(n.props)) return list(c, options, picked);
  if (c.native) c.skin = !disabled ? skin(look.field, look.edge) : isDark(ts) ? skin("rgba(59, 59, 59, 0.7)", "rgba(98, 98, 98, 0.7)") : skin("rgba(255, 255, 255, 0.3)", FAINT);
  const arrow = !c.none;
  if (arrow) c.over = (w, h) => {
    const ink = css.color(c.ink ?? ts.color);
    const [x, y] = [w - (c.edges[0] ?? 0) - 14, css.toPixel(h / 2 - 0.5) - 6];
    const thin = 1 / css.pixelRatio(); // el trazo es de 2 px de la salida
    return [drawing(x, y, 12, 12, "12 12", `<path d="M2 4.05 6 8.05 10 4.05" transform="translate(0 ${0.9 * (1 - thin)})" fill="none" stroke="rgb(${ink.slice(0, 3).join(",")})" stroke-opacity="${ink[3]}" stroke-width="${2 * thin}"/>`)];
  };
  const shown = [say(picked[0]?.label || EMPTY)];
  const sizes = c.hugs || c.sized ? [] : options.filter((o) => o.label).map((o) => [say(o.label)]);
  const inside = single(c, shown, { hidden: sizes });
  // Con su flecha no hace caso de la altura de línea.
  const [, , up, down] = WIDTHS[familiesOf(ts)[0]] ?? [];
  const lineHeight = up ? `${Math.round(up * ts.fontSize) + Math.round(down * ts.fontSize)}px` : "normal";
  if (arrow) return [c.el({ display: "flex", flexGrow: 1, flexShrink: 1, minWidth: 0, padding: "1px 16px 1px 4px", lineHeight }, inside, "content")];
  return inside;
}

function list(c, options, picked) {
  const { n, look } = c;
  const rows = whole(n.props.size, 4);
  if (c.native) c.skin = skin(look.field, look.edge);
  const fill = new Set(picked.map((o) => o.n));
  const row = (o, deep) => {
    const own = o.props.style ?? {};
    const label = String(o.props.label ?? textOf(o.children)).replace(/\s+/g, " ").trim();
    return { ...o, props: { ...o.props, style: { ...(deep && { paddingLeft: 20 }), ...(o.props.disabled && { color: "#808080" }), ...own, ...(fill.has(o) && { background: look.pick }) } }, children: [say(label || EMPTY)] };
  };
  const walk = (nodes, deep) => nodes.flatMap((k) => (k.type === "option" ? [row(k, deep)] : k.type === "optgroup" ? [{ ...k, children: [{ type: "option", props: { style: { paddingBottom: 2 } }, children: [say(k.props.label || EMPTY)] }, ...walk(k.children, true).map((o) => ({ ...o, props: { ...o.props, style: { fontWeight: c.ts.fontWeight, ...o.props.style } } }))] }] : k.type === "#text" ? [] : walk(k.children ?? [], deep)));
  // Baja lo justo para que se vea lo elegido.
  const all = optionsOf(n.children);
  const last = picked.length ? all.indexOf(picked[0]) + 1 + new Set(all.slice(0, all.indexOf(picked[0]) + 1).map((o) => o.group).filter(Boolean)).size : 0;
  const up = Math.max(0, last - rows);
  c.lay();
  c.style.overflow = "hidden";
  c.style.lineHeight = "normal";
  const line = `max(1lh + ${all.some((o) => o.group) ? 2 : 1}px, 16px)`;
  return [c.el({ flexGrow: 1, flexShrink: 1, minWidth: 0, height: `calc(${rows} * ${line})` }, [c.el(up ? { marginTop: `calc(-${up} * ${line})` } : {}, walk(n.children, false))])];
}

// ---------- <progress> y <meter> ----------

function progress(c) {
  const { n: { props }, look } = c;
  const [max, value] = [number(props.max, 1) > 0 ? number(props.max, 1) : 1, props.value == null ? null : number(props.value, 0)];
  const at = value == null ? null : Math.min(1, Math.max(0, value / max));
  const [bar, fill] = [c.part("-webkit-progress-bar"), c.part("-webkit-progress-value")];
  if (c.native) {
    c.art = (w, h) => (at == null ? track(0, h / 4, w, h / 2, 0.2, look.accent, look, { round: h / 4 }) : track(0, h / 4, w, h / 2, at, look.accent, look));
    return [];
  }
  c.lay();
  return [c.el({ backgroundColor: "#808080", ...c.over1(bar), flexGrow: 1, minWidth: 0 }, at ? [c.el({ backgroundColor: "#008000", ...c.over1(fill), width: `${at * 100}%`, height: "100%" }, [])] : [])];
}

const SHADES = { good: "#aadd77, #cceeaa 20%, #77aa33 45%, #77aa33 55%, #aadd77", fair: "#ffee77, #ffffcc 20%, #ddbb33 45%, #ddbb33 55%, #ffee77", poor: "#ff7777, #ffcccc 20%, #dd4444 45%, #dd4444 55%, #ff7777" };

function meter(c) {
  const { n: { props }, look } = c;
  const min = number(props.min, 0);
  const max = Math.max(min, number(props.max, 1));
  const into = (v) => Math.min(max, Math.max(min, v));
  const value = into(number(props.value, 0));
  const low = into(number(props.low, min));
  const high = Math.max(low, into(number(props.high, max)));
  const best = into(number(props.optimum, (min + max) / 2));
  // Verde en la zona del óptimo, amarillo en la de al lado y rojo en la otra punta.
  const zone = (v) => (v < low ? 0 : v > high ? 2 : 1);
  const far = best < low || best > high ? Math.abs((value < low ? 0 : value > high ? 2 : value === low && best < low ? 0 : value === high && best > high ? 2 : 1) - zone(best)) : Math.min(1, Math.abs(zone(value) - 1));
  const kind = ["good", "fair", "poor"][far];
  const at = max > min ? (value - min) / (max - min) : 0;
  if (c.native) {
    c.art = (w, h) => track(0, css.inPixels(h / 4, Math.floor), w, css.inPixels(h / 2, Math.floor), at, look[kind], look, { line: isDark(c.ts) ? look.line : FAINT, inset: 1 });
    return [];
  }
  const fill = c.part({ good: "-webkit-meter-optimum-value", fair: "-webkit-meter-suboptimum-value", poor: "-webkit-meter-even-less-good-value" }[kind]);
  const shade = (stops) => ({ backgroundImage: `linear-gradient(to bottom, ${stops})` });
  c.lay();
  c.style.alignItems = "center";
  return [c.el({ height: "50%", ...shade("#dddddd, #eeeeee 20%, #cccccc 45%, #cccccc 55%, #dddddd"), ...c.over1(c.part("-webkit-meter-bar")), flexGrow: 1, minWidth: 0 }, at ? [c.el({ ...shade(SHADES[kind]), ...c.over1(fill), width: `${at * 100}%`, height: "100%" }, [])] : [])];
}

// ---------- <fieldset>, <details> ----------

// Lo que en un <fieldset> es de la caja de dentro, la que está debajo de la leyenda.
const INNER = /^(display|flex(Direction|Wrap|Flow)|justify(Content|Items)|align(Content|Items)|place(Content|Items)|gap|rowGap|columnGap|grid(Template.*|Auto.*|Gap|RowGap|ColumnGap)?|padding.*)$/;
const isLegend = (k) => k.type === "legend" && !/^(absolute|fixed)$/.test(k.props.style?.position) && !/^(left|right)$/.test(k.props.style?.float);

function fieldset(c) {
  const { n, style, ts } = c;
  if (n.props.disabled) c.disabledInside = true;
  const at = n.children.findIndex(isLegend);
  if (at < 0) return n.children;
  const legend = n.children[at];
  const [outer, inner, paint] = [{}, {}, {}];
  for (const [k, v] of Object.entries(style)) (NAMES.test(k) ? paint : INNER.test(k) ? inner : outer)[k] = v;
  const [t, r, b, l] = (bordersOf(paint, ts) ?? [0, 0, 0, 0]).map((s) => s.width ?? 0);
  for (const k of Object.keys(style)) delete style[k];
  Object.assign(style, outer, { display: /^inline/.test(inner.display) ? "inline-flex" : "flex", flexDirection: "column", paddingRight: r, paddingBottom: b, paddingLeft: l });
  c.skin = paint;
  c.legend = { top: t };
  // La leyenda va dentro del padding de los lados, y centrada en el grosor del borde si es más baja que él.
  const { margin, marginTop, marginBottom, ...said } = legend.props.style ?? {};
  const sides = css.four(margin ?? 0);
  const place = { marginLeft: said.marginLeft ?? sides[3], marginRight: said.marginRight ?? sides[1] };
  const align = said.textAlign ?? { center: "center", right: "right" }[legend.props.align];
  const auto = [place.marginLeft === "auto" || /^(center|right)$/.test(align), place.marginRight === "auto" || align === "center"];
  const own = { ...legend, props: { ...legend.props, style: { ...said, marginLeft: auto[0] ? "auto" : place.marginLeft, marginRight: auto[1] ? "auto" : place.marginRight, flexShrink: 1 } } };
  const pads = Object.fromEntries(Object.entries(inner).filter(([k]) => /^padding(Left|Right|Inline)?$/.test(k)));
  if (pads.padding != null) [, pads.paddingRight = 0, , pads.paddingLeft = 0] = ((p) => [0, pads.paddingRight ?? p[1], 0, pads.paddingLeft ?? p[3]])(css.four(pads.padding));
  delete pads.padding;
  const row = c.el({ ...pads, display: "flex", alignItems: "center", minHeight: t, flexShrink: 0, marginBottom: marginBottom ?? (sides[2] === "auto" ? 0 : sides[2]) }, [own]);
  return [row, c.el({ ...inner, display: /flex$/.test(inner.display) ? "flex" : /grid$/.test(inner.display) ? "grid" : "block", flexGrow: 1 }, [...n.children.slice(0, at), ...n.children.slice(at + 1)])];
}

/** El borde de un <fieldset> empieza a media altura de su leyenda, que lo corta. `paint(alto)`: lo que pinta la caja. */
export function framed(b, w, h, dy, paint) {
  const [row] = b.children;
  const [own] = row.children;
  const [high, top] = [row.node.getComputedHeight(), b.host.legend.top];
  const down = css.toPixel(dy + Math.max(0, (high - top) / 2));
  const { behind, front, through } = paint(h - down);
  const [left, right] = [row.node.getComputedLeft() + own.node.getComputedLeft(), own.node.getComputedWidth()].map((v, i, [x]) => css.toPixel(i ? x + v : v));
  const far = 1e4;
  const move = (n) => ({ ...n, y: n.y + down });
  const cut = behind.flatMap((n) => {
    if (!n.border) return [move(n)];
    const { border, ...fill } = n;
    const line = move({ type: "rect", x: n.x, y: n.y, width: n.width, height: n.height, radius: n.radius, border });
    const part = (x, y, width, height) => ({ type: "group", clip: { x, y, width, height }, children: [line] });
    const under = Math.max(down + top, css.toPixel(high));
    return [...(fill.color || fill.shadow ? [move({ ...fill, color: fill.color ?? "transparent" })] : []), part(-far, -far, far + left, far + under), part(right, -far, far, far + under), part(-far, under, 2 * far, far)];
  });
  return { behind: cut, front: front.map(move), through: through.map(move) };
}

function details(c) {
  const { n } = c;
  const at = n.children.findIndex((k) => k.type === "summary");
  const open = Boolean(n.props.open);
  const title = at < 0 ? { type: "summary", props: {}, children: [say("Details")], owner: n.owner } : n.children[at];
  const rest = n.children.filter((k, i) => i !== at);
  return [{ ...title, open }, ...(open && rest.some((k) => k.type !== "#text" || /\S/.test(k.text)) ? [c.el({ display: "block" }, rest)] : [])];
}

function summary(c) {
  const { n, style, ts } = c;
  const [, way] = /^disclosure-(open|closed)$/.exec(ts.listStyleType) ?? [];
  if (style.display !== "list-item" || !way) return n.children;
  style.display = "block";
  const { display, ...mark } = c.part("-webkit-details-marker") ?? {};
  if (/^none/.test(display) || /^(""|''|none)$/.test(c.part("marker")?.content)) return n.children;
  const path = way === "open" ? "M0 0.75H10.5L5.25 9.75z" : "M0 0 9 5.25 0 10.5z";
  const shape = { type: "path", props: { d: path, fill: "currentColor" }, children: [] };
  return [{ type: "svg", props: { viewBox: "0 0 10.5 10.5", style: { width: "0.656em", height: "0.656em", marginRight: `${0.394 / css.pixelRatio()}em`, verticalAlign: "0.02em", ...(c.part("marker")?.color && { color: c.part("marker").color }), ...mark } }, children: [shape], owner: n.owner }, ...n.children];
}

const MAKE = {
  button, text, date, textarea, checkbox, radio, range, color, file, select, list: select, progress, meter, fieldset, details, summary,
  dialog: (c) => c.n.children, // una caja normal: solo cambia con color-scheme
  image(c) {
    const { n, style } = c;
    if (n.props.src) {
      c.as = "img";
      for (const k of ["width", "height"]) if (n.props[k] != null && Number.isFinite(parseFloat(n.props[k]))) style[k] ??= /%$/.test(n.props[k]) ? n.props[k] : parseFloat(n.props[k]);
      return [];
    }
    c.warn('<input type="image"> without a src: only its text is drawn, not the icon of a broken image');
    return [say(String(n.props.alt ?? n.props.value ?? "Submit"))];
  },
};
const LABELS = { submit: "Submit", reset: "Reset" };

/**
 * El nodo y el estilo con los que el layout hace un elemento de formulario, o null si es una caja normal. `style`: el suyo, con el del
 * navegador ya puesto; `ts`: su letra; `parent`: la caja en la que está.
 */
export function control(n, style, parent, ts, warn) {
  const kind = kindOf(n);
  const make = MAKE[kind];
  if (!make) return null;
  const said = n.props.style ?? {};
  const props = {};
  style = { ...style };
  for (const k of IDLE) {
    if (style[k] != null) props[k] = style[k];
    delete style[k];
  }
  const none = isBare(props) || props.all != null;
  const disabled = isDisabled(n, ts.off);
  const c = {
    n, style, ts, props, warn, none, disabled, look: colorsOf(ts, disabled, warn),
    native: !none && !n.styled && !Object.keys(said).some((k) => said[k] != null && (NAMES.test(k) || (k === "boxShadow" && !/^(button|color|progress|meter)$/.test(kind)))),
    hugs: props.fieldSizing === "content",
    sized: said.width != null && said.width !== "auto",
    part: (name) => n.parts?.[name],
    /** `whole`: su texto mide píxeles enteros. */
    el: (own, children, base, whole) => ({ type: "div", props: { style: own }, children, owner: n.owner, ...(base != null && { base }), ...(whole && { whole }) }),
    /** En un bloque, un control mide lo que su contenido. */
    fit() {
      if (!/^inline/.test(style.display) && (style.width ?? "auto") === "auto" && !/^(absolute|fixed)$/.test(style.position) && parent.kind && parent.tag !== "#root" && !/flex|grid/.test(parent.style.display)) style.width = "fit-content";
    },
    /** Reparte lo de dentro como una fila flex. */
    lay() {
      this.fit();
      const block = !/^inline/.test(style.display);
      for (const k of ["flexDirection", "flexWrap", "justifyContent", "alignItems", "alignContent", "gap", "rowGap", "columnGap"]) delete style[k];
      style.display = block ? "flex" : "inline-flex";
    },
    /** El estilo de una de sus partes, sin lo que solo dice algo en un control. */
    clean(own) {
      const [rest, idle] = [{}, {}];
      for (const k in own) (IDLE.has(k) ? idle : rest)[k] = own[k];
      return { style: rest, props: idle };
    },
    /** Lo mismo para una barra: un `background` del autor quita el color de debajo. */
    over1(own) {
      const { style: rest } = this.clean(own ?? {});
      return rest.background != null || rest.backgroundImage != null || rest.backgroundColor != null ? { backgroundColor: undefined, backgroundImage: undefined, ...rest } : rest;
    },
    edgesOf(s) {
      const [top] = bordersOf(s, ts) ?? [];
      return { top: (top?.width ?? 0) + padOf(s.paddingTop ?? css.four(s.padding ?? 0)[0], ts) };
    },
  };
  const sides = bordersOf(style, ts);
  c.edges = [sides?.[1].width, sides?.[2].width]; // derecha y abajo
  c.pads = [padOf(style.paddingRight ?? css.four(style.padding ?? 0)[1], ts)];
  if (isDark(ts)) darken(c, kind, said);
  const type = typeOf(n);
  const children = kind === "button" && n.type === "input" ? button(c, [say(String(n.props.value ?? n.props.defaultValue ?? LABELS[type] ?? EMPTY) || EMPTY)]) : make(c);
  if (kind === "button" && n.type === "input") children[0].props.style.whiteSpace = "pre";
  if (c.native && !c.skin && /^(progress|meter)$/.test(kind)) c.skin = null;
  // La sombra y el contorno siguen las esquinas que diga el autor, no las del aspecto del navegador.
  const aura = Object.entries(style).filter(([k]) => /^(outline|boxShadow)/.test(k));
  return {
    n: { ...n, ...(c.as && { type: c.as }), children, ...(c.skin && { skin: c.skin, ...(aura.length && { aura: Object.fromEntries(aura) }) }), ...(c.art && { art: c.art }), ...(c.over && { art: c.over }), ...(c.base != null && { base: c.base }), ...(c.legend && { legend: c.legend }), ...(c.disabledInside && { off: true }) },
    style: c.style,
  };
}

/** color-scheme: dark: letra blanca y fondo oscuro donde el autor no dice otra cosa. */
function darken(c, kind, said) {
  const { style, disabled, look } = c;
  const has = (r) => Object.keys(said).some((k) => said[k] != null && r.test(k));
  if (/^(button|text|date|textarea|select|list)$/.test(kind)) {
    if (!has(/^color$/)) c.ink = style.color = disabled ? "#aaaaaa" : "#ffffff";
    if (!has(/^background/)) style.backgroundColor = kind === "button" ? look.button : look.field;
  }
  if (kind === "dialog") Object.assign(style, !has(/^color$/) && { color: "#ffffff" }, !has(/^background/) && { backgroundColor: "#121212" });
  if (kind === "fieldset" && !has(/^border/)) style.border = "2px groove #6b6b6b";
}
