// Lo de canvas.mjs en una página: los lienzos son los del navegador, con su 2D, su WebGL y su WebGPU, y lo pintado va a la GPU del
// reproductor sin leer sus píxeles. No hace falta ningún paquete aparte.
import { Media } from "../../browser/player/media.mjs";
import { findPicture } from "../../browser/player/pictures.mjs";
import { withFonts } from "./canvas-fonts.mjs";
import { onDraw, wipe } from "./drawing-buffer.mjs";
import { drawElement, elementTextures } from "./element-image.mjs";
import { currentAuthor, fetch as ownFetch, toFile, track, warn } from "./env.mjs";

/** Los píxeles de un lienzo en el que no se ha pintado nada. */
export const BLANK = { data: new Uint8Array(4), width: 1, height: 1 };

/** Lo pintado con WebGPU en un lienzo de verdad dura lo que la tarea que lo pinta. Aquí va a una textura suya, que sigue ahí al copiarla. */
class GpuContext {
  constructor(canvas) {
    Object.assign(this, { canvas, config: null, texture: null, out: null });
  }
  configure(config) {
    this.unconfigure();
    this.config = config;
  }
  getConfiguration() {
    return this.config;
  }
  unconfigure() {
    this.texture?.destroy();
    Object.assign(this, { texture: null, out: null });
  }
  getCurrentTexture() {
    const { width: w, height: h } = this.canvas;
    if (!this.config) throw new DOMException("the canvas context is not configured", "InvalidStateError");
    if (this.texture?.width !== w || this.texture.height !== h) {
      this.unconfigure();
      const { device, usage = GPUTextureUsage.RENDER_ATTACHMENT, format, viewFormats = [] } = this.config;
      this.texture = device.createTexture({ size: [w, h], format, viewFormats, usage: usage | GPUTextureUsage.COPY_SRC | GPUTextureUsage.RENDER_ATTACHMENT });
    }
    return this.texture;
  }
  /** Copia de lo pintado, o null si no hay nada. */
  read() {
    if (!this.texture) return null;
    const { width, height } = this.texture;
    const { device, format, alphaMode, colorSpace } = this.config;
    if (!this.out) {
      this.out = new globalThis.OffscreenCanvas(width, height).getContext("webgpu");
      this.out.configure({ device, format, alphaMode, colorSpace, usage: GPUTextureUsage.COPY_DST | GPUTextureUsage.RENDER_ATTACHMENT });
    }
    const encoder = device.createCommandEncoder();
    encoder.copyTextureToTexture({ texture: this.texture }, { texture: this.out.getCurrentTexture() }, [width, height]);
    device.queue.submit([encoder.finish()]);
    const source = this.out.canvas.transferToImageBitmap();
    return { source, width, height, release: () => source.close() };
  }
}

const contexts = new WeakMap(); // lienzo -> su contexto, si es de los de aquí

/** Contextos de WebGL cuyo contenido ya ha salido en un fotograma. */
const shown = new WeakSet();
/** getContext() de un lienzo del proyecto: con sus fuentes en los textos, y sin borrar lo pintado con WebGL antes de copiarlo. */
function contextOf(el, native, kind, options) {
  if (contexts.get(el) instanceof GpuContext) return kind === "webgpu" ? contexts.get(el) : null;
  if (kind === "webgpu") {
    contexts.set(el, new GpuContext(el));
    return contexts.get(el);
  }
  const ctx = native.call(el, kind, /^(experimental-)?webgl/.test(kind) ? { ...options, preserveDrawingBuffer: true } : options);
  if (ctx) contexts.set(el, ctx);
  if (ctx?.texImage2D) {
    if (!options?.preserveDrawingBuffer) onDraw(ctx, () => shown.has(ctx) && wipe(ctx) && shown.delete(ctx));
    return elementTextures(ctx, resampled);
  }
  if (kind !== "2d" || !ctx || Object.hasOwn(ctx, "drawImage")) return ctx;
  const { drawImage } = ctx;
  ctx.drawImage = function (image, ...rest) {
    const painted = contexts.get(image) instanceof GpuContext ? contexts.get(image).read() : null;
    drawImage.call(this, painted?.source ?? image?.picture ?? image, ...rest); // picture: la de un <video> (elements.mjs)
    painted?.release();
  };
  const { drawElementImage } = ctx; // la de Chrome, para lo que no sea de aquí
  ctx.drawElementImage = (image, ...args) => (image?.elementImage || image instanceof HTMLCanvasElement ? drawElement(ctx, image, args) : drawElementImage.call(ctx, image, ...args));
  return withFonts(ctx, null, el);
}
/** Lo que ha pintado el reproductor de un HTML, para los shaders del proyecto (html-canvas.mjs). */
export const elementImage = ({ source }) => Object.assign(source, { close() {} });
export const canvasReady = () => null;
export const glReady = () => true;
function resampled(image, crop, width, height) {
  const canvas = createCanvas(width, height);
  canvas.getContext("2d").drawImage(image, ...crop, 0, 0, width, height);
  return canvas;
}
/** Un <canvas>. */
export function createCanvas(width = 300, height = 150) {
  const el = Object.assign(document.createElement("canvas"), { width, height, author: currentAuthor() });
  const native = el.getContext;
  el.getContext = (kind, options) => contextOf(el, native, kind, options);
  return el;
}
/** Lo que hay pintado en un <canvas>, como lo quiere bitmap() en una página: { source, width, height }. */
export function readCanvas(el) {
  const ctx = contexts.get(el);
  if (ctx instanceof GpuContext) return ctx.read() ?? BLANK;
  if (ctx?.texImage2D) shown.add(ctx);
  return ctx && el.width && el.height ? { source: el, width: el.width, height: el.height } : BLANK;
}

/** Una <img> del proyecto: el fotograma la espera, y de otro sitio se pide con CORS, que sin él no se puede pintar en un vídeo. */
function createImage(width, height) {
  const img = new globalThis.Image(width, height);
  const native = Object.getOwnPropertyDescriptor(HTMLImageElement.prototype, "src");
  Object.defineProperty(img, "src", {
    configurable: true,
    get: () => native.get.call(img),
    set(src) {
      const url = /^(data|blob):/i.test(src) ? String(src) : toFile(src);
      if (/^https?:/i.test(url)) img.crossOrigin ??= "anonymous";
      native.set.call(img, url);
      track(img.decode()).catch(() => img.naturalWidth || warn(`an image was not loaded: ${String(src).slice(0, 200)} (another site must allow it with CORS)`));
    },
  });
  return img;
}

// Lo que el código de un proyecto tiene en lugar de las globales de la página (globals.browser.mjs).
export class Image {
  constructor(width, height) {
    return createImage(width, height);
  }
  static [Symbol.hasInstance] = (v) => v instanceof HTMLImageElement;
}
export class OffscreenCanvas {
  constructor(width, height) {
    const el = new globalThis.OffscreenCanvas(width, height);
    const native = el.getContext;
    el.getContext = (kind, options) => contextOf(el, native, kind, options);
    return el;
  }
  static [Symbol.hasInstance] = (v) => v instanceof globalThis.OffscreenCanvas;
}
export function createElement(tag, options) {
  const name = String(tag).toLowerCase();
  return name === "canvas" ? createCanvas() : name === "img" ? createImage() : globalThis.document.createElement(tag, options);
}
export const createElementNS = (ns, tag, options) => (/xhtml$/.test(ns ?? "") ? createElement(tag, options) : globalThis.document.createElementNS(ns, tag, options));

/** Lo mismo de cualquier imagen. */
export function pixelsOfImage(source) {
  if (!source) return null;
  if (source.pixels) return source.pixels;
  if (source.picture) return pixelsOfImage(source.picture);
  if (source.getContext) return readCanvas(source);
  return ArrayBuffer.isView(source.data) ? { data: source.data, width: source.width, height: source.height } : { source, width: source.naturalWidth ?? source.width, height: source.naturalHeight ?? source.height };
}

export async function readSource(src) {
  const res = await ownFetch(String(src));
  if (!res.ok) throw new Error(`could not load ${String(src).slice(0, 200)} (${res.status} ${res.statusText})`);
  return new Uint8Array(await res.arrayBuffer());
}

/** Una imagen ya cargada. */
export async function loadImage(src) {
  const drawn = findPicture(src);
  if (drawn) return painted(await drawn());
  const img = new globalThis.Image();
  Object.assign(img, { crossOrigin: "anonymous", src: toFile(src) });
  await img.decode().catch(() => {
    throw new Error(`could not load the image ${String(src).slice(0, 200)} (another site must allow it with CORS)`);
  });
  return img;
}

/** Una imagen suelta en un <canvas>, y se cierra. */
function painted(picture) {
  const canvas = createCanvas(picture.displayWidth ?? picture.width, picture.displayHeight ?? picture.height);
  canvas.getContext("2d").drawImage(picture, 0, 0);
  picture.close();
  return canvas;
}

const videos = new Media((src) => src, (message) => warn(message));
const recent = new Map(); // de lo que se pide a su canvas
const RECENT = 8;
/** El fotograma de un vídeo en el segundo `time`, en un <canvas>. Lo demás, como en frames.mjs. */
export function videoFrame(src, time, { transparent = true }) {
  const key = [src, time, transparent].join("|");
  if (recent.has(key)) return recent.get(key);
  const frame = track((async () => {
    const t = Math.max(0, time);
    videos.tidy(2000);
    const picture = await videos.assign([{ src: toFile(src), t, opaque: !transparent }])[0].picture(t);
    if (!picture) throw new Error(`could not read a frame of ${src} at ${time.toFixed(2)} s`);
    return painted(picture);
  })());
  recent.set(key, frame);
  if (recent.size > RECENT) recent.delete(recent.keys().next().value);
  return frame;
}

// ---------- Efectos ----------

let gpu = null;
const openGpu = () => (gpu ??= navigator.gpu?.requestAdapter().then((a) => a?.requestDevice()) ?? Promise.resolve(null));

const implementationsOf = (definition) => definition.implementations ?? { [definition.backend]: definition };

/** Una cadena de efectos (ver chain.mjs). Aquí también valen los de WebGL, y van todos en la misma tarea: nada espera a la GPU. */
export class Chain {
  constructor() {
    Object.assign(this, { stages: [], turn: Promise.resolve() });
  }

  run(job) {
    const who = currentAuthor();
    const done = this.turn.then(() => this.apply(job, who));
    this.turn = done.catch(() => {});
    return done;
  }

  async apply({ source, effects, width, height, outputWidth = width, outputHeight = height, fit = "fill" }, who) {
    let image = canvasFrom(await source);
    const device = effects.some((e) => implementationsOf(e.definition).webgpu) ? await openGpu().catch(() => null) : null;
    if (image.width !== width || image.height !== height) image = resized(image, width, height, fit);
    let n = 0;
    for (const { definition, params } of effects) {
      const own = implementationsOf(definition);
      const backend = own.webgpu && device ? "webgpu" : ["2d", "webgl2"].find((k) => own[k]);
      if (!backend) {
        warn(`the effect ${definition.label ?? definition.type} is not drawn: this browser has no ${Object.keys(own).join(" or ")}`, who);
        continue;
      }
      const { target, state } = this.stage(n++, own[backend], width, height);
      own[backend].apply({ source: image, target, state, params, width, height, outputWidth, outputHeight, contentRect: { x: 0, y: 0, width, height }, gpuDevice: device, flipSourceY: true });
      image = target;
    }
    if (!n) return pixelsOfImage(image);
    // Lo pintado con WebGPU dura lo que esta tarea: se copia ya.
    const copy = await createImageBitmap(image);
    return { source: copy, width, height, release: () => copy.close() };
  }

  stage(n, implementation, width, height) {
    const last = this.stages[n];
    if (last?.implementation === implementation && last.target.width === width && last.target.height === height) return last;
    this.close(last);
    const target = Object.assign(document.createElement("canvas"), { width, height });
    return (this.stages[n] = { implementation, target, state: implementation.setup(target) });
  }
  close(stage) {
    stage?.implementation.cleanup?.(stage.state);
  }
  dispose() {
    this.turn = this.turn.then(() => {
      for (const stage of this.stages.splice(0)) this.close(stage);
    });
  }
}

/** Algo que se puede pintar con drawImage(). */
export function canvasFrom(image) {
  if (!image.pixels && !image.data) return image;
  const { data, source, width, height, premultiplied } = image.pixels ?? image;
  if (source) return source;
  const canvas = createCanvas(width, height);
  const flat = new Uint8ClampedArray(data);
  for (let i = 0; premultiplied && i < flat.length; i += 4) {
    const a = flat[i + 3];
    if (a && a !== 255) for (let c = i; c < i + 3; c++) flat[c] = (flat[c] * 255) / a;
  }
  canvas.getContext("2d").putImageData(new ImageData(flat, width, height), 0, 0);
  return canvas;
}

/** La imagen en un lienzo de otro tamaño, colocada como `object-fit`. */
function resized(image, width, height, fit) {
  const [w, h] = [image.width, image.height];
  const [sx, sy] = [width / w, height / h];
  const k = fit === "cover" ? Math.max(sx, sy) : Math.min(sx, sy);
  const [dw, dh] = fit === "fill" ? [width, height] : [w * k, h * k];
  const canvas = createCanvas(width, height);
  canvas.getContext("2d").drawImage(image, (width - dw) / 2, (height - dh) / 2, dw, dh);
  return canvas;
}

// ---------- Three.js ----------

/** Los colores y los shaders son los de un navegador: el renderer es el que pide el proyecto o, si no dice nada, el de WebGL. */
class ThreeStage {
  constructor(kit, { name, webgpu }) {
    Object.assign(this, { kit, name, webgpu, author: undefined });
  }
  async open({ width, height }) {
    return (this.canvas = createCanvas(width, height));
  }
  resized() {}

  async renderer(gl) {
    const defaults = { canvas: this.canvas, antialias: true, alpha: true, powerPreference: "high-performance" };
    if (typeof gl === "function") this.gl = await gl(defaults);
    else if (gl?.render) this.gl = gl;
    else if (this.webgpu) this.gl = new this.kit.WEBGPU.WebGPURenderer({ ...defaults, ...gl, canvas: this.canvas });
    else this.gl = new this.kit.THREE.WebGLRenderer({ ...defaults, ...gl, canvas: this.canvas });
    if (this.gl.isWebGPURenderer) await this.gl.init();
    return this.gl;
  }

  begin(gl, scene, time) {
    const frame = gl._nodes?.nodeFrame ?? gl.nodes?.nodeFrame;
    if (!frame) return;
    const before = frame.time;
    frame.update();
    Object.assign(frame, { time, deltaTime: Math.max(0, time - before) }); // los de `time` y `deltaTime` de TSL
  }
  read() {
    return readCanvas(this.gl.domElement ?? this.canvas);
  }
  dispose() {}
}

export const threeStage = (...args) => new ThreeStage(...args);
/** Los cargadores de Three.js leen con el fetch() y las <img> del proyecto, que ya hacen esperar al fotograma. */
export const patchLoaders = () => {};
export const videoImage = (canvas) => canvas;

// ---------- Rive ----------

/** No hay nada que cargar antes de pintar. */
export const openCanvas = async () => true;

/** Arranca el runtime de Rive (`init`); `wasm`: su nombre entre los medios. */
export async function startRive(init, wasm) {
  const file = toFile(wasm);
  return init({ locateFile: () => file });
}
