// @remotion/layout-utils: con un medidor de mentira en el que cada letra mide medio em, y con el motor si está compilado.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { resetEnv, setMeasurer } from "./env.mjs";
import { startMeasurer } from "./measure.mjs";
import { fillTextBox, fitText, fitTextOnNLines, measureText } from "./layout-utils.mjs";

const exe = fileURLToPath(new URL("../../native/target/release/fullgpu-render", import.meta.url)) + (process.platform === "win32" ? ".exe" : "");
const half = (specs) =>
  specs.map(({ text, fontSize, lineHeight, letterSpacing = 0, font = "" }) => {
    const lines = text.split("\n");
    const letter = /Missing/.test(font) && /monospace/.test(font) ? 0.6 : 0.5;
    const high = typeof lineHeight === "number" ? lineHeight : fontSize;
    return { width: Math.max(...lines.map((l) => l.length * (fontSize * letter + letterSpacing))), lines: lines.length, normalLineHeight: fontSize, height: lines.length * high, baseline: fontSize };
  });
const font = { fontFamily: "Any" };
test.beforeEach(() => {
  resetEnv();
  setMeasurer(half);
});

test("measureText mide como el layout, con los estilos de más", () => {
  assert.deepEqual(measureText({ text: "hola", fontSize: 20, ...font }), { width: 40, height: 20 });
  assert.deepEqual(measureText({ text: "a  b\nc", fontSize: "20px", ...font }), { width: 40, height: 40 });
  assert.deepEqual(measureText({ text: "hola", fontSize: 20, letterSpacing: "1px", ...font }), { width: 44, height: 20 });
  assert.deepEqual(measureText({ text: "hola", fontSize: 20, additionalStyles: { padding: "10px", lineHeight: 2, fontSize: 90 }, ...font }), { width: 60, height: 60 });
  assert.deepEqual(measureText({ text: "", fontSize: 20, ...font }), { width: 0, height: 0 });
  assert.throws(() => measureText({ fontSize: 20, ...font }), /needs a text, got undefined/);
});

test("validateFontIsLoaded avisa de la fuente que falta", () => {
  assert.equal(measureText({ text: "hola", fontSize: 20, fontFamily: "Any", validateFontIsLoaded: true }).width, 40);
  assert.throws(() => measureText({ text: "hola", fontSize: 20, fontFamily: "Missing", validateFontIsLoaded: true }), /fontFamily Missing, but that font is not loaded or not installed/);
});

test("fitText da el tamaño con el que el texto ocupa ese ancho", () => {
  assert.deepEqual(fitText({ text: "hola mundo", withinWidth: 300, ...font }), { fontSize: 60 });
});

test("fillTextBox parte en líneas; una palabra que no cabe no ocupa sitio", () => {
  const add = (box, words) => words.map((text) => Object.values(box.add({ text, fontSize: 20, ...font })).map(Number).join(""));
  assert.deepEqual(add(fillTextBox({ maxLines: 2, maxBoxWidth: 60 }), ["uno", " dos", " tres", " x", " y"]), ["00", "01", "10", "00", "10"]);
  assert.deepEqual(add(fillTextBox({ maxLines: 3, maxBoxWidth: 40 }), ["larguísima", "ab", " ", " ", " ", "c"]), ["10", "00", "00", "00", "01", "00"]);
  assert.throws(() => fillTextBox({ maxLines: 0, maxBoxWidth: 40 }), /maxLines must be a positive integer, got 0/);
});

test("fitTextOnNLines da el mayor tamaño que cabe y cómo quedan las líneas", () => {
  assert.deepEqual(fitTextOnNLines({ text: "uno dos tres", maxBoxWidth: 210, maxLines: 2, ...font }), { fontSize: 60, lines: ["uno dos", "tres"] });
  assert.deepEqual(fitTextOnNLines({ text: "uno", maxBoxWidth: 6000, maxLines: 2, ...font }), { fontSize: 2000, lines: ["uno"] });
  assert.deepEqual(fitTextOnNLines({ text: "uno", maxBoxWidth: 6000, maxLines: 2, maxFontSize: 40.5, ...font }), { fontSize: 40.5, lines: ["uno"] });
  assert.deepEqual(fitTextOnNLines({ text: "uno", maxBoxWidth: 0, maxLines: 1, ...font }), { fontSize: 0.1, lines: [] });
});

test("sin nadie que mida, el error lo dice", () => {
  setMeasurer(null);
  assert.throws(() => measureText({ text: "x", fontSize: 20, ...font }), /text can only be measured while fullgpu-render renders a composition/);
});

test("con el motor se mide sin esperar, y da lo mismo que la medida normal", { skip: existsSync(exe) ? false : "motor no compilado (npm run build)" }, async () => {
  const m = startMeasurer(exe);
  const specs = [{ text: "Hola", fontSize: 40 }, { text: "uno dos tres cuatro", fontSize: 40, maxWidth: 120 }];
  assert.deepEqual(m.measureNow(specs), await m.measure(specs));
  assert.throws(() => m.measureNow([{ text: "x", fontSize: "no" }]), /measuring "x"/);
  assert.equal(m.measureNow([specs[0]]).length, 1);
  await m.close();
});
