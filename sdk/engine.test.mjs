// Tests del motor abierto por stdin, con un motor de mentira (un script de node) que cuenta lo que recibe.
import { test } from "node:test";
import assert from "node:assert/strict";
import { writeFileSync, mkdtempSync, chmodSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SPEAKS, startEngine } from "./engine.mjs";
import { findBinary, olderEngine } from "./api.mjs";

const dir = mkdtempSync(join(tmpdir(), "fullgpu-engine-"));
const fake = (name, body) => {
  const file = join(dir, name);
  writeFileSync(file, `#!${process.execPath}\n${body}`);
  chmodSync(file, 0o755);
  return file;
};
test.after(() => rmSync(dir, { recursive: true, force: true }));
const posix = { skip: process.platform === "win32" && "necesita ejecutar un script" };

test("write manda una línea por parte y finish devuelve las métricas", posix, async () => {
  const e = startEngine(fake("ok.cjs", `
    const lines = require("fs").readFileSync(0, "utf8").trim().split("\\n").map(JSON.parse);
    console.log(JSON.stringify({ args: process.argv.slice(2), n: lines.length, bytes: lines.reduce((s, l) => s + (l.x?.length ?? 0), 0), last: lines.at(-1) }));`));
  for (let i = 0; i < 200; i++) await e.write({ x: "a".repeat(5000) });
  await e.write({ end: true });
  assert.deepEqual(await e.finish(), { args: ["--stream"], n: 201, bytes: 1e6, last: { end: true } });
});

test("si el motor se cierra antes de tiempo, write y finish lo dicen", posix, async () => {
  const e = startEngine(fake("bad.cjs", "process.exit(3);"));
  await assert.rejects(async () => {
    for (let i = 0; i < 1000; i++) await e.write({ x: "a".repeat(5000) });
    await e.finish();
  }, /The engine exited with code 3/);
  await e.abort();
});

test("abort avisa al motor y espera a que se cierre", posix, async () => {
  const e = startEngine(fake("abort.cjs", `
    const text = require("fs").readFileSync(0, "utf8");
    require("fs").writeFileSync(${JSON.stringify(join(dir, "seen"))}, text);
    process.exit(1);`));
  await e.write({ scene: 1 });
  await e.abort();
  const { readFileSync } = await import("node:fs");
  assert.equal(readFileSync(join(dir, "seen"), "utf8"), '{"scene":1}\n{"abort":true}\n');
});

test("un motor que no se puede lanzar es un error, no un fallo del proceso", async () => {
  const e = startEngine(join(dir, "no-existe"));
  await assert.rejects(e.finish(), /ENOENT/);
  await e.abort();
});

test("attended: las líneas de progreso no son las métricas, y stdin sigue abierto hasta que acaba", posix, async () => {
  const seen = [];
  const e = startEngine(fake("progress.cjs", `
    process.stdin.on("end", () => process.exit(9)); // si se cerrara antes de tiempo
    process.stdin.once("data", () => {
      console.log('{"progress":{"frames":3}}\\n{"progress":{"frames":9}}');
      setTimeout(() => { console.log('{"fps":\\n 12}'); process.exit(0); }, 50);
    });`), { attended: true, onFrames: (n) => seen.push(n) });
  await e.write({ end: true });
  assert.deepEqual(await e.finish(), { fps: 12 });
  assert.deepEqual(seen, [3, 9]);
});

test("onLog recibe lo que dice el motor, y el error lleva sus últimas líneas", posix, async () => {
  const said = [];
  const e = startEngine(fake("log.cjs", `console.error("wgpu adapter: X\\nError: no hay sitio"); process.exit(1);`), { onLog: (l) => said.push(l) });
  await assert.rejects(e.finish(), /^Error: The engine exited with code 1: no hay sitio$/);
  assert.deepEqual(said, ["wgpu adapter: X", "Error: no hay sitio"]);
});

test("mode elige lo que hace el motor", posix, async () => {
  const e = startEngine(fake("mode.cjs", "console.log(JSON.stringify(process.argv.slice(2)))"), { mode: "--audio" });
  assert.deepEqual(await e.finish(), ["--audio"]);
});

/** Un motor que contesta `line` a lo que sea y acaba con `code`. */
function answers(line, code) {
  const file = join(mkdtempSync(join(tmpdir(), "fullgpu-old-")), "engine");
  writeFileSync(file, `#!/bin/sh\necho '${line}' >&${code ? 2 : 1}\nexit ${code}\n`);
  chmodSync(file, 0o755);
  return file;
}

test("findBinary: un motor más viejo que este código no se usa, y se dice qué hacer", posix, async (t) => {
  const { FULLGPU_BIN } = process.env;
  t.after(() => (FULLGPU_BIN == null ? delete process.env.FULLGPU_BIN : (process.env.FULLGPU_BIN = FULLGPU_BIN)));
  const find = (file) => ((process.env.FULLGPU_BIN = file), findBinary());
  const old = answers("Error: usage: fullgpu-render <layout.json> <media root> <out.mp4>", 1); // el de v0.5.0
  await assert.rejects(find(old), (e) => e.message.startsWith(`The engine ${old} is older than this copy of fullgpu-render`) && /npm run build/.test(e.message));
  await assert.rejects(find(answers(`{"version":"0.5.0","speaks":${SPEAKS - 1}}`, 0)), /is older than/);
  for (const speaks of [SPEAKS, SPEAKS + 1]) {
    const file = answers(`{"version":"9.0.0","speaks":${speaks}}`, 0);
    assert.equal(await find(file), file);
  }
  const mine = answers("lo que sea", 1); // un programa propio que envuelve al motor
  assert.equal(await find(mine), mine);
});

test("olderEngine: el que se ha descargado es el de la versión publicada", () => {
  assert.match(olderEngine("/cache/engine", { downloaded: true, version: "0.5.0" }), /released with v0\.5\.0.*not released yet.*FULLGPU_BIN.*npm install --allow-git=root github:.*#v0\.5\.0/s);
});

test("el motor y este código dicen el mismo número", () => {
  const rust = readFileSync(new URL("../native/src/main.rs", import.meta.url), "utf8");
  assert.equal(Number(/const SPEAKS: u32 = (\d+);/.exec(rust)?.[1]), SPEAKS);
});
