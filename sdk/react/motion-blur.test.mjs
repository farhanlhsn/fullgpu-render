// @remotion/motion-blur: qué fotogramas se evalúan y con qué peso. Los valores esperados son los que se ven en Remotion 4.0.552.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createElement as h } from "./react.mjs";
import { renderFrame } from "./runtime.mjs";
import { Freeze, Sequence, useCurrentFrame, Video } from "./remotion.mjs";
import { CameraMotionBlur, HtmlInCanvasMotionBlur, Trail } from "./motion-blur.mjs";
import { linearTiming, TransitionSeries as T } from "./transitions.mjs";

const at = (el, frame, durationInFrames = 6) => renderFrame(el, { width: 64, height: 36, fps: 30, durationInFrames, frame });
const round = (v) => Math.round(v * 1e4) / 1e4;
const Frame = () => String(round(useCurrentFrame()));
/** [texto, opacidad] de cada copia. */
function copies(el, frame, duration) {
  const out = [];
  const walk = (n, opacity) => (n.type === "#text" ? out.push([Number(n.text), round(opacity)]) : n.children.forEach((c) => walk(c, opacity * (n.props.style?.opacity ?? 1))));
  at(el, frame, duration).forEach((n) => walk(n, 1));
  return out;
}

test("Trail: las capas van por detrás del contenido y cada vez más opacas", () => {
  const trail = h(Trail, { layers: 4, lagInFrames: 0.5, trailOpacity: 0.8 }, h(Frame));
  assert.deepEqual(copies(trail, 5), [[3, 0], [3.5, 0.2], [4, 0.4], [4.5, 0.6], [5, 1]]);
  assert.deepEqual(copies(trail, 1).map(([f]) => f), [0, 0, 0, 0.5, 1]);
  assert.throws(() => at(h(Trail, { layers: 1.5, lagInFrames: 1, trailOpacity: 1 }), 0), /layers of <Trail> must be an integer/);
});

test("CameraMotionBlur: media de los fotogramas que quedan hasta el siguiente, con menos muestras al principio", () => {
  const camera = (props) => h(CameraMotionBlur, props, h(Frame));
  assert.deepEqual(copies(camera({ samples: 4 }), 0), [[0, 1]]);
  assert.deepEqual(copies(camera({ samples: 4 }), 1), [[1.75, 0.5], [1.5, 0.5]]);
  assert.deepEqual(copies(camera({ samples: 4 }), 3), [[3.875, 0.25], [3.75, 0.25], [3.625, 0.25], [3.5, 0.25]]);
  assert.deepEqual(copies(camera({ shutterAngle: 300, samples: 8 }), 4, 9).map(([f]) => f), [4.8333, 4.6667, 4.5, 4.3333, 4.1667]);
  assert.deepEqual(copies(camera({ samples: 2 }), 5).map(([f]) => f), [5, 5]);
  const [box] = at(camera({ samples: 4 }), 3);
  assert.equal(box.props.style.isolation, "isolate");
  assert.equal(box.children[0].props.style.mixBlendMode, "plus-lighter");
  assert.throws(() => at(camera({ shutterAngle: 720 }), 0), /between 0 and 360, got 720/);
});

test("HtmlInCanvasMotionBlur: exposición centrada en el fotograma", () => {
  const blur = (props) => h(HtmlInCanvasMotionBlur, { width: 64, height: 36, samples: 4, ...props }, h(Frame));
  assert.deepEqual(copies(blur(), 2), [[1.8125, 0.25], [1.9375, 0.25], [2.0625, 0.25], [2.1875, 0.25]]);
  assert.deepEqual(copies(blur(), 0).map(([f]) => f), [0, 0, 0.0625, 0.1875]);
  assert.deepEqual(copies(blur({ disabled: true }), 2), [[2, 1]]);
  assert.deepEqual(copies(blur({ from: 2 }), 1), []);
});

test("los vídeos enseñan el mismo fotograma en todas las copias, también con velocidad o dentro de una Sequence", () => {
  const video = h(Sequence, { from: 1, layout: "none" }, h(Video, { src: "a.mp4", playbackRate: 2 }));
  const find = (nodes) => nodes.flatMap((n) => (n.type === "video" ? [n.media] : find(n.children)));
  const all = find(at(h(HtmlInCanvasMotionBlur, { width: 64, height: 36, samples: 3 }, video), 3));
  assert.equal(all.length, 3);
  for (const m of all) assert.deepEqual([m.start, m.end, m.startFromSec, m.rate], [1, 6, 0, 2]);
});

test("motionBlur en una transición desenfoca su movimiento, no el contenido de las escenas", () => {
  const component = ({ children, presentationDirection, presentationProgress }) => h("div", { style: { opacity: presentationDirection === "entering" ? 1 : 1, at: round(presentationProgress) } }, children);
  const series = h(T, null, h(T.Sequence, { durationInFrames: 10 }, h(Frame)), h(T.Transition, { presentation: { component, props: {} }, timing: linearTiming({ durationInFrames: 4 }), motionBlur: { samples: 2, shutterAngle: 180 } }), h(T.Sequence, { durationInFrames: 10 }, h(Frame)));
  const moments = (frame) => {
    const out = [];
    const walk = (n) => (n.props?.style?.at != null && out.push([n.props.style.at, n.children[0].text]), n.children.forEach(walk));
    at(series, frame, 20).forEach(walk);
    return out;
  };
  assert.deepEqual(moments(8), [[0.4688, "8"], [0.4688, "2"], [0.5313, "8"], [0.5313, "2"]]);
  assert.deepEqual(moments(3), [[0, "3"]]);
});

test("dentro de un Freeze todas las copias son del fotograma congelado", () => {
  assert.deepEqual(copies(h(Freeze, { frame: 3 }, h(CameraMotionBlur, { samples: 2 }, h(Frame))), 5).map(([f]) => f), [3.75, 3.5]);
});
