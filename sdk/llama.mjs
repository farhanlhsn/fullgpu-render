// llama.cpp con VoxCPM2: la voz que lee los guiones de speak.mjs, en la GPU (con Vulkan: ni CUDA ni Python). Sus autores lo publican ya
// compilado. Todo queda en la caché del usuario, y nada de lo que se descarga se usa sin comprobar su suma.
import { execFile, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, renameSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { basename, dirname, join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { cacheFolder, fetchChecked, getModel, megabytes } from "./whisper.mjs";

const VERSION = "b13368"; // la de llama.cpp 1.2.0
const release = (name, bytes, sha256) => ({ url: `https://github.com/ggml-org/llama.cpp/releases/download/${VERSION}/llama-${VERSION}-bin-${name}`, bytes, sha256 });
export const PROGRAMS = {
  "linux-x64": release("ubuntu-vulkan-x64.tar.gz", 29003767, "cf3808175fe69d93f2b5283a9585638603cb61a7b4e6bb7e03fc2f8994ebddd5"),
  "linux-arm64": release("ubuntu-vulkan-arm64.tar.gz", 24392530, "fc115b1915440b027e787cbeb323afca71c79f461ac3e264f0df744b0c4f31be"),
  "win32-x64": release("win-vulkan-x64.zip", 30696248, "77549767d85ad0fa04d8c5823394baad7b24ee032e2f444b065c65d51e125a07"),
  "win32-arm64": release("win-vulkan-arm64.zip", 18888251, "2ec662c8493b390b331fd7ac5162a7841f8c41555422f30767326817c0947400"),
};
const model = (file, bytes, sha256) => ({ url: `https://huggingface.co/ggml-org/VoxCPM2-GGUF/resolve/7ea3060b0878d56dc14325b24daadd18de7a943c/${file}`, bytes, sha256 });
/** VoxCPM2 (Apache 2.0), en 8 bits, y la parte que hace el sonido. */
export const VOICE = [
  model("VoxCPM2-Q8_0.gguf", 1565764064, "b09cd3afab454f23922632fd474aa0d5d667e128e8bf36e81e77ec7e71fac64b"),
  model("mmproj-VoxCPM2-BF16.gguf", 2007741504, "2d0be367461d11e12a8544487491936a8f1d61d70d5313bb25dd50a4693be2ee"),
];

export const llamaFolder = (where = {}) => (where.env ?? process.env).FULLGPU_LLAMA ?? `${cacheFolder(where)}/llama/${VERSION}`;
const serverIn = (dir) => join(dir, `llama-server${process.platform === "win32" ? ".exe" : ""}`);
/** El programa, si ya está. */
export const findLlama = () => (existsSync(serverIn(llamaFolder())) ? serverIn(llamaFolder()) : null);

/** Saca lo que hay en `file` (.tar.gz, o .zip en Windows) a la carpeta `dir`, que solo aparece si está todo. */
export async function unpack(file, dir, { signal } = {}) {
  mkdirSync(dirname(dir), { recursive: true });
  const part = mkdtempSync(`${dir}.`);
  try {
    // El tar de Windows también abre los .zip, que no llevan carpeta dentro.
    const inside = file.endsWith(".zip") ? [] : ["--strip-components=1"];
    await new Promise((ok, bad) => execFile("tar", ["-xf", file, "-C", part, ...inside], { signal }, (e, _, err) => (e ? bad(signal?.aborted ? signal.reason : new Error(`could not unpack ${basename(file)}: ${err.trim() || e.message}`)) : ok())));
    renameSync(part, dir);
  } finally {
    rmSync(part, { recursive: true, force: true });
  }
}

/** Todo lo que hace falta para hablar, descargado si falta: { server, model, mmproj }. */
export async function getVoice(options = {}) {
  const { onLog } = options;
  const dir = llamaFolder();
  if (!findLlama()) {
    if (process.env.FULLGPU_LLAMA) throw new Error(`FULLGPU_LLAMA is ${dir}, which does not have llama-server`);
    const source = PROGRAMS[`${process.platform}-${process.arch}`];
    if (!source) throw new Error(`there is no llama.cpp for ${process.platform} ${process.arch}: build it with Vulkan and set FULLGPU_LLAMA to its folder`);
    onLog?.(`Downloading llama.cpp ${VERSION} (${megabytes(source.bytes)}, only once) from ${source.url}`);
    const file = await fetchChecked(source, join(dirname(dir), basename(source.url)), options);
    await unpack(file, dir, options);
    rmSync(file, { force: true });
  }
  const [main, mmproj] = [await getModel(VOICE[0], options), await getModel(VOICE[1], options)];
  return { server: findLlama(), model: main, mmproj };
}

const NO_MEMORY = /OutOfDeviceMemory|out of memory/i;
const FULL = "the GPU ran out of memory: the voice needs about 6 GB of it, so close other programs that use it";

const freePort = () =>
  new Promise((ok, bad) => {
    const s = createServer().on("error", bad).listen(0, "127.0.0.1", () => {
      const { port } = s.address();
      s.close(() => ok(port));
    });
  });

/** La GPU en la que habla: con varias, la NVIDIA. null: no hay ninguna que sirva. */
async function chooseGpu(server) {
  const listed = await new Promise((ok) => execFile(server, ["--list-devices"], (_, out) => ok(out ?? "")));
  const all = [...listed.matchAll(/^\s+(\w+): (.*)$/gm)];
  return (all.find(([, , name]) => /nvidia/i.test(name)) ?? all[0])?.[1] ?? null;
}

/** Por qué se ha parado, de todo lo que ha dicho. */
function reason(said) {
  if (NO_MEMORY.test(said)) return FULL;
  const lines = said.trim().split("\n").filter((l) => /error|fail|out of memory/i.test(l));
  return lines.slice(-3).join("\n") || said.trim().split("\n").at(-1);
}

/** Enciende la voz: { say, close }. say({ text, seed, sample }) da un WAV; `sample`: otro WAV con la voz que tiene que imitar. */
export async function startVoice({ server, model, mmproj, signal, warnings }) {
  signal?.throwIfAborted();
  const gpu = await chooseGpu(server);
  if (!gpu) warnings?.push("no GPU found for llama.cpp (Vulkan): the voice ran on the CPU, which is much slower");
  const port = await freePort();
  const key = randomBytes(24).toString("hex");
  // Sin --no-warmup ni --fit off reserva la memoria del peor caso: 3 GB más. Con 2048 sobra para lo más largo que se lee de una vez.
  const args = ["-m", model, "-mm", mmproj, "--host", "127.0.0.1", "--port", String(port), "--offline", "-np", "1", "-c", "2048", "--no-warmup", "--fit", "off", ...(gpu ? ["-dev", gpu] : [])];
  // La clave va en el entorno: en los argumentos la vería cualquier usuario del ordenador.
  const child = spawn(server, args, { env: { ...process.env, LLAMA_API_KEY: key, ...(gpu && { MTMD_BACKEND_DEVICE: gpu }) }, stdio: ["ignore", "ignore", "pipe"] });
  let said = "";
  child.stderr.on("data", (d) => (said = (said + d).slice(-20000)));
  let why = null;
  const gone = new Promise((ok) => {
    child.on("error", (e) => ok((why = new Error(`could not start llama-server: ${e.message}`))));
    child.on("close", (code, killed) => ok((why ??= new Error(`llama-server stopped (${killed ?? `code ${code}`}): ${reason(said)}`))));
  });
  const last = () => child.kill();
  process.once("exit", last);
  const close = async () => {
    process.off("exit", last);
    if (why) return;
    child.kill();
    const hard = setTimeout(() => child.kill("SIGKILL"), 5000);
    await gone;
    clearTimeout(hard);
  };
  const url = `http://127.0.0.1:${port}`;
  try {
    for (;;) {
      const up = await fetch(`${url}/health`, { signal }).then((r) => r.ok, () => false);
      signal?.throwIfAborted();
      if (why) throw why;
      if (up) break;
      await Promise.race([sleep(100), gone]);
    }
  } catch (e) {
    await close();
    throw e;
  }
  return {
    close,
    async say({ text, seed, sample }) {
      const body = JSON.stringify({ input: text, seed, ...(sample && { speaker_ref_b64: sample.toString("base64") }) });
      const answer = fetch(`${url}/tts`, { method: "POST", signal, headers: { "content-type": "application/json", authorization: `Bearer ${key}` }, body });
      try {
        const res = await answer;
        const data = Buffer.from(await res.arrayBuffer());
        if (res.ok) return data;
        const told = data.toString();
        let message = told;
        try {
          message = JSON.parse(told).error.message;
        } catch {
          // No era JSON: se enseña tal cual.
        }
        throw Object.assign(new Error(`the voice could not read "${text.slice(0, 60)}": ${NO_MEMORY.test(said) ? FULL : message || `HTTP ${res.status}`}`), { told: true });
      } catch (e) {
        signal?.throwIfAborted();
        if (e.told) throw e;
        await Promise.race([gone, sleep(1000)]);
        throw why ?? new Error(`llama-server did not answer: ${e.cause?.message ?? e.message}`);
      }
    },
  };
}
