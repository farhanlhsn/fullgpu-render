// Tests del servidor del Studio con un motor y una CLI de mentira: quién puede entrar, fotogramas, recargas, errores, renders y cierre.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { request } from "node:http";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, writeFileSync } from "node:fs";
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
  if (m.fonts || m.layout?.fonts) appendFileSync(${JSON.stringify(join(dir, "engines"))}, process.pid + " knows " + (m.fonts ?? m.layout.fonts).map((f) => f.family) + "\\n");
  if (m.fonts) return console.log("{}");
  if (m.families) return console.log(JSON.stringify({ families: m.families.map(() => "Suplente") }));
  if (process.argv[2] === "--measure") return console.log(JSON.stringify({ width: m.text.length * 10, lines: 1, normalLineHeight: 20, height: 20, baseline: 15 }));
  if (m.cancel || m.litter != null) return;
  if (m.audio) { const data = Buffer.alloc(m.samples * 8, 1); process.stdout.write(JSON.stringify({ id: m.id, bytes: data.length }) + "\\n"); return process.stdout.write(data); }
  const { width, height, texts } = m.layout.scene;
  if (texts.some((t) => t.text === "avisa") && !global.told) process.stdout.write(JSON.stringify({ about: "a.gif", warning: "a.gif is damaged, so some of its pictures may be wrong: x", bytes: (global.told = 0) }) + "\\n"), (global.told = true);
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
console.error("wgpu adapter: de mentira");
for (const renderedFrames of [0, 5]) console.error(JSON.stringify({ progress: { stage: "rendering", renderedFrames, totalFrames: 20, progress: renderedFrames / 20, fps: 50, etaSeconds: 0.3 } }));
if (args.join(" ").includes("malo")) { console.log(JSON.stringify({ ok: false, error: "missing media: x.png" })); process.exit(1); }
if (args.join(" ").includes("lento")) return setInterval(() => {}, 1000);
require("fs").writeFileSync(args[3].startsWith("/") ? args[3] : args[2], args.join(" "));
console.error(JSON.stringify({ progress: { stage: "done", renderedFrames: 20, totalFrames: 20, progress: 1, fps: 0, etaSeconds: 0 } }));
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
  // Si ni siquiera carga, la prueba falla con su motivo, en vez de esperar para siempre.
  const project = await next((m) => m.t === "project" || m.t === "broken", 0);
  if (!project.comps?.length) throw new Error((project.error ?? (await next((m) => m.t === "broken", 0)).error).message);
  return { ...s, ws, next, send, ask: (m) => next(((want) => (r) => r.id === want)(id + 1), (send(m), 0)), project };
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
  assert.equal(s.project.entry, entry, "fuera de la carpeta de trabajo, su ruta entera");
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
  s.send({ t: "render", comp: "A", out, own: { title: "ñ" } });
  const { job } = await next;
  assert.deepEqual([job.url, job.done, job.total], ["/renders/1/video%201.mp4", 20, 20]);
  assert.match(readFileSync(out, "utf8"), /^render .*index\.tsx .*video 1\.mp4 --json --progress --public-dir .*public --codec h264 --props {"title":"ñ"}$/);
  const part = await get(s.port, job.url, { range: "bytes=0-5" });
  assert.deepEqual([part.status, part.body.toString(), part.headers["content-type"]], [206, "render", "video/mp4"]);

  next = s.next((m) => m.job?.state === "failed");
  s.send({ t: "render", comp: "A", out: join(dir, "out", "malo.mp4") });
  assert.equal((await next).job.error, "missing media: x.png");
  next = s.next((m) => m.job?.done === 5 && m.job.out.includes("lento"));
  s.send({ t: "render", comp: "A", out: join(dir, "out", "lento.mp4") });
  const slow = (await next).job;
  assert.deepEqual([slow.total, slow.left], [20, 0.3]);
  next = s.next((m) => m.job?.state === "stopped");
  s.send({ t: "stop", job: slow.id });
  await next;
});

test("renderiza el tramo, el formato y el tamaño elegidos, y solo con opciones que existen", posix, async (t) => {
  const s = await studio(t, write("index.tsx", TITLE("a")));
  const done = async (m) => {
    const next = s.next((r) => r.job?.state === "done" && m.out.endsWith(r.job.out.split("/").at(-1)));
    s.send({ t: "render", comp: "A", ...m });
    assert.ok((await next).job.seconds > 0);
    return readFileSync(m.out, "utf8").replace(/^(\w+) .*public/, "$1");
  };
  assert.equal(await done({ out: join(dir, "out", "tramo.webm"), format: "vp9", quality: "high", scale: 0.5, alpha: true, range: [5, 9] }), "render --codec vp9 --crf 20 --pixel-format yuva420p --scale 0.5 --frames 5-9");
  assert.equal(await done({ out: join(dir, "out", "foto.jpg"), format: "jpeg", quality: "small", scale: 2, range: [5, 9], frame: 7 }), "still --image-format jpeg --jpeg-quality 60 --scale 2 --frame 7");
  const bad = await s.ask({ t: "render", comp: "A", out: join(dir, "out", "no.mp4"), format: "constructor" });
  assert.deepEqual([bad.t, bad.what], ["failed", "render"]);
  assert.match((await s.ask({ t: "render", comp: "A", out: join(dir, "out", "no.mp4"), scale: "1 --props x" })).error.message, /scale/);
});

test("lo que el motor dice de un archivo se sigue viendo al recargar, hasta que cambia el archivo", { skip: posix.skip || (spawnSync("ffprobe", ["-version"]).error && "sin ffmpeg") }, async (t) => {
  const gif = Buffer.from("47494638396104000200800000ff00000000ff21f904000a0000002c0000000004000200000203848f050021f904000a0000002c0000000004000200000203848f05003b", "hex");
  const file = join(dir, "public", "a.gif");
  writeFileSync(file, gif);
  const film = (more = "") => TITLE("", 'import { Video, staticFile } from "remotion";').replace("<h1>", `${more}<Video src={staticFile("a.gif")} style={{ width: 9, height: 9 }} /><h1>`);
  const s = await studio(t, write("avisos.tsx", film()));
  /** Los avisos de daños de la última carga, con el repaso acabado. */
  const damage = async (from) => {
    const { info } = await s.ask({ t: "select", comp: "A", props: { title: "avisa" } });
    await s.ask({ t: "frame", sel: info.sel, frame: 0 });
    const said = (m) => m.t === "pass" && m.sel === info.sel && m.finished;
    const pass = await s.next(said, from);
    return (pass.warnings.some((w) => /damaged/.test(w)) ? pass : await Promise.race([s.next((m) => said(m) && m.warnings.some((w) => /damaged/.test(w)), from), new Promise((r) => setTimeout(r, 400, pass))])).warnings.filter((w) => /damaged/.test(w));
  };
  const said = ["a.gif is damaged, so some of its pictures may be wrong: x (in <Title>)"];
  assert.deepEqual(await damage(0), said);
  const reload = async (change) => {
    const next = s.next((m) => m.t === "project");
    change();
    await next;
  };
  await reload(() => write("avisos.tsx", film("<i />")));
  assert.deepEqual(await damage(), said, "el motor no lo repite");
  await reload(() => writeFileSync(file, Buffer.concat([gif, gif])));
  assert.deepEqual(await damage(), [], "arreglado");
});

test("al cerrar no queda ningún motor ni ninguna carpeta", posix, async (t) => {
  writeFileSync(join(dir, "engines"), "");
  const shm = () => ["/dev/shm", tmpdir()].flatMap((d) => (existsSync(d) ? readdirSync(d) : [])).filter((n) => n.startsWith(`fullgpu-bitmaps-${process.pid}-`));
  const others = shm().length;
  const s = await studio(t, write("index.tsx", TITLE("a")));
  const { info } = await s.ask({ t: "select", comp: "A" });
  await s.ask({ t: "frame", sel: info.sel, frame: 0 });
  assert.equal(shm().length, others + 1, "la de los píxeles de los lienzos");
  await s.close();
  assert.equal(shm().length, others);
  const pids = readFileSync(join(dir, "engines"), "utf8").trim().split("\n").map((l) => Number(l.split(" ")[0]));
  assert.ok(pids.length >= 2, "el de medir y el de pintar");
  for (const pid of pids) assert.throws(() => process.kill(pid, 0), /ESRCH/);
  assert.ok(!existsSync(`/proc/${pids[0]}`));
});

test("si cambia una fuente se estrenan los motores, y si no, siguen los mismos", posix, async (t) => {
  const WOFF2 = Buffer.concat([Buffer.from("wOF2"), Buffer.alloc(40)]);
  mkdirSync(join(dir, "css"), { recursive: true });
  writeFileSync(join(dir, "css", "uno.woff2"), WOFF2);
  write("css/a.css", '@font-face { font-family: Uno; src: url("./uno.woff2") } h1 { font-family: Uno }');
  writeFileSync(join(dir, "engines"), "");
  const entry = write("letras.tsx", TITLE("a", 'import "./css/a.css";'));
  const s = await studio(t, entry);
  /** Un fotograma tras cada recarga, y los motores que hay desde el principio: cuántos de cada, y si todos conocen la fuente. */
  const engines = async () => {
    const { info } = await s.ask({ t: "select", comp: "A" });
    assert.equal((await s.ask({ t: "frame", sel: info.sel, frame: 0 })).t, "frame");
    const lines = readFileSync(join(dir, "engines"), "utf8").trim().split("\n").map((l) => l.split(" "));
    const of = (mode) => lines.filter((l) => l[1] === mode).map((l) => l[0]);
    const knows = new Set(lines.filter((l) => l[1] === "knows" && l[2] === "Uno").map((l) => l[0]));
    return { measure: of("--measure").length, serve: of("--serve").length, know: [...of("--measure"), ...of("--serve")].filter((p) => knows.has(p)).length };
  };
  const reload = async (change) => {
    const next = s.next((m) => m.t === "project");
    change();
    await next;
  };
  assert.deepEqual(await engines(), { measure: 1, serve: 1, know: 2 });
  await reload(() => write("letras.tsx", TITLE("b", 'import "./css/a.css";')));
  assert.deepEqual(await engines(), { measure: 1, serve: 1, know: 2 }, "con las mismas fuentes no hace falta");
  await reload(() => writeFileSync(join(dir, "css", "uno.woff2"), Buffer.concat([WOFF2, WOFF2])));
  assert.deepEqual(await engines(), { measure: 2, serve: 2, know: 4 }, "el motor no relee un archivo que ya conoce");
  await reload(() => write("css/a.css", "h1 { font-family: Uno }"));
  assert.deepEqual(await engines(), { measure: 3, serve: 3, know: 4 }, "ni olvida una fuente que ya no está");
  const pass = await s.next((m) => m.t === "pass" && m.finished && m.warnings.length, 0);
  assert.match(pass.warnings.join(), /font "Uno" is not installed/);
});

test("vuelve a medir con sus fuentes si quien mide se cierra", posix, async (t) => {
  writeFileSync(join(dir, "engines"), "");
  mkdirSync(join(dir, "css"), { recursive: true });
  writeFileSync(join(dir, "css", "uno.woff2"), Buffer.concat([Buffer.from("wOF2"), Buffer.alloc(40)]));
  write("css/a.css", '@font-face { font-family: Uno; src: url("./uno.woff2") } h1 { font-family: Uno }');
  const s = await studio(t, write("letras.tsx", TITLE("a", 'import "./css/a.css";')));
  const title = async (title) => s.ask({ t: "frame", sel: (await s.ask({ t: "select", comp: "A", props: { title } })).info.sel, frame: 0 });
  await title("x");
  const rows = () => readFileSync(join(dir, "engines"), "utf8").trim().split("\n").map((l) => l.split(" "));
  const [pid] = rows().filter((l) => l[1] === "--measure").at(-1);
  process.kill(Number(pid), "SIGKILL");
  await new Promise((r) => setTimeout(r, 100));
  // El primero puede encontrárselo cerrado; el siguiente ya no.
  await title("yy");
  assert.equal((await title("zzz")).t, "frame");
  const [last] = rows().filter((l) => l[1] === "--measure").at(-1);
  assert.notEqual(last, pid);
  assert.ok(rows().some((l) => l[0] === last && l[1] === "knows"));
});
