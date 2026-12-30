import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { captioner, convertCaptions, parseCaptionsArgs } from "./subtitles.mjs";

const NO_FFMPEG = !/ libx264 /.test(spawnSync("ffmpeg", ["-hide_banner", "-encoders"], { encoding: "utf8" }).stdout ?? "") && "necesita ffmpeg con libx264";
const SRT = "1\n00:00:01,000 --> 00:00:02,000\nHello there\n\n2\n00:00:02,000 --> 00:00:03,000\n♪ Qué día ♪\nsecond line\n";
function folder(t) {
  const dir = mkdtempSync(join(tmpdir(), "fullgpu-test-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return (f) => join(dir, f);
}

test("parseCaptionsArgs: archivos y opciones, y lo que no tiene sentido", () => {
  assert.deepEqual(parseCaptionsArgs(["a.srt", "b.scc", "c.vtt", "--start=01:00:00;00"]), { input: "a.srt", outputs: ["b.scc", "c.vtt"], start: "01:00:00;00" });
  assert.deepEqual(parseCaptionsArgs(["a.json", "b.ts", "--video", "v.mp4", "--teletext", "888", "--language", "ind"]), { input: "a.json", outputs: ["b.ts"], video: "v.mp4", teletext: "888", language: "ind" });
  assert.throws(() => parseCaptionsArgs(["a.srt"]), /needs/);
  assert.throws(() => parseCaptionsArgs(["a.srt", "b.mp4"]), /--video/);
  assert.throws(() => parseCaptionsArgs(["a.srt", "b.scc", "--video", "v.mp4"]), /b\.scc/);
  assert.throws(() => parseCaptionsArgs(["a.srt", "b.scc", "--teletext", "888"]), /--teletext/);
  assert.throws(() => parseCaptionsArgs(["a.srt", "b.vtt", "--start", "01:00:00;00"]), /--start/);
  assert.throws(() => parseCaptionsArgs(["a.srt", "a.srt"]), /same file/);
  assert.throws(() => parseCaptionsArgs(["a.srt", "b.txt2"]), /b\.txt2/);
});

test("convertCaptions: de unos formatos a otros, sin perder textos ni horas", async (t) => {
  const at = folder(t);
  writeFileSync(at("a.srt"), SRT);
  const made = await convertCaptions({ input: at("a.srt"), outputs: [at("b.scc"), at("b.json"), at("b.vtt")] });
  assert.equal(made.captions, 2);
  assert.deepEqual(made.warnings, []);
  await convertCaptions({ input: at("b.scc"), outputs: [at("c.srt")] });
  assert.match(readFileSync(at("c.srt"), "utf8"), /00:00:01,001 --> 00:00:02,002\nHello there\n\n2\n00:00:02,002 --> 00:00:03,003\n♪ Qué día ♪\nsecond line/);
  await convertCaptions({ input: at("b.vtt"), outputs: [at("d.srt")] });
  assert.equal(readFileSync(at("d.srt"), "utf8"), SRT);
  await convertCaptions({ input: at("b.json"), outputs: [at("e.srt")] });
  assert.equal(readFileSync(at("e.srt"), "utf8"), SRT);
  await convertCaptions({ input: at("a.srt"), outputs: [at("f.scc")], start: "10:00:00;00" });
  await convertCaptions({ input: at("f.scc"), outputs: [at("g.srt")], start: "10:00:00;00" });
  assert.equal(readFileSync(at("g.srt"), "utf8"), readFileSync(at("c.srt"), "utf8"));
});

test("convertCaptions: los errores dicen qué archivo y por qué", async (t) => {
  const at = folder(t);
  writeFileSync(at("a.srt"), "nothing");
  writeFileSync(at("a.json"), '{"text":1}');
  await assert.rejects(convertCaptions({ input: at("a.srt"), outputs: [at("b.vtt")] }), /a\.srt: it has no captions/);
  await assert.rejects(convertCaptions({ input: at("a.json"), outputs: [at("b.vtt")] }), /a\.json: .*startMs/);
  await assert.rejects(convertCaptions({ input: at("no.srt"), outputs: [at("b.vtt")] }), /not found/);
  assert.ok(!existsSync(at("b.vtt")));
});

test("convertCaptions: los de un vídeo, con un nombre difícil, y los de una pista c608", { skip: NO_FFMPEG }, async (t) => {
  const at = folder(t);
  writeFileSync(at("a.srt"), SRT);
  const odd = at("it's [1], a:b;c.mp4");
  execFileSync("ffmpeg", ["-v", "error", "-f", "lavfi", "-i", "testsrc2=s=256x144:r=25:d=4", "-c:v", "libx264", "-pix_fmt", "yuv420p", at("a.mp4")]);
  await convertCaptions({ input: at("a.srt"), video: at("a.mp4"), outputs: [odd] });
  await convertCaptions({ input: odd, outputs: [at("b.json")] });
  const near = (list) => list.forEach((c, i) => assert.ok(Math.abs(c.startMs - 1000 * (i + 1)) < 50 && Math.abs(c.endMs - 1000 * (i + 2)) < 50, JSON.stringify(c)));
  const back = JSON.parse(readFileSync(at("b.json"), "utf8"));
  assert.deepEqual(back.map((c) => c.text), ["Hello there", "♪ Qué día ♪\nsecond line"]);
  near(back);
  execFileSync("ffmpeg", ["-v", "error", "-i", at("a.mp4"), "-c:v", "prores_ks", at("a.mov")]);
  await convertCaptions({ input: at("a.srt"), video: at("a.mov"), outputs: [at("c.mov")] });
  await convertCaptions({ input: at("c.mov"), outputs: [at("c.json")] });
  near(JSON.parse(readFileSync(at("c.json"), "utf8")));
  await assert.rejects(convertCaptions({ input: at("a.mp4"), outputs: [at("d.srt")] }), /a\.mp4: it has no captions/);
});

test("captioner: comprueba antes de renderizar y mueve los subtítulos con --frames", { skip: NO_FFMPEG }, async (t) => {
  const at = folder(t);
  writeFileSync(at("a.srt"), SRT);
  assert.equal(await captioner({}, { kind: "video", codec: "h264", out: "a.mp4" }), null);
  await assert.rejects(captioner({ teletext: 888 }, { kind: "video", codec: "h264", out: "a.ts" }), /--teletext needs --captions/);
  await assert.rejects(captioner({ captions: at("a.srt") }, { kind: "gif", codec: "gif", out: "a.gif" }), /needs a video/);
  await assert.rejects(captioner({ captions: at("a.srt") }, { kind: "video", codec: "vp9", out: "a.webm" }), /cannot carry/);
  await assert.rejects(captioner({ captions: at("no.srt") }, { kind: "video", codec: "h264", out: "a.mp4" }), /no\.srt not found/);
  execFileSync("ffmpeg", ["-v", "error", "-f", "lavfi", "-i", "testsrc2=s=256x144:r=25:d=2", "-c:v", "libx264", "-pix_fmt", "yuv420p", at("a.mp4")]);
  const put = await captioner({ captions: at("a.srt") }, { kind: "video", codec: "h264", out: at("a.mp4") });
  await put({ spans: [[13, 62]], fps: 25 }); // de 0,52 a 2,52 s
  await convertCaptions({ input: at("a.mp4"), outputs: [at("b.json")] });
  const back = JSON.parse(readFileSync(at("b.json"), "utf8"));
  assert.ok(Math.abs(back[1].startMs - 1480) < 50, JSON.stringify(back));
});
