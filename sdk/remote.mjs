// Cliente de `fullgpu serve`: renderiza en otra máquina, o en varias a la vez, y deja aquí el vídeo.
//
//   import { renderOnServer } from "fullgpu-render/remote";
//   await renderOnServer({ url: ["https://gpu-1:7788", "https://gpu-2:7788"], token, bundle: "out/web", composition: "Promo", out: "promo.mp4" });
//
// Con varios trozos hace falta ffmpeg en esta máquina para unirlos (no recodifica nada y no usa la GPU).
import { createHash } from "node:crypto";
import { createReadStream, createWriteStream, mkdirSync, mkdtempSync, readdirSync, renameSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, extname, join, relative, resolve, sep } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { gopSize, joinParts, splitFrames, splitSpans } from "./chunks.mjs";
import { save } from "./save.mjs";
import { parseFrames, SPLITTABLE, stillOutput, videoOutput, withDefaults } from "./output.mjs";

// Para repartir un vídeo con otro sistema (una cola propia, un servicio sin servidor...): ver examples/cloud.
export { gopSize, joinParts, splitFrames, splitSpans };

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
        const got = await save(Readable.fromWeb(res.body), tmp, { signal });
        const want = Number(res.headers.get("content-length"));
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

/** Conexiones con los servidores de `url` para un encargo, que se cancelan juntas, y cómo se nombra el proyecto en cada uno. */
function workersFor({ url, token, entry, bundle, out, signal, fetch }, name) {
  if (!out) throw new Error(`${name} needs \`out\`, the file to write`);
  if ((entry == null) === (bundle == null)) throw new Error(`${name} needs either \`entry\` or \`bundle\``);
  signal?.throwIfAborted();
  const stop = new AbortController();
  const forward = () => stop.abort(signal.reason);
  signal?.addEventListener("abort", forward, { once: true });
  const servers = [url].flat().filter(Boolean).map((w) => ({ token, fetch, ...(typeof w === "object" && !(w instanceof URL) ? w : { url: w }) }));
  if (!servers.length) throw new Error(`${name} needs the \`url\` of at least one server`);
  const workers = servers.map((s) => connect({ ...s, signal: stop.signal }));
  const dir = mkdtempSync(join(tmpdir(), "fullgpu-remote-"));
  const active = new Set();
  const made = bundle != null ? listBundle(bundle) : null;
  made?.catch(() => {});
  const sources = new Map();
  /** El paquete se sube una vez a cada servidor, cuando le llega su primer trabajo. */
  const source = (w) => {
    if (!sources.has(w)) {
      const job = bundle != null ? w.uploadBundle(bundle, made).then((id) => ({ bundle: id })) : Promise.resolve({ entry });
      sources.set(w, job);
      job.catch(() => sources.delete(w));
    }
    return sources.get(w);
  };
  return {
    workers,
    signal: stop.signal,
    ask: async (request, w) => w.composition({ ...(await source(w)), ...request }),
    /** Hace un render en `w` y lo deja en `dir`. */
    async render(request, w, file, onStatus) {
      const { id } = await w.submit({ ...(await source(w)), ...request });
      const running = { w, id };
      active.add(running);
      const end = await w.wait(id, onStatus);
      if (end.status !== "done") {
        // Lo que falla por la composición fallará en todos; un proceso que se cae o un render que alguien quitó, puede que no.
        throw new ServerError(`${w.url}: ${end.error ?? "the render was cancelled"}`, { retry: end.status === "canceled" || /unexpectedly|engine exited/i.test(end.error ?? "") });
      }
      const at = end.file ? join(dir, file) : null;
      if (at) await w.download(id, at);
      active.delete(running);
      await w.remove(id).catch(() => {});
      return { ...end.result, file: at, url: w.url };
    },
    /** Que nadie siga trabajando para nada. Con otra conexión: la de este encargo puede estar cancelada. */
    abandon: () => Promise.allSettled([...active].map(({ w, id }) => connect({ ...servers[workers.indexOf(w)], signal: AbortSignal.timeout(5000) }).remove(id))),
    close() {
      signal?.removeEventListener("abort", forward);
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

const defined = (o) => Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined));
const extension = (out) => extname(out).slice(1).toLowerCase();

/**
 * Renderiza en uno o varios `fullgpu serve` y guarda el vídeo en `out`.
 *
 * `url`: la dirección de un servidor, o una lista. `token`: el suyo, si es el mismo para todos; si no, `url` puede ser una lista de
 * { url, token }. `entry`: id de un proyecto del servidor, o `bundle`: carpeta de `fullgpu bundle`, que se sube si hace falta.
 * `composition`, `props` y las opciones de salida de render() que admite el servidor (`codec`, `crf`, `scale`, `frames`, `muted`...).
 * `parts`: en cuántos trozos se parte (por defecto uno por servidor; con más, un servidor rápido hace más trozos); solo con h264, h265
 * y av1: lo demás lo hace entero un servidor. `onProgress({ progress, frames, total, parts })`; `signal`: un AbortSignal que lo cancela.
 */
export async function renderOnServer({ url, token, entry, bundle, composition, props, out, parts, onProgress = () => {}, signal, fetch, captions, teletext, captionsLanguage, ...output }) {
  const options = defined(output);
  let plan = out ? videoOutput(options, out) : null; // lo imposible se sabe sin preguntar a nadie
  // Los subtítulos se meten aquí al final: no hace falta la GPU ni que el servidor tenga el archivo.
  const putCaptions = out && (captions ?? teletext ?? captionsLanguage) != null ? await (await import("./subtitles.mjs")).captioner({ captions, teletext, captionsLanguage, signal }, { kind: plan.kind, codec: plan.codec, out }) : null;
  const farm = workersFor({ url, token, entry, bundle, out, signal, fetch }, "renderOnServer");
  try {
    const { width, height, fps, duration } = options;
    const [info] = await shareOut([null], farm.workers, (_, w) => farm.ask({ composition, props, width, height, fps, duration }, w));
    if (plan.kind === "video") plan = withDefaults(plan, options, out, info, () => {}); // el servidor ya avisa
    const { spans } = options.frames == null ? { spans: [[0, info.durationInFrames - 1]] } : parseFrames(options.frames, info.durationInFrames);
    const every = Number(options.everyNthFrame ?? 1);
    const splits = plan.kind === "video" && SPLITTABLE.includes(plan.codec);
    if (parts > 1 && !splits) throw new Error(`${plan.codec} cannot be split into parts (these can: ${SPLITTABLE.join(", ")}): leave out \`parts\` to render it whole on one server`);

    const chunks = splitSpans(spans, every, splits ? (parts ?? farm.workers.length) : 1, Number(options.gop ?? gopSize(info.fps / every)));
    const total = chunks.reduce((n, c) => n + c.count, 0);
    const whole = chunks.length === 1;
    const tasks = whole ? [{ name: "all" }] : [...chunks.map(({ frames }, i) => ({ frames, part: "video", name: String(i) })), ...(plan.sound ? [{ part: "audio", name: "audio" }] : [])];
    const seen = new Map();
    const report = (task, frames) => {
      if (task.part !== "audio") seen.set(task, frames);
      const frameCount = [...seen.values()].reduce((a, b) => a + b, 0);
      onProgress({ progress: Math.min(1, frameCount / total), frames: frameCount, total, parts: chunks.length });
    };
    const done = await shareOut(tasks, farm.workers, async (task, w) => {
      try {
        return await farm.render({ composition, props, ...options, container: extension(out), ...(task.part && { part: task.part }), ...(task.frames && { frames: task.frames }) }, w, task.name, (s) => report(task, s.frames));
      } catch (e) {
        report(task, 0);
        throw e;
      }
    });

    const target = resolve(out);
    mkdirSync(dirname(target), { recursive: true });
    const videos = done.slice(0, chunks.length);
    if (whole) await move(done[0].file, target);
    else await joinParts({ parts: videos.map((d) => ({ file: d.file, frames: d.frames })), fps: info.fps / every, audio: done[chunks.length]?.file, out: target, codec: plan.codec, metadata: options.metadata, signal: farm.signal });
    const { file, url: _, part, container, bytes, warnings, compileSeconds, renderFps, totalSeconds, ...result } = done[0];
    const { loudness } = done[chunks.length] ?? done[0]; // la del sonido, que va aparte
    const { warnings: said = [], ...put } = putCaptions ? await putCaptions({ spans, fps: info.fps }) : {};
    return { ...result, ...(putCaptions && { captions: put }), ...(loudness && { loudness }), out, frames: total, ...(result.durationSeconds != null && { durationSeconds: total / result.fps }), parts: done.map((d) => ({ url: d.url, frames: d.frames, totalSeconds: d.totalSeconds })), warnings: [...new Set([...done.flatMap((d) => d.warnings ?? []), ...said])] };
  } catch (e) {
    await farm.abandon();
    throw e;
  } finally {
    farm.close();
  }
}

/**
 * Un fotograma (`frame`; los negativos cuentan desde el final) como imagen: PNG, JPEG o WebP según la extensión de `out`. Lo demás, como en
 * renderOnServer(), con las opciones de still(): `scale`, `jpegQuality`...
 */
export async function stillOnServer({ url, token, entry, bundle, composition, props, frame = 0, out, signal, fetch, ...output }) {
  const options = defined(output);
  const container = out ? extension(out) || stillOutput(options, out).container : null;
  const farm = workersFor({ url, token, entry, bundle, out, signal, fetch }, "stillOnServer");
  try {
    const [{ width, height, warnings, composition: id, file, url: by }] = await shareOut([null], farm.workers, (_, w) => farm.render({ composition, props, ...options, frame, container }, w, "still"));
    mkdirSync(dirname(resolve(out)), { recursive: true });
    await move(file, resolve(out));
    return { out, composition: id, frame, width, height, url: by, warnings };
  } catch (e) {
    await farm.abandon();
    throw e;
  } finally {
    farm.close();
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
