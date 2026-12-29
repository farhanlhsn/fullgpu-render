// `fullgpu bundle <entrada> --out <carpeta>`: una composición lista para una página web. Deja player.js (el reproductor, el SDK y
// la composición, sin dependencias), assets/ con los medios que usa y un index.html de muestra. No necesita GPU ni el motor.
import { build } from "esbuild";
import { copyFileSync, cpSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, extname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { FontFiles } from "./font-files.mjs";
import { givenMedia, mediaCache, mediaPath, setRules } from "./media-cache.mjs";

const ROOT = resolve(fileURLToPath(import.meta.url), "../..");
const PLAYER = join(ROOT, "browser/player");

export const USAGE = `Usage: fullgpu bundle <entry> [CompositionId...] --out <dir> [options]

Makes a folder that plays the composition in a web page, drawn in the visitor's browser with WebGPU:
  player.js    the player and the composition, without dependencies
  assets/      the media and the font files it uses
  index.html   an example page

Options:
  --out <dir>           output folder; its player.js is replaced, and nothing in it is deleted
  --props <json>        input props used to find which media are needed
  --public-dir <dir>    where media paths and staticFile() resolve (alias: --media-root)
  --all-assets          copy the whole public folder, for compositions that choose their media from their props
  --no-minify           keep player.js readable
  --json                print one JSON object on stdout`;

export function parseBundleArgs(argv) {
  const args = { ids: [], minify: true, allAssets: false, json: false };
  const value = (i, name) => {
    if (argv[i] == null || argv[i].startsWith("--")) throw new Error(`${name} needs a value`);
    return argv[i];
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--help" || a === "-h") return { help: true };
    else if (a === "--json") args.json = true;
    else if (a === "--all-assets") args.allAssets = true;
    else if (a === "--no-minify") args.minify = false;
    else if (a === "--out") args.out = value(++i, a);
    else if (a === "--public-dir" || a === "--media-root") args.mediaRoot = value(++i, a);
    else if (a === "--props") {
      try {
        args.props = JSON.parse(value(++i, a));
      } catch {
        throw new Error("--props must be valid JSON");
      }
    } else if (a.startsWith("--")) throw new Error(`Unknown option: ${a}`);
    else if (args.entry == null) args.entry = a;
    else args.ids.push(a);
  }
  if (!args.entry) throw new Error("bundle needs an entry file");
  if (!args.out) throw new Error("bundle needs an output folder: --out <dir>");
  return args;
}

const quoted = (path) => JSON.stringify(path.split(sep).join("/"));

/**
 * Módulo que une el reproductor con la composición. `kind`: "sdk" o "react" (entonces `file` es PROJECT, su código ya empaquetado);
 * `ids`: cuáles entran (vacío: todas).
 */
function entryModule({ file, kind, ids }) {
  const at = (name) => quoted(join(PLAYER, name));
  const own = kind === "sdk"
    ? [`import { sdkEntry } from ${at("compositions.mjs")};`, `import comp from ${quoted(file)};`, `const all = [sdkEntry(comp, ${JSON.stringify(basename(file, extname(file)))})];`]
    : [`import { reactEntry } from ${at("react-composition.mjs")};`, `import { getCompositions, rootRegistered } from ${quoted(join(ROOT, "sdk/react/runtime.mjs"))};`, `import ${quoted(join(ROOT, "sdk/react/stubs.mjs"))};`, `import ${JSON.stringify(PROJECT)};`, `import css from ${JSON.stringify(STYLES)};`, "await rootRegistered(20_000, () => null);", "const all = getCompositions().map((c) => reactEntry({ ...c, css }));"];
  return [
    ...(kind === "react" ? [`import ${JSON.stringify(BASE)};`, `import ${JSON.stringify(FIRST)};`] : []),
    `import { registerCompositions } from ${at("compositions.mjs")};`,
    ...own,
    `const ids = ${JSON.stringify(ids)};`,
    'export const base = new URL("assets/", import.meta.url).href;',
    "export const compositions = ids.length ? all.filter((c) => ids.includes(c.id)) : all;",
    "registerCompositions(compositions, base);",
    `export { FullgpuPlayerElement, definePlayer } from ${at("element.mjs")};`,
    `export { Player } from ${at("player.mjs")};`,
  ].join("\n");
}

const BASE = "fullgpu-base";
const FIRST = "fullgpu-first";
const PROJECT = "fullgpu-project";
const STYLES = "fullgpu-styles";

/** Empaqueta para el navegador: { warnings, bytes, assets }, con los archivos que importan el código y sus hojas de estilos (ver webProject en project.mjs). */
export async function bundleForWeb({ file, kind, ids = [], outfile, minify = true }) {
  const notes = [];
  const [plugins, assets] = [[nodeModules], []];
  if (kind === "react") {
    const { webProject } = await import("./react/project.mjs");
    const project = await webProject(file, { plugins: [nodeModules], note: (w) => notes.push(w) });
    assets.push(...new Map(project.assets.map((a) => [a.name, a])).values());
    plugins.unshift(project.own, {
      name: "fullgpu-project",
      setup(b) {
        b.onResolve({ filter: new RegExp(`^(${BASE}|${FIRST}|${PROJECT}|${STYLES})$`) }, ({ path }) => ({ path, namespace: path }));
        // Antes que el proyecto, que al cargarse ya puede pedir archivos: staticFile() fuera de un componente, el .wasm de Skia...
        b.onLoad({ filter: /./, namespace: BASE }, () => ({ contents: `import { enter } from ${quoted(join(ROOT, "sdk/react/env.mjs"))}; import ${quoted(join(PLAYER, "react-composition.mjs"))}; if (globalThis.document) enter({ mediaRoot: new URL("assets/", import.meta.url).href });`, resolveDir: ROOT, loader: "js" }));
        b.onLoad({ filter: /./, namespace: FIRST }, () => ({ contents: `${project.first}\nexport {};`, resolveDir: ROOT, loader: "js" }));
        b.onLoad({ filter: /./, namespace: STYLES }, () => ({ contents: project.css, loader: "text" }));
        // Con un eval() dentro (lottie-web lo trae) y sin exportar nada, esbuild lo tomaría por CommonJS, que no admite await.
        b.onLoad({ filter: /./, namespace: PROJECT }, () => ({ contents: `${project.code}\nexport {};`, resolveDir: ROOT, loader: "js" }));
      },
    });
  }
  // Lo pide postcss-selector-parser: su versión web mira localStorage, y al renderizar el paquete en Node eso saca un aviso.
  plugins.push({
    name: "fullgpu-deprecate",
    setup(b) {
      b.onResolve({ filter: /^util-deprecate$/ }, ({ path }) => ({ path, namespace: "fullgpu-deprecate" }));
      b.onLoad({ filter: /./, namespace: "fullgpu-deprecate" }, () => ({ contents: "module.exports = (fn) => fn;" }));
    },
  });
  const { warnings, metafile } = await build({
    stdin: { contents: entryModule({ file, kind, ids }), resolveDir: ROOT, sourcefile: "fullgpu-bundle.mjs" },
    outfile,
    bundle: true,
    minify,
    platform: "browser",
    format: "esm",
    target: "es2022",
    jsx: "automatic",
    legalComments: "linked",
    define: { "process.env.NODE_ENV": '"production"' },
    plugins,
    logLevel: "silent",
    metafile: true,
  });
  return { assets, warnings: [...new Set([...notes, ...warnings.map((w) => w.text)])], bytes: Object.entries(metafile.outputs).find(([f]) => f.endsWith(".js"))[1].bytes };
}

/** Un módulo de Node no existe en la web: se dice quién lo pide. */
const nodeModules = {
  name: "fullgpu-node",
  setup(b) {
    b.onResolve({ filter: /^node:/ }, (a) => ({ errors: [{ text: `${a.path} does not exist in a browser (imported from ${a.importer}): the composition must not use Node modules` }] }));
  },
};

/** Los archivos de fuentes que declara una composición, también los que no usa: con otras props puede hacer falta otro peso u otra escritura. */
function fontsOf(comp, mediaRoot) {
  const files = new FontFiles({ mediaRoot });
  return (comp.fonts?.faces ? (comp.fonts.faces() ?? []) : (comp.fonts ?? []))
    .flatMap((f) => f.src)
    .filter((s) => typeof s === "string" && !/^([a-z][a-z\d+.-]+:|\/\/)/i.test(s))
    .map((s) => files.path(files.local(s)))
    .filter((f) => existsSync(f));
}

/**
 * Archivos que usa una composición en todos sus fotogramas: los que pinta y los que abren sus componentes. Los textos se estiman: su
 * tamaño no cambia qué archivos salen. Lo que en la página se lee de otro sitio (una URL) o se decodifica allí no cuenta.
 */
async function usedFiles(info, { kind, mediaRoot, props, estimateText, warn }) {
  const { compile, probeSize, probeDuration } = await import("./compose.mjs");
  const { sizeReader } = await import("./media-size.mjs");
  const { withMetadata } = await import("./api.mjs");
  const at = (src) => mediaPath(mediaRoot, src);
  const size = (src) => (existsSync(at(src)) ? probeSize(at(src)) : { w: 1920, h: 1080 });
  let comp = info.comp;
  let own = info;
  const pages = new Set(); // las de los <iframe>
  const env = await import("./react/env.mjs");
  if (kind === "react") {
    env.enter({ measurer: estimateText });
    ({ info: own, props } = await withMetadata(info, props));
    const { reactComposition } = await import("./react/project.mjs");
    const visit = (src) => {
      const name = src.replace(/[?#].*$/, "");
      if (/^([a-z][\w+.-]*:|\/\/)/i.test(src) || pages.has(name)) return;
      pages.add(name);
      warn(`the page ${name} may use other files: if it does, bundle it with --all-assets`);
    };
    comp = reactComposition(own, { props, warn, pages: { visit }, measure: async (specs) => estimateText(specs), measureNow: estimateText, sourceDuration: (src) => (existsSync(at(src)) ? probeDuration(at(src)) : null), sourceSize: sizeReader(mediaRoot, size) });
  }
  const layout = await compile(comp, { mediaRoot, warn, bitmaps: null, measure: async (specs) => estimateText(specs), probe: async (src) => size(src) });
  const hrefs = (layout.svgs ?? []).flatMap((v) => [...(v.svg ?? "").matchAll(/<image\b[^>]*?\shref=["']([^"']+)["']/g)].map((m) => m[1]));
  const fonts = fontsOf(comp, mediaRoot);
  comp.close?.();
  const drawn = [
    ...layout.streams.map((s) => s.file),
    ...(layout.images ?? []).map((i) => i.file),
    ...(layout.svgs ?? []).flatMap((v) => v.file ?? []),
    ...(layout.fonts ?? []).flatMap((f) => f.file ?? []),
    ...hrefs,
    ...pages,
    ...(layout.audio ? [layout.audio.file, ...(layout.audio.clips ?? []).map((c) => c.file)] : []),
  ].filter((f) => f && !/^data:/i.test(f));
  const cached = givenMedia();
  return [...drawn.map((f) => resolve(isAbsolute(f) ? f : at(f))), ...fonts, ...(kind === "react" ? env.filesRead() : [])].filter((f) => !cached.some((c) => f === c || f.startsWith(c + sep)));
}

const escaped = (s) => String(s).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]);

const MADE_HERE = "<!-- made by fullgpu bundle -->";

export const examplePage = (comps) => `<!doctype html>
${MADE_HERE}
<html lang="en">
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escaped(comps[0].id)}</title>
<style>
  body { margin: 0; padding: 24px; background: #0b1020; color: #e2e8f0; font: 16px/1.5 system-ui, sans-serif; }
  section { max-width: 960px; margin: 0 auto 32px; }
  h2 { font-size: 16px; font-weight: 600; }
  fullgpu-player { border-radius: 12px; max-height: 85vh; }
</style>
<script type="module" src="player.js"></script>
${comps.map((c) => `<section>
  <h2>${escaped(c.id)}</h2>
  <fullgpu-player src="player.js" composition="${escaped(c.id)}" controls>This video needs a browser with WebGPU.</fullgpu-player>
</section>`).join("\n")}
</html>
`;

export async function bundle(args) {
  const { loadEntry, mediaRootFor, estimateText } = await import("./api.mjs");
  const { kind, comps } = await loadEntry(args.entry, { mediaRoot: args.mediaRoot, props: args.props });
  const missing = args.ids.filter((id) => !comps.some((c) => c.id === id));
  if (missing.length) throw new Error(`No composition "${missing[0]}" (found: ${comps.map((c) => c.id).join(", ") || "none"})`);
  const chosen = comps.filter((c) => !args.ids.length || args.ids.includes(c.id));
  if (!chosen.length) throw new Error("The entry registers no composition");

  const out = resolve(args.out);
  const mediaRoot = mediaRootFor(args, kind);
  if ((mediaRoot + sep).startsWith(join(out, "assets") + sep)) throw new Error(`--out ${args.out} would replace the media folder ${mediaRoot}`);
  mkdirSync(out, { recursive: true });
  const note = (w) => warnings.includes(w) || warnings.push(w);
  const { warnings, bytes, assets: imported } = await bundleForWeb({ file: resolve(args.entry), kind, ids: args.ids, outfile: join(out, "player.js"), minify: args.minify });

  const assets = join(out, "assets");
  const copy = (from, name) => {
    mkdirSync(dirname(join(assets, name)), { recursive: true });
    copyFileSync(from, join(assets, name));
  };
  let files = [];
  if (args.allAssets) cpSync(mediaRoot, assets, { recursive: true, filter: (from) => !resolve(from).startsWith(out) && basename(from) !== "node_modules" && basename(from) !== ".git" });
  else {
    // Un archivo de internet que no llega no impide hacer el paquete: lo pide cada página.
    setRules({
      // Las fuentes y las hojas de estilos de la web las pide cada página.
      download: (url, cached, kind) => kind !== "media" ? null : cached().catch((e) => (note(`${e.message}: the page will load it by itself`), join(mediaCache(), "missing"))),
      file() {},
      fetch: (...a) => fetch(...a),
    });
    const used = new Set();
    const { statics } = await import("./react/env.mjs");
    statics.dry = true;
    try {
      for (const info of chosen) for (const f of await usedFiles(info, { kind, mediaRoot, props: args.props, estimateText, warn: note })) used.add(f);
    } finally {
      setRules(null);
      statics.dry = false;
    }
    for (const a of imported) used.delete(a.file);
    for (const from of [...used].sort()) {
      const f = relative(mediaRoot, from).split(sep).join("/");
      if (!from.startsWith(mediaRoot + sep)) note(`${f} is outside the media folder: copy it by hand`);
      else if (!existsSync(from)) note(`missing media: ${f} (looked in ${mediaRoot})`);
      else copy(from, f), files.push(f);
    }
  }
  for (const { file, name } of imported) {
    copy(file, name);
    files.push(name);
  }
  // La página de muestra no pisa una que haya escrito otro.
  const page = join(out, "index.html");
  if (!existsSync(page) || readFileSync(page, "utf8").includes(MADE_HERE)) writeFileSync(page, examplePage(chosen));
  else warnings.push(`${page} was not made by fullgpu bundle: it is left as it is`);
  const media = files.reduce((n, f) => n + (statSync(join(assets, f), { throwIfNoEntry: false })?.size ?? 0), 0);
  return {
    result: { out: args.out, compositions: chosen.map((c) => c.id), playerBytes: bytes, assets: args.allAssets ? "all" : files, assetBytes: args.allAssets ? null : media, warnings },
    text: `${args.out}: ${chosen.map((c) => c.id).join(", ")}, player.js ${Math.round(bytes / 1024)} kB, ${args.allAssets ? "the whole media folder" : `${files.length} media files (${(media / 1e6).toFixed(1)} MB)`}\nServe the folder over HTTP and open index.html, or use <fullgpu-player src=".../player.js" composition="${chosen[0].id}" controls> in your page.`,
  };
}

/** Orden de la CLI: `argv` es lo que va detrás de `bundle`. Devuelve el código de salida. */
export async function main(argv) {
  const json = argv.includes("--json");
  let args;
  try {
    args = parseBundleArgs(argv);
  } catch (e) {
    if (json) console.log(JSON.stringify({ ok: false, command: "bundle", error: e.message }));
    else console.error(`${e.message}\n\n${USAGE}`);
    return 2;
  }
  if (args.help) return console.log(USAGE), 0;
  try {
    const { result, text } = await bundle(args);
    if (json) console.log(JSON.stringify({ ok: true, command: "bundle", ...result }));
    else {
      for (const w of result.warnings) console.error(`warning: ${w}`);
      console.log(text);
    }
    return 0;
  } catch (e) {
    if (json) console.log(JSON.stringify({ ok: false, command: "bundle", error: e.message }));
    else console.error(`Error: ${e.message}`);
    return 1;
  }
}
