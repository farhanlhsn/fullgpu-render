// `fullgpu stabilize`, con un motor de mentira que dice cómo se ha movido la cámara.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { stabilize } from "./index.mjs";
import { parseStabilizeArgs } from "./stabilize.mjs";

const CLI = fileURLToPath(new URL("./cli.mjs", import.meta.url));
const linux = { skip: process.platform === "win32" && "el motor de mentira es un script" };

/** Carpeta con un vídeo con sonido, otro sin él, y un motor que mide un temblor inventado y guarda lo que le mandan pintar. */
function fake({ lost = 0 } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "stabilize-"));
  const engine = join(dir, "engine");
  writeFileSync(engine, `#!${process.execPath}
    const fs = require("fs"), parts = [];
    if (process.argv[2] === "--motion") {
      console.log(JSON.stringify({ progress: { frames: 30, of: 60 } }));
      const motions = Array.from({ length: 59 }, (_, i) => i < ${lost} ? null : [0.01 * Math.sin(i), 0.008 * Math.cos(i * 0.7), 0.002 * Math.sin(i * 0.4), 0]);
      console.log(JSON.stringify({ fps: 30, start: 0, width: 320, height: 180, motions, cuts: [], warnings: ["decoded on the CPU"] }));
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
  const ffmpeg = (...args) => execFileSync("ffmpeg", ["-v", "error", "-y", ...args]);
  ffmpeg("-f", "lavfi", "-i", "testsrc=s=320x180:r=30:d=2", "-f", "lavfi", "-i", "sine=d=2", "-c:v", "mpeg4", "-c:a", "aac", join(dir, "clip.mp4"));
  ffmpeg("-f", "lavfi", "-i", "testsrc=s=321x180:r=30:d=2", "-c:v", "ffv1", join(dir, "mute.mkv"));
  const env = { ...process.env, FULLGPU_BIN: engine };
  return { dir, engine, layout: () => JSON.parse(readFileSync(join(dir, "run.json"))), run: (...args) => spawnSync(process.execPath, [CLI, "stabilize", ...args], { cwd: dir, env, encoding: "utf8" }) };
}

test("a un .json, para usarlo en una composición", linux, () => {
  const { dir, run } = fake();
  const plain = run("clip.mp4", "src/clip.json");
  assert.equal(plain.status, 0, plain.stderr);
  assert.match(plain.stdout, /src\/clip\.json: 2\.0 s of video, shake of \d+\.\d px per frame down to \d+\.\d, zoom 1\.\d\d/);
  assert.match(plain.stderr, /warning: decoded on the CPU/);
  const data = JSON.parse(readFileSync(join(dir, "src/clip.json")));
  assert.deepEqual([Object.keys(data), data.fps, data.frames.length, data.frames[0].length], [["fps", "start", "zoom", "frames"], 30, 60, 4]);
  assert.ok(data.frames.every((f) => f[3] === data.frames[0][3]) || data.zoom < 1.2);
  const { ok, command, files, zoom, shake, frames, warnings } = JSON.parse(run("clip.mp4", "clip.json", "--json").stdout);
  assert.deepEqual([ok, command, files, zoom, frames, warnings], [true, "stabilize", ["clip.json"], data.zoom, 60, ["decoded on the CPU"]]);
  assert.ok(shake.before > shake.after);
  assert.ok(!readdirSync(dir).some((f) => f.endsWith(".part")));
});

test("a un vídeo, con su sonido y del mismo tamaño", linux, () => {
  const { dir, run, layout } = fake();
  const plain = run("clip.mp4", "steady.mp4");
  assert.equal(plain.status, 0, plain.stderr);
  assert.ok(existsSync(join(dir, "steady.mp4")));
  const parts = layout();
  assert.deepEqual([parts[0].scene.width, parts[0].scene.height, parts[0].scene.fps, parts.flatMap((p) => p.frames ?? []).length], [320, 180, 30, 60]);
  assert.equal(parts.at(-1).audio.clips.length, 1);
  assert.equal(new Set(parts.flatMap((p) => p.frames ?? []).map((f) => JSON.stringify(f.draws))).size, 60);
  // Sin sonido, y de un ancho impar.
  assert.equal(run("mute.mkv", "mute.mp4").status, 0);
  assert.deepEqual([layout()[0].scene.width, layout().at(-1).audio], [320, null]);
});

test("stabilize(): los datos para video({ stabilize })", linux, async (tc) => {
  const { dir, engine } = fake({ lost: 40 });
  const old = process.env.FULLGPU_BIN;
  tc.after(() => (old == null ? delete process.env.FULLGPU_BIN : (process.env.FULLGPU_BIN = old)));
  process.env.FULLGPU_BIN = engine;
  const seen = [];
  const { steady, zoom, frames, warnings } = await stabilize({ input: join(dir, "clip.mp4"), maxZoom: 1.3, onProgress: (p) => seen.push(p.progress) });
  assert.deepEqual([steady.frames.length, steady.zoom, frames], [60, zoom, 60]);
  assert.deepEqual(seen, [0.5, 1]);
  assert.match(warnings.join("\n"), /the camera could not be followed in 68% of the video/);
  await assert.rejects(stabilize({ input: join(dir, "no.mp4") }), /no\.mp4 not found/);
  await assert.rejects(stabilize({ input: join(dir, "clip.mp4"), maxZoom: 1 }), /maxZoom must be a number above 1 and up to 3/);
  await assert.rejects(stabilize({}), /needs an input/);
  await assert.rejects(stabilize({ input: join(dir, "clip.mp4"), signal: AbortSignal.abort(new Error("cancelled")) }), /cancelled/);
});

test("parseStabilizeArgs", () => {
  assert.deepEqual(parseStabilizeArgs(["a.mp4", "a.json", "--max-zoom", "1.3", "--json"]), { input: "a.mp4", output: "a.json", maxZoom: 1.3, json: true });
  assert.deepEqual(parseStabilizeArgs(["a.mp4", "b.MOV", "--max-zoom=1.5"]), { input: "a.mp4", output: "b.MOV", maxZoom: 1.5 });
  assert.throws(() => parseStabilizeArgs(["a.mp4"]), /needs a video and an output/);
  assert.throws(() => parseStabilizeArgs(["a.mp4", "b.json", "c.json"]), /only one output/);
  assert.throws(() => parseStabilizeArgs(["a.mp4", "b.txt"]), /must end in \.json, \.mp4, \.mov, \.mkv or \.webm/);
  assert.throws(() => parseStabilizeArgs(["a.mp4", "./a.mp4"]), /same file/);
  assert.throws(() => parseStabilizeArgs(["a.mp4", "b.json", "--max-zoom", "9"]), /--max-zoom must be a number above 1 and up to 3/);
  assert.throws(() => parseStabilizeArgs(["a.mp4", "b.json", "--strong"]), /Unknown option: --strong/);
});

test("los errores de la orden", linux, () => {
  const { run } = fake();
  const wrong = run("clip.mp4", "--json");
  assert.deepEqual([wrong.status, JSON.parse(wrong.stdout).ok], [2, false]);
  assert.equal(run("no.mp4", "a.json").status, 1);
  assert.match(run("--help").stdout, /Usage: fullgpu stabilize/);
});
