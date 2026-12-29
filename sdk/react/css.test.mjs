// Tests del traductor de estilos CSS (los valores que llegan en `style={{...}}` de un componente React).
import { test } from "node:test";
import assert from "node:assert/strict";
import { length, resolve, Mixed, setViewport, color, background, boxShadow, transform, angle, filter, font, fontWeight, border, textShadow, textDecoration, clipPath, maskImage } from "./css.mjs";

test("length: números y px, porcentajes, em/rem y auto", () => {
  assert.equal(length(12), 12);
  assert.equal(length("12px"), 12);
  assert.equal(length("-4.5px"), -4.5);
  assert.deepEqual(length("50%"), { percent: 50 });
  assert.equal(length("2em", { fontSize: 20 }), 40);
  assert.equal(length("1.5rem"), 24);
  assert.equal(length("auto"), "auto");
  assert.equal(length(undefined), undefined);
  assert.throws(() => length("12foo"), /12foo/);
});

test("length: unidades absolutas y las del tamaño de la composición", () => {
  setViewport(1000, 500);
  assert.deepEqual(["10vw", "10vh", "10vmin", "10vmax", "1dvh"].map((v) => length(v)), [100, 50, 50, 100, 5]);
  assert.deepEqual(["1in", "72pt", "1pc", "+3px", ".5px"].map((v) => length(v)), [96, 96, 16, 3, 0.5]);
  assert.ok(Math.abs(length("2.54cm") - 96) < 1e-9 && Math.abs(length("25.4mm") - 96) < 1e-9);
  setViewport(1920, 1080);
});

test("length: calc(), min(), max() y clamp(), con su precedencia y sus paréntesis", () => {
  assert.equal(length("calc(10px + 2 * 3px)"), 16);
  assert.equal(length("calc((10px + 2px) * 3 / 2)"), 18);
  assert.equal(length("calc(2em - -4px)", { fontSize: 20 }), 44);
  assert.equal(length("min(10vw, 50px)"), 50);
  assert.equal(length("clamp(1rem, 5vw, 48px)"), 48);
  assert.equal(length("calc(1px * max(2, 3) + abs(-1px))"), 4);
  assert.equal(length("round(up, 13px, 5px)"), 15);
  assert.ok(Math.abs(length("calc(100px * cos(60deg))") - 50) < 1e-9);
  // Con porcentajes no se sabe hasta conocer la caja.
  const l = length("calc(100% - 20px)");
  assert.ok(l instanceof Mixed);
  assert.deepEqual([resolve(l, 200), resolve(length("min(50%, 80px)"), 100), resolve(length("50%"), 60), resolve(7, 1)], [180, 50, 30, 7]);
  assert.throws(() => length("calc(10px +)"), /not supported/);
  assert.throws(() => length("calc(100% - 1foo)"), /not supported/);
});

test("color: hex, rgb(a), hsl(a) y nombres -> [r, g, b, a] (0..255, alfa 0..1)", () => {
  assert.deepEqual(color("#fff"), [255, 255, 255, 1]);
  assert.deepEqual(color("rgba(31,31,31,0.28)"), [31, 31, 31, 0.28]);
  assert.deepEqual(color("hsl(0, 100%, 50%)"), [255, 0, 0, 1]);
  assert.deepEqual(color("hsla(120 100% 25% / 0.5)"), [0, 128, 0, 0.5]);
  assert.deepEqual(color("transparent"), [0, 0, 0, 0]);
});

test("background: color sólido o linear-gradient de dos paradas con ángulo o dirección", () => {
  assert.deepEqual(background("#112233"), { color: "#112233" });
  assert.deepEqual(background("linear-gradient(135deg, #000 0%, #fff 100%)"), { gradient: { from: "#000", to: "#fff", angle: 135 } });
  assert.deepEqual(background("linear-gradient(to right, rgba(0,0,0,0.5), red)"), { gradient: { from: "rgba(0,0,0,0.5)", to: "red", angle: 90 } });
  assert.deepEqual(background("linear-gradient(#000, #fff)").gradient.angle, 180);
  const multi = background("linear-gradient(90deg, red, green, blue)");
  assert.deepEqual([multi.gradient.from, multi.gradient.to], ["red", "blue"]);
  assert.equal(background("none"), null);
});

test("boxShadow: desplazamiento, desenfoque y color (la primera sombra si hay varias)", () => {
  assert.deepEqual(boxShadow("0 40px 80px rgba(31,31,31,0.28)"), { x: 0, y: 40, blur: 80, spread: 0, color: "rgba(31,31,31,0.28)" });
  assert.deepEqual(boxShadow("rgba(0,0,0,.5) 2px 4px 6px 1px, 0 0 2px red"), { x: 2, y: 4, blur: 6, spread: 1, color: "rgba(0,0,0,.5)" });
  assert.equal(boxShadow("none"), null);
  assert.throws(() => boxShadow("inset 0 0 4px red"), /inset/);
});

test("transform: compone translate (px y %), scale y rotate en orden", () => {
  assert.deepEqual(transform("translateY(-50%)", 200, 100), { tx: 0, ty: -50, scale: 1, rotate: 0 });
  assert.deepEqual(transform("translate(10px, 20px) scale(2)", 0, 0), { tx: 10, ty: 20, scale: 2, rotate: 0 });
  assert.deepEqual(transform("scale(2) translateX(10px)", 0, 0), { tx: 20, ty: 0, scale: 2, rotate: 0 });
  assert.deepEqual(transform("scale(0.5, 0.5) translate3d(4px, 0, 0)", 0, 0), { tx: 2, ty: 0, scale: 0.5, rotate: 0 });
  assert.throws(() => transform("scale(1, 2)", 0, 0), /scale/);
  assert.deepEqual(transform(undefined, 0, 0), { tx: 0, ty: 0, scale: 1, rotate: 0 });
  assert.equal(transform("rotate(10deg) rotateZ(-30deg)", 0, 0).rotate, -20);
  // Tras girar 90°, el eje x del elemento apunta hacia abajo.
  const t = transform("translateX(5px) rotate(90deg) scale(2) translateX(10px)", 0, 0);
  assert.deepEqual([t.tx, t.ty, t.scale, t.rotate].map((v) => Math.round(v * 1e6) / 1e6), [5, 20, 2, 90]);
  assert.throws(() => transform("rotateX(10deg)", 0, 0), /rotateX/);
});

test("angle: deg, rad, turn y grad -> grados", () => {
  assert.deepEqual(["45deg", "-0.25turn", "100grad", "0"].map(angle), [45, -90, 90, 0]);
  assert.ok(Math.abs(angle(`${Math.PI}rad`) - 180) < 1e-9);
  assert.throws(() => angle("10px"), /angle/);
});

test("filter: suma los blur() en px y devuelve aparte lo que no se soporta", () => {
  assert.deepEqual(filter("blur(8px)"), { blur: 8, unsupported: [] });
  assert.deepEqual(filter("brightness(1.2) blur(4px) drop-shadow(0 0 2px rgba(0,0,0,.5))"), { blur: 4, unsupported: ["brightness", "drop-shadow"] });
  assert.equal(filter("blur(3px) blur(4px)").blur, 5, "dos gaussianas seguidas suman varianzas");
  for (const none of [undefined, "none", "blur()", "blur(0)"]) assert.deepEqual(filter(none), { blur: 0, unsupported: [] });
});

test("font: el atajo CSS se reparte en peso, tamaño, altura de línea y familia", () => {
  assert.deepEqual(font('600 64px "Segoe UI", "Microsoft YaHei", sans-serif'), { fontWeight: 600, fontSize: 64, fontFamily: '"Segoe UI", "Microsoft YaHei", sans-serif' });
  assert.deepEqual(font("italic bold 20px/1.5 Inter"), { fontStyle: "italic", fontWeight: 700, fontSize: 20, lineHeight: 1.5, fontFamily: "Inter" });
  assert.deepEqual(font("16px/24px monospace"), { fontSize: 16, lineHeight: "24px", fontFamily: "monospace" });
});

test("fontWeight acepta números y palabras clave", () => {
  assert.equal(fontWeight("bold"), 700);
  assert.equal(fontWeight("normal"), 400);
  assert.equal(fontWeight(800), 800);
  assert.equal(fontWeight("300"), 300);
});

test("border: atajo con ancho, estilo y color", () => {
  assert.deepEqual(border("2px solid #fff"), { width: 2, color: "#fff" });
  assert.deepEqual(border("1px solid rgba(0, 0, 0, 0.1)"), { width: 1, color: "rgba(0, 0, 0, 0.1)" });
  assert.equal(border("none"), null);
});

test("textShadow: todas las sombras, con em y sin color si no lo dicen", () => {
  assert.deepEqual(textShadow("0 4px 8px rgba(0, 0, 0, 0.5), 0.1em 0 red"), [{ x: 0, y: 4, blur: 8, color: "rgba(0, 0, 0, 0.5)" }, { x: 1.6, y: 0, blur: 0, color: "red" }]);
  assert.deepEqual(textShadow("red 1px 2px", { fontSize: 50 }), [{ x: 1, y: 2, blur: 0, color: "red" }]);
  assert.deepEqual(textShadow("2px 2px"), [{ x: 2, y: 2, blur: 0 }]);
  assert.deepEqual([textShadow("none"), textShadow(null)], [[], []]);
});

test("textDecoration: líneas, color, grosor y estilo, del atajo y de los longhands", () => {
  assert.deepEqual(textDecoration({ textDecoration: "underline" }), { lines: ["underline"], style: "solid" });
  assert.deepEqual(textDecoration({ textDecoration: "underline overline wavy rgb(1, 2, 3) 0.1em" }, { fontSize: 40 }), { lines: ["underline", "overline"], style: "wavy", color: "rgb(1, 2, 3)", thickness: 4 });
  assert.deepEqual(textDecoration({ textDecorationLine: "line-through", textDecorationColor: "red", textDecorationThickness: 3 }), { lines: ["line-through"], style: "solid", color: "red", thickness: 3 });
  assert.deepEqual(textDecoration({ textDecoration: "underline red", textDecorationColor: "blue", textDecorationThickness: "from-font" }), { lines: ["underline"], style: "solid", color: "blue" });
  assert.deepEqual(textDecoration({ textDecoration: "none" }), { lines: [], style: "solid" });
});

const near = (a, b, e = 0.01) => (Array.isArray(b) ? b.forEach((v, i) => near(a[i], v, e)) : assert.ok(Math.abs(a - b) < e, `${a} en vez de ${b}`));

test("clipPath: inset, circle, ellipse y polygon en una caja de 200 x 100", () => {
  const at = (v) => clipPath(v, 200, 100);
  assert.deepEqual(at("inset(10px 20px)"), { clip: { x: 20, y: 10, width: 160, height: 80, radius: 0 } });
  assert.deepEqual(at("inset(10% 0 20px 50% round 8px)"), { clip: { x: 100, y: 10, width: 100, height: 70, radius: 8 } });
  assert.deepEqual(at("inset(60px)"), { clip: { x: 60, y: 60, width: 80, height: 0, radius: 0 } });
  assert.deepEqual(at("circle(30px at 25% 40px)"), { mask: { kind: "ellipse", center: [50, 40], radius: [30, 30] } });
  assert.deepEqual(at("circle()").mask.radius, [50, 50], "hasta el lado más cercano");
  near(at("circle(50%)").mask.radius[0], 0.5 * Math.hypot(200, 100) / Math.SQRT2);
  assert.deepEqual(at("ellipse(25% 50% at left bottom)").mask, { kind: "ellipse", center: [0, 100], radius: [50, 50] });
  assert.deepEqual(at("polygon(evenodd, 0 0, 100% 0, 50% 100%)").mask, { kind: "polygon", points: [[0, 0], [200, 0], [100, 100]] });
  assert.deepEqual([at("none"), at(null)], [null, null]);
  assert.throws(() => at("path('M0 0')"), /not supported/);
  assert.throws(() => at("url(#a)"), /not supported/);
});

test("maskImage: el alfa de un degradado lineal, con la línea de CSS y sus paradas", () => {
  const at = (v) => maskImage(v, 200, 100);
  assert.deepEqual(at("linear-gradient(90deg, transparent, black 30%, rgba(0,0,0,0.5) 100px, transparent)"), { kind: "linear", from: [0, 50], to: [200, 50], stops: [[0, 0], [0.3, 1], [0.5, 0.5], [1, 0]] });
  near(at("linear-gradient(black, transparent)").from, [100, 0]);
  near(at("linear-gradient(to top left, black, transparent)").from, [140, 130]);
  near(at("linear-gradient(45deg, black, transparent)").to, [175, -25]);
  assert.deepEqual(at("linear-gradient(90deg, black, red, transparent, black)").stops.map(([p]) => Math.round(p * 100)), [0, 33, 67, 100], "sin sitio: repartidas");
  assert.deepEqual(at("linear-gradient(90deg, black 50%, transparent 20%)").stops, [[0.5, 1], [0.5, 0]], "una parada no va antes que la anterior");
  assert.deepEqual(at("linear-gradient(90deg, black 10% 40%, transparent)").stops, [[0.1, 1], [0.4, 1], [1, 0]]);
});

test("maskImage: degradado radial, con su forma, tamaño y centro", () => {
  const at = (v) => maskImage(v, 200, 100);
  const far = at("radial-gradient(black, transparent)");
  assert.deepEqual([far.kind, far.center, far.stops], ["radial", [100, 50], [[0, 1], [1, 0]]]);
  near(far.radius, [100 * Math.SQRT2, 50 * Math.SQRT2]);
  near(at("radial-gradient(circle, black, transparent)").radius, [Math.hypot(100, 50), Math.hypot(100, 50)]);
  assert.deepEqual(at("radial-gradient(circle closest-side at 20px 50%, black, transparent)").radius, [20, 20]);
  assert.deepEqual(at("radial-gradient(farthest-side at 20px 50%, black, transparent)").radius, [180, 50]);
  assert.deepEqual(at("radial-gradient(40px 20px at 0 0, black, transparent)"), { kind: "radial", center: [0, 0], radius: [40, 20], stops: [[0, 1], [1, 0]] });
  assert.deepEqual(at("radial-gradient(circle 50px, black 25px, transparent)").stops, [[0.5, 1], [1, 0]]);
  assert.deepEqual([at("none"), at(null)], [null, null]);
  assert.throws(() => at("url(mask.png)"), /not supported/);
  assert.throws(() => at("linear-gradient(black, red), linear-gradient(black, red)"), /not supported/);
});
