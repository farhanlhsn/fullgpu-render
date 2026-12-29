// Tests de las transformaciones de una caja: de CSS a los dibujos que recibe el motor.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createElement as h } from "./react.mjs";
import { renderFrame } from "./runtime.mjs";
import { layoutFrame } from "./layout.mjs";
import { transform } from "./css.mjs";
import { origin } from "./effects.mjs";
import { frameStyles } from "./styles.mjs";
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
  assert.throws(() => transform("translateX(calc(1px + ))", 0, 0), /translateX/);
  const { tx, ty, rotate, scale } = transform("translate(calc(50% - 10px), min(10%, 5px)) rotate(calc(1turn / 8)) scale(calc(1 / 2))", 200, 100);
  assert.deepEqual([tx, ty, rotate, scale], [90, 5, 45, 0.5], "con calc()");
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
  // Lo que se filtra detrás de una caja de cristal no ve el cristal de fuera.
  const [glass] = await draws(at({ backdropFilter: "blur(1px)" }, child({ backdropFilter: "blur(1px)" })));
  assert.equal(glass.draws[0].isolate, true);
});

test("zIndex ordena lo transformado, y lo que se mezcla no sale del contexto de su padre", async () => {
  const kid = (color, style, ...kids) => at({ left: 0, top: 0, background: color, ...style }, ...kids);
  const order = async (...kids) => shapes(await draws(h("div", { style: { position: "absolute", width: 200, height: 100 } }, ...kids))).map((s) => s.color);
  assert.deepEqual(await order(kid("#00ff00", { transform: "rotate(9deg)", zIndex: 2 }), kid("#ff0000", { transform: "rotateY(20deg)" }), h("div", { style: { height: 10, background: "#0000ff" } })), [BLUE, RED, GREEN]);
  // El hijo con zIndex sale de una caja sin contexto propio y se queda en una que sí lo tiene.
  const inner = kid("#ff0000", { zIndex: 5 });
  assert.deepEqual(await order(h("div", { style: { height: 10, background: "#00ff00" } }, inner), kid("#0000ff", { zIndex: 1 })), [GREEN, BLUE, RED]);
  assert.deepEqual(await order(h("div", { style: { height: 10, background: "#00ff00", scale: "1 2" } }, inner), kid("#0000ff", { zIndex: 1 })), [GREEN, RED, BLUE]);
  const blended = kid("#ff0000", { mixBlendMode: "multiply" });
  const isolates = async (style) => (await draws(kid("#00ff00", style, blended))).some((d) => d.isolate);
  assert.equal(await isolates({ zIndex: 1 }), true, "con zIndex");
  assert.equal(await isolates({}), false, "colocada sin más");
  assert.equal((await draws(h("div", { style: { display: "grid" } }, h("div", { style: { zIndex: 0 } }, blended)))).some((d) => d.isolate), true, "en un elemento de una rejilla no hace falta position");
});

test("una tarjeta que gira con todo: esquinas distintas, varios colores, sombra y recorte", async () => {
  const face = (style, ...kids) => h("div", { style: { position: "absolute", inset: 0, borderRadius: "20px 0 20px 0", backfaceVisibility: "hidden", ...style } }, ...kids);
  const warnings = [];
  const list = await draws(
    h("div", { style: { width: 300, height: 200, perspective: 800 } },
      h("div", { style: { width: "100%", height: "100%", position: "relative", transformStyle: "preserve-3d", transform: "rotateY(calc(0.1turn))" } },
        face({ background: "linear-gradient(90deg, red, lime 30%, blue)", boxShadow: "0 0 10px 5px black", overflow: "hidden" }, at({ left: 250, borderRadius: 0 })),
        face({ background: "#00ff00", transform: "rotateY(180deg)" }))),
    warnings);
  assert.deepEqual(warnings, []);
  const [card] = list;
  assert.equal(list.length, 1, "solo se ve una cara");
  assert.equal(card.matrix.length, 9);
  assert.deepEqual(card.draws.map((d) => d.kind), ["paint", "paint", "group"]);
  assert.equal(card.draws[2].mask.kind, "box");
});

test("backdrop-filter con una esquina de cada radio", async () => {
  const [g] = await draws(at({ background: "none", backdropFilter: "blur(4px)", borderRadius: "10px 0 5px 0" }));
  assert.deepEqual(g.backdrop.radii, [[10, 10], [0, 0], [5, 5], [0, 0]]);
  const [plain] = await draws(at({ background: "none", backdropFilter: "blur(4px)", borderRadius: 10 }));
  assert.deepEqual([plain.backdrop.radius, plain.backdrop.radii], [10, undefined]);
  assert.deepEqual(await draws(at({ background: "none", backdropFilter: "blur(4px)", visibility: "hidden" })), [], "lo oculto no filtra lo de detrás");
});

test("calc() en los filtros y en el origen", async () => {
  const [g] = await draws(at({ filter: "blur(calc(1px + 2px))" }));
  assert.equal(g.blur, 3);
  const [f] = await draws(at({ filter: "brightness(calc(1 / 2)) hue-rotate(calc(1turn / 4)) drop-shadow(calc(1px * 3) 2px 1em red)", fontSize: 10 }));
  assert.deepEqual(f.filters.map((v) => v.kind), ["color", "color", "shadow"]);
  assert.deepEqual(f.filters[2].offset, [3, 2]);
  assert.deepEqual(origin("calc(100% - 10px) 0", 80, 40, {}), [70, 0, 0]);
});

test("opacity: una caja translúcida es una capa si lo que lleva se pisa, y si no, cada dibujo lleva la suya", async () => {
  const layer = async (el) => {
    const list = await draws(el);
    return list.length === 1 && list[0].kind === "group" && list[0].opacity < 1 ? list[0] : null;
  };
  const kid = (style, ...kids) => h("div", { style: { position: "absolute", left: 0, top: 0, width: 10, height: 10, background: "#00ff00", ...style } }, ...kids);
  const g = await layer(at({ opacity: 0.5 }, kid({})));
  assert.deepEqual([g.opacity, g.draws.map((d) => d.opacity)], [0.5, [1, 1]], "un hijo sobre el fondo");
  // Un solo dibujo, o varios que no se tocan: sin capa.
  assert.deepEqual((await draws(at({ opacity: 0.5 }))).map((d) => [d.kind, d.opacity]), [["shape", 0.5]]);
  const apart = at({ opacity: 0.5, background: "none" }, kid({}), kid({ left: 10 }), kid({ left: 30 }));
  assert.deepEqual((await draws(apart)).map((d) => [d.kind, d.opacity]), [["shape", 0.5], ["shape", 0.5], ["shape", 0.5]]);
  assert.equal(await layer(at({ opacity: 0.5, boxShadow: "0 4px 10px black" })), null, "la sombra no se ve bajo su caja");
  assert.ok(await layer(at({ opacity: 0.5, border: "2px solid blue" })), "el borde va sobre el fondo");
  assert.equal(await layer(at({ opacity: 0.5, border: "2px solid blue", background: "none" }, kid({ width: 20 }))), null, "dentro del borde no lo pisa");
  // Un texto ocupa lo que mide: 5 letras de 10 px.
  const label = (left) => at({ opacity: 0.5, background: "none", fontSize: 20 }, h("div", { style: { position: "absolute", left: 0, top: 0 } }, "abcde"), kid({ left }));
  assert.equal(await layer(label(50)), null);
  assert.ok(await layer(label(49)));
  assert.ok(await layer(at({ opacity: 0.5, fontSize: 20 }, "abc")), "un texto sobre su fondo");
  assert.equal((await draws(at({ opacity: 0.999 }, kid({})))).length, 2, "casi opaca no se nota");
});

test("opacity: capas dentro de capas, y la de fuera multiplica a la de dentro si nada se pisa", async () => {
  const kid = (style, ...kids) => h("div", { style: { position: "absolute", left: 0, top: 0, width: 10, height: 10, background: "#00ff00", ...style } }, ...kids);
  const [out] = await draws(at({ opacity: 0.5 }, kid({ opacity: 0.4 }, kid({ width: 5 }))));
  assert.deepEqual([out.opacity, out.draws[1].opacity, out.draws[1].draws.map((d) => d.opacity)], [0.5, 0.4, [1, 1]]);
  const [one] = await draws(at({ opacity: 0.5, background: "none" }, kid({ opacity: 0.4 }, kid({ width: 5 }))));
  assert.deepEqual([one.opacity, one.draws.map((d) => d.opacity)], [0.2, [1, 1]], "una sola capa");
  // Muchos niveles no cuestan el doble cada uno.
  let deep = kid({});
  for (let i = 0; i < 24; i++) deep = kid({ opacity: 0.99, width: 20 + i }, deep);
  const t = performance.now();
  await draws(deep);
  assert.ok(performance.now() - t < 1000, "24 niveles");
});

test("opacity en un trozo de texto con fondo: se avisa de que se ve a través de las letras", async () => {
  const span = (style) => h("div", { style: { fontSize: 20 } }, "a ", h("span", { style: { opacity: 0.5, ...style } }, "b"));
  const warned = async (el, warnings = []) => (await draws(el, warnings), warnings);
  assert.match((await warned(span({ background: "red" }))).join(), /opacity on <span> with a background .*"inline-block"/);
  assert.deepEqual(await warned(span({})), []);
  assert.deepEqual(await warned(span({ background: "red", display: "inline-block" })), []);
});

test("desde una hoja de estilos: las cadenas de var() de Tailwind dan los mismos dibujos que el style equivalente", async () => {
  const sheet = `
    @layer base { *, ::before, ::after { box-sizing: border-box; border: 0 solid } }
    .t { --tx: calc(4px * 4); --ty: calc(calc(1 / 4 * 100%) * -1); translate: var(--tx) var(--ty) }
    .s { --sx: 110%; --sy: 60%; --sz: 200%; scale: var(--sx) var(--sy) var(--sz) }
    .r { rotate: 1 1 0 40deg }
    .k { --rx: rotateX(30deg); --ry: rotateY(45deg); transform: var(--rx,) var(--ry,) var(--rz,) var(--kx,) }
    .p { --p-dist: 300px; perspective: var(--p-dist) }
    .d { transform-style: preserve-3d }
    .h { -webkit-backface-visibility: hidden; backface-visibility: hidden }
    .f { --blur: blur(4px); --hue: hue-rotate(calc(90deg * -1)); --drop: drop-shadow(0 4px 4px color-mix(in oklab, #0ff 50%, transparent)); filter: var(--blur,) var(--bright,) var(--hue,) var(--drop,) }
    .g { --b: blur(12px); --o: opacity(80%); -webkit-backdrop-filter: var(--b,) var(--o,); backdrop-filter: var(--b,) var(--o,) }
    .m { mix-blend-mode: plus-lighter }
    .i { isolation: isolate }
    .grid { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: calc(4px * 2) }
    .span { grid-column: span 2 / span 2; order: calc(1 * -1) }
    .full { grid-column: 1 / -1 }`;
  const box = { width: 160, height: 80, backgroundColor: "#ff0000" };
  const both = async (classes, style, children = () => [], outer = [undefined, undefined]) => {
    const tree = (named) => h("div", named ? { className: outer[0], style: { width: 600 } } : { style: { width: 600, ...outer[1] } }, h("div", named ? { className: classes, style: box } : { style: { ...box, ...style } }, ...children(named)));
    const warnings = [];
    const render = (named) => async ({ frame }) => {
      const warn = (m) => warnings.push(m);
      const { host, text } = await frameStyles({ css: named ? sheet : "", ...CONFIG, warn })(renderFrame(tree(named), { ...CONFIG, frame }));
      return layoutFrame(host, { ...CONFIG, measure, warn, text });
    };
    const out = [];
    for (const named of [true, false]) out.push((await compile({ ...CONFIG, background: "#000000", render: render(named) }, { range: [0, 1] })).frames[0].draws);
    assert.deepEqual(warnings, [], classes);
    assert.deepEqual(out[0], out[1], classes);
    return out[0];
  };
  await both("t", { translate: "16px -25%" });
  await both("s", { scale: "1.1 0.6 2" });
  await both("t s k", { translate: "16px -25%", scale: "1.1 0.6 2", transform: "rotateX(30deg) rotateY(45deg)" });
  await both("t s r", { translate: "16px -25%", scale: "1.1 0.6 2", rotate: "1 1 0 40deg" }, undefined, ["p", { perspective: 300 }]);
  const [turned] = await both("r", { rotate: "1 1 0 40deg" }, undefined, ["p", { perspective: 300 }]);
  assert.equal(turned.matrix.length, 9, "con perspectiva");
  const inside = (named) => [h("div", named ? { className: "h k", style: box } : { style: { ...box, backfaceVisibility: "hidden", transform: "rotateX(30deg) rotateY(45deg)" } })];
  await both("d k", { transformStyle: "preserve-3d", transform: "rotateX(30deg) rotateY(45deg)" }, inside, ["p", { perspective: 300 }]);
  const [f] = await both("f", { filter: "blur(4px) hue-rotate(-90deg) drop-shadow(0 4px 4px rgba(0, 255, 255, 0.5))" });
  assert.deepEqual(f.filters.map((s) => s.kind), ["blur", "color", "shadow"]);
  await both("g m", { backdropFilter: "blur(12px) opacity(0.8)", mixBlendMode: "plus-lighter" });
  await both("i", { isolation: "isolate" }, (named) => [h("div", named ? { className: "m", style: box } : { style: { ...box, mixBlendMode: "plus-lighter" } })]);
  const cells = (named) => ["", "span", "full"].map((c, i) => h("div", { key: i, ...(named && { className: c }), style: { height: 10, backgroundColor: "#00ff00", ...(!named && [{}, { gridColumn: "span 2", order: -1 }, { gridColumn: "1 / -1" }][i]) } }));
  const grid = await both("grid", { display: "grid", gridTemplateColumns: "repeat(3, minmax(0, 1fr))", gap: 8 }, cells);
  assert.equal(grid.length, 4);
});

test("lo que se gira o cambia de tamaño sale de un píxel entero de la página, y sus textos cuentan desde él; al desplazarse, no", async () => {
  const lay = async (style, outer = {}) => {
    const text = h("div", { style: { position: "absolute", left: 5.25, top: 6.4, width: 50, font: "20px/24px Arial" } }, "a");
    const el = h("div", { style: { position: "absolute", left: 10.3, top: 20.3, width: 200, height: 100, ...outer } }, h("div", { style: { position: "absolute", left: 5.4, top: 5.3, width: 100, height: 40, ...style } }, text));
    const [{ children: [box] }] = await layoutFrame(renderFrame(el, { ...CONFIG, frame: 0 }), { ...CONFIG, measure, warn: assert.fail });
    const [{ x, y, children: [t] }] = box.children;
    const near = (v) => Math.round(v * 1e3) / 1e3 + 0;
    // Donde queda su esquina en su padre, y la línea del texto en ella.
    const corner = box.matrix ? [box.matrix[12], box.matrix[13]] : [box.x, box.y];
    return { corner: corner.map(near), line: near(y + t.y - 12), x };
  };
  // 10.3 + 5.4 = 15.7 y 20.3 + 5.3 = 25.6: con la fracción, el texto cae en 32 - 25.6.
  assert.deepEqual(await lay({}), { corner: [5.4, 5.3], line: 6.4, x: 5.25 });
  assert.deepEqual(await lay({ transform: "translate(3px, 3.3px)" }), { corner: [8.4, 8.6], line: 6.4, x: 5.25 });
  assert.deepEqual(await lay({ transform: "translateZ(0)" }), await lay({}));
  // Sale de (16, 26), y su texto va en su píxel 6.
  const from = [5.7, 5.7];
  assert.deepEqual(await lay({ transform: "scale(2)", transformOrigin: "0 0" }), { corner: from, line: 6, x: 5.25 });
  assert.deepEqual((await lay({ transform: "rotate(10deg)", transformOrigin: "0 0" })).corner, from);
  assert.deepEqual(await lay({ transform: "scaleX(2)", transformOrigin: "0 0" }), { corner: from, line: 6, x: 5.25 });
  assert.deepEqual((await lay({ transform: "rotateY(40deg)", transformOrigin: "0 0" })).corner, from);
  // Dentro de otro que gira solo cuenta dónde está en él.
  assert.deepEqual(await lay({ transform: "scale(2)", transformOrigin: "0 0" }, { transform: "rotate(5deg)" }), { corner: [5, 5], line: 6, x: 5.25 });
  assert.deepEqual(await lay({}, { transform: "rotate(5deg)" }), { corner: [5.4, 5.3], line: 6.7, x: 5.25 });
});
