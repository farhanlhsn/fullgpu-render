// Tests de <svg>: nodos anfitrión -> marcado SVG para el motor, y su tamaño.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createElement as h, createContext, useContext } from "./react.mjs";
import { renderFrame } from "./runtime.mjs";
import { svgMarkup, svgSize } from "./svg.mjs";

const TS = { color: "rgb(1, 2, 3)", fontFamily: 'Inter, "Segoe UI"', fontSize: 20, fontWeight: 700, fontStyle: "normal" };

function markup(el, { warnings = [], ts = TS, size = [24, 24] } = {}) {
  const [host] = renderFrame(el, { id: "T", width: 100, height: 100, fps: 30, durationInFrames: 1, frame: 0 });
  return svgMarkup(host, { ts, width: size[0], height: size[1], warn: (m) => warnings.push(m) });
}
const inner = (el, opts) => markup(h("svg", { viewBox: "0 0 10 20" }, el), opts).replace(/^<svg[^>]*>|<\/svg>$/g, "");

test("la raíz lleva el tamaño de su caja, no el de sus atributos ni su estilo de layout", () => {
  const el = h("svg", { width: 10, height: "1em", viewBox: "0 0 24 24", xmlns: "http://www.w3.org/2000/svg", className: "icon", fill: "none", style: { position: "absolute", opacity: 0.5, width: 80 } });
  assert.equal(markup(el), '<svg width="24" height="24" viewBox="0 0 24 24" fill="none"></svg>');
});

test("los atributos de React pasan a los de SVG", () => {
  const el = h("path", { d: "M0 0", strokeWidth: 2, strokeLinecap: "round", vectorEffect: "none", gradientUnits: "userSpaceOnUse", stdDeviation: 3, xlinkHref: "#a", "stroke-dasharray": "1 2", pathLength: 1 });
  assert.equal(inner(el), '<path d="M0 0" stroke-width="2" stroke-linecap="round" vector-effect="none" gradientUnits="userSpaceOnUse" stdDeviation="3" href="#a" stroke-dasharray="1 2" pathLength="1"></path>');
});

test("lo que no es del dibujo no pasa: eventos, objetos, null, data-*, key, className", () => {
  const el = h("rect", { key: 1, x: 1, y: null, onClick: () => {}, className: "a", "data-x": 1, "aria-hidden": true, foo: {}, width: undefined, tabIndex: false });
  assert.equal(inner(el), '<rect x="1"></rect>');
});

test("style de un elemento: gana a los atributos, y la geometría va como atributo", () => {
  assert.equal(inner(h("circle", { r: 1, fill: "red", style: { r: 5, fill: "blue", strokeWidth: 3, mixBlendMode: "screen", transition: "all 1s", cursor: "pointer" } })), '<circle r="5" fill="red" style="fill:blue;stroke-width:3;mix-blend-mode:screen"></circle>');
  const warnings = [];
  assert.equal(inner(h("g", { style: { display: "none" } })), "");
  inner(h("g", { style: { animation: "x 1s", offsetPath: "path('M0 0')" } }), { warnings });
  assert.deepEqual(warnings, ["style.animation on <g> inside <svg> is not supported yet", "style.offsetPath on <g> inside <svg> is not supported yet"]);
});

test("transform de CSS pasa a SVG, con px, grados y porcentajes del viewBox", () => {
  const t = (style, props) => inner(h("g", { ...props, style })).match(/^<g (.*)><\/g>$/)[1];
  assert.equal(t({ transform: "translate(10px, 50%) rotate(0.25turn) scale(2, 3)" }), 'transform="translate(10 10) rotate(90) scale(2 3)"');
  assert.equal(t({ transform: "translateX(1px) translateY(2px) scaleY(4) skewX(10deg) matrix(1, 0, 0, 1, 5, 6)" }), 'transform="translate(1 0) translate(0 2) scale(1 4) skewX(10) matrix(1 0 0 1 5 6)"');
  assert.equal(t({ transform: "rotate(45deg)", transformOrigin: "center" }, { transform: "scale(9)" }), 'transform="rotate(45)" transform-origin="50% 50%"');
  assert.equal(t({ rotate: "10deg", scale: 2, translate: "3px 4px", transformOrigin: "5px bottom" }), 'transform="translate(3 4) rotate(10) scale(2)" transform-origin="5px 100%"');
  assert.equal(inner(h("g", { transform: "scale(9)", style: { transform: "none" } })), "<g></g>");
  assert.equal(inner(h("g", { transform: "rotate(45 5 5)" })), '<g transform="rotate(45 5 5)"></g>', "el atributo ya es de SVG");
  const warnings = [];
  inner(h("g", { style: { transform: "rotateX(20deg)" } }), { warnings });
  assert.deepEqual(warnings, ["transform rotateX() on <g> inside <svg> is not supported yet"]);
});

test("transform-box: fill-box gira en torno a la caja del elemento; sin transform no cambia nada", () => {
  const box = { transformBox: "fill-box" };
  assert.equal(inner(h("rect", { style: { ...box, transform: "rotate(9deg)", transformOrigin: "center" } })), '<rect transform="rotate(9)" id="fullgpu-1" data-box-origin="50% 50%"></rect>');
  assert.equal(inner(h("rect", { id: "a", style: { ...box, transform: "rotate(9deg)" } })), '<rect id="a" transform="rotate(9)" data-box-origin="0px 0px"></rect>');
  assert.equal(inner(h("path", { transformOrigin: "50 50", style: box })), '<path transform-origin="50px 50px"></path>');
});

test("currentColor y las letras vienen del padre, solo si hacen falta", () => {
  assert.match(markup(h("svg", null, h("path", { stroke: "currentColor" }))), /^<svg [^>]*style="color:rgb\(1, 2, 3\)"/);
  assert.match(markup(h("svg", null, h("text", { x: 1 }, "a < b & ", 7))), /^<svg [^>]*style="font-family:Inter, &quot;Segoe UI&quot;;font-size:20;font-weight:700"[^>]*><text x="1">a &lt; b &amp; 7<\/text>/);
  assert.match(markup(h("svg", { style: { fontSize: 12 }, fontFamily: "Arial" }, h("text", null, "a")), { ts: { ...TS, fontSize: 12 } }), /^<svg [^>]*font-family="Arial" style="font-size:12;font-weight:700"/);
});

test("los componentes y contextos de dentro se evalúan como en React", () => {
  const Ctx = createContext("red");
  const Dot = ({ x }) => h("circle", { cx: x, fill: useContext(Ctx) });
  assert.equal(inner(h(Ctx.Provider, { value: "blue" }, [1, 2].map((x) => h(Dot, { key: x, x })))), '<circle cx="1" fill="blue"></circle><circle cx="2" fill="blue"></circle>');
});

test("dangerouslySetInnerHTML entra tal cual, y <style> sin escapar sus selectores", () => {
  assert.equal(inner(h("g", { dangerouslySetInnerHTML: { __html: '<path d="M0 0"/>' } })), '<g><path d="M0 0"/></g>');
  assert.equal(inner(h("style", null, "g > path { fill: red }")), "<style>g &gt; path { fill: red }</style>");
});

test("lo que no se puede dibujar se avisa y se salta", () => {
  const warnings = [];
  assert.equal(inner([h("foreignObject", { key: 1 }, h("div", null, "x")), h("div", { key: 2 }), h("image", { key: 3, href: "https://a.com/b.png" }), h("title", { key: 4 }, "t")], { warnings }), "");
  assert.deepEqual(warnings, ["<foreignObject> inside <svg> is not drawn", "<div> inside <svg> is not drawn", "<image> inside <svg> cannot load https://a.com/b.png: use a local file or a data: URL"]);
  assert.equal(inner(h("image", { href: "/logo.png" })), '<image href="logo.png"></image>');
});

test("un color que SVG no entiende se convierte", () => {
  assert.equal(inner(h("rect", { fill: "transparent", stroke: "#12345678", style: { fill: "hsl(120, 100%, 50%)" } })), '<rect fill="transparent" stroke="#12345678" style="fill:hsl(120, 100%, 50%)"></rect>');
  const warnings = [];
  assert.equal(inner(h("rect", { fill: "color-mix(in srgb, red, blue)" }), { warnings }), '<rect fill="rgba(128, 0, 128, 1)"></rect>');
  assert.equal(inner(h("rect", { fill: "var(--x)", style: { stroke: "oklch(0 0 0)" } }), { warnings }), '<rect style="stroke:rgba(0, 0, 0, 1)"></rect>');
  assert.deepEqual(warnings, ["the color var(--x) on <rect> inside <svg> is not supported yet"]);
});

test("cuentas y unidades de la página en px, que es lo que lee resvg", () => {
  assert.equal(inner(h("circle", { r: "calc(1rem / 2)", cx: "50%", style: { strokeWidth: "0.25rem", strokeDasharray: "1rem calc(2px * 3)", cy: "calc(10px + 1px)" } })), '<circle r="8px" cx="50%" cy="11px" style="stroke-width:4px;stroke-dasharray:16px 6px"></circle>');
  assert.equal(inner(h("g", { style: { transform: "translate(calc(1rem * 2), 0) scale(50%)" } })), '<g transform="translate(32 0) scale(0.5)"></g>');
});

test("tamaño: el estilo manda sobre los atributos; lo que falta sale del viewBox", () => {
  const size = (props, style = {}) => svgSize(props, style);
  assert.deepEqual(size({ width: "24", height: 12 }), { width: 24, height: 12 });
  assert.deepEqual(size({ width: "1em", height: "50%" }, { width: 80 }), { width: 80, height: "50%" });
  assert.deepEqual(size({ width: 100, viewBox: "0 0 20 10" }), { width: 100, aspectRatio: 2 });
  assert.deepEqual(size({ width: 24, height: 24 }, { height: "auto", width: 80 }), { width: 80, aspectRatio: 1 });
  assert.deepEqual(size({ viewBox: "0,0,20,10" }, { height: 30 }), { height: 30, aspectRatio: 2 });
  assert.deepEqual(size({ viewBox: "0 0 20 10" }), { width: "100%", aspectRatio: 2 });
  assert.deepEqual(size({}), { width: 300, height: 150 });
  assert.deepEqual(size({ width: 40 }), { width: 40, height: 150 });
});
