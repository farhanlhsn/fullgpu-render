// Qué parte del lienzo ocupan unos dibujos del motor, sin pintarlos: para elegir el tamaño de lo que se ve en perspectiva y para
// saber si algo translúcido se pisa a sí mismo.
import * as mat from "./matrix.mjs";

const guess = ({ text, fontSize, maxWidth = Infinity, lineHeight = fontSize * 1.3 }) => {
  const lines = text.split("\n");
  const long = Math.max(...lines.map((l) => l.length)) * fontSize * 0.55;
  return [Math.min(long, maxWidth), lineHeight * Math.max(lines.length, Math.ceil(long / maxWidth))];
};

const union = (a, b) => (a && b ? [Math.min(a[0], b[0]), Math.min(a[1], b[1]), Math.max(a[2], b[2]), Math.max(a[3], b[3])] : (a ?? b));

/**
 * Caja aproximada [x0, y0, x1, y1] de unos dibujos ya compilados. `find(id)`: su texto o su SVG; un texto lleva `size` ([ancho,
 * alto]) si se sabe lo que mide, y si no se calcula a ojo.
 */
export function extentOf(draws, find) {
  const sides = ([x, y, w, h]) => [x, y, x + w, y + h];
  return draws.reduce((all, d) => {
    if (d.kind === "paint" && !d.rect) return union(all, extentOf([d.text], find));
    if (d.kind === "paint" || d.kind === "transition" || d.quad) return union(all, sides(d.rect ?? d.quad));
    if (d.kind === "svg") return union(all, sides([d.x, d.y, find(d.id).width * d.scale, find(d.id).height * d.scale]));
    if (d.kind === "text") {
      const [w, h] = (find(d.id).size ?? guess(find(d.id))).map((v) => v * d.scale);
      return union(all, sides([d.align === "left" ? d.cx : d.cx - w / 2, d.anchorBottom ? d.cy - h : d.cy - h / 2, w, h]));
    }
    let box = union(extentOf(d.draws, find), d.backdrop && sides(d.backdrop.rect));
    if (box && d.clip) box = [Math.max(box[0], d.clip.rect[0]), Math.max(box[1], d.clip.rect[1]), Math.min(box[2], d.clip.rect[0] + d.clip.rect[2]), Math.min(box[3], d.clip.rect[1] + d.clip.rect[3])];
    if (box && d.matte && !d.matte.invert) {
      const open = extentOf(d.matte.draws, find);
      box = open && [Math.max(box[0], open[0]), Math.max(box[1], open[1]), Math.min(box[2], open[2]), Math.min(box[3], open[3])];
    }
    if (!box) return all;
    const [x0, y0, x1, y1] = box;
    let m = d.matrix ? mat.homography(d.matrix) : mat.FLAT;
    if (d.rotate) m = mat.compose(m, turnAbout(...d.rotate));
    const at = [[x0, y0], [x1, y0], [x1, y1], [x0, y1]].map(([x, y]) => [0, 3, 6].map((i) => m[i] * x + m[i + 1] * y + m[i + 2])).filter((p) => p[2] > 1e-3);
    return at.reduce((a, [x, y, w]) => union(a, [x / w, y / w, x / w, y / w]), all);
  }, null);
}

/** Homografía de un giro de `a` radianes en torno a (x, y). */
export const turnAbout = (a, x, y) => [Math.cos(a), -Math.sin(a), x - Math.cos(a) * x + Math.sin(a) * y, Math.sin(a), Math.cos(a), y - Math.sin(a) * x - Math.cos(a) * y, 0, 0, 1];

/** Si un group se compone aparte: lo de dentro ya es un solo dibujo. */
const isLayer = (d) => (d.opacity ?? 1) < 1 || ["blur", "filters", "mask", "matte", "blend", "isolate", "backdrop"].some((k) => d[k]);

/** Hasta dónde se salen de su caja un desenfoque y unos filtros. */
const spill = ({ blur = 0, filters = [] }) =>
  filters.reduce((n, f) => n + 3 * (f.sigma ?? 0) + Math.max(0, ...(f.offset ?? []).map(Math.abs)), 3 * blur);

const grow = ([x0, y0, x1, y1], by) => [x0 - by, y0 - by, x1 + by, y1 + by];

/**
 * Lo que puede tocar un dibujo: { box: [x0, y0, x1, y1], radius (el de sus esquinas), hole }, o null si no se ve. `hole`: { rect,
 * radius }, lo de dentro de la caja donde seguro que no pinta (bajo una sombra recortada, dentro de un borde).
 */
function footprint(d, find) {
  if ((d.color?.[3] === 0 && !d.gradient) || d.opacity === 0) return null;
  const box = extentOf([d], find);
  if (!box) return null;
  const widest = (radii) => Math.max(0, ...(radii ?? []).flat());
  if (d.kind === "group") return { box: grow(box, spill(d)), radius: d.clip?.radius ?? 0 };
  if (d.shadow?.inset) return { box, radius: 0 };
  if (d.shadow) return { box: grow(box, 3 * d.shadow.sigma), radius: 0, hole: { rect: d.shadow.hole, radius: widest(d.shadow.holeRadii) } };
  if (d.softness > 1) return { box: extentOf([{ quad: d.quad }], find), radius: 0, hole: d.cutout && { rect: d.cutout, radius: d.radius } };
  const radius = d.radius ?? Math.min(...(d.radii ?? [[0]]).flat());
  const widths = d.border?.widths ?? (d.stroke && Array(4).fill(d.stroke));
  if (!widths) return { box, radius };
  const [t, r, b, l] = widths;
  const [x, y, w, h] = d.rect;
  return { box, radius, hole: { rect: [x + l, y + t, w - l - r, h - t - b], radius: Math.max(0, (d.radius ?? widest(d.radii)) - Math.min(...widths)) } };
}

/** Si una caja cabe en un hueco, contando con sus esquinas. */
function fits({ rect: [x, y, w, h], radius }, [x0, y0, x1, y1], own) {
  const inside = (m) => x0 >= x + m - 0.01 && y0 >= y + m - 0.01 && x1 <= x + w - m + 0.01 && y1 <= y + h - m + 0.01;
  return inside(0) && (own >= radius - 0.01 || inside(radius * 0.2929));
}

/** Si dos de unos dibujos pueden pisarse, mirando solo sus cajas: translúcidos, se verían el uno a través del otro. */
export function overlaps(draws, find) {
  if (draws.some((d) => (d.kind === "group" && !isLayer(d) && overlaps(d.draws, find)) || d.bg?.color[3] > 0)) return true;
  if (draws.length < 2) return false;
  const all = draws.map((d) => footprint(d, find)).filter(Boolean).sort((a, b) => a.box[0] - b.box[0]);
  let open = [];
  for (const b of all) {
    open = open.filter((a) => a.box[2] > b.box[0] + 0.01);
    for (const a of open) {
      const both = [b.box[0], Math.max(a.box[1], b.box[1]), Math.min(a.box[2], b.box[2]), Math.min(a.box[3], b.box[3])];
      if (both[2] - both[0] <= 0.01 || both[3] - both[1] <= 0.01) continue;
      // Un dibujo recortado por la caja del otro tiene ahí las esquinas rectas.
      const own = (f) => (f.box.every((v, i) => v === both[i]) ? f.radius : 0);
      if ((a.hole && fits(a.hole, both, own(b))) || (b.hole && fits(b.hole, both, own(a)))) continue;
      return true;
    }
    open.push(b);
  }
  return false;
}
