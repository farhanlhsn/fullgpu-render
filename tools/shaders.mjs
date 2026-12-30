// Genera browser/player/shaders.mjs con los WGSL que usa el reproductor web: así cualquier empaquetador lo incluye sin saber qué
// es un .wgsl. `npm run shaders` después de tocar shaders/ (un test lo comprueba).
import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const SOURCES = ["compose", "video_external", "video_frame", "effects", "grade", "paint", "transitions", "smooth"];
const OUT = new URL("../browser/player/shaders.mjs", import.meta.url);

/** Sin comentarios ni sangrado, que en la página solo pesan. El comentario con la licencia de quien los escribió va siempre. */
export function slim(wgsl) {
  const [head, ...rest] = wgsl.replace(/\r\n/g, "\n").split("\n\n");
  const licence = /copyright/i.test(head) ? [head] : [];
  const code = (licence.length ? rest : [head, ...rest]).join("\n").split("\n").map((l) => l.replace(/\/\/.*/, "").trim());
  return [...licence, ...code.filter(Boolean), ""].join("\n");
}

export function shadersModule() {
  const all = SOURCES.map((name) => {
    const wgsl = readFileSync(new URL(`../shaders/${name}.wgsl`, import.meta.url), "utf8");
    return `export const ${name} = ${JSON.stringify(slim(wgsl)).replace(/\\n/g, "\\n\\\n")};\n`;
  });
  return `// Generado por tools/shaders.mjs (npm run shaders) a partir de shaders/. No editar a mano.\n${all.join("\n")}`;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) writeFileSync(OUT, shadersModule());
