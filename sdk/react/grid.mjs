// CSS grid, que Yoga no tiene: colocación de los elementos en filas y columnas y tamaño de cada una, según la especificación
// (CSS Grid Layout 1). No sabe de Yoga: a cada elemento le pide sus medidas (ver `solve`) y devuelve su sitio.
import * as css from "./css.mjs";

export const GRID_PROPS = [
  "gridTemplateColumns", "gridTemplateRows", "gridTemplateAreas", "gridTemplate", "gridAutoColumns", "gridAutoRows", "gridAutoFlow",
  "gridColumn", "gridRow", "gridArea", "gridColumnStart", "gridColumnEnd", "gridRowStart", "gridRowEnd", "gridGap", "gridRowGap", "gridColumnGap",
  "justifyItems", "justifySelf", "placeItems", "placeContent", "placeSelf",
];

export const isGrid = (style) => /^(inline-)?grid$/.test(style?.display);

/** Los atajos place-* y los nombres antiguos de gap, como las propiedades a las que equivalen. */
export function expand(k, v) {
  const [a, b = a] = css.splitTop(String(v), " ");
  switch (k) {
    case "placeItems":
      return { alignItems: a, justifyItems: b };
    case "placeContent":
      return { alignContent: a, justifyContent: b };
    case "placeSelf":
      return { alignSelf: a, justifySelf: b };
    case "gridGap":
      return { gap: v };
    case "gridRowGap":
      return { rowGap: v };
    case "gridColumnGap":
      return { columnGap: v };
    default:
      return null;
  }
}

// ---------- 1. Leer las propiedades ----------

const AUTO = { kind: "auto" };

/** Trozos de una lista de pistas; los nombres de línea ([a b]) y las filas de áreas ("a b") van enteros. */
function tokens(v) {
  const out = [];
  let depth = 0;
  let word = "";
  let quote = "";
  for (const ch of String(v)) {
    if (quote || /["']/.test(ch)) {
      if (!quote && word && depth === 0) out.push(word), (word = "");
      quote = quote === ch ? "" : quote || ch;
      word += ch;
      if (!quote && depth === 0) out.push(word), (word = "");
      continue;
    }
    if (/[([]/.test(ch)) depth++;
    if (/[)\]]/.test(ch)) depth--;
    if (/\s/.test(ch) && depth === 0) {
      if (word) out.push(word);
      word = "";
    } else {
      if (ch === "[" && word) out.push(word), (word = "");
      word += ch;
      if (ch === "]" && depth === 0) out.push(word), (word = "");
    }
  }
  if (word) out.push(word);
  return out;
}

/** Un tamaño: { kind: "px" | "percent" | "fr" | "auto" | "min" | "max", v }; `v` de un "percent": una longitud de css.mjs con % (ver css.resolve). */
function size(t, opts) {
  if (t === "auto") return AUTO;
  if (t === "min-content") return { kind: "min" };
  if (t === "max-content") return { kind: "max" };
  const fr = /^([\d.]+)fr$/i.exec(t);
  if (fr) return { kind: "fr", v: Number(fr[1]) };
  const l = css.length(t, opts);
  return typeof l === "object" ? { kind: "percent", v: l } : { kind: "px", v: Math.max(0, l) };
}

/** Una pista: { min, max, fit? }. */
function track(t, opts) {
  const fn = /^([\w-]+)\((.*)\)$/s.exec(t);
  if (fn?.[1] === "minmax") {
    const [min, max] = css.splitTop(fn[2]).map((p) => size(p.trim(), opts));
    if (!max || min.kind === "fr") throw new Error(`"${t}" is not valid`);
    return { min, max };
  }
  if (fn?.[1] === "fit-content") return { min: AUTO, max: { kind: "max" }, fit: size(fn[2].trim(), opts) };
  const one = size(t, opts);
  return one.kind === "fr" ? { min: AUTO, max: one } : { min: one, max: one };
}

/** Lista de pistas -> [{ names } | { track } | { repeat: número | "auto-fill" | "auto-fit", list }]. */
function trackList(v, opts) {
  if (v == null || /^\s*(none|)\s*$/.test(v)) return [];
  return tokens(v).map((t) => {
    if (t[0] === "[") return { names: t.slice(1, -1).trim().split(/\s+/) };
    const rep = /^repeat\((.*)\)$/s.exec(t);
    if (!rep) return { track: track(t, opts) };
    const [count, ...rest] = css.splitTop(rep[1]);
    const n = count.trim();
    if (!/^(\d+|auto-fill|auto-fit)$/.test(n)) throw new Error(`"${t}" is not valid`);
    return { repeat: /^\d/.test(n) ? Number(n) : n, list: trackList(rest.join(","), opts) };
  });
}

/** grid-template-areas -> { rows, columns, names: Map(nombre -> [fila, columna, fila final, columna final]) }. */
function areas(v) {
  const names = new Map();
  if (v == null || String(v).trim() === "none") return { rows: 0, columns: 0, names };
  const rows = [...String(v).matchAll(/"([^"]*)"|'([^']*)'/g)].map((m) => (m[1] ?? m[2]).trim().split(/\s+/));
  if (!rows.length || rows.some((r) => r.length !== rows[0].length)) throw new Error("its rows must have the same number of cells");
  rows.forEach((row, y) =>
    row.forEach((name, x) => {
      if (/^\.+$/.test(name)) return;
      const a = names.get(name);
      if (!a) names.set(name, [y, x, y + 1, x + 1]);
      else names.set(name, [Math.min(a[0], y), Math.min(a[1], x), Math.max(a[2], y + 1), Math.max(a[3], x + 1)]);
    }),
  );
  for (const [name, [y0, x0, y1, x1]] of names) {
    for (let y = y0; y < y1; y++) for (let x = x0; x < x1; x++) if (rows[y][x] !== name) throw new Error(`"${name}" is not a rectangle`);
  }
  return { rows: rows.length, columns: rows[0].length, names };
}

/** grid-template -> { rows, columns, areas }, el valor de cada propiedad suelta: de "filas / columnas" o de filas con áreas y su tamaño. */
function template(v) {
  const [rows, columns] = css.splitTop(String(v), "/");
  if (!/["']/.test(rows)) return { rows, columns };
  const [names, sizes] = [[], []];
  let open = false; // la última fila aún no ha dicho su tamaño
  const close = () => {
    if (open) sizes.push("auto");
    open = false;
  };
  for (const t of tokens(rows)) {
    if (/^["']/.test(t)) {
      close();
      names.push(t);
      open = true;
    } else {
      if (t[0] === "[") close();
      else if (!open) throw new Error(`"${v}" is not valid`);
      open = false;
      sizes.push(t);
    }
  }
  close();
  areas(names.join(" ")); // si está mal, que se diga con el nombre de esta propiedad
  return { rows: sizes.join(" "), columns, areas: names.join(" ") };
}

/** Un extremo de grid-column o grid-row: { line } | { span } | { name } | {} (auto). */
function edge(v) {
  const t = String(v ?? "auto").trim();
  if (t === "auto") return {};
  if (/^[-+]?\d+$/.test(t) && Number(t) !== 0) return { line: Number(t) };
  const span = /^span\s+(\d+)$|^(\d+)\s+span$/.exec(t);
  if (span) return { span: Math.max(1, Number(span[1] ?? span[2])) };
  const nth = /^([A-Za-z_][\w-]*)\s+(-?\d+)$/.exec(t);
  if (nth) return { name: nth[1], nth: Number(nth[2]) };
  if (/^[A-Za-z_][\w-]*$/.test(t)) return { name: t };
  throw new Error(`"${v}" is not supported`);
}

/** Dónde pide ir un elemento: { row: [inicio, fin], column: [inicio, fin] }. */
function wish(s, warn) {
  const read = (k, v) => {
    try {
      return edge(v);
    } catch (e) {
      warn(`${k}: ${e.message}`);
      return {};
    }
  };
  // Sin segundo valor, un nombre vale para los dos extremos.
  const both = (parts, i, j) => [parts[i], parts[j] ?? (edgeName(parts[i]) ? parts[i] : undefined)];
  const edgeName = (v) => v != null && /^[A-Za-z_][\w-]*$/.test(v) && v !== "auto" && v !== "span";
  const split = (v) => (v == null ? [] : String(v).split("/").map((p) => p.trim()));
  const area = split(s.gridArea);
  if (area.length) {
    area[1] ??= edgeName(area[0]) ? area[0] : undefined;
  }
  const row = s.gridRow != null ? both(split(s.gridRow), 0, 1) : both(area, 0, 2);
  const column = s.gridColumn != null ? both(split(s.gridColumn), 0, 1) : both(area, 1, 3);
  return {
    row: [read("gridRow", s.gridRowStart ?? row[0]), read("gridRow", s.gridRowEnd ?? row[1])],
    column: [read("gridColumn", s.gridColumnStart ?? column[0]), read("gridColumn", s.gridColumnEnd ?? column[1])],
  };
}

/** Lo que dice el estilo de un contenedor y el de sus elementos. `items`: estilos, en orden. */
export function parse(s, items, opts, warn) {
  const read = (k, fn, none) => {
    try {
      return fn(s[k]);
    } catch (e) {
      warn(`${k}: ${e.message}`);
      return none;
    }
  };
  const whole = s.gridTemplate == null ? {} : read("gridTemplate", template, {});
  const list = (k, v) => read(k, () => trackList(v, opts), []);
  const auto = (k) => {
    const all = list(k, s[k]).filter((t) => t.track).map((t) => t.track);
    return all.length ? all : [{ min: AUTO, max: AUTO }];
  };
  // Lo que no se sabe alinear se avisa: va al principio.
  const known = /^(auto|normal|stretch|legacy|((safe|unsafe)\s+)?(start|end|center|self-start|self-end|flex-start|flex-end|left|right)|(first\s+)?baseline|space-(between|around|evenly))$/;
  const aligned = [[s, ["justifyItems", "alignItems", "justifyContent", "alignContent"]], ...items.map((item) => [item, ["justifySelf", "alignSelf"]])];
  for (const [style, props] of aligned) for (const k of props) if (style[k] != null && !known.test(String(style[k]).trim())) warn(`${k}: ${style[k]} is not supported yet`);
  const gap = css.splitTop(String(s.gap ?? 0), " ");
  const length = (k, v) => read(k, () => (v === "normal" ? 0 : css.length(v, opts)), 0);
  const flow = String(s.gridAutoFlow ?? "row");
  return {
    rows: list("gridTemplateRows", s.gridTemplateRows ?? whole.rows),
    columns: list("gridTemplateColumns", s.gridTemplateColumns ?? whole.columns),
    areas: read("gridTemplateAreas", (v) => areas(v ?? whole.areas), areas(null)),
    autoRows: auto("gridAutoRows"),
    autoColumns: auto("gridAutoColumns"),
    rowGap: length("rowGap", s.rowGap ?? gap[0]),
    columnGap: length("columnGap", s.columnGap ?? gap[1] ?? gap[0]),
    byColumn: /\bcolumn\b/.test(flow),
    dense: /\bdense\b/.test(flow),
    wishes: items.map((item) => wish(item, warn)),
  };
}

// ---------- 2. Colocar los elementos ----------

const sum = (list) => list.reduce((a, b) => a + b, 0);
const fixed = (s, avail) => (s.kind === "px" ? s.v : s.kind === "percent" && avail != null ? Math.max(0, css.resolve(s.v, avail)) : null);

/** Pistas y líneas con nombre de una plantilla, con sus repeat() desplegados para un ancho o alto `avail` (null si no se sabe). */
function unroll(list, avail, gap) {
  const flat = (l) => l.flatMap((t) => (typeof t.repeat === "number" ? Array(t.repeat).fill(flat(t.list)).flat() : [t]));
  const all = flat(list);
  const auto = all.findIndex((t) => t.repeat);
  let fit = null;
  if (auto >= 0) {
    const width = (l) => l.filter((t) => t.track).map(({ track: { min, max } }) => Math.max(fixed(max, avail) ?? fixed(min, avail) ?? 0, fixed(min, avail) ?? 0));
    const [one, rest] = [width(flat(all[auto].list)), width(all.filter((_, i) => i !== auto))];
    const each = sum(one) + gap * one.length;
    const room = avail == null ? 0 : avail + gap - sum(rest) - gap * rest.length;
    const count = each > 0 ? Math.max(1, Math.floor(room / each + 1e-6)) : 1;
    const before = all.slice(0, auto).filter((t) => t.track).length;
    if (all[auto].repeat === "auto-fit") fit = [before, before + count * one.length];
    all.splice(auto, 1, ...Array(count).fill(flat(all[auto].list)).flat());
  }
  const out = { tracks: [], names: new Map(), fit };
  for (const t of all) {
    if (t.track) out.tracks.push(t.track);
    else for (const name of t.names) out.names.set(name, [...(out.names.get(name) ?? []), out.tracks.length]);
  }
  return out;
}

/** Los extremos pedidos en un eje -> { start (línea desde 0, o null si es automático), span }. */
function resolve([a, b], names, count) {
  const line = (e, side) => {
    if (e.line != null) return e.line > 0 ? e.line - 1 : count + 1 + e.line;
    if (e.name == null) return null;
    const all = names.get(`${e.name}-${side}`) ?? names.get(e.name);
    if (!all) return side === "start" ? count : count + 1; // un nombre que no existe: la primera línea implícita
    const nth = e.nth ?? 1;
    return all.at(nth > 0 ? nth - 1 : nth) ?? count;
  };
  let [from, to] = [line(a, "start"), line(b, "end")];
  if (from != null && to != null) {
    if (from > to) [from, to] = [to, from];
    return { start: from, span: Math.max(1, to - from) };
  }
  if (from != null) return { start: from, span: b.span ?? 1 };
  if (to != null) return { start: to - (a.span ?? 1), span: a.span ?? 1 };
  return { start: null, span: a.span ?? b.span ?? 1 };
}

/** Celda de cada elemento. `major`: el eje en que crece la rejilla (filas, salvo con grid-auto-flow: column). */
function arrange(items, minorCount, dense, [major, minor]) {
  const taken = new Set();
  const free = (y, x, h, w) => {
    for (let i = y; i < y + h; i++) for (let j = x; j < x + w; j++) if (taken.has(`${i},${j}`)) return false;
    return true;
  };
  const put = (it, y, x) => {
    [it[major].start, it[minor].start] = [y, x];
    for (let i = y; i < y + it[major].span; i++) for (let j = x; j < x + it[minor].span; j++) taken.add(`${i},${j}`);
  };
  const [top, left] = [major, minor].map((k) => Math.min(0, ...items.map((it) => it[k].start ?? 0)));
  const right = Math.max(minorCount, ...items.map((it) => (it[minor].start ?? left) + it[minor].span));
  for (const it of items) if (it[major].start != null && it[minor].start != null) put(it, it[major].start, it[minor].start);
  const cursors = new Map();
  for (const it of items) {
    if (it[major].start == null || it[minor].start != null) continue;
    let x = dense ? left : (cursors.get(it[major].start) ?? left);
    while (!free(it[major].start, x, it[major].span, it[minor].span)) x++;
    cursors.set(it[major].start, x + it[minor].span);
    put(it, it[major].start, x);
  }
  const width = Math.max(right, ...items.filter((it) => it[minor].start != null).map((it) => it[minor].start + it[minor].span));
  let [y, x] = [top, left];
  for (const it of items) {
    if (it[major].start != null) continue;
    if (dense) [y, x] = [top, left];
    const at = it[minor].start;
    if (at != null) {
      if (at < x) y++;
      while (!free(y, at, it[major].span, it[minor].span)) y++;
      x = at;
    } else {
      while (x + it[minor].span > width || !free(y, x, it[major].span, it[minor].span)) {
        x++;
        if (x + it[minor].span > width) [y, x] = [y + 1, left];
      }
    }
    put(it, y, x);
    x += it[minor].span;
  }
}

/** Pistas de un eje, con las implícitas, renumerando los elementos desde la primera. */
function tracksOf(items, key, { tracks, fit }, count, auto) {
  const first = Math.min(0, ...items.map((it) => it[key].start));
  const last = Math.max(count, ...items.map((it) => it[key].start + it[key].span));
  const all = [];
  for (let i = first; i < last; i++) {
    const implicit = i < 0 ? auto[((i % auto.length) + auto.length) % auto.length] : auto[(i - tracks.length) % auto.length];
    all.push({ ...(i >= 0 && i < tracks.length ? tracks[i] : implicit), at: i });
  }
  // auto-fit: las que se quedan vacías desaparecen, con su hueco.
  const used = (i) => items.some((it) => it[key].start <= i && i < it[key].start + it[key].span);
  const kept = fit ? all.filter((t) => t.at < fit[0] || t.at >= fit[1] || used(t.at)) : all;
  for (const it of items) it[key].start = kept.findIndex((t) => t.at === it[key].start);
  return kept;
}

// ---------- 3. Tamaño de las pistas ----------

const INTRINSIC = new Set(["auto", "min", "max"]);

/** Reparte `extra` a partes iguales entre `list` sin que ninguna pase de su sitio libre `room`. Devuelve lo que sobra. */
function share(list, extra, room, add) {
  let open = list.filter((t) => room(t) > 1e-9);
  while (extra > 1e-9 && open.length) {
    const each = Math.min(extra / open.length, ...open.map(room));
    for (const t of open) add(t, each);
    extra -= each * open.length;
    open = open.filter((t) => room(t) > 1e-9);
  }
  return extra;
}

/** Tamaño de un `fr` para que las pistas ocupen `space`. Una con más base que su parte cuenta como fija. */
function fraction(tracks, space) {
  let flex = tracks.filter((t) => t.fr != null);
  for (;;) {
    const rest = space - sum(tracks.filter((t) => !flex.includes(t)).map((t) => t.base));
    const unit = rest / Math.max(1, sum(flex.map((t) => t.fr)));
    const small = flex.filter((t) => unit * t.fr < t.base - 1e-9);
    if (!small.length) return Math.max(0, unit);
    flex = flex.filter((t) => !small.includes(t));
  }
}

/**
 * Tamaño de cada pista. `items`: { start, span, minimum, min, max }: la parte de la pista que exigen, la de su contenido
 * partido al máximo y la de su contenido sin partir. `avail` es null si el tamaño depende del contenido; entonces
 * `tight` dice si se quiere el mínimo.
 */
function sizeTracks(tracks, items, avail, gap, { tight = false, stretch = true } = {}) {
  const all = tracks.map(({ min, max, fit }) => {
    // Un porcentaje de un tamaño que aún no se sabe es auto.
    const [lo, hi] = [min, max].map((s) => (s.kind === "percent" && avail == null ? AUTO : s));
    const base = fixed(lo, avail) ?? 0;
    return { lo: lo.kind, hi: hi.kind, base, limit: Math.max(base, fixed(hi, avail) ?? Infinity), fr: hi.kind === "fr" ? hi.v : null, fit: fit && fixed(fit, avail) };
  });
  const gaps = gap * Math.max(0, all.length - 1);
  const span = (it) => all.slice(it.start, it.start + it.span);

  /** Hace sitio en `key` para `want` en las pistas que cumplen `affects`. */
  const raise = (key, group, affects, want, weights = false) => {
    const plan = new Map();
    const now = (t) => (key === "base" || t.limit === Infinity ? t.base : t.limit);
    for (const it of group) {
      const [mine, hit] = [span(it), span(it).filter(affects)];
      if (!hit.length) continue;
      const add = new Map(hit.map((t) => [t, 0]));
      const grow = (t, v) => add.set(t, add.get(t) + v);
      let extra = Math.max(0, it[want] - sum(mine.map(now)) - gap * (it.span - 1));
      if (weights) {
        const total = sum(hit.map((t) => t.fr));
        for (const t of hit) grow(t, (extra * (total ? t.fr : 1)) / (total || hit.length));
      } else {
        const room = (t) => (key === "base" ? t.limit - t.base : t.limit === Infinity || t.open ? Infinity : 0) - add.get(t);
        extra = share(hit, extra, room, grow);
        // Lo que no cabe va a las que se adaptan a su contenido, y si no las hay, a todas.
        const soft = hit.filter((t) => INTRINSIC.has(t.hi));
        for (const t of soft.length ? soft : hit) grow(t, extra / (soft.length || hit.length));
      }
      for (const [t, v] of add) plan.set(t, Math.max(plan.get(t) ?? 0, v));
    }
    for (const [t, v] of plan) {
      if (key === "base") t.base += v;
      else {
        t.open = t.limit === Infinity;
        t.limit = now(t) + v;
      }
    }
  };
  const fits = () => {
    for (const t of all) t.limit = Math.max(t.limit, t.base);
  };
  const flexible = (it) => span(it).some((t) => t.fr != null);
  const spans = [...new Set(items.filter((it) => !flexible(it)).map((it) => it.span))].sort((a, b) => a - b);
  for (const n of [...spans, null]) {
    const group = items.filter((it) => (n == null ? flexible(it) : !flexible(it) && it.span === n));
    const mine = (t) => n != null || t.fr != null;
    const weights = n == null;
    raise("base", group, (t) => mine(t) && INTRINSIC.has(t.lo), "minimum", weights);
    raise("base", group, (t) => mine(t) && (t.lo === "min" || t.lo === "max"), "min", weights);
    raise("base", group, (t) => mine(t) && t.lo === "max", "max", weights);
    fits();
    if (n == null) break;
    raise("limit", group, (t) => INTRINSIC.has(t.hi), "min");
    raise("limit", group, (t) => t.hi === "auto" || t.hi === "max", "max");
    for (const t of all) {
      if (t.fit != null && t.limit !== Infinity) t.limit = Math.max(t.base, Math.min(t.limit, t.fit));
      t.open = false;
    }
  }
  for (const t of all) if (t.limit === Infinity && t.fr == null) t.limit = t.base;

  // Lo que queda se reparte hasta el límite de cada una; luego, los fr; y al final las auto llenan el hueco.
  const left = () => avail - gaps - sum(all.map((t) => t.base));
  const solid = all.filter((t) => t.fr == null);
  if (avail != null) share(solid, Math.max(0, left()), (t) => t.limit - t.base, (t, v) => (t.base += v));
  else if (!tight) for (const t of solid) t.base = t.limit;
  const flex = all.filter((t) => t.fr != null);
  if (flex.length) {
    let unit = 0;
    if (avail != null) unit = fraction(all, avail - gaps);
    else if (!tight) {
      unit = Math.max(...flex.map((t) => t.base / Math.max(1, t.fr)), ...items.filter(flexible).map((it) => fraction(span(it), it.max - gap * (it.span - 1))));
    }
    for (const t of flex) t.base = Math.max(t.base, unit * t.fr);
  }
  if (avail != null && stretch) {
    const soft = all.filter((t) => t.hi === "auto");
    const extra = left();
    if (extra > 0) for (const t of soft) t.base += extra / soft.length;
  }
  return all.map((t) => t.base);
}

/** Principio de cada pista repartiendo lo que sobra como dice justify-content o align-content. */
function offsets(sizes, avail, gap, how = "normal") {
  const extra = avail - sum(sizes) - gap * Math.max(0, sizes.length - 1);
  const n = sizes.length;
  let [start, between] = [0, gap];
  if (/end$|^right$/.test(how)) start = extra;
  else if (/center$/.test(how)) start = extra / 2;
  else if (extra > 0 && how === "space-between" && n > 1) between += extra / (n - 1);
  else if (extra > 0 && how === "space-around") [start, between] = [extra / n / 2, gap + extra / n];
  else if (extra > 0 && how === "space-evenly") [start, between] = [extra / (n + 1), gap + extra / (n + 1)];
  const out = [];
  for (const s of sizes) {
    out.push(start);
    start += s + between;
  }
  return out;
}

/**
 * Tamaño y sitio de todo en una rejilla. `spec`: lo de `parse`. `width` y `height`: los de su contenido, o null si dependen de
 * él (`tight`: el ancho mínimo). `ask`: { width(i, cruza) -> { minimum, min, max }, height(i, ancho, cruza) -> lo mismo }, con márgenes (`cruza`: ver `crossed`).
 * `keep`: { justify, align }, justify-content y align-content.
 * -> { width, height, cells: [{ x, y, width, height }] }, los de cada elemento, por orden.
 */
export function solve(spec, { width, height, tight = false }, ask, keep = {}) {
  const [rowGap, columnGap] = [css.resolve(spec.rowGap, height ?? 0), css.resolve(spec.columnGap, width ?? 0)];
  const [rows, columns] = [unroll(spec.rows, height, rowGap), unroll(spec.columns, width, columnGap)];
  for (const [name, [y0, x0, y1, x1]] of spec.areas.names) {
    for (const [axis, from, to] of [[rows, y0, y1], [columns, x0, x1]]) {
      if (!axis.names.has(`${name}-start`)) axis.names.set(`${name}-start`, [from]);
      if (!axis.names.has(`${name}-end`)) axis.names.set(`${name}-end`, [to]);
    }
  }
  const [rowCount, columnCount] = [Math.max(rows.tracks.length, spec.areas.rows), Math.max(columns.tracks.length, spec.areas.columns)];
  const items = spec.wishes.map((w, i) => ({ i, row: resolve(w.row, rows.names, rowCount), column: resolve(w.column, columns.names, columnCount) }));
  arrange(items, spec.byColumn ? rowCount : columnCount, spec.dense, spec.byColumn ? ["column", "row"] : ["row", "column"]);
  const xs = tracksOf(items, "column", columns, columnCount, spec.autoColumns);
  const ys = tracksOf(items, "row", rows, rowCount, spec.autoRows);
  const stretches = (how) => how == null || how === "normal" || how === "stretch";

  /** Lo que hace falta de las pistas de un elemento para su mínimo automático. */
  const crossed = (tracks, { start, span }, avail, gap) => {
    const mine = tracks.slice(start, start + span);
    const tops = mine.map((t) => (t.fit ? null : fixed(t.max, avail)));
    return {
      // Cero si ninguna lo pide, o en varias con alguna flexible; y no más de lo que pueden medir, si se sabe.
      none: !mine.some((t) => t.min.kind === "auto" || (t.min.kind === "percent" && avail == null)) || (span > 1 && mine.some((t) => t.max.kind === "fr")),
      cap: tops.includes(null) ? Infinity : sum(tops) + gap * (span - 1),
    };
  };
  // Solo se mide lo que piden las pistas: con anchos fijos no hace falta mirar el contenido.
  const wants = items.map((it) => {
    let known;
    const get = (k) => (known ??= ask.width(it.i, crossed(xs, it.column, width, columnGap)))[k];
    return { ...it.column, get minimum() { return get("minimum"); }, get min() { return get("min"); }, get max() { return get("max"); } };
  });
  const total = (sizes, gap) => sum(sizes) + gap * Math.max(0, sizes.length - 1);
  let widths = sizeTracks(xs, wants, width, columnGap, { tight, stretch: stretches(keep.justify) });
  if (width == null) {
    width = total(widths, columnGap);
    // Ya se sabe de qué son los porcentajes.
    if (xs.some((t) => [t.min, t.max].some((s) => s.kind === "percent"))) widths = sizeTracks(xs, wants, width, columnGap, { stretch: stretches(keep.justify) });
  }
  const over = (sizes, gap, { start, span }) => sum(sizes.slice(start, start + span)) + gap * (span - 1);
  const tall = items.map((it) => ({ ...it.row, i: it.i, ...ask.height(it.i, over(widths, columnGap, it.column), crossed(ys, it.row, height, rowGap)) }));
  // Lo alineado por la línea base baja hasta la más honda de su fila, y necesita ese sitio de más.
  const shift = tall.map((t) => {
    if (t.baseline == null) return 0;
    return Math.max(...tall.filter((o) => o.start === t.start && o.baseline != null).map((o) => o.baseline)) - t.baseline;
  });
  tall.forEach((t, k) => shift[k] && ["minimum", "min", "max"].forEach((key) => (t[key] += shift[k])));
  let heights = sizeTracks(ys, tall, height, rowGap, { stretch: stretches(keep.align) });
  if (height == null) {
    height = total(heights, rowGap);
    if (ys.some((t) => [t.min, t.max].some((s) => s.kind === "percent"))) heights = sizeTracks(ys, tall, height, rowGap, { stretch: stretches(keep.align) });
  }
  const [left, top] = [offsets(widths, width, columnGap, keep.justify), offsets(heights, height, rowGap, keep.align)];
  // Una celda de varias pistas llega hasta el final de la última, con lo que les haya repartido justify-content.
  const cell = (starts, sizes, { start, span }) => [starts[start], starts[start + span - 1] + sizes[start + span - 1] - starts[start]];
  const cells = items.map((it, k) => {
    const [[x, w], [y, h]] = [cell(left, widths, it.column), cell(top, heights, it.row)];
    return { x, y, width: w, height: h, shift: shift[k] };
  });
  return { width, height, cells };
}
