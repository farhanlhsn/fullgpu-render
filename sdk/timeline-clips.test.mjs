import { test } from "node:test";
import assert from "node:assert/strict";
import { audio, bitmap, composition, group, image, rect, sequence, text, tracked, video } from "./compose.mjs";
import { createElement as h } from "./react/react.mjs";
import { AbsoluteFill, Loop, Sequence, Video, interpolate, useCurrentFrame } from "./react/remotion.mjs";
import { reactComposition } from "./react/project.mjs";
import { TransitionSeries, linearTiming } from "./react/transitions.mjs";
import { layerTrack, planTimeline } from "./timeline-clips.mjs";

const [W, H] = [1920, 1080];
const full = { x: 0, y: 0, width: W, height: H };
const facts = (over = {}) => (file) => ({ editable: true, w: 1280, h: 720, fps: 30, seconds: 60, channels: 2, alpha: false, ...over[file] });
/** El plan de una composición de 100 fotogramas, con archivos de mentira. */
const plan = (render, { over, frames = 100, ...rest } = {}) =>
  planTimeline(composition({ width: W, height: H, fps: 30, durationInFrames: frames, ...rest }, render), {
    facts: facts(over),
    compile: { probe: async (src) => over?.[src] ?? { w: 1280, h: 720 }, sizeOf: (src) => over?.[src] ?? { w: 1280, h: 720 } },
  });
const brief = (c) => ({ name: c.name, kind: c.kind, from: c.from, to: c.to });
const title = (label = "Hi", props) => text({ text: label, x: 960, y: 540, size: 80, ...props });
const near = (a, b, eps = 1e-3) => assert.ok(Math.abs(a - b) < eps, `${a} ≈ ${b}`);

test("un vídeo a pantalla completa es un plano del editor, con su ampliación y su entrada", async () => {
  const { video: tracks, warnings } = await plan(() => video({ src: "a.mp4", ...full, startFrom: 2 }));
  assert.equal(tracks.length, 1);
  const [[c]] = tracks;
  assert.deepEqual(brief(c), { name: "a.mp4", kind: "video", from: 0, to: 100 });
  assert.equal(c.file, "a.mp4");
  near(c.start, 2);
  assert.equal(c.rate, 1);
  near(c.scale, 1.5);
  assert.deepEqual(c.center, [0, 0]);
  assert.deepEqual([c.opacity, c.rotation, c.crop], [1, 0, null]);
  assert.deepEqual(warnings, []);
});

test("un título encima va en su pista y solo mientras se ve; si no se mueve basta una imagen", async () => {
  const { video: tracks } = await plan(({ frame }) => [video({ src: "a.mp4", ...full }), frame >= 20 && frame < 50 && title(), frame >= 60 && title("Go", { x: 900 + frame })]);
  assert.deepEqual(tracks.map((t) => t.map((c) => [c.kind, c.from, c.to])), [[["video", 0, 100]], [["still", 20, 50], ["layer", 60, 100]]]);
});

test("cada sequence es una capa con su nombre; las que se siguen van en la misma pista", async () => {
  const { video: tracks } = await plan(() => [
    video({ src: "a.mp4", ...full }),
    sequence({ from: 10, durationInFrames: 30, name: "Intro" }, () => title("one")),
    sequence({ from: 40, durationInFrames: 30, name: "Prices" }, () => [title("two"), title("three", { y: 700 })]),
    sequence({ from: 0, name: "Logo" }, () => title("logo", { y: 100 })),
  ]);
  assert.deepEqual(tracks.map((t) => t.map((c) => [c.name, c.from, c.to])), [[["a.mp4", 0, 100]], [["Intro", 10, 40], ["Prices", 40, 70]], [["Logo", 0, 100]]]);
});

test("una sequence que solo contiene otras no cuenta; una con cosas suyas es una sola capa", async () => {
  const { video: tracks } = await plan(() => [
    sequence({ from: 10, durationInFrames: 60, name: "Captions" }, () => [sequence({ from: 0, durationInFrames: 30, name: "A" }, () => title("a")), sequence({ from: 30, durationInFrames: 30, name: "B" }, () => title("b"))]),
    sequence({ from: 70, durationInFrames: 30, name: "End" }, () => [rect({ ...full, color: "#123" }), sequence({ from: 10, name: "Inner" }, () => title("c"))]),
  ]);
  assert.deepEqual(tracks.flat().map((c) => [c.name, c.from, c.to]).sort((a, b) => a[1] - b[1]), [["A", 10, 40], ["B", 40, 70], ["End", 70, 100]]);
});

test("lo que hay debajo y encima de un vídeo son dos capas", async () => {
  const { video: tracks } = await plan(() => [rect({ ...full, color: "#ffffff" }), video({ src: "a.mp4", x: 480, y: 270, width: 960, height: 540 }), title()]);
  assert.deepEqual(tracks.map((t) => t.map((c) => c.kind)), [["still"], ["video"], ["still"]]);
  near(tracks[1][0].scale, 0.75);
});

test("la posición se da en píxeles desde el centro del lienzo, y lo que se mueve, con keyframes", async () => {
  const { video: [[c]] } = await plan(({ frame }) => video({ src: "a.mp4", x: 1200 + 2 * Math.min(frame, 50), y: 700, width: 640, height: 360 }));
  assert.deepEqual(c.center.map(([f, v]) => [f, ...v.map(Math.round)]), [[0, 560, 340], [50, 660, 340], [99, 660, 340]]);
  near(c.scale, 0.5);
});

test("un giro alrededor de un punto mueve el centro del plano", async () => {
  const { video: [[c]] } = await plan(() => group({ x: 960, y: 540, rotate: 90 }, video({ src: "a.mp4", x: 100, y: -90, width: 320, height: 180 })));
  near(c.rotation, 90);
  near(c.center[0], 0);
  near(c.center[1], 260);
  near(c.scale, 0.25);
});

test("un vídeo estabilizado que llena el lienzo sigue siendo un plano, con su corrección en keyframes", async () => {
  const stabilize = { fps: 30, start: 0, zoom: 1.1, frames: Array.from({ length: 100 }, (_, i) => [0.01 * Math.sin(i), 0, i % 2 ? 1 : -1, 1.1]) };
  const { video: [[c, ...more]], warnings } = await plan(() => video({ src: "a.mp4", ...full, stabilize }));
  assert.deepEqual([c.kind, more.length, warnings], ["video", 0, []]);
  assert.equal(c.crop, null);
  near(c.scale, 1.65);
  near(c.rotation.find(([f]) => f === 3)[1], 1);
  near(c.center.find(([f]) => f === 3)[1][0], 0.01 * Math.sin(3) * W, 0.1);
  // En una esquina hay que recortarlo sin girar el recorte: eso un editor no lo sabe.
  const small = await plan(() => video({ src: "a.mp4", x: 100, y: 100, width: 640, height: 360, stabilize }));
  assert.equal(small.video[0][0].kind, "layer");
});

test("un vídeo reencuadrado que llena el lienzo sigue siendo un plano, que se mueve con keyframes", async () => {
  const reframe = { fps: 30, start: 0, aspect: 9 / 16, frames: Array.from({ length: 100 }, (_, i) => [i < 50 ? 0.4 : 0.4 + (i - 49) / 500, 0.5]) };
  const { video: [[c, ...more]], warnings } = await plan(() => video({ src: "a.mp4", x: 0, y: 0, width: 1080, height: 1920, reframe }), { width: 1080, height: 1920 });
  assert.deepEqual([c.kind, more.length, warnings, c.crop], ["video", 0, [], null]);
  near(c.scale, 1920 / 720);
  const wide = (1920 / 720) * 1280;
  near(c.center.find(([f]) => f === 0)[1][0], 0.1 * wide, 0.3);
  near(c.center.at(-1)[1][0], 0, 0.3);
});

test("lo que va pegado a algo que se mueve es otra capa, mientras se ve", async () => {
  const by = { fps: 30, start: 0, width: 1280, height: 720, frames: 100, tracks: [{ kind: "box", name: "car", from: 20, size: [100, 50], frames: Array.from({ length: 40 }, (_, i) => [0.3 + i / 200, 0.5, 1, 0]) }] };
  const { video: tracks, warnings } = await plan(() => [video({ src: "a.mp4", ...full }), tracked({ ...full, by }, ({ name }) => title(name, { x: 50, y: 25 }))]);
  assert.deepEqual([tracks.map((t) => t.map((c) => [c.kind, c.from, c.to])), warnings], [[[["video", 0, 100]], [["layer", 20, 60]]], []]);
});

test("solo se recorta lo que se vería; lo que cae fuera del lienzo no hace falta", async () => {
  const { video: [[half]] } = await plan(() => video({ src: "a.mp4", x: 0, y: 0, width: 960, height: 1080 }));
  assert.deepEqual(half.crop.map((v) => Math.round(v * 1e4) / 1e4), [0, 0, 0.25, 0]);
  near(half.center[0], -480);
  near(half.scale, 1.5);
  const { video: [[tall]] } = await plan(() => video({ src: "p.mp4", ...full }), { over: { "p.mp4": { w: 1080, h: 1920 } } });
  assert.equal(tall.crop, null);
  near(tall.scale, 1920 / 1080);
  const { video: [[boxed]] } = await plan(() => group({ clip: { x: 0, y: 0, width: 960, height: 1080 } }, video({ src: "a.mp4", ...full })));
  assert.deepEqual(boxed.crop.map((v) => Math.round(v * 1e4) / 1e4), [0, 0, 0.5, 0]);
});

test("un vídeo con lo que un editor no sabe leer se pinta aparte, sin llevarse los textos", async () => {
  for (const props of [{ radius: 40 }, { grade: { exposure: 1 } }, { blur: 5 }, { smooth: true, playbackRate: 0.5 }]) {
    const { video: tracks } = await plan(() => [video({ src: "a.mp4", ...full, ...props }), title()]);
    assert.deepEqual(tracks.map((t) => t.map((c) => [c.kind, c.name])), [[["layer", "a.mp4"]], [["still", "Graphics"]]], JSON.stringify(props));
  }
  const { video: [[c]] } = await plan(() => video({ src: "a.webm", ...full }), { over: { "a.webm": { w: 1280, h: 720, editable: false } } });
  assert.equal(c.kind, "layer");
});

test("si solo lo necesita un rato, el resto sigue siendo el vídeo", async () => {
  const { video: [track] } = await plan(({ frame }) => video({ src: "a.mp4", ...full, ...(frame >= 40 && frame < 60 && { blur: 8 }) }));
  assert.deepEqual(track.map((c) => [c.kind, c.from, c.to]), [["video", 0, 40], ["layer", 40, 60], ["video", 60, 100]]);
  near(track[2].start, 2);
  // Un trozo suelto de unos pocos fotogramas no merece un corte.
  const { video: [bumpy] } = await plan(({ frame }) => video({ src: "a.mp4", ...full, ...(frame !== 50 && frame > 30 && { blur: 8 }) }));
  assert.deepEqual(bumpy.map((c) => [c.kind, c.from, c.to]), [["video", 0, 31], ["layer", 31, 100]]);
});

test("cada corte, vuelta o salto de un vídeo es otro plano, y su velocidad se conserva", async () => {
  const { video: [track] } = await plan(({ frame }) => (frame < 40 ? video({ src: "a.mp4", ...full, durationInFrames: 40, startFrom: 1 }) : video({ src: "a.mp4", ...full, from: 40, startFrom: 9, playbackRate: 2 })));
  assert.deepEqual(track.map((c) => [c.from, c.to, Math.round(c.start * 100) / 100, c.rate]), [[0, 40, 1, 1], [40, 100, 9, 2]]);
});

test("la entrada de un vídeo cuenta lo que ya ha pasado de él", async () => {
  const { video: tracks } = await plan(({ frame }) => frame >= 30 && video({ src: "a.mp4", ...full, startFrom: 1 }));
  const [c] = tracks.flat();
  assert.equal(c.from, 30);
  near(c.start, 2);
});

test("una foto grande es un plano con sus keyframes, y un icono, parte de su capa", async () => {
  const { video: tracks } = await plan(({ frame }) => [image({ src: "p.jpg", x: -frame, y: 0, width: 1920 + 2 * frame, height: 1080 + (2 * frame * 9) / 16, fit: "fill" }), image({ src: "i.png", x: 10, y: 10, width: 128, height: 72 })]);
  assert.deepEqual(tracks.map((t) => t.map((c) => [c.kind, c.file ?? null])), [[["photo", "p.jpg"]], [["still", null]]]);
  assert.equal(tracks[0][0].scale.length, 2);
  const { video: [[cover]] } = await plan(() => image({ src: "q.jpg", ...full, fit: "cover" }), { over: { "q.jpg": { w: 4000, h: 3000 } } });
  assert.deepEqual([cover.kind, cover.crop], ["photo", null]);
  near(cover.scale, 0.48);
});

const scene = (n, from, over) => sequence({ from, durationInFrames: 40, name: `Scene ${n}` }, (f) => group({ opacity: over ? Math.min(1, f / 10) : 1, isolate: "auto" }, [video({ src: `${n}.mp4`, ...full }), title(`Title ${n}`)]));

test("una escena que entra fundiéndose sobre otra es un fundido encadenado, en las mismas pistas", async () => {
  const { video: tracks, warnings } = await plan(() => [scene(1, 0), scene(2, 30, true), scene(3, 60, true)]);
  assert.deepEqual(tracks.map((t) => t.map((c) => [c.name, c.from, c.to, c.dissolve ?? null])), [
    [["1.mp4", 0, 40, null], ["2.mp4", 31, 70, 9], ["3.mp4", 61, 100, 9]],
    [["Scene 1", 0, 40, null], ["Scene 2", 31, 70, 9], ["Scene 3", 61, 100, 9]],
  ]);
  assert.ok(tracks.flat().every((c) => c.opacity === 1));
  assert.match(warnings.join(), /fade/);
});

test("en un fundido, lo que no tiene pareja se desvanece solo y lo que sigue debajo se queda en su sitio", async () => {
  const over = (f) => Math.min(1, (f - 29) / 11);
  const { video: tracks } = await plan(({ frame: f }) => [
    rect({ ...full, color: "#224466" }),
    f < 40 && [video({ src: "a.mp4", ...full }), title("a"), f < 35 && image({ src: "p.jpg", ...full })],
    f >= 30 && group({ opacity: over(f), isolate: "auto" }, [video({ src: "b.mp4", ...full })]),
    f >= 30 && title("logo", { y: 100, color: "#ff0000" }),
  ], { over: { "p.jpg": { w: 1280, h: 720 } } });
  const all = Object.fromEntries(tracks.flatMap((t, i) => t.map((c) => [c.name + c.from, { track: i, ...c }])));
  assert.deepEqual([all["a.mp40"].track, all["b.mp430"].track, all["b.mp430"].dissolve], [1, 1, 10]);
  assert.equal(all["b.mp430"].opacity, 1);
  assert.equal(all["a.mp40"].opacity, 1);
  assert.deepEqual(tracks[0].map(brief), [{ name: "Graphics", kind: "still", from: 0, to: 100 }]);
  // La foto se va antes de que acabe el fundido, a medio desvanecer.
  const [, , last] = all["p.jpg0"].opacity;
  assert.deepEqual([last[0], Math.round(last[1] * 100)], [34, 55]);
  const text = tracks.flat().find((c) => c.kind === "still" && c.to === 40);
  assert.deepEqual(text.opacity.at(-1).map((v) => Math.round(v * 100)), [3900, 9]);
});

test("un fundido que no es sobre otra escena son keyframes de opacidad", async () => {
  const { video: [[c]] } = await plan(({ frame }) => video({ src: "a.mp4", ...full, opacity: Math.min(1, frame / 20, (99 - frame) / 20) }));
  assert.deepEqual(c.opacity.map(([f, v]) => [f, Math.round(v * 100) / 100]), [[1, 0.05], [20, 1], [79, 1], [98, 0.05]]);
  assert.deepEqual([c.from, c.to], [1, 99]);
});

test("si no tapa todo el lienzo, lo de debajo no se funde", async () => {
  const { video: tracks } = await plan(({ frame }) => [frame < 40 && video({ src: "a.mp4", ...full }), frame >= 30 && video({ src: "b.mp4", x: 0, y: 0, width: 640, height: 360, opacity: Math.min(1, (frame - 29) / 10) })]);
  assert.equal(tracks.length, 2);
  assert.ok(!tracks.flat().some((c) => c.dissolve));
});

test("lo que se mezcla con lo de detrás se pinta con ello", async () => {
  const { video: tracks, warnings } = await plan(({ frame }) => [video({ src: "a.mp4", ...full }), frame >= 50 && rect({ ...full, color: "#ff0000", blend: "multiply" }), title()]);
  assert.deepEqual(tracks.map((t) => t.map((c) => [c.kind, c.from, c.to, Boolean(c.flat)])), [[["video", 0, 50, false], ["layer", 50, 100, true]], [["still", 0, 100, false]]]);
  assert.match(warnings.join(), /blend/);
});

test("dos cosas que cambian de orden se cortan ahí", async () => {
  const a = () => video({ src: "a.mp4", x: 0, y: 0, width: 960, height: 540 });
  const b = () => video({ src: "b.mp4", x: 480, y: 270, width: 960, height: 540 });
  const { video: tracks } = await plan(({ frame }) => (frame < 50 ? [a(), b()] : [b(), a()]));
  assert.deepEqual(tracks.map((t) => t.map((c) => [c.name, c.from, c.to])), [[["a.mp4", 0, 50], ["b.mp4", 50, 100]], [["b.mp4", 0, 50], ["a.mp4", 50, 100]]]);
});

test("un fondo de color de la composición va debajo de todo", async () => {
  const { video: tracks } = await plan(({ frame }) => frame > 50 && video({ src: "a.mp4", ...full }), { background: "#102030" });
  assert.deepEqual(brief(tracks[0][0]), { name: "Background", kind: "still", from: 0, to: 100 });
  assert.deepEqual(brief(tracks[1][0]), { name: "a.mp4", kind: "video", from: 51, to: 100 });
});

test("los píxeles que cambian en cada fotograma no son una imagen fija", async () => {
  const pixels = (n) => new Uint8Array(4 * 4 * 4).fill(n);
  const { video: tracks } = await plan(({ frame }) => bitmap({ x: 0, y: 0, width: 4, height: 4, data: () => pixels(frame) }));
  assert.equal(tracks[0][0].kind, "layer");
});

test("sonidos: los sencillos son del editor, con su volumen; el resto se hace aparte", async () => {
  const { audio: tracks } = await plan(({ frame }) => [
    video({ src: "a.mp4", ...full, volume: 1, startFrom: 1 }),
    audio({ src: "m.mp3", volume: Math.min(1, frame / 20) * 0.5 }),
    audio({ src: "v.wav", from: 10, durationInSeconds: 1, audioEffects: [{ type: "highpass", frequency: 100 }] }),
    audio({ src: "f.ogg", from: 60, durationInSeconds: 1 }),
  ], { over: { "f.ogg": { editable: false, channels: 1 } } });
  const all = tracks.flat();
  assert.deepEqual(Object.fromEntries(all.map((c) => [c.name, [c.kind, c.from, c.to]])), { "a.mp4": ["sound", 0, 100], "m.mp3": ["sound", 0, 100], "v.wav": ["mix", 10, 40], "f.ogg": ["mix", 60, 90] });
  const music = all.find((c) => c.name === "m.mp3");
  assert.deepEqual(music.volume.map(([f, v]) => [f, Math.round(v * 1e3) / 1e3]), [[0, 0], [20, 0.5], [99, 0.5]]);
  near(all[0].start, 1);
  assert.equal(tracks.length, 3); // los dos que no se pisan comparten pista
});

test("el sonido de un vídeo queda unido a su imagen", async () => {
  const { video: v, audio: a } = await plan(() => video({ src: "a.mp4", ...full, volume: 0.5 }));
  assert.equal(a[0][0].linked, v[0][0]);
  assert.equal(a[0][0].volume, 0.5);
  const other = await plan(() => [video({ src: "a.mp4", ...full }), audio({ src: "a.mp4", startFrom: 3 })]);
  assert.equal(other.audio[0][0].linked, undefined);
});

test("una velocidad distinta o una vuelta a mitad de fotograma se hacen aparte", async () => {
  const { audio: [[fast]] } = await plan(() => audio({ src: "m.mp3", playbackRate: 1.5 }));
  assert.equal(fast.kind, "mix");
  const { audio: [[late]] } = await plan(() => audio({ src: "m.mp3", from: 10.5, durationInSeconds: 1 }));
  assert.deepEqual([late.kind, late.from, late.to], ["mix", 10, 41]);
});

const measure = async (specs) => specs.map((s) => ({ width: s.text.length * 10, lines: 1, normalLineHeight: 20 }));
/** El plan de un componente de React. */
async function planReact(component, frames = 100, over) {
  const track = layerTrack(frames);
  const comp = reactComposition({ id: "C", width: W, height: H, fps: 30, durationInFrames: frames, component, defaultProps: {} }, { measure, track });
  return planTimeline(comp, { facts: facts(over), compile: { measure, probe: async () => ({ w: 1280, h: 720 }) } });
}
const Clip = ({ src }) => h(Video, { src, style: { width: "100%", height: "100%" } });
const Label = ({ children }) => h("h1", { style: { opacity: interpolate(useCurrentFrame(), [0, 5], [0.2, 1], { extrapolateRight: "clamp" }) } }, children);

test("en React, cada <Sequence> con algo suyo es una capa con su nombre", async () => {
  const { video: tracks } = await planReact(() => h(AbsoluteFill, null,
    h(Clip, { src: "a.mp4" }),
    h(Sequence, { from: 10, durationInFrames: 30, name: "Intro" }, h(Label, null, "one")),
    h(Sequence, { from: 40, durationInFrames: 30 }, h(Label, null, "two")),
    h(Loop, { durationInFrames: 10, times: 3, from: 70 }, h(Sequence, { from: 2, name: "Beat" }, h("p", null, "beat")))));
  assert.deepEqual(tracks[0].map(brief), [{ name: "a.mp4", kind: "video", from: 0, to: 100 }]);
  assert.deepEqual(tracks[1].slice(0, 2).map((c) => [c.name, c.from, c.to]), [["Intro", 10, 40], ["Label", 40, 70]]);
});

test("en React, una transición de fundido entre dos vídeos es un fundido del editor, y otra, una capa", async () => {
  const fade = { component: ({ children, presentationDirection, presentationProgress: p }) => h(AbsoluteFill, { style: { opacity: presentationDirection === "entering" ? p : 1 } }, children), props: {} };
  const { video: tracks } = await planReact(() => h(TransitionSeries, null,
    h(TransitionSeries.Sequence, { durationInFrames: 50 }, h(Clip, { src: "a.mp4" })),
    h(TransitionSeries.Transition, { presentation: fade, timing: linearTiming({ durationInFrames: 10 }) }),
    h(TransitionSeries.Sequence, { durationInFrames: 60 }, h(Clip, { src: "b.mp4" }))));
  assert.deepEqual(tracks.map((t) => t.map((c) => [c.kind, c.name, c.from, c.to, c.dissolve])), [[["video", "a.mp4", 0, 50, undefined], ["video", "b.mp4", 41, 100, 9]]]);
});

test("una composición vacía lo dice", async () => {
  await assert.rejects(plan(() => null), /nothing/);
});
