// Tests de los mapas de bits que pinta JS: qué texturas se crean, se repiten y se sueltan, sin GPU.
import { test } from "node:test";
import assert from "node:assert/strict";
import { Bitmaps } from "./bitmaps.mjs";
import { Renderer } from "./gpu.mjs";

/** Lo de gpu.mjs que usan, apuntando lo que se le pide. */
function fake() {
  const log = [];
  const live = new Set();
  const texture = (width, height) => {
    const t = { width, height, createView: () => ({ t }), destroy: () => live.delete(t) };
    live.add(t);
    log.push(`new ${width}x${height}`);
    return t;
  };
  const queue = { writeTexture: (_, bytes, { bytesPerRow }) => log.push(`write ${bytes.length}/${bytesPerRow}`), submit() {} };
  const bitmaps = new Bitmaps({ maxSide: 64, texture, put: () => log.push("copy"), device: { queue, createCommandEncoder: () => ({ finish() {} }) }, copyPass: (_, fs) => log.push(fs) });
  return { bitmaps, live, said: () => log.splice(0) };
}
const px = (w, h, more) => ({ data: new Uint8Array(w * h * 4), width: w, height: h, ...more });

test("los píxeles pasan a sRGB premultiplicado en la GPU, y un lienzo va directo", () => {
  const { bitmaps, said } = fake();
  bitmaps.make({ source: {}, width: 4, height: 2 });
  assert.deepEqual(said(), ["new 4x2", "copy"]);
  bitmaps.make(px(4, 2, { premultiplied: true }));
  assert.deepEqual(said(), ["new 4x2", "write 32/16"]);
  bitmaps.make(px(4, 2));
  assert.deepEqual(said(), ["new 4x2", "new 4x2", "write 32/16", "fs_premultiply"]);
  bitmaps.make(px(4, 2, { p3: true })); // la primera sale de las que ha dejado el anterior
  assert.deepEqual(said(), ["new 4x2", "write 32/16", "new 4x2", "fs_premultiply", "fs_p3"]);
});

test("acaba usando siempre las mismas texturas", async () => {
  const { bitmaps, live, said } = fake();
  for (let f = 0; f < 10; f++) {
    const frame = bitmaps.frame();
    await frame.put(px(4, 2));
    frame.release();
    frame.release(); // dos veces no cuenta dos veces
  }
  assert.equal(said().filter((s) => s.startsWith("new")).length, 2);
  bitmaps.trim();
  assert.equal(live.size, 0);
});

test("con `key` sigue ahí para los fotogramas siguientes, y las que hace tiempo que no salen se sueltan", async () => {
  const { bitmaps, live } = fake();
  const [a, b] = [bitmaps.frame(), bitmaps.frame()];
  const first = await a.put(px(4, 2, { key: "fija" }));
  assert.equal(b.find("fija"), first);
  assert.equal(b.find("otra"), undefined);
  assert.equal(b.find(null), undefined);
  assert.deepEqual(b.spec(first), { id: first.id, bitmap: first });
  a.release();
  for (let i = 0; i < 20; i++) await a.put(px(2, 2, { key: `${i}` }));
  a.release();
  assert.equal(a.find("fija"), undefined);
  bitmaps.trim();
  assert.ok(live.has(first.texture), "el otro fotograma aún la usa");
  b.release();
  bitmaps.destroy();
  assert.equal(live.size, 0);
});

test("lo que no puede ser una imagen lo dice", () => {
  const { bitmaps } = fake();
  assert.throws(() => bitmaps.make(px(0, 2)), /whole number of pixels per side \(got 0x2\)/);
  assert.throws(() => bitmaps.make(px(65, 2)), /larger than the GPU allows \(64 px\)/);
  assert.throws(() => bitmaps.make({ data: new Uint8Array(31), width: 4, height: 2 }), /needs 32 bytes of RGBA \(got 31\)/);
  assert.throws(() => bitmaps.make({ data: "no", width: 4, height: 2 }), /needs its pixels in data/);
});

test("lo que WebGPU no sabe leer en un navegador pasa por un lienzo, y ya no lo vuelve a intentar", (t) => {
  class VideoFrame {}
  const log = [];
  const had = globalThis.OffscreenCanvas;
  t.after(() => (globalThis.OffscreenCanvas = had));
  globalThis.OffscreenCanvas = class {
    constructor(width, height) {
      Object.assign(this, { width, height });
      log.push(`lienzo ${width}x${height}`);
    }
    getContext() {
      return { canvas: this, clearRect() {}, drawImage: (from) => log.push(`pinta ${from.constructor.name}`) };
    }
  };
  const copyExternalImageToTexture = ({ source }) => {
    log.push(`copia ${source.constructor === VideoFrame ? "VideoFrame" : "lienzo"}`);
    if (source instanceof VideoFrame) throw new TypeError("'source' could not be converted");
  };
  const renderer = Object.assign(Object.create(Renderer.prototype), { device: { queue: { copyExternalImageToTexture } } });
  for (let i = 0; i < 2; i++) renderer.put(new VideoFrame(), {}, false, [8, 4]);
  assert.deepEqual(log, ["copia VideoFrame", "lienzo 8x4", "pinta VideoFrame", "copia lienzo", "pinta VideoFrame", "copia lienzo"]);
});
