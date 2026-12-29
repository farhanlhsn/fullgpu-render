// Avisa cuando cambia algún archivo del proyecto. Se vigilan carpetas y no archivos: muchos editores guardan escribiendo otro y
// cambiándole el nombre, y así también se ve aparecer el que faltaba.
import { existsSync, statSync, watch } from "node:fs";
import { dirname, join, resolve, sep } from "node:path";

const SETTLE = 60; // ms: un guardado son varios avisos
const IGNORED = /(^|[\\/])(node_modules|\.git)([\\/]|$)/;

const print = (file) => {
  try {
    const s = statSync(file);
    return `${s.mtimeMs}-${s.size}`;
  } catch {
    return null;
  }
};

/** Vigila lo que diga `set`; llama a `changed([archivos])` cuando uno de ellos aparece, cambia o desaparece. */
export function watchFiles(changed) {
  const dirs = new Map();
  let files = new Map(); // archivo -> huella
  let tree = null; // carpeta que se vigila entera
  let loose = false; // vale cualquier archivo de las carpetas vigiladas
  let pending = new Set();
  let timer = null;

  const touched = (path) => {
    if (IGNORED.test(path)) return;
    const inTree = tree && path.startsWith(tree + sep);
    if (!files.has(path) && !inTree && !loose) return;
    pending.add(path);
    clearTimeout(timer);
    timer = setTimeout(() => {
      const all = [...pending].filter((f) => {
        // inotify también avisa al leer atributos: solo cuenta si de verdad es otro.
        const now = print(f);
        const same = files.has(f) && files.get(f) === now;
        files.set(f, now);
        return !same;
      });
      pending = new Set();
      if (all.length) changed(all);
    }, SETTLE);
  };
  const open = (dir, recursive) => {
    try {
      const w = watch(dir, { recursive }, (_, name) => name && touched(join(dir, String(name))));
      w.on("error", () => dirs.delete(dir)); // la han borrado
      return w;
    } catch {
      return null; // no existe, o el sistema no da más vigilantes
    }
  };

  return {
    /** Archivos sueltos, una carpeta entera (`dir`) y si, además, vale cualquier otro de sus carpetas (`any`: algo no se encontró). */
    set({ list, dir = null, any = false }) {
      const real = list.map((f) => resolve(f)).filter((f) => !IGNORED.test(f));
      files = new Map(real.map((f) => [f, files.has(f) ? files.get(f) : print(f)])); // con la huella de antes: puede haber un aviso en camino
      loose = any;
      tree = dir && existsSync(dir) ? resolve(dir) : null;
      const want = new Map(real.map((f) => [dirname(f), false]));
      if (tree) {
        for (const d of [...want.keys()]) if (d === tree || d.startsWith(tree + sep)) want.delete(d);
        want.set(tree, true);
      }
      for (const [d, w] of dirs) {
        if (want.get(d) === w?.whole) continue;
        w?.close();
        dirs.delete(d);
      }
      for (const [d, whole] of want) {
        if (dirs.has(d)) continue;
        const w = open(d, whole);
        if (w) dirs.set(d, Object.assign(w, { whole }));
      }
    },
    close() {
      clearTimeout(timer);
      for (const w of dirs.values()) w?.close();
      dirs.clear();
    },
  };
}
