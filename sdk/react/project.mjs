// Proyectos React/Remotion: empaqueta el punto de entrada (TSX, JSX, TS o JS) con esbuild, con `react` y `remotion`
// apuntando a los módulos propios, y convierte cada composición en una composición del SDK cuyo render calcula el
// layout de cada fotograma.
import { build } from "esbuild";
import { mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { composition } from "../compose.mjs";
import { createElement, renderFrame, getCompositions, setRoot } from "./runtime.mjs";
import { FontBook } from "../fonts.mjs";
import { bundledCss, cssBundle } from "./css-bundle.mjs";
import { FONT_PACKAGES, fontBundle } from "./font-bundle.mjs";
import { declaredFonts, resetFonts } from "./fonts.mjs";
import { layoutFrame } from "./layout.mjs";
import { frameStyles } from "./styles.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const SHIMS = {
  react: "react.mjs",
  "react/jsx-runtime": "jsx-runtime.mjs",
  "react/jsx-dev-runtime": "jsx-runtime.mjs",
  remotion: "remotion.mjs",
  "@remotion/media": "media.mjs",
  "react-dom": "react-dom.mjs",
};

// Los sustitutos quedan fuera del bundle (como URL file://) para que el proyecto y la CLI compartan la misma instancia
// del runtime: registerRoot() dentro del bundle es el que lee getCompositions() aquí.
const shims = {
  name: "fullgpu-react",
  setup(b) {
    b.onResolve({ filter: /^(react|react\/jsx-runtime|react\/jsx-dev-runtime|react-dom|remotion|@remotion\/media)$/ }, (a) => ({
      path: pathToFileURL(join(HERE, SHIMS[a.path])).href,
      external: true,
    }));
    // Estos solo calculan trazados o los pintan con <svg>: valen los del proyecto.
    const bundled = new Set(["@remotion/paths", "@remotion/shapes"]);
    b.onResolve({ filter: /^(@remotion\/|react-dom\/)/ }, (a) => {
      if (bundled.has(a.path) || FONT_PACKAGES.test(a.path)) return null;
      return { errors: [{ text: `${a.path} is not supported yet by fullgpu-render (supported: react, remotion, @remotion/media, @remotion/fonts, @remotion/google-fonts, ${[...bundled].join(", ")})` }] };
    });
  },
};

/**
 * Empaqueta y ejecuta el punto de entrada; devuelve las composiciones que registra, cada una con las hojas de estilos del
 * proyecto en `css`. `mediaRoot`: la carpeta de staticFile(), que también llevan. `onBuild(archivos, salidas)` recibe, antes de
 * ejecutarlo, de qué archivos sale el bundle (si falla, los que se sepan) y cuáles ha dejado escritos; `sourcemap` hace que los errores señalen el código
 * original (los dos, para el Studio).
 */
export async function loadProject(entry, { mediaRoot, onBuild, sourcemap = false } = {}) {
  const dir = join(tmpdir(), "fullgpu-render");
  mkdirSync(dir, { recursive: true });
  const outfile = join(dir, `bundle-${process.pid}-${Date.now()}.mjs`);
  const more = new Set(); // lo que leen Sass y Tailwind, que esbuild no ve
  const built = await build({
    entryPoints: [entry],
    outfile,
    bundle: true,
    platform: "node",
    format: "esm",
    jsx: "automatic",
    plugins: [fontBundle, shims, cssBundle((file) => more.add(file))],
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
  await import(pathToFileURL(outfile).href);
  return getCompositions().map((c) => ({ ...c, css, mediaRoot }));
}

/** Los vídeos de unos nodos anfitriones: [archivo, componente que lo ha escrito]. */
const videosIn = (nodes) => nodes.flatMap((n) => (n.type !== "video" ? videosIn(n.children ?? []) : n.props.src ? [[n.props.src, n.owner]] : []));

/**
 * Composición del SDK a partir de una composición React: cada fotograma se evalúa y pasa por el layout. `sourceDuration(src)`
 * da los segundos de un archivo, o null; hace falta para `loop`. `sourceSize(src)` da el tamaño natural de una imagen o un
 * vídeo ({ w, h, ratio }), o null (ver media-size.mjs); `sourceAhead(srcs, autores)`, antes, los vídeos nuevos de
 * un fotograma, para mirarlos a la vez, y el componente que ha escrito cada uno. `track`: ver renderFrame. Con `loadFonts: false` no se cargan las fuentes
 * del proyecto; `fonts`: el FontBook con las que ya se han buscado, si se comparte con otra.
 */
export function reactComposition(info, { props = {}, measure, warn = () => {}, sourceDuration = () => null, sourceSize = () => null, sourceAhead, track, signal, loadFonts = true, fonts = new FontBook({ mediaRoot: info.mediaRoot, warn, signal, off: !loadFonts }).follow(declaredFonts) }) {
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
  // Sin fondo, como en Remotion: negro en un vídeo opaco y nada en uno con transparencia.
  return composition({ width, height, fps, durationInFrames, background: "transparent", fonts, measure }, async ({ frame }) => {
    const tree = renderFrame(createElement(info.component, all), { ...info, frame, props: all, sourceDuration: duration, track });
    const { host, text } = await styled(tree);
    if (sourceAhead) await meet([host].flat());
    return layoutFrame(host, { width, height, fps, measure, warn, text, sizeOf: sourceSize });
  });
}
