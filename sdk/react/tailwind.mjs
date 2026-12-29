// Tailwind en las hojas de un proyecto: las compila el Tailwind que el proyecto tiene instalado (4 o 3), que busca las clases en
// su código, como hacen @remotion/tailwind-v4 y @remotion/tailwind.
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, extname, join, relative, resolve } from "node:path";
import { pathToFileURL } from "node:url";

/** Lo que solo entiende Tailwind. Las demás hojas con @import o @theme pasan por él si está instalado: puede hacer falta dentro. */
const TAILWIND = /@tailwind\s+[\w-]+|@import\s+(url\(\s*)?["']?tailwindcss\b|@apply\b|@(theme|reference|utility|custom-variant)\b/;
const MAYBE = /@(import|reference|theme|variant|config|plugin|apply|tailwind)\b/;

/** Ruta de un paquete visto desde un archivo del proyecto, a través de otros si no está a mano (pnpm); null si no está. */
export function find(file, ...chain) {
  let from = file;
  for (const name of chain) {
    try {
      from = createRequire(from).resolve(name);
    } catch {
      return null;
    }
  }
  return from;
}
const findAny = (file, name, through) => find(file, name) ?? through.reduce((got, chain) => got ?? find(file, ...chain, name), null);
const load = async (path) => {
  // @tailwindcss/node usa module.register(), que Node avisa como obsoleto: no es cosa del proyecto.
  const quiet = process.noDeprecation;
  process.noDeprecation = true;
  try {
    const mod = await import(pathToFileURL(path).href);
    return mod.default && typeof mod.default !== "string" && !("compile" in mod) && !("Scanner" in mod) ? mod.default : mod;
  } finally {
    process.noDeprecation = quiet;
  }
};

function versionOf(path) {
  for (let d = dirname(path); d !== dirname(d); d = dirname(d)) {
    const file = join(d, "package.json");
    if (!existsSync(file)) continue;
    const { name, version } = JSON.parse(readFileSync(file, "utf8"));
    if (name === "tailwindcss") return version;
  }
  return "0";
}

const BY_V4 = [["@remotion/tailwind-v4"], ["@tailwindcss/webpack"], ["@remotion/tailwind-v4", "@tailwindcss/webpack"], ["@tailwindcss/postcss"], ["@tailwindcss/vite"], ["@tailwindcss/cli"]];

/**
 * CSS de una hoja una vez compilada, o null si no tiene nada de Tailwind. `path`: su archivo; `entry`: el punto de entrada del
 * proyecto, desde donde se buscan los paquetes; `root`: su carpeta, donde se buscan las clases. `read(archivo)` oye las hojas y
 * la configuración que se leen; no el código donde se buscan las clases, que si se usa ya es del bundle.
 */
export async function tailwind(css, { path, entry, root, read }) {
  if (!MAYBE.test(css)) return null;
  const lib = findAny(entry, "tailwindcss", BY_V4) ?? find(entry, "@remotion/tailwind", "tailwindcss");
  if (!lib) {
    if (!TAILWIND.test(css)) return null;
    throw new Error(`${relative(process.cwd(), path)} uses Tailwind, and the project does not have it: npm install tailwindcss`);
  }
  const major = parseInt(versionOf(lib));
  if (major < 4) return TAILWIND.test(css) ? v3(css, { path, root, lib, read }) : null;
  const node = findAny(entry, "@tailwindcss/node", BY_V4);
  const oxide = findAny(entry, "@tailwindcss/oxide", BY_V4);
  return node && oxide ? v4(css, { path, root, node, oxide, read }) : alone(css, { path, root, lib, read });
}

// ---------- Tailwind 4 ----------

/** Con @tailwindcss/node y @tailwindcss/oxide, los que usa su plugin de webpack. */
async function v4(css, { path, root, node, oxide, read }) {
  const { compile, Polyfills } = await load(node);
  const { Scanner } = await load(oxide);
  // Sin los apaños para navegadores viejos: aquí @property y color-mix() valen.
  const compiler = await compile(css, { from: path, base: dirname(path), shouldRewriteUrls: true, onDependency: (file) => read?.(file), polyfills: Polyfills?.None ?? 0 });
  const own = compiler.root === "none" ? [] : compiler.root == null ? [{ base: root, pattern: "**/*", negated: false }] : [{ ...compiler.root, negated: false }];
  return compiler.build(new Scanner({ sources: [...own, ...compiler.sources] }).scan());
}

const SOURCES = /\.(jsx?|tsx?|mjs|cjs|mts|cts|mdx?|html?|vue|svelte|astro)$/;

/** Trozos del código de una carpeta que pueden ser clases. Lo que no lo sea, Tailwind no lo reconoce. */
function words(dir, out = new Set()) {
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    if (e.name === "node_modules" || e.name.startsWith(".")) continue;
    const path = join(dir, e.name);
    if (e.isDirectory()) words(path, out);
    else if (SOURCES.test(e.name)) for (const w of readFileSync(path, "utf8").split(/[\s"'`]+/)) if (w && w.length < 200) out.add(w);
  }
  return out;
}

/** Solo con el paquete tailwindcss: sus archivos y sus clases se buscan aquí. */
async function alone(css, { path, root, lib, read }) {
  const { compile } = await load(lib);
  const at = (id, base, ends) => {
    if (/^(\.|\/)/.test(id)) return ends.map((e) => resolve(base, id + e)).find((p) => existsSync(p)) ?? resolve(base, id);
    for (const e of ends) {
      const p = find(join(base, "x.js"), id + e) ?? find(lib, id + e);
      if (p && (extname(p) !== ".js" || !ends.includes(".css"))) return p;
    }
    // Su hoja principal solo está en la condición "style" de exports, que Node no mira.
    const [name, ...rest] = id.split("/");
    if (name === "tailwindcss") return join(dirname(lib), "..", rest.length ? `${rest.join("/").replace(/\.css$/, "")}.css` : "index.css");
    throw new Error(`${relative(process.cwd(), path)}: cannot find ${id}`);
  };
  const compiler = await compile(css, {
    from: path,
    base: dirname(path),
    loadStylesheet: async (id, base) => {
      const p = at(id, base, ["", ".css"]);
      read?.(p);
      return { path: p, base: dirname(p), content: readFileSync(p, "utf8") };
    },
    loadModule: async (id, base) => {
      const p = at(id, base, ["", ".js", ".mjs", ".ts"]);
      read?.(p);
      const mod = await import(pathToFileURL(p).href);
      return { path: p, base: dirname(p), module: mod.default ?? mod };
    },
  });
  const from = compiler.root === "none" ? null : compiler.root == null ? root : resolve(compiler.root.base, compiler.root.pattern.replace(/\/?\*.*$/, ""));
  const found = from && existsSync(from) ? words(from) : new Set();
  for (const s of compiler.sources ?? []) {
    const dir = resolve(s.base, s.pattern.replace(/\/?\*.*$/, ""));
    if (!s.negated && existsSync(dir)) for (const w of words(dir)) found.add(w);
  }
  return compiler.build([...found]);
}

// ---------- Tailwind 3 ----------

/** Un archivo de configuración y los del proyecto que importa. */
async function sourcesOf(file) {
  const { build } = await import("esbuild");
  const { metafile } = await build({ entryPoints: [file], bundle: true, write: false, metafile: true, platform: "node", packages: "external", logLevel: "silent" }).catch(() => ({}));
  return [file, ...Object.keys(metafile?.inputs ?? {}).map((f) => resolve(f))];
}

const CONFIGS = ["js", "cjs", "mjs", "ts", "cts", "mts"].map((e) => `tailwind.config.${e}`);

/** Con su plugin de PostCSS y el tailwind.config.js de la carpeta del proyecto. */
async function v3(css, { path, root, lib, read }) {
  const { default: postcss } = await import("postcss");
  const plugin = await load(lib);
  const file = CONFIGS.map((c) => join(root, c)).find((c) => existsSync(c));
  if (file && read) (await sourcesOf(file)).forEach(read);
  const loaded = file ? (await load(find(lib, "tailwindcss/loadConfig") ?? join(dirname(lib), "../loadConfig.js")))(file) : {};
  const config = loaded.default ?? loaded;
  // Las rutas de `content` son de la carpeta del proyecto, no de donde se lance la orden.
  const fix = (f) => (typeof f !== "string" ? f : f.startsWith("!") ? `!${resolve(root, f.slice(1))}` : resolve(root, f));
  const { content = ["./src/**/*.{js,jsx,ts,tsx,mdx}"] } = config;
  const files = (Array.isArray(content) ? content : content.files).map(fix);
  const { css: out } = await postcss([plugin({ ...config, content: Array.isArray(content) ? files : { ...content, relative: false, files } })]).process(css, { from: path });
  return out;
}
