// `fullgpu track`, con un motor de mentira que dice por dónde van las cosas, y el modelo que busca caras ya en la caché.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { fileURLToPath } from "node:url";
import { track } from "./index.mjs";
import { FACES, parseTrackArgs } from "./track.mjs";

const CLI = fileURLToPath(new URL("./cli.mjs", import.meta.url));
const linux = { skip: process.platform === "win32" && "el motor de mentira es un script" };

/** Carpeta con un vídeo con sonido y un motor que encuentra una cara en su primera mitad (o ninguna) y sigue lo que le digan, sin moverse. */
function fake({ faces = `[{ from: 0, sure: 0.9, frames: Array(30).fill([0.5, 0.5, 0.1, 0.3]) }]` } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "track-"));
  const engine = join(dir, "engine");
  writeFileSync(engine, `#!${process.execPath}
    const fs = require("fs"), parts = [];
    if (process.argv[2] === "--track") {
      const wanted = JSON.parse(process.argv[4]);
      fs.writeFileSync(__dirname + "/asked.json", process.argv[4]);
      console.log(JSON.stringify({ progress: { frames: 500, of: 1000 } }));
      const marks = (wanted.marks ?? []).map(({ at, area: [a, b, c, d] }) => ({ from: Math.round(at * 30), size: [(c - a) * 320, (d - b) * 180], frames: [[(a + c) / 2, (b + d) / 2, 1, 0], null, [(a + c) / 2, (b + d) / 2, 1, 0]] }));
      console.log(JSON.stringify({ fps: 30, start: 0, slack: 0, width: 320, height: 180, frames: 60, cuts: [], marks, faces: wanted.faces ? ${faces} : [], warnings: ["decoded on the CPU"] }));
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
  writeFileSync(join(models, basename(FACES.url)), "model");
  const env = { ...process.env, FULLGPU_BIN: engine, XDG_CACHE_HOME: dir };
  const read = (name) => JSON.parse(readFileSync(join(dir, name)));
  return { dir, env, layout: () => read("run.json"), asked: () => read("asked.json"), run: (...args) => spawnSync(process.execPath, [CLI, "track", ...args], { cwd: dir, env, encoding: "utf8" }) };
}

test("a un .json: las caras, y lo que se marca", linux, () => {
  const { dir, run, asked } = fake();
  const both = run("talk.mp4", "src/talk.json", "--faces", "--box", "ball=80,45,32,18@0.5", "--box", "0,0,16,18");
  assert.equal(both.status, 0, both.stderr);
  assert.match(both.stdout, /^src\/talk\.json: 2\.0 s of video, 1 face and 2 boxes followed, in \d+\.\d s\n {2}ball: 0\.50 s to 0\.60 s\n {2}box 2: 0\.00 s to 0\.10 s\n$/);
  assert.equal(both.stderr.trim(), "warning: decoded on the CPU");
  const { faces, marks } = asked();
  assert.equal(basename(faces), basename(FACES.url));
  assert.deepEqual(marks, [{ at: 0.5, area: [0.25, 0.25, 0.35, 0.35] }, { at: 0, area: [0, 0, 0.05, 0.1] }]);
  const data = JSON.parse(readFileSync(join(dir, "src/talk.json")));
  assert.deepEqual([data.fps, data.width, data.height, data.frames], [30, 320, 180, 60]);
  assert.deepEqual(data.tracks.map((t) => [t.kind, t.name, t.from, t.size, t.frames.length]), [["box", "ball", 15, [32, 18], 3], ["box", undefined, 0, [16, 18], 3], ["face", undefined, 0, [32, 54], 30]]);
  assert.ok(!readdirSync(dir).some((f) => f.endsWith(".part")));
  const { seconds, ...told } = JSON.parse(run("talk.mp4", "talk.json", "--box", "80,45,32,18@0.5", "--json").stdout);
  assert.ok(seconds >= 0);
  assert.deepEqual(told, { ok: true, command: "track", files: ["talk.json"], faces: 0, boxes: [{ start: 0.5, end: 0.6 }], frames: 60, durationSeconds: 2, warnings: ["decoded on the CPU"] });
  assert.ok(!("faces" in asked()));
});

/** Lo que se pinta en el fotograma `f`: el vídeo y, encima, lo demás. */
const drawn = (parts, f) => parts.flatMap((p) => p.frames ?? []).find((x) => x.frame === f || x.f === f) ?? parts.flatMap((p) => p.frames ?? [])[f];

test("a un vídeo con las caras tapadas, con su sonido", linux, () => {
  const { dir, run, layout } = fake();
  const covered = run("talk.mp4", "safe.mp4", "--faces");
  assert.equal(covered.status, 0, covered.stderr);
  assert.ok(existsSync(join(dir, "safe.mp4")));
  const parts = layout();
  const text = JSON.stringify(parts);
  assert.match(text, /"backdrop":\{"filters":\[\{"kind":"blur"/);
  assert.match(text, /talk\.mp4/);
  assert.ok(!/"color":\[1,1,1,1\]/.test(JSON.stringify(drawn(parts, 5))), "solo se ve lo de detrás, borroso");
  assert.ok(parts.some((p) => p.audio?.clips?.length));
  assert.match(JSON.stringify(drawn(parts, 5)), /backdrop/);
  assert.ok(!/backdrop/.test(JSON.stringify(drawn(parts, 45))));

  run("talk.mp4", "red.mp4", "--faces", "--cover", "#ff0000");
  assert.ok(!/backdrop/.test(JSON.stringify(layout())));
  run("talk.mp4", "lines.mp4", "--box", "ball=80,45,32,18", "--cover", "outline");
  assert.match(JSON.stringify(layout()), /"text":"ball"/);
});

test("track(): lo mismo desde un programa", linux, async () => {
  const { dir, env } = fake({ faces: "[]" });
  const before = { FULLGPU_BIN: process.env.FULLGPU_BIN, XDG_CACHE_HOME: process.env.XDG_CACHE_HOME };
  Object.assign(process.env, { FULLGPU_BIN: env.FULLGPU_BIN, XDG_CACHE_HOME: env.XDG_CACHE_HOME });
  try {
    const input = join(dir, "talk.mp4");
    const seen = [];
    const { paths, warnings, faces, boxes } = await track({ input, faces: true, onProgress: ({ progress }) => seen.push(progress) });
    assert.deepEqual([paths.tracks, faces, boxes], [[], 0, []]);
    assert.ok(warnings.includes("no faces were found"), warnings.join());
    assert.deepEqual(seen, [0.5, 1]);
    const late = await track({ input, boxes: [{ x: 0, y: 0, width: 32, height: 18, at: 9 }] });
    assert.ok(late.warnings.some((w) => /the box 1 is marked at 9 s, but the video lasts 2 s/.test(w)), late.warnings.join());
    const wrong = [
      [{ input }, /what to follow: faces, boxes or both/],
      [{ faces: true }, /track\(\) needs an input/],
      [{ input: join(dir, "none.mp4"), faces: true }, /none\.mp4 not found/],
      [{ input, boxes: [{ x: 0, y: 0, width: 0, height: 5 }] }, /the box 1 must have x, y, width and height in pixels of the video/],
      [{ input, boxes: [{ x: 0, y: 0, width: 5, height: 5, name: "a" }, { x: 300, y: 0, width: 50, height: 20, name: "ball" }] }, /the box ball \(300,0,50,20\) does not fit in the picture, which is 320x180/],
      [{ input, faces: true, out: join(dir, "a.mp4"), cover: "blurr" }, /cover must be "blur", "outline" or a CSS color, not blurr/],
    ];
    for (const [options, message] of wrong) await assert.rejects(track(options), message);
    await assert.rejects(track({ input, faces: true, signal: AbortSignal.abort(new Error("cancelled")) }), /cancelled/);
  } finally {
    for (const [k, v] of Object.entries(before)) v == null ? delete process.env[k] : (process.env[k] = v);
  }
});

test("parseTrackArgs", () => {
  assert.deepEqual(parseTrackArgs(["a.mp4", "b.json", "--faces"]), { input: "a.mp4", output: "b.json", faces: true, boxes: [] });
  assert.deepEqual(parseTrackArgs(["a.mp4", "b.mp4", "--box=1,2.5,30,40@12.5", "--box", "red car = 1, 2, 3, 4", "--cover", "red", "--json"]), {
    input: "a.mp4", output: "b.mp4", boxes: [{ x: 1, y: 2.5, width: 30, height: 40, at: 12.5 }, { name: "red car", x: 1, y: 2, width: 3, height: 4 }], cover: "red", json: true,
  });
  assert.deepEqual(parseTrackArgs(["--help"]), { help: true });
  const wrong = [
    [["a.mp4"], /needs a video and an output/],
    [["a.mp4", "b.json"], /what to follow: --faces, --box or both/],
    [["a.mp4", "b.json", "c.json", "--faces"], /only one output/],
    [["a.mp4", "b.txt", "--faces"], /must end in \.json, \.mp4, \.mov, \.mkv or \.webm/],
    [["a.mp4", "./a.mp4", "--faces"], /the same file/],
    [["a.mp4", "b.json", "--box", "1,2,3"], /--box must be .*x,y,width,height.*, not 1,2,3/],
    [["a.mp4", "b.json", "--box"], /--box needs a value/],
    [["a.mp4", "b.json", "--faces", "--cover", "red"], /--cover is for a new video/],
    [["a.mp4", "b.json", "--faces", "--nope"], /Unknown option: --nope/],
  ];
  for (const [argv, message] of wrong) assert.throws(() => parseTrackArgs(argv), message);
});

test("un error sale en texto o en JSON", linux, () => {
  const { run } = fake();
  const plain = run("nope.mp4", "x.json", "--faces");
  assert.deepEqual([plain.status, plain.stderr.trim()], [1, "Error: nope.mp4 not found"]);
  const json = run("talk.mp4", "--json");
  assert.equal(json.status, 2);
  assert.deepEqual([JSON.parse(json.stdout).ok, JSON.parse(json.stdout).command], [false, "track"]);
  assert.match(run("--help").stdout, /^Usage: fullgpu track <video>/);
});
