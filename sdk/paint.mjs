// Fondos, bordes, sombras y encaje de imágenes del SDK -> dibujos "paint" del motor (paint.rs). Lo que ya sabía pintar un
// dibujo "shape" o "image" no pasa por aquí.
import { parseColor } from "./color.mjs";

export const rgba = (css) => {
  const [r, g, b, a] = parseColor(css);
  return [r / 255, g / 255, b / 255, a];
};
const listOf = (v) => (v == null ? [] : Array.isArray(v) ? v : [v]);

/**
 * Radio de una caja de w x h px: un número, o uno por esquina (desde arriba a la izquierda, en sentido horario), cada uno un
 * número o [x, y]. -> { radius } si las cuatro son iguales y circulares, o { radii: [[x, y] x 4] }, en px del lienzo. Como en
 * CSS, si dos esquinas no caben en un lado encogen todas.
 */
export function cornersOf(radius, [, , w, h], s = 1) {
  if (!Array.isArray(radius)) return { radius: Math.min((radius ?? 0) * s, w / 2, h / 2) };
  if (radius.length !== 4) throw new Error(`radius must be a number or a list of 4 (top left, top right, bottom right, bottom left), got ${JSON.stringify(radius)}`);
  let r = radius.map((c) => (Array.isArray(c) ? c : [c, c]).map((v) => Math.max(0, v ?? 0) * s));
  const k = Math.min(1, w / (r[0][0] + r[1][0]), h / (r[1][1] + r[2][1]), w / (r[2][0] + r[3][0]), h / (r[3][1] + r[0][1]));
  r = r.map((c) => (c[0] > 0 && c[1] > 0 ? c.map((v) => v * k) : [0, 0]));
  return r.every((c) => c[0] === r[0][0] && c[1] === r[0][0]) ? { radius: r[0][0] } : { radii: r };
}

/** Los radios de cornersOf, siempre uno por esquina. */
export const allCorners = ({ radius, radii }) => radii ?? Array(4).fill([radius, radius]);

/** Radios de una caja que crece `by` px por cada lado (o encoge): los de una esquina casi recta crecen menos, como en CSS. */
export function grown(radii, by) {
  const grow = (r) => (r <= 0 ? 0 : by <= 0 || r >= by ? Math.max(0, r + by) : r + by * (1 + (r / by - 1) ** 3));
  return radii.map((c) => c.map(grow));
}

export const MAX_STOPS = 32; // MAX_STOPS en paint.rs

/** Paradas del SDK (colores repartidos por igual o [posición, color]) -> [posición, r, g, b, a]. */
function stopsOf(stops) {
  const all = listOf(stops);
  if (all.length < 2) throw new Error("a gradient needs at least 2 stops");
  if (all.length > MAX_STOPS) throw new Error(`a gradient takes at most ${MAX_STOPS} stops, got ${all.length}`);
  let last = -Infinity;
  return all.map((s, i) => {
    const [at, c] = Array.isArray(s) ? s : [i / (all.length - 1), s];
    last = Math.max(last, at); // ninguna va antes que la anterior
    return [last, ...rgba(c)];
  });
}

/** Si es el degradado de siempre: { from, to, angle }. */
export const isPlainGradient = (g) => g.stops == null && (g.type ?? "linear") === "linear";

/** gradient del SDK -> el del motor. `s`: escala de sus medidas en px. */
export function gradientOf(g, s) {
  const { type = "linear", angle = type === "linear" ? 180 : 0, center, radius, repeat } = g;
  const out = { kind: type, stops: stopsOf(g.stops ?? [g.from, g.to]) };
  if (repeat) out.repeat = true;
  if (!["linear", "radial", "conic"].includes(type)) throw new Error(`unknown gradient type: ${type} (use linear, radial or conic)`);
  if (type === "radial" && (center || radius != null)) {
    if (!center || radius == null) throw new Error("a radial gradient takes center and radius together");
    out.geo = [...center, ...(Array.isArray(radius) ? radius : [radius, radius])].map((v) => v * s);
  } else if (type === "conic" && center) out.geo = [center[0] * s, center[1] * s, angle / 360, 0];
  else if (type !== "radial") out.angle = (angle * Math.PI) / 180;
  return out;
}

const sides = (v) => (Array.isArray(v) ? v : [v, v, v, v]);
const STYLES = ["solid", "dashed", "dotted", "double"];

/** border del SDK -> { plain: { width, color } } si es un trazo igual por los cuatro lados, { sides } si no, o null. */
export function borderOf(border, s) {
  if (!border) return null;
  const widths = sides(border.width ?? 0).map((w) => Math.max(0, w) * s);
  const styles = sides(border.style ?? "solid");
  const colors = sides(border.color ?? "#000000");
  const odd = styles.find((v) => !STYLES.includes(v));
  if (odd) throw new Error(`unknown border style: ${odd} (use ${STYLES.join(", ")})`);
  if (!widths.some((w) => w > 0)) return null;
  if (widths.every((w) => w === widths[0]) && styles.every((v) => v === "solid") && colors.every((c) => c === colors[0])) return { plain: { width: widths[0], color: rgba(colors[0]) } };
  return { sides: { widths, colors: colors.map(rgba), styles } };
}

/**
 * El borde (ver borderOf) que lleva encima el relleno de una caja redonda, o null: el suyo, o el de `under` si se pinta aparte. El
 * motor los recorta juntos, como Chrome, y el relleno no asoma por fuera. En una caja cuadrada Chrome pinta uno detrás de otro.
 */
export const coverOf = (node, corners, s) => (corners.radii || corners.radius > 0 ? borderOf(node.under ?? node.border, s) : null);

/** Un borde de borderOf como lo lee el motor en un dibujo "paint". */
const paintBorder = ({ plain, sides }) => sides ?? { widths: Array(4).fill(plain.width), colors: Array(4).fill(plain.color) };

/** Cuerpo de un dibujo "paint" para una caja con esos radios; `above`: ver coverOf. */
const shape = (rect, corners, opacity, above) => ({ kind: "paint", rect, ...((corners.radii || corners.radius > 0) && { radii: allCorners(corners) }), opacity, ...(above && { under: paintBorder(above) }) });

/** Sombra exterior con `spread` o de una caja con esquinas distintas. `box`: la caja que la da. */
export function outerShadow({ x = 0, y = 0, blur = 0, spread = 0, color, clip }, box, corners, s, opacity) {
  const by = spread * s;
  const rect = [box[0] + x * s - by, box[1] + y * s - by, box[2] + 2 * by, box[3] + 2 * by];
  if (rect[2] <= 0 || rect[3] <= 0) return null;
  const radii = grown(allCorners(corners), by);
  // Sin clip también se ve debajo de la caja: su hueco no tapa nada.
  const hole = clip ? { hole: box, holeRadii: allCorners(corners) } : { hole: [-1e6, -1e6, 1, 1] };
  return { kind: "paint", rect, radii, opacity, color: rgba(color ?? "rgba(0,0,0,0.3)"), shadow: { sigma: (blur * s) / 2, ...hole } };
}

/** Sombra interior: la que da el marco sobre la caja que queda dentro del borde. */
export function innerShadow({ x = 0, y = 0, blur = 0, spread = 0, color }, box, corners, widths, s, opacity) {
  const [t, r, b, l] = widths;
  const hole = [box[0] + l, box[1] + t, Math.max(0, box[2] - l - r), Math.max(0, box[3] - t - b)];
  const cut = [[l, t], [r, t], [r, b], [l, b]];
  const holeRadii = allCorners(corners).map((c, i) => c.map((v, k) => Math.max(0, v - cut[i][k])));
  const by = spread * s;
  const rect = [hole[0] + x * s + by, hole[1] + y * s + by, Math.max(0, hole[2] - 2 * by), Math.max(0, hole[3] - 2 * by)];
  return { kind: "paint", rect, radii: grown(holeRadii, -by), opacity, color: rgba(color ?? "rgba(0,0,0,0.3)"), shadow: { sigma: (blur * s) / 2, inset: true, hole, holeRadii } };
}

/** Relleno de una caja con un color o un degradado. `tile`: { x, y, width, height, stepX, stepY } desde la esquina de la caja. */
export function fillDraw({ color, gradient, tile }, rect, corners, s, opacity, above) {
  return { ...shape(rect, corners, opacity, above), ...(gradient ? { gradient: gradientOf(gradient, s) } : { color: rgba(color ?? "#ffffff") }), ...tiled(tile, rect, s) };
}

export const borderDraw = (border, rect, corners, opacity) => ({ ...shape(rect, corners, opacity), border: paintBorder(border) });

function tiled(tile, rect, s) {
  if (!tile) return null;
  const [x, y] = rect;
  const { stepX = 0, stepY = 0 } = tile;
  return { tile: [x + tile.x * s, y + tile.y * s, tile.width * s, tile.height * s], ...((stepX || stepY) && { step: [stepX * s, stepY * s] }) };
}

/** Una imagen (`art`: { image: id } o { svg: { id, scale } }) dentro de una caja, en una baldosa. */
export const pictureDraw = (art, tile, rect, corners, s, opacity, above) => ({ ...shape(rect, corners, opacity, above), ...art, ...tiled(tile, rect, s) });

/** Desplazamiento de algo a lo largo de un hueco de `free` px: un número de px, "50%" o left, center, right... */
const WORDS = { left: 0, top: 0, center: 0.5, right: 1, bottom: 1 };
export function offsetIn(v, free) {
  if (typeof v === "number") return v;
  if (typeof v === "function") return v(free);
  const s = String(v ?? "center").trim();
  if (s in WORDS) return WORDS[s] * free;
  const m = s.match(/^(-?[\d.]+)(%|px)?$/);
  if (!m) throw new Error(`position ${JSON.stringify(v)} is not supported (use px, "50%", left, center, right, top or bottom)`);
  return m[2] === "%" ? (Number(m[1]) / 100) * free : Number(m[1]);
}

/**
 * Dónde queda algo de tamaño natural { w, h, ratio } dentro de una caja de w x h con object-fit y object-position:
 * { x, y, width, height } desde su esquina. Sin tamaño natural (un SVG solo con viewBox) cuenta su proporción.
 */
export function fitted(fit, position, w, h, natural) {
  const ratio = natural?.ratio ?? (natural?.w && natural?.h ? natural.w / natural.h : null);
  const [px, py] = Array.isArray(position) ? position : [position, position];
  const inside = (by) => (w / h > ratio === (by === "contain") ? [h * ratio, h] : [w, w / ratio]);
  let [tw, th] = [w, h];
  if (fit === "cover" || fit === "contain") [tw, th] = ratio ? inside(fit) : [w, h];
  else if (fit === "none" || fit === "scale-down") {
    const small = ratio ? inside("contain") : [w, h];
    [tw, th] = natural?.w ? [natural.w, natural.h] : small;
    if (fit === "scale-down" && tw > small[0]) [tw, th] = small;
  } else if (fit != null && fit !== "fill") throw new Error(`unknown fit: ${fit} (use fill, cover, contain, none or scale-down)`);
  return { x: offsetIn(px, w - tw), y: offsetIn(py, h - th), width: tw, height: th };
}
