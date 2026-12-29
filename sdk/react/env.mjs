// Lo que comparten los sustitutos de los paquetes de Remotion mientras se compila una composición: la carpeta de los medios,
// los avisos, los delayRender() pendientes, los trabajos asíncronos en marcha (fetch, descargas, ffprobe) y el medidor de textos.
// El proyecto y la CLI cargan esta misma instancia, porque los sustitutos quedan fuera del bundle.
import { readFile } from "node:fs/promises";
import { isAbsolute, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { fromRoot as relativeTo } from "../media-cache.mjs";

const TIMEOUT = 30_000; // el de delayRender() en Remotion
const state = { mediaRoot: ".", inputProps: {}, warn: null, notes: [], handles: new Map(), failure: null, jobs: new Set(), listeners: new Set(), measurer: null, fonts: null, scale: 1 };
let ids = 0;
let lastRejection = null;
let broken = false; // algo del proyecto ha fallado: puede que nadie llame ya a continueRender()

/** Prepara el entorno de un proyecto: olvida lo del anterior. */
export function resetEnv({ mediaRoot = ".", inputProps = {}, measurer = null } = {}) {
  Object.assign(state, { mediaRoot: resolve(mediaRoot), inputProps, measurer, fonts: null, scale: 1, warn: null, notes: [], failure: null });
  state.handles.clear();
  state.jobs.clear();
  [lastRejection, broken] = [null, false];
}
export const inputProps = () => state.inputProps;
export const mediaRoot = () => state.mediaRoot;
/** Cuánto se amplía la salida (--scale): para el proyecto es window.devicePixelRatio, como en Remotion. */
export const outputScale = () => state.scale;
export const setOutputScale = (scale) => (state.scale = scale);

// Componente al que se le apuntan los avisos: el que se está evaluando, o aquel cuyo efecto o cuyo lienzo corre ahora.
let author;
export const currentAuthor = () => author;
/** Lo que devuelve `fn`; los avisos que dé, hasta su primera espera, son del componente `name`. */
export function authored(name, fn) {
  const last = author;
  author = name;
  try {
    return fn();
  } finally {
    author = last;
  }
}
/**
 * Avisa de algo que no está soportado, y en qué componente (null si no se sabe, o si ya lo dice el aviso). Lo que se avisa antes de
 * saber a quién (al cargar el proyecto) se guarda.
 */
export const warn = (message, component = author) => (state.warn ? state.warn(message, component) : void state.notes.push([message, component]));
export function setWarn(fn) {
  state.warn = fn;
  for (const note of state.notes.splice(0)) fn(...note);
}

/**
 * Medidor de textos síncrono (`specs -> medidas`), para measureText() y compañía. `fonts`: las fuentes del proyecto para los lienzos
 * que pinta él (canvas-fonts.mjs): { faces(), files(specs), note(spec, component) }, como en FontBook pero sin promesas.
 */
export const setMeasurer = (measurer, fonts = null) => Object.assign(state, { measurer, fonts });
export const projectFonts = () => state.fonts;
export function measureNow(specs) {
  if (!state.measurer) throw new Error("text can only be measured while fullgpu-render renders a composition");
  return state.measurer(specs);
}

// ---------- Lo pendiente: delayRender() y trabajos ----------

const changed = () => {
  for (const fn of state.listeners) fn();
};

export function delayRender(label = null, { timeoutInMilliseconds: timeout = TIMEOUT } = {}) {
  state.handles.set(++ids, { label, timeout });
  return ids;
}
export function continueRender(handle) {
  if (typeof handle !== "number") throw new TypeError(`continueRender() needs the handle that delayRender() returned, got ${JSON.stringify(handle)}`);
  if (state.handles.delete(handle)) changed();
}
/** Anula el render. Como en Remotion, además lanza: quien lo llame dentro de una promesa la deja rechazada. */
export function cancelRender(reason) {
  const err = reason instanceof Error ? reason : new Error(typeof reason === "string" ? reason : JSON.stringify(reason) ?? String(reason));
  state.failure ??= err;
  changed();
  throw err;
}
/** Hace que el fotograma espere a una promesa, aunque nadie haya llamado a delayRender(). */
export function track(promise) {
  const job = {};
  state.jobs.add(job);
  const done = () => state.jobs.delete(job) && changed();
  promise.then(done, done);
  return promise;
}

export const pending = () => state.handles.size > 0 || state.jobs.size > 0;
export function throwIfCancelled() {
  if (state.failure) throw state.failure;
}
/** Sigue después de un error, con los demás fotogramas (en el Studio). */
export const forgetFailure = () => void (state.failure = null);
const tick = () => new Promise((r) => setImmediate(r));

/** Un efecto ha fallado (casi siempre porque aquí no hay DOM). */
export const effectFailed = () => (broken = true);
/** El último error de una promesa del proyecto que nadie ha capturado. */
export const rejection = () => lastRejection;
const GRACE = 1000;

/** Espera a que no quede nada pendiente o a que `woken()` diga que ya hay algo que hacer (`subscribe` avisa cuando puede haberlo). */
export async function settle({ woken, subscribe }) {
  const began = Date.now();
  for (;;) {
    // Lo que ya está resuelto (promesas encadenadas, varios setState seguidos) termina antes de mirar.
    await tick();
    await tick();
    throwIfCancelled();
    if (woken() || !pending()) return;
    const waited = Date.now() - began;
    if (broken && !state.jobs.size && waited >= GRACE) {
      for (const { label } of state.handles.values()) warn(`delayRender()${label ? ` "${label}"` : ""} is ignored: the code that had to call continueRender() failed`);
      state.handles.clear();
      return;
    }
    const late = [...state.handles.values()].find((h) => waited >= h.timeout);
    if (late) {
      state.handles.clear(); // por si se sigue con otro fotograma: no hay que volver a esperarlos
      const what = late.label ? `"${late.label}"` : "without a label";
      const why = lastRejection ? ` An unhandled error happened meanwhile: ${lastRejection}` : "";
      throw new Error(`A delayRender() ${what} was not cleared with continueRender() after ${late.timeout / 1000} s.${why}`);
    }
    if (!state.handles.size && waited >= TIMEOUT) {
      warn(`data that a component started loading did not arrive in ${TIMEOUT / 1000} s: the frame is rendered without it`);
      state.jobs.clear();
      return;
    }
    const left = Math.min(...[...state.handles.values()].map((h) => h.timeout), broken && waited < GRACE ? GRACE : TIMEOUT) - waited;
    await new Promise((resolve) => {
      const timer = setTimeout(done, Math.max(1, left));
      const stop = subscribe(done);
      state.listeners.add(done);
      function done() {
        clearTimeout(timer);
        stop();
        state.listeners.delete(done);
        resolve();
      }
    });
  }
}

/** Una promesa rechazada sin capturar en el código del proyecto es un aviso, no el fin del proceso. */
export function watchRejections() {
  if (watchRejections.on) return;
  watchRejections.on = true;
  process.on("unhandledRejection", (e) => {
    if (e === state.failure) return;
    lastRejection = e?.message ?? String(e);
    broken = true;
    warn(`unhandled error in a promise: ${lastRejection}`);
  });
}

// ---------- Archivos ----------

export const fromRoot = (file) => relativeTo(state.mediaRoot, file);
/** Ruta absoluta de lo que devuelve staticFile() o fromRoot(). */
export const toFile = (src) => (/^file:/i.test(src) ? fileURLToPath(src) : isAbsolute(src) && src.startsWith(state.mediaRoot) ? src : resolve(state.mediaRoot, String(src).replace(/^\/+/, "")));

const TYPES = { json: "application/json", txt: "text/plain", srt: "text/plain", vtt: "text/vtt", svg: "image/svg+xml", png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", webp: "image/webp", gif: "image/gif", mp3: "audio/mpeg", wav: "audio/wav", mp4: "video/mp4", webm: "video/webm" };

/** Respuesta para un archivo del disco, con su `Range` si lo pide (así leen mediabunny y @remotion/media-parser). */
async function readLocal(src, headers) {
  const path = decodeURIComponentSafe(src.replace(/[?#].*$/, ""));
  let data;
  try {
    data = await readFile(toFile(path));
  } catch {
    return new Response(`not found: ${path}`, { status: 404, statusText: "Not Found" });
  }
  const type = TYPES[path.split(".").pop().toLowerCase()] ?? "application/octet-stream";
  const common = { "content-type": type, "accept-ranges": "bytes" };
  const [, from, to] = /^bytes=(\d+)-(\d*)$/.exec(headers.get("range") ?? "") ?? [];
  if (from == null) return new Response(data, { headers: { ...common, "content-length": String(data.length) } });
  const [a, b] = [Number(from), Math.min(to ? Number(to) : Infinity, data.length - 1)];
  if (a >= data.length) return new Response(null, { status: 416, headers: { "content-range": `bytes */${data.length}` } });
  return new Response(data.subarray(a, b + 1), { status: 206, headers: { ...common, "content-length": String(b - a + 1), "content-range": `bytes ${a}-${b}/${data.length}` } });
}
const decodeURIComponentSafe = (s) => {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
};

const BODY = ["json", "text", "arrayBuffer", "blob", "bytes", "formData"];

/**
 * fetch() del proyecto: el de Node, que además lee lo que no es una URL completa (staticFile("datos.json")) de la carpeta de los
 * medios. El fotograma espera a que acabe, también a leer el cuerpo.
 */
export function fetch(input, init) {
  const url = typeof input === "string" ? input : input instanceof URL ? input.href : input?.url;
  if (/^(https?|data|blob):/i.test(url)) {
    return track(
      globalThis.fetch(input, init).then((res) => {
        for (const k of BODY) if (typeof res[k] === "function") Object.defineProperty(res, k, { value: () => track(Response.prototype[k].call(res)) });
        return res;
      }),
    );
  }
  return track(readLocal(String(url), new Headers(init?.headers ?? input?.headers)));
}
