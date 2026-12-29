// Tests de lo que se pregunta a ffprobe, con uno de mentira que apunta cada llamada y cuántas hay a la vez.
import { test } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, readdirSync, readFileSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { checkMedia, lastSecond, probeAhead, probeFile, probeLater, videoProblems } from "./probe.mjs";

const posix = { skip: process.platform === "win32" && "necesita ejecutar un script" };
const dir = mkdtempSync(join(tmpdir(), "fullgpu-probe-"));
const VIDEO = { index: 0, codec_type: "video", codec_name: "h264", pix_fmt: "yuv420p", width: 64, height: 36, time_base: "1/90000", start_time: "0.0", duration: "4.0" };

/** Archivo de mentira: su contenido es lo que "ffprobe" dice de él. `packets`: los segundos de sus paquetes; `tail`: los del final. */
const file = (name, { streams = [VIDEO], format = { format_name: "mov,mp4", start_time: "0.0", duration: "4.0" }, ...more } = {}) => {
  writeFileSync(join(dir, name), JSON.stringify({ streams, format, ...more }));
  return join(dir, name);
};
writeFileSync(join(dir, "ffprobe"), `#!${process.execPath}
const { readFileSync, writeFileSync, unlinkSync, readdirSync } = require("fs");
const args = process.argv.slice(2);
const file = args.at(-1);
const mine = ${JSON.stringify(dir)} + "/run-" + process.pid;
writeFileSync(mine, "");
const together = readdirSync(${JSON.stringify(dir)}).filter((f) => f.startsWith("run-")).length;
writeFileSync(${JSON.stringify(dir)} + "/log-" + process.pid, JSON.stringify([file.split("/").pop(), args.includes("-read_intervals") ? "end" : args.join().includes("packet=") ? "all" : "info", together]));
setTimeout(() => {
  unlinkSync(mine);
  let said;
  try { said = JSON.parse(readFileSync(file)); } catch { console.error(file + ": Invalid data found when processing input"); process.exit(1); }
  if (!args.join().includes("packet=")) return console.log(JSON.stringify(said));
  const list = args.includes("-read_intervals") ? said.tail ?? said.packets : said.packets;
  console.log((list ?? []).map((t) => t + ",0.04").join("\\n"));
}, 60);
`);
chmodSync(join(dir, "ffprobe"), 0o755);
const path = process.env.PATH;
test.before(() => (process.env.PATH = dir + delimiter + path));
test.after(() => (process.env.PATH = path));
const calls = (name) => readdirSync(dir).filter((f) => f.startsWith("log-")).map((f) => JSON.parse(readFileSync(join(dir, f)))).filter(([f]) => f === name);

test("ffprobe se lanza una vez por archivo, hasta que el archivo cambia", posix, async () => {
  const a = file("una.mp4");
  assert.equal(probeFile(a).streams[0].width, 64);
  assert.equal((await probeLater(a)).streams[0].width, 64);
  await Promise.all([probeLater(a), probeLater(a)]);
  assert.equal(calls("una.mp4").length, 1);
  file("una.mp4", { streams: [{ ...VIDEO, width: 128 }] });
  utimesSync(a, 1, 1);
  assert.equal(probeFile(a).streams[0].width, 128);
  assert.equal(calls("una.mp4").length, 2);
});

test("los archivos nuevos se miran a la vez, y lo que falla solo falla al pedirlo", posix, async () => {
  const list = Array.from({ length: 6 }, (_, i) => file(`v${i}.mp4`));
  writeFileSync(join(dir, "roto.mp4"), "nada");
  await probeAhead([...list, ...list, join(dir, "roto.mp4"), join(dir, "no-esta.mp4")]);
  assert.ok(Math.max(...list.flatMap((_, i) => calls(`v${i}.mp4`).map(([, , n]) => n))) > 1);
  list.forEach((f, i) => (probeFile(f), assert.equal(calls(`v${i}.mp4`).length, 1)));
  assert.throws(() => probeFile(join(dir, "roto.mp4")), /^Error: could not read the video .*roto\.mp4: Invalid data found when processing input$/);
  await assert.rejects(probeLater(join(dir, "roto.mp4")), /could not read the video/);
  assert.equal(calls("roto.mp4").length, 1, "un fallo tampoco se repite");
});

test("lo que va a salir lento o mal se dice con las palabras del motor", () => {
  const cases = JSON.parse(readFileSync(new URL("./probe.fixture.json", import.meta.url)));
  for (const { file, probed, says, ...look } of cases) assert.deepEqual(videoProblems(`media/${file}`, probed, [look]), says, `${file} ${JSON.stringify(look)}`);
});

test("un vídeo cortado solo se dice si se llega a ver hasta donde acaba", () => {
  const info = { streams: [VIDEO], format: {} };
  const says = (use, last, fps = 30) => videoProblems("a.mp4", info, [{ srcStartSec: 0, rate: 1, frames: 300, ...use }], { fps, last });
  const cut = ["a.mp4 is cut short: it ends at 2.1 s of the 4.0 s it declares, and its last picture stays on screen"];
  assert.deepEqual(says({}, 2.07), cut);
  assert.deepEqual([20, 40].map((frames) => says({ frames, step: 3 }, 2.07, 10)), [[], cut], "de cada tres fotogramas, uno");
  assert.deepEqual(says({ frames: 60 }, 2.07), []);
  assert.deepEqual([[0, 1.9, 1], [0, 3, 1]].map((times) => says({ times }, 2.07)), [[], cut], "a velocidad variable, el segundo más lejano al que llega");
  assert.deepEqual(says({}, 3.9), [], "por un fotograma no se avisa");
  assert.deepEqual(says({}, null), []);
  const late = { ...VIDEO, duration: undefined, tags: { DURATION: "00:00:05.400000000" } };
  assert.deepEqual(videoProblems("a.mkv", { streams: [late], format: { start_time: "1.4" } }, [{ srcStartSec: 0, rate: 2, frames: 300 }], { fps: 30, last: 2 }), ["a.mkv is cut short: it ends at 2.0 s of the 4.0 s it declares, and its last picture stays on screen"]);
});

test("dónde acaba de verdad: el último paquete, y todos solo si al final no hay ninguno", posix, async () => {
  assert.equal(await lastSecond(file("bien.mp4", { packets: [0, 3.96, 3.92] })), 4);
  assert.equal(await lastSecond(file("corta.mp4", { packets: [0, 1, 2], tail: [] })), 2.04);
  assert.deepEqual([calls("bien.mp4"), calls("corta.mp4")].map((c) => c.map(([, what]) => what).sort()), [["end", "info"], ["all", "end", "info"]]);
  const ts = { format: { format_name: "mpegts", start_time: "1.4", duration: "4" }, packets: [1.4, 5.36] };
  assert.equal(await lastSecond(file("reloj.ts", ts)), 4);
  assert.equal(await lastSecond(file("vacia.mp4", { packets: [] })), null);
});

test("checkMedia: lo que no se puede leer es un error y lo demás, un aviso de cada", posix, async () => {
  const slow = { ...VIDEO, codec_name: "prores", pix_fmt: "yuv422p10le" };
  file("lenta.mov", { streams: [slow], packets: [3.96] });
  file("media.mp4", { packets: [1.96] });
  file("voz.m4a", { streams: [{ codec_type: "audio" }] });
  const use = { srcStartSec: 0, rate: 1, frames: 120 };
  const layout = {
    scene: { fps: 30 },
    streams: ["lenta.mov", "lenta.mov", "media.mp4", "roto.mp4", "no-esta.mp4"].map((f) => ({ file: f, ...use })),
    audio: { file: "voz.m4a", clips: [{}, { file: "roto.mp3" }, { file: "lenta.mov" }, { file: "no-esta.mp3" }] },
  };
  writeFileSync(join(dir, "roto.mp4"), "nada");
  writeFileSync(join(dir, "roto.mp3"), "nada");
  const { errors, warnings } = await checkMedia(layout, { mediaRoot: dir });
  assert.deepEqual(warnings.sort(), [
    "lenta.mov (prores yuv422p10le) is decoded on the CPU, which is slower: the GPU cannot decode it",
    "media.mp4 is cut short: it ends at 2.0 s of the 4.0 s it declares, and its last picture stays on screen",
  ]);
  assert.deepEqual(errors.sort(), ["could not read roto.mp3: Invalid data found when processing input", "could not read roto.mp4: Invalid data found when processing input"], "lo que falta ya lo dice checkLayout");
});
