// El proyecto cargado en su hilo (worker.mjs), visto desde el servidor: pide cosas y recibe promesas. Si se atasca, se le corta.
import { rmSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { Worker } from "node:worker_threads";

const WORKER = fileURLToPath(new URL("./worker.mjs", import.meta.url));
/** Si el hilo no da señales en este tiempo hay un bucle sin fin. Lo que espera a algo tiene el triple. */
const PATIENCE = 30_000;

/** Error del proyecto, con lo que hay que enseñar en `detail` (ver errors.mjs). */
export class ProjectError extends Error {
  constructor(detail) {
    super(detail.message);
    this.detail = detail;
  }
}

/**
 * Empieza a cargar `entry`. `mediaRoot`: la carpeta de los medios, { sdk, react } según de qué tipo sea.
 * `measure(specs, { key, fonts })` mide textos con las fuentes del proyecto: `key` las identifica y `fonts` son las que hacen falta;
 * `exe`, el motor para los que no pueden esperar. `bitmaps`: { dir, bytes }, una carpeta por hacer para los píxeles de los lienzos, que
 * se borra al acabar, y cuántos se guardan. `capture(spec)`: la foto de una página para un <iframe> (ver pages.mjs). `on(evento)` recibe lo que el hilo cuenta por su cuenta. `ready` se cumple con { kind, comps } o falla con un ProjectError.
 */
export function startCompiler({ entry, mediaRoot, props, measure, exe, bitmaps, capture, on, patience = PATIENCE }) {
  const worker = new Worker(WORKER, { workerData: { entry, mediaRoot, props, exe, bitmaps, pages: !!capture, patience }, stdout: false, stderr: false });
  const stop = async () => {
    await worker.terminate();
    if (bitmaps) rmSync(bitmaps.dir, { recursive: true, force: true, maxRetries: 3 });
  };
  const waiting = new Map();
  let ids = 0;
  let gone = null;
  let ready;
  let failed;
  const loaded = new Promise((ok, bad) => ([ready, failed] = [ok, bad]));
  loaded.catch(() => {});

  const end = (message) => {
    if (gone) return;
    gone = new ProjectError({ message, excerpt: [], stack: [], more: 0 });
    failed(gone);
    for (const w of waiting.values()) w.bad(gone);
    waiting.clear();
    clearInterval(watchdog);
    on({ event: "gone", message });
  };
  // Mientras el código del proyecto no suelte el hilo no puede contestar a nada: se mira cuánto lleva lo más antiguo.
  let heard = performance.now();
  const loadTimer = performance.now();
  let isReady = false;
  const watchdog = setInterval(() => {
    const [now, since] = [performance.now(), isReady ? Math.min(...[...waiting.values()].map((w) => w.since)) : loadTimer];
    const silent = now - Math.max(heard, since) >= patience;
    if (!silent && now - since < 3 * patience) return;
    end(`the project has not answered for ${Math.round((silent ? patience : 3 * patience) / 1000)} s: ${silent ? "is there an endless loop in a component?" : "is it waiting for something that never comes?"}`);
    stop();
  }, Math.min(1000, patience / 4));
  watchdog.unref();

  worker.on("message", (m) => {
    if (gone) return; // lo que ya estaba en camino
    heard = performance.now();
    if (m.event === "measure") {
      measure(m.specs, m.fonts).then(
        (results) => worker.postMessage({ measured: m.ask, results }),
        (e) => worker.postMessage({ measured: m.ask, error: e.message }),
      );
    } else if (m.event === "capture") {
      capture(m.spec).then(
        (results) => worker.postMessage({ measured: m.ask, results }),
        (e) => worker.postMessage({ measured: m.ask, error: e.message }),
      );
    } else if (m.event === "ready") {
      isReady = true;
      ready(m);
    } else if (m.event === "failed") {
      isReady = true;
      failed(new ProjectError(m.error));
    } else if (m.event) m.event !== "alive" && on(m);
    else {
      const w = waiting.get(m.id);
      waiting.delete(m.id);
      m.error ? w?.bad(new ProjectError(m.error)) : w?.ok(m.ok);
    }
  });
  worker.on("error", (e) => end(`the project stopped: ${e.message}`));
  worker.on("exit", (code) => (end(`the project closed its thread (process.exit(${code})?)`), stop()));

  return {
    ready: loaded,
    /** Pide algo al hilo: "select", "frame" o "sound" (ver el final de worker.mjs). */
    call: (what, args = {}) =>
      new Promise((ok, bad) => {
        if (gone) return bad(gone);
        waiting.set(++ids, { ok, bad, since: performance.now() });
        worker.postMessage({ id: ids, do: what, ...args });
      }),
    async close() {
      gone ??= new ProjectError({ message: "the project was reloaded", stale: true, excerpt: [], stack: [], more: 0 });
      clearInterval(watchdog);
      for (const w of waiting.values()) w.bad(gone);
      waiting.clear();
      await stop();
    },
  };
}
