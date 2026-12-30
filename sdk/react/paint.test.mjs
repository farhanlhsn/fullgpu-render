// Tests del pintado de cajas de CSS: fondos, bordes, esquinas, sombras y contornos -> nodos del SDK.
import { test } from "node:test";
import assert from "node:assert/strict";
import { backgroundNodes, backgroundOf, bordersOf, borderNode, boxShadows, gradientOf, insetRadius, maskMatte, masksOf, outlineOf, positionOf, radiusOf, tileOf } from "./paint.mjs";

const TS = { fontSize: 20, color: "#102030" };
const at = (v, w, h) => positionOf(v, TS).map((f, i) => f(i ? h : w));
const near = (a, b, msg) => assert.ok(Math.abs(a - b) < 1e-3, `${msg ?? ""}: ${a} != ${b}`);

test("linear-gradient de dos colores opacos: el degradado de siempre", () => {
  assert.deepEqual(gradientOf("linear-gradient(135deg, #000 0%, #fff 100%)", 100, 100, TS), { from: "rgba(0, 0, 0, 1)", to: "rgba(255, 255, 255, 1)", angle: 135 });
  assert.equal(gradientOf("linear-gradient(#000, #fff)", 100, 100, TS).angle, 180);
  assert.equal(gradientOf("url(a.png)", 10, 10, TS), null);
});

test("linear-gradient con paradas en %, en px y sin posición, y hacia una esquina", () => {
  const g = gradientOf("linear-gradient(90deg, red, lime 50px, blue, black 80%)", 200, 100, TS);
  assert.deepEqual(g.stops.map((s) => s[0]), [0, 0.25, 0.525, 0.8]);
  assert.equal(g.stops[1][1], "rgba(0, 255, 0, 1)");
  assert.deepEqual(gradientOf("linear-gradient(90deg, red 20% 40%, currentColor 40%)", 200, 100, TS).stops, [[0.2, "rgba(255, 0, 0, 1)"], [0.4, "rgba(255, 0, 0, 1)"], [0.4, "rgba(16, 32, 48, 1)"]]);
  near(gradientOf("linear-gradient(to top right, red, blue, red)", 200, 100, TS).angle, (Math.atan2(100, 200) * 180) / Math.PI);
  assert.equal(gradientOf("repeating-linear-gradient(red, blue 10px)", 200, 100, TS).repeat, true);
  assert.throws(() => gradientOf("linear-gradient(redd, blue)", 10, 10, TS), /unknown color: "redd"/);
});

test("una pista entre dos colores curva la mezcla; los colores modernos se mezclan en oklab", () => {
  const hint = gradientOf("linear-gradient(90deg, red, 20%, blue)", 100, 10, TS).stops;
  const mid = hint.find(([p]) => Math.abs(p - 0.25) < 1e-6)[1].match(/[\d.]+/g).map(Number);
  near(mid[2], 255 * 0.25 ** (Math.log(0.5) / Math.log(0.2)), "azul a un cuarto"); // Chrome da 141 en x = 64 de 256
  const lab = gradientOf("linear-gradient(90deg in oklab, red, blue)", 100, 10, TS).stops;
  const [r, g, b] = lab.find(([p]) => p === 0.5)[1].match(/[\d.]+/g).map(Number);
  assert.deepEqual([r, g, b].map(Math.round), [140, 83, 162]); // Chrome: 140, 83, 163
});

test("radial-gradient y conic-gradient: forma, centro y ángulo", () => {
  const r = gradientOf("radial-gradient(circle at 25% 50%, red, blue 50px)", 200, 100, TS);
  assert.deepEqual([r.type, r.center], ["radial", [50, 50]]);
  near(r.radius[0], Math.hypot(150, 50));
  near(r.stops[1][0], 50 / Math.hypot(150, 50));
  assert.deepEqual(gradientOf("radial-gradient(closest-side, red, blue)", 200, 100, TS).radius, [100, 50]);
  assert.deepEqual(gradientOf("radial-gradient(30px 10% at right bottom, red, blue)", 200, 100, TS).radius, [30, 10]);
  const c = gradientOf("conic-gradient(from 90deg at 10px 20px, red, blue 90deg, lime 50%)", 200, 100, TS);
  assert.deepEqual([c.type, c.angle, c.center, c.stops.map((s) => s[0])], ["conic", 90, [10, 20], [0, 0.25, 0.5]]);
});

test("más paradas de las que caben: avisa y se queda con 32", () => {
  const warnings = [];
  const g = gradientOf(`linear-gradient(${Array.from({ length: 50 }, (_, i) => (i % 2 ? "red" : "blue")).join(", ")})`, 10, 10, TS, (w) => warnings.push(w));
  assert.equal(g.stops.length, 32);
  assert.match(warnings.join(), /50 stops keeps only 32/);
});

test("background-position: palabras, % y distancias desde un lado", () => {
  assert.deepEqual(at("center", 100, 50), [50, 25]);
  assert.deepEqual(at("top", 100, 50), [50, 0]);
  assert.deepEqual(at("bottom right", 100, 50), [100, 50]);
  assert.deepEqual(at("20% 10px", 100, 50), [20, 10]);
  assert.deepEqual(at("right 10px bottom 20%", 100, 50), [90, 40]);
  assert.deepEqual(at("calc(100% - 5px) 50%", 100, 50), [95, 25]);
  assert.throws(() => at("middle", 1, 1), /not supported/);
});

test("baldosa de un fondo: tamaño, sitio y repetición", () => {
  const img = { w: 40, h: 20, ratio: 2 };
  const area = [10, 10, 200, 100];
  const tile = (l) => tileOf({ size: "auto", position: "0% 0%", repeat: "no-repeat", ...l }, area, img, TS);
  assert.deepEqual(tile({}), { x: 10, y: 10, width: 40, height: 20, stepX: 0, stepY: 0 });
  assert.deepEqual(tile({ size: "cover" }), { x: 10, y: 10, width: 200, height: 100, stepX: 0, stepY: 0 });
  assert.deepEqual(tile({ size: "50% auto", position: "center", repeat: "repeat-x" }), { x: 60, y: 35, width: 100, height: 50, stepX: 100, stepY: 0 });
  const space = tile({ size: "60px", repeat: "space no-repeat" });
  assert.deepEqual([space.x, space.stepX, space.stepY], [10, 70, 0]);
  const round = tile({ size: "60px", repeat: "round" });
  near(round.width, 200 / 3);
  assert.equal(tileOf({ size: "20px 20px", position: "0% 0%", repeat: "repeat" }, area, null, TS).stepY, 20);
});

const nodes = (style, extra = {}) => {
  const warnings = [];
  const out = backgroundNodes(backgroundOf(style), { w: 100, h: 50, radius: 0, border: [0, 0, 0, 0], padding: [0, 0, 0, 0], ts: TS, sizeOf: () => ({ w: 10, h: 10, ratio: 1 }), warn: (w) => warnings.push(w), ...extra });
  return { out: out.map((o) => o.node), clips: out.map((o) => o.clip), warnings };
};

test("fondos: varias capas, de atrás adelante, y las propiedades en el orden en que se escriben", () => {
  const { out } = nodes({ background: "url(a.png) center / 20px no-repeat, linear-gradient(red, blue), #fff" });
  assert.deepEqual(out.map((n) => n.type), ["rect", "rect", "image"]);
  assert.equal(out[0].color, "#fff");
  assert.deepEqual(out[2].tile, { x: 40, y: 15, width: 20, height: 20, stepX: 0, stepY: 0 });
  assert.deepEqual(nodes({ backgroundColor: "red", background: "none" }).out, []);
  assert.deepEqual(nodes({ background: "none", backgroundColor: "red" }).out.map((n) => n.color), ["red"]);
  const sized = nodes({ backgroundImage: "linear-gradient(red, blue)", backgroundSize: "20px 20px" }).out[0];
  assert.deepEqual([sized.tile.width, sized.tile.stepX], [20, 20]);
});

test("un fondo se coloca dentro del borde y se ve hasta debajo de él; background-clip lo recorta", () => {
  const border = [4, 4, 4, 4];
  const [g] = nodes({ background: "linear-gradient(red, blue)" }, { border }).out;
  assert.deepEqual([g.x, g.width, g.tile], [0, 100, { x: 4, y: 4, width: 92, height: 42, stepX: 92, stepY: 42 }]);
  const [c] = nodes({ background: "red", backgroundClip: "padding-box" }, { border, radius: 10 }).out;
  assert.deepEqual([c.x, c.y, c.width, c.height, c.radius], [4, 4, 92, 42, 6]);
  assert.deepEqual(nodes({ background: "linear-gradient(red, blue)", WebkitBackgroundClip: "text" }).clips, ["text"]);
});

test("un fondo que no se entiende avisa y se omite, sin parar el render", () => {
  for (const background of ["pinkk", "linear-gradient(redd, blue)", "element(#a)", "linear-gradient(red)"]) {
    const { warnings } = nodes({ background });
    if (background !== "linear-gradient(red)") assert.match(warnings.join(), /^background: /, background);
  }
});

const border = (style) => bordersOf(style, TS)?.map((s) => [s.width, s.style, s.color]);

test("bordes: atajo, longhands por lado y el orden en que se escriben", () => {
  assert.deepEqual(borderNode(bordersOf({ border: "2px solid #fff" }, TS)), { width: 2, color: "#fff" });
  assert.deepEqual(border({ borderBottom: "0.1em dashed red" }), [[0, "solid", "transparent"], [0, "solid", "transparent"], [2, "dashed", "red"], [0, "solid", "transparent"]]);
  assert.deepEqual(border({ border: "1px solid", borderTop: "none", borderColor: "red blue" }).map((s) => s[0] + s[2]), ["0transparent", "1blue", "1red", "1blue"]);
  assert.deepEqual(border({ borderStyle: "solid", borderWidth: "1px 2px 3px 4px" }).map((s) => s[0]), [1, 2, 3, 4]);
  assert.equal(border({ borderWidth: 4 }), undefined, "sin estilo no hay borde");
  assert.equal(border({ border: "2px solid" })[0][2], "rgba(16, 32, 48, 1)", "por defecto, el color del texto");
  assert.deepEqual(border({ borderInline: "1px solid red" }).map((s) => s[0]), [0, 1, 0, 1]);
  assert.equal(border({ border: "none" }), undefined);
  const warnings = [];
  bordersOf({ border: "1px solid redd" }, TS, (w) => warnings.push(w));
  assert.match(warnings.join(), /unknown color/);
});

test("border-radius: longhands, % y elipses", () => {
  assert.equal(radiusOf({ borderRadius: 8 }, 100, 50, TS), 8);
  assert.equal(radiusOf({ borderRadius: "1em" }, 100, 50, TS), 20);
  assert.deepEqual(radiusOf({ borderRadius: "50%" }, 100, 50, TS), [[50, 25], [50, 25], [50, 25], [50, 25]]);
  assert.deepEqual(radiusOf({ borderRadius: "10px 0 20px / 5px" }, 100, 50, TS), [[10, 5], [0, 5], [20, 5], [0, 5]]);
  assert.deepEqual(radiusOf({ borderTopLeftRadius: 6, borderBottomRightRadius: "10% 4px" }, 100, 50, TS), [[6, 6], [0, 0], [10, 4], [0, 0]]);
  assert.deepEqual(insetRadius([[10, 10], [0, 0], [4, 4], [8, 8]], 100, 50, [2, 6, 2, 2]), [[8, 8], [0, 0], [0, 0], [6, 6]]);
});

test("inset y outset: un lado más claro que otro, y lo casi negro se aclara por los dos, como en Chrome", () => {
  const colors = (v) => bordersOf({ border: v }, TS).map((s) => s.color);
  const [dark, light] = ["rgba(84, 84, 84, 1)", "rgba(168, 168, 168, 1)"];
  assert.deepEqual(colors("1px outset #000"), [light, dark, dark, light]);
  assert.deepEqual(colors("1px inset #000"), [dark, light, light, dark]);
});

test("box-shadow: todas, con spread, inset y el color del texto si no lo dicen", () => {
  assert.deepEqual(boxShadows("0 40px 80px rgba(31,31,31,0.28)", TS), [{ x: 0, y: 40, blur: 80, color: "rgba(31,31,31,0.28)" }]);
  assert.deepEqual(boxShadows("red 2px 4px 6px 1px, inset 0 0 .1em", TS), [{ x: 2, y: 4, blur: 6, color: "red", spread: 1 }, { x: 0, y: 0, blur: 2, color: "rgba(16, 32, 48, 1)", inset: true }]);
  assert.deepEqual(boxShadows("none", TS), []);
});

test("outline: ancho, estilo, color y separación", () => {
  assert.deepEqual(outlineOf({ outline: "2px dashed red", outlineOffset: 4 }, TS), { width: 2, style: "dashed", color: "red", offset: 4 });
  assert.equal(outlineOf({ outline: "2.5px solid red", outlineOffset: 2.5 }, TS).offset, 2, "Chrome lo trunca a píxeles enteros");
  assert.equal(outlineOf({ outline: "none" }, TS), null);
  assert.equal(outlineOf({ outlineWidth: 3 }, TS), null);
});

// ---------- Máscaras ----------

test("masksOf: las capas de mask, con sus propios valores de partida, y las formas viejas de decir cómo se juntan", () => {
  const plain = { image: "url(a.png)", position: "0% 0%", size: "auto", repeat: "repeat", origin: "border-box", clip: "border-box", mode: "match-source", composite: "add" };
  assert.deepEqual(masksOf({ maskImage: "url(a.png)" }), [plain]);
  assert.deepEqual(masksOf({ WebkitMask: "url(a.png) center / contain no-repeat" }), [{ ...plain, position: "center", size: "contain", repeat: "no-repeat" }]);
  assert.deepEqual(masksOf({ mask: "url(a.png) content-box exclude luminance, linear-gradient(red, blue)" }), [
    { ...plain, origin: "content-box", clip: "content-box", mode: "luminance", composite: "exclude" }, { ...plain, image: "linear-gradient(red, blue)" }]);
  const how = (style) => masksOf({ maskImage: "url(a.png), url(b.png)", ...style }).map((l) => l.composite);
  assert.deepEqual([how({ maskComposite: "intersect" }), how({ WebkitMaskComposite: "xor, source-over" }), how({ WebkitMaskComposite: "source-in" }), how({ WebkitMaskComposite: "source-out" })],
    [["intersect", "intersect"], ["exclude", "add"], ["intersect", "intersect"], ["subtract", "subtract"]]);
  assert.deepEqual(how({ WebkitMaskComposite: "xor", maskComposite: "subtract" }), ["subtract", "subtract"], "manda la última");
  assert.deepEqual([masksOf({ mask: "none" }), masksOf({ maskSize: "5px" }), masksOf({ color: "red" })], [null, null, null]);
});

/** Alfa de unos nodos en un punto: los degradados de estas pruebas son de un solo color. */
function alphaAt(nodes, x, y) {
  return nodes.reduce((under, n) => {
    if (n.type === "group") {
      let own = alphaAt([n.children].flat(), x, y);
      if (n.matte) {
        const { by, mode, invert } = n.matte;
        const seen = alphaAt([by].flat(), x, y) * (mode === "luma" ? 0.5 : 1); // en ellas, lo que se mide por lo claro es gris
        own *= invert ? 1 - seen : seen;
      }
      return n.blend === "plus-lighter" ? own + under : own + under * (1 - own);
    }
    const own = x >= n.x && x < n.x + n.width && y >= n.y && y < n.y + n.height ? (n.color ? 1 : Number(/([\d.]+)\)$/.exec(n.gradient.from ?? n.gradient.stops[0][1])[1])) : 0;
    return own + under * (1 - own);
  }, 0);
}

test("maskMatte: las capas se juntan de abajo arriba como dice mask-composite, también donde son translúcidas", () => {
  const warnings = [];
  const opts = { w: 100, h: 50, radius: 0, border: [0, 0, 0, 0], padding: [10, 10, 10, 10], ts: TS, sizeOf: () => null, warn: (w) => warnings.push(w) };
  const at = (mask, more) => {
    const { by, mode = "alpha" } = maskMatte(masksOf({ mask, ...more }), opts);
    return [[50, 25], [5, 25]].map(([x, y]) => Math.round(alphaAt(by, x, y) * (mode === "luma" ? 0.5 : 1) * 1000) / 1000); // dentro del contenido, y en el padding
  };
  const [inner, solid, part] = ["linear-gradient(#000 0 0) content-box", "linear-gradient(#000 0 0)", "linear-gradient(#0008 0 0)"];
  const a = 0.533; // #0008
  assert.deepEqual(at(`${inner}, ${solid}`, { maskComposite: "exclude" }), [0, 1], "el borde con degradado de siempre");
  assert.deepEqual(at(`${solid}, ${inner}`, { maskComposite: "exclude" }), [0, 1]);
  assert.deepEqual(at(`${inner}, ${part}`, { maskComposite: "exclude" }), [0.467, a]);
  assert.deepEqual(at(`${part}, ${part}`, { maskComposite: "exclude" }), Array(2).fill(0.498));
  assert.deepEqual(at(`${inner}, ${part}`, { maskComposite: "intersect" }), [a, 0]);
  assert.deepEqual(at(`${solid}, ${part}`, { maskComposite: "intersect" }), [a, a]);
  assert.deepEqual(at(`${part}, ${inner}`, { maskComposite: "subtract" }), [0, a]);
  assert.deepEqual(at(`${inner}, ${solid}`, { maskComposite: "subtract" }), [0, 0]);
  assert.deepEqual(at(`${part}, ${inner}`), [1, a]);
  assert.deepEqual(at(`${solid}, ${inner}, ${part}`, { maskComposite: "intersect, exclude" }), [0.467, a], "cada capa, con todo lo de debajo");
  assert.deepEqual(at(`${part}`, { maskMode: "luminance" }), Array(2).fill(0.267));
  assert.deepEqual(at(`${inner}, ${part}`, { maskMode: "alpha, luminance" }), [1, 0.267]);
  assert.deepEqual(at(solid, { maskSize: "0 0" }), [0, 0], "sin tamaño no deja ver nada");
  assert.deepEqual(warnings, []);
  // Lo que no se sabe pintar no cuenta, en vez de taparlo todo.
  assert.deepEqual(at(`url(#m), ${inner}`), [1, 0]);
  assert.equal(maskMatte(masksOf({ mask: "element(#a)" }), opts), null);
  assert.deepEqual(warnings, ['mask: "url(#m)" is not supported (use gradients and the url() of an image)', 'mask: "element(#a)" is not supported (use gradients and the url() of an image)']);
});
