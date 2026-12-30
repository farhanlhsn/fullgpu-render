// Lo que Yoga hace de otra manera que CSS cuando un flex parte en líneas (`flex-wrap`): al colocarlas deja a cada caja sin sus márgenes de
// ese eje, una línea sola no la mueve `align-content`, y lo que `space-between` y compañía dejan entre ellas se lo suma a lo que se estira.
// Aquí Yoga solo las pone seguidas; lo demás lo hace `settle`.
import Yoga, { Align, Display, Edge, Unit } from "yoga-layout";

export const wraps = (s) => /flex$/.test(s?.display) && /^wrap/.test(s.flexWrap);

const plain = (v) => String(v ?? "normal").replace(/^(un)?safe /, "");
/** Lo que se le pide a Yoga: que las líneas llenen la caja o que vayan seguidas. */
export const packing = (v) => (/^(normal|stretch)$/.test(plain(v)) ? Align.Stretch : Align.FlexStart);

/** Cómo se alinea una caja en su línea: "stretch", "start", "center", "end" o "baseline". */
export function alignOf(c, b) {
  const own = plain(c.style?.alignSelf);
  const v = /^(auto|normal)$/.test(own) ? plain(b.style.alignItems) : own;
  return v === "normal" ? "stretch" : v.replace(/^flex-/, "");
}

/** Lo que hay antes de la primera línea y entre cada dos, si sobran `free` px (o faltan, y no se reparten). */
function spread(how, free, count, back) {
  if (how === "center") return [free / 2, 0];
  if (/end$/.test(how)) return [free, 0];
  // Sin sitio, estas dos empiezan arriba (o a la izquierda), también con las líneas del revés.
  if (free <= 0) return [back && /^space-(around|evenly)$/.test(how) ? free : 0, 0];
  if (how === "space-between") return [0, count > 1 ? free / (count - 1) : 0];
  if (how === "space-around") return [free / count / 2, free / count];
  if (how === "space-evenly") return [free / (count + 1), free / (count + 1)];
  return [0, 0];
}

/** Lo que `position: relative` mueve una caja de `size` px de sitio entre dos lados. */
function nudge(c, start, end, size) {
  if (c.style?.position !== "relative") return 0;
  const at = (e) => {
    const { unit, value } = c.node.getPosition(e);
    return unit === Unit.Point ? value : unit === Unit.Percent ? (value * size) / 100 : null;
  };
  return at(start) ?? -(at(end) ?? 0);
}

const isAuto = (n, e) => n.getMargin(e).unit === Unit.Auto;

/** Deja en `cell` lo que hay que mover cada caja de las líneas de `b` desde donde la ha puesto Yoga. */
export function settle(b, isOut) {
  const { node, style } = b;
  const column = /^column/.test(style.flexDirection);
  const reverse = /reverse$/.test(style.flexDirection);
  const back = style.flexWrap === "wrap-reverse";
  const [across, down] = [[Edge.Left, Edge.Right], [Edge.Top, Edge.Bottom]];
  const [[near, far], [from, to]] = column ? [down, across] : [across, down];
  const [wide, high] = [(n) => n.getComputedWidth(), (n) => n.getComputedHeight()];
  const [long, thick] = column ? [high, wide] : [wide, high];
  const [x, y] = [(n) => n.getComputedLeft(), (n) => n.getComputedTop()];
  const [along, at] = column ? [y, x] : [x, y];
  const inset = (e) => node.getComputedPadding(e) + node.getComputedBorder(e);
  const [length, inner] = [long(node) - inset(near) - inset(far), thick(node) - inset(from) - inset(to)];
  const outer = ({ node: n }) => thick(n) + n.getComputedMargin(from) + n.getComputedMargin(to);

  // Una línea nueva vuelve atrás: empieza antes de donde acababa la caja anterior.
  const lines = [];
  let reached = null;
  for (const c of b.children) {
    if (c.kind === "audio" || isOut(c.style)) continue;
    const n = c.node;
    const start = along(n) - n.getComputedMargin(near) - nudge(c, near, far, length);
    const end = start + n.getComputedMargin(near) + long(n) + n.getComputedMargin(far);
    if (reached == null || (reverse ? end > reached + 0.01 : start < reached - 0.01)) lines.push({ items: [], size: 0 });
    reached = reverse ? start : end;
    lines.at(-1).items.push(c);
  }
  if (!lines.length) return;

  const gap = b.gaps?.[column ? 1 : 0] ?? 0;
  for (const l of lines) l.size = Math.max(...l.items.map(outer));
  const used = () => lines.reduce((v, l) => v + l.size, gap * (lines.length - 1));
  let [lead, between] = [0, 0];
  if (packing(style.alignContent) === Align.FlexStart) [lead, between] = spread(plain(style.alignContent), inner - used(), lines.length, back);
  else {
    // Lo que sobra se reparte entre todas: las que llevan algo estirado ya miden lo suyo.
    const short = lines.filter((l) => !l.items.some((c) => alignOf(c, b) === "stretch" && c.style?.[column ? "width" : "height"] == null && !isAuto(c.node, from) && !isAuto(c.node, to)));
    const share = Math.max(0, inner - used()) / (short.length || 1);
    for (const l of short) l.size += share;
  }
  let edge = lead;
  for (const l of lines) {
    const start = inset(from) + (back ? inner - edge - l.size : edge);
    for (const c of l.items) {
      const n = c.node;
      const how = alignOf(c, b);
      const free = l.size - outer(c);
      const [auto0, auto1] = [isAuto(n, from), isAuto(n, to)];
      let lean = 0;
      if (auto0 || auto1) lean = auto0 ? Math.max(0, free) / (auto1 ? 2 : 1) : 0;
      else if (how === "center") lean = free / 2;
      else if (how === "end" ? !back : back && how !== "start") lean = free;
      else if (how === "start" && back) lean = free;
      const v = how === "baseline" ? (back ? -lead : lead) : start + lean + n.getComputedMargin(from) + nudge(c, from, to, inner) - at(n);
      c.cell = column ? [v, 0] : [0, v];
    }
    edge += l.size + gap + between;
  }
}

/** Prepara el nodo de un flex que parte en líneas, ya con lo que lleva dentro. Devuelve los que añade. */
export function prepare(b, config, late, isOut) {
  const { node } = b;
  // Un margen `auto` de ese eje quita el estirarla; Yoga la estira igual al colocar las líneas.
  const column = /^column/.test(b.style.flexDirection);
  const sides = column ? [Edge.Left, Edge.Right] : [Edge.Top, Edge.Bottom];
  for (const { node: n } of b.children) if (sides.some((e) => isAuto(n, e))) n.setAlignSelf(Align.FlexStart);
  if (column) keepHeights(b, late, isOut);
  // A la única caja que puede crecer y encoger la cuenta como de 0 px al partir, y no parte donde debe. Con otra que encoja, aunque no se vea, no.
  const other = Yoga.Node.create(config);
  other.setDisplay(Display.None);
  other.setFlexShrink(1);
  node.insertChild(other, node.getChildCount());
  return [other];
}

/** Al estirar una caja a lo ancho de su columna, Yoga le suma al alto los márgenes de los lados en vez de los de arriba y abajo. */
function keepHeights(b, late, isOut) {
  const margins = (n, a, z) => n.getComputedMargin(a) + n.getComputedMargin(z);
  const extra = ({ node: n }) => margins(n, Edge.Left, Edge.Right) - margins(n, Edge.Top, Edge.Bottom);
  const items = b.children.filter((c) => c.kind === "element" && !isOut(c.style) && (c.style.width ?? "auto") === "auto" && alignOf(c, b) === "stretch"
    && !isAuto(c.node, Edge.Left) && !isAuto(c.node, Edge.Right));
  // Sin márgenes a los lados a veces no la vuelve a medir, y no se sabe cuáles: con uno que no se ve, siempre.
  const none = (n, ...edges) => edges.every((e) => !(n.getMargin(e).value > 0 || n.getMargin(e).value < 0));
  for (const { node: n } of items) if (none(n, Edge.Left, Edge.Right) && !none(n, Edge.Top, Edge.Bottom)) n.setMargin(Edge.Right, 0.001);
  let [held, size] = [[], null];
  const reset = () => {
    for (const [n, min, max] of held) {
      n.setMinHeight(given(min));
      n.setMaxHeight(given(max));
    }
    [held, size] = [[], null];
  };
  if (items.length) late.push({ b, reset, check() {
    const now = [b.node.getComputedWidth(), b.node.getComputedHeight()];
    if (size) {
      if (now.every((v, i) => Math.abs(v - size[i]) < 0.01)) return false;
      reset(); // con otro sitio, otros altos
      return true;
    }
    size = now;
    for (const c of items) if (Math.abs(extra(c)) > 0.01) {
      const n = c.node;
      const high = n.getComputedHeight() - extra(c);
      held.push([n, n.getMinHeight(), n.getMaxHeight()]);
      n.setMinHeight(high);
      n.setMaxHeight(high);
    }
    return held.length > 0;
  } });
}

/** Un valor leído de Yoga, para volver a ponerlo. */
const given = ({ unit, value }) => (unit === Unit.Point ? value : unit === Unit.Percent ? `${value}%` : undefined);
