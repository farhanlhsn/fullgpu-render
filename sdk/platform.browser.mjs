// platform.mjs para un navegador. Los medios se quedan donde están: la "carpeta" es la URL desde la que se buscan, un "archivo" es una
// URL y no hay nada que descargar antes.
import * as info from "../browser/player/media-info.mjs";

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
  ffprobe() {
    throw new Error("ffprobe is not available in a browser: pass `probe` to compile()");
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
  animation, audioInfo, dataFile, decodeAudio, decodeBase64, download, fetchFile, fetchUrl, ffprobe, FontFiles, fromRoot, isData, isRemote, listFiles, mediaPath,
  onRejection, pictureInfo, readText, rootOf, tick, toFile, videoStill, vouch,
} = { ...here, ...globalThis[Symbol.for("fullgpu.platform")] };
