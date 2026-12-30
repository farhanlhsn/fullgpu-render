// Los paquetes de Remotion en una página: un proyecto con una composición por paquete, hecho con `fullgpu bundle` y pintado en un
// navegador de verdad. Necesita FULLGPU_CHROME (ver tools/chrome.mjs); sin él, se salta.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { bundle } from "../../sdk/bundle.mjs";
import { CHROME, launchChrome, serveFolders } from "../../tools/chrome.mjs";

/** Un GIF de 1x1 con dos fotogramas de 100 ms: rojo y azul. */
const pixel = (code) => [0x21, 0xf9, 4, 0, 10, 0, 0, 0, 0x2c, 0, 0, 0, 0, 1, 0, 1, 0, 0, 2, 2, code, 1, 0];
const GIF = Buffer.from([...Buffer.from("GIF89a"), 1, 0, 1, 0, 0x80, 0, 0, 255, 0, 0, 0, 0, 255, 0x21, 0xff, 11, ...Buffer.from("NETSCAPE2.0"), 3, 1, 0, 0, 0, ...pixel(0x44), ...pixel(0x4c), 0x3b]);

/** Un WAV de un segundo, mono a 8 kHz, siempre a 0,5. */
function wav() {
  const [rate, data] = [8000, Buffer.alloc(16000)];
  for (let i = 0; i < rate; i++) data.writeInt16LE(16384, i * 2);
  const head = Buffer.alloc(44);
  head.write("RIFF"), head.writeUInt32LE(36 + data.length, 4), head.write("WAVEfmt ", 8), head.writeUInt32LE(16, 16);
  head.writeUInt16LE(1, 20), head.writeUInt16LE(1, 22), head.writeUInt32LE(rate, 24), head.writeUInt32LE(rate * 2, 28);
  head.writeUInt16LE(2, 32), head.writeUInt16LE(16, 34), head.write("data", 36), head.writeUInt32LE(data.length, 40);
  return Buffer.concat([head, data]);
}

const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==", "base64");
const FILES = {
  "public/data.json": '{"color":"#008000"}',
  "public/a.gif": GIF,
  "public/a.wav": wav(),
  "photo.png": PNG,
  "public/dot.png": PNG,
  // Los dos paquetes que se usan tal como los tiene el proyecto, en lo mínimo.
  "node_modules/@remotion/media-utils/package.json": '{"name":"@remotion/media-utils","type":"module","main":"index.js"}',
  "node_modules/@remotion/media-utils/index.js": "export const visualizeAudio = ({ audioData }) => [audioData.channelWaveforms[0][100]]; export const useAudioData = () => { throw new Error('el del navegador'); };",
  "node_modules/lottie-web/package.json": '{"name":"lottie-web","main":"build/player/lottie.js"}',
  "node_modules/lottie-web/build/player/lottie.js": `(typeof navigator !== "undefined") && (module.exports = { loadAnimation: ({ container }) => {
    const [svg, rect] = ["svg", "rect"].map((name) => document.createElementNS("http://www.w3.org/2000/svg", name));
    svg.setAttribute("viewBox", "0 0 80 40"), rect.setAttribute("height", "40"), svg.appendChild(rect);
    return { addEventListener: (name, fn) => name === "DOMLoaded" && setTimeout(fn), setupAnimation: () => container.appendChild(svg), goToAndStop: (f) => (rect.setAttribute("width", 10 * f), rect.setAttribute("fill", "#ff0000")) };
  } });
  eval("0");`,
  "index.jsx": `
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { AbsoluteFill, AnimatedImage, Composition, HtmlInCanvas, Img, Solid, continueRender, createEffect, delayRender, getStaticFiles, registerRoot, staticFile, useCurrentFrame } from "remotion";
import { TransitionSeries, linearTiming, makeHtmlInCanvasPresentation } from "@remotion/transitions";
import { blurSlide } from "@remotion/transitions/blur-slide";
import { slide } from "@remotion/transitions/slide";
import { ripple } from "@remotion/transitions/ripple";
import { Trail } from "@remotion/motion-blur";
import { fitText, measureText } from "@remotion/layout-utils";
import { Gif } from "@remotion/gif";
import { Lottie } from "@remotion/lottie";
import { getAudioDurationInSeconds, useAudioData, visualizeAudio } from "@remotion/media-utils";
import { preloadImage } from "@remotion/preload";
import { LightLeak } from "@remotion/light-leaks";
import { blur } from "@remotion/effects/blur";
import { Matte } from "fullgpu-render/matte";
import photo from "./photo.png";

preloadImage(photo)();
const Box = ({ left = 0, width = 80, color }) => <div style={{ position: "absolute", left, top: 0, width, height: 40, backgroundColor: color }} />;

/** Espera a que acabe \`load\` y da su resultado. */
const useLoaded = (load) => {
  const [value, setValue] = useState(null);
  const [handle] = useState(() => delayRender());
  useEffect(() => { load().then((v) => (setValue(v), continueRender(handle))); }, []);
  return value;
};
const Data = () => { const data = useLoaded(() => fetch(staticFile("data.json")).then((r) => r.json())); return data && <Box color={data.color} />; };
const Transitions = () => <TransitionSeries>
  <TransitionSeries.Sequence durationInFrames={10}><Box color="#ff0000" /></TransitionSeries.Sequence>
  <TransitionSeries.Transition presentation={slide({ direction: "from-left" })} timing={linearTiming({ durationInFrames: 4 })} />
  <TransitionSeries.Sequence durationInFrames={10}><Box color="#0000ff" /></TransitionSeries.Sequence>
</TransitionSeries>;
const Shader = () => <TransitionSeries>
  <TransitionSeries.Sequence durationInFrames={10}><Box color="#ff0000" /></TransitionSeries.Sequence>
  <TransitionSeries.Transition presentation={ripple()} timing={linearTiming({ durationInFrames: 4 })} />
  <TransitionSeries.Sequence durationInFrames={10}><Box color="#0000ff" /></TransitionSeries.Sequence>
</TransitionSeries>;
const Moving = () => <Box left={useCurrentFrame() * 40} width={40} color="#ffffff" />;
const Blur = () => <Trail layers={2} lagInFrames={1} trailOpacity={1}><Moving /></Trail>;
const Layout = () => { const text = { text: "Hola", fontFamily: "monospace" }; return <Box width={measureText({ ...text, ...fitText({ ...text, withinWidth: 40 }) }).width} color="#ff0000" />; };
const Gifs = () => <><Gif src={staticFile("a.gif")} width={40} height={40} /><AnimatedImage src={staticFile("a.gif")} width={40} height={40} style={{ position: "absolute", left: 40, top: 0 }} /></>;
const Lotties = () => <Lottie animationData={{ fr: 30, ip: 0, op: 20, w: 80, h: 40 }} style={{ width: 80, height: 40 }} />;
const Sound = () => {
  const audioData = useAudioData(staticFile("a.wav"));
  const seconds = useLoaded(() => getAudioDurationInSeconds(staticFile("a.wav")));
  return audioData && <Box width={Math.round(80 * seconds * visualizeAudio({ audioData })[0])} color="#ff0000" />;
};
const Imported = () => <Img src={photo} style={{ width: 80, height: 40 }} />;
const Missing = () => <><LightLeak /><Solid width={80} height={40} color={getStaticFiles().length ? "#ffffff" : "#00ff00"} effects={[blur({ radius: 2 })]} /></>;

/** Un <canvas> que pinta el proyecto, y uno de sus efectos. */
const Canvas = () => {
  const [ref, frame] = [useRef(null), useCurrentFrame()];
  useLayoutEffect(() => { const c = ref.current.getContext("2d"); c.fillStyle = "#ff0000"; c.clearRect(0, 0, 80, 40); c.fillRect(0, 0, frame * 10, 40); }, [frame]);
  return <canvas ref={ref} width={80} height={40} />;
};
const invert = createEffect({ type: "invert", label: "invert()", backend: "2d", setup: (to) => to.getContext("2d"), calculateKey: () => "", cleanup() {}, validateParams() {},
  apply: ({ source, state: c, width, height }) => { Object.assign(c, { globalCompositeOperation: "copy" }).drawImage(source, 0, 0, width, height); Object.assign(c, { globalCompositeOperation: "difference", fillStyle: "white" }).fillRect(0, 0, width, height); } });
const Effect = () => <Solid width={80} height={40} color="#ffff00" effects={[invert()]} />;
const Css = () => <AbsoluteFill style={{ backgroundImage: "url(imported.png), linear-gradient(90deg, #ff0000 50%, #0000ff 50%)".replace("url(imported.png)", "url(" + staticFile("dot.png") + ")"), backgroundSize: "20px 40px, auto", backgroundRepeat: "no-repeat, repeat" }} />;

/** Uno de WebGL, que solo pinta un lado: el otro en el primer fotograma. */
const Gl = () => {
  const [ref, frame] = [useRef(null), useCurrentFrame()];
  useLayoutEffect(() => { const gl = ref.current.getContext("webgl"); gl.enable(gl.SCISSOR_TEST); gl.scissor(frame ? 40 : 0, 0, 40, 40); gl.clearColor(0, 1, 0, 1); gl.clear(gl.COLOR_BUFFER_BIT); }, [frame]);
  return <canvas ref={ref} width={80} height={40} />;
};

// HTML que pasa por un lienzo.
const Half = () => <><Box color="#ff0000" /><Box width={useCurrentFrame() * 10} color="#0000ff" /></>;
const HtmlFx = () => <HtmlInCanvas width={80} height={40} effects={[invert()]}><Half /></HtmlInCanvas>;
const Paint = () => <HtmlInCanvas width={80} height={40} onPaint={({ canvas, elementImage }) => { const c = canvas.getContext("2d"); c.clearRect(0, 0, 80, 40); c.drawElementImage(elementImage, 40, 0); }}><Half /></HtmlInCanvas>;
const lanes = makeHtmlInCanvasPresentation((canvas) => {
  const gl = canvas.getContext("webgl2", { antialias: false }); // blitFramebuffer() no pinta en uno con varias muestras
  const [p, on] = [gl.createProgram(), gl.createFramebuffer()];
  return { cleanup() {}, clear: () => gl.clear(gl.COLOR_BUFFER_BIT), draw({ prevImage, nextImage, width, height, time }) {
    [nextImage, prevImage].forEach((image, i) => {
      if (!image) return;
      gl.bindTexture(gl.TEXTURE_2D, gl.createTexture());
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, image);
      gl.bindFramebuffer(gl.READ_FRAMEBUFFER, on);
      gl.framebufferTexture2D(gl.READ_FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, gl.getParameter(gl.TEXTURE_BINDING_2D), 0);
      const x = i ? 0 : Math.round(width * time);
      gl.blitFramebuffer(x, 0, i && nextImage ? Math.round(width * time) : width, height, x, 0, i && nextImage ? Math.round(width * time) : width, height, gl.COLOR_BUFFER_BIT, gl.NEAREST);
    });
  } };
});
const both = (presentation) => () => <TransitionSeries>
  <TransitionSeries.Sequence durationInFrames={10}><Box color="#ff0000" /></TransitionSeries.Sequence>
  <TransitionSeries.Transition presentation={presentation} timing={linearTiming({ durationInFrames: 4 })} />
  <TransitionSeries.Sequence durationInFrames={10}><Box color="#0000ff" /></TransitionSeries.Sequence>
</TransitionSeries>;
const [Custom, Whip, RippleFx] = [lanes({}), blurSlide(), ripple({ effects: [invert()] })].map(both);

const Matted = () => <><Matte by={<Box width={useCurrentFrame() * 10} color="#ffffff" />} mode="luma" style={{ width: 50, background: "#0000ff" }} />
  <div style={{ position: "absolute", left: 50, width: 30, height: 40, background: "#ff0000", mask: "url(" + staticFile("dot.png") + ")" }} /></>;

const all = { Matted, Gl, HtmlFx, Paint, Custom, Whip, RippleFx, Data, Transitions, Shader, Blur, Layout, Gifs, Lotties, Sound, Imported, Canvas, Effect, Css, Missing };
registerRoot(() => <>{Object.entries(all).map(([id, component]) => <Composition key={id} id={id} component={component} width={80} height={40} fps={30} durationInFrames={16} />)}</>);`,
};

const PAGE = `<!doctype html><meta charset="utf-8"><body style="margin:0"><script type="module">
  import { compositions, base, Player } from "./player.js";
  /** Los colores de unos puntos de un fotograma, y los avisos y errores que ha dado. */
  window.look = async (id, frame, points) => {
    const said = [];
    const canvas = document.body.appendChild(document.createElement("canvas"));
    const player = new Player(canvas, { base, resolution: 1 });
    player.addEventListener("warning", ({ detail }) => said.push(detail.message));
    player.addEventListener("error", ({ detail }) => said.push(detail.error.message));
    await player.load(compositions.find((c) => c.id === id));
    await player.show(frame);
    const copy = Object.assign(document.createElement("canvas"), { width: 80, height: 40 }).getContext("2d");
    copy.drawImage(canvas, 0, 0, 80, 40);
    const colors = points.map((x) => [...copy.getImageData(x, 20, 1, 1).data].slice(0, 3));
    player.destroy();
    canvas.remove();
    return { colors, said };
  };
</script>`;

const [RED, GREEN, BLUE, BLACK] = [[255, 0, 0], [0, 255, 0], [0, 0, 255], [0, 0, 0]];
// Con holgura: hay navegadores que cambian un poco los colores que se leen de un canvas.
const near = (got, want) => got.length === want.length && got.every((c, i) => c.every((v, j) => Math.abs(v - want[i][j]) <= 3));

test("cada paquete de Remotion pinta en una página lo mismo que al renderizar, o avisa", { skip: !CHROME && "necesita FULLGPU_CHROME", timeout: 90000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "fullgpu-packages-"));
  for (const [name, content] of Object.entries(FILES)) {
    mkdirSync(dirname(join(dir, name)), { recursive: true });
    writeFileSync(join(dir, name), content);
  }
  const { result } = await bundle({ entry: join(dir, "index.jsx"), ids: [], out: join(dir, "web"), mediaRoot: join(dir, "public"), minify: false });
  assert.deepEqual(result.assets.map((a) => a.replace(/-[0-9a-f]{8}\./, "-*.")), ["a.gif", "a.wav", "data.json", "dot.png", "imported/photo-*.png"]);
  writeFileSync(join(dir, "web/test.html"), PAGE);
  const server = await serveFolders({ "/": join(dir, "web") });
  const chrome = await launchChrome();
  try {
    const page = await chrome.open(`${server.url}/test.html`, { width: 400, height: 300 });
    for (let i = 0; i < 100 && !(await page.evaluate("!!window.look")); i++) await new Promise((r) => setTimeout(r, 50));
    const look = (...args) => page.evaluate(`look(...${JSON.stringify(args)})`);
    for (const [id, frame, points, want] of [
      ["Data", 5, [40], [[0, 128, 0]]],
      ["Transitions", 2, [10, 70], [RED, RED]],
      ["Transitions", 8, [10, 70], [BLUE, RED]],
      ["Transitions", 12, [10, 70], [BLUE, BLUE]],
      ["Shader", 8, [10, 70], [[174, 0, 81], [174, 0, 81]]],
      ["Layout", 0, [36, 44], [RED, BLACK]],
      ["Gifs", 1, [20, 60], [RED, RED]],
      ["Gifs", 4, [20, 60], [BLUE, BLUE]],
      ["Lotties", 4, [36, 44], [RED, BLACK]],
      ["Sound", 0, [36, 44], [RED, BLACK]],
      ["Blur", 1, [20, 60], [[128, 128, 128], [255, 255, 255]]],
      ["Imported", 0, [40], [[0, 128, 0]]], // el PNG es verde al 50 %
      ["Canvas", 4, [36, 44], [RED, BLACK]],
      ["Effect", 0, [40], [BLUE]],
      ["Css", 0, [10, 30, 60], [[128, 128, 0], RED, BLUE]],
      ["Matted", 3, [20, 36, 60], [BLUE, BLACK, [128, 0, 0]]],
      ["Gl", 4, [20, 60], [BLACK, GREEN]],
      ["HtmlFx", 4, [36, 44], [[255, 255, 0], [0, 255, 255]]],
      ["Paint", 2, [36, 44, 66], [BLACK, BLUE, RED]],
      ["Custom", 2, [10, 70], [RED, RED]],
      ["Custom", 8, [36, 44], [BLUE, RED]],
      ["Custom", 12, [10, 70], [BLUE, BLUE]],
      ["Whip", 8, [10, 70], [[128, 0, 128], [128, 0, 128]]],
      ["RippleFx", 8, [10, 70], [[81, 255, 174], [81, 255, 174]]],
    ]) {
      const { colors, said } = await look(id, frame, points);
      assert.ok(near(colors, want), `${id} ${frame}: ${JSON.stringify(colors)}`);
      assert.deepEqual(said, [], id);
    }
    const missing = await look("Missing", 0, [40]);
    assert.ok(near(missing.colors, [GREEN]), JSON.stringify(missing));
    assert.match(missing.said.join("\n"), /getStaticFiles\(\) is empty in a browser/);
    assert.match(missing.said.join("\n"), /<LightLeak> is drawn with fullgpu-render's own pattern/);
  } finally {
    await chrome.close();
    await server.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
