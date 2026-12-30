// Tests de lo que se manda al motor: fotogramas sueltos con ids estables, tramos de sonido y errores legibles.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { bitmap, compile, composition, group, image, text, video, transition } from "../compose.mjs";
import { alongTimes, packFrame, ramps, streamId, soundWindow } from "./frame.mjs";
import { describeError } from "./errors.mjs";

const probe = async () => ({ w: 1920, h: 1080 });
const comp = composition({ width: 640, height: 360, fps: 30, durationInFrames: 90 }, ({ frame }) => [
  video({ src: "a.mp4", x: 0, y: 0, width: 960 + frame, height: 540, startFrom: 2, playbackRate: 1.5 }),
  frame > 10 && text({ text: "uno", x: 10, y: 10 }),
  group({ blur: 3 }, [text({ text: "dos", x: 10, y: 10 }), image({ src: "logo.png", x: 0, y: 0, width: 10, height: 10 })]),
]);
const packed = async (frame, stamp = () => "1") => {
  const p = packFrame(await compile(comp, { probe, range: [frame, frame + 1] }), { frame, stamp });
  return { ...p, layout: JSON.parse(`{${p.json},"streams":${JSON.stringify(p.streams)}}`) };
};

test("los ids de un fotograma dependen solo del contenido: lo mismo en otro fotograma es lo mismo para el motor", async () => {
  const [a, b] = [await packed(5), await packed(50)];
  const id = (p, t) => p.layout.scene.texts.find((x) => x.text === t)?.id;
  assert.ok(id(b, "uno") && !id(a, "uno"));
  assert.equal(id(a, "dos"), id(b, "dos"), "aunque antes fuera t0 y ahora t1");
  assert.equal(a.layout.images[0].id, b.layout.images[0].id);
  assert.equal(a.streams[0].id, b.streams[0].id);
  // Los dibujos, también dentro de grupos, apuntan a los ids nuevos.
  const [clip, one, blurred] = b.layout.frames[0].draws;
  assert.equal(clip.source, b.streams[0].id);
  assert.equal(one.id, id(b, "uno"));
  assert.deepEqual(blurred.draws.map((d) => d.id), [id(b, "dos"), b.layout.images[0].id]);
  // El vídeo se pide por el segundo de la fuente que se ve.
  assert.ok(Math.abs(b.streams[0].srcStartSec - (2 + (50 / 30) * 1.5)) < 1e-9);
});

test("un archivo que cambia en el disco tiene otro id", async () => {
  const [a, b] = [await packed(5), await packed(5, (f) => (f === "logo.png" ? "2" : "1"))];
  assert.notEqual(a.layout.images[0].id, b.layout.images[0].id);
  assert.equal(a.streams[0].id, b.streams[0].id);
  assert.deepEqual(a.files.sort(), ["a.mp4", "logo.png"]);
});

test("un LUT que cambia en el disco es otro para el motor, y el filtro que lo usa apunta al nuevo", async () => {
  const one = composition({ width: 64, height: 36, fps: 30, durationInFrames: 9 }, () => [image({ src: "a.png", x: 0, y: 0, width: 9, height: 9, grade: { lut: "cine.cube" } })]);
  const pack = async (version) => {
    const { json, files } = packFrame(await compile(one, { probe, range: [0, 1] }), { frame: 0, stamp: (f) => (f === "cine.cube" ? version : "1") });
    assert.deepEqual(files.sort(), ["a.png", "cine.cube"]);
    const { images, frames } = JSON.parse(`{${json}}`);
    const used = frames[0].draws[0].filters[0].image;
    assert.equal(used, images.find((i) => i.file === "cine.cube").id);
    return used;
  };
  assert.notEqual(await pack("1"), await pack("2"));
});

test("los píxeles de un lienzo se conocen por su archivo, que no es de los que hay que vigilar ni buscar", async () => {
  let made = 0;
  const bitmaps = { begin() {}, find: () => undefined, put: async () => ({ id: "bmp0", file: `/dev/shm/x/${made++}` }), spec: ({ id, file }) => ({ id, file, raw: { width: 1, height: 1 } }) };
  const one = composition({ width: 64, height: 36, fps: 30, durationInFrames: 9 }, () => [bitmap({ x: 0, y: 0, width: 9, height: 9, data: new Uint8Array(4) }), image({ src: "a.png", x: 0, y: 0, width: 9, height: 9 })]);
  const pack = async (frame) => {
    const { json, files } = packFrame(await compile(one, { probe, range: [frame, frame + 1], bitmaps }), { frame, stamp: (f) => (assert.equal(f, "a.png"), "1") });
    assert.deepEqual(files, ["a.png"]);
    return JSON.parse(`{${json}}`);
  };
  const [a, b] = [await pack(0), await pack(1)];
  const pixels = (l) => l.images.find((i) => i.raw);
  assert.deepEqual(pixels(a), { id: a.frames[0].draws[0].id, file: "/dev/shm/x/0", raw: { width: 1, height: 1 } });
  assert.notEqual(pixels(a).id, pixels(b).id);
});

test("streamId distingue el mismo vídeo sin su transparencia, con sus colores tal cual o suave", () => {
  const id = (more) => streamId({ file: "v.webm", rate: 1, srcStartSec: 0, ...more }, { frame: 0, fps: 30, stamp: () => "1" });
  assert.equal(new Set([id({}), id({ opaque: true }), id({ raw: true }), id({ opaque: true, raw: true }), id({ smooth: true })]).size, 5);
});

test("streamId reconoce un plano del layout entero en sus fotogramas sueltos", async () => {
  const whole = await compile(comp, { probe });
  const [s] = whole.streams;
  assert.equal(streamId(s, { frame: s.from, fps: 30, stamp: () => "1" }), (await packed(33)).streams[0].id);
  assert.equal(s.w, 1050, "en el layout entero ya se sabe el tamaño mayor");
});

test("un vídeo que cambia de velocidad es el mismo de un fotograma a otro, y dos del mismo archivo no se confunden", async () => {
  const ramp = (frame, phase) => video({ src: "a.mp4", x: 0, y: 0, width: 960, height: 540, id: `r${phase}`, at: phase + (frame / 30) ** 2 });
  const two = composition({ width: 640, height: 360, fps: 30, durationInFrames: 90 }, ({ frame }) => [ramp(frame, 1), ramp(frame, 9)]);
  const at = async (f) => packFrame(await compile(two, { probe, range: [f, f + 1] }), { frame: f, stamp: () => "1" });
  const [a, b] = [await at(20), await at(21)];
  assert.deepEqual(a.streams.map((s) => s.id), b.streams.map((s) => s.id));
  assert.notEqual(a.streams[0].id, a.streams[1].id);
  assert.deepEqual(b.streams.map((s) => s.times), [[1.49], [9.49]]);
});

test("fotograma a fotograma, un vídeo cuya velocidad cambia se reconoce por el anterior", async () => {
  const stamp = () => "1";
  const pack = async (rate, f) => packFrame(await compile(composition({ width: 640, height: 360, fps: 30, durationInFrames: 90 }, ({ frame }) => video({ src: "a.mp4", x: 0, y: 0, width: 960, height: 540, playbackRate: rate(frame) })), { probe, range: [f, f + 1] }), { frame: f, stamp });
  const [a, b] = [await pack((f) => 1 + f / 20, 20), await pack((f) => 1 + f / 20, 21)];
  assert.notEqual(a.streams[0].id, b.streams[0].id);
  const files = new Set(ramps(a, b));
  assert.deepEqual([...files], ["a.mp4"]);
  const [c, d] = [a, b].map((p) => alongTimes(p, { files, stamp }));
  assert.equal(c.streams[0].id, d.streams[0].id);
  assert.deepEqual(d.streams[0].times, [b.streams[0].srcStartSec]);
  assert.ok(d.json.includes(`"source":"${d.streams[0].id}"`) && !d.json.includes(b.streams[0].id));
  // A velocidad constante no hace falta, y un corte a otro momento del archivo es otro vídeo.
  assert.deepEqual(ramps(await pack(() => 1.5, 20), await pack(() => 1.5, 21)), []);
  assert.deepEqual(ramps(await pack(() => 1, 20), await pack(() => 4, 21)), []);
});

test("los dibujos de una transición también se renombran", async () => {
  const scene = (name) => [text({ text: name, x: 10, y: 10 }), video({ src: `${name}.mp4`, x: 0, y: 0, width: 960, height: 540 })];
  const c = composition({ width: 640, height: 360, fps: 30, durationInFrames: 9 }, () => transition({ effect: "dissolve", progress: 0.5, x: 0, y: 0, width: 640, height: 360 }, scene("a"), scene("b")));
  const { json, streams } = packFrame(await compile(c, { probe, range: [3, 4] }), { frame: 3, stamp: () => "1" });
  const { scene: { texts }, frames: [{ draws: [d] }] } = JSON.parse(`{${json}}`);
  assert.equal(d.kind, "transition");
  assert.deepEqual([d.before, d.after].map((list) => list.map((x) => x.id ?? x.source)), [0, 1].map((k) => [texts[k].id, streams[k].id]));
});

test("soundWindow deja los tramos que suenan entre dos instantes, empezando cerca", () => {
  const audio = { file: "a.mp3", clips: [
    { fromSec: 0, srcStartSec: 1, durationSec: 10, volume: [[0, 0], [10, 1]] },
    { fromSec: 2, srcStartSec: 0, durationSec: 1 },
    { file: "b.mp3", fromSec: 1, srcStartSec: 0, durationSec: 9, rate: 2 },
  ] };
  const w = soundWindow(audio, 4, 6);
  assert.deepEqual(w.clips, [
    // Medio segundo antes: el decodificador necesita algo de carrerilla.
    { fromSec: 3.5, srcStartSec: 4.5, durationSec: 2.5, volume: [[-3.5, 0], [6.5, 1]] },
    // Con la velocidad cambiada, desde su principio: si no, se oirían las uniones.
    { file: "b.mp3", fromSec: 1, srcStartSec: 0, durationSec: 5, rate: 2 },
  ]);
  assert.equal(soundWindow(audio, 20, 22), null);
  assert.equal(soundWindow(null, 0, 2), null);
});

test("soundWindow: con efectos va el tramo entero, y con duck, también lo que suena un poco antes y un poco después", () => {
  const reverb = { fromSec: 0, srcStartSec: 0, durationSec: 3, effects: [{ type: "reverb", decay: 1.5, preDelay: 0.5, mix: 1, damping: 0 }] };
  const audio = { file: "a.mp3", endSec: 30, clips: [reverb] };
  assert.deepEqual(soundWindow(audio, 4, 6), audio, "aún resuena");
  assert.equal(soundWindow(audio, 5, 7), null);
  const duck = { amount: 12, threshold: -40, attack: 0.5, hold: 0.5, release: 1 };
  const voice = (fromSec) => ({ file: "voz.mp3", fromSec, srcStartSec: 0, durationSec: 1 });
  const { clips } = soundWindow({ file: "a.mp3", clips: [{ fromSec: 0, srcStartSec: 0, durationSec: 60, duck }, voice(6.4), voice(7.5), voice(12.4), voice(13)] }, 10, 12);
  assert.deepEqual(clips.slice(1).map((c) => c.fromSec), [7.98, 12.4], "la voz que acabó hace menos de 1,5 s y la que empieza en menos de 0,5");
});

test("describeError da el archivo y la línea del proyecto, con el código de alrededor", async () => {
  const dir = mkdtempSync(join(tmpdir(), "fullgpu-studio-"));
  const file = join(dir, "roto.mjs");
  writeFileSync(file, 'const a = 1;\n\nexport function pinta() {\n  throw new Error("no hay datos");\n}\n');
  const { pinta } = await import(file);
  let e;
  try {
    pinta();
  } catch (err) {
    e = describeError(err);
  }
  assert.deepEqual([e.message, e.file, e.line, e.column], ["no hay datos", file, 4, 9]);
  assert.deepEqual(e.excerpt.map((l) => l.n), [2, 3, 4, 5, 6]);
  assert.equal(e.excerpt[2].text, '  throw new Error("no hay datos");');
  assert.equal(e.stack[0].name, "pinta");

  const { build } = await import("esbuild");
  writeFileSync(file, "const a = (;\n");
  const failed = await build({ entryPoints: [file], write: false, logLevel: "silent" }).catch(describeError);
  assert.deepEqual([failed.message, failed.file, failed.line, failed.column], ["Unexpected \";\"", file, 1, 12]);
  assert.equal(describeError("texto suelto").message, "texto suelto");
});

test("las fuentes van con el fotograma, y un texto tiene otro id si cambia la suya", async () => {
  const layoutOf = (fonts) => ({
    scene: { width: 9, height: 9, fps: 30, texts: [{ id: "t0", text: "a", font: "Uno, Arial" }, { id: "t1", text: "a", font: "Arial" }] },
    streams: [], audio: null, images: [], svgs: [{ id: "s0", svg: "<text font-family='uno'>a</text>" }], frames: [{ draws: [{ kind: "text", id: "t0" }, { kind: "text", id: "t1" }, { kind: "svg", id: "s0" }] }], ...fonts,
  });
  const pack = (fonts, stamp = () => "1") => {
    const { json, files } = packFrame(layoutOf(fonts), { frame: 0, stamp });
    const l = JSON.parse(`{${json}}`);
    return { files, fonts: l.fonts, ids: l.frames[0].draws.map((d) => d.id) };
  };
  const uno = { family: "Uno", file: "/f/uno.woff2", weight: 400 };
  const [none, some, edited, local] = [pack({}), pack({ fonts: [uno] }), pack({ fonts: [uno] }, () => "2"), pack({ fonts: [{ family: "Uno", local: "Uno Regular", weight: 400 }] })];
  assert.deepEqual([some.fonts, some.files, none.fonts, local.files], [[uno], ["/f/uno.woff2"], undefined, []]);
  for (const i of [0, 2]) assert.equal(new Set([none, some, edited, local].map((p) => p.ids[i])).size, 4, `el dibujo ${i} usa la fuente`);
  assert.equal(new Set([none, some, edited, local].map((p) => p.ids[1])).size, 1, "Arial no es de las suyas");
});

test("las imágenes de un relleno y las de detrás de un texto también se renombran", () => {
  const paint = (image) => ({ kind: "paint", rect: [0, 0, 9, 9], image, text: { kind: "text", id: "t0", cx: 0, cy: 0, opacity: 1 } });
  const layout = { scene: { width: 9, height: 9, fps: 30, texts: [{ id: "t0", text: "a" }] }, streams: [], audio: null, images: [{ id: "i0", file: "a.png" }], svgs: [{ id: "s0", svg: "<svg/>" }], frames: [{ draws: [paint("i0"), { kind: "group", draws: [{ kind: "paint", rect: [0, 0, 9, 9], svg: { id: "s0", scale: 1 } }] }] }] };
  const out = JSON.parse(`{${packFrame(layout, { frame: 0, stamp: () => "1" }).json}}`);
  const [a, { draws: [b] }] = out.frames[0].draws;
  assert.deepEqual([a.image, a.text.id, b.svg.id], [out.images[0].id, out.scene.texts[0].id, out.svgs[0].id]);
  assert.notEqual(a.image, "i0");
});
