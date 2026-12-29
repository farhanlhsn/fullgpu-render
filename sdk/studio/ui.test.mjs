// Tests de las partes de la página que no necesitan navegador.
import { test } from "node:test";
import assert from "node:assert/strict";
import { clock } from "./ui/dom.js";
import { changed, guess } from "./ui/props.js";
import { steps } from "./ui/timeline.js";

test("clock escribe minutos, segundos y centésimas sin redondear hacia arriba", () => {
  assert.deepEqual([clock(0, 30), clock(83, 30), clock(90, 30), clock(1859, 30), clock(119, 120)], ["0:00.00", "0:02.76", "0:03.00", "1:01.96", "0:00.99"]);
});

test("las marcas de la regla caen siempre en un fotograma y caben con su número", () => {
  assert.deepEqual(steps(30, 4), { major: 30, minor: 2 });
  assert.deepEqual(steps(25, 20), { major: 5, minor: 1 });
  assert.deepEqual(steps(30, 0.1), { major: 900, minor: 150 });
  for (const fps of [24, 25, 29.97, 30, 60]) {
    for (const width of [0.001, 0.05, 0.7, 3, 12, 80]) {
      const { major, minor } = steps(fps, width);
      assert.ok(Number.isInteger(minor) && major % minor === 0 && major >= minor);
    }
  }
});

test("el formulario adivina el tipo de cada prop y solo manda las que cambian", () => {
  assert.deepEqual(guess({ a: "x", b: "#fff", c: 1, d: true, e: [{ f: 1 }], g: null, h: [] }), {
    type: "object",
    fields: {
      a: { type: "string" }, b: { type: "color" }, c: { type: "number" }, d: { type: "boolean" },
      e: { type: "array", item: { type: "object", fields: { f: { type: "number" } } } }, g: { type: "json" }, h: { type: "json" },
    },
  });
  assert.deepEqual(changed({ a: 1, b: [1, 2], c: "z" }, { a: 1, b: [1], c: "z" }), { b: [1, 2] });
});
