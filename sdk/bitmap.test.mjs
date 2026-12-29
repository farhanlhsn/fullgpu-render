// Tests de los mapas de bits que calcula JS: el almacén de archivos y su paso por compile().
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { bitmapStore } from "./bitmap.mjs";
import { bitmap, compile, composition, group, video } from "./compose.mjs";

const dir = mkdtempSync(join(tmpdir(), "fullgpu-bitmap-test-"));
test.after(() => rmSync(dir, { recursive: true, force: true }));
const store = (opts) => bitmapStore({ dir, ...opts });
const px = (v, n = 4) => new Uint8Array(n * 4).fill(v);
const comp = (render, durationInFrames = 4) => composition({ width: 100, height: 50, fps: 30, durationInFrames }, render);
const box = { x: 1, y: 2, width: 2, height: 2 };

test("cada mapa de bits es un archivo de píxeles que el motor puede borrar, y el layout solo lleva su ruta", async () => {
  const bitmaps = store();
  const out = await compile(comp(({ frame }) => group({ scale: 2, opacity: 0.5 }, bitmap({ ...box, data: px(frame), radius: 1 }))), { bitmaps });
  assert.deepEqual(out.frames[1].draws, [{ kind: "image", id: "bmp1", quad: [2, 4, 4, 4], radius: 2, opacity: 0.5 }]);
  assert.deepEqual(out.images[1], { id: "bmp1", file: join(bitmaps.dir, "bmp1"), raw: { width: 2, height: 2 }, temp: true });
  assert.deepEqual([...readFileSync(out.images[3].file)], [...px(3)]);
  const at = bitmaps.dir;
  bitmaps.dispose();
  assert.ok(!existsSync(at));
});

test("el mismo contenido en fotogramas seguidos es uno solo; tras un hueco se manda otra vez, porque el motor ya lo soltó", async () => {
  const bitmaps = store();
  const values = [7, 7, 8, 7];
  const out = await compile(comp(({ frame }) => [bitmap({ ...box, data: px(values[frame]) }), bitmap({ ...box, data: px(values[frame]) })]), { bitmaps });
  assert.deepEqual(out.frames.map((f) => f.draws.map((d) => d.id)), [["bmp0", "bmp0"], ["bmp0", "bmp0"], ["bmp1", "bmp1"], ["bmp2", "bmp2"]]);
  assert.equal(out.images.length, 3);
  bitmaps.dispose();
});

test("con key repetida ni se piden los píxeles; data puede ser asíncrona y decir su tamaño y su formato", async () => {
  const bitmaps = store();
  const [asked, released] = [[], []];
  const data = (k) => async () => {
    asked.push(k);
    return { data: px(k, 6).buffer, width: 1, height: 2, stride: 12, premultiplied: true, p3: true, release: () => released.push(k) };
  };
  const out = await compile(comp(({ frame }) => bitmap({ ...box, key: `k${frame >> 1}`, data: data(frame >> 1) })), { bitmaps });
  assert.deepEqual([asked, released], [[0, 1], [0, 1]]);
  assert.deepEqual(out.images.map((i) => i.raw), Array(2).fill({ width: 1, height: 2, stride: 12, premultiplied: true, p3: true }));
  assert.deepEqual(out.frames.map((f) => f.draws[0].id), ["bmp0", "bmp0", "bmp1", "bmp1"]);
  bitmaps.dispose();
});

test("lo que no se ve no se calcula, y los fotogramas salen en orden aunque sus píxeles tarden", async () => {
  const bitmaps = store();
  const parts = [];
  let running = 0;
  let most = 0;
  const slow = (frame) => async () => {
    most = Math.max(most, ++running);
    await new Promise((r) => setTimeout(r, 12 - frame));
    running--;
    return px(frame);
  };
  await compile(comp(({ frame }) => [bitmap({ ...box, data: slow(frame) }), bitmap({ ...box, opacity: 0, data: () => assert.fail("no se ve") })], 10), { bitmaps, sink: async (p) => void parts.push(p) });
  const ids = parts.flatMap((p) => p.frames ?? []).map((f) => f.draws[0].id);
  assert.deepEqual(ids, Array.from({ length: 10 }, (_, i) => `bmp${i}`));
  parts.forEach((p, i) => p.frames?.forEach((f) => assert.ok(parts.slice(0, i + 1).some((q) => q.images?.some((g) => g.id === f.draws[0].id)), "la imagen llega antes o con su fotograma")));
  assert.ok(most > 1 && most <= 4, `${most} a la vez`);
  bitmaps.dispose();
});

test("con demasiado por leer se espera a que el motor lea, y un vídeo a medias no lo bloquea", async () => {
  const one = px(0, 100).length;
  const bitmaps = store({ limit: 4 * one });
  const got = [];
  let peak = 0;
  const render = ({ frame }) => [video({ src: "v.mp4", x: 0, y: 0, width: 10, height: 10 }), bitmap({ x: 0, y: 0, width: 10, height: 10, data: px(frame, 100) })];
  // El motor de mentira lee al cabo de un rato lo que usa cada fotograma que le llega.
  const files = new Map();
  const sink = async (p) => {
    p.images?.forEach((i) => files.set(i.id, i.file));
    peak = Math.max(peak, readdirSync(bitmaps.dir ?? dir).length);
    for (const f of p.frames ?? []) {
      got.push(f);
      setTimeout(() => rmSync(files.get(f.draws.at(-1).id), { force: true }), 3);
    }
  };
  const streams = [];
  await compile(comp(render, 30), { bitmaps, probe: async () => ({ w: 640, h: 480 }), sink: async (p) => (streams.push(...(p.streams ?? [])), sink(p)) });
  assert.equal(got.length, 30);
  assert.ok(peak <= 5, `${peak} archivos a la vez`);
  assert.deepEqual([streams.length, streams[0].w, streams[0].h], [1, 640, 480], "el plano se decide antes, a su tamaño completo");
  bitmaps.dispose();
});

test("si el motor se cierra mientras se espera, sale su error; y un error al calcular corta el render", async () => {
  const bitmaps = store({ limit: 100 });
  let calls = 0;
  const dead = async (p) => {
    if (Object.keys(p).length === 0 || calls++ > 50) throw new Error("The engine exited with code 3");
  };
  await assert.rejects(compile(comp(({ frame }) => bitmap({ x: 0, y: 0, width: 10, height: 10, data: px(frame, 100) }), 100), { bitmaps, sink: dead }), /code 3/);
  await assert.rejects(compile(comp(() => bitmap({ ...box, data: async () => Promise.reject(new Error("no hay GPU")) })), { bitmaps }), /no hay GPU/);
  await assert.rejects(compile(comp(() => bitmap({ ...box, data: px(0, 3) })), { bitmaps }), /2x2 needs 16 bytes of RGBA \(got 12\)/);
  await assert.rejects(compile(comp(() => bitmap({ ...box })), { bitmaps }), /needs its pixels in data/);
  bitmaps.dispose();
});

test("discard calcula los píxeles pero no escribe nada", async () => {
  const bitmaps = store({ discard: true });
  const out = await compile(comp(({ frame }) => bitmap({ ...box, data: px(frame) })), { bitmaps });
  assert.equal(out.images.length, 4);
  assert.equal(bitmaps.dir, null);
});

test("al acabar el proceso no quedan archivos, tampoco con una señal ni los de un proceso muerto", { skip: process.platform === "win32" && "necesita señales" }, () => {
  const base = mkdtempSync(join(tmpdir(), "fullgpu-bitmap-exit-"));
  const code = (end) => `
    import { bitmapStore } from ${JSON.stringify(new URL("./bitmap.mjs", import.meta.url).href)};
    const s = bitmapStore({ dir: ${JSON.stringify(base)} });
    s.begin(0);
    await s.put({ data: new Uint8Array(4), width: 1, height: 1 });
    ${end}`;
  for (const [end, want] of [["", { status: 0, signal: null }], ["process.kill(process.pid, 'SIGTERM'); setInterval(() => {}, 100);", { status: null, signal: "SIGTERM" }]]) {
    const { status, signal } = spawnSync(process.execPath, ["--input-type=module", "-e", code(end)]);
    assert.deepEqual({ status, signal }, want);
    assert.deepEqual(readdirSync(base), []);
  }
  // Lo de un proceso que ya no existe lo borra el siguiente que use la carpeta por defecto.
  const at = existsSync("/dev/shm") ? "/dev/shm" : tmpdir();
  const stale = join(at, "fullgpu-bitmaps-4194999-0");
  mkdirSync(stale, { recursive: true });
  const s = bitmapStore();
  s.begin(0);
  return s.put({ data: px(1, 1), width: 1, height: 1 }).then(() => {
    s.dispose();
    assert.ok(!existsSync(stale));
    rmSync(base, { recursive: true });
  });
});
