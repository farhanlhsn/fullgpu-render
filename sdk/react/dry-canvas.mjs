// Los lienzos de canvas.mjs cuando solo importa qué archivos abre un proyecto y nadie va a ver lo que pinta (`fullgpu bundle`): se puede
// llamar a todo, pero no pinta nada, así que no hacen falta la GPU ni los paquetes de lienzos.
import { toFile } from "./env.mjs";
import { GL_KIND } from "./gl.mjs";
import { documentStub, provide } from "./image.mjs";

const VALUES = { getImageData: (_x, _y, width, height) => ({ width, height, data: new Uint8ClampedArray(width * height * 4) }), createImageData: (width, height) => ({ width, height, data: new Uint8ClampedArray(width * height * 4) }), measureText: (text) => ({ width: String(text).length * 8 }) };

/** Un objeto que lo admite todo: cualquier propiedad es otro igual, llamarlo no hace nada, y como número es un 1. */
const inert = (own = {}) => {
  const known = new Map(Object.entries(own)); // aparte: el `name` de una función no se puede cambiar
  return new Proxy(() => {}, {
    get(_target, key) {
      if (key === Symbol.toPrimitive) return () => 1;
      if (typeof key === "symbol" || key === "then") return undefined;
      if (!known.has(key)) known.set(key, inert());
      return known.get(key);
    },
    set: (_target, key, value) => !!known.set(key, value),
    apply: () => inert(),
  });
};

/** Un contexto de WebGL que dice que todo ha ido bien: sus constantes valen todas 1, que es lo que contesta a si hay errores. */
const inertGl = (canvas) =>
  new Proxy(
    inert({
      canvas, drawingBufferWidth: canvas.width, drawingBufferHeight: canvas.height, getError: () => 1, checkFramebufferStatus: () => 1, isContextLost: () => false, getAttribLocation: () => 0, getShaderInfoLog: () => "", getProgramInfoLog: () => "",
      getParameter: () => new String("WebGL 2.0"), getContextAttributes: () => ({}), getSupportedExtensions: () => [], getShaderPrecisionFormat: () => ({ rangeMin: 127, rangeMax: 127, precision: 23 }),
    }),
    { get: (target, key) => (typeof key === "string" && /^[A-Z][A-Z0-9_]*$/.test(key) ? 1 : target[key]) },
  );

export function createCanvas(width = 300, height = 150) {
  const el = documentStub(createCanvas).createElement("i");
  const contexts = {};
  const context = (kind) => (kind === "2d" ? inert({ ...VALUES, canvas: el }) : GL_KIND.test(kind) ? inertGl(el) : null);
  return Object.assign(el, { nodeName: "CANVAS", tagName: "CANVAS", width, height, getContext: (kind) => (contexts[kind] ??= context(kind)), toDataURL: () => "data:,", transferToImageBitmap: () => ({ width, height, close() {} }) });
}

/** `new Image()`: apunta el archivo, que es lo que se quiere saber, y dice que ya ha cargado. */
class Image {
  #src = "";
  width = 1;
  height = 1;
  naturalWidth = 1;
  naturalHeight = 1;
  complete = true;
  get src() {
    return this.#src;
  }
  set src(v) {
    this.#src = String(v);
    if (!/^(data|blob|https?):/i.test(this.#src)) toFile(this.#src);
    queueMicrotask(() => this.onload?.({ type: "load", target: this }));
  }
  decode = async () => {};
  addEventListener(type, fn) {
    if (type === "load") queueMicrotask(() => fn({ type, target: this }));
  }
  removeEventListener() {}
}

/** Las globales del navegador que faltan. Da la función que las quita. */
export const openCanvas = () => provide({ Image, OffscreenCanvas: class { constructor(w, h) { return createCanvas(w, h); } }, createImageBitmap: async (source) => source, document: documentStub(createCanvas), window: globalThis, self: globalThis, devicePixelRatio: 1 });

/** El fotograma de un vídeo: basta con saber de cuál. */
export async function videoFrame(src) {
  toFile(src);
  return { width: 16, height: 9, data: new Uint8Array(16 * 9 * 4) };
}

export class ThreeStage {
  open({ width, height }) {
    openCanvas();
    return (this.canvas = createCanvas(width, height));
  }
  renderer() {
    return (this.gl = inert({ domElement: this.canvas, render: () => {}, xr: inert({ enabled: false, isPresenting: false }), shadowMap: {}, info: {} }));
  }
  resized() {}
  begin() {}
  read() {}
  dispose() {}
}
