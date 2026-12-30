// Texturas de textos, imágenes y SVG, hechas cuando un fotograma las pide y soltadas las que llevan más tiempo sin usarse
// (como native/src/rasters.rs). Todo se identifica por su contenido: los ids del layout cambian de un fotograma a otro, porque
// el reproductor compila cada uno por separado.
import { parseCube } from "./cube.mjs";
import { findPicture } from "./pictures.mjs";

/** Bytes de GPU para texturas. Un fotograma que necesita más los tiene igualmente. */
const BUDGET = 256 << 20;
/** Bytes de un solo raster (MAX_RASTER en sharp.rs). */
const MAX_RASTER = 64 << 20;
/** Hasta esta ampliación el raster normal se ve igual de nítido que uno a medida. */
const SOFT_FROM = 1.25;

/** Ampliación con la que se rasteriza un texto que se dibuja a `scale`: 1, 2, 4, 8... (sharp::step). */
export const textStep = (scale) => (scale <= SOFT_FROM ? 1 : 2 ** Math.ceil(Math.log2(Math.ceil(Math.min(scale, 1024)))));

/** Escalón de ampliación de un SVG: cada uno es 2^(1/4) veces el anterior (svg::step). */
export const svgStep = (scale) => Math.max(-20, Math.min(40, Math.ceil(Math.log2(Math.max(scale, 1e-6)) * 4 - 0.01))) + 0;

/** Lo que usa una lista de dibujo: { texts: [[id, escala]], images: [id], svgs: [[id, escala]], luts: [id] }. */
export function needs(draws, out = { texts: [], images: [], svgs: [], luts: [] }) {
  for (const d of draws) {
    if (d.kind === "text") out.texts.push([d.id, d.scale ?? 1]);
    else if (d.kind === "image") out.images.push(d.id);
    else if (d.kind === "svg") out.svgs.push([d.id, d.scale ?? 1]);
    else if (d.kind === "paint") {
      if (d.image != null) out.images.push(d.image);
      if (d.svg) out.svgs.push([d.svg.id, d.svg.scale ?? 1]);
      if (d.text) needs([d.text], out);
    }
    for (const f of [...(d.filters ?? []), ...(d.backdrop?.filters ?? [])]) if (f.kind === "grade" && f.image != null) out.luts.push(f.image);
    for (const inside of [d.draws, d.before, d.after, d.matte?.draws]) if (inside) needs(inside, out);
  }
  return out;
}

export class Textures {
  /**
   * `renderer`: gpu.mjs; `text`: un TextEngine; `resolve(src)`: URL de un medio; `onError(error)`: algo no se ha podido cargar (se
   * sigue sin ello).
   */
  constructor({ renderer, text, document, resolve, onError = () => {}, budget = BUDGET }) {
    Object.assign(this, { renderer, text, document, resolve, onError, budget, entries: new Map(), bytes: 0, tick: 0, files: new Map() });
  }

  /**
   * Prepara lo que usa un fotograma y devuelve { text(id, escala), image(id), svg(id, escala), lut(id) } para record(). `unit` es la escala
   * de salida: lo que se dibuja a esa escala es lo que en el motor iría a tamaño natural. `own`: el PageFonts de la composición.
   */
  async prepare({ scene, images = [], svgs = [], fonts = [], frames: [{ draws }] }, unit = 1, own = null) {
    const used = needs(draws);
    const by = (list) => new Map(list.map((s) => [s.id, s]));
    if (fonts.length && used.texts.length) await own?.load(fonts);
    const [texts, pictures, drawings] = [by(own ? scene.texts.map((s) => own.own(s)) : scene.texts), by(images), by(svgs)];
    this.tick++;
    const jobs = new Map();
    const want = (name, key, make) => {
      if (jobs.has(name)) return;
      let entry = this.entries.get(key);
      if (!entry) {
        entry = { bytes: 0, value: null };
        this.entries.set(key, entry);
        entry.job = make().then((value) => {
          Object.assign(entry, { value, bytes: value?.bytes ?? 0 });
          this.bytes += entry.bytes;
        }, (e) => this.onError(e));
      }
      entry.last = this.tick;
      jobs.set(name, entry);
    };
    if (used.texts.length) await this.text.ready(used.texts.map(([id]) => texts.get(id)));
    for (const [id, scale] of used.texts) {
      const { id: _, ...spec } = texts.get(id);
      const k = unit * textStep(scale / unit);
      want(`text/${id}/${k}`, `text/${k}/${JSON.stringify(spec)}`, async () => this.rasterText(spec, k));
    }
    for (const id of used.images) if (!pictures.get(id).bitmap) want(`image/${id}`, `image/${pictures.get(id).file}`, () => this.loadImage(pictures.get(id).file));
    for (const id of used.luts) want(`lut/${id}`, `lut/${pictures.get(id).file}`, () => this.loadLut(pictures.get(id).file));
    for (const [id, scale] of used.svgs) {
      const { id: _, ...spec } = drawings.get(id);
      const step = svgStep(scale);
      const key = spec.svg != null && fonts.length ? (own?.svgKey(spec.svg, fonts) ?? "") : "";
      want(`svg/${id}/${step}`, `svg/${step}/${JSON.stringify(spec)}${key}`, async () => this.rasterSvg(spec, 2 ** (step / 4), key && (await own.svgSheet(spec.svg, fonts))));
    }
    await Promise.all([...jobs.values()].map((e) => e.job));
    return {
      text: (id, scale) => jobs.get(`text/${id}/${unit * textStep(scale / unit)}`)?.value,
      image: (id) => pictures.get(id).bitmap ?? jobs.get(`image/${id}`)?.value, // lo que pinta el proyecto ya está en la GPU (bitmaps.mjs)
      lut: (id) => jobs.get(`lut/${id}`)?.value,
      svg: (id, scale) => jobs.get(`svg/${id}/${svgStep(scale)}`)?.value,
    };
  }

  /** Suelta lo que sobra del presupuesto, empezando por lo que hace más que no se usa. `keep`: fotogramas ya preparados. */
  trim(keep = 0) {
    if (this.bytes <= this.budget) return;
    const old = [...this.entries].filter(([, e]) => e.last < this.tick - keep && e.value).sort((a, b) => a[1].last - b[1].last);
    for (const [key, entry] of old) {
      if (this.bytes <= this.budget) break;
      this.drop(key, entry);
    }
  }

  drop(key, entry) {
    entry.value?.texture.destroy();
    this.bytes -= entry.bytes;
    this.entries.delete(key);
  }

  /** Olvida los textos: han llegado fuentes nuevas. */
  clearTexts() {
    for (const [key, entry] of [...this.entries]) if (key.startsWith("text/")) this.drop(key, entry);
  }

  destroy() {
    for (const [key, entry] of [...this.entries]) this.drop(key, entry);
  }

  rasterText(spec, k) {
    const { maxSide } = this.renderer;
    // Más grande no cabría en una textura razonable (sharp::enlarge).
    const { size } = this.text.raster(spec, 0.01, maxSide);
    const most = Math.sqrt(MAX_RASTER / (size[0] * size[1] * 4));
    const { canvas, w, h, bleed, k: got } = this.text.raster(spec, k > 1 ? Math.max(1, Math.min(k, most)) : k, maxSide);
    return { ...this.renderer.upload(canvas, w, h), size, bleed, raster: [w, h], k: got };
  }

  async fetch(src, what) {
    const url = this.resolve(src);
    const res = await fetch(url).catch((e) => {
      throw new Error(`could not load ${what} ${src}: ${e.message} (another site must allow it with CORS)`);
    });
    if (!res.ok) throw new Error(`could not load ${what} ${src}: HTTP ${res.status}`);
    return res;
  }

  async loadImage(src) {
    const picture = await findPicture(src)?.();
    const source = picture ?? (await (await this.fetch(src, "the image")).blob());
    const bitmap = await createImageBitmap(source, { premultiplyAlpha: "premultiply" }).catch(() => {
      throw new Error(`could not decode the image ${src}`);
    });
    picture?.close();
    const { maxSide } = this.renderer;
    if (Math.max(bitmap.width, bitmap.height) > maxSide) throw new Error(`the image ${src} is larger than ${maxSide} px`);
    const out = this.renderer.upload(bitmap, bitmap.width, bitmap.height, { reduced: true });
    bitmap.close();
    return out;
  }

  /** La tabla de un .cube. */
  async loadLut(src) {
    const text = await (await this.fetch(src, "the LUT")).text();
    try {
      return this.renderer.table(parseCube(text));
    } catch (e) {
      throw new Error(`could not read the LUT ${src}: ${e.message}`);
    }
  }

  /** Dibuja un SVG `k` veces ampliado, con las fuentes de `sheet`. `rect`: dónde cae la textura en su caja, sin ampliar. */
  async rasterSvg(spec, k, sheet = "") {
    const markup = spec.svg ?? (await this.svgFile(spec.file));
    const [root, box] = await this.svgDocument(markup, spec);
    if (sheet) root.prepend(Object.assign(root.ownerDocument.createElementNS("http://www.w3.org/2000/svg", "style"), { textContent: sheet }));
    const side = this.renderer.maxSide - 2;
    k = Math.min(k, side / box[2], side / box[3], Math.sqrt(MAX_RASTER / (box[2] * box[3] * 4)));
    const [w, h] = [Math.ceil(box[2] * k), Math.ceil(box[3] * k)];
    root.setAttribute("viewBox", [box[0], box[1], w / k, h / k].join(" "));
    root.setAttribute("width", w);
    root.setAttribute("height", h);
    const img = new Image();
    img.src = URL.createObjectURL(new Blob([new XMLSerializer().serializeToString(root)], { type: "image/svg+xml" }));
    try {
      await img.decode();
    } catch {
      throw new Error(`could not draw the SVG ${spec.file ?? markup.slice(0, 80)}`);
    } finally {
      URL.revokeObjectURL(img.src);
    }
    const canvas = this.document.createElement("canvas");
    Object.assign(canvas, { width: w, height: h });
    canvas.getContext("2d").drawImage(img, 0, 0, w, h);
    return { ...this.renderer.upload(canvas), rect: [box[0], box[1], w / k, h / k] };
  }

  svgFile(src) {
    if (!this.files.has(src)) this.files.set(src, this.fetch(src, "the SVG").then((r) => r.text()));
    return this.files.get(src);
  }

  /** Un <svg> de fuera con el pedido dentro, a su tamaño, y la caja [x, y, w, h] que hay que pintar. */
  async svgDocument(markup, { width, height, overflow, svg }) {
    const doc = new DOMParser().parseFromString(namespaced(markup), "image/svg+xml");
    const inner = doc.documentElement;
    if (inner.localName !== "svg" || doc.querySelector("parsererror")) throw new Error(`invalid SVG: ${doc.querySelector("parsererror")?.textContent.trim().slice(0, 200) ?? `the root is <${inner.localName}>`}`);
    fitSvg(inner, width, height);
    // transform-box: fill-box llega como atributo porque resvg no lo conoce; el navegador sí.
    for (const el of inner.querySelectorAll("[data-box-origin]")) el.style.cssText += `; transform-box: fill-box; transform-origin: ${el.getAttribute("data-box-origin")}`;
    // Un SVG usado de imagen no carga nada de fuera: lo que el motor lee de la carpeta de medios va dentro.
    if (svg != null) await Promise.all([...inner.querySelectorAll("image")].map((el) => this.inline(el)));
    let box = [0, 0, width, height];
    if (overflow) {
      inner.style.overflow = "visible";
      box = this.inkBox(inner, width, height);
    }
    const root = doc.createElementNS("http://www.w3.org/2000/svg", "svg");
    root.append(inner);
    return [root, box];
  }

  async inline(el) {
    const href = el.getAttribute("href") ?? el.getAttributeNS("http://www.w3.org/1999/xlink", "href");
    if (!href || /^data:/i.test(href)) return;
    try {
      const blob = await (await this.fetch(href, "the image")).blob();
      el.setAttribute("href", await new Promise((ok) => Object.assign(new FileReader(), { onload: (e) => ok(e.target.result) }).readAsDataURL(blob)));
    } catch (e) {
      this.onError(e);
    }
  }

  /** Caja que ocupa un SVG con lo que se le sale, medida en la página. */
  inkBox(svg, width, height) {
    const holder = this.document.createElement("div");
    holder.style.cssText = "all: initial; position: fixed; left: 0; top: 0; visibility: hidden; pointer-events: none";
    const copy = this.document.importNode(svg, true);
    copy.style.display = "block";
    holder.append(copy);
    this.document.body.append(holder);
    const at = copy.getBoundingClientRect();
    const unit = at.width / width || 1;
    const all = [...copy.querySelectorAll("path, rect, circle, ellipse, line, polyline, polygon, text, image, use")].map((e) => e.getBoundingClientRect()).filter((r) => r.width || r.height);
    holder.remove();
    // Los filtros pintan más allá de la forma sin que su caja lo diga.
    const m = svg.querySelector("filter") ? 64 : 1;
    const x0 = Math.min(0, ...all.map((r) => (r.left - at.left) / unit - m));
    const y0 = Math.min(0, ...all.map((r) => (r.top - at.top) / unit - m));
    const x1 = Math.max(width, ...all.map((r) => (r.right - at.left) / unit + m));
    const y1 = Math.max(height, ...all.map((r) => (r.bottom - at.top) / unit + m));
    return [Math.floor(x0), Math.floor(y0), Math.ceil(x1) - Math.floor(x0), Math.ceil(y1) - Math.floor(y0)];
  }
}

/** Un <svg> sin espacio de nombres no es SVG para un analizador de XML. */
export const namespaced = (markup) => (/<svg[^>]*\sxmlns\s*=/.test(markup) ? markup : markup.replace(/<svg(?=[\s>/])/, '<svg xmlns="http://www.w3.org/2000/svg"'));

/** Pone a la raíz el tamaño de su caja. Sin viewBox, lo de dentro se estira desde el tamaño que tenía (svg.rs, fit). */
export function fitSvg(svg, width, height) {
  const px = (name) => (/^\s*[\d.]+(px)?\s*$/.test(svg.getAttribute(name) ?? "") ? parseFloat(svg.getAttribute(name)) : 0);
  const [w, h] = [px("width"), px("height")];
  if (!svg.hasAttribute("viewBox") && w > 0 && h > 0) {
    svg.setAttribute("viewBox", `0 0 ${w} ${h}`);
    svg.setAttribute("preserveAspectRatio", "none");
  }
  svg.setAttribute("width", width);
  svg.setAttribute("height", height);
}
