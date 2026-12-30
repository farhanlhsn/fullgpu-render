// Los scopes: las cuentas y los dibujos, con fotogramas inventados, y la orden entera con un motor de mentira (no hace falta GPU).
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { deflateSync, crc32 } from "node:zlib";
import { scopes } from "./index.mjs";
import { parseScopesArgs } from "./scopes.mjs";
import { SCOPES, countOf, draw, levelsOf, marksOf } from "./studio/ui/scope.js";

const CLI = fileURLToPath(new URL("./cli.mjs", import.meta.url));

/** Un fotograma RGBA con el color (0-255) que da `at(x, y)`. */
function frame(w, h, at) {
  const px = new Uint8ClampedArray(w * h * 4);
  for (let i = 0; i < w * h; i++) px.set([...at(i % w, Math.floor(i / w)), 255], i * 4);
  return px;
}
/** El color de un punto de un dibujo, por su parte del ancho y del alto. */
const spot = ({ data, width, height }, x, y) => [...data.subarray(4 * (Math.min(height - 1, Math.floor(y * height)) * width + Math.min(width - 1, Math.floor(x * width)))).subarray(0, 3)];
const light = (c) => Math.max(...c);
/** En qué parte del alto está lo más brillante de una columna. */
function brightest(d, x) {
  let best = 0;
  for (let i = 0; i < d.height; i++) if (light(spot(d, x, (i + 0.5) / d.height)) > light(spot(d, x, (best + 0.5) / d.height))) best = i;
  return 1 - (best + 0.5) / d.height;
}

test("levelsOf: lo oscuro, lo medio y lo claro, y cuánto no tiene detalle", () => {
  // Un degradado de gris de 0 a 255, y encima una franja blanca (10 %) y otra negra (5 %).
  const grey = (v) => [v, v, v];
  const l = levelsOf(countOf(frame(256, 200, (x, y) => (y < 20 ? grey(255) : y < 30 ? grey(0) : grey(x))), 256, 200));
  assert.deepEqual([l.luma.black, l.luma.white], [0, 100]);
  assert.ok(Math.abs(l.luma.middle - 53) < 1.5, `${l.luma.middle}`);
  assert.ok(Math.abs(l.clipped - 10.7) < 0.2 && Math.abs(l.crushed - 5.7) < 0.2, `${l.clipped} ${l.crushed}`);
  assert.equal(l.saturation, 0);
  assert.deepEqual(l.red, l.green);
  // Un naranja liso: el rojo está al tope, aunque la imagen no sea blanca.
  const orange = levelsOf(countOf(frame(64, 36, () => [255, 128, 0]), 64, 36));
  assert.deepEqual([orange.red.middle, orange.green.middle, orange.blue.middle], [100, 50.2, 0]);
  assert.deepEqual([orange.red.full, orange.green.full, orange.blue.empty], [100, 0, 100]);
  assert.deepEqual([orange.clipped, orange.crushed], [0, 0]);
  assert.ok(orange.saturation > 50, `${orange.saturation}`);
});

test("countOf: de una imagen grande mira solo una parte, y sale lo mismo", () => {
  const px = frame(640, 360, (x, y) => [x % 256, y % 256, 90]);
  const [all, some] = [countOf(px, 640, 360), countOf(px, 640, 360, { most: 30000 })];
  assert.ok(some.total <= 30000 && some.total > 10000, `${some.total}`);
  assert.ok(Math.abs(levelsOf(all).luma.middle - levelsOf(some).luma.middle) < 1);
});

test("waveform y parade: cada columna enseña lo claro que es ese trozo de la imagen", () => {
  // De negro a la izquierda a blanco a la derecha, con el azul al revés.
  const c = countOf(frame(512, 64, (x) => [x / 2, x / 2, 255 - x / 2]), 512, 64);
  const parade = draw("parade", c);
  for (const [channel, up] of [[0, true], [1, true], [2, false]]) {
    for (const x of [0.2, 0.5, 0.8]) {
      const [seen, due] = [brightest(parade, (channel + 0.02 + x * 0.96) / 3), up ? x : 1 - x];
      assert.ok(Math.abs(seen - due) < 0.02, `canal ${channel} en ${x}: ${seen}`);
    }
  }
  const tint = spot(parade, (0.02 + 0.5 * 0.96) / 3, 1 - brightest(parade, (0.02 + 0.5 * 0.96) / 3));
  assert.ok(tint[0] > tint[1] && tint[0] > tint[2], "el rojo se pinta de rojo");
  const wave = draw("waveform", countOf(frame(512, 64, (x) => [x / 2, x / 2, x / 2]), 512, 64));
  for (const x of [0.1, 0.5, 0.9]) assert.ok(Math.abs(brightest(wave, x) - x) < 0.01);
  assert.ok(light(spot(wave, 0.5, 0.1)) < 40, "donde no hay nada, el fondo");
});

test("vectorscope: el gris cae en el centro, y cada barra de color en su caja", () => {
  const shown = (color) => draw("vectorscope", countOf(frame(64, 64, () => color), 64, 64));
  assert.ok(light(spot(shown([120, 120, 120]), 0.5, 0.5)) > 150);
  const { boxes } = marksOf("vectorscope");
  const bars = { R: [191, 0, 0], Mg: [191, 0, 191], B: [0, 0, 191], Cy: [0, 191, 191], G: [0, 191, 0], Yl: [191, 191, 0] };
  assert.deepEqual(boxes.map((b) => b.text).sort(), Object.keys(bars).sort());
  for (const { text, x, y, size } of boxes) {
    const { data, width, height } = shown(bars[text]);
    const lit = [];
    for (let i = 0; i < width * height; i++) if (light(data.subarray(4 * i, 4 * i + 3)) > 150) lit.push([((i % width) + 0.5) / width, (Math.floor(i / width) + 0.5) / height]);
    assert.ok(lit.length && lit.every(([u, v]) => Math.abs(u - x) < size / 2 && Math.abs(v - y) < size / 2), `${text}: ${JSON.stringify(lit.slice(0, 3))} y no ${x}, ${y}`);
  }
  const red = boxes.find((b) => b.text === "R");
  assert.ok(red.y < 0.2 && red.x < 0.5, "el rojo, arriba y un poco a la izquierda");
});

test("histogram: la altura es cuántos píxeles hay de cada claridad, y lo quemado no aplasta lo demás", () => {
  const px = frame(256, 100, (x, y) => (y < 60 ? [255, 255, 255] : x < 200 ? [64, 64, 64] : [160, 160, 160]));
  const h = draw("histogram", countOf(px, 256, 100));
  const height = (x) => {
    let n = 0;
    for (let i = 0; i < h.height; i++) n += light(spot(h, x, (i + 0.5) / h.height)) > 60;
    return n / h.height;
  };
  assert.ok(height(64.5 / 256) > 0.9, `${height(64.5 / 256)}`);
  assert.ok(Math.abs(height(160.5 / 256) / height(64.5 / 256) - 0.28) < 0.05, `${height(160.5 / 256)}`);
  assert.ok(height(110 / 256) < 0.05);
});

test("todos tienen dibujo y marcas, también de una imagen negra", () => {
  const c = countOf(frame(16, 16, () => [0, 0, 0]), 16, 16);
  for (const kind of SCOPES) {
    const { data, width, height } = draw(kind, c);
    assert.equal(data.length, width * height * 4);
    const { lines, labels } = marksOf(kind);
    assert.ok(lines.length && [...lines.flat(), ...labels.flatMap((l) => [l.x, l.y])].every((v) => v >= 0 && v <= 1), kind);
  }
  assert.throws(() => draw("nope", c), /unknown scope/);
});

test("parseScopesArgs: el archivo, la imagen y los momentos", () => {
  assert.deepEqual(parseScopesArgs(["a.mp4"]), { input: "a.mp4" });
  assert.deepEqual(parseScopesArgs(["a.mp4", "o/s.png", "--at=2,8.5", "--json"]), { input: "a.mp4", out: "o/s.png", at: [2, 8.5], json: true });
  assert.deepEqual(parseScopesArgs(["-h"]), { help: true });
  assert.throws(() => parseScopesArgs([]), /needs a video or an image/);
  assert.throws(() => parseScopesArgs(["a.mp4", "s.mp4"]), /\.png, \.jpg or \.webp/);
  assert.throws(() => parseScopesArgs(["a.png", "a.png"]), /same file/);
  assert.throws(() => parseScopesArgs(["a.mp4", "b.png", "c.png"]), /only one/);
  for (const at of ["x", "-1", "", "1,,2"]) assert.throws(() => parseScopesArgs(["a.mp4", `--at=${at}`]), /--at must be seconds/, at);
  assert.throws(() => parseScopesArgs(["a.mp4", "--width", "3"]), /Unknown option: --width/);
});

// ---------- La orden ----------

const linux = { skip: process.platform === "win32" && "el motor de mentira es un script" };

function png(w, h, at) {
  const px = frame(w, h, at);
  const rows = Buffer.concat(Array.from({ length: h }, (_, y) => Buffer.concat([Buffer.alloc(1), Buffer.from(Array.from({ length: w * 3 }, (_, i) => px[4 * (y * w + Math.floor(i / 3)) + (i % 3)]))])));
  const chunk = (type, data) => {
    const body = Buffer.concat([Buffer.from(type), data]);
    const [size, sum] = [Buffer.alloc(4), Buffer.alloc(4)];
    size.writeUInt32BE(data.length);
    sum.writeUInt32BE(crc32(body));
    return Buffer.concat([size, body, sum]);
  };
  const head = Buffer.alloc(13);
  head.writeUInt32BE(w, 0);
  head.writeUInt32BE(h, 4);
  head.set([8, 2], 8);
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk("IHDR", head), chunk("IDAT", deflateSync(rows)), chunk("IEND", Buffer.alloc(0))]);
}

/** Carpeta con una imagen y un motor que la devuelve tal cual, y que de lo demás guarda lo que le piden. */
function fake() {
  const dir = mkdtempSync(join(tmpdir(), "scopes-"));
  const engine = join(dir, "engine");
  writeFileSync(engine, `#!${process.execPath}
    const fs = require("fs"), parts = [];
    if (process.argv.includes("--measure")) { require("readline").createInterface({ input: process.stdin }).on("line", (l) => console.log(JSON.stringify({ width: 10, height: 10, lines: 1 }))); return; }
    require("readline").createInterface({ input: process.stdin }).on("line", (l) => {
      const p = JSON.parse(l);
      parts.push(p);
      if (p.abort) process.exit(1);
      if (!p.end) return;
      const { files } = parts.find((q) => q.output).output;
      const images = parts.flatMap((q) => q.images ?? []);
      if (images.length > 1) fs.writeFileSync(__dirname + "/picture.json", JSON.stringify(parts));
      for (const f of files) fs.copyFileSync(images[0].file, f);
      console.log(JSON.stringify({ fps: 100 }));
      process.exit(0);
    });`);
  chmodSync(engine, 0o755);
  writeFileSync(join(dir, "half.png"), png(64, 36, (x) => (x < 32 ? [255, 255, 255] : [51, 51, 51])));
  const env = { ...process.env, FULLGPU_BIN: engine };
  return { dir, engine, run: (...args) => spawnSync(process.execPath, [CLI, "scopes", ...args], { cwd: dir, env, encoding: "utf8" }) };
}

test("fullgpu scopes: los números de una imagen", linux, () => {
  const t = fake();
  const r = t.run("half.png");
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /^half\.png: from 20 % \(the darkest 1 %\) to 100 % \(the brightest 1 %\)/);
  assert.match(r.stdout, /50 % of the picture is pure white/);
  const j = JSON.parse(t.run("half.png", "--json").stdout);
  assert.deepEqual([j.ok, j.command, j.files, j.warnings, j.looks.length], [true, "scopes", [], [], 1]);
  assert.deepEqual([j.looks[0].luma.black, j.looks[0].luma.white, j.looks[0].clipped, j.looks[0].at], [20, 100, 50, 0]);
});

test("fullgpu scopes: la imagen lleva el fotograma y los cuatro dibujos con sus marcas", linux, () => {
  const t = fake();
  const r = t.run("half.png", "o/s.png");
  assert.equal(r.status, 0, r.stderr);
  assert.ok(existsSync(join(t.dir, "o/s.png")));
  const parts = JSON.parse(readFileSync(join(t.dir, "picture.json"), "utf8"));
  assert.equal(parts.flatMap((p) => p.images ?? []).length, 5);
  const said = JSON.stringify(parts);
  for (const name of ["Waveform", "Parade", "Vectorscope", "Histogram"]) assert.ok(said.includes(name), name);
});

test("fullgpu scopes: errores claros", linux, () => {
  const t = fake();
  const none = t.run("none.png");
  assert.deepEqual([none.status, none.stderr.trim()], [1, "Error: none.png not found"]);
  const bad = t.run();
  assert.equal(bad.status, 2);
  assert.match(bad.stderr, /needs a video or an image[^]*Usage: fullgpu scopes/);
});

test("scopes(): lo mismo desde un programa", linux, async (tc) => {
  const t = fake();
  const old = process.env.FULLGPU_BIN;
  tc.after(() => (old == null ? delete process.env.FULLGPU_BIN : (process.env.FULLGPU_BIN = old)));
  process.env.FULLGPU_BIN = t.engine;
  const { looks, warnings } = await scopes({ input: join(t.dir, "half.png") });
  assert.deepEqual([looks.length, looks[0].luma.white, warnings], [1, 100, []]);
  await assert.rejects(scopes({}), /needs an input/);
  await assert.rejects(scopes({ input: join(t.dir, "half.png"), at: "3" }), /at must be seconds/);
});
