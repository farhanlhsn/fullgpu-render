// @remotion/transitions: tiempos de las series y estilos de cada presentación. Los valores esperados son los que se ven en
// Remotion 4.0.552 (fotogramas y marcado de sus componentes).
import { test } from "node:test";
import assert from "node:assert/strict";
import { createElement as h, Fragment } from "./react.mjs";
import { renderFrame } from "./runtime.mjs";
import { useCurrentFrame, useVideoConfig } from "./remotion.mjs";
import { resetEnv, setWarn } from "./env.mjs";
import {
  TransitionSeries as T, linearTiming, springTiming, useTransitionProgress, fade, slide, wipe, flip, cube, clockWipe, iris, none, pushCut, zoomInOut, blurSlide, dissolve, ripple, makeHtmlInCanvasPresentation,
} from "./transitions.mjs";
import { layoutFrame } from "./layout.mjs";
import { compile, composition } from "../compose.mjs";

const at = (el, frame) => renderFrame(el, { width: 200, height: 100, fps: 30, durationInFrames: 60, frame });
const round = (v) => Math.round(v * 1e4) / 1e4;

/** Lo que ve cada escena y cada presentación en un fotograma. */
function watch(children, frame, props) {
  const seen = [];
  const Look = ({ n }) => {
    const p = useTransitionProgress();
    seen.push([n, useCurrentFrame(), useVideoConfig().durationInFrames, round(p.entering), round(p.exiting), p.isInTransitionSeries].join(" "));
    return null;
  };
  const component = ({ children: c, passedProps, presentationDirection, presentationProgress, presentationDurationInFrames, bothEnteringAndExiting }) => {
    seen.push([passedProps.n, presentationDirection, round(presentationProgress), presentationDurationInFrames, bothEnteringAndExiting].join(" "));
    return c;
  };
  at(h(T, props, ...children(Look, (n) => ({ component, props: { n } }))), frame);
  return seen;
}
const scene = (Look, n, durationInFrames, props) => h(T.Sequence, { durationInFrames, ...props }, h(Look, { n }));

test("las transiciones solapan las escenas; la primera y la última pueden ser de entrada y de salida", () => {
  const children = (Look, pres) => [
    h(T.Transition, { presentation: pres("t0"), timing: linearTiming({ durationInFrames: 4 }) }),
    scene(Look, "a", 12),
    h(T.Transition, { presentation: pres("t1"), timing: linearTiming({ durationInFrames: 5, easing: (x) => x * x }) }),
    scene(Look, "b", 10, { offset: -1 }),
    h(T.Transition, { presentation: pres("t2"), timing: springTiming({ config: { damping: 200 }, durationInFrames: 6 }) }),
    scene(Look, "c", 14),
    h(T.Transition, { presentation: pres("t3"), timing: linearTiming({ durationInFrames: 3 }) }),
  ];
  assert.deepEqual(watch(children, 1), ["t1 exiting 0 5 true", "t0 entering 0.25 4 true", "a 1 12 0.25 0 true"]);
  assert.deepEqual(watch(children, 11), [
    "t1 exiting 0.64 5 true", "t0 entering 1 4 true", "a 11 12 1 0.64 true",
    "t2 exiting 0.3653 6 true", "t1 entering 1 5 true", "b 5 10 1 0.3653 true",
    "t3 exiting 0 3 true", "t2 entering 0.3653 6 true", "c 1 14 0.3653 0 true",
  ]);
  assert.deepEqual(watch(children, 23), ["t3 exiting 0.6667 3 true", "t2 entering 1 6 true", "c 13 14 1 0.6667 true"]);
  assert.deepEqual(watch(children, 24), []);
});

test("las encimeras van centradas en el corte, no cambian los tiempos y quedan por encima", () => {
  const children = (Look) => [
    scene(Look, "a", 10),
    h(T.Overlay, { durationInFrames: 5, offset: 1 }, h(Look, { n: "o" })),
    h(Fragment, null, scene(Look, "b", 10, { offset: 2 })),
    h(T.Overlay, { durationInFrames: 4 }, h(Look, { n: "p" })),
    scene(Look, "c", 10),
  ];
  const seen = (f) => watch(children, f, { from: 3 }).map((s) => s.split(" ").slice(0, 2).join(""));
  assert.deepEqual([11, 12, 15, 17, 22, 23, 25, 27].map(seen), [["a8"], ["a9", "o0"], ["b0", "o3"], ["b2"], ["b7"], ["b8", "p0"], ["c0", "p2"], ["c2"]]);
  assert.deepEqual(watch(children, 12, { from: 3 }), ["a 9 10 1 0 false", "o 0 5 1 0 false"]);
});

test("reglas de TransitionSeries: el error dice qué hay que arreglar", () => {
  const t = (n) => h(T.Transition, { timing: linearTiming({ durationInFrames: n }) });
  const s = (n) => h(T.Sequence, { durationInFrames: n });
  assert.throws(() => at(h(T, null, s(10), t(11), s(20)), 0), /Sequence> of 10 frames is shorter than its next transition, of 11 frames/);
  assert.throws(() => at(h(T, null, s(20), t(11), s(10)), 0), /shorter than its previous transition/);
  assert.throws(() => at(h(T, null, s(20), t(1), t(1), s(10)), 0), /cannot be next to each other/);
  assert.throws(() => at(h(T, null, s(2), h(T.Overlay, { durationInFrames: 10 }), s(10)), 0), /starts before frame 0/);
  assert.throws(() => at(h(T, null, h("div")), 0), /only accepts <TransitionSeries.Sequence>/);
  assert.throws(() => at(h(T.Transition, {}), 0), /can only be used inside <TransitionSeries>/);
});

test("springTiming dura lo que tarda el muelle", () => {
  assert.equal(springTiming({ config: { damping: 200 }, durationRestThreshold: 0.1 }).getDurationInFrames({ fps: 30 }), 12);
  assert.equal(springTiming({ durationInFrames: 9 }).getDurationInFrames({ fps: 30 }), 9);
});

/** Estilos (sin los de AbsoluteFill) de las cajas de una presentación. */
function styles({ component, props }, dir, t, length = 30) {
  const out = [];
  const walk = (n) => {
    if (n.type !== "div") return;
    const { position, top, left, right, bottom, width, height, display, flexDirection, ...own } = n.props.style;
    out.push(own);
    n.children.forEach(walk);
  };
  at(h(component, { passedProps: props, presentationDirection: dir, presentationProgress: t, presentationDurationInFrames: length }, "x"), 0).forEach(walk);
  return out;
}

test("fade, none, slide y wipe", () => {
  assert.deepEqual(styles(fade(), "entering", 0.3), [{ opacity: 0.3 }]);
  assert.deepEqual(styles(fade(), "exiting", 0.3), [{ opacity: 1 }]);
  assert.deepEqual(styles(fade({ shouldFadeOutExitingScene: true, exitStyle: { color: "red" } }), "exiting", 0.25), [{ opacity: 0.75, color: "red" }]);
  assert.deepEqual(styles(none({ enterStyle: { color: "red" } }), "entering", 0.3), [{ color: "red" }]);
  const centered = { justifyContent: "center", alignItems: "center" };
  assert.deepEqual(styles(slide(), "entering", 0.25), [{ ...centered, transform: "translateX(-75%)" }]);
  assert.deepEqual(styles(slide({ direction: "from-bottom" }), "exiting", 0.25), [{ ...centered, transform: "translateY(-24.99%)" }]);
  assert.deepEqual(styles(slide(), "entering", 1), [{ ...centered, transform: undefined }]);
  assert.throws(() => styles(slide({ direction: "left" }), "entering", 0), /"left" is not a direction of slide/);
  assert.equal(styles(wipe(), "entering", 0.25)[1].clipPath, "polygon(0% 0%, 25% 0%, 25% 100%, 0% 100%)");
  assert.equal(styles(wipe({ direction: "from-top-right" }), "entering", 0.25)[1].clipPath, "polygon(100% 0%, 50% 0%, 100% 50%)");
  assert.equal(styles(wipe({ direction: "from-top-left" }), "exiting", 0.25)[1].clipPath, "polygon(100% 100%, -50% 100%, 100% -50%)");
  assert.deepEqual(styles(wipe({ outerEnterStyle: { color: "red" }, innerEnterStyle: { color: "blue" } }), "entering", 1), [{ color: "red" }, { ...centered, color: "blue" }]);
});

test("flip y cube giran en 3D y en reposo no se transforman", () => {
  const back = { backfaceVisibility: "hidden" };
  const outer = { perspective: "1000px", transformStyle: "preserve-3d" };
  assert.deepEqual(styles(flip(), "entering", 0.25), [outer, { ...back, transform: "rotateY(-135deg)" }]);
  assert.deepEqual(styles(flip({ direction: "from-top", perspective: 500 }), "exiting", 0.25), [{ ...outer, perspective: "500px" }, { ...back, transform: "rotateX(-45deg)" }]);
  assert.deepEqual(styles(cube({ direction: "from-left" }), "entering", 0.5), [outer, { ...back, transformOrigin: "right", transform: "translateX(-50%) rotateY(-45deg)" }]);
  assert.deepEqual(styles(cube({ direction: "from-top" }), "exiting", 0.5), [outer, { ...back, transformOrigin: "top", transform: "translateY(50%) rotateX(-45deg)" }]);
  assert.deepEqual(styles(cube({ direction: "from-top" }), "exiting", 0), [{}, {}]);
});

test("clockWipe, iris, pushCut y zoomInOut", () => {
  assert.equal(styles(iris({ width: 60, height: 80 }), "entering", 0.5)[1].clipPath, "circle(25px at 30px 40px)");
  assert.deepEqual(styles(iris({ width: 60, height: 80 }), "exiting", 0.5), [{}, {}]);
  assert.match(styles(clockWipe({ width: 60, height: 80 }), "entering", 0.25)[1].clipPath, /^polygon\(30px 40px, 30px -160px, .*px, 230px (40|39.9+\d*)px\)$/);
  assert.throws(() => iris({}), /iris\(\) needs the width and height/);
  const push = (dir, t) => styles(pushCut(), dir, t).slice(1);
  const scaleOf = (s) => round(Number(s.transform.match(/[\d.]+/)[0]));
  assert.equal(scaleOf(push("exiting", 0.2)[0]), 1.0077);
  assert.equal(scaleOf(push("entering", 0.6)[0]), 1.0539);
  assert.equal(round(push("entering", 0.5)[1].opacity), 0.0636);
  assert.equal(round(push("exiting", 0.45)[1].opacity), 0.1727);
  assert.equal(push("entering", 0.6).length, 1);
  assert.equal(scaleOf(styles(zoomInOut({}), "exiting", 0.2)[0]), 1.5432);
});

test("las presentaciones que no se pueden hacer funden o deslizan las escenas y avisan", () => {
  resetEnv();
  const warnings = [];
  setWarn((m) => warnings.push(m));
  assert.deepEqual(styles(makeHtmlInCanvasPresentation(() => {})({}), "entering", 0.4), [{ opacity: 0.4 }]);
  dissolve({ effects: [{}] });
  assert.equal(styles(blurSlide(), "entering", 0.5)[0].transform, "translateX(50%)");
  assert.deepEqual(warnings, [
    "a custom HTML-in-canvas transition is not supported yet: the scenes cross-fade instead",
    "dissolve({ effects }) is not supported yet: the transition is rendered without them",
    "blurSlide() slides without its motion blur, which is not supported yet",
  ]);
});

test("las presentaciones que son un shader juntan las dos escenas en un solo dibujo, también encadenadas", async () => {
  const size = { width: 200, height: 100, fps: 30, durationInFrames: 60 };
  const scene = (color, seconds) => h(T.Sequence, { key: color, durationInFrames: seconds }, h("div", { style: { width: 50, height: 50, backgroundColor: color } }));
  const go = (presentation, n) => h(T.Transition, { key: n, presentation, timing: linearTiming({ durationInFrames: 10 }) });
  const el = h("div", { style: { position: "absolute", left: 20, top: 0, width: 200, height: 100, opacity: 0.5 } }, h(T, null, scene("#ff0000", 20), go(ripple({ speed: 3 }), "a"), scene("#00ff00", 15), go(dissolve(), "b"), scene("#0000ff", 20)));
  const frame = async (f) => {
    const nodes = await layoutFrame(renderFrame(el, { ...size, frame: f }), { ...size, measure: async () => [] });
    return (await compile(composition(size, () => nodes), { range: [f, f + 1] })).frames[0].draws;
  };
  const all = (draws) => draws.flatMap((d) => [d, ...["draws", "before", "after"].flatMap((k) => all(d[k] ?? []))]);
  const colors = (draws) => all(draws).filter((d) => d.color).map((d) => d.color.slice(0, 3).join(""));
  const only = async (f) => {
    const found = all(await frame(f)).filter((d) => d.kind === "transition");
    return found.map((d) => [d.effect, d.progress, d.params, colors(d.before), colors(d.after)]);
  };
  assert.deepEqual(await only(5), []);
  assert.deepEqual(await only(12), [["ripple", 0.2, [100, 3, 0, 0], ["100"], ["010"]]]);
  assert.deepEqual((await only(18)).map(([effect, progress, , before, after]) => [effect, progress, before, after]), [["dissolve", 0.3, ["100", "010"], ["001"]], ["ripple", 0.8, ["100"], ["010"]]]);
  assert.deepEqual((await only(22)).map(([effect, , , before, after]) => [effect, before, after]), [["dissolve", ["010"], ["001"]]]);
  const [d] = all(await frame(12)).filter((x) => x.kind === "transition");
  assert.deepEqual([d.rect, d.before.length > 0], [[20, 0, 200, 100], true]);
});
