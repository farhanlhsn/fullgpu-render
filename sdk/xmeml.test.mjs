import { test } from "node:test";
import assert from "node:assert/strict";
import { rateOf, xmeml } from "./xmeml.mjs";

/** Lector de XML mínimo: { name, attrs, children, text }. Falla si las etiquetas no cuadran. */
export function parse(xml) {
  const root = { name: "#", children: [] };
  const open = [root];
  const plain = (s) => s.replace(/&(lt|gt|quot|amp);/g, (_, e) => ({ lt: "<", gt: ">", quot: '"', amp: "&" })[e]);
  for (const [, tag, body] of xml.replace(/<[?!][^>]*>/g, "").matchAll(/<([^>]+)>|([^<]+)/g)) {
    if (body != null) {
      if (body.trim()) open.at(-1).text = plain(body);
    } else if (tag[0] === "/") assert.equal(open.pop().name, tag.slice(1));
    else {
      const [, name, rest] = /^([\w.-]+)(.*?)\/?$/s.exec(tag);
      const node = { name, attrs: Object.fromEntries([...rest.matchAll(/([\w.-]+)="([^"]*)"/g)].map(([, k, v]) => [k, plain(v)])), children: [] };
      open.at(-1).children.push(node);
      if (!tag.endsWith("/")) open.push(node);
    }
  }
  assert.equal(open.length, 1, "etiquetas sin cerrar");
  return root;
}
const all = (n, name) => n.children.flatMap((c) => [...(c.name === name ? [c] : []), ...all(c, name)]);
const at = (n, path) => path.split("/").reduce((x, name) => x?.children.find((c) => c.name === name), n);
const val = (n, path) => at(n, path)?.text;
const effect = (n, id) => all(n, "effect").find((e) => val(e, "effectid") === id);
const param = (n, id) => all(n, "parameter").find((p) => val(p, "parameterid") === id);

const media = { path: "/tmp/my film & co/clip 1.mp4", name: "clip 1.mp4", fps: 25, seconds: 40, w: 1280, h: 720, channels: 2 };
const clip = { name: "clip 1.mp4", kind: "video", media, from: 0, to: 90, start: 2, rate: 1, scale: 1.5, center: [0, 0], rotation: 0, crop: null, opacity: 1 };
const sequence = (over = {}) => ({ name: "Promo <1>", width: 1920, height: 1080, fps: 30, frames: 300, video: [[clip]], audio: [], ...over });
const read = (over) => at(parse(xmeml(sequence(over))), "xmeml/sequence");

test("rateOf: enteros y las tasas de televisión", () => {
  assert.deepEqual(rateOf(30), { timebase: 30, ntsc: false });
  assert.deepEqual(rateOf(30000 / 1001), { timebase: 30, ntsc: true });
  assert.deepEqual(rateOf(23.976), { timebase: 24, ntsc: true });
  assert.deepEqual(rateOf(59.94), { timebase: 60, ntsc: true });
  assert.equal(rateOf(12.5), null);
});

test("la secuencia dice su tamaño, sus fotogramas por segundo y lo que dura", () => {
  const s = read({ fps: 29.97 });
  assert.equal(val(s, "name"), "Promo <1>");
  assert.deepEqual([val(s, "duration"), val(s, "rate/timebase"), val(s, "rate/ntsc")], ["300", "30", "TRUE"]);
  const look = at(s, "media/video/format/samplecharacteristics");
  assert.deepEqual([val(look, "width"), val(look, "height"), val(look, "pixelaspectratio")], ["1920", "1080", "square"]);
  assert.throws(() => xmeml(sequence({ fps: 12.5 })), /frames per second/);
});

test("un plano: dónde está, qué trozo del archivo es y el archivo", () => {
  const [c] = all(read(), "clipitem");
  assert.deepEqual(["start", "end", "in", "out", "duration"].map((k) => val(c, k)), ["0", "90", "60", "150", "1200"]);
  assert.equal(val(c, "pproTicksIn"), String(2 * 254016000000));
  const file = at(c, "file");
  assert.equal(val(file, "pathurl"), "file://localhost/tmp/my%20film%20&%20co/clip%201.mp4");
  assert.deepEqual([val(file, "rate/timebase"), val(file, "duration")], ["25", "1000"]);
  assert.deepEqual([val(file, "media/video/samplecharacteristics/width"), val(file, "media/audio/channelcount")], ["1280", "2"]);
});

test("la segunda vez, el archivo es solo su id", () => {
  const files = all(read({ video: [[clip, { ...clip, from: 90, to: 120 }]] }), "file");
  assert.equal(files[0].attrs.id, files[1].attrs.id);
  assert.equal(files[1].children.length, 0);
});

test("posición: la fracción del tamaño del vídeo que se aparta del centro, y la ampliación, en %", () => {
  const [c] = all(read({ video: [[{ ...clip, center: [-85, 36], scale: 0.5, rotation: 12 }]] }), "clipitem");
  const motion = effect(c, "basic");
  assert.equal(val(param(motion, "scale"), "value"), "50");
  assert.equal(val(param(motion, "rotation"), "value"), "12");
  assert.ok(Math.abs(Number(val(param(motion, "center"), "value/horiz")) - -85 / 1280) < 1e-6);
  assert.ok(Math.abs(Number(val(param(motion, "center"), "value/vert")) - 36 / 720) < 1e-6);
  // Lo que ya es así por defecto no se dice.
  assert.equal(effect(all(read({ video: [[{ ...clip, scale: 1 }]] }), "clipitem")[0], "basic"), undefined);
});

test("los keyframes cuentan desde el principio del archivo, como la entrada", () => {
  const [c] = all(read({ video: [[{ ...clip, from: 30, to: 90, opacity: [[30, 0], [40, 1]], scale: [[30, 1], [89, 2]] }]] }), "clipitem");
  const keys = (id, p) => all(param(effect(c, id), p), "keyframe").map((k) => [val(k, "when"), val(k, "value")]);
  assert.deepEqual(keys("opacity", "opacity"), [["60", "0"], ["70", "100"]]);
  assert.deepEqual(keys("basic", "scale"), [["60", "100"], ["119", "200"]]);
});

test("un recorte, en % de cada lado", () => {
  const crop = effect(all(read({ video: [[{ ...clip, crop: [0.25, 0, 0.1, 0] }]] }), "clipitem")[0], "crop");
  assert.deepEqual(["left", "top", "right", "bottom"].map((k) => val(param(crop, k), "value")), ["25", "0", "10", "0"]);
});

test("a otra velocidad, la entrada cuenta en fotogramas ya acelerados", () => {
  const [c] = all(read({ video: [[{ ...clip, rate: 2 }]] }), "clipitem");
  assert.equal(val(param(effect(c, "timeremap"), "speed"), "value"), "200");
  assert.deepEqual(["in", "out", "duration"].map((k) => val(c, k)), ["30", "120", "600"]);
  assert.deepEqual(["pproTicksIn", "pproTicksOut"].map((k) => Number(val(c, k)) / 254016000000), [2, 8]);
});

test("un fundido encadenado: los dos planos llegan hasta el final de la transición", () => {
  const track = at(read({ video: [[{ ...clip, to: 100 }, { ...clip, from: 90, to: 200, dissolve: 10 }]] }), "media/video/track");
  assert.deepEqual(track.children.slice(0, 3).map((c) => c.name), ["clipitem", "transitionitem", "clipitem"]);
  const [a, t, b] = track.children;
  assert.deepEqual([val(a, "start"), val(a, "end"), val(a, "in"), val(a, "out")], ["0", "-1", "60", "160"]);
  assert.deepEqual([val(t, "start"), val(t, "end"), val(t, "alignment"), val(t, "effect/name")], ["90", "100", "center", "Cross Dissolve"]);
  assert.deepEqual([val(b, "start"), val(b, "end"), val(b, "in")], ["-1", "200", "60"]);
});

test("una imagen fija y una capa con transparencia", () => {
  const png = { path: "/x/a.png", name: "a.png", still: true, w: 1920, h: 1080, alpha: true };
  const [c] = all(read({ video: [[{ ...clip, kind: "still", media: png, from: 10, to: 60, start: 0, scale: 1 }]] }), "clipitem");
  assert.deepEqual([val(c, "stillframe"), val(c, "alphatype"), val(c, "in"), val(c, "out")], ["TRUE", "straight", "0", "50"]);
  assert.equal(at(c, "file/media/audio"), undefined);
});

test("el sonido: un par de pistas por cada estéreo, su volumen y unido a su vídeo", () => {
  const sound = { name: "clip 1.mp4", kind: "sound", media, from: 0, to: 90, start: 2, rate: 1, volume: [[0, 0], [30, 0.5]], linked: clip };
  const mono = { ...sound, linked: undefined, media: { path: "/x/voz.wav", name: "voz.wav", seconds: 3, channels: 1 }, volume: 1 };
  const s = read({ audio: [[sound], [mono]] });
  const tracks = at(s, "media/audio").children.filter((c) => c.name === "track");
  assert.deepEqual(tracks.map((t) => [t.attrs.premiereTrackType, t.attrs.currentExplodedTrackIndex]), [["Stereo", "0"], ["Stereo", "1"], ["Mono", "0"]]);
  assert.deepEqual(tracks.map((t) => val(at(t, "clipitem"), "sourcetrack/trackindex")), ["1", "2", "1"]);
  const level = param(effect(tracks[0], "audiolevels"), "level");
  assert.deepEqual(all(level, "keyframe").map((k) => [val(k, "when"), val(k, "value")]), [["60", "0"], ["90", "0.5"]]);
  assert.equal(effect(tracks[2], "audiolevels"), undefined);
  // Los tres se nombran entre sí.
  const ids = all(s, "clipitem").slice(0, 3).map((c) => c.attrs.id);
  assert.equal(new Set(ids).size, 3);
  for (const c of all(s, "clipitem").slice(0, 3)) assert.deepEqual(all(c, "linkclipref").map((l) => l.text), ids);
  // El de voz no tiene imagen.
  assert.equal(at(all(tracks[2], "file")[0], "media/video"), undefined);
});

test("el código de tiempo del archivo, si lo tiene", () => {
  const [c] = all(read({ video: [[{ ...clip, media: { ...media, timecode: "01:00:00:10" } }]] }), "clipitem");
  assert.deepEqual([val(c, "file/timecode/string"), val(c, "file/timecode/frame"), val(c, "file/timecode/displayformat")], ["01:00:00:10", "90010", "NDF"]);
});
