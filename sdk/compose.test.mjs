// Tests del SDK de composición: nodos (rect, text, image, video, group, sequence) -> formato del motor.
import { test } from "node:test";
import assert from "node:assert/strict";
import { composition, rect, text, image, video, audio, group, sequence, compile, drawCount } from "./compose.mjs";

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
  // Decodifica a la resolución que se ve: 100 px de ancho visibles = toda la fuente a 100 px de ancho.
  assert.deepEqual([s.w, s.h], [100, 200]);
  assert.equal(out.frames[2].draws.length, 0, "antes de su inicio no se dibuja");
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

test("audio de dos archivos distintos todavía no está soportado", async () => {
  await assert.rejects(compile(comp(() => [audio({ src: "a.mp3" }), audio({ src: "b.mp3" })]), { probe }), /un solo archivo/);
});

test("ignora hijos falsy como React ('', 0, false, null, undefined)", async () => {
  const d = await draws(() => ["", 0, false, null, undefined, rect({ x: 0, y: 0, width: 1, height: 1 })]);
  assert.equal(d.length, 1);
});

test("text con altura de línea y alineación de líneas partidas pasa al motor", async () => {
  const out = await compile(comp(() => text({ text: "a b c", x: 10, y: 10, size: 20, lineHeight: 30, textAlign: "left", maxWidth: 40 })), { probe });
  assert.deepEqual(out.scene.texts[0], { id: "t0", text: "a b c", fontSize: 20, color: "#ffffff", weight: 600, maxWidth: 40, lineHeight: 30, textAlign: "left" });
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
