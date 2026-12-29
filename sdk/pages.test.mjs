import { test, after } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { deflateSync, crc32 } from "node:zlib";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { launchChrome } from "./chrome.mjs";
import { decodePng, pageCamera } from "./pages.mjs";
import { fetchFile } from "./platform.mjs";

const { FULLGPU_CHROME: CHROME } = process.env;
const withChrome = { skip: CHROME ? false : "falta FULLGPU_CHROME", timeout: 60_000 };

const root = mkdtempSync(join(tmpdir(), "paginas-"));
mkdirSync(join(root, "sub"));
writeFileSync(join(root, "sub/red.css"), "body { margin: 0; background: rgb(255, 0, 0) }");
writeFileSync(join(root, "sub/page.html"), '<!doctype html><link rel="stylesheet" href="red.css"><p id="p">hola</p>');
writeFileSync(join(root, "frame.html"), "<!doctype html><body style='margin:0'><script>document.body.style.background = `rgb(${new URLSearchParams(location.search).get('frame')}, 0, 0)`</script>");
writeFileSync(join(root, "con espacios #1.html"), "<!doctype html><body style='background:rgb(1, 2, 3)'>");
writeFileSync(join(root, "blue.svg"), '<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"><rect width="10" height="10" fill="rgb(0,0,255)"/></svg>');
writeFileSync(join(tmpdir(), "fuera.html"), "<body style='background:red'>secreto");

const cameras = [];
const camera = (options) => {
  const made = pageCamera({ mediaRoot: root, ...options });
  cameras.push(made);
  return made;
};
after(() => Promise.all(cameras.map((c) => c.close())));
const shared = CHROME && camera();
const at = ({ data, width }, x, y) => [...data.subarray((y * width + x) * 4, (y * width + x) * 4 + 4)];
const body = (style, inside = "") => `<!doctype html><body style="margin:0;${style}">${inside}`;
const shoot = (spec, cam = shared) => cam.capture({ width: 20, height: 10, ...spec });

// ---------- PNG ----------

const chunk = (type, data) => {
  const all = Buffer.concat([Buffer.from(type, "latin1"), data]);
  const out = Buffer.alloc(all.length + 8);
  out.writeUInt32BE(data.length, 0);
  all.copy(out, 4);
  out.writeUInt32BE(crc32(all), all.length + 4);
  return out;
};
function png(width, height, type, rows) {
  const head = Buffer.alloc(13);
  head.writeUInt32BE(width, 0);
  head.writeUInt32BE(height, 4);
  head.set([8, type, 0, 0, 0], 8);
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk("IHDR", head), chunk("IDAT", deflateSync(Buffer.from(rows.flat()))), chunk("IEND", Buffer.alloc(0))]);
}

test("decodePng: los cinco filtros, con alfa y sin él, y recortando lo que sobra", async () => {
  // Cada fila: el filtro y las diferencias.
  const rows = [
    [0, 10, 20, 30, 255, 50, 60, 70, 128],
    [1, 1, 2, 3, 255, 4, 5, 6, 0],
    [2, 1, 1, 1, 1, 1, 1, 1, 1],
    [3, 5, 5, 5, 5, 5, 5, 5, 5],
    [4, 7, 7, 7, 7, 7, 7, 7, 7],
  ];
  const { data, width, height } = await decodePng(png(2, 5, 6, rows), 2, 5);
  assert.deepEqual([width, height], [2, 5]);
  assert.deepEqual([...data], [
    10, 20, 30, 255, 50, 60, 70, 128,
    1, 2, 3, 255, 5, 7, 9, 255,
    2, 3, 4, 0, 6, 8, 10, 0,
    6, 6, 7, 5, 11, 12, 13, 7,
    13, 13, 14, 12, 20, 20, 21, 19,
  ]);
  const rgb = await decodePng(png(2, 1, 2, [[1, 1, 2, 3, 1, 1, 1]]), 1, 1);
  assert.deepEqual([...rgb.data], [1, 2, 3, 255]);
  const wide = await decodePng(png(1, 1, 2, [[0, 1, 2, 3]]), 2, 2);
  assert.deepEqual([...wide.data], [1, 2, 3, 255, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]);
});

// ---------- Sin navegador ----------

test("sin navegador no hay foto, y se dice qué instalar; solo se busca al pedir la primera", async () => {
  let asked = 0;
  const cam = pageCamera({ mediaRoot: root, find: () => (asked++, null) });
  assert.equal(asked, 0);
  assert.deepEqual(await shoot({ srcDoc: "a" }, cam), { notes: ["it needs a browser to draw the page, and no browser was found: install Chrome, Chromium, Edge or Brave, or set FULLGPU_CHROME to the program of one"] });
  await shoot({ srcDoc: "b" }, cam);
  assert.equal(asked, 1);
  const bad = pageCamera({ mediaRoot: root, find: () => { throw new Error("FULLGPU_CHROME is /x, and there is no program there"); } });
  assert.match((await shoot({ srcDoc: "a" }, bad)).notes[0], /FULLGPU_CHROME is \/x/);
  await cam.close();
});

test("`dry` (fullgpu check): no lanza el navegador, solo dice si falta", async () => {
  const launch = () => assert.fail("no tenía que lanzarlo");
  assert.deepEqual(await shoot({ srcDoc: "a" }, pageCamera({ mediaRoot: root, dry: true, find: () => "/x", launch })), { notes: [] });
  assert.match((await shoot({ srcDoc: "a" }, pageCamera({ mediaRoot: root, dry: true, find: () => null, launch }))).notes[0], /no browser was found/);
  // Y si falta el archivo.
  const dry = pageCamera({ mediaRoot: root, dry: true, find: () => "/x", launch });
  for (const src of ["sub/page.html?a=1#b", "/sub/page.html", "con espacios #1.html", "https://example.com/", "data:text/html,a"]) assert.deepEqual((await shoot({ src }, dry)).notes, [], src);
  assert.match((await shoot({ src: "sub/100%.html?a" }, dry)).notes[0], /^sub\/100%\.html is not found in the media folder/);
});

// ---------- Páginas ----------

test("srcDoc: sus colores, y lo que no pinta es transparente", withChrome, async () => {
  const got = await shoot({ srcDoc: body("", '<div style="width:10px;height:10px;background:rgb(0,128,0)"></div>') });
  assert.deepEqual([got.width, got.height, got.notes], [20, 10, []]);
  assert.deepEqual(at(got, 5, 5), [0, 128, 0, 255]);
  assert.deepEqual(at(got, 15, 5), [0, 0, 0, 0]);
  const half = await shoot({ srcDoc: body("background:rgba(255,0,0,.5)") });
  assert.deepEqual(at(half, 5, 5).map((v) => Math.round(v / 2)), [128, 0, 0, 64]);
});

test("una página de la carpeta de medios, con sus rutas relativas y su consulta", withChrome, async () => {
  assert.deepEqual(at(await shoot({ src: "sub/page.html" }), 15, 8), [255, 0, 0, 255]);
  assert.deepEqual(at(await shoot({ src: "/sub/page.html" }), 15, 8), [255, 0, 0, 255]);
  for (const f of [10, 200]) assert.deepEqual(at(await shoot({ src: `frame.html?frame=${f}` }), 5, 5), [f, 0, 0, 255]);
  assert.deepEqual(at(await shoot({ src: "con espacios #1.html" }), 5, 5), [1, 2, 3, 255]);
  // Las de un srcDoc salen también de la carpeta de medios.
  assert.deepEqual(at(await shoot({ srcDoc: body("", '<img src="blue.svg" style="display:block">') }), 5, 5), [0, 0, 255, 255]);
});

test("data:, blob: y file: (lo que da un import)", withChrome, async () => {
  assert.deepEqual(at(await shoot({ src: `data:text/html,${encodeURIComponent(body("background:rgb(0,255,0)"))}` }), 5, 5), [0, 255, 0, 255]);
  const url = URL.createObjectURL(new Blob([body("background:rgb(9,8,7)")], { type: "text/html" }));
  assert.deepEqual(at(await shoot({ src: url }), 5, 5), [9, 8, 7, 255]);
  const file = `file://${join(root, "blue.svg")}`;
  assert.deepEqual(at(await shoot({ srcDoc: body("", `<img src="${file}" style="display:block">`) }), 5, 5), [0, 0, 255, 255]);
  assert.deepEqual(at(await shoot({ src: file }), 5, 5), [0, 0, 255, 255]);
});

test("no se sale de la carpeta de medios", withChrome, async () => {
  for (const src of ["../fuera.html", "%2e%2e/fuera.html", "..%2ffuera.html", "sub/..%5c..%5cfuera.html"]) {
    const got = await shoot({ src });
    assert.equal(got.data, undefined, src);
    assert.match(got.notes[0], /not found in the media folder|could not be loaded/);
  }
});

test("el navegador arranca a la escala de la salida: si no, redondea las líneas de texto a otros píxeles", async () => {
  let flags;
  const cam = pageCamera({ mediaRoot: root, find: () => "/x", launch: async (exe, o) => ((flags = o.flags), Promise.reject(new Error("no arranca"))) });
  assert.match((await shoot({ srcDoc: "a", scale: 2 }, cam)).notes[0], /no arranca/);
  assert.ok(flags.includes("--force-device-scale-factor=2"));
});

test("scale y zoom: los píxeles que se ven, con la página colocada igual", withChrome, async () => {
  const srcDoc = body("", '<div style="width:5px;height:5px;background:#000"></div><style>@media (min-resolution: 1.5dppx) { body { background: rgb(0,0,255) } }</style>');
  const big = await shoot({ srcDoc, scale: 2 });
  assert.deepEqual([big.width, big.height], [40, 20]);
  assert.deepEqual([at(big, 9, 9), at(big, 10, 10)], [[0, 0, 0, 255], [0, 0, 255, 255]]);
  // Con un transform, para la página sigue siendo 1.
  const zoomed = await shoot({ srcDoc, zoom: 3 });
  assert.deepEqual([zoomed.width, zoomed.height], [60, 30]);
  assert.deepEqual([at(zoomed, 14, 14), at(zoomed, 16, 16)], [[0, 0, 0, 255], [0, 0, 0, 0]]);
  const small = await shoot({ srcDoc, zoom: 0.5 });
  assert.deepEqual([small.width, small.height], [10, 5]);
});

test("sandbox y color-scheme, como los del elemento", withChrome, async () => {
  const srcDoc = body("", '<script>document.body.style.background = "rgb(255,0,0)"</script>');
  assert.deepEqual(at(await shoot({ srcDoc }), 5, 5), [255, 0, 0, 255]);
  assert.deepEqual(at(await shoot({ srcDoc, attributes: { sandbox: "" } }), 5, 5), [0, 0, 0, 0]);
  assert.deepEqual(at(await shoot({ srcDoc, attributes: { sandbox: "allow-scripts" } }), 5, 5), [255, 0, 0, 255]);
  // Una página oscura dentro de una clara lleva su fondo; si el elemento también es oscuro, no.
  const dark = "<!doctype html><meta name=color-scheme content=dark>";
  assert.equal(at(await shoot({ srcDoc: dark }), 5, 5)[3], 255);
  assert.equal(at(await shoot({ srcDoc: dark, colorScheme: "dark" }), 5, 5)[3], 0);
});

test("la misma página no se carga dos veces: ni para la misma foto, ni para otra escala", withChrome, async () => {
  let hits = 0;
  const server = createServer((q, r) => (hits++, r.setHeader("content-type", "text/html"), r.end(body(`background:rgb(${hits},0,0)`))));
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  try {
    const src = `http://127.0.0.1:${server.address().port}/`;
    const [a, b] = await Promise.all([shoot({ src }), shoot({ src })]);
    assert.equal(a.data, b.data);
    assert.deepEqual(at(await shoot({ src, zoom: 2 }), 5, 5), at(a, 5, 5));
    assert.equal(hits, 1);
  } finally {
    server.closeAllConnections();
    server.close();
  }
});

test("animaciones: las que acaban, acabadas; las que no, quitadas y con un aviso", withChrome, async () => {
  const fade = body("background:rgb(255,0,0);animation:a 5s both", "<style>@keyframes a { from { opacity: 0 } }</style>");
  const done = await shoot({ srcDoc: fade });
  assert.deepEqual([at(done, 5, 5), done.notes], [[255, 0, 0, 255], []]);
  const endless = await shoot({ srcDoc: body("", '<style>@keyframes a { to { transform: translateX(20px) } }</style><div style="width:10px;height:10px;background:rgb(255,0,0);animation:a 1s infinite"></div>') });
  assert.deepEqual(at(endless, 0, 5), [255, 0, 0, 255]);
  assert.match(endless.notes[0], /moves by itself/);
});

test("se espera a lo que la página pinta con un script después de cargar", withChrome, async () => {
  const late = body("", "<script>onload = () => { let n = 0; const go = () => { document.body.style.background = `rgb(${++n * 20},0,0)`; if (n < 10) requestAnimationFrame(go) }; go() }</script>");
  const got = await shoot({ srcDoc: late });
  assert.deepEqual([at(got, 5, 5), got.notes], [[200, 0, 0, 255], []]);
});

test("la primera foto de una página con scripts espera a lo que pinten un poco después; si no pintan nada, las siguientes ya no", withChrome, async () => {
  const cam = camera();
  const page = (n, wait) => ({ src: `data:text/html,${encodeURIComponent(body("", `<script>setTimeout(() => (document.body.style.background = "rgb(${n},0,0)"), ${wait})</script>`))}` });
  for (const n of [1, 2]) assert.deepEqual(at(await shoot(page(n, 250), cam), 5, 5), [n, 0, 0, 255]);
  const quick = (n) => ({ srcDoc: body("", `<script>document.body.style.background = "rgb(${n},0,0)"</script>`) });
  await shoot(quick(1), cam);
  const from = performance.now();
  for (const n of [2, 3, 4]) assert.deepEqual(at(await shoot(quick(n), cam), 5, 5), [n, 0, 0, 255]);
  assert.ok(performance.now() - from < 1200, `${performance.now() - from} ms`);
});

test("una que no para de cambiar sale como esté, y las siguientes ya no esperan tanto", withChrome, async () => {
  const cam = camera({ patience: 2000 });
  const page = (n) => body("", `<canvas width=20 height=10></canvas><script>const c = document.querySelector("canvas").getContext("2d"); let n = ${n}; (function go() { c.fillStyle = "rgb(" + (n++ % 200) + ",0,0)"; c.fillRect(0, 0, 20, 10); requestAnimationFrame(go) })()</script>`);
  const first = await shoot({ srcDoc: page(0) }, cam);
  assert.match(first.notes[0], /moves by itself/);
  assert.equal(at(first, 5, 5)[3], 255);
  const from = performance.now();
  await shoot({ srcDoc: page(1) }, cam);
  assert.ok(performance.now() - from < 1500, `${performance.now() - from} ms`);
});

test("lo que no carga: se dice por qué y no se pinta la página de error del navegador", withChrome, async () => {
  const server = createServer((q, r) => {
    if (q.url === "/deny") r.writeHead(200, { "X-Frame-Options": "DENY", "content-type": "text/html" }).end("no");
    else if (q.url === "/csp") r.writeHead(200, { "Content-Security-Policy": "frame-ancestors 'none'", "content-type": "text/html" }).end("no");
    else if (q.url === "/404") r.writeHead(404, { "content-type": "text/html" }).end(body("background:rgb(4,0,4)"));
    else if (q.url === "/slow") {} // nunca contesta
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const { port } = server.address();
  const base = `http://127.0.0.1:${port}`;
  try {
    for (const path of ["/deny", "/csp"]) {
      const got = await shoot({ src: base + path });
      assert.equal(got.data, undefined);
      assert.match(got.notes[0], new RegExp(`${base}${path} does not let other pages show it in a frame`));
    }
    const missing = await shoot({ src: base + "/404" });
    assert.deepEqual(at(missing, 5, 5), [4, 0, 4, 255]);
    assert.match(missing.notes[0], /answered HTTP 404/);
    const nowhere = await shoot({ src: "http://nope.invalid/" });
    assert.equal(nowhere.data, undefined);
    assert.match(nowhere.notes[0], /http:\/\/nope\.invalid\/ could not be loaded \(ERR_NAME_NOT_RESOLVED\)/);
    assert.match((await shoot({ src: "nada.html" })).notes[0], /nada\.html is not found in the media folder/);
    const from = performance.now();
    const slow = await shoot({ src: `${base}/slow`, timeout: 200, retries: 1 });
    assert.match(slow.notes[0], /did not finish loading in 0\.2 s \(tried 2 times\)/);
    assert.ok(performance.now() - from < 5000);
    assert.match((await shoot({ src: "javascript:alert(1)" })).notes[0], /javascript: addresses are not loaded/);
  } finally {
    server.closeAllConnections();
    server.close();
  }
});

test("una página que no suelta el procesador no para el render", withChrome, async () => {
  const cam = camera();
  const t0 = performance.now();
  const { data, notes } = await shoot({ srcDoc: "<script>for (;;);</script>", timeout: 300 }, cam);
  assert.equal(data, undefined);
  assert.match(notes[0], /^the page in srcDoc could not be drawn: it does not answer/);
  assert.ok(performance.now() - t0 < 20_000);
  assert.deepEqual(at(await shoot({ srcDoc: body("background:rgb(1,1,1)") }, cam), 5, 5), [1, 1, 1, 255]);
  await cam.close();
});

test("un alert() no lo para, ni una página que se va a otra dirección", withChrome, async () => {
  assert.deepEqual(at(await shoot({ srcDoc: body("background:rgb(0,0,9)", "<script>alert(1); confirm(2)</script>") }), 5, 5), [0, 0, 9, 255]);
  const got = await shoot({ srcDoc: '<script>location.href = "sub/page.html"</script>' });
  assert.deepEqual(at(got, 15, 8), [255, 0, 0, 255]);
});

test("muchas a la vez: cada una la suya, y la foto que ya no cabe en memoria se vuelve a hacer", withChrome, async () => {
  const cam = camera({ keep: 20 * 10 * 4 * 3 });
  const all = await Promise.all(Array.from({ length: 24 }, (_, i) => shoot({ srcDoc: body(`background:rgb(${i * 10},0,0)`) }, cam)));
  assert.deepEqual(all.map((g) => at(g, 5, 5)[0]), all.map((_, i) => i * 10));
  assert.deepEqual(at(await shoot({ srcDoc: body("background:rgb(0,0,0)") }, cam), 5, 5), [0, 0, 0, 255]);
});

test("después de un rato sin fotos se cierra el navegador, y otra lo vuelve a abrir", withChrome, async () => {
  const { launchChrome } = await import("./chrome.mjs");
  const started = [];
  const cam = camera({ idle: 100, launch: async (...a) => (started.push(await launchChrome(...a)), started.at(-1)) });
  await shoot({ srcDoc: "a" }, cam);
  await started[0].closed;
  assert.equal((await shoot({ srcDoc: body("background:rgb(1,0,0)") }, cam)).data[0], 1);
  assert.equal(started.length, 2);
});

test("forget(): lo que ha cambiado en los archivos se vuelve a leer, sin lanzar otro navegador", withChrome, async () => {
  let launched = 0;
  const cam = camera({ launch: (...args) => (launched++, launchChrome(...args)) });
  const write = (color) => writeFileSync(join(root, "sub/live.css"), `body { background: rgb(${color}) }`);
  writeFileSync(join(root, "live.html"), '<!doctype html><link rel="stylesheet" href="sub/live.css">');
  write("1, 0, 0");
  assert.deepEqual(at(await shoot({ src: "live.html" }, cam), 5, 5), [1, 0, 0, 255]);
  write("2, 0, 0");
  assert.deepEqual(at(await shoot({ src: "live.html" }, cam), 5, 5), [1, 0, 0, 255]);
  cam.forget();
  const [a, b] = await Promise.all([shoot({ src: "live.html" }, cam), shoot({ src: "live.html", width: 30 }, cam)]);
  assert.deepEqual([at(a, 5, 5), at(b, 25, 5)], [[2, 0, 0, 255], [2, 0, 0, 255]]);
  assert.equal(launched, 1);
  // Un navegador que no estaba se vuelve a buscar.
  let there = null;
  const late = camera({ find: () => there });
  assert.match((await shoot({ srcDoc: "a" }, late)).notes[0], /no browser was found/);
  there = CHROME;
  late.forget();
  assert.deepEqual((await shoot({ srcDoc: "a" }, late)).notes, []);
});

test("si el navegador recarga la página de fuera a medias, se vuelve a hacer (Helium lo hace al poco de arrancar)", withChrome, async () => {
  let reloads = 0;
  const launch = async (exe, options) => {
    const chrome = await launchChrome(exe, options);
    const send = async (method, params, session) => {
      if (method === "Page.captureScreenshot" && !reloads++) {
        const loaded = new Promise((r) => chrome.listen((m) => m.method === "Page.loadEventFired" && r()));
        await chrome.send("Page.reload", {}, session);
        await loaded;
      }
      return chrome.send(method, params, session);
    };
    return { ...chrome, send };
  };
  assert.deepEqual(at(await shoot({ srcDoc: body("background:rgb(7,7,7)") }, camera({ launch })), 5, 5), [7, 7, 7, 255]);
  // La que se pone en lugar de la de fuera no se pinta, y se dice.
  const { data, notes } = await shoot({ srcDoc: "<script>top.location = 'about:blank'</script>" }, camera());
  assert.equal(data, undefined);
  assert.match(notes[0], /^the page in srcDoc could not be drawn: it replaces the page that shows it/);
});

test("si el navegador se muere a medias, se abre otro y sigue", withChrome, async () => {
  const { launchChrome } = await import("./chrome.mjs");
  const started = [];
  const cam = camera({ launch: async (...a) => (started.push(await launchChrome(...a)), started.at(-1)) });
  await shoot({ srcDoc: "a" }, cam);
  const next = shoot({ srcDoc: body("background:rgb(2,0,0)", "<script>onload = () => { const t = Date.now(); while (Date.now() - t < 300); }</script>") }, cam);
  setTimeout(() => process.kill(-started[0].pid, "SIGKILL"), 100);
  assert.equal((await next).data[0], 2);
  assert.equal(started.length, 2);
});

test("close() a medias: la foto pendiente falla, y no queda el navegador", withChrome, async () => {
  const cam = pageCamera({ mediaRoot: root });
  const pending = shoot({ srcDoc: "x" }, cam);
  const failed = assert.rejects(pending, /closed/);
  await cam.close();
  await failed;
  await assert.rejects(shoot({ srcDoc: "y" }, cam), /closed/);
});

// ---------- Para otros (fullgpu serve) ----------

test("con `request`, todo lo que pide una página pasa por ahí y nada llega a la red por otro lado", withChrome, async () => {
  const hits = [];
  const server = createServer((q, r) => (hits.push(q.url), r.setHeader("content-type", "text/html"), r.end(body("background:rgb(0,7,0)"))));
  server.on("upgrade", (q, s) => (hits.push(`ws ${q.url}`), s.destroy()));
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const asked = [];
  const request = async (url, init) => {
    asked.push(`${init.method} ${url}`);
    if (/ok/.test(url)) return fetch(url, init);
    throw new Error(`this server does not load ${url}`);
  };
  const cam = camera({ request });
  try {
    assert.deepEqual(at(await shoot({ src: `${base}/ok` }, cam), 5, 5), [0, 7, 0, 255]);
    const bad = await shoot({ src: `${base}/no` }, cam);
    assert.equal(bad.data, undefined);
    assert.match(bad.notes[0], /this server does not load http/);
    const inside = await shoot({ srcDoc: body("background:rgb(3,0,0)", `<img src="${base}/no.png"><img src="blue.svg"><script>new WebSocket("${base.replace("http", "ws")}/ws"); fetch("${base}/post", { method: "POST", mode: "no-cors", body: "x" }).catch(() => {}); navigator.sendBeacon("${base}/beacon")</script>`) }, cam);
    assert.deepEqual(at(inside, 19, 9), [3, 0, 0, 255]);
    assert.ok(inside.notes.some((n) => /this server does not load http.*no\.png/.test(n)), inside.notes.join("\n"));
    await new Promise((r) => setTimeout(r, 300));
    assert.deepEqual(hits, ["/ok"]);
    assert.ok(asked.includes(`GET ${base}/ok`));
  } finally {
    server.closeAllConnections();
    server.close();
  }
});

test("un archivo de texto se sirve como UTF-8, como en Remotion: una página sin <meta charset> conserva sus letras", async () => {
  const dir = mkdtempSync(join(tmpdir(), "paginas-"));
  const types = { "a.html": "text/html; charset=utf-8", "a.css": "text/css; charset=utf-8", "a.mjs": "text/javascript; charset=utf-8", "a.json": "application/json; charset=utf-8", "a.svg": "image/svg+xml", "a.png": "image/png" };
  for (const name of Object.keys(types)) writeFileSync(join(dir, name), "23°");
  const got = await Promise.all(Object.keys(types).map(async (name) => [name, (await fetchFile(join(dir, name), name)).headers.get("content-type")]));
  assert.deepEqual(Object.fromEntries(got), types);
});
