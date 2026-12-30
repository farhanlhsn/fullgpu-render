import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { captionSei, hasCaptions } from "./sei.mjs";
import { embed } from "./embed.mjs";
import { parseSrt } from "./cues.mjs";

const encoders = spawnSync("ffmpeg", ["-hide_banner", "-encoders"], { encoding: "utf8" }).stdout ?? "";
const NO_FFMPEG = !/ libx264 /.test(encoders) && "necesita ffmpeg con libx264";
const run = (...args) => execFileSync("ffmpeg", ["-v", "error", "-y", ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });

test("captionSei: el mensaje de ATSC A/53, con el relleno de cada velocidad y sin imitar el comienzo de una unidad", () => {
  const nal = captionSei("h264", [0x942f], 30000 / 1001);
  assert.deepEqual([...nal.subarray(0, 15)], [0x06, 0x04, 71, 0xb5, 0, 0x31, 0x47, 0x41, 0x39, 0x34, 3, 0xc0 | 20, 0xff, 0xfc, 0x94]);
  assert.equal(nal.at(-1), 0x80);
  assert.equal(nal.at(-2), 0xff);
  assert.deepEqual([...captionSei("h265", [], 60).subarray(0, 4)], [0x4e, 0x01, 0x04, 41]);
  for (let i = 2; i < nal.length; i++) assert.ok(!(nal[i - 2] === 0 && nal[i - 1] === 0 && nal[i] < 3));
  assert.ok(hasCaptions(nal, "h264"));
  assert.ok(!hasCaptions(Buffer.from([0x06, 0x05, 1, 0, 0x80]), "h264"));
});

const captions = parseSrt("1\n00:00:01,000 --> 00:00:02,000\nHello there\n\n2\n00:00:02,000 --> 00:00:03,000\n♪ Qué día ♪\nsecond line\n");
/** Lo que lee ffmpeg, que es quien no sabe cómo se ha escrito: [[segundos en que sale, texto]]. */
function read(file, dir) {
  // Sin `real_time`, el descodificador da cada subtítulo cuando se quita, con las horas de cuando se ha visto.
  run("-f", "lavfi", "-i", `movie=${join(dir, file)}[out0+subcc]`, "-map", "0:s", "-c:s", "srt", join(dir, "read.srt"));
  return parseSrt(readFileSync(join(dir, "read.srt"), "utf8")).map((c) => [c.startMs / 1000, c.text.replace(/\\h/g, " ").replace(/^ +/gm, "")]);
}
const pictures = (file) => run("-i", file, "-map", "0:v", "-map", "0:a?", "-f", "framemd5", "-").split("\n").filter((l) => /^\d/.test(l)).map((l) => l.split(",").map((v) => v.trim()).filter((_, i) => i !== 3).join());

test("embed: en H.264 y H.265 con fotogramas B, sin tocar la imagen, el sonido ni sus tiempos", { skip: NO_FFMPEG }, async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "fullgpu-test-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const at = (f) => join(dir, f);
  const make = (file, fps, ...coding) => run("-f", "lavfi", "-i", `testsrc2=s=192x108:r=${fps}:d=4`, "-f", "lavfi", "-i", "sine=d=4", ...coding, "-pix_fmt", "yuv420p", "-c:a", "aac", at(file));
  const cases = [["a.mp4", "30000/1001", "b.mp4", "libx264"], ["a24.mp4", "24", "b24.mov", "libx264"], ["a50.mp4", "50", "b50.ts", "libx264"], ["a25.mkv", "25", "b25.mkv", "libx264"], ...(/ libx265 /.test(encoders) ? [["a5.mp4", "30", "b5.mp4", "libx265"]] : [])];
  for (const [from, fps, to, codec] of cases) {
    make(from, fps, "-c:v", codec, "-bf", "3");
    await embed({ video: at(from), captions, out: at(to) });
    const got = read(to, dir);
    assert.deepEqual(got.map((c) => c[1]), ["Hello there", "♪ Qué día ♪\nsecond line"], to);
    got.forEach(([s], i) => assert.ok(Math.abs(s - (i + 1)) < 0.04, `${to}: ${s}`));
    if (/mp4|mov/.test(to)) assert.deepEqual(pictures(at(to)), pictures(at(from)), to);
    else assert.equal(pictures(at(to)).filter((l) => l.startsWith("0")).length, pictures(at(from)).filter((l) => l.startsWith("0")).length);
  }
  assert.deepEqual(readdirSync(dir).filter((f) => f.includes("part")), []);
  // Otra vez: los nuevos sustituyen a los que tenía.
  await embed({ video: at("b.mp4"), captions: parseSrt("1\n00:00:01,500 --> 00:00:02,500\nOther\n"), out: at("c.mp4") });
  assert.deepEqual(read("c.mp4", dir).map((c) => c[1]), ["Other"]);
});

test("embed: en ProRes, una pista c608; en MXF, datos ANC; en .ts, teletexto", { skip: NO_FFMPEG }, async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "fullgpu-test-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const at = (f) => join(dir, f);
  // En JSON: en CSV, ffmpeg 6 repite las pistas de cada programa de un .ts.
  const streams = (f) => JSON.parse(execFileSync("ffprobe", ["-v", "error", "-show_entries", "stream=codec_name,nb_read_packets:stream_tags=language", "-count_packets", "-of", "json", at(f)], { encoding: "utf8" }))
    .streams.map((s) => [s.codec_name, s.nb_read_packets, s.tags?.language].filter(Boolean).join());
  run("-f", "lavfi", "-i", "testsrc2=s=256x144:r=30000/1001:d=4", "-c:v", "prores_ks", at("a.mov"));
  await embed({ video: at("a.mov"), captions, out: at("b.mov") });
  assert.deepEqual(streams("b.mov").map((s) => s.split(",").slice(0, 2).join()), ["prores,120", "eia_608,120"]);
  run("-i", at("b.mov"), "-map", "0:s", "-c:s", "srt", at("b.srt"));
  assert.deepEqual(parseSrt(readFileSync(at("b.srt"), "utf8")).map((c) => c.text.replace(/\\h/g, " ").replace(/^ +/gm, "")), ["Hello there", "♪ Qué día ♪\nsecond line"]);

  run("-i", at("a.mov"), "-c:v", "dnxhd", "-profile:v", "dnxhr_hq", "-pix_fmt", "yuv422p", at("a.mxf"));
  await embed({ video: at("a.mxf"), captions, out: at("b.mxf") });
  assert.deepEqual(streams("b.mxf").map((s) => s.split(",").slice(0, 2).join()), ["dnxhd,120", "smpte_436m_anc,120"]);

  run("-i", at("a.mov"), "-c:v", "libx264", "-pix_fmt", "yuv420p", at("a.mp4"));
  await embed({ video: at("a.mp4"), captions, out: at("b.ts"), teletext: 888, language: "spa" });
  assert.deepEqual(streams("b.ts"), ["h264,120", "dvb_teletext,4,spa"]);
  const times = (kind) => execFileSync("ffprobe", ["-v", "error", "-fix_teletext_pts", "0", "-select_streams", kind, "-show_entries", "packet=pts_time", "-of", "csv=p=0", at("b.ts")], { encoding: "utf8" }).trim().split("\n").map(parseFloat).sort((a, b) => a - b);
  const [first] = times("v");
  times("s").forEach((t, i) => assert.ok(Math.abs(t - first - i) < 0.01, `${t - first}`)); // vacía, los dos y vacía

  await assert.rejects(embed({ video: at("a.mp4"), captions, out: at("b.mp4"), teletext: 888 }), /teletext only goes in \.ts/);
  await assert.rejects(embed({ video: at("a.mov"), captions, out: at("b.mkv") }), /prores.*\.mkv/);
  await assert.rejects(embed({ video: at("a.mp4"), captions, out: at("b.webm") }), /\.webm/);
});
