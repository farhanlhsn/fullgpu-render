// Las fuentes del proyecto en los lienzos que pinta él. Los de verdad (Skia) necesitan los paquetes de FULLGPU_TEST_PROJECT.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { FontBook } from "../fonts.mjs";
import { isVariable, parseFont, skiaFonts, withFonts } from "./canvas-fonts.mjs";
import { resetEnv, setMeasurer, setWarn } from "./env.mjs";
import { startMeasurer } from "./measure.mjs";

test("parseFont() lee el font de un lienzo", () => {
  assert.deepEqual(parseFont("60px Inter"), { before: "60px", families: ["Inter"], weight: 400, italic: false });
  assert.deepEqual(parseFont(`italic 800 12.5px/1.2 "Open Sans, X", 'B', serif`), { before: "italic 800 12.5px/1.2", families: ["Open Sans, X", "B", "serif"], weight: 800, italic: true });
  assert.deepEqual(parseFont("small-caps bold 2em / 30px Mía"), { before: "small-caps bold 2em / 30px", families: ["Mía"], weight: 700, italic: false });
  assert.equal(parseFont("inherit"), null);
});

/** Un proyecto con estas caras: `files` las da todas si se pide su familia. */
function project(list) {
  const [notes, asked, warnings] = [[], [], []];
  resetEnv();
  setWarn((m) => warnings.push(m));
  const hook = { list, faces: () => hook.list, files: (specs) => (asked.push(...specs), hook.list.filter((f) => specs[0].font.includes(f.family))), note: (s) => notes.push(s) };
  setMeasurer(null, hook);
  return { hook, notes, asked, warnings };
}
function context(reads = () => true) {
  const [made, drawn] = [[], []];
  const napi = { GlobalFonts: { registerFromPath: (...args) => (made.push(args), reads(args[0]) ? {} : null) } };
  const native = function (text) {
    drawn.push([text, this.font]);
    return { width: text.length };
  };
  return { made, drawn, ctx: withFonts({ font: "10px sans-serif", fillText: native, strokeText: native, measureText: native }, napi) };
}

test("un texto de un lienzo 2D usa las fuentes del proyecto, y ctx.font no cambia", () => {
  const { hook, notes, asked } = project([
    { family: "Uno", file: "/f/cirilico.woff2", weight: 700, unicodeRange: "U+0400-045F" },
    { family: "Uno", file: "/f/latin.woff2", weight: 700, unicodeRange: "U+0000-00FF" },
    { family: "Var", file: "/f/var.woff2", weight: [100, 900], style: "italic" },
  ]);
  const { ctx, made, drawn } = context();
  ctx.font = "bold 20px Uno, serif";
  ctx.fillText("hola да", 0, 0);
  assert.equal(ctx.measureText("hola да").width, 7);
  assert.equal(ctx.font, "bold 20px Uno, serif");
  assert.deepEqual(asked, [{ font: `"Uno", "serif"`, weight: 700, italic: false, text: "hola да" }]); // una vez por texto
  // Cada archivo con su nombre, y primero el de las letras latinas.
  assert.deepEqual(made.map(([file, , options]) => [file, options]), [["/f/latin.woff2", { weight: "700", style: "normal" }], ["/f/cirilico.woff2", { weight: "700", style: "normal" }]]);
  const [latin, cyrillic] = made.map(([, name]) => name);
  assert.deepEqual(drawn.map(([, font]) => font), Array(2).fill(`bold 20px "${latin}", "${cyrillic}", Uno, serif`));
  ctx.font = "20px Var";
  ctx.strokeText("x", 0, 0);
  assert.deepEqual(made[2][2], { weight: "100 900", style: "italic" });
  // Si el proyecto carga más fuentes, se vuelve a mirar.
  ctx.font = "20px Dos";
  ctx.fillText("x", 0, 0);
  hook.list = [...hook.list, { family: "Dos", file: "/f/dos.ttf", weight: 400 }];
  ctx.fillText("x", 0, 0);
  assert.deepEqual(drawn.slice(-2).map(([, font]) => /Dos #/.test(font)), [false, true]);
  assert.ok(notes.some((n) => n.font === `"Dos"`));
});

test("una fuente que el lienzo no puede leer avisa, y el texto sale con la siguiente", () => {
  const { warnings } = project([{ family: "Rota", file: "/f/rota.woff2", weight: 400 }]);
  const { ctx, drawn } = context(() => false);
  ctx.font = "20px Rota, serif";
  ctx.fillText("x", 0, 0);
  assert.equal(drawn[0][1], "20px Rota, serif");
  assert.match(warnings.join(), /"Rota" could not be read for a <canvas>/);
});

test("report() avisa de las familias de un <canvas> que no tiene nadie", async () => {
  const warnings = [];
  const cache = mkdtempSync(join(tmpdir(), "fullgpu-test-"));
  const book = new FontBook({ cache, warn: (...told) => warnings.push(told) }).follow([{ family: "Mía", src: new Uint8Array([0, 1, 0, 0]) }]);
  for (const font of [`"Mía"`, `"Nadie", "serif"`, `"sans-serif"`]) book.note({ font, weight: 400, italic: false, text: "x" }, "Title");
  await book.report([], async ([{ families }]) => [{ families: families.map(() => "Liberation Sans") }]);
  assert.deepEqual(warnings, [[`font "Nadie" is not installed and the project does not load it: its texts in a <canvas> are drawn with another font`, "Title"]]);
});

test("files() avisa una vez de lo que un <canvas> no entiende de las fuentes: local() y los ajustes de sus medidas", async () => {
  const dir = mkdtempSync(join(tmpdir(), "fullgpu-test-"));
  writeFileSync(join(dir, "a.ttf"), new Uint8Array([0, 1, 0, 0]));
  const warnings = [];
  const book = new FontBook({ mediaRoot: dir, warn: (m) => warnings.push(m) })
    .add({ family: "Uno", src: "a.ttf", sizeAdjust: "90%", ascentOverride: "80%" })
    .add({ family: "Dos", src: [{ local: "Dos Regular" }, "a.ttf"] })
    .add({ family: "Tres", src: "a.ttf", unicodeRange: "U+0-FF" })
    .add({ family: "Suplente", src: { local: "Arial" }, sizeAdjust: "107%" });
  book.wrap(async ([{ locals }]) => [{ locals: locals.map(() => true) }]);
  const files = async (font) => (await book.files([{ font, weight: 400, italic: false, text: "x" }])).map((f) => f.family);
  assert.deepEqual([await files("Uno"), await files("Uno, serif"), await files("Dos"), await files("Tres, Suplente")], [["Uno"], ["Uno"], [], ["Tres"]]);
  assert.deepEqual(warnings, [
    'the font "Uno" has ascent-override, size-adjust, which a <canvas> ignores: its texts there have the size and the metrics of the file',
    'the font "Dos" is local("Dos Regular"), which does not work in a <canvas>: its texts there are drawn with another font. Load its file instead',
  ]);
});

test("isVariable() mira las tablas de un ttf, un woff y un woff2", () => {
  const plain = (tag) => Buffer.concat([Buffer.from([0, 1, 0, 0, 0, 1, 0, 0, 0, 0, 0, 0]), Buffer.from(tag), Buffer.alloc(12)]);
  assert.deepEqual([plain("fvar"), plain("glyf")].map(isVariable), [true, false]);
  const woff = Buffer.concat([Buffer.from("wOFF"), Buffer.alloc(8), Buffer.from([0, 1]), Buffer.alloc(30), Buffer.from("fvar"), Buffer.alloc(16)]);
  assert.equal(isVariable(woff), true);
  // glyf (10) sin versión lleva dos longitudes, la primera de dos bytes; después, `last`.
  const woff2 = (last) => Buffer.concat([Buffer.from("wOF2"), Buffer.alloc(8), Buffer.from([0, 2]), Buffer.alloc(34), Buffer.from([10, 0x81, 0x10, 0x2f, ...last])]);
  assert.deepEqual([woff2([47, 5]), woff2([63, ...Buffer.from("fvar"), 5]), woff2([1, 47])].map(isVariable), [true, true, false]);
});

const exe = resolve(import.meta.dirname, "../../native/target/release/fullgpu-render");
test("fontsNow() dice sin promesas qué archivos usan unos textos", { skip: existsSync(exe) ? false : "motor no compilado (npm run build)" }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "fullgpu-test-"));
  for (const f of ["a.ttf", "b.ttf"]) writeFileSync(join(dir, f), new Uint8Array([0, 1, 0, 0, 0, 0]));
  const warnings = [];
  const book = new FontBook({ mediaRoot: dir, warn: (m) => warnings.push(m) }).add({ family: "Uno", src: "a.ttf" }).add({ family: "Uno", src: "b.ttf", weight: 700 });
  const m = startMeasurer(exe);
  try {
    const spec = { font: "Uno", weight: 700, italic: false, text: "x" };
    assert.deepEqual(m.fontsNow([spec], book), [{ family: "Uno", file: join(dir, "b.ttf"), weight: 700 }]);
    book.add({ family: "Dos", src: "no-es.woff2" }).add({ family: "Dos", src: "a.ttf", weight: 700 }); // también las que lleguen luego
    assert.deepEqual(m.fontsNow([{ ...spec, font: "Dos" }], book).map((f) => f.file), [join(dir, "a.ttf")]);
    assert.deepEqual(m.fontsNow([{ ...spec, font: "Otra" }], book), []);
    assert.deepEqual(warnings, []);
  } finally {
    await m.close();
  }
});

test("matchFont() y los párrafos de Skia encuentran las fuentes del proyecto", () => {
  const dir = mkdtempSync(join(tmpdir(), "fullgpu-test-"));
  const file = join(dir, "var.ttf");
  writeFileSync(file, Buffer.concat([Buffer.from([0, 1, 0, 0, 0, 1, 0, 0, 0, 0, 0, 0]), Buffer.from("fvar"), Buffer.alloc(12)]));
  const { warnings } = project([{ family: "Var", file, weight: 800 }]);
  const log = [];
  const provider = (...own) => ({ own, countFamilies: () => own.length, getFamilyName: (i) => own[i], registerFont: (_, name) => own.push(name) });
  const Skia = {
    Data: { fromBytes: (b) => b },
    Typeface: { MakeFreeTypeFaceFromData: () => "typeface" },
    TypefaceFontProvider: { Make: () => provider() },
    FontMgr: { System: () => ({ matchFamilyStyle: () => assert.fail("no implementado") }) },
    ParagraphBuilder: {
      Make(style, fonts) {
        if (!fonts) throw new Error("hace falta un proveedor");
        const step = (name) => (...args) => void log.push([name, ...args]);
        return { pushStyle: step("pushStyle"), addText: step("addText"), pop: step("pop"), build: () => ({ fonts }) };
      },
    },
  };
  skiaFonts(Skia);
  assert.equal(Skia.FontMgr.System().matchFamilyStyle("Var", { weight: 800 }), "typeface");
  assert.match(warnings[0], /"Var" is a variable font/);
  assert.throws(() => Skia.FontMgr.System().matchFamilyStyle("Otra", {}), /no implementado/);

  const build = (family, fonts) => Skia.ParagraphBuilder.Make({}, fonts).pushStyle({ fontFamilies: [family], fontStyle: { weight: 800 } }).addText("hola").pop().build();
  assert.deepEqual(build("Var").fonts.own, [file]);
  assert.deepEqual(log[0], ["pushStyle", { fontFamilies: [file], fontStyle: { weight: 800 }, fontVariations: [{ axis: "wght", value: 800 }] }]);
  const mine = provider("Mía");
  build("Var", mine);
  build("Var", mine); // en cada fotograma: no se añade otra vez
  assert.deepEqual(mine.own, ["Mía", file]);
  log.length = 0;
  build("Mía", mine);
  assert.deepEqual(log[0][1].fontFamilies, ["Mía"]); // la de useFonts() no se toca
  assert.throws(() => build("Otra"), /hace falta un proveedor/);
  build("Otra", mine);
  assert.match(warnings[1], /no font called "Otra"/);
});
