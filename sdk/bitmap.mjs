// Mapas de bits que calcula JS en cada fotograma (Three.js, Skia, un <canvas>...): van al motor por archivos de píxeles
// en una carpeta temporal en memoria, y por el layout solo pasan su ruta y su tamaño. El motor borra cada archivo al
// leerlo, y así se sabe cuánto falta por leer: con `limit` bytes pendientes, quien escribe espera.
import { crc32 } from "node:zlib";
import { accessSync, constants, existsSync, mkdirSync, readdirSync, rmSync, statfsSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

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
/** Si el proceso acaba (también con Ctrl+C) no quedan archivos. */
function hook() {
  if (hooked) return;
  hooked = true;
  const clean = () => open.forEach((s) => s.dispose());
  process.on("exit", clean);
  for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) {
    process.once(signal, () => {
      if (process.listenerCount(signal)) return; // quien lo escucha (la CLI) acaba a su manera, y al salir se limpia
      clean();
      process.kill(process.pid, signal); // ya sin este oyente: acaba como habría acabado
    });
  }
}

let stores = 0;

/** Píxeles en cualquiera de sus formas -> Uint8Array sin copiar. */
function bytesOf(data) {
  if (data instanceof ArrayBuffer) return new Uint8Array(data);
  if (ArrayBuffer.isView(data)) return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
  throw new TypeError("bitmap() needs its pixels in data: RGBA bytes (a Uint8Array, Uint8ClampedArray, Buffer or ArrayBuffer), or a function that returns them");
}

/**
 * Almacén de los mapas de bits de un render. `put` devuelve la entrada `images` del layout (nueva o la del fotograma
 * anterior si el contenido es el mismo); `discard: true` no escribe nada (para revisar sin pintar).
 */
export function bitmapStore({ limit = LIMIT, discard = false, dir: base } = {}) {
  let dir = null;
  let count = 0;
  let written = 0;
  let files = []; // { path, bytes, frame } sin leer
  let last = new Map(); // contenido o clave -> entrada, de los dos últimos fotogramas
  let frame = -1;
  let now = new Map();

  const folder = () => {
    if (dir) return dir;
    const at = base ?? baseDir(limit);
    if (!base) sweep(at);
    dir = join(at, `${PREFIX}${process.pid}-${stores++}`);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    open.add(store);
    hook();
    return dir;
  };
  const backlog = () => {
    files = files.filter((f) => existsSync(f.path));
    return files.reduce((n, f) => n + f.bytes, 0);
  };

  const store = {
    /** Entrada ya hecha con esta clave en este fotograma o en el anterior. */
    find: (key) => (key == null ? undefined : (now.get(`key:${key}`) ?? last.get(`key:${key}`))),
    /** Empieza el fotograma `f`: de lo de antes solo vale lo del anterior, que es lo que el motor conserva. */
    begin(f) {
      last = f === frame + 1 ? now : new Map();
      now = new Map();
      frame = f;
    },
    /** `spec`: { data, width, height, stride, premultiplied, p3, key }. `idle()` se llama mientras se espera al motor. */
    async put({ data, width, height, stride, premultiplied = false, p3 = false, key }, idle) {
      const keep = (entry, ...names) => (names.forEach((n) => now.set(n, entry)), entry);
      const byKey = key == null ? [] : [`key:${key}`];
      const found = store.find(key);
      if (found) return keep(found, ...byKey, found.content);
      if (!(Number.isInteger(width) && Number.isInteger(height) && width > 0 && height > 0)) throw new RangeError(`a bitmap needs a whole number of pixels per side (got ${width}x${height})`);
      const bytes = bytesOf(data);
      const need = (stride ?? width * 4) * (height - 1) + width * 4;
      if (bytes.length < need) throw new RangeError(`a bitmap of ${width}x${height} needs ${need} bytes of RGBA (got ${bytes.length})`);
      // Dos sumas de 32 bits, una por mitad: solo se comparan con lo del fotograma anterior.
      const half = bytes.length >> 1;
      const content = [width, height, stride ?? 0, premultiplied, p3, crc32(bytes.subarray(0, half)), crc32(bytes.subarray(half))].join("|");
      const same = now.get(content) ?? last.get(content);
      if (same) return keep(same, ...byKey, content);

      const raw = { width, height, ...(stride && stride !== width * 4 && { stride }), ...(premultiplied && { premultiplied: true }), ...(p3 && { p3: true }) };
      const entry = { content, id: `bmp${count++}`, raw };
      if (!discard) {
        entry.file = join(folder(), entry.id);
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
      return keep(entry, ...byKey, content);
    },
    /** Lo que va en `images`. */
    spec: ({ id, file = "", raw }) => ({ id, file, raw, temp: true }),
    dispose() {
      if (dir) rmSync(dir, { recursive: true, force: true });
      dir = null;
      open.delete(store);
    },
    get dir() {
      return dir;
    },
  };
  return store;
}
