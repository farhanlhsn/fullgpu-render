// Tests de lo que decide qué texturas hacen falta y a qué tamaño, sin GPU.
import { test } from "node:test";
import assert from "node:assert/strict";
import { needs, namespaced, svgStep, textStep } from "./textures.mjs";

test("los textos se rasterizan a 1, 2, 4... veces, como en el motor", () => {
  assert.deepEqual([0.5, 1, 1.25, 1.3, 2, 2.1, 5, 9000].map(textStep), [1, 1, 1, 2, 2, 4, 8, 1024]);
});

test("los SVG, en escalones de 2^(1/4)", () => {
  assert.deepEqual([1, 1.19, 2, 0.5, 1e9, 0].map(svgStep), [0, 1, 4, -4, 40, -20]);
});

test("needs recorre también los grupos", () => {
  const draws = [{ kind: "text", id: "a" }, { kind: "group", draws: [{ kind: "image", id: "b" }, { kind: "group", draws: [{ kind: "svg", id: "c", scale: 2 }] }] }, { kind: "shape" }];
  assert.deepEqual(needs(draws), { texts: [["a", 1]], images: ["b"], svgs: [["c", 2]] });
});

test("un <svg> sin espacio de nombres lo recibe, y solo una vez", () => {
  assert.equal(namespaced("<svg viewBox='0 0 1 1'/>"), `<svg xmlns="http://www.w3.org/2000/svg" viewBox='0 0 1 1'/>`);
  const own = '<?xml version="1.0"?><svg width="1" xmlns="http://www.w3.org/2000/svg"><svg/></svg>';
  assert.equal(namespaced(own), own);
});
