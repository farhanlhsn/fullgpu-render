import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { compile } from "../compose.mjs";
import { loadProject, reactComposition } from "./project.mjs";

const WOFF2 = Buffer.concat([Buffer.from("wOF2"), Buffer.alloc(40)]);

/** Un proyecto en una carpeta nueva; las rutas que acaban en .woff2 llevan una fuente de mentira. */
function project(files) {
  const dir = mkdtempSync(join(tmpdir(), "fullgpu-react-fonts-"));
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), path.endsWith(".woff2") ? WOFF2 : content);
  }
  return dir;
}

async function layoutOf(dir) {
  const cache = process.env.XDG_CACHE_HOME;
  process.env.XDG_CACHE_HOME = join(dir, "cache");
  try {
    const [info] = await loadProject(join(dir, "src/index.jsx"), { mediaRoot: join(dir, "public") });
    const warnings = [];
    const asked = [];
    const measure = async (specs) => (asked.push(...specs), specs.map((s) => ({ width: 10, lines: 1, normalLineHeight: 12, height: 12, baseline: 10, families: s.families?.map(() => null) })));
    const layout = await compile(reactComposition(info, { measure, warn: (m) => warnings.push(m) }), { mediaRoot: join(dir, "public") });
    return { fonts: layout.fonts ?? [], warnings, asked, texts: layout.scene.texts };
  } finally {
    if (cache == null) delete process.env.XDG_CACHE_HOME;
    else process.env.XDG_CACHE_HOME = cache;
  }
}

const page = (head, body) => `import { AbsoluteFill, Composition, registerRoot, staticFile, delayRender, continueRender } from "remotion";
${head}
const Page = () => <AbsoluteFill>${body}</AbsoluteFill>;
registerRoot(() => <Composition id="P" component={Page} width={200} height={100} fps={30} durationInFrames={1} />);`;

test("un FontFace del proyecto en document.fonts llega al motor, y antes al medidor", async () => {
  const dir = project({
    "public/uno.woff2": "",
    "src/index.jsx": page(
      `const handle = delayRender();
       const face = new FontFace("Uno", \`url(\${staticFile("uno.woff2")}) format("woff2")\`, { weight: "400" });
       face.load().then((f) => { document.fonts.add(f); continueRender(handle); });
       export const hasDocument = typeof document;`,
      `<p style={{ fontFamily: "Uno" }}>hola</p>`
    ),
  });
  const { fonts, asked, warnings } = await layoutOf(dir);
  assert.deepEqual(fonts, [{ family: "Uno", file: "uno.woff2", weight: 400 }]);
  assert.deepEqual(asked.map((s) => s.fonts?.[0].family ?? s.text), ["Uno", "hola"]);
  assert.deepEqual(warnings, []);
});

test("los @font-face de las hojas y de los <style> dan sus fuentes, vistas desde la carpeta de los medios", async () => {
  const dir = project({
    "src/letra.woff2": "",
    "public/otra.woff2": "",
    "src/a.css": `@font-face { font-family: Letra; src: url("./letra.woff2") format("woff2"); font-weight: 100 900 } .l { font-family: Letra }`,
    "src/index.jsx": page(`import "./a.css";`, `<style>{\`@font-face { font-family: Otra; src: url(\${staticFile("otra.woff2")}) }\`}</style><p className="l">a</p><p style={{ fontFamily: "Otra" }}>b</p>`),
  });
  const { fonts } = await layoutOf(dir);
  assert.deepEqual(fonts, [{ family: "Letra", file: "../src/letra.woff2", weight: [100, 900] }, { family: "Otra", file: "otra.woff2", weight: 400 }]);
});

test("@import y <link> a una hoja de fuentes de la web traen las que se usan", async (t) => {
  const hits = [];
  const server = createServer((req, res) => {
    hits.push(req.url);
    if (req.url.startsWith("/css")) return res.end(`@font-face { font-family: "${req.url.slice(5)}"; src: url(/f/400) } @font-face { font-family: "${req.url.slice(5)}"; font-weight: 700; src: url(/f/700) }`);
    res.end(WOFF2);
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  t.after(() => server.close());
  const base = `http://127.0.0.1:${server.address().port}`;
  const dir = project({
    "src/a.css": `@import url("${base}/css?Uno");\n@import url("${base}/css?Nadie");`,
    "src/index.jsx": page(`import "./a.css";`, `<link rel="stylesheet" href="${base}/css?Dos" /><p style={{ fontFamily: "Uno", fontWeight: 700 }}>a</p><p style={{ fontFamily: "Dos" }}>b</p>`),
  });
  const { fonts, warnings } = await layoutOf(dir);
  assert.deepEqual(fonts.map((f) => [f.family, f.weight]), [["Uno", 700], ["Dos", 400]]);
  assert.deepEqual(hits.filter((h) => h.startsWith("/f")).sort(), ["/f/400", "/f/700"]);
  assert.deepEqual(warnings, []);
});

test("los paquetes de fuentes de Remotion se empaquetan y solo se descarga lo que sale", async (t) => {
  const hits = [];
  const server = createServer((req, res) => (hits.push(req.url), res.end(WOFF2)));
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  t.after(() => server.close());
  const base = `http://127.0.0.1:${server.address().port}`;
  // Hace lo mismo que esos paquetes con el navegador y con remotion/no-react.
  const load = `import { continueRender, delayRender } from "remotion";
    import { NoReactInternals } from "remotion/no-react";
    const seen = new WeakMap();
    export const load = (family, url, options, doc = document) => {
      if (typeof FontFace === "undefined") return;
      seen.set(doc, true);
      const handle = delayRender("font", { timeoutInMilliseconds: 60000 });
      const work = NoReactInternals.startFontLoad();
      return NoReactInternals.fetchFontData(url).then((data) => {
        const face = new FontFace(family, data, options);
        return face.load().then(() => { doc.fonts.add(face); NoReactInternals.registerFontFace({ fontData: data }); work.finish(); continueRender(handle); });
      });
    };`;
  const dir = project({
    "public/mia.woff2": "",
    "node_modules/@remotion/google-fonts/package.json": `{ "name": "@remotion/google-fonts", "exports": { "./*": { "import": "./dist/esm/*.mjs", "require": "./dist/cjs/*.js" } } }`,
    "node_modules/@remotion/google-fonts/dist/esm/base.mjs": load,
    "node_modules/@remotion/google-fonts/dist/esm/Lob.mjs": `import { load } from "./base.mjs";
      export const loadFont = () => { for (const w of [400, 700]) for (const [s, r] of [["latin", "U+0-FF"], ["cyr", "U+400-4FF"]]) load("Lob", "${base}/" + w + s, { weight: String(w), style: "normal", unicodeRange: r }); return { fontFamily: "Lob" }; };`,
    "node_modules/@remotion/fonts/package.json": `{ "name": "@remotion/fonts", "main": "dist/cjs/index.js" }`,
    "node_modules/@remotion/fonts/dist/cjs/index.js": `throw new Error("esta no");`,
    "node_modules/@remotion/fonts/dist/esm/index.mjs": `${load}\nexport const loadFont = async ({ family, url, weight }) => load(family, url, { weight, style: undefined });`,
    "src/index.jsx": page(
      `import { loadFont } from "@remotion/google-fonts/Lob";
       import { loadFont as local } from "@remotion/fonts";
       const { fontFamily } = loadFont();
       local({ family: "Mia", url: staticFile("mia.woff2"), weight: "500" });`,
      `<p style={{ fontFamily }}>hola</p><p style={{ fontFamily: "Mia" }}>b</p>`
    ),
  });
  const { fonts, warnings } = await layoutOf(dir);
  assert.deepEqual(fonts.map((f) => [f.family, f.weight, f.unicodeRange]), [["Lob", 400, "U+0-FF"], ["Mia", 500, undefined]]);
  assert.deepEqual(hits, ["/400latin"]);
  assert.deepEqual(warnings, []);
});

test("un proyecto no arrastra las fuentes del anterior", async () => {
  const dir = project({ "src/index.jsx": page("", `<p style={{ fontFamily: "Lob" }}>a</p>`) });
  assert.deepEqual((await layoutOf(dir)).fonts, []);
});
