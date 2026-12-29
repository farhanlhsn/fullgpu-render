// De dónde salen los medios de un proyecto: un archivo de su carpeta, una URL, una data: URL o un import. Lo que hay que
// descargar o decodificar hace esperar al fotograma (`read` lanza la promesa) y luego ya está para todos.
import { fileURLToPath } from "node:url";
import { dataFile, download, isData, isRemote } from "../media-cache.mjs";
import { fromRoot, mediaRoot, track } from "./env.mjs";
import { read } from "./runtime.mjs";

const jobs = new Map();
/** Resultado de un trabajo asíncrono que se hace una vez por `key`; mientras no está, el componente espera. */
export function once(key, make) {
  if (!jobs.has(key)) jobs.set(key, track(make()));
  return read(jobs.get(key));
}

/** `src` de un componente -> ruta desde la carpeta de los medios. */
export function localMedia(src) {
  const s = String(src);
  if (isRemote(s)) return fromRoot(once(`url ${s}`, () => download(s)));
  if (isData(s)) return fromRoot(dataFile(s));
  if (/^data:/i.test(s)) return s;
  if (/^file:/i.test(s)) return fromRoot(fileURLToPath(s));
  return (s.startsWith(`${mediaRoot()}/`) ? s.slice(mediaRoot().length) : s).replace(/^\/+/, "");
}

/** ¿Hay que traer o buscar este `src` antes de pintarlo? */
export const isForeign = (src) => isRemote(src) || isData(src) || /^file:/i.test(src);

/** Lo mismo fuera de un componente: devuelve una promesa. */
export async function resolveMedia(src) {
  const s = String(src);
  return isRemote(s) ? fromRoot(await track(download(s))) : localMedia(s);
}

