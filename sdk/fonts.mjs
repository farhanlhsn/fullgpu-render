// Las fuentes que trae un proyecto (composition({ fonts }), @font-face, @remotion/fonts, @remotion/google-fonts): cuáles hacen
// falta para los textos que salen. Dónde está cada una lo sabe FontFiles: en Node, font-files.mjs; en un navegador, platform.browser.mjs.
import { FontFiles, vouch } from "#platform";

const TIMEOUT = 20_000; // de cada descarga

const unquote = (s) => String(s).trim().replace(/^(["'])(.*)\1$/s, "$2");
const families = (list) => String(list ?? "").split(",").map(unquote).filter(Boolean);

/** 700, "bold", "100 900" o [100, 900] -> un peso, o los dos extremos de una fuente variable. */
function weights(v, family) {
  const parts = (Array.isArray(v) ? v : String(v ?? 400).trim().split(/\s+/)).map((w) => ({ normal: 400, bold: 700 })[w] ?? Number(w));
  if (!parts.length || parts.length > 2 || !parts.every((w) => w >= 1 && w <= 1000)) throw new Error(`fonts: the weight of "${family}" must be a number from 1 to 1000, "normal", "bold" or a range like "100 900" (got ${JSON.stringify(v)})`);
  const [a, b = a] = parts.map(Math.round);
  return a === b ? a : [Math.min(a, b), Math.max(a, b)];
}

/** Cuánto se aleja un peso del pedido: el orden de CSS, el mismo que sigue el motor (Weights::far en fonts.rs). */
function far(weight, wanted) {
  const [lo, hi = lo] = [weight].flat();
  if (wanted >= lo && wanted <= hi) return 0;
  const above = lo > wanted;
  const rank = wanted > 500 ? (above ? 1 : 2) : !above ? 2 : wanted >= 400 && lo <= 500 ? 1 : 3;
  return rank * 10000 + (above ? lo - wanted : wanted - hi);
}

/** "U+0-7F, U+4??" -> [[0, 127], [1024, 1279]]; null si vale para todo. */
function ranges(css) {
  if (!css) return null;
  const list = css.split(",").flatMap((part) => {
    const [, a, b = a] = part.trim().match(/^u\+([\da-f?]+)(?:-([\da-f]+))?$/i) ?? [];
    return a ? [[parseInt(a.replaceAll("?", "0"), 16), parseInt(b.replaceAll("?", "f"), 16)]] : [];
  });
  return list.length ? list : null;
}

/** "90%" o 0.9 -> 0.9; undefined con "normal". */
function percent(v, name, family) {
  if (v == null || v === "normal") return undefined;
  const n = typeof v === "number" ? v : /^\s*[\d.]+%\s*$/.test(v) ? parseFloat(v) / 100 : NaN;
  if (!(n >= 0 && n < 100)) throw new Error(`fonts: ${name} of "${family}" must be a percentage like "90%" (got ${JSON.stringify(v)})`);
  return n;
}
const OVERRIDES = ["ascentOverride", "descentOverride", "lineGapOverride", "sizeAdjust"];

/** Las alternativas del `src` de un @font-face o de un FontFace que se pueden leer: direcciones y { local: nombre }. */
export function fontSources(src) {
  const one = `\\(\\s*(?:"([^"]*)"|'([^']*)'|([^)]*?))\\s*\\)`;
  return [...String(src ?? "").matchAll(new RegExp(`\\b(url|local)${one}(?:\\s*format\\(\\s*["']?([\\w-]+)["']?[^)]*\\))?`, "g"))]
    .map(([, kind, a, b, c, format]) => ({ kind, value: a ?? b ?? c, format }))
    .filter(({ kind, value, format }) => kind === "local" || (format ? /^(woff2?|truetype|opentype|collection)(-variations)?$/i.test(format) : !/\.(eot|svg)([?#]|$)/i.test(value)))
    .map(({ kind, value }) => (kind === "local" ? { local: value } : value));
}

/** Los trozos de un TextSpec o de un SVG con lo que decide su fuente: [{ font, weight, italic, text }]. */
function runs(spec) {
  if (spec.svg != null) return svgRuns(spec.svg);
  if (spec.text == null) return [];
  const base = { font: spec.font, weight: spec.weight ?? 600, italic: !!spec.italic };
  const dots = spec.ellipsis || spec.maxLines ? "\u2026" : ""; // los pone el motor si no cabe
  if (!spec.spans) return [{ ...base, text: spec.text + dots }];
  return [{ ...base, text: dots }, ...spec.spans.map((s) => ({ font: s.font ?? base.font, weight: s.weight ?? base.weight, italic: s.italic ?? base.italic, text: s.text }))];
}

const known = new Map(); // los de cada SVG, que se repite en muchos fotogramas
function svgRuns(svg) {
  if (!/<text\b/.test(svg)) return [];
  if (!known.has(svg)) {
    if (known.size > 500) known.clear();
    const plain = svg.replace(/&(quot|apos|#39|#34);/g, "'"); // antes: su ; no cierra la declaración
    const values = (name) => [...plain.matchAll(new RegExp(`${name}\\s*(?:=\\s*"([^"]*)"|=\\s*'([^']*)'|:\\s*([^;"}]+))`, "g"))].map((m) => m[1] ?? m[2] ?? m[3]);
    const heavy = [400, ...values("font-weight").map((w) => ({ normal: 400, bold: 700, bolder: 700, lighter: 300 })[w.trim()] ?? Number(w)).filter((w) => w > 0)];
    const slants = [false, ...(values("font-style").some((s) => /italic|oblique/.test(s)) ? [true] : [])];
    const text = svg.replace(/<style[\s\S]*?<\/style>|<[^>]*>/g, " ");
    known.set(svg, [...new Set(values("font-family"))].flatMap((font) => [...new Set(heavy)].flatMap((weight) => slants.map((italic) => ({ font, weight, italic, text })))));
  }
  return known.get(svg);
}

// Lo que sale con otra fuente sin que haya que avisar: genéricas, las del sistema y las que tienen sustituta documentada.
const COMMON = /^(serif|sans-serif|monospace|cursive|fantasy|math|emoji|system-ui|ui-.*|-apple-system|blinkmacsystemfont|segoe ui|arial|helvetica|times( new roman)?|courier( new)?|inherit|initial|unset)$/i;

export class FontBook {
  #faces = [];
  #live = [];
  #seen = 0;
  #picks = new Map();
  #told = new Set();
  #copy = null;
  #drawn = new Map();
  #keyed = null;
  #files;

  /** `signal` deja a medias las descargas; con `off` no hace falta ninguna fuente (solo se quiere el sonido). */
  constructor({ mediaRoot, cache, warn = () => {}, timeout = TIMEOUT, signal, off = false } = {}) {
    this.#files = new FontFiles({ mediaRoot, cache, timeout, signal });
    Object.assign(this, { mediaRoot: this.#files.mediaRoot, cache: this.#files.cache, timeout, signal, off });
    this.warn = (m, component) => {
      if (this.#told.has(m)) return;
      this.#told.add(m);
      warn(m, component);
    };
  }

  /** Sigue una lista de caras que puede crecer, como la de los loadFont() del proyecto. */
  follow(list) {
    this.#live = list;
    return this;
  }

  /**
   * { family, src, weight, style, unicodeRange, ascentOverride, descentOverride, lineGapOverride, sizeAdjust }; `src` es una ruta,
   * una URL, los datos, { local: "Nombre Completo" } (una instalada) o una lista de alternativas.
   */
  add({ family, src, weight, style, unicodeRange, stretch, featureSettings, variationSettings, ...more } = {}) {
    if (!family) throw new Error("fonts: every font needs a family and a src");
    if (!src || (Array.isArray(src) && !src.length)) throw new Error(`fonts: "${family}" needs src (a woff2, woff, ttf or otf file, or its URL)`);
    const face = { family: unquote(family), src: [src].flat(), weight: weights(weight, family), italic: /^(italic|oblique)/.test(style ?? ""), unicodeRange: unicodeRange && !/^u\+0+-10ffff$/i.test(unicodeRange.trim()) ? unicodeRange : undefined };
    for (const k of OVERRIDES) face[k] = percent(more[k], k, family);
    if (face.sizeAdjust === 0) throw new Error(`fonts: sizeAdjust of "${family}" must be greater than 0%`);
    const plain = (v) => v == null || /^(normal|auto|100%|(\d|[1-9]\d)(\.\d+)?% 1\d\d(\.\d+)?%)$/.test(String(v).trim());
    for (const [name, v] of [["font-stretch", stretch], ["font-feature-settings", featureSettings], ["font-variation-settings", variationSettings]]) {
      if (!plain(v)) this.warn(`${name}: ${v} of the font "${face.family}" is not supported: it is ignored`);
    }
    const written = (f) => (f.src.some((s) => typeof s !== "string" && !s.local) ? NaN : JSON.stringify([f.src, OVERRIDES.map((k) => f[k])]));
    const same = (f) => ["weight", "italic", "unicodeRange"].every((k) => String(f[k]) === String(face[k])) && f.family.toLowerCase() === face.family.toLowerCase();
    const old = this.#faces.findIndex(same);
    if (old >= 0 && written(this.#faces[old]) === written(face)) return this;
    if (old >= 0) this.#faces.splice(old, 1); // con la misma descripción manda la última
    this.#faces.push({ ...face, ranges: ranges(face.unicodeRange) });
    this.#picks.clear();
    this.#copy = null;
    return this;
  }

  /** Las caras tal como las quiere add(), para otro FontBook; null si no hay. Sin cambios es la misma lista. */
  faces() {
    if (this.off || !this.#size) return null;
    return (this.#copy ??= this.#faces.map(({ family, src, weight, italic, unicodeRange, ...f }) => ({ family, src, weight, style: italic ? "italic" : "normal", unicodeRange, ...Object.fromEntries(OVERRIDES.map((k) => [k, f[k]])) })));
  }

  /** Como need(), para un <canvas>: con la ruta absoluta de cada archivo y solo las que tienen uno. Avisa de lo que allí no se puede. */
  async files(specs) {
    const found = await this.need(specs);
    const asked = new Set(specs.flatMap(runs).map((r) => families(r.font)[0]?.toLowerCase())); // las demás son por si falta
    for (const f of found) {
      if (!asked.has(f.family.toLowerCase())) continue;
      const ignored = OVERRIDES.filter((k) => f[k] != null).map((k) => k.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`));
      if (f.local) this.warn(`the font "${f.family}" is local("${f.local}"), which does not work in a <canvas>: its texts there are drawn with another font. Load its file instead`);
      else if (ignored.length) this.warn(`the font "${f.family}" has ${ignored.join(", ")}, which a <canvas> ignores: its texts there have the size and the metrics of the file`);
    }
    return found.filter((f) => f.file && this.#files.has(f)).map((f) => ({ ...f, file: this.#files.path(f.file) }));
  }

  /** Un @font-face, con sus descriptores en minúsculas. `base`: la dirección de su hoja, si es de la web. */
  addFontFace(rule, base = null) {
    const src = fontSources(rule.src).map((s) => (base && !s.local ? new URL(s, base).href : s));
    if (base) vouch(base, src.filter((s) => !s.local));
    if (!rule["font-family"] || !src.length) return;
    const [weight, style, unicodeRange, stretch, featureSettings, variationSettings] = ["font-weight", "font-style", "unicode-range", "font-stretch", "font-feature-settings", "font-variation-settings"].map((k) => rule[k]);
    const [ascentOverride, descentOverride, lineGapOverride, sizeAdjust] = ["ascent-override", "descent-override", "line-gap-override", "size-adjust"].map((k) => rule[k]);
    try {
      this.add({ family: rule["font-family"], src, weight, style, unicodeRange, stretch, featureSettings, variationSettings, ascentOverride, descentOverride, lineGapOverride, sizeAdjust });
    } catch (e) {
      this.warn(`@font-face ignored: ${e.message.replace(/^fonts: /, "")}`);
    }
  }

  /** El texto de una hoja de estilos de la web, de la caché si ya se ha pedido; null (y un aviso) si no se puede tener. */
  async stylesheet(url) {
    if (this.off) return null;
    const href = url.replace(/^\/\//, "https://");
    if (!/^https?:/i.test(href)) return this.warn(`the stylesheet ${url} is ignored: it is not part of the project`), null;
    try {
      return await this.#files.sheet(href);
    } catch (e) {
      return this.warn(`the stylesheet ${href} could not be downloaded: ${e.message}. Its fonts are not used`), null;
    }
  }

  get #size() {
    for (; this.#seen < this.#live.length; this.#seen++) this.add(this.#live[this.#seen]);
    return this.#faces.length;
  }

  /** Lo que identifica a las fuentes declaradas hasta ahora; "" si no hay ninguna. `stamp(archivo)` cambia cuando cambia el archivo. */
  key(stamp) {
    const faces = this.faces();
    if (!faces) return "";
    if (this.#keyed?.faces !== faces) this.#keyed = { faces, key: this.#files.key(faces, stamp) };
    return this.#keyed.key;
  }

  /** Las caras de una familia que tocan para un peso y una inclinación (varias, si se reparten los caracteres). */
  #pick(family, weight, italic) {
    const key = `${family.toLowerCase()}|${weight}|${italic}`;
    if (!this.#picks.has(key)) {
      const own = this.#faces.filter((f) => f.family.toLowerCase() === family.toLowerCase());
      const slanted = own.some((f) => f.italic === italic) ? italic : !italic;
      const fit = own.filter((f) => f.italic === slanted);
      const best = Math.min(...fit.map((f) => far(f.weight, weight)));
      this.#picks.set(key, fit.filter((f) => far(f.weight, weight) === best));
    }
    return this.#picks.get(key);
  }

  /** Las caras que hacen falta para unos textos y SVG. */
  #wanted(specs) {
    if (this.off || !this.#size) return [];
    const wanted = new Set();
    for (const run of specs.flatMap(runs)) {
      const points = [32, ...[...run.text].map((c) => c.codePointAt(0))]; // el espacio da las medidas de la línea
      for (const family of families(run.font)) {
        const picks = this.#pick(family, run.weight, run.italic);
        for (const f of picks) if (!f.ranges || points.some((p) => f.ranges.some(([a, b]) => p >= a && p <= b))) wanted.add(f);
        // Una que vale para todo puede no tener letras de otras escrituras: entonces cuenta también la siguiente.
        if (picks.some((f) => !f.ranges && !f.lost) && points.every((p) => p < 0x250)) break;
      }
    }
    return [...wanted];
  }

  /** Fuentes del motor ({ family, file o local, weight, style, unicodeRange... }) que hacen falta para unos textos y SVG. */
  async need(specs) {
    for (;;) {
      const faces = this.#wanted(specs);
      const found = await Promise.all(faces.map((f) => (f.entry ??= this.#locate(f))));
      const gone = faces.filter((f, i) => !found[i] && !f.lost);
      if (!gone.length) return found.filter(Boolean);
      for (const f of gone) f.lost = true; // en su lugar hace falta la siguiente de la lista
    }
  }

  /** Quien las carga dice cuáles de need() no ha podido: desde ahora cuenta la siguiente de la lista. Da false si ya lo sabía. */
  lose(fonts) {
    const gone = this.#faces.filter((f) => !f.lost && f.found && fonts.includes(f.found));
    for (const f of gone) f.lost = true;
    return gone.length > 0;
  }

  /** Lo mismo sin esperar, donde no hay nada que buscar antes (un navegador). */
  needNow(specs) {
    return this.#wanted(specs).map((f) => f.found ?? this.#found(f, this.#files.source(f)));
  }

  async #locate(face) {
    // Solo el motor sabe si una está instalada.
    const installed = async (name) => (await this.measure?.([{ locals: [name] }]))?.[0].locals?.[0] ?? false;
    return this.#found(face, await this.#files.source(face, { installed, warn: this.warn }));
  }

  /** `from`: de dónde sale: { file }, { local } o, en un navegador, { src }, el de un @font-face. */
  #found(face, from) {
    if (!from) return null;
    const { family, weight, italic, unicodeRange } = face;
    const sizes = Object.fromEntries(OVERRIDES.filter((k) => face[k] != null).map((k) => [k, face[k]]));
    return (face.found ??= { family, ...from, weight, ...(italic && { style: "italic" }), ...(unicodeRange && { unicodeRange }), ...sizes });
  }

  /** `measure` del SDK con las fuentes del proyecto: el motor recibe cada una antes del primer texto que la usa. */
  wrap(measure) {
    this.measure = measure;
    const sent = new Set();
    return async (specs) => {
      for (;;) {
        const fresh = (await this.need(specs)).filter((f) => !sent.has(f) && this.#files.has(f));
        if (!fresh.length) return measure(specs);
        fresh.forEach((f) => sent.add(f));
        const [told, ...sizes] = await measure([{ fonts: fresh, root: this.mediaRoot }, ...specs]);
        if (!this.lose(told?.lost ?? [])) return sizes;
      }
    };
  }

  /** Apunta un texto que ha pintado el propio proyecto en un <canvas> de `component`, para report(). */
  note(spec, component) {
    if (!this.#drawn.has(spec.font)) this.#drawn.set(spec.font, { spec, component });
  }

  /** Avisa de las familias que piden unos textos y que nadie tiene. `measure` pregunta al motor, que es quien ve las instaladas. */
  async report(specs, measure) {
    if (this.off) return;
    const drawn = [...this.#drawn.values()].map((d) => d.spec);
    await this.need([...specs, ...drawn]);
    // De una que solo es local() y no está instalada no se ha avisado todavía.
    const own = (n) => this.#faces.some((f) => f.family.toLowerCase() === n.toLowerCase() && (f.found || f.src.some((s) => !s.local)));
    const lists = (from) => [...new Set(from.flatMap(runs).map((r) => r.font ?? ""))].filter((l) => families(l).length && !COMMON.test(families(l)[0]) && !families(l).some(own));
    const [texts, canvases] = [lists(specs), lists(drawn)];
    if (!(texts.length || canvases.length) || !measure) return;
    const [{ families: used } = {}] = await measure([{ families: [...texts, ...canvases] }]);
    const absent = (l) => `font "${families(l)[0]}" is not installed and the project does not load it`;
    texts.forEach((l, i) => used?.[i] && this.warn(`${absent(l)}: its texts are drawn with ${used[i]}`));
    canvases.forEach((l, i) => used?.[texts.length + i] && this.warn(`${absent(l)}: its texts in a <canvas> are drawn with another font`, this.#drawn.get(l)?.component));
  }
}
