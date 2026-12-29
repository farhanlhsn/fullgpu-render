// @remotion/rough-notation. Los puntos esperados son los del marcado de Remotion 4.0.552 sobre un elemento de 200 x 50; el roughjs de
// aquí es falso y devuelve las líneas que le piden, sin temblor.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createElement as h } from "./react.mjs";
import { renderFrame } from "./runtime.mjs";
import { layoutFrame } from "./layout.mjs";
import { annotations, drawn, strokes } from "./rough-notation.mjs";

const asked = [];
const sets = (...points) => ({ sets: [{ ops: points.map((data, i) => ({ op: i ? "lineTo" : "move", data })) }] });
const rough = {
  line: (x1, y1, x2, y2, o) => (asked.push(o), sets([x1, y1], [x2, y2])),
  ellipse: (x, y, w, hh, o) => (asked.push(o), sets([x, y], [w, hh])),
};
const lines = (kind, props = {}) => strokes(rough, kind, props, 200, 50).map(({ d, width }) => `${d.replace(/[ML]/g, "")} w${width}`);

test("cada anotación pide a roughjs las líneas de Remotion, en su orden", () => {
  assert.deepEqual(lines("highlight"), ["0 25 200 25 w50", "200 25 0 25 w50"]);
  assert.deepEqual(lines("underline", { padding: { top: 4, left: 9 }, strokeWidth: 3 }), ["0 54 200 54 w3", "200 54 0 54 w3"]);
  assert.deepEqual(lines("strikeThrough", { rtl: true }), ["200 25 0 25 w20"]);
  assert.deepEqual(lines("crossedOff", { iterations: 2 }), ["0 0 200 50 w20", "200 50 0 0 w20", "200 0 0 50 w20", "0 50 200 0 w20"]);
  assert.deepEqual(lines("box", { iterations: 1, padding: { left: 3, bottom: 1 } }), ["-3 0 200 0 w7", "200 0 200 51 w7", "200 51 -3 51 w7", "-3 51 -3 0 w7"]);
  assert.deepEqual(lines("bracket", { bracketLeft: true, bracketTop: true, bracketBottom: true }), ["0 50 200 50 w20", "0 0 200 0 w20", "0 0 0 50 w20", "200 0 200 50 w20"]);
  assert.deepEqual(lines("circle", { box: "inside", iterations: 1 }), ["100 25 200 50 w20"]);
});

test("la semilla: los trazos de una anotación siguen la misma serie, y los de <Highlight> y <Circle> cada uno la suya", () => {
  const series = (kind, props) => (asked.splice(0), lines(kind, props), asked.map((o) => o.randomizer.next().toFixed(4)));
  const [one, two, three] = [1, 2, 3].map((s) => (Math.imul(48271, s) / 2 ** 31).toFixed(4));
  assert.deepEqual(series("highlight"), [one, two]);
  assert.deepEqual(series("circle", { seed: 2 }), [two, three]);
  assert.notDeepEqual(series("underline"), [one, two]);
  assert.equal(asked[0].randomizer, asked[1].randomizer);
  assert.deepEqual([asked[0].roughness, asked[0].maxRandomnessOffset], [1.5, 5]);
  series("highlight", { roughness: 1, bowing: 0 });
  assert.deepEqual([asked[0].roughness, asked[0].bowing], [1, 0]);
});

test("progress se reparte por igual entre los trazos, uno detrás de otro", () => {
  const list = [{ d: "M0 0 L10 0", width: 1 }, { d: "M0 0 L30 0", width: 1 }];
  const state = (p) => drawn(list, p).map(({ dash }) => dash?.[0] ?? "todo");
  assert.deepEqual([0, 0.25, 0.5, 0.75, 1, 2].map(state), [[], [5], ["todo"], ["todo", 15], ["todo", "todo"], ["todo", "todo"]]);
});

test("el dibujo mide lo que el contenido, detrás de él en <Highlight> y delante en los demás", async () => {
  const { Highlight, Underline } = annotations(rough);
  const size = { width: 400, height: 200, fps: 30, durationInFrames: 30 };
  const measure = async (specs) => specs.map((s) => ({ width: 60, height: 20, baseline: 20, lines: 1, normalLineHeight: 20, boxes: (s.runs ?? []).filter((r) => r.box).map(() => ({ x: 0, y: 0 })) }));
  const nodes = async (el, frame = 0) => {
    const flat = (list) => list.flatMap((n) => (n.type === "group" ? flat(n.children) : [n]));
    return flat(await layoutFrame(renderFrame(h("div", { style: { display: "flex", flexDirection: "column" } }, el), { ...size, frame }), { ...size, measure }));
  };
  const content = h("div", { style: { width: 60, height: 20, backgroundColor: "#ff0000" } });
  const [back, front] = await nodes(h(Highlight, { progress: 1, color: "#00ff00", iterations: 1 }, content));
  assert.deepEqual([back.type, back.width, back.height, front.type], ["svg", 60, 20, "rect"]);
  assert.match(back.svg, /<path d="M0 10 L60 10" fill="none" stroke="#00ff00" stroke-width="20"/);
  assert.deepEqual((await nodes(h(Underline, { progress: 1 }, content))).map((n) => n.type), ["rect", "svg"]);
  assert.deepEqual((await nodes(h(Underline, { progress: 1, disabled: true }, content))).map((n) => n.type), ["rect"]);
  assert.deepEqual(await nodes(h(Underline, { progress: 1, from: 5 }, content)), []);
});
