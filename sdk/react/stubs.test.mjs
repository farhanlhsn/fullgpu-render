// <Starburst>: los colores de sus sectores y dónde cae cada uno (medido en fotogramas de Remotion).
import { test } from "node:test";
import assert from "node:assert/strict";
import { resetEnv } from "./env.mjs";
import { createElement as h } from "./react.mjs";
import { Root } from "./runtime.mjs";
import { Starburst } from "./stubs.mjs";

async function svg(props) {
  resetEnv();
  const root = new Root();
  const nodes = await root.render(h(Starburst, props), { id: "A", width: 200, height: 100, fps: 30, durationInFrames: 30, frame: 0 });
  root.unmount();
  const find = (list) => list.flatMap((n) => (n.type === "svg" ? [n] : find(n.children ?? [])));
  return find(nodes)[0];
}
const all = (n, type) => [...(n.type === type ? [n] : []), ...(n.children ?? []).flatMap((c) => all(c, type))];
/** Color que se ve en un punto: el del último sector que lo contiene. */
function at(node, x, y) {
  const inside = (d) => {
    const p = [...d.matchAll(/(-?[\d.e-]+) (-?[\d.e-]+)/g)].map((m) => [Number(m[1]), Number(m[2])]);
    return p.reduce((odd, [x1, y1], i) => {
      const [x2, y2] = p[(i + 1) % p.length];
      return y1 > y !== y2 > y && x < x1 + ((y - y1) * (x2 - x1)) / (y2 - y1) ? !odd : odd;
    }, false);
  };
  return all(node, "path").findLast((p) => inside(p.props.d))?.props.fill;
}
const colors = ["red", "green", "blue", "white"];

test("los rayos van desde la izquierda, en contra de las agujas del reloj en pantalla", async () => {
  const s = await svg({ rays: 4, colors });
  assert.deepEqual([at(s, 90, 60), at(s, 110, 60), at(s, 110, 40), at(s, 90, 40)], colors);
  assert.equal(all(s, "mask").length, 0);
  const turned = await svg({ rays: 4, colors, rotation: 20 });
  assert.deepEqual([at(turned, 110, 52), at(turned, 110, 60)], ["blue", "green"]);
});

test("el origen se mueve en partes del tamaño, con la vertical hacia arriba, y el tamaño puede ser propio", async () => {
  const s = await svg({ rays: 4, colors, originOffsetX: 0.25, originOffsetY: 0.2, width: 400, height: 100 });
  assert.deepEqual([s.props.width, s.props.height], [400, 100]);
  assert.deepEqual([at(s, 299, 31), at(s, 301, 31), at(s, 301, 29), at(s, 299, 29)], colors);
});

test("suavizado y viñeta: pasos hacia el color de al lado y una máscara que acaba en transparente", async () => {
  const s = await svg({ rays: 4, colors: ["#000", "#fff"], smoothness: 1, vignette: 0.25 });
  assert.match(at(s, 120, 50.5), /rgba?\([0-9], [0-9], [0-9]\b/);
  assert.match(at(s, 120, 70), /rgba?\(25\d, 25\d, 25\d/);
  assert.equal(all(s, "stop").at(-1).props.stopOpacity, 0);
  assert.equal(await svg({ rays: 4, colors, vignette: 0 }), undefined);
  await assert.rejects(svg({ rays: 1, colors }), /rays of <Starburst> must be between 2 and 100, got 1/);
});
