// Tests de las cuentas del reproductor que el motor hace en matrix.rs y paint.rs: los mismos números que sus tests.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { drawStruct } from "./draw.mjs";
import { grow, inverse, isAffine, joinClips, matrixOf, NO_TURN, place, projected, turnedBox } from "./geometry.mjs";
import { dashes, paintFields, paintQuad, perimeter } from "./paint.mjs";

const near = (a, b, eps = 1e-3) => assert.ok(a.length === b.length && a.every((v, i) => Math.abs(v - b[i]) < eps), `${a} != ${b}`);
const at = (m, x, y) => {
  const [X, Y, w] = [0, 3, 6].map((i) => m[i] * x + m[i + 1] * y + m[i + 2]);
  return [X / w, Y / w];
};
/** Gira en torno al eje y con perspectiva `d`, visto desde el origen. */
const flip = (deg, d) => [Math.cos((deg * Math.PI) / 180), 0, 0, 0, 1, 0, Math.sin((deg * Math.PI) / 180) / d, 0, 1];

test("una matriz se lee como la de CSS o entera", () => {
  const m = matrixOf([1, 2, 3, 4, 5, 6]);
  assert.deepEqual(at(m, 10, 100), [315, 426]);
  assert.ok(isAffine(m) && !isAffine(flip(30, 100)));
  assert.deepEqual(matrixOf([1, 0, 5, 0, 1, 6, 0, 0, 1]), [1, 0, 5, 0, 1, 6, 0, 0, 1]);
});

test("las matrices se componen con los giros y se invierten", () => {
  const a = [2, 0.5, 10, 0, 1, -4, 0, 0.001, 1];
  const turned = place(place(NO_TURN, { matrix: a }), { rotate: [Math.PI / 2, 10, 0] });
  near(at(turned.m, 20, 0), at(a, 10, 10));
  near(at(inverse(a), ...at(a, 5, 9)), [5, 9]);
  assert.equal(inverse([1, 0, 0, 0, 0, 0, 0, 0, 1]), null);
  // Primero gira `rotate` y luego mueve `matrix`.
  near(at(place(NO_TURN, { matrix: [1, 0, 0, 1, 100, 0], rotate: [Math.PI / 2, 0, 0] }).m, 10, 0), [100, 10]);
});

test("la caja de lo que pasa por detrás de la cámara se corta en ella", () => {
  near(turnedBox(place(NO_TURN, { rotate: [Math.PI / 2, 0, 0] }), [10, 0, 20, 5]), [-5, 10, 0, 30]);
  assert.equal(projected(flip(90, 100), [-300, 0, 150, 10]), null);
  const b = projected([1, 0, 0, 0, 1, 0, 0.01, 0, 1], [-200, 10, 200, 10]);
  assert.ok(b[0] < -9e4 && b[2] === 0 && b[3] > 1e4, `${b}`);
});

test("grow agranda un píxel de pantalla, y de canto no hay nada que agrandar", () => {
  near(grow([0.1, 0, 0, 0, 2, 0, 0, 0, 1], [0, 0, 10, 10]), [10, 0.5]);
  assert.equal(grow(flip(90, 1e6), [0, 0, 10, 10]), null);
});

test("dos recortes se juntan si están en la misma matriz, aunque no sea el mismo objeto", () => {
  const clip = (x, m) => ({ rect: [x, 0, 100, 100], radius: 0, turn: { ...NO_TURN, m } });
  assert.deepEqual(joinClips(clip(0, flip(30, 100)), clip(50, flip(30, 100))).rect, [50, 0, 50, 100]);
  assert.equal(joinClips(clip(0, flip(30, 100)), clip(50, flip(31, 100))), null);
  assert.equal(joinClips(clip(0, flip(30, 100)), clip(50, null)), null);
});

test("las rayas llenan el lado con un número entero", () => {
  assert.deepEqual(dashes("dashed", 10, 130, false), [20, 27.5]);
  const [dash, period] = dashes("dotted", 10, 100, false);
  assert.deepEqual([dash, (100 - dash) / period], [10, 5]);
  const turns = 100 / dashes("dashed", 4, 100, true)[1];
  assert.ok(Math.abs(turns - Math.round(turns)) < 1e-9, "vuelta entera");
  assert.equal(dashes("dashed", 10, 15, false)[0], 15);
  assert.ok(Math.abs(perimeter([0, 0, 20, 20], Array(4).fill([10, 10])) - 20 * Math.PI) < 1e-3);
});

test("los campos de una caja son los de PaintUniform y caben en struct Paint", () => {
  const struct = drawStruct(readFileSync(new URL("../../shaders/paint.wgsl", import.meta.url), "utf8"), "Paint");
  const rect = [0, 0, 100, 50];
  const border = { widths: [4, 4, 4, 4], colors: Array(4).fill([1, 0, 0, 0.5]), styles: Array(4).fill("dashed") };
  const all = [
    paintFields({ gradient: { kind: "linear", angle: Math.PI / 2, stops: [[0, 1, 1, 1, 0.5], [1, 0, 0, 0, 1]] } }, rect, rect),
    paintFields({ radii: Array(4).fill([10, 10]), border }, rect, rect),
    paintFields({ under: border }, rect, rect, [1, 2, 3, 4]),
    paintFields({ shadow: { sigma: 3, hole: [1, 1, 98, 48], inset: true } }, rect, rect),
  ];
  for (const fields of all) {
    for (const [name, v] of Object.entries(fields)) {
      assert.ok(struct.fields[name], `struct Paint no tiene ${name}`);
      assert.ok(v.length <= struct.fields[name].size && [...v].every(Number.isFinite), `${name}: ${v}`);
    }
  }
  const [line, dashed, covered, inner] = all;
  near(line.geo, [0, 25, 100, 25]);
  assert.deepEqual([line.mode, line.at, line.stops.slice(0, 4)], [[0, 1, 2, 0], [0, 1], [0.5, 0.5, 0.5, 0.5]]);
  assert.deepEqual([dashed.mode[0], dashed.hole, dashed.hole_x, dashed.ring.length], [1, [4, 4, 92, 42], [6, 6, 6, 6], 2]);
  assert.deepEqual([covered.mode[0], covered.ring, covered.art], [4, undefined, [1, 2, 3, 4]]);
  assert.deepEqual([inner.mode[0], inner.step], [3, [0, 0, 3]]);
  assert.deepEqual(paintQuad({ rect, shadow: { sigma: 3, hole: rect } }), [-10, -10, 120, 70]);
});
