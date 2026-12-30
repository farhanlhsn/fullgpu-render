// Tests del servidor de render y de su cliente con renders de mentira: escriben un archivo y avisan de su progreso.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { bundleId, createRenderServer, parseServeArgs, readRequest, safeJoin } from "./serve.mjs";
import { readCaptions } from "./subtitles.mjs";
import { connect, listBundle, readEvents, renderOnServer, ServerError, shareOut, stillOnServer } from "./remote.mjs";

const TOKEN = "0123456789abcdef0123";
const INFO = { composition: "Promo", width: 64, height: 36, fps: 30, durationInFrames: 100 };
const later = (ms = 0) => new Promise((r) => setTimeout(r, ms));

/** Un `run` de mentira. `hold`: promesa que retiene los renders hasta que se cumpla. */
function fakeRun({ hold, fail } = {}) {
  const seen = [];
  const run = (spec, { onProgress } = {}) => {
    seen.push(spec);
    let cancel;
    const stopped = new Promise((_, no) => (cancel = () => no(Object.assign(new Error("cancelled"), { name: "AbortError" }))));
    stopped.catch(() => {});
    const work = async () => {
      if (spec.task === "info") return INFO;
      onProgress(10, 100);
      await hold;
      if (fail) throw new Error(fail);
      const [a, b] = [spec.options.frames ?? [0, 99]].flat(2);
      writeFileSync(spec.out, `video ${JSON.stringify(spec.options.frames ?? null)}`);
      return { ...INFO, durationInFrames: undefined, codec: "h264", frames: spec.task === "still" ? [spec.options.frame] : b - a + 1, warnings: ["w"] };
    };
    return { done: Promise.race([work(), stopped]), cancel };
  };
  return { run, seen };
}

async function serving(t, options = {}) {
  const { server, close, workDir } = createRenderServer({ entries: { promo: "/p/index.tsx" }, ...options });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  t.after(close);
  const url = `http://127.0.0.1:${server.address().port}`;
  return { url, workDir, port: server.address().port, api: connect({ url, token: options.token }) };
}
const folder = (t) => {
  const dir = mkdtempSync(join(tmpdir(), "fullgpu-serve-test-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
};

test("los argumentos de serve: fuera de esta máquina hace falta un token", () => {
  const a = parseServeArgs(["--entry", "promo=src/index.tsx", "--port", "9000", "--concurrency", "2"]);
  assert.deepEqual([a.port, a.host, a.concurrency, a.token, Object.keys(a.entries)], [9000, "127.0.0.1", 2, null, ["promo"]]);
  assert.throws(() => parseServeArgs(["--entry", "a=b", "--host", "0.0.0.0"]), /needs a token/);
  assert.equal(parseServeArgs(["--entry", "a=b", "--host", "0.0.0.0"], { FULLGPU_TOKEN: TOKEN }).token, TOKEN);
  assert.throws(() => parseServeArgs(["--entry", "a=b", "--token", "corto"]), /at least 16/);
  assert.throws(() => parseServeArgs([]), /--entry/);
  assert.throws(() => parseServeArgs(["--entry", "../x=b"]), /<id>=<path>/);
  assert.throws(() => parseServeArgs(["--entry", "a=b", "--concurrency", "0"]), /at least 1/);
  assert.throws(() => parseServeArgs(["--entry", "a=b", "--open", "1"]), /Unknown option/);
});

test("las páginas de los <iframe> solo si lo dice quien lleva el servidor, no quien pide", async (t) => {
  assert.deepEqual([[], ["--allow-iframes"]].map((o) => parseServeArgs(["--entry", "a=b", ...o]).allowIframes), [false, true]);
  for (const allowIframes of [false, true]) {
    const { run, seen } = fakeRun();
    const { url } = await serving(t, { run, allowIframes });
    const ask = (body) => fetch(`${url}/compositions`, { method: "POST", body: JSON.stringify(body), headers: { "Content-Type": "application/json" } });
    assert.equal((await ask({ entry: "promo" })).status, 200);
    assert.equal(seen[0].remote.pages, allowIframes);
    assert.match((await (await ask({ entry: "promo", pages: true })).json()).error, /unknown field: pages/);
  }
});

test("ninguna ruta se sale de su carpeta", () => {
  assert.equal(safeJoin("/b", "assets/a b/ñ.png"), "/b/assets/a b/ñ.png");
  for (const bad of ["../x", "a/../../x", "/etc/passwd", "a//b", "a/./b", "", "a\\..\\b", "C:/x", "a\0b", "a/"]) assert.equal(safeJoin("/b", bad), null, bad);
});

test("una petición solo puede nombrar proyectos permitidos y opciones conocidas", () => {
  const known = { entries: { promo: "/p/index.tsx" }, bundleDir: (id) => `/b/${id}`, mediaRoot: "/m" };
  const base = { task: "render", entry: "/p/index.tsx", mediaRoot: "/m", composition: undefined, props: undefined, options: {}, container: "mp4", trusted: true };
  assert.deepEqual(readRequest({ entry: "promo", composition: "A", props: { a: 1 }, frames: [10, 19], part: "video", codec: "h265", crf: 20 }, known), { ...base, composition: "A", props: { a: 1 }, options: { frames: [10, 19], codec: "h265", crf: 20 }, part: "video" });
  assert.deepEqual(readRequest({ entry: "promo", frame: 5, container: "jpg", jpegQuality: 70 }, known), { ...base, task: "still", options: { frame: 5, jpegQuality: 70 }, container: "jpg" });
  assert.deepEqual(readRequest({ entry: "promo", container: "webm", codec: "vp9", muted: true, metadata: { title: "x" } }, known).container, "webm");
  const { mediaRoot, ...own } = base;
  assert.deepEqual(readRequest({ bundle: "x" }, known), { ...own, entry: "/b/x", trusted: false }, "lo que sube un cliente no es de fiar");
  const bad = (body, why) => assert.throws(() => readRequest(body, known), (e) => e.status >= 400 && e.status < 500 && why.test(e.message), JSON.stringify(body));
  bad({ entry: "/etc/passwd" }, /no entry/);
  bad({ entry: "constructor" }, /no entry/);
  for (const k of ["out", "separateAudioTo", "sequence", "imageSequencePattern", "publicDir", "mediaRoot", "overwrite", "trusted", "remote", "onLog"]) bad({ entry: "promo", [k]: "/tmp/x" }, new RegExp(`unknown field: ${k}`));
  bad({ entry: "promo", bundle: "x" }, /either/);
  bad({ entry: "promo", frames: [5, 2] }, /ends before/);
  bad({ entry: "promo", frames: "1,5,9" }, /use `frame`/);
  bad({ entry: "promo", part: "toString" }, /part/);
  bad({ entry: "promo", container: "../x" }, /container/);
  bad({ entry: "promo", container: "exe" }, /container/);
  bad({ entry: "promo", codec: "libx264 -f null" }, /--codec must be one of/);
  bad({ entry: "promo", codec: "vp8" }, /cannot go in a \.mp4/);
  bad({ entry: "promo", crf: "20 -vf x" }, /--crf/);
  bad({ entry: "promo", videoBitrate: "8M;x" }, /bitrate/);
  bad({ entry: "promo", videoBitrate: ["8M"] }, /wrong type/);
  bad({ entry: "promo", metadata: "a=b" }, /wrong type/);
  bad({ entry: "promo", frame: 1, codec: "h264", container: "mp4" }, /image extension/);
  bad({ entry: "promo", frame: 1.5 }, /one frame number/);
  bad([], /JSON object/);
});

test("un proyecto permitido también puede ser una carpeta de fullgpu bundle, con sus propios medios", (t) => {
  const dir = folder(t);
  writeFileSync(join(dir, "player.js"), "");
  const spec = readRequest({ entry: "web" }, { entries: { web: dir }, mediaRoot: "/m" });
  assert.deepEqual([spec.entry, "mediaRoot" in spec, spec.trusted], [dir, false, true]);
});

test("un render de principio a fin: cola, progreso, descarga por rangos y borrado", async (t) => {
  let go;
  const { run, seen } = fakeRun({ hold: new Promise((r) => (go = r)) });
  const { api, url, workDir } = await serving(t, { run });
  assert.deepEqual(await api.entries(), { entries: ["promo"], bundles: false });
  assert.equal((await api.composition({ entry: "promo" })).durationInFrames, 100);
  const a = await api.submit({ entry: "promo", props: { x: 1 } });
  const b = await api.submit({ entry: "promo" });
  assert.deepEqual([a.status, b.status, b.position], ["rendering", "queued", 0], "de uno en uno");
  await assert.rejects(api.download(a.id, join(folder(t), "x")), /the render is rendering/);
  const states = [];
  const wait = api.wait(b.id, (s) => states.push(s.status));
  await later(20);
  go();
  const end = await wait;
  assert.deepEqual([states[0], states.at(-1), end.progress, end.result.warnings], ["queued", "done", 1, ["w"]]);
  assert.deepEqual(seen.find((s) => s.props), { task: "render", entry: "/p/index.tsx", mediaRoot: undefined, composition: undefined, props: { x: 1 }, options: {}, out: join(workDir, "renders", `${a.id}.mp4`), remote: { trusted: true, allow: false, maxBytes: 1024e6, pages: false } });

  const part = await fetch(`${url}/renders/${a.id}/file`, { headers: { Range: "bytes=0-4" } });
  assert.deepEqual([part.status, part.headers.get("content-range"), await part.text()], [206, "bytes 0-4/10", "video"]);
  await api.remove(a.id);
  assert.ok(!existsSync(join(workDir, "renders", `${a.id}.mp4`)));
  await assert.rejects(api.status(a.id), (e) => e.status === 404 && !e.retry);
});

test("se cancela lo que espera y lo que está en marcha, y un fallo se cuenta", async (t) => {
  const { run } = fakeRun({ hold: new Promise(() => {}) });
  const { api } = await serving(t, { run });
  const [a, b] = [await api.submit({ entry: "promo" }), await api.submit({ entry: "promo" })];
  await api.remove(b.id);
  assert.equal((await api.status(b.id)).status, "canceled");
  await api.remove(a.id);
  assert.equal((await api.wait(a.id)).status, "canceled");
  const broken = await serving(t, { run: fakeRun({ fail: "missing media: a.mp4" }).run });
  const c = await broken.api.submit({ entry: "promo" });
  const end = await broken.api.wait(c.id);
  assert.deepEqual([end.status, end.error, end.file], ["error", "missing media: a.mp4", undefined]);
});

test("un render que no acaba se para solo y deja sitio al siguiente", async (t) => {
  const { api } = await serving(t, { run: fakeRun({ hold: new Promise(() => {}) }).run, timeout: 0.001 });
  const { id } = await api.submit({ entry: "promo" });
  const end = await api.wait(id);
  assert.deepEqual([end.status, end.error], ["error", "the render took more than 0.001 minutes"]);
});

test("rechaza lo que no debe entrar", async (t) => {
  const { url, port, api } = await serving(t, { run: fakeRun({ hold: new Promise(() => {}) }).run, maxQueue: 1 });
  const post = (headers, body = "{}") => fetch(`${url}/renders`, { method: "POST", headers, body }).then((r) => r.status);
  const json = { "Content-Type": "application/json" };
  assert.equal(await post({ "Content-Type": "text/plain" }), 415, "un formulario de otra web no puede mandar JSON");
  assert.equal(await post(json, "{"), 400);
  assert.equal(await post(json, `{"entry":"promo","props":{"a":"${"x".repeat(1.1e6)}"}}`).catch(() => 413), 413);
  assert.equal(await post({ ...json, Origin: "https://evil.example" }, '{"entry":"promo"}'), 403);
  const raw = (path, headers) => new Promise((ok) => request({ port, host: "127.0.0.1", path, headers }, (r) => (r.resume(), ok(r.statusCode))).end());
  assert.equal(await raw("/renders", { Host: "evil.example" }), 403, "un nombre de otro sitio que apunta aquí");
  assert.equal(await raw("/renders/%2e%2e%2f%2e%2e/file", { Host: "localhost" }), 404);
  assert.equal(await raw("/%E0%A4%A", { Host: "localhost" }), 400);
  assert.equal(await raw("/health", { Host: "x" }), 200);
  await api.submit({ entry: "promo" });
  await api.submit({ entry: "promo" });
  await assert.rejects(api.submit({ entry: "promo" }), (e) => e.status === 429 && e.retry);
});

test("con token no contesta a quien no lo tiene", async (t) => {
  const { url, api } = await serving(t, { run: fakeRun().run, token: TOKEN });
  for (const headers of [{}, { Authorization: "Bearer nope" }, { Authorization: `Basic ${TOKEN}` }]) assert.equal((await fetch(`${url}/renders`, { headers })).status, 401);
  assert.equal((await fetch(`${url}/health`)).status, 200);
  assert.deepEqual(await api.entries(), { entries: ["promo"], bundles: false });
});

test("los paquetes se suben una vez, enteros y sin salirse de su carpeta", async (t) => {
  const dir = folder(t);
  mkdirSync(join(dir, "assets/a b"), { recursive: true });
  writeFileSync(join(dir, "player.js"), "export const compositions = [];");
  writeFileSync(join(dir, "assets/a b/ñ#1.png"), "png");
  writeFileSync(join(dir, "index.html"), "no hace falta");
  const { id, files } = await listBundle(dir);
  assert.deepEqual(Object.keys(files), ["assets/a b/ñ#1.png", "player.js"]);

  const closed = await serving(t, { run: fakeRun().run });
  await assert.rejects(closed.api.uploadBundle(dir), /--allow-bundles/);

  const { run, seen } = fakeRun();
  const { api, url, workDir } = await serving(t, { run, allowBundles: true, token: TOKEN, maxUpload: 1 });
  const auth = { Authorization: `Bearer ${TOKEN}` };
  const put = (path, body = "x") => fetch(`${url}/bundles/${path}`, { method: "PUT", headers: auth, body }).then((r) => r.status);
  assert.equal(await put(`${id}/..%2f..%2fevil.js`), 400);
  assert.equal(await put("zz/player.js"), 400);
  assert.equal(await put(`${id}/player.js`, "x".repeat(1.1e6)).catch(() => 413), 413);
  assert.equal(await put(`${id}/player.js`, "otra cosa"), 200);
  await assert.rejects(api.submit({ bundle: id }), /upload it first/);
  const commit = (body) => fetch(`${url}/bundles/${id}`, { method: "POST", headers: { ...auth, "Content-Type": "application/json" }, body: JSON.stringify(body) });
  assert.equal((await commit({ files: { "player.js": "0" } })).status, 400, "la huella no cuadra");
  assert.match((await (await commit({ files })).json()).error, /missing file|damaged/);

  assert.equal(await api.uploadBundle(dir), id);
  assert.equal(readFileSync(join(workDir, "bundles", id, "assets/a b/ñ#1.png"), "utf8"), "png");
  const { id: render } = await api.submit({ bundle: id });
  assert.equal((await api.wait(render)).status, "done");
  assert.deepEqual([seen[0].entry, seen[0].remote.trusted], [join(workDir, "bundles", id), false]);
  assert.equal(bundleId({ b: "1", a: "2" }), bundleId({ a: "2", b: "1" }));
});

test("renderOnServer deja el vídeo, cuenta el progreso y no deja nada en el servidor", async (t) => {
  const { api, url } = await serving(t, { run: fakeRun().run });
  const out = join(folder(t), "sub/v.mp4");
  const progress = [];
  const r = await renderOnServer({ url, entry: "promo", frames: [10, 19], out, onProgress: (p) => progress.push(p.frames) });
  assert.equal(readFileSync(out, "utf8"), "video [10,19]");
  assert.deepEqual([r.frames, r.composition, r.warnings, progress.at(-1)], [10, "Promo", ["w"], 10]);
  assert.deepEqual((await api.status("x").catch((e) => e)).status, 404);
  assert.deepEqual((await (await fetch(`${url}/renders`)).json()).renders, []);
  await assert.rejects(renderOnServer({ url, entry: "promo", frames: [10, 100], out }), /outside the composition \(0-99\)/);
  await assert.rejects(renderOnServer({ url, entry: "promo", out: join(folder(t), "x.webm"), parts: 2 }), /vp8 cannot be split into parts \(these can: h264, h265, av1\)/);
  await assert.rejects(renderOnServer({ url: "http://127.0.0.1:1", entry: "promo", out: "x.mp4", crf: 90 }), /--crf for h264/, "sin preguntar a nadie");
  await assert.rejects(renderOnServer({ url, entry: "promo", out, sequence: false }), /unknown field: sequence/);
  await assert.rejects(renderOnServer({ url, entry: "nope", out }), (e) => e instanceof ServerError && e.status === 404);
});

test("los subtítulos los pone el cliente al final, y el servidor ni se entera", async (t) => {
  if (!/ libx264 /.test(spawnSync("ffmpeg", ["-hide_banner", "-encoders"], { encoding: "utf8" }).stdout ?? "")) return t.skip("necesita ffmpeg con libx264");
  const at = folder(t);
  execFileSync("ffmpeg", ["-v", "error", "-f", "lavfi", "-i", "testsrc2=s=256x144:r=30:d=4", "-c:v", "libx264", "-pix_fmt", "yuv420p", join(at, "real.mp4")]);
  const seen = [];
  const run = (spec) => {
    seen.push(spec);
    if (spec.task !== "info") copyFileSync(join(at, "real.mp4"), spec.out);
    return { done: Promise.resolve(spec.task === "info" ? INFO : { ...INFO, codec: "h264", frames: 100, warnings: [] }), cancel() {} };
  };
  const { url } = await serving(t, { run });
  const out = join(at, "v.mp4");
  const captions = [{ text: "Hello there", startMs: 1000, endMs: 2000, pageBreakAfter: true }];
  const r = await renderOnServer({ url, entry: "promo", out, captions });
  assert.deepEqual(r.captions, { count: 1, kind: "cea608" });
  assert.ok(seen.every((s) => !("captions" in (s.options ?? {}))));
  const [back] = await readCaptions(out);
  assert.equal(back.text, "Hello there");
  await assert.rejects(renderOnServer({ url, entry: "promo", out: join(at, "v.webm"), captions }), /cannot carry/);
});

test("un fotograma suelto, con el formato de su extensión", async (t) => {
  const { run, seen } = fakeRun();
  const { url } = await serving(t, { run });
  const out = join(folder(t), "a.webp");
  const r = await stillOnServer({ url, entry: "promo", frame: 7, scale: 2, out });
  assert.ok(existsSync(out));
  assert.deepEqual([r.composition, r.frame, seen[0].task, seen[0].options], ["Promo", 7, "still", { scale: 2, frame: 7 }]);
  await assert.rejects(stillOnServer({ url, entry: "promo", out: "x.mp4" }), /image extension/);
});

test("lo que no se puede cortar lo hace entero un solo servidor", async (t) => {
  const { run, seen } = fakeRun();
  const [a, b] = [await serving(t, { run }), await serving(t, { run })];
  const r = await renderOnServer({ url: [a.url, b.url], entry: "promo", out: join(folder(t), "v.webm"), codec: "vp9" });
  assert.equal(r.parts.length, 1);
  assert.deepEqual(seen.filter((s) => s.task === "render").map((s) => [s.part, s.options]), [[undefined, { codec: "vp9" }]]);
});

test("cancelar renderOnServer para el render del servidor", async (t) => {
  const { url } = await serving(t, { run: fakeRun({ hold: new Promise(() => {}) }).run });
  const stop = new AbortController();
  const work = renderOnServer({ url, entry: "promo", out: join(folder(t), "v.mp4"), signal: stop.signal });
  setTimeout(() => stop.abort(new Error("ya no")), 150);
  await assert.rejects(work, /ya no/);
  await later(50);
  assert.deepEqual((await (await fetch(`${url}/renders`)).json()).renders.map((r) => r.status), ["canceled"]);
});

test("shareOut reparte, reintenta en otro trabajador y deja al que falla siempre", async () => {
  const flaky = (retry) => Object.assign(new Error("caído"), { retry });
  const by = [];
  const out = await shareOut([1, 2, 3, 4], ["bien", "mal"], async (n, w) => {
    await later(1);
    if (w === "mal") throw flaky(true);
    by.push(n);
    return n * 10;
  }, { wait: 1 });
  assert.deepEqual(out, [10, 20, 30, 40], "en orden aunque se hagan en otro");
  assert.equal(by.length, 4);
  await assert.rejects(shareOut([1], ["a", "b"], async () => { throw flaky(false); }, { wait: 1 }), /caído/);
  await assert.rejects(shareOut([1, 2], ["mal"], async () => { throw flaky(true); }, { wait: 1 }), /caído/);
});

test("lee eventos partidos por cualquier sitio", async () => {
  const text = 'event: status\ndata: {"a":1}\n\n: ping\n\nevent: done\ndata: {"b":\ndata: 2}\n\n';
  const bytes = new TextEncoder().encode(text);
  const body = new ReadableStream({ start(c) { for (let i = 0; i < bytes.length; i += 7) c.enqueue(bytes.slice(i, i + 7)); c.close(); } });
  assert.deepEqual(await Array.fromAsync(readEvents(body)), [{ a: 1 }, { b: 2 }]);
});
