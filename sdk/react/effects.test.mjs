// Tests de las transformaciones de una caja: de CSS a los dibujos que recibe el motor.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createElement as h } from "./react.mjs";
import { renderFrame } from "./runtime.mjs";
import { layoutFrame } from "./layout.mjs";
import { transform } from "./css.mjs";
import { origin } from "./effects.mjs";
import { compile } from "../compose.mjs";
import { homography, compose, FLAT } from "../matrix.mjs";

const CONFIG = { id: "T", width: 1920, height: 1080, fps: 30, durationInFrames: 300 };
const measure = async (specs) => specs.map((s) => ({ width: s.text.length * s.fontSize * 0.5, lines: 1, normalLineHeight: s.fontSize * 1.25 }));

async function draws(el, warnings = []) {
  const render = async ({ frame }) => layoutFrame(renderFrame(el, { ...CONFIG, frame }), { ...CONFIG, measure, warn: (m) => warnings.push(m) });
  return (await compile({ ...CONFIG, background: "#000000", render }, { range: [0, 1] })).frames[0].draws;
}

/** Dónde acaba en el lienzo la caja de cada forma: { color, at: [esquina superior izquierda, esquina inferior derecha] }. */
function shapes(list, m = FLAT, out = []) {
  for (const d of list) {
    if (d.kind === "group") {
      let own = d.matrix ? compose(m, homography(d.matrix)) : m;
      if (d.rotate) {
        const [a, x, y] = d.rotate;
        own = compose(own, [Math.cos(a), -Math.sin(a), x - Math.cos(a) * x + Math.sin(a) * y, Math.sin(a), Math.cos(a), y - Math.sin(a) * x - Math.cos(a) * y, 0, 0, 1]);
      }
      shapes(d.draws, own, out);
    } else if (d.rect) {
      const [x, y, w, hh] = d.rect;
      const at = [[x, y], [x + w, y + hh]].map(([px, py]) => {
        const [X, Y, W] = [0, 3, 6].map((i) => m[i] * px + m[i + 1] * py + m[i + 2]);
        return [X / W, Y / W];
      });
      out.push({ color: d.color.slice(0, 3).map((v) => Math.round(v * 255)).join(), at: at.flat().map((v) => Math.round(v * 100) / 100 + 0) });
    }
  }
  return out;
}

const RED = "255,0,0";
const [GREEN, BLUE] = ["0,255,0", "0,0,255"];
const at = (style, ...kids) => h("div", { style: { position: "absolute", left: 100, top: 200, width: 80, height: 40, background: "#ff0000", ...style } }, ...kids);
const one = async (style) => shapes(await draws(at(style)))[0]?.at;

test("transform: lo que no es desplazar, escalar por igual o girar sale como matriz", () => {
  assert.deepEqual(transform("translateZ(0) translate3d(1px, 2px, 0) scale3d(2, 2, 2)", 0, 0), { tx: 1, ty: 2, scale: 2, rotate: 0 });
  const m = (v) => transform(v, 200, 100, { fontSize: 20 }).matrix.map((n) => Math.round(n * 1000) / 1000 + 0);
  assert.deepEqual(m("scale(2, 3)"), [2, 0, 0, 0, 0, 3, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);
  assert.deepEqual(m("translate(50%, 1em) scaleX(-1)"), [-1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 100, 20, 0, 1]);
  assert.deepEqual(m("matrix(1, 2, 3, 4, 5, 6)"), [1, 2, 0, 0, 3, 4, 0, 0, 0, 0, 1, 0, 5, 6, 0, 1]);
  assert.deepEqual(m("matrix3d(1,0,0,0,0,1,0,0,0,0,1,-0.01,5,6,7,1)"), [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, -0.01, 5, 6, 7, 1]);
  assert.deepEqual(m("skew(45deg)scaleY(200%)"), [1, 0, 0, 0, 2, 2, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);
  assert.deepEqual(m("rotate3d(0, 1, 0, 90deg)"), m("rotateY(0.25turn)"));
  assert.deepEqual(m("perspective(100px)")[11], -0.01);
  assert.equal(transform("translateY(7.1e-15px)", 0, 0).ty, 7.1e-15, "lo que deja una animación al acabar");
  assert.throws(() => transform("spin(2)", 0, 0), /transform spin\(2\): it is not supported/);
  assert.throws(() => transform("translateX(calc(1px + 2px))", 0, 0), /translateX/);
  assert.throws(() => transform("matrix(1, 2)", 0, 0), /6 numbers/);
});

test("transform-origin: palabras en cualquier orden, longitudes y la z", () => {
  assert.deepEqual(origin(undefined, 200, 100), [100, 50, 0]);
  assert.deepEqual(origin("top", 200, 100), [100, 0, 0]);
  assert.deepEqual(origin("bottom left", 200, 100), [0, 100, 0]);
  assert.deepEqual(origin("center right", 200, 100), [200, 50, 0]);
  assert.deepEqual(origin("10px 25% -5px", 200, 100), [10, 25, -5]);
});

test("escala desigual, espejo y skew en torno al centro", async () => {
  assert.deepEqual(await one({ transform: "scaleX(0.5)" }), [120, 200, 160, 240]);
  assert.deepEqual(await one({ transform: "scale(-1, 2)" }), [180, 180, 100, 260]);
  assert.deepEqual(await one({ transform: "scale(-1)" }), [180, 240, 100, 200]);
  assert.deepEqual(await one({ transform: "skewX(45deg)", transformOrigin: "0 0" }), [100, 200, 220, 240]);
  assert.equal(await one({ transform: "scaleX(0)" }), undefined, "no se ve");
});

test("las propiedades translate, rotate y scale van por fuera de transform, en ese orden", async () => {
  assert.deepEqual(await one({ translate: "10px 50%", scale: "2 1" }), [70, 220, 230, 260]);
  assert.deepEqual(await one({ translate: 10, rotate: "90deg", scale: 2, transform: "translateX(5px)" }), await one({ transform: "translate(10px) rotate(90deg) scale(2) translateX(5px)" }));
  assert.deepEqual(await one({ rotate: "y 180deg" }), [180, 200, 100, 240]);
  assert.deepEqual(await one({ rotate: "0 0 2 90deg" }), await one({ rotate: "90deg" }));
});

test("los dibujos van al tamaño con que se ven: de eso depende la nitidez de los textos", async () => {
  const text = (style) => at({ background: "none", fontSize: 20, ...style }, "Hola");
  const scaleOf = async (style) => (await draws(text(style)))[0].draws[0].scale;
  assert.equal(await scaleOf({ transform: "scale(3, 1)" }), 3);
  assert.equal(Math.round(1000 * (await scaleOf({ transform: "rotate(30deg) scale(1, -2)" }))), 2000);
  const near = await scaleOf({ transform: "perspective(200px) translateZ(100px)" }).catch(() => null);
  assert.equal(near, null, "de frente es una escala normal, sin grupo");
  const [flat] = await draws(text({ transform: "perspective(200px) translateZ(100px)" }));
  assert.deepEqual([flat.kind, Math.round(flat.scale * 1e6) / 1e6], ["text", 2]);
  assert.ok((await scaleOf({ transform: "perspective(200px) translateZ(100px) rotateY(20deg)" })) > 2);
  // Dentro de otra transformación cuenta el conjunto.
  const [outer] = await draws(at({ background: "none", transform: "scaleX(0.5)" }, h("div", { style: { width: 80, fontSize: 20, transform: "scaleX(2)" } }, "Hola")));
  const inner = outer.draws[0];
  assert.equal((inner.draws ?? [inner])[0].scale, 1);
});

test("perspective en el padre: el punto de fuga es su centro o perspective-origin", async () => {
  const card = (parent, child) => h("div", { style: { position: "absolute", left: 0, top: 0, width: 400, height: 400, perspective: 400, ...parent } }, at({ left: 200, top: 100, width: 100, height: 100, ...child }));
  const [r] = shapes(await draws(card({}, { transform: "translateZ(-400px)" })));
  assert.deepEqual(r.at, [200, 150, 250, 200], "la mitad de grande hacia (200, 200)");
  const [o] = shapes(await draws(card({ perspectiveOrigin: "0 0" }, { transform: "translateZ(-400px)" })));
  assert.deepEqual(o.at, [100, 50, 150, 100]);
  const [y] = shapes(await draws(card({ perspectiveOrigin: "250px 0" }, { transform: "rotateY(90deg)" })));
  assert.equal(y, undefined, "de canto");
  assert.equal((await draws(card({}, {})))[0].kind, "shape", "sin girar no cambia nada");
});

test("backface-visibility: una tarjeta enseña una cara o la otra", async () => {
  const face = (background, transform) => h("div", { style: { position: "absolute", inset: 0, background, backfaceVisibility: "hidden", transform } });
  const card = (deg) => h("div", { style: { position: "absolute", left: 100, top: 100, width: 200, height: 100, perspective: "800px" } },
    h("div", { style: { width: "100%", height: "100%", transformStyle: "preserve-3d", transform: `rotateY(${deg}deg)` } }, face("#00ff00"), face("#0000ff", "rotateY(180deg)")));
  const seen = async (deg) => shapes(await draws(card(deg)));
  assert.deepEqual(await seen(0), [{ color: GREEN, at: [100, 100, 300, 200] }]);
  assert.deepEqual((await seen(60)).map((s) => s.color), [GREEN]);
  assert.deepEqual((await seen(120)).map((s) => s.color), [BLUE]);
  assert.deepEqual(await seen(180), [{ color: BLUE, at: [100, 100, 300, 200] }], "del derecho");
  assert.deepEqual(await seen(90), []);
});

test("preserve-3d ordena a los hermanos por profundidad; sin él, o con overflow, van en orden", async () => {
  const layer = (background, z) => h("div", { style: { position: "absolute", inset: 0, background, transform: `translateZ(${z}px)` } });
  const scene = (style) => h("div", { style: { position: "absolute", width: 100, height: 100, transformStyle: "preserve-3d", ...style } }, layer("#00ff00", 20), layer("#0000ff", -20));
  const order = async (style) => shapes(await draws(scene(style))).map((s) => s.color);
  assert.deepEqual(await order({}), [BLUE, GREEN]);
  assert.deepEqual(await order({ transform: "rotateY(180deg)" }), [GREEN, BLUE]);
  assert.deepEqual(await order({ background: "#ff0000" }), [BLUE, RED, GREEN], "su propio fondo es otro plano");
  assert.deepEqual(await order({ transformStyle: "flat" }), [GREEN, BLUE]);
  assert.deepEqual(await order({ overflow: "hidden" }), [GREEN, BLUE]);
  assert.deepEqual(await order({ opacity: 0.5 }), [GREEN, BLUE]);
});

test("una función de transform que no existe se avisa y el elemento se pinta sin ella", async () => {
  const warnings = [];
  const [r] = shapes(await draws(at({ transform: "spin(3deg)", perspective: "50%" }), warnings));
  assert.deepEqual(r.at, [100, 200, 180, 240]);
  assert.deepEqual(warnings, ["transform spin(3deg): it is not supported", 'perspective: "50%" is not supported (use px, em or rem)']);
});

test("filter, backdrop-filter y mix-blend-mode llegan al motor en el group de su caja", async () => {
  const warnings = [];
  const [g] = await draws(at({ filter: "brightness(2) blur(4px)", mixBlendMode: "multiply", opacity: 0.5 }), warnings);
  assert.deepEqual([g.filters.map((f) => f.kind), g.blend, g.opacity, g.blur], [["color", "blur"], "multiply", 0.5, undefined]);
  const [b] = await draws(at({ background: "none", backdropFilter: "blur(6px)", borderRadius: 10, transform: "scale(2)" }));
  assert.deepEqual(b.backdrop, { filters: [{ kind: "blur", sigma: 12 }], rect: [60, 180, 160, 80], radius: 20 });
  assert.deepEqual(b.draws, [], "sin nada dentro también se ve");
  // Su propio filtro no toca lo de detrás.
  const [f] = await draws(at({ backdropFilter: "invert(1)", filter: "blur(2px)" }));
  assert.deepEqual([f.blur, f.draws[0].blur, f.draws[0].draws[0].kind], [undefined, 2, "shape"]);
  await draws(at({ mixBlendMode: "plus-darker", backdropFilter: "url(#a)" }), warnings);
  assert.deepEqual(warnings, ["backdropFilter url(#a): it is not supported", 'mixBlendMode "plus-darker" is not supported']);
});

test("un contexto de apilamiento solo es una capa aparte si dentro algo se mezcla", async () => {
  const child = (style) => h("div", { style: { width: 10, height: 10, background: "#00ff00", ...style } });
  const isolated = async (style, inner = { mixBlendMode: "screen" }) => (await draws(at(style, child(inner)))).some((d) => d.kind === "group" && d.isolate);
  assert.equal(await isolated({}), false);
  assert.equal(await isolated({ isolation: "isolate" }), true);
  assert.equal(await isolated({ transform: "translateX(1px)" }), true);
  assert.equal(await isolated({ zIndex: 1 }), true);
  assert.equal(await isolated({ isolation: "isolate" }, {}), false);
  assert.equal(await isolated({ isolation: "isolate" }, { opacity: 0.5 }), false);
  // Translúcido, la opacidad es de la capa entera y no de cada dibujo.
  const [g] = await draws(at({ opacity: 0.5 }, child({ mixBlendMode: "screen" })));
  assert.deepEqual([g.opacity, g.draws[0].opacity, g.draws[1].blend], [0.5, 1, "screen"]);
  const [one] = await draws(at({ opacity: 0.5, isolation: "isolate" }, child({})));
  assert.deepEqual([one.isolate, one.opacity, one.draws[1].opacity], [true, 0.5, 1], "se puede pedir");
  // Lo que se filtra detrás de una caja de cristal no ve el cristal de fuera.
  const [glass] = await draws(at({ backdropFilter: "blur(1px)" }, child({ backdropFilter: "blur(1px)" })));
  assert.equal(glass.draws[0].isolate, true);
});
