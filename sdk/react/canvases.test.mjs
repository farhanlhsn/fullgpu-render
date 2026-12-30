// Lienzos del proyecto: <canvas> con su ref, Three.js, Skia y Rive. Los que pintan de verdad necesitan paquetes opcionales: se
// buscan aquí o en el proyecto de FULLGPU_TEST_PROJECT, y sin ellos se saltan.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { bitmapStore } from "../bitmap.mjs";
import { compile } from "../compose.mjs";
import { createCurveSampler } from "./effect-chain.mjs";
import { resetEnv, setWarn, warn } from "./env.mjs";
import { hasGl } from "./gl.mjs";
import { useLayoutEffect, useProjectReact, useState } from "./hooks.mjs";
import { layoutFrame } from "./layout.mjs";
import { findPackage, setProjectDir } from "./optional.mjs";
import { loadProject, reactComposition } from "./project.mjs";
import { Component, createElement as h, lazy, memo, passThrough, renderFrame, Root } from "./runtime.mjs";

const HOME = process.env.FULLGPU_TEST_PROJECT ?? process.cwd();
const needs = (...names) => {
  setProjectDir(HOME);
  const missing = names.filter((n) => !findPackage(n) && !existsSync(join(HOME, "node_modules", n))); // los que solo son de ESM no se resuelven
  return { skip: missing.length ? `falta ${missing.join(", ")}` : false };
};
setProjectDir(HOME);
const measure = async (specs) => specs.map((s) => ({ width: s.text.length * s.fontSize * 0.5, lines: 1, normalLineHeight: s.fontSize * 1.25 }));
const video = { width: 400, height: 300, fps: 30, durationInFrames: 3 };

/** Un proyecto dentro de HOME, para que encuentre sus paquetes. */
async function project(code, files = {}, options = {}) {
  const dir = mkdtempSync(join(HOME, ".test-"));
  try {
    for (const [name, data] of Object.entries({ ...files, "index.tsx": code })) {
      mkdirSync(dirname(join(dir, name)), { recursive: true });
      writeFileSync(join(dir, name), data);
    }
    const [info] = await loadProject(join(dir, "index.tsx"), { mediaRoot: join(dir, "public") });
    const [warnings, told] = [[], []]; // told: con su componente
    const bitmaps = bitmapStore({ dir: mkdtempSync(join(tmpdir(), "fullgpu-test-")) });
    const layout = await compile(reactComposition(info, { measure, warn: (m, component) => (warnings.push(m), told.push(`${m}: ${component}`)) }), { bitmaps, ...options });
    const frames = layout.frames.map(({ draws }) =>
      draws.filter((d) => d.kind === "image").map((d) => {
        const { file, raw } = layout.images.find((i) => i.id === d.id);
        const data = readFileSync(file);
        const at = (x, y) => [...data.subarray(y * (raw.stride ?? raw.width * 4) + x * 4, y * (raw.stride ?? raw.width * 4) + x * 4 + 4)];
        return { ...raw, size: d.quad.slice(2), at };
      }),
    );
    bitmaps.dispose();
    return { frames, warnings: [...new Set(warnings)], told: [...new Set(told)] };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
const entry = (body, imports = "") => `
import React, { useEffect, useLayoutEffect, useRef, useState } from "react";
import { AbsoluteFill, Composition, Sequence, registerRoot, staticFile, useCurrentFrame, useVideoConfig, delayRender, continueRender } from "remotion";
${imports}
const Scene = () => { const frame = useCurrentFrame(); ${body} };
registerRoot(() => <Composition id="A" component={Scene} width={400} height={300} fps={30} durationInFrames={3} />);`;
const near = (got, want, by = 3) => assert.ok(got.every((v, i) => Math.abs(v - want[i]) <= by), `${got} no es ${want}`);

test("un <canvas> mide lo que sus píxeles, o guarda su proporción, y se pinta una vez aunque el layout dé varias vueltas", async () => {
  let painted = 0;
  const __media = { paint: () => (painted++, { data: new Uint8Array(4), width: 1, height: 1 }) };
  const el = h("div", { style: { width: 400 } }, h("canvas", { width: 200, height: 100, __media }), h("canvas", { width: 200, height: 100, style: { width: 62, border: "1px solid red" }, __media }), h("canvas", {}), h("p", null, "texto"));
  const nodes = await layoutFrame(renderFrame(el, video), { ...video, measure });
  const found = [];
  const walk = (list) => list.forEach((n) => (n.type === "bitmap" && found.push(n), walk(n.children ?? [])));
  walk(nodes);
  assert.equal(painted, 0);
  assert.deepEqual(found.map((n) => [n.x, n.y, n.width, n.height, n.pixelWidth, n.pixelHeight]), [[0, 0, 200, 100, 200, 100], [1, 1, 60, 30, 200, 100]]);
});

test("un <canvas> en un flex no encoge por debajo de sus píxeles, ni se pregunta por su archivo, que no tiene", async () => {
  const __media = { paint: () => ({ data: new Uint8Array(4), width: 1, height: 1 }) };
  const size = async (box, style, height) => {
    const el = h("div", { style: { display: "flex", width: 200, height: 100, ...box } }, h("canvas", { width: 80, height, style, __media }), h("div", { style: { width: 50, height: 10 } }));
    const found = [];
    const walk = (list) => list.forEach((n) => (n.type === "bitmap" && found.push([n.width, n.height]), walk(n.children ?? [])));
    walk(await layoutFrame(renderFrame(el, video), { ...video, measure, sizeOf: (src) => assert.fail(`sizeOf(${src})`) }));
    return found[0];
  };
  assert.deepEqual(await size({ flexDirection: "column" }, { alignSelf: "center" }, 160), [80, 160]);
  assert.deepEqual(await size({ flexDirection: "column" }, {}, 160), [200, 400]);
  assert.deepEqual(await size({}, {}, 20), [400, 100]);
});

test("object-fit coloca los píxeles dentro del <canvas>", async () => {
  const canvas = (objectFit) => h("canvas", { width: 200, height: 100, style: { width: 100, height: 100, objectFit }, __media: { paint: () => null } });
  const one = async (fit) => {
    const [out] = await layoutFrame(renderFrame(canvas(fit), video), { ...video, measure });
    const [{ clip, children: [{ x, y, width, height }] }] = out.children;
    return [[clip.width, clip.height], [x, y, width, height]];
  };
  assert.deepEqual(await one("contain"), [[100, 100], [0, 25, 100, 50]]);
  assert.deepEqual(await one("cover"), [[100, 100], [-50, 0, 200, 100]]);
  assert.deepEqual(await one("none"), [[100, 100], [-50, 0, 200, 100]]);
});

/** Lo que se dibuja, de abajo arriba y cada cosa en su sitio: ["bitmap" | color | texto, x, y]. */
function placed(nodes, dx = 0, dy = 0, out = []) {
  for (const n of nodes) {
    const [x, y] = [dx + (n.x ?? 0), dy + (n.y ?? 0)];
    if (n.type === "group") placed(n.children, x, y, out);
    else out.push([n.type === "rect" ? n.color : n.type === "text" ? n.text : n.type, x, y]);
  }
  return out;
}

test("un <canvas> en línea se apoya en la del texto como un <img>, y se apila como él", async () => {
  const __media = { paint: () => null };
  const shape = { style: { width: 40, height: 60 } };
  const draw = async (el) => placed(await layoutFrame(renderFrame(el, video), { ...video, measure }));
  const line = async (el) => {
    const measure = async (specs) => specs.map((s) => ({ width: 100, height: 60, baseline: 60, lines: 1, normalLineHeight: 25, boxes: (s.spans ?? []).filter((p) => p.box).map((p) => [30, 60 - p.box[2]]) }));
    return placed(await layoutFrame(renderFrame(h("div", { style: { fontSize: 20 } }, "abc ", el, " d"), video), { ...video, measure }));
  };
  const inline = { style: { ...shape.style, display: "inline-block" } };
  const [canvas, img] = [await line(h("canvas", { ...inline, __media })), await line(h("img", { ...inline, src: "a.png" }))];
  const at = (list, type) => list.find(([t]) => t === type).slice(1);
  assert.deepEqual([at(canvas, "bitmap"), at(img, "image")], [[30, 0], [30, 0]]);

  const box = (backgroundColor, more) => h("div", { style: { position: "absolute", top: 0, left: 0, width: 9, height: 9, backgroundColor, ...more } });
  const order = async (style, more) => (await draw(h("div", null, box("red", more), h("canvas", { ...shape, style: { ...shape.style, ...style }, __media })))).map(([t]) => t);
  assert.deepEqual(await order({}), ["bitmap", "red"]); // sin posición queda debajo de lo que la tiene
  assert.deepEqual(await order({ position: "relative" }), ["red", "bitmap"]);
  assert.deepEqual(await order({ position: "relative" }, { zIndex: 1 }), ["bitmap", "red"]);
  assert.deepEqual(await order({ visibility: "hidden" }), ["red"]);
});

test("un <canvas> con esquinas distintas se recorta con ellas, y con las cuatro iguales las lleva él", async () => {
  const pixels = { data: new Uint8Array(4), width: 1, height: 1 };
  const draws = async (borderRadius) => {
    const bitmaps = bitmapStore({ dir: mkdtempSync(join(tmpdir(), "fullgpu-test-")) });
    const render = () => layoutFrame(renderFrame(h("canvas", { width: 100, height: 50, style: { borderRadius }, __media: { paint: () => pixels } }), video), { ...video, measure });
    const { frames } = await compile({ ...video, durationInFrames: 1, background: "#000", render }, { bitmaps });
    bitmaps.dispose();
    return frames[0].draws;
  };
  const [one] = await draws("10px");
  assert.deepEqual([one.kind, one.radius], ["image", 10]);
  const [group] = await draws("10px 0 20px 0");
  assert.deepEqual([group.kind, group.mask.radii, group.mask.rect], ["group", [[10, 10], [0, 0], [20, 20], [0, 0]], [0, 0, 100, 50]]);
  assert.deepEqual([group.draws[0].kind, group.draws[0].radius, group.draws[0].id != null], ["image", 0, true]);
});

test("un aviso dice en qué componente está: al evaluarlo, en un efecto, al pintar un lienzo o en un trozo que se movió de sitio", async () => {
  const told = [];
  resetEnv();
  setWarn((m, component) => told.push(`${m}: ${component}`));
  const Frame = ({ children }) => (warn("marco"), h("div", null, children)); // no cuenta como autor
  passThrough(Frame);
  const Drawing = ({ what }) => h("canvas", { width: 4, height: 4, __media: { paint: () => void warn(what) } });
  class Old extends Component {
    componentDidMount() {
      warn("montado");
    }
    render() {
      return h(Frame, null, [h("canvas", { key: 1, width: 4, height: 4, __media: { paint: () => void warn("suyo") } })]);
    }
  }
  const Memo = memo(Drawing);
  const Later = lazy(async () => ({ default: Drawing }));
  const Effects = () => (useLayoutEffect(() => (warn("efecto"), () => warn("limpieza")), []), null);
  const Scene = () => h("div", null, h(Old), h(Memo, { what: "memo" }), h(Later, { what: "lazy" }), h(Effects));
  try {
    const root = new Root();
    const nodes = await layoutFrame(await root.render(h(Scene), { ...video, frame: 0 }), { ...video, measure });
    const paint = (list) => list.forEach((n) => (n.type === "bitmap" ? n.data() : paint(n.children ?? [])));
    paint(nodes);
    assert.deepEqual([...new Set(told)].sort(), ["efecto: Effects", "lazy: Drawing", "marco: Old", "memo: Drawing", "montado: Old", "suyo: Old"]);
  } finally {
    resetEnv();
  }
});

test("fuera del runtime propio, los hooks son los del React del proyecto", () => {
  useProjectReact({ useState: (v) => [`suyo ${v}`] });
  try {
    assert.deepEqual(useState(1), ["suyo 1"]);
    assert.deepEqual(renderFrame(h(() => h("b", null, useState(1)[0])), video)[0].children[0].text, "1");
  } finally {
    useProjectReact(null);
  }
});

test("sin los paquetes que hacen falta, el error dice qué instalar", async () => {
  const dir = mkdtempSync(join(tmpdir(), "fullgpu-project-"));
  writeFileSync(join(dir, "index.tsx"), entry(`return <ThreeCanvas width={4} height={4} />;`, `import { ThreeCanvas } from "@remotion/three";`));
  await assert.rejects(loadProject(join(dir, "index.tsx")), /@remotion\/three needs "react" and "three" and "@react-three\/fiber" in your project: npm install react three @react-three\/fiber/);
});

test("un efecto pinta en el <canvas> de su ref, que dura de un fotograma al siguiente", needs("@napi-rs/canvas"), async () => {
  const { frames, warnings } = await project(
    entry(`
      const ref = useRef(null); const other = useRef(null); const [big, setBig] = useState(false);
      useLayoutEffect(() => { const c = ref.current.getContext("2d"); c.fillStyle = "rgba(255,0,0,0.5)"; c.fillRect(frame * 10, 0, 10, 10); }, [frame]);
      useEffect(() => { const h = delayRender(); const im = new Image(); im.onload = () => { other.current.getContext("2d").drawImage(im, 0, 0); setBig(true); continueRender(h); }; im.src = staticFile("a.svg"); }, []);
      return <AbsoluteFill><canvas ref={ref} width={40} height={20} />{frame < 2 ? <canvas ref={other} style={{ width: big ? 50 : 10 }} /> : null}</AbsoluteFill>;`),
    { "public/a.svg": `<svg xmlns="http://www.w3.org/2000/svg" width="20" height="20"><rect width="20" height="20" fill="#0000ff"/></svg>` },
  );
  assert.deepEqual(warnings, []);
  assert.deepEqual(frames.map((f) => f.length), [2, 2, 1]);
  assert.ok(frames[0][0].premultiplied);
  near(frames[0][0].at(5, 5), [128, 0, 0, 128]);
  near(frames[0][0].at(15, 5), [0, 0, 0, 0]);
  near(frames[2][0].at(5, 5), [128, 0, 0, 128]); // sigue lo de los fotogramas de antes
  near(frames[2][0].at(25, 5), [128, 0, 0, 128]);
  near(frames[0][1].at(10, 10), [0, 0, 255, 255]);
  assert.deepEqual(frames[0][1].size, [50, 25]); // 300x150, como en el DOM
});

test("los avisos de un <canvas> dicen su componente aunque salgan más tarde, o desde el efecto de otro", needs("@napi-rs/canvas"), async () => {
  const { told } = await project(
    entry(
      `return <Chart paint={(c) => c.getContext("bitmaprenderer")} />;`,
      `const Chart = ({ paint }) => {
         const ref = useRef(null); const [handle] = useState(() => delayRender());
         useEffect(() => { setTimeout(() => { paint(ref.current); paint(document.createElement("canvas")); continueRender(handle); }, 5); }, []);
         return <AbsoluteFill><canvas ref={ref} /></AbsoluteFill>;
       };`,
    ),
  );
  assert.deepEqual(told, [`getContext("bitmaprenderer") is not supported: only "2d", "webgl", "webgl2" and "webgpu": Chart`, `getContext("bitmaprenderer") is not supported: only "2d", "webgl", "webgl2" and "webgpu": undefined`]);
});

test("onVideoFrame recibe cada fotograma de un vídeo para pintarlo en un <canvas>, también congelado o con efectos", needs("@napi-rs/canvas"), async () => {
  // Cada fotograma es un gris: 40 veces su número, y los que se piden son 1, 3 y 5.
  const file = join(mkdtempSync(join(tmpdir(), "fullgpu-test-")), "v.mkv");
  execFileSync("ffmpeg", ["-v", "error", "-y", "-f", "lavfi", "-i", "color=black:s=16x8:r=30:d=0.3,format=gray,geq=lum='N*40'", "-c:v", "ffv1", file]);
  const body = `
    const refs = [useRef(null), useRef(null), useRef(null)];
    const paint = refs.map((ref) => (image) => { const ctx = ref.current.getContext("2d"); ctx.drawImage(image, 0, 0); ctx.fillStyle = "red"; ctx.fillRect(0, 0, 4, 4); });
    const video = { src: staticFile("v.mkv"), style: { position: "absolute", opacity: 0, width: 16, height: 8 } };
    return <AbsoluteFill>
      <OffthreadVideo {...video} startFrom={1} playbackRate={2} onVideoFrame={paint[0]} />
      <Freeze frame={2}><Video {...video} onVideoFrame={paint[1]} /></Freeze>
      <Media {...video} trimBefore={4} effects={[invert()]} onVideoFrame={paint[2]} />
      {refs.map((ref, i) => <canvas key={i} ref={ref} width={16} height={8} />)}
    </AbsoluteFill>;`;
  const imports = `
    import { Freeze, OffthreadVideo, Video, createEffect } from "remotion";
    import { Video as Media } from "@remotion/media";
    const invert = createEffect({ type: "invert", label: "invert()", backend: "2d", setup: (to) => to.getContext("2d"), calculateKey: () => "", cleanup() {}, validateParams() {},
      apply: ({ source, state, width, height }) => { state.globalCompositeOperation = "copy"; state.drawImage(source, 0, 0, width, height); state.globalCompositeOperation = "difference"; state.fillStyle = "white"; state.fillRect(0, 0, width, height); } });`;
  const { frames, warnings } = await project(entry(body, imports), { "public/v.mkv": readFileSync(file) });
  assert.deepEqual(warnings, []);
  const canvases = frames.map((f) => f.filter((c) => c.width === 16).slice(-3));
  canvases.forEach((all, f) => {
    near(all[0].at(10, 6), [40 * (1 + 2 * f), 40 * (1 + 2 * f), 40 * (1 + 2 * f), 255]);
    near(all[1].at(10, 6), [80, 80, 80, 255]);
    near(all[2].at(10, 6), [160 + 40 * f, 160 + 40 * f, 160 + 40 * f, 255].map((v) => Math.min(255, v)));
    near(all[0].at(1, 1), [255, 0, 0, 255]);
  });

  // Lo que pasa por un lienzo sale de los fotogramas del archivo.
  const slow = await project(entry(`return <Media src={staticFile("v.mkv")} smooth playbackRate={0.5} effects={[invert()]} style={{ position: "absolute", width: 16, height: 8 }} />;`, imports), { "public/v.mkv": readFileSync(file) });
  assert.deepEqual([slow.warnings.length, slow.warnings[0]], [1, "smooth does nothing in a <Video> with effects: it shows the frames of its file"]);

  // También desde un efecto, con el <video> de una ref.
  const drawn = await project(entry(`
    const [video, canvas] = [useRef(null), useRef(null)];
    useLayoutEffect(() => { canvas.current.getContext("2d").drawImage(video.current, 0, 0, 32, 16); }, [frame]);
    return <AbsoluteFill><Video ref={video} src={staticFile("v.mkv")} style={{ position: "absolute", opacity: 0, width: 16, height: 8 }} /><canvas ref={canvas} width={32} height={16} /></AbsoluteFill>;`, imports), { "public/v.mkv": readFileSync(file) });
  assert.deepEqual(drawn.warnings, []);
  drawn.frames.forEach(([c], f) => near(c.at(20, 12), [40 * f, 40 * f, 40 * f, 255]));
});

test("un <canvas> puede pintar con WebGPU", needs("@napi-rs/canvas", "webgpu"), async () => {
  const { frames, warnings } = await project(
    entry(`
      const ref = useRef(null);
      useEffect(() => { const h = delayRender(); (async () => {
        const device = await (await navigator.gpu.requestAdapter()).requestDevice();
        const context = ref.current.getContext("webgpu");
        context.configure({ device, format: navigator.gpu.getPreferredCanvasFormat(), alphaMode: "premultiplied" });
        const encoder = device.createCommandEncoder();
        encoder.beginRenderPass({ colorAttachments: [{ view: context.getCurrentTexture().createView(), loadOp: "clear", storeOp: "store", clearValue: [0, frame / 2, 1, 1] }] }).end();
        device.queue.submit([encoder.finish()]);
        continueRender(h);
      })(); }, [frame]);
      return <canvas ref={ref} width={30} height={20} />;`),
  );
  assert.deepEqual(warnings, []);
  frames.forEach(([f], i) => near(f.at(3, 3), [0, i * 127.5, 255, 255]));
});

const SKIA = ["react", "@shopify/react-native-skia", "canvaskit-wasm"];
const THREE = ["react", "three", "@react-three/fiber", "webgpu", "@napi-rs/canvas"];
test("<ThreeCanvas>: la línea de tiempo y los contextos llegan a la escena, con useFrame, texturas y los colores de WebGL", needs(...THREE), async () => {
  const { frames, warnings } = await project(
    entry(
      `return <Name.Provider value="orange"><ThreeCanvas width={64} height={32} orthographic camera={{ zoom: 1 }}>
        <Sequence from={1} layout="none"><Square x={-24} /></Sequence>
        <Picture />
      </ThreeCanvas></Name.Provider>;`,
      `import { ThreeCanvas } from "@remotion/three";
       import { useFrame, useLoader, useThree } from "@react-three/fiber";
       import * as THREE from "three";
       const Name = React.createContext("red");
       const Square = ({ x }) => {
         const color = React.useContext(Name); const ref = useRef(null); const { width } = useThree((s) => s.size);
         const local = useCurrentFrame();
         useFrame(({ clock }) => { ref.current.position.x = x + Math.round(clock.elapsedTime * 30) + width - 64; });
         return <mesh ref={ref} position={[0, local ? 0 : 8, 0]}><planeGeometry args={[8, 8]} /><meshBasicMaterial color={color} transparent opacity={0.5} toneMapped={false} /></mesh>;
       };
       const Picture = () => { const map = useLoader(THREE.TextureLoader, staticFile("a.svg")); map.colorSpace = THREE.SRGBColorSpace; return <mesh position={[20, 0, 0]}><planeGeometry args={[16, 16]} /><meshBasicMaterial map={map} toneMapped={false} /></mesh>; };`,
    ),
    { "public/a.svg": `<svg xmlns="http://www.w3.org/2000/svg" width="20" height="20"><rect width="20" height="20" fill="#336699"/></svg>` },
  );
  assert.deepEqual(warnings, []);
  assert.deepEqual(frames.map((f) => f.length), [1, 1, 1]);
  near(frames[0][0].at(8, 8), [0, 0, 0, 0]); // la secuencia aún no ha empezado
  near(frames[1][0].at(9, 8), [128, 83, 0, 128]); // #ffa500 al 50 %, mezclado en sRGB
  near(frames[2][0].at(10, 16), [128, 83, 0, 128]);
  near(frames[0][0].at(52, 16), [0x33, 0x66, 0x99, 255]);
});

test("con --scale, Three.js y Skia pintan a la resolución de la salida, y el tamaño que ve la escena no cambia", needs(...THREE, ...SKIA), async () => {
  const { frames, warnings } = await project(
    entry(
      `return <><ThreeCanvas width={64} height={32} orthographic camera={{ zoom: 1 }}><Size /></ThreeCanvas>
        <SkiaCanvas width={40} height={20} colorSpace="srgb"><Rect x={20} y={0} width={20} height={20} color="#ff0000" /></SkiaCanvas>
        <canvas width={10} height={10} ref={(c) => c?.getContext("2d").fillRect(0, 0, 10, 10)} /><Ratio /></>;`,
      `import { ThreeCanvas } from "@remotion/three"; import { useThree } from "@react-three/fiber";
       import { SkiaCanvas } from "@remotion/skia"; import { Rect } from "@shopify/react-native-skia";
       const Size = () => { const { width, height } = useThree((s) => s.size); return <mesh><planeGeometry args={[width / 2, height]} /><meshBasicMaterial color="#00ff00" toneMapped={false} /></mesh>; };
       const Ratio = () => { const ref = useRef(null); useEffect(() => { ref.current.width = 5 * window.devicePixelRatio; ref.current.getContext("2d").fillRect(0, 0, 50, 50); }); return <canvas ref={ref} height={5} style={{ width: 5, height: 5 }} />; };`,
    ),
    {},
    { scale: 2 },
  );
  const [own, ratio, three, skia] = frames[0]; // las cajas de los dos primeros tienen posición: van encima
  assert.deepEqual([three.width, three.height, three.size], [128, 64, [128, 64]]);
  assert.deepEqual([three.at(30, 32)[3], three.at(34, 32), three.at(94, 32), three.at(98, 32)[3]], [0, [0, 255, 0, 255], [0, 255, 0, 255], 0]);
  assert.deepEqual([skia.width, skia.height, skia.size, skia.at(38, 5)[3], skia.at(41, 39)], [80, 40, [80, 40], 0, [255, 0, 0, 255]]);
  assert.deepEqual([own.width, own.size], [10, [20, 20]]); // un <canvas> tiene los píxeles que dice
  assert.deepEqual([ratio.width, ratio.size], [10, [10, 10]]);
  assert.deepEqual(warnings, []);
});

test("un error dentro de <ThreeCanvas> anula el render", needs(...THREE), async () => {
  const code = entry(`return <ThreeCanvas width={64} height={32}><Bad /></ThreeCanvas>;`, `import { ThreeCanvas } from "@remotion/three"; const Bad = () => { throw new Error("algo falla"); };`);
  await assert.rejects(project(code), /algo falla/);
});

test("sin WebGL, lo que está en GLSL avisa y no se pinta", hasGl() ? { skip: "con @kmamal/gl sí se pinta: gl.test.mjs" } : needs(...THREE), async () => {
  const { warnings } = await project(
    entry(
      `return <ThreeCanvas width={64} height={32}><mesh><boxGeometry /><shaderMaterial /></mesh><EffectComposer><Bloom /></EffectComposer></ThreeCanvas>;`,
      `import { ThreeCanvas } from "@remotion/three"; import { EffectComposer, Bloom } from "@react-three/postprocessing";`,
    ),
  );
  assert.equal(new Set(warnings).size, 2);
  assert.match(warnings.join("\n"), /ShaderMaterial \(GLSL shaders\) needs WebGL, from the npm package "@kmamal\/gl"/);
  assert.match(warnings.join("\n"), /the effects of @react-three\/postprocessing are not drawn: .* npm install @kmamal\/gl@next/);
});

const skia = (body, imports = "") => entry(body, `import { SkiaCanvas } from "@remotion/skia"; import { Canvas, Circle, Fill, Group, Image, Rect, Skia, useImage } from "@shopify/react-native-skia"; ${imports}`);

test("<SkiaCanvas>: la línea de tiempo, los contextos y las imágenes llegan a los nodos de Skia", needs(...SKIA), async () => {
  const { frames, warnings } = await project(
    skia(
      `const image = useImage(staticFile("a.png"));
       return <Name.Provider value="#ff0000"><SkiaCanvas width={40} height={20} colorSpace="srgb"><Sequence from={1} layout="none"><Dot /></Sequence>{image && <Image image={image} x={30} y={0} width={10} height={10} fit="fill" />}</SkiaCanvas></Name.Provider>;`,
      `const Name = React.createContext("blue"); const Dot = () => { const frame = useCurrentFrame(); return <Rect x={frame * 10} y={0} width={10} height={20} color={React.useContext(Name)} opacity={0.5} />; };`,
    ),
    { "public/a.png": Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==", "base64") },
  );
  assert.deepEqual(warnings, []);
  const [a, b, c] = frames.map(([f]) => f);
  assert.deepEqual([a.width, a.height, a.premultiplied, a.p3], [40, 20, true, undefined]);
  near(a.at(5, 5), [0, 0, 0, 0]); // la secuencia aún no ha empezado
  near(b.at(5, 5), [128, 0, 0, 128]);
  near(c.at(15, 5), [128, 0, 0, 128]);
  near(c.at(5, 5), [0, 0, 0, 0]);
  assert.ok(a.at(35, 5)[3] > 0, "la imagen está desde el primer fotograma");
});

test("<Canvas> de Skia ocupa lo que le da el layout, y sus colores son de Display P3 si es lo normal en su versión", needs(...SKIA), async () => {
  const { frames } = await project(skia(`return <AbsoluteFill style={{ padding: 50 }}><Canvas style={{ flex: 1 }}><Fill color="lime" /></Canvas></AbsoluteFill>;`));
  const [{ width, height, size, at }] = frames[0];
  assert.deepEqual([width, height, size], [300, 200, [300, 200]]);
  assert.deepEqual(at(299, 199), [0, 255, 0, 255]);
});

test("un error dentro de <SkiaCanvas> anula el render", needs(...SKIA), async () => {
  await assert.rejects(project(skia(`return <SkiaCanvas width={4} height={4}><Bad /></SkiaCanvas>;`, `const Bad = () => { throw new Error("algo falla"); };`)), /algo falla/);
});

test("registerRoot() puede llegar tarde, como con LoadSkia()", async () => {
  const dir = mkdtempSync(join(tmpdir(), "fullgpu-project-"));
  writeFileSync(join(dir, "index.tsx"), `import { Composition, registerRoot } from "remotion"; (async () => { await new Promise((r) => setTimeout(r, 30)); registerRoot(() => <Composition id="A" component={() => null} width={4} height={4} fps={30} durationInFrames={1} />); })();`);
  assert.deepEqual((await loadProject(join(dir, "index.tsx"))).map((c) => c.id), ["A"]);
});

/** Un .riv mínimo: un cuadrado rojo de 100 px que en 1 s va de x = 50 a x = 350 ("move") o de y = 50 a y = 250 ("drop") en una mesa de 400x300. */
function riv() {
  const out = [];
  const uint = (v) => (out.push(v > 127 ? (v & 127) | 128 : v), v > 127 && uint(v >> 7));
  const float = (v) => out.push(...new Uint8Array(new Float32Array([v]).buffer));
  const text = (v) => (uint(v.length), out.push(...Buffer.from(v)));
  const color = (v) => out.push(...new Uint8Array(new Uint32Array([v]).buffer));
  const object = (type, ...props) => (uint(type), props.forEach(([key, write, v]) => (uint(key), write(v))), uint(0));
  const parent = (id) => [5, uint, id];
  out.push(...Buffer.from("RIVE"), 7, 0, 0, 0);
  object(23);
  object(1, [4, text, "Main"], [7, float, 400], [8, float, 300]);
  object(3, parent(0), [13, float, 50], [14, float, 150]);
  object(7, parent(1), [20, float, 100], [21, float, 100]);
  object(20, parent(1));
  object(18, parent(3), [37, color, 0xffff0000]);
  for (const [name, key, from, to] of [["move", 13, 50, 350], ["drop", 14, 50, 250]]) {
    object(31, [55, text, name], [56, uint, 30], [57, uint, 30]);
    object(25, [51, uint, 1]);
    object(26, [53, uint, key]);
    object(30, [67, uint, 0], [68, uint, 1], [70, float, from]);
    object(30, [67, uint, 30], [68, uint, 1], [70, float, to]);
  }
  return Buffer.from(out);
}

const RIVE = ["@rive-app/canvas-advanced", "@napi-rs/canvas"];
const rive = (props, extra = "") => entry(`${extra} return <Sequence from={-15} layout="none"><RemotionRiveCanvas src={staticFile("a.riv")} ${props} /></Sequence>;`, `import { RemotionRiveCanvas } from "@remotion/rive";`);

test("<RemotionRiveCanvas>: cada fotograma está en su segundo de la animación", needs(...RIVE), async () => {
  const files = { "public/a.riv": riv() };
  const { frames, warnings } = await project(rive(`ref={ref} onLoad={(file) => { globalThis.rived = file.artboardCount(); }}`, `const ref = useRef(null); globalThis.riveRef = ref;`), files);
  assert.deepEqual(warnings, []);
  assert.equal(globalThis.rived, 1);
  assert.equal(globalThis.riveRef.current.getArtboard().name, "Main");
  assert.deepEqual([frames[0][0].width, frames[0][0].height, frames[0][0].size], [400, 300, [400, 300]]);
  // Fotograma 15 de 30: el centro va por x = 200; en el 17, por x = 220.
  near(frames[0][0].at(200, 150), [255, 0, 0, 255]);
  near(frames[0][0].at(145, 150), [0, 0, 0, 0]);
  near(frames[0][0].at(265, 150), [0, 0, 0, 0]);
  near(frames[2][0].at(265, 150), [255, 0, 0, 255]);
  near(frames[2][0].at(165, 150), [0, 0, 0, 0]);
  const drop = await project(rive(`animation="drop" style={{ width: 200, height: 150 }}`), files);
  near(drop.frames[0][0].at(50, 150), [255, 0, 0, 255]);
  near(drop.frames[0][0].at(200, 150), [0, 0, 0, 0]);
  assert.deepEqual(drop.frames[0][0].size, [200, 150]);
});

test("<RemotionRiveCanvas>: una animación que no está o un archivo que no es de Rive anulan el render", needs(...RIVE), async () => {
  await assert.rejects(project(rive(`animation="nada"`), { "public/a.riv": riv() }), /a\.riv has no animation "nada"/);
  await assert.rejects(project(rive(""), { "public/a.riv": "hola" }), /is not a Rive file/);
});

test("la curva de curves() pasa por sus puntos, y entre ellos va por donde la de Remotion", () => {
  const points = [[0, 0.1], [0.2, 0.8], [0.5, 0.3], [1, 0.9]];
  const smooth = createCurveSampler(points, "smooth");
  for (const [x, y] of points) assert.ok(Math.abs(smooth(x) - y) < 1e-3, `${x}`);
  // Medidos en un fotograma de Remotion 4.0.552 (8 bits por canal).
  for (const [x, y] of [[26 / 255, 0.694], [77 / 255, 0.631], [115 / 255, 0.353], [153 / 255, 0.286], [204 / 255, 0.51], [242 / 255, 0.796]]) assert.ok(Math.abs(smooth(x) - y) < 0.004, `${x}: ${smooth(x)} no es ${y}`);
  const linear = createCurveSampler(points, "linear");
  assert.ok(Math.abs(linear(0.1) - 0.45) < 1e-9 && Math.abs(linear(0.75) - 0.6) < 1e-9);
  assert.deepEqual([createCurveSampler([[0.2, 0.3], [0.8, 0.6]])(0), createCurveSampler([[0.2, 0.3], [0.8, 0.6]])(1)], [0.3, 0.6]);
});

// Cambia el rojo por el azul en un lienzo 2D y apunta con qué medidas le llaman.
const SWAP = `import { CanvasImage, createEffect, Img, Solid } from "remotion";
const swap = createEffect({ type: "test/swap", label: "swap()", backend: "2d", calculateKey: () => "swap", schema: {},
  validateParams: ({ amount }) => { if (amount < 0) throw new TypeError("amount must not be negative"); },
  setup: () => ((globalThis.fxLog ??= []).push("setup"), {}), cleanup: () => {},
  apply: ({ source, target, width, height, outputWidth, outputHeight }) => {
    globalThis.fxLog.push([width, height, outputWidth, outputHeight]);
    const ctx = target.getContext("2d");
    ctx.clearRect(0, 0, width, height);
    ctx.drawImage(source, 0, 0, width, height);
    const px = ctx.getImageData(0, 0, width, height);
    for (let i = 0; i < px.data.length; i += 4) [px.data[i], px.data[i + 2]] = [px.data[i + 2], px.data[i]];
    ctx.putImageData(px, 0, 0);
  } });`;

test("createEffect(): un efecto 2D pinta sobre <Solid>, se prepara una vez, y apagado no hace nada", needs("@napi-rs/canvas"), async () => {
  globalThis.fxLog = [];
  const { frames, warnings } = await project(entry(`return <AbsoluteFill><Solid width={40} height={20} color="rgb(200, 100, 0)" effects={[swap()]} /><Solid width={40} height={20} color="red" effects={[swap({ disabled: true })]} /></AbsoluteFill>;`, SWAP));
  assert.deepEqual(warnings, []);
  for (const f of frames) {
    assert.equal(f.length, 1); // el apagado es un color liso, sin mapa de bits
    near(f[0].at(20, 10), [0, 100, 200, 255]);
  }
  assert.deepEqual(globalThis.fxLog.filter((l) => l === "setup"), ["setup"]);
  const sized = await project(entry(`return <Solid width={40} height={20} pixelDensity={2} color="red" effects={[swap()]} effectsOutputSize={{ width: 10, height: 5 }} />;`, SWAP));
  assert.deepEqual([globalThis.fxLog.at(-1), sized.frames[0][0].size, sized.frames[0][0].width], [[10, 5, 80, 40], [40, 20], 10]);
  await assert.rejects(project(entry(`return <Solid width={4} height={4} effects={[swap({ amount: -1 })]} />;`, SWAP)), /amount must not be negative/);
});

test("un efecto que solo tiene versión de WebGL avisa de lo que falta, y la imagen sale sin él", hasGl() ? { skip: "con @kmamal/gl sí se pinta: gl.test.mjs" } : needs("@napi-rs/canvas"), async () => {
  const { frames, warnings } = await project(entry(`return <Solid width={40} height={20} color="red" effects={[gl()]} />;`, `import { createEffect, Solid } from "remotion"; const gl = createEffect({ type: "test/gl", label: "gl()", backend: "webgl2", calculateKey: () => "", validateParams() {}, setup() {}, apply() {}, cleanup() {}, schema: {} });`));
  assert.deepEqual(warnings, ['the effect gl() is not drawn: it needs WebGL, from the npm package "@kmamal/gl": npm install @kmamal/gl@next']);
  near(frames[0][0].at(20, 10), [255, 0, 0, 255]);
});

test("los efectos de @remotion/effects se encadenan en la GPU, también con uno 2D en medio", needs("@remotion/effects", "webgpu", "@napi-rs/canvas"), async () => {
  const imports = `${SWAP} import { invert } from "@remotion/effects/invert"; import { grayscale } from "@remotion/effects/grayscale"; import { mirror } from "@remotion/effects/mirror"; import { tile } from "@remotion/effects/tile";`;
  const solid = (effects) => `<Solid width={64} height={32} color="rgb(255, 128, 0)" effects={[${effects}]} />`;
  const { frames, warnings } = await project(entry(`return <AbsoluteFill>${solid("invert()")}${solid("invert(), swap(), invert()")}${solid("grayscale()")}${solid("tile()")}</AbsoluteFill>;`, imports));
  assert.deepEqual(warnings, []);
  near(frames[2][0].at(32, 16), [0, 127, 255, 255]);
  near(frames[2][1].at(32, 16), [0, 128, 255, 255]);
  const [r, g, b] = frames[2][2].at(32, 16);
  assert.ok(r === g && g === b && r > 100 && r < 200, `${[r, g, b]}`);
  near(frames[2][3].at(32, 16), [255, 128, 0, 255]); // tile() lee la imagen en un lienzo 2D suyo
});
