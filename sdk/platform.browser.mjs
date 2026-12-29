// platform.mjs para un navegador. Los medios se quedan donde están: la "carpeta" es la URL desde la que se buscan, un "archivo" es una
// URL y no hay nada que descargar antes.
import * as info from "../browser/player/media-info.mjs";
import { findPicture } from "../browser/player/pictures.mjs";
import { sizeOfSvg, svgOfData } from "./natural-size.mjs";

const isUrl = (src) => /^([a-z][\w+.-]*:|\/\/)/i.test(src);
const encoded = (path) => encodeURI(path).replace(/[?#]/g, encodeURIComponent);

/** Las fuentes de un FontBook, vistas desde una página: el `src` de un @font-face, que ya sabe cuál de sus alternativas vale. */
class PageFonts {
  constructor({ mediaRoot }) {
    this.mediaRoot = mediaRoot;
  }
  source({ src }) {
    return { src: src.map((s) => (s.local ? `local(${JSON.stringify(s.local)})` : `url(${JSON.stringify(this.#url(s))})`)).join(", ") };
  }
  has = () => true;
  async sheet(url) {
    const res = await fetch(url);
    if (!res.ok) throw new Error(`the server answered ${res.status}`);
    return res.text();
  }
  #url(src) {
    if (typeof src !== "string") return URL.createObjectURL(new Blob([src]));
    if (isUrl(src)) return new URL(src, location.href).href;
    const root = here.rootOf(this.mediaRoot ?? document.baseURI);
    const path = src.replace(/[?#].*$/, "");
    try {
      return here.toFile(root, decodeURIComponent(path));
    } catch {
      return here.toFile(root, path); // un % que no es de una URL
    }
  }
}

const here = {
  FontFiles: PageFonts,
  vouch() {},
  ...info,
  // Los mapas de bits van directos a la GPU: el almacén es del reproductor (browser/player/bitmaps.mjs), que lo pasa a compile().
  bitmapStore: () => null,
  // También lo que pinta un fotograma y da sus píxeles.
  snapshot: null,
  blurSlideApart: null, // con WebGL no hace falta
  /**
   * El sizeReader de media-size.mjs, que aquí no puede leer sin esperar: `load(src)` lo hace antes. `probe(src)`: { w, h } de un vídeo.
   */
  sizeReader(mediaRoot, probe = async () => null) {
    const [known, jobs] = [new Map(), new Map()];
    const root = here.rootOf(mediaRoot ?? document.baseURI);
    const read = async (src) => {
      const inline = svgOfData(src, here.decodeBase64);
      if (inline != null) return sizeOfSvg(inline);
      const drawn = await findPicture(src)?.();
      if (drawn) {
        const [w, h] = [drawn.displayWidth ?? drawn.width, drawn.displayHeight ?? drawn.height];
        drawn.close();
        return { w, h, ratio: w / h };
      }
      const url = here.toFile(root, src);
      if (/\.svg([?#]|$)/i.test(src)) return sizeOfSvg(await (await fetch(url)).text());
      if (/\.(mp4|m4v|mov|mkv|webm|ogv)([?#]|$)/i.test(src)) {
        const size = await probe(src);
        return size && { ...size, ratio: size.w / size.h };
      }
      const img = Object.assign(new Image(), { crossOrigin: "anonymous", src: url });
      await img.decode();
      return { w: img.naturalWidth, h: img.naturalHeight, ratio: img.naturalWidth / img.naturalHeight };
    };
    const load = (src) => {
      if (!jobs.has(src)) jobs.set(src, read(src).catch(() => null).then((size) => void known.set(src, size)));
      return jobs.get(src);
    };
    return Object.assign((src) => known.get(src) ?? null, { load, has: (src) => known.has(src) });
  },
  probeFile() {
    throw new Error("a browser cannot read what is in a video file without waiting: pass `probe` to compile()");
  },
  async probeLater() {
    return here.probeFile();
  },
  /** La página se queda parada hasta que llegan, así que solo para quien no puede esperar. */
  readNow(url) {
    const req = new XMLHttpRequest();
    req.open("GET", url, false);
    req.overrideMimeType("text/plain; charset=x-user-defined");
    req.send();
    if (req.status && !(req.status >= 200 && req.status < 300)) throw new Error(`HTTP ${req.status}`);
    return Uint8Array.from(req.responseText, (c) => c.charCodeAt(0) & 255);
  },
  decodeBase64: (data) => new TextDecoder().decode(Uint8Array.from(atob(data), (c) => c.charCodeAt(0))),

  // Lo que en Node hay que traer antes de leerlo, aquí se lee tal cual.
  isRemote: () => false,
  isData: () => false,
  download: async (url) => url,
  dataFile: (url) => url,

  rootOf: (base) => new URL(".", base).href.replace(/\/$/, ""),
  toFile: (root, src) => (isUrl(src) ? String(src) : `${root}/${encoded(String(src).replace(/^\/+/, ""))}`),
  fromRoot: (root, file) => (file.startsWith(`${root}/`) ? decodeURIComponent(file.slice(root.length + 1)) : file),
  mediaPath: (root, src) => (isUrl(src) ? src : `${root}/${src}`),
  fetchFile: (url, _name, init) => fetch(url, init),
  fetchUrl: (...args) => fetch(...args),
  listFiles(_root, warn) {
    warn("getStaticFiles() is empty in a browser: a page cannot list the files of a server");
    return [];
  },

  /** Lo mismo que setImmediate en Node; setTimeout espera varios milisegundos. */
  tick: () => new Promise((done) => {
    const { port1, port2 } = new MessageChannel();
    port1.onmessage = () => (port1.close(), done());
    port2.postMessage(null);
  }),
  // Las promesas rechazadas de una página pueden ser de cualquiera, y ya salen en su consola.
  onRejection() {},
};

// El player.js de un paquete también se renderiza en un servidor: api.mjs deja aquí antes las funciones de platform.mjs.
export const {
  animation, audioInfo, bitmapStore, dataFile, decodeAudio, decodeBase64, download, fetchFile, fetchUrl, FontFiles, fromRoot, isData, isRemote, listFiles, mediaPath,
  onRejection, pictureInfo, probeFile, probeLater, readNow, readText, rootOf, sizeReader, snapshot, blurSlideApart, tick, toFile, videoStill, vouch,
} = { ...here, ...globalThis[Symbol.for("fullgpu.platform")] };
