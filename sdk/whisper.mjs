// whisper.cpp, el programa con el que transcribe.mjs pasa la voz a texto en la GPU (con Vulkan: ni CUDA ni Python). Sus autores no lo
// publican compilado para GPU en Linux, así que la primera vez se compila aquí. Todo queda en la caché del usuario, y nada de lo que se
// descarga se usa sin comprobar su suma.
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, renameSync, rmSync } from "node:fs";
import { availableParallelism, homedir, tmpdir } from "node:os";
import { basename, delimiter, dirname, join } from "node:path";
import { Readable } from "node:stream";
import { save } from "./save.mjs";

const VERSION = "1.9.6";
const VULKAN = "vulkan-sdk-1.4.341.0";
const archive = (repo, tag) => `https://github.com/${repo}/archive/refs/tags/${tag}.tar.gz`;
/** El código que se compila: whisper.cpp y las cabeceras de Vulkan, que casi nadie tiene instaladas. */
export const SOURCES = [
  { name: "whisper.cpp", url: archive("ggml-org/whisper.cpp", `v${VERSION}`), bytes: 10064959, sha256: "7ab15dc88022d2425ad94dcffd8abbf1b6d7018089b4e48d6b40780738e0b445" },
  { name: "Vulkan-Headers", url: archive("KhronosGroup/Vulkan-Headers", VULKAN), bytes: 3058600, sha256: "d73bc5036b6556b741f6985ff600ca720308c5f2850e4a43ceb498bd3de069e7" },
  { name: "SPIRV-Headers", url: archive("KhronosGroup/SPIRV-Headers", VULKAN), bytes: 561287, sha256: "cab0a654c4917e16367483296b44cdb1d614e3120c721beafcd37e3a8580486c" },
];
const huggingFace = (repo, file) => `https://huggingface.co/${repo}/resolve/main/${file}`;
/** Whisper large-v3-turbo comprimido a 5 bits, y el detector de voz (Silero). */
export const MODEL = { url: huggingFace("ggerganov/whisper.cpp", "ggml-large-v3-turbo-q5_0.bin"), bytes: 574041195, sha256: "394221709cd5ad1f40c46e6031ca61bce88931e6e088c188294c6d5a55ffa7e2" };
export const VOICES = { url: huggingFace("ggml-org/whisper-vad", "ggml-silero-v6.2.0.bin"), bytes: 885098, sha256: "2aa269b785eeb53a82983a20501ddf7c1d9c48e33ab63a41391ac6c9f7fb6987" };

const PROGRAMS = ["whisper-cli", "whisper-vad-speech-segments"];
const exe = process.platform === "win32" ? ".exe" : "";

export const cacheFolder = ({ env = process.env, platform = process.platform, home = homedir() } = {}) =>
  `${platform === "win32" ? (env.LOCALAPPDATA ?? `${home}/AppData/Local`) : (env.XDG_CACHE_HOME ?? `${home}/.cache`)}/fullgpu-render`;

export function whisperFolder(where = {}) {
  const base = cacheFolder(where);
  return { programs: (where.env ?? process.env).FULLGPU_WHISPER ?? `${base}/whisper/${VERSION}`, models: `${base}/models` };
}

/** Descarga `source` ({ url, bytes, sha256 }) en `file`, que solo aparece si está entero y es el que se esperaba. */
export async function fetchChecked({ url, bytes, sha256 }, file, { signal, onProgress } = {}) {
  let res;
  try {
    res = await fetch(url, { signal });
  } catch (e) {
    signal?.throwIfAborted();
    throw new Error(`could not download ${url}: ${e.cause?.message ?? e.message}`);
  }
  if (!res.ok || !res.body) throw new Error(`could not download ${url} (HTTP ${res.status})`);
  mkdirSync(dirname(file), { recursive: true });
  const part = `${file}.${process.pid}.part`;
  const hash = createHash("sha256");
  let receivedBytes = 0;
  async function* read() {
    for await (const chunk of Readable.fromWeb(res.body)) {
      hash.update(chunk);
      receivedBytes += chunk.length;
      onProgress?.({ stage: "download", file: basename(file), receivedBytes, totalBytes: bytes, progress: Math.min(1, receivedBytes / bytes) });
      yield chunk;
    }
  }
  await save(read(), part, { signal, maxBytes: bytes, tooBig: () => new Error(`${url} is larger than expected (${bytes} bytes)`) });
  if (hash.digest("hex") !== sha256) {
    rmSync(part, { force: true });
    throw new Error(`${url} does not have the expected checksum: it was not used`);
  }
  renameSync(part, file);
  return file;
}

export const megabytes = (n) => `${n < 1e7 ? (n / 1e6).toFixed(1) : Math.round(n / 1e6)} MB`;

const modelFile = (source) => join(whisperFolder().models, basename(source.url));
/** Si ya se ha descargado. */
export const hasModel = (source) => existsSync(modelFile(source));

/** Un modelo de la caché, descargado si falta. */
export async function getModel(source, { onLog, ...options } = {}) {
  const file = modelFile(source);
  if (existsSync(file)) return file;
  onLog?.(`Downloading ${basename(file)} (${megabytes(source.bytes)}, only once) from ${source.url}`);
  return fetchChecked(source, file, options);
}

/** Las cabezas de atención que dicen cuándo suena cada palabra dependen del modelo. null: no se sabe cuáles son. */
export function dtwPreset(file) {
  const [, name] = /^ggml-((?:tiny|base|small|medium)(?:\.en)?|large-v[123](?:-turbo)?)(?=[-.])/.exec(file.split(/[\\/]/).at(-1)) ?? [];
  return name?.replaceAll("-", ".") ?? null;
}

const onPath = (cmd) => (process.env.PATH ?? "").split(delimiter).some((dir) => existsSync(join(dir, cmd + exe)));

/** Qué falta para compilar whisper.cpp, y cómo se instala. null: nada. */
export function missingTools(has = onPath) {
  const compilers = process.platform === "win32" ? ["cl", "clang++", "g++"] : ["c++", "g++", "clang++"];
  const missing = [...["cmake", "glslc", "tar"].filter((t) => !has(t)), ...(compilers.some(has) || process.platform === "win32" ? [] : ["a C++ compiler"])];
  if (!missing.length) return null;
  return `transcribing builds whisper.cpp the first time, and this is missing: ${missing.join(", ")}. Install it (Arch: sudo pacman -S cmake gcc shaderc vulkan-icd-loader; Debian or Ubuntu: sudo apt install cmake g++ glslc libvulkan-dev; Windows: Visual Studio with C++, CMake and the Vulkan SDK), or set FULLGPU_WHISPER to a folder with ${PROGRAMS.join(" and ")}`;
}

const programsIn = (dir) => {
  const [cli, voices] = PROGRAMS.map((p) => join(dir, p + exe));
  return existsSync(cli) && existsSync(voices) ? { cli, voices } : null;
};
/** Los programas, si ya están. */
export const findWhisper = () => programsIn(whisperFolder().programs);

/** Los dos programas de whisper.cpp: { cli, voices }. Se compilan si no están. */
export async function getWhisper({ signal, onLog, onProgress } = {}) {
  const dir = whisperFolder().programs;
  const found = findWhisper();
  if (found) return found;
  if (process.env.FULLGPU_WHISPER) throw new Error(`FULLGPU_WHISPER is ${dir}, which does not have ${PROGRAMS.join(" and ")}`);
  const missing = missingTools();
  if (missing) throw new Error(missing);
  const work = mkdtempSync(join(tmpdir(), "fullgpu-whisper-"));
  const run = (cmd, ...args) =>
    new Promise((ok, bad) =>
      execFile(cmd, args, { cwd: work, signal, maxBuffer: 1 << 28 }, (e, out, err) => {
        if (!e) return ok(out);
        if (signal?.aborted) return bad(signal.reason);
        bad(new Error(`could not build whisper.cpp: ${cmd} ${args.slice(0, 2).join(" ")} failed\n${`${out}\n${err}`.trim().split("\n").filter((l) => /error|not found|missing/i.test(l)).slice(0, 8).join("\n") || e.message}`));
      }),
    );
  try {
    onLog?.(`Downloading the source of whisper.cpp ${VERSION} (${megabytes(SOURCES.reduce((n, s) => n + s.bytes, 0))}) and building it for the GPU: a minute or two, only once`);
    await Promise.all(
      SOURCES.map(async (s) => {
        await fetchChecked(s, join(work, `${s.name}.tar.gz`), { signal, onProgress });
        mkdirSync(join(work, s.name));
        await run("tar", "-xzf", `${s.name}.tar.gz`, "-C", s.name, "--strip-components=1");
      }),
    );
    onProgress?.({ stage: "build", progress: 0 });
    const jobs = String(Math.max(1, availableParallelism() - 2));
    for (const [name, ...flags] of [
      ["Vulkan-Headers", "-DVULKAN_HEADERS_ENABLE_TESTS=OFF", "-DVULKAN_HEADERS_ENABLE_MODULE=OFF"],
      ["SPIRV-Headers", "-DSPIRV_HEADERS_ENABLE_TESTS=OFF"],
    ]) {
      await run("cmake", "-S", name, "-B", `${name}-build`, `-DCMAKE_INSTALL_PREFIX=${join(work, "headers")}`, ...flags);
      await run("cmake", "--install", `${name}-build`);
    }
    await run("cmake", "-S", "whisper.cpp", "-B", "build", "-DCMAKE_BUILD_TYPE=Release", "-DBUILD_SHARED_LIBS=OFF", "-DGGML_VULKAN=ON", "-DGGML_NATIVE=OFF", "-DWHISPER_BUILD_TESTS=OFF", "-DWHISPER_BUILD_SERVER=OFF", `-DCMAKE_PREFIX_PATH=${join(work, "headers")}`);
    await run("cmake", "--build", "build", "--config", "Release", "--target", ...PROGRAMS, "-j", jobs);
    const built = programsIn(join(work, "build/bin")) ?? programsIn(join(work, "build/bin/Release"));
    if (!built) throw new Error("could not build whisper.cpp: the programs did not appear");
    mkdirSync(dir, { recursive: true });
    for (const file of Object.values(built)) {
      const part = join(dir, `${basename(file)}.${process.pid}.part`);
      copyFileSync(file, part);
      chmodSync(part, 0o755);
      renameSync(part, join(dir, basename(file)));
    }
    return programsIn(dir);
  } finally {
    rmSync(work, { recursive: true, force: true, maxRetries: 3 });
  }
}
