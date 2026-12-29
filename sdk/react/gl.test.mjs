// WebGL fuera del navegador (gl.mjs), con el paquete opcional @kmamal/gl: se busca aquí o en el proyecto de FULLGPU_TEST_PROJECT, y
// sin él, o sin una GPU que lo mueva, estas pruebas se saltan.
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { bitmapStore } from "../bitmap.mjs";
import { compile } from "../compose.mjs";
import { resetEnv, setWarn } from "./env.mjs";
import { glMissing, liveContexts } from "./gl.mjs";
import { createCanvas, openCanvas, pixelsOfImage } from "./image.mjs";
import { findPackage, setProjectDir } from "./optional.mjs";
import { loadProject, reactComposition } from "./project.mjs";

const HOME = process.env.FULLGPU_TEST_PROJECT ?? process.cwd();
setProjectDir(HOME);
const absent = (names) => names.filter((n) => !findPackage(n) && !existsSync(join(HOME, "node_modules", n)));
const needs = (...names) => {
  const missing = absent(["@kmamal/gl", "@napi-rs/canvas", ...names]);
  return { skip: missing.length ? `falta ${missing.join(", ")}` : (glMissing() ?? false) };
};
const measure = async (specs) => specs.map((s) => ({ width: s.text.length * s.fontSize * 0.5, lines: 1, normalLineHeight: s.fontSize * 1.25 }));
const near = (got, want, by = 3) => assert.ok(got.length === want.length && got.every((v, i) => Math.abs(v - want[i]) <= by), `${got} no es ${want}`);

/** Un proyecto dentro de HOME, para que encuentre sus paquetes: sus mapas de bits en cada fotograma, y los avisos. */
async function project(body, { imports = "", files = {}, options = {}, frames: durationInFrames = 3 } = {}) {
  const dir = mkdtempSync(join(HOME, ".test-"));
  const code = `
import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { AbsoluteFill, Composition, Sequence, registerRoot, staticFile, useCurrentFrame, useVideoConfig, delayRender, continueRender } from "remotion";
import { program, quad, fill } from "./gl-kit";
${imports}
const Scene = () => { const frame = useCurrentFrame(); ${body} };
registerRoot(() => <Composition id="A" component={Scene} width={400} height={300} fps={30} durationInFrames={${durationInFrames}} />);`;
  const kit = `
export function program(gl, fragment, vertex = "attribute vec2 p; varying vec2 uv; void main() { uv = p * .5 + .5; gl_Position = vec4(p, 0., 1.); }") {
  const p = gl.createProgram();
  for (const [type, text] of [[gl.VERTEX_SHADER, vertex], [gl.FRAGMENT_SHADER, fragment]]) {
    const s = gl.createShader(type); gl.shaderSource(s, text); gl.compileShader(s);
    if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(s));
    gl.attachShader(p, s);
  }
  gl.linkProgram(p); gl.useProgram(p); return p;
}
export function quad(gl, p) {
  gl.bindBuffer(gl.ARRAY_BUFFER, gl.createBuffer());
  gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]), gl.STATIC_DRAW);
  const at = gl.getAttribLocation(p, "p"); gl.enableVertexAttribArray(at); gl.vertexAttribPointer(at, 2, gl.FLOAT, false, 0, 0);
  gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
}
export function fill(gl, r, g, b, a, box) {
  if (box) { gl.enable(gl.SCISSOR_TEST); gl.scissor(...box); } else gl.disable(gl.SCISSOR_TEST);
  gl.clearColor(r, g, b, a); gl.clear(gl.COLOR_BUFFER_BIT);
}`;
  try {
    for (const [name, data] of Object.entries({ ...files, "index.tsx": code, "gl-kit.js": kit })) {
      mkdirSync(dirname(join(dir, name)), { recursive: true });
      writeFileSync(join(dir, name), data);
    }
    const [info] = await loadProject(join(dir, "index.tsx"), { mediaRoot: join(dir, "public") });
    const told = [];
    const bitmaps = bitmapStore({ dir: mkdtempSync(join(tmpdir(), "fullgpu-test-")) });
    const layout = await compile(reactComposition(info, { measure, warn: (m, component) => told.push(`${m}: ${component}`) }), { bitmaps, ...options });
    const frames = layout.frames.map(({ draws }) =>
      draws.filter((d) => d.kind === "image").map((d) => {
        const { file, raw } = layout.images.find((i) => i.id === d.id);
        const data = readFileSync(file);
        const row = raw.stride ?? raw.width * 4;
        return { ...raw, size: d.quad.slice(2), at: (x, y) => [...data.subarray(y * row + x * 4, y * row + x * 4 + 4)] };
      }),
    );
    bitmaps.dispose();
    return { frames, told: [...new Set(told)] };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const told = [];
after(resetEnv);
/** Un lienzo suelto, y los avisos que da. */
async function loose(width, height) {
  await openCanvas("pruebas");
  told.length = 0;
  setWarn((m) => told.push(m));
  return createCanvas(width, height);
}
const paint = (gl, color, box) => {
  if (box) (gl.enable(gl.SCISSOR_TEST), gl.scissor(...box));
  else gl.disable(gl.SCISSOR_TEST);
  gl.clearColor(...color);
  gl.clear(gl.COLOR_BUFFER_BIT);
};
const at = ({ data, width }, x, y) => [...data.subarray((y * width + x) * 4, (y * width + x) * 4 + 4)];

test("un <canvas> pinta con WebGL y con WebGL2: del derecho, y con su alfa premultiplicado o no", needs(), async () => {
  const { frames, told } = await project(`
    const refs = [useRef(null), useRef(null), useRef(null), useRef(null)];
    useLayoutEffect(() => {
      const kinds = [["webgl"], ["webgl2", { premultipliedAlpha: false }], ["experimental-webgl", { alpha: false }], ["webgl2", { antialias: false }]];
      refs.forEach((ref, i) => { const gl = ref.current.getContext(...kinds[i]); fill(gl, 0.5, 0, 0, 0.5); fill(gl, 0, frame / 2, 0, 1, [0, 10, 30, 10]); });
    }, [frame]);
    return <AbsoluteFill>{refs.map((ref, i) => <canvas key={i} ref={ref} width={30} height={20} style={{ position: "absolute", left: 40 * i }} />)}</AbsoluteFill>;`);
  assert.deepEqual(told, []);
  frames.forEach((all, f) => {
    assert.deepEqual(all.map((c) => [c.width, c.height, !!c.premultiplied]), [[30, 20, true], [30, 20, false], [30, 20, false], [30, 20, true]]);
    for (const c of all) near(c.at(3, 3), [0, f * 127.5, 0, 255]); // la y de WebGL va hacia arriba
    near(all[0].at(3, 15), [128, 0, 0, 128]);
    near(all[1].at(3, 15), [128, 0, 0, 128]);
    near(all[2].at(3, 15), [128, 0, 0, 255]);
  });
});

test("lo pintado se borra de un fotograma al siguiente, como en un navegador, salvo con preserveDrawingBuffer o si no se pinta nada", needs(), async () => {
  const { frames, told } = await project(`
    const refs = [useRef(null), useRef(null), useRef(null)];
    useLayoutEffect(() => {
      const [a, b, c] = refs.map((ref, i) => ref.current.getContext("webgl", { preserveDrawingBuffer: i === 1 }));
      for (const gl of [a, b]) fill(gl, 1, 0, 0, 1, [frame * 10, 0, 10, 20]);
      if (frame !== 1) fill(c, 0, 0, 1, 1, [frame * 10, 0, 10, 20]);
    }, [frame]);
    return <AbsoluteFill>{refs.map((ref, i) => <canvas key={i} ref={ref} width={30} height={20} style={{ position: "absolute", left: 40 * i }} />)}</AbsoluteFill>;`);
  assert.deepEqual(told, []);
  const row = (c) => [5, 15, 25].map((x) => c.at(x, 5)[3]);
  assert.deepEqual(frames.map((f) => row(f[0])), [[255, 0, 0], [0, 255, 0], [0, 0, 255]]);
  assert.deepEqual(frames.map((f) => row(f[1])), [[255, 0, 0], [255, 255, 0], [255, 255, 255]]);
  assert.deepEqual(frames.map((f) => row(f[2])), [[255, 0, 0], [255, 0, 0], [0, 0, 255]]);
});

test("borrar lo del fotograma anterior no cambia el estado que ha puesto el proyecto, ni lo hace leer sus píxeles", needs(), async () => {
  const el = await loose(8, 8);
  const gl = el.getContext("webgl2");
  const target = gl.createFramebuffer();
  gl.bindTexture(gl.TEXTURE_2D, gl.createTexture());
  gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, 4, 4, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
  gl.bindFramebuffer(gl.FRAMEBUFFER, target);
  gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, gl.getParameter(gl.TEXTURE_BINDING_2D), 0);
  const pack = gl.createBuffer();
  gl.bindBuffer(gl.PIXEL_PACK_BUFFER, pack);
  gl.pixelStorei(gl.PACK_ROW_LENGTH, 3);
  gl.pixelStorei(gl.PACK_SKIP_ROWS, 2);
  gl.colorMask(true, false, true, false);
  gl.scissor(1, 1, 2, 2);
  gl.enable(gl.SCISSOR_TEST);
  gl.clearColor(0.25, 0.5, 0.75, 1);
  gl.depthMask(false);
  const shown = el.gpu.show();
  gl.clear(gl.COLOR_BUFFER_BIT); // en la textura: lo del lienzo sigue
  assert.equal(gl.getParameter(gl.FRAMEBUFFER_BINDING), target);
  gl.bindFramebuffer(gl.FRAMEBUFFER, null);
  gl.clear(gl.COLOR_BUFFER_BIT);
  const state = () => [gl.getParameter(gl.PIXEL_PACK_BUFFER_BINDING) === pack, gl.getParameter(gl.PACK_ROW_LENGTH), gl.getParameter(gl.PACK_SKIP_ROWS), [...gl.getParameter(gl.COLOR_WRITEMASK)], gl.isEnabled(gl.SCISSOR_TEST), [...gl.getParameter(gl.COLOR_CLEAR_VALUE)], gl.getParameter(gl.DEPTH_WRITEMASK)];
  assert.deepEqual(state(), [true, 3, 2, [true, false, true, false], true, [0.25, 0.5, 0.75, 1], false]);
  const pixels = el.gpu.read();
  near(at(pixels, 1, 6), [64, 0, 191, 0]);
  near(at(pixels, 5, 5), [0, 0, 0, 0]);
  assert.deepEqual(state(), [true, 3, 2, [true, false, true, false], true, [0.25, 0.5, 0.75, 1], false]);
  assert.deepEqual([...at(await shown, 1, 6)], [0, 0, 0, 0]);
  near(at(await el.gpu.show(), 1, 6), [64, 0, 191, 0]);
  assert.deepEqual(state(), [true, 3, 2, [true, false, true, false], true, [0.25, 0.5, 0.75, 1], false]);
  assert.deepEqual([gl.getParameter(gl.READ_FRAMEBUFFER_BINDING), gl.getParameter(gl.DRAW_FRAMEBUFFER_BINDING), gl.getParameter(gl.RENDERBUFFER_BINDING)], [null, null, null]);
  assert.equal(gl.getError(), 0);
});

test("texturas de WebGL con una imagen, un <canvas> de 2D, otro de WebGL, un ImageData, un ImageBitmap y un <video>", needs(), async () => {
  const el = await loose(4, 4);
  const gl = el.getContext("webgl2");
  gl.bindTexture(gl.TEXTURE_2D, gl.createTexture());
  gl.bindFramebuffer(gl.FRAMEBUFFER, gl.createFramebuffer());
  gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, gl.getParameter(gl.TEXTURE_BINDING_2D), 0);
  /** Los colores de la primera fila y de la última de la textura de 2x2, y los errores. */
  const load = (source, { flip = false, premultiply = false } = {}) => {
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, flip);
    gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, premultiply);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, source);
    const px = new Uint8Array(16);
    gl.readPixels(0, 0, 2, 2, gl.RGBA, gl.UNSIGNED_BYTE, px);
    assert.equal(gl.getError(), 0);
    return [[...px.subarray(0, 4)], [...px.subarray(8, 12)]];
  };
  const both = ([a, b], c, d) => (near(a, c), near(b, d));
  const [top, bottom] = [[255, 0, 0, 255], [0, 0, 255, 128]];

  const two = createCanvas(2, 2);
  const ctx = two.getContext("2d");
  ctx.fillStyle = "#f00";
  ctx.fillRect(0, 0, 2, 1);
  ctx.fillStyle = "rgba(0, 0, 255, 0.5)";
  ctx.fillRect(0, 1, 2, 1);
  both(load(two), top, bottom);
  both(load(two, { flip: true }), bottom, top);
  both(load(two, { premultiply: true }), top, [0, 0, 128, 128]);

  const image = new Image();
  image.src = two.toDataURL();
  await image.loaded;
  both(load(image), top, bottom);
  both(load(image, { flip: true, premultiply: true }), [0, 0, 128, 128], top);

  both(load(ctx.getImageData(0, 0, 2, 2)), top, bottom);
  both(load({ picture: two, nodeName: "VIDEO" }, { flip: true }), bottom, top);
  both(load({ width: 2, height: 2, pixels: { width: 2, height: 2, premultiplied: true, data: new Uint8Array([255, 0, 0, 255, 0, 0, 0, 0, 0, 0, 128, 128, 0, 0, 0, 0]) } }), top, bottom);
  // De un ImageBitmap no cuentan ni el giro ni el alfa que se pidan: van como se hizo.
  both(load(await createImageBitmap(two), { flip: true }), top, [0, 0, 128, 128]);
  both(load(await createImageBitmap(two, { imageOrientation: "flipY", premultiplyAlpha: "none" })), bottom, top);

  const other = createCanvas(2, 2);
  const from = other.getContext("webgl");
  paint(from, [1, 0, 0, 1]);
  paint(from, [0, 0, 0.5, 0.5], [0, 0, 2, 1]);
  both(load(other), top, bottom);
  both(load(other, { flip: true, premultiply: true }), [0, 0, 128, 128], top);

  // Y en un trozo de otra textura.
  gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, 2, 2, 0, gl.RGBA, gl.UNSIGNED_BYTE, new Uint8Array(16).fill(255));
  gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
  gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 1, gl.RGBA, gl.UNSIGNED_BYTE, { picture: createCanvas(1, 1) });
  const px = new Uint8Array(16);
  gl.readPixels(0, 0, 2, 2, gl.RGBA, gl.UNSIGNED_BYTE, px);
  assert.deepEqual([px[3], px[8 + 3], px[12 + 3]], [255, 0, 255]);
  assert.deepEqual(told, []);
});

test("un lienzo de WebGL se puede pintar en uno de 2D, copiar y guardar como imagen", needs(), async () => {
  const el = await loose(4, 4);
  assert.ok(new OffscreenCanvas(2, 2).getContext("webgl"));
  assert.ok(document.createElement("canvas").getContext("webgl2"));
  const gl = el.getContext("webgl");
  paint(gl, [1, 0, 0, 1]);
  paint(gl, [0, 0, 0.5, 0.5], [0, 0, 4, 2]); // la mitad de abajo
  const check = (canvas) => (near(at(pixelsOfImage(canvas), 1, 0), [255, 0, 0, 255]), near(at(pixelsOfImage(canvas), 1, 3), [0, 0, 128, 128]));
  const two = createCanvas(4, 4);
  const ctx = two.getContext("2d");
  ctx.drawImage(el, 0, 0);
  check(two);
  check(await createImageBitmap(el));
  const saved = new Image();
  saved.src = el.toDataURL();
  await saved.loaded;
  check(saved);
  near([...ctx.getImageData(1, 3, 1, 1).data], [0, 0, 255, 128]);
  ctx.clearRect(0, 0, 4, 4);
  ctx.fillStyle = ctx.createPattern(el, "repeat");
  ctx.fillRect(0, 0, 4, 4);
  check(two);
  const taken = el.transferToImageBitmap();
  check(taken);
  gl.enable(gl.SCISSOR_TEST);
  gl.scissor(0, 0, 1, 1);
  gl.clear(gl.COLOR_BUFFER_BIT);
  near(at(pixelsOfImage(el), 2, 0), [0, 0, 0, 0]); // se queda vacío
  assert.deepEqual(told, []);
});

test("cambiar el tamaño de un lienzo de WebGL cambia el de lo pintado, y un lienzo solo tiene un contexto", needs(), async () => {
  const el = await loose(10, 10);
  const gl = el.getContext("webgl2");
  assert.deepEqual([el.getContext("webgl2") === gl, el.getContext("webgl"), el.getContext("2d"), gl.canvas === el], [true, null, null, true]);
  el.width = 20.7;
  el.height = "6";
  assert.deepEqual([el.width, el.height, gl.drawingBufferWidth, gl.drawingBufferHeight], [20, 6, 20, 6]);
  paint(gl, [0, 1, 0, 1]);
  const pixels = el.gpu.read();
  assert.deepEqual([pixels.width, pixels.height, pixels.data.length], [20, 6, 480]);
  near(at(pixels, 19, 5), [0, 255, 0, 255]);
  const two = createCanvas(4, 4);
  two.getContext("2d");
  assert.equal(two.getContext("webgl"), null);
  assert.deepEqual(told, []);
});

test("los contextos se sueltan: el de un <canvas> al quitarlo, y de los sueltos quedan los últimos", needs(), async () => {
  const before = liveContexts().length;
  const { frames } = await project(`
    const Box = ({ i }) => { const ref = useRef(null); useEffect(() => { const gl = ref.current.getContext("webgl"); fill(gl, 0, 1, 0, 1); return () => gl.deleteBuffer(gl.createBuffer()); }, []); return <canvas ref={ref} width={8} height={8} />; };
    return <AbsoluteFill><Box key={frame} i={frame} /></AbsoluteFill>;`, { frames: 40 });
  assert.equal(frames.length, 40);
  for (const [c] of frames) near(c.at(2, 2), [0, 255, 0, 255]);
  assert.ok(liveContexts().length <= before + 1);

  await loose(1, 1);
  const all = Array.from({ length: 40 }, () => createCanvas(2, 2)).map((el) => [el, el.getContext("webgl")]);
  assert.deepEqual([all[0][1].isContextLost(), all[39][1].isContextLost()], [true, false]);
  assert.equal(liveContexts().filter((c) => !c.el.owned).length, 32);
  assert.equal(new Set(told).size, 1);
  assert.match(told[0], /too many WebGL contexts/);
});

test("sin el paquete, getContext() da null y dice qué instalar", needs(), async () => {
  const el = await loose(4, 4);
  setProjectDir(tmpdir());
  try {
    assert.equal(el.getContext("webgl"), null);
    assert.equal(el.getContext("webgl"), null);
    assert.ok(el.getContext("2d")); // el lienzo sigue sirviendo
  } finally {
    setProjectDir(HOME);
  }
  assert.match(told[0], /^getContext\("webgl"\) needs the npm package "@kmamal\/gl": npm install @kmamal\/gl@next$/);
});
