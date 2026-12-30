// El reproductor en un navegador de verdad. Necesita FULLGPU_CHROME (ver tools/chrome.mjs); sin él, estos tests se saltan.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { bundle } from "../../sdk/bundle.mjs";
import { frameAt } from "../../sdk/react/source.mjs";
import { CHROME, FIREFOX, launchChrome, serveFolders } from "../../tools/chrome.mjs";
import { blocks } from "../../tools/font.mjs";

const VIDEO = `
const box = (x, color) => ({ type: "rect", x, y: 0, width: 20, height: 40, color });
export default { width: 80, height: 40, fps: 30, durationInFrames: 60, background: "#000000", render: ({ frame }) => [
  box(0, "#ff0000"), box(20, frame < 30 ? "#00ff00" : "#0000ff"),
  { type: "group", opacity: 0.5, children: [box(40, "#ffffff")] },
  { type: "svg", svg: '<svg viewBox="0 0 1 1"><rect width="1" height="1" fill="#ffff00"/></svg>', x: 60, y: 0, width: 20, height: 20 },
  { type: "text", text: "\\u2588\\u2588", x: 70, y: 30, size: 30, color: "#00ffff", font: "monospace" },
] };`;

// De 20 en 20 px: un degradado con cortes y las esquinas redondas, un filtro, una mezcla, un giro y tres mapas de bits.
const DRAWING = `
const box = (x, color, more) => ({ type: "rect", x, y: 0, width: 20, height: 40, color, ...more });
const dot = (color, more) => ({ type: "bitmap", data: Uint8Array.from([...color, ...color]), y: 0, width: 20, height: 40, pixelWidth: 1, pixelHeight: 2, ...more });
export default { width: 160, height: 40, fps: 30, durationInFrames: 60, background: "#000000", render: ({ frame }) => [
  { type: "rect", x: 0, y: 0, width: 20, height: 40, radius: [20, 0, 0, 0], gradient: { type: "linear", angle: 180, stops: [[0, "#ff0000"], [0.75, "#ff0000"], [0.75, "#0000ff"], [1, "#0000ff"]] } },
  { type: "group", filter: "grayscale(1)", children: [box(20, "#ff0000")] },
  box(40, "#ff0000"), { type: "group", blend: "multiply", children: [box(40, "#808080")] },
  { type: "group", x: 70, y: 20, rotate: 180, children: [{ type: "rect", x: -10, y: -20, width: 20, height: 20, color: "#00ff00" }] },
  dot([255, 255, 0, 128], { x: 80 }), dot([64, 0, 0, 128], { x: 100, premultiplied: true }),
  dot([frame * 4, 255, 255, 255], { x: 120, key: "k" + Math.floor(frame / 10) }),
  { type: "group", x: 150, rotateY: 60, children: [box(-10, "#ffffff")] },
] };`;

// Tres vídeos de 25 fps, cada uno en su fila de 12 px, que en 8 columnas dicen en binario qué fotograma son: a 1,3 veces su velocidad, cada
// vez más deprisa y hacia atrás.
const SPEEDS = { fixed: (f) => 0.28 + (f / 30) * 1.3, faster: (f) => (f / 30) ** 2, back: (f) => 3 - f / 30 };
const MOVING = `
const row = (y, more) => ({ type: "video", src: "count.mp4", x: 0, y, width: 64, height: 12, fit: "fill", ...more });
export default { width: 64, height: 40, fps: 30, durationInFrames: 60, background: "#000000", render: ({ frame }) => [
  row(0, { startFrom: 0.28, playbackRate: 1.3 }), row(12, { at: (${SPEEDS.faster})(frame) }), row(24, { at: (${SPEEDS.back})(frame) }),
] };`;

/** Página con un paquete de `video` y `body` dentro; `run` recibe la página abierta. `points`: los que mira pixels(). */
async function inBrowser({ body, args, make = () => {}, video = VIDEO, width = 80, points = [[10, 20], [30, 20], [50, 20], [70, 10], [70, 30]] }, run) {
  const dir = mkdtempSync(join(tmpdir(), "fullgpu-player-"));
  writeFileSync(join(dir, "video.mjs"), video);
  make(dir);
  await bundle({ entry: join(dir, "video.mjs"), ids: [], out: join(dir, "web"), mediaRoot: dir, minify: false });
  writeFileSync(join(dir, "web/test.html"), `<!doctype html><meta charset="utf-8"><body style="margin:0">${body}<script type="module" src="player.js"></script>
<script type="module">
  window.e = document.querySelector("fullgpu-player");
  window.seen = [];
  for (const t of ["frameupdate", "play", "pause", "ended", "seeked", "error"]) e.addEventListener(t, ({ detail }) => seen.push([t, detail.frame ?? detail.error?.message ?? null]));
  window.until = async (test, ms = 15000) => { const t = performance.now(); while (!test()) { if (performance.now() - t > ms) throw new Error("timeout waiting for " + test); await new Promise((r) => setTimeout(r, 20)); } };
  window.pixels = async (frame) => {
    seen.length = 0;
    e.seekTo(frame);
    await until(() => seen.some(([t, f]) => t === "frameupdate" && f === frame));
    // El contenido de un canvas de WebGPU solo se puede leer en la tarea que lo ha pintado: se pinta otra vez.
    await e.player.show(frame);
    const c = document.createElement("canvas");
    Object.assign(c, { width: ${width}, height: 40 });
    const x = c.getContext("2d");
    x.drawImage(e.player.canvas, 0, 0, ${width}, 40);
    return ${JSON.stringify(points)}.map(([a, b]) => [...x.getImageData(a, b, 1, 1).data].slice(0, 3));
  };
</script>`);
  const server = await serveFolders({ "/": join(dir, "web") });
  const chrome = await launchChrome(args && { args });
  try {
    await run(await chrome.open(`${server.url}/test.html`, { width: 400, height: 300 }));
  } finally {
    await chrome.close();
    await server.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

// Algunos navegadores (Helium, ungoogled-chromium) cambian un poco algún píxel cuando se lee un lienzo, para que no sirva de huella.
const near = (got, want) => got.every((c, i) => c.every((v, j) => Math.abs(v - want[i][j]) <= 4));

test("pinta, salta, reproduce hasta el final y se maneja con el teclado", { skip: !CHROME && "necesita FULLGPU_CHROME", timeout: 60000 }, () =>
  inBrowser({ body: `<fullgpu-player src="player.js" controls style="width: 80px"></fullgpu-player>` }, async (page) => {
    await page.evaluate(`until(() => window.e && seen.length)`);
    const [red, green, blue, grey, yellow, cyan] = [[255, 0, 0], [0, 255, 0], [0, 0, 255], [128, 128, 128], [255, 255, 0], [0, 255, 255]];
    const first = await page.evaluate("pixels(3)");
    assert.ok(near(first, [red, green, grey, yellow, cyan]), JSON.stringify(first));
    const second = await page.evaluate("pixels(40)");
    assert.ok(near(second, [red, blue, grey, yellow, cyan]), JSON.stringify(second));

    const run = await page.evaluate(`(async () => { seen.length = 0; e.play(); await until(() => seen.some(([t]) => t === "ended")); return { seen, playing: e.isPlaying() }; })()`);
    const frames = run.seen.slice(0, run.seen.findIndex(([t]) => t === "ended")).filter(([t]) => t === "frameupdate").map(([, f]) => f);
    assert.ok(frames.every((f, i) => i === 0 || f > frames[i - 1]), "los fotogramas van en orden");
    assert.deepEqual([frames.at(-1), run.playing], [59, false], "llega al último");
    await page.evaluate("until(() => e.getCurrentFrame() === 0)");

    await page.evaluate("e.focus()");
    for (const key of ["ArrowRight", ".", ".", ","]) await page.key(key);
    await page.key("m");
    assert.deepEqual(await page.evaluate(`[e.getCurrentFrame(), e.isMuted(), e.shadowRoot.querySelector(".seek").getAttribute("aria-valuetext")]`), [31, true, "0:01 of 0:02"]);
    assert.equal(await page.evaluate(`[...e.shadowRoot.querySelectorAll("button, input")].filter((b) => !b.getAttribute("aria-label")).length`), 0, "cada control tiene nombre");
  }));

test("pinta con los shaders del motor: degradados, filtros, mezclas, giros y mapas de bits", { skip: !CHROME && "necesita FULLGPU_CHROME", timeout: 60000 }, () =>
  inBrowser({ video: DRAWING, width: 160, points: [[1, 1], [10, 20], [10, 35], [30, 20], [50, 20], [70, 10], [70, 30], [90, 20], [110, 20], [130, 20], [141, 20], [150, 20]], body: `<fullgpu-player src="player.js" style="width: 160px"></fullgpu-player>` }, async (page) => {
    await page.evaluate(`until(() => window.e && seen.length)`);
    const want = (c) => [[0, 0, 0], [255, 0, 0], [0, 0, 255], [54, 54, 54], [128, 0, 0], [0, 0, 0], [0, 255, 0], [128, 128, 0], [64, 0, 0], [c, 255, 255], [0, 0, 0], [255, 255, 255]];
    // Con la misma `key` se queda el mapa de bits de antes, sin pedir otro.
    for (const [frame, c] of [[20, 80], [23, 80], [33, 132], [20, 80]]) {
      const got = await page.evaluate(`pixels(${frame})`);
      assert.ok(near(got, want(c)), `${frame}: ${JSON.stringify(got)}`);
    }
    assert.deepEqual(await page.evaluate(`seen.filter(([t]) => t === "error")`), []);
  }));

// De 20 en 20 px: sin color, un LUT que cambia los canales, a medias, una pantalla verde sobre azul, una curva y un LUT roto.
const GRADED = `
const box = (x, color, more) => ({ type: "rect", x, y: 0, width: 20, height: 40, color, ...more });
export default { width: 160, height: 40, fps: 30, durationInFrames: 60, background: "#0000ff", render: () => [
  box(0, "#ff0000", { grade: { saturation: 0 } }),
  box(20, "#ff8000", { grade: { lut: "swap.cube" } }),
  box(40, "#ff8000", { grade: { lut: { src: "swap.cube", amount: 0.5 } } }),
  box(60, "#00b140", { chromaKey: true }), box(80, "#e0a080", { chromaKey: true }),
  box(100, "#808080", { grade: { curves: { red: [[0, 0], [1, 0.5]], rgb: [[0, 1], [1, 0]] } } }),
  box(120, "#ff8000", { grade: [{ gain: 4 }, { gain: 0.25 }, { lut: "broken.cube" }] }),
] };`;
test("la corrección de color y el chroma key pintan lo mismo que en el motor", { skip: !CHROME && "necesita FULLGPU_CHROME", timeout: 60000 }, () => {
  const make = (dir) => {
    writeFileSync(join(dir, "swap.cube"), "LUT_3D_SIZE 2\n0 0 0\n0 0 1\n1 0 0\n1 0 1\n0 1 0\n0 1 1\n1 1 0\n1 1 1\n"); // (r, g, b) -> (g, b, r)
    writeFileSync(join(dir, "broken.cube"), "LUT_3D_SIZE 2\nhola\n");
  };
  return inBrowser({ video: GRADED, make, width: 160, points: [10, 30, 50, 70, 90, 110, 130].map((x) => [x, 20]), body: `<fullgpu-player src="player.js" style="width: 160px"></fullgpu-player>` }, async (page) => {
    const said = await page.evaluate(`until(() => window.e && seen.some(([t]) => t === "error")).then(() => seen.filter(([t]) => t === "error"))`);
    assert.deepEqual(said, [["error", "could not read the LUT broken.cube: line 2 is not understood"]]);
    const got = await page.evaluate("pixels(5)");
    assert.ok(near(got, [[54, 54, 54], [128, 0, 255], [191, 64, 128], [0, 0, 255], [224, 160, 128], [191, 127, 127], [255, 128, 0]]), JSON.stringify(got));
  });
});

// De 20 en 20 px, un rojo sobre azul por el que deja ver la mitad de arriba: su alfa, al revés, lo claro que es y con un desenfoque.
const MATTED = `
const box = (y, height, color) => ({ type: "rect", x: 0, y, width: 20, height, color });
const cut = (x, matte, more) => ({ type: "group", x, matte, ...more, children: box(0, 40, "#ff0000") });
const half = box(0, 20, "#ffffff80");
export default { width: 160, height: 40, fps: 30, durationInFrames: 60, background: "#0000ff", render: () => [
  cut(0, box(0, 20, "#000000")), cut(20, half), cut(40, { by: half, invert: true }), cut(60, { by: box(0, 20, "#00ff00"), mode: "luma" }),
  cut(80, { by: [box(0, 40, "#ffffff"), box(0, 20, "#000000")], mode: "luma" }), cut(100, box(0, 20, "#000000"), { opacity: 0.5, blend: "screen" }), cut(120, []),
] };`;
test("un matte deja ver lo mismo que en el motor", { skip: !CHROME && "necesita FULLGPU_CHROME", timeout: 60000 }, () =>
  inBrowser({ video: MATTED, width: 160, points: [10, 30, 50, 70, 90, 110, 130].flatMap((x) => [[x, 10], [x, 30]]), body: `<fullgpu-player src="player.js" style="width: 160px"></fullgpu-player>` }, async (page) => {
    await page.evaluate(`until(() => window.e && seen.length)`);
    const got = await page.evaluate("pixels(5)");
    const [red, blue, half] = [[255, 0, 0], [0, 0, 255], [128, 0, 127]];
    assert.ok(near(got, [red, blue, half, blue, half, red, [182, 0, 73], blue, blue, red, [128, 0, 255], blue, blue, blue]), JSON.stringify(got));
    assert.deepEqual(await page.evaluate(`seen.filter(([t]) => t === "error")`), []);
  }));

// Un cuadro rojo de 10 px pegado a algo que avanza 2 px por fotograma, se deja de ver en el 30 y luego mide el doble.
const FOLLOWED = `
const at = (i) => (i === 30 ? null : [(20 + 2 * i) / 160, 0.5, i > 30 ? 2 : 1, 0]);
const by = { fps: 30, start: 0, width: 160, height: 40, frames: 60, tracks: [{ kind: "box", from: 0, size: [10, 10], frames: Array.from({ length: 60 }, (_, i) => at(i)) }] };
export default { width: 160, height: 40, fps: 30, durationInFrames: 60, background: "#0000ff", render: () => [
  { type: "tracked", by, x: 0, y: 0, width: 160, height: 40, children: ({ width, height }) => ({ type: "rect", width, height, color: "#ff0000" }) },
] };`;
test("lo que va pegado a algo que se mueve lo sigue", { skip: !CHROME && "necesita FULLGPU_CHROME", timeout: 60000 }, () =>
  inBrowser({ video: FOLLOWED, width: 160, points: Array.from({ length: 160 }, (_, x) => [x, 20]), body: `<fullgpu-player src="player.js" style="width: 160px"></fullgpu-player>` }, async (page) => {
    await page.evaluate(`until(() => window.e && seen.length)`);
    const red = [];
    for (const f of [0, 10, 30, 40]) red.push((await page.evaluate(`pixels(${f})`)).flatMap(([r], x) => (r > 128 ? [x] : [])));
    assert.deepEqual(red.map((x) => [x[0], x.at(-1), x.length]), [[15, 24, 10], [35, 44, 10], [undefined, undefined, 0], [90, 109, 20]]);
    assert.deepEqual(await page.evaluate(`seen.filter(([t]) => t === "error")`), []);
  }));

test("de cada vídeo se ve el fotograma que ya ha empezado, vaya a la velocidad que vaya", { skip: !CHROME ? "necesita FULLGPU_CHROME" : spawnSync("ffmpeg", ["-version"]).error ? "sin ffmpeg" : false, timeout: 60000 }, () =>
  inBrowser({
    video: MOVING, width: 64, points: [6, 18, 30].flatMap((y) => [0, 1, 2, 3, 4, 5, 6, 7].map((i) => [i * 8 + 4, y])), body: `<fullgpu-player src="player.js" style="width: 64px"></fullgpu-player>`,
    make: (dir) => {
      const { stderr } = spawnSync("ffmpeg", ["-v", "error", "-f", "lavfi", "-i", "color=s=128x32:r=25:d=6,format=gray,geq=lum='255*mod(floor(N/pow(2,floor(X/16))),2)'", "-pix_fmt", "yuv420p", "-g", "25", join(dir, "count.mp4")], { encoding: "utf8" });
      assert.equal(stderr, "");
    },
  }, async (page) => {
    await page.evaluate(`until(() => window.e && seen.length)`);
    // Hacia delante, seguidos hacia atrás (que en el que va al revés es hacia delante) y a saltos.
    for (const f of [0, 1, 2, 3, 20, 21, 22, 40, 41, 59, 58, 57, 56, 55, 30, 5]) {
      const got = await page.evaluate(`pixels(${f})`);
      const shown = [0, 1, 2].map((row) => got.slice(row * 8, row * 8 + 8).reduce((n, [v], i) => n + (v > 128) * 2 ** i, 0));
      assert.deepEqual(await page.evaluate(`seen.filter(([t]) => t === "error")`), []);
      assert.deepEqual(shown, Object.values(SPEEDS).map((at) => frameAt(at(f), 25)), `en el ${f}`);
    }
    assert.ok((await page.evaluate("e.player.media.readers.size")) <= 6, "no abre uno por fotograma");
  }));

// Sobre un fondo con dibujo, un cuadro blanco de 20 px que avanza 6 por fotograma: a 10 fps, y se ve a un cuarto de su velocidad, a
// saltos o suave, y suave hacia atrás.
const SLOW = `
const row = (y, more) => ({ type: "video", src: "slide.mp4", x: 0, y, width: 160, height: 40, fit: "fill", ...more });
export default { width: 160, height: 120, fps: 40, durationInFrames: 60, background: "#000000", render: ({ frame }) => [
  row(0, { startFrom: 1, playbackRate: 0.25 }), row(40, { startFrom: 1, playbackRate: 0.25, smooth: true }), row(80, { at: 1.375 - frame / 160, smooth: true }),
] };`;
test("la cámara lenta suave hace los fotogramas que faltan, hacia delante, hacia atrás y a saltos", { skip: !CHROME ? "necesita FULLGPU_CHROME" : spawnSync("ffmpeg", ["-version"]).error ? "sin ffmpeg" : false, timeout: 60000 }, () =>
  inBrowser({
    video: SLOW, width: 160, points: [6, 20, 33].flatMap((y) => Array.from({ length: 160 }, (_, x) => [x, y])), body: `<fullgpu-player src="player.js" style="width: 160px"></fullgpu-player>`,
    make: (dir) => {
      const { stderr } = spawnSync("ffmpeg", ["-v", "error", "-f", "lavfi", "-i", "color=s=160x40:r=10:d=4,format=gray,geq=lum='if(between(X-6*(N-10),20,39.5),235,40+30*sin(X*0.7)*cos(Y*0.6))'", "-pix_fmt", "yuv420p", "-crf", "4", "-g", "10", join(dir, "slide.mp4")], { encoding: "utf8" });
      assert.equal(stderr, "");
    },
  }, async (page) => {
    await page.evaluate(`until(() => window.e && seen.length)`);
    for (const f of [0, 1, 2, 3, 8, 9, 10, 40, 41, 7, 6, 5, 4, 24]) {
      const got = await page.evaluate(`pixels(${f})`);
      assert.deepEqual(await page.evaluate(`seen.filter(([t]) => t === "error")`), []);
      // Dónde empieza y acaba lo blanco en cada fila.
      const edges = [0, 1, 2].map((row) => {
        const white = got.slice(row * 160, row * 160 + 160).flatMap(([v], x) => (v > 128 ? [x] : []));
        return [white[0], white.at(-1) + 1];
      });
      const at = [Math.floor(f / 16), f / 16, 3.75 - f / 16].map((n) => 20 + 6 * n);
      edges.forEach(([from, to], row) => assert.ok(Math.abs(from - at[row]) <= 1 && Math.abs(to - at[row] - 20) <= 1, `fila ${row} del ${f}: de ${from} a ${to}, y es ${at[row]}`));
    }
  }));

// VP9 llega con relleno a la derecha (codedWidth 192 de 128): su color no se puede colar en el borde.
test("el borde de un vídeo no se mezcla con el relleno de su fotograma", { skip: !CHROME ? "necesita FULLGPU_CHROME" : spawnSync("ffmpeg", ["-version"]).error ? "sin ffmpeg" : false, timeout: 60000 }, () =>
  inBrowser({
    video: `const v = (x, y, width, height) => ({ type: "video", src: "flat.webm", x, y, width, height, fit: "fill" });
export default { width: 420, height: 40, fps: 25, durationInFrames: 10, background: "#000000", render: () => [v(0, 0, 128, 40), v(130, 0, 256, 40), v(388, 0, 32, 40)] };`,
    width: 420, points: [[60, 20], [127, 20], [0, 20], [384, 20], [385, 20], [419, 20], [60, 39]], body: `<fullgpu-player src="player.js" style="width: 420px"></fullgpu-player>`,
    make: (dir) => assert.equal(spawnSync("ffmpeg", ["-v", "error", "-f", "lavfi", "-i", "color=c=0xe08060:s=128x40:r=25:d=0.4", "-c:v", "libvpx-vp9", "-pix_fmt", "yuv420p", "-colorspace", "bt709", join(dir, "flat.webm")], { encoding: "utf8" }).stderr, ""),
  }, async (page) => {
    await page.evaluate(`until(() => window.e && seen.length)`);
    const [middle, ...edges] = await page.evaluate("pixels(3)");
    assert.deepEqual(await page.evaluate(`seen.filter(([t]) => t === "error")`), []);
    assert.ok(middle[0] > 200, `${middle}`);
    assert.ok(near(edges, edges.map(() => middle)), JSON.stringify([middle, edges]));
  }));

test("los shaders valen también en un navegador, que es más estricto que el motor", { skip: !CHROME && "necesita FULLGPU_CHROME", timeout: 60000 }, async () => {
  const server = await serveFolders({ "/": import.meta.dirname });
  const chrome = await launchChrome();
  try {
    const page = await chrome.open(`${server.url}/shaders.mjs`, { width: 100, height: 100 });
    const said = await page.evaluate(`(async () => {
      const [{ Renderer }, { smooth, ...shaders }, { Smoother }] = [await import("/gpu.mjs"), await import("/shaders.mjs"), await import("/smooth.mjs")];
      const device = await (await navigator.gpu.requestAdapter()).requestDevice();
      const said = [];
      const renderer = new Renderer(device, { onError: (e) => said.push(e.message), warn: (w) => said.push(w) });
      const names = Object.values(shaders).flatMap((code) => [...code.matchAll(/@fragment\\s+fn (\\w+)/g)].map((m) => m[1]));
      for (const fs of names) if (fs !== "fs_video" || renderer.external) renderer.pipeline(fs);
      new Smoother(device);
      await device.queue.onSubmittedWorkDone();
      return [names.length, ...said];
    })()`);
    assert.ok(said[0] >= 30, `${said[0]}`);
    assert.deepEqual(said.slice(1), []);
  } finally {
    await chrome.close();
    await server.close();
  }
});

/** En la página: `text(spec)` mide y pinta un texto con la fuente Own (bloques de 0,5 em; de 0,8 em con tnum): { width, ink: [ancho, alto] }. */
const OWN = `(async () => {
  await e.player.fonts.load([{ family: "Own", src: "url(own.ttf)", weight: 400 }]);
  window.text = async (more) => {
    const spec = { text: "aaaa", font: "Own", weight: 400, fontSize: 20, lineHeight: 24, ...more };
    const [{ width }] = await e.player.fonts.measure([spec]);
    const { canvas, w, h } = e.player.text.raster(e.player.fonts.own(spec));
    const { data } = canvas.getContext("2d").getImageData(0, 0, w, h);
    let [x0, x1, y0, y1] = [w, 0, h, 0];
    for (let i = 0; i < w * h; i++) if (data[i * 4 + 3] > 127) [x0, x1, y0, y1] = [Math.min(x0, i % w), Math.max(x1, i % w), Math.min(y0, Math.floor(i / w)), Math.max(y1, Math.floor(i / w))];
    return { width, ink: [x1 - x0 + 1, y1 - y0 + 1] };
  };
})()`;
const own = (run) => inBrowser({ body: `<fullgpu-player src="player.js"></fullgpu-player>`, make: (dir) => (mkdirSync(join(dir, "web")), writeFileSync(join(dir, "web/own.ttf"), blocks(0.5, { tnum: 0.8 }))) }, async (page) => {
  await page.evaluate(`until(() => window.e && seen.some(([t]) => t === "frameupdate"))`);
  await page.evaluate(OWN);
  await run(page);
});

test("un texto mide y pinta lo que pide su tamaño, sea el que sea", { skip: !CHROME && "necesita FULLGPU_CHROME", timeout: 60000 }, () =>
  own(async (page) => {
    for (const size of [17.3, 129, 333, 620]) {
      for (const more of [{}, { letterSpacing: -size / 100 }]) {
        const { width, ink } = await page.evaluate(`text(${JSON.stringify({ fontSize: size, lineHeight: size * 1.2, ...more })})`);
        // Firefox redondea a 1/60 de px el avance de cada letra y su espacio.
        const wanted = 2 * size + 4 * (more.letterSpacing ?? 0);
        assert.ok(Math.abs(width - wanted) < 8 / 120 + size * 0.0005, `${size} px: mide ${width}, no ${wanted}`);
        assert.ok(Math.abs(ink[0] - (2 * size + 3 * (more.letterSpacing ?? 0))) <= 1.5 && Math.abs(ink[1] - size) <= 1.5, `${size} px: pinta ${ink}`);
      }
    }
    // El interlineado no: con una fuente que no lo dice, el de Firefox es de 0,2 em.
    const [ascent, descent] = await page.evaluate(`e.player.text.metrics({ style: "normal", weight: 400, family: e.player.fonts.rename("Own") })`);
    assert.deepEqual([ascent, descent], [1, 0]);
  }));

test("las funciones de una fuente (font-feature-settings) se miden y se pintan", { skip: !CHROME && "necesita FULLGPU_CHROME", timeout: 60000 }, () =>
  own(async (page) => {
    await page.evaluate(`((window.arrived = 0), document.fonts.addEventListener("loadingdone", () => arrived++), 0)`);
    assert.deepEqual(await page.evaluate(`text({})`), { width: 40, ink: [40, 20] });
    assert.deepEqual(await page.evaluate(`text({ features: { tnum: 1 } })`), { width: 64, ink: [64, 20] });
    assert.equal(await page.evaluate(`new Promise((r) => setTimeout(() => r(arrived), 200))`), 0, "la página no ve llegar otra fuente: el reproductor soltaría los textos del fotograma que está pintando");
    assert.deepEqual(await page.evaluate(`text({ text: "aa aa", maxWidth: 40, features: { tnum: 1 } }).then((r) => r.width)`), 32);
    assert.deepEqual(await page.evaluate(`text({})`), { width: 40, ink: [40, 20] }, "y no se quedan puestas");
    assert.deepEqual(await page.evaluate(`[...e.player.seen]`), []);
    // De una instalada, Firefox no deja pedirlas al pintar: se dice.
    await page.evaluate(`text({ font: "monospace", features: { zero: 1 } })`);
    const warnings = await page.evaluate(`[...e.player.seen]`);
    if (FIREFOX) assert.match(warnings.join(), /^this browser cannot draw the font features "zero" 1 of monospace/);
    else assert.deepEqual(warnings, []);
  }));

test("sin WebGPU enseña lo que haya dentro del elemento", { skip: !CHROME && "necesita FULLGPU_CHROME", timeout: 60000 }, () =>
  inBrowser({ args: ["--disable-features=WebGPU"], body: `<fullgpu-player src="player.js" controls><b>Descárgalo</b></fullgpu-player><script>delete Navigator.prototype.gpu</script>` }, async (page) => {
    await page.evaluate(`until(() => window.e && seen.length)`);
    const [error, shown, bar] = await page.evaluate(`[seen[0], !e.shadowRoot.querySelector(".message").hidden, e.shadowRoot.querySelector(".bar").hidden]`);
    assert.deepEqual([error[0], shown, bar], ["error", true, true]);
    assert.match(error[1], /needs WebGPU/);
    assert.equal(await page.evaluate(`e.querySelector("b").checkVisibility()`), true);
  }));

/** Un WAV mono de 16 bits a 48 kHz con lo que dé `at(segundo)`. */
function wav(file, seconds, at) {
  const n = seconds * 48000;
  const out = Buffer.alloc(44 + 2 * n);
  out.write("RIFF", 0);
  out.writeUInt32LE(36 + 2 * n, 4);
  out.write("WAVEfmt ", 8);
  [[16, 4], [1, 2], [1, 2], [48000, 4], [96000, 4], [2, 2], [16, 2]].reduce((i, [v, size]) => out.writeUIntLE(v, i, size), 16);
  out.write("data", 36);
  out.writeUInt32LE(2 * n, 40);
  for (let i = 0; i < n; i++) out.writeInt16LE(Math.round(at(i / 48000) * 32767), 44 + 2 * i);
  writeFileSync(file, out);
}

// Una música en bucle con sus efectos, que baja mientras suena una voz con los suyos entre 0,5 y 1,2 s.
const LOUD = `
const music = (from) => ({ type: "audio", src: "music.wav", from, durationInSeconds: 1, whileShown: true, audioEffects: [{ type: "highpass", frequency: 1000 }], duck: true });
export default { width: 80, height: 40, fps: 30, durationInFrames: 60, background: "#000000", render: ({ frame }) => [
  music(frame < 30 ? 0 : 30),
  { type: "audio", src: "voice.wav", from: 15, durationInSeconds: 0.7, loudness: -20, audioEffects: [{ type: "limiter" }] },
] };`;

test("los efectos y el duck suenan en directo, sin huecos entre trozos", { skip: !CHROME && "necesita FULLGPU_CHROME", timeout: 60000 }, () => {
  const make = (dir) => {
    for (const to of [dir, join(dir, "web")]) {
      mkdirSync(to, { recursive: true });
      wav(join(to, "music.wav"), 1, (t) => 0.2 * Math.sin(2 * Math.PI * 100 * t) + 0.2 * Math.sin(2 * Math.PI * 3000 * t));
      wav(join(to, "voice.wav"), 1, (t) => 0.05 * Math.sin(2 * Math.PI * 1000 * t));
    }
  };
  return inBrowser({ body: `<fullgpu-player src="player.js" style="width: 80px"></fullgpu-player>`, video: LOUD, make }, async (page) => {
    await page.evaluate("until(() => window.e && seen.length)");
    await page.key("Tab"); // sin un gesto no suena nada
    const got = await page.evaluate(`(async () => {
      const { mixer } = e.player;
      const [{ put, frame }, lines, low, ahead] = [mixer, new Map(), [], []];
      mixer.put = function (voice, buffer, when, more) {
        if (voice.chain) {
          const data = buffer.getChannelData(0);
          lines.set(voice, [...(lines.get(voice) ?? []), [when, buffer.length, Math.max(...data.map(Math.abs))]]);
        }
        return put.call(this, voice, buffer, when, more);
      };
      mixer.frame = function (clips, at) {
        ahead.push(at.when - this.context.currentTime);
        return frame.call(this, clips, at);
      };
      seen.length = 0;
      e.play();
      await until(() => (low.push(...[...mixer.duckers.values()].map((d) => d.ducker.value)), seen.some(([t]) => t === "ended" || t === "error")));
      return { seen: seen.filter(([t]) => t === "error"), lines: [...lines.values()], low: Math.min(...low), late: ahead.filter((s) => s < 0).length, running: mixer.running };
    })()`);
    assert.deepEqual(got.seen, []);
    assert.equal(got.running, true);
    assert.ok(got.late < 6, `${got.late} fotogramas mandan su sonido cuando ya ha pasado`); // también si la salida va con retraso
    assert.equal(got.lines.length, 2, "las dos vueltas de la música van por la misma línea, y la voz por la suya");
    for (const chunks of got.lines) chunks.forEach(([when, length], i) => i && assert.ok(Math.abs(when - chunks[i - 1][0] - chunks[i - 1][1] / 48000) < 1e-6, `hueco en ${when}`));
    const [music, voice] = got.lines.map((chunks) => Math.max(...chunks.slice(2, -2).map((c) => c[2])));
    assert.ok(Math.abs(music - 0.2) < 0.02, `quedan solo los agudos: ${music}`);
    assert.ok(Math.abs(voice - 0.1) < 0.01, `la voz, a -20 LUFS: ${voice}`);
    assert.ok(Math.abs(got.low - 10 ** (-12 / 20)) < 1e-3, `la música baja 12 dB: ${got.low}`);
  });
});
