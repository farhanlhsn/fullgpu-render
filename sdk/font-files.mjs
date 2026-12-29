// Los archivos de las fuentes de un proyecto en Node: dónde está cada una en el disco, y las de la web, descargadas una vez a la caché del
// usuario. En un navegador lo hace platform.browser.mjs, que solo da sus direcciones. Las elige FontBook (fonts.mjs).
import { createHash } from "node:crypto";
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, readSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { checkFile, give, ruled } from "./media-cache.mjs";

const AGENT = "fullgpu-render";

/** Carpeta de las fuentes descargadas; no depende de la versión, como sí la del motor. */
export function fontCache({ platform = process.platform, env = process.env, home = homedir() } = {}) {
  return join(platform === "win32" ? (env.LOCALAPPDATA ?? join(home, "AppData/Local")) : (env.XDG_CACHE_HOME ?? join(home, ".cache")), "fullgpu-render", "fonts");
}

const bytesOf = (src) => (ArrayBuffer.isView(src) ? new Uint8Array(src.buffer, src.byteOffset, src.byteLength) : new Uint8Array(src));
const MAGIC = new Set(["wOF2", "wOFF", "OTTO", "true", "ttcf", "\0\x01\0\0"]);
const isFont = (bytes) => MAGIC.has(Buffer.from(bytes.subarray(0, 4)).toString("latin1"));
function startsLikeFont(path) {
  const head = Buffer.alloc(4);
  const fd = openSync(path, "r");
  try {
    readSync(fd, head, 0, 4, 0);
  } finally {
    closeSync(fd);
  }
  return isFont(head);
}

const isWeb = (src) => /^(https?:)?\/\//i.test(src);

export class FontFiles {
  constructor({ mediaRoot = ".", cache = fontCache(), timeout, signal }) {
    Object.assign(this, { mediaRoot: resolve(mediaRoot), cache, timeout, signal });
  }

  /** Dónde está una cara: { file } o { local: nombre }; null si no se puede usar. `installed(nombre)` pregunta al motor; `warn(aviso)`. */
  async source({ family, src: sources }, { installed, warn }) {
    let missing = null;
    for (const src of sources) {
      if (src.local) {
        // Solo el motor sabe si está; sin él se sigue con la siguiente.
        if (await installed(src.local)) return src;
        continue;
      }
      try {
        const file = await this.#file(src);
        if (file == null) continue;
        const path = this.path(file);
        if (!existsSync(path)) missing ??= file;
        else if (startsLikeFont(path)) return { file };
        else warn(`the font "${family}" is not used: ${file} is not a font file (woff2, woff, ttf or otf)`);
      } catch (e) {
        const web = typeof src === "string" && isWeb(src);
        warn(web ? `the font "${family}" could not be downloaded from ${src.slice(0, 200)}: ${e.message}. Its texts are drawn with another font; it is only needed once, and then kept in ${this.cache}` : `the font "${family}" is not used: ${e.message}`);
      }
    }
    return missing && { file: missing }; // que falte un archivo es un error, como con una imagen: lo dicen check y el motor
  }

  path = (file) => resolve(this.mediaRoot, file);
  has = ({ local, file }) => !!local || existsSync(this.path(file));

  /** El texto de una hoja de estilos de la web, de la caché si ya se ha pedido. */
  async sheet(url) {
    const file = await this.#download(url, "css");
    return file == null ? "" : readFileSync(file, "utf8");
  }

  /** Lo que identifica a unas caras (las de FontBook.faces()). `stamp(archivo)` cambia cuando cambia el archivo. */
  key(faces, stamp) {
    const hash = (v) => createHash("sha256").update(v).digest("base64url");
    const source = (s) => (s.local ? s : typeof s !== "string" ? hash(bytesOf(s)) : isWeb(s) || /^data:/i.test(s) ? s : [s, stamp(this.local(s))]);
    return hash(JSON.stringify(faces.map(({ src, ...f }) => [f, src.map(source)])));
  }

  /** Dónde está una fuente: una ruta absoluta, o una desde la carpeta de los medios. null: no hace falta. */
  async #file(src) {
    if (typeof src !== "string") return this.#keep(bytesOf(src));
    if (/^data:/i.test(src)) return this.#keep(new Uint8Array(await (await fetch(src)).arrayBuffer()));
    if (isWeb(src)) return this.#download(src.replace(/^\/\//, "https://"), "font");
    const file = this.local(src);
    checkFile(this.path(file));
    return file;
  }

  local(src) {
    if (/^file:/i.test(src)) return fileURLToPath(src);
    const path = src.replace(/[?#].*$/, "");
    if (isAbsolute(path) && existsSync(path)) return path;
    const local = path.replace(/^\/+/, "");
    return existsSync(join(this.mediaRoot, local)) || !local.includes("%") ? local : decodeURIComponent(local);
  }

  #keep(bytes, name = createHash("sha256").update(bytes).digest("hex").slice(0, 32), ext = ".font") {
    const path = give(join(this.cache, name + ext));
    if (existsSync(path)) return path;
    mkdirSync(this.cache, { recursive: true });
    // Con otro nombre hasta que está entero: puede haber varios procesos a la vez.
    const partial = `${path}.${process.pid}`;
    writeFileSync(partial, bytes);
    renameSync(partial, path);
    return path;
  }

  /** `kind`: "font" o "css". null si las reglas del proceso (setRules en media-cache.mjs) dicen que no hace falta. */
  async #download(url, kind) {
    const valid = (bytes) => {
      if (kind === "font" && !isFont(bytes)) throw new Error("what came back is not a font");
      return bytes;
    };
    let own = false;
    const file = await ruled(url, kind, async () => {
      own = true;
      const name = createHash("sha256").update(url).digest("hex").slice(0, 32);
      const ext = `.${kind}`;
      const path = join(this.cache, name + ext);
      return existsSync(path) ? give(path) : this.#keep(valid(await this.#fetch(url)), name, ext);
    });
    if (file != null && !own) valid(readFileSync(file));
    return file;
  }

  async #fetch(url) {
    try {
      const res = await fetch(url, { headers: { "user-agent": AGENT }, signal: AbortSignal.any([AbortSignal.timeout(this.timeout), ...(this.signal ? [this.signal] : [])]) });
      if (!res.ok) throw new Error(`the server answered ${res.status}`);
      return new Uint8Array(await res.arrayBuffer());
    } catch (e) {
      throw e.name === "TimeoutError" ? new Error(`no answer in ${this.timeout / 1000} s`) : new Error(e.cause?.message || e.cause?.code || e.message);
    }
  }
}
