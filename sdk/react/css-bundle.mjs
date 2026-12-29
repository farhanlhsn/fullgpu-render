// Las hojas de estilos que importa un proyecto: esbuild las junta, en el orden de los import, en un solo CSS al lado del bundle.
// Aquí se compila lo que esbuild no sabe leer (Sass, Tailwind) y se resuelven los archivos que nombran.
import { existsSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, relative, resolve, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { tailwind } from "./tailwind.mjs";

/** Paquete instalado en el proyecto, visto desde uno de sus archivos; null si no está. */
export async function fromProject(name, file) {
  let path;
  try {
    path = createRequire(file).resolve(name);
  } catch {
    return null;
  }
  const mod = await import(pathToFileURL(path).href);
  return mod.default && !Object.keys(mod).some((k) => k !== "default" && k !== "module.exports") ? mod.default : mod;
}

const loaderOf = (path) => (/\.module\.\w+$/.test(path) ? "local-css" : "css");

async function sass(path, read) {
  const lib = (await fromProject("sass", path)) ?? (await fromProject("sass-embedded", path));
  if (!lib) throw new Error(`${relative(process.cwd(), path)} needs the sass package, and the project does not have it: npm install sass`);
  const modules = [];
  for (let d = dirname(path); ; d = dirname(d)) {
    if (existsSync(resolve(d, "node_modules"))) modules.push(resolve(d, "node_modules"));
    if (d === dirname(d)) break;
  }
  const used = (urls) => urls.forEach((url) => url?.protocol === "file:" && read(fileURLToPath(url)));
  const { css, loadedUrls = [] } = await lib.compileAsync(path, { loadPaths: modules, logger: lib.Logger?.silent }).catch((e) => {
    used([e.span?.url]);
    throw e;
  });
  used(loadedUrls);
  return css;
}

/** Carpeta del proyecto de un archivo: la del package.json más cercano. */
function projectRoot(file) {
  for (let d = dirname(file); d !== dirname(d); d = dirname(d)) if (existsSync(resolve(d, "package.json"))) return d;
  return dirname(file);
}

/** Plugin de esbuild para los .css, .scss y .sass. `read(archivo)` oye los que lee, los que importa cada uno y los que nombran. */
export const cssBundle = (read = () => {}) => ({
  name: "fullgpu-css",
  setup(b) {
    const entry = resolve(b.initialOptions.entryPoints[0]);
    const root = projectRoot(entry);
    // Los archivos de dentro de una hoja (imágenes, fuentes) no van al bundle: se quedan con su ruta absoluta.
    b.onResolve({ filter: /./ }, (a) => {
      if (a.kind !== "url-token") return null;
      if (/^([a-z][a-z\d+.-]*:|\/|#)/i.test(a.path)) return { path: a.path, external: true };
      const path = resolve(a.resolveDir, decodeURI(a.path.replace(/[?#].*$/, "")));
      if (existsSync(path)) return read(path), { path: pathToFileURL(path).href, external: true };
      // Como en webpack, un nombre sin ./ puede ser de un paquete.
      return b.resolve(a.path.replace(/^~/, ""), { kind: "require-call", resolveDir: a.resolveDir, importer: a.importer }).then((r) => ({ path: r.errors.length ? pathToFileURL(path).href : pathToFileURL(r.path).href, external: true }));
    });
    b.onResolve({ filter: /^~/ }, (a) => b.resolve(a.path.slice(1), { kind: a.kind, resolveDir: a.resolveDir, importer: a.importer }));
    b.onLoad({ filter: /\.(css|scss|sass)$/ }, async (a) => {
      read(a.path);
      try {
        const css = a.path.endsWith(".css") ? readFileSync(a.path, "utf8") : await sass(a.path, read);
        const contents = (await tailwind(css, { path: a.path, entry, root, read })) ?? css;
        return { contents, loader: loaderOf(a.path), resolveDir: dirname(a.path) };
      } catch (e) {
        return { errors: [{ text: e.message }] };
      }
    });
  },
});

/** Lee las hojas que han salido al lado del bundle, con sus archivos vistos desde la carpeta de los medios; "" si no hay. */
export function bundledCss(outfile, mediaRoot = ".") {
  const path = outfile.replace(/\.mjs$/, ".css");
  if (!existsSync(path)) return "";
  const css = readFileSync(path, "utf8").replace(/\/\*# sourceMappingURL=[^*]*\*\/\s*$/, "");
  rmSync(path);
  const real = (p) => (existsSync(p) ? realpathSync(p) : resolve(p));
  const root = real(mediaRoot);
  return css.replace(/url\((["']?)(file:\/\/[^"')]+)\1\)/g, (_, q, url) => `url("${relative(root, real(fileURLToPath(url))).split(sep).join("/")}")`);
}
