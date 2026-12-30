// Las fuentes de un proyecto en una página (los `fonts` de un layout, ver sdk/fonts.mjs): cada una es un FontFace que se carga antes de
// medir y de pintar. Llevan un nombre propio, así que no cambian las letras de la página ni las de otro reproductor, y al revés.
import { readNow } from "#platform";
import { fontSources } from "../../sdk/fonts.mjs";

const PERCENT = ["ascentOverride", "descentOverride", "lineGapOverride", "sizeAdjust"];
const unquote = (s) => s.trim().replace(/^(["'])(.*)\1$/s, "$2");
const descriptors = (f) => ({
  weight: [f.weight].flat().join(" "),
  style: f.style ?? "normal",
  ...(f.unicodeRange && { unicodeRange: f.unicodeRange }),
  ...Object.fromEntries(PERCENT.filter((k) => f[k] != null).map((k) => [k, `${f[k] * 100}%`])),
});
const kebab = (name) => name.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`);

/** Las familias que nombra un SVG con textos. */
const inSvg = (markup, fonts) => (/<text\b/.test(markup) ? fonts.filter((f) => markup.toLowerCase().includes(f.family.toLowerCase())) : []);

let ids = 0;

export class PageFonts {
  /** `text`: un TextEngine; `warn(aviso)`. */
  constructor(document, { text, warn }) {
    Object.assign(this, { document, text, warn, id: ++ids, turns: 0, faces: new Map(), names: new Map(), lists: new Map(), variants: new Map(), arriving: new Set(), files: new Map(), installed: new Map() });
    Object.assign(text, { variant: this.variant, arriving: this.arriving });
  }

  close() {
    for (const own of this.faces.values()) this.forget(own);
    this.faces.clear();
  }

  // ---------- Cargarlas ----------

  /** Carga las que falten. Una que no llega no para el vídeo: sus textos salen con la siguiente de la lista. */
  async load(fonts) {
    await Promise.all(fonts.map((f) => this.entry(f, (own) => {
      const face = new FontFace(own.name, f.src, descriptors(f));
      return face.load().then(() => this.add(own, face), () => this.lost(own, f));
    }).ready));
  }

  /** Lo mismo sin promesas, para quien no puede esperar; de una instalada (local()) no se puede. */
  loadNow(fonts) {
    for (const f of fonts) {
      const own = this.entry(f, () => null);
      if (own.done) continue;
      const url = fontSources(f.src).find((s) => !s.local);
      try {
        const face = new FontFace(own.name, readNow(url), descriptors(f));
        if (face.status !== "loaded") throw new Error("not a font");
        this.add(own, face);
      } catch {
        this.faces.delete(own.key); // por si luego llega
        this.warn(`the font "${f.family}" was not ready when a text was measured with it: that size can be wrong`);
      }
    }
  }

  entry(font, start) {
    const key = JSON.stringify(font);
    let own = this.faces.get(key);
    if (own) return own;
    const family = font.family.toLowerCase();
    const slot = JSON.stringify([family, font.weight, font.style, font.unicodeRange]);
    const old = [...this.faces.values()].find((o) => o.slot === slot);
    if (old) {
      // La misma cara con otro archivo. Con otro nombre se olvida lo medido y lo pintado con ella.
      this.faces.delete(old.key);
      this.forget(old);
      this.names.delete(family);
      this.lists.clear();
    }
    own = { key, slot, family, name: this.nameOf(family), face: null, done: false };
    this.faces.set(key, own);
    own.ready = start(own);
    return own;
  }

  nameOf(family) {
    if (!this.names.has(family)) {
      const name = `fullgpu-${this.id}-${++this.turns}-${family.replace(/[^\p{L}\p{N} _-]/gu, "")}`;
      this.names.set(family, name);
      this.lists.clear();
      for (const o of this.faces.values()) {
        if (o.family !== family) continue;
        this.forget(o, { variants: true });
        o.name = name;
        if (o.face) o.face.family = name;
      }
    }
    return this.names.get(family);
  }

  add(own, face) {
    own.done = true;
    if (this.faces.get(own.key) !== own || own.face) return; // ya no hace falta, o ya está
    face.family = own.name;
    own.face = face;
    this.document.fonts.add(face);
    this.variants.clear();
  }

  /** Quita de la página una cara y las que se han hecho de ella; con `variants`, solo estas. */
  forget(own, { variants = false } = {}) {
    if (own.face && !variants) this.document.fonts.delete(own.face);
    for (const face of own.variants?.values() ?? []) this.document.fonts.delete(face);
    own.variants = null;
    this.variants.clear();
  }

  /**
   * Una lista de familias para pintar con unas funciones de la fuente (`font-feature-settings`) en un canvas que no deja pedirlas: delante de cada
   * familia del proyecto va otra con las mismas caras y esas funciones puestas. De una instalada no se puede hacer. Las que aún se están
   * cargando están en `arriving`.
   */
  variant = (list, features) => {
    const key = `${features} ${list}`;
    if (this.variants.has(key)) return this.variants.get(key);
    let made = false;
    const out = list.split(",").flatMap((n) => {
      const faces = [...this.faces.values()].filter((o) => o.face && o.name === unquote(n));
      if (!faces.length) return [n];
      made = true;
      const name = `${unquote(n)} ${features.replace(/[^\w-]+/g, " ").trim()}`;
      for (const own of faces) {
        own.variants ??= new Map();
        if (own.variants.has(features)) continue;
        const font = JSON.parse(own.key);
        const face = new FontFace(name, font.src, { ...descriptors(font), featureSettings: features });
        own.variants.set(features, face);
        // Como en load(), a la página llega ya cargada: si no, avisa de que tiene una fuente nueva, y el reproductor vuelve a empezar.
        const job = face.load().then(() => {
          if (own.variants?.get(features) !== face) return;
          this.document.fonts.add(face);
          this.text.clear(); // lo que se haya medido sin ella
        }, () => {}).then(() => this.arriving.delete(job));
        this.arriving.add(job);
      }
      return [`"${name}"`, n];
    });
    if (!made) this.warn(`this browser cannot draw the font features ${features} of ${unquote(list.split(",")[0])}: it can only do it with the fonts of the project`);
    this.variants.set(key, made ? out.join(",") : list);
    return this.variants.get(key);
  };

  lost(own, { family, src }) {
    own.done = true;
    const web = fontSources(src).find((s) => !s.local);
    this.warn(web ? `the font "${family}" could not be loaded from ${web.slice(0, 200)}: its texts are drawn with another font` : `the font "${family}" is not installed here: its texts are drawn with another font`);
  }

  // ---------- Textos ----------

  /** Una lista de familias con los nombres que tienen aquí las del proyecto. */
  rename(list) {
    if (!list || !this.names.size) return list;
    if (!this.lists.has(list)) this.lists.set(list, list.split(",").map((n) => (this.names.has(unquote(n).toLowerCase()) ? `"${this.names.get(unquote(n).toLowerCase())}"` : n)).join(","));
    return this.lists.get(list);
  }

  /** Un TextSpec con las fuentes del proyecto. */
  own(spec) {
    if (!this.names.size) return spec;
    return { ...spec, ...(spec.font && { font: this.rename(spec.font) }), ...(spec.spans && { spans: spec.spans.map((s) => (s.font ? { ...s, font: this.rename(s.font) } : s)) }) };
  }

  /** `measure` del SDK: textos y, como al motor, { fonts } para cargarlas y { families } para saber si están. */
  measure = async (specs) => {
    await this.load(specs.flatMap((s) => s.fonts ?? []));
    const texts = await this.text.measure(specs.filter((s) => s.text != null).map((s) => this.own(s)));
    return specs.map((s) => (s.text != null ? texts.shift() : s.fonts ? { lost: this.lostOf(s.fonts) } : s.families ? { families: s.families.map((l) => (this.isHere(l) ? null : "another font")) } : {}));
  };

  /** Las que no han podido cargarse. */
  lostOf(fonts) {
    return fonts.filter((f) => {
      const own = this.faces.get(JSON.stringify(f));
      return own?.done && !own.face;
    });
  }

  /** Sin promesas y con las fuentes de `book` (un FontBook). Con `wait`, si falta alguna fuente lanza la espera, como Suspense. */
  measureNow = (specs, book, { wait = false } = {}) => {
    const missing = book ? book.needNow(specs).filter((f) => !this.faces.get(JSON.stringify(f))?.done) : [];
    if (missing.length && wait) throw this.load(missing);
    this.loadNow(missing);
    if (book?.lose(this.lostOf(book.needNow(specs)))) return this.measureNow(specs, book, { wait });
    return this.text.measureNow(specs.map((s) => this.own(s)), { wait });
  };

  /**
   * Los archivos del proyecto que usan unos textos, para los lienzos que pinta él (canvas-fonts.mjs): { family, file, name, weight,
   * style, unicodeRange }, con su URL y el nombre que tiene en esta página.
   */
  fontsNow = (specs, book) => {
    const fonts = book.needNow(specs).filter(Boolean);
    this.loadNow(fonts.filter((f) => !this.faces.get(JSON.stringify(f))?.done));
    const own = (font) => this.faces.get(JSON.stringify(font))?.name;
    return fonts.map((font) => ({ ...font, file: fontSources(font.src).find((s) => !s.local), name: own(font) })).filter((f) => f.file && f.name);
  };

  /** Si la primera familia de una lista está instalada o la tiene la página. */
  isHere(list) {
    const name = unquote(list.split(",")[0]);
    if (!this.installed.has(name)) {
      const { ctx } = this.text;
      const width = (font) => ((ctx.font = `64px ${font}`), ctx.measureText("mmmMMMwwwiii10@").width);
      const differs = (generic) => width(`${JSON.stringify(name)}, ${generic}`) !== width(generic);
      this.installed.set(name, [...this.document.fonts].some((f) => unquote(f.family).toLowerCase() === name.toLowerCase()) || differs("monospace") || differs("serif"));
    }
    return this.installed.get(name);
  }

  // ---------- SVG ----------

  /** Lo que distingue las fuentes de un SVG de las de otro igual. */
  svgKey = (markup, fonts) => inSvg(markup, fonts).map((f) => JSON.stringify(f)).join();

  /** Hoja de estilos con las fuentes que usa un SVG, dentro de ella: pintado como imagen, no ve las de la página. */
  async svgSheet(markup, fonts) {
    const rules = await Promise.all(inSvg(markup, fonts).map(async (f) => {
      const src = await Promise.all(fontSources(f.src).map(async (s) => (s.local ? `local(${JSON.stringify(s.local)})` : `url(${await this.data(s)})`)));
      const more = Object.entries(descriptors(f)).map(([k, v]) => `${k === "unicodeRange" ? "unicode-range" : /^(weight|style)$/.test(k) ? `font-${k}` : kebab(k)}: ${v}`);
      return `@font-face { font-family: ${JSON.stringify(f.family)}; src: ${src.join(", ")}; ${more.join("; ")} }`;
    }));
    return rules.join("\n");
  }

  data(url) {
    if (!this.files.has(url)) {
      this.files.set(url, fetch(url).then((r) => (r.ok ? r.blob() : Promise.reject(new Error(r.status)))).then((blob) => new Promise((ok) => Object.assign(new FileReader(), { onload: (e) => ok(e.target.result) }).readAsDataURL(blob))).catch(() => {
        this.warn(`a font of an SVG could not be loaded from ${url.slice(0, 200)}: its texts are drawn with another font`);
        return "data:,";
      }));
    }
    return this.files.get(url);
  }
}
