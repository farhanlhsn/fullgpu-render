// Los paquetes de Remotion que pintan con otra biblioteca (@remotion/three...): su import da un módulo que junta los paquetes
// del proyecto y se los pasa al módulo propio. Todo sale de la carpeta del proyecto, así que lo que importa él (`THREE`) es lo
// mismo que se usa aquí. Un proyecto que no los importa no carga nada de esto.
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const url = (file) => JSON.stringify(pathToFileURL(join(HERE, file)).href);

const three = (names) => ({
  needs: ["react", "three", "@react-three/fiber"],
  code: `import * as React from "fullgpu-project:react";
import * as fiber from "@react-three/fiber";
import * as THREE from "three";
import * as WEBGPU from "three/webgpu";
import { setup } from ${url("three.mjs")};
export const { ${names} } = setup({ React: React.default ?? React, fiber, THREE, WEBGPU });`,
});
const MODULES = {
  "@remotion/three": three("ThreeCanvas, useVideoTexture, useOffthreadVideoTexture"),
  "@remotion/three/webgpu": three("ThreeWebGPUCanvas"),
};

// Efectos escritos en GLSL sobre el WebGLRenderer: sus componentes no pintan nada, y se avisa.
const POST = /^(@react-three\/postprocessing|postprocessing)$/;
const NOTHING = (name) => `const { warn } = require("fullgpu:env");
const nothing = (k) => Object.defineProperty(() => (warn(${JSON.stringify(`${name} is not supported: its effects are GLSL shaders and Three.js runs on WebGPU here, so the scene is drawn without them`)}), null), "name", { value: k });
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

export const canvases = {
  name: "fullgpu-canvases",
  setup(b) {
    // Como en un navegador, los paquetes dan sus módulos ES: con los CommonJS habría dos copias de Three.js.
    b.initialOptions.mainFields ??= ["module", "main"];
    b.onResolve({ filter: /^three$/ }, (a) => (a.kind === "require-call" ? b.resolve("three", { kind: "import-statement", resolveDir: a.resolveDir, importer: a.importer }) : null));
    // Un paquete CommonJS pide los sustitutos con require(), que no sabe cargar una URL: se le dan a través de un módulo del bundle.
    b.onResolve({ filter: /^(fullgpu:|(react|react-dom|remotion|@remotion)($|\/))/ }, async ({ kind, path, resolveDir, importer }) => {
      if (kind !== "require-call") return null;
      const found = await b.resolve(path, { kind: "import-statement", resolveDir, importer });
      return found.external && found.path.startsWith("file:") ? { path: found.path, namespace: "fullgpu-require" } : found;
    });
    b.onLoad({ filter: /.*/, namespace: "fullgpu-require" }, ({ path }) => ({ contents: `import * as m from ${JSON.stringify(path)}; export * from ${JSON.stringify(path)}; export default m.default ?? m;`, loader: "js" }));
    b.onResolve({ filter: /^react($|\/)/ }, (a) => (RECONCILERS.test(a.importer) ? { path: find(a.resolveDir, a.path) } : null));
    b.onResolve({ filter: /^fullgpu-project:/ }, (a) => ({ path: find(a.resolveDir, a.path.slice("fullgpu-project:".length)) }));
    b.onResolve({ filter: /^@remotion\/three($|\/)/ }, (a) => (MODULES[a.path] ? { path: a.path, namespace: "fullgpu-canvas", pluginData: { dir: a.resolveDir } } : null));
    b.onResolve({ filter: /^file:/ }, (a) => ({ path: a.path, external: true }));
    b.onResolve({ filter: POST }, (a) => ({ path: a.path, namespace: "fullgpu-nothing" }));
    b.onLoad({ filter: /.*/, namespace: "fullgpu-nothing" }, ({ path }) => ({ contents: NOTHING(path), loader: "js" }));
    b.onLoad({ filter: /.*/, namespace: "fullgpu-canvas" }, ({ path, pluginData: { dir } }) => {
      const { needs, code } = MODULES[path];
      const missing = needs.filter((n) => !find(dir, n));
      if (missing.length) return { errors: [{ text: `${path} needs ${missing.map((m) => `"${m}"`).join(" and ")} in your project: npm install ${missing.join(" ")}` }] };
      if (needs.includes("three") && !find(dir, "three/webgpu")) return { errors: [{ text: `${path} needs three 0.167 or later here (it is drawn with the WebGPU renderer of "three/webgpu"): npm install three@latest` }] };
      return { contents: code, loader: "js", resolveDir: dir };
    });
  },
};
