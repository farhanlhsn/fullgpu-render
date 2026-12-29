// Tests de los trabajos en su propio proceso. Los renders de verdad necesitan una GPU: aquí solo se pregunta por la composición.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startJob } from "./job.mjs";

const dir = mkdtempSync(join(tmpdir(), "fullgpu-job-"));
test.after(() => rmSync(dir, { recursive: true, force: true }));
const entry = (name, code) => {
  const file = join(dir, `${name}.mjs`);
  writeFileSync(file, code);
  return file;
};
const COMPOSE = JSON.stringify(new URL("./compose.mjs", import.meta.url).href);

test("da los datos de una composición, que no ve el token del servidor", async (t) => {
  const before = process.env.FULLGPU_TOKEN;
  process.env.FULLGPU_TOKEN = "secreto";
  t.after(() => (before == null ? delete process.env.FULLGPU_TOKEN : (process.env.FULLGPU_TOKEN = before)));
  const file = entry("clip", `import { composition } from ${COMPOSE};
    export default composition({ width: process.env.FULLGPU_TOKEN ? 1 : 64, height: 36, durationInFrames: 9 }, () => []);`);
  assert.deepEqual(await startJob({ task: "info", entry: file }).done, { composition: "clip", width: 64, height: 36, fps: 30, durationInFrames: 9 });
});

test("lo que falla o se cierra en una composición llega como un error", async () => {
  await assert.rejects(startJob({ task: "info", entry: entry("throws", 'throw new Error("falta algo");') }).done, /falta algo/);
  await assert.rejects(startJob({ task: "info", entry: entry("exits", 'console.error("adiós"); process.exit(7);') }).done, /ended unexpectedly \(code 7\): adiós/);
  await assert.rejects(startJob({ task: "info", bundle: dir }).done, /no player\.js/);
});

test("cancelar cierra también una composición colgada", async () => {
  const job = startJob({ task: "info", entry: entry("hangs", "for (;;);") });
  setTimeout(() => job.cancel(), 300);
  await assert.rejects(job.done, { name: "AbortError" });
});
