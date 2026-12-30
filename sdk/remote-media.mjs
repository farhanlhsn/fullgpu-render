// Medios de internet en un render por encargo (`fullgpu serve`). Una URL puede venir de las props de quien lo pide, y descargarla sin
// más le dejaría usar esta máquina para llegar a donde él no puede: otros programas de la máquina, la red local o el servicio de
// metadatos de una nube, que da credenciales.
import { lookup as resolveName } from "node:dns";
import { readFileSync, rmSync, openSync, readSync, closeSync } from "node:fs";
import http from "node:http";
import https from "node:https";
import { createHash } from "node:crypto";
import { BlockList, isIP } from "node:net";
import { networkInterfaces } from "node:os";
import { extname, join } from "node:path";
import { Readable } from "node:stream";
import { save } from "./save.mjs";

const list = (family, ranges) => {
  const b = new BlockList();
  for (const r of ranges) b.addSubnet(r.split("/")[0], Number(r.split("/")[1]), family);
  return b;
};
/** Lo que no es internet en IPv4, y 168.63.129.16, por donde Azure habla con sus máquinas. */
const PRIVATE4 = list("ipv4", ["0.0.0.0/8", "10.0.0.0/8", "100.64.0.0/10", "127.0.0.0/8", "169.254.0.0/16", "172.16.0.0/12", "192.0.0.0/24", "192.0.2.0/24", "192.88.99.0/24", "192.168.0.0/16", "198.18.0.0/15", "198.51.100.0/24", "203.0.113.0/24", "224.0.0.0/4", "240.0.0.0/4", "168.63.129.16/32"]);
/** En IPv6 al revés: solo 2000::/3 es internet, menos lo reservado y los túneles, que llevan una IPv4 dentro. */
const GLOBAL6 = list("ipv6", ["2000::/3"]);
const RESERVED6 = list("ipv6", ["2001::/23", "2001:db8::/32", "2002::/16", "3fff::/20"]);

/** Si una dirección es de internet y no de esta máquina. */
export function isPublicAddress(address, own = Object.values(networkInterfaces()).flat().map((i) => i.address)) {
  if (own.includes(address)) return false;
  if (isIP(address) === 4) return !PRIVATE4.check(address, "ipv4");
  return isIP(address) === 6 && GLOBAL6.check(address, "ipv6") && !RESERVED6.check(address, "ipv6");
}

export const refused = (url, why) => new Error(`remote media refused: ${url} ${why}`);

/**
 * Una petición, sin seguir redirecciones, que solo se conecta a direcciones que pasan `isAllowed`. Se comprueba la dirección con la que se
 * conecta de verdad: si se resolviera el nombre antes por separado, podría cambiar entre medias. Da la respuesta (http.IncomingMessage).
 */
async function request(url, { method = "GET", headers, body, signal, isAllowed = isPublicAddress, lookup = resolveName }) {
  if (!/^https?:$/.test(url.protocol)) throw refused(url.href, "is not http or https");
  const host = url.hostname.replace(/^\[|\]$/g, "");
  // Con una IP escrita no hay nada que resolver y Node no llama a `lookup`.
  if (isIP(host) && !isAllowed(host)) throw refused(url.href, "is not a public address");
  const guarded = (name, options, done) => lookup(name, { ...options, all: true }, (e, found) => {
    if (e) return done(e);
    if (!found.length || !found.every((a) => isAllowed(a.address))) return done(refused(url.href, "does not lead to a public address"));
    return options.all ? done(null, found) : done(null, found[0].address, found[0].family);
  });
  return new Promise((ok, fail) => {
    // Sin agente compartido: una conexión ya abierta no volvería a pasar por `lookup`.
    (url.protocol === "https:" ? https : http).request(url, { method, agent: false, lookup: guarded, signal, timeout: 30000, headers: { "user-agent": "fullgpu-render", accept: "*/*", ...headers } }, ok)
      .on("timeout", function () { this.destroy(new Error("no answer in 30 s")); })
      .on("error", (e) => fail(/^remote media refused/.test(e.message) ? e : new Error(`could not download ${url.href}: ${e.message}`)))
      .end(body);
  });
}

/** Adónde lleva una respuesta que es una redirección, o null. */
const redirection = (res, url) => ([301, 302, 303, 307, 308].includes(res.statusCode) && res.headers.location ? new URL(res.headers.location, url) : null);

/** GET de una URL que solo se conecta a direcciones de internet, también en cada redirección. `isAllowed` y `lookup` son para los tests. */
export async function fetchPublic(address, { signal, redirects = 5, isAllowed, lookup } = {}) {
  const url = new URL(address);
  const res = await request(url, { signal, isAllowed, lookup });
  const next = redirection(res, url);
  if (next) {
    res.resume();
    if (redirects <= 0) throw refused(address, "redirects too many times");
    return fetchPublic(next, { signal, redirects: redirects - 1, isAllowed, lookup });
  }
  if (res.statusCode !== 200) {
    res.resume();
    throw new Error(`could not download ${url.href} (HTTP ${res.statusCode})`);
  }
  return res;
}

/**
 * fetch() con permiso para cada salto: `permit(url, { method, from })` se llama con la dirección pedida y con la de cada redirección (`from`
 * es la anterior), y lanza un error o dice si puede llevar a cualquier dirección ("any") o solo a las de internet ("public").
 */
export async function guardedFetch(input, init, { permit, signal, isAllowed, lookup }) {
  const asked = new Request(input, init);
  let { method } = asked;
  let body = asked.body ? Buffer.from(await asked.arrayBuffer()) : null;
  const headers = { ...Object.fromEntries(asked.headers), "accept-encoding": "identity" };
  const stop = AbortSignal.any([asked.signal, signal].filter(Boolean));
  let [url, from] = [new URL(asked.url), null];
  for (let hops = 0; ; hops++) {
    const reach = permit(url, { method, from });
    const length = body ? { "content-length": String(body.length) } : null;
    const res = await request(url, { method, headers: { ...headers, ...length }, body, signal: stop, lookup, isAllowed: reach === "any" ? () => true : isAllowed });
    const next = asked.redirect === "manual" ? null : redirection(res, url);
    if (!next) {
      const empty = method === "HEAD" || [204, 205, 304].includes(res.statusCode);
      if (empty) res.resume();
      const answer = new Response(empty ? null : Readable.toWeb(res), { status: res.statusCode, statusText: res.statusMessage, headers: Object.entries(res.headersDistinct).flatMap(([k, all]) => all.map((v) => [k, v])) });
      return Object.defineProperties(answer, { url: { value: url.href }, redirected: { value: hops > 0 } });
    }
    res.resume();
    if (asked.redirect === "error" || hops >= 20) throw refused(asked.url, asked.redirect === "error" ? "redirects" : "redirects too many times");
    if (res.statusCode === 303 ? method !== "HEAD" : res.statusCode < 303 && method === "POST") {
      [method, body] = ["GET", null];
      for (const k of Object.keys(headers)) if (/^content-/.test(k)) delete headers[k];
    }
    // Las credenciales son para el sitio al que se le dieron.
    if (next.origin !== url.origin) for (const k of ["authorization", "cookie", "proxy-authorization"]) delete headers[k];
    [from, url] = [url, next];
  }
}

const TYPES = {
  "image/png": ".png", "image/jpeg": ".jpg", "image/webp": ".webp", "image/gif": ".gif", "image/avif": ".avif", "image/bmp": ".bmp", "image/svg+xml": ".svg",
  "video/mp4": ".mp4", "video/webm": ".webm", "video/quicktime": ".mov", "video/x-matroska": ".mkv",
  "audio/mpeg": ".mp3", "audio/wav": ".wav", "audio/x-wav": ".wav", "audio/mp4": ".m4a", "audio/aac": ".aac", "audio/ogg": ".ogg", "audio/flac": ".flac",
};
const EXTENSIONS = new Set([...Object.values(TYPES), ".jpeg", ".m4v", ".oga", ".opus", ".cube"]);

export const tooBig = (url, maxBytes) => refused(url, `is larger than ${Math.round(maxBytes / 1e6)} MB`);

const CUBE = /^(TITLE\b|(LUT_[13]D_(SIZE|INPUT_RANGE)|DOMAIN_(MIN|MAX))\s|[-+.\d][-+.\deE\s]*$|#|$)/;
/** Si un texto es un .cube, y no otra cosa con ese nombre: lo que ffmpeg abriría empieza por #EXTM3U o lleva etiquetas de XML. */
const isCube = (text) => !/^(\xef\xbb\xbf)?\s*#EXT|<\w*MPD/i.test(text) && text.replace(/^\xef\xbb\xbf/, "").split("\n").every((line) => CUBE.test(line.trim()));

/**
 * Lanza un error con un archivo descargado que haría leer otros: una lista de reproducción, que ffmpeg reconoce por su contenido se llame como se llame, o
 * un SVG con imágenes enlazadas. Las listas son texto y ningún formato de imagen, vídeo o sonido empieza por 32 letras. Un LUT también es
 * texto: de él solo vale lo que puede haber en un .cube.
 */
export function checkContent(file, url) {
  const head = Buffer.alloc(32);
  const fd = openSync(file, "r");
  const start = head.subarray(0, readSync(fd, head));
  closeSync(fd);
  if (file.endsWith(".cube")) {
    if (!isCube(readFileSync(file, "latin1"))) throw refused(url, "is not a .cube LUT");
    return;
  }
  const letters = start.subarray(start[0] === 0xef ? 3 : 0); // sin la marca de UTF-8
  const text = letters.every((b) => b === 9 || b === 10 || b === 13 || (b >= 32 && b < 127));
  if (!file.endsWith(".svg") && (text || /#EXTM3U|ffconcat/i.test(start.toString("latin1")))) throw refused(url, "is not an image, a video or a sound");
  if (!file.endsWith(".svg")) return;
  const svg = readFileSync(file, "utf8");
  if (/<!ENTITY|@import/i.test(svg) || [...svg.matchAll(/\bhref\s*=\s*(["'])(.*?)\1/gs)].some(([, , href]) => !/^\s*(#|data:)/i.test(href))) throw refused(url, "is an SVG that links to other files");
}

/** Descarga `url` en la carpeta `dir` y da la ruta del archivo. `maxBytes`: lo más que puede ocupar. `get`: quien la pide (fetchPublic); `check`: quien la mira. */
export async function downloadMedia(url, dir, { maxBytes = 1e9, signal, get = fetchPublic, check = checkContent } = {}) {
  const res = await get(url, { signal });
  const type = TYPES[String(res.headers["content-type"] ?? "").split(";")[0].trim().toLowerCase()];
  const named = extname(new URL(url).pathname).toLowerCase();
  const file = join(dir, createHash("sha256").update(url).digest("hex").slice(0, 24) + (type ?? (EXTENSIONS.has(named) ? named : "")));
  await save(res, file, { maxBytes, signal, tooBig: () => tooBig(url, maxBytes) });
  try {
    check(file, url);
  } catch (e) {
    rmSync(file, { force: true });
    throw e;
  }
  return file;
}

/** Si una URL está escrita tal cual, entre comillas o en un url() de CSS, en el código de un proyecto. Con `https:` o sin él. */
export const isWritten = (url, code) => [url, url.replace(/^https:(?=\/\/)/, "")].some((u) => ['""', "''", "``", "()"].some(([a, b]) => code.includes(a + u + b)));

/** Si en el código de un proyecto sale un sitio ("https://api.example.com"), con lo que sea detrás de la barra. */
export const namesSite = (origin, code) => code.split(origin).slice(1).some((rest) => !/^[\w.:@-]/.test(rest));
