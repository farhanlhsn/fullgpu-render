// Tests del SDK de composición: nodos (rect, text, image, video, group, sequence) -> formato del motor.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { composition, rect, text, image, svg, video, audio, group, sequence, tracked, transition, compile, drawCount, measureSpec, probeSize, shownSize } from "./compose.mjs";
import * as mat from "./matrix.mjs";

const probe = async () => ({ w: 1000, h: 2000 });
const comp = (render, opts = {}) => composition({ width: 200, height: 100, fps: 30, durationInFrames: 10, background: "#101010", ...opts }, render);
const draws = async (render, f = 0, opts) => (await compile(comp(render, opts), { probe })).frames[f].draws;
const close = (a, b) => assert.ok(Math.abs(a - b) < 1e-6, `${a} != ${b}`);

test("un fotograma por fotograma de la composición y la escena con su fondo", async () => {
  const out = await compile(comp(() => null), { probe });
  assert.equal(out.frames.length, 10);
  assert.deepEqual([out.scene.width, out.scene.height, out.scene.fps, out.scene.background], [200, 100, 30, "#101010"]);
  assert.deepEqual(out.streams, []);
});

test("rect: color CSS, radio, sombra debajo y degradado con ángulo CSS", async () => {
  const [shadow, box] = await draws(() =>
    rect({ x: 10, y: 20, width: 50, height: 30, radius: 8, color: "#ff0000", shadow: { y: 10, blur: 20, color: "rgba(0,0,0,0.5)" } }),
  );
  assert.deepEqual(box.rect, [10, 20, 50, 30]);
  assert.deepEqual(box.color, [1, 0, 0, 1]);
  assert.equal(box.radius, 8);
  assert.deepEqual(shadow.rect, [10, 30, 50, 30]);
  assert.equal(shadow.cutout, undefined, "por defecto la sombra también se ve bajo la caja (resplandores)");
  const [clipped] = await draws(() => rect({ x: 10, y: 20, width: 50, height: 30, color: "#f00", shadow: { y: 10, blur: 20, clip: true } }));
  assert.deepEqual(clipped.cutout, [10, 20, 50, 30], "clip: como CSS, no se ve debajo de la caja");
  assert.equal(shadow.softness, 20);
  assert.deepEqual(shadow.quad, [-20, 0, 110, 90], "la gaussiana llega a 3 sigmas = 1,5 veces el blur");
  assert.deepEqual(shadow.color, [0, 0, 0, 0.5]);
  const [g] = await draws(() => rect({ x: 0, y: 0, width: 10, height: 10, gradient: { from: "#000", to: "#fff", angle: 90 } }));
  close(g.gradient.dir[0], 1);
  close(g.gradient.dir[1], 0);
  assert.deepEqual(g.gradient.to, [1, 1, 1, 1]);
});

test("group desplaza, escala y multiplica la opacidad de sus hijos", async () => {
  const [r] = await draws(() =>
    group({ x: 100, y: 10, scale: 2, opacity: 0.5 }, [group({ opacity: 0.5 }, rect({ x: 1, y: 2, width: 3, height: 4, radius: 1, opacity: 0.8 }))]),
  );
  assert.deepEqual(r.rect, [102, 14, 6, 8]);
  assert.equal(r.radius, 2);
  close(r.opacity, 0.2);
});

test("group con rotate: los hijos van en un dibujo group que gira en torno al origen del grupo", async () => {
  const [g] = await draws(() => group({ x: 100, y: 10, scale: 2, rotate: 90, opacity: 0.5 }, rect({ x: 1, y: 2, width: 3, height: 4 })));
  assert.equal(g.kind, "group");
  close(g.rotate[0], Math.PI / 2);
  assert.deepEqual(g.rotate.slice(1), [100, 10]);
  assert.equal(g.blur, undefined);
  assert.deepEqual(g.draws[0].rect, [102, 14, 6, 8], "los hijos se describen sin girar");
  assert.equal(g.draws[0].opacity, 0.5);
  const [flat] = await draws(() => group({ x: 1, rotate: 0, blur: 0 }, rect({ width: 3, height: 4 })));
  assert.equal(flat.kind, "shape", "sin giro ni blur no hay grupo");
});

test("group con blur: una capa con su sigma en px de lienzo y la opacidad aplicada a toda la capa", async () => {
  const [g] = await draws(() => group({ scale: 2, blur: 5, opacity: 0.5 }, [rect({ width: 3, height: 4, opacity: 0.8 }), rect({ width: 1, height: 1 })]));
  assert.deepEqual([g.kind, g.blur, g.opacity, g.rotate], ["group", 10, 0.5, undefined]);
  assert.deepEqual(g.draws.map((d) => d.opacity), [0.8, 1]);
  assert.deepEqual(await draws(() => group({ blur: 5, opacity: 0 }, rect({ width: 3, height: 4 }))), []);
  assert.deepEqual(await draws(() => group({ blur: 5 }, null)), []);
});

test("rotate y blur en un nodo suelto: gira en torno a su centro (texto: en torno a su punto)", async () => {
  const [r] = await draws(() => rect({ x: 10, y: 20, width: 40, height: 20, rotate: 45, blur: 3, opacity: 0.5 }));
  close(r.rotate[0], Math.PI / 4);
  assert.deepEqual(r.rotate.slice(1), [30, 30]);
  assert.deepEqual([r.blur, r.opacity], [3, 0.5]);
  assert.deepEqual([r.draws[0].rect, r.draws[0].opacity], [[10, 20, 40, 20], 1]);
  const [t] = await draws(() => text({ text: "a", x: 50, y: 60, rotate: -90 }));
  close(t.rotate[0], -Math.PI / 2);
  assert.deepEqual(t.rotate.slice(1), [50, 60]);
  assert.deepEqual([t.draws[0].cx, t.draws[0].cy], [50, 60]);
});

test("drawCount cuenta los dibujos de dentro de los grupos y las pasadas del blur", () => {
  const d = { kind: "shape" };
  assert.equal(drawCount([d, d]), 2);
  assert.equal(drawCount([d, { kind: "group", rotate: [1, 0, 0], draws: [d, d] }]), 3);
  assert.equal(drawCount([{ kind: "group", blur: 6, draws: [d] }]), 4, "horizontal, vertical y mezcla");
  assert.equal(drawCount([{ kind: "group", blur: 13, draws: [d] }]), 6, "y dos reducciones a la mitad");
  assert.equal(drawCount([{ kind: "text", bg: {} }]), 2, "la píldora del texto es otro dibujo");
});

test("sequence solo pinta en su intervalo y pasa el fotograma local", async () => {
  const render = () => sequence({ from: 3, durationInFrames: 4 }, (f) => text({ text: `f${f}`, x: 0, y: 0 }));
  const out = await compile(comp(render), { probe });
  const textOf = (f) => out.frames[f].draws.map((d) => out.scene.texts.find((t) => t.id === d.id)?.text);
  assert.deepEqual(textOf(2), []);
  assert.deepEqual(textOf(3), ["f0"]);
  assert.deepEqual(textOf(6), ["f3"]);
  assert.deepEqual(textOf(7), []);
});

test("text: textos deduplicados, escala, fondo y anclaje abajo", async () => {
  const out = await compile(
    comp(() => [
      text({ text: "Hola", x: 50, y: 90, size: 40, weight: 700, color: "#fff", scale: 1.5, anchor: "bottom", maxWidth: 120, background: { color: "#000", padX: 10, padY: 5, radius: 6 } }),
      text({ text: "Hola", x: 50, y: 90, size: 40, weight: 700, color: "#fff" }),
    ]),
    { probe },
  );
  assert.equal(out.scene.texts.length, 2, "mismo texto con distinto maxWidth son dos rasterizados");
  const [t] = out.frames[0].draws;
  assert.equal(t.scale, 1.5);
  assert.equal(t.anchorBottom, true);
  assert.deepEqual(t.bg, { color: [0, 0, 0, 1], padX: 10, padY: 5, radius: 6 });
  const spec = out.scene.texts.find((x) => x.id === t.id);
  assert.deepEqual([spec.text, spec.fontSize, spec.weight, spec.color, spec.maxWidth], ["Hola", 40, 700, "#ffffff", 120]);
});

test("image se registra una vez y se dibuja en su rectángulo", async () => {
  const out = await compile(comp(() => image({ src: "docs/logo.png", x: 5, y: 6, width: 7, height: 8, radius: 2 })), { probe });
  assert.deepEqual(out.images, [{ id: "img0", file: "docs/logo.png" }]);
  assert.deepEqual(out.frames[3].draws[0], { kind: "image", id: "img0", quad: [5, 6, 7, 8], radius: 2, opacity: 1 });
});

test("video: flujo con inicio absoluto (dentro de una sequence), velocidad y recorte cover", async () => {
  const render = () =>
    sequence({ from: 2 }, () => video({ src: "media/phone.mp4", x: 0, y: 0, width: 100, height: 100, from: 1, startFrom: 5, playbackRate: 2 }));
  const out = await compile(comp(render), { probe });
  assert.equal(out.streams.length, 1);
  const s = out.streams[0];
  assert.deepEqual([s.file, s.from, s.frames, s.srcStartSec, s.rate], ["media/phone.mp4", 3, 7, 5, 2]);
  // Fuente 1000x2000 en un hueco cuadrado: cover recorta arriba y abajo -> se ve la mitad central en vertical.
  const v = out.frames[5].draws.find((d) => d.kind === "video");
  assert.equal(v.source, s.id);
  assert.deepEqual(v.uv, [0, 0.25, 1, 0.75]);
  assert.equal(out.frames[2].draws.length, 0, "antes de su inicio no se dibuja");
});

test("un vídeo se decodifica a la resolución que se ve; por debajo de la mitad, partiéndolo por la mitad las veces que haga falta", async () => {
  // Fuente de 1000x2000 vista entera a lo ancho.
  const size = async (...widths) => {
    const { streams: [s] } = await compile(comp(({ frame }) => video({ src: "v.mp4", x: 0, y: 0, width: widths[frame % widths.length], height: 100 })), { probe });
    return [s.w, s.h, s.halve];
  };
  assert.deepEqual(await size(600), [600, 1200, undefined]);
  assert.deepEqual(await size(500), [500, 1000, undefined]);
  // La última mitad la hace el shader con varias lecturas, que así ve todo el color de la fuente.
  assert.deepEqual(await size(400), [1000, 2000, undefined]);
  assert.deepEqual(await size(240), [500, 1000, 1]);
  assert.deepEqual(await size(100), [250, 500, 2]);
  assert.deepEqual(await size(100, 600), [600, 1200, undefined], "manda la vez que se ve más grande");
});

test("un texto de tamaño 0 (o menos) no se ve, pero el motor tiene que poder con él", async () => {
  for (const size of [0, -3]) {
    const [plain, rich] = (await compile(comp(() => [text({ text: "a", x: 0, y: 0, size }), text({ text: ["a", { text: "b", size }], x: 0, y: 0, size })]), { probe })).scene.texts;
    assert.deepEqual([plain.fontSize, rich.fontSize, rich.spans[1].fontSize], [0.01, 0.01, 0.01]);
    assert.equal(measureSpec({ text: "a", size }).fontSize, 0.01);
  }
});

test("un vídeo o una imagen sin tamaño no se ven, y su recorte es un número", async () => {
  for (const fit of ["cover", "contain", "fill"]) for (const [width, height] of [[0, 100], [100, 0], [0, 0]]) {
    const render = () => [video({ src: "v.mp4", x: 0, y: 0, width, height, fit }), image({ src: "i.png", x: 0, y: 0, width, height, fit })];
    const { streams, frames } = await compile(comp(render), { probe });
    assert.ok(streams.every((s) => s.w >= 2 && s.h >= 2), fit);
    assert.doesNotMatch(JSON.stringify(frames), /null/, `${fit} ${width}x${height}`);
  }
});

test("video con fit fill no recorta", async () => {
  const [v] = await draws(() => video({ src: "a.mp4", x: 0, y: 0, width: 100, height: 100, fit: "fill" }));
  assert.deepEqual(v.uv, [0, 0, 1, 1]);
});

test("text con fuente y alineación a la izquierda", async () => {
  const out = await compile(comp(() => text({ text: "npm run render", x: 10, y: 20, font: "Consolas", align: "left" })), { probe });
  assert.equal(out.scene.texts[0].font, "Consolas");
  assert.equal(out.frames[0].draws[0].align, "left");
});

test("audio: clips en segundos absolutos (dentro de sequence) del mismo archivo", async () => {
  const render = () => [
    audio({ src: "media/voz.mp3" }),
    sequence({ from: 6 }, () => audio({ src: "media/voz.mp3", startFrom: 2, durationInSeconds: 0.5 })),
  ];
  const out = await compile(comp(render), { probe });
  assert.deepEqual(out.audio, {
    file: "media/voz.mp3",
    clips: [
      { fromSec: 0, srcStartSec: 0, durationSec: 10 / 30 },
      { fromSec: 6 / 30, srcStartSec: 2, durationSec: 0.5 },
    ],
  });
  assert.equal(out.frames[7].draws.length, 0, "el audio no dibuja nada");
});

/** Tramos de audio de una composición de 30 fotogramas a 30 fps. */
const sound = async (render, opts = {}) => (await compile(comp(render, { durationInFrames: 30 }), { probe, ...opts })).audio;

test("audio de varios archivos: cada tramo dice el suyo si no es el primero", async () => {
  const a = await sound(() => [audio({ src: "a.mp3" }), audio({ src: "b.wav", from: 15 }), audio({ src: "a.mp3", from: 20 })]);
  assert.equal(a.file, "a.mp3");
  assert.deepEqual(a.clips.map((c) => [c.file, c.fromSec]), [[undefined, 0], ["b.wav", 0.5], [undefined, 20 / 30]]);
});

test("audio: volumen fijo, velocidad y tono; lo normal no se escribe", async () => {
  const a = await sound(() => [
    audio({ src: "a.mp3", volume: 0.4, playbackRate: 1.5, preservePitch: false }),
    audio({ src: "b.mp3", volume: 1, playbackRate: 1, preservePitch: true }),
    audio({ src: "c.mp3", volume: 0 }),
  ]);
  assert.deepEqual(a.clips, [
    { fromSec: 0, srcStartSec: 0, durationSec: 1, rate: 1.5, preservePitch: false, volume: 0.4 },
    { file: "b.mp3", fromSec: 0, srcStartSec: 0, durationSec: 1 },
  ]);
  assert.equal(await sound(() => audio({ src: "c.mp3", volume: 0 })), null, "lo que nunca suena no se mezcla");
});

test("audio: un volumen que cambia en cada fotograma viaja como puntos unidos por rectas", async () => {
  // Sube de 0 a 1 en 10 fotogramas, se queda y baja desde el 20: bastan las esquinas.
  const level = (f) => Math.min(1, f / 10, (30 - f) / 10);
  const { clips } = await sound(({ frame }) => audio({ src: "a.mp3", volume: level(frame) }));
  assert.deepEqual(clips[0].volume, [[0, 0], [0.33333, 1], [0.66667, 1], [0.96667, 0.1]]);
  // En una curva, cada fotograma queda a menos de una milésima de su volumen, con menos puntos que fotogramas.
  const wave = (f) => 0.5 + 0.5 * Math.sin(f / 60);
  const long = await compile(comp(({ frame }) => audio({ src: "a.mp3", volume: wave(frame) }), { durationInFrames: 600 }), { probe });
  const points = long.audio.clips[0].volume;
  assert.ok(points.length < 120, `${points.length} puntos`);
  for (let f = 0; f < 600; f++) {
    const i = Math.max(1, points.findIndex(([t]) => t >= f / 30 - 1e-4));
    const [[t0, v0], [t1, v1]] = [points[i - 1], points[i]];
    const got = v0 + ((v1 - v0) * (f / 30 - t0)) / (t1 - t0);
    assert.ok(Math.abs(got - wave(f)) < 1e-3, `fotograma ${f}: ${got} y no ${wave(f)}`);
  }
});

test("audio: los puntos del volumen se cuentan desde el inicio del tramo, y un valor que no es número se rechaza", async () => {
  const { clips } = await sound(() => sequence({ from: 12 }, (f) => audio({ src: "a.mp3", volume: Math.min(1, f / 6) })));
  assert.deepEqual(clips[0].volume, [[0, 0], [0.2, 1], [0.56667, 1]]);
  await assert.rejects(sound(() => audio({ src: "a.mp3", volume: NaN })), /volume of a\.mp3 must be a number \(got NaN in frame 0\)/);
  assert.equal(await sound(() => audio({ src: "a.mp3", volume: -1 })), null, "un volumen negativo es silencio");
});

test("video: con volume se mezcla su propio sonido, sincronizado con la imagen; sin volume sigue mudo", async () => {
  const box = { src: "v.mp4", x: 0, y: 0, width: 10, height: 10 };
  assert.equal(await sound(() => video(box)), null);
  const a = await sound(() => video({ ...box, from: 6, durationInFrames: 12, startFrom: 2, playbackRate: 1.5, volume: 0.5 }));
  assert.deepEqual(a, { file: "v.mp4", clips: [{ fromSec: 0.2, srcStartSec: 2, durationSec: 0.4, rate: 1.5, volume: 0.5 }] });
  const both = await sound(() => [video({ ...box, volume: 1 }), audio({ src: "v.mp4" })]);
  assert.equal(both.clips.length, 2, "un vídeo y un audio del mismo archivo son dos sonidos");
});

test("audio con whileShown (React): suena solo mientras el nodo está en el árbol", async () => {
  const shown = (frames) => ({ frame }) => frames.includes(frame) && audio({ src: "a.mp3", playbackRate: 2, volume: 1, whileShown: true });
  const { clips } = await sound(shown([12, 13, 14]));
  // Como en Remotion, montarlo tarde no retrasa el sonido: entra por donde iría.
  assert.deepEqual(clips, [{ fromSec: 0.4, srcStartSec: 0.8, durationSec: 0.1, rate: 2 }]);
  const gap = await sound(shown([0, 1, 2, 10, 11, 12]));
  assert.deepEqual(gap.clips[0].volume, [[0, 1], [0.06667, 1], [0.1, 0], [0.3, 0], [0.33333, 1], [0.4, 1]]);
});

test("vídeo y audio que empiezan antes del fotograma 0 entran ya empezados", async () => {
  const at = { from: -15 };
  const render = () => [
    video({ src: "v.mp4", x: 0, y: 0, width: 10, height: 10, startFrom: 1, playbackRate: 2, volume: 1, ...at }),
    audio({ src: "a.mp3", startFrom: 1, durationInSeconds: 1.5, ...at }),
  ];
  const out = await compile(comp(render, { durationInFrames: 30 }), { probe });
  assert.deepEqual(out.streams.map((s) => [s.from, s.frames, s.srcStartSec]), [[0, 30, 2]]);
  assert.deepEqual(out.audio.clips.map((c) => [c.fromSec, c.srcStartSec, c.durationSec]), [[0, 2, 1], [0, 1.5, 1]]);
});

test("video: una duración o un inicio con decimales llegan al motor en fotogramas enteros", async () => {
  const at = (props) => async () => {
    const { streams, frames } = await compile(comp(() => video({ src: "v.mp4", x: 0, y: 0, width: 10, height: 10, ...props }), { durationInFrames: 30 }), { probe });
    return [streams[0].from, streams[0].frames, streams[0].srcStartSec, frames.filter((f) => f.draws.length).length];
  };
  assert.deepEqual(await at({ from: 3, durationInFrames: 7.2 })(), [3, 8, 0, 8]);
  const [from, n, start, drawn] = await at({ from: 4.5, durationInFrames: 9 })();
  assert.deepEqual([from, n, drawn], [5, 9, 9]);
  close(start, 0.5 / 30);
});

test("ignora hijos falsy como React ('', 0, false, null, undefined)", async () => {
  const d = await draws(() => ["", 0, false, null, undefined, rect({ x: 0, y: 0, width: 1, height: 1 })]);
  assert.equal(d.length, 1);
});

test("text con altura de línea y alineación de líneas partidas pasa al motor", async () => {
  const out = await compile(comp(() => text({ text: "a b c", x: 10, y: 10, size: 20, lineHeight: 30, textAlign: "left", maxWidth: 40 })), { probe });
  assert.deepEqual(out.scene.texts[0], { id: "t0", text: "a b c", fontSize: 20, color: "#ffffff", weight: 600, maxWidth: 40, lineHeight: 30, textAlign: "left" });
});

test("el peso de la letra llega entero al motor, que no lee otra cosa: uno animado se redondea", async () => {
  const weigh = async (weight) => (await compile(comp(() => text({ text: ["a", { text: "b", weight }], weight })), { probe })).scene.texts[0];
  for (const [weight, sent] of [[412.5, 413], [1200, 1000], [-3, 1]]) {
    const spec = await weigh(weight);
    assert.deepEqual([spec.weight, spec.spans[1].weight], [sent, sent]);
  }
});

test("video con fit contain: encaja la fuente sin recortar, centrada en su caja", async () => {
  // Fuente 1000x2000 (vertical) en una caja de 200x100: queda de 50x100 centrada.
  const [d] = await draws(() => video({ src: "v.mp4", x: 0, y: 0, width: 200, height: 100, fit: "contain" }));
  assert.deepEqual(d.rect, [75, 0, 50, 100]);
  assert.deepEqual(d.uv, [0, 0, 1, 1]);
});

test("render puede ser asíncrono (la capa React calcula el layout así)", async () => {
  const [r] = await draws(async ({ frame }) => rect({ x: frame, y: 0, width: 1, height: 1 }), 3);
  assert.deepEqual(r.rect, [3, 0, 1, 1]);
});

test("rect: el radio no pasa de la mitad del lado corto (como CSS)", async () => {
  const [r] = await draws(() => rect({ x: 0, y: 0, width: 100, height: 20, radius: 999, color: "#000" }));
  assert.equal(r.radius, 10);
});

test("un relleno redondo sabe qué borde lleva encima, para no asomar por fuera de él", async () => {
  const box = { x: 0, y: 0, width: 50, height: 30, radius: 8 };
  const under = async (node) => (await draws(() => node))[0].under;
  assert.deepEqual(await under(rect({ ...box, color: "red", border: { width: 2, color: "rgba(0,0,0,0.5)" } })), [2, 0.5]);
  const sides = { widths: [0, 0, 3, 0], colors: Array(4).fill([1, 0, 0, 1]), styles: Array(4).fill("solid") };
  assert.deepEqual(await under(rect({ ...box, color: "blue", border: { width: [0, 0, 3, 0], color: "red" } })), sides);
  assert.deepEqual((await under(rect({ ...box, gradient: { type: "radial", stops: ["red", "blue"] }, border: { width: 2, color: "red" } }))).widths, [2, 2, 2, 2]);
  assert.deepEqual((await under(rect({ ...box, radius: [8, 0, 0, 0], color: "blue", border: { width: 2, color: "red" } }))).widths, [2, 2, 2, 2]);
  // En una caja cuadrada Chrome los pinta uno detrás de otro, como hasta ahora.
  assert.equal(await under(rect({ ...box, radius: 0, color: "red", border: { width: 2 } })), undefined);
  assert.equal(await under(rect({ ...box, radius: [0, 0, 0, 0], color: "red", border: { width: [1, 2, 1, 2] } })), undefined);
  // Uno que se pinta aparte (varios fondos en React).
  assert.deepEqual(await under(rect({ ...box, color: "red", under: { width: 2, color: "#000" } })), [2, 1]);
  assert.deepEqual((await under(image({ ...box, src: "a.png", under: { width: 2, color: "#000" } }))).widths, [2, 2, 2, 2]);
});

test("text: lang va al motor, también en un trozo", async () => {
  const comp = composition({ ...small }, () => [text({ x: 0, y: 0, size: 40, text: ["直", { text: "骨", lang: "zh-Hans" }], lang: "ja" })]);
  const [spec] = (await compile(comp)).scene.texts;
  assert.deepEqual([spec.lang, spec.spans], ["ja", [{ text: "直" }, { text: "骨", lang: "zh-Hans" }]]);
});

test("rect: border dibuja un trazo encima del relleno; sin color ni degradado solo el trazo", async () => {
  const [fill, ring] = await draws(() => rect({ x: 0, y: 0, width: 50, height: 30, radius: 8, color: "rgba(255,255,255,0.1)", border: { width: 2, color: "#ffffff" } }));
  assert.deepEqual([fill.stroke, fill.color[3]], [undefined, 0.1]);
  assert.deepEqual([ring.kind, ring.rect, ring.radius, ring.stroke, ring.color], ["shape", [0, 0, 50, 30], 8, 2, [1, 1, 1, 1]]);
  const only = await draws(() => rect({ x: 0, y: 0, width: 50, height: 30, border: { width: 1, color: "#000" } }));
  assert.deepEqual(only.map((d) => d.stroke), [1]);
});

test("compile con range: solo esos fotogramas, con vídeo y audio reajustados al inicio del tramo", async () => {
  const c = composition({ width: 200, height: 100, fps: 30, durationInFrames: 100 }, () =>
    sequence({ from: 10 }, () => [
      video({ src: "v.mp4", x: 0, y: 0, width: 10, height: 10, startFrom: 1, playbackRate: 2 }),
      audio({ src: "a.mp3", startFrom: 0.5 }),
    ]),
  );
  const out = await compile(c, { probe, range: [40, 41] });
  assert.equal(out.frames.length, 1);
  const [s] = out.streams;
  assert.deepEqual([s.from, s.frames], [0, 60]);
  close(s.srcStartSec, 1 + (30 / 30) * 2);
  const [clip] = out.audio.clips;
  close(clip.fromSec, 0);
  close(clip.srcStartSec, 1.5);
  close(clip.durationSec, 2);
  // La velocidad y el volumen también se reajustan.
  const fading = composition({ width: 200, height: 100, fps: 30, durationInFrames: 100 }, ({ frame }) =>
    audio({ src: "a.mp3", from: 10, playbackRate: 2, volume: Math.min(1, frame / 60) }),
  );
  const [cut] = (await compile(fading, { probe, range: [30, 100] })).audio.clips;
  close(cut.srcStartSec, (20 / 30) * 2);
  assert.deepEqual(cut.volume, [[0, 0.5], [1, 1], [2.3, 1]]);
  const early = await compile(c, { probe, range: [0, 5] });
  assert.deepEqual(early.streams, [], "un vídeo que empieza después del tramo no se decodifica");
});

test("text: cursiva y espacio entre letras pasan al motor; sin ellos el texto se describe como siempre", async () => {
  const spec = async (props) => (await compile(comp(() => text({ text: "Hola", x: 0, y: 0, size: 40, ...props })), { probe })).scene.texts[0];
  const plain = { id: "t0", text: "Hola", fontSize: 40, color: "#ffffff", weight: 600 };
  assert.deepEqual(await spec({}), plain);
  assert.deepEqual(await spec({ italic: false, letterSpacing: 0 }), plain);
  assert.deepEqual(await spec({ italic: true, letterSpacing: -1.5 }), { ...plain, italic: true, letterSpacing: -1.5 });
  assert.deepEqual(await spec({ lineHeight: "normal" }), { ...plain, normalLineHeight: true });
});

test("text: una lista de trozos da un estilo a cada uno", async () => {
  const pieces = ["Uno ", { text: "dos", color: "rgba(255, 0, 0, 0.5)", weight: 800, size: 60, font: "Inter", italic: true, letterSpacing: 2, lineHeight: 70, opacity: 0.5 }, false, null, " tres"];
  const out = await compile(comp(() => text({ text: pieces, x: 0, y: 0, size: 40, lineHeight: 50 })), { probe });
  assert.deepEqual(out.scene.texts[0], {
    id: "t0", text: "Uno dos tres", fontSize: 40, color: "#ffffff", weight: 600, lineHeight: 50,
    spans: [
      { text: "Uno " },
      { text: "dos", fontSize: 60, color: "#ff0000", opacity: 0.25, weight: 800, font: "Inter", italic: true, letterSpacing: 2, lineHeight: 70 },
      { text: " tres" },
    ],
  });
});

test("text: trozos sin estilo propio son un texto normal, y uno puede volver a line-height normal", async () => {
  const specs = async (props) => (await compile(comp(() => text({ x: 0, y: 0, size: 40, ...props })), { probe })).scene.texts[0];
  assert.deepEqual(await specs({ text: ["Hola ", { text: "mundo" }, 7] }), { id: "t0", text: "Hola mundo7", fontSize: 40, color: "#ffffff", weight: 600 });
  const mixed = await specs({ text: ["a", { text: "b", lineHeight: "normal" }], lineHeight: 50 });
  assert.deepEqual([mixed.normalLineHeight, mixed.lineHeight, mixed.spans], [true, 50, [{ text: "a", lineHeight: 50 }, { text: "b" }]], "los demás conservan los 50 px");
  // Un trozo recto dentro de un texto en cursiva.
  assert.deepEqual((await specs({ text: ["a", { text: "b", italic: false, letterSpacing: 0 }], italic: true, letterSpacing: 3 })).spans[1], { text: "b", italic: false, letterSpacing: 0 });
});

test("text: un trozo con box es un hueco para algo que se dibuja aparte", async () => {
  const out = await compile(comp(() => text({ text: ["a ", { text: "\uFFFC", box: [30, 20, 15] }], x: 0, y: 0, size: 40 })), { probe });
  assert.deepEqual(out.scene.texts[0].spans, [{ text: "a " }, { text: "\uFFFC", box: [30, 20, 15] }]);
});

/** Medidor falso de una línea: 0,5 x tamaño por carácter, línea base a 0,8 del alto. */
const flowMeasure = (asked = []) => async (specs) => {
  asked.push(...specs);
  return specs.map((s) => {
    const parts = s.spans ?? [{ text: s.text }];
    let x = 0;
    const boxes = [];
    for (const p of parts) {
      if (p.box) boxes.push([x, 0]);
      x += p.box ? p.box[0] : p.text.length * (p.fontSize ?? s.fontSize) * 0.5;
    }
    return { width: Math.min(x, s.maxWidth ?? x), lines: 1, height: s.lineHeight ?? 64, baseline: (s.lineHeight ?? 64) * 0.8, boxes };
  });
};

test("text: un trozo con scale, rotate, x, y o blur se dibuja aparte, girando y creciendo en torno a su centro", async () => {
  const asked = [];
  const words = (f) => ["uno ", { text: "dos", color: "#ff0000", weight: 800, scale: 1 + f, rotate: 90 * f, y: -10 * f, opacity: 0.5 }, " tres"];
  const out = await compile(comp(({ frame }) => text({ text: words(frame), x: 500, y: 300, size: 40, opacity: 0.5, scale: 2 })), { probe, measure: flowMeasure(asked) });
  // Alto de línea por defecto: 1,6 x 40. "uno " mide 80, "dos" 60 y " tres" 100: el texto va de 500 - 2*120 a 500 + 2*120.
  const [para, dos] = out.scene.texts;
  assert.deepEqual(para.spans, [{ text: "uno " }, { text: "\uFFFC", box: [60, 64, 51.2] }, { text: " tres" }]);
  assert.deepEqual([dos.text, dos.color, dos.weight, dos.fontSize, dos.lineHeight], ["dos", "#ff0000", 800, 40, 64]);
  assert.equal(out.scene.texts.length, 2, "animar no crea textos nuevos");
  const [a, b] = out.frames[0].draws;
  assert.deepEqual([a.kind, a.id, a.cx, a.cy, a.scale, a.opacity], ["text", para.id, 500, 300, 2, 0.5]);
  assert.deepEqual([b.kind, b.id, b.cx, b.cy, b.scale, b.opacity], ["text", dos.id, 500 + 2 * (-120 + 80 + 30), 300, 2, 0.25]);
  const g = out.frames[1].draws[1];
  assert.deepEqual([g.kind, g.rotate.map((v) => +v.toFixed(3))], ["group", [1.571, 480, 280]]);
  assert.deepEqual([g.draws[0].scale, g.draws[0].id], [4, dos.id]);
  assert.equal(asked.length, 2, "cada texto se mide una vez");
});

test("text: los trozos aparte respetan align, anchor, fondo y maxWidth", async () => {
  const one = async (props) => (await compile(comp(() => text({ text: ["ab ", { text: "cd", scale: 1 }], x: 100, y: 200, size: 40, lineHeight: 50, ...props })), { probe, measure: flowMeasure() }));
  // "ab " mide 60 y "cd" 40.
  const at = async (props) => (({ cx, cy }) => [cx, cy])((await one(props)).frames[0].draws[1]);
  assert.deepEqual(await at({}), [100 - 50 + 60 + 20, 200]);
  assert.deepEqual(await at({ align: "left" }), [100 + 8 + 60 + 20, 200], "el motor deja 8 px a la izquierda");
  assert.deepEqual(await at({ anchor: "bottom" }), [130, 175]);
  assert.deepEqual(await at({ anchor: "bottom", background: { padY: 6 } }), [130, 169]);
  const asked = [];
  await compile(comp(() => text({ text: ["ab ", { text: "cd", scale: 1 }], x: 0, y: 0, size: 40, maxWidth: 500 })), { probe, measure: flowMeasure(asked) });
  assert.deepEqual([asked[0].lineHeight, asked[1].maxWidth > 500], [52, true], "con maxWidth la altura por defecto es 1,3, también si cabe en una línea");
  const wrapped = await one({ maxWidth: 80 });
  assert.deepEqual([wrapped.scene.texts[0].maxWidth, wrapped.scene.texts[1].maxWidth], [80, undefined]);
  assert.equal(wrapped.frames[0].draws[1].cx, 100 - 40 + 60 + 20, "partido, la caja mide maxWidth");
});

test("text: animar un trozo sin medidor explica qué falta", async () => {
  await assert.rejects(compile(comp(() => text({ text: ["a ", { text: "b", scale: 2 }], x: 0, y: 0 })), { probe }), /measure/);
});

// ---------- Sombras y líneas del texto ----------

const compiled = async (node) => {
  const out = await compile(comp(() => node), { probe });
  const spec = (d) => (({ id, ...s }) => s)(out.scene.texts.find((t) => t.id === d.id));
  return { draws: out.frames[0].draws, spec };
};

test("text con shadow: el mismo texto del color de la sombra, debajo, desplazado y difuminado con media sigma", async () => {
  const { draws, spec } = await compiled(group({ x: 100, y: 50, scale: 2 }, text({ text: "Hola", x: 10, y: 20, size: 40, color: "#ffffff", shadow: { x: 3, y: 4, blur: 10, color: "rgba(255, 0, 0, 0.5)" } })));
  const [shadow, main] = draws;
  assert.deepEqual([draws.length, shadow.kind, shadow.blur, shadow.opacity], [2, "group", 10, 1], "sigma = blur / 2, en px de lienzo");
  const [t] = shadow.draws;
  assert.deepEqual([t.cx, t.cy, t.scale, t.opacity], [126, 98, 2, 1]);
  assert.deepEqual(spec(t), { text: "Hola", fontSize: 40, color: "#ff000080", weight: 600 });
  assert.deepEqual([main.cx, main.cy, spec(main).color], [120, 90, "#ffffff"]);
});

test("text con varias sombras: la primera queda encima; sin blur no hay capa, y sin color es la del texto", async () => {
  const { draws, spec } = await compiled(text({ text: "a", x: 0, y: 0, color: "#0000ff", shadow: [{ x: 1 }, { y: 2, color: "#00ff00" }] }));
  assert.deepEqual(draws.map((d) => [d.kind, d.cx, d.cy, spec(d).color]), [["text", 0, 2, "#00ff00"], ["text", 1, 0, "#0000ff"], ["text", 0, 0, "#0000ff"]]);
});

test("text con shadow y opacity: la sombra y el texto se funden juntos, como una capa", async () => {
  const { draws } = await compiled(text({ text: "a", x: 0, y: 0, opacity: 0.4, shadow: { y: 2, blur: 4, color: "#000" } }));
  assert.deepEqual([draws.length, draws[0].kind, draws[0].opacity, draws[0].blur], [1, "group", 0.4, undefined]);
  const [shadow, main] = draws[0].draws;
  assert.deepEqual([shadow.opacity, shadow.draws[0].opacity, main.opacity], [1, 1, 1]);
  assert.equal(drawCount(draws), 1 + 3 + 1 + 1, "la sombra con sus pasadas, el texto y la mezcla de la capa");
});

test("text con shadow: escala con el texto, no arrastra su fondo y pinta los emojis en silueta", async () => {
  const { draws, spec } = await compiled(text({ text: "a🔥", x: 0, y: 0, scale: 3, anchor: "bottom", background: { color: "#111", padX: 4, padY: 6 }, shadow: { x: 2, blur: 4, color: "#000" } }));
  const [pill, shadow, main] = draws;
  assert.deepEqual([pill.bg.color, pill.bg.padY], [[17 / 255, 17 / 255, 17 / 255, 1], 6]);
  assert.deepEqual([shadow.blur, shadow.draws[0].cx, shadow.draws[0].bg.color[3], shadow.draws[0].bg.padY], [6, 6, 0, 6], "el fondo transparente conserva el sitio");
  assert.equal(main.bg.color[3], 0);
  assert.deepEqual([spec(shadow.draws[0]).flat, spec(main).flat], [true, undefined]);
});

test("text con shadow en un trozo: solo él tiene sombra, y los demás guardan su sitio sin pintarse", async () => {
  const { draws, spec } = await compiled(text({ text: ["uno ", { text: "dos", color: "#ff0000", size: 60, shadow: { y: 1, color: "#000000" } }, { text: "x", box: [5, 5, 5] }], x: 0, y: 0 }));
  assert.equal(draws.length, 2);
  assert.deepEqual(spec(draws[0]).spans, [{ text: "uno ", opacity: 0 }, { text: "dos", fontSize: 60, color: "#000000" }, { text: "x", box: [5, 5, 5] }]);
  assert.deepEqual(spec(draws[1]).spans[1], { text: "dos", fontSize: 60, color: "#ff0000" });
});

test("text: decoration pasa al motor como lista; no cambia lo que mide el texto", async () => {
  const one = await compiled(text({ text: "a", x: 0, y: 0, decoration: "underline" }));
  assert.deepEqual(one.spec(one.draws[0]).decorations, [{ line: "underline" }]);
  const full = { line: "line-through", color: "rgba(255, 0, 0, 0.5)", thickness: 3, offset: 2 };
  const two = await compiled(text({ text: ["a", { text: "b", decoration: full }], x: 0, y: 0, decoration: ["underline", { line: "overline", size: 20 }] }));
  const spec = two.spec(two.draws[0]);
  assert.deepEqual(spec.decorations, [{ line: "underline" }, { line: "overline", fontSize: 20 }]);
  assert.deepEqual(spec.spans[1].decorations, [{ line: "line-through", color: "#ff000080", thickness: 3, offset: 2 }]);
  assert.deepEqual(measureSpec(text({ text: ["a", { text: "b", decoration: full, size: 10 }], decoration: "underline" })), { text: "ab", fontSize: 48, weight: 600, spans: [{ text: "a" }, { text: "b", fontSize: 10 }] });
});

test("text con shadow y decoration: la línea también da sombra, de su color", async () => {
  const { draws, spec } = await compiled(text({ text: ["a", { text: "b", decoration: { line: "underline", color: "#ff0000" } }], x: 0, y: 0, decoration: { line: "overline", color: "#00ff00" }, shadow: { x: 1, color: "#000000" } }));
  const s = spec(draws[0]);
  assert.deepEqual([s.decorations, s.spans[1].decorations], [[{ line: "overline", color: "#000000" }], [{ line: "underline", color: "#000000" }]]);
});

// ---------- Recortes y máscaras ----------

const drawsOf = async (...children) => (await compile(composition({ width: 100, height: 100, fps: 30, durationInFrames: 1 }, () => children), { probe: async () => ({ w: 100, h: 100 }) })).frames[0].draws;

test("group con clip: el rectángulo va con la escala y el sitio del group, y sus hijos quedan dentro", async () => {
  const [g] = await drawsOf(group({ x: 10, y: 20, scale: 2, opacity: 0.5, clip: { x: 1, y: 2, width: 30, height: 40, radius: 50 } }, [rect({ x: 0, y: 0, width: 5, height: 5 })]));
  assert.deepEqual(g.clip, { rect: [12, 24, 60, 80], radius: 30 });
  assert.deepEqual([g.kind, g.draws.length, g.draws[0].opacity, g.opacity], ["group", 1, 0.5, undefined], "recortar no hace falta una capa");
  const [r] = await drawsOf(group({ rotate: 90, clip: { width: 30, height: 40 } }, rect({ width: 5, height: 5 })));
  assert.deepEqual([r.clip, r.rotate[0]], [{ rect: [0, 0, 30, 40], radius: 0 }, Math.PI / 2]);
});

test("group con mask: sus puntos van en el sitio del group, y la opacidad es de la capa", async () => {
  const one = async (mask) => (await drawsOf(group({ x: 10, y: 20, scale: 2, opacity: 0.5, mask }, rect({ width: 5, height: 5 }))))[0];
  const g = await one({ kind: "linear", from: [0, 0], to: [10, 0], stops: [[0, 1], [1, 0]] });
  assert.deepEqual(g.mask, { kind: "linear", from: [10, 20], to: [30, 20], stops: [[0, 1], [1, 0]] });
  assert.deepEqual([g.opacity, g.draws[0].opacity], [0.5, 1]);
  assert.deepEqual((await one({ kind: "radial", center: [5, 5], radius: 4, stops: [[0, 1]] })).mask, { kind: "radial", center: [20, 30], radius: [8, 8], stops: [[0, 1]] });
  assert.deepEqual((await one({ kind: "ellipse", center: [5, 5], radius: [4, 3] })).mask, { kind: "ellipse", center: [20, 30], radius: [8, 6] });
  assert.deepEqual((await one({ kind: "polygon", points: [[0, 0], [5, 0], [0, 5]] })).mask, { kind: "polygon", points: [[10, 20], [20, 20], [10, 30]] });
  await assert.rejects(one({ kind: "polygon", points: Array(33).fill([0, 0]) }), /at most 32 points/);
  await assert.rejects(one({ kind: "star" }), /mask kind/);
});

test("group con matte: otros nodos, en las coordenadas del group, dicen por dónde se ve", async () => {
  const one = async (matte, more) => (await drawsOf(group({ x: 10, y: 20, scale: 2, opacity: 0.5, matte, ...more }, rect({ width: 5, height: 5 }))))[0];
  const shape = rect({ x: 1, y: 2, width: 3, height: 4, opacity: 0.8 });
  const g = await one(shape);
  assert.deepEqual([g.kind, g.opacity, g.draws.length, g.draws[0].opacity], ["group", 0.5, 1, 1]);
  assert.deepEqual([Object.keys(g.matte), g.matte.draws.length, g.matte.draws[0].rect, g.matte.draws[0].opacity], [["draws"], 1, [12, 24, 6, 8], 0.8]);
  assert.deepEqual([(await one([shape, null, shape])).matte.draws.length, (await one({ by: [shape, [shape]] })).matte.draws.length], [2, 2]);
  const { draws, ...how } = (await one({ by: shape, mode: "luma", invert: true })).matte;
  assert.deepEqual(how, { luma: true, invert: true });
  assert.deepEqual(Object.keys((await one({ by: shape, mode: "alpha", invert: false })).matte), ["draws"]);
  assert.equal((await one({ by: shape }, { opacity: 1, scale: 1 })).kind, "group", "sin nada más también es una capa");
  assert.equal((await one(false)).kind, "shape");
  await assert.rejects(one({ by: shape, mode: "red" }), /matte mode "red" is not supported \(use alpha or luma\)/);
  await assert.rejects(one({ mode: "luma" }), /matte needs a node, a list of nodes or \{ by: nodes \}/);
});

test("un matte que no pinta nada lo tapa todo, y al revés no tapa nada", async () => {
  const at = (matte, opacity) => drawsOf(group({ matte, opacity }, rect({ width: 5, height: 5 })));
  const later = sequence({ from: 5 }, () => rect({ width: 5, height: 5 }));
  assert.deepEqual([await at(later), await at([])], [[], []]);
  assert.deepEqual((await at({ by: later, invert: true })).map((d) => [d.kind, d.matte]), [["shape", undefined]]);
  assert.deepEqual((await at({ by: later, invert: true }, 0.5)).map((d) => [d.kind, d.opacity]), [["shape", 0.5]]);
});

test("lo que lleva un matte cuenta como lo demás: sus vídeos, sus sonidos, sus textos y lo que cuesta", async () => {
  const by = [video({ src: "m.mp4", width: 10, height: 10, volume: 1 }), text({ text: "hola" })];
  const comp = (opacity) => composition({ width: 100, height: 100, fps: 30, durationInFrames: 30 }, () => group({ opacity, matte: by }, video({ src: "a.mp4", width: 100, height: 100 })));
  const out = await compile(comp(1), { probe });
  assert.deepEqual([out.streams.map((s) => s.file).sort(), out.scene.texts.map((t) => t.text), out.audio.clips.length], [["a.mp4", "m.mp4"], ["hola"], 1]);
  const [{ matte }] = out.frames[0].draws;
  assert.ok(out.streams.some((s) => s.id === matte.draws[0].source && s.file === "m.mp4"));
  const hidden = await compile(comp(0), { probe });
  assert.deepEqual([hidden.frames[0].draws, hidden.streams, hidden.audio.clips.length], [[], [], 1], "lo que no se ve se sigue oyendo");
  const shape = { kind: "shape" };
  assert.equal(drawCount([{ kind: "group", matte: { draws: [shape, shape] }, draws: [shape] }]), 5, "tres dibujos, lo que deja ver y mezclarlo");
});

test("un matte, un recorte con esquinas distintas y una máscara van juntos", async () => {
  const shape = rect({ width: 3, height: 4 });
  const mask = { kind: "linear", from: [0, 0], to: [100, 0], stops: [[0, 1], [1, 0]] };
  const clip = { x: 0, y: 0, width: 100, height: 50, radius: [10, 0, 0, 0] };
  const [g] = await drawsOf(group({ matte: shape, clip, mask, blur: 3 }, rect({ width: 5, height: 5 })));
  assert.deepEqual([g.mask.kind, g.matte.draws.length, g.draws[0].mask.kind, g.draws[0].blur, g.draws[0].matte], ["linear", 1, "box", 3, undefined]);
});

test("drawCount: una máscara es una capa, y también un clip que no cabe en un solo recorte con el de fuera", () => {
  const shape = { kind: "shape" };
  const clip = (rect, radius, draws, rest) => ({ kind: "group", clip: { rect, radius }, draws, ...rest });
  assert.equal(drawCount([{ kind: "group", mask: {}, draws: [shape] }]), 2);
  assert.equal(drawCount([clip([0, 0, 9, 9], 0, [clip([5, 5, 9, 9], 0, [shape])])]), 1, "rectos: se cruzan");
  assert.equal(drawCount([clip([0, 0, 90, 90], 10, [clip([20, 20, 9, 9], 4, [shape])])]), 1, "el de dentro cabe entero");
  assert.equal(drawCount([clip([0, 0, 90, 90], 40, [clip([1, 1, 88, 88], 2, [shape])])]), 2);
  assert.equal(drawCount([clip([0, 0, 90, 90], 0, [clip([1, 1, 8, 8], 0, [shape], { rotate: [1, 0, 0] })])]), 2);
});

test("lo que no se ve se sigue oyendo: opacity 0 no corta ni un audio ni el sonido de un vídeo", async () => {
  const sound = async (node) => (await compile(composition({ width: 100, height: 100, fps: 30, durationInFrames: 30 }, ({ frame }) => group({ opacity: frame < 10 ? 0 : 1 }, [node])), { probe: async () => ({ w: 10, h: 10 }) }));
  for (const node of [audio({ src: "a.mp3", whileShown: true }), video({ src: "a.mp4", width: 10, height: 10, volume: 1, whileShown: true })]) {
    const r = await sound(node);
    assert.deepEqual(r.audio.clips, [{ fromSec: 0, srcStartSec: 0, durationSec: 1 }]);
    assert.equal(r.frames[0].draws.length, 0, "y no se pinta");
  }
});

// ---------- compile por partes ----------

/** Junta las partes en un layout, comprobando que nada se usa antes de llegar. */
function join(parts) {
  const out = { scene: { ...parts[0].scene, texts: [] }, streams: [], audio: null, images: [], frames: [] };
  const known = new Set();
  const uses = (draws) => draws.flatMap((d) => (d.kind === "group" ? uses(d.draws) : [d.id ?? d.source].filter(Boolean)));
  for (const p of parts) {
    for (const [list, to] of [[p.texts, out.scene.texts], [p.images, out.images], [p.svgs, (out.svgs ??= [])], [p.streams, out.streams]]) for (const x of list ?? []) known.add(x.id) && to.push(x);
    for (const f of p.frames ?? []) {
      for (const id of uses(f.draws)) assert.ok(known.has(id), `${id} se usa antes de llegar`);
      out.frames.push(f);
    }
    if (p.audio) out.audio = p.audio;
  }
  return out;
}

const byId = (l) => ({ ...l, svgs: l.svgs ?? [], streams: [...l.streams].sort((a, b) => a.id.localeCompare(b.id)) });
const PROBE = { probe: async () => ({ w: 1000, h: 500 }) };

test("compile con sink entrega lo mismo por partes, y nada antes de lo que necesita", async () => {
  const comp = composition({ width: 400, height: 200, fps: 30, durationInFrames: 60 }, ({ frame: f }) => [
    text({ text: `n${Math.floor(f / 7)}` }),
    f > 20 && image({ src: "a.png", width: 10, height: 10 }),
    f > 9 && svg({ svg: `<svg id="${f % 4}"/>`, width: 10, height: 10 }),
    // Crece mientras se ve: hasta su último fotograma no se sabe a qué tamaño hay que decodificarlo.
    sequence({ from: 5, durationInFrames: 20 }, (g) => video({ src: "a.mp4", width: 100 + 5 * g, height: 100, volume: 1 })),
    // A tamaño completo se sabe en el segundo: hasta entonces puede ser un vídeo que cambia de velocidad.
    sequence({ from: 30, durationInFrames: 25 }, () => video({ src: "b.mp4", width: 1000, height: 500 })),
  ]);
  const whole = await compile(comp, PROBE);
  const parts = [];
  const seen = [];
  const r = await compile(comp, { ...PROBE, sink: async (p) => void (parts.push(structuredClone(p)), seen.push(parts.reduce((n, q) => n + (q.frames?.length ?? 0), 0))) });
  assert.deepEqual(byId(join(parts)), byId(whole));
  assert.deepEqual([r.frameCount, r.scene.width], [60, 400]);
  assert.deepEqual([parts[0].scene.fps, parts[0].frames], [30, undefined], "la escena va la primera");
  assert.deepEqual([parts.at(-1).end, parts.slice(0, -1).some((p) => p.end || p.audio)], [true, false], "y el sonido, al final");
  assert.ok(seen.includes(5) && !seen.includes(6) && seen.includes(25), "los fotogramas esperan a su plano");
  assert.ok(!seen.includes(31) && seen.includes(32) && seen.includes(33), "pero solo si su tamaño aún puede cambiar");
});

test("compile con sink y range: los planos cuentan desde el primer fotograma de la salida", async () => {
  const comp = composition({ width: 400, height: 200, fps: 30, durationInFrames: 60 }, () => sequence({ from: 5, durationInFrames: 40 }, () => video({ src: "a.mp4", width: 100, height: 50 })));
  const parts = [];
  await compile(comp, { ...PROBE, range: [20, 30], sink: async (p) => void parts.push(p) });
  assert.deepEqual(byId(join(parts)), byId(await compile(comp, { ...PROBE, range: [20, 30] })));
});

test("un vídeo que cambia de velocidad en cada fotograma es un solo plano con el momento de cada uno", async () => {
  const run = async (frames, props) => {
    const comp = composition({ width: 400, height: 200, fps: 30, durationInFrames: frames }, ({ frame: f }) => video({ src: "a.mp4", width: 100 + f, height: 100, ...props(f) }));
    const whole = await compile(comp, PROBE);
    const parts = [];
    await compile(comp, { ...PROBE, sink: async (p) => void parts.push(structuredClone(p)) });
    assert.deepEqual(byId(join(parts)), byId(whole));
    return whole;
  };
  const near = (times, want) => times.forEach((t, i) => assert.ok(Math.abs(t - want(i)) < 1e-9, `${i}: ${t}`));
  // La receta de Remotion: una <Sequence> que empieza en cada fotograma, con su punto de inicio y su velocidad.
  const ramp = await run(40, (f) => ({ from: f, startFrom: (f * f) / 100, playbackRate: 1 + f / 10 }));
  assert.deepEqual(ramp.streams.map(({ id, from, frames, rate, srcStartSec, w }) => [id, from, frames, rate, srcStartSec, w >= 139]), [["v0", 0, 40, 1, 0, true]]);
  near(ramp.streams[0].times, (f) => (f * f) / 100);
  assert.ok(ramp.frames.every((fr) => fr.draws[0].source === "v0"));
  // Sin <Sequence>, la velocidad vale desde el principio: puede ir hacia atrás. Un tramo así es corto, porque se guarda entero.
  const back = await run(40, (f) => ({ playbackRate: f < 10 ? 1 + f / 10 : 3 - f / 10 }));
  assert.deepEqual(back.streams.map((s) => [s.from, s.frames]), [[0, 16], [16, 16], [32, 8]]);
  near(back.streams[1].times, (i) => ((i + 16) / 30) * (3 - (i + 16) / 10));
  // Con el momento ya dicho (`at`), y con un salto largo, que es otro plano.
  const at = await run(30, (f) => ({ at: f < 10 ? f / 10 : 50 + f }));
  assert.deepEqual(at.streams.map((s) => [s.from, s.frames, s.srcStartSec]), [[0, 10, 0], [10, 20, 60]]);
  const long = await run(700, (f) => ({ at: f / 60 }));
  assert.deepEqual(long.streams.map((s) => s.frames), [300, 300, 100]);
});

test("dos vídeos de la misma fuente que cambian de velocidad no se mezclan con uno que va normal", async () => {
  const comp = composition({ width: 400, height: 200, fps: 30, durationInFrames: 20 }, ({ frame: f }) => [
    video({ src: "a.mp4", width: 10, height: 10, from: f, startFrom: 5 + f / 10 }),
    f > 3 && video({ src: "a.mp4", width: 10, height: 10 }),
    video({ src: "a.mp4", width: 10, height: 10, from: f, startFrom: 8 + f / 5 }),
  ]);
  const { streams, frames } = await compile(comp, PROBE);
  assert.deepEqual(streams.map((s) => [s.from, s.frames, s.srcStartSec, s.times?.length]), [[0, 20, 5, 20], [0, 20, 8, 20], [4, 16, 4 / 30, undefined]]);
  assert.ok(frames.slice(4).every((fr) => fr.draws.map((d) => d.source).join() === "v0,v2,v1"));
});

test("dos vídeos de la misma fuente que solo se distinguen en su momento (`at`) son dos, también en lo que se oye", async () => {
  const row = (at) => video({ src: "a.mp4", width: 10, height: 10, at, volume: 1 });
  const { streams, frames, audio: { clips } } = await compile(composition({ width: 400, height: 200, fps: 10, durationInFrames: 4 }, ({ frame: f }) => [row((f * f) / 100), row(9 - f / 10)]), PROBE);
  assert.deepEqual(streams.map((s) => s.times), [[0, 0.01, 0.04, 0.09], [9, 8.9, 8.8, 8.7]]);
  assert.ok(frames.every((fr) => fr.draws.map((d) => d.source).join() === "v0,v1"));
  assert.deepEqual(clips.map((c) => c.times.slice(0, 4).map(([, at]) => at)), [[0, 0.01, 0.04, 0.09], [9, 8.9, 8.8, 8.7]]);
});

test("un sonido que cambia de velocidad es un solo tramo que pasa por el momento de cada fotograma", async () => {
  const run = async (props, frames = 20) => (await compile(composition({ width: 10, height: 10, fps: 10, durationInFrames: frames }, ({ frame: f }) => props(f) && audio({ src: "a.mp3", whileShown: true, ...props(f) })))).audio.clips;
  assert.deepEqual(await run((f) => ({ from: f, at: 1 + (f * f) / 100, playbackRate: 1, preservePitch: false, volume: 0.5 }), 4), [
    { fromSec: 0, srcStartSec: 1, durationSec: 0.4, preservePitch: false, volume: 0.5, times: [[0, 1], [0.1, 1.01], [0.2, 1.04], [0.3, 1.09], [0.4, 1.19]] },
  ]);
  // La receta de la <Sequence> por fotograma: el redondeo de su inicio no se oye.
  const [clip, ...more] = await run((f) => ({ from: f, startFrom: Math.round(f * 1.25) / 10, playbackRate: 1.25 }));
  assert.equal(more.length, 0);
  assert.ok(clip.times.every(([t, at]) => Math.abs(at - t * 1.25) < 1e-4), JSON.stringify(clip.times));
  // Un salto es otro tramo; uno suelto, el de siempre.
  assert.deepEqual((await run((f) => ({ from: f, at: f < 10 ? f / 10 : 30 + f / 10 }))).map((c) => [c.fromSec, c.durationSec, c.srcStartSec]), [[0, 1, 0], [1, 1, 31]]);
  assert.deepEqual(await run((f) => f === 3 && { from: 3, startFrom: 2, durationInSeconds: 0.1 }, 6), [{ fromSec: 0.3, srcStartSec: 2, durationSec: 0.1 }]);
});

test("un vídeo que se empieza a ver tarde se decodifica desde lo primero que se ve", async () => {
  const comp = composition({ width: 400, height: 200, fps: 30, durationInFrames: 90 }, ({ frame: f }) => video({ src: "a.mp4", width: 1000, height: 500, startFrom: 1, playbackRate: 2, opacity: f < 60 ? 0 : 1 }));
  const { streams } = await compile(comp, PROBE);
  assert.deepEqual(streams.map((s) => [s.from, s.frames, s.srcStartSec, s.rate]), [[60, 30, 5, 2]]);
});

// ---------- transiciones ----------

test("transition junta los dibujos de las dos escenas, con las opciones del efecto", async () => {
  const run = async (props, before, after, opacity = 1) =>
    (await compile(composition({ width: 100, height: 50, durationInFrames: 1 }, () => group({ x: 5, scale: 2, opacity }, transition({ width: 40, height: 20, progress: 0.25, ...props }, before, after))))).frames[0].draws;
  const [d] = await run({ effect: "swap", depth: 2 }, rect({ width: 40, height: 20, color: "#ff0000" }), [image({ src: "a.png", width: 10, height: 10 }), false], 0.5);
  assert.deepEqual({ ...d, before: d.before.length, after: d.after.map((x) => [x.kind, x.quad, x.opacity]) }, {
    kind: "transition", effect: "swap", rect: [5, 0, 80, 40], progress: 0.25, params: [0.4, 0.2, 2, 0], opacity: 0.5, before: 1, after: [["image", [5, 0, 20, 20], 1]],
  });
  const [burn] = await run({ effect: "dissolve", hotColor: "#00ff00" });
  assert.deepEqual([burn.params, burn.colors, burn.before, burn.after], [[0.1, 5, 1, 0], [[1, 0, 0, 1], [0, 1, 0, 1]], [], []]);
  assert.deepEqual((await run({ effect: "bookFlip", direction: "from-top", progress: 7 }))[0].progress, 1);
  assert.equal(drawCount([d]), 3);
  await assert.rejects(run({ effect: "melt" }), /"melt" is not a transition effect: use bookFlip, crosswarp/);
  await assert.rejects(run({ effect: "bookFlip", direction: "up" }), /"up" is not a direction of the bookFlip transition/);
  await assert.rejects(run({ effect: "ripple", speed: "fast" }), /options of the ripple transition must be numbers/);
  await assert.rejects(run({ effect: "ripple", progress: NaN }), /progress of a transition must be a number/);
});

test("lo que se oye en una transición se oye aunque no se vea", async () => {
  const out = await compile(composition({ width: 100, height: 50, fps: 10, durationInFrames: 10 }, () => transition({ effect: "ripple", progress: 0.5, width: 100, height: 50, opacity: 0 }, audio({ src: "a.mp3" }))));
  assert.deepEqual([out.audio.clips.length, out.frames[0].draws.length], [1, 0]);
});

// ---------- SVG ----------

test("svg se guarda una vez por marcado y tamaño, y se dibuja con la escala del grupo", async () => {
  const comp = composition({ width: 400, height: 200, durationInFrames: 3 }, ({ frame }) => [
    group({ x: 10, y: 20, scale: 1 + frame }, [svg({ svg: "<svg/>", x: 5, width: 30, height: 40, opacity: 0.5 })]),
    svg({ src: "icon.svg", width: 24, height: 24, overflow: true }),
    svg({ svg: "<svg/>", width: 31, height: 40 }),
  ]);
  const out = await compile(comp);
  assert.deepEqual(out.svgs, [
    { id: "svg0", svg: "<svg/>", width: 30, height: 40 },
    { id: "svg1", file: "icon.svg", width: 24, height: 24, overflow: true },
    { id: "svg2", svg: "<svg/>", width: 31, height: 40 },
  ]);
  assert.deepEqual(out.frames[2].draws.slice(0, 2), [
    { kind: "svg", id: "svg0", x: 25, y: 20, scale: 3, opacity: 0.5 },
    { kind: "svg", id: "svg1", x: 0, y: 0, scale: 1, opacity: 1 },
  ]);
});

test("una imagen .svg o data:image/svg+xml es un svg, y con radius se recorta", async () => {
  const markup = '<svg viewBox="0 0 1 1"/>';
  const srcs = ["a.SVG", `data:image/svg+xml;utf8,${markup}`, `data:image/svg+xml,${encodeURIComponent(markup)}`, `data:image/svg+xml;base64,${Buffer.from(markup).toString("base64")}`];
  const out = await compile(composition({ width: 100, height: 100, durationInFrames: 1 }, () => srcs.map((src) => image({ src, width: 10, height: 10, radius: 3 }))));
  assert.deepEqual(out.svgs, [{ id: "svg0", file: "a.SVG", width: 10, height: 10 }, { id: "svg1", svg: markup, width: 10, height: 10 }]);
  assert.deepEqual(out.frames[0].draws[0], { kind: "group", clip: { rect: [0, 0, 10, 10], radius: 3 }, draws: [{ kind: "svg", id: "svg0", x: 0, y: 0, scale: 1, opacity: 1 }] });
  assert.deepEqual(out.images, []);
});

test("un svg sin tamaño no pinta nada, y sin SVG no hay lista de svgs", async () => {
  const out = await compile(composition({ width: 100, height: 100, durationInFrames: 1 }, () => svg({ svg: "<svg/>", width: 0, height: 10 })));
  assert.deepEqual([out.frames[0].draws, "svgs" in out], [[], false]);
});

test("filter, backdrop y blend: en un group o en un nodo suelto, a la escala con que se ven", async () => {
  const one = async (node) => (await compile(composition({ width: 100, height: 100, durationInFrames: 1 }, () => node))).frames[0].draws;
  const box = { x: 10, y: 20, width: 30, height: 40 };
  const [g] = await one(group({ scale: 2, filter: "drop-shadow(1px 2px 3px #ff0000) opacity(0.5)", blend: "overlay", opacity: 0.5 }, [rect(box)]));
  assert.deepEqual(g.filters, [{ kind: "shadow", offset: [2, 4], sigma: 6, color: [1, 0, 0, 1] }, { kind: "opacity", amount: 0.5 }]);
  assert.deepEqual([g.blend, g.opacity, g.draws[0].opacity], ["overlay", 0.5, 1]);
  assert.deepEqual((await one(group({ filter: "blur(3px)" }, [rect(box)])))[0], (await one(group({ blur: 3 }, [rect(box)])))[0], "solo blur es el de siempre");
  const [r] = await one(rect({ ...box, radius: 5, color: "#ffffff", opacity: 0.4, backdrop: "blur(2px)" }));
  assert.deepEqual([r.backdrop, r.opacity], [{ filters: [{ kind: "blur", sigma: 2 }], rect: [10, 20, 30, 40], radius: 5 }, 0.4]);
  const [b] = await one(group({ backdrop: { filter: "invert(1)", x: 1, y: 2, width: 3, height: 4 } }, []));
  assert.deepEqual(b.backdrop.rect, [1, 2, 3, 4]);
  await assert.rejects(one(rect({ ...box, blend: "add" })), /blend "add" is not supported/);
  await assert.rejects(one(rect({ ...box, filter: "glow(3px)" })), /filter glow\(3px\): it is not supported/);
  assert.deepEqual(await one(rect({ ...box, blend: "normal", filter: "none" })), await one(rect(box)), "lo que no hace nada no cambia nada");
});

test("planos 3D que se atraviesan: se avisa, porque no se parten por donde se cortan", async () => {
  const said = new Set();
  const face = (deg) => group({ matrix: mat.rotation(deg, 0, 1, 0), box: [-20, -20, 40, 40] }, [rect({ x: -20, y: -20, width: 40, height: 40 })]);
  const scene = (...faces) => compile(composition({ width: 100, height: 100, durationInFrames: 3 }, () => group({ matrix: mat.rotation(30, 1, 0, 0), preserve3d: true }, faces)), { warn: (m) => said.add(m) });
  await scene(face(10));
  assert.equal(said.size, 0);
  await scene(face(10), face(80));
  assert.deepEqual([...said], ["3D planes that pass through each other are drawn one in front of the other, not cut where they meet"]);
});

test("compile con scale: un group en 3D, filtrado y con lo de detrás, como si estuviera escrito a ese tamaño", async () => {
  const at = (k) => composition({ width: 200 * k, height: 100 * k, durationInFrames: 1 }, () => [
    group({ matrix: mat.multiply(mat.around(mat.perspective(300 * k), 100 * k, 50 * k), mat.translation(130 * k, 50 * k), mat.around(mat.rotation(-50, 0, 1, 0), 30 * k, 20 * k)), box: [0, 0, 60 * k, 40 * k], filter: `drop-shadow(${3 * k}px ${4 * k}px ${2 * k}px red) hue-rotate(20deg)` }, [rect({ x: 0, y: 0, width: 60 * k, height: 40 * k, radius: 6 * k })]),
    group({ matrix: mat.around(mat.skewing(20), 10 * k, 5 * k), backdrop: { filter: `blur(${5 * k}px)`, x: 5 * k, y: 6 * k, width: 70 * k, height: 30 * k, radius: 8 * k }, mask: { kind: "linear", from: [5 * k, 0], to: [70 * k, 0], stops: [[0, 1], [1, 0]] } }, [rect({ x: 5 * k, y: 6 * k, width: 9 * k, height: 9 * k })]),
  ]);
  const flat = (v) => (typeof v === "object" && v ? Object.entries(v).flatMap(([k, x]) => flat(x).map(([p, y]) => [`${k}.${p}`, y])) : [["", v]]);
  for (const k of [2, 0.5]) {
    const [a, b] = [(await compile(at(1), { scale: k })).frames[0].draws, (await compile(at(k))).frames[0].draws].map(flat);
    assert.deepEqual(a.map(([p]) => p), b.map(([p]) => p));
    a.forEach(([p, v], i) => (typeof v === "number" ? close(v, b[i][1], 1e-6) : assert.equal(v, b[i][1], p)));
  }
});

test("drawCount: filtros, mezclas y lo de detrás", () => {
  const d = { kind: "shape" };
  const g = (more) => drawCount([{ kind: "group", draws: [d], ...more }]);
  const color = { kind: "color", matrix: [] };
  assert.equal(g({ filters: [color] }), 3, "una pasada y la mezcla");
  assert.equal(g({ filters: Array(6).fill(color) }), 4, "cinco colores por pasada");
  assert.equal(g({ filters: [{ kind: "shadow", sigma: 4 }, { kind: "opacity", amount: 0.5 }] }), 5);
  assert.equal(g({ blend: "multiply" }), 3, "con su copia de lo de detrás");
  assert.equal(g({ blend: "plus-lighter" }), 2);
  assert.equal(g({ isolate: true }), 2);
  assert.equal(g({ backdrop: { filters: [{ kind: "blur", sigma: 13 }] } }), 7);
});

const clipAt = (t) => [
  audio({ src: "a.mp3", from: 0, volume: 1 }),
  video({ src: "v.mp4", x: 0, y: 0, width: 100, height: 100, startFrom: 1 }),
  text({ text: `f${t.frame}`, x: 0, y: 0, size: 20 }),
];
const small = { width: 100, height: 100, fps: 30, durationInFrames: 90 };
const probe100 = async () => ({ w: 100, h: 100 });

test("compile con frames: un tramo con el fin incluido; vídeo y sonido se cortan a lo que dura", async () => {
  const l = await compile(composition(small, clipAt), { probe: probe100, frames: [[30, 44]] });
  assert.equal(l.frames.length, 15);
  assert.equal(l.scene.texts[0].text, "f30");
  const [s] = l.streams;
  assert.deepEqual([s.from, s.srcStartSec], [0, 2]);
  assert.deepEqual(l.audio.clips.map((c) => [c.fromSec, c.srcStartSec, c.durationSec]), [[0, 1, 0.5]]);
});

test("compile con varios tramos: cada uno lleva su plano y su trozo de sonido, uno detrás de otro", async () => {
  const l = await compile(composition(small, clipAt), { probe: probe100, frames: [[0, 14], [60, 89]] });
  assert.equal(l.frames.length, 45);
  assert.deepEqual(l.scene.texts.map((t) => t.text).slice(14, 16), ["f14", "f60"]);
  assert.deepEqual(l.streams.map((s) => [s.from, s.frames, s.srcStartSec]), [[0, 15, 1], [15, 30, 3]]);
  assert.deepEqual(l.audio.clips.map((c) => [c.fromSec, c.srcStartSec, c.durationSec]), [[0, 0, 0.5], [0.5, 2, 1]]);
});

test("compile con every: uno de cada n fotogramas, a 1/n de los fps, y el sonido dura lo mismo", async () => {
  const l = await compile(composition(small, clipAt), { probe: probe100, every: 4 });
  assert.equal(l.scene.fps, 7.5);
  assert.equal(l.frames.length, 23);
  assert.deepEqual(l.scene.texts.map((t) => t.text).slice(0, 3), ["f0", "f4", "f8"]);
  assert.deepEqual([l.streams[0].from, l.streams[0].frames, l.streams[0].rate], [0, 23, 1]);
  assert.equal(l.audio.clips[0].durationSec, 3);
  // Un plano que entra entre dos de los que salen empieza en el siguiente, con la fuente ya avanzada.
  const late = await compile(composition(small, () => video({ src: "v.mp4", from: 5, x: 0, y: 0, width: 100, height: 100 })), { probe: probe100, every: 4 });
  assert.equal(late.streams[0].from, 2);
  close(late.streams[0].srcStartSec, 3 / 30);
});

test("compile con every: el volumen de un sonido que está mientras se ve no cae a cero entre medias", async () => {
  const l = await compile(composition(small, ({ frame }) => ({ ...audio({ src: "a.mp3", volume: 1 + frame / 90 }), whileShown: true })), { every: 3 });
  const [c] = l.audio.clips;
  assert.ok(c.volume.every(([, v]) => v >= 1), JSON.stringify(c.volume));
  assert.equal(c.durationSec, 3);
});

test("compile con scale: amplía el lienzo y todo lo que hay en él; los bordes siguen nítidos", async () => {
  const comp = composition({ ...small, width: 101 }, () => [rect({ x: 10, y: 0, width: 20, height: 20, radius: 4, border: { width: 2 } }), text({ text: "a", x: 5, y: 5, size: 20 })]);
  const l = await compile(comp, { scale: 1.5, frames: [[0, 0]] });
  assert.deepEqual([l.scene.width, l.scene.height], [151, 150]);
  const [r, t] = l.frames[0].draws;
  assert.deepEqual([r.rect, r.radius, r.stroke, r.softness, t.scale, t.cx], [[15, 0, 30, 30], 6, 3, 1, 1.5, 7.5]);
  assert.deepEqual((({ width, height }) => [width, height])((await compile(comp, { scale: 1.5, size: { width: 150, height: 150 }, frames: [[0, 0]] })).scene), [150, 150]);
});

test("compile con alpha: el fondo conserva su transparencia; sin él sale opaco, como siempre", async () => {
  const of = async (background, alpha) => (await compile(composition({ ...small, background }, () => []), { alpha, frames: [[0, 0]] })).scene.background;
  assert.deepEqual([await of("transparent", true), await of("transparent", false), await of("#ff000080", true), await of("#123456", true)], ["#00000000", "#000000", "#ff000080", "#123456"]);
});

test("compile con signal: se para aunque la composición no espere a nada", async () => {
  const c = new AbortController();
  let n = 0;
  setTimeout(() => c.abort(new Error("ya basta")), 5);
  await assert.rejects(compile(composition({ ...small, durationInFrames: 1e9 }, () => (n++, [])), { signal: c.signal, sink: async () => {} }), /ya basta/);
  assert.ok(n < 1e7);
});

test("probeSize: el tamaño con el que se ve, con el giro y la forma de los píxeles", () => {
  const of = (track, ...more) => shownSize({ streams: [{ codec_type: "video", width: 1920, height: 1080, ...track }, ...more] });
  assert.deepEqual(of({}), { w: 1920, h: 1080 });
  for (const rotation of [90, -90, 270]) assert.deepEqual(of({ side_data_list: [{ side_data_type: "CPB" }, { rotation }] }), { w: 1080, h: 1920 });
  assert.deepEqual(of({ side_data_list: [{ rotation: -180 }] }), { w: 1920, h: 1080 });
  assert.deepEqual(of({ width: 720, height: 576, sample_aspect_ratio: "16:15" }), { w: 768, h: 576 });
  assert.deepEqual(of({ width: 640, height: 360, sample_aspect_ratio: "1:2" }), { w: 640, h: 720 });
  assert.deepEqual(of({ sample_aspect_ratio: "0:1" }), { w: 1920, h: 1080 }, "sin declarar");
  const cover = { disposition: { attached_pic: 1 } };
  assert.deepEqual(of({ ...cover, width: 600, height: 600 }, { width: 320, height: 180 }), { w: 320, h: 180 });
  assert.equal(of(cover), null, "una canción con carátula");
});

test("probeSize dice qué archivo no se puede leer", { skip: spawnSync("ffprobe", ["-version"]).error ? "sin ffmpeg" : false }, () => {
  assert.throws(() => probeSize("no-existe.mp4"), /could not read the video no-existe\.mp4: No such file/);
});

test("video: uno incrustado se mira cuando ya es un archivo, no por su URL", async () => {
  const asked = [];
  const film = (src) => video({ src, x: 0, y: 0, width: 10, height: 10 });
  const l = await compile(composition(small, () => [film("a.mp4"), film("data:video/mp4;base64,AAAA")]), { probe: async (src) => (asked.push(src), { w: 10, h: 10 }), range: [0, 1] });
  assert.deepEqual(asked, l.streams.map((s) => s.file));
  assert.match(asked[1], /\.mp4$/);
});

test("video: los que salen por primera vez en un fotograma se miran a la vez", async () => {
  let [now, most] = [0, 0];
  const asked = [];
  const probe = async (src) => {
    asked.push(src);
    most = Math.max(most, ++now);
    await new Promise((r) => setTimeout(r, 5));
    now--;
    if (src === "roto.mp4") throw new Error("roto");
    return { w: 100, h: 100 };
  };
  const one = (src, more) => video({ src, x: 0, y: 0, width: 10, height: 10, ...more });
  const scene = ({ frame }) => [
    one("a.mp4"), one("a.mp4", { x: 5 }), group({ x: 1 }, [one("b.mp4")]), sequence({ from: 0, durationInFrames: 9 }, () => one("c.mp4")),
    one("roto.mp4", { opacity: 0 }), group({ opacity: 0 }, [one("roto.mp4")]), one("luego.mp4", { from: 2 }), sequence({ from: 3, durationInFrames: 9 }, () => one("luego2.mp4")),
    frame === 1 && one("roto.mp4", { opacity: 0 }),
  ];
  const film = (frames) => compile(composition({ width: 100, height: 100, fps: 30, durationInFrames: frames }, scene), { probe });
  assert.equal((await film(1)).streams.length, 3);
  assert.deepEqual([asked, most], [["a.mp4", "b.mp4", "c.mp4"], 3], "solo los que se ven");
  assert.equal((await film(4)).streams.length, 5);
  [asked.length, most] = [0, 0];
  await compile(composition({ width: 100, height: 100, fps: 30, durationInFrames: 1 }, () => transition({ effect: "swap", progress: 0.5, x: 0, y: 0, width: 100, height: 100 }, one("d.mp4"), [one("e.mp4")])), { probe });
  assert.deepEqual([asked, most], [["d.mp4", "e.mp4"], 2], "también los de las dos escenas de una transición");
  await assert.rejects(compile(composition({ width: 100, height: 100, fps: 30, durationInFrames: 1 }, () => [one("a.mp4"), one("roto.mp4")]), { probe }), /roto/);
});

test("video: sin imagen avisa y no pinta nada, pero se sigue oyendo", async () => {
  const warned = [];
  const out = await compile(comp(() => video({ src: "a.m4a", x: 0, y: 0, width: 10, height: 10, volume: 1 })), { probe: async () => null, warn: (m) => warned.push(m) });
  assert.deepEqual([out.streams.length, out.frames[0].draws.length, out.audio.clips.length], [0, 0, 1]);
  assert.ok(warned.length > 0 && new Set(warned).size === 1);
  assert.match(warned[0], /a\.m4a has no video track/);
});

test("video: transparent y toneMapped solo llegan al motor cuando quitan algo", async () => {
  const one = async (props) => (await compile(comp(() => video({ src: "v.webm", x: 0, y: 0, width: 10, height: 10, ...props })), { probe })).streams[0];
  const plain = await one({ transparent: true, toneMapped: true });
  assert.ok(!("opaque" in plain) && !("raw" in plain));
  const bare = await one({ transparent: false, toneMapped: false });
  assert.deepEqual([bare.opaque, bare.raw], [true, true]);
  const both = await compile(comp(() => [video({ src: "v.webm", x: 0, y: 0, width: 10, height: 10 }), video({ src: "v.webm", x: 0, y: 0, width: 10, height: 10, transparent: false })]), { probe });
  assert.equal(both.streams.length, 2);
});

test("video: smooth llega al motor, con el margen de los tiempos aparte", async () => {
  const box = { src: "v.mp4", x: 0, y: 0, width: 10, height: 10 };
  const streams = async (...nodes) => (await compile(comp(() => nodes.map((n) => video({ ...box, ...n }))), { probe })).streams;
  const [plain] = await streams({ smooth: false, slack: 0.001, startFrom: 1 });
  assert.deepEqual(["smooth" in plain, "slack" in plain, plain.srcStartSec], [false, false, 1.001]);
  // Con el margen dentro, ningún fotograma de la fuente caería justo encima de uno: lo suma el motor si al final no hay que hacer ninguno.
  const [slow] = await streams({ smooth: true, slack: 0.001, startFrom: 1, playbackRate: 0.25 });
  assert.deepEqual([slow.smooth, slow.slack, slow.srcStartSec, slow.rate], [true, 0.001, 1, 0.25]);
  assert.equal((await streams({}, { smooth: true })).length, 2);
  let f = 0;
  const [ramp] = (await compile(comp(({ frame }) => video({ ...box, smooth: true, at: (f = frame) ** 2 / 900 })), { probe })).streams;
  assert.ok(f > 1 && ramp.smooth && ramp.times.length > 1);
});

// ---------- Vídeos estabilizados ----------

/** Veinte fotogramas a 25 fps; el i se mueve i milésimas de su ancho y se amplía un 10 %. */
const steady = { fps: 25, start: 0, zoom: 1.1, frames: Array.from({ length: 20 }, (_, i) => [i / 1000, 0, 0, 1.1]) };
/** Los vídeos de cada fotograma, con el trozo que los recorta. */
const steadied = async (props, opts, size = { w: 400, h: 200 }) => {
  const out = await compile(comp((ctx) => video({ src: "v.mp4", x: 0, y: 0, width: 200, height: 100, stabilize: steady, ...(typeof props === "function" ? props(ctx) : props) }), opts), { probe: async () => size });
  return { ...out, seen: out.frames.map((f) => lone(f.draws)) };
};
/** El único vídeo de unos dibujos: { clip, quad, angle } en píxeles de la composición. */
function lone(draws, clip, angle = 0) {
  assert.equal(draws.length, 1);
  const [d] = draws;
  if (d.kind === "video") return { clip, quad: d.quad, angle, uv: d.uv, draw: d };
  assert.equal(d.kind, "group");
  return lone(d.draws, d.clip ?? d.mask ?? clip, angle + (d.rotate?.[0] ?? 0));
}
const nearly = (a, b, off = 1e-6) => a.forEach((v, i) => assert.ok(Math.abs(v - b[i]) < off, `${a} != ${b}`));

test("video: stabilize mueve, gira y amplía cada fotograma dentro de la misma caja", async () => {
  const { seen, streams } = await steadied({ x: 10, y: 5, width: 100, height: 50, playbackRate: 30 / 25, stabilize: { ...steady, frames: steady.frames.map(([x], i) => [x, 0.01, i ? 90 : 0, 1.1]) } });
  assert.equal(streams.length, 1);
  assert.deepEqual([streams[0].srcStartSec, streams[0].frames], [0, 10]);
  // Sin girar: ampliado un 10 % desde el centro, y movido un 1 % del ancho hacia abajo.
  nearly(seen[0].quad, [10 - 5, 5 - 2.5 + 1, 110, 55]);
  assert.deepEqual(seen[0].uv, [0, 0, 1, 1]);
  assert.match(JSON.stringify(seen[0].clip), /10,5,100,50/);
  nearly([seen[3].angle], [Math.PI / 2]);
  // El 3 se mueve tres milésimas de 100 px.
  nearly([seen[3].quad[0] - seen[0].quad[0]], [0.3]);
});

test("video: stabilize no cambia nada donde no hay nada que corregir", async () => {
  const still = { ...steady, zoom: 1, frames: steady.frames.map(() => [0, 0, 0, 1]) };
  const [a, b] = [await steadied({ stabilize: still, radius: 8 }), await steadied({ stabilize: undefined, radius: 8 })];
  assert.deepEqual(a.frames, b.frames);
  assert.deepEqual(a.streams, b.streams);
});

test("video: stabilize con cada fit", async () => {
  const tall = { w: 100, h: 200 };
  const zoomed = { ...steady, frames: steady.frames.map(() => [0.1, 0, 0, 1.1]) };
  // cover: el vídeo mide 200 x 400 y se ve su centro.
  const cover = await steadied({ stabilize: zoomed }, {}, tall);
  nearly(cover.seen[0].quad, [-10 + 20, -150 - 20, 220, 440]);
  assert.match(JSON.stringify(cover.seen[0].clip), /0,0,200,100/);
  // contain: 50 x 100, y no se sale de ahí.
  const contain = await steadied({ stabilize: zoomed, fit: "contain" }, {}, tall);
  nearly(contain.seen[0].quad, [75 - 2.5 + 5, -5, 55, 110]);
  assert.match(JSON.stringify(contain.seen[0].clip), /75,0,50,100/);
  const placed = await steadied({ stabilize: zoomed, fit: "contain", position: [0, 0] }, {}, tall);
  assert.match(JSON.stringify(placed.seen[0].clip), /0,0,50,100/);
  const fill = await steadied({ stabilize: zoomed, fit: "fill", radius: 10 }, {}, tall);
  nearly(fill.seen[0].quad, [-10 + 20, -5, 220, 110]);
  assert.match(JSON.stringify(fill.seen[0].clip), /10/);
});

test("video: cada fotograma lleva la corrección del que se ve", async () => {
  const shown = async (props, opts) => (await steadied(props, opts)).seen.map(({ quad }) => Math.round((quad[0] + 10) * 5) + 0);
  // De 25 a 30 fps se repite uno de cada seis; el margen de React no cambia nada.
  assert.deepEqual(await shown({}), [0, 0, 1, 2, 3, 4, 5, 5, 6, 7]);
  // Al acabarse el archivo se queda el último que se ha enseñado, que no siempre es el último que tiene.
  assert.deepEqual(await shown({ playbackRate: 1.2 }, { fps: 10 }), [0, 3, 6, 9, 12, 15, 18, 18, 18, 18]);
  assert.deepEqual(await shown({ slack: 0.001 }), [0, 0, 1, 2, 3, 4, 5, 5, 6, 7]);
  assert.deepEqual(await shown({ startFrom: 0.2, playbackRate: 2, durationInFrames: 5 }, { durationInFrames: 5 }), [5, 6, 8, 10, 11]);
  assert.deepEqual(await shown(({ frame }) => ({ at: frame / 25 })), [0, 1, 2, 3, 4, 5, 6, 7, 8, 9]);
  // A cámara lenta y suave, a medias; sin que falten fotogramas, como sin smooth.
  const slow = (await steadied({ smooth: true, playbackRate: 0.3, slack: 0.001 })).seen.map(({ quad }) => (quad[0] + 10) * 5);
  nearly(slow.slice(0, 5), [0, 0.25, 0.5, 0.75, 1], 1e-3);
  assert.deepEqual(await shown({ smooth: true, slack: 0.001, playbackRate: 1.2 }), [0, 1, 2, 3, 4, 5, 6, 7, 8, 9]);
  // Dentro de una secuencia cuenta desde que empieza.
  const late = await compile(comp(() => sequence({ from: 4 }, () => video({ src: "v.mp4", width: 200, height: 100, stabilize: steady }))), { probe });
  assert.deepEqual(late.frames.slice(4).map((f) => Math.round((lone(f.draws).quad[0] + 10) * 5) + 0), [0, 0, 1, 2, 3, 4]);
});

test("video: stabilize se oye una vez, y dice si no son sus datos", async () => {
  const { audio } = await steadied({ volume: 0.5 });
  assert.equal(audio.clips.length, 1);
  await assert.rejects(steadied({ stabilize: true }), /stabilize takes the contents of the \.json that "fullgpu stabilize" writes/);
});

/** El centro de lo que se ve va de 0,3 en adelante, una centésima por fotograma. */
const crop = { fps: 25, start: 0, aspect: 0.5, frames: Array.from({ length: 20 }, (_, i) => [0.3 + i / 100, 0.5]) };

test("video: reframe elige qué trozo llena la caja en cada fotograma", async () => {
  // De 400 x 200 a 100 x 200: se ve la cuarta parte del ancho.
  const box = { width: 100, height: 200, stabilize: undefined, reframe: crop };
  const { seen, streams } = await steadied({ ...box, x: 10, radius: 6 });
  assert.equal(streams.length, 1);
  assert.deepEqual([seen[0].quad, seen[0].clip, seen[0].draw.radius], [[10, 0, 100, 200], undefined, 6]);
  nearly(seen[0].uv, [0.175, 0, 0.425, 1]);
  nearly(seen[2].uv, [0.185, 0, 0.435, 1]);
  // Manda sobre fit y position, y no se sale del vídeo.
  nearly((await steadied({ ...box, fit: "contain", position: [0, 0] })).seen[0].uv, [0.175, 0, 0.425, 1]);
  const last = { ...crop, frames: crop.frames.map(() => [0.95, 0.5]) };
  nearly((await steadied({ ...box, reframe: last })).seen[0].uv, [0.75, 0, 1, 1]);
  // A otra velocidad, desde otro sitio y con at: el que se ve.
  const x = async (props) => (await steadied((ctx) => ({ ...box, ...(typeof props === "function" ? props(ctx) : props) }))).seen.map(({ uv }) => Math.round((uv[0] - 0.175) * 1000) / 10);
  assert.deepEqual((await x({ playbackRate: 2, startFrom: 0.2 })).slice(0, 4), [5, 6, 8, 10]);
  assert.deepEqual((await x(({ frame }) => ({ at: frame / 25 }))).slice(0, 4), [0, 1, 2, 3]);
  const slow = await steadied({ ...box, smooth: true, playbackRate: 0.3 });
  nearly(slow.seen.slice(0, 3).map(({ uv }) => uv[0]), [0.175, 0.1775, 0.18]);
});

test("video: reframe junto con stabilize", async () => {
  const fix = { ...steady, frames: steady.frames.map(() => [0.01, 0, 0, 1.1]) };
  const { seen } = await steadied({ width: 100, height: 200, stabilize: fix, reframe: crop });
  assert.match(JSON.stringify(seen[0].clip), /0,0,100,200/);
  // El vídeo entero mide 400 x 200 y empieza en -70; ampliado, 440 x 220, y movido 4 px.
  nearly(seen[0].quad, [-70 - 20 + 4, -10, 440, 220]);
});

test("video: reframe dice si no son sus datos", async () => {
  for (const reframe of [true, "9:16", steady]) await assert.rejects(steadied({ stabilize: undefined, reframe }), /reframe takes the contents of the \.json that "fullgpu reframe" writes/);
});

// ---------- Fondos, bordes, sombras y encaje de imágenes (dibujos "paint") ----------

const paintOf = async (nodes, opts = {}) => (await compile(composition({ width: 400, height: 200, durationInFrames: 1 }, () => nodes), opts)).frames[0].draws;
const BOX = { x: 10, y: 20, width: 100, height: 50 };

test("rect con lo de siempre sigue siendo un dibujo shape, también con cuatro esquinas iguales", async () => {
  const old = await paintOf(rect({ ...BOX, radius: 8, color: "red", border: { width: 2, color: "blue" }, shadow: { y: 4, blur: 8, color: "black", clip: true } }));
  assert.deepEqual(old.map((d) => d.kind), ["shape", "shape", "shape"]);
  assert.deepEqual(await paintOf(rect({ ...BOX, radius: [8, 8, [8, 8], 8], color: "red", border: { width: [2, 2, 2, 2], color: "blue", style: "solid" }, shadow: [{ y: 4, blur: 8, color: "black", clip: true }] })), old);
});

test("un radio por esquina: escala con el grupo y encoge si dos no caben en un lado", async () => {
  const [d] = await paintOf(group({ scale: 2 }, rect({ ...BOX, radius: [10, 0, [30, 5], 0], color: "red" })));
  assert.deepEqual([d.kind, d.rect, d.radii, d.color], ["paint", [20, 40, 200, 100], [[20, 20], [0, 0], [60, 10], [0, 0]], [1, 0, 0, 1]]);
  const [e] = await paintOf(rect({ ...BOX, radius: [50, 50, 0, 0], color: "red" }));
  assert.deepEqual(e.radii, [[50, 50], [50, 50], [0, 0], [0, 0]]);
  const [f] = await paintOf(rect({ ...BOX, radius: [100, 0, 0, 100], color: "red" }));
  assert.deepEqual(f.radii, [[25, 25], [0, 0], [0, 0], [25, 25]]);
  await assert.rejects(paintOf(rect({ ...BOX, radius: [1, 2] })), /list of 4/);
});

test("degradados con paradas: lineal, radial y cónico, en baldosas", async () => {
  const [a] = await paintOf(rect({ ...BOX, gradient: { angle: 90, stops: ["red", [0.2, "lime"], [0.1, "blue"]] } }));
  assert.deepEqual(a.gradient, { kind: "linear", angle: Math.PI / 2, stops: [[0, 1, 0, 0, 1], [0.2, 0, 1, 0, 1], [0.2, 0, 0, 1, 1]] });
  const dots = { type: "radial", center: [5, 5], radius: 2, repeat: true, stops: ["red", "transparent"] };
  const [b] = await paintOf(group({ x: 100, scale: 2 }, rect({ ...BOX, gradient: dots, tile: { x: 1, y: 0, width: 10, height: 10, stepX: 10, stepY: 10 } })));
  assert.deepEqual([b.gradient.geo, b.gradient.repeat, b.tile, b.step], [[10, 10, 4, 4], true, [122, 40, 20, 20], [20, 20]]);
  const [c] = await paintOf(rect({ ...BOX, gradient: { type: "conic", center: [50, 25], angle: 90, stops: ["red", "blue"] } }));
  assert.deepEqual(c.gradient.geo, [50, 25, 0.25, 0]);
  await assert.rejects(paintOf(rect({ ...BOX, gradient: { stops: Array(40).fill("red") } })), /at most 32/);
  await assert.rejects(paintOf(rect({ ...BOX, color: "pinkk" })), /unknown color/);
});

test("varias sombras, de atrás adelante: las de fuera, el fondo, las interiores y el borde", async () => {
  const shadow = [{ y: 2, blur: 4, color: "red", clip: true }, { spread: 5, color: "blue", clip: true }, { inset: true, x: 3, blur: 6, spread: 1, color: "lime" }];
  const d = await paintOf(rect({ ...BOX, radius: 10, color: "white", shadow, border: { width: 2, color: "black" } }));
  assert.deepEqual(d.map((e) => e.kind + (e.stroke ? "-stroke" : "")), ["paint", "shape", "shape", "paint", "shape-stroke"]);
  assert.deepEqual([d[0].rect, d[0].radii[0], d[0].shadow.hole, d[0].shadow.holeRadii[0]], [[5, 15, 110, 60], [15, 15], [10, 20, 100, 50], [10, 10]]);
  const inner = d[3];
  assert.deepEqual([inner.shadow.inset, inner.shadow.sigma, inner.shadow.hole, inner.rect], [true, 3, [12, 22, 96, 46], [16, 23, 94, 44]]);
});

test("borde con un ancho, un color y un estilo por lado", async () => {
  const [d] = await paintOf(rect({ ...BOX, border: { width: [0, 0, 3, 0], color: "red", style: "dashed" } }));
  assert.deepEqual([d.kind, d.border.widths, d.border.colors[2], d.border.styles[2]], ["paint", [0, 0, 3, 0], [1, 0, 0, 1], "dashed"]);
  assert.deepEqual(await paintOf(rect({ ...BOX, border: { width: [0, 0, 0, 0] } })), []);
  await assert.rejects(paintOf(rect({ ...BOX, border: { width: 1, style: "wavy" } })), /unknown border style/);
});

test("image con fit y position: la baldosa sale del tamaño natural de la imagen", async () => {
  const sizeOf = () => ({ w: 400, h: 100, ratio: 4 });
  const img = async (props) => (await paintOf(image({ src: "a.png", ...BOX, ...props }), { sizeOf }))[0];
  assert.deepEqual(await img({}), { kind: "image", id: "img0", quad: [10, 20, 100, 50], radius: 0, opacity: 1 });
  assert.deepEqual((await img({ fit: "contain" })).tile, [10, 32.5, 100, 25]);
  assert.deepEqual((await img({ fit: "cover", position: ["left", "top"] })).tile, [10, 20, 200, 50]);
  assert.deepEqual((await img({ fit: "cover", position: ["75%", 0] })).tile, [-65, 20, 200, 50]);
  assert.deepEqual((await img({ fit: "none", position: [5, "100%"] })).tile, [15, -30, 400, 100]);
  assert.deepEqual((await img({ fit: "scale-down" })).tile, [10, 32.5, 100, 25]);
  assert.equal((await img({ radius: [4, 0, 0, 0] })).kind, "paint");
  await assert.rejects(img({ fit: "zoom" }), /unknown fit/);
  const [svg] = await paintOf(image({ src: "a.svg", ...BOX, fit: "cover" }), { sizeOf });
  assert.deepEqual([svg.kind, svg.clip.rect, svg.draws[0].x], ["group", [10, 20, 100, 50], -40]);
});

test("vídeo con position, fit none y un radio por esquina", async () => {
  const probe = async () => ({ w: 200, h: 200 });
  const vid = async (props) => (await paintOf(video({ src: "a.mp4", ...BOX, ...props }), { probe }))[0];
  assert.deepEqual((await vid({ position: ["50%", "0%"] })).uv, [0, 0, 1, 0.5]);
  assert.deepEqual((await vid({ position: ["50%", "50%"] })).uv, (await vid({})).uv);
  const none = await vid({ fit: "none" });
  assert.deepEqual([none.rect, none.uv], [[10, 20, 100, 50], [0.25, 0.375, 0.75, 0.625]]);
  const small = await vid({ fit: "contain", position: ["right", 0] });
  assert.deepEqual([small.rect, small.uv], [[60, 20, 50, 50], [0, 0, 1, 1]]);
  const cut = await vid({ radius: [10, 0, 0, 0] });
  assert.deepEqual([cut.kind, cut.mask.kind, cut.mask.radii[0]], ["group", "box", [10, 10]]);
});

test("texto con trazo, funciones de la fuente, espacios y recorte", async () => {
  const [t] = (await compile(comp(() => [text({ text: ["a", { text: "b", stroke: { width: 4, color: "blue" }, rise: 6, features: ["smcp"], wordSpacing: 2 }], x: 0, y: 0, size: 20, stroke: { width: 2, color: "#FF0000", under: true }, features: { tnum: 1 }, wordSpacing: 3, indent: 10, maxWidth: 90, wrap: "word", maxLines: 2, balance: true })]), { probe })).scene.texts;
  assert.deepEqual([t.stroke, t.features, t.wordSpacing, t.indent, t.wrap, t.maxLines, t.balance], [{ width: 2, color: "#ff0000", under: true }, { tnum: 1 }, 3, 10, "word", 2, true]);
  assert.deepEqual([t.spans[1].stroke, t.spans[1].rise, t.spans[1].features, t.spans[1].wordSpacing], [{ width: 4, color: "#0000ff" }, 6, { smcp: 1 }, 2]);
});

test("la sombra translúcida de un texto con trazo es una sola silueta", async () => {
  const { scene: { texts }, frames } = await compile(comp(() => [text({ text: "a", x: 0, y: 0, size: 20, stroke: { width: 2, color: "red" }, shadow: { x: 1, y: 1, color: "rgba(0,0,0,0.5)" } })]), { probe });
  assert.deepEqual([texts[0].color, texts[0].stroke.color], ["#000000", "#000000"]);
  assert.equal(frames[0].draws[0].opacity ?? frames[0].draws[0].alpha, 0.5);
});

test("un group que recorta con esquinas distintas, con máscara y filtro: se filtra, se recorta y se enmascara", async () => {
  const box = rect({ x: 0, y: 0, width: 100, height: 50, color: "#ff0000" });
  const mask = { kind: "linear", from: [0, 0], to: [100, 0], stops: [[0, 1], [1, 0]] };
  const [g] = await paintOf([group({ clip: { x: 0, y: 0, width: 100, height: 50, radius: [10, 0, 0, 0] }, mask, filter: "grayscale(1)" }, box)]);
  assert.deepEqual([g.mask.kind, g.filters, g.draws[0].mask.kind, g.draws[0].filters.length], ["linear", undefined, "box", 1]);
  const [one] = await paintOf([group({ clip: { x: 0, y: 0, width: 100, height: 50, radius: [10, 0, 0, 0] }, filter: "grayscale(1)" }, box)]);
  assert.deepEqual([one.mask.kind, one.filters.length, one.draws[0].kind], ["box", 1, "shape"]);
});

test("una deformación en perspectiva cuenta el tamaño de los fondos y de los textos con degradado", async () => {
  const stops = { type: "linear", stops: ["#f00", "#0f0", "#00f"] };
  const far = (node) => paintOf([group({ x: 200, y: 100, perspective: 500, rotateY: 40 }, node)]);
  const [a] = await far(rect({ x: -50, y: -25, width: 100, height: 50, gradient: stops }));
  const [b] = await far(rect({ x: -50, y: -25, width: 100, height: 50, color: "#fff" }));
  assert.deepEqual(a.matrix, b.matrix);
  assert.equal((await far(text({ text: "hola", x: 0, y: 0, size: 40, gradient: stops })))[0].draws[0].kind, "paint");
});

test("group({ opacity }) multiplica la de sus hijos aunque se pisen; isolate: true lo hace una capa", async () => {
  const two = [rect({ x: 0, y: 0, width: 10, height: 10, color: "#ff0000" }), rect({ x: 5, y: 0, width: 10, height: 10, color: "#00ff00" })];
  assert.deepEqual((await paintOf([group({ opacity: 0.5 }, two)])).map((d) => [d.kind, d.opacity]), [["shape", 0.5], ["shape", 0.5]]);
  const [g] = await paintOf([group({ opacity: 0.5, isolate: true }, two)]);
  assert.deepEqual([g.isolate, g.opacity, g.draws.map((d) => d.opacity)], [true, 0.5, [1, 1]]);
});

test("softEdges: una caja entre dos píxeles pinta todos los que toca, y las demás salen igual", async () => {
  const nodes = [rect({ x: 10.25, y: 20.5, width: 60, height: 40, color: "#ff0000" }), rect({ x: 10, y: 20, width: 60, height: 40, color: "#ff0000" })];
  const draws = async (more) => (await compile({ ...composition({ width: 200, height: 100, durationInFrames: 1 }, () => nodes), ...more })).frames[0].draws;
  const [plain, soft] = [await draws(), await draws({ softEdges: true })];
  assert.deepEqual(plain.map((d) => d.quad), [[10.25, 20.5, 60, 40], [10, 20, 60, 40]]);
  assert.deepEqual(soft.map((d) => d.quad), [[10, 20, 61, 41], [10, 20, 60, 40]]);
  assert.deepEqual(soft.map((d) => d.rect), plain.map((d) => d.rect), "la forma no cambia");
});

/** Hace de motor para los nodos "painted": cada captura es { layout, width, height }, sin píxeles. */
const camera = () => {
  const taken = [];
  const store = () => ({ begin() {}, add: () => 0, dispose() {} });
  return { taken, snapshot: { store, take: async (layout, { width, height, frame }) => (taken.push({ layout, frame }), { data: new Uint8Array(width * height * 4).fill(taken.length), width, height }) } };
};
const box9 = (over) => rect({ x: 1, y: 2, width: 3, height: 4, ...over });

test("painted: lo de dentro se pinta aparte, a su tamaño, y en su sitio va lo que da paint()", async () => {
  const { taken, snapshot } = camera();
  const got = [];
  const paint = async ([picture]) => (got.push(await picture), { data: new Uint8Array(20 * 14 * 4).fill(9), width: 20, height: 14 });
  const node = { type: "painted", x: 10, y: 5, width: 21, height: 15, density: 2, paint, children: [box9(), audio({ src: "a.mp3" })] };
  const { frames, images, audio: sound } = await compile(comp(() => [group({ opacity: 0.5 }, node), box9()]), { probe, snapshot, range: [3, 4], scale: 3 });
  assert.deepEqual(frames[0].draws.map((d) => [d.kind, d.quad ?? d.rect, d.opacity]), [["image", [30, 15, 63, 45], 0.5], ["shape", [3, 6, 9, 12], 1]]);
  const [{ layout, frame }] = taken;
  assert.deepEqual([frame, layout.scene.width, layout.scene.height, layout.frames[0].draws[0].rect], [3, 42, 30, [2, 4, 6, 8]], "a su densidad, no a la escala del vídeo");
  assert.deepEqual([got.length, got[0].width, got[0].height], [1, 42, 30]);
  assert.deepEqual([images[0].raw.width, images[0].raw.height], [20, 14]);
  assert.equal(sound.clips?.length ?? 1, 1, "y se oye una vez");
});

test("painted: dos escenas con la misma `pair` se pintan juntas, donde está la segunda; sin una, falta", async () => {
  const { snapshot } = camera();
  const got = [];
  const shots = ({ before, after }) => [before, after];
  const side = (side, extra) => ({ type: "painted", pair: "p", side, shots, width: 20, height: 10, paint: async (p) => (got.push((await Promise.all(p)).map((x) => x?.data[0] ?? null)), { data: new Uint8Array(4), width: 1, height: 1 }), children: box9(), ...extra });
  const film = (nodes) => compile(comp(() => nodes), { probe, snapshot, range: [0, 1] });
  const { frames } = await film([group({ opacity: 0.5 }, side("before")), box9(), side("after")]);
  assert.deepEqual(frames[0].draws.map((d) => d.kind), ["group", "shape", "image"]);
  assert.deepEqual(got, [[1, 2]]);
  await film([side("before"), side("after"), side("before"), side("after")]); // dos copias, como con desenfoque de movimiento
  assert.deepEqual(got.slice(1), [[3, 4], [5, 6]]);
  await film([side("before", { pair: undefined })]);
  assert.deepEqual(got.at(-1), [7, null]);
});

test("painted: `now` no deja empezar el fotograma siguiente hasta que se ha pintado, y un fallo al pintar es del render", async () => {
  const { snapshot } = camera();
  const film = (now, paint) => {
    const order = [];
    const node = (frame) => ({ type: "painted", now, width: 4, height: 4, children: box9(), paint: async ([p]) => (await p, await new Promise((ok) => setTimeout(ok, 5)), order.push(`paint ${frame}`), paint?.(), p) });
    return compile(comp(({ frame }) => (order.push(`frame ${frame}`), node(frame))), { probe, snapshot, range: [0, 2] }).then(() => order);
  };
  assert.deepEqual(await film(true), ["frame 0", "paint 0", "frame 1", "paint 1"]);
  assert.deepEqual((await film(false)).slice(0, 2), ["frame 0", "frame 1"]);
  await assert.rejects(film(false, () => { throw new Error("shader"); }), /shader/);
});

test("painted: sin con qué pintarlo aparte, o si solo se quiere el sonido, es como si no estuviera", async () => {
  const node = { type: "painted", x: 10, y: 5, width: 20, height: 10, paint: assert.fail, children: image({ src: "a.png", width: 4, height: 4 }) };
  for (const how of [{ snapshot: null }, { snapshot: camera().snapshot, bitmaps: null }]) {
    const { frames, images } = await compile(comp(() => node), { probe, range: [0, 1], ...how });
    assert.deepEqual([frames[0].draws[0].kind, images.map((i) => i.file)], ["image", ["a.png"]]);
  }
});

// ---------- Lo que se pega a algo que se mueve ----------

/** Un coche de 40 x 20 en un vídeo de 400 x 200 a 25 fps: va una centésima a la derecha en cada fotograma, crece y gira. */
const paths = {
  fps: 25, start: 0, width: 400, height: 200, frames: 20,
  tracks: [
    { kind: "box", name: "car", from: 0, size: [40, 20], frames: Array.from({ length: 20 }, (_, i) => [0.5 + i / 100, 0.5, 1 + i / 10, i ? Math.PI / 2 : 0]) },
    { kind: "face", from: 2, size: [10, 10], frames: [[0.1, 0.1, 1, 0]] },
  ],
};
/** Dónde sale, en cada fotograma, la caja que se pega a cada cosa: [x, y, ancho, alto, giro en grados]. */
const attached = async (props, opts, draw = ({ width, height }) => rect({ width, height, color: "#f00" })) => {
  const { frames } = await compile(comp((ctx) => tracked({ by: paths, src: "v.mp4", x: 0, y: 0, width: 200, height: 100, ...(typeof props === "function" ? props(ctx) : props) }, draw), opts), { probe: async () => ({ w: 400, h: 200 }) });
  const boxes = (draws, clip, turn) => draws.flatMap((d) => (d.kind === "group" ? boxes(d.draws, [...clip, d.clip?.rect ?? d.mask?.rect].filter(Boolean), d.rotate ?? turn) : [{ clip, box: [...d.quad.map((v) => Math.round(v * 100) / 100), Math.round(((turn?.[0] ?? 0) * 180) / Math.PI)] }]));
  return frames.map((f) => boxes(f.draws, []));
};

test("tracked: lo que lleva va con lo que se sigue, a su tamaño y con su giro", async () => {
  const seen = await attached({ playbackRate: 30 / 25 });
  // El vídeo se ve a la mitad: 20 x 10 en el centro, y luego 2 px a la derecha, un 10 % más grande y girado.
  assert.deepEqual(seen[0].map((s) => s.box), [[90, 45, 20, 10, 0]]);
  assert.deepEqual(seen[1].map((s) => s.box), [[91, 44.5, 22, 11, 90]]);
  assert.deepEqual(seen[2].map((s) => s.box), [[92, 44, 24, 12, 90], [17.5, 7.5, 5, 5, 0]]);
  assert.deepEqual(seen[0][0].clip, [[0, 0, 200, 100]]);
  assert.equal(seen[3].length, 1);
});

test("tracked: only, resize y turn", async () => {
  const rate = { playbackRate: 30 / 25 };
  const at2 = async (props) => (await attached({ ...rate, ...props }))[2].map((s) => s.box);
  assert.deepEqual(await at2({ only: "car", resize: false }), [[94, 45, 20, 10, 90]]);
  assert.deepEqual(await at2({ only: ["face"] }), [[17.5, 7.5, 5, 5, 0]]);
  assert.deepEqual(await at2({ only: 1 }), [[17.5, 7.5, 5, 5, 0]]);
  assert.deepEqual(await at2({ only: 0, turn: false }), [[92, 44, 24, 12, 0]]);
  // Los mismos nodos para todo lo que se sigue, o una función que recibe qué es.
  const told = [];
  await attached(rate, { durationInFrames: 3 }, (t) => (told.push([t.index, t.kind, t.name, t.width, t.height]), null));
  assert.deepEqual(told.slice(-2), [[0, "box", "car", 40, 20], [1, "face", undefined, 10, 10]]);
  assert.equal((await attached(rate, {}, [rect({ width: 1, height: 1, color: "#fff" })]))[2].length, 2);
});

test("tracked: en el fotograma que se ve, con el fit, el trozo y la velocidad del vídeo", async () => {
  const x = async (props, opts) => (await attached((ctx) => ({ only: "car", turn: false, resize: false, ...(typeof props === "function" ? props(ctx) : props) }), opts)).map(([s]) => s && s.box[0] - 90);
  assert.deepEqual(await x({}), [0, 0, 2, 4, 6, 8, 10, 10, 12, 14]);
  assert.deepEqual((await x({ startFrom: 0.2, playbackRate: 2, slack: 0.001 })).slice(0, 4), [10, 12, 16, 20]);
  assert.deepEqual((await x(({ frame }) => ({ at: frame / 25 }))).slice(0, 4), [0, 2, 4, 6]);
  assert.deepEqual(await x({ from: 2, durationInFrames: 2 }), [undefined, undefined, 0, 0, ...Array(6).fill(undefined)]);
  assert.deepEqual((await x({ smooth: true, playbackRate: 0.3 })).slice(0, 3), [0, 0.5, 1]);
  // contain en una caja cuadrada: el vídeo ocupa 100 x 50, a 25 px de arriba.
  const [square] = await attached({ fit: "contain", width: 100, height: 100, x: 10 });
  assert.deepEqual(square[0].box, [10 + 45, 47.5, 10, 5, 0]);
  assert.deepEqual(square[0].clip, [[10, 25, 100, 50]]);
});

test("tracked: con el reframe y el stabilize de su vídeo", async () => {
  const [cropped] = await attached({ width: 100, height: 200, reframe: crop });
  // El vídeo entero mide 400 x 200 y empieza en -70.
  assert.deepEqual(cropped[0].box, [-70 + 180, 90, 40, 20, 0]);
  const fix = { ...steady, frames: steady.frames.map(() => [0.1, 0, 0, 1.5]) };
  const [still] = await attached({ stabilize: fix });
  assert.deepEqual(still[0].box, [100 + 20 - 15, 42.5, 30, 15, 0]);
  assert.deepEqual(still[0].clip[0], [0, 0, 200, 100]);
});

test("tracked: su opacidad, y si no son sus datos", async () => {
  const { frames } = await compile(comp(() => tracked({ by: paths, width: 200, height: 100, opacity: 0.5 }, () => rect({ width: 1, height: 1, color: "#fff" }))), {});
  assert.match(JSON.stringify(frames[0].draws), /"opacity":0\.5/);
  await assert.rejects(attached({ by: crop }), /by takes the contents of the \.json that "fullgpu track" writes/);
});
