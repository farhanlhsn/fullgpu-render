// HTML que pasa por un lienzo: <HtmlInCanvas>, y las transiciones con un shader del proyecto, con `effects` o blurSlide(). El motor es de
// mentira (`camera`), que pinta los rectángulos de cada captura; pintar en un lienzo necesita @napi-rs/canvas, que se busca aquí o en el
// proyecto de FULLGPU_TEST_PROJECT.
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { bitmapStore } from "../bitmap.mjs";
import { compile } from "../compose.mjs";
import { blurSlideFrame, blurSlideShader } from "./blur-slide.mjs";
import { drawElement } from "./element-image.mjs";
import { resetEnv } from "./env.mjs";
import { glMissing, hasGl } from "./gl.mjs";
import { createCanvas, elementImage, openCanvas, pixelsOfImage } from "./image.mjs";
import { findPackage, setProjectDir } from "./optional.mjs";
import { reactComposition } from "./project.mjs";
import { AbsoluteFill, createEffect, HtmlInCanvas, useCurrentFrame } from "./remotion.mjs";
import { createElement as h } from "./runtime.mjs";
import { blurSlide, dissolve, linearTiming, makeHtmlInCanvasPresentation, TransitionSeries as T } from "./transitions.mjs";

setProjectDir(process.env.FULLGPU_TEST_PROJECT ?? process.cwd());
after(resetEnv);
const canvas = { skip: findPackage("@napi-rs/canvas") ? false : "falta @napi-rs/canvas" };
const none = { skip: findPackage("@napi-rs/canvas") || (hasGl() && !glMissing()) ? "con @napi-rs/canvas sí se pinta" : false };
const webgl = { skip: canvas.skip || (hasGl() ? glMissing() ?? false : "falta @kmamal/gl") };
const size = { width: 40, height: 20, fps: 30, durationInFrames: 40 };
const near = (got, want, by = 2) => assert.ok(got.length === want.length && got.every((v, i) => Math.abs(v - want[i]) <= by), `${got} no es ${want}`);

/** Pinta los rectángulos de cada captura, sin transparencias a medias. */
function camera() {
  const taken = [];
  const flat = (draws) => draws.flatMap((d) => [d, ...flat(d.draws ?? [])]);
  const take = async (layout, { width, height, frame }) => {
    taken.push({ frame, width, height, kinds: layout.frames[0].draws.map((d) => d.kind) });
    const data = new Uint8Array(width * height * 4);
    for (const { rect, color } of flat(layout.frames[0].draws).filter((d) => d.color))
      for (let y = Math.max(0, rect[1]); y < Math.min(height, rect[1] + rect[3]); y++) for (let x = Math.max(0, rect[0]); x < Math.min(width, rect[0] + rect[2]); x++) data.set(color.map((v) => Math.round(v * 255)), (y * width + x) * 4);
    return { data, width, height };
  };
  return { taken, snapshot: { store: () => bitmapStore({ discard: true }), take } };
}

/** Los mapas de bits de los fotogramas `range` de una escena de React, lo que se ha capturado y los avisos. */
async function film(component, { range = [0, 1], ...options } = {}) {
  const { taken, snapshot } = camera();
  const told = new Set();
  const measure = async (specs) => specs.map((s) => ({ width: s.text.length * s.fontSize * 0.5, lines: 1, normalLineHeight: s.fontSize * 1.25 }));
  const comp = reactComposition({ id: "A", ...size, component, defaultProps: {} }, { measure, warn: (m) => told.add(m) });
  const bitmaps = bitmapStore({ dir: mkdtempSync(join(tmpdir(), "fullgpu-test-")) });
  try {
    const { frames, images, scene } = await compile(comp, { range, bitmaps, snapshot, measure, ...options });
    const flat = (draws) => draws.flatMap((d) => [d, ...flat(d.draws ?? [])]);
    const pictures = frames.map(({ draws }) =>
      flat(draws).filter((d) => d.kind === "image").map((d) => {
        const { file, raw } = images.find((i) => i.id === d.id);
        const data = readFileSync(file);
        const row = raw.stride ?? raw.width * 4;
        return { ...raw, quad: d.quad, at: (x, y) => [...data.subarray(y * row + x * 4, y * row + x * 4 + 4)] };
      }),
    );
    await comp.close();
    return { frames: pictures, kinds: frames.map(({ draws }) => flat(draws).map((d) => d.kind)), texts: scene.texts, taken, told: [...told] };
  } finally {
    bitmaps.dispose();
  }
}
const Box = ({ color, ...style }) => h("div", { style: { position: "absolute", left: 0, top: 0, width: 10, height: 10, backgroundColor: color, ...style } });
/** Efecto 2D que cambia el rojo por el azul. */
const swap = createEffect({
  type: "test/swap", label: "swap()", backend: "2d", schema: {}, calculateKey: () => "", validateParams() {}, setup: () => ({}), cleanup() {},
  apply({ source, target, width, height }) {
    const ctx = target.getContext("2d");
    ctx.clearRect(0, 0, width, height);
    ctx.drawImage(source, 0, 0);
    const px = ctx.getImageData(0, 0, width, height);
    for (let i = 0; i < px.data.length; i += 4) [px.data[i], px.data[i + 2]] = [px.data[i + 2], px.data[i]];
    ctx.putImageData(px, 0, 0);
  },
});

test("<HtmlInCanvas> pasa por sus effects los píxeles de lo de dentro, y sin nada que los lea va directo al motor", canvas, async () => {
  const off = { ...swap(), params: { disabled: true } };
  const { frames, taken, kinds, told } = await film(() => [
    h(HtmlInCanvas, { key: 1, width: 20, height: 10, effects: [swap(), off], style: { position: "absolute", left: 5, top: 3 } }, h(Box, { color: "red" })),
    h(HtmlInCanvas, { key: 2, width: 20, height: 10, effects: [off] }, h(Box, { color: "red" })),
  ]);
  const [picture] = frames[0];
  assert.deepEqual([picture.quad, picture.width, picture.height, told], [[5, 3, 20, 10], 20, 10, []]);
  assert.deepEqual([picture.at(4, 4), picture.at(15, 4)[3]], [[0, 0, 255, 255], 0]);
  assert.deepEqual([taken.length, kinds[0].filter((k) => k === "shape").length], [1, 1], "el segundo no se captura");
});

test("onPaint recibe el lienzo, el elemento y su imagen; onInit va antes, una vez, y su limpieza al final", canvas, async () => {
  const log = [];
  const onInit = ({ canvas: c }) => (log.push(`init ${c.width}x${c.height}`), () => log.push("cleanup"));
  const Scene = () => {
    const frame = useCurrentFrame();
    const onPaint = async ({ canvas: c, element, elementImage, pixelDensity }) => {
      await null;
      log.push([frame, element.offsetWidth, element.offsetHeight, pixelDensity, c instanceof OffscreenCanvas, c.getElementImageDefaultSize(element).width].join());
      const ctx = c.getContext("2d");
      ctx.drawElementImage(element, frame * 20, 0); // sin borrar: queda lo de antes
      ctx.drawElementImage(elementImage, 0, 10, 10, 10);
    };
    return h(HtmlInCanvas, { width: 20, height: 10, pixelDensity: 2, onPaint, onInit: (p) => onInit(p) }, h(Box, { color: frame ? "blue" : "red", height: 5 }));
  };
  const { frames, taken, told } = await film(Scene, { range: [0, 2], scale: 3 });
  assert.deepEqual(told, []);
  assert.deepEqual(log, ["init 40x20", "0,20,10,2,true,40", "1,20,10,2,true,40", "cleanup"]);
  assert.deepEqual([taken[0].width, taken[0].height, frames[0][0].width, frames[0][0].quad], [40, 20, 40, [0, 0, 60, 30]], "a su densidad, no a la escala del vídeo");
  assert.deepEqual([frames[1][0].at(2, 2), frames[1][0].at(22, 2)], [[255, 0, 0, 255], [0, 0, 255, 255]]);
  near(frames[1][0].at(2, 12), [0, 0, 255, 255]);
});

test("growBounds da sitio a los efectos alrededor, sin mover nada", canvas, async () => {
  const { frames } = await film(() => h(HtmlInCanvas, { width: 20, height: 10, growBounds: 4, effects: [swap()], style: { position: "absolute", left: 10, top: 5 } }, h(Box, { color: "red" })));
  const [picture] = frames[0];
  assert.deepEqual([picture.quad, picture.at(3, 5)[3], picture.at(4, 4)], [[6, 1, 28, 18], 0, [0, 0, 255, 255]]);
});

test("un error en onPaint es del render", canvas, async () => {
  await assert.rejects(film(() => h(HtmlInCanvas, { width: 20, height: 10, onPaint: () => { throw new Error("mi shader"); } }, h(Box, { color: "red" }))), /mi shader/);
});

test("sin con qué pintar en un lienzo, <HtmlInCanvas> y las transiciones lo dicen y salen sin él", none, async () => {
  const Scene = () => h(AbsoluteFill, null, h(HtmlInCanvas, { width: 20, height: 10, effects: [swap()] }, h("p", null, "uno")), h(HtmlInCanvas, { width: 20, height: 10, onPaint: assert.fail }, h("p", null, "dos")));
  const { texts, taken, told } = await film(Scene);
  assert.deepEqual([texts.map((t) => t.text), taken.length], [["uno", "dos"], 0]);
  assert.deepEqual(told, ['<HtmlInCanvas> needs the npm package "@napi-rs/canvas": npm install @napi-rs/canvas (until then, its content is drawn as normal HTML)']);
  assert.deepEqual([HtmlInCanvas.isSupported()], [false]);
  const trans = await film(series(() => makeHtmlInCanvasPresentation(assert.fail)({})), { range: [15, 16] });
  assert.match(trans.told.join("\n"), /^a custom HTML-in-canvas transition needs the npm package "@napi-rs\/canvas".*the scenes cross-fade/);
  assert.deepEqual(trans.taken, []);
});

/** Rojo 20 fotogramas, y verde 30, con 10 de transición: de 10 a 19. */
const series = (presentation, Extra = () => null) => () =>
  h(T, null,
    h(T.Sequence, { key: "a", durationInFrames: 20 }, h(Box, { color: "red", width: 40, height: 20 }), h(Extra)),
    h(T.Transition, { key: "t", presentation: presentation(), timing: linearTiming({ durationInFrames: 10 }) }),
    h(T.Sequence, { key: "b", durationInFrames: 30 }, h(Box, { color: "lime", width: 40, height: 20 })));

test("makeHtmlInCanvasPresentation() pinta las dos escenas con el shader del proyecto, y también cada una sola", canvas, async () => {
  const log = [];
  const shader = (c) => {
    log.push("setup");
    const ctx = c.getContext("2d");
    return {
      clear: () => ctx.clearRect(0, 0, c.width, c.height),
      cleanup: () => log.push("cleanup"),
      draw({ prevImage, nextImage, width, height, time, passedProps, presentationDurationInFrames, pixelRatio }) {
        log.push([!!prevImage, !!nextImage, width, height, +time.toFixed(2), passedProps.k, presentationDurationInFrames, pixelRatio].join());
        // Como en Remotion 4.0.552: `prevImage` es la escena que entra.
        if (nextImage) ctx.drawImage(nextImage, 0, 0);
        if (prevImage) ctx.drawImage(prevImage, 0, 0, 20, 20);
      },
    };
  };
  const { frames, told, kinds } = await film(series(() => makeHtmlInCanvasPresentation(shader)({ k: 7 })), { range: [9, 21] });
  assert.deepEqual(told, []);
  assert.deepEqual([frames[0][0].at(30, 5), frames[6][0].at(30, 5), frames[6][0].at(5, 5), frames[11][0].at(5, 5), frames[11][0].at(30, 5)[3]], [[255, 0, 0, 255], [255, 0, 0, 255], [0, 255, 0, 255], [0, 255, 0, 255], 0]);
  assert.deepEqual([log.filter((l) => l === "setup").length, log.at(-1)], [1, "cleanup"], "el mismo lienzo toda la transición");
  const drawn = log.filter((l) => !/setup|cleanup/.test(l));
  assert.deepEqual([drawn[0], drawn[6], drawn[11]], ["false,true,40,20,0,7,10,1", "true,true,40,20,0.5,7,10,1", "true,false,40,20,0,7,10,1"]);
  assert.deepEqual([...new Set(kinds.flat())].sort(), ["group", "image"], "nada más se pinta por su cuenta");
});

test("un shader del proyecto en WebGL lee las dos escenas como texturas", webgl, async () => {
  const shader = (c) => {
    const gl = c.getContext("webgl2", { premultipliedAlpha: true });
    const p = gl.createProgram();
    for (const [type, code] of [[gl.VERTEX_SHADER, "in vec2 p; out vec2 uv; void main() { uv = p * .5 + .5; gl_Position = vec4(p, 0., 1.); }"], [gl.FRAGMENT_SHADER, "in vec2 uv; out vec4 c; uniform sampler2D a, b; uniform float t; void main() { c = uv.x < t ? texture(a, uv) : texture(b, uv); }"]]) {
      const s = gl.createShader(type);
      gl.shaderSource(s, `#version 300 es\nprecision highp float; ${code}`);
      gl.compileShader(s);
      gl.attachShader(p, s);
    }
    gl.linkProgram(p);
    gl.useProgram(p);
    gl.bindBuffer(gl.ARRAY_BUFFER, gl.createBuffer());
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]), gl.STATIC_DRAW);
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
    ["a", "b"].forEach((name, i) => {
      gl.uniform1i(gl.getUniformLocation(p, name), i);
      gl.activeTexture(gl.TEXTURE0 + i);
      gl.bindTexture(gl.TEXTURE_2D, gl.createTexture());
      for (const [k, v] of [[gl.TEXTURE_MIN_FILTER, gl.NEAREST], [gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE], [gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE]]) gl.texParameteri(gl.TEXTURE_2D, k, v);
    });
    return {
      clear: () => gl.clear(gl.COLOR_BUFFER_BIT),
      cleanup() {},
      draw({ prevImage, nextImage, width, height, time }) {
        gl.viewport(0, 0, width, height);
        [prevImage, nextImage].forEach((image, i) => {
          gl.activeTexture(gl.TEXTURE0 + i);
          if (image && i) (gl.texStorage2D ? gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, width, height, 0, gl.RGBA, gl.UNSIGNED_BYTE, null) : null, gl.texElementSubImage2D(gl.TEXTURE_2D, 0, 0, 0, image));
          else if (image) gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, image);
        });
        gl.uniform1f(gl.getUniformLocation(p, "t"), time);
        gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
      },
    };
  };
  const { frames, told } = await film(series(() => makeHtmlInCanvasPresentation(shader)({})), { range: [15, 17] });
  assert.deepEqual(told, []);
  assert.deepEqual([frames[0][0].at(10, 5), frames[0][0].at(30, 5), frames[1][0].at(22, 5)], [[0, 255, 0, 255], [255, 0, 0, 255], [0, 255, 0, 255]]);
});

test("un shader del proyecto que no consigue su contexto avisa, y las escenas se funden", { skip: canvas.skip || (hasGl() ? "hay WebGL" : false) }, async () => {
  const shader = (c) => {
    if (!c.getContext("webgl2")) throw new Error("no webgl");
  };
  const { frames, told } = await film(series(() => makeHtmlInCanvasPresentation(shader)({})), { range: [15, 16] });
  near(frames[0][0].at(5, 5), [128, 128, 0, 255], 3);
  assert.match(told.join("\n"), /@kmamal\/gl[^]*the scenes cross-fade instead/);
});

test("los effects de una transición pasan por lo que compone el motor, y siguen con cada escena sola", canvas, async () => {
  const { frames, taken, told } = await film(series(() => dissolve({ effects: [swap()] })), { range: [9, 21] });
  assert.deepEqual(told, []);
  assert.deepEqual([taken[0].kinds, taken[6].kinds, taken[11].kinds].map((k) => k.includes("transition")), [false, true, false]);
  assert.deepEqual([frames[0][0].at(5, 5), frames[11][0].at(5, 5)], [[0, 0, 255, 255], [0, 255, 0, 255]]);
});

test("blurSlide() barre las dos escenas sin necesitar ningún paquete", async () => {
  const { frames, taken, told, kinds } = await film(series(() => blurSlide()), { range: [9, 21] });
  assert.deepEqual([told, taken.length], [[], 20]);
  assert.ok(!kinds[0].includes("image") && !kinds[11].includes("image"), "fuera de la transición no se captura nada");
  assert.equal(frames[6].length, 1);
});

test("blurSlideFrame(): al empezar es la escena que sale y al acabar la que entra, y en medio las dos barridas hacia el lado que se nombra", () => {
  const [width, height] = [64, 4];
  const picture = (at) => ({ width, height, data: Uint8Array.from({ length: width * height * 4 }, (_, i) => (i % 4 === 3 ? 255 : at((i >> 2) % width, i % 4))) });
  const line = picture((x, c) => (x === 32 && c === 0 ? 255 : 0)); // una raya roja en medio
  const blue = picture((_x, c) => (c === 2 ? 255 : 0));
  assert.deepEqual([...blurSlideFrame(line, blue, { progress: 0, direction: "from-left" }).data], [...line.data]);
  assert.deepEqual([...blurSlideFrame(line, blue, { progress: 1, direction: "from-left" }).data], [...blue.data]);
  const center = (direction) => {
    const { data } = blurSlideFrame(line, line, { progress: 0.25, direction });
    let [sum, all] = [0, 0];
    for (let x = 0; x < width; x++) (sum += x * data[x * 4], all += data[x * 4]);
    return sum / all;
  };
  assert.ok(center("from-left") < 32 && center("from-right") > 32, `${center("from-left")} ${center("from-right")}`);
  const alone = blurSlideFrame(null, blue, { progress: 0.9, direction: "from-top" });
  assert.deepEqual([alone.width, alone.height], [width, height]);
});

/** Una imagen con algo distinto en cada píxel, también en su alfa. */
const noisy = (width, height, seed) => ({ width, height, data: Uint8Array.from({ length: width * height * 4 }, (_, i) => (i % 4 === 3 && i % 28 > 12 ? 255 : (Math.sin(i * 12.9898 + seed) * 43758.5453) & 255)) });

test("blurSlideShader() pinta lo mismo en la GPU", webgl, async () => {
  await openCanvas("pruebas");
  const [before, after] = [noisy(150, 90, 1), noisy(150, 90, 2)];
  const canvas = createCanvas(150, 90);
  const shader = blurSlideShader(canvas);
  for (const direction of ["from-left", "from-right", "from-top", "from-bottom"]) {
    for (const progress of [0, 0.1, 0.45, 0.5, 0.7, 1]) {
      const want = blurSlideFrame(before, after, { progress, direction }).data;
      shader.draw(elementImage(before), elementImage(after), { progress, direction });
      const got = pixelsOfImage(canvas).data;
      const most = want.reduce((m, v, i) => Math.max(m, Math.abs(v - got[i])), 0);
      assert.ok(most <= 3, `${direction} ${progress}: ${most}`);
    }
  }
  shader.draw(null, elementImage(after), { progress: 0.5, direction: "from-top" });
  near([...pixelsOfImage(canvas).data.subarray(0, 4)], [...blurSlideFrame(null, after, { progress: 0.5, direction: "from-top" }).data.subarray(0, 4)]);
});

test("en otros hilos sale lo mismo, también varios a la vez, y un error vuelve", async () => {
  const { blurSlideApart } = await import("./blur-slide-threads.mjs");
  const how = (n) => ({ progress: n / 10, direction: "from-right" });
  const all = await Promise.all([1, 2, 3, 4, 5, 6].map((n) => blurSlideApart(noisy(60, 30, n), n % 2 ? noisy(60, 30, -n) : null, how(n))));
  all.forEach((got, i) => assert.deepEqual(Buffer.from(got.data).compare(Buffer.from(blurSlideFrame(noisy(60, 30, i + 1), i % 2 ? null : noisy(60, 30, -i - 1), how(i + 1)).data)), 0));
  await assert.rejects(blurSlideApart(noisy(4, 4, 1), null, { progress: 0.5, direction: "up" }), /"up" is not a direction of blurSlide\(\): use from-left/);
});

test("drawElementImage() admite 2, 4, 6 u 8 números, como drawImage(), y unas opciones detrás", () => {
  const got = [];
  const ctx = { drawImage: (...args) => got.push(args) };
  const image = { width: 4, height: 2 };
  drawElement(ctx, { elementImage: image }, [1, 2]);
  drawElement(ctx, image, [1, 2, 3, 4, {}]);
  drawElement(ctx, image, [0, 0, 3, 4, 5, 6]);
  drawElement(ctx, image, [0, 0, 3, 4, 5, 6, 7, 8]);
  assert.deepEqual(got.map(([, ...n]) => n), [[1, 2], [1, 2, 3, 4], [0, 0, 3, 4, 5, 6, 3, 4], [0, 0, 3, 4, 5, 6, 7, 8]]);
  assert.throws(() => drawElement(ctx, image, [1]), /needs the image and 2, 4, 6 or 8 numbers/);
});

test("la captura abre un motor en modo servidor por carpeta, que se vuelve a abrir si se cae y no deja abierto el proceso", { skip: process.platform === "win32" && "necesita ejecutar un script" }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "fullgpu-engine-"));
  const exe = join(dir, "engine.cjs");
  // Contesta con el ancho del layout en cada byte; con 13 de ancho, se muere.
  writeFileSync(exe, `#!${process.execPath}
    require("fs").appendFileSync(${JSON.stringify(join(dir, "log"))}, process.argv[2] + "\\n");
    require("readline").createInterface({ input: process.stdin }).on("line", (l) => {
      const { id, layout } = JSON.parse(l);
      if (!layout) return;
      const { width, height } = layout.scene;
      if (width === 14) { console.error("se cae"); process.exit(3); }
      const data = Buffer.alloc(width * height * 4, width);
      process.stdout.write(JSON.stringify({ id, bytes: data.length, width, height }) + "\\n");
      process.stdout.write(data);
    });`);
  chmodSync(exe, 0o755);
  const before = process.env.FULLGPU_BIN;
  process.env.FULLGPU_BIN = exe;
  const { store, take } = await import("./snapshot.mjs");
  const shot = async (width, height) => take({ scene: { width: width + (width % 2), height: height + (height % 2), fps: 30, background: "#000", texts: [] }, streams: [], images: [], audio: null, frames: [{ draws: [] }] }, { frame: 0, width, height, mediaRoot: dir, bitmaps: store() });
  try {
    const [a, b] = await Promise.all([shot(8, 4), shot(5, 3)]);
    assert.deepEqual([a.data.length, a.data[0], b.data.length, b.data[0]], [8 * 4 * 4, 8, 5 * 3 * 4, 6], "los tamaños impares se recortan");
    await assert.rejects(shot(13, 4), /the engine stopped \(code 3\): se cae/);
    assert.equal((await shot(8, 4)).data[0], 8);
    assert.deepEqual(readFileSync(join(dir, "log"), "utf8").trim().split("\n"), ["--version", "--serve", "--serve"], "la versión se pregunta una vez");
  } finally {
    process.env.FULLGPU_BIN = before ?? "";
    if (before == null) delete process.env.FULLGPU_BIN;
    rmSync(dir, { recursive: true, force: true });
  }
});
