// WebGL fuera del navegador: ANGLE, el mismo que lleva Chrome, con el paquete `@kmamal/gl`. Lo usan los <canvas> con
// getContext("webgl"), el WebGLRenderer de Three.js y los efectos en GLSL. Lo pintado se lee de la GPU y va al motor como un mapa de
// bits (sdk/bitmap.mjs): leer un fotograma de 1080p cuesta alrededor de 1,5 ms.
import { createRequire } from "node:module";
import { currentAuthor, warn } from "./env.mjs";
import { straight } from "./image.mjs";
import { findPackage } from "./optional.mjs";

const PACKAGE = "@kmamal/gl";
export const INSTALL = `npm install ${PACKAGE}@next`;
export const GL_KIND = /^(webgl2?|experimental-webgl)$/;

/** Contextos de lienzos sin dueño (los de `new OffscreenCanvas()`...), que nadie dice cuándo sobran. Un navegador guarda 16. Con dueño (`el.owned`: están en el árbol, o son de una escena), los suelta él. */
const LOOSE = 32;
/** Los que siguen vivos, del usado hace más tiempo al más reciente. Débiles: los de una composición que ya no usa nadie se van con ella. */
const live = new Set();
export const liveContexts = () => [...live].map((ref) => ref.deref() ?? void live.delete(ref)).filter(Boolean);

/** Si el proyecto tiene el paquete, sin cargarlo. */
export const hasGl = () => !!findPackage(PACKAGE);

let opened = null; // { file, createCanvas, backend } o { file, error }
/** El paquete y con qué API lo mueve esta máquina: se prueba una vez, con un lienzo de 1x1. */
function open() {
  const file = findPackage(PACKAGE);
  if (!file) throw new Error(`needs the npm package "${PACKAGE}": ${INSTALL}`);
  if (opened?.file !== file) opened = { file, ...start(file) };
  if (opened.error) throw new Error(opened.error);
  return opened;
}

function start(file) {
  let createCanvas;
  try {
    ({ createCanvas } = createRequire(file)(file));
  } catch (e) {
    return { error: `could not load the npm package "${PACKAGE}": ${e.message.split("\n")[0]}` };
  }
  if (!createCanvas) return { error: `needs version 10 or later of the npm package "${PACKAGE}": ${INSTALL}` };
  // En Linux, las dos que no necesitan una pantalla: EGL lee antes los píxeles y ocupa menos que Vulkan. Con "auto" valen las de X y,
  // la última, una que pinta con la CPU.
  const forced = process.env.HEADLESS_GL_BACKEND;
  const backends = forced ? [forced] : process.platform === "linux" ? ["opengles", "vulkan", "auto"] : ["auto"];
  let why = "";
  for (const onGpu of [true, false]) {
    for (const backend of onGpu ? backends : backends.slice(-1)) {
      const { gl, error } = attempt(createCanvas, 1, 1, { backend }, "webgl2", { antialias: false, depth: false, failIfMajorPerformanceCaveat: onGpu });
      if (!gl) {
        why = error;
        continue;
      }
      const info = gl.getExtension("WEBGL_debug_renderer_info");
      const renderer = String(gl.getParameter(info ? info.UNMASKED_RENDERER_WEBGL : gl.RENDERER));
      destroy(gl);
      return { createCanvas, backend, renderer, slow: !onGpu };
    }
  }
  return { error: `found no GPU or driver that supports it (${why.split("\n").filter((l) => /^- /.test(l)).map((l) => l.slice(2)).join("; ") || why})` };
}

function attempt(createCanvas, width, height, options, kind, attributes) {
  let error = "";
  try {
    const canvas = createCanvas(width, height, options);
    canvas.addEventListener("webglcontextcreationerror", (e) => (error = e.statusMessage));
    return { canvas, gl: canvas.getContext(kind, attributes), error };
  } catch (e) {
    return { gl: null, error: e.message };
  }
}
const destroy = (gl) => gl.getExtension("STACKGL_destroy_context")?.destroy();

/** Por qué aquí no hay WebGL, o null si lo hay. */
export function glMissing() {
  try {
    open();
    return null;
  } catch (e) {
    return e.message;
  }
}

let told = false;
/** El lienzo de WebGL de `el` (un <canvas> de image.mjs), o null con un aviso si no se puede. */
export function openGl(el, kind, attributes) {
  let own;
  try {
    own = open();
  } catch (e) {
    return void warn(`getContext("${kind}") ${e.message}`, el.author) ?? null;
  }
  if (own.slow && !told) {
    told = true;
    warn(`WebGL has no GPU here and draws on the CPU, which is slow (${own.renderer})`);
  }
  const { canvas, gl, error } = attempt(own.createCanvas, el.width, el.height, { backend: own.backend }, kind, attributes);
  if (gl) return new GlCanvas(el, canvas, gl);
  warn(`getContext("${kind}") could not create a WebGL context: ${error.split("\n").join(" ")}`, el.author);
  return null;
}

const DRAWS = ["clear", "drawArrays", "drawElements", "drawArraysInstanced", "drawElementsInstanced", "drawRangeElements", "clearBufferfv", "clearBufferiv", "clearBufferuiv", "clearBufferfi", "blitFramebuffer"];
const UPLOADS = ["texImage2D", "texSubImage2D", "texImage3D", "texSubImage3D"];
const DRAWING_EXTENSIONS = /^(ANGLE_instanced_arrays|WEBGL_multi_draw)$/i;

/** Lo que pinta en un <canvas> con WebGL: su contexto, `read()` da sus píxeles y `dispose()` lo suelta. */
export class GlCanvas {
  constructor(el, canvas, gl) {
    Object.assign(this, { el, canvas, gl, idle: [], stale: false, attributes: gl.getContextAttributes() });
    for (const side of ["width", "height"]) {
      Object.defineProperty(el, side, { configurable: true, enumerable: true, get: () => canvas[side], set: (v) => void ((canvas[side] = Math.max(0, Math.trunc(v)) || 0), (this.stale = false)) });
    }
    Object.defineProperty(gl, "canvas", { value: el, configurable: true });
    for (const name of UPLOADS) if (gl[name]) this.wrap(gl, name, (native, args) => native(...args.map(asSource)));
    if (!this.attributes.preserveDrawingBuffer) {
      const draw = (native, args) => (this.stale && this.fresh(), native(...args));
      for (const name of DRAWS) if (gl[name]) this.wrap(gl, name, draw);
      const seen = new Set();
      this.wrap(gl, "getExtension", (native, [name]) => {
        const ext = native(name);
        if (ext && DRAWING_EXTENSIONS.test(name) && !seen.has(ext)) for (const k in seen.add(ext) && ext) if (typeof ext[k] === "function" && /draw/i.test(k)) this.wrap(ext, k, draw);
        return ext;
      });
    }
    live.add((this.ref = new WeakRef(this)));
    this.tidy();
  }
  wrap(on, name, call) {
    const native = on[name].bind(on);
    on[name] = (...args) => call(native, args);
  }

  getContext(kind) {
    if (!GL_KIND.test(kind)) return null;
    return this.canvas.getContext(kind);
  }

  /** Lo deja sin nada pintado. */
  empty() {
    this.stale = true;
    this.fresh(true);
  }
  /** Con preserveDrawingBuffer: false, un navegador da el lienzo vacío después de enseñarlo. Aquí se vacía al ir a pintar en él otra vez: si nadie pinta, se sigue viendo lo de antes. */
  fresh(now) {
    const { gl } = this;
    const bound = gl.getParameter(gl.FRAMEBUFFER_BINDING);
    if (bound && !now) return; // pinta en una textura
    this.stale = false;
    if (bound) gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER ?? gl.FRAMEBUFFER, null);
    const scissor = gl.isEnabled(gl.SCISSOR_TEST);
    const [color, mask, depth, depthMask, stencil, front, back] = ["COLOR_CLEAR_VALUE", "COLOR_WRITEMASK", "DEPTH_CLEAR_VALUE", "DEPTH_WRITEMASK", "STENCIL_CLEAR_VALUE", "STENCIL_WRITEMASK", "STENCIL_BACK_WRITEMASK"].map((k) => gl.getParameter(gl[k]));
    const discard = gl.RASTERIZER_DISCARD && gl.isEnabled(gl.RASTERIZER_DISCARD);
    if (scissor) gl.disable(gl.SCISSOR_TEST);
    if (discard) gl.disable(gl.RASTERIZER_DISCARD);
    gl.clearColor(0, 0, 0, 0);
    gl.colorMask(true, true, true, true);
    gl.clearDepth(1);
    gl.depthMask(true);
    gl.clearStencil(0);
    gl.stencilMask(0xffffffff);
    gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT | gl.STENCIL_BUFFER_BIT);
    gl.clearColor(...color);
    gl.colorMask(...mask);
    gl.clearDepth(depth);
    gl.depthMask(depthMask);
    gl.clearStencil(stencil);
    gl.stencilMaskSeparate(gl.FRONT, front);
    gl.stencilMaskSeparate(gl.BACK, back);
    if (scissor) gl.enable(gl.SCISSOR_TEST);
    if (discard) gl.enable(gl.RASTERIZER_DISCARD);
    if (bound) gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER ?? gl.FRAMEBUFFER, bound);
  }

  /** Sus píxeles, de arriba abajo: { data, width, height, premultiplied, release }. `shown`: es lo que se ve en el fotograma, y lo siguiente se pinta en un lienzo vacío. */
  read(shown = true) {
    const { gl, attributes } = this;
    const [width, height] = [gl.drawingBufferWidth, gl.drawingBufferHeight];
    if (this.closed || !this.canvas.width || !this.canvas.height || gl.isContextLost()) return { data: new Uint8Array(4), width: 1, height: 1 };
    const size = width * height * 4;
    let data = this.idle.pop();
    if (data?.length !== size) data = new Uint8Array(size);
    this.pixels(data, width, height);
    if (shown) this.stale = !attributes.preserveDrawingBuffer;
    return { data, width, height, premultiplied: attributes.alpha && attributes.premultipliedAlpha, ...(gl.drawingBufferColorSpace === "display-p3" && { p3: true }), release: () => void (this.closed || this.idle.push(data)) };
  }

  pixels(data, width, height) {
    const { gl } = this;
    const two = !!gl.PIXEL_PACK_BUFFER;
    const target = two ? gl.READ_FRAMEBUFFER : gl.FRAMEBUFFER;
    const bound = gl.getParameter(two ? gl.READ_FRAMEBUFFER_BINDING : gl.FRAMEBUFFER_BINDING);
    const packs = [gl.PACK_ALIGNMENT, ...(two ? [gl.PACK_ROW_LENGTH, gl.PACK_SKIP_PIXELS, gl.PACK_SKIP_ROWS] : [])].map((k) => [k, gl.getParameter(k)]);
    const buffer = two ? gl.getParameter(gl.PIXEL_PACK_BUFFER_BINDING) : null;
    if (bound) gl.bindFramebuffer(target, null);
    if (buffer) gl.bindBuffer(gl.PIXEL_PACK_BUFFER, null);
    const from = two ? gl.getParameter(gl.READ_BUFFER) : 0;
    if (two && from !== gl.BACK) gl.readBuffer(gl.BACK);
    packs.forEach(([k], i) => gl.pixelStorei(k, i ? 0 : 4));
    gl.readPixels(0, 0, width, height, gl.RGBA, gl.UNSIGNED_BYTE, data);
    for (const [k, v] of packs) gl.pixelStorei(k, v);
    if (two && from !== gl.BACK) gl.readBuffer(from);
    if (buffer) gl.bindBuffer(gl.PIXEL_PACK_BUFFER, buffer);
    if (bound) gl.bindFramebuffer(target, bound);
    // La primera fila de WebGL es la de abajo.
    const row = width * 4;
    const held = new Uint8Array(row);
    for (let a = 0, b = (height - 1) * row; a < b; a += row, b -= row) {
      held.set(data.subarray(a, a + row));
      data.copyWithin(a, b, b + row);
      data.set(held, b);
    }
    this.use();
  }

  use() {
    if (live.delete(this.ref)) live.add(this.ref);
  }
  tidy() {
    const loose = liveContexts().filter((c) => !c.el.owned);
    if (loose.length <= LOOSE) return;
    warn(`too many WebGL contexts on canvases that are not in the page: only the last ${LOOSE} are kept, and the oldest one was lost (free the ones you do not need with the WEBGL_lose_context extension)`, this.el.author ?? currentAuthor());
    loose[0].dispose();
  }
  dispose() {
    if (this.closed) return;
    this.closed = true;
    this.idle = [];
    live.delete(this.ref);
    destroy(this.gl);
  }
}

/** Con qué se hace una textura: las imágenes de aquí (image.mjs, elements.mjs, frames.mjs) como las entiende el paquete. */
function asSource(v) {
  if (!v || typeof v !== "object" || ArrayBuffer.isView(v) || v instanceof ArrayBuffer) return v;
  const image = v.picture ?? v; // la de un <video>
  if (image.pixels) {
    const { data, width, height, premultiplied } = image.pixels;
    return { width, height, data: premultiplied ? straight(new Uint8ClampedArray(data)) : data };
  }
  if (image.bitmap) return { [Symbol.toStringTag]: "ImageBitmap", width: image.width, height: image.height, data: image.bitmap() };
  if (image.gpu && !(image.gpu instanceof GlCanvas)) {
    warn("a canvas painted with WebGPU cannot be a WebGL texture here: the texture is left transparent");
    return { width: image.width, height: image.height, data: new Uint8Array(image.width * image.height * 4) };
  }
  return image;
}
