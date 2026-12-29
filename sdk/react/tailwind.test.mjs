// Tailwind se sustituye aquí por paquetes de mentira con su misma API: lo que se prueba es que se usa el del proyecto, con las
// rutas y las clases que tocan. Con los de verdad se compara a mano con Remotion.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { bundledCss } from "./css-bundle.mjs";
import { loadProject } from "./project.mjs";
import { tailwind } from "./tailwind.mjs";

function project(files) {
  const dir = mkdtempSync(join(tmpdir(), "fullgpu-tw-"));
  for (const [name, text] of Object.entries({ "package.json": "{}", "src/index.jsx": 'export const x = <div className="p-4 text-[80px]" />;', ...files })) {
    mkdirSync(dirname(join(dir, name)), { recursive: true });
    writeFileSync(join(dir, name), typeof text === "string" ? text : JSON.stringify(text));
  }
  return { root: dir, entry: join(dir, "src/index.jsx"), path: join(dir, "src/a.css") };
}
const pkg = (name, version, extra) => ({ [`node_modules/${name}/package.json`]: { name, version, ...extra } });
const V4 = {
  ...pkg("tailwindcss", "4.1.0", { type: "module", exports: { ".": { style: "./index.css", default: "./dist/lib.js" } } }),
  "node_modules/tailwindcss/index.css": "@layer theme;",
  "node_modules/tailwindcss/dist/lib.js": `export const compile = async (css, o) => {
    const sheet = await o.loadStylesheet("tailwindcss", o.base);
    return { root: null, sources: [], build: (c) => "/*" + sheet.content + "*/ .found{--c:'" + c.filter((x) => /^(p-|text-)/.test(x)).join(" ") + "'}" };
  };`,
};

test("sin nada de Tailwind en la hoja, o sin Tailwind y con un @import normal, no se toca", async () => {
  assert.equal(await tailwind(".a{color:red}", project({})), null);
  assert.equal(await tailwind('@import "./b.css";', project({})), null);
});

test("si falta el paquete dice cuál instalar", async () => {
  await assert.rejects(tailwind('@import "tailwindcss";', project({})), /a\.css uses Tailwind.*npm install tailwindcss/);
  await assert.rejects(tailwind("@tailwind base;", project({})), /npm install tailwindcss/);
});

test("Tailwind 4 con solo su paquete: las clases salen del código del proyecto", async () => {
  const css = await tailwind('@import "tailwindcss";', project(V4));
  assert.match(css, /@layer theme/);
  assert.match(css, /'p-4 text-\[80px\]'/);
});

test("Tailwind 4 con @tailwindcss/node y oxide, también a través de @remotion/tailwind-v4", async () => {
  const inner = (name, code) => ({
    ...pkg(`@remotion/tailwind-v4/node_modules/${name}`, "4.1.0", { type: "module", exports: "./i.js" }),
    [`node_modules/@remotion/tailwind-v4/node_modules/${name}/i.js`]: code,
  });
  const p = project({
    ...V4,
    ...pkg("@remotion/tailwind-v4", "4.0.0", { type: "module", exports: "./i.js" }),
    "node_modules/@remotion/tailwind-v4/i.js": "export {}",
    ...inner("@tailwindcss/node", "export const Polyfills = { None: 0 }; export const compile = async (css, o) => ({ root: null, sources: [{ base: '/x', pattern: '**', negated: false }], build: (c) => JSON.stringify({ ...o, c }) });"),
    ...inner("@tailwindcss/oxide", "export class Scanner { constructor(o) { this.o = o } scan() { return this.o.sources } }"),
  });
  const got = JSON.parse(await tailwind('@import "tailwindcss";', p));
  assert.equal(got.from, p.path);
  assert.equal(got.shouldRewriteUrls, true);
  assert.deepEqual(got.c, [{ base: p.root, pattern: "**/*", negated: false }, { base: "/x", pattern: "**", negated: false }]);
});

test("Tailwind 3 con su plugin y las rutas de su configuración desde la carpeta del proyecto", async () => {
  const p = project({
    ...pkg("tailwindcss", "3.4.0", { main: "lib/index.js" }),
    "node_modules/tailwindcss/lib/index.js": "module.exports = (config) => ({ postcssPlugin: 'tw', Once(root, { Declaration, Rule }) { root.removeAll(); root.append({ selector: '.c', nodes: [] }); root.first.append({ prop: 'content', value: JSON.stringify(config) }); } });",
    "node_modules/tailwindcss/loadConfig.js": "module.exports = (path) => require(path);",
    "tailwind.config.js": 'module.exports = { content: ["./src/**/*.tsx", "!./src/no.tsx"], theme: { a: 1 } };',
  });
  const css = await tailwind("@tailwind utilities;", p);
  const config = JSON.parse(css.match(/content: (.*)\}/s)[1]);
  assert.deepEqual(config, { content: [join(p.root, "src/**/*.tsx"), `!${join(p.root, "src/no.tsx")}`], theme: { a: 1 } });
});

test("dentro del bundle, y con el error del paquete que falta", async () => {
  const code = 'import "./a.css"; import { Composition, registerRoot } from "remotion"; registerRoot(() => <Composition id="T" component={() => <b className="p-2" />} width={10} height={10} fps={30} durationInFrames={1} />);';
  const ok = project({ ...V4, "src/index.jsx": code, "src/a.css": '@import "tailwindcss";' });
  const [info] = await loadProject(ok.entry);
  assert.match(info.css, /p-2/);
  const bad = project({ "src/index.jsx": code, "src/a.css": '@import "tailwindcss";' });
  await assert.rejects(loadProject(bad.entry), /npm install tailwindcss/);
  assert.equal(bundledCss("/nope/bundle.mjs"), "");
});

test("dice qué hojas y qué configuración ha leído, y lo que importa la configuración", async () => {
  const seen = async (files, css) => {
    const p = project(files);
    const read = new Set();
    await tailwind(css, { ...p, read: (f) => read.add(f) });
    return [...read].filter((f) => !f.includes("node_modules")).map((f) => f.slice(p.root.length + 1)).sort();
  };
  const four = { ...V4, "node_modules/tailwindcss/dist/lib.js": 'export const compile = async (css, o) => { await o.loadStylesheet("./theme.css", o.base); await o.loadModule("./plugin.mjs", o.base); return { root: "none", sources: [], build: () => "" }; };' };
  assert.deepEqual(await seen({ ...four, "src/theme.css": "", "src/plugin.mjs": "export default 1;" }, '@import "tailwindcss";'), ["src/plugin.mjs", "src/theme.css"]);
  const three = {
    ...pkg("tailwindcss", "3.4.1", { main: "i.js" }),
    "node_modules/tailwindcss/i.js": 'module.exports = () => ({ postcssPlugin: "tw", Once() {} });',
    "node_modules/tailwindcss/loadConfig.js": "module.exports = (file) => require(file);",
    "tailwind.config.js": 'module.exports = { theme: require("./src/colors.js") };',
    "src/colors.js": "module.exports = {};",
  };
  assert.deepEqual(await seen(three, "@tailwind utilities;"), ["src/colors.js", "tailwind.config.js"]);
});
