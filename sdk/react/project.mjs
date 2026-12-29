// Proyectos React/Remotion: empaqueta el punto de entrada (TSX, JSX, TS o JS) con esbuild, con `react`, `remotion` y los
// paquetes de Remotion que hacen falta apuntando a los módulos propios, y convierte cada composición en una composición del
// SDK cuyo render calcula el layout de cada fotograma.
import { build } from "esbuild";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { composition } from "../compose.mjs";
import { FontBook } from "../fonts.mjs";
import { canvases, prepareCanvases } from "./canvases.mjs";
import { isForeign, resolveMedia } from "./assets.mjs";
import { bundledCss, cssBundle } from "./css-bundle.mjs";
import { rejection, resetEnv, setOutputScale, setWarn, warn as note, watchRejections } from "./env.mjs";
import { FONT_PACKAGES, fontBundle } from "./font-bundle.mjs";
import { declaredFonts, resetFonts } from "./fonts.mjs";
import { playTimelines } from "./gsap.mjs";
import { urlOf } from "./paint.mjs";
import { createElement, getCompositions, Root, rootRegistered, setRoot } from "./runtime.mjs";
import { layoutFrame } from "./layout.mjs";
import { setProjectDir } from "./optional.mjs";
import "./stubs.mjs";
import { frameStyles } from "./styles.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));

// Con módulo propio.
const SHIMS = {
  "fullgpu:env": "env.mjs",
  react: "react.mjs",
  "react/jsx-runtime": "jsx-runtime.mjs",
  "react/jsx-dev-runtime": "jsx-runtime.mjs",
  remotion: "remotion.mjs",
  "react-dom": "react-dom.mjs",
  "react-dom/client": "react-dom.mjs",
  "react-dom/server": "react-dom.mjs",
  "@remotion/media": "media.mjs",
  "@remotion/gif": "gif.mjs",
  "@remotion/layout-utils": "layout-utils.mjs",
  "@remotion/motion-blur": "motion-blur.mjs",
  "@remotion/preload": "preload.mjs",
  "@remotion/transitions": "transitions.mjs",
  "@remotion/light-leaks": "stubs.mjs",
  "@remotion/starburst": "stubs.mjs",
};
// Valen los del proyecto: solo calculan, o pintan con <div> y <svg>.
const BUNDLED = new Set(["animated-emoji", "animation-utils", "captions", "effects", "elevenlabs", "media-parser", "noise", "openai-whisper", "paths", "rounded-text-box", "sfx", "shapes", "zod-types"].map((n) => `@remotion/${n}`));
// Son para el servidor o la terminal: una composición no los puede usar.
const SERVER = /^@remotion\/(renderer|bundler|cli|lambda|lambda-client|cloudrun|serverless|serverless-client|studio-server|install-whisper-cpp|compositor-.*)(\/|$)/;

// Módulos hechos de uno propio y de un paquete del proyecto (`needs`): `make` da el código, con lo que hay que importar para
// llegar a cada uno; `real` es null si el paquete no está instalado.
const HYBRIDS = {
  // Lo que calcula es el suyo; lo que lee archivos con el navegador, no.
  "@remotion/media-utils": {
    own: "media-utils.mjs",
    needs: "@remotion/media-utils",
    make: (own, real) => `export * from ${real}; export { getAudioData, useAudioData, useWindowedAudioData, getAudioDurationInSeconds, getAudioDuration, getVideoMetadata, getImageDimensions } from ${own};`,
  },
  // Solo acepta URL completas, si no se le da con qué leer: lo de staticFile() se lee con el lector que trae para el disco.
  "@remotion/media-parser": {
    own: "media-parser.mjs",
    needs: "@remotion/media-parser",
    make: (own, real) => `import * as real from ${real}; import { universalReader } from "@remotion/media-parser/universal"; import { fromDisk } from ${own}; export * from ${real};
      export const [parseMedia, downloadAndParseMedia] = [real.parseMedia, real.downloadAndParseMedia].map((f) => fromDisk(f, universalReader));`,
  },
  // Los trazos los hace el roughjs que instala el paquete.
  "@remotion/rough-notation": {
    own: "rough-notation.mjs",
    needs: "@remotion/rough-notation",
    make: (own) => `import rough from "roughjs"; import { annotations } from ${own}; export const { Highlight, Underline, StrikeThrough, CrossedOff, Box, Bracket, Circle } = annotations(rough.generator());`,
  },
  // Anima los nodos del fotograma con el gsap del proyecto.
  "@remotion/gsap": { own: "gsap.mjs", needs: "gsap", make: (own, real) => `${real ? `import { gsap } from ${real};` : "const gsap = null;"} import { hook } from ${own}; export const useGsapTimeline = hook(gsap);` },
  // El dibujo lo calcula lottie-web, que tiene que estar instalado.
  "@remotion/lottie": { own: "lottie.mjs", needs: "lottie-web", make: (own, real) => `${real ? `import * as player from ${real};` : "const player = null;"} import { usePlayer } from ${own}; usePlayer(player); export { Lottie, getLottieMetadata } from ${own};` },
};

const ASSETS = /\.(png|jpe?g|gif|webp|avif|bmp|apng|svg|mp4|webm|mov|mkv|mp3|wav|m4a|aac|ogg|opus|flac|woff2?|ttf|otf)$/i;

// Los sustitutos quedan fuera del bundle (como URL file://) para que el proyecto y la CLI compartan la misma instancia
// del runtime: registerRoot() dentro del bundle es el que lee getCompositions() aquí.
const shims = {
  name: "fullgpu-react",
  setup(b) {
    b.onResolve({ filter: /^(fullgpu:|react$|react\/|react-dom|remotion$|@remotion\/)/ }, async (a) => {
      const own = SHIMS[a.path] ?? SHIMS[a.path.match(/^@remotion\/transitions(?=\/)/)?.[0]];
      if (own) return { path: pathToFileURL(join(HERE, own)).href, external: true };
      if (HYBRIDS[a.path] && a.pluginData !== "real") return { path: a.path, namespace: "fullgpu", pluginData: { importer: a.importer, resolveDir: a.resolveDir } };
      const [name] = a.path.match(/^@[^/]+\/[^/]+/) ?? [];
      if (name === "@remotion/effects" && a.pluginData !== "real") {
        const found = await b.resolve(a.path, { importer: a.importer, resolveDir: a.resolveDir, kind: a.kind, pluginData: "real" });
        return found.errors.length ? { path: name, namespace: "fullgpu-effects" } : found;
      }
      if (!name || BUNDLED.has(name) || FONT_PACKAGES.test(a.path) || a.pluginData === "real") return null;
      if (SERVER.test(a.path)) return { errors: [{ text: `${name} is not supported by fullgpu-render: it runs on a server or in the terminal, not in a composition` }] };
      if (!a.importer.includes("node_modules")) note(`${name} is not supported by fullgpu-render: it is used as it is, so it may fail or draw something else`);
      return null;
    });
    // Sin el paquete instalado, los efectos que nombra el proyecto existen, pero no hacen nada (stubs.mjs).
    b.onLoad({ filter: /./, namespace: "fullgpu-effects" }, () => ({ contents: `module.exports = Object.create(globalThis[Symbol.for("fullgpu.effects")]);`, loader: "js" }));
    b.onResolve({ filter: /^file:/, namespace: "fullgpu" }, (a) => ({ path: a.path, external: true }));
    b.onLoad({ filter: /./, namespace: "fullgpu" }, async ({ path, pluginData: { importer, resolveDir } }) => {
      const { own, needs, make } = HYBRIDS[path];
      const url = JSON.stringify(pathToFileURL(join(HERE, own)).href);
      const found = await b.resolve(needs, { importer, resolveDir, kind: "import-statement", pluginData: "real" });
      if (needs === path && found.errors.length) return { errors: [{ text: `${path} is not installed: npm install ${path}` }] };
      return { contents: make(url, found.errors.length ? null : JSON.stringify(found.path)), resolveDir: found.errors.length ? resolveDir : dirname(found.path), loader: "js" };
    });
    // lottie-web busca el navegador al cargarse: aquí es el de dom.mjs.
    b.onLoad({ filter: /[\\/]lottie-web[\\/]build[\\/]player[\\/].*\.js$/ }, (a) => ({
      contents: `var { document, window, navigator } = globalThis[Symbol.for("fullgpu.dom")] ?? {};\n${readFileSync(a.path, "utf8")}`,
      loader: "js",
    }));
    // Y gsap, si lo usa useGsapTimeline(), el de gsap.mjs.
    b.onLoad({ filter: /[\\/]node_modules[\\/]gsap[\\/].*\.js$/ }, (a) => ({
      contents: `var { document, window, getComputedStyle } = globalThis[Symbol.for("fullgpu.gsap")] ?? {};\n${readFileSync(a.path, "utf8")}`,
      loader: "js",
    }));
    // `import foto from "./foto.png"` da su ruta, como en Remotion.
    b.onLoad({ filter: ASSETS }, (a) => ({ contents: `export default ${JSON.stringify(pathToFileURL(a.path).href)};`, loader: "js" }));
  },
};

/** Lo que se espera a registerRoot(), en ms. */
const REGISTER = 20_000;

/** De qué archivo o paquete viene un error del bundle, según su pila y los comentarios que pone esbuild delante de cada módulo. */
function origin(error) {
  const [, file, line] = String(error?.stack ?? "").match(/(file:\/\/\S*fullgpu-render\/bundle-[\w-]+\.mjs):(\d+)/) ?? [];
  if (!file || !existsSync(fileURLToPath(file))) return null; // el Studio lo borra al cargarlo, y ya dice el archivo original
  const lines = readFileSync(fileURLToPath(file), "utf8").split("\n").slice(0, Number(line));
  const module = lines.findLast((l) => /^\/\/ \S.*\.[cm]?[jt]sx?$/.test(l))?.slice(3);
  return module?.match(/node_modules\/((?:@[^/]+\/)?[^/]+)\/(?!.*node_modules\/)/)?.[1] ?? module ?? null;
}

/** Añade a un error del proyecto el componente y el paquete en que ocurre. */
function explain(error) {
  if (!(error instanceof Error) || error.explained) return error;
  const from = origin(error);
  const where = [error.component && `in <${error.component}>`, from && `from ${from}`].filter(Boolean).join(", ");
  if (where) error.message = `${error.message} (${where})`;
  Object.defineProperty(error, "explained", { value: true });
  return error;
}

/**
 * Empaqueta y ejecuta el punto de entrada; devuelve las composiciones que registra, cada una con las hojas de estilos del
 * proyecto en `css`. `mediaRoot`: la carpeta de staticFile(), que también llevan. `onBuild(archivos, salidas)` recibe, antes de
 * ejecutarlo, de qué archivos sale el bundle (si falla, los que se sepan) y cuáles ha dejado escritos; `sourcemap` hace que los errores señalen el código
 * original (los dos, para el Studio).
 */
export async function loadProject(entry, { mediaRoot, inputProps, onBuild, sourcemap = false } = {}) {
  resetEnv({ mediaRoot, inputProps });
  watchRejections();
  setProjectDir(dirname(resolve(entry)));
  const dir = join(tmpdir(), "fullgpu-render");
  mkdirSync(dir, { recursive: true });
  const outfile = join(dir, `bundle-${process.pid}-${Date.now()}.mjs`);
  const more = new Set(); // lo que leen Sass y Tailwind, que esbuild no ve
  const built = await build({
    entryPoints: [resolve(entry)],
    outfile,
    bundle: true,
    platform: "node",
    format: "esm",
    jsx: "automatic",
    plugins: [fontBundle, canvases, shims, cssBundle((file) => more.add(file))],
    inject: [join(HERE, "globals.mjs")],
    define: { "process.env.NODE_ENV": '"production"' },
    // Los paquetes que se empaquetan pueden pedir módulos de Node con require().
    banner: { js: 'import { createRequire as __createRequire } from "node:module"; const require = __createRequire(import.meta.url);' },
    logLevel: "silent",
    metafile: !!onBuild,
    sourcemap: sourcemap && "inline",
  }).catch((e) => {
    // Para saber qué mirar hasta que se arregle.
    onBuild?.([...(e.errors ?? []).flatMap((x) => x.location?.file ? [resolve(x.location.file)] : []), ...more], []);
    throw e;
  });
  onBuild?.([...Object.keys(built.metafile.inputs).map((f) => resolve(f)), ...more], Object.keys(built.metafile.outputs).map((f) => resolve(f)));
  setRoot(null);
  resetFonts();
  const css = bundledCss(outfile, mediaRoot);
  try {
    await prepareCanvases();
    await import(pathToFileURL(outfile).href);
    // El punto de entrada puede cargar algo antes de registrar la raíz (LoadSkia()): solo se espera si la registra en algún sitio.
    if (/\bregisterRoot\(/.test(readFileSync(outfile, "utf8"))) await rootRegistered(REGISTER, rejection);
    return getCompositions().map((c) => ({ ...c, css, mediaRoot }));
  } catch (e) {
    throw explain(e);
  }
}

const CSS_URL = /url\(\s*(?:"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|(?:[^"'()\\]|\\.)*)\s*\)/gs;
/** Un fondo de CSS con lo que hay que descargar o buscar ya en la carpeta de los medios. */
async function localBackground(value) {
  if (typeof value !== "string" || !value.includes("url(")) return value;
  const found = [...new Set(value.match(CSS_URL))].filter((u) => isForeign(urlOf(u)));
  const files = new Map(await Promise.all(found.map(async (u) => [u, `url(${JSON.stringify(await resolveMedia(urlOf(u)))})`])));
  return files.size ? value.replace(CSS_URL, (u) => files.get(u) ?? u) : value;
}

/** Deja en disco lo que pintan los <img> puestos a mano, que no pasan por el Img de remotion, y los fondos. */
async function localize(nodes) {
  for (const n of nodes) {
    if (n.type === "img" && isForeign(n.props.src)) n.props = { ...n.props, src: await resolveMedia(n.props.src) };
    for (const k of ["background", "backgroundImage"]) {
      const value = n.props?.style?.[k];
      const local = value && (await localBackground(value));
      if (local !== value) n.props = { ...n.props, style: { ...n.props.style, [k]: local } };
    }
    if (n.children?.length) await localize(n.children);
  }
}

const bookOf = (info, { warn, signal, timeout, loadFonts = true }) => new FontBook({ mediaRoot: info.mediaRoot, warn, signal, timeout, off: !loadFonts }).follow(declaredFonts);

/**
 * Las fuentes que carga un proyecto, con los @font-face de sus hojas ya apuntados: calculateMetadata y el primer fotograma
 * pueden medir textos. `loadFonts: false`: ninguna, para sacar solo el sonido. `timeout`: ms para cada descarga.
 */
export async function projectFonts(info, options) {
  const fonts = bookOf(info, options);
  if (!fonts.off) await frameStyles({ css: info.css, width: info.width, height: info.height, warn: options.warn, fonts })([]);
  return fonts;
}

/** Los vídeos de unos nodos anfitriones: [archivo, componente que lo ha escrito]. */
const videosIn = (nodes) => nodes.flatMap((n) => (n.type !== "video" ? videosIn(n.children ?? []) : n.props.src ? [[n.props.src, n.owner]] : []));

/**
 * Composición del SDK a partir de una composición React: cada fotograma se evalúa y pasa por el layout. `sourceDuration(src)`
 * da los segundos de un archivo, o null; hace falta para `loop`. `sourceSize(src)` da el tamaño natural de una imagen o un
 * vídeo ({ w, h, ratio }), o null (ver media-size.mjs); `sourceAhead(srcs, autores)`, antes, los vídeos nuevos de un fotograma,
 * para mirarlos a la vez, y el componente que ha escrito cada uno. `track`: ver frameContexts() en runtime.mjs. `fonts`: las de
 * projectFonts(). Los componentes siguen montados de un fotograma al siguiente.
 */
export function reactComposition(info, { props = {}, measure, warn = () => {}, sourceDuration = () => null, sourceSize = () => null, sourceAhead, track, fonts = bookOf(info, { warn }) }) {
  const { width, height, fps, durationInFrames } = info;
  const all = { ...info.defaultProps, ...props };
  const known = new Map();
  const duration = (src) => {
    if (!known.has(src)) known.set(src, sourceDuration(src));
    return known.get(src);
  };
  const met = new Set();
  const meet = (nodes) => {
    const fresh = new Map(videosIn(nodes).filter(([src]) => !met.has(src)));
    for (const src of fresh.keys()) met.add(src);
    return fresh.size && sourceAhead([...fresh.keys()], fresh);
  };
  if (measure) measure = fonts.wrap(measure);
  const styled = frameStyles({ css: info.css, width, height, warn, fonts });
  setWarn(warn);
  const root = new Root();
  const element = createElement(info.component, all);
  // Sin fondo, como en Remotion: negro en un vídeo opaco y nada en uno con transparencia.
  const comp = composition({ width, height, fps, durationInFrames, background: "transparent", fonts, measure, softEdges: true }, async ({ frame, scale }) => {
    setOutputScale(scale);
    const tree = await root.render(element, { ...info, frame, props: all, sourceDuration: duration, track }).catch((e) => Promise.reject(explain(e)));
    const { host, text } = await styled(tree);
    playTimelines(host); // detrás de las hojas: anima desde lo que ellas dicen
    await localize(host);
    if (sourceAhead) await meet([host].flat());
    return layoutFrame(host, { width, height, fps, measure, warn, text, sizeOf: sourceSize, scale });
  });
  /** Desmonta los componentes: limpia sus efectos, que podrían dejar temporizadores en marcha. */
  return { ...comp, close: () => root.unmount() };
}
