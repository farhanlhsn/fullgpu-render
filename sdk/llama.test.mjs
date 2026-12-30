// El programa que lee guiones (llama.cpp con VoxCPM2): de dónde sale, y cómo se enciende, se le habla y se apaga.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { llamaFolder, PROGRAMS, startVoice, unpack, VOICE } from "./llama.mjs";

const temp = () => mkdtempSync(join(tmpdir(), "llama-"));
const linux = { skip: process.platform === "win32" && "los programas de mentira son scripts" };

test("todo lo que se descarga tiene versión fija, tamaño y suma", () => {
  assert.deepEqual(Object.keys(PROGRAMS).sort(), ["linux-arm64", "linux-x64", "win32-arm64", "win32-x64"]);
  for (const s of [...Object.values(PROGRAMS), ...VOICE]) {
    assert.match(s.sha256, /^[0-9a-f]{64}$/, s.url);
    assert.ok(s.bytes > 1e7, s.url);
    assert.match(s.url, /^https:\/\/(github\.com\/ggml-org\/llama\.cpp\/releases\/download\/b\d+|huggingface\.co\/ggml-org\/VoxCPM2-GGUF\/resolve\/[0-9a-f]{40})\//);
  }
});

test("llamaFolder: FULLGPU_LLAMA, o la caché del usuario con la versión", () => {
  assert.equal(llamaFolder({ env: { FULLGPU_LLAMA: "/mine" }, platform: "linux", home: "/h" }), "/mine");
  assert.match(llamaFolder({ env: {}, platform: "linux", home: "/h" }), /^\/h\/\.cache\/fullgpu-render\/llama\/b\d+$/);
});

test("unpack: deja el programa en su carpeta, sin la que trae el archivo, y nada más si falla", linux, async () => {
  const dir = temp();
  mkdirSync(join(dir, "llama-b1"));
  writeFileSync(join(dir, "llama-b1/llama-server"), "x");
  execFileSync("tar", ["-czf", "a.tar.gz", "llama-b1"], { cwd: dir });
  const to = join(dir, "cache/b1");
  await unpack(join(dir, "a.tar.gz"), to);
  assert.deepEqual(readdirSync(to), ["llama-server"]);
  writeFileSync(join(dir, "b.tar.gz"), "no es un tar");
  await assert.rejects(unpack(join(dir, "b.tar.gz"), join(dir, "cache/b2")), /could not unpack/);
  assert.deepEqual(readdirSync(join(dir, "cache")), ["b1"]);
});

const DEVICES = "Available devices:\n  Vulkan0: Intel(R) UHD Graphics (7000 MiB, 7000 MiB free)\n  Vulkan1: NVIDIA GeForce RTX 5060 (8151 MiB, 6819 MiB free)";

/** Carpeta con un llama-server de mentira. `body`: lo que hace al arrancar en vez de escuchar. */
function fake(body = "", devices = DEVICES) {
  const dir = temp();
  writeFileSync(join(dir, "llama-server"), `#!${process.execPath}
    const fs = require("fs"), a = process.argv.slice(2), value = (n) => a[a.indexOf(n) + 1];
    if (a.includes("--list-devices")) { console.log(${JSON.stringify(devices)}); process.exit(0); }
    fs.writeFileSync(${JSON.stringify(join(dir, "args.json"))}, JSON.stringify({ a, pid: process.pid, key: process.env.LLAMA_API_KEY, sound: process.env.MTMD_BACKEND_DEVICE }));
    ${body}
    let ready = 0;
    require("http").createServer(async (q, r) => {
      if (q.url === "/health") return r.writeHead(ready++ ? 200 : 503).end("{}");
      if (q.headers.authorization !== "Bearer " + process.env.LLAMA_API_KEY) return r.writeHead(401).end();
      let s = ""; for await (const c of q) s += c;
      const { input } = JSON.parse(s);
      if (input === "mal") return r.writeHead(500).end(JSON.stringify({ error: { message: "no puedo" } }));
      if (input === "muere") return process.exit(4);
      if (input === "enorme") return console.error("ggml_vulkan: vk::Device::allocateMemory: ErrorOutOfDeviceMemory"), r.writeHead(500).end(JSON.stringify({ error: { message: "failed to process TTS prompt" } }));
      r.end(s);
    }).listen(value("--port"), value("--host"));`);
  chmodSync(join(dir, "llama-server"), 0o755);
  return { dir, server: join(dir, "llama-server"), args: () => JSON.parse(readFileSync(join(dir, "args.json"), "utf8")) };
}
const alive = (pid) => {
  try {
    return process.kill(pid, 0);
  } catch {
    return false;
  }
};

test("startVoice: espera a que esté listo, solo escucha en este ordenador y con clave, y se apaga", linux, async () => {
  const f = fake();
  const voice = await startVoice({ server: f.server, model: "m.gguf", mmproj: "p.gguf" });
  const { a, pid, key, sound } = f.args();
  try {
    assert.deepEqual([a[a.indexOf("-dev") + 1], sound], ["Vulkan1", "Vulkan1"], "la NVIDIA, aunque no sea la primera");
    assert.equal(a[a.indexOf("--host") + 1], "127.0.0.1");
    assert.ok(a.includes("--offline") && !a.includes(key) && key.length >= 32, "la clave no se ve en la lista de procesos");
    assert.deepEqual(JSON.parse(await voice.say({ text: "(calm)Halo", seed: 3 })), { input: "(calm)Halo", seed: 3 });
    assert.deepEqual(JSON.parse(await voice.say({ text: "Halo", seed: 3, sample: Buffer.from("wav") })), { input: "Halo", seed: 3, speaker_ref_b64: "d2F2" });
    await assert.rejects(voice.say({ text: "mal", seed: 1 }), /no puedo/);
    await assert.rejects(voice.say({ text: "enorme", seed: 1 }), /the GPU ran out of memory/);
    await assert.rejects(voice.say({ text: "muere", seed: 1 }), /llama-server stopped/);
  } finally {
    await voice.close();
  }
  assert.ok(!alive(pid));
});

test("startVoice: si no arranca, dice por qué; si se cancela, no se queda encendido", linux, async () => {
  const f = fake(`console.error("0.1 E ggml_vulkan: Device memory allocation of size 99 failed."); console.error("error: failed to load model"); process.exit(1);`);
  await assert.rejects(startVoice({ server: f.server, model: "m", mmproj: "p" }), /failed to load model/);
  const slow = fake("setInterval(() => {}, 1000); return;");
  await assert.rejects(startVoice({ server: slow.server, model: "m", mmproj: "p", signal: AbortSignal.timeout(700) }), /timeout|aborted/i);
  await new Promise((r) => setTimeout(r, 200));
  if (existsSync(join(slow.dir, "args.json"))) assert.ok(!alive(slow.args().pid));
});

test("startVoice: sin GPU funciona, pero avisa", linux, async () => {
  const f = fake("", "Available devices:");
  const warnings = [];
  const voice = await startVoice({ server: f.server, model: "m", mmproj: "p", warnings });
  await voice.close();
  assert.match(warnings.join(), /no GPU found for llama\.cpp/);
  assert.ok(!f.args().a.includes("-dev"));
});

test("startVoice: si el programa que la usa se acaba, la voz no se queda en la GPU", linux, async () => {
  const f = fake();
  const code = `import { startVoice } from ${JSON.stringify(new URL("./llama.mjs", import.meta.url).href)};
    await startVoice({ server: ${JSON.stringify(f.server)}, model: "m", mmproj: "p" }); process.exit(0);`;
  execFileSync(process.execPath, ["--input-type=module", "-e", code]);
  await new Promise((r) => setTimeout(r, 200));
  const { pid } = f.args();
  const left = alive(pid);
  if (left) process.kill(pid);
  assert.ok(!left);
});
