// Los paquetes de Remotion que pintan con otra biblioteca (@remotion/three...): su import da un módulo que junta los paquetes
// del proyecto y se los pasa al módulo propio. Todo sale de la carpeta del proyecto, así que lo que importa él (`THREE`) es lo
// mismo que se usa aquí. Un proyecto que no los importa no carga nada de esto. En una página (`web`) pinta el navegador, con WebGL si
// es lo que usa la biblioteca, y los .wasm van con los medios.
import { build } from "esbuild";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { loadCanvasKit } from "./canvaskit.mjs";
import { glMissing } from "./gl.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));

/** `webgpu`: si hace falta el renderer de WebGPU también en una página. */
const three = (names, webgpu) => ({
  needs: ["react", "three", "@react-three/fiber"],
  code: ({ own, web }) => `import * as React from "fullgpu-project:react";
import * as fiber from "@react-three/fiber";
import * as THREE from "three";
${web && !webgpu ? "const WEBGPU = null;" : 'import * as WEBGPU from "three/webgpu";'}
import { setup } from ${own("three.mjs")};
export const { ${names} } = setup({ React: React.default ?? React, fiber, THREE, WEBGPU });`,
});
/** Módulos de @shopify/react-native-skia que se cambian: importan el de verdad por su ruta. */
const SKIA = {
  // El <Canvas> de la web pinta con WebGL en un <canvas>.
  "renderer/Canvas": (file, { own }) => `import * as React from "fullgpu-project:react";
import { SkiaSGRoot } from "../sksg/Reconciler";
import { Skia } from "../skia";
import { setup } from ${own("skia.mjs")};
export * from ${JSON.stringify(file)};
export const { Canvas } = setup({ React: React.default ?? React, SkiaSGRoot, Skia, colorSpace: "${/colorSpace\s*=\s*"p3"/.test(readFileSync(file, "utf8")) ? "p3" : "srgb"}" });`,
};
const CANVASKIT = "canvaskit-wasm/bin/full/canvaskit"; // la entera: con párrafos y Skottie
const IN_SKIA = /[\\/]@shopify[\\/]react-native-skia[\\/](?:lib[\\/]module|lib[\\/]commonjs|src)[\\/]/;
/** react-native y compañía no están ni hacen falta: con la versión web de Skia, solo se nombran. */
const NATIVE = `module.exports = { Platform: { OS: "web", select: (o) => o.web ?? o.default }, TurboModuleRegistry: { get: () => null, getEnforcing: () => null } };`;

const MODULES = {
  "@remotion/rive": {
    needs: ["@rive-app/canvas-advanced"],
    via: "@remotion/rive", // con pnpm solo la ve él
    code: ({ own, web, wasm, file }) => `import init from ${JSON.stringify(web ? file : pathToFileURL(file).href)};
import { setup } from ${own("rive.mjs")};
export const { RemotionRiveCanvas } = setup(init, ${JSON.stringify(web ? wasm(join(dirname(file), "rive.wasm")) : dirname(file))});`,
  },
  "@remotion/skia": {
    needs: ["react", "@shopify/react-native-skia"],
    code: ({ own }) => `import { Canvas } from "@shopify/react-native-skia";
import { skiaCanvas } from ${own("skia.mjs")};
export const SkiaCanvas = skiaCanvas(Canvas);`,
  },
  "@remotion/skia/enable": { needs: [], code: () => "export const enableSkia = (config) => config;" },
  "@remotion/three": three("ThreeCanvas, useVideoTexture, useOffthreadVideoTexture", false),
  "@remotion/three/webgpu": three("ThreeWebGPUCanvas", true),
};

// Efectos escritos en GLSL sobre el WebGLRenderer: si aquí no hay WebGL (`why`), sus componentes no pintan nada, y se avisa.
const POST = /^(@react-three\/postprocessing|postprocessing)$/;
const NOTHING = (name, why) => `const { warn } = require("fullgpu:env");
const nothing = (k) => Object.defineProperty(() => (warn(${JSON.stringify(`the effects of ${name} are not drawn: they are GLSL shaders, and WebGL ${why}`)}), null), "name", { value: k });
module.exports = Object.create(new Proxy({}, { get: (o, k) => (typeof k !== "string" || k === "__esModule" ? undefined : (o[k] ??= nothing(k))) }));`; // en el prototipo: esbuild copia solo lo propio

// Tienen un reconciliador, que solo funciona con el React de verdad. El resto usa el sustituto, también dentro de un lienzo.
const RECONCILERS = /node_modules[\\/](@react-three[\\/]fiber|react-reconciler|its-fine|scheduler|react)[\\/]/;

const find = (dir, name) => {
  try {
    return createRequire(join(dir, "_")).resolve(name);
  } catch {
    return null;
  }
};

const NO_KIT = { errors: [{ text: `@shopify/react-native-skia needs "canvaskit-wasm" in your project: npm install canvaskit-wasm` }] };

/** Lo que hay que cargar en Node antes que el bundle: () => promesa. */
const before = new Set();
/** Se llama después de empaquetar y antes de cargar el bundle. */
export async function prepareCanvases() {
  for (const load of before) await load();
}

/**
 * Plugin de esbuild. En una página (`web`), `ownPrefix` es con qué se importan los módulos propios, los .wasm se apuntan con
 * `onAsset({ file, name })`, con el nombre que da `importedName(file)`, y `onKit({ file, wasm })` recibe el CanvasKit que hay que
 * arrancar antes que el proyecto (ver kitModule).
 */
export const canvases = ({ web = false, ownPrefix, onAsset, importedName, onKit }) => ({
  name: "fullgpu-canvases",
  setup(b) {
    before.clear();
    const own = (file) => JSON.stringify(web ? ownPrefix + file : pathToFileURL(join(HERE, file)).href);
    const isOwn = (path) => path.startsWith("file:") || (web && path.startsWith(ownPrefix));
    const wasm = (file) => {
      const name = importedName(file);
      onAsset({ file, name });
      return name;
    };
    /** Skia busca la global `CanvasKit` nada más cargarse, así que tiene que estar lista antes: LoadSkia() ya no hace nada, y olvidarlo no es un error. */
    const needKit = (file) => (web ? onKit({ file, wasm: wasm(join(dirname(file), "canvaskit.wasm")) }) : before.add(() => loadCanvasKit(file)));
    // Como en un navegador, los paquetes dan sus módulos ES: con los CommonJS habría dos copias de Three.js.
    if (!web) b.initialOptions.mainFields ??= ["module", "main"];
    b.onResolve({ filter: /^three$/ }, (a) => (a.kind === "require-call" ? b.resolve("three", { kind: "import-statement", resolveDir: a.resolveDir, importer: a.importer }) : null));
    // Un paquete CommonJS pide los sustitutos con require(), que no sabe cargar una URL: se le dan a través de un módulo del bundle.
    b.onResolve({ filter: /^(fullgpu:|(react|react-dom|remotion|@remotion)($|\/))/ }, async ({ kind, path, resolveDir, importer }) => {
      if (kind !== "require-call") return null;
      const found = await b.resolve(path, { kind: "import-statement", resolveDir, importer });
      return found.external && isOwn(found.path) ? { path: found.path, namespace: "fullgpu-require" } : found;
    });
    b.onLoad({ filter: /.*/, namespace: "fullgpu-require" }, ({ path }) => ({ contents: `import * as m from ${JSON.stringify(path)}; export * from ${JSON.stringify(path)}; export default m.default ?? m;`, loader: "js" }));
    b.onResolve({ filter: /^react($|\/)/ }, (a) => (RECONCILERS.test(a.importer) ? { path: find(a.resolveDir, a.path) } : null));
    b.onResolve({ filter: /^fullgpu-project:/ }, (a) => ({ path: find(a.resolveDir, a.path.slice("fullgpu-project:".length)) }));
    // Skia: su versión web (X.web.js), con los módulos de SKIA cambiados.
    b.onResolve({ filter: /^\.\.?\// }, async (a) => {
      if (a.pluginData === "skia" || !IN_SKIA.test(a.importer)) return null;
      const options = { kind: a.kind, resolveDir: a.resolveDir, importer: a.importer, pluginData: "skia" };
      let found = await b.resolve(`${a.path}.web`, options);
      if (found.errors.length) found = await b.resolve(a.path, options);
      const name = found.path.split(IN_SKIA)[1]?.replaceAll("\\", "/").replace(/(\.web)?\.[jt]sx?$/, "");
      if (name === "skia/Skia") {
        const kit = find(dirname(found.path), CANVASKIT);
        if (!kit && web) return NO_KIT;
        needKit(kit);
      }
      if (found.errors.length || !SKIA[name] || a.namespace === "fullgpu-skia") return found.errors.length ? null : found;
      return { path: found.path, namespace: "fullgpu-skia", pluginData: { name } };
    });
    b.onLoad({ filter: /.*/, namespace: "fullgpu-skia" }, ({ path, pluginData: { name } }) => ({ contents: SKIA[name](path, { own }), loader: /\.tsx?$/.test(path) ? "ts" : "js", resolveDir: dirname(path) }));
    b.onResolve({ filter: /^react-native($|[-/])/ }, (a) => {
      if (!IN_SKIA.test(a.importer)) return null;
      return a.path === "react-native" || a.path.startsWith("react-native/") ? { path: a.path, namespace: "fullgpu-native" } : { path: a.path, external: true }; // reanimated: como si no estuviera
    });
    b.onLoad({ filter: /.*/, namespace: "fullgpu-native" }, () => ({ contents: NATIVE, loader: "js" }));
    // CanvasKit busca su .wasm junto a él: se carga desde su carpeta, fuera del bundle.
    b.onResolve({ filter: /^canvaskit-wasm\/bin\// }, (a) => {
      const file = find(a.resolveDir, a.path);
      return file ? { path: file, namespace: "fullgpu-canvaskit" } : NO_KIT;
    });
    b.onLoad({ filter: /.*/, namespace: "fullgpu-canvaskit" }, ({ path }) => {
      needKit(path);
      return { contents: "export default async () => globalThis.CanvasKit;", loader: "js" };
    });
    b.onResolve({ filter: /^@remotion\/(three|skia|rive)($|\/)/ }, (a) => (MODULES[a.path] ? { path: a.path, namespace: "fullgpu-canvas", pluginData: { dir: a.resolveDir } } : null));
    b.onResolve({ filter: /^(file|fullgpu-own):/ }, (a) => ({ path: a.path, external: true }));
    if (!web) b.onResolve({ filter: POST }, (a) => (glMissing() ? { path: a.path, namespace: "fullgpu-nothing" } : null));
    b.onLoad({ filter: /.*/, namespace: "fullgpu-nothing" }, ({ path }) => ({ contents: NOTHING(path, glMissing()), loader: "js" }));
    b.onLoad({ filter: /.*/, namespace: "fullgpu-canvas" }, ({ path, pluginData: { dir } }) => {
      const { needs, code, via } = MODULES[path];
      const from = (via && find(dir, `${via}/package.json`)) ?? join(dir, "_");
      const missing = needs.filter((n) => !find(dirname(from), n) && !find(dir, n));
      if (missing.length) return { errors: [{ text: `${path} needs ${missing.map((m) => `"${m}"`).join(" and ")} in your project: npm install ${missing.join(" ")}` }] };
      if (!web && needs.includes("three") && !find(dir, "three/webgpu")) return { errors: [{ text: `${path} needs three 0.167 or later here (it is drawn with the WebGPU renderer of "three/webgpu"): npm install three@latest` }] };
      return { contents: code({ own, web, wasm, file: find(dirname(from), needs[0]) ?? find(dir, needs[0]) }), loader: "js", resolveDir: dir };
    });
  },
});

/**
 * El código que arranca CanvasKit en una página, para ponerlo delante del del proyecto. `file`: el canvaskit.js; `wasm`: el nombre de su
 * .wasm entre los medios. Su parte para Node solo corre en un player.js que se renderiza en un servidor, y ahí lee el .wasm.
 */
export async function kitModule({ file, wasm }, { ownPrefix }) {
  const { outputFiles } = await build({
    stdin: { contents: `import init from ${JSON.stringify(file)}; import { startCanvasKit } from "${ownPrefix}canvaskit.browser.mjs"; await startCanvasKit(init, ${JSON.stringify(wasm)});`, resolveDir: HERE },
    bundle: true,
    write: false,
    format: "esm",
    platform: "browser",
    target: "es2022",
    external: [`${ownPrefix}*`],
    define: { __dirname: '"/"', __filename: '"/index.js"' },
    plugins: [{
      name: "fullgpu-kit",
      setup(b) {
        b.onResolve({ filter: /^(fs|path)$/ }, ({ path }) => ({ path, namespace: "fullgpu-kit" }));
        b.onLoad({ filter: /.*/, namespace: "fullgpu-kit" }, () => ({ contents: 'module.exports = { readFileSync: (file) => globalThis[Symbol.for("fullgpu.platform")].readNow(file) };', loader: "js" }));
      },
    }],
    logLevel: "silent",
  });
  return outputFiles[0].text;
}
