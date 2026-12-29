// Proyectos React/Remotion: empaqueta el punto de entrada (TSX, JSX, TS o JS) con esbuild, con `react` y `remotion`
// apuntando a los módulos propios, y convierte cada composición en una composición del SDK cuyo render calcula el
// layout de cada fotograma.
import { build } from "esbuild";
import { mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { getCompositions, setRoot } from "./runtime.mjs";

export { reactComposition } from "./composition.mjs";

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
// del runtime: registerRoot() dentro del bundle es el que lee getCompositions() aquí. Un paquete para la web (sdk/bundle.mjs)
// los lleva dentro: `external: false`.
export const reactShims = ({ external = true } = {}) => ({
  name: "fullgpu-react",
  setup(b) {
    b.onResolve({ filter: /^(react|react\/jsx-runtime|react\/jsx-dev-runtime|react-dom|remotion|@remotion\/media)$/ }, (a) => {
      const path = join(HERE, SHIMS[a.path]);
      return external ? { path: pathToFileURL(path).href, external } : { path };
    });
    // Estos solo calculan trazados o los pintan con <svg>: valen los del proyecto.
    const bundled = new Set(["@remotion/paths", "@remotion/shapes"]);
    b.onResolve({ filter: /^(@remotion\/|react-dom\/)/ }, (a) => {
      if (bundled.has(a.path)) return null;
      return { errors: [{ text: `${a.path} is not supported yet by fullgpu-render (supported: react, remotion, @remotion/media, ${[...bundled].join(", ")})` }] };
    });
  },
});

/** Empaqueta y ejecuta el punto de entrada; devuelve las composiciones que registra y, en `code`, el archivo con todo su código. */
export async function loadProject(entry) {
  const dir = join(tmpdir(), "fullgpu-render");
  mkdirSync(dir, { recursive: true });
  const outfile = join(dir, `bundle-${process.pid}-${Date.now()}.mjs`);
  await build({
    entryPoints: [entry],
    outfile,
    bundle: true,
    platform: "node",
    format: "esm",
    jsx: "automatic",
    plugins: [reactShims()],
    loader: { ".css": "empty" },
    logLevel: "silent",
  });
  setRoot(null);
  await import(pathToFileURL(outfile).href);
  return Object.assign([...getCompositions()], { code: outfile });
}
