// Tests de `fullgpu bundle`: argumentos, página de muestra y el paquete de verdad. Hacer un paquete para el navegador es también la
// prueba de que nada de lo que comparte con la CLI (compose.mjs, sdk/react) ha empezado a usar módulos de Node.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { compileWith, getCompositions, prepare } from "./api.mjs";
import { bitmapStore } from "./bitmap.mjs";
import { blocks } from "../tools/font.mjs";
import { bundle, bundleForWeb, examplePage, parseBundleArgs } from "./bundle.mjs";

const exe = fileURLToPath(new URL(`../native/target/release/fullgpu-render${process.platform === "win32" ? ".exe" : ""}`, import.meta.url));
const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==", "base64");

function folder(t) {
  const dir = mkdtempSync(join(tmpdir(), "fullgpu-bundle-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, "public/img"), { recursive: true });
  for (const f of ["img/logo.png", "unused.png"]) writeFileSync(join(dir, "public", f), PNG);
  return dir;
}
const TSX = `
import { registerRoot, Composition, AbsoluteFill, Img, staticFile, useCurrentFrame } from "remotion";
const Promo = ({ title }: { title: string }) => <AbsoluteFill><Img src={staticFile("img/logo.png")} style={{ width: 20, height: 20 }} /><p style={{ opacity: useCurrentFrame() / 3 }}>{title}</p></AbsoluteFill>;
registerRoot(() => <>
  <Composition id="Promo" component={Promo} width={64} height={36} fps={30} durationInFrames={3} defaultProps={{ title: "Hola" }} />
  <Composition id="Other" component={Promo} width={64} height={36} fps={30} durationInFrames={3} defaultProps={{ title: "Otra" }} />
</>);`;

test("lee los argumentos de bundle y explica lo que falta", () => {
  assert.deepEqual(parseBundleArgs(["a.tsx", "Promo", "--out", "web", "--props", '{"a":1}', "--public-dir", "m", "--all-assets", "--no-minify", "--json"]), { entry: "a.tsx", ids: ["Promo"], out: "web", props: { a: 1 }, mediaRoot: "m", allAssets: true, minify: false, json: true });
  assert.throws(() => parseBundleArgs(["--out", "web"]), /needs an entry file/);
  assert.throws(() => parseBundleArgs(["a.tsx"]), /--out/);
  assert.throws(() => parseBundleArgs(["a.tsx", "--out"]), /needs a value/);
  assert.throws(() => parseBundleArgs(["a.tsx", "--out", "x", "--porps", "{}"]), /Unknown option: --porps/);
});

test("la página de muestra no deja que un id se salga de su atributo", () => {
  assert.ok(!examplePage([{ id: '"><script>' }]).includes('"><script>'));
});

test("un proyecto React queda en player.js, sin módulos de Node, con los medios que usa", async (t) => {
  const dir = folder(t);
  writeFileSync(join(dir, "index.tsx"), TSX);
  const out = join(dir, "web");
  const { result } = await bundle({ entry: join(dir, "index.tsx"), ids: ["Promo"], out, mediaRoot: join(dir, "public"), minify: true });
  assert.deepEqual([result.compositions, result.assets, result.warnings], [["Promo"], ["img/logo.png"], []]);
  assert.ok(existsSync(join(out, "assets/img/logo.png")) && !existsSync(join(out, "assets/unused.png")));
  const js = readFileSync(join(out, "player.js"), "utf8");
  assert.ok(!/from\s*"node:|import\s*"node:|require\("/.test(js));
  assert.match(readFileSync(join(out, "index.html"), "utf8"), /composition="Promo"/);
});

test("los LUT que usa un proyecto van con sus medios", async (t) => {
  const dir = folder(t);
  for (const f of ["public/film.cube", "public/unused.cube", "own.cube"]) writeFileSync(join(dir, f), "LUT_1D_SIZE 2\n0 0 0\n1 1 1\n");
  writeFileSync(join(dir, "index.tsx"), `import own from "./own.cube";\n${TSX.replace("style={{ width: 20", '{...{ grade: [{ lut: staticFile("film.cube") }, { lut: own }] }} $&')}`);
  const { result } = await bundle({ entry: join(dir, "index.tsx"), ids: ["Promo"], out: join(dir, "web"), mediaRoot: join(dir, "public"), minify: true });
  assert.deepEqual([result.assets.map((a) => a.replace(/-[0-9a-f]{8}\./, "-*.")), result.warnings], [["film.cube", "img/logo.png", "imported/own-*.cube"], []]);
});

test("un paquete se renderiza también desde un proyecto CommonJS, que es lo que deja `npm init`", async (t) => {
  const dir = folder(t);
  writeFileSync(join(dir, "package.json"), '{"type":"commonjs"}');
  writeFileSync(join(dir, "index.tsx"), TSX);
  const out = join(dir, "web");
  await bundle({ entry: join(dir, "index.tsx"), ids: ["Promo"], out, mediaRoot: join(dir, "public"), minify: true });
  assert.deepEqual((await getCompositions(out)).map((c) => c.id), ["Promo"]);
});

test("un <iframe>: el paquete lleva su página y avisa de que el reproductor no la dibuja; al renderizarlo, sí", async (t) => {
  const dir = folder(t);
  writeFileSync(join(dir, "public/page.html"), "<!doctype html><body style='background:rgb(1,2,3)'>");
  writeFileSync(join(dir, "index.tsx"), `
import { registerRoot, Composition, IFrame, staticFile } from "remotion";
registerRoot(() => <Composition id="Web" component={() => <IFrame src={staticFile("page.html") + "?a=1"} />} width={64} height={36} fps={30} durationInFrames={3} />);`);
  const out = join(dir, "web");
  const { result } = await bundle({ entry: join(dir, "index.tsx"), ids: [], out, mediaRoot: join(dir, "public"), minify: true });
  assert.deepEqual(result.assets, ["page.html"]);
  assert.equal(result.warnings.length, 2);
  assert.match(result.warnings[0], /^<iframe> is not drawn in the web player.*page\.html/);
  assert.match(result.warnings[1], /page\.html .*--all-assets/);
  const p = await prepare({ entry: out, compositionId: "Web", pages: { find: () => null } }, { download: false });
  await compileWith(p, { bitmaps: bitmapStore({ discard: true }) });
  assert.deepEqual([...p.warnings].filter((w) => /iframe/.test(w)).map((w) => w.slice(0, 46)), ["<iframe>: it needs a browser to draw the page,"]);
});

test("no borra ni pisa lo que ya hubiera en la carpeta", async (t) => {
  const dir = folder(t);
  const out = join(dir, "site");
  mkdirSync(join(out, "assets"), { recursive: true });
  writeFileSync(join(out, "index.html"), "mi página");
  writeFileSync(join(out, "assets/mine.txt"), "mío");
  writeFileSync(join(dir, "video.mjs"), `export default { width: 64, height: 36, fps: 30, durationInFrames: 2, background: "#000000", render: () => [{ type: "image", src: "img/logo.png", x: 0, y: 0, width: 9, height: 9 }, { type: "image", src: "img/none.png", x: 0, y: 0, width: 9, height: 9 }] };`);
  const { result } = await bundle({ entry: join(dir, "video.mjs"), ids: [], out, mediaRoot: join(dir, "public"), minify: true });
  assert.equal(readFileSync(join(out, "index.html"), "utf8"), "mi página");
  assert.equal(readFileSync(join(out, "assets/mine.txt"), "utf8"), "mío");
  assert.deepEqual(result.compositions, ["video"]);
  assert.match(result.warnings.join("\n"), /missing media: img\/none\.png[\s\S]*was not made by fullgpu bundle/);
});

test("una composición que usa Node dice quién lo pide", async (t) => {
  const dir = folder(t);
  writeFileSync(join(dir, "video.mjs"), `import { readFileSync } from "node:fs"; export default { width: 2, height: 2, fps: 30, durationInFrames: 1, render: () => readFileSync("x") };`);
  await assert.rejects(bundleForWeb({ file: join(dir, "video.mjs"), kind: "sdk", outfile: join(dir, "o.js") }), /node:fs does not exist in a browser \(imported from .*video\.mjs\)/);
});

test("una composición que no existe se dice con las que hay", async (t) => {
  const dir = folder(t);
  writeFileSync(join(dir, "index.tsx"), TSX);
  await assert.rejects(bundle({ entry: join(dir, "index.tsx"), ids: ["Nope"], out: join(dir, "web"), mediaRoot: dir }), /No composition "Nope" \(found: Promo, Other\)/);
});

test("un paquete con datos, medios importados, estilos, fuentes y un eval() dentro se renderiza en Node igual que su proyecto", { skip: existsSync(exe) ? false : "motor no compilado (npm run build)" }, async (t) => {
  const dir = folder(t);
  writeFileSync(join(dir, "public/data.json"), '{"title":"Hola"}');
  writeFileSync(join(dir, "photo.png"), PNG);
  writeFileSync(join(dir, "one.cjs"), 'module.exports = eval("1");'); // como lottie-web
  writeFileSync(join(dir, "own.ttf"), blocks(0.5));
  writeFileSync(join(dir, "video.css"), '@font-face { font-family: Own; src: url("./own.ttf"); } .title { font: 20px Own; color: #ff0000; width: var(--w); }');
  writeFileSync(join(dir, "index.tsx"), `
import { useEffect, useState } from "react";
import { registerRoot, Composition, AbsoluteFill, Img, continueRender, delayRender, staticFile } from "remotion";
import { measureText } from "@remotion/layout-utils";
import photo from "./photo.png";
import one from "./one.cjs";
import "./video.css";
const Promo = () => {
  const [data, setData] = useState<any>(null);
  const [handle] = useState(() => delayRender());
  useEffect(() => { fetch(staticFile("data.json")).then((r) => r.json()).then((d) => (setData(d), continueRender(handle))); }, []);
  if (!data) return null;
  const { width } = measureText({ text: data.title, fontFamily: "Arial", fontSize: 20 });
  return <AbsoluteFill><Img src={photo} style={{ width, height: 20 * one }} /><p className="title" style={{ "--w": "50px" } as any}>{data.title}</p></AbsoluteFill>;
};
registerRoot(() => <Composition id="Promo" component={Promo} width={64} height={36} fps={30} durationInFrames={3} />);`);
  const web = join(dir, "web");
  const { result } = await bundle({ entry: join(dir, "index.tsx"), ids: [], out: web, mediaRoot: join(dir, "public"), minify: true });
  assert.deepEqual(result.assets.map((a) => a.replace(/-[0-9a-f]{8}\./, "-*.")), ["data.json", "imported/photo-*.png", "imported/own-*.ttf"]);
  const layout = async (args) => {
    const p = await prepare(args, { download: false });
    const { images, frames, scene, fonts } = await compileWith(p);
    assert.equal(images.length, 1);
    assert.deepEqual([scene.texts[0].color, scene.texts[0].font], ["#ff0000", "Own"]);
    assert.deepEqual([fonts.length, fonts[0].family, readFileSync(resolve(p.mediaRoot, fonts[0].file)).equals(blocks(0.5))], [1, "Own", true]);
    return JSON.stringify({ frames, scene }).replaceAll(images[0].id, "photo");
  };
  assert.equal(await layout({ entry: web }), await layout({ entry: join(dir, "index.tsx"), mediaRoot: join(dir, "public") }));
});
