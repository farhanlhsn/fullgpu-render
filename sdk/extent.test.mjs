// Tests de lo que ocupan unos dibujos y de si se pisan.
import { test } from "node:test";
import assert from "node:assert/strict";
import { extentOf, overlaps } from "./extent.mjs";

const find = (id) => ({ t0: { text: "hola", fontSize: 20, size: [44, 24] }, t1: { text: "hola", fontSize: 20 }, s0: { width: 30, height: 10 } })[id];
const fill = (x, y, w, h, more) => ({ kind: "shape", rect: [x, y, w, h], quad: [x, y, w, h], radius: 0, softness: 1, color: [1, 0, 0, 1], opacity: 1, ...more });
const pair = (a, b) => overlaps([a, b], find);

test("extentOf: formas, textos medidos o a ojo, SVG y grupos recortados o girados", () => {
  assert.deepEqual(extentOf([fill(0, 0, 10, 10), fill(20, 5, 10, 10)], find), [0, 0, 30, 15]);
  assert.deepEqual(extentOf([{ kind: "text", id: "t0", cx: 100, cy: 50, scale: 2 }], find), [56, 26, 144, 74]);
  assert.deepEqual(extentOf([{ kind: "text", id: "t1", cx: 100, cy: 50, scale: 1 }], find), [78, 37, 122, 63]);
  assert.deepEqual(extentOf([{ kind: "svg", id: "s0", x: 1, y: 2, scale: 2 }], find), [1, 2, 61, 22]);
  assert.deepEqual(extentOf([{ kind: "group", clip: { rect: [5, 5, 3, 3], radius: 0 }, draws: [fill(0, 0, 10, 10)] }], find), [5, 5, 8, 8]);
  assert.deepEqual(extentOf([{ kind: "group", rotate: [Math.PI / 2, 0, 0], draws: [fill(0, 0, 10, 4)] }], find).map(Math.round), [-4, 0, 0, 10]);
});

test("overlaps: lo que se toca de lado no se pisa, y lo transparente no cuenta", () => {
  assert.equal(pair(fill(0, 0, 10, 10), fill(10, 0, 10, 10)), false);
  assert.equal(pair(fill(0, 0, 10, 10), fill(9, 0, 10, 10)), true);
  assert.equal(pair(fill(0, 0, 10, 10), fill(9, 20, 10, 10)), false);
  assert.equal(pair(fill(0, 0, 10, 10), fill(2, 2, 5, 5, { color: [0, 0, 0, 0] })), false);
  assert.equal(overlaps([fill(0, 0, 10, 10)], find), false, "uno solo");
  assert.equal(overlaps([{ kind: "text", id: "t0", cx: 0, cy: 0, scale: 1, bg: { color: [0, 0, 0, 1] } }], find), true, "un texto con fondo son dos");
  const row = Array.from({ length: 400 }, (_, i) => fill(i * 10, 0, 10, 10));
  assert.equal(overlaps(row, find), false);
  assert.equal(overlaps([...row, fill(3995, 5, 10, 10)], find), true);
});

test("overlaps: una sombra recortada no pisa su caja, ni un borde lo que hay dentro", () => {
  const box = fill(0, 0, 100, 50, { radius: 10 });
  const shadow = { kind: "shape", rect: [0, 5, 100, 50], quad: [-15, -10, 130, 80], radius: 10, softness: 10, color: [0, 0, 0, 1], opacity: 1 };
  assert.equal(pair({ ...shadow, cutout: [0, 0, 100, 50] }, box), false);
  assert.equal(pair(shadow, box), true, "sin recortar, sí");
  assert.equal(pair({ ...shadow, cutout: [0, 0, 100, 50] }, fill(0, 0, 100, 50)), true, "las esquinas de una caja recta sobresalen de una redonda");
  assert.equal(pair({ ...shadow, cutout: [0, 0, 100, 50] }, fill(105, 0, 20, 20)), true, "la caja de al lado, sí");
  const paint = { kind: "paint", rect: [-5, -5, 110, 60], opacity: 1, color: [0, 0, 0, 1], shadow: { sigma: 5, hole: [0, 0, 100, 50], holeRadii: Array(4).fill([10, 10]) } };
  assert.equal(pair(paint, box), false);
  assert.equal(pair(paint, fill(108, 0, 5, 5)), true, "llega a tres sigmas");
  const stroke = fill(0, 0, 100, 50, { stroke: 3 });
  assert.equal(pair(stroke, box), true, "el borde va encima de su fondo");
  assert.equal(pair(stroke, fill(3, 3, 94, 44)), false);
  assert.equal(pair(stroke, fill(2, 3, 94, 44)), true);
  const sides = { kind: "paint", rect: [0, 0, 100, 50], opacity: 1, border: { widths: [0, 0, 4, 0], colors: [] } };
  assert.equal(pair(sides, fill(0, 0, 100, 46)), false);
  assert.equal(pair(sides, fill(0, 0, 100, 47)), true);
});

test("overlaps: los grupos cuentan enteros por fuera y, si no son una capa, también por dentro", () => {
  const two = [fill(0, 0, 10, 10), fill(5, 5, 10, 10)];
  assert.equal(overlaps([{ kind: "group", rotate: [0.1, 0, 0], draws: two }], find), true);
  assert.equal(overlaps([{ kind: "group", opacity: 0.5, draws: two }], find), false, "una capa ya es un solo dibujo");
  assert.equal(pair({ kind: "group", blur: 4, draws: [fill(0, 0, 10, 10)] }, fill(15, 0, 10, 10)), true, "un desenfoque se sale tres sigmas");
  assert.equal(pair({ kind: "group", filters: [{ kind: "shadow", offset: [20, 0], sigma: 1, color: [0, 0, 0, 1] }], draws: [fill(0, 0, 10, 10)] }, fill(25, 0, 10, 10)), true);
  assert.equal(pair({ kind: "group", filters: [{ kind: "color", matrix: [] }], draws: [fill(0, 0, 10, 10)] }, fill(15, 0, 10, 10)), false);
});

test("un group con matte es un solo dibujo, y no ocupa más que lo que deja ver", () => {
  const group = (matte) => ({ kind: "group", matte, draws: [fill(0, 0, 100, 100), fill(0, 0, 100, 100)] });
  assert.equal(overlaps([group({ draws: [fill(10, 20, 5, 5)] })], find), false);
  assert.deepEqual(extentOf([group({ draws: [fill(10, 20, 5, 5)] })], find), [10, 20, 15, 25]);
  assert.deepEqual(extentOf([group({ draws: [fill(10, 20, 5, 5)], invert: true })], find), [0, 0, 100, 100]);
  assert.equal(extentOf([group({ draws: [] })], find), null);
});
