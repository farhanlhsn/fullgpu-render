import { test } from "node:test";
import assert from "node:assert/strict";
import { bullet, isMarker, label, listStyle, numbers } from "./lists.mjs";

test("cómo se escribe cada número", () => {
  const all = (type, ...ns) => ns.map((n) => label(type, n)).join("");
  assert.equal(all("decimal", 1, 10, -2), "1. 10. -2. ");
  assert.equal(all("decimal-leading-zero", 1, 12, -3), "01. 12. -03. ");
  assert.equal(all("lower-alpha", 1, 26, 27, 702, 703), "a. z. aa. zz. aaa. ");
  assert.equal(all("upper-latin", 2), "B. ");
  assert.equal(all("lower-roman", 4, 9, 1994), "iv. ix. mcmxciv. ");
  assert.equal(all("upper-roman", 3, 0), "III. 0. ", "lo que no se puede escribir va en decimal");
  assert.equal(all("lower-greek", 1, 25), "α. αα. ");
  assert.equal(label('"→ "', 7), "→ ");
  assert.deepEqual(["disc", "none", "'-'", "katakana"].map(isMarker), [true, true, true, false]);
});

test("numeración con start, reversed y value", () => {
  const items = (...values) => values.map((value) => ({ value }));
  assert.deepEqual(numbers({}, items(null, null, 9, null)), [1, 2, 9, 10]);
  assert.deepEqual(numbers({ start: 5 }, items(null, null)), [5, 6]);
  assert.deepEqual(numbers({ reversed: true }, items(null, null, null)), [3, 2, 1]);
});

test("list-style en una sola propiedad", () => {
  assert.deepEqual(listStyle("inside square"), { listStyleType: "square", listStylePosition: "inside", listStyleImage: "none" });
  assert.equal(listStyle("none").listStyleType, "none");
  assert.equal(listStyle('"a b" outside').listStyleType, '"a b"');
});

test("medidas de un punto, como en Chrome", () => {
  assert.deepEqual(bullet(29), { size: 10, left: 26, down: 15 });
  assert.deepEqual(bullet(58), { size: 19, left: 45, down: 30 });
});
