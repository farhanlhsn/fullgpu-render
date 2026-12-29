// Las fuentes que carga el código de un proyecto: da a `FontFace`, `document.fonts` y los paquetes de fuentes de Remotion, que
// valen los del proyecto, lo que esperan de un navegador.
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));

/** Los que se empaquetan tal cual, con sus subrutas (@remotion/google-fonts/Inter). */
export const FONT_PACKAGES = /^@remotion\/(google-fonts|fonts)(\/|$)/;
const INSIDE = /[\\/]@remotion[\\/](google-fonts|fonts)[\\/]/;

/** Plugin de esbuild. `at`: con qué se importa fonts.mjs desde el código del proyecto, si no es con su ruta (ver webProject en project.mjs). */
export const fontBundle = (at = null) => ({
  name: "fullgpu-fonts",
  setup(b) {
    const OWN = { path: at ?? pathToFileURL(join(HERE, "fonts.mjs")).href, external: true };
    const o = b.initialOptions;
    o.inject = [...(o.inject ?? []), join(HERE, "font-globals.mjs")];
    o.define = { ...o.define, "document.fonts": "fullgpuFonts" };
    b.onResolve({ filter: /^fullgpu:fonts$/ }, () => OWN);
    b.onResolve({ filter: /^remotion\/no-react$/ }, (a) => (INSIDE.test(a.importer) ? OWN : null));
    // No tiene `exports`: esbuild cogería su versión CommonJS, que no puede pedir nuestros módulos.
    b.onResolve({ filter: /^@remotion\/fonts$/ }, async ({ path, pluginData, ...a }) => {
      if (pluginData === OWN) return null;
      const r = await b.resolve(path, { kind: a.kind, importer: a.importer, resolveDir: a.resolveDir, pluginData: OWN });
      if (r.errors.length) return { errors: r.errors };
      const esm = r.path.replace(/cjs([\\/]index)\.js$/, "esm$1.mjs");
      return { path: existsSync(esm) ? esm : r.path };
    });
    // También usan `document` solo; en el resto del proyecto sigue sin existir, que es como se sabe que no hay página.
    b.onLoad({ filter: /[\\/]@remotion[\\/](google-fonts|fonts)[\\/].*\.m?js$/ }, (a) => ({ contents: `const document = { fonts: fullgpuFonts }; ${readFileSync(a.path, "utf8")}`, loader: "js" }));
  },
});
