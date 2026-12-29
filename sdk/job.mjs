// Un trabajo de render en su propio proceso: lo que falle o se cuelgue en una composición no afecta a quien lo pide, y cancelarlo es
// cerrar el proceso. startJob() lo lanza; al ejecutar este archivo con fork() es el propio trabajo.
//
// Trabajo: { task: "info" | "render" | "still", entry, mediaRoot, composition, props, options, part, out, remote }. `entry` es lo mismo
// que en `fullgpu render` y `options`, las opciones de salida de render() y still() (api.mjs), ya revisadas. Los medios solo se leen de
// su carpeta, y de internet según `remote`: { trusted, allow, maxBytes }, ver remoteMedia().
import { fork } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { confine, mediaFiles } from "./chunks.mjs";
import { downloadMedia, fetchPublic, isRemote, isWritten } from "./remote-media.mjs";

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

/**
 * Descarga en `dir` los medios que son una URL. Las que ha escrito quien ha puesto el proyecto en el servidor (`trusted`) valen siempre:
 * lo son todas si el encargo no trae props, y si las trae, las que están tal cual en el código. Las demás las ha podido elegir el
 * cliente, así que hace falta `allow`, y aun así solo pueden llevar a internet.
 */
export function remoteMedia({ trusted = false, allow = false, maxBytes }, { props, dir, signal }) {
  const chosen = props != null && Object.keys(props).length > 0;
  const files = new Map();
  const get = async (url, { mediaRoot, code }) => {
    const own = trusted && (!chosen || (code != null && isWritten(url, readFileSync(code, "utf8"))));
    if (!own && !allow) throw new Error(`this server does not load remote media chosen in a request: ${url} (its operator can allow it with --allow-remote-media)`);
    mkdirSync(dir, { recursive: true });
    const file = await downloadMedia(url, dir, { maxBytes, signal, ...(own && { get: (u, o) => fetchPublic(u, { ...o, isAllowed: () => true }) }) });
    return relative(resolve(mediaRoot), file).replaceAll("\\", "/");
  };
  return (src, p) => {
    if (!isRemote(src)) return src;
    if (!files.has(src)) files.set(src, get(src, p));
    return files.get(src);
  };
}

/** Se niega a leer lo de fuera de la carpeta de medios (o de `dir`), y dice qué falta antes de que lo eche de menos el motor. */
const inspector = (dir) => (part, mediaRoot) => {
  confine(part, mediaRoot, [dir]);
  const missing = mediaFiles(part).find((f) => !existsSync(join(mediaRoot, f)));
  if (missing) throw new Error(`missing media: ${missing} (looked in ${mediaRoot})`);
};

/** Lo que calculateMetadata() dice de la salida, para quien vaya a unir los trozos (withDefaults en output.mjs). */
const defaults = (info) => Object.fromEntries(Object.entries(info).filter(([k, v]) => /^default(Codec|PixelFormat|ProResProfile|VideoImageFormat|SampleRate)$/.test(k) && v != null));

async function run({ task, entry, mediaRoot, composition, props, options, part, out, remote = {} }, { onProgress, signal }) {
  const { prepare, render, still } = await import("./api.mjs");
  if (task === "info") {
    const { info, comp, done } = await prepare({ ...options, entry, mediaRoot, compositionId: composition, props, signal }, { download: true });
    await done?.();
    const { width, height, fps, durationInFrames } = comp;
    return { composition: info.id, width, height, fps, durationInFrames, ...defaults(info) };
  }
  const dir = `${out}.media`;
  try {
    const { files, out: file, ...result } = await (task === "still" ? still : render)({
      ...options, entry, mediaRoot, compositionId: composition, props, part, out, signal, onLog: () => {},
      inspect: inspector(dir),
      media: remoteMedia(remote, { props, dir, signal }),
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
