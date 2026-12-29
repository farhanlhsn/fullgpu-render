// Mapas de bits que calcula JS en cada fotograma (Three.js, Skia, un <canvas>...): van al motor por archivos de píxeles
// en una carpeta temporal en memoria, y por el layout solo pasan su ruta y su tamaño. El motor borra cada archivo al
// leerlo, y así se sabe cuánto falta por leer: con `limit` bytes pendientes, quien escribe espera.
import { crc32 } from "node:zlib";
import { accessSync, constants, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, statfsSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { give } from "./media-cache.mjs";

const PREFIX = "fullgpu-bitmaps-";
/** Bytes escritos y aún sin leer por el motor (unos 30 fotogramas de 1080p). */
export const LIMIT = 256 << 20;

const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Carpeta donde escribir: /dev/shm (memoria) si está y tiene sitio; si no, la temporal del sistema. */
function baseDir(limit) {
  try {
    accessSync("/dev/shm", constants.W_OK);
    const { bavail, bsize } = statfsSync("/dev/shm");
    if (bavail * bsize > 4 * limit) return "/dev/shm";
  } catch {
    // no es Linux, o no se puede
  }
  return tmpdir();
}

/** Borra lo que dejaron procesos que ya no están (cortados con kill -9, por ejemplo). */
function sweep(base) {
  for (const name of readdirSync(base)) {
    const pid = name.startsWith(PREFIX) ? Number(name.slice(PREFIX.length).split("-")[0]) : 0;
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
/** Si el proceso acaba (también con Ctrl+C) no quedan carpetas. */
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

/** Carpeta nueva para `bytes` de píxeles: { path, remove() }. Se borra al acabar el proceso, si no antes. `base`: dónde hacerla. */
export function bitmapFolder(bytes = LIMIT, base = null) {
  const at = base ?? baseDir(bytes);
  if (!base) sweep(at);
  const path = mkdtempSync(join(at, `${PREFIX}${process.pid}-`));
  const folder = {
    path,
    remove() {
      rmSync(path, { recursive: true, force: true, maxRetries: 3 });
      open.delete(folder);
    },
  };
  open.add(folder);
  hook();
  return folder;
}

/** Píxeles en cualquiera de sus formas -> Uint8Array sin copiar. */
function bytesOf(data) {
  if (data instanceof ArrayBuffer) return new Uint8Array(data);
  if (ArrayBuffer.isView(data)) return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
  throw new TypeError("bitmap() needs its pixels in data: RGBA bytes (a Uint8Array, Uint8ClampedArray, Buffer or ArrayBuffer), or a function that returns them");
}

/**
 * Almacén de los mapas de bits de un render. `put` devuelve la entrada `images` del layout (nueva o la del fotograma
 * anterior si el contenido es el mismo); `discard: true` no escribe nada (para revisar sin pintar). `keep`: { dir, bytes } para el
 * Studio, que vuelve a pedir los mismos fotogramas: el motor no borra los archivos, y aquí se guardan en `dir` (que es de quien
 * llama) los usados más recientemente hasta llegar a `bytes`.
 */
export function bitmapStore({ limit = LIMIT, discard = false, dir: base, keep: kept } = {}) {
  let folder = null;
  let dir = null;
  let count = 0;
  let written = 0;
  let files = []; // { path, bytes, frame } sin leer
  let last = new Map(); // contenido o clave -> entrada, de los dos últimos fotogramas
  let frame = -1;
  let now = new Map();

  const place = () => {
    if (dir) return dir;
    if (kept) {
      if (!existsSync(kept.dir)) mkdirSync(kept.dir); // sin la de arriba, nada: quien la ha borrado ya se va
      return (dir = give(kept.dir));
    }
    folder = bitmapFolder(limit, base);
    return (dir = give(folder.path)); // un servidor solo pinta archivos de los medios y de los que se han dado aquí
  };
  // Con `keep`: los archivos que hay, del usado hace más tiempo al más reciente, y los de los últimos fotogramas, que el motor puede
  // no haber leído aún.
  const alive = new Set();
  let recent = [];
  const use = (entry) => (alive.delete(entry), alive.add(entry), entry);
  const trim = () => {
    for (const e of alive) {
      if (written <= kept.bytes) break;
      if (now.has(e.content) || recent.some((all) => all.has(e))) continue;
      alive.delete(e);
      written -= e.bytes;
      rmSync(e.file, { force: true });
    }
  };
  const valid = (entry) => (!entry || !kept || alive.has(entry) ? entry : undefined);
  const backlog = () => {
    files = files.filter((f) => existsSync(f.path));
    return files.reduce((n, f) => n + f.bytes, 0);
  };

  const hold = (entry, ...names) => (names.forEach((n) => now.set(n, entry)), entry);

  const store = {
    /** Entrada ya hecha con esta clave en este fotograma o en el anterior; pasa a ser también de este. */
    find(key) {
      const name = `key:${key}`;
      const entry = key == null ? undefined : valid(now.get(name) ?? last.get(name));
      return entry && hold(entry, name, entry.content);
    },
    /** Empieza el fotograma `f`: de lo de antes solo vale lo del anterior, que es lo que el motor conserva. Con NaN, no vale nada. */
    begin(f) {
      if (kept) recent = [new Set(now.values()), ...recent].slice(0, 4);
      last = f === frame + 1 ? now : new Map();
      now = new Map();
      frame = f;
    },
    /** `spec`: { data, width, height, stride, premultiplied, p3, key }. `idle()` se llama mientras se espera al motor. */
    async put({ data, width, height, stride, premultiplied = false, p3 = false, key }, idle) {
      const byKey = key == null ? [] : [`key:${key}`];
      const found = store.find(key);
      if (found) return found;
      if (!(Number.isInteger(width) && Number.isInteger(height) && width > 0 && height > 0)) throw new RangeError(`a bitmap needs a whole number of pixels per side (got ${width}x${height})`);
      const bytes = bytesOf(data);
      const need = (stride ?? width * 4) * (height - 1) + width * 4;
      if (bytes.length < need) throw new RangeError(`a bitmap of ${width}x${height} needs ${need} bytes of RGBA (got ${bytes.length})`);
      // Dos sumas de 32 bits, una por mitad: solo se comparan con lo del fotograma anterior.
      const half = bytes.length >> 1;
      const content = [width, height, stride ?? 0, premultiplied, p3, crc32(bytes.subarray(0, half)), crc32(bytes.subarray(half))].join("|");
      const same = valid(now.get(content) ?? last.get(content));
      if (same) return hold(same, ...byKey, content);

      const raw = { width, height, ...(stride && stride !== width * 4 && { stride }), ...(premultiplied && { premultiplied: true }), ...(p3 && { p3: true }) };
      const entry = { content, id: `bmp${count++}`, raw, bytes: bytes.length };
      if (kept) {
        entry.file = join(place(), entry.id);
        await writeFile(entry.file, bytes);
        written += bytes.length;
        hold(use(entry), content);
        trim();
      } else if (!discard) {
        entry.file = join(place(), entry.id);
        // Los de este mismo fotograma no se leen hasta que esté entero: por ellos no se espera.
        for (let turn = 0; written + bytes.length > limit; turn++) {
          written = backlog();
          if (written + bytes.length <= limit || !files.some((f) => f.frame !== frame)) break;
          if ((await (idle?.(turn) ?? false)) === false) break; // nadie los va a leer aún: hay que pasarse
          await pause(2);
        }
        written += bytes.length;
        files.push({ path: entry.file, bytes: bytes.length, frame });
        await writeFile(entry.file, bytes);
      }
      return hold(entry, ...byKey, content);
    },
    /** Lo que va en `images`. */
    spec: ({ id, file = "", raw }) => ({ id, file, raw, ...(!kept && { temp: true }) }),
    /** Los del fotograma empezado. */
    used: () => [...new Set(now.values())],
    /** Con `keep`: si siguen ahí todos estos, que así cuentan como recién usados. */
    reuse(entries) {
      if (!entries.every((e) => alive.has(e))) return false;
      entries.forEach(use);
      recent = [new Set(entries), ...recent].slice(0, 4);
      return true;
    },
    dispose() {
      folder?.remove();
      folder = dir = null;
    },
    get dir() {
      return dir;
    },
  };
  return store;
}
