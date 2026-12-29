// Tests de los colores de CSS. Los valores de referencia de lab, oklch... son los de Chrome (getImageData de un canvas).
import { test } from "node:test";
import assert from "node:assert/strict";
import { parseColor, toColor, mix } from "./color.mjs";

const near = (css, rgba, eps = 1) => {
  const c = parseColor(css);
  c.forEach((v, i) => assert.ok(Math.abs(v - rgba[i]) <= (i === 3 ? 0.005 : eps), `${css}: ${c} != ${rgba}`));
};

test("nombres de CSS, sin distinguir mayúsculas", () => {
  assert.deepEqual(parseColor("pink"), [255, 192, 203, 1]);
  assert.deepEqual(parseColor(" RebeccaPurple "), [102, 51, 153, 1]);
  assert.deepEqual(parseColor("transparent"), [0, 0, 0, 0]);
});

test("hexadecimal de 3, 4, 6 y 8 cifras", () => {
  assert.deepEqual(parseColor("#f00"), [255, 0, 0, 1]);
  assert.deepEqual(parseColor("#F008"), [255, 0, 0, 0x88 / 255]);
  assert.deepEqual(parseColor("#11223380"), [17, 34, 51, 0x80 / 255]);
  assert.equal(toColor("#12"), null);
  assert.equal(toColor("#12345g"), null);
});

test("rgb() con comas, con espacios, en % y con alfa", () => {
  assert.deepEqual(parseColor("rgba(31,31,31,0.28)"), [31, 31, 31, 0.28]);
  assert.deepEqual(parseColor("rgb(10 20 30 / 50%)"), [10, 20, 30, 0.5]);
  assert.deepEqual(parseColor("rgb(100%, 0%, 50%)"), [255, 0, 127.5, 1]);
  assert.deepEqual(parseColor("rgb(300 -5 none)"), [255, 0, 0, 1]);
  assert.deepEqual(parseColor("rgba(12.5, 0, 0, .5)"), [12.5, 0, 0, 0.5]);
});

test("hsl y hwb, con unidades de ángulo", () => {
  assert.deepEqual(parseColor("hsla(120 100% 25% / 0.5)"), [0, 128, 0, 0.5]);
  assert.deepEqual(parseColor("hsl(0.5turn, 100%, 50%)"), [0, 255, 255, 1]);
  assert.deepEqual(parseColor("hwb(0 50% 0%)"), [255, 128, 128, 1]);
  assert.deepEqual(parseColor("hwb(90 80% 80%)"), [128, 128, 128, 1]);
});

test("lab, lch, oklab, oklch y color()", () => {
  near("oklch(0.7 0.15 200)", [0, 185, 195, 1]);
  near("oklch(62.8% 0.2577 29.23)", [255, 0, 0, 1]);
  near("oklab(0.628 0.2249 0.1258 / 0.5)", [255, 0, 0, 0.5]);
  near("lab(54.29 80.8 69.89)", [255, 0, 0, 1]);
  near("lch(54.29 106.84 40.85)", [255, 0, 0, 1]);
  near("color(srgb 0.5 0.25 1 / 0.3)", [128, 64, 255, 0.3]);
  near("color(display-p3 0.5 0.2 0.9)", [138, 44, 238, 1]);
  near("color(srgb-linear 0.2 0.5 0.1)", [124, 188, 89, 1]);
  near("color(xyz-d50 0.3 0.4 0.5)", [62, 186, 208, 1]);
  near("lch(50% 100 280)", [0, 117, 255, 1]);
  near("lab(50% -80 20)", [0, 147, 81, 1]);
});

test("color-mix y currentColor", () => {
  near("color-mix(in srgb, red, blue)", [128, 0, 128, 1]);
  near("color-mix(in srgb, white 25%, black)", [64, 64, 64, 1]);
  near("color-mix(in srgb, red 50%, transparent)", [255, 0, 0, 0.5]);
  near("color-mix(in srgb, red 20%, blue 20%)", [128, 0, 128, 0.4]);
  near("color-mix(in oklab, white, black)", [99, 99, 99, 1]);
  near("color-mix(in hsl, red, blue)", [255, 0, 255, 1]);
  near("color-mix(in hsl longer hue, red, blue)", [0, 255, 0, 1]);
  near("color-mix(in oklch, white, blue)", [115, 163, 255, 1]);
  near("color-mix(in lab, red, lime 30%)", [227, 131, 0, 1]);
  assert.deepEqual(parseColor("currentColor", "tomato"), [255, 99, 71, 1]);
  assert.deepEqual(parseColor("currentcolor"), [0, 0, 0, 1]);
  assert.deepEqual(parseColor("color-mix(in srgb, currentColor 50%, transparent)", "lime"), [0, 255, 0, 0.5]);
  assert.deepEqual(mix([1, 0, 0, 1], [0, 0, 1, 0], 0.5), [1, 0, 0, 0.5]);
});

test("un color que no existe: null, o un error que lo dice", () => {
  for (const bad of ["pinkk", "rgb(1,2)", "rgb(a b c)", "hsl()", "var(--x)", "url(x.png)", "", undefined, "color-mix(in nope, red, blue)"]) assert.equal(toColor(bad), null, String(bad));
  assert.throws(() => parseColor("pinkk"), /unknown color: "pinkk"/);
});
