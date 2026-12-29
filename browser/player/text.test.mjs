// Tests de la parte de los textos que no necesita un navegador: estilos, medidas de CSS, párrafos, cortes y subrayados.
import { test } from "node:test";
import assert from "node:assert/strict";
import { cutLines, familyOf, isStyled, lineBox, ruleOf, runsOf, skipInk, split, stack, strokesOf } from "./text.mjs";

const metrics = () => [0.9, 0.2, 0.05];

test("una lista de familias sin genérica acaba en sans-serif, como en el motor", () => {
  assert.equal(familyOf("Inter"), "Inter, sans-serif");
  assert.equal(familyOf('"Times New Roman", serif'), '"Times New Roman", serif');
  assert.equal(familyOf(), '"Segoe UI", sans-serif');
  assert.equal(familyOf("Noto Serif"), "Noto Serif, sans-serif", "una familia que lleva serif en el nombre no es la genérica");
});

test("distingue los textos que van por el camino sencillo del motor", () => {
  assert.equal(isStyled({ text: "a", fontSize: 10, maxWidth: 5, lineHeight: 12 }), false);
  for (const s of [{ italic: true }, { letterSpacing: 1 }, { normalLineHeight: true }, { spans: [{ text: "a" }] }, { decorations: [{ line: "underline" }] }]) assert.equal(isStyled(s), true);
});

test("cada tramo hereda del texto lo que no dice", () => {
  const spec = { text: "ab", fontSize: 40, color: "#FF000080", weight: 700, letterSpacing: 2, spans: [{ text: "a" }, { text: "b", fontSize: 60, color: "#00FF00", opacity: 0.5, weight: 400, italic: true, lineHeight: 70, letterSpacing: 0 }] };
  const [base, a, b] = runsOf(spec, metrics);
  assert.deepEqual([base.font, a.font], ["normal 700 40px \"Segoe UI\", sans-serif", base.font]);
  assert.equal(b.font, 'italic 400 60px "Segoe UI", sans-serif');
  assert.deepEqual([a.color, b.color], [[255, 0, 0, 128 / 255], [0, 255, 0, 0.5]]);
  assert.deepEqual([base.lineHeight, a.lineHeight, b.lineHeight], [64, 64, 70], "por defecto, 1,6 veces el tamaño");
  assert.deepEqual([a.letterSpacing, b.letterSpacing, b.metrics], [2, 0, [54, 12, 3]]);
  assert.equal(runsOf({ ...spec, normalLineHeight: true }, metrics)[1].lineHeight, null);
  assert.equal(runsOf({ ...spec, maxWidth: 100 }, metrics)[0].lineHeight, 52, "partido en líneas, 1,3");
});

test("la caja de una línea reparte el interlineado como Chrome", () => {
  assert.deepEqual(lineBox([36, 8, 2], null), [37, 9]);
  assert.deepEqual(lineBox([36, 8, 2], 60), [44, 16]);
  assert.deepEqual(lineBox([36, 8, 2], 41), [34, 7]);
});

test("cada línea mide lo que su contenido más alto, huecos incluidos", () => {
  const runs = [{ metrics: [36, 8, 2], lineHeight: null }, { metrics: [54, 13, 2], lineHeight: null }, { hole: [30, 80, 60] }];
  const lines = [[1], [], [0, 2]].map((all) => ({ frags: all.map((run) => ({ run })) }));
  assert.equal(stack(lines, runs), 69 + 46 + 80);
  assert.deepEqual(lines.map((l) => l.base), [55, 69 + 37, 69 + 46 + 60]);
});

test("las líneas de decoración miden lo que las del motor", () => {
  const color = [0, 0, 0, 1];
  assert.deepEqual(ruleOf({ line: "underline" }, 36, 40, color), { line: "underline", color, top: 2, height: 4, gap: 4 });
  assert.deepEqual(ruleOf({ line: "underline", thickness: 2.6, offset: 7.4, color: "#0000FF" }, 36, 40, color), { line: "underline", color: [0, 0, 255, 1], top: 7, height: 3, gap: 2.6 });
  assert.equal(ruleOf({ line: "overline" }, 36, 40, color).top, -40);
  assert.equal(ruleOf({ line: "line-through" }, 36, 40, color).top, -14);
});

test("el subrayado sigue de un trozo a otro y se corta donde cambia o hay un hueco", () => {
  const rule = { line: "underline", top: 2, height: 4, color: [0, 0, 0, 1] };
  const runs = [{ rules: [rule] }, { rules: [{ ...rule }] }, { rules: [], hole: [10, 10, 10] }, { rules: [{ ...rule, top: 9 }] }];
  const frags = [[0, 0, 10], [1, 10, 25], [2, 25, 35], [1, 35, 40], [3, 40, 50]].map(([run, a, b]) => ({ run, cell: [a, b] }));
  assert.deepEqual(strokesOf({ frags }, runs).map(([r, a, b]) => [r.top, a, b]), [[2, 0, 25], [2, 35, 40], [9, 40, 50]]);
});

test("el subrayado deja sitio a los trazos que lo cruzan", () => {
  assert.deepEqual(skipInk([0, 100], [[50, 60], [20, 22]], 4), [[0, 16], [26, 46], [64, 100]]);
  assert.deepEqual(skipInk([0, 100], [[-5, 3], [98, 120]], 2), [[5, 96]]);
  assert.deepEqual(skipInk([0, 10], [[0, 10]], 4), []);
});

test("separa los párrafos y recuerda dónde empieza y acaba cada tramo", () => {
  const p = split([{ run: 1, text: "uno\r\ndos" }, { run: 2, text: " tres\n" }]);
  assert.deepEqual(p.map((l) => l.map((s) => [s.run, s.text, s.first, s.last])), [[[1, "uno", true, false]], [[1, "dos", false, true], [2, " tres", true, false]], []]);
});

test("cutLines encuentra los cortes de línea por mitades, también con letras sin caja", () => {
  const text = "uno dos tres 🎉 cuatro";
  const line = (i) => (i < 4 ? 0 : i < 13 ? 1 : 2);
  let asked = 0;
  const rect = (from) => (asked++, /[\uDC00-\uDFFF]/.test(text[from]) ? null : { y: line(from) * 20 });
  assert.deepEqual(cutLines(text, rect), [[0, 4], [4, 13], [13, text.length]]);
  assert.ok(asked < 40, `${asked} consultas`);
  assert.deepEqual(cutLines("", rect), []);
});
