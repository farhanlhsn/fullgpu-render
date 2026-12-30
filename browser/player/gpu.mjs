// Ejecuta en WebGPU lo que decide draw.mjs. Equivale a la parte de native/src/gpu.rs que habla con wgpu, con los mismos shaders (los de
// shaders/, ver shaders.mjs) y los mismos formatos: las capas en 8 bits por canal (el lienzo, en el que prefiera el navegador), y lo filtrado en 16.
import { drawStruct, record } from "./draw.mjs";
import * as shaders from "./shaders.mjs";
import { Smoother } from "./smooth.mjs";

const FORMAT = "rgba8unorm";
const WIDE = "rgba16float";
/** Niveles de la copia de un fotograma de vídeo: el motor tampoco lee más allá (video_nv12.wgsl). */
const VIDEO_LEVELS = 5;

/** Los módulos: qué archivos lleva cada uno y cómo empiezan sus funciones. Solo se compila el que hace falta. */
const MODULES = [
  { test: /^fs_paint/, files: ["compose", "paint"] },
  { test: /^tr_/, files: ["compose", "transitions"] },
  { test: /^gr_/, files: ["compose", "grade"] },
  { test: /^fs_(warped|grab|backdrop|color|shadow|matte|blend)$/, files: ["compose", "effects"] },
  { test: /^fs_video$/, files: ["compose", "video_frame", "video_external"] },
  { test: /./, files: ["compose", "video_frame"] },
];

/** Cómo se mezcla al escribir (Mix en gpu.rs). */
const both = (srcFactor, dstFactor, alpha = dstFactor) => ({ color: { srcFactor, dstFactor }, alpha: { srcFactor, dstFactor: alpha } });
const MIXES = { over: both("one", "one-minus-src-alpha"), screen: both("one", "one-minus-src", "one-minus-src-alpha"), add: both("one", "one") };

/** GPUDevice del equipo, o null si el navegador no puede dar uno. */
export async function openDevice(gpu = globalThis.navigator?.gpu) {
  const adapter = await gpu?.requestAdapter({ powerPreference: "high-performance" }).catch(() => null);
  // El límite por defecto (8192) no da para un texto largo ampliado; se pide el del equipo.
  return adapter ? adapter.requestDevice({ requiredLimits: { maxTextureDimension2D: adapter.limits.maxTextureDimension2D } }).catch(() => adapter.requestDevice()) : null;
}

/** [r, g, b, a] premultiplicado, en 0..1, de "#rrggbb" o "#rrggbbaa". */
const hexColor = (hex) => {
  const [r, g, b, a] = [1, 3, 5, 7].map((i) => (i < hex.length ? parseInt(hex.slice(i, i + 2), 16) / 255 : 1));
  return [r * a, g * a, b * a, a];
};

/** El motor deja medir pendientes (dpdx) dentro de un `if` que depende del píxel; el navegador, solo si se le pide. */
const LOOSE = "diagnostic(off, derivative_uniformity);";
/** Las funciones que van de una textura entera a otra del mismo tamaño (o a su nivel siguiente). */
const COPIES = new Set(["fs_mip", "fs_premultiply", "fs_p3"]);

/** Lo que cabe partiendo un tamaño por la mitad hasta que un lado mide un píxel (picture.rs, levels). */
const levelsOf = (w, h) => Math.floor(Math.log2(Math.min(w, h))) + 1;

export class Renderer {
  /** `device`: un GPUDevice; los fallos de validación llegan a `onError`. */
  constructor(device, { onError = () => {}, warn = () => {} } = {}) {
    Object.assign(this, { device, warn, layers: new Map(), copies: new Map(), tweens: new Map(), modules: new Map(), pipes: new Map() });
    this.maxSide = device.limits.maxTextureDimension2D;
    this.external = typeof device.importExternalTexture === "function"; // Firefox no la tiene en todos los sistemas
    // Cada dibujo tiene su hueco en su buffer, alineado como pide el equipo.
    const align = device.limits.minUniformBufferOffsetAlignment;
    const uniforms = (struct) => ({ struct, size: struct.floats * 4, slot: Math.ceil((struct.floats * 4) / align) * align, capacity: 0, buffer: null });
    [this.draws, this.paints] = [uniforms(drawStruct(shaders.compose)), uniforms(drawStruct(shaders.paint, "Paint"))];
    device.addEventListener?.("uncapturederror", (e) => onError(new Error(`WebGPU: ${e.error.message}`)));
    this.sampler = device.createSampler({ magFilter: "linear", minFilter: "linear" });
  }

  /** El módulo que lleva la función `fs`, o null si este reproductor no lo trae. */
  module(fs) {
    const { files } = MODULES.find((m) => m.test.test(fs));
    const key = files.join();
    if (!this.modules.has(key)) this.modules.set(key, files.every((f) => shaders[f]) ? this.device.createShaderModule({ label: key, code: [LOOSE, ...files.map((f) => shaders[f])].join("\n") }) : null);
    return this.modules.get(key);
  }

  /** La tubería de una función de los shaders, hecha la primera vez que se usa. */
  pipeline(fs, mix = "over", format = FORMAT) {
    const key = `${fs}/${mix}/${format}`;
    if (!this.pipes.has(key)) {
      const module = this.module(fs);
      if (!module) this.warn(`the player cannot draw "${fs}" yet: it is skipped`);
      const target = { format, ...(MIXES[mix] && { blend: MIXES[mix] }) };
      const vertex = { module, entryPoint: COPIES.has(fs) ? "vs_copy" : "vs" };
      this.pipes.set(key, module && this.device.createRenderPipeline({ label: key, layout: "auto", vertex, fragment: { module, entryPoint: fs, targets: [target] } }));
    }
    return this.pipes.get(key);
  }

  /** Textura nueva de [w, h] px en la que se puede pintar y de la que se puede leer. */
  texture(w, h, format = FORMAT, levels = 1) {
    return this.device.createTexture({ size: [w, h], format, mipLevelCount: levels, usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_DST });
  }

  /**
   * Copia un canvas, un ImageBitmap o un ImageData a una textura con el alfa premultiplicado. `reduced`: con sus versiones reducidas,
   * para cuando se vea a menos de la mitad de su tamaño.
   */
  upload(source, w = source.width, h = source.height, { reduced = false } = {}) {
    const levels = reduced ? levelsOf(w, h) : 1;
    const texture = this.texture(w, h, FORMAT, levels);
    this.put(source, texture, true, [w, h]);
    if (levels > 1) {
      const encoder = this.device.createCommandEncoder();
      this.reduce(encoder, texture);
      this.device.queue.submit([encoder.finish()]);
    }
    return { texture, view: texture.createView(), w, h, bytes: Math.ceil(w * h * 4 * (levels > 1 ? 4 / 3 : 1)) };
  }

  /** Textura de una tabla de colores (cube.mjs). */
  table({ w, h, data }) {
    const texture = this.device.createTexture({ size: [w, h], format: WIDE, usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST });
    this.device.queue.writeTexture({ texture }, data, { bytesPerRow: w * 8 }, [w, h]);
    return { texture, view: texture.createView(), w, h, bytes: data.byteLength };
  }

  /** Escribe una imagen del navegador en una textura. Las que WebGPU no lee en este navegador pasan antes por un lienzo. */
  put(source, texture, premultipliedAlpha, [w, h]) {
    const copy = (from) => this.device.queue.copyExternalImageToTexture({ source: from }, { texture, premultipliedAlpha }, [w, h]);
    const kind = source.constructor?.name;
    if (!this.unread?.has(kind)) {
      try {
        return copy(source);
      } catch (e) {
        if (!(e instanceof TypeError)) throw e;
        (this.unread ??= new Set()).add(kind);
      }
    }
    if (this.bridge?.canvas.width !== w || this.bridge.canvas.height !== h) this.bridge = new OffscreenCanvas(w, h).getContext("2d");
    if (kind === "ImageData") this.bridge.putImageData(source, 0, 0);
    else {
      this.bridge.clearRect(0, 0, w, h);
      this.bridge.drawImage(source, 0, 0, w, h);
    }
    copy(this.bridge.canvas);
  }

  /** Rellena los niveles de una textura a partir del primero. */
  reduce(encoder, texture) {
    const level = (baseMipLevel) => texture.createView({ baseMipLevel, mipLevelCount: 1 });
    for (let i = 1; i < texture.mipLevelCount; i++) this.copyPass(encoder, "fs_mip", level(i - 1), level(i));
  }

  /** Llena una textura leyendo otra con una de COPIES. */
  copyPass(encoder, fs, from, to) {
    const pipeline = this.pipeline(fs, "replace");
    const pass = encoder.beginRenderPass({ colorAttachments: [{ view: to, loadOp: "clear", storeOp: "store", clearValue: [0, 0, 0, 0] }] });
    pass.setPipeline(pipeline);
    pass.setBindGroup(0, this.device.createBindGroup({ layout: pipeline.getBindGroupLayout(0), entries: [{ binding: 2, resource: from }] }));
    pass.draw(3);
    pass.end();
  }

  /**
   * Pinta una lista de dibujo en `target` (una GPUTexture de width x height px que también se pueda leer). `textures` son las de
   * record(), y `video(source)` da { frame, width, height, turn, mirror, alpha }: un VideoFrame, un <video> o cualquier fuente
   * de imagen, los cuartos de vuelta con que se enseña, si se refleja, si tiene transparencia y si hay que pintarlo sin ella. Con
   * `between` se ve lo que hay entre ese fotograma y otro: ver tween().
   */
  render(draws, { width, height, background = "#000000", target, textures }) {
    const encoder = this.device.createCommandEncoder();
    const ready = new Map();
    const video = (source, d, turn) => {
      const got = textures.video(source);
      if (!got) return null;
      const { frame, turn: quarter = 0, mirror = false, alpha = false, between } = got;
      const key = between ? "tween" : !this.external || needsCopy(d, turn, got) ? "copy" : "direct";
      const name = `${source}/${key}`;
      if (!ready.has(name)) ready.set(name, { turn: quarter, mirror, rgba: alpha, ...(between ? this.tween(encoder, got) : key === "copy" ? this.copy(encoder, source, got) : { external: true, frame, padding: paddingOf(frame) }) });
      return ready.get(name);
    };
    const { passes, uniforms, count, paints, paintCount } = record(draws, {
      width, height, struct: this.draws.struct, paintStruct: this.paints.struct, slot: this.draws.slot, paintSlot: this.paints.slot,
      layers: this.layers, maxSide: this.maxSide, warn: this.warn, textures: { ...textures, video },
    });
    this.write(this.draws, uniforms, count);
    this.write(this.paints, paints, paintCount);

    const canvas = { view: target.createView() };
    for (const p of passes) {
      const pass = encoder.beginRenderPass({
        colorAttachments: [{
          view: p.target === "canvas" ? canvas.view : this.layerView(p.target),
          loadOp: p.clear ? "clear" : "load",
          storeOp: "store",
          clearValue: p.target === "canvas" ? hexColor(background) : [0, 0, 0, 0],
        }],
      });
      for (const d of p.draws) this.draw(pass, d, canvas, p.target === "canvas" ? target.format : d.wide ? WIDE : FORMAT);
      pass.end();
    }
    this.device.queue.submit([encoder.finish()]);
    // Las capas que se han quedado pequeñas a mitad del fotograma.
    for (const layer of this.layers.values()) {
      for (let old = layer.was; old; old = old.was) old.texture?.destroy();
      layer.was = null;
    }
  }

  /** Sube los uniformes de un fotograma. */
  write(into, data, count) {
    if (!count) return;
    if (count > into.capacity) {
      into.buffer?.destroy();
      into.capacity = Math.max(64, 2 ** Math.ceil(Math.log2(count)));
      into.buffer = this.device.createBuffer({ size: into.capacity * into.slot, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
    }
    this.device.queue.writeBuffer(into.buffer, 0, data);
  }

  draw(pass, { fs, mix, slot, paint, bind }, canvas, format) {
    const pipeline = this.pipeline(fs, mix, format);
    if (!pipeline) return;
    const entries = [{ binding: 0, resource: { buffer: this.draws.buffer, offset: slot * this.draws.slot, size: this.draws.size } }];
    const textures = Object.entries(bind);
    // fs_grab copia píxel a píxel: no lleva muestreador.
    if (textures.length && fs !== "fs_grab") entries.push({ binding: 1, resource: this.sampler });
    for (const [binding, t] of textures) {
      // Una textura externa solo vale hasta que acaba la tarea en curso: se importa en cada dibujo.
      const resource = t.external ? this.device.importExternalTexture({ source: t.frame }) : t === "canvas" ? canvas.view : t.layer ? this.layerView(t) : t.view;
      entries.push({ binding: Number(binding), resource });
    }
    if (paint != null) entries.push({ binding: 6, resource: { buffer: this.paints.buffer, offset: paint * this.paints.slot, size: this.paints.size } });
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

  /** Copia un fotograma a una textura normal con sus versiones reducidas (la primera copia es de la GPU a la GPU). */
  copy(encoder, key, { frame, width, height, alpha }) {
    let entry = this.copies.get(key);
    if (!entry || entry.texture.width !== width || entry.texture.height !== height) {
      entry?.texture.destroy();
      const texture = this.texture(width, height, FORMAT, Math.min(VIDEO_LEVELS, levelsOf(width, height)));
      entry = { texture, view: texture.createView() };
      this.copies.set(key, entry);
    }
    entry.used = true;
    this.put(frame, entry.texture, !!alpha, [width, height]);
    this.reduce(encoder, entry.texture);
    return { view: entry.view };
  }

  /**
   * Lo que se ve entre dos fotogramas de un vídeo suave. `between`: { next, toward, ids, reader }, el que va después, a qué parte del
   * camino, y cómo se llaman los dos y su vídeo, para no volver a subir ni a calcular nada mientras sean los mismos.
   */
  tween(encoder, { frame, width, height, alpha, between: { next, toward, ids, reader } }) {
    let entry = this.tweens.get(reader);
    if (!entry || entry.texture.width !== width || entry.texture.height !== height) {
      entry?.destroy();
      const lanes = [0, 1].map(() => this.texture(width, height));
      const texture = this.texture(width, height, FORMAT, Math.min(VIDEO_LEVELS, levelsOf(width, height)));
      const own = this.smoother.tween([width, height], lanes.map((t) => t.createView()), texture.createView({ mipLevelCount: 1 }));
      entry = { own, lanes, texture, view: texture.createView(), has: [null, null], destroy: () => [own, texture, ...lanes].forEach((t) => t.destroy()) };
      this.tweens.set(reader, entry);
    }
    entry.used = true;
    [frame, next].forEach((picture, i) => {
      if (entry.has.includes(ids[i])) return;
      const lane = entry.has[0] === ids[1 - i] ? 1 : 0; // en la que no tiene el otro que hace falta
      entry.has[lane] = ids[i];
      this.put(picture, entry.lanes[lane], !!alpha, [width, height]);
    });
    this.smoother.run(encoder, entry.own, { lane: entry.has.indexOf(ids[0]), pair: ids.join(), toward });
    this.reduce(encoder, entry.texture);
    return { view: entry.view };
  }

  /** Las pasadas de los vídeos suaves, preparadas la primera vez que se ve uno. */
  get smoother() {
    return (this.passes ??= new Smoother(this.device, FORMAT));
  }

  /** Suelta las copias de vídeos y las capas que no se han usado desde la última vez. */
  trim() {
    for (const all of [this.copies, this.layers, this.tweens]) {
      for (const [key, entry] of all) {
        if (!entry.used) {
          entry.destroy?.();
          entry.texture?.destroy();
          all.delete(key);
        }
        entry.used = false;
      }
    }
  }

  destroy() {
    for (const all of [this.copies, this.layers, this.tweens]) {
      for (const entry of all.values()) {
        entry.destroy?.();
        entry.texture?.destroy();
      }
      all.clear();
    }
    for (const { buffer } of [this.draws, this.paints]) buffer?.destroy();
  }
}

/** Lo que importExternalTexture admite: lo demás (canvas, ImageBitmap) se copia. */
const isVideo = (frame) => ["VideoFrame", "HTMLVideoElement"].some((name) => globalThis[name] && frame instanceof globalThis[name]);

/**
 * Lo que se aparta del borde la lectura de un fotograma que tiene relleno detrás, en partes de su tamaño. Chrome mezcla el relleno (verde)
 * en el color de la última columna, así que no se lee: se llega hasta el centro de la anterior, a píxel y medio.
 */
function paddingOf({ format, codedWidth, codedHeight, visibleRect: r }) {
  if (!r || format?.startsWith("I444")) return [0, 0];
  return [codedWidth > r.x + r.width ? 1.5 / r.width : 0, codedHeight > r.y + r.height ? 1.5 / r.height : 0];
}

/**
 * Si un vídeo no se puede leer directamente del decodificador: tiene transparencia, un grupo lo deforma o se ve a menos de la mitad de
 * su tamaño, que con una sola lectura lineal parpadearía (`level` en compose.wgsl).
 */
function needsCopy({ quad, uv = [0, 0, 1, 1] }, { m }, { frame, width, height, turn = 0, alpha }) {
  if (alpha || m || !isVideo(frame)) return true;
  const [w, h] = turn % 2 ? [height, width] : [width, height];
  return Math.min((w * Math.abs(uv[2] - uv[0])) / quad[2], (h * Math.abs(uv[3] - uv[1])) / quad[3]) > 2.002;
}
