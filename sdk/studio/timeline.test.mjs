// Tests de las pistas de la línea de tiempo: qué tramos de una composición se apuntan, cuándo y dentro de cuál.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createElement as h } from "../react/react.mjs";
import { AbsoluteFill, Audio, Freeze, Img, Loop, Sequence, Series, Video, useCurrentFrame } from "../react/remotion.mjs";
import { Video as MediaVideo } from "../react/media.mjs";
import { reactComposition } from "../react/project.mjs";
import { audio, composition, group, rect, sequence, video } from "../compose.mjs";
import { tracks, sdkTracks } from "./timeline.mjs";

const measure = async (specs) => specs.map((s) => ({ width: s.text.length * 10, lines: 1, normalLineHeight: 20 }));
const box = { width: 320, height: 180 };

/** Evalúa unos fotogramas de un componente y devuelve sus pistas: [nivel, clase, nombre, inicio, duración]. */
async function collect(component, frames, duration = 100) {
  const list = tracks(duration);
  const comp = reactComposition({ id: "C", width: 640, height: 360, fps: 30, durationInFrames: duration, component, defaultProps: {} }, { measure, track: list.root });
  for (const frame of frames) await comp.render({ frame });
  return list.all().map((t) => [t.depth, t.kind, t.name, t.from, t.duration]);
}

test("apunta secuencias anidadas, series, vídeo y audio con su sitio absoluto", async () => {
  const Caption = () => h("p", null, String(useCurrentFrame()));
  const Scene = () =>
    h(AbsoluteFill, null,
      h(Audio, { src: "music/song.mp3" }),
      h(Sequence, { from: 10, durationInFrames: 40, name: "Intro" }, h(Sequence, { from: 5 }, h(Video, { src: "clip.mp4", style: box, trimAfter: 10 }))),
      h(Series, null, h(Series.Sequence, { durationInFrames: 30 }, h(Caption)), h(Series.Sequence, { durationInFrames: 30 }, h(Caption), h(Caption))));
  // En el 0 aún no se sabe qué hay dentro de Intro; en el 20, sí.
  assert.deepEqual(await collect(Scene, [0]), [
    [0, "audio", "song.mp3", 0, 100],
    [0, "sequence", "Caption", 0, 30],
    [0, "sequence", "Intro", 10, 40],
    [0, "sequence", "Sequence", 30, 30],
  ]);
  assert.deepEqual(await collect(Scene, [0, 20]), [
    [0, "audio", "song.mp3", 0, 100],
    [0, "sequence", "Caption", 0, 30],
    [0, "sequence", "Intro", 10, 40],
    [1, "sequence", "Video", 15, 35],
    [2, "video", "clip.mp4", 15, 10],
    [0, "sequence", "Sequence", 30, 30],
  ]);
});

test("un Loop es una sola pista, con lo de su primera vuelta dentro, y showInTimeline={false} no sale", async () => {
  const Scene = () =>
    h(AbsoluteFill, null,
      h(Loop, { durationInFrames: 20, times: 3 }, h(Sequence, { from: 5, name: "Beat" }, "x")),
      h(Sequence, { from: 50, showInTimeline: false }, h(Audio, { src: "a.wav", loop: true, trimAfter: 5 })),
      h(Freeze, { frame: 3 }, h(Sequence, { name: "Still" }, "y")));
  assert.deepEqual(await collect(Scene, [0, 25, 45, 55, 70]), [
    [0, "loop", "Loop ×3", 0, 60],
    [1, "sequence", "Beat", 5, 15],
    [0, "sequence", "Still", 0, 100],
    [0, "audio", "a.wav", 50, 50],
  ]);
});

test("los tramos con otra velocidad, recortados o con props de tiempo ocupan lo que se ve en la composición", async () => {
  const Scene = () =>
    h(AbsoluteFill, null,
      h(Sequence, { from: 10, durationInFrames: 40, playbackRate: 2, trimBefore: 8, name: "Fast" }, h(Sequence, { from: 20, durationInFrames: 10, name: "Inner" }, "x")),
      h(Sequence, { from: 40, durationInFrames: 30, playbackRate: (f) => (f < 10 ? 1 : 2), name: "Ramp" }, h(Sequence, { name: "Moves" }, "y")),
      h(Loop, { from: 70, durationInFrames: 10, times: 2, playbackRate: 0.5, name: "Slow" }, "z"),
      h(Img, { src: "a.png", from: 5, durationInFrames: 10 }),
      h(MediaVideo, { src: "b.mp4", from: 60, durationInFrames: 20, name: "Clip", trimBefore: 3 }),
      h(MediaVideo, { src: "c.mp4", showInTimeline: false }));
  // En el 20 van por el fotograma 28 de Fast: Inner se ve entre los fotogramas 16 y 21.
  assert.deepEqual(await collect(Scene, [0, 6, 17, 45, 55, 65, 75, 95], 120), [
    [0, "sequence", "Img", 5, 10],
    [0, "sequence", "Fast", 10, 20],
    [1, "sequence", "Inner", 16, 5],
    [0, "sequence", "Ramp", 40, 20],
    [0, "video", "Clip", 60, 20],
    [0, "loop", "Slow ×2", 70, 40],
  ]);
});

test("starts da los fotogramas en los que asomarse para ver lo que hay dentro de cada secuencia", async () => {
  const list = tracks(100);
  const Scene = () => h(AbsoluteFill, null, h(Sequence, { from: 10 }, "a"), h(Sequence, { from: 60 }, "b"), h(Sequence, { from: 400 }, "c"), h(Audio, { src: "x.mp3" }));
  const comp = reactComposition({ id: "C", width: 64, height: 36, fps: 30, durationInFrames: 100, component: Scene, defaultProps: {} }, { measure, track: list.root });
  await comp.render({ frame: 0 });
  assert.deepEqual(list.starts(), [10, 60]);
});

test("las composiciones del SDK dan sus pistas a partir de sus nodos", () => {
  const list = tracks(90);
  const comp = composition({ width: 640, height: 360, fps: 30, durationInFrames: 90 }, ({ frame }) => [
    rect({ x: 0, y: 0, width: 640, height: 360 }),
    frame === 0 && audio({ src: "voz.mp3", from: 15, durationInSeconds: 1 }),
    sequence({ from: 30, durationInFrames: 30, name: "Demo" }, (local) => [group({ x: 1, matte: { by: video({ src: "forma.mp4", durationInFrames: 5 }) } }, [video({ src: "v/clip.mp4", durationInFrames: 10 })]), local]),
    sequence({ from: 80 }, () => null),
  ]);
  for (const frame of [0, 40]) sdkTracks(comp.render({ frame, fps: 30 }), { frame, fps: 30, track: list.root });
  assert.deepEqual(list.all().map((t) => [t.depth, t.kind, t.name, t.from, t.duration, t.src]), [
    [0, "audio", "voz.mp3", 15, 30, "voz.mp3"],
    [0, "sequence", "Demo", 30, 30, undefined],
    [1, "video", "clip.mp4", 30, 10, "v/clip.mp4"],
    [1, "video", "forma.mp4", 30, 5, "forma.mp4"],
    [0, "sequence", "Sequence", 80, 10, undefined],
  ]);
});
