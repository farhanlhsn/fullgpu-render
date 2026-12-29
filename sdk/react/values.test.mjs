import assert from "node:assert/strict";
import { test } from "node:test";
import { pixels, resolveValue, split, substitute, visible } from "./values.mjs";

const env = { width: 1000, height: 500, fontSize: 20, rootFontSize: 16, color: "#ff0000" };
const r = (v) => resolveValue(v, env);

test("split parte por el primer nivel, sin tocar paréntesis ni textos", () => {
  assert.deepEqual(split("rgba(1, 2, 3), url('a,b') x", ","), ["rgba(1, 2, 3)", "url('a,b') x"]);
  assert.deepEqual(split("1px  calc(1px + 2px) 'a b'", " "), ["1px", "calc(1px + 2px)", "'a b'"]);
});

test("var() con valores de reserva, anidados y sin definir", () => {
  const vars = { "--a": "10px", "--empty": "" };
  const get = (n) => vars[n];
  assert.equal(substitute("var(--a) solid", get), "10px solid");
  assert.equal(substitute("calc(var(--b, 2) * var(--c, var(--a)))", get), "calc(2 * 10px)");
  assert.equal(substitute("var(--b, rgb(1, 2, 3))", get), "rgb(1, 2, 3)");
  assert.equal(substitute("var(--b)", get), null);
  assert.equal(substitute("x var(--empty) y", get), "x  y");
  assert.equal(substitute("var(--b,)", get), "");
});

test("calc y las demás funciones matemáticas", () => {
  assert.equal(r("calc(0.25rem * 4)"), "16px");
  assert.equal(r("calc(100% - 2em)"), "calc(100% + -40px)");
  assert.equal(r("calc(100% / 3 * 2)"), "66.66667%");
  assert.equal(r("calc(1.5 / 1)"), "1.5");
  assert.equal(r("min(10vw, 80px)"), "80px");
  assert.equal(r("clamp(1rem, 5vw, 3rem)"), "48px");
  assert.equal(r("clamp(1rem, 100%, 3rem)"), "clamp(1rem, 100%, 3rem)");
  assert.equal(r("calc(-1 * (2px + 3px))"), "-5px");
  assert.equal(r("calc(infinity * 1px)"), "10000000px");
  assert.equal(r("rotate(calc(1turn / 4))"), "rotate(90deg)");
  assert.equal(r("round(up, 11px, 4px)"), "12px");
  assert.equal(r("calc(10px*2 - -3px)"), "23px");
});

test("unidades de la ventana y absolutas a px", () => {
  assert.equal(r("10vw 50vh 1in"), "100px 250px 96px");
  assert.equal(r("2rem"), "2rem");
  assert.equal(resolveValue("2rem", { ...env, rootFontSize: 10 }), "20px");
  assert.equal(pixels("1.5em", env), 30);
  assert.equal(pixels("50%", env), null);
});

test("colores modernos a rgba()", () => {
  assert.equal(r("oklch(63.7% 0.237 25.331)"), "rgba(251, 44, 54, 1)"); // red-500 de Tailwind
  assert.equal(r("oklch(0.623 0.214 259.815)"), "rgba(43, 127, 255, 1)"); // blue-500
  assert.equal(r("color-mix(in oklab, #ffffff 50%, transparent)"), "rgba(255, 255, 255, 0.5)");
  assert.equal(r("color-mix(in srgb, red, blue)"), "rgba(128, 0, 128, 1)");
  assert.equal(r("1px solid currentcolor"), "1px solid #ff0000");
  assert.equal(r("rgb(1 2 3 / 50%)"), "rgba(1, 2, 3, 0.5)");
  assert.equal(r("lab(50% 40 59.5)").startsWith("rgba("), true);
  assert.equal(visible("transparent"), false);
  assert.equal(visible("#0000"), false);
  assert.equal(visible("red"), true);
});

test("un degradado en oklab lleva paradas entre medias", () => {
  const g = r("linear-gradient(to right in oklab, red 0%, blue 100%)");
  assert.match(g, /^linear-gradient\(to right, red 0%, rgba\(/);
  assert.equal(split(g.slice(g.indexOf("(") + 1, -1), ",").length, 10);
  assert.equal(r("linear-gradient(90deg, red, blue)"), "linear-gradient(90deg, red, blue)");
});

test("mezclas por el tono: oklch y hsl, por el lado que se pida", () => {
  assert.equal(r("color-mix(in hsl, #ff0000, #00ff00)"), "rgba(255, 255, 0, 1)");
  assert.equal(r("color-mix(in hsl longer hue, #ff0000, #00ff00)"), "rgba(0, 0, 255, 1)");
  assert.equal(r("color-mix(in hsl, red, white)").startsWith("rgba("), true);
  const g = r("linear-gradient(in hsl, #ff0000, #00ff00)");
  assert.match(g, /rgba\(255, 255, 0, 1\) 50%/);
});
