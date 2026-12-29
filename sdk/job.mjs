// Un trabajo de render en su propio proceso: lo que falle o se cuelgue en una composición no afecta a quien lo pide, y cancelarlo es
// cerrar el proceso. startJob() lo lanza; al ejecutar este archivo con fork() es el propio trabajo.
//
// Trabajo: { task: "info" | "render" | "still", entry, mediaRoot, composition, props, options, part, out, remote }. `entry` es lo mismo
// que en `fullgpu render` y `options`, las opciones de salida de render() y still() (api.mjs), ya revisadas. Los medios solo se leen de
// su carpeta, y de internet según `remote`: { trusted, allow, maxBytes }, ver mediaRules().
import { fork } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { checkInside, confine, mediaFiles } from "./chunks.mjs";
import { givenMedia, mediaPath, setRules } from "./media-cache.mjs";
import { checkContent, downloadMedia, guardedFetch, isWritten, namesSite, tooBig } from "./remote-media.mjs";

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
 * Reglas de un encargo para los medios (ver setRules en media-cache.mjs). Las URL que ha escrito quien ha puesto el proyecto en el servidor
 * (`trusted`) valen siempre: lo son todas si el encargo no trae props, y si las trae, las que están tal cual en el código. Las demás las
 * ha podido elegir el cliente, así que hace falta `allow`, y aun así solo pueden llevar a internet; se guardan en `dir`, que se borra al
 * acabar, y ni miran ni tocan la caché. Los archivos solo se leen de la carpeta de medios, de lo que importa el código y de lo que ya se
 * ha descargado. `project`: { mediaRoot, code, assets }, que se completa al cargarlo (onCode). `net`: { isAllowed, lookup }, para los tests.
 */
export function mediaRules({ trusted = false, allow = false, maxBytes }, { props, dir, signal, project, net }) {
  const chosen = props != null && Object.keys(props).length > 0;
  let code = null;
  const written = () => (code ??= project.code == null ? "" : readFileSync(project.code, "utf8"));
  const isOwn = (url) => /^blob:/i.test(url) || (trusted && (!chosen || isWritten(url, written())));
  const refuse = (url) => new Error(`this server does not load remote media chosen in a request: ${url} (its operator can allow it with --allow-remote-media)`);
  const limits = (url) => ({ maxBytes, signal, tooBig: () => tooBig(url, maxBytes) });
  const files = () => [project.mediaRoot, dir, ...(project.assets ?? []), ...givenMedia()];
  return {
    files,
    async download(url, cached) {
      if (isOwn(url)) {
        const file = await cached(limits(url));
        checkContent(file, url);
        return file;
      }
      if (!allow) throw refuse(url);
      mkdirSync(dir, { recursive: true });
      return downloadMedia(url, dir, { maxBytes, signal });
    },
    file: (file) => checkInside(file, files(), relative(project.mediaRoot, file)), // sin decir dónde está la carpeta
    /**
     * El código puede completar una dirección con las props: si el sitio es de los suyos, vale, pero solo si está en internet. Con las de
     * esta máquina y su red el cliente llegaría a otras rutas del mismo programa: tienen que estar enteras en el código. Las redirecciones
     * pasan por lo mismo, salvo que una dirección escrita entera puede llevar a cualquier sitio de internet: el cliente no la elige.
     */
    async fetch(input, init) {
      const asked = String(input.url ?? input);
      if (!/^https?:/i.test(asked) || (trusted && !chosen)) return fetch(input, init);
      const isWhole = (url) => isWritten(url, written()) || isWritten(url.replace(/\/$/, ""), written());
      const permit = (url, { method, from }) => {
        if (trusted && (isWhole(url.href) || (!from && isWritten(asked, written())))) return "any";
        if (trusted && (namesSite(url.origin, written()) || (from && isWhole(from.href)))) return "public";
        if (!allow) throw refuse(url.href);
        if (method !== "GET") throw new Error(`this server only reads from addresses chosen in a request: ${method} ${url.href}`);
        return "public";
      };
      return guardedFetch(input, init, { ...net, permit, signal }).catch((e) => {
        if (trusted && /a public address$/.test(e.message)) e.message += ": to read from a private address, the entry's code must have the whole URL";
        throw e;
      });
    },
  };
}

/** Se niega a pintar lo de fuera de `files()`, y dice qué falta antes de que lo eche de menos el motor. */
const inspector = (files) => (part, mediaRoot) => {
  confine(part, mediaRoot, files());
  const missing = mediaFiles(part).find((f) => !existsSync(mediaPath(mediaRoot, f)));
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
  try {
    if (task === "info") {
      const { info, comp, done } = await prepare({ ...options, entry, mediaRoot, compositionId: composition, props, signal, onCode }, { download: true });
      await done?.();
      const { width, height, fps, durationInFrames } = comp;
      return { composition: info.id, width, height, fps, durationInFrames, ...defaults(info) };
    }
    const { files, out: file, ...result } = await (task === "still" ? still : render)({
      ...options, entry, mediaRoot, compositionId: composition, props, part, out, signal, onLog: () => {},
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
