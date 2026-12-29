// Un trabajo de render en su propio proceso: lo que falle o se cuelgue en una composición no afecta a quien lo pide, y cancelarlo es
// cerrar el proceso. startJob() lo lanza; al ejecutar este archivo con fork() es el propio trabajo.
//
// Trabajo: { task: "info" | "render" | "still", entry, mediaRoot, composition, props, options, part, out, remote }. `entry` es lo mismo
// que en `fullgpu render` y `options`, las opciones de salida de render() y still() (api.mjs), ya revisadas. Los medios solo se leen de
// su carpeta, y de internet según `remote`: { trusted, allow, maxBytes, pages }, ver media-rules.mjs. Con `pages`, dibuja las de los <iframe>.
import { fork } from "node:child_process";
import { existsSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import { fileURLToPath } from "node:url";
import { confine, mediaFiles } from "./chunks.mjs";
import { mediaPath, setRules } from "./media-cache.mjs";
import { mediaRules } from "./media-rules.mjs";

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
  const done = new Promise((ok, fail) => {
    child.on("error", fail);
    child.on("close", (code, signal) => {
      clearTimeout(killer);
      if (canceled) fail(Object.assign(new Error("the render was cancelled"), { name: "AbortError" }));
      else if (failure != null) fail(new Error(failure));
      else if (result && code === 0) ok(result);
      else fail(new Error(`the render process ended unexpectedly (${signal ?? `code ${code}`})${log.trim() ? `: ${log.trim().slice(-1000)}` : ""}`));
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

/** Se niega a pintar lo de fuera de `files()`, y dice qué falta antes de que lo eche de menos el motor. */
const inspector = (files) => (part, mediaRoot) => {
  confine(part, mediaRoot, files());
  const missing = mediaFiles(part).find((f) => !existsSync(isAbsolute(f) ? f : mediaPath(mediaRoot, f)));
  if (missing) throw new Error(`missing media: ${missing} (looked in ${mediaRoot})`);
};

/** Lo que calculateMetadata() dice de la salida, para quien vaya a unir los trozos (withDefaults en output.mjs). */
const defaults = (info) => Object.fromEntries(Object.entries(info).filter(([k, v]) => /^default(Codec|PixelFormat|ProResProfile|VideoImageFormat|SampleRate)$/.test(k) && v != null));

async function run({ task, entry, mediaRoot, composition, props, options, part, out, remote = {} }, { onProgress, signal }) {
  const { mediaRootFor, isBundle, prepare, render, still } = await import("./api.mjs");
  const dir = task === "info" ? join(tmpdir(), `fullgpu-info-${process.pid}.media`) : `${out}.media`;
  const project = { mediaRoot: mediaRootFor({ entry, mediaRoot }, isBundle(entry) ? "bundle" : "react") };
  const onCode = (loaded) => Object.assign(project, loaded);
  const rules = mediaRules(remote, { props, dir, signal, project });
  setRules(rules);
  const pages = remote.pages ? { request: rules.page } : { refuse: "this server does not draw web pages (its operator can allow it with --allow-iframes)" };
  try {
    if (task === "info") {
      const { info, comp, done } = await prepare({ ...options, entry, mediaRoot, compositionId: composition, props, signal, onCode, pages }, { download: true });
      await done?.();
      const { width, height, fps, durationInFrames } = comp;
      return { composition: info.id, width, height, fps, durationInFrames, ...defaults(info) };
    }
    const { files, out: file, ...result } = await (task === "still" ? still : render)({
      ...options, entry, mediaRoot, compositionId: composition, props, part, out, signal, pages, onLog: () => {},
      inspect: inspector(rules.files), onCode,
      onProgress: ({ renderedFrames, totalFrames }) => onProgress(renderedFrames, totalFrames),
    });
    return result;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

if (process.argv[1] === SELF && process.send) {
  const stop = new AbortController();
  process.on("disconnect", () => stop.abort(new Error("the parent process is gone")));
  process.on("message", async (spec) => {
    if (spec.cancel) return stop.abort(new Error("cancelled"));
    let last = -Infinity;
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
