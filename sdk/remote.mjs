// Cliente de `fullgpu serve`: renderiza en otra máquina, o en varias a la vez, y deja aquí el vídeo.
//
//   import { renderOnServer } from "fullgpu-render/remote";
//   await renderOnServer({ url: ["https://gpu-1:7788", "https://gpu-2:7788"], token, bundle: "out/web", composition: "Promo", out: "promo.mp4" });
//
// Con varios trozos hace falta ffmpeg en esta máquina para unirlos (no recodifica nada y no usa la GPU).
import { createHash } from "node:crypto";
import { createReadStream, createWriteStream, mkdirSync, mkdtempSync, readdirSync, renameSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve, sep } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { gopSize, joinParts, splitFrames } from "./chunks.mjs";

// Para repartir un vídeo con otro sistema (una cola propia, un servicio sin servidor...): ver examples/cloud.
export { gopSize, joinParts, splitFrames };

/** Fallo de un servidor. `status`: su código HTTP, si contestó. `retry`: si otro servidor (o el mismo luego) podría hacerlo. */
export class ServerError extends Error {
  constructor(message, { status, retry = false } = {}) {
    super(message);
    Object.assign(this, { status, retry });
  }
}

/** Un servidor `fullgpu serve`. */
export function connect({ url, token, signal, fetch = globalThis.fetch }) {
  const base = String(url).replace(/\/+$/, "");
  async function call(method, path, { json, body, headers } = {}) {
    let res;
    try {
      res = await fetch(base + path, {
        method, signal,
        headers: { ...(token && { Authorization: `Bearer ${token}` }), ...(json !== undefined && { "Content-Type": "application/json" }), ...headers },
        body: json !== undefined ? JSON.stringify(json) : body,
        ...(body && { duplex: "half" }),
        redirect: "error", // el token no se manda a otro sitio
      });
    } catch (e) {
      if (signal?.aborted) throw signal.reason;
      throw new ServerError(`${base}: ${e.cause?.message ?? e.message}`, { retry: true });
    }
    if (res.ok) return res;
    const { error } = await res.json().catch(() => ({}));
    throw new ServerError(`${base}: ${error ?? `HTTP ${res.status}`}`, { status: res.status, retry: res.status === 429 || res.status >= 500 });
  }
  const json = async (...args) => (await call(...args)).json();

  return {
    url: base,
    health: () => json("GET", "/health"),
    entries: () => json("GET", "/entries"),
    /** Tamaño, fps y duración de una composición con unas props. */
    composition: (request) => json("POST", "/compositions", { json: request }),
    submit: (request) => json("POST", "/renders", { json: request }),
    status: (id) => json("GET", `/renders/${id}`),
    remove: (id) => json("DELETE", `/renders/${id}`),

    /** Espera a que acabe un render y devuelve su estado final. Si se corta la conexión, vuelve a preguntar. */
    async wait(id, onStatus = () => {}) {
      for (let fails = 0; ; ) {
        try {
          const res = await call("GET", `/renders/${id}/events`);
          for await (const state of readEvents(res.body)) {
            fails = 0;
            onStatus(state);
            if (["done", "error", "canceled"].includes(state.status)) return state;
          }
        } catch (e) {
          if (signal?.aborted) throw signal.reason;
          if (e instanceof ServerError && !e.retry) throw e;
          if (++fails > 5) throw new ServerError(`${base}: lost the connection: ${e.message}`, { retry: true });
        }
        await new Promise((r) => setTimeout(r, 300 * (fails + 1)));
      }
    },

    async download(id, file) {
      const res = await call("GET", `/renders/${id}/file`);
      mkdirSync(dirname(resolve(file)), { recursive: true });
      const tmp = `${file}.part`;
      try {
        await pipeline(Readable.fromWeb(res.body), createWriteStream(tmp), { signal });
        const [got, want] = [statSync(tmp).size, Number(res.headers.get("content-length"))];
        if (want && got !== want) throw new ServerError(`${base}: the download stopped at ${got} of ${want} bytes`, { retry: true });
        renameSync(tmp, file);
      } catch (e) {
        rmSync(tmp, { force: true });
        throw e instanceof ServerError || signal?.aborted ? e : new ServerError(`${base}: ${e.message}`, { retry: true });
      }
    },

    /** Sube una carpeta de `fullgpu bundle` si el servidor no la tiene ya. Devuelve su id. */
    async uploadBundle(dir, made = listBundle(dir)) {
      const { id, files } = await made;
      const there = await call("GET", `/bundles/${id}`).then(() => true, (e) => {
        if (e.status === 404) return false;
        throw e;
      });
      if (there) return id;
      for (const path of Object.keys(files)) {
        const file = join(dir, path);
        await call("PUT", `/bundles/${id}/${path.split("/").map(encodeURIComponent).join("/")}`, { body: Readable.toWeb(createReadStream(file)), headers: { "Content-Type": "application/octet-stream", "Content-Length": String(statSync(file).size) } });
      }
      await json("POST", `/bundles/${id}`, { json: { files } });
      return id;
    },
  };
}

/** Eventos de un cuerpo text/event-stream: el JSON de cada uno. */
export async function* readEvents(body) {
  let text = "";
  for await (const chunk of body.pipeThrough(new TextDecoderStream())) {
    text += chunk;
    for (let end; (end = text.indexOf("\n\n")) >= 0; text = text.slice(end + 2)) {
      const data = text.slice(0, end).split("\n").filter((l) => l.startsWith("data:")).map((l) => l.slice(5).trimStart()).join("\n");
      if (data) yield JSON.parse(data);
    }
  }
}

/** Archivos de un paquete con su huella, y la del conjunto: { id, files }. */
export async function listBundle(dir) {
  const { bundleId } = await import("./serve.mjs");
  const files = {};
  const all = readdirSync(dir, { recursive: true, withFileTypes: true }).filter((f) => f.isFile());
  for (const f of all.map((f) => join(f.parentPath, f.name)).sort()) {
    const path = relative(dir, f).split(sep).join("/");
    if (path !== "player.js" && !path.startsWith("assets/")) continue; // la página de muestra no hace falta
    const hash = createHash("sha256");
    await pipeline(createReadStream(f), hash);
    files[path] = hash.digest("hex");
  }
  if (!files["player.js"]) throw new Error(`${dir} has no player.js: make it with \`fullgpu bundle\``);
  return { id: bundleId(files), files };
}

/**
 * Hace una lista de tareas entre varios trabajadores: cada uno coge la siguiente al acabar la suya. Una que falla con `retry` vuelve a
 * la cola para otro, hasta `tries` veces; un trabajador que falla dos veces seguidas se deja.
 */
export async function shareOut(tasks, workers, run, { tries = 3, wait = 1000 } = {}) {
  const results = new Array(tasks.length);
  const queue = tasks.map((task, index) => ({ task, index, tries: 0 }));
  let left = tasks.length;
  let fatal = null;
  let last = null;
  const idle = new Set();
  const wake = () => {
    const all = [...idle];
    idle.clear();
    for (const r of all) r();
  };
  await Promise.all(workers.map(async (worker) => {
    let bad = 0;
    while (left > 0 && !fatal && bad < 2) {
      const item = queue.shift();
      if (!item) {
        // Puede que otro trabajador devuelva la suya.
        await new Promise((r) => idle.add(r));
        continue;
      }
      try {
        results[item.index] = await run(item.task, worker);
        bad = 0;
        left--;
      } catch (e) {
        last = e;
        bad++;
        if (!e.retry || ++item.tries >= tries) fatal ??= e;
        else queue.push(item);
        wake();
        if (!fatal && bad < 2) await new Promise((r) => setTimeout(r, wait));
      }
      if (left === 0) wake();
    }
    wake();
  }));
  if (fatal) throw fatal;
  if (left > 0) throw last;
  return results;
}

/**
 * Renderiza en uno o varios `fullgpu serve` y guarda el vídeo en `out`.
 *
 * `url`: la dirección de un servidor, o una lista. `token`: el suyo, si es el mismo para todos; si no, `url` puede ser una lista de
 * { url, token }. `entry`: id de un proyecto del servidor, o `bundle`: carpeta de `fullgpu bundle`, que se sube si hace falta.
 * `composition`, `props`. `frameRange`: [primero, último]. `parts`: en cuántos trozos se parte (por defecto uno por servidor; con más,
 * un servidor rápido hace más trozos). `onProgress({ progress, frames, total, parts })`; `signal`: un AbortSignal que lo cancela todo.
 */
export async function renderOnServer({ url, token, entry, bundle, composition, props, frameRange, out, parts, onProgress = () => {}, signal, fetch }) {
  if (!out) throw new Error("renderOnServer needs `out`, the video file to write");
  if ((entry == null) === (bundle == null)) throw new Error("renderOnServer needs either `entry` or `bundle`");
  const stop = new AbortController();
  const forward = () => stop.abort(signal.reason);
  signal?.throwIfAborted();
  signal?.addEventListener("abort", forward, { once: true });
  const servers = [url].flat().map((w) => ({ token, fetch, ...(typeof w === "object" && !(w instanceof URL) ? w : { url: w }) }));
  const workers = servers.map((s) => connect({ ...s, signal: stop.signal }));
  if (!workers.length) throw new Error("renderOnServer needs the `url` of at least one server");
  const dir = mkdtempSync(join(tmpdir(), "fullgpu-remote-"));
  const active = new Set();
  try {
    const made = bundle != null ? listBundle(bundle) : null;
    const sources = new Map();
    /** Lo que identifica el proyecto en un servidor: el paquete se sube una vez a cada uno, cuando le llega su primer trabajo. */
    const source = (w) => {
      if (!sources.has(w)) {
        const job = bundle != null ? w.uploadBundle(bundle, made).then((id) => ({ bundle: id })) : Promise.resolve({ entry });
        sources.set(w, job);
        job.catch(() => sources.delete(w));
      }
      return sources.get(w);
    };
    const [info] = await shareOut([null], workers, async (_, w) => w.composition({ ...(await source(w)), composition, props }));
    const range = frameRange ? [frameRange[0], frameRange[1] + 1] : [0, info.durationInFrames];
    if (!(range[0] >= 0 && range[0] < range[1] && range[1] <= info.durationInFrames)) throw new Error(`frameRange ${JSON.stringify(frameRange)} is outside the composition (0-${info.durationInFrames - 1})`);

    const chunks = splitFrames(range, parts ?? workers.length, gopSize(info.fps));
    const total = range[1] - range[0];
    const tasks = chunks.length === 1 ? [{ range, part: "all", name: "all.mp4" }] : [...chunks.map((r, i) => ({ range: r, part: "video", name: `${i}.mp4` })), { range, part: "audio", name: "audio.m4a" }];
    const seen = new Map();
    const report = (task, frames) => {
      if (task.part !== "audio") seen.set(task, frames);
      const frameCount = [...seen.values()].reduce((a, b) => a + b, 0);
      onProgress({ progress: Math.min(1, frameCount / total), frames: frameCount, total, parts: chunks.length });
    };

    const done = await shareOut(tasks, workers, async (task, w) => {
      const { id } = await w.submit({ ...(await source(w)), composition, props, part: task.part, frameRange: [task.range[0], task.range[1] - 1] });
      const running = { w, id };
      active.add(running);
      const end = await w.wait(id, (s) => report(task, s.frames));
      if (end.status !== "done") {
        report(task, 0);
        // Lo que falla por la composición fallará en todos; un proceso que se cae o un render que alguien quitó, puede que no.
        throw new ServerError(`${w.url}: ${end.error ?? "the render was cancelled"}`, { retry: end.status === "canceled" || /unexpectedly|engine exited/i.test(end.error ?? "") });
      }
      const file = end.file ? join(dir, task.name) : null;
      if (file) await w.download(id, file);
      active.delete(running);
      await w.remove(id).catch(() => {});
      return { ...end.result, file, url: w.url };
    });

    const target = resolve(out);
    mkdirSync(dirname(target), { recursive: true });
    if (chunks.length === 1) await move(done[0].file, target);
    else await joinParts({ parts: done.slice(0, -1).map((d) => ({ file: d.file, frames: d.frames })), fps: info.fps, audio: done.at(-1).file, out: target, signal: stop.signal });
    const { width, height, fps } = done[0];
    return { out, composition: info.composition, width, height, fps, frames: total, parts: done.map(({ url, frames, totalSeconds }) => ({ url, frames, totalSeconds })), warnings: [...new Set(done.flatMap((d) => d.warnings ?? []))] };
  } catch (e) {
    // Que nadie siga trabajando para nada. Con otra conexión: la de este render puede estar cancelada.
    await Promise.allSettled([...active].map(({ w, id }) => connect({ ...servers[workers.indexOf(w)], signal: AbortSignal.timeout(5000) }).remove(id)));
    throw e;
  } finally {
    signal?.removeEventListener("abort", forward);
    rmSync(dir, { recursive: true, force: true });
  }
}

/** Mueve un archivo aunque el destino esté en otro disco. */
async function move(from, to) {
  try {
    renameSync(from, to);
  } catch (e) {
    if (e.code !== "EXDEV") throw e;
    await pipeline(createReadStream(from), createWriteStream(to));
  }
}
