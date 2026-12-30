// Proyectos React/Remotion: empaqueta el punto de entrada (TSX, JSX, TS o JS) con esbuild, con `react`, `remotion` y los
// paquetes de Remotion que hacen falta apuntando a los módulos propios, y convierte cada composición en una composición del
// SDK cuyo render calcula el layout de cada fotograma (composition.mjs).
import { build } from "esbuild";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, extname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { canvases, kitModule, prepareCanvases } from "./canvases.mjs";
import { explain, projectFonts, reactComposition as compose } from "./composition.mjs";
import { bundledCss, cssBundle, webCss } from "./css-bundle.mjs";
import { rejection, resetEnv, warn as note, watchRejections } from "./env.mjs";
import { FONT_PACKAGES, fontBundle } from "./font-bundle.mjs";
import { resetFonts } from "./fonts.mjs";
import { setProjectDir } from "./optional.mjs";
import { getCompositions, rootRegistered, setRoot } from "./runtime.mjs";
import "./stubs.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));

// Con módulo propio.
const SHIMS = {
  "fullgpu:env": "env.mjs",
  "fullgpu:canvas": "canvas.browser.mjs",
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
  "fullgpu-render/matte": "matte.mjs", // de aquí: Remotion no los tiene
  "fullgpu-render/track": "tracked.mjs",
};
// Valen los del proyecto: solo calculan, o pintan con <div> y <svg>.
const BUNDLED = new Set(["animated-emoji", "animation-utils", "captions", "effects", "elevenlabs", "media-parser", "noise", "openai-whisper", "paths", "rounded-text-box", "sfx", "shapes", "zod-types"].map((n) => `@remotion/${n}`));
// Son para el servidor o la terminal: una composición no los puede usar.
const SERVER = /^@remotion\/(renderer|bundler|cli|lambda|lambda-client|cloudrun|serverless|serverless-client|studio-server|install-whisper-cpp|compositor-.*)(\/|$)/;

// Módulos hechos de uno propio y de un paquete del proyecto (`needs`): `make` da el código, con lo que hay que importar para
// llegar a cada uno; `real` es null si el paquete no está instalado. `web`: si es para una página.
const HYBRIDS = {
  // Lo que calcula es el suyo; lo que lee archivos con el navegador, no.
  "@remotion/media-utils": {
    own: "media-utils.mjs",
    needs: "@remotion/media-utils",
    make: (own, real) => `export * from ${real}; export { getAudioData, useAudioData, useWindowedAudioData, getAudioDurationInSeconds, getAudioDuration, getVideoMetadata, getImageDimensions } from ${own};`,
  },
  // Solo acepta URL completas, si no se le da con qué leer: lo de staticFile() se lee con el lector que trae para el disco. En una
  // página basta el suyo.
  "@remotion/media-parser": {
    own: "media-parser.mjs",
    needs: "@remotion/media-parser",
    make: (own, real, web) => `import * as real from ${real}; ${web ? "const universalReader = undefined;" : 'import { universalReader } from "@remotion/media-parser/universal";'} import { fromDisk } from ${own}; export * from ${real};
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

const ASSETS = /\.(png|jpe?g|gif|webp|avif|bmp|apng|svg|mp4|webm|mov|mkv|mp3|wav|m4a|aac|ogg|opus|flac|woff2?|ttf|otf|cube)$/i;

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
    b.onResolve({ filter: /^(fullgpu:|fullgpu-render\/(?:matte|track)$|react$|react\/|react-dom|remotion$|@remotion\/)/ }, async (a) => {
      const own = SHIMS[a.path] ?? SHIMS[a.path.match(/^@remotion\/transitions(?=\/)/)?.[0]];
      if (own) return { path: at(own), external: true };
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
    // Lo que queda de los paquetes de Remotion usa el mediabunny del reproductor: dos copias en una página ocupan el doble y avisan.
    if (web) b.onResolve({ filter: /^mediabunny$/ }, (a) => (/[\\/]node_modules[\\/]@remotion[\\/]/.test(a.importer) ? { path: `${OWN}mediabunny`, external: true } : null));
    // Sin el paquete instalado, los efectos que nombra el proyecto existen, pero no hacen nada (stubs.mjs).
    b.onLoad({ filter: /./, namespace: "fullgpu-effects" }, () => ({ contents: `module.exports = Object.create(globalThis[Symbol.for("fullgpu.effects")]);`, loader: "js" }));
    b.onLoad({ filter: /./, namespace: "fullgpu" }, async ({ path, pluginData: { importer, resolveDir } }) => {
      const { own, needs, make } = HYBRIDS[path];
      const url = JSON.stringify(at(own));
      const found = await b.resolve(needs, { importer, resolveDir, kind: "import-statement", pluginData: "real" });
      if (needs === path && found.errors.length) return { errors: [{ text: `${path} is not installed: npm install ${path}` }] };
      return { contents: make(url, found.errors.length ? null : JSON.stringify(found.path), web), resolveDir: found.errors.length ? resolveDir : dirname(found.path), loader: "js" };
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
    // `import foto from "./foto.png"` da su ruta, como en Remotion; en la web, la que tendrá entre los medios.
    b.onLoad({ filter: ASSETS }, ({ path: file }) => {
      const name = web ? importedName(file) : pathToFileURL(file).href;
      onAsset({ file, name });
      return { contents: `export default ${JSON.stringify(name)};`, loader: "js" };
    });
  },
});

/** Opciones de esbuild para el código de un proyecto. `read(archivo)`: ver cssBundle(). */
const projectBuild = (entry, { web = false, read, note, onAsset, onKit, plugins = [] }) => ({
  entryPoints: [resolve(entry)],
  bundle: true,
  format: "esm",
  charset: "utf8", // las URL quedan como están escritas: un servidor las busca en el código (media-rules.mjs)
  jsx: "automatic",
  plugins: [fontBundle(web ? `${OWN}fonts.mjs` : null), canvases({ web, ownPrefix: OWN, onAsset, importedName, onKit }), reactShims({ web, note, onAsset }), cssBundle(read), ...plugins],
  inject: [join(HERE, web ? "globals.browser.mjs" : "globals.mjs")],
  define: { "process.env.NODE_ENV": '"production"', ...(web && { global: "globalThis", __dirname: '"/"', __filename: '"/index.js"', "document.createElement": "fullgpuElement", "document.createElementNS": "fullgpuElementNS" }) },
  logLevel: "silent",
});

/** Nombre en assets/ de un archivo que trae el propio código, que puede estar fuera de la carpeta de los medios. */
function importedName(file) {
  const ext = extname(file);
  return `imported/${basename(file, ext)}-${createHash("sha256").update(readFileSync(file)).digest("hex").slice(0, 8)}${ext}`;
}

/**
 * El código de un proyecto para una página, con los sustitutos aún por juntar: { code, first, css, assets, own }. `first`: lo que corre
 * antes que `code`; `css`: sus hojas de estilos ya compiladas; `assets`: los archivos que importan el código y las hojas; `own` es el plugin de esbuild que encuentra los sustitutos. Va
 * aparte del reproductor porque cambia fetch() en todo lo que empaqueta. `plugins`: otros de esbuild; `note(aviso)`.
 */
export async function webProject(entry, { plugins = [], note = () => {} } = {}) {
  const assets = [];
  let kit = null;
  const { outputFiles, warnings } = await build({
    ...projectBuild(entry, { web: true, note, onAsset: (a) => assets.push(a), onKit: (k) => (kit = k), plugins }),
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
  const text = (ext) => outputFiles.find((f) => f.path.endsWith(ext))?.text ?? "";
  const css = webCss(text(".css"), (file) => {
    const name = importedName(file);
    assets.push({ file, name });
    return name;
  });
  return { code: text(".js"), first: kit ? await kitModule(kit, { ownPrefix: OWN }) : "", css, assets, own };
}

/**
 * Bundles que ya nadie va a importar. El último se queda hasta que se carga otro o acaba el proceso: origin() lo lee para decir de qué
 * archivo viene un error, y media-rules.mjs busca en él las URL.
 */
const used = new Set();
const forget = () => {
  for (const f of used) rmSync(f, { force: true });
  used.clear();
};

/**
 * Si el código del proyecto (sin contar el de los paquetes) hace lienzos o imágenes por su cuenta, sus globales tienen que estar ya en el
 * primer render. Sin @napi-rs/canvas no están, como si no se usaran.
 */
async function ownCanvases(code) {
  const makes = /\bdocument\.createElement(NS)?\(|\bnew (OffscreenCanvas|Image)\(|\bcreateImageBitmap\(|\bWebGL2?RenderingContext\b/;
  if (!makes.test(code) || !code.split(/^(?=\/\/ \S.*\.[cm]?[jt]sx?$)/m).some((part) => makes.test(part) && !/^\/\/ .*node_modules/.test(part))) return;
  const { openCanvas } = await import("./canvas.mjs");
  await openCanvas("document.createElement()").catch(() => {});
}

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

const explained = (error) => explain(error, origin(error));

/**
 * Empaqueta y ejecuta el punto de entrada; devuelve las composiciones que registra, cada una con las hojas de estilos del
 * proyecto en `css`. `mediaRoot`: la carpeta de staticFile(), que también llevan. Antes de ejecutarlo, `onCode` recibe { code, css, assets }: el
 * archivo con todo su código, las hojas y los archivos que importan los dos; y `onBuild(archivos, salidas)`, de qué archivos sale el bundle
 * (si falla, los que se sepan) y cuáles ha dejado escritos. `sourcemap` hace que los errores señalen el código original (para el Studio).
 */
export async function loadProject(entry, { mediaRoot, inputProps, onCode = () => {}, onBuild, sourcemap = false } = {}) {
  forget();
  process.off("exit", forget).once("exit", forget);
  resetEnv({ mediaRoot, inputProps });
  watchRejections();
  setProjectDir(dirname(resolve(entry)));
  const dir = join(tmpdir(), "fullgpu-render");
  mkdirSync(dir, { recursive: true });
  const outfile = join(dir, `bundle-${process.pid}-${Date.now()}.mjs`);
  const assets = [];
  const more = new Set(); // lo que leen Sass y Tailwind, que esbuild no ve
  const built = await build({
    ...projectBuild(entry, { note, onAsset: (a) => assets.push(a.file), read: (file) => more.add(file) }),
    outfile,
    platform: "node",
    // Los paquetes que se empaquetan pueden pedir módulos de Node con require().
    banner: { js: 'import { createRequire as __createRequire } from "node:module"; const require = __createRequire(import.meta.url);' },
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
  const css = bundledCss(outfile, mediaRoot, (file) => existsSync(file) && assets.push(file, realpathSync(file)));
  onCode({ code: outfile, css, assets });
  try {
    const code = readFileSync(outfile, "utf8");
    await prepareCanvases();
    await ownCanvases(code);
    await import(pathToFileURL(outfile).href);
    // El punto de entrada puede cargar algo antes de registrar la raíz (LoadSkia()): solo se espera si la registra en algún sitio.
    if (/\bregisterRoot\(/.test(code)) await rootRegistered(REGISTER, rejection);
    return getCompositions().map((c) => ({ ...c, css, mediaRoot }));
  } catch (e) {
    throw explained(e);
  } finally {
    used.add(outfile).add(outfile.replace(/\.mjs$/, ".css"));
  }
}

export { projectFonts };
/** La de composition.mjs, con los errores explicados según el archivo del que salen. */
export const reactComposition = (info, help) => compose(info, { explained, ...help });
