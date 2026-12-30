// Tests de la API de render con un motor de mentira (un script de node que guarda lo que recibe) y composiciones del SDK.
import { test } from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import { writeFileSync, mkdtempSync, chmodSync, readdirSync, rmSync, readFileSync, existsSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { render, still, getCompositions, composition, rect, audio } from "./index.mjs";
import { withMetadata } from "./api.mjs";

const dir = mkdtempSync(join(tmpdir(), "fullgpu-api-"));
const seen = join(dir, "seen.json");
const engine = join(dir, "engine.cjs");
// Acaba al recibir `end`; con `abort` o al cerrarse stdin antes, sale con error, como el de verdad.
writeFileSync(engine, `#!${process.execPath}
const parts = [];
require("readline").createInterface({ input: process.stdin }).on("line", (l) => {
  const p = JSON.parse(l);
  parts.push(p);
  if (p.abort) process.exit(1);
  if (p.frames) console.log(JSON.stringify({ progress: { frames: p.frames.length } }));
  if (!p.end || process.env.FAKE_HANG) return;
  require("fs").writeFileSync(${JSON.stringify(seen)}, JSON.stringify({ mode: process.argv[2], parts }));
  console.log(JSON.stringify({ fps: 100 }));
  process.exit(0);
}).on("close", () => process.exit(1));
`);
chmodSync(engine, 0o755);
process.env.FULLGPU_BIN = engine;
test.after(() => rmSync(dir, { recursive: true, force: true }));
const posix = { skip: process.platform === "win32" && "necesita ejecutar un script" };

const comp = composition({ width: 101, height: 60, fps: 30, durationInFrames: 60, background: "transparent" }, ({ frame }) => [rect({ x: frame, y: 0, width: 10, height: 10 }), audio({ src: "a.mp3" })]);
const sent = () => {
  const { mode, parts } = JSON.parse(readFileSync(seen, "utf8"));
  const all = (key) => parts.flatMap((p) => p[key] ?? []);
  return { mode, header: parts[0], frames: all("frames"), audio: parts.at(-1).audio };
};
const out = (name) => join(dir, name);

test("render: compila la composición, se la da al motor y cuenta lo que ha salido", posix, async () => {
  const progress = [];
  const r = await render({ composition: comp, out: out("a.mp4"), onProgress: (p) => progress.push(p) });
  assert.deepEqual([r.codec, r.pixelFormat, r.frames, r.durationSeconds, r.width, r.height, r.fps, r.warnings], ["h264", "yuv420p", 60, 2, 101, 60, 30, []]);
  const { mode, header, frames, audio } = sent();
  assert.equal(mode, "--stream");
  assert.deepEqual([header.scene.background, header.out, header.attended, header.progress, header.output.video.encoder], ["#000000", out("a.mp4"), true, true, "h264_nvenc"]);
  assert.equal(frames.length, 60);
  assert.equal(audio.clips.length, 1);
  assert.deepEqual([progress[0].renderedFrames, progress[0].totalFrames, progress.at(-1).stage, progress.at(-1).progress], [0, 60, "done", 1]);
});

test("render: escala, trozo, uno de cada n y tamaño cambiado a la vez", posix, async () => {
  const r = await render({ composition: comp, out: out("a.mov"), proResProfile: "4444", scale: 2, frames: "10-29", everyNthFrame: 2, width: 200, duration: 40 });
  assert.deepEqual([r.frames, r.fps, r.width, r.height, r.pixelFormat], [10, 15, 400, 120, "yuva444p10le"]);
  const { header, frames, audio } = sent();
  assert.deepEqual([header.scene.background, header.scene.scale, header.scene.fps], ["#00000000", 2, 15]);
  assert.deepEqual(frames.slice(0, 2).map((f) => f.draws[0].rect[0]), [20, 24]);
  assert.equal(audio.clips[0].durationSec, 0.66667);
  assert.equal(header.output.audio.seconds, 10 / 15);
});

test("render: solo el sonido no manda ni un dibujo, y sin sonido no manda el sonido", posix, async () => {
  const r = await render({ composition: comp, out: out("a.mp3") });
  assert.deepEqual([r.codec, r.frames], ["mp3", 60]);
  const only = sent();
  assert.deepEqual([only.mode, only.frames.length, only.header.output.kind, only.header.output.audio.seconds, only.audio.clips.length], ["--audio", 0, "audio", 2, 1]);
  await render({ composition: comp, out: out("a.mp4"), muted: true });
  assert.equal(sent().audio, null);
});

test("render: una secuencia de imágenes, un archivo por fotograma", posix, async () => {
  const r = await render({ composition: comp, out: out("frames"), sequence: true, imageFormat: "png", frames: "0,30,59" });
  assert.deepEqual(r.files, ["00", "30", "59"].map((n) => out(`frames/element-${n}.png`)));
  assert.deepEqual(sent().header.output.files, r.files);
  await assert.rejects(render({ composition: comp, out: out("a.mp4"), frames: "0,30,59" }), /add --sequence/);
});

test("still: varios fotogramas de una vez, en el orden pedido y contando desde el final", posix, async () => {
  const r = await still({ composition: comp, out: out("s.png"), frame: [30, 0, -1] });
  assert.deepEqual(r.files, [out("s-30.png"), out("s-0.png"), out("s-59.png")]);
  assert.deepEqual(sent().frames.map((f) => f.draws[0].rect[0]), [30, 0, 59]);
  assert.deepEqual((await still({ composition: comp, out: out("s.jpg") })).files, [out("s.jpg")]);
  await assert.rejects(still({ composition: comp, out: out("s.png"), frame: 60 }), /frame 60 is outside the composition \(0-59\)/);
});

test("overwrite: false no pisa lo que ya hay, y se sabe antes de renderizar", posix, async () => {
  writeFileSync(out("ya.mp4"), "x");
  rmSync(seen, { force: true });
  await assert.rejects(render({ composition: comp, out: out("ya.mp4"), overwrite: false }), /already exists/);
  assert.equal(existsSync(seen), false);
});

test("signal: cancela y lanza el motivo, también con todo ya enviado", posix, async () => {
  await assert.rejects(render({ composition: comp, out: out("b.mp4"), signal: AbortSignal.abort(new Error("no")) }), /^Error: no$/);
  process.env.FAKE_HANG = "1";
  try {
    const c = new AbortController();
    setTimeout(() => c.abort(new Error("cancelado")), 300);
    await assert.rejects(render({ composition: comp, out: out("b.mp4"), signal: c.signal }), /^Error: cancelado$/);
  } finally {
    delete process.env.FAKE_HANG;
  }
});

test("getCompositions: lo que hay en un archivo, sin renderizar", async () => {
  writeFileSync(join(dir, "Uno.mjs"), `export default { width: 10, height: 20, fps: 25, durationInFrames: 5, render: () => [] };`);
  assert.deepEqual(await getCompositions(join(dir, "Uno.mjs")), [{ id: "Uno", width: 10, height: 20, fps: 25, durationInFrames: 5 }]);
  await assert.rejects(getCompositions(join(dir, "nada.mjs")), /Entry file not found/);
  await assert.rejects(render({ entry: join(dir, "nada.mjs"), out: out("a.mp4") }), /Entry file not found/);
});

test("withMetadata: una fecha de --props llega como Date al componente y a calculateMetadata", async () => {
  const at = new Date("2024-05-17T10:30:00Z");
  const from = { id: "A", defaultProps: { at: new Date(0), title: "" }, calculateMetadata: ({ props }) => ({ durationInFrames: props.at.getUTCFullYear() }) };
  const { info, props } = await withMetadata(from, { at: at.toJSON(), title: at.toJSON() });
  assert.deepEqual([info.durationInFrames, props], [2024, { at, title: at.toJSON() }]);
  assert.equal((await withMetadata(from)).props, undefined);
});

// ---------- <iframe> ----------

const react = (name, body) => {
  const file = join(dir, `${name}.jsx`);
  writeFileSync(file, `import { Composition, registerRoot, IFrame, useCurrentFrame } from "remotion";
const Scene = () => { const frame = useCurrentFrame(); return ${body}; };
registerRoot(() => <Composition id="C" component={Scene} width={100} height={50} fps={30} durationInFrames={6} />);`);
  return file;
};
/** Con otro FULLGPU_CHROME. */
async function withBrowser(path, fn) {
  const before = process.env.FULLGPU_CHROME;
  process.env.FULLGPU_CHROME = path;
  try {
    return await fn();
  } finally {
    if (before == null) delete process.env.FULLGPU_CHROME;
    else process.env.FULLGPU_CHROME = before;
  }
}
const FRAME = "<IFrame srcDoc={`<body style='background:rgb(${frame * 10},0,0)'>`} width={100} height={50} style={{ border: 0 }} />";

test("un proyecto sin <iframe> no busca ningún navegador; con uno, y sin él, se dice", posix, async () => {
  const [plain, framed] = [react("plain", "<div style={{ width: 10, height: 10, background: 'red' }} />"), react("framed", FRAME)];
  await withBrowser(join(dir, "no-hay"), async () => {
    assert.deepEqual((await still({ entry: plain, id: "C", out: out("p.png") })).warnings, []);
    const { warnings } = await still({ entry: framed, id: "C", out: out("p.png") });
    assert.equal(warnings.length, 1);
    assert.match(warnings[0], /^<iframe>: it needs a browser to draw the page, and FULLGPU_CHROME is .*no-hay/);
  });
});

test("captions: lo que no puede ser se dice antes de abrir el motor", posix, async () => {
  const comp = composition({ width: 64, height: 36, fps: 30, durationInFrames: 3 }, () => [rect({ width: 9, height: 9 })]);
  const captions = [{ text: "Hi", startMs: 0, endMs: 100 }];
  rmSync(seen, { force: true });
  await assert.rejects(render({ composition: comp, out: join(dir, "c.webm"), captions }), /cannot carry/);
  await assert.rejects(render({ composition: comp, out: join(dir, "c.mp4"), captions, teletext: 888 }), /\.ts/);
  await assert.rejects(render({ composition: comp, out: join(dir, "c.wav"), captions }), /needs a video/);
  await assert.rejects(render({ composition: comp, out: join(dir, "c.mp4"), captions: "no.srt" }), /no\.srt not found/);
  await assert.rejects(render({ composition: comp, out: join(dir, "c.ts"), teletext: 888 }), /--teletext needs --captions/);
  await assert.rejects(still({ composition: comp, out: join(dir, "c.png"), captions }), /needs a video/);
  assert.ok(!existsSync(seen));
});

test("un <iframe> que cambia con el fotograma: una foto por cada uno, y el navegador se cierra al acabar", { skip: posix.skip || (!process.env.FULLGPU_CHROME && "falta FULLGPU_CHROME"), timeout: 60_000 }, async () => {
  const profiles = () => readdirSync(tmpdir()).filter((n) => n.startsWith(`fullgpu-browser-${process.pid}-`));
  const r = await render({ entry: react("framed", FRAME), id: "C", out: out("f.mp4") });
  assert.deepEqual([r.frames, r.warnings], [6, []]);
  assert.equal(new Set(sent().frames.map((f) => f.draws[0].id)).size, 6);
  assert.deepEqual(profiles(), []);
  // Cancelado mientras una página carga.
  const slow = createServer(() => {}).listen(0, "127.0.0.1");
  await once(slow, "listening");
  try {
    const cancel = new AbortController();
    slow.once("request", () => cancel.abort(new Error("cancelado")));
    await assert.rejects(render({ entry: react("slow", `<iframe src="http://127.0.0.1:${slow.address().port}/" />`), id: "C", out: out("f.mp4"), signal: cancel.signal }), /^Error: cancelado$/);
    assert.deepEqual(profiles(), []);
  } finally {
    slow.closeAllConnections();
    slow.close();
  }
});
