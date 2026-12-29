// useGsapTimeline(). El gsap de aquí es falso y hace lo justo: apunta sus tweens y, al llevarlo a un segundo, escribe estilos como
// el de verdad (que se ha comparado con Remotion 4.0.552 fotograma a fotograma).
import { test } from "node:test";
import assert from "node:assert/strict";
import { createElement as h } from "./react.mjs";
import { renderFrame } from "./runtime.mjs";
import { AbsoluteFill, Sequence } from "./remotion.mjs";
import { resetEnv, setWarn } from "./env.mjs";
import { hook, playTimelines } from "./gsap.mjs";

const dom = globalThis[Symbol.for("fullgpu.gsap")];
/** Un gsap con to() y set(): interpola números en línea recta desde lo que dice getComputedStyle(). */
function fake() {
  const all = [];
  const timeline = (options) => {
    const tweens = [];
    const own = {
      options, killed: false,
      to: (targets, vars) => (tweens.push({ vars, list: typeof targets === "string" ? [...dom.document.querySelectorAll(targets)] : [targets].flat(), targets() { return this.list; }, duration: () => 1 }), own),
      from: (...a) => own.to(...a), fromTo: (t, a, b) => own.to(t, b), set: (...a) => own.to(...a), add: () => own,
      getChildren: () => tweens, duration: () => tweens.length, kill: () => (own.killed = true),
      totalTime: (t) => {
        for (const { list, vars } of tweens) for (const el of list) for (const [k, v] of Object.entries(vars)) if (typeof v === "number") el.style[k] = `${parseFloat(dom.getComputedStyle(el)[k]) + (v - parseFloat(dom.getComputedStyle(el)[k])) * t}`;
      },
    };
    all.push(own);
    return own;
  };
  return { all, timeline, globalTimeline: { getChildren: () => all.filter((t) => !t.killed) }, utils: { selector: (el) => (s) => [...el.querySelectorAll(s)] } };
}

const size = { width: 200, height: 100, fps: 10, durationInFrames: 60 };
/** Los nodos de un fotograma, animados. `tree(ref)`: el proyecto. */
function frame(build, tree, f = 5, gsap = fake()) {
  const use = hook(gsap);
  const App = () => tree(use(build));
  const nodes = renderFrame(h(App), { ...size, frame: f });
  playTimelines(nodes);
  return nodes;
}
const find = (nodes, name) => nodes.flatMap((n) => [...(n.props?.className === name ? [n] : []), ...find(n.children ?? [], name)]);

test("los estilos de la línea de tiempo llegan a los nodos, con el segundo del fotograma y sin perder los demás", () => {
  const box = (ref) => h(AbsoluteFill, { ref }, h("div", { className: "a", style: { opacity: 0, color: "red" } }), h("div", { className: "b" }));
  const nodes = frame(({ timeline, selector }) => void timeline.to(selector(".a"), { opacity: 1 }).to(".b", { opacity: 0 }), box);
  assert.deepEqual(find(nodes, "a")[0].props.style, { opacity: "0.5", color: "red" });
  assert.deepEqual(find(nodes, "b")[0].props.style, { opacity: "0.5" });
  // El segundo es el de donde está el hook, y nada pasa de un fotograma a otro.
  const gsap = fake();
  const use = hook(gsap);
  const Part = () => h("div", { ref: use(({ timeline, scope }) => void timeline.to(scope, { opacity: 0 })), className: "p" });
  const at = (f) => {
    const list = renderFrame(h(Sequence, { from: 10 }, h(Part)), { ...size, frame: f });
    playTimelines(list);
    return find(list, "p")[0].props.style.opacity;
  };
  assert.deepEqual([12, 17, 12].map(at), ["0.8", "0.30000000000000004", "0.8"]);
  assert.ok(gsap.all.every((t) => t.killed && t.options.paused));
});

test("selectores: solo los elementos de dentro de la ref", () => {
  const list = [];
  const look = (...all) => ({ selector }) => void list.push(...all.map((s) => selector(s).map((e) => e.id).join("")));
  const li = (id, props) => h("li", { key: id, id, ...props });
  const tree = (ref) => h("div", null, h("b", { id: "z" }), h("div", { ref, className: "top" }, h("ul", { className: "x list" }, [li("1"), li("2", { "data-n": "dos tres" }), li("3", { className: "x" }), li("4")]), h("p", { id: "p" }, "texto", h("b", { id: "b" }))));
  frame(look("li", ".x", "#p", "[data-n]", "[data-n~=tres]", "[data-n='dos']", "li:nth-child(odd)", "li:nth-child(2n+2)", "li:last-child", "ul > li:first-child", ".top b", "ul ~ p > b", "li + .x, #p", ".list li.x", "b"), tree);
  assert.deepEqual(list, ["1234", "3", "p", "2", "2", "", "13", "24", "4", "1", "b", "b", "3p", "3", "b"]);
  assert.throws(() => frame(look("li:hover"), tree), /the selector "li:hover" is not supported by useGsapTimeline\(\)/);
});

test("lo que se lee de un elemento: su estilo, lo heredado, los lados de un atajo y los atributos de un <svg>", () => {
  const got = {};
  frame(({ selector }) => {
    const read = (s, ...keys) => selector(s).map((e) => keys.map((k) => dom.getComputedStyle(e)[k]).join("|"))[0];
    got.div = read(".a", "width", "color", "opacity", "marginLeft", "borderTopLeftRadius", "backgroundColor", "letterSpacing", "lineHeight");
    got.transform = [read(".a", "transform"), read(".b", "transform")];
    got.circle = [read("circle", "fill", "strokeWidth"), selector("circle")[0].getAttribute("stroke-width"), selector("circle")[0].getBBox()];
    selector("circle")[0].setAttribute("stroke-width", 9);
    selector("circle")[0].setAttribute("r", 3);
  }, (ref) => h("div", { ref, style: { color: "#010203", lineHeight: 2 } },
    h("div", { className: "a", style: { width: 40, margin: "1px 2px 3px 4px", borderRadius: 5, background: "red", transform: "translate(3px, 4px) scale(2)" } }),
    h("div", { className: "b", style: { width: 40, height: 20, transform: "translateX(50%) skewX(45deg)" } }),
    h("svg", null, h("circle", { cx: 10, cy: 20, r: 5, strokeWidth: 2, fill: "blue" }))));
  assert.equal(got.div, "40px|#010203|1|4px|5px|red|normal|2");
  assert.match(got.transform[0], /^matrix\(2, 0, 0, 2, 3, 4\)$/);
  assert.match(got.transform[1], /^matrix\(1, 0, (0\.99+\d*|1), 1, 20, 0\)$/);
  assert.deepEqual(got.circle, ["blue|2", "2", { x: 5, y: 15, width: 10, height: 10 }]);
});

test("los atributos cambian con el nombre que tienen en los props", () => {
  const nodes = frame(({ scope }) => {
    const c = scope.querySelector("circle");
    c.setAttribute("stroke-width", 9);
    c.setAttribute("r", 3);
  }, (ref) => h("svg", { ref }, h("circle", { className: "c", strokeWidth: 2, r: 5 })));
  const { strokeWidth, r } = find(nodes, "c")[0].props;
  assert.deepEqual([strokeWidth, r, "stroke-width" in find(nodes, "c")[0].props], ["9", "3", false]);
});

test("una medida sin unidad se ignora, como en un navegador", () => {
  const nodes = frame(({ scope: { style } }) => {
    Object.assign(style, { letterSpacing: "4", left: 0, opacity: 0.5, zIndex: 3 });
    style.setProperty("margin-left", "2px");
    style.setProperty("margin-left", "7");
  }, (ref) => h("div", { ref, className: "a", style: { letterSpacing: 1 } }));
  assert.deepEqual(find(nodes, "a")[0].props.style, { letterSpacing: 1, left: "0", opacity: "0.5", zIndex: "3", marginLeft: "2px" });
});

test("una variable de CSS no se anima, y avisa una vez", () => {
  const warnings = [];
  resetEnv();
  setWarn((m) => warnings.push(m));
  const nodes = frame(({ scope: { style } }) => {
    style.setProperty("--gap", "4px");
    style.setProperty("--gap", "5px");
  }, (ref) => h("div", { ref, className: "a", style: { width: "var(--gap)" } }));
  setWarn(() => {});
  assert.deepEqual(find(nodes, "a")[0].props.style, { width: "var(--gap)" });
  assert.ok(warnings.length && warnings.every((w) => /--gap is not animated/.test(w)));
});

test("lo que Remotion rechaza también es un error aquí, y sin gsap se dice cómo instalarlo", () => {
  const tree = (ref) => h("div", { ref });
  const run = (build) => () => frame(build, tree);
  assert.throws(run(({ timeline, scope }) => void timeline.to(scope, { opacity: 1, onComplete: () => {} })), /onComplete is not supported in useGsapTimeline\(\)/);
  assert.throws(run(({ timeline }) => void timeline.call(() => {})), /is not supported in useGsapTimeline\(\)/);
  assert.throws(run(({ timeline, scope }) => void timeline.to(scope, { x: "random(0, 100)" })), /every frame would get another value/);
  assert.throws(run(({ timeline }) => void timeline.to({ n: 1 }, { n: 5 })), /animates elements: for a number, use useCurrentFrame\(\)/);
  assert.throws(run(async () => {}), /must be synchronous/);
  const gsap = fake();
  assert.throws(() => frame(({ scope }) => void gsap.timeline().to(scope, { opacity: 1 }), tree, 5, gsap), /is not in its timeline/);
  assert.throws(() => renderFrame(h(() => tree(hook(null)(() => {}))), { ...size, frame: 0 }), /useGsapTimeline\(\) needs the gsap package: npm install gsap/);
});

test("lo que depende de un tamaño que aún no se sabe avisa una vez", () => {
  resetEnv();
  const warnings = [];
  setWarn((m) => warnings.push(m));
  frame(({ selector }) => void selector("p")[0].offsetWidth, (ref) => h("div", { ref }, h("p", null, "hola")));
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /the width of <p> is not known before the layout/);
});
