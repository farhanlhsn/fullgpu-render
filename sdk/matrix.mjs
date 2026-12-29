// Matrices de las transformaciones. Las de 4x4 son listas de 16 números por columnas, como `matrix3d()` de CSS; una vista de
// frente se queda en una homografía de 9 números por filas, que lleva (x, y, 1) a (x', y', w) y es lo que dibuja el motor.

export const IDENTITY = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
export const FLAT = [1, 0, 0, 0, 1, 0, 0, 0, 1];

/** Producto de matrices 4x4: la última es la que se aplica primero, como en `transform`. */
export const multiply = (...all) =>
  all.reduce((a, b) => {
    const out = [];
    for (let c = 0; c < 4; c++) for (let r = 0; r < 4; r++) out.push(a[r] * b[c * 4] + a[4 + r] * b[c * 4 + 1] + a[8 + r] * b[c * 4 + 2] + a[12 + r] * b[c * 4 + 3]);
    return out;
  });

export const translation = (x, y, z = 0) => [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, x, y, z, 1];
export const scaling = (x, y = x, z = 1) => [x, 0, 0, 0, 0, y, 0, 0, 0, 0, z, 0, 0, 0, 0, 1];
export const skewing = (ax, ay = 0) => [1, Math.tan((ay * Math.PI) / 180), 0, 0, Math.tan((ax * Math.PI) / 180), 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
/** Lo que está a z = d o más cerca queda detrás del ojo. Como en CSS, d no baja de 1. */
export const perspective = (d) => [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, -1 / Math.max(1, d), 0, 0, 0, 1];
/** `m` alrededor de un punto. */
export const around = (m, x, y, z = 0) => multiply(translation(x, y, z), m, translation(-x, -y, -z));

/** Giro de `deg` grados en torno a un eje (rotate3d). */
export function rotation(deg, x = 0, y = 0, z = 1) {
  const n = Math.hypot(x, y, z);
  if (!n) return IDENTITY;
  [x, y, z] = [x / n, y / n, z / n];
  // Los cuartos de vuelta, exactos: a 90 grados una cara queda de canto y no a 1e-17 de estarlo.
  const quarter = (((deg / 90) % 4) + 4) % 4;
  const [s, c] = Number.isInteger(quarter) ? [[0, 1], [1, 0], [0, -1], [-1, 0]][quarter] : [Math.sin((deg * Math.PI) / 180), Math.cos((deg * Math.PI) / 180)];
  const t = 1 - c;
  return [t * x * x + c, t * x * y + s * z, t * x * z - s * y, 0, t * x * y - s * z, t * y * y + c, t * y * z + s * x, 0, t * x * z + s * y, t * y * z - s * x, t * z * z + c, 0, 0, 0, 0, 1];
}

/** Matriz de un usuario (6 números como `matrix()` o 16 como `matrix3d()`) en 4x4. */
export function matrix4(m) {
  if (m.length === 16) return m;
  if (m.length !== 6) throw new Error(`a matrix has 6 or 16 numbers, got ${m.length}`);
  const [a, b, c, d, e, f] = m;
  return [a, b, 0, 0, c, d, 0, 0, 0, 0, 1, 0, e, f, 0, 1];
}

/** Homografía del plano z = 0 de una 4x4: así se aplana un elemento que no es `preserve-3d`. */
export const flatten = (m) => [m[0], m[4], m[12], m[1], m[5], m[13], m[3], m[7], m[15]];

/** La `matrix` de un group del motor (6 números como `matrix()` o los 9) como homografía. */
export const homography = (m) => (m.length === 6 ? [m[0], m[2], m[4], m[1], m[3], m[5], 0, 0, 1] : m);

/** Homografías: primero `b` y luego `a`. */
export const compose = (a, b) => Array.from({ length: 9 }, (_, i) => [0, 1, 2].reduce((n, k) => n + a[i - (i % 3) + k] * b[k * 3 + (i % 3)], 0));

/** (x, y, w) de un punto por una homografía. */
const through = (h, x, y) => [0, 3, 6].map((r) => h[r] * x + h[r + 1] * y + h[r + 2]);

/** { x, y, scale, rotate (grados) } si la homografía solo desplaza, escala por igual y gira; si no, null. */
export function similarity(h) {
  const [a, c, e, b, d, f, g, k, w] = h;
  const size = Math.max(Math.abs(a), Math.abs(b), Math.abs(c), Math.abs(d));
  if (!(w > 0) || !(size > 0) || Math.abs(a - d) > size * 1e-7 || Math.abs(b + c) > size * 1e-7) return null;
  // Lo que cambia w en 1e5 px.
  if (Math.max(Math.abs(g), Math.abs(k)) * 1e5 > w * 1e-3) return null;
  return { x: e / w, y: f / w, scale: Math.hypot(a, b) / w, rotate: Math.abs(b) < size * 1e-9 && a > 0 ? 0 : (Math.atan2(b, a) * 180) / Math.PI };
}

/** Cuánto estira una homografía alrededor de (x, y) en la dirección en que más estira; 0 si está detrás de la cámara. */
export function stretch(h, x = 0, y = 0) {
  const [sx, sy, w] = through(h, x, y);
  if (w <= 1e-3) return 0;
  const [a, b, c, d] = [h[0] - (sx / w) * h[6], h[1] - (sx / w) * h[7], h[3] - (sy / w) * h[6], h[4] - (sy / w) * h[7]].map((v) => v / w);
  const [p, q] = [(a * a + b * b + c * c + d * d) / 2, a * d - b * c];
  return Math.sqrt(p + Math.sqrt(Math.max(0, p * p - q * q)));
}

/** Lo mayor que se ve en un lienzo de `width` x `height` algo dibujado en la caja [x, y, w, h] a través de `h`. */
export function seenScale(h, [x, y, w, ht], width, height) {
  const middle = stretch(h, x + w / 2, y + ht / 2);
  let most = 0;
  for (let i = 0; i <= 6; i++) {
    for (let j = 0; j <= 6; j++) {
      const p = [x + (w * i) / 6, y + (ht * j) / 6];
      const [sx, sy, sw] = through(h, ...p);
      if (sw > 1e-3 && sx >= -0.1 * width * sw && sx <= 1.1 * width * sw && sy >= -0.1 * height * sw && sy <= 1.1 * height * sw) most = Math.max(most, stretch(h, ...p));
    }
  }
  // Lo que roza la cámara crece sin fin: ahí se ve borroso de todos modos.
  return Math.min(most || middle, (middle || most) * 8);
}

/** Determinante de una homografía: 0 si se ve de canto. */
export const determinant = (h) => h[0] * (h[4] * h[8] - h[5] * h[7]) - h[1] * (h[3] * h[8] - h[5] * h[6]) + h[2] * (h[3] * h[7] - h[4] * h[6]);

/** Si de un plano se ve la cara de atrás (`backface-visibility`). Un espejo (scaleX(-1)) no le da la vuelta, como en Chrome. */
export function facesAway(m) {
  const at = (r, c) => m[c * 4 + r];
  const minor = (rows, cols) => {
    if (rows.length === 1) return at(rows[0], cols[0]);
    return rows.length ? cols.reduce((n, c, i) => n + (i % 2 ? -1 : 1) * at(rows[0], c) * minor(rows.slice(1), cols.filter((k) => k !== c)), 0) : 1;
  };
  return minor([0, 1, 3], [0, 1, 3]) * minor([0, 1, 2, 3], [0, 1, 2, 3]) < 0;
}

/** Esquinas de la caja [x, y, w, h] puesta en el espacio por `m`, ya en perspectiva y sin lo que queda detrás de la cámara. */
export function corners(m, [x, y, w, h]) {
  const all = [[x, y], [x + w, y], [x + w, y + h], [x, y + h]].map(([px, py]) => [0, 1, 2, 3].map((r) => m[r] * px + m[4 + r] * py + m[12 + r]));
  const near = 1e-3;
  return all.flatMap((a, i) => {
    const b = all[(i + 1) % 4];
    const out = a[3] >= near ? [a] : [];
    if (a[3] >= near !== b[3] >= near) {
      const t = (near - a[3]) / (b[3] - a[3]);
      out.push(a.map((v, k) => v + (b[k] - v) * t));
    }
    return out.map((p) => [p[0] / p[3], p[1] / p[3], p[2] / p[3]]);
  });
}

const EPS = 0.05; // px: más juntos que esto, dos planos son el mismo

/** Plano de un polígono con la normal hacia quien mira (+z), o null si está de canto. */
function planeOf(points) {
  const n = [0, 0, 0];
  points.forEach((p, i) => {
    const q = points[(i + 1) % points.length];
    for (let k = 0; k < 3; k++) n[k] += (p[(k + 1) % 3] - q[(k + 1) % 3]) * (p[(k + 2) % 3] + q[(k + 2) % 3]);
  });
  const size = Math.hypot(...n) * Math.sign(n[2]);
  if (!(Math.abs(n[2]) > Math.abs(size) * 1e-6)) return null;
  const unit = n.map((v) => v / size);
  return { unit, at: unit.reduce((s, v, k) => s + v * points[0][k], 0) };
}

/** 1 si `points` está delante del plano, -1 si detrás, 0 si en él y null si lo cruza. */
function sideOf(plane, points) {
  const d = points.map((p) => p.reduce((s, v, k) => s + v * plane.unit[k], 0) - plane.at);
  const [lo, hi] = [Math.min(...d), Math.max(...d)];
  if (lo >= -EPS) return hi > EPS ? 1 : 0;
  return hi <= EPS ? -1 : null;
}

/** Si dos polígonos se atraviesan: los trozos que cada uno corta del plano del otro coinciden en parte. */
function cross(a, b) {
  const cut = (points, plane) => {
    const d = points.map((p) => p.reduce((s, v, k) => s + v * plane.unit[k], 0) - plane.at);
    return points.flatMap((p, i) => {
      const j = (i + 1) % points.length;
      return d[i] < 0 === d[j] < 0 ? [] : [p.map((v, k) => v + ((points[j][k] - v) * d[i]) / (d[i] - d[j]))];
    });
  };
  // Las caras de un cubo solo comparten una arista: cada una tiene que pasar de verdad al otro lado.
  if (!a.plane || !b.plane || sideOf(b.plane, a.points) != null || sideOf(a.plane, b.points) != null) return false;
  const [m, n] = [a.plane.unit, b.plane.unit];
  const line = [0, 1, 2].map((k) => m[(k + 1) % 3] * n[(k + 2) % 3] - m[(k + 2) % 3] * n[(k + 1) % 3]);
  const size = Math.hypot(...line);
  const [s, t] = [cut(a.points, b.plane), cut(b.points, a.plane)].map((ps) => ps.map((p) => p.reduce((sum, v, k) => sum + (v * line[k]) / size, 0)));
  return s.length > 1 && t.length > 1 && Math.min(Math.max(...s), Math.max(...t)) - Math.max(Math.min(...s), Math.min(...t)) > EPS;
}

const depth = (points) => points.reduce((n, p) => n + p[2], 0) / points.length;

/** Quién va delante: > 0 si `a`, < 0 si `b` y 0 si da igual. Dos planos que se cruzan van por la profundidad de su centro. */
function inFront(a, b) {
  for (const k of [0, 1]) if (a.box[k] >= b.box[k + 2] - EPS || b.box[k] >= a.box[k + 2] - EPS) return 0; // no se tapan
  const byB = b.plane && sideOf(b.plane, a.points);
  if (byB != null) return byB;
  const byA = a.plane && sideOf(a.plane, b.points);
  if (byA != null) return -byA;
  return depth(a.points) - depth(b.points);
}

/**
 * Orden en que se pintan unos polígonos del espacio (listas de puntos, ver `corners`), de atrás adelante: índices. Los que
 * están en el mismo plano o no se tapan conservan su orden. `crossed()`: se le llama si hay dos que se atraviesan, que habría que
 * partir por donde se cortan.
 */
export function paintOrder(polygons, crossed = () => {}) {
  const all = polygons.map((points) => ({ points, plane: points.length > 2 ? planeOf(points) : null, box: [0, 1].map((k) => Math.min(...points.map((p) => p[k]))).concat([0, 1].map((k) => Math.max(...points.map((p) => p[k])))) }));
  const before = all.map(() => new Set());
  for (let i = 0; i < all.length; i++) {
    for (let j = i + 1; j < all.length; j++) {
      if (!all[i].points.length || !all[j].points.length) continue;
      const f = inFront(all[i], all[j]);
      if (cross(all[i], all[j])) crossed();
      if (f > 0) before[i].add(j);
      else if (f < 0) before[j].add(i);
    }
  }
  const left = new Set(all.keys());
  const out = [];
  while (left.size) {
    let next = [...left].find((i) => ![...before[i]].some((j) => left.has(j)));
    // Se tapan en círculo: primero el que está más lejos.
    next ??= [...left].reduce((a, b) => (depth(all[b].points) < depth(all[a].points) ? b : a));
    left.delete(next);
    out.push(next);
  }
  return out;
}
