// Tests de los trabajos en su propio proceso. Los renders de verdad necesitan una GPU: aquí solo se pregunta por la composición.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startJob } from "./job.mjs";
import { bitmapStore } from "./bitmap.mjs";
import { confine, mediaFiles } from "./chunks.mjs";
import { bitmap, compile, composition } from "./compose.mjs";
import { FontFiles } from "./font-files.mjs";
import { AbsoluteFill, CanvasImage, Img } from "./react/remotion.mjs";
import { loadImage, videoFrame } from "./react/canvas.mjs";
import { fetch, resetEnv } from "./react/env.mjs";
import { useEffect, useState } from "./react/hooks.mjs";
import { reactComposition } from "./react/project.mjs";
import { createElement as h } from "./react/runtime.mjs";
import { setRules } from "./media-cache.mjs";
import { mediaRules } from "./media-rules.mjs";

const dir = mkdtempSync(join(tmpdir(), "fullgpu-job-"));
test.after(() => rmSync(dir, { recursive: true, force: true }));
const entry = (name, code) => {
  const file = join(dir, `${name}.mjs`);
  writeFileSync(file, code);
  return file;
};
const COMPOSE = JSON.stringify(new URL("./compose.mjs", import.meta.url).href);

test("da los datos de una composición, que no ve el token del servidor", async (t) => {
  const before = process.env.FULLGPU_TOKEN;
  process.env.FULLGPU_TOKEN = "secreto";
  t.after(() => (before == null ? delete process.env.FULLGPU_TOKEN : (process.env.FULLGPU_TOKEN = before)));
  const file = entry("clip", `import { composition } from ${COMPOSE};
    export default composition({ width: process.env.FULLGPU_TOKEN ? 1 : 64, height: 36, durationInFrames: 9 }, () => []);`);
  assert.deepEqual(await startJob({ task: "info", entry: file }).done, { composition: "clip", width: 64, height: 36, fps: 30, durationInFrames: 9 });
});

test("lo que falla o se cierra en una composición llega como un error", async () => {
  await assert.rejects(startJob({ task: "info", entry: entry("throws", 'throw new Error("falta algo");') }).done, /falta algo/);
  await assert.rejects(startJob({ task: "info", entry: entry("exits", 'console.error("adiós"); process.exit(7);') }).done, /ended unexpectedly \(code 7\): adiós/);
});

test("cancelar cierra también una composición colgada", async () => {
  const job = startJob({ task: "info", entry: entry("hangs", "for (;;);") });
  setTimeout(() => job.cancel(), 300);
  await assert.rejects(job.done, { name: "AbortError" });
});

/** Reglas de un encargo con estas props sobre un proyecto cuyo código es `code`. `cached` es lo que haría la caché. */
const rulesFor = (how, props, more = {}) => mediaRules(how, { props, dir: join(dir, "m"), project: { mediaRoot: join(dir, "public"), ...more } });
const DENIED = /does not load remote media chosen in a request.*--allow-remote-media/;

test("las URL de las props no se descargan sin permiso, ni se miran en la caché; las del código sí", async () => {
  const code = entry("code", 'const logo = "https://a.invalid/logo.png"; const b = `https://b.invalid/${x}`;');
  const kept = join(dir, "kept.png");
  writeFileSync(kept, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0]));
  const ask = async (how, props, url) => {
    let asked = false;
    const file = await rulesFor(how, props, { code }).download(url, async () => ((asked = true), kept)).catch((e) => e.message);
    return asked ? "cache" : file;
  };
  assert.equal(await ask({ trusted: true }, undefined, "https://b.invalid/1.png"), "cache");
  assert.equal(await ask({ trusted: true }, {}, "https://b.invalid/1.png"), "cache");
  assert.equal(await ask({ trusted: true }, { x: 1 }, "https://a.invalid/logo.png"), "cache");
  assert.match(await ask({ trusted: true }, { x: 1 }, "https://b.invalid/1.png"), DENIED);
  assert.match(await ask({ trusted: true }, { x: 1 }, "https://a.invalid/logo.pn"), DENIED);
  assert.match(await ask({ trusted: false }, undefined, "https://a.invalid/logo.png"), DENIED);
  // Con permiso se intenta descargar aparte, y un nombre que no existe (.invalid) lo demuestra sin salir de aquí.
  assert.match(await ask({ trusted: false, allow: true }, { x: 1 }, "https://b.invalid/1.png"), /could not download/);
  assert.match(await ask({ trusted: true, allow: true }, { x: 1 }, "http://127.0.0.1:9/a.png"), /not a public address/);
});

test("lo de la caché también se revisa: una lista de reproducción haría leer otros archivos", async () => {
  const list = join(dir, "list.mp4");
  writeFileSync(list, "#EXTM3U\n/etc/passwd\n");
  await assert.rejects(rulesFor({ trusted: true }).download("https://a.invalid/v.mp4", async () => list), /is not an image, a video or a sound/);
});

test("las fuentes y las hojas de estilos siguen las mismas reglas, también en el hilo que mide", async () => {
  const code = entry("fonts", "const x = 1;");
  const css = "@import url(https://sheets.invalid/a.css); @font-face { font-family: A; src: url('https://fonts.invalid/a.woff2') }";
  const rules = rulesFor({ trusted: true }, { x: 1 }, { code, css });
  const other = structuredClone(rules.spec());
  const ask = async (own, url, kind) => own.download(url, async () => "cache", kind).catch((e) => e.message);
  const all = (url, kind) => Promise.all([rules, mediaRules(other.remote, other)].map((r) => ask(r, url, kind)));
  assert.deepEqual(await all("https://fonts.invalid/a.woff2", "font"), ["cache", "cache"]);
  assert.deepEqual(await all("https://sheets.invalid/a.css", "css"), ["cache", "cache"]);
  for (const text of await all("https://cdn.invalid/b.woff2", "font")) assert.match(text, DENIED);
  // Las que nombra una hoja de las suyas también valen; las de una elegida por el cliente, no.
  rules.vouch("https://sheets.invalid/a.css", ["https://cdn.invalid/b.woff2"]);
  rules.vouch("https://evil.invalid/a.css", ["https://cdn.invalid/c.woff2"]);
  assert.equal(await ask(rules, "https://cdn.invalid/b.woff2", "font"), "cache");
  assert.match(await ask(rules, "https://cdn.invalid/c.woff2", "font"), DENIED);
  const again = rules.spec();
  assert.equal(await ask(mediaRules(again.remote, again), "https://cdn.invalid/b.woff2", "font"), "cache");
});

test("una fuente que el encargo no puede usar es un aviso", async (t) => {
  const outside = join(dir, "outside.ttf");
  writeFileSync(outside, Buffer.from("\0\x01\0\0resto", "latin1"));
  setRules(rulesFor({ trusted: false, allow: true }, { x: 1 }));
  t.after(() => setRules(null));
  const warnings = [];
  const files = new FontFiles({ mediaRoot: join(dir, "public"), cache: join(dir, "faces"), timeout: 1000 });
  const source = (src) => files.source({ family: "F", src: [src] }, { installed: () => false, warn: (m) => warnings.push(m) });
  assert.equal(await source(outside), null);
  assert.equal(await source("http://127.0.0.1:9/a.woff2"), null); // ni la descarga ni la dirección privada
  assert.match(warnings[0], /"F" is not used: /);
  assert.match(warnings[1], /could not be downloaded from .*(refused|public address)/);
});

test("un componente solo abre archivos de la carpeta de medios y los que importa el código", () => {
  const logo = join(dir, "src/logo.png");
  const { file } = rulesFor({ trusted: true }, { x: 1 }, { assets: [logo] });
  for (const ok of [join(dir, "public/a/b.json"), logo, join(dir, "m/x.png")]) file(ok);
  for (const bad of ["/etc/passwd", join(dir, "publico/a.json"), join(dir, "src/otro.png")]) assert.throws(() => file(bad), (e) => /outside the media folder/.test(e.message) && !e.message.includes(dir));
});

test("todo lo que un componente trae de fuera pasa por las reglas: fondos de CSS, imágenes de un lienzo, vídeos y datos", async (t) => {
  setRules(rulesFor({ trusted: false }, { x: 1 }));
  t.after(() => (setRules(null), resetEnv()));
  resetEnv({ mediaRoot: join(dir, "public") });
  const url = "https://chosen.invalid/a.png";
  const root = join(dir, "public");
  const layout = (component) => compile(reactComposition({ id: "T", width: 64, height: 36, fps: 30, durationInFrames: 1, component, defaultProps: {} }, { measure: async () => [], warn() {} }),
    { mediaRoot: root, measure: async () => [], probe: async () => ({ w: 1, h: 1 }), bitmaps: null });
  const seen = (component) => layout(component).then(() => "drawn", (e) => e.message);
  const later = (start) => () => {
    const [error, setError] = useState(null);
    useEffect(() => void start().then(() => setError(new Error("read")), setError), []);
    if (error) throw error;
    return null;
  };
  const ways = {
    "un fondo": () => h(AbsoluteFill, { style: { backgroundImage: `linear-gradient(red, blue), url("${url}")` } }),
    "un <Img>": () => h(Img, { src: url, style: { width: 10, height: 10 } }),
    "un <CanvasImage>": () => h(CanvasImage, { src: url, width: 10, height: 10 }),
    "una textura": later(() => loadImage(url)),
    "un vídeo en una textura": later(async () => videoFrame(url, 0, 1)),
    "fetch()": later(() => fetch(url)),
  };
  for (const [what, way] of Object.entries(ways)) assert.match(await seen(way), DENIED, what);
  // Un archivo de fuera de la carpeta: los del motor se miran antes de pintar (inspector() en job.mjs), y los demás, al abrirlos.
  assert.throws(((l) => () => confine(l, root, [root]))(await layout(() => h(AbsoluteFill, { style: { backgroundImage: 'url("../outside.png")' } }))), /outside the media folder/);
  assert.match(await seen(later(() => loadImage("../outside.png"))), /outside the media folder/);
  // Los píxeles que calcula JS van en una carpeta temporal: es de las nuestras.
  const bitmaps = bitmapStore();
  t.after(() => bitmaps.dispose());
  const pixels = composition({ width: 1, height: 1, durationInFrames: 1 }, () => [bitmap({ data: new Uint8Array(4), pixelWidth: 1, pixelHeight: 1, width: 1, height: 1 })]);
  const drawn = await compile(pixels, { mediaRoot: root, bitmaps });
  assert.equal(mediaFiles(drawn).length, 1);
  confine(drawn, root, rulesFor({}, {}).files());
});

/** Un servidor local y `ask(how, url, init)`, que pide como un encargo con props. Los nombres llevan a él, y `isPublic` dice si es internet. */
async function api(t, code, { isPublic, names = {} }) {
  const hits = [];
  const server = createServer(async (req, res) => {
    let body = "";
    for await (const part of req) body += part;
    hits.push(`${req.method} ${req.headers.host.split(":")[0]}${req.url}`);
    const to = /^\/go\?(.*)/.exec(req.url)?.[1];
    if (to) return res.writeHead(302, { Location: decodeURIComponent(to) }).end();
    res.writeHead(req.url === "/none" ? 404 : 200, { "Content-Type": "application/json" }).end(JSON.stringify({ url: req.url, method: req.method, body, key: req.headers.authorization ?? null }));
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  t.after(() => server.close());
  const { port } = server.address();
  let resolved = 0;
  const net = {
    lookup: (name, options, done) => (resolved++, done(null, [{ address: names[name] ?? "127.0.0.1", family: 4 }])),
    isAllowed: (a) => isPublic && a === "127.0.0.1",
  };
  const file = entry(`api-${port}`, code.replaceAll("PORT", port));
  const ask = (how, url, init) => mediaRules(how, { props: { x: 1 }, dir: join(dir, "m"), project: { mediaRoot: join(dir, "public"), code: file }, net }).fetch(url.replace("PORT", port), init);
  return { hits, ask, port, lookups: () => resolved };
}
const OWNER = { trusted: true };
const MUST_BE_WHOLE = /public address: to read from a private address, the entry's code must have the whole URL/;

test("fetch() del código a un sitio suyo de internet: cualquier ruta y método; los que elige el cliente, no", async (t) => {
  const s = await api(t, "fetch(`http://api.example:PORT/items/${id}`)", { isPublic: true });
  const res = await s.ask(OWNER, "http://api.example:PORT/items/7", { method: "POST", body: "hola", headers: { Authorization: "k" } });
  assert.deepEqual([res.status, res.ok, res.headers.get("content-type"), await res.json()], [200, true, "application/json", { url: "/items/7", method: "POST", body: "hola", key: "k" }]);
  assert.equal((await s.ask(OWNER, "http://api.example:PORT/none")).status, 404, "un 404 es una respuesta, como en fetch()");
  assert.equal(await (await s.ask(OWNER, "data:,x")).text(), "x");
  const before = s.hits.length;
  for (const url of ["http://other.example:PORT/", "http://api.example:1/x", "http://169.254.169.254/latest", "http://api.example.evil.example:PORT/"]) await assert.rejects(s.ask(OWNER, url), DENIED, url);
  await assert.rejects(s.ask({}, "http://api.example:PORT/items/7"), DENIED, "un paquete subido no es de quien lleva el servidor");
  await assert.rejects(s.ask({ trusted: true, allow: true }, "http://other.example:PORT/", { method: "POST" }), /only reads/);
  assert.equal(s.hits.length, before, "ni se ha conectado");
  assert.equal((await s.ask({ allow: true }, "http://other.example:PORT/")).status, 200);
});

test("fetch() del código a una dirección privada: solo si la URL entera está en el código", async (t) => {
  const s = await api(t, 'fetch(`http://inside.example:PORT/items/${id}`); fetch("http://inside.example:PORT/list?all=1"); fetch("http://127.0.0.1:PORT"); fetch(`http://localhost:PORT/${a}`);', { isPublic: false });
  assert.equal((await (await s.ask(OWNER, "http://inside.example:PORT/list?all=1")).json()).url, "/list?all=1");
  assert.equal((await s.ask(OWNER, "http://127.0.0.1:PORT")).status, 200, "sin la barra del final, como está escrita");
  const before = s.hits.length;
  for (const url of ["http://inside.example:PORT/items/7", "http://inside.example:PORT/list?all=2", "http://inside.example:PORT/list", "http://127.0.0.1:PORT/admin", "http://localhost:PORT/x"]) {
    for (const how of [OWNER, { trusted: true, allow: true }]) await assert.rejects(s.ask(how, url), MUST_BE_WHOLE, url);
  }
  assert.equal(s.hits.length, before, "ni se ha conectado");
});

test("fetch() del código: cada redirección y la dirección de verdad pasan por lo mismo", async (t) => {
  const code = "fetch(`http://api.example:PORT/${id}`); fetch(`http://inside.example:PORT/${id}`); fetch('http://inside.example:PORT/open'); fetch('http://api.example:PORT/go?http://cdn.example:PORT/a');";
  const s = await api(t, code, { isPublic: true, names: { "inside.example": "127.0.0.2" } });
  const go = (to) => s.ask(OWNER, `http://api.example:PORT/go?${encodeURIComponent(to.replace("PORT", s.port))}`, { headers: { Authorization: "k" } });
  const ok = await go("/items/1");
  assert.deepEqual([ok.redirected, new URL(ok.url).pathname, (await ok.json()).key], [true, "/items/1", "k"]);
  const before = s.hits.length;
  await assert.rejects(go("http://inside.example:PORT/admin"), MUST_BE_WHOLE);
  await assert.rejects(go("http://169.254.169.254/latest"), DENIED);
  await assert.rejects(go("http://other.example:PORT/a"), DENIED, "un sitio que el código no nombra");
  await assert.rejects(go("http://inside.example:PORT/open"), /could not download/, "entera en el código, se intenta (ahí no hay nadie)");
  await assert.rejects(go("file:///etc/passwd"), DENIED);
  assert.ok(s.hits.slice(before).every((h) => h.startsWith("GET api.example/go")), String(s.hits.slice(before)));
  // Una dirección escrita entera la ha elegido quien lleva el servidor: puede seguir hasta otro sitio de internet, sin las credenciales.
  const far = await s.ask(OWNER, `http://api.example:PORT/go?http://cdn.example:${s.port}/a`, { headers: { Authorization: "k" } });
  assert.deepEqual([new URL(far.url).hostname, (await far.json()).key], ["cdn.example", null]);
  const count = s.lookups();
  await s.ask(OWNER, "http://api.example:PORT/once");
  assert.equal(s.lookups(), count + 1, "el nombre se resuelve una vez, al conectar: no puede cambiar después de mirarlo");
});

// ---------- Páginas de <iframe> ----------

test("lo que piden las páginas de los <iframe> solo llega a internet, aunque la dirección privada esté en el código", async (t) => {
  const s = await api(t, 'const a = <iframe src="http://inside.example:PORT/panel" />; const b = <iframe src={`http://api.example:PORT/${id}`} />;', { isPublic: true, names: { "inside.example": "127.0.0.2" } });
  const page = (how, props, url, init) => mediaRules(how, { props, dir: join(dir, "m"), project: { mediaRoot: join(dir, "public"), code: join(dir, `api-${s.port}.mjs`) }, net: { lookup: (name, o, done) => done(null, [{ address: name === "inside.example" ? "127.0.0.2" : "127.0.0.1", family: 4 }]), isAllowed: (a) => a === "127.0.0.1" } }).page(url.replace("PORT", s.port), init);
  for (const how of [OWNER, { trusted: true, allow: true }, {}]) {
    for (const props of [undefined, { x: 1 }]) {
      assert.equal((await page(how, props, "http://cdn.example:PORT/a.js")).status, 200);
      const before = s.hits.length;
      for (const url of ["http://inside.example:PORT/panel", "http://169.254.169.254/latest", "http://127.0.0.2:PORT/", `http://api.example:PORT/go?${encodeURIComponent(`http://inside.example:${s.port}/panel`)}`]) await assert.rejects(page(how, props, url), /public address/, url);
      assert.ok(s.hits.slice(before).every((h) => /go\?/.test(h)), "ni se ha conectado");
    }
  }
  // Escribir, solo en los sitios del código y si no ha podido elegirlos el cliente.
  const post = { method: "POST", body: "x" };
  assert.equal((await page(OWNER, undefined, "http://cdn.example:PORT/api", post)).status, 200);
  assert.equal((await page(OWNER, { x: 1 }, "http://api.example:PORT/api", post)).status, 200);
  await assert.rejects(page(OWNER, { x: 1 }, "http://cdn.example:PORT/api", post), /only reads/);
  await assert.rejects(page({}, undefined, "http://api.example:PORT/api", post), /only reads/);
});

test("un <iframe> en un encargo: solo con permiso, y su página no sale de la carpeta de medios ni de internet", { skip: process.platform === "win32" && "necesita ejecutar un script", timeout: 60_000 }, async (t) => {
  const root = join(dir, "web");
  mkdirSync(root, { recursive: true });
  for (const [name, text] of [[".env", "CLAVE=1"], ["blue.svg", '<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"/>']]) writeFileSync(join(root, name), text);
  writeFileSync(join(dir, "fuera.html"), "secreto");
  const engine = join(dir, "engine.cjs");
  writeFileSync(engine, `#!${process.execPath}\nrequire("readline").createInterface({ input: process.stdin }).on("line", (l) => JSON.parse(l).end && (console.log("{}"), process.exit(0)));`, { mode: 0o755 });
  const file = join(dir, "web.jsx");
  writeFileSync(file, `import { Composition, registerRoot, IFrame } from "remotion";
registerRoot(() => <Composition id="C" component={({ html }) => <IFrame srcDoc={html} />} width={100} height={50} fps={30} durationInFrames={1} />);`);
  const hits = [];
  const server = createServer((req, res) => (hits.push(req.url), res.end("x")));
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const { FULLGPU_BIN, FULLGPU_CHROME } = process.env;
  const put = (k, v) => (v == null ? delete process.env[k] : (process.env[k] = v));
  t.after(() => (server.close(), put("FULLGPU_BIN", FULLGPU_BIN), put("FULLGPU_CHROME", FULLGPU_CHROME)));
  put("FULLGPU_BIN", engine);
  const inside = `http://127.0.0.1:${server.address().port}`;
  const html = `<img src="blue.svg"><img src=".env"><img src="${inside}/a.png"><img src="file://${join(dir, "fuera.html")}"><iframe src="${inside}/panel"></iframe><script>fetch("${inside}/b").catch(() => {})</script>`;
  const ask = async (remote) => (await startJob({ task: "still", entry: file, mediaRoot: root, composition: "C", props: { html }, options: {}, out: join(dir, "web.png"), remote: { trusted: true, ...remote } }).done).warnings;
  put("FULLGPU_CHROME", join(dir, "no-hay")); // sin permiso ni se busca
  assert.deepEqual(await ask({}), ["<iframe>: this server does not draw web pages (its operator can allow it with --allow-iframes)"]);
  if (!FULLGPU_CHROME) return;
  put("FULLGPU_CHROME", FULLGPU_CHROME);
  const warnings = (await ask({ pages: true })).join("\n");
  assert.deepEqual(hits, []);
  for (const why of [/127\.0\.0\.1:\d+\/a\.png is not a public address/, /127\.0\.0\.1:\d+\/panel is not a public address/, /\.env is not found/, /fuera\.html/]) assert.match(warnings, why);
  assert.ok(!warnings.includes("blue.svg") && !warnings.includes(dir), warnings);
});
