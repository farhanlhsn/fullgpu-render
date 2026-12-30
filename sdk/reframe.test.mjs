// `fullgpu reframe`, con un motor de mentira que dice a quién ve, y los dos modelos ya en la caché.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { fileURLToPath } from "node:url";
import { reframe } from "./index.mjs";
import { MODELS, parseReframeArgs } from "./reframe.mjs";

const CLI = fileURLToPath(new URL("./cli.mjs", import.meta.url));
const linux = { skip: process.platform === "win32" && "el motor de mentira es un script" };

/** Carpeta con un vídeo con sonido y un motor que ve lo que dice `seen` (código que recibe el fotograma `i`) y guarda lo que le mandan pintar. */
function fake({ seen = `[["face", 0.9, 0.7, 0.2, 0.8, 0.5]]` } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "reframe-"));
  const engine = join(dir, "engine");
  writeFileSync(engine, `#!${process.execPath}
    const fs = require("fs"), parts = [];
    if (process.argv[2] === "--subjects") {
      fs.writeFileSync(__dirname + "/asked.json", JSON.stringify(process.argv.slice(3)));
      console.log(JSON.stringify({ progress: { frames: 30, of: 60 } }));
      const looks = Array.from({ length: 12 }, (_, k) => 5 * k).map((i) => ({ at: i, seen: ${seen} }));
      console.log(JSON.stringify({ fps: 30, start: 0, slack: 0, width: 320, height: 180, frames: 60, cuts: [], looks, warnings: ["decoded on the CPU"] }));
    } else require("readline").createInterface({ input: process.stdin }).on("line", (l) => {
      const p = JSON.parse(l);
      parts.push(p);
      if (p.abort) process.exit(1);
      if (!p.end) return;
      fs.writeFileSync(__dirname + "/run.json", JSON.stringify(parts));
      fs.writeFileSync(parts[0].out, "video");
      console.log(JSON.stringify({ fps: 100 }));
      process.exit(0);
    });`);
  chmodSync(engine, 0o755);
  execFileSync("ffmpeg", ["-v", "error", "-y", "-f", "lavfi", "-i", "testsrc=s=320x180:r=30:d=2", "-f", "lavfi", "-i", "sine=d=2", "-c:v", "mpeg4", "-c:a", "aac", join(dir, "talk.mp4")]);
  const models = join(dir, "fullgpu-render/models");
  mkdirSync(models, { recursive: true });
  for (const { url } of MODELS) writeFileSync(join(models, basename(url)), "model");
  const env = { ...process.env, FULLGPU_BIN: engine, XDG_CACHE_HOME: dir };
  const read = (name) => JSON.parse(readFileSync(join(dir, name)));
  return { dir, env, layout: () => read("run.json"), asked: () => read("asked.json"), run: (...args) => spawnSync(process.execPath, [CLI, "reframe", ...args], { cwd: dir, env, encoding: "utf8" }) };
}

test("a un .json, para usarlo en una composición", linux, () => {
  const { dir, run, asked } = fake();
  const plain = run("talk.mp4", "src/talk.json");
  assert.equal(plain.status, 0, plain.stderr);
  assert.match(plain.stdout, /src\/talk\.json: 2\.0 s of video at 9:16, in \d+\.\d s/);
  assert.equal(plain.stderr.trim(), "warning: decoded on the CPU");
  assert.deepEqual(asked().map((f) => basename(f)), ["talk.mp4", ...MODELS.map((m) => basename(m.url))]);
  const data = JSON.parse(readFileSync(join(dir, "src/talk.json")));
  assert.deepEqual([Object.keys(data), data.fps, data.aspect, data.frames.length], [["fps", "start", "aspect", "frames"], 30, 0.5625, 60]);
  assert.ok(data.frames.every(([x, y]) => Math.abs(x - 0.75) < 0.02 && y === 0.5));
  const { ok, command, files, aspect, empty, apart, frames, durationSeconds, warnings } = JSON.parse(run("talk.mp4", "talk.json", "--aspect", "1:1", "--json").stdout);
  assert.deepEqual([ok, command, files, aspect, empty, apart, frames, durationSeconds, warnings], [true, "reframe", ["talk.json"], 1, 0, 0, 60, 2, ["decoded on the CPU"]]);
  assert.ok(!readdirSync(dir).some((f) => f.endsWith(".part")));
});

test("a un vídeo, con su sonido y del tamaño que se pida", linux, () => {
  const { dir, run, layout } = fake();
  const plain = run("talk.mp4", "tall.mp4");
  assert.equal(plain.status, 0, plain.stderr);
  assert.match(plain.stdout, /tall\.mp4: 2\.0 s of video at 9:16, 102x180, in/);
  assert.ok(existsSync(join(dir, "tall.mp4")));
  const parts = layout();
  const frames = parts.flatMap((p) => p.frames ?? []);
  assert.deepEqual([parts[0].scene.width, parts[0].scene.height, parts[0].scene.fps, frames.length, parts.at(-1).audio.clips.length], [102, 180, 30, 60, 1]);
  const [{ quad, uv }] = frames[0].draws;
  assert.deepEqual(quad, [0, 0, 102, 180]);
  assert.ok(Math.abs((uv[0] + uv[2]) / 2 - 0.75) < 0.02);
  assert.ok(Math.abs(uv[0] * 320 - Math.round(uv[0] * 320)) < 0.01, "quieto, cada píxel es uno del original");
  assert.equal(run("talk.mp4", "big.mp4", "--size", "1080x1350").status, 0);
  const { width, height } = layout()[0].scene;
  assert.deepEqual([width, height], [1080, 1350]);
});

test("reframe(): los datos para video({ reframe })", linux, async (tc) => {
  const { dir, env } = fake({ seen: `i < 30 ? [["face", 0.9, 0.05, 0.2, 0.15, 0.5], ["face", 0.9, 0.85, 0.2, 0.95, 0.5]] : []` });
  for (const key of ["FULLGPU_BIN", "XDG_CACHE_HOME"]) {
    const old = process.env[key];
    tc.after(() => (old == null ? delete process.env[key] : (process.env[key] = old)));
    process.env[key] = env[key];
  }
  const input = join(dir, "talk.mp4");
  const seen = [];
  const { crop, frames, aspect, empty, apart, warnings } = await reframe({ input, aspect: "4:5", onProgress: (p) => seen.push(p.progress) });
  assert.deepEqual([crop.frames.length, crop.aspect, frames, aspect, empty, apart], [60, 0.8, 60, 0.8, 0, 1]);
  assert.deepEqual(seen, [0.5, 1]);
  assert.ok(warnings.includes("in 100% of the video there are people too far apart to be seen together: only the one who stands out the most is"), warnings.join());
  assert.equal((await reframe({ input, aspect: 1.25 })).aspect, 1.25);
  assert.ok((await reframe({ input, aspect: "16:9" })).warnings.includes("the video already has that shape, so nothing is cropped"));
  await assert.rejects(reframe({ input: join(dir, "no.mp4") }), /no\.mp4 not found/);
  await assert.rejects(reframe({ input, aspect: "tall" }), /aspect must be a width and a height, such as "9:16", or a number above 0, not tall/);
  await assert.rejects(reframe({}), /needs an input/);
  await assert.rejects(reframe({ input, width: 1080 }), /needs both width and height/);
  await assert.rejects(reframe({ input, signal: AbortSignal.abort(new Error("cancelled")) }), /cancelled/);
});

test("avisa si no encuentra a nadie", linux, () => {
  const { run } = fake({ seen: "[]" });
  assert.match(run("talk.mp4", "talk.json").stderr, /warning: nobody was found in 100% of the video, nor an animal or a vehicle: the middle of the picture is what is seen there/);
});

test("parseReframeArgs", () => {
  assert.deepEqual(parseReframeArgs(["a.mp4", "a.json", "--aspect", "4:5", "--json"]), { input: "a.mp4", output: "a.json", aspect: "4:5", json: true });
  assert.deepEqual(parseReframeArgs(["a.mp4", "b.MOV", "--size=1080x1920"]), { input: "a.mp4", output: "b.MOV", width: 1080, height: 1920 });
  assert.throws(() => parseReframeArgs(["a.mp4"]), /needs a video and an output/);
  assert.throws(() => parseReframeArgs(["a.mp4", "b.json", "c.json"]), /only one output/);
  assert.throws(() => parseReframeArgs(["a.mp4", "b.txt"]), /must end in \.json, \.mp4, \.mov, \.mkv or \.webm/);
  assert.throws(() => parseReframeArgs(["a.mp4", "./a.mp4"]), /same file/);
  assert.throws(() => parseReframeArgs(["a.mp4", "b.json", "--aspect", "0:5"]), /--aspect must be/);
  assert.throws(() => parseReframeArgs(["a.mp4", "b.mp4", "--size", "1080"]), /--size must be a width and a height in even numbers of pixels, such as 1080x1920, not 1080/);
  assert.throws(() => parseReframeArgs(["a.mp4", "b.mp4", "--size", "1081x1920"]), /even numbers/);
  assert.throws(() => parseReframeArgs(["a.mp4", "b.json", "--size", "1080x1920"]), /--size is for a new video: use --aspect/);
  assert.throws(() => parseReframeArgs(["a.mp4", "b.mp4", "--size", "1080x1920", "--aspect", "1:1"]), /--size already says the shape/);
  assert.throws(() => parseReframeArgs(["a.mp4", "b.json", "--zoom"]), /Unknown option: --zoom/);
});

test("los errores de la orden", linux, () => {
  const { run } = fake();
  const wrong = run("talk.mp4", "--json");
  assert.deepEqual([wrong.status, JSON.parse(wrong.stdout).ok], [2, false]);
  assert.equal(run("no.mp4", "a.json").status, 1);
  assert.match(run("--help").stdout, /Usage: fullgpu reframe/);
});
