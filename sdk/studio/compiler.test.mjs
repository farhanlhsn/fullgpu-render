// Tests del hilo que calcula: carga de proyectos de los dos tipos, fotogramas, repaso, sonido y proyectos que se portan mal.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync, mkdirSync, realpathSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { bitmapStore } from "../bitmap.mjs";
import { compile } from "../compose.mjs";
import { findPackage, setProjectDir } from "../react/optional.mjs";
import { loadProject, reactComposition } from "../react/project.mjs";
import { startCompiler } from "./compiler.mjs";

const SDK = fileURLToPath(new URL("../index.mjs", import.meta.url));
const measure = async (specs) => specs.map((s) => ({ width: s.text.length * s.fontSize * 0.5, lines: 1, normalLineHeight: s.fontSize * 1.25, height: s.fontSize * 1.25, baseline: s.fontSize }));
const dir = realpathSync(mkdtempSync(join(tmpdir(), "fullgpu-studio-")));
mkdirSync(join(dir, "public"));
const write = (name, text) => (writeFileSync(join(dir, name), text), join(dir, name));

/** Un proyecto cargado, con lo que ha ido contando. */
async function open(entry, t, options = {}) {
  const events = [];
  const waiting = [];
  const c = startCompiler({ entry, mediaRoot: { sdk: join(dir, "public"), react: join(dir, "public") }, measure, ...options, on: (e) => {
    events.push(e);
    for (const w of [...waiting]) if (w.match(e)) (waiting.splice(waiting.indexOf(w), 1), w.ok(e));
  } });
  t.after(() => c.close());
  const until = (match) => events.find(match) ?? new Promise((ok) => waiting.push({ match, ok }));
  return { ...c, events, until };
}

const REMOTION = `
import { AbsoluteFill, Audio, Composition, Folder, Sequence, Still, registerRoot, useCurrentFrame } from "remotion";
import { LABEL } from "./label";
const Title = ({ title, size }: { title: string; size: number }) => {
  const frame = useCurrentFrame();
  if (frame === 7 && title === "roto") throw new Error("siete");
  return <AbsoluteFill style={{ background: "#123" }}><Sequence from={5} name="Late"><h1 style={{ fontSize: size, writingMode: "tb" } as any}>{title + LABEL}</h1></Sequence></AbsoluteFill>;
};
registerRoot(() => <>
  <Folder name="Shorts"><Folder name="Old"><Composition id="A" component={Title} durationInFrames={20} fps={10} width={320} height={180} defaultProps={{ title: "hola", size: 20 }}
    calculateMetadata={({ props }) => ({ durationInFrames: props.title.length * 5, props: { ...props, size: props.size + 1 } })} /></Folder></Folder>
  <Still id="B" component={Title} width={100} height={100} defaultProps={{ title: "b", size: 9 }} />
</>);
`;

test("un vídeo sin imagen avisa también aquí", { skip: spawnSync("ffmpeg", ["-version"]).error ? "sin ffmpeg" : false }, async (t) => {
  spawnSync("ffmpeg", ["-v", "error", "-y", "-f", "lavfi", "-i", "sine=d=0.2", join(dir, "public", "solo.wav")]);
  const c = await open(write("solo.tsx", `import React from "react"; import { Composition, OffthreadVideo, registerRoot, staticFile } from "remotion";
    registerRoot(() => <Composition id="A" component={() => <OffthreadVideo src={staticFile("solo.wav")} style={{ width: 9, height: 9 }} />} durationInFrames={2} fps={10} width={64} height={36} />);`), t);
  await c.ready;
  const { sel } = await c.call("select", { comp: "A" });
  const pass = await c.until((e) => e.event === "pass" && e.finished && e.sel === sel);
  assert.deepEqual([pass.warnings, pass.errors], [["solo.wav has no video track, so it shows nothing (in <component>)"], []]);
});

test("un proyecto de Remotion: composiciones, props, metadatos y fotogramas", async (t) => {
  write("label.ts", 'export const LABEL = "!";');
  const c = await open(write("index.tsx", REMOTION), t);
  const { kind, comps } = await c.ready;
  assert.equal(kind, "react");
  assert.deepEqual(comps.map((x) => [x.id, x.folder, x.still]), [["A", ["Shorts", "Old"], false], ["B", [], true]]);
  const { files } = await c.until((e) => e.event === "inputs");
  assert.ok(files.includes(join(dir, "index.tsx")) && files.includes(join(dir, "label.ts")));

  const a = await c.call("select", { comp: "A" });
  assert.deepEqual([a.width, a.fps, a.durationInFrames, a.props, a.defaultProps], [320, 10, 20, { title: "hola", size: 21 }, { title: "hola", size: 20 }]);
  const longer = await c.call("select", { comp: "A", props: { title: "hola mundo" } });
  assert.equal(longer.durationInFrames, 50, "calculateMetadata se rehace con las props");

  const { json } = await c.call("frame", { sel: longer.sel, frame: 6 });
  const layout = JSON.parse(json);
  assert.equal(layout.scene.texts[0].text, "hola mundo!");
  assert.equal(layout.frames.length, 1);
  assert.deepEqual([layout.scene.background, longer.background], ["#00000000", "rgb(0 0 0)"], "transparente, como en `still`; la página pone el negro");

  const pass = await c.until((e) => e.event === "pass" && e.finished && e.sel === longer.sel);
  assert.deepEqual(pass.tracks.map((x) => [x.name, x.from, x.duration]), [["Late", 5, 45]]);
  assert.match(pass.warnings.join(), /writingMode is not supported yet \(in <Title>\)/);
  assert.deepEqual([pass.errors, pass.audio], [[], false]);
});

test("un error de un fotograma señala la línea del código original, y los demás siguen", async (t) => {
  const c = await open(write("index.tsx", REMOTION), t);
  await c.ready;
  const { sel } = await c.call("select", { comp: "A", props: { title: "roto" } });
  await assert.rejects(c.call("frame", { sel, frame: 7 }), (e) => {
    assert.deepEqual([e.detail.message, e.detail.file, e.detail.line], ["siete (in <Title>)", join(dir, "index.tsx"), 6]);
    return true;
  });
  await c.call("frame", { sel, frame: 8 });
  const pass = await c.until((e) => e.event === "pass" && e.finished);
  assert.deepEqual(pass.errors, [{ message: "frame 7: siete (in <Title>)", frame: 7 }]);
});

test("una composición del SDK: pistas, medios que faltan y sonido", async (t) => {
  const c = await open(write("demo.mjs", `
import { composition, rect, sequence, audio, image } from ${JSON.stringify(SDK)};
export default composition({ width: 64, height: 36, fps: 10, durationInFrames: 40 }, ({ frame }) => [
  rect({ x: 0, y: 0, width: 64, height: 36 }),
  frame === 0 && audio({ src: "a.mp3", from: 0, durationInSeconds: 3, volume: 0.5 }),
  sequence({ from: 20, name: "Logo" }, () => image({ src: "nada.png", x: 0, y: 0, width: 9, height: 9 })),
]);`), t);
  const { kind, comps } = await c.ready;
  assert.deepEqual([kind, comps[0].id, comps[0].durationInFrames], ["sdk", "demo", 40]);
  const { sel } = await c.call("select", { comp: "demo" });
  await c.call("frame", { sel, frame: 0 });
  await assert.rejects(c.call("frame", { sel, frame: 25 }), /missing media: nada\.png/);
  const pass = await c.until((e) => e.event === "pass" && e.finished);
  assert.deepEqual(pass.tracks.map((x) => [x.kind, x.name, x.from, x.duration]), [["audio", "a.mp3", 0, 30], ["sequence", "Logo", 20, 20]]);
  assert.deepEqual([pass.audio, pass.errors.map((e) => e.message.split(" (")[0]).sort()], [true, ["missing media: a.mp3", "missing media: nada.png"]]);
  // Aunque el nodo solo sale en el primer fotograma, el sonido sigue.
  assert.deepEqual((await c.call("sound", { sel, from: 2, seconds: 2 })).clips, [{ fromSec: 1.5, srcStartSec: 1.5, durationSec: 1.5, volume: 0.5 }]);
  assert.equal(await c.call("sound", { sel, from: 3, seconds: 1 }), null);
});

test("un archivo que no es un vídeo es un error de sus fotogramas", async (t) => {
  writeFileSync(join(dir, "public", "a.mp4"), "x");
  const c = await open(write("videos.mjs", `
import { composition, video } from ${JSON.stringify(SDK)};
export default composition({ width: 640, height: 360, fps: 30, durationInFrames: 60 }, ({ frame }) => [frame > 0 && video({ src: "a.mp4", x: 0, y: 0, width: 100, height: 100 })]);`), t);
  await c.ready;
  const { sel } = await c.call("select", { comp: "videos" });
  await c.call("frame", { sel, frame: 0 });
  await assert.rejects(c.call("frame", { sel, frame: 1 }), /could not read a\.mp4 as a video/);
});

test("los problemas de los vídeos son avisos con su archivo y su componente, sin repetir lo que también dice el motor", { skip: spawnSync("ffmpeg", ["-version"]).error ? "sin ffmpeg" : false }, async (t) => {
  const file = join(dir, "public", "corto.gif");
  writeFileSync(file, Buffer.from("47494638396104000200800000ff00000000ff21f904000a0000002c0000000004000200000203848f050021f904000a0000002c0000000004000200000203848f05003b", "hex"));
  writeFileSync(join(dir, "public", "roto.mp4"), "x");
  const c = await open(write("medios.tsx", `
import { Composition, OffthreadVideo, registerRoot, staticFile } from "remotion";
const Clip = ({ src }: { src: string }) => <OffthreadVideo src={staticFile(src)} transparent style={{ width: 40, height: 20 }} />;
const Film = () => <><Clip src="corto.gif" /><Clip src="roto.mp4" /></>;
registerRoot(() => <Composition id="A" component={Film} durationInFrames={9} fps={10} width={64} height={36} />);`), t);
  await c.ready;
  await c.call("select", { comp: "A" });
  const pass = await c.until((e) => e.event === "pass" && e.finished);
  const slow = "corto.gif (gif bgra) is decoded on the CPU, which is slower: it is stored as RGB (in <Clip>)";
  assert.deepEqual(pass.warnings, [slow]);
  assert.deepEqual(pass.errors, [{ message: "could not read roto.mp4: Invalid data found when processing input", frame: null }], "y se revisa lo demás");

  const { mtimeMs, size } = statSync(file);
  const note = (message, more) => ({ file: "corto.gif", stamp: `${mtimeMs}-${size}`, message, ...more });
  c.events.length = 0;
  await c.call("noted", { notes: [
    note("corto.gif (gif bgra) is decoded on the CPU, which is slower: the GPU cannot decode it"),
    note("corto.gif is damaged, so some of its pictures may be wrong: uno"),
    note("corto.gif is damaged, so some of its pictures may be wrong: dos"),
    note("corto.gif is cut short: de antes", { stamp: "otro" }),
    note("ajeno.mp4 is cut short: no sale aquí", { file: "ajeno.mp4" }),
  ] });
  const { warnings } = await c.until((e) => e.event === "pass");
  assert.deepEqual(warnings, [slow, "corto.gif is damaged, so some of its pictures may be wrong: uno (in <Clip>)"]);
});

test("un error al cargar, un bucle sin fin y un process.exit no tumban a nadie", async (t) => {
  const syntax = await open(write("roto.tsx", "const a = <div>;\n"), t);
  await assert.rejects(syntax.ready, (e) => (assert.deepEqual([e.detail.file, e.detail.line], [join(dir, "roto.tsx"), 2]), true));
  const nothing = await open(write("vacio.mjs", "export const x = 1;"), t);
  await assert.rejects(nothing.ready, /export default composition/);
  const gone = await open(join(dir, "no.tsx"), t);
  await assert.rejects(gone.ready, /Entry file not found/);

  const LOOP = (body) => `import { composition } from ${JSON.stringify(SDK)};\nexport default composition({ width: 2, height: 2, durationInFrames: 9 }, ({ frame }) => { if (frame === 3) ${body}; return []; });`;
  for (const [name, body, message] of [["bucle.mjs", "for (;;);", /endless loop/], ["fuera.mjs", "process.exit(4)", /process\.exit\(4\)/]]) {
    const c = await open(write(name, LOOP(body)), t, { patience: 600 });
    await c.ready;
    const { sel } = await c.call("select", { comp: name.split(".")[0] });
    await assert.rejects(c.call("frame", { sel, frame: 3 }), message);
  }
});

const WOFF2 = Buffer.concat([Buffer.from("wOF2"), Buffer.alloc(40)]);
/** Un motor que mide y que no tiene instalada ninguna fuente: todas salen con "Suplente". Apunta lo que le llega. */
const ruler = () => {
  const asks = [];
  return { asks, measure: async (specs, fonts) => (asks.push({ specs, ...fonts }), specs.map((s) => (s.families ? { families: s.families.map(() => "Suplente") } : s.locals ? { locals: s.locals.map(() => false) } : { width: 10, lines: 1, normalLineHeight: 12, height: 12, baseline: 10 }))) };
};

test("las fuentes del proyecto llegan a quien mide y a quien pinta, y las que faltan son un aviso", async (t) => {
  writeFileSync(join(dir, "public", "uno.woff2"), WOFF2);
  mkdirSync(join(dir, "css"), { recursive: true });
  writeFileSync(join(dir, "css", "dos.woff2"), WOFF2);
  write("css/a.css", '@font-face { font-family: Dos; src: url("./dos.woff2") } .dos { font-family: Dos, Arial }');
  const entry = write("fuentes.tsx", `
import { AbsoluteFill, Composition, registerRoot, staticFile } from "remotion";
import "./css/a.css";
new FontFace("Uno", \`url(\${staticFile("uno.woff2")})\`).load().then((f) => document.fonts.add(f));
const Title = () => <AbsoluteFill><p style={{ fontFamily: "Uno" }}>uno</p><p className="dos">dos</p><p style={{ fontFamily: "Nadie, Uno Más" }}>tres</p></AbsoluteFill>;
registerRoot(() => <Composition id="A" component={Title} durationInFrames={3} fps={10} width={64} height={36} />);`);
  const { asks, measure } = ruler();
  const c = await open(entry, t, { measure });
  await c.ready;
  const { files } = await c.until((e) => e.event === "inputs");
  assert.ok(files.includes(join(dir, "css", "a.css")));
  const { sel } = await c.call("select", { comp: "A" });
  const { json, fonts } = await c.call("frame", { sel, frame: 0 });
  const layout = JSON.parse(json);
  assert.deepEqual(layout.fonts.map((f) => [f.family, f.file]).sort(), [["Dos", "../css/dos.woff2"], ["Uno", "uno.woff2"]]);
  const pass = await c.until((e) => e.event === "pass" && e.finished);
  assert.deepEqual(pass.errors, []);
  assert.deepEqual(pass.warnings, ['font "Nadie" is not installed and the project does not load it: its texts are drawn with Suplente']);

  // Cada petición dice con qué fuentes hay que medir, todas y en orden: quien mide puede haberse cerrado.
  const texts = asks.filter((a) => a.specs.some((s) => s.text));
  assert.ok(fonts && texts.every((a) => a.key === fonts));
  assert.ok(asks.every((a) => a.specs.every((s) => !s.fonts)));
  assert.deepEqual([...new Set(texts.at(-1).fonts.flatMap((l) => l.fonts.map((f) => f.family)))].sort(), ["Dos", "Uno"]);
  assert.equal(texts.at(-1).fonts[0].root, join(dir, "public"));
  // Y se vigilan, estén donde estén.
  const media = c.events.filter((e) => e.event === "media").flatMap((e) => e.files);
  assert.ok(media.includes(join(dir, "public", "uno.woff2")) && media.includes(join(dir, "css", "dos.woff2")));

  // El mismo nombre con otro archivo dentro son otras fuentes.
  writeFileSync(join(dir, "css", "dos.woff2"), Buffer.concat([WOFF2, WOFF2]));
  const again = await open(entry, t, { measure });
  await again.ready;
  const b = await again.call("frame", { sel: (await again.call("select", { comp: "A" })).sel, frame: 0 });
  assert.notEqual(b.fonts, fonts);
  const id = (json, text) => JSON.parse(json).scene.texts.find((x) => x.text === text).id;
  assert.equal(id(b.json, "uno"), id(json, "uno"));
  assert.notEqual(id(b.json, "dos"), id(json, "dos"));
});

test("una composición del SDK con fuentes, y una que no es una fuente", async (t) => {
  writeFileSync(join(dir, "public", "uno.woff2"), WOFF2);
  const code = (src) => `import { composition, text } from ${JSON.stringify(SDK)};
export default composition({ width: 64, height: 36, fps: 10, durationInFrames: 30, fonts: [{ family: "Uno", src: ${JSON.stringify(src)} }] }, () => [text({ text: "a", font: "Uno", x: 1, y: 9 }), text({ text: "b", font: "Nadie", x: 1, y: 9 })]);`;
  const { measure } = ruler();
  const c = await open(write("letra.mjs", code("uno.woff2")), t, { measure });
  await c.ready;
  const { sel } = await c.call("select", { comp: "letra" });
  const { json, fonts } = await c.call("frame", { sel, frame: 4 });
  assert.deepEqual([JSON.parse(json).fonts, !!fonts], [[{ family: "Uno", file: "uno.woff2", weight: 400 }], true]);
  assert.match((await c.until((e) => e.event === "pass" && e.finished)).warnings.join(), /^font "Nadie" is not installed[^,]*$/);

  writeFileSync(join(dir, "public", "mal.woff2"), "<html>");
  const bad = await open(write("mala.mjs", code("mal.woff2")), t, { measure });
  await bad.ready;
  await bad.call("frame", { sel: (await bad.call("select", { comp: "mala" })).sel, frame: 0 });
  assert.match((await bad.until((e) => e.event === "pass" && e.finished)).warnings.join(), /mal\.woff2 is not a font file/);
});

test("efectos, estado y delayRender: el fotograma que se pide y el repaso no se mezclan, y esperar no es estar atascado", async (t) => {
  write("public/datos.json", '{ "title": "listo" }');
  const c = await open(write("datos.tsx", `
import { useEffect, useState } from "react";
import { Composition, continueRender, delayRender, registerRoot, staticFile, useCurrentFrame } from "remotion";
const Data = () => {
  const frame = useCurrentFrame();
  const [handle] = useState(() => delayRender("datos"));
  const [title, setTitle] = useState("");
  const [seen, setSeen] = useState(-1);
  useEffect(() => {
    fetch(staticFile("datos.json")).then((r) => r.json()).then((d) => setTimeout(() => (setTitle(d.title), continueRender(handle)), 1500));
  }, []);
  useEffect(() => setSeen(frame), [frame]);
  return <div style={{ fontSize: 20 }}>{title + " " + frame + "=" + seen}</div>;
};
registerRoot(() => <Composition id="D" component={Data} durationInFrames={40} fps={10} width={320} height={180} />);
`), t, { patience: 1200 });
  await c.ready;
  const { sel } = await c.call("select", { comp: "D" });
  // A la vez que el repaso, que va por otro fotograma.
  for (const f of [30, 3, 31, 4]) {
    const { json } = await c.call("frame", { sel, frame: f });
    assert.equal(JSON.parse(json).scene.texts[0].text, `listo ${f}=${f}`);
  }
  const pass = await c.until((e) => e.event === "pass" && e.finished);
  assert.deepEqual([pass.errors, pass.warnings], [[], []]);
});

test("el tamaño natural de las imágenes se lee de nuevo al recargar, y los fondos url() se vigilan", async (t) => {
  const png = (w, h) => {
    const b = Buffer.alloc(33);
    b.writeUInt32BE(0x89504e47, 0);
    b.writeUInt32BE(w, 16);
    b.writeUInt32BE(h, 20);
    return b;
  };
  writeFileSync(join(dir, "public", "logo.png"), png(40, 20));
  mkdirSync(join(dir, "css"), { recursive: true });
  writeFileSync(join(dir, "css", "fondo.png"), png(10, 10));
  write("css/fondo.css", ".f { width: 100px; height: 50px; background: url(./fondo.png) }");
  const entry = write("natural.tsx", `
import { AbsoluteFill, Composition, Img, registerRoot, staticFile } from "remotion";
import "./css/fondo.css";
const Page = () => <AbsoluteFill><Img src={staticFile("logo.png")} style={{ width: 80 }} /><div className="f" /></AbsoluteFill>;
registerRoot(() => <Composition id="A" component={Page} durationInFrames={3} fps={10} width={200} height={100} />);`);
  const look = async () => {
    const c = await open(entry, t);
    await c.ready;
    const layout = JSON.parse((await c.call("frame", { sel: (await c.call("select", { comp: "A" })).sel, frame: 0 })).json);
    const all = (draws) => draws.flatMap((d) => (d.draws ? all(d.draws) : [d]));
    return { c, draws: all(layout.frames[0].draws), images: layout.images };
  };
  const { c, draws, images } = await look();
  assert.deepEqual(draws[0].quad, [0, 0, 80, 40]);
  const tiled = draws.find((d) => d.kind === "paint");
  assert.deepEqual([tiled.tile.slice(2), tiled.step], [[10, 10], [10, 10]]);
  assert.ok(images.some((i) => i.id === tiled.image));
  await c.until((e) => e.event === "pass" && e.finished);
  const watched = c.events.filter((e) => e.event === "media").flatMap((e) => e.files);
  assert.ok(watched.includes(join(dir, "css", "fondo.png")) && watched.includes(join(dir, "public", "logo.png")));
  writeFileSync(join(dir, "public", "logo.png"), png(40, 40));
  assert.deepEqual((await look()).draws[0].quad, [0, 0, 80, 80]);
});

test("un valor imposible es un aviso con el componente que lo ha escrito", async (t) => {
  const c = await open(write("valores.tsx", `
import { AbsoluteFill, Composition, Sequence, registerRoot } from "remotion";
const Chart = ({ to }: { to?: number }) => <div style={{ width: to! * 2, opacity: "mucha" as any }} />;
const Panel = ({ children }: any) => <section>{children}</section>;
const Page = () => <AbsoluteFill style={{ height: 0 / 0 }}><Sequence><Panel><Chart /><b style={{ height: 0 / 0 }}>x</b></Panel></Sequence></AbsoluteFill>;
registerRoot(() => <Composition id="A" component={Page} durationInFrames={2} fps={10} width={200} height={100} />);`), t);
  await c.ready;
  await c.call("select", { comp: "A" });
  const { warnings } = await c.until((e) => e.event === "pass" && e.finished);
  assert.deepEqual(warnings.filter((w) => /valid|opacity/.test(w)).map((w) => w.replace(/: .*\(/, " (")).sort(), ["opacity (in <Chart>)", "style.height (in <Page>)", "style.width (in <Chart>)"]);
});

/** Los mapas de bits de un fotograma: [{ id, file, raw }]. */
const maps = ({ json }) => JSON.parse(json).images.filter((i) => i.raw);

test("lo que se pinta en un lienzo se guarda en archivos: volver atrás no lo pinta otra vez, y al cerrar no queda nada", async (t) => {
  const log = join(dir, "pintados");
  const entry = write("lienzo.mjs", `
import { appendFileSync } from "node:fs";
import { bitmap, composition } from ${JSON.stringify(SDK)};
const data = (frame) => () => (appendFileSync(${JSON.stringify(log)}, frame + " "), new Uint8Array(64).fill(frame));
export default composition({ width: 64, height: 36, fps: 10, durationInFrames: 40 }, ({ frame }) => bitmap({ x: 0, y: 0, width: 4, height: 4, data: data(frame) }));`);
  const painted = () => readFileSync(log, "utf8").trim();
  writeFileSync(log, "");
  const bitmaps = { dir: join(dir, "px"), bytes: 6 * 64 };
  const c = await open(entry, t, { bitmaps });
  await c.ready;
  const { sel } = await c.call("select", { comp: "lienzo" });
  assert.equal((await c.until((e) => e.event === "pass" && e.finished)).errors.length, 0);
  assert.equal(painted(), "", "el repaso no pinta");
  const ask = (frame, more) => c.call("frame", { sel, frame, ...more });
  const [three, four] = [await ask(3), await ask(4)];
  assert.deepEqual(maps(three).map(({ id, file, ...rest }) => [rest, [...readFileSync(file)]]), [[{ raw: { width: 4, height: 4 } }, Array(64).fill(3)]]);
  assert.notEqual(maps(three)[0].id, maps(four)[0].id);
  assert.equal((await ask(3)).json, three.json);
  assert.equal(painted(), "3 4");
  assert.ok(!c.events.some((e) => e.event === "media"), "no son archivos del proyecto");
  // Sin sitio para todos, se pinta otra vez el que ya no está, con otro nombre: el motor no lo confunde con el de antes.
  for (let f = 10; f < 16; f++) await ask(f);
  assert.ok(!existsSync(maps(three)[0].file));
  const again = await ask(3);
  assert.deepEqual([...readFileSync(maps(again)[0].file)], Array(64).fill(3));
  assert.notEqual(maps(again)[0].id, maps(three)[0].id);
  assert.equal(painted(), "3 4 10 11 12 13 14 15 3");
  // Por delante solo se pinta lo que cabe en la mitad.
  await ask(20, { live: true });
  await new Promise((r) => setTimeout(r, 200));
  assert.equal(painted(), "3 4 10 11 12 13 14 15 3 20 21 22 23");
  await c.close();
  assert.ok(!existsSync(bitmaps.dir));
});

test("la página de un <iframe> la pide al servidor, que la guarda de una carga a otra, y su archivo se vigila", async (t) => {
  writeFileSync(join(dir, "public", "pagina.html"), "<p>hola");
  const entry = write("iframe.tsx", `
import { Composition, IFrame, registerRoot, staticFile, useCurrentFrame } from "remotion";
const Scene = () => <IFrame src={staticFile("pagina.html") + "?frame=" + useCurrentFrame()} style={{ border: 0 }} />;
registerRoot(() => <Composition id="A" component={Scene} durationInFrames={4} fps={10} width={300} height={150} />);`);
  const asked = [];
  const capture = async (spec) => {
    asked.push(spec.src);
    if (/=2$/.test(spec.src)) throw new Error("se ha cerrado");
    return { data: new Uint8Array(300 * 150 * 4).fill(asked.length), width: 300, height: 150, notes: ["se mueve"] };
  };
  const c = await open(entry, t, { bitmaps: { dir: join(dir, "px-iframe"), bytes: 1e7 }, capture });
  await c.ready;
  const { sel } = await c.call("select", { comp: "A" });
  const ask = async (frame) => readFileSync(maps(await c.call("frame", { sel, frame }))[0].file);
  assert.deepEqual([(await ask(0))[0], (await ask(1)).length, (await ask(0))[0]], [1, 300 * 150 * 4, 1]);
  assert.deepEqual(asked, ["pagina.html?frame=0", "pagina.html?frame=1"].map((s) => asked[0].replace(/pagina.*/, s)));
  await c.until((e) => e.event === "media" && e.files.includes(join(dir, "public", "pagina.html")));
  await c.until((e) => JSON.stringify(e).includes("<iframe>: se mueve"));
  await assert.rejects(c.call("frame", { sel, frame: 2 }), /se ha cerrado/);
});

test("cancelRender() y un delayRender() que nadie acaba son errores de su fotograma, y esperar no es un bucle sin fin", async (t) => {
  const entry = write("espera.tsx", `
import { useEffect, useState } from "react";
import { AbsoluteFill, Composition, cancelRender, continueRender, delayRender, registerRoot, useCurrentFrame } from "remotion";
const Scene = ({ quiet }: { quiet?: boolean }) => {
  const frame = useCurrentFrame();
  const [slow, setSlow] = useState("");
  useEffect(() => {
    if (frame === 30) { const h = delayRender("lento"); setTimeout(() => { setSlow("listo"); continueRender(h); }, 1000); }
    if (quiet) return;
    if (frame === 31) cancelRender("no puede ser");
    if (frame === 32) delayRender("nunca", { timeoutInMilliseconds: 60 });
  }, [frame]);
  return <AbsoluteFill><p>{slow || "nada"}</p></AbsoluteFill>;
};
registerRoot(() => <Composition id="A" component={Scene} durationInFrames={40} fps={10} width={64} height={36} />);`);
  const c = await open(entry, t, { patience: 500 });
  await c.ready;
  const { sel } = await c.call("select", { comp: "A" });
  const words = async (frame) => JSON.parse((await c.call("frame", { sel, frame })).json).scene.texts.map((x) => x.text);
  assert.deepEqual(await words(30), ["listo"]);
  await assert.rejects(c.call("frame", { sel, frame: 31 }), /no puede ser/);
  await assert.rejects(c.call("frame", { sel, frame: 32 }), /"nunca" was not cleared/);
  assert.deepEqual(await words(33), ["listo"]);
  const pass = await c.until((e) => e.event === "pass" && e.finished);
  assert.match(pass.errors[0].message, /^frame 31: no puede ser/);
  const quiet = await c.call("select", { comp: "A", props: { quiet: true } });
  assert.deepEqual((await c.until((e) => e.event === "pass" && e.finished && e.sel === quiet.sel)).errors, []);
});

test("measureText() mide con el motor también aquí, en los componentes y en calculateMetadata", { skip: process.platform === "win32" && "necesita ejecutar un script" }, async (t) => {
  const exe = write("mide.cjs", `#!${process.execPath}
require("readline").createInterface({ input: process.stdin }).on("line", (l) => { const m = JSON.parse(l); console.log(JSON.stringify(m.fonts ? {} : { width: m.text.length * 10, lines: 1, normalLineHeight: 20, height: 20, baseline: 15 })); });`);
  chmodSync(exe, 0o755);
  const c = await open(write("medidas.tsx", `
import { measureText } from "@remotion/layout-utils";
import { AbsoluteFill, Composition, getInputProps, registerRoot } from "remotion";
const wide = (text: string) => measureText({ text, fontFamily: "Arial", fontSize: 20 }).width;
const Scene = ({ title }: { title: string }) => <AbsoluteFill><p>{title + " " + wide(title)}</p></AbsoluteFill>;
registerRoot(() => <Composition id="A" component={Scene} durationInFrames={5} fps={10} width={64} height={36} defaultProps={{ title: String(getInputProps().title) }}
  calculateMetadata={({ props }) => ({ durationInFrames: wide(props.title) })} />);`), t, { exe, props: { title: "hola" } });
  await c.ready;
  const info = await c.call("select", { comp: "A" });
  assert.equal(info.durationInFrames, 40);
  const { json } = await c.call("frame", { sel: info.sel, frame: 0 });
  assert.equal(JSON.parse(json).scene.texts[0].text, "hola 40");
});

const HOME = process.env.FULLGPU_TEST_PROJECT ?? process.cwd();
const has = (...names) => (setProjectDir(HOME), names.every((n) => findPackage(n) || existsSync(join(HOME, "node_modules", n))));
test("Three.js y Skia pintan lo mismo en el hilo del Studio que en un render, en cualquier orden y tras recargar", { skip: !has("webgpu", "@react-three/fiber", "@remotion/three", "@shopify/react-native-skia", "canvaskit-wasm") && "faltan paquetes" }, async (t) => {
  const own = mkdtempSync(join(HOME, ".test-"));
  t.after(() => rmSync(own, { recursive: true, force: true }));
  const entry = join(own, "index.tsx");
  writeFileSync(entry, `
import { ThreeCanvas } from "@remotion/three";
import { SkiaCanvas } from "@remotion/skia";
import { Circle } from "@shopify/react-native-skia";
import { AbsoluteFill, Composition, registerRoot, useCurrentFrame } from "remotion";
const Scene = () => {
  const frame = useCurrentFrame();
  return <AbsoluteFill>
    <ThreeCanvas width={64} height={64} camera={{ position: [0, 0, 3] }} onCreated={() => {}}><mesh rotation={[frame / 5, frame / 7, 0]}><boxGeometry /><meshNormalMaterial /></mesh></ThreeCanvas>
    <SkiaCanvas width={64} height={64}><Circle cx={32} cy={32} r={5 + frame} color="#3366cc" /></SkiaCanvas>
  </AbsoluteFill>;
};
registerRoot(() => <Composition id="A" component={Scene} durationInFrames={20} fps={30} width={64} height={128} />);`);
  const [info] = await loadProject(entry);
  const store = bitmapStore({ dir: own });
  const direct = await compile(reactComposition(info, { measure }), { bitmaps: store });
  const want = direct.frames.map((f) => f.draws.filter((d) => d.kind === "image").map((d) => readFileSync(direct.images.find((i) => i.id === d.id).file)));
  store.dispose();
  for (const round of [0, 1]) {
    const c = await open(entry, t, { bitmaps: { dir: join(own, `px${round}`), bytes: 5 * 2 * 64 * 64 * 4 } });
    await c.ready;
    const { sel } = await c.call("select", { comp: "A" });
    for (const f of [12, 3, 4, 19, 3, 0, 12]) {
      const got = maps(await c.call("frame", { sel, frame: f }));
      assert.equal(got.length, 2);
      got.forEach((m, i) => assert.ok(readFileSync(m.file).equals(want[f][i]), `fotograma ${f}, lienzo ${i}`));
    }
    await c.close();
  }
  assert.deepEqual(readdirSync(own), ["index.tsx"]);
});
