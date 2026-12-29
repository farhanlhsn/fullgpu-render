import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, truncateSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, beforeEach, test } from "node:test";
import { sourceTime } from "./effect-chain.mjs";
import { resetEnv, setWarn } from "./env.mjs";
import { videoFrame, videoStill } from "./frames.mjs";
import { pixelsOfImage } from "./image.mjs";
import { decodeArgs, frameAt, lookOf, parseSource, rational, reason, toneMap, untrue } from "./source.mjs";

const parse = (track, format = {}) => parseSource({ streams: [{ index: 0, codec_type: "video", codec_name: "h264", pix_fmt: "yuv420p", width: 64, height: 36, ...track }], format });

// ---------- Lo que se lee del archivo: los mismos casos que native/src/source.rs ----------

test("sin etiquetas es BT.709 de rango limitado; las etiquetas mandan, salvo en MJPEG", () => {
  const colors = (track) => (({ matrix, fullRange, light, wide }) => [matrix, fullRange, light, wide])(parse(track));
  assert.deepEqual(colors({}), ["bt709", false, "sdr", false]);
  assert.deepEqual(colors({ color_space: "smpte170m" }), ["bt601", false, "sdr", false]);
  assert.deepEqual(colors({ color_space: "bt470bg", color_range: "pc" }), ["bt601", true, "sdr", false]);
  assert.deepEqual(colors({ pix_fmt: "yuvj420p", codec_name: "mjpeg", color_space: "bt709" }), ["bt601", true, "sdr", false]);
  assert.deepEqual(colors({ color_space: "bt2020nc", color_transfer: "arib-std-b67", color_primaries: "bt2020" }), ["bt2020", false, "hlg", true]);
  assert.deepEqual(colors({ color_space: "bt2020nc", color_transfer: "smpte2084" }), ["bt2020", false, "pq", true]);
  assert.deepEqual(colors({ color_space: "bt2020nc", color_primaries: "bt709" }), ["bt2020", false, "sdr", false]);
});

test("lee los giros, los espejos y la forma de los píxeles", () => {
  const of = (a, b, c, d) => {
    const { turn, width, height } = parse({ side_data_list: [{ rotation: b ? 90 : 0, displaymatrix: `\n00000000: ${a} ${b} 0\n00000001: ${c} ${d} 0\n00000002: 0 0 1073741824\n` }] });
    return [turn, width, height];
  };
  const one = 65536;
  assert.deepEqual(of(one, 0, 0, one), [[1, 0, 0, 1], 64, 36]);
  assert.deepEqual(of(0, one, -one, 0), [[0, 1, -1, 0], 36, 64]);
  assert.deepEqual(of(-one, 0, 0, one), [[-1, 0, 0, 1], 64, 36], "espejo");
  assert.deepEqual(parse({ side_data_list: [{ displaymatrix: "0: 46341 46341 0\n1: -46341 46341 0" }] }).turn, [1, 0, 0, 1], "a 45° no se gira");
  assert.deepEqual([parse({ sample_aspect_ratio: "16:11" }).width, parse({ sample_aspect_ratio: "1:2" }).height], [93, 72]);
});

test("reconoce la transparencia, y con qué se decodifica", () => {
  const vp9 = parse({ codec_name: "vp9", tags: { ALPHA_MODE: "1" } });
  assert.deepEqual([vp9.alpha, vp9.decoder], [true, "libvpx-vp9"]);
  const flat = lookOf(vp9, { transparent: false });
  assert.deepEqual([flat.alpha, flat.decoder], [false, null]);
  assert.ok(parse({ codec_name: "prores", pix_fmt: "yuva444p12le" }).alpha && !parse({ pix_fmt: "gbrp" }).alpha);
});

test("elige la primera pista que no es una carátula", () => {
  const video = (index, attached_pic) => ({ index, codec_type: "video", codec_name: "h264", pix_fmt: "yuv420p", width: 2, height: 2, disposition: { attached_pic } });
  assert.equal(parseSource({ streams: [video(0, 1), { index: 1, codec_type: "audio" }, video(2, 0), video(3, 0)] }).track, 2);
  assert.equal(parseSource({ streams: [video(0, 1)] }), null);
});

test("sabe dónde acaba la pista y qué colores no convierte", () => {
  assert.equal(parse({ start_time: "0.5", duration: "4.0" }).end, 4.5);
  assert.equal(parse({ start_time: "5.5", tags: { DURATION: "00:00:09.000000000" } }, { start_time: "5.0" }).end, 4);
  assert.equal(parse({}).end, null);
  assert.equal(untrue(parse({ color_transfer: "smpte2084" })), null);
  assert.match(untrue(parse({ side_data_list: [{ dv_profile: 5 }] })), /Dolby Vision/);
  const hlg = parse({ pix_fmt: "yuva444p12le", color_transfer: "arib-std-b67" });
  assert.match(untrue(hlg), /transparency/);
  assert.equal(untrue(lookOf(hlg, { transparent: false })), null);
});

test("resume lo que dice ffmpeg", () => {
  assert.equal(reason("/a/b.mp4: Invalid data found when processing input", "/a/b.mp4"), "Invalid data found when processing input");
  assert.equal(reason("[vist#0:0/h264 @ 0x5] [dec:h264 @ 0x6] Decoding error"), "Decoding error");
  assert.equal(reason(undefined), "no reason given");
});

// ---------- Los tiempos: como en native/src/ffmpeg.rs ----------

test("se ve el último fotograma que ya ha empezado", () => {
  assert.deepEqual([0, 0.0399, 0.04, 1, -3].map((t) => frameAt(t, 25)), [0, 0, 1, 25, 0]);
  assert.equal(frameAt(100 / (30000 / 1001), 30000 / 1001), 100, "aunque el redondeo se quede corto");
  // Los mismos casos que `frame_at` en native/src/source.rs: un vídeo se ve igual en un lienzo y fuera de él.
  assert.deepEqual([1, 1.05, 1.07, 1.3, -1].map((t) => frameAt(t, 25)), [25, 26, 26, 32, 0]);
  assert.deepEqual([1, 1.001, 2.002].map((t) => frameAt(t, 30000 / 1001)), [29, 30, 60]);
  assert.deepEqual([30, 29.97, 30000 / 1001, 23.976, 12.5, 10 / 3].map(rational), [[30, 1], [30000, 1001], [30000, 1001], [24000, 1001], [25, 2], [3333, 1000]]);
});

test("los contenedores sin índice se leen desde antes, y los que cuentan fotogramas desde uno entero", () => {
  const args = (track, format, at) => decodeArgs("x", parse(track, format), { at, fps: 30 });
  const seek = (list) => Number(list[list.indexOf("-ss") + 1]);
  assert.equal(seek(args({ time_base: "1/90000" }, {}, 12)), 12);
  const ts = args({ time_base: "1/90000", start_time: "1.5" }, { format_name: "mpegts", start_time: "1" }, 12);
  assert.equal(seek(ts), 1.5);
  assert.match(ts.join(" "), /setpts=\(PTS-600-10\/TB\)\/1,/);
  assert.equal(seek(args({ time_base: "1/25" }, {}, 1.05)).toFixed(4), "1.0400");
});

// ---------- Los colores ----------

test("el blanco SDR y los grises no cambian de tono al pasar de HDR o de BT.2020", () => {
  const eight = (v, s) => Math.round(255 * Math.min(1, toneMap([v, v, v], s)[1]));
  assert.equal(eight(0.5, { light: "sdr", wide: true }), 128);
  // 203 nits, el blanco de un vídeo SDR, queda a la mitad de luz, como en Chrome.
  assert.equal(eight(0.5807, { light: "pq", wide: true }), 186);
  assert.equal(eight(0.75, { light: "hlg", wide: true }), 186);
  assert.equal(eight(1, { light: "pq", wide: true }), 255);
});

// ---------- Con ffmpeg ----------

const skip = spawnSync("ffmpeg", ["-version"]).status === 0 ? false : "falta ffmpeg";
let dir;
let said;
before(() => (dir = mkdtempSync(join(tmpdir(), "fullgpu-frames-"))));
after(() => rmSync(dir, { recursive: true, force: true }));
beforeEach(() => {
  resetEnv({ mediaRoot: dir });
  setWarn((message) => said.add(message));
  said = new Set();
});
const make = (name, source, ...args) => {
  execFileSync("ffmpeg", ["-v", "error", "-y", "-f", "lavfi", "-i", source, ...args, join(dir, name)]);
  return name;
};
const near = (got, want, by) => assert.ok(got.length === want.length && got.every((v, i) => Math.abs(v - want[i]) <= by), `${got} no es ${want}`);
/** Color de un punto de un fotograma. */
const at = ({ data, width }, x, y) => [...data.subarray((y * width + x) * 4, (y * width + x) * 4 + 4)];
/** Un color liso, con sus etiquetas. */
const flat = (y, u, v, { format = "yuv420p", alpha, tags } = {}) => `color=black:s=64x64:r=30:d=0.2,format=${format},geq=lum=${y}:cb=${u}:cr=${v}${alpha ? `:a='${alpha}'` : ""}${tags ? `,setparams=${tags}` : ""}`;
const pace = { fps: 30 };

test("videoFrame() da los colores de cada matriz, rango y curva", { skip }, async () => {
  const green = async (name, ...args) => at(await videoFrame(make(name, ...args, "-c:v", "ffv1"), 0, pace), 32, 32);
  near(await green("a709.mkv", flat(173, 42, 26)), [0, 255, 0, 255], 4);
  near(await green("a601.mkv", flat(145, 54, 34, { tags: "colorspace=smpte170m:range=tv" })), [0, 255, 0, 255], 4);
  near(await green("full.mkv", flat(150, 44, 21, { tags: "colorspace=bt470bg:range=pc" })), [0, 255, 0, 255], 4);
  // PQ de 203 nits en 10 bits: 64 + 876 * 0.5807.
  const pq = make("pq.mp4", flat(573, 512, 512, { format: "yuv420p10le", tags: "colorspace=bt2020nc:color_primaries=bt2020:color_trc=smpte2084:range=tv" }), "-c:v", "libx265", "-x265-params", "log-level=error:lossless=1");
  near(at(await videoFrame(pq, 0, pace), 32, 32), [185, 185, 185, 255], 2);
  near(at(await videoFrame(pq, 0, { ...pace, toneMapped: false }), 32, 32), [148, 148, 148, 255], 2);
});

test("videoFrame() repite el color de los 4:2:2, sin mezclarlo con el de al lado", { skip }, async () => {
  const pairs = "nullsrc=s=64x64:r=30:d=0.2,format=yuv422p,geq=lum=63:cb=102:cr='if(mod(X,2),128,240)'";
  const frame = await videoFrame(make("pairs.mkv", pairs, "-c:v", "ffv1"), 0, pace);
  const red = (x) => at(frame, x, 20)[0];
  assert.ok(red(20) > 240 && red(21) > 240 && red(22) < 70 && red(23) < 70, String([20, 21, 22, 23].map(red)));
});

test("videoFrame() endereza los vídeos girados o en espejo, y estira los de píxeles alargados", { skip }, async () => {
  make("base.mp4", "color=blue:s=64x32:r=30:d=0.2,drawbox=0:0:16:16:red:fill", "-c:v", "libx264", "-pix_fmt", "yuv420p", "-qp", "0");
  const turned = (name, ...how) => (execFileSync("ffmpeg", ["-v", "error", "-y", ...how, "-i", join(dir, "base.mp4"), "-c", "copy", join(dir, name)]), name);
  const red = async (name) => {
    const frame = await videoFrame(name, 0, pace);
    const { width: w, height: h } = frame;
    const corners = { "arriba izquierda": [4, 4], "arriba derecha": [w - 5, 4], "abajo izquierda": [4, h - 5], "abajo derecha": [w - 5, h - 5] };
    return [w, h, ...Object.keys(corners).filter((k) => at(frame, ...corners[k])[0] > 200)];
  };
  assert.deepEqual(await red("base.mp4"), [64, 32, "arriba izquierda"]);
  assert.deepEqual(await red(turned("r90.mp4", "-display_rotation", "90")), [32, 64, "abajo izquierda"]);
  assert.deepEqual(await red(turned("r180.mp4", "-display_rotation", "180")), [64, 32, "abajo derecha"]);
  assert.deepEqual(await red(turned("r270.mp4", "-display_rotation", "270")), [32, 64, "arriba derecha"]);
  assert.deepEqual(await red(turned("mirror.mp4", "-display_hflip")), [64, 32, "arriba derecha"]);
  // Girado y en espejo, donde lo deja ffmpeg cuando lo endereza él.
  assert.deepEqual(await red(turned("both.mp4", "-display_rotation", "90", "-display_hflip")), [32, 64, "abajo derecha"]);
  assert.deepEqual(await red(turned("both2.mp4", "-display_rotation", "90", "-display_vflip")), [32, 64, "arriba izquierda"]);
  assert.deepEqual(await red(make("sar.mp4", "color=blue:s=64x32:r=30:d=0.2,drawbox=0:0:16:16:red:fill,setsar=2", "-c:v", "libx264", "-pix_fmt", "yuv420p")), [128, 32, "arriba izquierda"]);
});

test("videoFrame() da la transparencia premultiplicada, o la quita", { skip }, async () => {
  const half = flat(63, 102, 240, { format: "yuva444p", alpha: "if(lt(X,32),128,0)" });
  for (const name of [make("a.webm", half, "-c:v", "libvpx-vp9", "-pix_fmt", "yuva420p", "-lossless", "1"), make("a.mov", half, "-c:v", "prores_ks", "-profile:v", "4444", "-pix_fmt", "yuva444p10le")]) {
    const frame = await videoFrame(name, 0, pace);
    assert.equal(pixelsOfImage(frame).premultiplied, true);
    near(at(frame, 8, 32), [128, 0, 0, 128], 3);
    near(at(frame, 56, 32), [0, 0, 0, 0], 1);
    const opaque = await videoFrame(name, 0, { ...pace, transparent: false });
    near(at(opaque, 8, 32), [255, 0, 0, 255], 6);
  }
});

// Cada fotograma es un gris: 8 veces su número.
const steps = (name, rate, seconds, ...args) => make(name, `color=black:s=16x16:r=${rate}:d=${seconds},format=gray,geq=lum='N*8'`, ...args, "-c:v", "ffv1");
const shown = async (name, time, options) => Math.round((await videoFrame(name, time, options)).data[0] / 8);

test("videoFrame() da el fotograma que se ve a otros fps, a otra velocidad y con fotogramas de distinta duración", { skip }, async () => {
  steps("s25.mkv", 25, 1);
  const seen = async (rate, count, from = 0) => {
    const all = [];
    for (let i = 0; i < count; i++) all.push(await shown("s25.mkv", from + (i * rate) / 30, { fps: 30, rate }));
    return all;
  };
  assert.deepEqual(await seen(1, 8), [0, 0, 1, 2, 3, 4, 5, 5]);
  assert.deepEqual(await seen(2, 5, 0.2), [5, 6, 8, 10, 11]);
  assert.deepEqual(await seen(0.5, 5), [0, 0, 0, 1, 1]);
  steps("vfr.mkv", 25, 1, "-vf", "select='not(mod(n,5))+eq(n,7)'", "-fps_mode", "vfr");
  const vfr = [];
  for (let f = 0; f < 12; f++) vfr.push(await shown("vfr.mkv", f / 25, { fps: 25 }));
  assert.deepEqual(vfr, [0, 0, 0, 0, 0, 5, 5, 7, 7, 7, 10, 10]);
});

test("videoFrame() sigue a varios que piden el mismo vídeo a la vez, y a uno que cambia de velocidad", { skip }, async () => {
  steps("s30.mkv", 30, 1);
  for (let f = 0; f < 6; f++) assert.deepEqual(await Promise.all([f, f + 12, f].map((n) => shown("s30.mkv", n / 30, pace))), [f, f + 12, f]);
  assert.equal(await shown("s30.mkv", 3 / 30, pace), 3, "hacia atrás");
  assert.equal(await shown("s30.mkv", 20 / 30, pace), 20, "un salto");
  let time = 0;
  for (let f = 0; f < 12; f++) {
    const rate = 0.5 + f / 6;
    assert.equal(await shown("s30.mkv", time, { fps: 30, rate }), frameAt(time, 30), `en ${time}`);
    time += rate / 30;
  }
});

test("sourceTime() da a un lienzo el momento de un vídeo que cambia de velocidad, o que se ve un poco antes", { skip }, async () => {
  steps("n25.mkv", 25, 1.2);
  const seen = (media, now) => shown("n25.mkv", sourceTime(media, now, 30), { fps: 30, rate: media.rate });
  const steady = { start: 3, startFromSec: 0.4, rate: 2 };
  assert.deepEqual([await seen(steady, 3), await seen(steady, 4), await seen(steady, 6)], [10, 11, 15]);
  const out = [];
  for (const at of [0.05, 0.1, 0.27, 0.65, 0.5]) out.push(await seen({ start: 0, startFromSec: 9, at, rate: at }, 0));
  assert.deepEqual(out, [1, 2, 6, 16, 12], "`at` manda");
  // Un milisegundo de margen (`slack`) no se salta el que está empezando, tampoco al principio.
  const near = { start: 0, startFromSec: 0, slack: 0.001, rate: 1 };
  assert.deepEqual([await seen(near, 0), await seen(near, 1), await seen(near, 6), await seen(near, 30)], [0, 0, 5, 25]);
});

test("videoFrame() avisa de los archivos dañados o cortados, y falla con los que no se pueden leer", { skip }, async () => {
  steps("short.mkv", 30, 0.5);
  assert.equal(await shown("short.mkv", 9, pace), 14, "después del final queda el último");
  assert.deepEqual([...said], []);

  const noise = ["-c:v", "libx264", "-pix_fmt", "yuv420p", "-movflags", "+faststart"];
  make("cut.mp4", "testsrc2=s=128x72:r=30:d=2", ...noise);
  const whole = readFileSync(join(dir, "cut.mp4"));
  truncateSync(join(dir, "cut.mp4"), Math.floor(whole.length / 2));
  for (const time of [0, 1.9]) await videoFrame("cut.mp4", time, { fps: 2 });
  for (let f = 0; f < 60; f += 6) await videoFrame("cut.mp4", f / 30, { fps: 5 });
  assert.ok([...said].some((m) => /^cut\.mp4 is cut short: it ends at [01]\.\d s of the 2\.0 s it declares, and its last picture stays on screen$/.test(m)), [...said].join("\n"));

  said.clear();
  const bad = Buffer.from(whole);
  for (let i = Math.floor(bad.length * 0.4); i < bad.length; i += 97) bad[i] ^= 0xff;
  writeFileSync(join(dir, "bad.mp4"), bad);
  for (let f = 0; f < 60; f += 6) await videoFrame("bad.mp4", f / 30, { fps: 5 });
  assert.ok([...said].some((m) => m.startsWith("bad.mp4 is damaged, so some of its pictures may be wrong: ")), [...said].join("\n"));

  writeFileSync(join(dir, "text.mp4"), "no es un vídeo");
  await assert.rejects(videoFrame("text.mp4", 0, pace), /could not read the video .*text\.mp4: Invalid data found/);
  make("sound.m4a", "sine=d=0.2");
  await assert.rejects(videoFrame("sound.m4a", 0, pace), /sound\.m4a has no video track/);
});

test("videoStill() es el mismo fotograma, en un PNG", { skip }, async () => {
  const pixels = async (...args) => [...execFileSync("ffmpeg", ["-v", "error", "-i", await videoStill(...args), "-pix_fmt", "rgba", "-f", "rawvideo", "-"])];
  steps("still.mkv", 25, 1);
  assert.equal(Math.round((await pixels(join(dir, "still.mkv"), 0.39))[0] / 8), 9);
  assert.equal(Math.round((await pixels(join(dir, "still.mkv"), 9))[0] / 8), 24, "más allá del final");
  make("still.webm", flat(63, 102, 240, { format: "yuva444p", alpha: "128" }), "-c:v", "libvpx-vp9", "-pix_fmt", "yuva420p", "-lossless", "1");
  near((await pixels(join(dir, "still.webm"), 0)).slice(0, 4), [255, 0, 0, 128], 3);
  near((await pixels(join(dir, "still.webm"), 0, { transparent: false })).slice(0, 4), [255, 0, 0, 255], 3);
});
