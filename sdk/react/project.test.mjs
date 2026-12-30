// Tests de extremo a extremo de la capa React: un proyecto TSX de Remotion se empaqueta con esbuild (react y remotion
// apuntan a los módulos propios), se leen sus composiciones y se compila al formato del motor.
import { test } from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { loadProject, reactComposition } from "./project.mjs";
import { startMeasurer } from "./measure.mjs";
import { createElement } from "./react.mjs";
import { Audio, Sequence, useCurrentFrame, Video } from "./remotion.mjs";
import { compile } from "../compose.mjs";
import { sizeReader } from "../media-size.mjs";

const fakeMeasure = async (specs) => specs.map((s) => ({ width: s.text.length * s.fontSize * 0.5, lines: 1, normalLineHeight: s.fontSize * 1.25 }));

const PROJECT = `
import React from "react";
import { AbsoluteFill, Composition, Sequence, registerRoot, useCurrentFrame, interpolate, staticFile } from "remotion";
import { Video } from "@remotion/media";

type Props = { title: string };

const Title: React.FC<Props> = ({ title }) => {
  const frame = useCurrentFrame();
  return (
    <AbsoluteFill style={{ background: "#0B1020", justifyContent: "center", alignItems: "center" }}>
      <h1 style={{ color: "white", fontSize: 80, opacity: interpolate(frame, [0, 10], [0, 1], { extrapolateRight: "clamp" }) }}>{title}</h1>
      <Sequence from={5}>
        <Video src={staticFile("clip.mp4")} muted style={{ width: 320, height: 180, objectFit: "cover" }} />
      </Sequence>
    </AbsoluteFill>
  );
};

export const Root: React.FC = () => (
  <>
    <Composition id="Title" component={Title} durationInFrames={20} fps={30} width={1280} height={720} defaultProps={{ title: "Hola" }} />
  </>
);
registerRoot(Root);
`;

test("loadProject empaqueta un proyecto TSX de Remotion y devuelve sus composiciones", async () => {
  const dir = mkdtempSync(join(tmpdir(), "fullgpu-project-"));
  writeFileSync(join(dir, "index.tsx"), PROJECT);
  const comps = await loadProject(join(dir, "index.tsx"));
  assert.deepEqual(comps.map((c) => [c.id, c.width, c.height, c.fps, c.durationInFrames]), [["Title", 1280, 720, 30, 20]]);

  const warnings = new Set();
  const comp = reactComposition(comps[0], { props: { title: "Adiós" }, measure: fakeMeasure, warn: (m) => warnings.add(m) });
  const out = await compile(comp, { probe: async () => ({ w: 1920, h: 1080 }) });
  assert.equal(out.frames.length, 20);
  assert.deepEqual(out.scene.texts.map((t) => t.text), ["Adiós"]);
  assert.equal(out.scene.texts[0].fontSize, 80);
  const kinds = (f) => out.frames[f].draws.map((d) => d.kind);
  assert.deepEqual(kinds(0), ["shape"]); // el título empieza con opacidad 0
  assert.deepEqual(kinds(12), ["shape", "text", "video"]);
  assert.equal(out.streams[0].file, "clip.mp4");
  assert.equal(out.streams[0].from, 5);
  assert.deepEqual([...warnings], []);
});

test("loadProject no deja su bundle en la carpeta temporal: borra el anterior al cargar otro y el último al salir", () => {
  const dir = mkdtempSync(join(tmpdir(), "fullgpu-project-"));
  writeFileSync(join(dir, "index.tsx"), PROJECT);
  const code = `
    import { readdirSync } from "node:fs";
    import { loadProject } from ${JSON.stringify(new URL("./project.mjs", import.meta.url).href)};
    const left = () => readdirSync(process.env.TMPDIR + "/fullgpu-render").length;
    const counts = [];
    for (let i = 0; i < 3; i++) (await loadProject(${JSON.stringify(join(dir, "index.tsx"))}), counts.push(left()));
    console.log(JSON.stringify(counts));
  `;
  const env = { ...process.env, TMPDIR: dir, TEMP: dir, TMP: dir };
  const r = spawnSync(process.execPath, ["--input-type=module", "-e", code], { env, encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(JSON.parse(r.stdout), [1, 1, 1]);
  assert.deepEqual(readdirSync(join(dir, "fullgpu-render")), []);
});

test("reactComposition avisa de los vídeos nuevos de un fotograma, todos juntos, antes de que el layout pregunte su tamaño", async () => {
  const log = [];
  const at = (from, src) => createElement(Sequence, { key: src, from }, createElement(Video, { src }));
  const component = function V() {
    return [at(0, "a.mp4"), at(0, "b.mp4"), at(2, "c.mp4")];
  };
  const comp = reactComposition({ id: "V", component, width: 100, height: 100, fps: 30, durationInFrames: 4 }, { measure: fakeMeasure, sourceAhead: async (list, authors) => log.push(list, authors), sourceSize: (src) => (log.push(src), { w: 10, h: 10, ratio: 1 }) });
  await compile(comp, { probe: async () => ({ w: 10, h: 10 }) });
  assert.deepEqual(log.splice(1, 1), [new Map([["a.mp4", "V"], ["b.mp4", "V"]])], "y quién los ha escrito");
  assert.deepEqual(log.slice(0, 3), [["a.mp4", "b.mp4"], "a.mp4", "b.mp4"]);
  assert.deepEqual(log.filter(Array.isArray), [["a.mp4", "b.mp4"], ["c.mp4"]]);
});

test("paints() dice si ya ha salido algún lienzo, en la composición o en una copia suya: el reproductor deja de adelantar trabajo", async () => {
  const component = function C() {
    return useCurrentFrame() < 2 ? null : createElement("canvas", { width: 4, height: 4, __media: { paint: () => ({ data: new Uint8Array(64), width: 4, height: 4 }) } });
  };
  const comp = reactComposition({ id: "C", component, width: 100, height: 100, fps: 30, durationInFrames: 4 }, { measure: fakeMeasure });
  const copy = comp.again();
  await compile(copy, { range: [0, 2], bitmaps: null });
  assert.deepEqual([comp.paints(), copy.paints()], [false, false]);
  await compile(copy, { range: [2, 3], bitmaps: null });
  assert.deepEqual([comp.paints(), copy.paints()], [true, true]);
});

test("reactComposition pregunta una sola vez cuánto dura cada archivo con loop", async () => {
  const asked = [];
  const component = () => [createElement(Audio, { key: 1, src: "a.mp3", loop: true }), createElement(Audio, { key: 2, src: "b.mp3" })];
  const comp = reactComposition({ id: "L", component, width: 320, height: 180, fps: 30, durationInFrames: 90 }, { measure: fakeMeasure, sourceDuration: (src) => (asked.push(src), 1) });
  const { audio } = await compile(comp);
  assert.deepEqual(asked, ["a.mp3"]);
  assert.deepEqual(audio.clips.map((c) => [c.file ?? audio.file, c.fromSec]), [["a.mp3", 0], ["b.mp3", 0], ["a.mp3", 1], ["a.mp3", 2]]);
});

/** Proyecto temporal con estos archivos; `index.jsx` es la entrada. Devuelve sus composiciones y su carpeta. */
async function project(files, options) {
  const dir = mkdtempSync(join(tmpdir(), "fullgpu-project-"));
  for (const [name, code] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, name)), { recursive: true });
    writeFileSync(join(dir, name), code);
  }
  return { dir, comps: await loadProject(join(dir, "index.jsx"), { mediaRoot: join(dir, "public"), ...options }) };
}
const pkg = (name, code) => ({ [`node_modules/${name}/package.json`]: JSON.stringify({ name, type: "module", main: "index.js" }), [`node_modules/${name}/index.js`]: code });
const root = (body, more = "") => `import React, { useEffect, useState } from "react";
  import { Composition, registerRoot, useCurrentFrame, staticFile, delayRender, continueRender, getInputProps } from "remotion";
  ${more}
  const Main = (props) => { const frame = useCurrentFrame(); ${body} };
  registerRoot(() => <Composition id="A" component={Main} width={100} height={50} fps={30} durationInFrames={3} />);`;
const compiled = async ({ comps }, { size = { w: 10, h: 10 }, ...options } = {}) => {
  const warnings = [];
  const out = await compile(reactComposition(comps[0], { measure: fakeMeasure, warn: (m) => warnings.push(m), ...options }), { probe: async () => size });
  return { ...out, warnings };
};

test("loadProject empaqueta con un aviso un paquete de Remotion que no conoce, y rechaza los del servidor", async () => {
  const p = await project({
    "index.jsx": root(`return <Thing />;`, `import { Thing } from "@remotion/thing";`),
    ...pkg("@remotion/thing", `import { createElement } from "react"; export const Thing = () => createElement("div", { style: { width: 5, height: 5, backgroundColor: "red" } });`),
  });
  const { warnings, frames } = await compiled(p);
  assert.equal(frames[0].draws.length, 1);
  assert.deepEqual(warnings, ["@remotion/thing is not supported by fullgpu-render: it is used as it is, so it may fail or draw something else"]);
  await assert.rejects(project({ "index.jsx": `import { renderMedia } from "@remotion/renderer";` }), /@remotion\/renderer is not supported.*server/);
});

test("un error dice en qué componente y de qué paquete o archivo sale", async () => {
  const boom = pkg("@remotion/thing", `export const Thing = () => { throw new Error("no canvas"); };`);
  const p = await project({ "index.jsx": root(`return <Thing />;`, `import { Thing } from "@remotion/thing";`), ...boom });
  await assert.rejects(compiled(p), /no canvas \(in <Thing>, from @remotion\/thing\)/);
  await assert.rejects(project({ "index.jsx": `import "@remotion/thing";`, ...pkg("@remotion/thing", `document.title = 1;`) }), /document is not defined \(from @remotion\/thing\)/);
  await assert.rejects(compiled(await project({ "index.jsx": root(`return props.a.b;`) })), /reading 'b'\) \(in <Main>, from .*index\.jsx\)/);
});

test("fetch() y delayRender(): los datos están en todos los fotogramas y se piden una vez", async () => {
  const p = await project(
    {
      "public/data.json": `{"words":["uno","dos","tres"]}`,
      "index.jsx": root(
        `const [data, setData] = useState(null);
         const [handle] = useState(() => delayRender("datos"));
         useEffect(() => { globalThis.asked = (globalThis.asked ?? 0) + 1; fetch(staticFile("data.json")).then((r) => r.json()).then((d) => { setData(d); continueRender(handle); }); }, []);
         return <div>{data ? data.words[frame] + getInputProps().end : "cargando"}</div>;`,
      ),
    },
    { inputProps: { end: "!" } },
  );
  const { scene, warnings } = await compiled(p);
  assert.deepEqual(scene.texts.map((t) => t.text), ["uno!", "dos!", "tres!"]);
  assert.equal(globalThis.asked, 1);
  assert.deepEqual(warnings, []);
});

test("import de un archivo de medios: da su ruta, también fuera de la carpeta de los medios", async () => {
  const p = await project({ "src/a.png": "", "index.jsx": root(`return <img src={a} style={{ width: 5, height: 5 }} />;`, `import a from "./src/a.png";`) });
  const { images } = await compiled(p);
  assert.deepEqual(images.map((i) => i.file), ["../src/a.png"]);
});

test("un LUT puede ser un import, un archivo de public o una data: URL", async () => {
  const cache = process.env.XDG_CACHE_HOME;
  process.env.XDG_CACHE_HOME = mkdtempSync(join(tmpdir(), "fullgpu-cache-"));
  try {
    const p = await project({
      "src/a.cube": "",
      "index.jsx": root(`return [a, staticFile("b c.cube"), { src: "data:text/plain,LUT_1D_SIZE%202", amount: 0.5 }].map((lut, i) => <div key={i} style={{ width: 5, height: 5, background: "red" }} grade={{ lut }} />);`, `import a from "./src/a.cube";`),
    });
    const { images, warnings } = await compiled(p);
    assert.deepEqual(images.slice(0, 2).map((i) => i.file), ["../src/a.cube", "b c.cube"]);
    assert.equal(images.length, 3);
    assert.equal(readFileSync(images[2].file, "utf8"), "LUT_1D_SIZE 2");
    assert.deepEqual(warnings, []);
  } finally {
    if (cache == null) delete process.env.XDG_CACHE_HOME;
    else process.env.XDG_CACHE_HOME = cache;
  }
});

test("lazyComponent se carga antes del primer fotograma", async () => {
  const p = await project({
    "Scene.jsx": `import React from "react"; export default ({ text }) => <div>{text}</div>;`,
    "index.jsx": `import { Composition, registerRoot } from "remotion";
      registerRoot(() => <Composition id="A" lazyComponent={() => import("./Scene.jsx")} defaultProps={{ text: "hola" }} width={100} height={50} fps={30} durationInFrames={2} />);`,
  });
  assert.deepEqual((await compiled(p)).scene.texts.map((t) => t.text), ["hola"]);
});

test("fullgpu-render/matte: el proyecto usa el <Matte> de aquí, con los fotogramas de sus hijos y de lo que deja ver", async () => {
  const p = await project({
    "index.jsx": root(
      `const Now = ({ color }) => { const frame = useCurrentFrame(); return <div style={{ position: "absolute", left: frame, width: 10, height: 10, background: color }} />; };
       return <Matte mode="luma" by={<Sequence from={1}><Now color="lime" /></Sequence>}><Now color="red" /></Matte>;`,
      `import { Sequence } from "remotion"; import { Matte } from "fullgpu-render/matte";`,
    ),
  });
  const { frames } = await compiled(p);
  const [{ matte, draws }] = frames[2].draws;
  assert.deepEqual([matte.luma, matte.draws[0].rect[0], draws[0].rect[0], frames[0].draws.length], [true, 1, 2, 0]);
});

const exe = resolve(fileURLToPath(import.meta.url), "../../../native/target/release/fullgpu-render" + (process.platform === "win32" ? ".exe" : ""));
test("un fondo url() puede ser un import, una data: URL o algo por descargar, y guarda su proporción", async () => {
  const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAIAAAABCAIAAAB7QOjdAAAAD0lEQVR4nGP4z8DAwPAfAAcAAf9+CLHQAAAAAElFTkSuQmCC", "base64"); // 2x1
  const server = createServer((_, res) => res.end(png)).listen(0, "127.0.0.1");
  await once(server, "listening");
  const cache = process.env.XDG_CACHE_HOME;
  process.env.XDG_CACHE_HOME = mkdtempSync(join(tmpdir(), "fullgpu-cache-"));
  try {
    const p = await project({
      "src/a b.png": png,
      "index.jsx": root(
        `const box = (style) => <div style={{ width: 40, height: 40, ...style }} />;
         return <>{box({ background: \`red url("\${a}") no-repeat 0 0 / 20px auto\` })}{box({ backgroundImage: \`linear-gradient(red, blue), url(http://127.0.0.1:${server.address().port}/a.png?x=1)\`, backgroundSize: "cover" })}{box({ backgroundImage: "url(data:image/png;base64,${png.toString("base64")})" })}{box({ background: "red", mask: \`url("\${a}") 0 0 / 40px no-repeat, url(http://127.0.0.1:${server.address().port}/a.png?x=2)\` })}</>;`,
        `import a from "./src/a b.png";`,
      ),
    });
    const { images, frames } = await compiled(p, { sourceSize: sizeReader(join(p.dir, "public")) });
    assert.ok(images.length >= 2 && images.every((i) => !/^(https?|file|data):/.test(i.file)), JSON.stringify(images));
    assert.equal(images[0].file, "../src/a b.png");
    const tiles = JSON.stringify(frames[0]);
    assert.ok(tiles.includes("20,10"), tiles);
    const [{ matte }] = frames[0].draws.slice(-1);
    assert.deepEqual([matte.draws.map((d) => d.kind), matte.draws[1].tile.slice(2)], [["paint", "paint"], [40, 20]], "una máscara, igual");
  } finally {
    server.close();
    if (cache == null) delete process.env.XDG_CACHE_HOME;
    else process.env.XDG_CACHE_HOME = cache;
  }
});

test("startMeasurer mide con el motor (una petición por texto, en orden)", { skip: existsSync(exe) ? false : "motor no compilado (npm run build)" }, async () => {
  const m = startMeasurer(exe);
  try {
    const [a, b] = await m.measure([
      { text: "Hola", fontSize: 40, weight: 400, font: "Segoe UI" },
      { text: "Hola mundo, esto es largo", fontSize: 40, weight: 400, font: "Segoe UI", maxWidth: 150 },
    ]);
    assert.ok(a.width > 40 && a.lines === 1, JSON.stringify(a));
    assert.ok(b.lines >= 2, JSON.stringify(b));
    assert.ok(a.normalLineHeight > 40);
  } finally {
    await m.close();
  }
});

test("loadProject empaqueta @remotion/paths y @remotion/shapes del proyecto, con las piezas de Remotion que usan", async () => {
  const dir = mkdtempSync(join(tmpdir(), "fullgpu-project-"));
  const pkg = (name, code) => {
    mkdirSync(join(dir, "node_modules/@remotion", name), { recursive: true });
    writeFileSync(join(dir, "node_modules/@remotion", name, "package.json"), JSON.stringify({ name: `@remotion/${name}`, type: "module", main: "index.js" }));
    writeFileSync(join(dir, "node_modules/@remotion", name, "index.js"), code);
  };
  pkg("paths", `export const evolvePath = (p) => ({ strokeDasharray: p });`);
  // Lo que hace @remotion/shapes 4.0.552 al cargarse y al pintar.
  pkg("shapes", `
    import { cloneElement, createElement, forwardRef } from "react";
    import { version } from "react-dom";
    import { Freeze, HtmlInCanvas, Interactive, Internals, Sequence } from "remotion";
    export const schema = { ...Interactive.backgroundSchema, ...Interactive.borderSchema, ...Interactive.borderRadiusSchema };
    const Inner = forwardRef(({ radius, effects = [], from, durationInFrames, ...props }, ref) => {
      Internals.useMemoizedEffectDefinitions(effects);
      const svg = createElement("svg", { width: 2 * radius, height: 2 * radius }, createElement("circle", { r: radius, "data-react": version, ref, ...props }));
      if (!Internals.useUnsafeVideoConfig()) return svg;
      const { premountingStyle, freezeFrame, isPremountingOrPostmounting } = Internals.usePremounting({ from: from ?? 0, durationInFrames: Internals.resolveSequenceDuration({ durationInFrames }), style: { overflow: "visible" } });
      return createElement(Freeze, { frame: freezeFrame, active: isPremountingOrPostmounting }, createElement(Sequence, { layout: "none", from, durationInFrames }, cloneElement(svg, { style: premountingStyle })));
    });
    export const Circle = Interactive.withSchema({ Component: Inner, componentName: "<Circle>", schema });`);
  writeFileSync(join(dir, "index.jsx"), `
    import { Circle } from "@remotion/shapes";
    import { evolvePath } from "@remotion/paths";
    import { Composition, registerRoot } from "remotion";
    const Main = () => <><Circle radius={5} {...evolvePath(3)} /><Circle radius={9} from={10} durationInFrames={5} /></>;
    registerRoot(() => <Composition id="A" component={Main} width={100} height={50} fps={30} durationInFrames={30} />);`);
  const [info] = await loadProject(join(dir, "index.jsx"));
  const { svgs, frames } = await compile(reactComposition(info, { measure: fakeMeasure, warn: assert.fail }));
  assert.deepEqual(svgs.map((s) => [s.svg.match(/<circle.*?>/)[0], s.overflow]), [['<circle r="5" stroke-dasharray="3">', true], ['<circle r="9">', true]]);
  assert.deepEqual([9, 10, 14, 15].map((f) => frames[f].draws.length), [1, 2, 2, 1]);
});

test("@remotion/lottie usa el lottie-web del proyecto, y sin él dice cómo instalarlo", async () => {
  const index = root(`return <Lottie animationData={{ fr: 30, ip: 0, op: 3, w: 10, h: 10 }} style={{ width: 20, height: 20 }} />;`, `import { Lottie } from "@remotion/lottie";`);
  const player = `
    (typeof document !== "undefined") && (typeof navigator !== "undefined") && (module.exports = { loadAnimation: ({ container }) => {
      const svg = document.createElementNS("", "svg");
      return { addEventListener: (name, fn) => name === "DOMLoaded" && setTimeout(fn), setupAnimation: () => container.appendChild(svg), goToAndStop: (f) => (svg.textContent = "f" + f) };
    } });`;
  const web = { "node_modules/lottie-web/package.json": JSON.stringify({ name: "lottie-web", main: "build/player/lottie.js" }), "node_modules/lottie-web/build/player/lottie.js": player };
  const { warnings, svgs } = await compiled(await project({ "index.jsx": index, ...web }));
  assert.deepEqual(warnings, []);
  assert.deepEqual(svgs.map((s) => s.svg.replace(/^<svg [^>]*>|<\/svg>$/g, "")), ["f0", "f1", "f2"]);
  await assert.rejects(compiled(await project({ "index.jsx": index })), /needs the lottie-web package: npm install lottie-web \(in <Animation>/);
});

test("@remotion/media-utils junta lo que calcula el paquete del proyecto con las lecturas propias", async () => {
  const index = root(`return <p>{[visualizeAudio(), typeof getAudioData, getAudioData === fake].join(" ")}</p>;`, `import { visualizeAudio, getAudioData, fake } from "@remotion/media-utils"; import { preloadAudio } from "@remotion/preload"; preloadAudio("a.mp3")();`);
  const p = await project({ "index.jsx": index, ...pkg("@remotion/media-utils", `export const visualizeAudio = () => "suyo"; export const getAudioData = () => {}; export const fake = getAudioData;`) });
  const { scene, warnings } = await compiled(p);
  assert.equal(scene.texts[0].text, "suyo function false");
  assert.deepEqual(warnings, []);
  await assert.rejects(project({ "index.jsx": index }), /@remotion\/media-utils is not installed: npm install @remotion\/media-utils/);
});

test("@remotion/animated-emoji es el del proyecto, y sus vídeos conservan la transparencia", async () => {
  const emoji = pkg("@remotion/animated-emoji", `import { OffthreadVideo, staticFile } from "remotion"; import { createElement } from "react"; export const AnimatedEmoji = ({ emoji }) => createElement(OffthreadVideo, { src: staticFile(emoji + "-1x.webm"), transparent: true, style: { width: 90, height: 90 } });`);
  const { streams, warnings } = await compiled(await project({ "index.jsx": root(`return <AnimatedEmoji emoji="smile" />;`, `import { AnimatedEmoji } from "@remotion/animated-emoji";`), ...emoji }, { mediaRoot: tmpdir() }));
  assert.deepEqual([streams.map((s) => [s.file, s.opaque]), warnings], [[["smile-1x.webm", undefined]], []]);
});

test("smooth llega al motor desde cualquier vídeo", async () => {
  const index = root(
    `const v = { src: "smile-1x.webm", playbackRate: 0.25, smooth: true, style: { position: "absolute", width: 10, height: 10 } };
     return <><Media {...v} /><Video {...v} startFrom={3} /><OffthreadVideo {...v} /><Media {...v} smooth={false} /></>;`,
    `import { OffthreadVideo, Video } from "remotion"; import { Video as Media } from "@remotion/media";`,
  );
  const { streams, warnings } = await compiled(await project({ "index.jsx": index }));
  assert.deepEqual(warnings, []);
  assert.deepEqual(streams.map((s) => [s.smooth, s.slack, s.srcStartSec]), [[true, 0.001, 0], [true, undefined, 0.1], [true, undefined, 0], [undefined, undefined, 0.001]]);
});

test("stabilize corrige cualquier vídeo, también congelado, y con efectos dice que no", async () => {
  const file = join(mkdtempSync(join(tmpdir(), "fullgpu-test-")), "v.mkv");
  execFileSync("ffmpeg", ["-v", "error", "-y", "-f", "lavfi", "-i", "testsrc2=s=64x64:r=30:d=0.5", "-c:v", "ffv1", file]);
  const steady = { fps: 30, start: 0, zoom: 1.2, frames: Array.from({ length: 40 }, (_, i) => [i / 100, 0, 0, 1.2]) };
  const index = root(
    `const v = { src: staticFile("v.mkv"), stabilize: steady, style: { position: "absolute", width: 100, height: 100 } };
     return <><Media {...v} /><Video {...v} startFrom={3} /><OffthreadVideo {...v} playbackRate={(f) => 1 + f} /><Freeze frame={5}><Video {...v} /></Freeze></>;`,
    `import { Freeze, OffthreadVideo, Video } from "remotion"; import { Video as Media } from "@remotion/media"; import steady from "./clip.json";`,
  );
  const files = { "clip.json": JSON.stringify(steady), "public/v.mkv": readFileSync(file) };
  const { frames, warnings } = await compiled(await project({ "index.jsx": index, ...files }));
  assert.deepEqual(warnings, []);
  const shown = (draws) => draws.flatMap((d) => (d.draws ? shown(d.draws) : [d]));
  // Un vídeo cuadrado de 100 px, ampliado a 120 y movido un píxel por cada fotograma.
  const moved = shown(frames[0].draws).map((d) => d.quad ?? d.rect).map(([x, , w]) => [Math.round(x + 10), Math.round(w)]);
  assert.deepEqual(moved, [[0, 120], [3, 120], [0, 120], [5, 120]]);

  const treated = root(
    `return <Video src={staticFile("v.mkv")} stabilize={steady} effects={[invert()]} style={{ position: "absolute", width: 100, height: 100 }} />;`,
    `import { createEffect } from "remotion"; import { Video } from "@remotion/media"; import steady from "./clip.json";
     const invert = createEffect({ type: "invert", label: "invert()", backend: "2d", setup: () => null, apply: () => {}, calculateKey: () => "", cleanup() {}, validateParams() {} });`,
  );
  const { warnings: said } = await compiled(await project({ "index.jsx": treated, ...files }));
  assert.ok(said.includes("stabilize does nothing in a <Video> with effects: put the effects on a video that fullgpu stabilize has already written"), said.join());
});

test("reframe elige el trozo de cualquier vídeo, también congelado, y con efectos dice que no", async () => {
  const file = join(mkdtempSync(join(tmpdir(), "fullgpu-test-")), "v.mkv");
  execFileSync("ffmpeg", ["-v", "error", "-y", "-f", "lavfi", "-i", "testsrc2=s=128x64:r=30:d=0.5", "-c:v", "ffv1", file]);
  const crop = { fps: 30, start: 0, aspect: 1, frames: Array.from({ length: 40 }, (_, i) => [0.3 + i / 100, 0.5]) };
  const files = { "clip.json": JSON.stringify(crop), "public/v.mkv": readFileSync(file) };
  const index = root(
    `const v = { src: staticFile("v.mkv"), reframe: crop, style: { position: "absolute", width: 100, height: 100 } };
     return <><Media {...v} /><Video {...v} startFrom={3} /><Freeze frame={5}><Video {...v} /></Freeze></>;`,
    `import { Freeze, Video } from "remotion"; import { Video as Media } from "@remotion/media"; import crop from "./clip.json";`,
  );
  const { frames, warnings } = await compiled(await project({ "index.jsx": index, ...files }), { size: { w: 128, h: 64 }, sourceSize: () => ({ w: 128, h: 64, ratio: 2 }) });
  assert.deepEqual(warnings, []);
  const shown = (draws) => draws.flatMap((d) => (d.draws ? shown(d.draws) : [d]));
  // La mitad del ancho, desde un 5 % y una centésima más por fotograma.
  const [first, second, still] = shown(frames[0].draws);
  assert.deepEqual([first, second].map((d) => [d.quad, d.uv.map((v) => Math.round(v * 100))]), [0, 3].map((n) => [[0, 0, 100, 100], [5 + n, 0, 55 + n, 100]]));
  // El congelado es una imagen de 200 x 100 detrás de la misma caja.
  assert.deepEqual([still.kind, still.rect, still.tile], ["paint", [0, 0, 100, 100], [-20, 0, 200, 100]]);

  const treated = root(
    `return <Video src={staticFile("v.mkv")} reframe={crop} effects={[invert()]} style={{ position: "absolute", width: 100, height: 100 }} />;`,
    `import { createEffect } from "remotion"; import { Video } from "@remotion/media"; import crop from "./clip.json";
     const invert = createEffect({ type: "invert", label: "invert()", backend: "2d", setup: () => null, apply: () => {}, calculateKey: () => "", cleanup() {}, validateParams() {} });`,
  );
  const { warnings: said } = await compiled(await project({ "index.jsx": treated, ...files }));
  assert.ok(said.includes("reframe does nothing in a <Video> with effects: put the effects on a video that fullgpu reframe has already written"), said.join());
});

test("<Tracked> pega lo suyo a lo que se ha seguido, con el sitio, el tiempo y el trozo de su vídeo", async () => {
  const file = join(mkdtempSync(join(tmpdir(), "fullgpu-test-")), "v.mkv");
  execFileSync("ffmpeg", ["-v", "error", "-y", "-f", "lavfi", "-i", "testsrc2=s=128x64:r=30:d=0.5", "-c:v", "ffv1", file]);
  const paths = { fps: 30, start: 0, width: 128, height: 64, frames: 40, tracks: [
    { kind: "box", name: "ball", from: 0, size: [32, 16], frames: Array.from({ length: 40 }, (_, i) => [0.5 + i / 128, 0.5, 1, 0]) },
    { kind: "face", from: 5, size: [8, 8], frames: [[0.25, 0.5, 2, 0]] },
  ] };
  const crop = { fps: 30, start: 0, aspect: 1, frames: Array.from({ length: 40 }, () => [0.75, 0.5]) };
  const files = { "paths.json": JSON.stringify(paths), "crop.json": JSON.stringify(crop), "public/v.mkv": readFileSync(file) };
  const index = root(
    `const v = { src: staticFile("v.mkv"), by: paths, style: { position: "absolute", left: 10, top: 20, width: 256, height: 128 } };
     const dot = <div style={{ position: "absolute", left: "50%", top: 0, width: 4, height: "100%", background: "red" }} />;
     const full = { src: v.src, style: { width: 64, height: 32, objectFit: "fill" } };
     return <>
       <Tracked {...v} only="ball">{dot}</Tracked>
       <Tracked {...v} trimBefore={5}>{(t) => <div style={{ width: t.width, height: 2, background: t.kind === "face" ? "blue" : "lime" }} />}</Tracked>
       <Freeze frame={5}><Tracked {...v} only="face">{dot}</Tracked></Freeze>
       <Sequence from={0} durationInFrames={1}><Tracked {...v} only="ball" playbackRate={(f) => 1 + f} reframe={crop} style={{ position: "absolute", width: 128, height: 128 }}>{dot}</Tracked></Sequence>
       <Tracked {...v} only="nobody">{dot}</Tracked>
       <AbsoluteFill><Video {...full} /><Tracked {...full} by={paths} only="ball">{dot}</Tracked></AbsoluteFill>
     </>;`,
    `import { AbsoluteFill, Freeze, Sequence, Video } from "remotion"; import { Tracked } from "fullgpu-render/track"; import paths from "./paths.json"; import crop from "./crop.json";`,
  );
  const { frames, warnings, streams } = await compiled(await project({ "index.jsx": index, ...files }));
  assert.deepEqual([warnings, streams.length], [[], 1]);
  const shown = (draws) => draws.flatMap((d) => (d.draws ? shown(d.draws) : [d]));
  // El vídeo se ve al doble. La bola va de (48, 24) a (80, 40) del vídeo; su raya empieza en el medio y mide 4 px de los suyos.
  assert.deepEqual(shown(frames[0].draws).map((d) => d.quad ?? d.rect), [
    [10 + 128, 20 + 48, 8, 32],
    [10 + 96 + 10, 20 + 48, 64, 4],
    [10 + 64 - 16, 20 + 64 - 16, 32, 8],
    [10 + 64, 20 + 64 - 16, 16, 32],
    [-128 + 128, 48, 8, 32],
    // Encima de su vídeo, aunque los dos estén en el flujo.
    [0, 0, 64, 32],
    [32, 12, 2, 8],
  ]);
  const wrong = root(`return <Tracked src={staticFile("v.mkv")} by="paths.json" style={{ width: 10, height: 10 }}>x</Tracked>;`, `import { Tracked } from "fullgpu-render/track";`);
  await assert.rejects(async () => compiled(await project({ "index.jsx": wrong, ...files })), /by takes the contents of the \.json that "fullgpu track" writes/);
});

test("@remotion/media-parser lee del disco lo que da staticFile(), y las URL como siempre", async () => {
  const index = root(`return <p>{typeof other} {seen.join(" | ")}</p>;`, `import { parseMedia, downloadAndParseMedia, other } from "@remotion/media-parser";
    const seen = [];
    await parseMedia({ src: staticFile("a b.mp4") }).then((r) => seen.push(r));
    await parseMedia({ src: "https://x.test/a.mp4" }).then((r) => seen.push(r));
    await parseMedia({ src: staticFile("a.mp4"), reader: "suyo" }).then((r) => seen.push(r));
    await downloadAndParseMedia({ src: staticFile("a.mp4") }).then((r) => seen.push(r));`);
  const parser = pkg("@remotion/media-parser", `const show = async ({ src, reader }) => [reader, src.replace(/.*fullgpu-project-[^/]*/, "")].join(" "); export const parseMedia = show; export const downloadAndParseMedia = show; export const other = 1;`);
  const { scene, warnings } = await compiled(await project({ "index.jsx": index, ...parser, "node_modules/@remotion/media-parser/universal.js": `export const universalReader = "disco";` }, { mediaRoot: tmpdir() }));
  assert.equal(scene.texts[0].text, `number disco ${tmpdir()}/a b.mp4 | https://x.test/a.mp4 | suyo ${tmpdir()}/a.mp4 | disco ${tmpdir()}/a.mp4`.replaceAll("|  ", "| "));
  assert.deepEqual(warnings, []);
  await assert.rejects(project({ "index.jsx": index }), /@remotion\/media-parser is not installed: npm install @remotion\/media-parser/);
});

test("useGsapTimeline() usa el gsap del proyecto, con el DOM de gsap.mjs, y sin él dice cómo instalarlo", async () => {
  const index = root(`const ref = useGsapTimeline(({ timeline }) => { timeline.go("p"); }); return <div ref={ref}><p>hola</p></div>;`, `import { useGsapTimeline } from "@remotion/gsap";`);
  const gsap = `const timeline = () => { let found = []; return { call() {}, kill() {}, getChildren: () => [], go: (s) => (found = document.querySelectorAll(s)), totalTime: (t) => found.forEach((e) => (e.style.fontSize = 10 + t * 30 + "px")) }; };
    export const gsap = typeof window === "undefined" ? null : { timeline, globalTimeline: { getChildren: () => [] }, utils: { selector: () => null } };`;
  const { scene, warnings } = await compiled(await project({ "index.jsx": index, ...pkg("gsap", gsap) }));
  assert.deepEqual([scene.texts.map((t) => t.fontSize), warnings], [[10, 11, 12], []]);
  await assert.rejects(compiled(await project({ "index.jsx": index })), /needs the gsap package: npm install gsap/);
});

test("los paquetes que pintan con WebGL no impiden cargar el proyecto: avisan de lo que falta", async () => {
  const index = root(
    `return <div><p>hola</p><LightLeak seed={1} /><Solid width={10} height={10} color="red" effects={[blur({ radius: 2 }), starburst({})]} /></div>;`,
    `import { LightLeak } from "@remotion/light-leaks"; import { blur } from "@remotion/effects/blur"; import { starburst } from "@remotion/effects/starburst"; import { Solid } from "remotion";`,
  );
  const { scene, warnings } = await compiled(await project({ "index.jsx": index }));
  assert.equal(scene.texts[0].text, "hola");
  assert.deepEqual([...new Set(warnings.map((w) => w.slice(0, 28)))].sort(), ["<LightLeak> is drawn with fu", "the effect blur() needs the ", "the effect starburst() needs"]);
});
