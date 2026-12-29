// Hojas de estilos analizadas (con postcss): qué reglas hay, en qué orden mandan y cuáles le tocan a cada elemento. Las consultas
// @media y @supports se resuelven al leerlas, porque el tamaño del vídeo no cambia.
import postcss from "postcss";
import selectorParser from "postcss-selector-parser";
import { isChecked, isDisabled, isForm } from "./forms.mjs";
import { closing, pixels, split } from "./values.mjs";

// ---------- @media y @supports ----------

/** Evalúa `a and (b or not c)`; `leaf(texto)` da el valor de lo que no lleva operadores. */
function condition(text, leaf) {
  const s = text.trim();
  if (/^not\b/i.test(s)) return !condition(s.slice(3), leaf);
  const words = [];
  let from = 0;
  let op = null;
  for (let i = 0; i < s.length; i++) {
    if (s[i] === "(") i = Math.max(i, closing(s, i));
    else if (/\s/.test(s[i])) {
      const m = /^\s+(and|or)(?=[\s(])/i.exec(s.slice(i));
      if (!m) continue;
      op ??= m[1].toLowerCase();
      words.push(s.slice(from, i));
      from = i + m[0].length;
      i = from - 1;
    }
  }
  if (words.length) {
    words.push(s.slice(from));
    return op === "and" ? words.every((w) => condition(w, leaf)) : words.some((w) => condition(w, leaf));
  }
  // Un paréntesis que envuelve otra condición, y no una consulta suelta.
  if (s[0] === "(" && closing(s, 0) === s.length - 1 && /^\(\s*(\(|not\b|[\w-]+\()/i.test(s)) return condition(s.slice(1, -1), leaf);
  return leaf(s);
}

const FIXED = {
  "prefers-reduced-motion": "no-preference", "prefers-color-scheme": "light", "prefers-contrast": "no-preference", "prefers-reduced-transparency": "no-preference",
  "forced-colors": "none", "inverted-colors": "none", "display-mode": "browser", scripting: "enabled", update: "fast", "color-gamut": "srgb", grid: "0",
  hover: "none", "any-hover": "none", pointer: "none", "any-pointer": "none", "overflow-block": "scroll", "overflow-inline": "scroll", "dynamic-range": "standard",
};

export function matchMedia(query, env) {
  const { width, height } = env;
  const known = { width, height, "aspect-ratio": width / height, resolution: 1, color: 8, "color-index": 0, monochrome: 0, "device-width": width, "device-height": height, "device-aspect-ratio": width / height };
  const number = (name, v) => {
    if (name.endsWith("aspect-ratio")) return v.split("/").map(Number).reduce((a, b) => a / b);
    if (name === "resolution") return parseFloat(v) / (/dpi$/.test(v) ? 96 : /dpcm$/.test(v) ? 96 / 2.54 : 1);
    return /^[\d.]+$/.test(v) ? Number(v) : (pixels(v, { ...env, fontSize: 16, rootFontSize: 16 }) ?? NaN);
  };
  const compare = { "<": (a, b) => a < b, "<=": (a, b) => a <= b, ">": (a, b) => a > b, ">=": (a, b) => a >= b, "=": (a, b) => a === b };
  const feature = (s) => {
    if (!s.startsWith("(")) return /^(only\s+)?(all|screen)$/i.test(s);
    const body = s.slice(1, -1).trim().toLowerCase();
    const range = body.split(/\s*(<=|>=|<|>|=)\s*/);
    if (range.length > 1) {
      const name = range.find((p) => p in known);
      const val = (p) => (p === name ? known[name] : number(name, p));
      return name != null && range.every((op, i) => i % 2 === 0 || compare[op](val(range[i - 1]), val(range[i + 1])));
    }
    const [name, value] = body.split(/\s*:\s*/);
    if (name === "orientation") return value == null || value === (height >= width ? "portrait" : "landscape");
    if (name in FIXED) return value == null ? !/^(none|no-preference|0)$/.test(FIXED[name]) : value === FIXED[name];
    const [, side, base] = name.match(/^(?:(min|max)-)?(.*)$/);
    if (!(base in known)) return false;
    if (value == null) return known[base] > 0;
    return compare[{ min: ">=", max: "<=" }[side] ?? "="](known[base], number(base, value));
  };
  return !query.trim() || split(query, ",").some((q) => condition(q.replace(/^only\s+/i, ""), feature));
}

/** Lo que solo tienen otros navegadores: las hojas lo usan para reconocerlos. */
const FOREIGN = /^\(\s*(-moz-|-ms-|-o-|-apple-|-khtml-|-webkit-hyphens|-webkit-touch-callout|margin-trim|hanging-punctuation)/i;
const supports = (query) =>
  condition(query, (s) => {
    const selector = s.match(/^selector\((.*)\)$/is)?.[1];
    if (selector != null) {
      try {
        return Boolean(selectorParser().astSync(selector)) && !/::?-(moz|ms)-/.test(selector);
      } catch {
        return false;
      }
    }
    return s.startsWith("(") ? !FOREIGN.test(s) : !/^font-(tech|format)\(\s*(avar2|color-SVG|embedded-opentype|incremental)/i.test(s);
  });

// ---------- Selectores ----------

const NEVER = () => false;
const ALWAYS = () => true;
/** Pseudoclases que en un vídeo no se dan nunca o siempre. */
const STATES = { root: (el) => el.tag === "html", scope: (el) => el.tag === "html", "any-link": (el) => /^(a|area)$/.test(el.tag) && el.attr("href") != null, defined: ALWAYS, checked: (el) => (el.tag === "input" ? isChecked(el.node) : el.attr("selected") != null),
  disabled: (el) => isDisabled(el.node, el.parent?.off), enabled: (el) => /^(button|input|select|textarea|fieldset|option|optgroup)$/.test(el.tag) && !isDisabled(el.node, el.parent?.off),
  required: (el) => isField(el) && el.attr("required") != null, optional: (el) => isField(el) && el.attr("required") == null,
  "read-write": (el) => /^(input|textarea)$/.test(el.tag) && el.attr("readonly") == null && !STATES.disabled(el), "read-only": (el) => !STATES["read-write"](el),
  "placeholder-shown": (el) => /^(input|textarea)$/.test(el.tag) && Boolean(el.attr("placeholder")) && !(el.attr("value") ?? el.attr("defaultvalue")),
  indeterminate: (el) => el.attr("indeterminate") != null || (el.tag === "progress" && el.attr("value") == null), open: (el) => /^(details|dialog)$/.test(el.tag) && el.attr("open") != null };
STATES.link = STATES["any-link"];
const isField = (el) => /^(input|select|textarea)$/.test(el.tag);
/** Los atributos que miran algunas. */
const READS = { required: ["required"], optional: ["required"], "read-write": ["readonly"], "read-only": ["readonly"], "placeholder-shown": ["placeholder", "value", "defaultvalue"], indeterminate: ["indeterminate", "value"], checked: ["selected"] };

/** Las partes de un control que se pueden cambiar desde una hoja, y sus otros nombres. */
const PART = /^(placeholder|file-selector-button|-webkit-(slider|progress|meter|color|search|inner|details)-.*)$/;
const ALIASES = { "-webkit-input-placeholder": "placeholder", "-webkit-file-upload-button": "file-selector-button" };

/** an+b -> [a, b]. */
function anb(s) {
  const t = s.replace(/\s+/g, "").toLowerCase();
  if (t === "odd") return [2, 1];
  if (t === "even") return [2, 0];
  const [, a, b] = t.match(/^(?:([-+]?\d*)n)?([-+]?\d+)?$/) ?? [];
  return [a == null ? 0 : a === "" || a === "+" ? 1 : a === "-" ? -1 : Number(a), Number(b ?? 0)];
}
const nth = ([a, b], i) => (a === 0 ? i === b : (i - b) / a >= 0 && (i - b) % a === 0);

const weigh = (list) => Math.max(0, ...list.map((s) => s.weight));
const A = 1e6;
const B = 1e3;

/**
 * Compila una lista de selectores. `parents`: los de la regla que los contiene, para `&`. `uses` apunta de qué depende cada uno
 * además de sus etiquetas, clases e ids: atributos, posición entre los hermanos...
 */
function compileList(ast, parents, uses, warn) {
  const list = ast.nodes.map((sel) => compileOne(sel, parents, uses, warn, parents != null));
  return list.includes(null) ? [] : list; // como en un navegador, uno que no vale anula la regla
}

function compileOne(sel, parents, uses, warn, nested) {
  const nodes = sel.nodes.filter((n) => n.type !== "comment");
  let hasParent = false;
  sel.walkNesting(() => void (hasParent = true));
  // Un selector anidado sin `&` es de los descendientes del de fuera, o relativo a él si empieza por un combinador.
  const parts = nested && !hasParent ? [{ tests: [parentTest(parents)], keys: null }] : [];
  let comb = parts.length ? " " : null;
  let weight = parts.length ? weigh(parents ?? []) : 0;
  let part = null;
  let pseudo = null;
  const open = () => {
    if (!part) parts.push((part = { comb, tests: [], keys: null }));
    return part;
  };
  for (const n of nodes) {
    if (n.type === "combinator") {
      comb = n.value.trim() || " ";
      part = null;
      if (comb === "+" || comb === "~") uses.previous = true;
      continue;
    }
    const p = open();
    if (n.type === "universal") continue;
    if (n.type === "tag") {
      const tag = n.value.toLowerCase();
      p.tests.push((el) => el.tag === tag);
      p.keys ??= [tag];
      weight += 1;
    } else if (n.type === "class") {
      const name = n.value;
      p.tests.push((el) => el.classes.has(name));
      if (!p.id) p.keys = [`.${name}`];
      weight += B;
    } else if (n.type === "id") {
      const id = n.value;
      p.tests.push((el) => el.id === id);
      p.keys = [`#${id}`];
      p.id = true;
      weight += A;
    } else if (n.type === "attribute") {
      p.tests.push(attributeTest(n, uses));
      weight += B;
    } else if (n.type === "nesting") {
      p.tests.push(parentTest(parents));
      p.keys ??= parentKeys(parents);
      weight += weigh(parents ?? []);
    } else if (n.type === "pseudo") {
      const name = n.value.toLowerCase();
      if (name.startsWith("::") || /^:(before|after|first-line|first-letter)$/.test(name)) {
        pseudo = name.replace(/^:+/, "");
        pseudo = ALIASES[pseudo] ?? pseudo;
        weight += 1;
      } else {
        const r = pseudoClass(name.slice(1), n, parents, uses, warn);
        if (!r) return null; // desconocida: el selector no vale
        p.tests.push(r.test);
        weight += r.weight;
      }
    } else return null;
  }
  return { parts, weight, pseudo, keys: parts.at(-1)?.keys ?? null };
}

const parentTest = (parents) => (parents ? (el) => parents.some((s) => !s.pseudo && matches(s, el)) : STATES.root);
function parentKeys(parents) {
  if (!parents || parents.some((s) => !s.keys)) return null;
  return parents.flatMap((s) => s.keys);
}

function attributeTest(n, uses) {
  const name = n.attribute.toLowerCase();
  uses.attributes.add(name);
  const { operator, insensitive } = n;
  if (!operator) return (el) => el.attr(name) != null;
  const fold = (v) => (insensitive ? v.toLowerCase() : v);
  const want = fold(n.value ?? "");
  const test = {
    "=": (v) => v === want,
    "~=": (v) => want !== "" && v.split(/\s+/).includes(want),
    "|=": (v) => v === want || v.startsWith(`${want}-`),
    "^=": (v) => want !== "" && v.startsWith(want),
    "$=": (v) => want !== "" && v.endsWith(want),
    "*=": (v) => want !== "" && v.includes(want),
  }[operator];
  return (el) => {
    const v = el.attr(name);
    return v != null && test(fold(v));
  };
}

function pseudoClass(name, n, parents, uses, warn) {
  const inner = () => n.nodes.map((s) => compileOne(s, parents, uses, warn, false)).filter(Boolean);
  switch (name) {
    case "is":
    case "where":
    case "matches":
    case "-webkit-any":
    case "not": {
      const list = inner();
      const any = (el) => list.some((s) => matches(s, el));
      return { test: name === "not" ? (el) => !any(el) : any, weight: name === "where" ? 0 : weigh(list) };
    }
    case "has": {
      uses.inside = true;
      const list = n.nodes.map((s) => compileOne(s, null, uses, warn, false)).filter(Boolean);
      return { test: (el) => list.some((s) => hasRelative(s, el)), weight: weigh(list) };
    }
    case "first-child":
      uses.first = true;
      return { test: (el) => el.first, weight: B };
    case "last-child":
      uses.last = true;
      return { test: (el) => el.last, weight: B };
    case "only-child":
      uses.first = uses.last = true;
      return { test: (el) => el.first && el.last, weight: B };
    case "nth-child":
    case "nth-last-child": {
      const text = n.nodes.map(String).join(",");
      const [, step, , of] = text.match(/^(.*?)(\s+of\s+(.*))?$/is);
      const at = anb(step);
      uses.index = true;
      const back = name === "nth-last-child";
      if (!of) return { test: (el) => nth(at, back ? el.count - el.index + 1 : el.index), weight: B };
      uses.inside = true;
      const list = selectorParser().astSync(of).nodes.map((s) => compileOne(s, parents, uses, warn, false)).filter(Boolean);
      const ok = (el) => list.some((s) => matches(s, el));
      return { test: (el) => ok(el) && nth(at, 1 + el.siblings().filter((e) => (back ? e.index > el.index : e.index < el.index) && ok(e)).length), weight: B + weigh(list) };
    }
    case "first-of-type":
    case "last-of-type":
    case "only-of-type":
    case "nth-of-type":
    case "nth-last-of-type": {
      uses.index = uses.inside = true;
      const at = /^nth/.test(name) ? anb(n.nodes.map(String).join(",")) : [0, 1];
      const place = (el, back) => 1 + el.siblings().filter((e) => e.tag === el.tag && (back ? e.index > el.index : e.index < el.index)).length;
      if (name === "only-of-type") return { test: (el) => place(el, false) === 1 && place(el, true) === 1, weight: B };
      return { test: (el) => nth(at, place(el, /last/.test(name))), weight: B };
    }
    case "empty":
      uses.inside = true;
      return { test: (el) => el.empty, weight: B };
    case "dir":
      return { test: String(n.nodes[0]).trim() === "ltr" ? ALWAYS : NEVER, weight: B };
    case "lang":
    case "host":
    case "host-context":
      return { test: NEVER, weight: B };
    case "global": // :global(...) de los módulos, si se queda en la hoja
      return { test: ((list) => (el) => list.some((s) => matches(s, el)))(inner()), weight: B };
  }
  for (const a of READS[name] ?? []) uses.attributes.add(a);
  if (name in STATES) return { test: STATES[name], weight: B };
  // :hover, :focus, :visited...: aquí no hay ratón ni teclado. Las de un prefijo de otro navegador invalidan el selector.
  return /^-(moz|ms)-/.test(name) ? null : { test: NEVER, weight: B };
}

const STEP = { ">": (el) => el.parent, " ": (el) => el.parent, "+": (el) => el.previous(), "~": (el) => el.previous() };

function matches({ parts }, el, i = parts.length - 1) {
  const { tests, comb } = parts[i];
  for (const t of tests) if (!t(el)) return false;
  if (i === 0) return true;
  const step = STEP[comb];
  if (!step) return false;
  for (let e = step(el); e; e = step(e)) {
    if (matches({ parts }, e, i - 1)) return true;
    if (comb === ">" || comb === "+") return false;
  }
  return false;
}

/** `:has()`: si alguien dentro (o detrás, con + y ~) de `el` cumple el selector relativo. */
function hasRelative(sel, el) {
  const [first] = sel.parts;
  const comb = first.comb ?? " ";
  const start = comb === "+" || comb === "~" ? el.siblings().filter((e) => e.index > el.index) : el.children();
  const near = (e) => (comb === ">" ? e.parent === el : comb === "+" ? e.index === el.index + 1 && e.parent === el.parent : comb === "~" ? e.parent === el.parent : true);
  const walk = (list) => list.some((e) => relative(sel, e, near) || walk(e.children()));
  return walk(start);
}
function relative({ parts }, el, near, i = parts.length - 1) {
  if (!parts[i].tests.every((t) => t(el))) return false;
  if (i === 0) return near(el);
  const { comb } = parts[i];
  for (let e = STEP[comb]?.(el); e; e = STEP[comb](e)) {
    if (relative({ parts }, e, near, i - 1)) return true;
    if (comb === ">" || comb === "+") return false;
  }
  return false;
}

// ---------- Hojas ----------

const IGNORED = new Set(["charset", "namespace", "starting-style", "page", "view-transition", "counter-style", "position-try", "font-feature-values", "font-palette-values", "tailwind", "theme", "source", "plugin", "config", "utility", "variant", "custom-variant", "reference"]);

const camel = (p) => p.replace(/-([a-z])/g, (_, c) => c.toUpperCase());

/**
 * Un conjunto de hojas ya listo para buscar en él. `sheets`: textos en orden; `env`: { width, height }.
 * `fontFaces` son sus @font-face, `imports` las hojas de fuera que piden y `properties` las de @property.
 */
export class StyleSheets {
  constructor(sheets, env, warn = () => {}) {
    Object.assign(this, { env, warn, fontFaces: [], imports: [], properties: new Map(), buckets: new Map(), any: [] });
    this.uses = { attributes: new Set(), first: false, last: false, index: false, previous: false, inside: false };
    this.rules = [];
    this.layers = { children: new Map() };
    for (const css of sheets) {
      let root;
      try {
        root = postcss.parse(css);
      } catch (e) {
        warn(`a stylesheet is ignored, it has a syntax error: ${e.reason ?? e.message}${e.line ? ` (line ${e.line})` : ""}`);
        continue;
      }
      this.#read(root, { layer: this.layers, parents: null });
    }
    this.#rank();
  }

  #layer(from, name) {
    let at = from;
    for (const part of name.split(".")) {
      if (!at.children.has(part)) at.children.set(part, { children: new Map() });
      at = at.children.get(part);
    }
    return at;
  }

  #read(container, ctx) {
    let block = null;
    for (const n of container.nodes ?? []) {
      if (n.type === "decl") {
        if (!ctx.parents) continue;
        if (!block) this.rules.push((block = { selectors: ctx.parents, layer: ctx.layer, decls: [] }));
        const custom = n.prop.startsWith("--");
        // postcss deja fuera los comentarios de `value`; en las propiedades propias el espacio cuenta como valor vacío.
        block.decls.push([custom ? n.prop : camel(n.prop.toLowerCase()), n.value.trim(), Boolean(n.important)]);
      } else if (n.type === "rule") {
        block = null;
        let selectors;
        try {
          selectors = compileList(selectorParser().astSync(n.selector), ctx.parents, this.uses, this.warn);
        } catch {
          this.warn(`the selector "${n.selector}" is not valid: its rule is ignored`);
          continue;
        }
        if (selectors.length) this.#read(n, { ...ctx, parents: selectors });
      } else if (n.type === "atrule") {
        block = null;
        this.#at(n, ctx);
      }
    }
  }

  #at(n, ctx) {
    const name = n.name.toLowerCase();
    if (name === "media") return matchMedia(n.params, this.env) && this.#read(n, ctx);
    if (name === "supports") return supports(n.params) && this.#read(n, ctx);
    if (name === "layer") {
      if (!n.nodes) return split(n.params, ",").forEach((l) => this.#layer(ctx.layer, l));
      return this.#read(n, { ...ctx, layer: this.#layer(ctx.layer, n.params.trim() || Symbol("layer").toString() + this.rules.length) });
    }
    const own = () => Object.fromEntries(n.nodes.filter((d) => d.type === "decl").map((d) => [d.prop.toLowerCase(), d.value]));
    if (name === "property") {
      const d = own();
      return this.properties.set(n.params.trim(), { inherits: d.inherits !== "false", initial: d["initial-value"] });
    }
    if (name === "font-face") return this.fontFaces.push(own());
    if (name === "import") {
      const [, url, rest] = n.params.match(/^(?:url\()?\s*["']?(.*?)["']?\s*\)?(?:\s+(.*))?$/s) ?? [];
      if (url && matchMedia((rest ?? "").replace(/\b(layer|supports)(\([^)]*\))?/g, ""), this.env)) this.imports.push(url);
      return;
    }
    if (/^(-\w+-)?keyframes$/.test(name) || IGNORED.has(name)) return;
    if (name === "container" || name === "scope") return this.warn(`@${name} is not supported yet: its rules are ignored`);
    this.warn(`@${n.name} is not supported: it is ignored`);
  }

  /** Orden en que mandan las reglas: capa, especificidad y sitio en la hoja (con !important, las capas al revés). */
  #rank() {
    let next = 0;
    const place = (l) => {
      for (const c of l.children.values()) place(c);
      l.order = next++;
    };
    place(this.layers); // lo que no va en ninguna capa manda sobre todas
    const entries = this.rules.flatMap((r, order) => r.selectors.map((sel) => ({ sel, order, layer: r.layer.order, decls: r.decls.filter((d) => !d[2]), urgent: r.decls.filter((d) => d[2]) })));
    const sort = (sign) => (a, b) => sign * (a.layer - b.layer) || a.sel.weight - b.sel.weight || a.order - b.order;
    entries.sort(sort(-1)).forEach((e, i) => (e.urgentRank = i));
    entries.sort(sort(1)).forEach((e, i) => (e.rank = i));
    for (const e of entries) {
      if (!e.sel.keys) this.any.push(e);
      else for (const k of new Set(e.sel.keys)) (this.buckets.get(k) ?? this.buckets.set(k, []).get(k)).push(e);
    }
  }

  /**
   * Declaraciones para un elemento y sus ::before, ::after y ::marker, de la que menos a la que más manda:
   * { normal: [[propiedad, valor]], urgent } de cada uno, o null si no le toca ninguna.
   */
  match(el) {
    const found = new Set();
    const look = (list) => {
      for (const e of list ?? []) if (!found.has(e) && matches(e.sel, el)) found.add(e);
    };
    look(this.any);
    look(this.buckets.get(el.tag));
    if (el.id != null) look(this.buckets.get(`#${el.id}`));
    for (const c of el.classes) look(this.buckets.get(`.${c}`));
    const out = {};
    const take = (to, which, name) => {
      const mine = [...found].filter((e) => e.sel.pseudo === which);
      if (!mine.length) return;
      to[name] = {
        normal: mine.sort((a, b) => a.rank - b.rank).flatMap((e) => e.decls),
        urgent: mine.sort((a, b) => a.urgentRank - b.urgentRank).flatMap((e) => e.urgent),
      };
    };
    for (const which of [null, "before", "after", "marker"]) take(out, which, which ?? "own");
    if (el.node && isForm(el.node)) {
      const parts = new Set([...found].map((e) => e.sel.pseudo).filter((p) => p && (PART.test(p) || (p === "marker" && el.tag === "summary"))));
      if (parts.size) for (const p of parts) take((out.parts ??= {}), p, p);
    }
    for (const e of found) if (/^first-(letter|line)$/.test(e.sel.pseudo)) this.warn(`::${e.sel.pseudo} is not supported yet`);
    return out;
  }
}
