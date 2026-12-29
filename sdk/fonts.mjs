// Las fuentes que trae un proyecto (composition({ fonts }), @font-face, @remotion/fonts, @remotion/google-fonts): cuáles hacen
// falta para los textos que salen, y dónde está el archivo de cada una. Las de la web se descargan una vez a la caché del usuario.
import { createHash } from "node:crypto";
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, readSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const TIMEOUT = 20_000; // de cada descarga
const AGENT = "fullgpu-render";

/** Carpeta de las fuentes descargadas; no depende de la versión, como sí la del motor. */
export function fontCache({ platform = process.platform, env = process.env, home = homedir() } = {}) {
  return join(platform === "win32" ? (env.LOCALAPPDATA ?? join(home, "AppData/Local")) : (env.XDG_CACHE_HOME ?? join(home, ".cache")), "fullgpu-render", "fonts");
}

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

/** Los trozos de un TextSpec o de un SVG con lo que decide su fuente: [{ font, weight, italic, text }]. */
function runs(spec) {
  if (spec.svg != null) return svgRuns(spec.svg);
  if (spec.text == null) return [];
  const base = { font: spec.font, weight: spec.weight ?? 600, italic: !!spec.italic };
  if (!spec.spans) return [{ ...base, text: spec.text }];
  return [{ ...base, text: "" }, ...spec.spans.map((s) => ({ font: s.font ?? base.font, weight: s.weight ?? base.weight, italic: s.italic ?? base.italic, text: s.text }))];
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

const MAGIC = new Set(["wOF2", "wOFF", "OTTO", "true", "ttcf", "\0\x01\0\0"]);
const isFont = (bytes) => MAGIC.has(Buffer.from(bytes.subarray(0, 4)).toString("latin1"));
function startsLikeFont(path) {
  const head = Buffer.alloc(4);
  const fd = openSync(path, "r");
  try {
    readSync(fd, head, 0, 4, 0);
  } finally {
    closeSync(fd);
  }
  return isFont(head);
}

// Lo que sale con otra fuente sin que haya que avisar: genéricas, las del sistema y las que tienen sustituta documentada.
const COMMON = /^(serif|sans-serif|monospace|cursive|fantasy|math|emoji|system-ui|ui-.*|-apple-system|blinkmacsystemfont|segoe ui|arial|helvetica|times( new roman)?|courier( new)?|inherit|initial|unset)$/i;

export class FontBook {
  #faces = [];
  #live = [];
  #seen = 0;
  #picks = new Map();
  #told = new Set();

  /** `signal` deja a medias las descargas; con `off` no hace falta ninguna fuente (solo se quiere el sonido). */
  constructor({ mediaRoot = ".", cache = fontCache(), warn = () => {}, timeout = TIMEOUT, signal, off = false } = {}) {
    Object.assign(this, { mediaRoot: resolve(mediaRoot), cache, timeout, signal, off });
    this.warn = (m) => {
      if (this.#told.has(m)) return;
      this.#told.add(m);
      warn(m);
    };
  }

  /** Sigue una lista de caras que puede crecer, como la de los loadFont() del proyecto. */
  follow(list) {
    this.#live = list;
    return this;
  }

  /** { family, src, weight, style, unicodeRange }; `src` es una ruta, una URL, los datos o una lista de alternativas. */
  add({ family, src, weight, style, unicodeRange } = {}) {
    if (!family) throw new Error("fonts: every font needs a family and a src");
    if (!src || (Array.isArray(src) && !src.length)) throw new Error(`fonts: "${family}" needs src (a woff2, woff, ttf or otf file, or its URL)`);
    const face = { family: unquote(family), src: [src].flat(), weight: weights(weight, family), italic: /^(italic|oblique)/.test(style ?? ""), unicodeRange: unicodeRange && !/^u\+0+-10ffff$/i.test(unicodeRange.trim()) ? unicodeRange : undefined };
    const same = (f) => ["weight", "italic", "unicodeRange"].every((k) => String(f[k]) === String(face[k])) && f.family.toLowerCase() === face.family.toLowerCase();
    const old = this.#faces.findIndex(same);
    if (old >= 0 && String(this.#faces[old].src) === String(face.src) && typeof face.src[0] === "string") return this;
    if (old >= 0) this.#faces.splice(old, 1); // con la misma descripción manda la última
    this.#faces.push({ ...face, ranges: ranges(face.unicodeRange) });
    this.#picks.clear();
    return this;
  }

  /** Un @font-face, con sus descriptores en minúsculas. */
  addFontFace(rule, base = null) {
    const src = [...String(rule.src ?? "").matchAll(/url\(\s*(?:"([^"]*)"|'([^']*)'|([^)]*?))\s*\)(?:\s*format\(\s*["']?([\w-]+)["']?[^)]*\))?/g)]
      .map(([, a, b, c, format]) => ({ url: a ?? b ?? c, format }))
      .filter(({ url, format }) => (format ? /^(woff2?|truetype|opentype|collection)(-variations)?$/i.test(format) : !/\.(eot|svg)([?#]|$)/i.test(url)))
      .map(({ url }) => (base ? new URL(url, base).href : url));
    if (!rule["font-family"] || !src.length) return; // solo local(): la da el sistema, si la tiene
    try {
      this.add({ family: rule["font-family"], src, weight: rule["font-weight"], style: rule["font-style"], unicodeRange: rule["unicode-range"] });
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
      return readFileSync(await this.#download(href, ".css", () => true), "utf8");
    } catch (e) {
      return this.warn(`the stylesheet ${href} could not be downloaded: ${e.message}. Its fonts are not used`), null;
    }
  }

  get #size() {
    for (; this.#seen < this.#live.length; this.#seen++) this.add(this.#live[this.#seen]);
    return this.#faces.length;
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

  /** Fuentes del motor ({ family, file, weight, style, unicodeRange }) que hacen falta para unos textos y SVG. */
  async need(specs) {
    if (this.off || !this.#size) return [];
    const wanted = new Set();
    for (const run of specs.flatMap(runs)) {
      const points = [32, ...[...run.text].map((c) => c.codePointAt(0))]; // el espacio da las medidas de la línea
      for (const family of families(run.font)) {
        const picks = this.#pick(family, run.weight, run.italic);
        for (const f of picks) if (!f.ranges || points.some((p) => f.ranges.some(([a, b]) => p >= a && p <= b))) wanted.add(f);
        // Una que vale para todo puede no tener letras de otras escrituras: entonces cuenta también la siguiente.
        if (picks.some((f) => !f.ranges) && points.every((p) => p < 0x250)) break;
      }
    }
    return (await Promise.all([...wanted].map((f) => (f.entry ??= this.#locate(f))))).filter(Boolean);
  }

  async #locate(face) {
    const { family, weight, italic, unicodeRange } = face;
    const entry = (file) => ({ family, file, weight, ...(italic && { style: "italic" }), ...(unicodeRange && { unicodeRange }) });
    let missing = null;
    for (const src of face.src) {
      try {
        const file = await this.#file(src);
        const path = isAbsolute(file) ? file : join(this.mediaRoot, file);
        if (!existsSync(path)) missing ??= file;
        else if (startsLikeFont(path)) return entry(file);
        else this.warn(`the font "${family}" is not used: ${file} is not a font file (woff2, woff, ttf or otf)`);
      } catch (e) {
        this.warn(`the font "${family}" could not be downloaded from ${String(src).slice(0, 200)}: ${e.message}. Its texts are drawn with another font; it is only needed once, and then kept in ${this.cache}`);
      }
    }
    return missing && entry(missing); // que falte un archivo es un error, como con una imagen: lo dicen check y el motor
  }

  /** Dónde está una fuente: una ruta absoluta, o una desde la carpeta de los medios. */
  async #file(src) {
    if (typeof src !== "string") return this.#keep(ArrayBuffer.isView(src) ? new Uint8Array(src.buffer, src.byteOffset, src.byteLength) : new Uint8Array(src));
    if (/^data:/i.test(src)) return this.#keep(new Uint8Array(await (await fetch(src)).arrayBuffer()));
    if (/^(https?:)?\/\//i.test(src)) return this.#download(src.replace(/^\/\//, "https://"), ".font", isFont);
    if (/^file:/i.test(src)) return fileURLToPath(src);
    const path = src.replace(/[?#].*$/, "");
    if (isAbsolute(path) && existsSync(path)) return path;
    const local = path.replace(/^\/+/, "");
    return existsSync(join(this.mediaRoot, local)) || !local.includes("%") ? local : decodeURIComponent(local);
  }

  #keep(bytes, name = createHash("sha256").update(bytes).digest("hex").slice(0, 32), ext = ".font") {
    const path = join(this.cache, name + ext);
    if (existsSync(path)) return path;
    mkdirSync(this.cache, { recursive: true });
    // Con otro nombre hasta que está entero: puede haber varios procesos a la vez.
    const partial = `${path}.${process.pid}`;
    writeFileSync(partial, bytes);
    renameSync(partial, path);
    return path;
  }

  async #download(url, ext, valid) {
    const name = createHash("sha256").update(url).digest("hex").slice(0, 32);
    const path = join(this.cache, name + ext);
    if (existsSync(path)) return path;
    let bytes;
    try {
      const res = await fetch(url, { headers: { "user-agent": AGENT }, signal: AbortSignal.any([AbortSignal.timeout(this.timeout), ...(this.signal ? [this.signal] : [])]) });
      if (!res.ok) throw new Error(`the server answered ${res.status}`);
      bytes = new Uint8Array(await res.arrayBuffer());
    } catch (e) {
      throw e.name === "TimeoutError" ? new Error(`no answer in ${this.timeout / 1000} s`) : new Error(e.cause?.message || e.cause?.code || e.message);
    }
    if (!valid(bytes)) throw new Error("what came back is not a font");
    return this.#keep(bytes, name, ext);
  }

  /** `measure` del SDK con las fuentes del proyecto: el motor recibe cada una antes del primer texto que la usa. */
  wrap(measure) {
    const sent = new Set();
    return async (specs) => {
      const fresh = (await this.need(specs)).filter((f) => !sent.has(f) && existsSync(resolve(this.mediaRoot, f.file)));
      if (!fresh.length) return measure(specs);
      fresh.forEach((f) => sent.add(f));
      return (await measure([{ fonts: fresh, root: this.mediaRoot }, ...specs])).slice(1);
    };
  }

  /** Avisa de las familias que piden unos textos y que nadie tiene. `measure` pregunta al motor, que es quien ve las instaladas. */
  async report(specs, measure) {
    if (this.off) return;
    this.#size;
    const own = (n) => this.#faces.some((f) => f.family.toLowerCase() === n.toLowerCase());
    const lists = [...new Set(specs.flatMap(runs).map((r) => r.font ?? ""))].filter((l) => families(l).length && !COMMON.test(families(l)[0]) && !families(l).some(own));
    if (!lists.length || !measure) return;
    const [{ families: used } = {}] = await measure([{ families: lists }]);
    lists.forEach((l, i) => used?.[i] && this.warn(`font "${families(l)[0]}" is not installed and the project does not load it: its texts are drawn with ${used[i]}`));
  }
}
