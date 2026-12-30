// `fullgpu timeline` entero con un motor de mentira (no hace falta GPU): qué se copia, qué se manda pintar y qué dice el XML.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { audio, composition, exportTimeline, rect, sequence, text, video } from "./index.mjs";
import { factsOf, parseTimelineArgs } from "./timeline.mjs";

const CLI = fileURLToPath(new URL("./cli.mjs", import.meta.url));
const linux = { skip: process.platform === "win32" && "el motor de mentira es un script" };
const ffmpeg = (...args) => execFileSync("ffmpeg", ["-v", "error", "-y", ...args]);

/** Carpeta con un vídeo con sonido, dos sonidos y un motor que apunta lo que le piden y deja archivos vacíos (o un WAV con 0,25 por sonido). */
function fake() {
  const dir = mkdtempSync(join(tmpdir(), "timeline-"));
  const engine = join(dir, "engine");
  mkdirSync(join(dir, "runs"));
  writeFileSync(engine, `#!${process.execPath}
    const fs = require("fs"), parts = [];
    require("readline").createInterface({ input: process.stdin }).on("line", (l) => {
      const p = JSON.parse(l);
      parts.push(p);
      if (p.abort) process.exit(1);
      if (!p.end) return;
      if (process.env.FAKE_FAILS) { console.error("Error: out of memory"); process.exit(1); }
      const { output, out } = parts[0];
      fs.writeFileSync(__dirname + "/runs/" + process.pid + ".json", JSON.stringify(parts));
      if (process.argv[2] === "--audio") {
        const n = Math.round(output.audio.seconds * 48000), data = Buffer.alloc(44 + n * 8);
        data.write("RIFF", 0); data.writeUInt32LE(36 + n * 8, 4); data.write("WAVEfmt ", 8); data.writeUInt32LE(16, 16);
        data.writeUInt16LE(3, 20); data.writeUInt16LE(2, 22); data.writeUInt32LE(48000, 24); data.writeUInt32LE(384000, 28); data.writeUInt16LE(8, 32); data.writeUInt16LE(32, 34);
        data.write("data", 36); data.writeUInt32LE(n * 8, 40);
        for (let i = 0; i < n * 2; i++) data.writeFloatLE(0.25 * p.audio.clips.length, 44 + i * 4);
        fs.writeFileSync(out, data);
      } else for (const f of output.files ?? [out]) fs.writeFileSync(f, "picture");
      console.log(JSON.stringify({ fps: 100 }));
      process.exit(0);
    });`);
  chmodSync(engine, 0o755);
  ffmpeg("-f", "lavfi", "-i", "testsrc=s=320x180:r=30:d=4", "-f", "lavfi", "-i", "sine=d=4", "-c:v", "mpeg4", "-c:a", "aac", "-ac", "2", join(dir, "my clip.mp4"));
  ffmpeg("-f", "lavfi", "-i", "sine=d=4", "-ac", "1", join(dir, "voice.wav"));
  ffmpeg("-f", "lavfi", "-i", "sine=f=200:d=4", "-ac", "2", join(dir, "music.wav"));
  const runs = () => readdirSync(join(dir, "runs")).map((f) => JSON.parse(readFileSync(join(dir, "runs", f))));
  return { dir, engine, runs, out: join(dir, "out") };
}

/** Lo mismo, con ese motor en este proceso. */
function use(tc) {
  const t = fake();
  const old = process.env.FULLGPU_BIN;
  tc.after(() => (old == null ? delete process.env.FULLGPU_BIN : (process.env.FULLGPU_BIN = old)));
  process.env.FULLGPU_BIN = t.engine;
  return t;
}
const scene = (render, over) => composition({ width: 640, height: 360, fps: 30, durationInFrames: 90, ...over }, render);
const promo = () => scene(({ frame }) => [
  video({ src: "my clip.mp4", x: 0, y: 0, width: 640, height: 360, volume: 1 }),
  sequence({ from: 0, durationInFrames: 30, name: "Hello: 1/2" }, () => text({ text: "Hi", x: 320, y: 180, size: 40 })),
  sequence({ from: 30, name: "Bar" }, (f) => rect({ x: f, y: 300, width: 100, height: 20, color: "#ff0000" })),
]);
const xmlOf = (dir, name = "composition") => readFileSync(join(dir, `${name}.xml`), "utf8");

test("exportTimeline: los vídeos se copian, lo demás se pinta aparte con transparencia, y el XML los nombra", linux, async (tc) => {
  const t = use(tc);
  const seen = [];
  const result = await exportTimeline({ composition: promo(), id: "Promo", publicDir: t.dir, out: t.out, onProgress: (p) => seen.push(p) });
  assert.deepEqual(readdirSync(t.out).sort(), ["Promo media", "Promo.xml"]);
  assert.deepEqual(readdirSync(join(t.out, "Promo media")).sort(), ["Bar.mov", "Hello- 1-2.png", "my clip.mp4"]);
  assert.deepEqual(readFileSync(join(t.out, "Promo media/my clip.mp4")), readFileSync(join(t.dir, "my clip.mp4")));
  const xml = xmlOf(t.out, "Promo");
  for (const name of ["Bar.mov", "Hello-%201-2.png", "my%20clip.mp4"]) assert.ok(xml.includes(`/Promo%20media/${name}</pathurl>`), name);
  assert.deepEqual({ ...result, seconds: 0, files: result.files.length }, { out: join(t.out, "Promo.xml"), composition: "Promo", width: 640, height: 360, fps: 30, frames: 90, clips: { videos: 1, photos: 0, layers: 2, sounds: 1 }, files: 4, seconds: 0, warnings: [] });
  assert.equal(seen.at(-1).stage, "done");
  assert.ok(seen.every((p, i) => !i || p.progress >= seen[i - 1].progress));
  // Cada vez que se pinta van solo los dibujos de esa capa, sobre nada, y sin decodificar el vídeo.
  const runs = t.runs().map((parts) => ({ scene: parts[0].scene, output: parts[0].output, kinds: parts.flatMap((p) => p.frames ?? []).map((f) => f.draws.map((d) => d.kind).join()), streams: parts.flatMap((p) => p.streams ?? []).length }));
  assert.deepEqual(runs.map((r) => [r.kinds.length, new Set(r.kinds).size, r.kinds[0], r.streams]).sort(), [[1, 1, "text", 0], [60, 1, "shape", 0]]);
  for (const r of runs) assert.match(r.scene.background, /00$/);
  assert.deepEqual(runs.map((r) => r.output.pixels).sort(), ["rgba", "yuva444p10le"]);
});

test("exportTimeline: sin copiar, el XML apunta a los vídeos donde están", linux, async (tc) => {
  const t = use(tc);
  await exportTimeline({ composition: promo(), publicDir: t.dir, out: t.out, copy: false });
  assert.deepEqual(readdirSync(join(t.out, "composition media")).sort(), ["Bar.mov", "Hello- 1-2.png"]);
  assert.ok(xmlOf(t.out).includes(`${encodeURI(t.dir)}/my%20clip.mp4</pathurl>`));
});

test("exportTimeline: los sonidos con efectos salen hechos, y los que bajan con la voz, solos", linux, async (tc) => {
  const t = use(tc);
  const comp = scene(() => [audio({ src: "voice.wav", from: 30 }), audio({ src: "music.wav", duck: true }), audio({ src: "voice.wav", playbackRate: 2, durationInSeconds: 1 })]);
  const { clips, warnings } = await exportTimeline({ composition: comp, publicDir: t.dir, out: t.out });
  assert.deepEqual(clips, { videos: 0, photos: 0, layers: 0, sounds: 3 });
  assert.match(warnings.join("\n"), /music\.wav.*ducking[^]*voice\.wav.*speed/);
  const folder = join(t.out, "composition media");
  assert.deepEqual(readdirSync(folder).sort(), ["music mix.wav", "voice mix.wav", "voice.wav"]);
  // Dos veces: la música bajando con las dos voces, y las voces solas. Lo que queda es la música.
  assert.deepEqual(t.runs().map((p) => p.at(-1).audio.clips.length).sort(), [1, 2, 3]);
  const wav = ffmpegPcm(join(folder, "music mix.wav"));
  assert.ok(Math.abs(wav[1000] - 0.25) < 1e-4 && wav.length === 3 * 48000 * 2, `${wav[1000]}, ${wav.length}`);
});
const ffmpegPcm = (file) => new Float32Array(new Uint8Array(execFileSync("ffmpeg", ["-v", "error", "-i", file, "-f", "f32le", "-"], { maxBuffer: 1 << 28 })).buffer);

test("exportTimeline: muchas capas iguales de unos segundos van en un solo archivo, cada una en su trozo", linux, async (tc) => {
  const t = use(tc);
  const comp = scene(() => Array.from({ length: 5 }, (_, i) => sequence({ from: 15 * i, durationInFrames: 15, name: "Word" }, (f) => text({ text: `w${i}`, x: 100 + f, y: 100, size: 30 }))));
  await exportTimeline({ composition: comp, publicDir: t.dir, out: t.out });
  assert.deepEqual(readdirSync(join(t.out, "composition media")), ["Word.mov"]);
  const ins = [...xmlOf(t.out).matchAll(/<in>(\d+)<\/in>/g)].map((m) => Number(m[1]));
  assert.deepEqual(ins, [0, 15, 30, 45, 60]);
  assert.equal(t.runs().length, 1);
});

test("exportTimeline: si falla o se cancela no queda nada, y no pisa lo que no es suyo", linux, async (tc) => {
  const t = use(tc);
  process.env.FAKE_FAILS = "1";
  try {
    await assert.rejects(exportTimeline({ composition: promo(), publicDir: t.dir, out: t.out }), /out of memory/);
  } finally {
    delete process.env.FAKE_FAILS;
  }
  assert.ok(!existsSync(t.out));
  const cancel = new AbortController();
  await assert.rejects(exportTimeline({ composition: promo(), publicDir: t.dir, out: t.out, signal: cancel.signal, onProgress: () => cancel.abort(new Error("cancelled")) }), /cancelled/);
  assert.ok(!existsSync(t.out));
  mkdirSync(join(t.out, "composition media"), { recursive: true });
  writeFileSync(join(t.out, "composition media/Bar.mov"), "mine");
  await assert.rejects(exportTimeline({ composition: promo(), publicDir: t.dir, out: t.out }), /composition media.*already has files/);
  assert.equal(readFileSync(join(t.out, "composition media/Bar.mov"), "utf8"), "mine");
  // Lo suyo de otra vez, sí; salvo que se pida que no.
  const again = join(t.dir, "again");
  await exportTimeline({ composition: promo(), publicDir: t.dir, out: again });
  await exportTimeline({ composition: promo(), publicDir: t.dir, out: again });
  await assert.rejects(exportTimeline({ composition: promo(), publicDir: t.dir, out: again, overwrite: false }), /already exists/);
});

test("exportTimeline: dice qué falta antes de ponerse a pintar", linux, async (tc) => {
  const t = use(tc);
  await assert.rejects(exportTimeline({ composition: promo(), publicDir: t.dir }), /needs `out`/);
  await assert.rejects(exportTimeline({ composition: scene(() => rect({ width: 10, height: 10, color: "#fff" }), { fps: 12.5 }), out: t.out }), /12\.5 frames per second/);
  await assert.rejects(exportTimeline({ entry: join(t.dir, "no.mjs"), out: t.out }), /not found/);
  writeFileSync(join(t.dir, "file"), "");
  await assert.rejects(exportTimeline({ composition: promo(), publicDir: t.dir, out: join(t.dir, "file") }), /is a file/);
  assert.equal(t.runs().length, 0);
});

test("factsOf: lo que un editor abre tal cual", async () => {
  const t = fake();
  const clip = await factsOf(join(t.dir, "my clip.mp4"));
  assert.deepEqual([clip.editable, clip.soundEditable, clip.w, clip.h, clip.fps, clip.channels, clip.alpha], [true, true, 320, 180, 30, 2, false]);
  assert.ok(Math.abs(clip.seconds - 4) < 0.05);
  const voice = await factsOf(join(t.dir, "voice.wav"));
  assert.deepEqual([voice.soundEditable, voice.channels, voice.w], [true, 1, undefined]);
  ffmpeg("-i", join(t.dir, "my clip.mp4"), "-c", "copy", join(t.dir, "clip.mkv"));
  assert.equal((await factsOf(join(t.dir, "clip.mkv"))).editable, false);
  // Un píxel casi cuadrado, el de un vídeo que se ha recortado a ojo, sí; uno de televisión, no.
  for (const [name, shape, editable] of [["near", "1602/1603", true], ["tv", "16/15", false]]) {
    ffmpeg("-f", "lavfi", "-i", "testsrc=s=320x180:d=1", "-vf", `setsar=${shape}`, "-c:v", "mpeg4", join(t.dir, `${name}.mp4`));
    const f = await factsOf(join(t.dir, `${name}.mp4`));
    assert.deepEqual([f.editable, f.w], [editable, editable ? 320 : 341], name);
  }
  ffmpeg("-f", "lavfi", "-i", "color=red:s=64x36,format=rgba", "-frames:v", "1", join(t.dir, "a.png"));
  ffmpeg("-f", "lavfi", "-i", "color=red:s=64x36,format=rgb24", "-frames:v", "1", join(t.dir, "b.png"));
  assert.deepEqual([await factsOf(join(t.dir, "a.png")), await factsOf(join(t.dir, "b.png"))].map((f) => [f.editable, f.w, f.h, f.alpha]), [[true, 64, 36, true], [true, 64, 36, false]]);
  assert.equal((await factsOf(join(t.dir, "missing.png"))).editable, false);
});

test("parseTimelineArgs", () => {
  assert.deepEqual(parseTimelineArgs(["src/index.tsx", "Promo", "out", "--props", '{"a":1}', "--public-dir=assets", "--no-copy", "--no-overwrite", "--json"]), { entry: "src/index.tsx", id: "Promo", out: "out", props: { a: 1 }, publicDir: "assets", copy: false, overwrite: false, json: true });
  assert.deepEqual(parseTimelineArgs(["a.mjs", "out"]), { entry: "a.mjs", out: "out" });
  assert.throws(() => parseTimelineArgs(["a.mjs"]), /needs an entry and an output folder/);
  assert.throws(() => parseTimelineArgs(["a.mjs", "A", "out", "more"]), /more/);
  assert.throws(() => parseTimelineArgs(["a.mjs", "out.mp4"]), /folder/);
  assert.throws(() => parseTimelineArgs(["a.mjs", "out", "--fast"]), /Unknown option: --fast/);
});

test("la orden: el resumen, --json y los errores", linux, () => {
  const t = fake();
  const entry = join(t.dir, "promo.mjs");
  writeFileSync(entry, `import { composition, video, text } from ${JSON.stringify(new URL("./index.mjs", import.meta.url).href)};
    export default composition({ width: 640, height: 360, fps: 30, durationInFrames: 60 }, () => [video({ src: "my clip.mp4", x: 0, y: 0, width: 640, height: 360 }), text({ text: "Hi", x: 320, y: 100, size: 40 })]);`);
  const run = (...args) => spawnSync(process.execPath, [CLI, "timeline", ...args], { env: { ...process.env, FULLGPU_BIN: t.engine }, encoding: "utf8", cwd: t.dir });
  const plain = run(entry, "out");
  assert.equal(plain.status, 0, plain.stderr);
  assert.match(plain.stdout, /promo\.xml: 1 video, 1 rendered layer/);
  const json = JSON.parse(run(entry, "out", "--json").stdout);
  assert.deepEqual([json.ok, json.command, json.clips.layers], [true, "timeline", 1]);
  const wrong = run(entry, "--json");
  assert.deepEqual([wrong.status, JSON.parse(wrong.stdout).ok], [2, false]);
  assert.equal(run("no.mjs", "out").status, 1);
  assert.match(run("--help").stdout, /Usage: fullgpu timeline/);
});
