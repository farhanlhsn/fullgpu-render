import assert from "node:assert/strict";
import { test } from "node:test";
import { StyleSheets } from "./stylesheet.mjs";
import { frameStyles, Styler } from "./styles.mjs";

const env = { width: 1280, height: 720 };
const tags = { h1: { fontSize: "2em", fontWeight: 700, marginTop: "0.67em", marginBottom: "0.67em" }, p: { marginTop: "1em", marginBottom: "1em" } };
const ua = ({ type }) => tags[type];
const h = (type, props, ...children) => ({ type, props: props ?? {}, children: children.map((c) => (typeof c === "string" ? { type: "#text", text: c, children: [] } : c)) });

function run(css, tree, warnings = []) {
  const warn = (m) => warnings.push(m);
  return new Styler(new StyleSheets([css].flat(), env, warn), { ...env, ua, warn }).apply([tree].flat());
}
const one = (css, props, warnings) => ({ ...run(`.a{${css}}`, h("div", { className: "a", ...props }), warnings).at(-1).props.style });

test("los atajos acaban en los nombres que lee el layout", () => {
  assert.deepEqual(one("margin: 1px 2px; padding: 5px"), { marginTop: "1px", marginRight: "2px", marginBottom: "1px", marginLeft: "2px", paddingTop: "5px", paddingRight: "5px", paddingBottom: "5px", paddingLeft: "5px" });
  assert.deepEqual(one("margin: 4px; margin-left: 0"), { marginTop: "4px", marginRight: "4px", marginBottom: "4px" });
  assert.deepEqual(one("padding-inline: 3px 4px; inset: 0"), { paddingLeft: "3px", paddingRight: "4px", top: 0, right: 0, bottom: 0, left: 0 });
  assert.deepEqual(one("border: 2px solid red"), { borderWidth: "2px", borderStyle: "solid", borderColor: "red" });
  assert.deepEqual(one("border-bottom: 2px solid red"), { borderBottom: "2px solid red" });
  assert.deepEqual(one("border: 0 solid; border-color: blue"), {});
  assert.deepEqual(one("border-radius: 8px"), { borderRadius: "8px" });
  assert.deepEqual(one("border-radius: 8px 8px 0 0"), { borderTopLeftRadius: "8px", borderTopRightRadius: "8px" });
  assert.deepEqual(one("border-radius: 10px / 20px"), { borderRadius: "10px / 20px" });
  assert.deepEqual(one("background: linear-gradient(red, blue), yellow"), { background: "linear-gradient(red, blue), yellow" });
  assert.deepEqual(one("outline: 2px solid red; outline-offset: 3px"), { outline: "2px solid red", outlineOffset: "3px" });
  assert.deepEqual(one("outline: none; outline-offset: 3px"), {});
  assert.deepEqual(one("color: red; all: unset; width: 3px"), { display: "inline", width: "3px" });
  assert.deepEqual(one("background: red"), { backgroundColor: "red" });
  assert.deepEqual(one("background: linear-gradient(red, blue)"), { backgroundImage: "linear-gradient(red, blue)" });
  assert.deepEqual(one("background: url(a.png) center / cover; background-color: red"), { background: "url(a.png) center / cover", backgroundColor: "red" });
  assert.deepEqual(one("gap: 4px 8px; overflow: hidden"), { rowGap: "4px", columnGap: "8px", overflow: "hidden" });
  assert.deepEqual(one("font: italic 700 20px/1.5 'My Font', serif"), { fontStyle: "italic", fontWeight: 700, fontSize: 20, lineHeight: 1.5, fontFamily: "'My Font', serif" });
  assert.deepEqual(one("flex: 1 1 0%; line-height: 1.25; opacity: .5"), { flex: "1 1 0%", lineHeight: 1.25, opacity: 0.5 });
});

test("el style propio manda, también con atajos", () => {
  assert.equal(one("padding: 5px", { style: { padding: 10 } }).padding, 10);
  assert.equal("paddingTop" in one("padding: 5px", { style: { padding: 10 } }), false);
  assert.equal(one("background: red", { style: { background: "blue" } }).backgroundColor, undefined);
  const own = { color: "blue" };
  one("color: red", { style: own });
  assert.deepEqual(own, { color: "blue" }); // el objeto del proyecto no se toca
  assert.equal(one("padding-top: 5px !important", { style: { padding: 10 } }).paddingTop, "5px");
});

test("propiedades propias: heredadas, en el style, con reserva y @property", () => {
  const css = ":root{--c: red; --s: calc(var(--n) * 2px); --n: 3} .b{--n: 5; color: var(--c); width: calc(var(--n) * 1px); height: var(--nope, 7px)}";
  const [box] = run(css, h("div", { style: { "--c": "blue" } }, h("i", { className: "b", style: { left: "var(--n)", top: "var(--c, 1px)" } })));
  const s = box.children[0].props.style;
  assert.equal(s.color, "blue");
  assert.equal(s.width, "5px");
  assert.equal(s.height, "7px");
  assert.equal(s.top, "blue");
  assert.equal("--c" in box.props.style, false);
  const prop = '@property --k{syntax:"*";inherits:false;initial-value:4px} .a{--k: 9px; width: var(--k)} .b{width: var(--k)}';
  const [a] = run(prop, h("div", { className: "a" }, h("i", { className: "b" })));
  assert.equal(a.props.style.width, "9px");
  assert.equal(a.children[0].props.style.width, "4px");
  // Un ciclo deja la propiedad sin valor.
  assert.equal(one("--x: var(--y); --y: var(--x); color: var(--x, green)").color, "green");
  assert.equal(one("color: red; color: var(--nope)").color, undefined);
});

test("em, rem, currentcolor e inherit", () => {
  const css = "html{font-size:10px} .a{font-size:3rem; color: red; border-width: 4px} .b{font-size: 0.5em; width: calc(2em + 1rem); box-shadow: 0 0 1em currentColor; border: inherit}";
  const [a] = run(css, h("div", { className: "a" }, h("div", { className: "b" })));
  const s = a.children[0].props.style;
  assert.equal(a.props.style.fontSize, 30);
  assert.equal(s.fontSize, 15);
  assert.equal(s.width, "40px");
  assert.equal(s.boxShadow, "0 0 1em currentColor"); // el layout pone el del elemento
  assert.equal(one("font-size: 200%", {}).fontSize, 32);
});

test("un reset no convierte en caja lo que no lo era, y sí quita lo del navegador", () => {
  const reset = "*,::before,::after{box-sizing:border-box;margin:0;padding:0;border:0 solid} h1{font-size:inherit;font-weight:inherit}";
  const [d] = run(reset, h("div", {}, h("span", {}, "x"), h("h1", {}, "t"), h("p", {}, "p")));
  const [span, h1, p] = d.children.map((c) => c.props.style);
  assert.deepEqual(d.props.style, {});
  assert.deepEqual(span, {});
  assert.deepEqual(h1, { marginTop: 0, marginBottom: 0, fontSize: 16, fontWeight: 400 });
  assert.deepEqual(p, { marginTop: 0, marginBottom: 0 });
});

test("::before y ::after con content", () => {
  const css = ".q::before{content:'\\201C'; color:red} .q::after{content: attr(data-x) ' fin'} .q i::after{color:blue} .n::before{content:''; width:4px}";
  const [q, n] = run(css, [h("p", { className: "q", "data-x": "7" }, "hola", h("i", {})), h("p", { className: "n" })]);
  assert.deepEqual(q.children.map((c) => c.text ?? c.children[0]?.text ?? ""), ["“", "hola", "", "7 fin"]);
  assert.equal(q.children[0].props.style.color, "red");
  assert.equal(n.children[0].props.style.width, "4px");
  assert.equal(n.children[0].children.length, 0);
});

test("translate, scale y rotate llegan tal cual: es el layout quien los pone delante de transform", () => {
  assert.deepEqual(one("translate: 10px 20px; scale: 1.5; transform: skewX(3deg)"), { translate: "10px 20px", scale: 1.5, transform: "skewX(3deg)" });
  assert.deepEqual(one("translate: -50% -50%", { style: { transform: "rotate(5deg)" } }), { translate: "-50% -50%", transform: "rotate(5deg)" });
  assert.deepEqual(one("scale: none; rotate: none; translate: none"), {});
});

test("dentro de un <svg> solo llega lo que un svg entiende", () => {
  const [svg] = run("*{margin:0;padding:4px} .f{fill:red;stroke-width:3} svg{display:block}", h("svg", {}, h("path", { className: "f" })));
  assert.deepEqual(svg.children[0].props.style, { fill: "red", strokeWidth: "3" });
  assert.equal(svg.props.style.display, "block");
  const [icon] = run(".s{stroke:currentcolor}", h("svg", { className: "s" }, h("path", { className: "s" })));
  assert.deepEqual([icon.props.style, icon.children[0].props.style], [{ stroke: "currentColor" }, { stroke: "currentColor" }]);
});

test("animation y transition avisan, una hoja sin ellas no", () => {
  const w = [];
  one("animation: spin 1s; transition: all .2s", {}, w);
  assert.match(w.join("\n"), /CSS animations do not run/);
  assert.match(w.join("\n"), /CSS transitions do nothing/);
  w.length = 0;
  one("transition: none; animation: none; cursor: pointer", {}, w);
  assert.deepEqual(w, []);
});

test("el fondo de la página va detrás de todo", () => {
  const out = run("body{background:#123456;color:white;font-family:Georgia}", h("div", {}));
  assert.equal(out.length, 2);
  assert.equal(out[0].props.style.backgroundColor, "#123456");
  assert.equal(out[0].props.style.width, 1280);
});

test("los estilos repetidos se calculan una vez, y cambian con el style propio", () => {
  const warn = () => {};
  const st = new Styler(new StyleSheets([".a{color:var(--c, red); width: 1em}"], env, warn), { ...env, ua, warn });
  const frame = (c, size) => st.apply([h("div", { style: { "--c": c, fontSize: size } }, h("i", { className: "a" }))])[0].children[0].props.style;
  assert.equal(frame("blue", 10).color, "blue");
  const before = st.count;
  assert.equal(frame("blue", 10).color, "blue");
  assert.equal(st.count, before);
  assert.equal(frame("green", 10).color, "green");
});

test("lo que se hereda de la página llega ya calculado", () => {
  const st = new Styler(new StyleSheets([":root{--l: calc(3 / 2)} html{line-height: var(--l); letter-spacing: .1em; font-size: 20px} body{font-family: A,\n   B}"], env), { ...env, ua });
  assert.deepEqual(st.text, { fontSize: 20, lineHeight: 1.5, letterSpacing: "2px", fontFamily: "A, B" });
});

test("unstyled() avisa una vez de las clases que no tienen hoja de estilos", async () => {
  const seen = async (css, ...tree) => {
    let n = 0;
    const styled = frameStyles({ css, ...env, warn() {}, unstyled: () => n++ });
    for (let i = 0; i < 2; i++) await styled(tree);
    return n;
  };
  const deep = h("div", null, h("p", { className: "a" }, "x"));
  assert.deepEqual([await seen("", deep), await seen(".a{color:red}", deep), await seen("", h("style", null, ".a{color:red}"), deep), await seen("", h("div", null, "x"))], [1, 0, 0, 0]);
});
