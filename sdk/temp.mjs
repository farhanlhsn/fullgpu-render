// Carpetas temporales de este proceso: se borran al acabar (también con Ctrl+C), y las que dejó uno cortado con kill -9, la siguiente
// vez que se hace otra en el mismo sitio.
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { join } from "node:path";

/** Borra lo que dejaron procesos que ya no están. */
function sweep(base, prefix) {
  for (const name of readdirSync(base)) {
    const pid = name.startsWith(prefix) ? Number(name.slice(prefix.length).split("-")[0]) : 0;
    if (!pid) continue;
    try {
      process.kill(pid, 0);
    } catch (e) {
      if (e.code === "ESRCH") rmSync(join(base, name), { recursive: true, force: true });
    }
  }
}

const open = new Set();
let hooked = false;
/** Si el proceso acaba no quedan carpetas. */
function hook() {
  if (hooked) return;
  hooked = true;
  const clean = () => open.forEach((f) => f.remove());
  process.on("exit", clean);
  for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) {
    process.once(signal, () => {
      if (process.listenerCount(signal)) return; // quien lo escucha (la CLI) acaba a su manera, y al salir se limpia
      clean();
      process.kill(process.pid, signal); // ya sin este oyente: acaba como habría acabado
    });
  }
}

/** Carpeta nueva en `base`: { path, remove() }. `before()`: lo que hay que parar antes de borrarla. `swept: false`: no mira las que dejaron otros. */
export function temporaryFolder(prefix, base, { before = () => {}, swept = true } = {}) {
  if (swept) sweep(base, prefix);
  const path = mkdtempSync(join(base, `${prefix}${process.pid}-`));
  const folder = {
    path,
    remove() {
      if (!open.delete(folder)) return;
      before();
      rmSync(path, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    },
  };
  open.add(folder);
  hook();
  return folder;
}
