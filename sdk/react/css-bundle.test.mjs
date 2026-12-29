// Las hojas de estilos de un proyecto, desde sus import hasta los nodos del SDK.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { compile } from "../compose.mjs";
import { loadProject, reactComposition } from "./project.mjs";

const measure = async (specs) => specs.map((s) => ({ width: (typeof s.text === "string" ? s.text : "").length * s.fontSize * 0.5, lines: 1, normalLineHeight: s.fontSize * 1.25 }));

/** Escribe un proyecto con una composición de 640x360 cuyo contenido es `jsx`, y la compila. */
export async function render(files, jsx, { head = "", mediaRoot } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "fullgpu-css-"));
  for (const [name, text] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, name)), { recursive: true });
    writeFileSync(join(dir, name), text);
  }
  writeFileSync(join(dir, "index.jsx"), `import { AbsoluteFill, Composition, Img, Sequence, registerRoot } from "remotion";\n${head}\nregisterRoot(() => <Composition id="C" component={() => (${jsx})} durationInFrames={1} fps={30} width={640} height={360} />);`);
  const [info] = await loadProject(join(dir, "index.jsx"), { mediaRoot: mediaRoot ?? dir });
  const warnings = new Set();
  const out = await compile(reactComposition(info, { measure, warn: (m) => warnings.add(m) }), { probe: async () => ({ w: 100, h: 100 }) });
  return { ...out, draws: out.frames[0].draws, warnings: [...warnings], css: info.css };
}

test("un .css importado, con @import, un módulo y un <style>", async () => {
  const files = {
    "a.css": '@import "./base.css"; .box { width: 100px; height: calc(var(--h) * 2); background: red; }',
    "base.css": ":root { --h: 20px } .box { width: 1px; position: absolute; left: 10px; top: 5px }",
    "m.module.css": ".box { position: absolute; width: 30px; height: 30px; background: #00ff00 }",
  };
  const { draws, warnings } = await render(files, '<><style>{".box { left: 50px }"}</style><div className="box" /><div className={m.box} /></>', { head: 'import "./a.css"; import m from "./m.module.css";' });
  assert.deepEqual(warnings, []);
  assert.equal(draws.length, 2);
  assert.deepEqual(draws[0].rect, [50, 5, 100, 40]);
  assert.deepEqual(draws[1].rect.slice(2), [30, 30]);
});

test("AbsoluteFill deja mandar a las clases que dicen lo mismo que él", async () => {
  const files = { "a.css": ".w-20{width:80px} .h-10{height:40px} .inset-4{inset:16px} .flex-row{flex-direction:row} .i{width:10px;height:10px;background:blue}" };
  const { draws } = await render(files, '<AbsoluteFill className="w-20 h-10 inset-4 flex-row" style={{ background: "red" }}><i className="i" style={{ display: "block" }} /><i className="i" style={{ display: "block" }} /></AbsoluteFill>', { head: 'import "./a.css";' });
  assert.deepEqual(draws.map((d) => d.rect), [[16, 16, 80, 40], [16, 16, 10, 10], [26, 16, 10, 10]]);
});

test("Sequence e Img aceptan className", async () => {
  const files = { "a.css": ".s{padding:20px} .img{width:50px;height:60px}", "x.png": "" };
  const { draws } = await render(files, '<Sequence className="s"><Img className="img" src="x.png" /></Sequence>', { head: 'import "./a.css";' });
  assert.deepEqual(draws[0].quad, [20, 20, 50, 60]);
});

test("la página da su letra, su color y su fondo a la composición", async () => {
  const { draws, scene } = await render({ "a.css": "body{font-family:Georgia;font-size:30px;color:#ff0000;background:#0000ff}" }, "<div>hola</div>", { head: 'import "./a.css";' });
  assert.deepEqual(draws[0].rect, [0, 0, 640, 360]);
  assert.equal(scene.texts[0].fontSize, 30);
  assert.equal(scene.texts[0].font, "Georgia");
});

test("::marker cambia la letra y el color de las marcas, y no el resto", async () => {
  const page = '<div><ul style={{ margin: 0 }}><li>a</li></ul><ol className="in" style={{ margin: 0 }}><li>b</li></ol><ol style={{ margin: 0 }}><li>c</li></ol></div>';
  const { scene, draws, warnings } = await render({ "a.css": ".in{list-style-position:inside} li::marker, div::marker{color:#ff0000;font-weight:700;font-size:2em}" }, page, { head: 'import "./a.css";' });
  assert.deepEqual(draws[0].color, [1, 0, 0, 1]);
  const looks = scene.texts.map((t) => [t.text, t.color.slice(0, 7), t.weight, t.fontSize]);
  assert.deepEqual([looks[0], ...looks.slice(2)], [["a", "#000000", 400, 16], ["1. ", "#ff0000", 700, 32], ["c", "#000000", 400, 16]]);
  const { text, spans: [mark] } = scene.texts[1];
  assert.deepEqual([text, mark.text, mark.color.slice(0, 7), mark.weight, mark.fontSize], ["1. b", "1. ", "#ff0000", 700, 32]);
  assert.deepEqual(warnings, []);
  const odd = await render({ "a.css": "li::marker{content:'-';background:red}" }, "<ul><li>a</li></ul>", { head: 'import "./a.css";' });
  assert.equal(odd.warnings.length, 2, odd.warnings.join("; "));
});

test("los archivos de una hoja se ven desde la carpeta de los medios", async () => {
  const { css } = await render({ "s/a.css": ".a{background:url(./img/x.png)} .b{background:url('/public/y.png')} .c{background:url(data:image/png;base64,AA==)}", "s/img/x.png": "" }, "<div />", { head: 'import "./s/a.css";' });
  assert.match(css, /url\("s\/img\/x\.png"\)/);
  assert.match(css, /url\("?\/public\/y\.png"?\)/);
  assert.match(css, /url\("?data:image\/png/);
});

test("un .scss sin sass en el proyecto dice qué instalar", async () => {
  await assert.rejects(render({ "a.scss": "$c: red; .a { color: $c }" }, "<div />", { head: 'import "./a.scss";' }), /needs the sass package.*npm install sass/);
});

test("sin hojas ni var() el árbol no se toca", async () => {
  const { css, draws } = await render({}, '<div className="x" style={{ width: 10, height: 10, background: "red" }} />');
  assert.equal(css, "");
  assert.equal(draws.length, 1);
});

test("onBuild cuenta todo lo que se ha leído, también lo que importa una hoja de Sass, y aunque falle", async () => {
  const dir = mkdtempSync(join(tmpdir(), "fullgpu-css-"));
  const put = (name, text) => (mkdirSync(dirname(join(dir, name)), { recursive: true }), writeFileSync(join(dir, name), text));
  put("package.json", "{}");
  put("node_modules/sass/package.json", '{"name":"sass","main":"i.js"}');
  put("node_modules/sass/i.js", `const { pathToFileURL } = require("url"); const { join, dirname } = require("path"); const { readFileSync } = require("fs");
    exports.compileAsync = async (path) => {
      const url = pathToFileURL(join(dirname(path), "parts/_colors.scss"));
      if (readFileSync(url, "utf8") === "mal") throw Object.assign(new Error("expected {"), { span: { url } });
      return { css: ".a{color:red}", loadedUrls: [pathToFileURL(path), url] };
    };`);
  put("src/a.scss", "@use 'parts/colors';");
  put("src/parts/_colors.scss", "$c: red;");
  put("src/b.css", ".b{background:url(./b.png)}");
  put("src/b.png", "");
  put("src/index.jsx", 'import "./a.scss"; import "./b.css"; import { registerRoot } from "remotion"; registerRoot(() => null);');
  const files = async () => {
    let got;
    const error = await loadProject(join(dir, "src/index.jsx"), { mediaRoot: dir, onBuild: (list) => (got = list) }).then(() => null, (e) => e);
    return { got: ["src/a.scss", "src/b.css", "src/b.png", "src/index.jsx", "src/parts/_colors.scss"].filter((f) => got.includes(join(dir, f))), error };
  };
  assert.deepEqual(await files(), { got: ["src/a.scss", "src/b.css", "src/b.png", "src/index.jsx", "src/parts/_colors.scss"], error: null });
  put("src/parts/_colors.scss", "mal");
  const { got, error } = await files();
  assert.match(error.message, /expected \{/);
  assert.ok(got.includes("src/a.scss") && got.includes("src/parts/_colors.scss"), "para recargar cuando se arregle");
});
