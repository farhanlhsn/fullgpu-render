// @remotion/lottie: qué fotograma de la animación se pide y qué SVG sale. lottie-web no es una dependencia, así que aquí hay uno
// de mentira que pinta con el mismo DOM; los fotogramas esperados son los que se ven en Remotion 4.0.552.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createElement as h } from "./react.mjs";
import { pathLength } from "./dom.mjs";
import { resetEnv, setMeasurer, setWarn } from "./env.mjs";
import { getLottieMetadata, Lottie, usePlayer } from "./lottie.mjs";
import { Root } from "./runtime.mjs";
import { Sequence } from "./remotion.mjs";

const dom = globalThis[Symbol.for("fullgpu.dom")].document;
const player = (paint = () => {}) => ({
  loads: 0,
  loadAnimation({ container, rendererSettings }) {
    this.loads++;
    const listeners = {};
    const svg = dom.createElementNS("", "svg");
    return {
      addEventListener: (name, fn) => (listeners[name] = fn),
      setupAnimation(data) {
        svg.setAttribute("viewBox", `0 0 ${data.w} ${data.h}`);
        svg.setAttribute("preserveAspectRatio", rendererSettings.preserveAspectRatio ?? "xMidYMid meet");
        container.appendChild(svg);
        setTimeout(() => listeners[data.broken ? "error" : "DOMLoaded"]({ nativeError: new Error("roto") }), 0);
      },
      goToAndStop(value, isFrame) {
        svg.textContent = "";
        const g = dom.createElementNS("", "g");
        g.setAttribute("at", Math.round(value * 1e3) / 1e3);
        paint(g, isFrame);
        svg.appendChild(g);
      },
    };
  },
});
const data = () => ({ fr: 25, ip: 5, op: 30, w: 200, h: 100, layers: [] });
const CONFIG = { id: "L", width: 640, height: 360, fps: 30, durationInFrames: 60 };
async function svgs(el, ...frames) {
  const root = new Root();
  const out = [];
  const find = (nodes) => nodes.flatMap((n) => (n.type === "svg" ? [n.props] : find(n.children)));
  for (const frame of frames) out.push(find(await root.render(el, { ...CONFIG, frame }))[0]);
  root.unmount();
  return out;
}
const at = async (props, ...frames) => (await svgs(h(Lottie, props), ...frames)).map((s) => s && Number(s.dangerouslySetInnerHTML.__html.match(/at="([-\d.]+)"/)[1]));
test.beforeEach(() => {
  resetEnv();
  usePlayer(player());
});

test("cada fotograma de la composición es uno de la animación, y se queda en el último", async () => {
  const animationData = data();
  assert.deepEqual(await at({ animationData }, 0, 1, 24, 25, 59), [0, 1, 24, 24, 24]);
  assert.deepEqual(await at({ animationData, direction: "backward" }, 0, 1, 24, 40), [24, 23, 0, 0]);
  assert.deepEqual(await at({ animationData, playbackRate: 0.5 }, 1, 47, 50), [0.5, 23.5, 24]);
  assert.deepEqual(await at({ animationData, from: 5, trimBefore: 3, durationInFrames: 10 }, 5, 14, 15), [3, 12, undefined]);
});

test("loop repite la animación entera, o lo que queda después de trimBefore", async () => {
  const animationData = data();
  assert.deepEqual(await at({ animationData, loop: true }, 24, 25, 50), [24, 0, 0]);
  assert.deepEqual(await at({ animationData, loop: true, direction: "backward", playbackRate: 2 }, 12, 13, 38), [0, 23, 23]);
  assert.deepEqual(await at({ animationData, loop: true, trimBefore: 3 }, 21, 22, 44), [24, 3, 3]);
  const ramp = (f) => 1 + f / 20;
  assert.deepEqual(await at({ animationData, loop: true, playbackRate: ramp }, 17, 18, 35, 36), [23.8, 0.351, 24, 0.703]);
  assert.deepEqual(await at({ animationData, loop: true, loopBehavior: "extend", playbackRate: ramp }, 18, 29, 30), [0.65, 24, 1.75]);
  assert.deepEqual(await at({ animationData, loop: true, durationInFrames: 9, trimBefore: 3, playbackRate: ramp }, 7, 8, 16), [11.05, 3.296, 3.593]);
});

test("el SVG llena su caja y lleva dentro lo que haya pintado lottie-web, sin lo que no se ve", async () => {
  usePlayer(
    player((g) => {
      const [hidden, path, image, defs, text] = ["g", "path", "image", "defs", "text"].map((t) => g.appendChild(dom.createElementNS("", t)));
      hidden.style.display = "none";
      path.setAttribute("d", 'M0 0"');
      path.style["mix-blend-mode"] = "multiply";
      image.setAttributeNS("xlink", "xlink:href", "data:image/png;base64,AAAA");
      defs.appendChild(dom.createElementNS("", "image")).setAttribute("href", "/x.png");
      text.textContent = "a & <b>";
    }),
  );
  const [svg] = await svgs(h(Lottie, { animationData: data(), preserveAspectRatio: "xMinYMin slice" }), 0);
  assert.deepEqual([svg.viewBox, svg.width, svg.height, svg.preserveAspectRatio, svg.style], ["0 0 200 100", 200, 100, "xMinYMin slice", { width: "100%", height: "100%" }]);
  assert.equal(
    svg.dangerouslySetInnerHTML.__html,
    '<g at="0"><path d="M0 0&quot;" style="mix-blend-mode:multiply"></path><image href="data:image/png;base64,AAAA"></image><defs></defs><text>a &amp; &lt;b&gt;</text></g>',
  );
});

test("una animación se carga una vez; con onAnimationLoaded cada componente tiene la suya", async () => {
  const p = player();
  usePlayer(p);
  const animationData = data();
  await svgs([h(Lottie, { key: 1, animationData }), h(Sequence, { key: 2, from: 1 }, h(Lottie, { animationData }))], 0, 1, 2);
  assert.equal(p.loads, 1);
  const seen = [];
  await svgs([1, 2].map((key) => h(Lottie, { key, animationData, onAnimationLoaded: (item) => seen.push(typeof item.goToAndStop) })), 0, 1);
  assert.deepEqual([p.loads, seen], [3, ["function", "function"]]);
});

test("los fallos se explican: sin lottie-web, sin datos o con una animación que no entiende", async () => {
  await assert.rejects(at({ animationData: "/a.json" }, 0), /must be the JSON of a Lottie animation/);
  await assert.rejects(at({ animationData: data(), direction: "left" }, 0), /must be forward or backward, got left/);
  const warnings = [];
  setWarn((m) => warnings.push(m));
  assert.deepEqual(await at({ animationData: { ...data(), broken: true } }, 0), [0]);
  assert.deepEqual(warnings, ["lottie-web failed on an animation, so part of it may be missing: roto"]);
  usePlayer(null);
  await assert.rejects(at({ animationData: data() }, 0), /npm install lottie-web/);
});

test("getLottieMetadata", () => {
  assert.deepEqual(getLottieMetadata(data()), { fps: 25, durationInFrames: 25, durationInSeconds: 1, width: 200, height: 100 });
  assert.equal(getLottieMetadata({ ...data(), ip: 0, op: 90.0000037 }).durationInFrames, 90);
  assert.equal(getLottieMetadata({}), null);
});

test("el DOM mide los textos con el motor y los trazados por su cuenta", () => {
  setMeasurer((specs) => specs.map((s) => ({ width: s.text.length * s.fontSize })));
  const text = dom.createElementNS("", "text");
  text.style.fontSize = "100px";
  text.setAttribute("font-family", "Arial");
  text.textContent = "abc";
  assert.equal(text.getComputedTextLength(), 300);
  assert.equal(pathLength(" M0,0 L3,4 z"), 10);
  assert.ok(Math.abs(pathLength("M100,0 C100,55.2285 55.2285,100 0,100") - 157.1) < 0.1);
});
