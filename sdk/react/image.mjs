// Lienzos e imágenes de JS sin navegador, sobre @napi-rs/canvas (Skia): los <canvas> del proyecto, `new Image()`,
// OffscreenCanvas, createImageBitmap()... Solo se carga si algo lo usa.
import { execFile } from "node:child_process";
import { withFonts } from "./canvas-fonts.mjs";
import { drawElement } from "./element-image.mjs";
import { currentAuthor, fetch, outputScale, track, warn } from "./env.mjs";
import { GL_KIND, GlCanvas, glMissing, hasGl, openGl, provideClasses } from "./gl.mjs";
import { GpuCanvas, isOpaque, webgpuOnDemand } from "./gpu.mjs";
import { findPackage, loadPackage } from "./optional.mjs";

/** Los píxeles de un lienzo en el que no se ha pintado nada. */
export const BLANK = { data: new Uint8Array(4), width: 1, height: 1 };

let napi = null;
let loading = null;

/** Lo que falte de globalThis, sin tocar lo que ya está. Da la función que lo quita. */
export function provide(globals) {
  const added = Object.entries(globals).filter(([name]) => globalThis[name] === undefined);
  for (const [name, value] of added) Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
  return () => added.forEach(([name, value]) => globalThis[name] === value && delete globalThis[name]);
}

/** Prepara los lienzos y las globales del navegador que se usan con ellos. `user`: quién los necesita, para el error si falta el paquete. */
export function openCanvas(user) {
  loading ??= loadPackage("@napi-rs/canvas", user).then((m) => {
    napi = m.default?.createCanvas ? m.default : m;
    provide({ Image: imageClass(), OffscreenCanvas, createImageBitmap, document: documentStub(), window: globalThis });
    if (!("devicePixelRatio" in globalThis)) Object.defineProperty(globalThis, "devicePixelRatio", { get: outputScale, configurable: true });
    webgpuOnDemand();
    provideClasses();
    provide(Object.fromEntries(["ImageData", "Path2D", "DOMMatrix", "DOMPoint", "DOMRect"].map((k) => [k, napi[k]])));
    return napi;
  });
  loading.catch(() => (loading = null));
  return loading;
}

/** Contenido de una imagen: un archivo de los medios, una URL, una data: URL... */
export async function readSource(src) {
  const res = await fetch(String(src));
  if (!res.ok) throw new Error(`could not load ${String(src).slice(0, 200)} (${res.status} ${res.statusText})`);
  return Buffer.from(await res.arrayBuffer());
}

/** Una <img>: carga sola al darle `src`, y el fotograma la espera. Se puede pintar en un lienzo. */
function imageClass() {
  const native = Object.getOwnPropertyDescriptor(napi.Image.prototype, "src");
  return class Image extends napi.Image {
    #src = "";
    #events = new Map();
    #on = {};
    get src() {
      return this.#src;
    }
    set src(v) {
      this.#src = String(v);
      this.loaded = track(
        readSource(v).then((bytes) => {
          if (this.#src === String(v)) native.set.call(this, bytes);
          return super.decode?.();
        }),
      );
      this.loaded.then(
        () => this.#fire("load"),
        (error) => {
          if (!this.#on.error && !this.#events.get("error")?.size) warn(`an image was not loaded: ${error.message}`);
          this.#fire("error", error);
        },
      );
    }
    // Se leen como null para que no los llame también la clase nativa al darle los bytes.
    set onload(fn) {
      this.#on.load = fn;
    }
    get onload() {
      return null;
    }
    set onerror(fn) {
      this.#on.error = fn;
    }
    get onerror() {
      return null;
    }
    decode() {
      return this.loaded ?? Promise.resolve();
    }
    addEventListener(type, fn) {
      if (!this.#events.has(type)) this.#events.set(type, new Set());
      this.#events.get(type).add(fn);
    }
    removeEventListener(type, fn) {
      this.#events.get(type)?.delete(fn);
    }
    #fire(type, error) {
      const event = { type, target: this, currentTarget: this, error, message: error?.message };
      for (const fn of [this.#on[type], ...(this.#events.get(type) ?? [])]) fn?.call(this, event);
    }
  };
}

/** Un contexto 2D con las fuentes del proyecto. Su drawImage() no puede leer un lienzo de WebGPU: se para antes de llegar a la clase nativa, que lo convertiría en uno de los suyos. */
function guarded(ctx, el) {
  if (!ctx || Object.hasOwn(ctx, "drawImage")) return ctx;
  const { drawImage, createPattern } = ctx;
  ctx.drawImage = function (image, ...rest) {
    if ((image?.gpu ?? image) instanceof GpuCanvas) throw Object.assign(new TypeError("drawImage() cannot draw a canvas painted with WebGPU here"), { gpuImage: true });
    return drawImage.call(this, paintedOf(image?.picture ?? image), ...rest); // picture: la de un <video> (elements.mjs)
  };
  ctx.createPattern = function (image, repeat) {
    return createPattern.call(this, paintedOf(image?.picture ?? image), repeat);
  };
  ctx.drawElementImage = (image, ...args) => drawElement(ctx, image, args);
  return withFonts(ctx, napi, el);
}

/** Lo pintado con WebGL, en un lienzo 2D; lo demás, como viene. */
function paintedOf(image) {
  if (!(image?.gpu instanceof GlCanvas)) return image;
  const { data, width, height, premultiplied, release } = image.gpu.read();
  const copy = napi.createCanvas(width, height);
  copy.getContext("2d").putImageData(new napi.ImageData(new Uint8ClampedArray((premultiplied ? straight(data) : data).buffer), width, height), 0, 0);
  release?.();
  return copy;
}
/** Lo que saca de un lienzo su contenido: con WebGL, no está en el nativo. */
const EXPORTS = ["toDataURL", "toDataURLAsync", "toBlob", "convertToBlob", "toBuffer", "encode", "encodeSync", "data"];

const elements = new WeakSet();
/** Un <canvas>: el lienzo 2D nativo con lo que le falta para pasar por un elemento. `any`: sin el paquete, uno que solo vale para WebGL. */
export function createCanvas(width = 300, height = 150, any = false) {
  if (!napi && !any) throw new Error("the 2D canvas is not loaded");
  const el = napi ? napi.createCanvas(width, height) : { width, height, getContext: () => void warn(`getContext("2d") needs the npm package "@napi-rs/canvas": npm install @napi-rs/canvas`) ?? null };
  const native = el.getContext;
  let flat = false; // ya tiene un contexto 2D
  elements.add(el);
  return Object.assign(el, {
    author: currentAuthor(), // a quién se le apuntan sus avisos, que pueden salir cuando ya no corre su componente
    style: {},
    dataset: {},
    nodeName: "CANVAS",
    tagName: "CANVAS",
    ownerDocument: globalThis.document,
    getContext(kind, options) {
      if (el.gpu) return el.gpu.getContext(kind);
      if (kind === "webgpu") return (el.gpu = new GpuCanvas(el.width, el.height, el)).getContext(kind);
      if (GL_KIND.test(kind)) {
        const gpu = flat ? null : openGl(el, kind, options);
        if (!gpu) return null;
        for (const name of EXPORTS) el[name] = (...args) => paintedOf(el)[name](...args);
        return (el.gpu = gpu).getContext(kind);
      }
      if (kind !== "2d") {
        warn(`getContext("${kind}") is not supported: only "2d", "webgl", "webgl2" and "webgpu"`, el.author);
        return null;
      }
      flat = true;
      return guarded(native.call(el, kind, options), el);
    },
    getBoundingClientRect: () => ({ x: 0, y: 0, left: 0, top: 0, right: el.width, bottom: el.height, width: el.width, height: el.height }),
    setAttribute: (k, v) => void ((k === "width" || k === "height") && (el[k] = Number(v))),
    getAttribute: (k) => (k === "width" || k === "height" ? String(el[k]) : null),
    addEventListener() {},
    removeEventListener() {},
    transferToImageBitmap() {
      const copy = bitmapOf(el);
      if (el.gpu instanceof GlCanvas) el.gpu.empty();
      return copy;
    },
  });
}
class OffscreenCanvas {
  constructor(width, height) {
    return createCanvas(width, height);
  }
  static [Symbol.hasInstance](v) {
    return elements.has(v);
  }
}

/** Unos píxeles que hacen de OffscreenCanvas ajeno: una textura los toma como están, y para pintarlos en un lienzo 2D se copian una vez. */
export function elementImage(pixels) {
  const { width, height } = pixels;
  let picture = null;
  const el = { width, height, pixels, close() {}, getContext: () => null };
  Object.defineProperty(el, "picture", { get: () => (picture ??= canvasFrom(pixels)) });
  elements.add(el);
  return el;
}
/** Si hay WebGL. */
export const glReady = () => hasGl() && !glMissing();
/** Por qué no se puede pintar en un lienzo, o null si se puede: con 2D o, al menos, con WebGL. */
export const canvasReady = () => (napi || findPackage("@napi-rs/canvas") || glReady() ? null : `needs the npm package "@napi-rs/canvas": npm install @napi-rs/canvas`);

/** Copia de una imagen o de un lienzo que se puede pintar y que no cambia si cambia el original. */
export function bitmapOf(source, x = 0, y = 0, width = source.width, height = source.height, options = {}) {
  const [w, h] = [options.resizeWidth ?? Math.abs(width), options.resizeHeight ?? Math.abs(height)];
  const copy = createCanvas(w, h);
  const ctx = copy.getContext("2d");
  if (options.imageOrientation === "flipY") ctx.setTransform(1, 0, 0, -1, 0, h);
  if (source.data && !source.getContext) {
    const own = createCanvas(source.width, source.height);
    own.getContext("2d").putImageData(new napi.ImageData(new Uint8ClampedArray(source.data), source.width, source.height), 0, 0);
    source = own;
  }
  ctx.drawImage(source, x, y, width, height, 0, 0, w, h);
  copy.close = () => {};
  copy.bitmap = () => (options.premultiplyAlpha === "none" ? straight(copy.data()) : copy.data()); // para una textura de WebGL
  return copy;
}
/** Unos píxeles (los de una imagen o un vídeo, o lo leído de la GPU) en un lienzo 2D. */
export function canvasFrom({ data, width, height, stride = width * 4, premultiplied, release }) {
  let flat = new Uint8ClampedArray(data.buffer, data.byteOffset, Math.min(data.byteLength, width * height * 4));
  if (stride !== width * 4 || (premultiplied && !isOpaque(flat))) {
    flat = new Uint8ClampedArray(width * height * 4);
    for (let y = 0; y < height; y++) flat.set(data.subarray(y * stride, y * stride + width * 4), y * width * 4);
    if (premultiplied) straight(flat);
  }
  const canvas = Object.assign(createCanvas(width, height), { close() {} });
  canvas.getContext("2d").putImageData(new napi.ImageData(flat, width, height), 0, 0);
  release?.();
  return canvas;
}
/** Deshace, en el sitio, la multiplicación del color de cada píxel por su alfa. */
export function straight(px) {
  for (let i = 0; i < px.length; i += 4) {
    const a = px[i + 3];
    if (a && a !== 255) for (let c = i; c < i + 3; c++) px[c] = Math.min(255, Math.round((px[c] * 255) / a));
  }
  return px;
}
async function createImageBitmap(source, ...rest) {
  await openCanvas("createImageBitmap()");
  if (source instanceof Blob) {
    const image = new napi.Image();
    image.src = Buffer.from(await source.arrayBuffer());
    await image.decode();
    source = image;
  }
  const crop = typeof rest[0] === "number" ? rest.splice(0, 4) : [undefined, undefined, undefined, undefined];
  return bitmapOf(source, ...crop, rest[0]);
}

/** Lo que las bibliotecas de lienzos buscan en `document`; el resto de etiquetas son objetos que no hacen nada. */
export function documentStub(canvas = createCanvas) {
  const inert = (tag) => ({ nodeName: tag.toUpperCase(), tagName: tag.toUpperCase(), style: {}, children: [], appendChild: (c) => c, removeChild: (c) => c, remove() {}, setAttribute() {}, getAttribute: () => null, addEventListener() {}, removeEventListener() {} });
  const createElement = (tag) => {
    const name = String(tag).toLowerCase();
    return name === "canvas" ? canvas() : name === "img" ? new globalThis.Image() : inert(name);
  };
  return { createElement, createElementNS: (_ns, tag) => createElement(tag), createTextNode: () => inert("#text"), body: inert("body"), head: inert("head"), documentElement: inert("html"), fonts: { ready: Promise.resolve(), load: async () => [], add() {}, check: () => true }, addEventListener() {}, removeEventListener() {}, querySelector: () => null, querySelectorAll: () => [], getElementById: () => null };
}

/** Píxeles RGBA de una imagen, un lienzo o un ImageData: { data, width, height, premultiplied }; null si no se sabe leer. */
export function pixelsOfImage(source) {
  if (!source) return null;
  if (source.pixels) return source.pixels;
  if (source.picture) return pixelsOfImage(source.picture);
  if (source.gpu instanceof GlCanvas) return source.gpu.read();
  const { width, height } = source;
  if (napi && source instanceof napi.Image) {
    const canvas = napi.createCanvas(source.naturalWidth || width, source.naturalHeight || height);
    canvas.getContext("2d").drawImage(source, 0, 0);
    return { data: canvas.data(), width: canvas.width, height: canvas.height, premultiplied: true };
  }
  if (typeof source.getContext === "function" && typeof source.data === "function") return { data: source.data(), width, height, premultiplied: true };
  if (ArrayBuffer.isView(source.data)) return { data: new Uint8Array(source.data.buffer, source.data.byteOffset, source.data.byteLength), width, height, premultiplied: source.premultiplied };
  return null;
}

/** Un ffmpeg que lee `input` por stdin; lo que saca por stdout. */
export const ffmpeg = (args, input) =>
  new Promise((resolve, reject) => {
    const child = execFile("ffmpeg", args, { encoding: "buffer", maxBuffer: 1 << 30 }, (e, out, err) => (e ? reject(new Error(String(err).trim() || e.message)) : resolve(out)));
    child.stdin.on("error", () => {}); // ffmpeg puede cerrar antes de leerlo todo
    child.stdin.end(input);
  });

/** Imagen ya cargada para una textura: con @napi-rs/canvas si está; si no, con ffmpeg. */
export async function loadImage(src) {
  const bytes = await readSource(src);
  await openCanvas("textures").catch(() => {});
  if (napi) {
    const image = new napi.Image();
    image.src = bytes;
    await image.decode();
    return image;
  }
  // Un PNG lleva dentro su tamaño: se pide a ffmpeg como TGA sin comprimir, que lo tiene en la cabecera.
  const tga = await ffmpeg(["-v", "error", "-i", "-", "-frames:v", "1", "-pix_fmt", "bgra", "-rle", "0", "-c:v", "targa", "-f", "image2pipe", "-"], bytes);
  const [width, height, topDown] = [tga.readUInt16LE(12), tga.readUInt16LE(14), (tga[17] & 0x20) !== 0];
  const start = 18 + tga[0];
  const data = new Uint8Array(width * height * 4);
  for (let y = 0; y < height; y++) {
    const row = start + (topDown ? y : height - 1 - y) * width * 4;
    for (let x = 0; x < width * 4; x += 4) {
      const [from, to] = [row + x, y * width * 4 + x];
      [data[to], data[to + 1], data[to + 2], data[to + 3]] = [tga[from + 2], tga[from + 1], tga[from], tga[from + 3]];
    }
  }
  return { width, height, pixels: { data, width, height } };
}
