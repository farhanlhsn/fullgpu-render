// Dónde cae lo que pinta el reproductor: la traducción a JavaScript de native/src/matrix.rs y de los `Turn` y `Clip` de gpu.rs.

const NEAR = 1e-3; // más cerca de la cámara que esto no se dibuja
const FLAT = 1e4;

// ---------- Homografías: 9 números por filas que llevan (x, y, 1) a (x', y', w) ----------

/** De los 6 números de matrix() de CSS o los 9 por filas de un layout. */
export const matrixOf = (v) => (v.length === 6 ? [v[0], v[2], v[4], v[1], v[3], v[5], 0, 0, 1] : v);

const project = (m, x, y) => [0, 3, 6].map((i) => m[i] * x + m[i + 1] * y + m[i + 2]);
/** Primero `b` y luego `a`. */
const multiply = (a, b) => Array.from({ length: 9 }, (_, i) => [0, 1, 2].reduce((sum, k) => sum + a[Math.floor(i / 3) * 3 + k] * b[k * 3 + (i % 3)], 0));

/** Conserva el signo de w: un punto de pantalla que sale con w < 0 está detrás de la cámara. null si no tiene. */
export function inverse(m) {
  const minor = (r, c) => {
    const at = (i, j) => m[((r + i) % 3) * 3 + ((c + j) % 3)];
    return at(1, 1) * at(2, 2) - at(1, 2) * at(2, 1);
  };
  const det = m[0] * minor(0, 0) + m[1] * minor(0, 1) + m[2] * minor(0, 2);
  const inv = m.map((_, i) => minor(i % 3, Math.floor(i / 3)) / det);
  return Math.abs(det) > 1e-12 && inv.every(Number.isFinite) ? inv : null;
}

/** Sin perspectiva: las rectas paralelas lo siguen siendo. */
export const isAffine = (m) => m[6] === 0 && m[7] === 0;

/** Caja [x0, y0, x1, y1] de lo que se ve de un rectángulo [x, y, w, h] ya transformado; null si está entero detrás. */
export function projected(m, [x, y, w, h]) {
  const corners = [[x, y], [x + w, y], [x + w, y + h], [x, y + h]].map((p) => project(m, ...p));
  const seen = [];
  corners.forEach((a, i) => {
    const b = corners[(i + 1) % 4];
    if (a[2] >= NEAR) seen.push([a[0] / a[2], a[1] / a[2]]);
    // El lado que cruza el plano de la cámara se corta en él.
    if (a[2] >= NEAR !== b[2] >= NEAR) {
      const t = (NEAR - a[2]) / (b[2] - a[2]);
      seen.push([(a[0] + (b[0] - a[0]) * t) / NEAR, (a[1] + (b[1] - a[1]) * t) / NEAR]);
    }
  });
  if (!seen.length) return null;
  const [xs, ys] = [seen.map((p) => p[0]), seen.map((p) => p[1])];
  return [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)];
}

/** Lo que crece un rectángulo por cada lado para que en pantalla crezca un píxel. null si se ve de canto (o no se ve). */
export function grow(m, [x, y, w, h]) {
  let out = null;
  for (const [px, py] of [[x, y], [x + w, y], [x + w, y + h], [x, y + h], [x + w / 2, y + h / 2]]) {
    const [sx, sy, sw] = project(m, px, py);
    if (sw < NEAR) continue;
    // Derivadas de la posición en pantalla respecto a x e y.
    const d = (k) => [(m[k] - (sx / sw) * m[6 + k]) / sw, (m[3 + k] - (sy / sw) * m[6 + k]) / sw];
    const [dx, dy] = [d(0), d(1)];
    const area = Math.abs(dx[0] * dy[1] - dx[1] * dy[0]);
    const g = [Math.hypot(...dy) / area, Math.hypot(...dx) / area];
    if (g[0] < FLAT && g[1] < FLAT) out = out ? [Math.max(out[0], g[0]), Math.max(out[1], g[1])] : g;
  }
  return out;
}

/** Las filas para compose.wgsl; en la cuarta componente, `extra`. */
export const rows = (m, [a, b, c]) => [m[0], m[1], m[2], a, m[3], m[4], m[5], b, m[6], m[7], m[8], c];

// ---------- Giros: { cos, sin, x, y } de p' = R p + t o, si hacen algo más, { m } ----------

export const NO_TURN = Object.freeze({ cos: 1, sin: 0, x: 0, y: 0, m: null });

const apply = ({ cos, sin, x, y }, px, py) => [cos * px - sin * py + x, sin * px + cos * py + y];
const turnMatrix = ({ cos, sin, x, y }) => [cos, -sin, x, sin, cos, y, 0, 0, 1];
const then = (turn, m) => ({ ...NO_TURN, m: multiply(turn.m ?? turnMatrix(turn), m) });

/** Un giro de `angle` en torno a (px, py) dentro de `turn`. */
function around(turn, [angle, px, py]) {
  const [sin, cos] = [Math.sin(angle), Math.cos(angle)];
  const off = [px - (cos * px - sin * py), py - (sin * px + cos * py)];
  if (turn.m) return then(turn, turnMatrix({ cos, sin, x: off[0], y: off[1] }));
  const [x, y] = apply(turn, ...off);
  return { cos: turn.cos * cos - turn.sin * sin, sin: turn.sin * cos + turn.cos * sin, x, y, m: null };
}

/** Dónde caen los dibujos de un grupo que está en `turn`: primero lo gira `rotate` y luego lo mueve `matrix`. */
export function place(turn, { matrix, rotate }) {
  const outer = matrix ? then(turn, matrixOf(matrix)) : turn;
  return rotate ? around(outer, rotate) : outer;
}

export const turnRow = ({ cos, sin, x, y }) => [cos, sin, x, y];

/** Caja del lienzo [x0, y0, x1, y1] que ocupa un rectángulo [x, y, w, h]. Lo que no se ve da una del revés, que no toca nada. */
export function turnedBox(turn, rect) {
  if (turn.m) return projected(turn.m, rect) ?? [Infinity, Infinity, -Infinity, -Infinity];
  const [x, y, w, h] = rect;
  const c = [apply(turn, x, y), apply(turn, x + w, y), apply(turn, x, y + h), apply(turn, x + w, y + h)];
  const [xs, ys] = [c.map((p) => p[0]), c.map((p) => p[1])];
  return [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)];
}

const sameTurn = (a, b) => a === b || (a.cos === b.cos && a.sin === b.sin && a.x === b.x && a.y === b.y && (a.m === b.m || (!!a.m && !!b.m && a.m.every((v, i) => v === b.m[i]))));

// ---------- Cajas y recortes ----------

export const overlap = (a, b) => [Math.max(a[0], b[0]), Math.max(a[1], b[1]), Math.min(a[2], b[2]), Math.min(a[3], b[3])];
export const union = (a, b) => [Math.min(a[0], b[0]), Math.min(a[1], b[1]), Math.max(a[2], b[2]), Math.max(a[3], b[3])];
export const isEmpty = (b) => !(b[2] > b[0] && b[3] > b[1]);
export const spread = (b, m) => [b[0] - m, b[1] - m, b[2] + m, b[3] + m];

/** Recorte en vigor: { rect, radius, turn }, un rectángulo redondeado en las coordenadas de un grupo girado. */
export function clipOf({ rect: [x, y, w, h], radius = 0 }, turn) {
  return { rect: [x, y, Math.max(0, w), Math.max(0, h)], radius: Math.max(0, Math.min(radius, w / 2, h / 2)), turn };
}

const sides = ({ rect: [x, y, w, h] }) => [x, y, x + w, y + h];

/** Si el recorte `b` cabe entero en `a`, también en las esquinas. */
function holds(a, b) {
  const [p, q] = [sides(a), sides(b)];
  const fits = (m) => q[0] >= p[0] + m && q[1] >= p[1] + m && q[2] <= p[2] - m && q[3] <= p[3] - m;
  return fits(0) && (fits(a.radius * 0.2929) || (p.every((v, i) => v === q[i]) && b.radius >= a.radius));
}

/** Un solo recorte que hace lo que dos, o null si no lo hay. */
export function joinClips(a, b) {
  if (!sameTurn(a.turn, b.turn)) return null;
  if (holds(a, b)) return b;
  if (holds(b, a)) return a;
  if (a.radius !== 0 || b.radius !== 0) return null;
  const [x0, y0, x1, y1] = overlap(sides(a), sides(b));
  return { ...a, rect: [x0, y0, Math.max(0, x1 - x0), Math.max(0, y1 - y0)] };
}
