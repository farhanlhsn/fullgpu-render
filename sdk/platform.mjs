// Lo que el SDK pide a la máquina en la que corre. Este archivo es el de Node; en un navegador, los empaquetadores toman
// platform.browser.mjs (ver "imports" en package.json), así que compose.mjs y sdk/react/ no importan nada de node:. Los dos
// exportan lo mismo.
import { readdirSync, readFileSync, statSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { checkFile } from "./media-cache.mjs";

export { bitmapStore } from "./bitmap.mjs";
export { FontFiles } from "./font-files.mjs";
export { animation, dataFile, download, fetchUrl, fromRoot, isData, isRemote, mediaPath, vouch } from "./media-cache.mjs";
export { audioInfo, decodeAudio, pictureInfo, readText } from "./media-info.mjs";
export { sizeReader } from "./media-size.mjs";
export { probeFile, probeLater } from "./probe.mjs";
export { videoStill } from "./react/frames.mjs";

/** Pinta un layout de un fotograma y da sus píxeles (react/snapshot.mjs); se carga si algo lo usa. `store()`: el `bitmaps` de ese layout. */
export const snapshot = {
  store: async () => (await import("./react/snapshot.mjs")).store(),
  take: async (...args) => (await import("./react/snapshot.mjs")).take(...args),
};

/** Un fotograma de blurSlide(), en otro hilo. */
export const blurSlideApart = async (...args) => (await import("./react/blur-slide-threads.mjs")).blurSlideApart(...args);

/** Los bytes de un archivo, sin promesas. */
export const readNow = (file) => readFileSync(file);

/** Texto UTF-8 guardado en base64. */
export const decodeBase64 = (data) => Buffer.from(data, "base64").toString("utf8");

/** Deja pasar todo lo que ya está resuelto: promesas encadenadas, varios setState seguidos. */
export const tick = () => new Promise((r) => setImmediate(r));

/** `fn(error)` con cada promesa rechazada que nadie captura. */
export const onRejection = (fn) => void process.on("unhandledRejection", fn);

/** Carpeta de los medios, como se guarda para buscar en ella. */
export const rootOf = (dir) => resolve(dir);

/** Archivo de un `src`: una ruta desde la carpeta de los medios (o ya completa, dentro de ella) o una URL file:. */
export function toFile(root, src) {
  const s = String(src);
  if (/^file:/i.test(s)) return checkFile(fileURLToPath(s));
  return checkFile(isAbsolute(s) && s.startsWith(root) ? s : resolve(root, s.replace(/^\/+/, "")));
}

/** Lo que hay en la carpeta de los medios: [{ name, size, mtimeMs }]. */
export function listFiles(root) {
  const walk = (dir) =>
    readdirSync(join(root, dir), { withFileTypes: true }).flatMap((e) => {
      const name = dir ? `${dir}/${e.name}` : e.name;
      if (e.name.startsWith(".")) return [];
      if (e.isDirectory()) return walk(name);
      const { size, mtimeMs } = statSync(join(root, name));
      return [{ name, size, mtimeMs }];
    });
  try {
    return walk("");
  } catch {
    return []; // no hay carpeta de medios
  }
}

const TYPES = { html: "text/html", htm: "text/html", css: "text/css", js: "text/javascript", mjs: "text/javascript", wasm: "application/wasm", json: "application/json", txt: "text/plain", srt: "text/plain", vtt: "text/vtt", svg: "image/svg+xml", png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", webp: "image/webp", gif: "image/gif", avif: "image/avif", woff: "font/woff", woff2: "font/woff2", ttf: "font/ttf", otf: "font/otf", mp3: "audio/mpeg", wav: "audio/wav", mp4: "video/mp4", webm: "video/webm" };

/** fetch() de un archivo del disco, con su `Range` si lo pide (así leen mediabunny y @remotion/media-parser). `name`: cómo lo llama quien lo pide. */
export async function fetchFile(file, name, init) {
  let data;
  try {
    data = await readFile(file);
  } catch {
    return new Response(`not found: ${name}`, { status: 404, statusText: "Not Found" });
  }
  const type = TYPES[file.split(".").pop().toLowerCase()] ?? "application/octet-stream";
  // Con el juego de caracteres, como el servidor de Remotion: sin él, una página que no lo dice se lee como windows-1252.
  const common = { "content-type": /^text\/|json$/.test(type) ? `${type}; charset=utf-8` : type, "accept-ranges": "bytes" };
  const [, from, to] = /^bytes=(\d+)-(\d*)$/.exec(new Headers(init?.headers).get("range") ?? "") ?? [];
  if (from == null) return new Response(data, { headers: { ...common, "content-length": String(data.length) } });
  const [a, b] = [Number(from), Math.min(to ? Number(to) : Infinity, data.length - 1)];
  if (a >= data.length) return new Response(null, { status: 416, headers: { "content-range": `bytes */${data.length}` } });
  return new Response(data.subarray(a, b + 1), { status: 206, headers: { ...common, "content-length": String(b - a + 1), "content-range": `bytes ${a}-${b}/${data.length}` } });
}
