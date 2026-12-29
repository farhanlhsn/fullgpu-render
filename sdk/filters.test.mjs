// Tests de las funciones de filter: el color que sale de cada una, calculado a mano con la especificación.
import { test } from "node:test";
import assert from "node:assert/strict";
import { onlyBlur, parseFilter, scaleSteps } from "./filters.mjs";

const clamp = (v) => Math.min(1, Math.max(0, v));
/** Aplica los pasos de color a un color 0..255. */
function apply(filter, rgb) {
  const { steps, errors } = parseFilter(filter);
  assert.deepEqual(errors, []);
  const out = steps.reduce((c, { matrix }) => matrix.map(([r, g, b, k]) => clamp(r * c[0] + g * c[1] + b * c[2] + k)), rgb.map((v) => v / 255));
  return out.map((v) => Math.round(v * 255));
}

test("cada función de color", () => {
  const C = [200, 100, 50];
  assert.deepEqual(apply("brightness(1.5)", C), [255, 150, 75]);
  assert.deepEqual(apply("brightness(50%)", C), [100, 50, 25]);
  assert.deepEqual(apply("contrast(2)", C), [255, 73, 0]);
  assert.deepEqual(apply("contrast(0)", C), [128, 128, 128]);
  assert.deepEqual(apply("invert()", C), [55, 155, 205]);
  assert.deepEqual(apply("invert(50%)", C), [128, 128, 128]);
  const gray = Math.round(0.2126 * 200 + 0.7152 * 100 + 0.0722 * 50);
  assert.deepEqual(apply("grayscale(1)", C), [gray, gray, gray]);
  assert.deepEqual(apply("grayscale(7)", C), [gray, gray, gray], "no pasa de 1");
  assert.deepEqual(apply("saturate(0)", C), [118, 118, 118]);
  assert.deepEqual(apply("saturate(1)", C), C);
  assert.deepEqual(apply("sepia(1)", C), [165, 147, 114]);
  assert.deepEqual(apply("hue-rotate(0)", C), C);
  assert.deepEqual(apply("hue-rotate(360deg)", C), C);
  assert.deepEqual(apply("hue-rotate(180deg)", [255, 0, 0]), [0, 109, 109]);
  assert.deepEqual(apply("brightness(2) brightness(0.5)", C), [128, 100, 50], "cada paso se limita a 255");
});

test("blur, opacity y drop-shadow", () => {
  assert.deepEqual(parseFilter("blur(4px) opacity(30%)").steps, [{ kind: "blur", sigma: 4 }, { kind: "opacity", amount: 0.3 }]);
  assert.deepEqual(parseFilter("drop-shadow(1px -2px 3px rgba(255, 0, 0, 0.5))").steps, [{ kind: "shadow", offset: [1, -2], sigma: 3, color: [1, 0, 0, 0.5] }]);
  assert.deepEqual(parseFilter("drop-shadow(#fff 0 .5px)").steps, [{ kind: "shadow", offset: [0, 0.5], sigma: 0, color: [1, 1, 1, 1] }]);
  assert.deepEqual(parseFilter("drop-shadow(1px 1px)", { color: "#0000ff" }).steps[0].color, [0, 0, 1, 1], "sin color, el del texto");
  assert.deepEqual(parseFilter("none").steps, []);
  assert.deepEqual(parseFilter("").steps, []);
});

test("lo que no se entiende se salta y se dice", () => {
  const { steps, errors } = parseFilter("url(#a) blur(2px) brightness(-1) blur(3em) drop-shadow(1px red)");
  assert.deepEqual(steps, [{ kind: "blur", sigma: 2 }]);
  assert.deepEqual(errors.map((e) => e.split(":")[0]), ["filter url(#a)", "filter brightness(-1)", "filter blur(3em)", "filter drop-shadow(1px red)"]);
  assert.throws(() => parseFilter("4px"), /not a list of functions/);
});

test("solo desenfoque y escala", () => {
  assert.equal(onlyBlur(parseFilter("blur(3px) blur(4px)").steps), 5);
  assert.equal(onlyBlur([]), 0);
  assert.equal(onlyBlur(parseFilter("blur(3px) invert()").steps), null);
  assert.deepEqual(scaleSteps(parseFilter("blur(3px) drop-shadow(1px 2px 3px)").steps, 2), [{ kind: "blur", sigma: 6 }, { kind: "shadow", offset: [2, 4], sigma: 6, color: [0, 0, 0, 1] }]);
});
