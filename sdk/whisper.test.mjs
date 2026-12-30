// El programa que transcribe (whisper.cpp): de dónde sale, y descargas que se comprueban antes de usarse.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { createServer } from "node:http";
import { mkdtempSync, readFileSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { dtwPreset, fetchChecked, missingTools, whisperFolder, SOURCES, MODEL, VOICES } from "./whisper.mjs";

const temp = () => mkdtempSync(join(tmpdir(), "whisper-"));
const sum = (s) => createHash("sha256").update(s).digest("hex");

/** Un servidor que responde siempre lo mismo mientras dura `t`. */
async function serve(t, body, status = 200) {
  const server = createServer((_, res) => res.writeHead(status, { "content-length": Buffer.byteLength(body) }).end(body));
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  t.after(() => server.close());
  return `http://127.0.0.1:${server.address().port}/ggml-x.bin`;
}

test("fetchChecked: guarda el archivo si su suma es la esperada, y dice cuánto lleva", async (t) => {
  const url = await serve(t, "modelo");
  const dir = temp();
  const seen = [];
  const file = await fetchChecked({ url, sha256: sum("modelo"), bytes: 6 }, join(dir, "sub", "m.bin"), { onProgress: (p) => seen.push(p) });
  assert.equal(readFileSync(file, "utf8"), "modelo");
  assert.deepEqual(seen.at(-1), { stage: "download", file: "m.bin", receivedBytes: 6, totalBytes: 6, progress: 1 });
  assert.deepEqual(readdirSync(join(dir, "sub")), ["m.bin"]);
});

test("fetchChecked: con otra suma u otro tamaño falla y no deja nada", async (t) => {
  const url = await serve(t, "alterado, y mas largo");
  const dir = temp();
  await assert.rejects(fetchChecked({ url, sha256: sum("modelo"), bytes: 21 }, join(dir, "m.bin")), /checksum/);
  await assert.rejects(fetchChecked({ url, sha256: sum("modelo"), bytes: 6 }, join(dir, "m.bin")), /larger than/);
  assert.deepEqual(readdirSync(dir), []);
});

test("fetchChecked: el error de la red dice qué archivo era", async (t) => {
  const url = await serve(t, "no", 404);
  await assert.rejects(fetchChecked({ url, sha256: "", bytes: 2 }, join(temp(), "m.bin")), /ggml-x\.bin.*HTTP 404/);
});

test("todo lo que se descarga tiene versión fija, tamaño y suma", () => {
  for (const s of [...SOURCES, MODEL, VOICES]) {
    assert.match(s.sha256, /^[0-9a-f]{64}$/, s.url);
    assert.ok(s.bytes > 1e5, s.url);
    assert.match(s.url, /^https:\/\/(github\.com|huggingface\.co)\//);
  }
});

test("whisperFolder: FULLGPU_WHISPER, o la caché del usuario con la versión de whisper.cpp", () => {
  assert.equal(whisperFolder({ env: { FULLGPU_WHISPER: "/mine" }, platform: "linux", home: "/h" }).programs, "/mine");
  assert.match(whisperFolder({ env: {}, platform: "linux", home: "/h" }).programs, /^\/h\/\.cache\/fullgpu-render\/whisper\/\d+\.\d+\.\d+$/);
  assert.equal(whisperFolder({ env: { XDG_CACHE_HOME: "/x" }, platform: "linux", home: "/h" }).models, "/x/fullgpu-render/models");
  assert.equal(whisperFolder({ env: { LOCALAPPDATA: "C:/L" }, platform: "win32", home: "C:/U" }).models, "C:/L/fullgpu-render/models");
});

test("missingTools: qué falta para compilarlo y cómo se instala", () => {
  assert.equal(missingTools(() => true), null);
  const why = missingTools((cmd) => cmd !== "glslc" && cmd !== "cmake");
  assert.match(why, /cmake, glslc/);
  assert.match(why, /pacman -S/);
  assert.match(why, /apt install/);
  assert.equal(missingTools((cmd) => cmd !== "c++" && cmd !== "g++"), null, "basta un compilador de C++");
});

test("dtwPreset: las cabezas de atención de cada modelo, por el nombre del archivo", () => {
  assert.equal(dtwPreset("/m/ggml-large-v3-turbo-q5_0.bin"), "large.v3.turbo");
  assert.equal(dtwPreset("ggml-large-v3.bin"), "large.v3");
  assert.equal(dtwPreset("ggml-small.en-q5_1.bin"), "small.en");
  assert.equal(dtwPreset("C:\\m\\ggml-base.bin"), "base");
  assert.equal(dtwPreset("mio.bin"), null);
});
