// Tests del servidor del Studio con un motor y una CLI de mentira: quién puede entrar, fotogramas, recargas, errores, renders y cierre.
import { test } from "node:test";
import assert from "node:assert/strict";
import { request } from "node:http";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { allowed, blobHead, parseRange, startStudio } from "./server.mjs";
import { splitReplies } from "./frames.mjs";
import { frameHeader, frameReader } from "./ws.mjs";
import { openCommand } from "./run.mjs";

const dir = realpathSync(mkdtempSync(join(tmpdir(), "fullgpu-studio-")));
mkdirSync(join(dir, "public"));
const write = (name, text) => (writeFileSync(join(dir, name), text), join(dir, name));
const posix = { skip: process.platform === "win32" && "necesita ejecutar un script" };

// Mide a ojo y "pinta" cada fotograma de un color: [nº de textos, ancho/2, 0, 255]. Un texto "revienta" lo cierra.
const exe = write("engine.cjs", `#!${process.execPath}
const { appendFileSync } = require("fs");
appendFileSync(${JSON.stringify(join(dir, "engines"))}, process.pid + " " + process.argv.slice(2).join(" ") + "\\n");
const lines = require("readline").createInterface({ input: process.stdin });
lines.on("line", (l) => {
  const m = JSON.parse(l);
  if (process.argv[2] === "--measure") return console.log(JSON.stringify({ width: m.text.length * 10, lines: 1, normalLineHeight: 20, height: 20, baseline: 15 }));
  if (m.cancel) return;
  if (m.audio) { const data = Buffer.alloc(m.samples * 8, 1); process.stdout.write(JSON.stringify({ id: m.id, bytes: data.length }) + "\\n"); return process.stdout.write(data); }
  const { width, height, texts } = m.layout.scene;
  if (texts.some((t) => t.text === "revienta")) { console.error("GPU lost"); process.exit(9); }
  if (texts.some((t) => t.text === "falla")) return process.stdout.write(JSON.stringify({ id: m.id, bytes: 0, error: "no se puede" }) + "\\n");
  const [w, h] = [width / m.divide || width, height / m.divide || height];
  const data = m.png ? Buffer.from("png") : Buffer.alloc(w * h * 4, Buffer.from([texts.length, 7, 0, 255]));
  process.stdout.write(JSON.stringify({ id: m.id, width: w, height: h, bytes: data.length, ms: 1 }) + "\\n");
  process.stdout.write(data);
});
`);
chmodSync(exe, 0o755);
const cli = write("cli.cjs", `
const args = process.argv.slice(2);
console.error("progress 5");
if (args.join(" ").includes("malo")) { console.log(JSON.stringify({ ok: false, error: "missing media: x.png" })); process.exit(1); }
if (args.join(" ").includes("lento")) return setInterval(() => {}, 1000);
require("fs").writeFileSync(args[3].startsWith("/") ? args[3] : args[2], args.join(" "));
console.log(JSON.stringify({ ok: true, frames: 20, totalSeconds: 1 }));`);

const TITLE = (text, more = "") => `
import { AbsoluteFill, Composition, registerRoot } from "remotion";
${more}
const Title = ({ title }: { title: string }) => <AbsoluteFill><h1>${text}{title}</h1></AbsoluteFill>;
registerRoot(() => <Composition id="A" component={Title} durationInFrames={20} fps={10} width={64} height={36} defaultProps={{ title: "" }} />);
`;

/** Un Studio y una página conectada: `next(filtro)` espera un mensaje y `ask` manda uno y espera su respuesta. */
async function studio(t, entry, options = {}) {
  const s = await startStudio({ entry, exe, cli, ...options, mediaRoot: () => join(dir, "public"), log: () => {} });
  t.after(() => s.close());
  const ws = new WebSocket(s.url.replace("http", "ws") + "ws");
  ws.binaryType = "arraybuffer";
  const seen = [];
  const waiting = new Set();
  ws.onmessage = ({ data }) => {
    let m;
    if (typeof data === "string") m = JSON.parse(data);
    else {
      const n = new DataView(data).getUint32(0, true);
      m = { ...JSON.parse(Buffer.from(data, 4, n)), data: new Uint8Array(data, 4 + n) };
    }
    seen.push(m);
    for (const w of waiting) if (w.match(m)) (waiting.delete(w), w.ok(m));
  };
  await new Promise((ok) => (ws.onopen = ok));
  const next = (match, from = seen.length) => new Promise((ok) => {
    const old = seen.slice(from).find(match);
    old ? ok(old) : waiting.add({ match, ok });
  });
  let id = 0;
  const send = (m) => (ws.send(JSON.stringify({ id: ++id, ...m })), id);
  return { ...s, ws, next, send, ask: (m) => next(((want) => (r) => r.id === want)(id + 1), (send(m), 0)), project: await next((m) => m.t === "project", 0) };
}

const get = (port, path, headers = {}) =>
  new Promise((ok, bad) => request({ host: "127.0.0.1", port, path, headers }, (res) => {
    const parts = [];
    res.on("data", (d) => parts.push(d)).on("end", () => ok({ status: res.statusCode, headers: res.headers, body: Buffer.concat(parts) }));
  }).on("error", bad).end());

test("solo entra su propia página", () => {
  const ok = (h, o) => allowed({ host: "127.0.0.1:81", ...h }, 81, o);
  assert.ok(ok({}) && ok({ host: "localhost:81", origin: "http://localhost:81" }) && ok({ "sec-fetch-site": "same-origin" }));
  assert.ok(!ok({ host: "malo.example:81" }), "un dominio ajeno que apunta a 127.0.0.1");
  assert.ok(!ok({ host: "127.0.0.1" }) && !ok({ origin: "https://malo.example" }) && !ok({ origin: "null" }) && !ok({ origin: "http://127.0.0.1:82" }));
  assert.ok(!ok({ "sec-fetch-site": "cross-site", "sec-fetch-mode": "no-cors" }) && !ok({ "sec-fetch-site": "same-site" }));
  assert.ok(ok({ "sec-fetch-site": "cross-site", "sec-fetch-mode": "navigate" }, { page: true }), "seguir un enlace a la página");
  assert.ok(!ok({ "sec-fetch-site": "cross-site", "sec-fetch-mode": "navigate" }), "pero no a sus datos");
});

test("parte y junta los mensajes, lleguen como lleguen", () => {
  const out = [];
  const read = splitReplies({ head: (h) => out.push([h.id, ""]), data: (b) => (out.at(-1)[1] += b), end: () => out.at(-1).push("fin") });
  const all = Buffer.from('{"id":1,"bytes":5}\nhola!{"id":2,"bytes":0}\n{"id":3,"bytes":3}\n\n\n\n');
  for (const size of [1, 7, 100]) {
    out.length = 0;
    for (let i = 0; i < all.length; i += size) read(all.subarray(i, i + size));
    assert.deepEqual(out, [[1, "hola!", "fin"], [2, "", "fin"], [3, "\n\n\n", "fin"]]);
  }
  const got = [];
  const ws = frameReader((op, d) => got.push([op, d.toString()]), () => got.push("mal"));
  const masked = (op, text, fin = 0x80) => Buffer.concat([Buffer.from([fin | op, 0x80 | text.length, 1, 2, 3, 4]), Buffer.from(text).map((b, i) => b ^ ((i & 3) + 1))]);
  const bytes = Buffer.concat([masked(1, "uno "), masked(1, "do", 0), masked(9, "ping"), masked(0, "s")]);
  for (const b of bytes) ws(Buffer.from([b]));
  assert.deepEqual(got, [[1, "uno "], [9, "ping"], [1, "dos"]]);
  ws(Buffer.from([0x81, 1, 65]));
  assert.equal(got.at(-1), "mal", "un navegador siempre enmascara");
  assert.deepEqual([...frameHeader(2, 300)], [0x82, 126, 1, 44]);
  assert.equal(frameHeader(2, 70000).readBigUInt64BE(2), 70000n);
  assert.equal(blobHead({ a: 1 }).readUInt32LE(0), 8, "con un espacio detrás: los datos quedan alineados para Float32Array");
  assert.deepEqual([parseRange("bytes=2-", 10), parseRange("bytes=-3", 10), parseRange("bytes=9-99", 10), parseRange("bytes=10-", 10), parseRange(undefined, 10)], [{ start: 2, end: 9 }, { start: 7, end: 9 }, { start: 9, end: 9 }, null, null]);
  assert.deepEqual(openCommand("u", "linux"), ["xdg-open", ["u"]]);
});

test("sirve la página y rechaza a las demás webs", posix, async (t) => {
  const s = await studio(t, write("index.tsx", TITLE("a")));
  const page = await get(s.port, "/");
  assert.equal(page.status, 200);
  assert.match(page.headers["content-security-policy"], /default-src 'none'.*frame-ancestors 'none'/);
  for (const h of [{ host: `malo.example:${s.port}` }, { origin: "https://malo.example" }, { "sec-fetch-site": "cross-site" }]) assert.equal((await get(s.port, "/app.js", h)).status, 403);
  for (const p of ["/../cli.mjs", "/%2e%2e/cli.mjs", "/server.mjs", "/renders/1/x.mp4"]) assert.equal((await get(s.port, p)).status, 404);
  const up = (origin) => new Promise((ok) => {
    const req = request({ host: "127.0.0.1", port: s.port, path: "/ws", headers: { connection: "upgrade", upgrade: "websocket", "sec-websocket-version": 13, "sec-websocket-key": "x", ...(origin && { origin }) } });
    req.on("upgrade", (r, socket) => (socket.destroy(), ok(r.statusCode))).on("response", (r) => ok(r.statusCode)).on("error", () => ok("cerrado")).end();
  });
  assert.deepEqual([await up("https://malo.example"), await up(`http://127.0.0.1:${s.port}`)], [403, 101]);
});

test("elige composición, da fotogramas y sonido, y cuenta los fallos del motor", posix, async (t) => {
  const s = await studio(t, write("index.tsx", TITLE("a")));
  assert.deepEqual(s.project.comps.map((c) => c.id), ["A"]);
  const { info } = await s.ask({ t: "select", comp: "A" });
  const f = await s.ask({ t: "frame", sel: info.sel, frame: 3, divide: 2 });
  assert.deepEqual([f.t, f.frame, f.width, f.height, f.data.length, ...f.data.slice(0, 4)], ["frame", 3, 32, 18, 32 * 18 * 4, 1, 7, 0, 255]);
  const quiet = await s.ask({ t: "sound", sel: info.sel, index: 0 });
  assert.deepEqual([quiet.t, quiet.data.length], ["sound", 0]);
  // Cancelar los fotogramas pendientes no se lleva por delante lo demás.
  const png = get(s.port, `/frame.png?sel=${encodeURIComponent(info.sel)}&frame=5`);
  s.send({ t: "cancel", before: 1e6 });
  assert.equal((await png).status, 200);
  s.send({ t: "cancel", before: 0 });
  assert.equal((await get(s.port, `/frame.png?sel=${encodeURIComponent(info.sel)}&frame=2`)).body.toString(), "png");

  const bad = await s.ask({ t: "select", comp: "no" });
  assert.deepEqual([bad.t, bad.what], ["failed", "select"]);
  const falla = (await s.ask({ t: "select", comp: "A", props: { title: null } })).info;
  assert.ok(falla.sel !== info.sel);
  const broken = await studio(t, write("falla.tsx", TITLE("falla")));
  const b = (await broken.ask({ t: "select", comp: "A" })).info;
  assert.match((await broken.ask({ t: "frame", sel: b.sel, frame: 0 })).error.message, /no se puede/);
  const boom = await studio(t, write("revienta.tsx", TITLE("revienta")));
  const c = (await boom.ask({ t: "select", comp: "A" })).info;
  for (let i = 0; i < 2; i++) assert.match((await boom.ask({ t: "frame", sel: c.sel, frame: i })).error.message, /the engine stopped \(code 9\): GPU lost/);
});

test("recarga al guardar, enseña los errores con su línea y se recupera", posix, async (t) => {
  write("label.ts", 'export const L = "x";');
  const entry = write("vivo.tsx", TITLE("{L}", 'import { L } from "./label";'));
  const s = await studio(t, entry);
  let next = s.next((m) => m.t === "project");
  write("label.ts", 'export const L = "y";');
  assert.equal((await next).rev, 2);

  next = s.next((m) => m.t === "broken");
  write("vivo.tsx", TITLE("{L}", 'import { L } from "./label";\nconst x = ;'));
  const { error } = await next;
  assert.match(error.message, /Unexpected/);
  assert.ok(error.file.endsWith("vivo.tsx") && error.line === 4 && error.excerpt.some((l) => l.text === "const x = ;"));
  // Mientras tanto lo anterior sigue vivo.
  const { info } = await s.ask({ t: "select", comp: "A" });
  assert.equal((await s.ask({ t: "frame", sel: info.sel, frame: 0 })).t, "frame");

  // Un import que aún no existe: al crearlo se arregla solo.
  next = s.next((m) => m.t === "broken");
  write("vivo.tsx", TITLE("{N}", 'import { N } from "./nuevo";'));
  assert.match((await next).error.message, /Could not resolve/);
  next = s.next((m) => m.t === "project");
  write("nuevo.ts", 'export const N = "z";');
  assert.equal((await next).rev, 3);
  // Y un archivo de la carpeta pública también recarga.
  next = s.next((m) => m.t === "project");
  write("public/foto.png", "1");
  assert.equal((await next).rev, 4);
});

test("renderiza con la CLI, cuenta cómo va y da el archivo", posix, async (t) => {
  const s = await studio(t, write("index.tsx", TITLE("a")));
  const out = join(dir, "out", "video 1.mp4");
  let next = s.next((m) => m.job?.state === "done");
  s.send({ t: "render", comp: "A", out, own: { title: "ñ" }, total: 20 });
  const { job } = await next;
  assert.equal(job.url, "/renders/1/video%201.mp4");
  assert.match(readFileSync(out, "utf8"), /^render .*index\.tsx .*video 1\.mp4 --json --public-dir .*public --props {"title":"ñ"}$/);
  const part = await get(s.port, job.url, { range: "bytes=0-5" });
  assert.deepEqual([part.status, part.body.toString(), part.headers["content-type"]], [206, "render", "video/mp4"]);

  next = s.next((m) => m.job?.state === "failed");
  s.send({ t: "render", comp: "A", out: join(dir, "out", "malo.mp4") });
  assert.equal((await next).job.error, "missing media: x.png");
  next = s.next((m) => m.job?.done === 5 && m.job.out.includes("lento"));
  s.send({ t: "render", comp: "A", out: join(dir, "out", "lento.mp4") });
  const slow = (await next).job;
  next = s.next((m) => m.job?.state === "stopped");
  s.send({ t: "stop", job: slow.id });
  await next;
});

test("con una CLI que entiende --frames y --progress, renderiza el tramo elegido", posix, async (t) => {
  const s = await studio(t, write("index.tsx", TITLE("a")), { can: { frames: true, progress: true } });
  assert.equal(s.project.ranges, true);
  const out = join(dir, "out", "tramo.mp4");
  const next = s.next((m) => m.job?.state === "done");
  s.send({ t: "render", comp: "A", out, range: [5, 9], total: 5 });
  await next;
  assert.match(readFileSync(out, "utf8"), / --progress --frames 5-9$/);
});

test("al cerrar no queda ningún motor", posix, async (t) => {
  writeFileSync(join(dir, "engines"), "");
  const s = await studio(t, write("index.tsx", TITLE("a")));
  const { info } = await s.ask({ t: "select", comp: "A" });
  await s.ask({ t: "frame", sel: info.sel, frame: 0 });
  await s.close();
  const pids = readFileSync(join(dir, "engines"), "utf8").trim().split("\n").map((l) => Number(l.split(" ")[0]));
  assert.ok(pids.length >= 2, "el de medir y el de pintar");
  for (const pid of pids) assert.throws(() => process.kill(pid, 0), /ESRCH/);
  assert.ok(!existsSync(`/proc/${pids[0]}`));
});
