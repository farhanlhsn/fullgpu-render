// <svg> de React: su marcado, tal como lo lee el motor (resvg), y el tamaño de su caja.
import { toColor } from "../color.mjs";
import * as css from "./css.mjs";
import { resolveValue } from "./values.mjs";

// Atributos de React con otro nombre en SVG (strokeWidth -> stroke-width); los demás (viewBox, gradientUnits...) van igual.
const HYPHENED = new Set(
  `alignmentBaseline baselineShift clipPath clipRule colorInterpolation colorInterpolationFilters colorRendering dominantBaseline
  fillOpacity fillRule floodColor floodOpacity fontFamily fontSize fontSizeAdjust fontStretch fontStyle fontVariant fontWeight
  imageRendering letterSpacing lightingColor markerEnd markerMid markerStart paintOrder shapeRendering stopColor stopOpacity
  strokeDasharray strokeDashoffset strokeLinecap strokeLinejoin strokeMiterlimit strokeOpacity strokeWidth textAnchor textDecoration
  textRendering unicodeBidi vectorEffect wordSpacing writingMode`.split(/\s+/),
);
const hyphened = (name) => name.replace(/[A-Z]/g, (c) => "-" + c.toLowerCase());

/** Propiedades de `style` que pintan un elemento SVG. */
export const SVG_STYLE = new Set([...HYPHENED, "fill", "stroke", "color", "opacity", "filter", "mask", "mixBlendMode", "isolation", "visibility", "overflow", "font", "direction"]);
// Las de geometría solo se leen como atributos.
const GEOMETRY = new Set(["x", "y", "cx", "cy", "r", "rx", "ry", "width", "height", "d"]);
const TRANSFORMS = new Set(["transform", "transformOrigin", "transformBox", "translate", "rotate", "scale"]);
const NO_EFFECT = new Set(["display", "cursor", "pointerEvents", "userSelect", "willChange", "transition", "outline"]);
const COLORS = new Set(["fill", "stroke", "color", "stopColor", "floodColor", "lightingColor"]);
const ODD_COLOR = /^(oklch|oklab|lch|lab|color|color-mix|light-dark|var)\(/i;

// Largos en los que resvg no entiende cuentas ni unidades de la página (rem, vw...).
const LENGTHS = new Set([...GEOMETRY, "x1", "y1", "x2", "y2", "fx", "fy", "dx", "dy", "strokeWidth", "strokeDasharray", "strokeDashoffset", "fontSize", "letterSpacing", "wordSpacing", "baselineShift"]);
LENGTHS.delete("d");

const SILENT = new Set(["title", "desc", "metadata", "script"]);
const TAGS = new Set(
  `a circle clipPath defs ellipse g image line linearGradient marker mask path pattern polygon polyline radialGradient rect stop style
  svg switch symbol text textPath tref tspan use view filter feBlend feColorMatrix feComponentTransfer feComposite feConvolveMatrix
  feDiffuseLighting feDisplacementMap feDistantLight feDropShadow feFlood feFuncA feFuncB feFuncG feFuncR feGaussianBlur feImage
  feMerge feMergeNode feMorphology feOffset fePointLight feSpecularLighting feSpotLight feTile feTurbulence`.split(/\s+/),
);

const escape = (s) => String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
const quote = (s) => escape(s).replace(/"/g, "&quot;");

/** Un color que resvg no entiende, en rgba(); los demás, tal cual, y null si no hay manera. */
function plainColor(v, current) {
  if (!ODD_COLOR.test(v)) return v;
  const c = toColor(v, current);
  return c && `rgba(${c.join(", ")})`;
}

/** Marcado de un <svg> en una caja de `width` x `height` px. `ts`: el estilo de texto que hereda (color, letra...). */
export function svgMarkup(host, { ts, width, height, warn }) {
  const { props } = host;
  const style = props.style ?? {};
  const [, , vw = width, vh = height] = viewBox(props) ?? [];
  let ids = 0;
  const ctx = { warn, color: ts.color, fontSize: ts.fontSize, box: [vw, vh], id: () => `fullgpu-${++ids}` };
  const inside = content(host, ctx);

  const { width: w, height: h, x, y, style: s, ...rest } = props;
  const own = Object.fromEntries(Object.entries(style).filter(([k]) => /^(fill|stroke|textAnchor|dominantBaseline)/.test(k)));
  const at = attributes("svg", { ...rest, style: own }, ctx);
  // Lo que hereda de fuera, si algo lo usa: así el mismo dibujo no cambia porque cambie el color de alrededor.
  const all = inside + at.join(" ");
  const inherited = {};
  if (/currentcolor/i.test(all)) inherited.color = plainColor(ts.color);
  if (/<text[ >]/.test(inside)) {
    Object.assign(inherited, { fontFamily: ts.fontFamily, fontSize: ts.fontSize, fontWeight: ts.fontWeight });
    if (ts.fontStyle !== "normal") inherited.fontStyle = ts.fontStyle;
    if (ts.letterSpacing) inherited.letterSpacing = ts.letterSpacing;
  }
  // Un atributo del propio <svg> gana a lo heredado, pero no a su style.
  const looks = Object.entries(inherited).filter(([k, v]) => v != null && (props[k] == null || style[k] != null || (style.font != null && k !== "color")));
  const painted = at.findIndex((a) => a.startsWith("style="));
  const mine = painted < 0 ? [] : [at.splice(painted, 1)[0].slice(7, -1)];
  const css = [...looks.map(([k, v]) => `${hyphened(k)}:${quote(v)}`), ...mine].join(";");
  return `<svg ${[`width="${width}"`, `height="${height}"`, ...at, ...(css ? [`style="${css}"`] : [])].join(" ")}>${inside}</svg>`;
}

const content = (n, ctx) => n.props.dangerouslySetInnerHTML?.__html ?? n.children.map((c) => element(c, ctx)).join("");

function element(n, ctx) {
  if (n.type === "#text") return escape(n.text);
  if (SILENT.has(n.type) || n.props.style?.display === "none") return "";
  if (!TAGS.has(n.type)) {
    ctx.warn(`<${n.type}> inside <svg> is not drawn`);
    return "";
  }
  let { props } = n;
  if (n.type === "image") {
    const href = props.href ?? props.xlinkHref;
    if (/^(https?|blob|file):/i.test(href)) {
      ctx.warn(`<image> inside <svg> cannot load ${href}: use a local file or a data: URL`);
      return "";
    }
    // Como staticFile: la ruta es desde la carpeta de los medios.
    if (href) props = { ...props, xlinkHref: undefined, href: /^data:/i.test(href) ? href : String(href).replace(/^\/+/, "") };
  }
  const box = n.type === "svg" ? (viewBox(props)?.slice(2) ?? ctx.box) : ctx.box;
  const at = attributes(n.type, props, ctx);
  return `<${[n.type, ...at].join(" ")}>${content(n, { ...ctx, box })}</${n.type}>`;
}

/** Atributos de un elemento, con su `style` y su transform de CSS pasado a SVG: ["d=\"M0 0\"", ...]. */
function attributes(tag, props, ctx) {
  const out = new Map();
  const { style = {}, transform, transformOrigin, "transform-origin": origin = transformOrigin, ...rest } = props;
  const where = `on <${tag}> inside <svg>`;
  const checked = (k, v) => {
    if (LENGTHS.has(k)) return typeof v === "string" ? resolveValue(v, ctx) : v;
    if (!COLORS.has(k) || !ODD_COLOR.test(v)) return v;
    const c = plainColor(v, ctx.color);
    if (c == null) ctx.warn(`the color ${v} ${where} is not supported yet`);
    return c;
  };
  for (const [k, v] of Object.entries(rest)) {
    if (v == null || typeof v === "function" || typeof v === "object" || /^(on[A-Z]|data-|aria-|xmlns)|^(key|ref|className|class|children|role|tabIndex|suppress\w+)$/.test(k)) continue;
    const name = k === "xlinkHref" || k === "xlink:href" ? "href" : k === "xmlSpace" ? "xml:space" : HYPHENED.has(k) ? hyphened(k) : k;
    const value = checked(k, v);
    if (value != null) out.set(name, value);
  }

  const look = [];
  for (const [k, v] of Object.entries(style)) {
    if (v == null || TRANSFORMS.has(k) || NO_EFFECT.has(k)) continue;
    if (GEOMETRY.has(k)) out.set(k, k === "d" ? String(v).replace(/^path\(\s*(["'])(.*)\1\s*\)$/s, "$2") : checked(k, v));
    else if (!SVG_STYLE.has(k)) ctx.warn(`style.${k} ${where} is not supported yet`);
    else {
      const value = checked(k, v);
      if (value != null) look.push(`${hyphened(k)}:${value}`);
    }
  }

  // transform de style sustituye al atributo; translate, rotate y scale van por fuera de los dos.
  const turns = [
    ...["translate", "rotate", "scale"].filter((k) => style[k] != null && style[k] !== "none").map((k) => `${k}(${String(style[k]).trim().split(/\s+/).join(", ")})`),
    style.transform,
  ].filter((v) => v != null && v !== "none");
  let turn = turns.length ? toSvg(resolveValue(turns.join(" "), ctx), style.transformBox === "fill-box" ? null : ctx.box, ctx.warn, where) : "";
  if (style.transform == null && transform != null) turn = `${turn} ${transform}`.trim();
  if (turn) out.set("transform", turn);

  const at = style.transformOrigin ?? origin;
  if (style.transformBox === "fill-box" && turn) {
    if (!out.has("id")) out.set("id", ctx.id());
    out.set("data-box-origin", at == null ? "0px 0px" : point(at));
  } else if (at != null) out.set("transform-origin", point(at));

  if (look.length) out.set("style", look.join(";"));
  return [...out].map(([k, v]) => `${k}="${quote(v)}"`);
}

/** Funciones de transform de CSS -> las de SVG. `box`: el tamaño de los porcentajes, o null si no se sabe. */
function toSvg(value, box, warn, where) {
  const out = [];
  for (const [, name, raw] of value.matchAll(/([a-zA-Z0-9]+)\(([^)]*)\)/g)) {
    const args = raw.split(",").map((a) => a.trim());
    const px = (v = "0", side) => {
      if (/%$/.test(v) && !box) throw new Error(`transform ${name}(${raw}) with transform-box: fill-box`);
      return round(css.along(v, box?.[side] ?? 0));
    };
    const deg = (v = "0") => round(css.angle(v));
    try {
      if (name === "translate" || name === "translate3d") out.push(`translate(${px(args[0], 0)} ${px(args[1], 1)})`);
      else if (name === "translateX") out.push(`translate(${px(args[0], 0)} 0)`);
      else if (name === "translateY") out.push(`translate(0 ${px(args[0], 1)})`);
      else if (name === "scale" || name === "scale3d") out.push(`scale(${args.slice(0, 2).map(css.factor).join(" ")})`);
      else if (name === "scaleX") out.push(`scale(${css.factor(args[0])} 1)`);
      else if (name === "scaleY") out.push(`scale(1 ${css.factor(args[0])})`);
      else if (name === "rotate" || name === "rotateZ") out.push(`rotate(${deg(args[0])})`);
      else if (name === "skewX" || name === "skewY") out.push(`${name}(${deg(args[0])})`);
      else if (name === "skew") {
        const [ax, ay = 0] = args.map((a) => (css.angle(a) * Math.PI) / 180);
        out.push(`matrix(1 ${round(Math.tan(ay))} ${round(Math.tan(ax))} 1 0 0)`);
      } else if (name === "matrix") out.push(`matrix(${args.join(" ")})`);
      else throw new Error(`transform ${name}()`);
    } catch (e) {
      warn(`${e.message} ${where} is not supported yet`);
    }
  }
  return out.join(" ");
}

const round = (v) => Math.round(v * 1e4) / 1e4;

const KEYWORDS = { left: "0%", top: "0%", center: "50%", right: "100%", bottom: "100%" };

/** transform-origin -> dos valores en px o %. */
function point(v) {
  let [x, y = "center"] = String(v).trim().split(/[\s,]+/);
  if (/^(top|bottom)$/.test(x) || /^(left|right)$/.test(y)) [x, y] = [y, x];
  return [x, y].map((p) => KEYWORDS[p] ?? (/%$/.test(p) ? p : `${css.length(/^-?[\d.]+$/.test(p) ? Number(p) : p)}px`)).join(" ");
}

function viewBox(props) {
  const v = String(props.viewBox ?? "").trim().split(/[\s,]+/).map(Number);
  return v.length === 4 && v[2] > 0 && v[3] > 0 ? v : null;
}

/**
 * Tamaño de la caja de un <svg> como propiedades de estilo: el del estilo o el de sus atributos; el lado que falta sale de
 * su proporción y, si no la tiene, son los 300 x 150 px de CSS.
 */
/** Tamaño natural de un <svg>, como el de una imagen: { w, ratio }; `w` null si no dice su ancho. */
export function svgNatural(props) {
  const px = (k) => (/^\s*[\d.]+(px)?\s*$/.test(props[k] ?? "") ? parseFloat(props[k]) : null);
  const [, , vw = px("width"), vh = px("height")] = viewBox(props) ?? [];
  return vw > 0 && vh > 0 ? { w: px("width"), ratio: vw / vh } : null;
}

export function svgSize(props, style) {
  const side = (k) => {
    const v = style[k] ?? props[k];
    const n = typeof v === "string" && /^\s*[\d.]+\s*$/.test(v) ? Number(v) : v;
    return n == null || n === "auto" ? null : n;
  };
  const number = (k) => (/^\s*[\d.]+(px)?\s*$/.test(props[k] ?? "") ? parseFloat(props[k]) : 0);
  const [width, height] = [side("width"), side("height")];
  if (width != null && height != null) return { width, height };
  const [, , vw = number("width"), vh = number("height")] = viewBox(props) ?? [];
  if (!(vw > 0 && vh > 0)) return { width: width ?? 300, height: height ?? 150 };
  return { ...(height != null ? { height } : { width: width ?? "100%" }), aspectRatio: vw / vh };
}
