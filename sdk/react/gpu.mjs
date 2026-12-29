// WebGPU fuera del navegador (Dawn, con el paquete `webgpu`), para lo que el proyecto pinta por su cuenta: Three.js y los
// <canvas> con getContext("webgpu"). El resultado se lee de la GPU y va al motor como un mapa de bits (sdk/bitmap.mjs).
import { cancelRender, throwIfCancelled, track, warn } from "./env.mjs";
import { loadPackage } from "./optional.mjs";
import { BLANK, pixelsOfImage, provide } from "./image.mjs";

let opening = null;
/** La GPU, abierta una vez: { gpu, device }. También deja navigator.gpu y las constantes GPU* como en un navegador. */
export function openGpu(user) {
  return (opening ??= open(user));
}

/** navigator.gpu para los <canvas> que lo pidan: no carga Dawn hasta que alguien quiere un adaptador. */
export function webgpuOnDemand() {
  if (!globalThis.navigator || globalThis.navigator.gpu) return;
  const gpu = {
    getPreferredCanvasFormat: () => "rgba8unorm",
    requestAdapter: (options) => track(openGpu('getContext("webgpu")').then((own) => own.gpu.requestAdapter(options))),
  };
  Object.defineProperty(globalThis.navigator, "gpu", { value: gpu, configurable: true });
}

async function open(user) {
  const { create, globals } = await loadPackage("webgpu", user);
  const gpu = create(process.platform === "linux" ? ["backend=vulkan"] : []);
  const native = gpu.requestAdapter.bind(gpu);
  // El adaptador del navegador da dispositivos con copyExternalImageToTexture; aquí se añade a los que pida cualquiera.
  gpu.requestAdapter = async (options) => {
    const adapter = await native({ powerPreference: "high-performance", ...options });
    if (!adapter) return null;
    const request = adapter.requestDevice.bind(adapter);
    adapter.requestDevice = async (descriptor) => withImages(watched(await request(descriptor)));
    return adapter;
  };
  Object.defineProperty(gpu, "getPreferredCanvasFormat", { value: () => "rgba8unorm", configurable: true });
  provide(globals);
  // Three.js mira si una imagen es de estas clases; ninguna de aquí lo es.
  for (const name of ["VideoFrame", "ImageBitmap", "HTMLImageElement", "HTMLVideoElement", "HTMLCanvasElement", "OffscreenCanvas"]) provide({ [name]: class {} });
  provide({ self: globalThis, requestAnimationFrame: () => 0, cancelAnimationFrame: () => {}, navigator: { userAgent: "node" } });
  Object.defineProperty(globalThis.navigator, "gpu", { value: gpu, configurable: true });

  const adapter = await gpu.requestAdapter();
  if (!adapter) throw new Error(`${user} needs a GPU that supports WebGPU, and none was found`);
  const { maxBufferSize, maxStorageBufferBindingSize, maxTextureDimension2D, maxColorAttachmentBytesPerSample } = adapter.limits;
  const device = await adapter.requestDevice({
    requiredFeatures: [...adapter.features].filter((f) => !/^(chromium|dawn)|internal|timestamp|subgroup/.test(f)),
    requiredLimits: { maxBufferSize, maxStorageBufferBindingSize, maxTextureDimension2D, maxColorAttachmentBytesPerSample },
  });
  return { gpu, device };
}

/** Los errores que nadie recoge: sin memoria, lo pintado no vale; los demás solo se avisan, como en la consola de un navegador. */
function watched(device) {
  device.addEventListener("uncapturederror", (e) => {
    e.preventDefault();
    const [first] = e.error.message.split("\n");
    if (!(e.error instanceof GPUOutOfMemoryError)) return warn(`WebGPU: ${first}`);
    try {
      cancelRender(new Error(`the GPU ran out of memory while the project was drawing (Three.js or a WebGPU <canvas>): ${first}`));
    } catch {
      // también lo lanza: aquí basta con que quede apuntado
    }
  });
  return device;
}

/** Dawn no sabe copiar imágenes ni lienzos de JS a una textura: se copian sus píxeles. */
function withImages(device) {
  const { queue } = device;
  queue.copyExternalImageToTexture = ({ source, origin = [0, 0], flipY = false }, to, size) => {
    const [x0, y0] = Array.isArray(origin) ? origin : [origin.x ?? 0, origin.y ?? 0];
    const [w, h] = Array.isArray(size) ? size : [size.width, size.height ?? 1];
    const other = source?.gpu ?? source;
    if (other instanceof GpuCanvas && other.context.device === device && other.context.texture?.format === to.texture.format && !flipY && to.premultipliedAlpha) {
      const encoder = device.createCommandEncoder(); // de un lienzo a otro, sin salir de la GPU
      encoder.copyTextureToTexture({ texture: other.context.texture, origin: [x0, y0] }, { texture: to.texture, mipLevel: to.mipLevel, origin: to.origin, aspect: to.aspect }, [w, h]);
      return queue.submit([encoder.finish()]);
    }
    const image = pixelsOfImage(source);
    if (!image) throw new Error(`a texture cannot be made from ${source?.constructor?.name ?? source}`);
    let out = image.data.subarray(0, w * h * 4);
    const asIs = !flipY && !x0 && !y0 && w === image.width && /^rgba8/.test(to.texture.format) && (!!image.premultiplied === !!to.premultipliedAlpha || isOpaque(out));
    if (!asIs) {
      out = new Uint8Array(w * h * 4);
      for (let y = 0; y < h; y++) {
        const from = ((flipY ? y0 + h - 1 - y : y0 + y) * image.width + x0) * 4;
        out.set(image.data.subarray(from, from + w * 4), y * w * 4);
      }
      convertAlpha(out, !!image.premultiplied, !!to.premultipliedAlpha);
    }
    if (/^bgra8/.test(to.texture.format)) for (let i = 0; i < out.length; i += 4) [out[i], out[i + 2]] = [out[i + 2], out[i]];
    else if (!/^rgba8/.test(to.texture.format)) throw new Error(`an image cannot be copied to a ${to.texture.format} texture`);
    const { texture, mipLevel, origin: at, aspect } = to;
    queue.writeTexture({ texture, mipLevel, origin: at, aspect }, out, { bytesPerRow: w * 4 }, [w, h]);
  };
  return device;
}

/** Sin nada transparente, premultiplicar no cambia nada. */
export function isOpaque(px) {
  if (px.byteOffset % 4) return false;
  const all = new Uint32Array(px.buffer, px.byteOffset, px.length >> 2);
  for (let i = 0; i < all.length; i++) if (all[i] < 0xff000000) return false;
  return true;
}

function convertAlpha(px, from, to) {
  if (from === to) return;
  for (let i = 0; i < px.length; i += 4) {
    const a = px[i + 3];
    if (a === 255) continue;
    for (let c = i; c < i + 3; c++) px[c] = to ? Math.round((px[c] * a) / 255) : a ? Math.min(255, Math.round((px[c] * 255) / a)) : 0;
  }
}

/**
 * Lienzo de WebGPU sin pantalla: su getContext("webgpu") pinta en una textura, y `read()` da sus píxeles (premultiplicados, como
 * los compone un navegador).
 */
export class GpuCanvas {
  /** @param of el <canvas> del que es, si es de uno: su tamaño manda */
  constructor(width, height, of = null) {
    Object.assign(this, { style: {}, clientWidth: width, clientHeight: height, idle: [], size: of ?? { width, height } });
    this.context = new GpuContext(this);
  }
  get width() {
    return this.size.width;
  }
  set width(v) {
    this.size.width = Math.max(1, Math.floor(v));
  }
  get height() {
    return this.size.height;
  }
  set height(v) {
    this.size.height = Math.max(1, Math.floor(v));
  }
  getContext(kind) {
    return kind === "webgpu" ? this.context : null;
  }
  get ownerDocument() {
    return globalThis.document;
  }
  getRootNode() {
    return this;
  }
  getBoundingClientRect() {
    return { x: 0, y: 0, left: 0, top: 0, right: this.width, bottom: this.height, width: this.width, height: this.height };
  }
  addEventListener() {}
  removeEventListener() {}
  setAttribute() {}
  setPointerCapture() {}
  releasePointerCapture() {}

  /** Encola la copia de lo pintado y devuelve la promesa de sus píxeles: mientras, se puede pintar el siguiente. */
  read() {
    const { device, texture } = this.context;
    if (!texture) return Promise.resolve(BLANK);
    const { width, height, format } = texture;
    const stride = Math.ceil((width * 4) / 256) * 256;
    const size = stride * height;
    if (this.device !== device) this.drop(); // el proyecto puede pedir otro dispositivo
    this.device = device;
    let buffer = this.idle.pop();
    if (buffer && Number(buffer.size) !== size) buffer = void buffer.destroy();
    buffer ??= device.createBuffer({ size, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ });
    const encoder = device.createCommandEncoder();
    encoder.copyTextureToBuffer({ texture }, { buffer, bytesPerRow: stride }, [width, height]);
    device.queue.submit([encoder.finish()]);
    return buffer.mapAsync(GPUMapMode.READ).then(() => {
      throwIfCancelled();
      const data = new Uint8Array(buffer.getMappedRange());
      if (/^bgra8/.test(format)) for (let i = 0; i < data.length; i += 4) [data[i], data[i + 2]] = [data[i + 2], data[i]];
      const release = () => {
        buffer.unmap();
        if (this.closed || this.device !== device) buffer.destroy();
        else this.idle.push(buffer);
      };
      return { data, width, height, stride, premultiplied: true, release };
    });
  }
  dispose() {
    this.closed = true;
    this.context.unconfigure();
    this.drop();
  }
  drop() {
    for (const b of this.idle.splice(0)) b.destroy();
  }
}

class GpuContext {
  constructor(canvas) {
    this.canvas = canvas;
    this.texture = null;
  }
  configure(config) {
    this.unconfigure();
    this.config = config;
    this.device = config.device;
  }
  getConfiguration() {
    return this.config ?? null;
  }
  unconfigure() {
    this.texture?.destroy();
    this.texture = null;
  }
  getCurrentTexture() {
    const { width: w, height: h } = this.canvas;
    if (!this.config) throw new Error("the canvas context is not configured");
    if (this.texture?.width !== w || this.texture?.height !== h) {
      this.unconfigure();
      const { usage = GPUTextureUsage.RENDER_ATTACHMENT, format, viewFormats = [] } = this.config;
      this.texture = this.device.createTexture({ size: [w, h], format, viewFormats, usage: usage | GPUTextureUsage.COPY_SRC | GPUTextureUsage.RENDER_ATTACHMENT });
    }
    return this.texture;
  }
}
