// Escenas: de los cambios que encuentra el motor a la lista de escenas, y la orden entera con un motor de mentira (no hace falta GPU;
// lo que encuentra el de verdad lo prueba native/src/scenes.rs).
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { detectScenes } from "./index.mjs";
import { parseScenesArgs, scenesOf } from "./scenes.mjs";

const CLI = fileURLToPath(new URL("./cli.mjs", import.meta.url));
const cut = (at) => ({ from: at, to: at, kind: "cut" });
/** Lo que da el motor, que habla en segundos, de un vídeo con esos `frames` y cambios en fotogramas suyos. */
const inSeconds = ({ fps, start = 0, frames, changes }) => ({ fps, start, end: start + frames / fps, changes: changes.map((c) => ({ ...c, from: start + c.from / fps, to: start + c.to / fps })) });

test("scenesOf: entre cada dos cambios hay una escena, y lo que se funde no es de ninguna", () => {
  const found = inSeconds({ fps: 25, frames: 200, changes: [cut(50), { from: 100, to: 120, kind: "dissolve" }, { from: 180, to: 200, kind: "fade" }] });
  assert.deepEqual(scenesOf(found), [
    { startFrame: 0, durationInFrames: 50, startSeconds: 0, endSeconds: 2, transition: null },
    { startFrame: 50, durationInFrames: 50, startSeconds: 2, endSeconds: 4, transition: "cut" },
    { startFrame: 120, durationInFrames: 60, startSeconds: 4.8, endSeconds: 7.2, transition: "dissolve" },
  ]);
  assert.deepEqual(scenesOf(inSeconds({ fps: 25, start: 0, frames: 50, changes: [{ from: 0, to: 10, kind: "fade" }] })), [{ startFrame: 10, durationInFrames: 40, startSeconds: 0.4, endSeconds: 2, transition: "fade" }]);
  assert.deepEqual(scenesOf(inSeconds({ fps: 25, start: 0, frames: 0, changes: [] })), []);
});

test("scenesOf: sin contar los fundidos encadenados, la escena sigue", () => {
  const found = inSeconds({ fps: 25, frames: 200, changes: [cut(50), { from: 100, to: 120, kind: "dissolve" }, { from: 180, to: 200, kind: "fade" }] });
  assert.deepEqual(scenesOf(found, 25, { dissolves: false }), [
    { startFrame: 0, durationInFrames: 50, startSeconds: 0, endSeconds: 2, transition: null },
    { startFrame: 50, durationInFrames: 130, startSeconds: 2, endSeconds: 7.2, transition: "cut" },
  ]);
});

test("scenesOf: a otros fps, ningún fotograma enseña la escena de al lado", () => {
  for (const [own, fps] of [[29.97, 30], [24, 30], [30, 24], [30000 / 1001, 30], [25, 60], [24000 / 1001, 24], [60, 25]]) {
    const changes = [cut(37), cut(101), { from: 133, to: 140, kind: "dissolve" }, cut(222)];
    const limits = [[0, 37], [37, 101], [101, 133], [140, 222], [222, 300]];
    const scenes = scenesOf(inSeconds({ fps: own, frames: 300, changes }), fps);
    assert.equal(scenes.length, 5);
    for (const [i, s] of scenes.entries()) {
      // El fotograma del vídeo que se ve en cada uno de la composición. El motor puede enseñarlo hasta `early` segundos antes de su hora.
      const shown = (f, early = 0) => Math.floor((f / fps + early) * own + 1e-4);
      const [from, to] = limits[i];
      const name = `${own} -> ${fps}, escena ${i}`;
      assert.ok(shown(s.startFrame) >= from && shown(s.startFrame + s.durationInFrames - 1, 0.002) < to, name);
      assert.ok(shown(s.startFrame - 1) < from && shown(s.startFrame + s.durationInFrames, 0.003) >= to, `${name}: y no falta ninguno`);
      // Y lo mismo empezando en su segundo, como en el SDK.
      assert.ok(Math.floor((s.startSeconds + (s.durationInFrames - 1) / fps + 0.002) * own + 1e-4) < to, name);
    }
  }
});

test("scenesOf: un fotograma que la composición pide justo antes de un corte ya es de la escena siguiente", () => {
  // Visto en una película a 29,97 fps en una composición a 30: el 6004 cae 0,13 ms antes del corte, y el motor ya enseña lo que viene.
  const [before, after] = scenesOf({ fps: 29.97, start: 0, end: 210, changes: [{ from: 200.133467, to: 200.166834, kind: "cut" }] }, 30);
  assert.deepEqual([before.durationInFrames, after.startFrame], [6004, 6006]);
});

test("scenesOf: la imagen que empieza más tarde que el archivo, y lo que no llega a un fotograma", () => {
  const [first] = scenesOf(inSeconds({ fps: 25, start: 0.5, frames: 50, changes: [] }));
  assert.deepEqual([first.startSeconds, first.endSeconds, first.startFrame, first.durationInFrames], [0.5, 2.5, 13, 50]);
  assert.equal(scenesOf(inSeconds({ fps: 240, start: 0, frames: 480, changes: [cut(241), cut(244)] }), 24).length, 2, "3 fotogramas de 240 fps no se ven a 24");
});

test("parseScenesArgs: el vídeo, la salida y los fps", () => {
  assert.deepEqual(parseScenesArgs(["a.mp4"]), { input: "a.mp4" });
  assert.deepEqual(parseScenesArgs(["a.mp4", "b.json", "--fps=30", "--json"]), { input: "a.mp4", output: "b.json", fps: 30, json: true });
  assert.deepEqual(parseScenesArgs(["--fps", "29.97", "a.mp4"]), { input: "a.mp4", fps: 29.97 });
  assert.deepEqual(parseScenesArgs(["a.mp4", "--no-dissolves"]), { input: "a.mp4", dissolves: false });
  assert.deepEqual(parseScenesArgs(["a.mp4", "-h"]), { help: true });
  assert.throws(() => parseScenesArgs([]), /needs a video/);
  assert.throws(() => parseScenesArgs(["a.mp4", "b.csv"]), /must end in \.json/);
  assert.throws(() => parseScenesArgs(["a.mp4", "b.json", "c.json"]), /only one output/);
  assert.throws(() => parseScenesArgs(["a.mp4", "--fps", "x"]), /fps must be a number above 0/);
  assert.throws(() => parseScenesArgs(["a.mp4", "--fps"]), /needs a value/);
  assert.throws(() => parseScenesArgs(["a.mp4", "--threshold", "3"]), /Unknown option: --threshold/);
  assert.throws(() => parseScenesArgs(["a.json", "./a.json"]), /same file/);
});

const linux = { skip: process.platform === "win32" && "el motor de mentira es un script" };

/** Carpeta con un vídeo y un motor de mentira que ejecuta `body`. */
function fake(body) {
  const dir = mkdtempSync(join(tmpdir(), "scenes-"));
  const engine = join(dir, "engine");
  writeFileSync(engine, `#!${process.execPath}\n${body}`);
  chmodSync(engine, 0o755);
  writeFileSync(join(dir, "film.mp4"), "vídeo");
  const env = { ...process.env, FULLGPU_BIN: engine };
  return { dir, env, engine, run: (...args) => spawnSync(process.execPath, [CLI, "scenes", ...args], { cwd: dir, env, encoding: "utf8" }) };
}
const FOUND = { ...inSeconds({ fps: 25, frames: 200, changes: [cut(50), { from: 100, to: 120, kind: "dissolve" }] }), ms: 12, warnings: ["film.mp4 is decoded on the CPU"] };
const good = `
  require("fs").writeFileSync(__dirname + "/args.txt", process.argv.slice(2).join("\\n"));
  console.log(JSON.stringify({ progress: { frames: 100, of: 200 } }));
  console.log(JSON.stringify(${JSON.stringify(FOUND)}));`;

test("fullgpu scenes: escribe las escenas en un .json", linux, () => {
  const t = fake(good);
  const r = t.run("film.mp4", "out/scenes.json", "--fps", "50", "--json");
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual({ ...JSON.parse(r.stdout), seconds: 0 }, { ok: true, command: "scenes", files: ["out/scenes.json"], count: 3, fps: 50, durationSeconds: 8, seconds: 0, warnings: FOUND.warnings });
  const written = JSON.parse(readFileSync(join(t.dir, "out/scenes.json"), "utf8"));
  assert.deepEqual([written.fps, written.durationSeconds, written.scenes.length], [50, 8, 3]);
  assert.deepEqual(written.scenes[2], { startFrame: 240, durationInFrames: 160, startSeconds: 4.8, endSeconds: 8, transition: "dissolve" });
  assert.deepEqual(readFileSync(join(t.dir, "args.txt"), "utf8").split("\n"), ["--scenes", join(t.dir, "film.mp4")]);
});

test("fullgpu scenes: sin salida, las enseña", linux, () => {
  const t = fake(good);
  const r = t.run("film.mp4");
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /^ *1 +0:00\.00 +2\.00 s$/m);
  assert.match(r.stdout, /^ *3 +0:04\.80 +3\.20 s +dissolve$/m);
  assert.match(r.stdout, /3 scenes in 8\.0 s of video/);
  assert.match(r.stderr, /warning: film\.mp4 is decoded on the CPU/);
  const json = JSON.parse(t.run("film.mp4", "--json").stdout);
  assert.equal(json.scenes.length, 3);
  assert.ok(!("files" in json));
  assert.equal(JSON.parse(t.run("film.mp4", "--no-dissolves", "--json").stdout).count, 2);
});

test("fullgpu scenes: errores claros, sin dejar archivos a medias", linux, () => {
  const t = fake(`console.error("Error: could not read the video film.mp4: moov atom not found"); process.exit(1);`);
  assert.match(t.run("nada.mp4", "a.json").stderr, /nada\.mp4 not found/);
  const r = t.run("film.mp4", "a.json", "--json");
  assert.equal(r.status, 1);
  assert.deepEqual(JSON.parse(r.stdout), { ok: false, command: "scenes", error: "could not read the video film.mp4: moov atom not found" });
  assert.ok(!existsSync(join(t.dir, "a.json")));
  assert.equal(t.run("film.mp4", "a.txt").status, 2);
  assert.match(t.run("--help").stdout, /Usage: fullgpu scenes/);
});

test("detectScenes: dice cómo va y se puede cancelar", linux, async (tc) => {
  const t = fake(good);
  const old = process.env.FULLGPU_BIN;
  tc.after(() => (old == null ? delete process.env.FULLGPU_BIN : (process.env.FULLGPU_BIN = old)));
  process.env.FULLGPU_BIN = t.engine;
  const input = join(t.dir, "film.mp4");
  const told = [];
  const { scenes, warnings, fps } = await detectScenes({ input, onProgress: (p) => told.push(p) });
  assert.deepEqual([scenes.length, warnings, fps, told], [3, FOUND.warnings, 25, [{ progress: 0.5 }, { progress: 1 }]]);
  assert.equal((await detectScenes({ input, dissolves: false })).scenes.length, 2);
  await assert.rejects(detectScenes(), /needs an input/);
  await assert.rejects(detectScenes({ input, fps: 0 }), /fps must be a number above 0/);

  const slow = fake(`require("fs").writeFileSync(${JSON.stringify(join(t.dir, "pid"))}, String(process.pid)); console.log(JSON.stringify({ progress: { frames: 1, of: null } })); setInterval(() => {}, 1000);`);
  process.env.FULLGPU_BIN = slow.engine;
  const cancel = new AbortController();
  await assert.rejects(detectScenes({ input, signal: cancel.signal, onProgress: () => cancel.abort(new Error("ya no")) }), /ya no/);
  assert.throws(() => process.kill(Number(readFileSync(join(t.dir, "pid"), "utf8")), 0), "el motor se ha parado");
});

test("fullgpu scenes: Ctrl-C lo cancela", linux, async () => {
  const t = fake(`console.log(JSON.stringify({ progress: { frames: 1, of: 9 } })); require("fs").writeFileSync("ready", ""); setInterval(() => {}, 1000);`);
  const child = spawn(process.execPath, [CLI, "scenes", "film.mp4", "a.json", "--json"], { cwd: t.dir, env: t.env });
  let out = "";
  child.stdout.on("data", (d) => (out += d));
  while (!existsSync(join(t.dir, "ready"))) await new Promise((r) => setTimeout(r, 20));
  child.kill("SIGINT");
  assert.equal(await new Promise((r) => child.on("close", r)), 130);
  assert.deepEqual(JSON.parse(out), { ok: false, command: "scenes", error: "cancelled" });
  assert.ok(!existsSync(join(t.dir, "a.json")));
});
