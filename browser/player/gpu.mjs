// Ejecuta en WebGPU lo que decide draw.mjs. Equivale a la parte de native/src/gpu.rs que habla con wgpu, con el mismo shader
// (shaders/compose.wgsl) y los mismos formatos: el lienzo y las capas en 8 bits por canal, y lo difuminado en 16.
import { drawStruct, record } from "./draw.mjs";
import * as shaders from "./shaders.mjs";

const FORMAT = "rgba8unorm";
const WIDE = "rgba16float";
/** Un vídeo que se ve a menos de esto de su tamaño se reduce antes por mitades: con una sola lectura lineal parpadearía. */
const SHRINK = 0.6;

/** GPUDevice del equipo, o null si el navegador no puede dar uno. */
export async function openDevice(gpu = globalThis.navigator?.gpu) {
  const adapter = await gpu?.requestAdapter({ powerPreference: "high-performance" }).catch(() => null);
  // El límite por defecto (8192) no da para un texto largo ampliado; se pide el del equipo.
  return adapter ? adapter.requestDevice({ requiredLimits: { maxTextureDimension2D: adapter.limits.maxTextureDimension2D } }).catch(() => adapter.requestDevice()) : null;
}

/** [r, g, b, a] en 0..1 de "#rrggbb" o "#rrggbbaa". */
const hexColor = (hex) => [1, 3, 5, 7].map((i) => (i < hex.length ? parseInt(hex.slice(i, i + 2), 16) / 255 : 1));

export class Renderer {
  /** `device`: un GPUDevice; los fallos de validación llegan a `onError`. */
  constructor(device, { onError = () => {}, warn = () => {} } = {}) {
    Object.assign(this, { device, warn, layers: new Map(), reduced: new Map(), capacity: 0 });
    this.struct = drawStruct(shaders.compose);
    this.maxSide = device.limits.maxTextureDimension2D;
    // Cada dibujo tiene su hueco en el buffer, alineado como pide el equipo.
    const align = device.limits.minUniformBufferOffsetAlignment;
    this.slot = Math.ceil((this.struct.floats * 4) / align) * align;
    device.addEventListener?.("uncapturederror", (e) => onError(new Error(`WebGPU: ${e.error.message}`)));

    const module = device.createShaderModule({ code: [shaders.compose, shaders.video_external, shaders.video_frame].join("\n") });
    const over = { srcFactor: "one", dstFactor: "one-minus-src-alpha" };
    const pipe = (entryPoint, format, blend) =>
      device.createRenderPipeline({
        label: entryPoint,
        layout: "auto",
        vertex: { module, entryPoint: "vs" },
        fragment: { module, entryPoint, targets: [{ format, ...(blend && { blend: { color: over, alpha: over } }) }] },
      });
    this.pipes = {
      shape: pipe("fs_shape", FORMAT, true),
      image: pipe("fs_image", FORMAT, true),
      video: pipe("fs_video", FORMAT, true),
      frame: pipe("fs_frame", FORMAT, true),
      layer: pipe("fs_layer", FORMAT, true),
      halve: pipe("fs_layer", WIDE, false),
      shrink: pipe("fs_layer", FORMAT, false),
      blur: pipe("fs_blur", WIDE, false),
    };
    this.sampler = device.createSampler({ magFilter: "linear", minFilter: "linear" });
  }

  /** Textura nueva de [w, h] px en la que se puede pintar y de la que se puede leer. */
  texture(w, h, format = FORMAT, usage = 0) {
    return this.device.createTexture({ size: [w, h], format, usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_DST | usage });
  }

  /** Copia un canvas, un ImageBitmap o un ImageData a una textura con el alfa premultiplicado. */
  upload(source, w = source.width, h = source.height) {
    const texture = this.texture(w, h);
    this.device.queue.copyExternalImageToTexture({ source }, { texture, premultipliedAlpha: true }, [w, h]);
    return { texture, view: texture.createView(), w, h, bytes: w * h * 4 };
  }

  /**
   * Pinta una lista de dibujo en `target` (una GPUTextureView de width x height px). `textures` son las de record(), y
   * `video(source)` da { frame, width, height } con un VideoFrame, un <video> o cualquier fuente de imagen.
   */
  render(draws, { width, height, background = "#000000", target, textures }) {
    const encoder = this.device.createCommandEncoder();
    const externals = new Map();
    const video = (source, d) => {
      const got = textures.video(source);
      if (!got) return null;
      const shown = d.quad[2] / ((d.uv?.[2] ?? 1) - (d.uv?.[0] ?? 0)) / got.width;
      const key = shown < SHRINK ? `${source}/${Math.round(d.quad[2])}` : source;
      if (!externals.has(key)) externals.set(key, shown < SHRINK || !isVideo(got.frame) ? this.reduce(encoder, key, got, shown) : { external: true, frame: got.frame });
      return externals.get(key);
    };
    const { passes, uniforms, count } = record(draws, { width, height, struct: this.struct, slot: this.slot, layers: this.layers, maxSide: this.maxSide, warn: this.warn, textures: { ...textures, video } });
    this.writeUniforms(uniforms, count);

    for (const p of passes) {
      const pass = encoder.beginRenderPass({
        colorAttachments: [{
          view: p.target === "canvas" ? target : this.layerView(p.target),
          loadOp: p.clear ? "clear" : "load",
          storeOp: "store",
          clearValue: p.target === "canvas" ? hexColor(background) : [0, 0, 0, 0],
        }],
      });
      for (const d of p.draws) this.draw(pass, d.pipe, d.slot, d.texture);
      pass.end();
    }
    this.device.queue.submit([encoder.finish()]);
  }

  writeUniforms(uniforms, count) {
    if (count > this.capacity) {
      this.uniforms?.destroy();
      this.capacity = Math.max(64, 2 ** Math.ceil(Math.log2(count)));
      this.uniforms = this.device.createBuffer({ size: this.capacity * this.slot, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
    }
    if (count) this.device.queue.writeBuffer(this.uniforms, 0, uniforms);
  }

  draw(pass, pipe, slot, texture, buffer = this.uniforms) {
    const pipeline = this.pipes[pipe];
    const entries = [{ binding: 0, resource: { buffer, offset: slot * this.slot, size: this.struct.floats * 4 } }];
    if (texture) entries.push({ binding: 1, resource: this.sampler });
    // Una textura externa solo vale hasta que acaba la tarea en curso: se importa en cada dibujo.
    if (texture?.external) entries.push({ binding: 3, resource: this.device.importExternalTexture({ source: texture.frame }) });
    else if (texture) entries.push({ binding: 2, resource: texture.layer ? this.layerView(texture) : texture.view });
    pass.setPipeline(pipeline);
    pass.setBindGroup(0, this.device.createBindGroup({ layout: pipeline.getBindGroupLayout(0), entries }));
    pass.draw(6);
  }

  layerView(layer) {
    if (!layer.view) {
      layer.texture = this.texture(layer.w, layer.h, layer.wide ? WIDE : FORMAT);
      layer.view = layer.texture.createView();
    }
    return layer.view;
  }

  /**
   * Copia un fotograma a una textura normal, a la mitad de tamaño cuantas veces haga falta para que al pintarlo no se pierdan
   * píxeles. Los uniformes de estas pasadas van en su propio buffer: se graban antes que los del fotograma.
   */
  reduce(encoder, key, { frame, width, height }, shown) {
    const levels = Math.max(0, Math.floor(Math.log2(1 / Math.max(shown, 1 / 64))));
    let entry = this.reduced.get(key);
    if (!entry || entry.width !== width || entry.height !== height || entry.steps.length !== levels + 1) {
      this.dropReduced(key);
      const steps = Array.from({ length: levels + 1 }, (_, i) => this.texture(Math.max(1, width >> i), Math.max(1, height >> i)));
      const buffer = this.device.createBuffer({ size: this.slot * Math.max(1, levels), usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
      const data = new Float32Array((this.slot / 4) * Math.max(1, levels));
      for (let i = 0; i < levels; i++) {
        const [w, h] = [steps[i + 1].width, steps[i + 1].height];
        const set = (name, v) => data.set(v, (i * this.slot) / 4 + this.struct.fields[name].at);
        for (const [name, v] of [["quad", [0, 0, w, h]], ["rect", [0, 0, w, h]], ["color2", [0, 0, 1, 1]], ["params", [0, 0, 1, 0]], ["canvas", [w, h, 0, 0]], ["turn", [1, 0, 0, 0]]]) set(name, v);
      }
      this.device.queue.writeBuffer(buffer, 0, data);
      entry = { width, height, steps, buffer, views: steps.map((t) => t.createView()) };
      this.reduced.set(key, entry);
    }
    entry.used = true;
    this.device.queue.copyExternalImageToTexture({ source: frame }, { texture: entry.steps[0], premultipliedAlpha: true }, [width, height]);
    for (let i = 0; i < levels; i++) {
      const pass = encoder.beginRenderPass({ colorAttachments: [{ view: entry.views[i + 1], loadOp: "clear", storeOp: "store", clearValue: [0, 0, 0, 0] }] });
      this.draw(pass, "shrink", i, { view: entry.views[i] }, entry.buffer);
      pass.end();
    }
    return { view: entry.views[levels] };
  }

  dropReduced(key) {
    const old = this.reduced.get(key);
    old?.steps.forEach((t) => t.destroy());
    old?.buffer.destroy();
    this.reduced.delete(key);
  }

  /** Suelta las copias reducidas de los vídeos que ya no se han pintado desde la última vez. */
  trim() {
    for (const [key, entry] of this.reduced) {
      if (!entry.used) this.dropReduced(key);
      entry.used = false;
    }
  }

  destroy() {
    for (const key of [...this.reduced.keys()]) this.dropReduced(key);
    for (const layer of this.layers.values()) layer.texture?.destroy();
    this.layers.clear();
    this.uniforms?.destroy();
  }
}

/** Lo que importExternalTexture admite: lo demás (canvas, ImageBitmap) se copia. */
const isVideo = (frame) => ["VideoFrame", "HTMLVideoElement"].some((name) => globalThis[name] && frame instanceof globalThis[name]);
