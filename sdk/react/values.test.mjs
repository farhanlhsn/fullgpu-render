import assert from "node:assert/strict";
import { test } from "node:test";
import { evaluate, pixels, resolveValue, split, substitute } from "./values.mjs";

const env = { width: 1000, height: 500, fontSize: 20, rootFontSize: 16 };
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
  assert.equal(r("clamp(1rem, 100%, 3rem)"), "clamp(16px, 100%, 48px)");
  assert.equal(r("calc(-1 * (2px + 3px))"), "-5px");
  assert.equal(r("calc(infinity * 1px)"), "10000000px");
  assert.equal(r("rotate(calc(1turn / 4))"), "rotate(90deg)");
  assert.equal(r("round(up, 11px, 4px)"), "12px");
  assert.equal(r("calc(10px*2 - -3px)"), "23px");
});

test("unidades de la ventana y absolutas a px", () => {
  assert.equal(r("10vw 50vh 1in"), "100px 250px 96px");
  assert.equal(r("2rem 1.5vi 2VMAX"), "32px 15px 20px");
  assert.equal(resolveValue("2rem", { ...env, rootFontSize: 10 }), "20px");
  assert.equal(pixels("1.5em", env), 30);
  assert.equal(pixels("50%", env), null);
});

test("lo que depende de la caja o de la letra se queda para el layout, y los colores también", () => {
  for (const v of ["min(50%, 80px)", "oklch(63.7% 0.237 25.331)", "linear-gradient(to right in oklab, red, blue)", "#12in34", "url(a-10vw.png)"]) assert.equal(r(v), v);
  assert.equal(resolveValue("calc(2ch + 1px)", { ...env, ch: null }), "calc(2ch + 1px)");
});

test("evaluate: cada clase de valor, y los porcentajes si se sabe cuánto miden", () => {
  assert.deepEqual([evaluate("3"), evaluate("50%"), evaluate("0.25turn"), evaluate("20ms"), evaluate("red")], [{ n: 3 }, { px: 0, pct: 50 }, { deg: 90 }, { sec: 0.02 }, null]);
  assert.deepEqual(evaluate("min(50%, 80px)", { size: 100 }), { px: 50, pct: 0 });
  assert.deepEqual(evaluate("clamp(0px, 50%, 100%)"), { px: 0, pct: 50 });
  assert.deepEqual(evaluate("calc(infinity * 1px)"), { px: 1e7, pct: 0 });
  assert.throws(() => evaluate("min(50%, 80px)"));
  assert.throws(() => evaluate("calc(1px + 1deg)"));
});
