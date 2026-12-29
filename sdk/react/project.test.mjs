// Tests de extremo a extremo de la capa React: un proyecto TSX de Remotion se empaqueta con esbuild (react y remotion
// apuntan a los módulos propios), se leen sus composiciones y se compila al formato del motor.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { loadProject, reactComposition } from "./project.mjs";
import { startMeasurer } from "./measure.mjs";
import { createElement } from "./react.mjs";
import { Audio, Sequence, Video } from "./remotion.mjs";
import { compile } from "../compose.mjs";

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

test("reactComposition pregunta una sola vez cuánto dura cada archivo con loop", async () => {
  const asked = [];
  const component = () => [createElement(Audio, { key: 1, src: "a.mp3", loop: true }), createElement(Audio, { key: 2, src: "b.mp3" })];
  const comp = reactComposition({ id: "L", component, width: 320, height: 180, fps: 30, durationInFrames: 90 }, { measure: fakeMeasure, sourceDuration: (src) => (asked.push(src), 1) });
  const { audio } = await compile(comp);
  assert.deepEqual(asked, ["a.mp3"]);
  assert.deepEqual(audio.clips.map((c) => [c.file ?? audio.file, c.fromSec]), [["a.mp3", 0], ["b.mp3", 0], ["a.mp3", 1], ["a.mp3", 2]]);
});

test("loadProject explica qué paquete de Remotion no está soportado", async () => {
  const dir = mkdtempSync(join(tmpdir(), "fullgpu-project-"));
  writeFileSync(join(dir, "index.tsx"), `import { LightLeak } from "@remotion/light-leaks";\nconsole.log(LightLeak);`);
  await assert.rejects(loadProject(join(dir, "index.tsx")), /@remotion\/light-leaks is not supported/);
});

const exe = resolve(fileURLToPath(import.meta.url), "../../../native/target/release/fullgpu-render" + (process.platform === "win32" ? ".exe" : ""));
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
