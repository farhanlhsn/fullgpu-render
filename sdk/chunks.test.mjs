// Tests de partir un vídeo en trozos y volver a unirlo.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { confine, ffmpeg, gopSize, joinParts, renderPart, splitFrames } from "./chunks.mjs";

const NO_FFMPEG = spawnSync("ffmpeg", ["-version"]).status !== 0 && "necesita ffmpeg";

test("los cortes caen en los fotogramas clave que tendría el vídeo entero", () => {
  assert.equal(gopSize(29.97), 60);
  assert.deepEqual(splitFrames([0, 200], 3, 60), [[0, 60], [60, 180], [180, 200]]);
  assert.deepEqual(splitFrames([30, 330], 2, 60), [[30, 210], [210, 330]]);
  assert.deepEqual(splitFrames([0, 100], 8, 60), [[0, 60], [60, 100]], "no más trozos que grupos");
  assert.deepEqual(splitFrames([5, 6], 4), [[5, 6]]);
  for (const [total, parts] of [[1, 1], [599, 7], [600, 7], [601, 13]]) {
    const all = splitFrames([0, total], parts, 60);
    assert.deepEqual([all[0][0], all.at(-1)[1]], [0, total]);
    assert.ok(all.every(([a, b], i) => a < b && (i === 0 || all[i - 1][1] === a)), "sin huecos ni trozos vacíos");
  }
});

test("un tramo fuera de la composición se rechaza antes de abrir el motor", async () => {
  await assert.rejects(renderPart({ durationInFrames: 10 }, { exe: "/no/existe", out: "x.mp4", range: [5, 11] }), /frames 5-10 are outside the composition \(0-9\)/);
});

test("lo que pide otro no puede leer archivos de fuera de la carpeta de medios", async () => {
  const svg = (href) => ({ svgs: [{ id: "s", svg: `<svg xmlns="http://www.w3.org/2000/svg"><image href=${href}/></svg>` }] });
  const files = (file) => [{ images: [{ file }] }, { streams: [{ file }] }, { svgs: [{ file }] }, { audio: { file, clips: [] } }, { audio: { file: "a.mp3", clips: [{ file }] } }, svg(`"${file}"`), svg(`'${file}'`)];
  for (const part of [...files("a/b.png"), ...files("a/../b.png"), svg('"#id"'), svg('"data:image/png;base64,AA&amp;"'), { frames: [] }]) confine(part, "/m");
  for (const file of ["../b.png", "a/../../b.png", "/etc/x.png", "../m2/x.png"]) for (const part of files(file)) assert.throws(() => confine(part, "/m"), /outside the media folder/, JSON.stringify(part));
  confine({ images: [{ file: "../cache/a.png" }] }, "/m", ["/cache"]);
  assert.throws(() => confine({ images: [{ file: "../cache2/a.png" }] }, "/m", ["/cache"]), /outside/);
  assert.throws(() => confine(svg('"&#47;etc/x.png"'), "/m"), /outside/);
  assert.throws(() => confine({ svgs: [{ svg: '<!DOCTYPE svg [<!ENTITY a "x">]><svg/>' }] }, "/m"), /entities/);
  const comp = { width: 64, height: 36, fps: 30, durationInFrames: 2, background: "#000000", render: () => [{ type: "video", src: "../x.mp4", x: 0, y: 0, width: 64, height: 36 }] };
  await assert.rejects(renderPart(comp, { exe: process.execPath, out: join(tmpdir(), "no.mp4"), part: "audio", confined: true }), /outside the media folder/);
});

test("cancelar cierra un motor que no hace caso y no deja archivos", { skip: process.platform === "win32" && "necesita ejecutar un script" }, async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "fullgpu-chunks-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  // Un motor de mentira que empieza el vídeo y no acaba nunca.
  const exe = join(dir, "motor.cjs");
  writeFileSync(exe, `#!${process.execPath}
    require("readline").createInterface({ input: process.stdin }).once("line", (l) => { const { out } = JSON.parse(l); for (const f of ["", ".video.mp4"]) require("fs").writeFileSync(out + f, "x"); });
    setInterval(() => {}, 1000);`);
  chmodSync(exe, 0o755);
  const stop = new AbortController();
  const comp = { width: 64, height: 36, fps: 30, durationInFrames: 5, background: "#000000", render: () => [] };
  let frames = 0;
  const work = renderPart(comp, { exe, out: join(dir, "v.mp4"), signal: stop.signal, onProgress: (n) => (frames = n) });
  setTimeout(() => stop.abort(new Error("basta")), 300);
  await assert.rejects(work, /basta/);
  assert.equal(frames, 5);
  assert.deepEqual(readdirSync(dir), ["motor.cjs"]);
});

test("une trozos sin recodificar y sin perder ni repetir fotogramas", { skip: NO_FFMPEG }, async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "fullgpu-chunks-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const at = (f) => join(dir, f);
  const source = ["-f", "lavfi", "-i", "testsrc2=s=64x64:r=30:d=5"];
  const coding = ["-c:v", "mpeg4", "-g", "60", "-bf", "0", "-pix_fmt", "yuv420p"];
  const ranges = splitFrames([0, 150], 2, 60);
  const parts = await Promise.all(ranges.map(async ([a, b], i) => {
    const file = at(`tro'zo ${i}.mp4`);
    await ffmpeg([...source, "-vf", `trim=start_frame=${a}:end_frame=${b},setpts=PTS-STARTPTS`, ...coding, file]);
    return { file, frames: b - a };
  }));
  await ffmpeg(["-f", "lavfi", "-i", "sine=d=5", "-c:a", "aac", at("a.m4a")]);
  await joinParts({ parts, fps: 30, audio: at("a.m4a"), out: at("out.mp4") });
  const frames = (file, input) => execFileSync("ffmpeg", ["-v", "error", "-i", file, "-map", "0:v", "-f", "framemd5", "-"], { encoding: "utf8" }).split("\n").filter((l) => /^\d/.test(l)).map((l) => l.split(",").map((v) => v.trim())).map((v) => [v[2], v[5]]);
  const joined = frames(at("out.mp4"));
  assert.deepEqual(joined.map(([, md5]) => md5), parts.flatMap((p) => frames(p.file).map(([, md5]) => md5)), "los mismos fotogramas, en orden");
  const step = Number(joined[1][0]) - Number(joined[0][0]);
  assert.ok(joined.every(([pts], i) => Number(pts) === i * step), "a intervalos iguales también en la unión");
  const streams = execFileSync("ffprobe", ["-v", "error", "-show_entries", "stream=codec_name", "-of", "csv=p=0", at("out.mp4")], { encoding: "utf8" });
  assert.deepEqual(streams.trim().split("\n"), ["mpeg4", "aac"]);
});
