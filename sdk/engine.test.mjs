// Tests del motor abierto por stdin, con un motor de mentira (un script de node) que cuenta lo que recibe.
import { test } from "node:test";
import assert from "node:assert/strict";
import { writeFileSync, mkdtempSync, chmodSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startEngine } from "./engine.mjs";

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
