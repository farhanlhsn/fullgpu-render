// Un trabajo de render en su propio proceso: lo que falle o se cuelgue en una composición no afecta a quien lo pide, y cancelarlo es
// cerrar el proceso. startJob() lo lanza; al ejecutar este archivo con fork() es el propio trabajo.
//
// Trabajo: { task: "info" | "render", entry | bundle, composition, props, mediaRoot, range, part, confined, out }. `entry` es un archivo como
// los de `fullgpu render`; `bundle`, una carpeta hecha con `fullgpu bundle`.
import { fork } from "node:child_process";
import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const SELF = fileURLToPath(import.meta.url);

/** Lanza un trabajo: { done, cancel() }. `done` da su resultado o falla con el motivo; cancelado, con un error de `name` "AbortError". */
export function startJob(spec, { onProgress = () => {} } = {}) {
  // El código de la composición no tiene por qué ver el token del servidor.
  const { FULLGPU_TOKEN, ...env } = process.env;
  const child = fork(SELF, [], { env, stdio: ["ignore", "ignore", "pipe", "ipc"], serialization: "json" });
  let [log, result, failure, canceled, killer] = ["", null, null, false, null];
  child.stderr.setEncoding("utf8").on("data", (d) => (log = (log + d).slice(-4000)));
  child.on("message", (m) => {
    if (m.type === "progress") onProgress(m.frames, m.total);
    else if (m.type === "done") result = m.result;
    else if (m.type === "error") failure = m.message;
  });
  const tail = () => (log.trim() ? `: ${log.trim().slice(-1000)}` : "");
  const done = new Promise((ok, fail) => {
    child.on("error", fail);
    child.on("close", (code, signal) => {
      clearTimeout(killer);
      if (canceled) fail(Object.assign(new Error("the render was cancelled"), { name: "AbortError" }));
      else if (failure != null) fail(new Error(/engine exited/.test(failure) ? failure + tail() : failure));
      else if (result && code === 0) ok(result);
      else fail(new Error(`the render process ended unexpectedly (${signal ?? `code ${code}`})${tail()}`));
    });
  });
  child.send(spec);
  return {
    done,
    cancel() {
      if (canceled) return;
      canceled = true;
      if (child.connected) child.send({ cancel: true });
      killer = setTimeout(() => child.kill("SIGKILL"), 2000);
    },
  };
}

/** Composición de una carpeta de `fullgpu bundle`: su player.js también se puede importar en Node, y trae las entradas ya hechas. */
async function openBundle({ bundle, composition, props = {}, warn }) {
  const file = join(resolve(bundle), "player.js");
  if (!existsSync(file)) throw new Error(`${bundle} has no player.js: make it with \`fullgpu bundle\``);
  const { compositions } = await import(pathToFileURL(file).href);
  const { pickComposition, textMeasurer } = await import("./cli.mjs");
  const { probeDuration } = await import("./compose.mjs");
  const mediaRoot = join(resolve(bundle), "assets");
  const entry = pickComposition(compositions, composition);
  const { measure, close } = await textMeasurer({ download: true });
  const comp = await entry.open({ props, measure, warn, sourceDuration: (src) => probeDuration(join(mediaRoot, src)) });
  return { id: entry.id, comp, measure, mediaRoot, done: close };
}

async function open(spec, warnings) {
  if (spec.bundle) return openBundle({ ...spec, warn: (m) => warnings.add(m) });
  const { prepare } = await import("./cli.mjs");
  const p = await prepare({ entry: spec.entry, compositionId: spec.composition, props: spec.props, mediaRoot: spec.mediaRoot }, { download: true });
  return { id: p.info.id, comp: p.comp, measure: p.measure, mediaRoot: p.mediaRoot, done: p.done, get warnings() { return p.warnings; } };
}

async function run(spec, { onProgress, signal }) {
  const warnings = new Set();
  const p = await open(spec, warnings);
  try {
    const { width, height, fps, durationInFrames } = p.comp;
    const info = { composition: p.id, width, height, fps, durationInFrames };
    if (spec.task === "info") return info;
    const { findBinary } = await import("./cli.mjs");
    const { renderPart } = await import("./chunks.mjs");
    const result = await renderPart(p.comp, { exe: await findBinary(), out: spec.out, mediaRoot: p.mediaRoot, measure: p.measure, range: spec.range, part: spec.part, confined: spec.confined, onProgress, signal });
    return { ...info, ...result, warnings: [...warnings, ...(p.warnings ?? [])] };
  } finally {
    await p.done?.();
  }
}

if (process.argv[1] === SELF && process.send) {
  const stop = new AbortController();
  process.on("disconnect", () => stop.abort(new Error("the parent process is gone")));
  process.on("message", async (spec) => {
    if (spec.cancel) return stop.abort(new Error("cancelled"));
    let last = 0;
    const onProgress = (frames, total) => {
      const now = performance.now();
      if (now - last < 200 && frames < total) return;
      last = now;
      process.send({ type: "progress", frames, total });
    };
    const say = (m) => new Promise((r) => (process.connected ? process.send(m, () => r()) : r()));
    try {
      await say({ type: "done", result: await run(spec, { onProgress, signal: stop.signal }) });
      process.exit(0);
    } catch (e) {
      await say({ type: "error", message: e?.message ?? String(e) });
      process.exit(1);
    }
  });
}
