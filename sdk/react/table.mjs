// Tablas (CSS 2.1, capítulo 17, y CSS Tables 3): <table> y los `display: table-*`. Como una rejilla (cells.mjs), para Yoga una tabla es
// una hoja que se mide sola. Cada celda y cada leyenda tienen su propio árbol, que se calcula con el ancho que les toca; los grupos y las
// filas son cajas que solo dicen dónde está y qué se pinta detrás de sus celdas. Los tamaños se reparten en table-sizes.mjs.
import { Direction, Edge } from "yoga-layout";
import { Apart, edges, margins } from "./cells.mjs";
import * as css from "./css.mjs";
import * as look from "./paint.mjs";
import { ceil, columnWidths, floor, rowHeights, spanned, tracksOf } from "./table-sizes.mjs";

// ---------- Lo que el navegador da a cada etiqueta ----------

const GROUP = { verticalAlign: "middle" };
const CELL = { display: "table-cell", paddingTop: 1, paddingRight: 1, paddingBottom: 1, paddingLeft: 1 };
export const UA = {
  table: { display: "table", borderCollapse: "separate", borderSpacing: 2, textIndent: 0 },
  caption: { display: "table-caption", textAlign: "-webkit-center" },
  colgroup: { display: "table-column-group" },
  col: { display: "table-column" },
  thead: { display: "table-header-group", ...GROUP },
  tbody: { display: "table-row-group", ...GROUP },
  tfoot: { display: "table-footer-group", ...GROUP },
  tr: { display: "table-row" },
  td: CELL,
  // Centrado, si nadie de fuera ha dicho otra cosa: ver inherit en layout.mjs.
  th: { ...CELL, fontWeight: 700, textAlign: "-internal-center" },
};

/** Atributos de HTML que cuentan como estilos, por debajo de los del proyecto. */
export const ATTRIBUTES = ["width", "height", "align", "valign", "vAlign", "bgcolor", "bgColor", "border", "cellPadding", "cellpadding", "cellSpacing", "cellspacing", "nowrap", "noWrap"];
const amount = (v) => (Number.isFinite(parseFloat(v)) ? Math.max(0, parseFloat(v)) : 0);
const sizeOf = (v) => (/^\s*\d*\.?\d+%/.test(v) ? `${parseFloat(v)}%` : amount(v) || null);
const made = new Map();

/** Lo que los atributos de un <table> dicen de sus celdas, o null. */
export function cellHints({ border, cellPadding, cellpadding = cellPadding } = {}) {
  const lined = border != null && border !== false && Number(border) !== 0;
  return lined || cellpadding != null ? { lined, padding: cellpadding == null ? null : amount(cellpadding) } : null;
}

/** Estilos del navegador de una etiqueta de tabla, con los de sus atributos. `cells`: ver cellHints. */
export function uaOf({ type, props }, cells) {
  const ua = UA[type];
  const isCell = type === "td" || type === "th";
  if (!(isCell && cells) && !ATTRIBUTES.some((k) => props?.[k] != null)) return ua;
  const said = Object.fromEntries(ATTRIBUTES.map((k) => [k.toLowerCase(), props[k]]).filter(([, v]) => v != null));
  // El mismo objeto para lo mismo: styles.mjs guarda lo que calcula de cada uno.
  const key = JSON.stringify([type, said, isCell && cells]);
  if (made.has(key)) return made.get(key);
  if (made.size > 1000) made.clear();
  const out = { ...ua };
  const { width, height, align, valign, bgcolor, border, cellspacing, nowrap } = said;
  if (type !== "tr" && sizeOf(width) != null) out.width = sizeOf(width);
  if (type !== "col" && type !== "colgroup" && sizeOf(height) != null) out.height = sizeOf(height);
  if (bgcolor != null) out.backgroundColor = /^[\da-f]{6}$/i.test(bgcolor) ? `#${bgcolor}` : bgcolor;
  if (valign != null) out.verticalAlign = String(valign).toLowerCase();
  if (type === "caption" && /^bottom$/i.test(align)) out.captionSide = "bottom";
  else if (type === "table") {
    if (/^center$/i.test(align)) Object.assign(out, { marginLeft: "auto", marginRight: "auto" });
    if (cellspacing != null) out.borderSpacing = amount(cellspacing);
    if (cellHints(props)?.lined) Object.assign(out, { borderWidth: amount(border) || 1, borderStyle: "outset" });
  } else if (align != null) out.textAlign = { center: "-webkit-center", right: "-webkit-right", left: "-webkit-left" }[String(align).toLowerCase()] ?? align; // mueven también las cajas
  if (isCell) {
    if (typeof nowrap === "string") out.whiteSpace = "nowrap";
    if (cells?.lined) Object.assign(out, { borderWidth: 1, borderStyle: "inset" });
    if (cells?.padding != null) for (const side of ["Top", "Right", "Bottom", "Left"]) out[`padding${side}`] = cells.padding;
  }
  made.set(key, out);
  return out;
}

// ---------- Cajas que faltan (CSS 2.1, 17.2.1), sobre los nodos anfitrión ----------

const GROUPS = /^table-(row|header|footer)-group$/;
export const isTable = ({ display }) => display === "table" || display === "inline-table";
const isOut = (style) => /^(absolute|fixed)$/.test(style?.position);

/** `display` de un nodo, mirando solo su estilo y su etiqueta. Lo que sale del flujo es un bloque. */
function displayOf({ type, props }) {
  const own = props?.style?.display;
  const v = own == null || /^(inherit|initial|unset|revert)/.test(own) ? UA[type]?.display : own;
  return /^table/.test(v) && isOut(props?.style) ? "block" : v;
}
const isPart = (n) => /^table-/.test(displayOf(n));
const isBlank = (n) => n.type === "#text" && !/\S/.test(n.text);
const anonymous = (display, children) => ({ type: `#${display}`, props: { style: { display } }, children, owner: children[0].owner });

/** Junta en una caja `display` lo que va seguido y no pasa `fits`; el espacio en blanco entre cajas no cuenta. */
function wrap(nodes, fits, display) {
  const out = [];
  let row = [];
  const close = () => {
    while (row.length && isBlank(row.at(-1))) row.pop();
    if (row.length) out.push(anonymous(display, row));
    row = [];
  };
  for (const n of nodes) {
    if (displayOf(n) === "none") continue;
    if (fits(n)) {
      close();
      out.push(n);
    } else if (row.length || !isBlank(n)) row.push(n);
  }
  close();
  return out;
}

/** Hijos de un bloque: las partes de tabla sueltas (una `table-cell`, lo que se usa para centrar) van en una tabla. */
export function adopt(nodes, { host, style } = {}) {
  if (!nodes.some(isPart)) return nodes;
  const out = wrap(nodes, (n) => !isPart(n) && !isBlank(n), "table");
  // Una fila o un grupo fuera del flujo es un bloque, pero sus celdas siguen heredando de él.
  if (/^(tr|tbody|thead|tfoot)$/.test(host?.type)) for (const n of out) if (n.type === "#table") n.props.style.verticalAlign = style.verticalAlign ?? "middle";
  return out;
}

/** Hijos de una caja de tabla, con las que faltan; null si es una celda o una leyenda, que llevan dentro cualquier cosa. */
export function partsOf(display, nodes) {
  if (display === "table" || display === "inline-table") return wrap(nodes, (n) => /^table-(caption|column)/.test(displayOf(n)) || GROUPS.test(displayOf(n)), "table-row-group");
  if (GROUPS.test(display)) return wrap(nodes, (n) => displayOf(n) === "table-row", "table-row");
  if (display === "table-row") return wrap(nodes, (n) => displayOf(n) === "table-cell", "table-cell");
  return display === "table-column-group" ? nodes.filter((n) => displayOf(n) === "table-column") : display === "table-column" ? [] : null;
}

/** El `display` de una caja, si va suelta en un flex o una rejilla o sale del flujo (`alone`): las partes de una tabla son bloques. */
export function blockified(style, alone) {
  if (!alone || style.display === "table") return style;
  const { display, ...rest } = style;
  return display === "inline-table" ? { ...rest, display: "table" } : rest;
}

// ---------- Forma de una tabla: columnas, grupos, filas y celdas ----------

const SIZES = ["width", "minWidth", "maxWidth", "height", "minHeight", "maxHeight"];
const MARGINS = ["margin", "marginTop", "marginRight", "marginBottom", "marginLeft"];
const PADDINGS = MARGINS.map((k) => k.replace("margin", "padding"));
const BORDERS = /^border(?!.*Radius|Collapse|Spacing)/;
const FLOW = ["overflow", "overflowX", "overflowY", "gap", "rowGap", "columnGap", "aspectRatio", "flex", "flexGrow", "flexShrink", "flexBasis", "alignSelf"];

/** Quita de un estilo unas propiedades, y las devuelve. */
function pull(style, names) {
  const out = {};
  for (const k of typeof names.test === "function" ? Object.keys(style).filter((k) => names.test(k)) : names) {
    if (style[k] == null) continue;
    out[k] = style[k];
    delete style[k];
  }
  return out;
}

/** Una medida: { px } o { percent }; {} si no dice nada (`auto`, o una cuenta que mezcla los dos). */
function measured(v, ts) {
  try {
    const l = v == null || /auto|none|content/.test(v) ? null : css.length(v, ts);
    return typeof l === "number" ? { px: l } : l?.percent != null ? { percent: l.percent } : {};
  } catch {
    return {};
  }
}

const count = (v, most) => Math.min(most, Math.max(1, Math.floor(Number(v)) || 1));

/** Lo que una caja pide de ancho o de alto: { px, percent, min, max }. */
const wish = (said, ts, [own, min, max]) => ({ ...measured(said[own], ts), min: measured(said[min], ts).px ?? 0, max: measured(said[max], ts).px ?? Infinity });
const ACROSS = ["width", "minWidth", "maxWidth"];
const DOWN = ["height", "minHeight", "maxHeight"];

/** Deja en `b.table` la forma de una tabla recién hecha, y quita de sus partes los estilos que en ellas no cuentan. `holds`: si se coloca en ella lo que sale del flujo. */
export function shape(b, holds, warn) {
  const { ts, children } = b;
  const kind = (c) => c.style.display;
  const captions = children.filter((c) => kind(c) === "table-caption");
  tinge(b);
  const joined = ts.borderCollapse === "collapse";
  const t = { joined, gap: joined ? [0, 0] : ts.borderSpacing, captions, core: b, groups: [], rows: [], cells: [], columns: [] };
  t.fixed = b.style.tableLayout === "fixed" && (b.style.width ?? "auto") !== "auto";
  b.table = t;
  const { rules, frame, align } = b.host.type === "table" ? b.host.props : {};
  for (const [k, v] of Object.entries({ rules, frame, align: /^(left|right)$/i.test(align) ? align : null })) if (v != null) warn(`${k}="${v}" on a table is not supported yet: it is ignored`);

  for (const c of children) {
    if (!/^table-column/.test(kind(c))) continue;
    const own = c.children.length ? c.children : [c];
    for (const col of own) {
      const spec = wish(col.style, col.ts, ACROSS);
      const span = count(col.host.props.span, 1000);
      for (let i = 0; i < span; i++) t.columns.push({ box: col === c && kind(c) === "table-column-group" ? null : col, group: kind(c) === "table-column-group" ? c : null, ...spec });
    }
    if ([c, ...own].some((x) => x.ts.visibility === "collapse")) warn("visibility: collapse on a column is not supported yet: it is shown");
  }

  // La primera cabecera va arriba y el primer pie abajo, estén donde estén.
  const all = children.filter((c) => GROUPS.test(kind(c)));
  const head = all.find((c) => kind(c) === "table-header-group");
  const foot = all.find((c) => kind(c) === "table-footer-group");
  for (const g of [head, ...all.filter((c) => c !== head && c !== foot), foot].filter(Boolean)) {
    const group = { box: g, wish: wish(pull(g.style, SIZES), g.ts, DOWN), body: g !== head && g !== foot, from: t.rows.length };
    pull(g.style, [...MARGINS, ...PADDINGS, ...FLOW]);
    const taken = []; // hasta qué fila está ocupada cada columna por una celda de más arriba
    g.children.forEach((r, i) => {
      const row = { box: r, wish: wish(pull(r.style, SIZES), r.ts, DOWN), group, index: t.rows.length, gone: r.ts.visibility === "collapse" };
      pull(r.style, [...MARGINS, ...PADDINGS, ...FLOW]);
      let at = 0;
      for (const c of r.children) {
        while (taken[at] > i) at++;
        const { props, type } = c.host;
        const real = type === "td" || type === "th";
        const across = count(real ? (props.colSpan ?? props.colspan) : 1, 1000);
        const rowSpan = real ? (props.rowSpan ?? props.rowspan) : 1;
        const left = g.children.length - i;
        const down = Number(rowSpan) === 0 ? left : count(rowSpan, left);
        for (let k = at; k < at + across; k++) taken[k] = Math.max(taken[k] ?? 0, i + down);
        const own = pull(c.style, SIZES);
        pull(c.style, MARGINS);
        t.cells.push({ box: c, row, at, across, down, said: across, valign: valignOf(c, r, g, b), wide: wish(own, c.ts, ACROSS), tall: wish(own, c.ts, DOWN), parts: hasPart(c) });
        at += across;
      }
      t.rows.push(row);
    });
    group.to = t.rows.length;
    t.groups.push(group);
  }
  const used = Math.max(0, ...t.cells.map((c) => c.at + c.across));
  while (t.columns.length < used) t.columns.push({ box: null, group: null, min: 0, max: Infinity });
  // Una columna que solo existe porque una celda la cruza no cuenta; con anchos fijos, sí.
  if (!t.fixed && t.cells.length) {
    const live = t.columns.map((_, i) => t.cells.some((c) => c.at === i));
    const before = (i) => live.slice(0, i).filter(Boolean).length;
    for (const c of t.cells) Object.assign(c, { across: before(c.at + c.across) - before(c.at), at: before(c.at) });
    t.columns = t.columns.filter((_, i) => live[i]);
  }

  if (!t.columns.length) t.gap = [0, 0];
  if (joined) join(t, b, warn);
  dress(t, b, warn);
  t.holds = holds;
  if (captions.length) split(t, b);
  b.children = [...captions, ...(t.core === b ? [] : [t.core])];
  t.core.children = t.core === b ? [...captions, ...t.groups.map((g) => g.box)] : t.groups.map((g) => g.box);
  // Se calculan aparte: `inside`, y no `parent`, dice en qué caja está cada una.
  for (const c of t.cells) c.box.inside = c.row.box;
  for (const r of t.rows) r.box.inside = r.group.box;
  for (const g of t.groups) g.box.inside = t.core;
  for (const c of [...captions, ...t.cells.map((c) => c.box), ...t.rows.map((r) => r.box), ...t.groups.map((g) => g.box)]) c.parent = null;
  for (const c of captions) c.inside = b;
  for (const { box } of [...t.rows, ...t.groups]) box.part = true;
  if (isOut(b.style)) pin(t, b.style);
}

/** Fuera del flujo, una tabla no se estira entre sus dos lados: `t.pins` guarda lo que hay que centrar (ver Table.centre). */
function pin(t, style) {
  const said = (k) => style[k] != null && style[k] !== "auto";
  for (const [i, [from, to, size, most]] of [["left", "right", "width", "maxWidth"], ["top", "bottom", "height", "maxHeight"]].entries()) {
    if (!said(from) || !said(to)) continue;
    const px = (v) => (typeof v === "number" ? `${v}px` : v);
    (t.pins ??= []).push([i, style[from], style[to]]);
    if (i === 0 && !said(size)) Object.assign(style, { width: "fit-content", [most]: style[most] ?? `calc(100% - ${px(style[from])} - ${px(style[to])})` });
    delete style[to];
  }
}

/** Las etiquetas de fila y de grupo, y las celdas de un <table border>, heredan el color del borde de la tabla, si lo dice. */
function tinge(b) {
  const pass = (x, colors) => {
    const { host, style } = x;
    const heirs = /^(tr|thead|tbody|tfoot)$/.test(host.type) || (/^t[dh]$/.test(host.type) && b.ts.cells?.lined && host.type in UA);
    if (heirs && colors) x.style = { borderTopColor: colors[0], borderRightColor: colors[1], borderBottomColor: colors[2], borderLeftColor: colors[3], ...style };
    return heirs ? colorsOf(x) : null;
  };
  const colorsOf = (x) => (Object.keys(x.style).some((k) => BORDERS.test(k)) ? look.saidBorders(x.style, x.ts)?.map((e) => e.color) : null);
  const all = colorsOf(b);
  for (const g of b.children.filter((c) => GROUPS.test(c.style.display))) {
    const own = pass(g, all);
    for (const r of g.children) {
      const row = pass(r, own);
      for (const c of r.children) pass(c, row);
    }
  }
}

/** vertical-align de una celda. En las etiquetas de HTML pasa del grupo a la fila y de la fila a la celda. */
function valignOf(c, r, g, b) {
  const isTag = (b, tags) => tags.includes(b.host.type);
  const v = c.style.verticalAlign ?? (isTag(c, ["td", "th"]) ? (r.style.verticalAlign ?? (isTag(r, ["tr"]) ? g.style.verticalAlign : isTag(b, ["#table"]) ? b.style.verticalAlign : null)) : null);
  return /^(top|middle|bottom)$/.test(v) ? v : "baseline";
}

/** Si dentro de una celda hay algún alto en %. */
function hasPart(b) {
  return b.children.some((c) => /%/.test(c.style.height) || /%/.test(c.style.minHeight) || /%/.test(c.style.maxHeight) || hasPart(c)) || (b.runs ?? []).some((r) => r.box && /%/.test(r.box.style.height));
}

/** Marca las imágenes de una celda que miden un % de ella: ceden todo lo que haga falta, pero piden su ancho. -> si hay alguna. */
function elastic(b) {
  let any = false;
  for (const c of [...b.children, ...(b.runs ?? []).map((r) => r.box).filter(Boolean)]) {
    if (c.table || c.style.display === "none") continue;
    if (/^(img|video|canvas|svg)$/.test(c.tag) && (/%/.test(c.style.width) || /%/.test(c.style.maxWidth))) any = c.elastic = true;
    else if (elastic(c)) any = true;
  }
  return any;
}

/** Con leyenda, la caja de la tabla y la de sus filas son dos: el fondo, el borde y el alto son de la segunda. */
function split(t, b) {
  const { style } = b;
  const own = { ...pull(style, /^(background|WebkitBackground|border(?!Collapse|Spacing)|boxShadow$|overflow)/), ...pull(style, PADDINGS) };
  t.wish = wish(style, b.ts, DOWN);
  t.whole = t.wish.percent;
  pull(style, t.whole == null ? ["height", "minHeight"] : ["minHeight"]);
  t.core = { kind: "element", tag: "#rows", host: { props: {}, owner: b.host.owner }, style: own, ts: b.ts, children: [], inside: b, layer: null, border: b.border, joined: b.joined, trim: b.trim, table: { ...t } };
  if (t.holds) own.position = "relative"; // lo que sale del flujo se coloca en ella
  Object.assign(b, { border: undefined, joined: false, trim: undefined });
  t.core.extra = b.extra;
  t.core.paint = b.paint;
  b.extra = b.paint = undefined;
}

// ---------- Bordes fundidos (CSS 2.1, 17.6.2) ----------

const RANK = ["inset", "groove", "outset", "ridge", "dotted", "dashed", "solid", "double"];

/** El borde que se ve entre los que coinciden en un sitio, en orden de importancia: `hidden` los quita todos; gana el más ancho y, si empatan, su estilo. */
function strongest(all) {
  let best = null;
  for (const e of all) {
    if (!e || e.style === "none") continue;
    if (e.style === "hidden") return null;
    if (e.width > 0 && (!best || e.width > best.width || (e.width === best.width && e.rank > best.rank))) best = e;
  }
  return best;
}

/** Decide el borde de cada raya de la tabla (`t.lines`), y deja en cada celda y en la tabla la mitad que les toca. */
function join(t, b, warn) {
  let turn = 0;
  /** Los cuatro lados del borde de una caja, y con qué se comparan. */
  const read = (x) => {
    const said = x && look.saidBorders(x.style, x.ts, () => {});
    if (!said) return null;
    const seen = look.bordersOf(x.style, x.ts, warn);
    const order = turn++;
    return said.map(({ style }, i) => ({ ...(seen?.[i] ?? { width: 0, color: "transparent" }), look: seen?.[i].style, style, rank: RANK.indexOf(style), order }));
  };
  const cells = t.cells.map((c) => ({ ...c, border: read(c.box) }));
  const rows = t.rows.map((r) => read(r.box));
  const groups = new Map(t.groups.map((g) => [g, read(g.box)]));
  const cols = new Map([...new Set(t.columns.flatMap((c) => [c.box, c.group]))].filter(Boolean).map((x) => [x, read(x)]));
  const own = read(b);
  const [R, C] = [t.rows.length, t.columns.length];
  const slots = t.rows.map(() => []);
  for (const c of cells) for (let r = c.row.index; r < c.row.index + c.down; r++) for (let k = c.at; k < c.at + c.across; k++) slots[r][k] = c;
  const [TOP, RIGHT, BOTTOM, LEFT] = [0, 1, 2, 3];
  const column = (k, side) => {
    const c = t.columns[k];
    const edge = (key, other) => (c?.[key] && t.columns[other]?.[key] !== c[key] ? cols.get(c[key])?.[side] : null);
    const other = side === LEFT ? k - 1 : k + 1;
    return side === LEFT || side === RIGHT ? [cols.get(c?.box)?.[side], edge("group", other)] : [cols.get(c?.box)?.[side], cols.get(c?.group)?.[side]];
  };
  // down[r][k]: la raya a la izquierda de la columna k en la fila r; flat[r][k]: la de encima de la fila r en la columna k.
  const down = Array.from({ length: R }, (_, r) => Array.from({ length: C + 1 }, (_, k) => {
    const [a, z] = [slots[r][k - 1], slots[r][k]];
    if (a && a === z) return null;
    const ends = (list) => (k === 0 ? [list?.[LEFT]] : k === C ? [list?.[RIGHT]] : []);
    const [c1, g1] = k > 0 ? column(k - 1, RIGHT) : [];
    const [c2, g2] = k < C ? column(k, LEFT) : [];
    return strongest([a?.border?.[RIGHT], z?.border?.[LEFT], ...ends(rows[r]), ...ends(groups.get(t.rows[r].group)), c1, c2, g1, g2, ...ends(own)]);
  }));
  const flat = Array.from({ length: R + 1 }, (_, r) => Array.from({ length: C }, (_, k) => {
    const [a, z] = [slots[r - 1]?.[k], slots[r]?.[k]];
    if (a && a === z) return null;
    const [g1, g2] = [t.rows[r - 1]?.group, t.rows[r]?.group];
    const limit = g1 !== g2;
    const ends = r === 0 ? [...column(k, TOP), own?.[TOP]] : r === R ? [...column(k, BOTTOM), own?.[BOTTOM]] : [];
    return strongest([a?.border?.[BOTTOM], z?.border?.[TOP], rows[r - 1]?.[BOTTOM], rows[r]?.[TOP], limit && groups.get(g1)?.[BOTTOM], limit && groups.get(g2)?.[TOP], ...ends]);
  }));
  t.lines = { down, flat };
  const half = (list) => ({ width: Math.max(0, ...list.map((e) => e?.width ?? 0)) / 2, style: "solid", color: "transparent" });
  const range = (from, n) => Array.from({ length: n }, (_, i) => from + i);
  // Medido en Chrome: más allá de la última raya que alguien nombra (`reach`), el hueco a la derecha de una celda es el de las rayas de la
  // fila de abajo, contando desde su izquierda. No se pinta, pero ocupa: lo típico es una fila marcada con un borde a la izquierda.
  const styled = (e, side) => e != null && e[side].style !== "none";
  const upTo = (e, from, to) => (styled(e, TOP) || styled(e, RIGHT) || styled(e, BOTTOM) ? to : styled(e, LEFT) ? from + 1 : 1);
  const spans = (x) => t.columns.reduce((v, c, i) => (c.box === x || c.group === x ? [Math.min(v[0], i), i + 1] : v), [C, 0]);
  const reach = Math.max(...[own, ...rows, ...groups.values()].map((e) => upTo(e, 0, C)), ...[...cols].map(([x, e]) => upTo(e, ...spans(x))),
    ...cells.map((c) => (c.across > 1 || c.down > 1 || [TOP, RIGHT, BOTTOM, LEFT].some((side) => styled(c.border, side)) ? c.at + c.across : 1)));
  const rightOf = (r, k) => (k <= reach || r >= R ? down[r]?.[k] : rightOf(r + 1, k - reach - 1));
  for (const { box, row, at, across, down: tall } of cells) {
    const [rs, ks] = [range(row.index, tall), range(at, across)];
    box.border = [half(ks.map((k) => flat[row.index][k])), half(rs.map((r) => rightOf(r, at + across))), half(ks.map((k) => flat[row.index + tall][k])), half(rs.map((r) => down[r][at]))];
  }
  // Lo que recorta la tabla (`overflow: hidden`) cuenta desde su propio borde, y no desde el fundido.
  b.trim = own ? [own[3], own[0], own[1], own[2]].map((e) => e.width) : [0, 0, 0, 0];
  b.border = [half(flat[0]), half(down.map((_, r) => rightOf(r, C))), half(flat[R]), half(down.map((l) => l[0]))];
  for (const x of [b, ...t.cells.map((c) => c.box)]) {
    pull(x.style, BORDERS);
    x.joined = true;
  }
  pull(b.style, PADDINGS);
}

/** Orden de las rayas que se cruzan: la más ancha pasa por encima; luego, la de mejor estilo y la que se dijo antes. */
const beats = (a, b) => a.width - b.width || a.rank - b.rank || b.order - a.order;

/** Las rayas de los bordes fundidos, en nodos del SDK. `xs`, `ys`: dónde está cada una; `rest`: ver placement() en effects.mjs. */
function lineNodes({ down, flat }, xs, ys, [dx, dy]) {
  const out = [];
  const same = (a, b) => a && b && a.width === b.width && a.look === b.look && a.color === b.color;
  const draw = (e, across, at, from, to) => {
    const [a, b] = [css.pixelSpan((across ? dx : dy) + from, to - from), css.pixelSpan((across ? dy : dx) + at - e.width / 2, e.width)];
    const [[x, width], [y, height]] = across ? [a, b] : [b, a];
    if (!(width > 0 && height > 0)) return;
    if (e.look === "solid") out.push({ type: "rect", x, y, width, height, color: e.color });
    else out.push({ type: "rect", x, y, width, height, color: "transparent", border: { width: across ? [height, 0, 0, 0] : [0, 0, 0, width], color: e.color, style: across ? [e.look, "solid", "solid", "solid"] : ["solid", "solid", "solid", e.look] } });
  };
  /** Una hilera de rayas; `cross(i)`: las dos que la cruzan en el punto i. */
  const run = (list, stops, across, at, cross) => {
    /** Dónde empieza (-1) o acaba (1) en un cruce: lo cubre si no pierde con nadie. */
    const joint = (e, i, other, dir) => {
      const crossing = cross(i).filter(Boolean);
      const wide = Math.max(0, ...crossing.map((c) => c.width)) / 2;
      const wins = [...crossing, other].every((c) => !c || beats(e, c) >= 0);
      return { wins, at: stops[i] + dir * (wins ? wide : -wide) };
    };
    for (let i = 0; i < list.length; i++) {
      const e = list[i];
      if (!e) continue;
      const from = joint(e, i, list[i - 1], -1);
      let end = i;
      let to = joint(e, end + 1, list[end + 1], 1);
      while (to.wins && same(e, list[end + 1])) to = joint(e, ++end + 1, list[end + 1], 1);
      draw(e, across, at, from.at, to.at);
      i = end;
    }
  };
  flat.forEach((list, r) => run(list, xs, true, ys[r], (k) => [down[r - 1]?.[k], down[r]?.[k]]));
  for (let k = 0; k < xs.length; k++) run(down.map((l) => l[k]), ys, false, xs[k], (r) => [flat[r]?.[k - 1], flat[r]?.[k]]);
  return out;
}

// ---------- Lo que pinta cada capa: tabla, columnas, grupos, filas y celdas ----------

const NOTHING = { behind: [], front: [], through: [] };
const withStyle = (b, style, more) => Object.assign(Object.create(b), { style, border: null, ...more });

/** Dónde se pinta una celda en la caja que la lleva, de píxel a píxel; con `inner`, sin sus medios bordes. */
function spanOf(c, [x, y], rest, inner) {
  const n = c.box.node;
  const [t, r, b, l] = inner ? c.box.border.map((e) => e.width) : [0, 0, 0, 0];
  const [[left, width], [top, height]] = [css.pixelSpan(rest[0] + x + l, n.getComputedWidth() - l - r), css.pixelSpan(rest[1] + y + t, n.getComputedHeight() - t - b)];
  return { x: left, y: top, width, height };
}

/** Lo que se ve en una celda de los fondos que tiene detrás: la recortan también sus esquinas redondas. */
function spotOf(c, at, rest, inner) {
  const [{ style, ts, node: n }, span] = [c.box, spanOf(c, at, rest, inner)];
  let radius = 0;
  try {
    radius = look.radiusOf(style, n.getComputedWidth(), n.getComputedHeight(), ts);
  } catch {
    // Ya avisa la celda.
  }
  if (!look.isRound(radius)) return { ...span, radius: 0 };
  const whole = inner ? spanOf(c, at, rest, false) : span;
  return { ...whole, radius: typeof radius === "number" ? Math.min(radius, whole.width / 2, whole.height / 2) : radius, ...(inner && { cut: span }) };
}

/** El fondo de una fila, un grupo o una columna de w x h: se ve solo en sus celdas (`spots`), pero cuenta desde la caja entera. */
function behindCells(b, w, h, spots, { warn, sizeOf }) {
  const bg = look.backgroundOf(b.style);
  if (!bg) return [];
  const fills = look.backgroundNodes(bg, { w, h, radius: 0, border: [0, 0, 0, 0], padding: [0, 0, 0, 0], ts: b.ts, sizeOf, warn });
  return fills.flatMap(({ node }) => spots.map(({ cut, ...r }) => {
    const out = { ...node, ...r };
    if (node.gradient || node.src) {
      const tile = node.tile ?? { x: 0, y: 0, width: w, height: h, stepX: w, stepY: h };
      out.tile = { ...tile, x: tile.x + node.x - r.x, y: tile.y + node.y - r.y };
    }
    return cut ? { type: "group", clip: cut, children: [out] } : out;
  }));
}

/** Unas celdas seguidas, sin huecos ni esquinas redondas, son un solo sitio. */
function merged(spots) {
  const out = [];
  for (const s of spots) {
    const last = out.at(-1);
    if (last && !look.isRound(last.radius) && !look.isRound(s.radius) && last.y === s.y && last.height === s.height && Math.abs(last.x + last.width - s.x) < 1e-6) last.width += s.width;
    else out.push({ ...s });
  }
  return out;
}

const isLayer = (c) => Boolean(c.box.layer || c.row.box.layer || c.row.group.box.layer);
const offset = ({ cell, node }) => [cell[0] + node.getComputedLeft(), cell[1] + node.getComputedTop()];

/** Pone en las cajas de una tabla lo que pinta cada una (ver emitBox en layout.mjs). */
function dress(t, b, warn) {
  const hollow = (c) => !t.joined && c.box.ts.emptyCells === "hide" && !c.box.text && !c.box.children.length;
  /** Una fila o un grupo: su sombra, y su fondo detrás de sus celdas. */
  const strip = (box, cells) => {
    pull(box.style, BORDERS);
    box.paint = (x, w, h, radius, opts, rest) => {
      const { boxShadow, ...style } = Object.fromEntries(Object.entries(box.style).filter(([k]) => !/^(background|WebkitBackground)/.test(k)));
      const shadows = boxShadow == null ? [] : css.splitTop(String(boxShadow));
      const [outer, inner] = [shadows.filter((s) => !/\binset\b/.test(s)), shadows.filter((s) => /\binset\b/.test(s))];
      const drawn = (list) => (list.length ? opts.paint(withStyle(x, { boxShadow: list.join(", ") }), w, h, radius, opts).behind : []);
      const spots = cells().filter((c) => !hollow(c)).map((c) => {
        const [cx, cy] = offset(c.box);
        const own = box === c.row.box ? [0, 0] : offset(c.row.box);
        // Lo que se mueve por su cuenta no se pinta encima de los bordes fundidos.
        return spotOf(c, [cx + own[0], cy + own[1]], rest, t.joined && isLayer(c));
      });
      return { ...opts.paint(withStyle(x, style), w, h, radius, opts), behind: [...drawn(outer), ...behindCells(box, w, h, merged(spots), opts), ...drawn(inner)] };
    };
  };
  for (const g of t.groups) strip(g.box, () => t.cells.filter((c) => c.row.group === g));
  for (const r of t.rows) strip(r.box, () => t.cells.filter((c) => c.row === r));
  for (const c of t.cells) {
    if (hollow(c)) c.box.paint = () => NOTHING;
    else if (t.joined) c.box.paint = (x, w, h, radius, opts, rest) => {
      const { behind, ...more } = opts.paint(withStyle(x, x.style), w, h, radius, opts);
      if (!isLayer(c) || !behind.length) return { behind, ...more };
      return { ...more, behind: [{ type: "group", clip: spanOf(c, [0, 0], rest, true), children: behind }] };
    };
  }
  if (t.joined) b.paint = (x, w, h, radius, opts) => opts.paint(withStyle(x, x.style), w, h, radius, opts);
  const backed = [...new Set(t.columns.flatMap((c) => [c.group, c.box]))].filter((x) => x && look.backgroundOf(x.style));
  for (const x of backed) pull(x.style, BORDERS);
  if (!backed.length && !t.joined) return void (b.extra = () => null);
  /** Lo que va justo detrás de los grupos, y encima de los fondos de las celdas. */
  b.extra = (core, rest, opts) => {
    const { place } = core.table;
    if (!place) return null;
    const under = [...backed.filter((x) => x.style.display === "table-column-group"), ...backed.filter((x) => x.style.display === "table-column")].flatMap((x) => {
      const mine = t.columns.map((c, i) => (c.box === x || c.group === x ? i : -1)).filter((i) => i >= 0);
      const [first, last] = [mine[0], mine.at(-1)];
      const [left, right, top, bottom] = [place.cols[first].x, place.cols[last].x + place.cols[last].width, place.top, place.bottom];
      const spots = t.cells.filter((c) => mine.includes(c.at) && !hollow(c)).map((c) => {
        const at = [c.box, c.row.box, c.row.group.box].map(offset);
        return spotOf(c, [at.reduce((v, p) => v + p[0], -left), at.reduce((v, p) => v + p[1], -top)], [rest[0] + left - css.toPixel(rest[0] + left), rest[1] + top - css.toPixel(rest[1] + top)], false);
      });
      return [{ type: "group", x: css.toPixel(rest[0] + left), y: css.toPixel(rest[1] + top), children: behindCells(x, right - left, bottom - top, spots, opts) }];
    });
    return { under, over: t.lines ? lineNodes(t.lines, place.xs, place.ys, rest) : [] };
  };
}

// ---------- Tamaño y sitio ----------

export class Table extends Apart {
  /** `tools`: además de lo que pide Apart, { heightBy, putLength }. */
  constructor(b, texts, warn, tools) {
    super(b, texts, warn, tools);
    const t = (this.t = b.table);
    // Cajas que no llevan nada dentro para Yoga: lo suyo se coloca aquí.
    const bare = (x) => {
      const { children } = x;
      x.children = [];
      tools.yogaTree(x, texts, warn, []);
      x.children = children;
      x.cell = [0, 0];
    };
    if (t.core !== b) bare(t.core);
    for (const { box } of [...t.groups, ...t.rows]) bare(box);
    for (const c of [...t.captions, ...t.cells.map((c) => c.box)]) {
      Object.assign(c, { late: [], area: { size: [null, null], tall: false, known: false }, cell: [0, 0], laid: null, base: null });
      tools.yogaTree(c, texts, warn, c.late);
    }
    for (const c of t.cells) Object.assign(c, { widths: null, heights: new Map() });
    this.frame = [0, 0];
    if (t.core !== b) {
      const n = t.core.node;
      n.calculateLayout(undefined, undefined, Direction.LTR);
      this.frame = [edges(n, Edge.Left, Edge.Right), edges(n, Edge.Top, Edge.Bottom)];
    }
  }

  /** Calcula una celda de `w` de ancho. Con `h`, tan alta; `tall`: si ese alto vale para los % de dentro; `drop`: lo que baja su contenido. */
  lay(c, w, h = null, tall = false, drop = 0) {
    const b = c.box;
    const key = `${w}|${h}|${tall}|${drop}`;
    if (b.laid === key) return;
    const n = b.node;
    if (b.base != null) n.setPadding(Edge.Top, b.base);
    b.area = { size: [w, h], tall, known: true };
    this.fresh(b);
    if (w == null) n.setWidthAuto();
    else n.setWidth(w);
    // Un mínimo no da alto a los % de dentro.
    if (h != null && tall) n.setHeight(h);
    else n.setHeightAuto();
    n.setMinHeight(h != null && !tall ? h : undefined);
    if (drop) {
      b.base ??= n.getComputedPadding(Edge.Top);
      b.padded = true;
      n.setPadding(Edge.Top, b.base + drop);
    }
    this.tools.calculate(n, b.late, w ?? undefined, h != null && tall ? h : undefined);
    b.laid = key;
  }

  /** Lo que mide de ancho una celda sin partir su contenido (`max`) y partiéndolo todo lo que se pueda (`min`). */
  widths(c) {
    if (!c.widths) {
      this.lay(c, null);
      const most = elastic(c.box) ? this.tools.contentWidth(c.box, this.texts, true) : 0;
      const max = ceil(Math.max(most, c.box.node.getComputedWidth()));
      const min = this.t.fixed ? 0 : Math.min(max, ceil(this.tools.contentWidth(c.box, this.texts, false)));
      c.widths = { min, max, frame: edges(c.box.node, Edge.Left, Edge.Right) };
    }
    return c.widths;
  }

  /** Lo que mide de alto una celda de ese ancho y, si se alinea por ella, su línea base. */
  heights(c, w) {
    let known = c.heights.get(w);
    if (!known) {
      this.lay(c, w);
      const h = c.box.node.getComputedHeight();
      known = { h, content: h };
      if (c.valign === "baseline") known.baseline = this.first(c.box) ?? h - c.box.node.getComputedPadding(Edge.Bottom) - c.box.node.getComputedBorder(Edge.Bottom);
      c.heights.set(w, known);
    }
    return known;
  }

  get tracks() {
    return (this.made ??= tracksOf(this.t, (c) => this.widths(c)));
  }

  /** Ancho mínimo de las leyendas, que ensancha la tabla. */
  get least() {
    return (this.caption ??= Math.max(0, ...this.t.captions.map((c) => {
      c.node.calculateLayout(undefined, undefined, Direction.LTR);
      return this.tools.contentWidth(c, this.texts, false) + margins(c.node, Edge.Left, Edge.Right);
    })));
  }

  /** Resuelve la tabla para un contenido de `width` x `height` (null: el que salga), sin colocar nada. */
  size(width, height, tight = false) {
    const { t, frame } = this;
    if (width == null) return { width: Math.max(this.least, frame[0] + this.tracks[tight ? "min" : "max"]) };
    width = Math.max(width, this.across(false)); // más estrecha no se queda: ver grow
    const cols = columnWidths(this.tracks, t, width - frame[0]);
    const sides = this.captions(width);
    const own = t.core === this.b ? height : Math.max(t.wish.min, height != null ? height - sides.top - sides.bottom : (this.high ?? t.wish.px ?? 0)) - frame[1];
    const rows = rowHeights(t, own, (c) => this.heights(c, spanned(t, cols, c.at, c.across)));
    return { width, height: rows.height + frame[1] + sides.top + sides.bottom, cols, rows, sides };
  }

  /** Calcula las leyendas con ese ancho -> lo que ocupan encima y debajo. */
  captions(width) {
    const out = { top: 0, bottom: 0, at: [] };
    for (const c of this.t.captions) {
      const n = c.node;
      c.area = { size: [width, null], tall: false, known: true };
      this.fresh(c);
      if ((c.style.width ?? "auto") === "auto") n.setWidth(Math.max(0, width - margins(n, Edge.Left, Edge.Right)));
      this.tools.calculate(n, c.late, width, undefined);
      const side = c.ts.captionSide === "bottom" ? "bottom" : "top";
      out.at.push([side, out[side]]);
      out[side] += n.getComputedHeight() + margins(n, Edge.Top, Edge.Bottom);
    }
    return out;
  }

  /** Una tabla no mide menos que lo que lleva dentro, diga lo que diga su tamaño. */
  grow() {
    const { t, b } = this;
    const { node: n, style } = b;
    const [W, H] = [n.getComputedWidth(), n.getComputedHeight()];
    const [across, down] = [edges(n, Edge.Left, Edge.Right), edges(n, Edge.Top, Edge.Bottom)];
    // Con leyenda, un alto en % es el de la caja de las filas: ella va aparte.
    if (t.whole && this.high == null && this.tools.heightBy(b) != null) {
      const by = b.parent && this.tools.holder(b).node;
      const room = by ? by.getComputedHeight() - by.getComputedBorder(Edge.Top) - by.getComputedBorder(Edge.Bottom) - (isOut(style) ? 0 : by.getComputedPadding(Edge.Top) + by.getComputedPadding(Edge.Bottom)) : b.area?.size[1];
      if (room != null) {
        this.high = (t.whole * room) / 100;
        const { top, bottom } = this.captions(Math.max(0, W - across));
        n.setHeight(this.high + top + bottom);
        return true;
      }
    }
    const least = across + this.across(false);
    let moved = false;
    if (W < least - 0.01 && this.wider !== least) {
      n.setMinWidth((this.wider = least));
      if (style.maxWidth != null) n.setMaxWidth(least);
      moved = true;
    }
    const tall = down + this.size(Math.max(W, least) - across, 0).height;
    if (H < tall - 0.01 && this.taller !== tall) {
      n.setMinHeight((this.taller = tall));
      if (style.maxHeight != null) n.setMaxHeight(tall);
      moved = true;
    }
    if (!moved && t.pins) for (const p of t.pins) moved = this.centre(...p) || moved;
    return moved;
  }

  /** Entre sus dos lados, los márgenes automáticos se reparten lo que sobra. */
  centre(i, from, to) {
    const { b, tools } = this;
    const m = tools.boxSides(b.style, "margin");
    const [a, z] = i ? [m.Top, m.Bottom] : [m.Left, m.Right];
    if (a !== "auto") return false;
    const by = tools.holder(b).node;
    const [e1, e2] = i ? [Edge.Top, Edge.Bottom] : [Edge.Left, Edge.Right];
    const room = (i ? by.getComputedHeight() : by.getComputedWidth()) - by.getComputedBorder(e1) - by.getComputedBorder(e2);
    const [start, end, after] = [from, to, z === "auto" ? 0 : z].map((v) => tools.sizeAt(v, b.ts, room) ?? 0);
    const free = room - start - end - after - (i ? b.node.getComputedHeight() : b.node.getComputedWidth());
    const at = start + (z === "auto" ? (i ? free / 2 : Math.max(0, free / 2)) : free);
    if (Math.abs(at - (this.at?.[i] ?? start)) < 0.01) return false;
    (this.at ??= [])[i] = at;
    b.node.setPosition(e1, at);
    return true;
  }

  /** Línea base: la de su primera fila. */
  baseline() {
    this.settle();
    const { rows } = this.t;
    if (!rows.length) return null;
    const { place } = this.t.core.table;
    return place.lift + place.ys[0] + (place.baseline ?? place.first);
  }

  /** Con la tabla ya calculada, pone a cada caja su tamaño y su sitio. */
  settle() {
    const { b, t, frame } = this;
    const n = b.node;
    const [W, H] = [n.getComputedWidth(), n.getComputedHeight()];
    const key = `${W}|${H}`;
    if (this.last === key) return;
    this.last = key;
    const [left, top] = [Edge.Left, Edge.Top].map((e) => n.getComputedPadding(e) + n.getComputedBorder(e));
    const inner = [Math.max(0, W - edges(n, Edge.Left, Edge.Right)), Math.max(0, H - edges(n, Edge.Top, Edge.Bottom))];
    const firm = this.high != null || (t.core === b ? this.tools.heightBy(b) != null : t.wish.px != null);
    const { cols, rows, sides } = this.size(inner[0], firm || inner[1] > 0 ? inner[1] : null);
    const { gap, core } = t;

    t.captions.forEach((c, i) => {
      const [side, at] = sides.at[i];
      c.cell = [left, top + at + (side === "bottom" ? H - edges(n, Edge.Top, Edge.Bottom) - sides.bottom : 0)];
    });
    let [x0, y0] = [left, top];
    if (core !== b) {
      core.cell = [left, top + sides.top];
      core.node.setWidth(inner[0]);
      core.node.setHeight(rows.height + frame[1]);
      this.tools.calculate(core.node, core.turns, inner[0], undefined);
      [x0, y0] = [Edge.Left, Edge.Top].map((e) => core.node.getComputedPadding(e) + core.node.getComputedBorder(e));
    }
    // Sitio de cada columna y de cada fila en la caja de las filas.
    const xs = [];
    cols.reduce((x, w, i) => (xs[i] = x) + w + gap[0], x0 + gap[0]);
    const ys = [];
    let y = y0 + gap[1];
    t.rows.forEach((r, i) => {
      ys[i] = y;
      y += rows.list[i] + (r.gone ? 0 : gap[1]);
    });
    const right = (i) => xs[i] + cols[i];
    const width = cols.length ? right(cols.length - 1) - xs[0] : 0;
    core.table.place = this.place = { cols: xs.map((x, i) => ({ x, width: cols[i] })), top: ys[0] ?? y0, bottom: y - gap[1], xs: [...xs, (xs[0] ?? 0) + width], ys: [...ys, y], lift: core === b ? 0 : top + sides.top, baseline: rows.baseline, first: rows.list[0] };

    const fit = (box, x, y, w, h) => {
      box.cell = [x, y];
      box.node.setWidth(w);
      box.node.setHeight(h);
    };
    for (const g of t.groups) {
      const tall = (r) => rows.list[r];
      const [from, to] = [g.from, g.to - 1];
      const h = g.to > g.from ? ys[to] + tall(to) - ys[from] : 0;
      fit(g.box, xs[0] ?? x0, ys[from] ?? y, width, h);
      for (let r = g.from; r < g.to; r++) fit(t.rows[r].box, 0, ys[r] - ys[from], width, tall(r));
    }
    for (const c of t.cells) {
      const r = c.row.index;
      const w = spanned(t, cols, c.at, c.across);
      const last = r + c.down - 1;
      const h = ys[last] + rows.list[last] - ys[r];
      const tall = c.parts && (firm || c.tall.px != null);
      const { content, baseline } = this.heights(c, w);
      const share = { top: 0, middle: 0.5, bottom: 1 }[c.valign];
      const dropped = (used) => (share == null ? Math.max(0, (rows.base[r] ?? baseline) - baseline) : floor(Math.max(0, h - used) * share));
      if (tall) {
        // Lo que mide su contenido, con los % ya puestos.
        this.lay(c, w, h, true);
        const m = c.box.node;
        const bottom = Math.max(0, ...c.box.children.filter((k) => k.kind !== "audio" && !isOut(k.style)).map((k) => k.node.getComputedTop() + k.node.getComputedHeight() + k.node.getComputedMargin(Edge.Bottom)));
        const used = bottom + m.getComputedPadding(Edge.Bottom) + m.getComputedBorder(Edge.Bottom);
        const by = dropped(used);
        if (by > 0) this.sink(c, w, h, by);
      } else this.lay(c, w, h, false, dropped(content));
      c.box.cell = [xs[c.at] - (xs[0] ?? 0), 0];
    }
    for (const { box } of [...t.rows, ...t.groups]) this.tools.calculate(box.node, box.turns, undefined, undefined);
    this.settleOver();
  }

  /** Baja lo que lleva dentro una celda con altos en %, que salen de su alto entero: con márgenes, y no con padding. */
  sink(c, w, h, by) {
    const first = c.box.children.find((k) => k.kind !== "audio" && !isOut(k.style));
    if (!first) return;
    first.node.setMargin(Edge.Top, first.node.getComputedMargin(Edge.Top) + by);
    c.box.node.calculateLayout(w, h, Direction.LTR);
    c.box.laid = null;
  }
}
