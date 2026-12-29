// Lo que comparten los sustitutos de los paquetes de Remotion mientras se compila una composición: la carpeta de los medios,
// los avisos, los delayRender() pendientes, los trabajos asíncronos en marcha (fetch, descargas, ffprobe) y el medidor de textos.
// El proyecto y la CLI cargan esta misma instancia, porque los sustitutos quedan fuera del bundle. Un player.js lleva la suya: al
// renderizarlo en un servidor, api.mjs le da antes el estado de esta.
import * as platform from "#platform";

const TIMEOUT = 30_000; // el de delayRender() en Remotion
export const state = globalThis[Symbol.for("fullgpu.env")] ?? { mediaRoot: ".", inputProps: {}, warn: null, notes: [], handles: new Map(), failure: null, jobs: new Set(), listeners: new Set(), measurer: null, fonts: null, scale: 1, density: null, files: new Set(),
  ids: 0,
  lastRejection: null,
  cancelled: null, // con qué se ha llamado a cancelRender()
  broken: false, // algo del proyecto ha fallado: puede que nadie llame ya a continueRender()
  author: undefined, // componente al que se le apuntan los avisos: el que se está evaluando, o aquel cuyo efecto o cuyo lienzo corre ahora
  statics: { urls: false, dry: false },
};

/** Prepara el entorno de un proyecto: olvida lo del anterior. */
export function resetEnv({ mediaRoot = ".", inputProps = {}, measurer = null } = {}) {
  Object.assign(state, { mediaRoot: platform.rootOf(mediaRoot), inputProps, measurer, fonts: null, scale: 1, density: null, warn: null, notes: [], failure: null, files: new Set() });
  clearPending();
  state.lastRejection = null;
}
/**
 * Lo que cambia de una composición a otra; se pone antes de cada fotograma, porque en una página puede haber varias a la vez.
 * `measurer` y `fonts`: ver setMeasurer(); `scale`: ver outputScale(); `density`: ver layoutScale().
 */
export function enter({ mediaRoot, inputProps, measurer, fonts, scale, density = null, warn: fn }) {
  if (mediaRoot != null) state.mediaRoot = platform.rootOf(mediaRoot);
  if (inputProps) state.inputProps = inputProps;
  if (measurer) setMeasurer(measurer, fonts);
  if (scale) Object.assign(state, { scale, density });
  if (fn) setWarn(fn);
}
/** Olvida lo que deja a medias un fotograma que ha fallado: nadie va a terminarlo. */
export function clearPending() {
  state.handles.clear();
  state.jobs.clear();
  Object.assign(state, { failure: null, broken: false });
}
/**
 * `urls`: staticFile() da la URL entera del archivo, no su nombre. Hace falta donde fetch() es el de la página y no el de abajo (los
 * componentes del React de la página, ver browser/player/react.mjs). `dry`: solo se quiere saber qué archivos usa (dry-canvas.mjs).
 */
export const { statics } = state;
/** Lo que contesta getRemotionEnvironment(). El reproductor web lo cambia. */
export const environment = { isStudio: false, isRendering: true, isPlayer: false, isReadOnlyStudio: false, isClientSideRendering: false };
export const inputProps = () => state.inputProps;
export const mediaRoot = () => state.mediaRoot;
/** Cuánto se amplía la salida (--scale): para el proyecto es window.devicePixelRatio, como en Remotion. */
export const outputScale = () => state.scale;
/** Píxeles por px con los que el layout redondea lo que Chrome pone en píxeles enteros. */
export const layoutScale = () => state.density ?? state.scale;

export const currentAuthor = () => state.author;
/** Lo que devuelve `fn`; los avisos que dé, hasta su primera espera, son del componente `name`. */
export function authored(name, fn) {
  const last = state.author;
  state.author = name;
  try {
    return fn();
  } finally {
    state.author = last;
  }
}
/**
 * Avisa de algo que no está soportado, y en qué componente (null si no se sabe, o si ya lo dice el aviso). Lo que se avisa antes de
 * saber a quién (al cargar el proyecto) se guarda.
 */
export const warn = (message, component = state.author) => (state.warn ? state.warn(message, component) : void state.notes.push([message, component]));
export function setWarn(fn) {
  state.warn = fn;
  for (const note of state.notes.splice(0)) fn(...note);
}
/** Lo que da `opening`, o null con un aviso si falta su paquete; `then`: qué pasa entonces. */
export const orWarn = (opening, who, then) =>
  opening.catch((e) => {
    if (!e.missing) throw e;
    warn(`${e.message} (until then, ${then})`, who);
    return null;
  });

/**
 * Medidor de textos síncrono (`specs -> medidas`), para measureText() y compañía. `fonts`: las fuentes del proyecto para los lienzos
 * que pinta él (canvas-fonts.mjs): { faces(), files(specs), note(spec, component) }, como en FontBook pero sin promesas.
 */
export const setMeasurer = (measurer, fonts = null) => Object.assign(state, { measurer, fonts });
export const projectFonts = () => state.fonts;
/** El medidor de ahora: cada composición tiene el suyo, con sus fuentes, así que quien guarde medidas las guarda por él. */
export function measurerNow() {
  if (!state.measurer) throw new Error("text can only be measured while fullgpu-render renders a composition");
  return state.measurer;
}
export const measureNow = (specs) => measurerNow()(specs);

// ---------- Lo pendiente: delayRender() y trabajos ----------

const changed = () => {
  for (const fn of state.listeners) fn();
};

export function delayRender(label = null, { timeoutInMilliseconds: timeout = TIMEOUT } = {}) {
  state.handles.set(++state.ids, { label, timeout });
  return state.ids;
}
export function continueRender(handle) {
  if (typeof handle !== "number") throw new TypeError(`continueRender() needs the handle that delayRender() returned, got ${JSON.stringify(handle)}`);
  if (state.handles.delete(handle)) changed();
}
/** Anula el render. Como en Remotion, además lanza: quien lo llame dentro de una promesa la deja rechazada. */
export function cancelRender(reason) {
  const err = reason instanceof Error ? reason : new Error(typeof reason === "string" ? reason : JSON.stringify(reason) ?? String(reason));
  state.failure ??= state.cancelled = err;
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

/** Un efecto ha fallado (casi siempre porque aquí no hay DOM). */
export const effectFailed = () => (state.broken = true);
/** El último error de una promesa del proyecto que nadie ha capturado. */
export const rejection = () => state.lastRejection;
const GRACE = 1000;

/** Espera a que no quede nada pendiente o a que `woken()` diga que ya hay algo que hacer (`subscribe` avisa cuando puede haberlo). */
export async function settle({ woken, subscribe }) {
  const began = Date.now();
  for (;;) {
    // Lo que ya está resuelto (promesas encadenadas, varios setState seguidos) termina antes de mirar.
    await platform.tick();
    await platform.tick();
    throwIfCancelled();
    if (woken() || !pending()) return;
    const waited = Date.now() - began;
    if (state.broken && !state.jobs.size && waited >= GRACE) {
      for (const { label } of state.handles.values()) warn(`delayRender()${label ? ` "${label}"` : ""} is ignored: the code that had to call continueRender() failed`);
      state.handles.clear();
      return;
    }
    const late = [...state.handles.values()].find((h) => waited >= h.timeout);
    if (late) {
      state.handles.clear(); // por si se sigue con otro fotograma: no hay que volver a esperarlos
      const what = late.label ? `"${late.label}"` : "without a label";
      const why = state.lastRejection ? ` An unhandled error happened meanwhile: ${state.lastRejection}` : "";
      throw new Error(`A delayRender() ${what} was not cleared with continueRender() after ${late.timeout / 1000} s.${why}`);
    }
    if (!state.handles.size && waited >= TIMEOUT) {
      warn(`data that a component started loading did not arrive in ${TIMEOUT / 1000} s: the frame is rendered without it`);
      state.jobs.clear();
      return;
    }
    const left = Math.min(...[...state.handles.values()].map((h) => h.timeout), state.broken && waited < GRACE ? GRACE : TIMEOUT) - waited;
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
  platform.onRejection((e) => {
    if (e === state.cancelled) return;
    Object.assign(state, { lastRejection: e?.message ?? String(e), broken: true });
    warn(`unhandled error in a promise: ${state.lastRejection}`);
  });
}

// ---------- Archivos ----------

export const fromRoot = (file) => platform.fromRoot(state.mediaRoot, file);
/** Dónde está lo que devuelve staticFile() o fromRoot(). Queda apuntado en filesRead(). */
export function toFile(src) {
  const file = platform.toFile(state.mediaRoot, src);
  state.files.add(file);
  return file;
}
/** Los archivos que han abierto los propios componentes: datos, sonidos que se analizan, imágenes animadas... */
export const filesRead = () => [...state.files];

const decodeURIComponentSafe = (s) => {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
};

const BODY = ["json", "text", "arrayBuffer", "blob", "bytes", "formData"];

/**
 * fetch() del proyecto: el de siempre, que además lee lo que no es una URL completa (staticFile("datos.json")) de la carpeta de los
 * medios. El fotograma espera a que acabe, también a leer el cuerpo.
 */
export function fetch(input, init) {
  const url = typeof input === "string" ? input : input instanceof URL ? input.href : input?.url;
  if (!/^(https?|data|blob):/i.test(url)) {
    const name = decodeURIComponentSafe(String(url).replace(/[?#].*$/, ""));
    return track((async () => platform.fetchFile(toFile(name), name, init ?? (input?.headers && { headers: input.headers, signal: input.signal })))());
  }
  return track(
    platform.fetchUrl(input, init).then((res) => {
      for (const k of BODY) if (typeof res[k] === "function") Object.defineProperty(res, k, { value: () => track(Response.prototype[k].call(res)) });
      return res;
    }),
  );
}
