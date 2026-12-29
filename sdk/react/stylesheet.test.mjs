import assert from "node:assert/strict";
import { test } from "node:test";
import { StyleSheets, matchMedia } from "./stylesheet.mjs";
import { Styler } from "./styles.mjs";

const env = { width: 1280, height: 720 };
const h = (type, props, ...children) => ({ type, props: props ?? {}, children: children.map((c) => (typeof c === "string" ? { type: "#text", text: c, children: [] } : c)) });

/** Color que la hoja da a cada elemento con `id`, tras aplicar las reglas a un árbol. */
function colors(css, tree, warn = () => {}) {
  const host = new Styler(new StyleSheets([css].flat(), env, warn), { ...env, warn }).apply([tree].flat());
  const out = {};
  const walk = (n) => {
    if (n.props?.id) out[n.props.id] = n.props.style?.color;
    n.children?.forEach(walk);
  };
  host.forEach(walk);
  return out;
}

test("etiqueta, clase, id, atributo y universal, por especificidad y orden", () => {
  const tree = () => h("div", { id: "a", className: "x y", "data-kind": "big one", title: "hola" });
  assert.equal(colors("div{color:red} *{color:blue}", tree()).a, "red");
  assert.equal(colors(".x{color:red} div{color:blue}", tree()).a, "red");
  assert.equal(colors("#a{color:red} .x.y[title]{color:blue}", tree()).a, "red");
  assert.equal(colors(".x{color:red} .y{color:blue}", tree()).a, "blue");
  assert.equal(colors("[data-kind~=one]{color:red} [data-kind=one]{color:blue}", tree()).a, "red");
  assert.equal(colors('[data-kind^="big"]{color:red} [title$=OLA i]{color:blue}', tree()).a, "blue");
  assert.equal(colors(".z{color:red}", tree()).a, undefined);
});

test("combinadores: descendiente, hijo, hermano y siguientes", () => {
  const tree = () => h("div", { className: "a" }, h("p", { id: "p" }), h("section", {}, h("p", { id: "q" })), h("i", { id: "i" }));
  assert.deepEqual(colors(".a p{color:red}", tree()), { p: "red", q: "red", i: undefined });
  assert.deepEqual(colors(".a > p{color:red}", tree()), { p: "red", q: undefined, i: undefined });
  assert.deepEqual(colors("section + i{color:red}", tree()), { p: undefined, q: undefined, i: "red" });
  assert.deepEqual(colors("p ~ i{color:red}", tree()), { p: undefined, q: undefined, i: "red" });
  assert.deepEqual(colors("p + i{color:red}", tree()), { p: undefined, q: undefined, i: undefined });
});

test("pseudoclases de posición, :not, :is, :where y :has", () => {
  const list = () => h("ul", {}, h("li", { id: "a" }), h("li", { id: "b", className: "x" }), h("li", { id: "c" }), h("li", { id: "d" }));
  const on = (sel) => Object.entries(colors(`${sel}{color:red}`, list())).filter(([, v]) => v).map(([k]) => k).join("");
  assert.equal(on("li:first-child"), "a");
  assert.equal(on("li:last-child"), "d");
  assert.equal(on("li:nth-child(2n+1)"), "ac");
  assert.equal(on("li:nth-child(even)"), "bd");
  assert.equal(on("li:nth-last-child(-n+2)"), "cd");
  assert.equal(on("li:not(.x)"), "acd");
  assert.equal(on("li:not(:last-child)"), "abc");
  assert.equal(on(":is(li.x, li:first-child)"), "ab");
  assert.equal(on("li:has(+ .x)"), "a");
  assert.equal(on("li:hover"), "");
  assert.equal(on("ul:has(.nope) li"), "");
  assert.equal(on("ul:has(> .x) li"), "abcd");
  assert.equal(on("li:nth-of-type(3)"), "c");
  // :where() no pesa; :is() pesa lo que el que más.
  assert.equal(colors("li{color:red} :where(#b.x){color:blue}", list()).b, "red");
  assert.equal(colors(":is(li, #zz){color:red} .x{color:blue}", list()).b, "red");
});

test("!important, el style propio y las capas", () => {
  const tree = (style) => h("div", { id: "a", className: "x", style });
  assert.equal(colors(".x{color:red}", tree({ color: "green" })).a, "green");
  assert.equal(colors(".x{color:red !important}", tree({ color: "green" })).a, "red");
  assert.equal(colors("div{color:red !important} .x{color:blue}", tree()).a, "red");
  assert.equal(colors("@layer base, top; @layer top{div{color:red}} @layer base{.x{color:blue}}", tree()).a, "red");
  assert.equal(colors("div{color:red} @layer base{#a{color:blue}}", tree()).a, "red");
  assert.equal(colors("@layer a, b; @layer b{.x{color:red !important}} @layer a{.x{color:blue !important}}", tree()).a, "blue");
  assert.equal(colors("@layer a{.x{color:red} @layer in{#a{color:blue}}}", tree()).a, "red");
});

test("anidado, con y sin &", () => {
  const tree = () => h("div", { className: "card" }, h("p", { id: "p", className: "t" }), h("b", { id: "b" }));
  assert.deepEqual(colors(".card{ & .t{color:red} b{color:blue} }", tree()), { p: "red", b: "blue" });
  assert.deepEqual(colors(".card{ > p{color:red} } .t{ &:first-child{color:blue} }", tree()), { p: "blue", b: undefined });
  assert.deepEqual(colors(".t{ .card &{color:red} } .card{ @media (min-width: 100px){ b{color:blue} } }", tree()), { p: "red", b: "blue" });
});

test("@media por el tamaño de la composición y @supports", () => {
  const tree = () => h("div", { id: "a" });
  const on = (q) => colors(`${q}{div{color:red}}`, tree()).a === "red";
  assert.equal(on("@media (min-width: 1280px)"), true);
  assert.equal(on("@media (min-width: 80.01rem)"), false);
  assert.equal(on("@media screen and (max-width: 1000px), (orientation: landscape)"), true);
  assert.equal(on("@media (600px <= width < 1280px)"), false);
  assert.equal(on("@media (width >= 40rem)"), true);
  assert.equal(on("@media print"), false);
  assert.equal(on("@media not print"), true);
  assert.equal(on("@media (prefers-reduced-motion: reduce)"), false);
  assert.equal(on("@supports (display: grid) and (not (-moz-orient: inline))"), true);
  assert.equal(on("@supports (((-webkit-hyphens: none)) and (not (margin-trim: inline)))"), false);
  assert.equal(matchMedia("(aspect-ratio: 16/9)", env), true);
});

test("una hoja mal escrita o con cosas raras avisa y no rompe", () => {
  const warnings = [];
  const tree = () => h("div", { id: "a" });
  assert.equal(colors(["div{color:red", "div{color:blue}"], tree(), (m) => warnings.push(m)).a, "blue");
  assert.match(warnings[0], /syntax error/);
  warnings.length = 0;
  assert.equal(colors("@container (min-width: 1px){div{color:red}} div{color:blue} :::x{color:red}", tree(), (m) => warnings.push(m)).a, "blue");
  assert.match(warnings.join("\n"), /@container is not supported yet/);
  // Un selector que no vale anula su regla entera, como en un navegador.
  assert.equal(colors("div, div:-moz-nope{color:red}", tree()).a, undefined);
});
