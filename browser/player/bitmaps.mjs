// Los mapas de bits que pinta JS en cada fotograma (Three.js, Skia, un <canvas>, bitmap()...): el `bitmaps` de compile() en una
// página. En Node van al motor por archivos (sdk/bitmap.mjs); aquí, directos a una textura, y un lienzo ni siquiera pasa por la CPU.

/** Los que llevan `key` se guardan por si vuelven, hasta este número. */
const KEPT = 16;
/** Texturas sueltas de cada tamaño que esperan a otro fotograma. */
const SPARE = 4;

/** Píxeles en cualquiera de sus formas -> Uint8Array sin copiar. */
function bytesOf(data) {
  if (data instanceof ArrayBuffer) return new Uint8Array(data);
  if (ArrayBuffer.isView(data)) return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
  throw new TypeError("bitmap() needs its pixels in data: RGBA bytes (a Uint8Array, Uint8ClampedArray or ArrayBuffer), or a function that returns them");
}

export class Bitmaps {
  /** `renderer`: gpu.mjs. */
  constructor(renderer) {
    Object.assign(this, { renderer, kept: new Map(), spare: new Map(), count: 0, closed: false });
  }

  /** Los de un fotograma: lo que pide compile(), y `release()` cuando ya se ha pintado (o no se va a pintar). */
  frame() {
    const used = new Set();
    const hold = (entry) => {
      if (!used.has(entry)) entry.users++;
      used.add(entry);
      return entry;
    };
    return {
      begin() {},
      find: (key) => {
        const entry = key == null ? undefined : this.kept.get(key);
        if (!entry) return undefined;
        this.kept.delete(key); // pasa a ser el más reciente
        this.kept.set(key, entry);
        return hold(entry);
      },
      put: async (spec) => hold(this.make(spec)),
      spec: (entry) => ({ id: entry.id, bitmap: entry }),
      release: () => {
        for (const entry of used) this.drop(entry);
        used.clear();
      },
    };
  }

  /** `source`: un lienzo o cualquier imagen del navegador; o `data`: sus píxeles, como en bitmap(). */
  make({ source, data, width, height, stride = width * 4, premultiplied = false, p3 = false, key }) {
    const { device, maxSide } = this.renderer;
    if (!(Number.isInteger(width) && Number.isInteger(height) && width > 0 && height > 0)) throw new RangeError(`a bitmap needs a whole number of pixels per side (got ${width}x${height})`);
    if (Math.max(width, height) > maxSide) throw new RangeError(`a bitmap of ${width}x${height} px is larger than the GPU allows (${maxSide} px)`);
    const texture = this.texture(width, height);
    if (source) device.queue.copyExternalImageToTexture({ source }, { texture, premultipliedAlpha: true }, [width, height]);
    else {
      const bytes = bytesOf(data);
      const need = stride * (height - 1) + width * 4;
      if (bytes.length < need) throw new RangeError(`a bitmap of ${width}x${height} needs ${need} bytes of RGBA (got ${bytes.length})`);
      const steps = [...(premultiplied ? [] : ["fs_premultiply"]), ...(p3 ? ["fs_p3"] : [])];
      const first = steps.length ? this.texture(width, height) : texture;
      device.queue.writeTexture({ texture: first }, bytes, { bytesPerRow: stride, rowsPerImage: height }, [width, height]);
      if (steps.length) this.convert(steps, first, texture);
    }
    const entry = { id: `bmp${this.count++}`, texture, view: texture.createView(), users: 0, key };
    if (key != null) {
      this.forget(key);
      this.kept.set(key, entry);
      entry.users++;
      while (this.kept.size > KEPT) this.forget(this.kept.keys().next().value);
    }
    return entry;
  }

  /** Lleva unos píxeles a sRGB premultiplicado, en la GPU. */
  convert(steps, from, to) {
    const { width, height } = to;
    const encoder = this.renderer.device.createCommandEncoder();
    steps.forEach((fs, i) => {
      const last = i === steps.length - 1;
      const into = last ? to : this.texture(width, height);
      this.renderer.copyPass(encoder, fs, from.createView(), into.createView());
      this.recycle(from);
      from = into;
    });
    this.renderer.device.queue.submit([encoder.finish()]);
  }

  texture(w, h) {
    return this.spare.get(`${w}x${h}`)?.pop() ?? this.renderer.texture(w, h);
  }

  recycle(texture) {
    const size = `${texture.width}x${texture.height}`;
    const all = this.spare.get(size) ?? [];
    if (this.closed || all.length >= SPARE) return texture.destroy();
    all.push(texture);
    this.spare.set(size, all);
  }

  drop(entry) {
    if (--entry.users === 0) this.recycle(entry.texture);
  }

  forget(key) {
    const entry = this.kept.get(key);
    if (!entry) return;
    this.kept.delete(key);
    this.drop(entry);
  }

  /** Suelta las texturas que esperaban: puede que ya no haya ningún lienzo de ese tamaño. */
  trim() {
    for (const all of this.spare.values()) for (const t of all) t.destroy();
    this.spare.clear();
  }

  destroy() {
    this.closed = true;
    for (const key of [...this.kept.keys()]) this.forget(key);
    this.trim();
  }
}
