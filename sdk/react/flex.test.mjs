// Tests del reparto de una línea flex. Los números son los de Chrome.
import { test } from "node:test";
import assert from "node:assert/strict";
import { share } from "./flex.mjs";

const item = (base, over) => ({ base, min: 0, max: Infinity, grow: 0, shrink: 1, frame: 0, ...over });

test("un mínimo deja menos sitio a los demás", () => {
  assert.deepEqual(share([item(0, { grow: 1 }), item(0, { grow: 1, min: 107 })], 200), [93, 107]);
  assert.deepEqual(share([item(200, { min: 150 }), item(200), item(200)], 300), [150, 75, 75]);
});

test("un máximo deja más sitio a los demás", () => {
  assert.deepEqual(share([item(0, { grow: 1, max: 50 }), item(0, { grow: 1 }), item(0, { grow: 2 })], 350), [50, 100, 200]);
});

test("encogen según lo que miden sin su padding, y nada baja de su mínimo aunque no quepa", () => {
  assert.deepEqual(share([item(120, { frame: 20 }), item(100)], 120), [70, 50]);
  assert.deepEqual(share([item(120, { min: 120 }), item(100, { shrink: 0 })], 120), [120, 100]);
});

test("factores que suman menos de 1 reparten solo esa parte", () => {
  assert.deepEqual(share([item(100, { grow: 0.25 }), item(100, { grow: 0.25 })], 400), [150, 150]);
  assert.deepEqual(share([item(100), item(100)], 400), [100, 100]);
});

test("el reparto de una línea flex acaba también con un número imposible", () => {
  assert.equal(share([{ base: NaN, min: 0, max: Infinity, grow: 1, shrink: 1, frame: 0 }], 10).length, 1);
});
