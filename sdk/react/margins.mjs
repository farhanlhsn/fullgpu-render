// Márgenes verticales que se funden (CSS 2.1, 8.3.1). Yoga no los junta: antes de calcular se decide aquí qué margen queda entre
// cada dos cajas de un bloque y cuál se sale por arriba o por abajo del que las contiene, y eso es lo que se le da a Yoga.
import { Edge } from "yoga-layout";

/** Márgenes que se tocan: el mayor de los positivos y el menor de los negativos, que se suman. */
const strut = (...values) => values.reduce((m, v) => (v > 0 ? { up: Math.max(m.up, v), down: m.down } : { up: m.up, down: Math.min(m.down, v) }), { up: 0, down: 0 });
const join = (...all) => ({ up: Math.max(...all.map((m) => m.up)), down: Math.min(...all.map((m) => m.down)) });
const sum = (m) => m.up + m.down;

/** Lo que se sabe de los márgenes de una caja mientras valga su nodo de Yoga (que nace con `fold` a null). */
export const foldOf = (b) => (b.fold ??= { [Edge.Top]: 0, [Edge.Bottom]: 0, before: null, last: null, grown: false, watched: false });

/** Pone en su nodo de Yoga un margen que ha cambiado. */
function give(b, edge, v) {
  const fold = foldOf(b);
  if (fold[edge] === v) return;
  fold[edge] = v;
  b.node.setMargin(edge, v);
}

/**
 * Reparte los márgenes de lo que hay dentro de `b`. `what(b)` dice de una caja:
 * - block: si lleva dentro cajas en bloque en el flujo (y no texto, una imagen, o hijos de un flex);
 * - flow: esas cajas; `closed`: [arriba, abajo], si algo impide que los márgenes de dentro salgan por ahí;
 * - empty: si, sin nada dentro que ocupe, sus dos márgenes se tocan;
 * - own: [margin-top, margin-bottom], en px;
 * - leaf: si lo que lleva dentro se calcula aparte (una rejilla);
 * - drop: si el último margen de dentro no cuenta para nada (su alto no sale de lo que lleva dentro).
 * Devuelve los márgenes que asoman por arriba y por abajo, y si se tocan (`through`).
 */
export function collapse(b, what) {
  const { block, flow, closed, empty, own, drop, leaf } = what(b);
  const [first, last] = own.map((v) => strut(v));
  if (!block && !leaf) for (const c of b.children) collapse(c, what);
  if (!block) return { top: first, bottom: last, through: false };
  let cur = strut(); // los márgenes que se van juntando desde la última caja
  let used = 0; // lo que de ellos ya se ha puesto delante de cajas vacías
  let lead = null; // los que salen por arriba, cuando ya se saben
  let prev = null;
  for (const c of flow) {
    const m = collapse(c, what);
    const start = lead == null && !closed[0]; // aún se tocan con el margen de arriba de `b`
    foldOf(c).before = { prev, gap: start ? 0 : sum(cur) - used };
    if (c.out) continue;
    if (prev) give(prev, Edge.Bottom, 0);
    if (m.through) {
      // Queda donde estaría si tuviera algo dentro: su margen de abajo no cuenta para ella.
      const at = start ? 0 : sum(join(cur, m.head));
      give(c, Edge.Top, at - used);
      used = at;
      cur = join(cur, m.top);
    } else {
      const all = join(cur, m.top);
      if (start) lead = all;
      give(c, Edge.Top, start ? 0 : sum(all) - used);
      lead ??= strut();
      cur = m.bottom;
      used = 0;
    }
    prev = c;
  }
  foldOf(b).last = prev;
  if (lead == null && !closed[0]) {
    // Nada de dentro ocupa sitio.
    if (prev) give(prev, Edge.Bottom, -used);
    const head = join(first, cur);
    return empty ? { top: join(head, last), bottom: join(head, last), head, through: true } : { top: head, bottom: last, through: false };
  }
  if (prev) give(prev, Edge.Bottom, closed[1] && !drop ? sum(cur) - used : -used);
  return { top: closed[0] ? first : join(first, lead), bottom: closed[1] || drop ? last : join(cur, last), through: false };
}
