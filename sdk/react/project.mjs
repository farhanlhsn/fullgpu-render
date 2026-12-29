// Proyectos React/Remotion: empaqueta el punto de entrada (TSX, JSX, TS o JS) con esbuild, con `react`, `remotion` y los
// paquetes de Remotion que hacen falta apuntando a los módulos propios, y convierte cada composición en una composición del
// SDK cuyo render calcula el layout de cada fotograma (composition.mjs).
import { build } from "esbuild";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, extname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { explain, reactComposition as compose } from "./composition.mjs";
import { resetEnv, warn as note, watchRejections } from "./env.mjs";
import { getCompositions, setRoot } from "./runtime.mjs";
import "./stubs.mjs";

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
  "@remotion/gsap": "stubs.mjs",
  "@remotion/light-leaks": "stubs.mjs",
  "@remotion/starburst": "stubs.mjs",
};
// Valen los del proyecto: solo calculan, o pintan con <div> y <svg>.
const BUNDLED = new Set(["animation-utils", "captions", "elevenlabs", "noise", "openai-whisper", "paths", "rounded-text-box", "sfx", "shapes", "zod-types"].map((n) => `@remotion/${n}`));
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
  // El dibujo lo calcula lottie-web, que tiene que estar instalado.
  "@remotion/lottie": { own: "lottie.mjs", needs: "lottie-web", make: (own, real) => `${real ? `import * as player from ${real};` : "const player = null;"} import { usePlayer } from ${own}; usePlayer(player); export { Lottie, getLottieMetadata } from ${own};` },
};

const ASSETS = /\.(png|jpe?g|gif|webp|avif|bmp|apng|svg|mp4|webm|mov|mkv|mp3|wav|m4a|aac|ogg|opus|flac|woff2?|ttf|otf)$/i;

/** Con qué se importan los módulos propios desde el código de un proyecto empaquetado para la web (ver webProject). */
const OWN = "fullgpu-own:";

// Los sustitutos quedan fuera del bundle (como URL file://) para que el proyecto y la CLI compartan la misma instancia
// del runtime: registerRoot() dentro del bundle es el que lee getCompositions() aquí. Para una página (`web`) también quedan fuera,
// con otro nombre, y los junta después sdk/bundle.mjs. `onAsset({ file, name })`: cada archivo de medios que importa el proyecto, y en
// la web cómo se llama allí.
const reactShims = ({ web = false, note, onAsset }) => ({
  name: "fullgpu-react",
  setup(b) {
    const at = (file) => (web ? OWN + file : pathToFileURL(join(HERE, file)).href);
    b.onResolve({ filter: /^(fullgpu:|react$|react\/|react-dom|remotion$|@remotion\/)/ }, (a) => {
      const own = SHIMS[a.path] ?? SHIMS[a.path.match(/^@remotion\/transitions(?=\/)/)?.[0]];
      if (own) return { path: at(own), external: true };
      if (HYBRIDS[a.path] && a.pluginData !== "real") return { path: a.path, namespace: "fullgpu", pluginData: { importer: a.importer, resolveDir: a.resolveDir } };
      const [name] = a.path.match(/^@[^/]+\/[^/]+/) ?? [];
      if (name === "@remotion/effects") return { path: name, namespace: "fullgpu-effects" };
      if (!name || BUNDLED.has(name) || a.pluginData === "real") return null;
      if (SERVER.test(a.path)) return { errors: [{ text: `${name} is not supported by fullgpu-render: it runs on a server or in the terminal, not in a composition` }] };
      if (!a.importer.includes("node_modules")) note(`${name} is not supported by fullgpu-render: it is used as it is, so it may fail or draw something else`);
      return null;
    });
    // Lo que queda de los paquetes de Remotion usa el mediabunny del reproductor: dos copias en una página ocupan el doble y avisan.
    if (web) b.onResolve({ filter: /^mediabunny$/ }, (a) => (/[\\/]node_modules[\\/]@remotion[\\/]/.test(a.importer) ? { path: `${OWN}mediabunny`, external: true } : null));
    // Los efectos que nombra el proyecto existen, pero no hacen nada (stubs.mjs).
    b.onLoad({ filter: /./, namespace: "fullgpu-effects" }, () => ({ contents: `module.exports = Object.create(globalThis[Symbol.for("fullgpu.effects")]);`, loader: "js" }));
    b.onResolve({ filter: /^(file|fullgpu-own):/, namespace: "fullgpu" }, (a) => ({ path: a.path, external: true }));
    b.onLoad({ filter: /./, namespace: "fullgpu" }, async ({ path, pluginData: { importer, resolveDir } }) => {
      const { own, needs, make } = HYBRIDS[path];
      const url = JSON.stringify(at(own));
      const found = await b.resolve(needs, { importer, resolveDir, kind: "import-statement", pluginData: "real" });
      if (needs === path && found.errors.length) return { errors: [{ text: `${path} is not installed: npm install ${path}` }] };
      return { contents: make(url, found.errors.length ? null : JSON.stringify(found.path)), resolveDir, loader: "js" };
    });
    // lottie-web busca el navegador al cargarse: aquí es el de dom.mjs.
    b.onLoad({ filter: /[\\/]lottie-web[\\/]build[\\/]player[\\/].*\.js$/ }, (a) => ({
      contents: `var { document, window, navigator } = globalThis[Symbol.for("fullgpu.dom")] ?? {};\n${readFileSync(a.path, "utf8")}`,
      loader: "js",
    }));
    // `import foto from "./foto.png"` da su ruta, como en Remotion; en la web, la que tendrá entre los medios.
    b.onLoad({ filter: ASSETS }, ({ path: file }) => {
      const ext = extname(file);
      const name = web ? `imported/${basename(file, ext)}-${createHash("sha256").update(readFileSync(file)).digest("hex").slice(0, 8)}${ext}` : pathToFileURL(file).href;
      onAsset({ file, name });
      return { contents: `export default ${JSON.stringify(name)};`, loader: "js" };
    });
  },
});

/** Opciones de esbuild para el código de un proyecto. */
const projectBuild = (entry, plugins) => ({
  entryPoints: [resolve(entry)],
  bundle: true,
  format: "esm",
  charset: "utf8", // las URL quedan como están escritas: un servidor las busca en el código (mediaRules en job.mjs)
  jsx: "automatic",
  plugins,
  inject: [join(HERE, "globals.mjs")],
  loader: { ".css": "empty" },
  define: { "process.env.NODE_ENV": '"production"' },
  logLevel: "silent",
});

/**
 * El código de un proyecto para una página, con los sustitutos aún por juntar: { code, assets, own }. `own` es el plugin de esbuild que
 * los encuentra. Va aparte del reproductor porque cambia fetch() en todo lo que empaqueta. `plugins`: otros de esbuild; `note(aviso)`.
 */
export async function webProject(entry, { plugins = [], note = () => {} } = {}) {
  const assets = [];
  const { outputFiles, warnings } = await build({
    ...projectBuild(entry, [reactShims({ web: true, note, onAsset: (a) => assets.push(a) }), ...plugins]),
    outfile: "project.js",
    write: false,
    platform: "browser",
    target: "es2022",
  });
  for (const w of warnings) note(w.text);
  const own = {
    name: "fullgpu-own",
    setup: (b) => b.onResolve({ filter: /^fullgpu-own:/ }, ({ path, kind }) => {
      const name = path.slice(OWN.length);
      return name.endsWith(".mjs") ? { path: join(HERE, name) } : b.resolve(name, { resolveDir: HERE, kind });
    }),
  };
  return { code: outputFiles[0].text, assets, own };
}

/** De qué archivo o paquete viene un error del bundle, según su pila y los comentarios que pone esbuild delante de cada módulo. */
function origin(error) {
  const [, file, line] = String(error?.stack ?? "").match(/(file:\/\/\S*fullgpu-render\/bundle-[\w-]+\.mjs):(\d+)/) ?? [];
  if (!file) return null;
  const lines = readFileSync(fileURLToPath(file), "utf8").split("\n").slice(0, Number(line));
  const module = lines.findLast((l) => /^\/\/ \S.*\.[cm]?[jt]sx?$/.test(l))?.slice(3);
  return module?.match(/node_modules\/((?:@[^/]+\/)?[^/]+)\/(?!.*node_modules\/)/)?.[1] ?? module ?? null;
}

const explained = (error) => explain(error, origin(error));

/**
 * Empaqueta y ejecuta el punto de entrada; devuelve las composiciones que registra. `mediaRoot`: la carpeta de staticFile(). `onCode`
 * recibe, antes de ejecutarlo, { code, assets }: el archivo con todo su código y los medios que importa.
 */
export async function loadProject(entry, { mediaRoot, inputProps, onCode = () => {} } = {}) {
  resetEnv({ mediaRoot, inputProps });
  watchRejections();
  const dir = join(tmpdir(), "fullgpu-render");
  mkdirSync(dir, { recursive: true });
  const outfile = join(dir, `bundle-${process.pid}-${Date.now()}.mjs`);
  const assets = [];
  await build({
    ...projectBuild(entry, [reactShims({ note, onAsset: (a) => assets.push(a.file) })]),
    outfile,
    platform: "node",
    // Los paquetes que se empaquetan pueden pedir módulos de Node con require().
    banner: { js: 'import { createRequire as __createRequire } from "node:module"; const require = __createRequire(import.meta.url);' },
  });
  onCode({ code: outfile, assets });
  setRoot(null);
  try {
    await import(pathToFileURL(outfile).href);
    return getCompositions();
  } catch (e) {
    throw explained(e);
  }
}

/** La de composition.mjs, con los errores explicados según el archivo del que salen. */
export const reactComposition = (info, help) => compose(info, { explained, ...help });
