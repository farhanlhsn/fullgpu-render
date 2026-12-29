// Medios que no son un archivo de la carpeta del proyecto, o que hay que preparar: URL, data: URL, imágenes animadas y
// fotogramas sueltos de un vídeo. Se guardan en la caché del usuario, así que el siguiente render los tiene ya.
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, extname, join, relative, resolve } from "node:path";
import { Readable } from "node:stream";
import { promisify } from "node:util";
import { save } from "./save.mjs";

const run = promisify(execFile);
const DAYS = 14; // lo que no se usa en este tiempo se borra

let dir = null;
/** Carpeta de la caché de medios (FULLGPU_MEDIA_CACHE la cambia de sitio). Al abrirla se borra lo viejo. */
export function mediaCache() {
  if (dir) return dir;
  const { env, platform } = process;
  const base = platform === "win32" ? (env.LOCALAPPDATA ?? join(homedir(), "AppData/Local")) : (env.XDG_CACHE_HOME ?? join(homedir(), ".cache"));
  dir = env.FULLGPU_MEDIA_CACHE ?? join(base, "fullgpu-render", "media");
  mkdirSync(dir, { recursive: true });
  for (const name of readdirSync(dir)) {
    const file = join(dir, name);
    if (Date.now() - (statSync(file, { throwIfNoEntry: false })?.mtimeMs ?? Infinity) > DAYS * 864e5) rmSync(file, { recursive: true, force: true });
  }
  return dir;
}
const hash = (...parts) => createHash("sha256").update(parts.join("\0")).digest("hex").slice(0, 24);
const used = (file) => (utimesSync(file, new Date(), new Date()), file);

const given = new Set();
export const give = (path) => (given.add(path), path);
/** Lo que este proceso ha sacado de la caché (también la de fuentes): archivos, y las carpetas de las imágenes animadas. */
export const givenMedia = () => [...given];

let rules = null;
/**
 * Un servidor (job.mjs) no puede traer ni leer todo lo que le pidan. Sus reglas:
 *   download(url, cached, kind): el archivo de una URL; se le pregunta antes de mirar la caché, y `cached(límites)` es lo que se hace
 *     aquí. `kind`: "media", "font" o "css" (una hoja de estilos, de la que solo se usan las fuentes). null: no hace falta.
 *   vouch(url, otras): una hoja de estilos nombra las fuentes `otras`.
 *   file(ruta): lanza un error si ese archivo no se puede leer.
 *   fetch(...): el fetch() del código del proyecto.
 *   spec(): lo que otro hilo necesita para tener las mismas (media-rules.mjs).
 */
export function setRules(own) {
  rules = own;
  downloads.clear();
}
export const ruled = (url, kind, cached) => (rules ? rules.download(url, cached, kind) : cached());
export const vouch = (url, others) => rules?.vouch?.(url, others);
export const rulesSpec = () => rules?.spec?.() ?? null;
export const checkFile = (file) => (rules?.file(file), file);
export const fetchUrl = (...args) => (rules ? rules.fetch(...args) : fetch(...args));

const EXTENSIONS = {
  "image/png": ".png", "image/apng": ".png", "image/jpeg": ".jpg", "image/webp": ".webp", "image/gif": ".gif", "image/avif": ".avif", "image/svg+xml": ".svg", "image/bmp": ".bmp",
  "video/mp4": ".mp4", "video/webm": ".webm", "video/quicktime": ".mov", "audio/mpeg": ".mp3", "audio/wav": ".wav", "audio/x-wav": ".wav", "audio/mp4": ".m4a", "audio/aac": ".aac", "audio/ogg": ".ogg", "audio/flac": ".flac",
};
const extensionOf = (type) => EXTENSIONS[String(type ?? "").split(";")[0].trim().toLowerCase()];

/** Ruta de un archivo vista desde la carpeta de los medios, que es como la buscan la compilación y el motor. */
export const fromRoot = (root, file) => relative(resolve(root), file).replaceAll("\\", "/") || ".";
/** Y al revés. En Windows lo de otro disco solo tiene ruta absoluta. */
export const mediaPath = (root, src) => (/^[a-z]:[\\/]/i.test(src) ? src : join(root, src)); // sin "..": la carpeta puede no existir

export const isRemote = (src) => /^(https?|blob):/i.test(src);
/** Una data: URL con datos binarios; los SVG no hay que escribirlos, su texto va en el layout. */
export const isData = (src) => /^data:(?!image\/svg\+xml)/i.test(src);

/** Archivo con el contenido de una data: URL. */
export function dataFile(url) {
  const comma = url.indexOf(",");
  const [type, ...options] = url.slice(5, comma).split(";");
  const body = url.slice(comma + 1);
  const file = join(mediaCache(), hash(url) + (extensionOf(type) ?? ""));
  give(file);
  if (existsSync(file)) return used(file);
  const part = `${file}.${process.pid}.part`;
  writeFileSync(part, options.some((o) => /^base64$/i.test(o.trim())) ? Buffer.from(body, "base64") : Buffer.from(decodeURIComponent(body), "latin1"));
  renameSync(part, file);
  return file;
}

const downloads = new Map();
/**
 * Descarga una URL una vez por proceso y devuelve el archivo. Si ya está de otro render se pregunta al servidor si ha cambiado
 * y, sin red, vale la copia que hay.
 */
export function download(url) {
  const cached = async (limits) => give(await fetchFile(url, limits));
  if (!downloads.has(url)) downloads.set(url, (async () => ruled(url, "media", cached))());
  return downloads.get(url);
}

/** `limits`: { maxBytes, tooBig, signal }, los de save(). */
async function fetchFile(url, limits = {}) {
  const id = join(mediaCache(), hash(url));
  let old = null;
  try {
    old = JSON.parse(readFileSync(`${id}.json`, "utf8"));
    if (!existsSync(join(mediaCache(), old.file))) old = null;
  } catch {
    // no está en la caché
  }
  const kept = () => (used(`${id}.json`), used(join(mediaCache(), old.file)));
  let res;
  try {
    res = await fetch(url, { headers: { ...(old?.etag && { "if-none-match": old.etag }), ...(old?.modified && { "if-modified-since": old.modified }) }, signal: limits.signal });
  } catch (e) {
    limits.signal?.throwIfAborted();
    if (old) return kept();
    throw new Error(`could not download ${url}: ${e.cause?.message ?? e.message}`);
  }
  if (old && (res.status === 304 || res.status >= 500)) return kept();
  if (!res.ok || !res.body) throw new Error(`could not download ${url} (HTTP ${res.status})`);
  const file = id + (extensionOf(res.headers.get("content-type")) ?? (/^blob:/i.test(url) ? "" : extname(new URL(url).pathname)));
  const part = `${file}.${process.pid}.part`;
  await save(Readable.fromWeb(res.body), part, limits);
  renameSync(part, file);
  writeFileSync(`${id}.json`, JSON.stringify({ url, file: basename(file), etag: res.headers.get("etag"), modified: res.headers.get("last-modified") }));
  return file;
}

/** Datos que salen de un archivo: se guardan junto a su huella (ruta, tamaño y fecha). `make(carpeta)` deja ahí lo que haga falta. */
async function derived(file, what, make) {
  const s = statSync(file, { throwIfNoEntry: false });
  if (!s) throw new Error(`file not found: ${file}`);
  const out = give(join(mediaCache(), hash(file, s.size, s.mtimeMs, what)));
  const index = join(out, "index.json");
  if (existsSync(index)) return used(out), { dir: out, ...JSON.parse(readFileSync(index, "utf8")) };
  const part = `${out}.${process.pid}.part`;
  rmSync(part, { recursive: true, force: true });
  mkdirSync(part, { recursive: true });
  try {
    writeFileSync(join(part, "index.json"), JSON.stringify(await make(part)));
    rmSync(out, { recursive: true, force: true });
    renameSync(part, out);
  } catch (e) {
    rmSync(part, { recursive: true, force: true });
    throw e;
  }
  return { dir: out, ...JSON.parse(readFileSync(index, "utf8")) };
}

const probe = async (...args) => JSON.parse((await run("ffprobe", ["-v", "error", "-of", "json", ...args], { maxBuffer: 1 << 28 })).stdout);
const animations = new Map();

/**
 * Fotogramas de una imagen animada (GIF, APNG, WebP, AVIF), cada uno en su PNG con alfa:
 * { width, height, duration (s), frames: [{ file, at (s) }] }. Una imagen fija tiene uno.
 */
export function animation(file) {
  if (!animations.has(file)) animations.set(file, decodeAnimation(file));
  return animations.get(file);
}

async function decodeAnimation(file) {
  const { dir, ...info } = await derived(file, "animation", async (to) => {
    // Un APNG suele llamarse .png, y así ffmpeg solo ve su primera imagen.
    const input = readFileSync(file).subarray(0, 4096).includes("acTL") ? ["-f", "apng", "-i", file] : ["-i", file];
    const { streams } = await probe(...input, "-count_packets", "-show_entries", "stream=index,codec_type,width,height,pix_fmt,nb_read_packets");
    const images = streams.filter((s) => s.codec_type === "video").sort((a, b) => b.nb_read_packets - a.nb_read_packets || a.index - b.index);
    const [main] = images;
    if (!main) throw new Error(`${file} is not an image`);
    // En un AVIF el alfa es otra pista, en gris.
    const alpha = images.find((s) => s !== main && /^gray/.test(s.pix_fmt) && s.nb_read_packets === main.nb_read_packets);
    const pick = alpha ? ["-filter_complex", `[0:${main.index}][0:${alpha.index}]alphamerge,format=rgba[v]`, "-map", "[v]"] : ["-map", `0:${main.index}`];
    await run("ffmpeg", ["-v", "error", ...input, ...pick, "-fps_mode", "passthrough", "-pix_fmt", "rgba", "-compression_level", "1", join(to, "%05d.png")]);
    const { packets } = await probe(...input, "-select_streams", String(main.index), "-show_entries", "packet=pts_time,duration_time");
    const files = readdirSync(to).filter((f) => f.endsWith(".png")).sort();
    if (!files.length) throw new Error(`ffmpeg could not decode ${file}`);
    const times = packets.map((p) => [Number(p.pts_time) || 0, Number(p.duration_time) || 0]).sort((a, b) => a[0] - b[0]);
    const zero = times[0]?.[0] ?? 0;
    const frames = files.map((f, i) => ({ file: f, at: (times[i]?.[0] ?? zero) - zero }));
    const last = times[files.length - 1] ?? [zero, 0];
    return { width: main.width, height: main.height, duration: last[0] - zero + last[1], frames };
  });
  return { ...info, frames: info.frames.map((f) => ({ ...f, file: join(dir, f.file) })) };
}

/** Un fotograma de un vídeo, el que se ve en el segundo `at`, como PNG. */
export async function videoStill(file, at) {
  const out = await derived(file, `still ${at.toFixed(4)}`, async (to) => {
    const take = (seek) => run("ffmpeg", ["-v", "error", ...seek, "-i", file, "-frames:v", "1", "-vf", "scale=in_color_matrix=bt709:flags=accurate_rnd+full_chroma_int,format=rgb24", "-y", join(to, "still.png")]);
    await take(["-ss", String(Math.max(0, at))]);
    if (!existsSync(join(to, "still.png"))) await take(["-sseof", "-0.2"]); // más allá del final: se queda el último
    if (!existsSync(join(to, "still.png"))) throw new Error(`ffmpeg could not read ${file} at ${at} s`);
    return {};
  });
  return join(out.dir, "still.png");
}
