// Proyectos React/Remotion: empaqueta el punto de entrada (TSX, JSX, TS o JS) con esbuild, con `react` y `remotion`
// apuntando a los módulos propios, y convierte cada composición en una composición del SDK cuyo render calcula el
// layout de cada fotograma.
import { build } from "esbuild";
import { mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { composition } from "../compose.mjs";
import { createElement, renderFrame, getCompositions, setRoot } from "./runtime.mjs";
import { layoutFrame } from "./layout.mjs";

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
      if (bundled.has(a.path)) return null;
      return { errors: [{ text: `${a.path} is not supported yet by fullgpu-render (supported: react, remotion, @remotion/media, ${[...bundled].join(", ")})` }] };
    });
  },
};

/**
 * Empaqueta y ejecuta el punto de entrada; devuelve las composiciones que registra. `onBuild(metafile)` recibe los archivos de los que
 * sale el bundle antes de ejecutarlo; `sourcemap` hace que los errores señalen el código original (los dos, para el Studio).
 */
export async function loadProject(entry, { onBuild, sourcemap = false } = {}) {
  const dir = join(tmpdir(), "fullgpu-render");
  mkdirSync(dir, { recursive: true });
  const outfile = join(dir, `bundle-${process.pid}-${Date.now()}.mjs`);
  const built = await build({
    entryPoints: [entry],
    outfile,
    bundle: true,
    platform: "node",
    format: "esm",
    jsx: "automatic",
    plugins: [shims],
    loader: { ".css": "empty" },
    logLevel: "silent",
    metafile: !!onBuild,
    sourcemap: sourcemap && "inline",
  });
  onBuild?.(built.metafile);
  setRoot(null);
  await import(pathToFileURL(outfile).href);
  return getCompositions();
}

/**
 * Composición del SDK a partir de una composición React: cada fotograma se evalúa y pasa por el layout. `sourceDuration(src)`
 * da los segundos de un archivo, o null; hace falta para `loop`. `track`: ver renderFrame.
 */
export function reactComposition(info, { props = {}, measure, warn = () => {}, sourceDuration = () => null, track }) {
  const { width, height, fps, durationInFrames } = info;
  const all = { ...info.defaultProps, ...props };
  const known = new Map();
  const duration = (src) => {
    if (!known.has(src)) known.set(src, sourceDuration(src));
    return known.get(src);
  };
  // Sin fondo, como en Remotion: negro en un vídeo opaco y nada en uno con transparencia.
  return composition({ width, height, fps, durationInFrames, background: "transparent" }, async ({ frame }) => {
    const host = renderFrame(createElement(info.component, all), { ...info, frame, props: all, sourceDuration: duration, track });
    return layoutFrame(host, { width, height, fps, measure, warn });
  });
}
