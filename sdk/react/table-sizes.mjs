// Cuánto miden las columnas y las filas de una tabla (CSS Tables 3, con las cuentas de Chrome): solo números. La forma de la tabla (`t`:
// columnas, grupos, filas y celdas, con lo que pide cada una) la da shape() en table.mjs.

/** A 1/64 px hacia abajo, como Chrome. */
export const floor = (v) => Math.floor(v * 64 + 1e-6) / 64;
export const ceil = (v) => Math.ceil(v * 64 - 1e-3) / 64;
const sum = (list) => list.reduce((v, w) => v + w, 0);

/** Reparte `room` px según unos pesos, en 1/64 px; lo que falta por redondear va al último que recibe algo. */
function portions(room, weights) {
  const total = sum(weights);
  if (!(total > 0)) return weights.map(() => 0);
  const out = weights.map((w) => floor((room * w) / total));
  const last = weights.findLastIndex((w) => w > 0);
  out[last] += room - sum(out);
  return out;
}

// ---------- Columnas ----------

/** Ancho de unas columnas { min, max, percent, fixed } que miden juntas `room` (sin los huecos). `firm`: si lo que sobra ensancha también las que dicen su ancho en px. */
export function share(cols, room, firm = true) {
  const part = (c) => (c.percent == null ? null : Math.max(c.min, (c.percent * room) / 100));
  // De la más estrecha a la más ancha: el mínimo, con los %, con los anchos en px y con todo su contenido.
  const guesses = [(c) => c.min, (c) => part(c) ?? c.min, (c) => part(c) ?? (c.fixed ? c.max : c.min), (c) => part(c) ?? c.max].map((f) => cols.map(f));
  const totals = guesses.map(sum);
  if (room <= totals[0]) return guesses[0];
  for (let i = 1; i < 4; i++) {
    if (room > totals[i] - (i === 3 ? 0.01 : 0)) continue;
    const extra = portions(room - totals[i - 1], guesses[i].map((v, k) => v - guesses[i - 1][k]));
    return guesses[i - 1].map((v, k) => v + extra[k]);
  }
  // Sobra sitio: para las que no dicen su ancho; si no hay, para las que lo dicen en px; y si no, para las de %.
  const weigh = (keep, by) => cols.map((c) => (keep(c) ? by(c) : 0));
  const options = [
    weigh((c) => c.percent == null && !c.fixed, (c) => c.max),
    weigh((c) => c.percent == null && !c.fixed, () => 1),
    ...(firm ? [weigh((c) => c.percent == null, (c) => c.max)] : []),
    weigh((c) => c.percent > 0, (c) => c.percent),
    ...(firm ? [cols.map(() => 1)] : []),
  ];
  const extra = portions(Math.max(0, room - totals[3]), options.find((w) => sum(w) > 0) ?? []);
  return guesses[3].map((v, k) => v + (extra[k] ?? 0));
}

const FULL = 1e6; // todo el ancho que haya
const gaps = (t) => (t.columns.length ? t.gap[0] * (t.columns.length + 1) : 0);
/** Lo que miden juntas `n` columnas seguidas, con los huecos que hay entre ellas. */
export const spanned = (t, cols, at, n) => sum(cols.slice(at, at + n)) + t.gap[0] * (n - 1);

/** Lo que mide cada columna por lo que llevan sus celdas y lo que piden: { list, min, max }, con los huecos en `min` y `max`. */
export function tracksOf(t, widths) {
  return t.fixed ? fixedTracks(t, widths) : autoTracks(t, widths);
}

const asked = (c) => ({ min: 0, max: c.px ?? 0, percent: c.percent || null, fixed: c.px != null });

function autoTracks(t, widths) {
  const list = t.columns.map(asked);
  const asks = t.cells.map((c) => {
    const { min, max, frame } = widths(c);
    const [lo, hi] = [c.wide.min, Math.max(c.wide.max, c.wide.min)];
    const least = Math.max(lo, Math.min(min, hi));
    return { at: c.at, across: c.across, said: c.said, inside: t.gap[0] * (c.across - 1), min: least, max: Math.max(least, Math.min(c.wide.px != null ? Math.max(c.wide.px, frame) : max, hi)), percent: c.wide.percent || null, fixed: c.wide.px != null };
  });
  for (const a of asks.filter((a) => a.said === 1)) {
    const col = list[a.at];
    col.min = Math.max(col.min, a.min);
    if (a.percent != null) col.percent = Math.max(col.percent ?? 0, a.percent);
    // Si alguna dice su ancho en px, el contenido de las demás no la ensancha.
    if (a.fixed === col.fixed) col.max = Math.max(col.max, a.max);
    else if (a.fixed) Object.assign(col, { fixed: true, max: a.max });
  }
  for (const col of list) col.max = Math.max(col.max, col.min);
  for (const a of asks.filter((a) => a.said > 1).sort((a, b) => a.said - b.said || a.at - b.at)) {
    const cols = list.slice(a.at, a.at + a.across);
    if (a.percent != null) {
      const rest = a.percent - sum(cols.map((c) => c.percent ?? 0));
      const free = cols.filter((c) => c.percent == null);
      if (rest > 0 && free.length) {
        const weights = sum(free.map((c) => c.max)) > 0 ? free.map((c) => c.max) : free.map(() => 1);
        free.forEach((c, i) => (c.percent = (rest * weights[i]) / sum(weights)));
      }
    }
    const [mins, maxs] = [share(cols, a.min - a.inside), share(cols, a.max - a.inside, a.fixed)];
    cols.forEach((c, i) => {
      c.min = Math.max(c.min, mins[i]);
      c.max = Math.max(c.max, maxs[i], c.min);
    });
  }
  // Entre todas no pasan del 100 %.
  let left = 100;
  for (const c of list) if (c.percent != null) left -= c.percent = Math.min(c.percent, left);
  // Para que los % salgan, la tabla tendría que medir esto.
  const parts = list.filter((c) => c.percent != null && c.max > 0).map((c) => (c.percent > 0 ? (c.max * 100) / c.percent : FULL));
  const rest = sum(list.filter((c) => c.percent == null).map((c) => c.max));
  const wide = Math.max(sum(list.map((c) => c.max)), ...parts, left < 100 && rest > 0 ? (left > 0 ? (rest * 100) / left : FULL) : 0);
  return { list, min: sum(list.map((c) => c.min)) + gaps(t), max: wide + gaps(t) };
}

/** table-layout: fixed: mandan las columnas y, donde no dicen nada, las celdas de la primera fila. */
function fixedTracks(t, widths) {
  const list = t.columns.map(asked);
  for (const c of t.cells.filter((c) => c.row.index === 0)) {
    const cols = list.slice(c.at, c.at + c.across);
    const own = c.wide.px == null ? 0 : Math.max(0, (Math.max(c.wide.px, widths(c).frame) - t.gap[0] * (c.across - 1)) / c.across);
    for (const k of cols) {
      if (k.fixed) continue;
      if (c.wide.percent != null) k.percent = Math.max(k.percent ?? 0, c.wide.percent / c.across);
      else if (c.wide.px != null && k.percent == null) Object.assign(k, { fixed: true, max: own });
    }
  }
  for (const c of list) if (c.fixed) c.min = c.max;
  const all = sum(list.map((c) => c.min)) + gaps(t);
  return { list, min: all, max: all };
}

/** Anchos de las columnas de una tabla cuyo contenido mide `width`. */
export function columnWidths({ list }, t, width) {
  return share(list, Math.max(0, width - gaps(t)));
}

// ---------- Filas ----------

/**
 * Reparte entre unas filas `extra` px más de los que miden. `whole`: el alto del que salen los %, si se sabe; `spans`: es para una celda que
 * las cruza, y va para las que empiezan otra así, si las hay.
 */
function stretch(rows, extra, { whole = null, spans = false } = {}) {
  const give = (room, weights) => portions(room, weights).forEach((v, i) => (rows[i].h += v));
  if (whole != null) {
    let left = 100;
    for (const r of rows) if (r.percent != null) left -= r.percent = Math.min(r.percent, left);
    const short = rows.map((r) => (r.percent == null ? 0 : Math.max(0, (r.percent * whole) / 100 - r.h)));
    const part = Math.min(extra, sum(short));
    give(part, short);
    extra -= part;
    if (extra < 1e-6) return;
  }
  const weigh = (keep, by) => rows.map((r, i) => (keep(r, i) ? by(r) : 0));
  const free = (r) => !r.fixed && !(whole != null && r.percent != null);
  const options = [weigh(free, (r) => r.h), weigh((r) => r.h === 0, () => 1), weigh(() => true, (r) => r.h)];
  if (spans) options.unshift(weigh((r, i) => i > 0 && r.starts, (r) => r.h), weigh((r, i) => i > 0 && r.starts, () => 1));
  give(extra, options.find((w) => sum(w) > 0) ?? []);
}

/**
 * Altos de las filas. `height`: el del contenido de la tabla, si se sabe; `heightOf(celda)`: { h, baseline } con el ancho de sus columnas.
 * -> { list, height, base }: `base`, la línea base de cada fila.
 */
export function rowHeights(t, height, heightOf) {
  const gap = t.gap[1];
  const rows = t.rows.map((r) => ({ h: r.wish.px ?? 0, fixed: r.wish.px != null, percent: r.wish.percent, up: null, gone: r.gone, starts: false }));
  const known = new Map();
  for (const c of t.cells) {
    const r = rows[c.row.index];
    const { h, baseline } = heightOf(c);
    const own = Math.max(h, c.tall.px ?? 0, c.tall.min);
    known.set(c, own);
    if (c.valign === "baseline") {
      r.up = Math.max(r.up ?? 0, baseline);
      if (c.down === 1) r.under = Math.max(r.under ?? 0, h - baseline);
    }
    if (c.down > 1) {
      r.starts = true;
      continue;
    }
    r.h = Math.max(r.h, own);
    if (c.tall.px != null) r.fixed = true;
    if (c.tall.percent != null) r.percent = Math.max(r.percent ?? 0, c.tall.percent);
  }
  for (const r of rows) if (r.up != null) r.h = Math.max(r.h, r.up + (r.under ?? 0));
  const between = (list) => list.reduce((v, r) => v + r.h, gap * Math.max(0, list.length - 1));
  for (const c of t.cells.filter((c) => c.down > 1).sort((a, b) => a.down - b.down)) {
    const mine = rows.slice(c.row.index, c.row.index + c.down);
    const extra = known.get(c) - between(mine);
    if (extra > 0) stretch(mine, extra, { spans: true });
  }
  for (const r of rows) if (r.gone) r.h = 0;
  const groups = t.groups.map((g) => ({ rows: rows.slice(g.from, g.to), body: g.body, wish: g.wish }));
  for (const g of groups) {
    const extra = (g.wish.px ?? 0) - between(g.rows);
    if (extra > 0) stretch(g.rows, extra, { whole: g.wish.px });
  }
  const total = () => sum(rows.map((r) => r.h + (r.gone ? 0 : gap))) + (rows.length ? gap : 0);
  if (height != null && height > total() + 1e-6) {
    const extra = height - total();
    const some = [(g) => g.body && g.wish.px == null, (g) => g.body, () => true].map((keep) => groups.filter((g) => g.rows.length && keep(g))).find((l) => l.length) ?? [];
    const tall = some.map((g) => between(g.rows));
    const more = portions(extra, sum(tall) > 0 ? tall : some.map(() => 1));
    some.forEach((g, i) => more[i] > 0 && stretch(g.rows, more[i], { whole: between(g.rows) + more[i] }));
  }
  return { list: rows.map((r) => r.h), height: total(), base: rows.map((r) => r.up), baseline: rows[0]?.up };
}
