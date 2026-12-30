// Tests de las descargas de un render por encargo. No salen de esta máquina: los servidores son locales y los nombres se resuelven aquí.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { downloadMedia, fetchPublic, isPublicAddress, isWritten } from "./remote-media.mjs";

const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==", "base64");

test("solo son públicas las direcciones de internet", () => {
  for (const a of ["127.0.0.1", "127.9.9.9", "0.0.0.0", "10.1.2.3", "172.16.0.1", "172.31.255.255", "192.168.1.1", "169.254.169.254", "100.100.100.200", "168.63.129.16", "192.0.0.192", "198.18.0.1", "224.0.0.1", "255.255.255.255", "::", "::1", "fe80::1", "fc00::1", "fd00:ec2::254", "::ffff:127.0.0.1", "::ffff:8.8.8.8", "64:ff9b::7f00:1", "2002:7f00:1::", "2001::1", "2001:db8::1", "ff02::1", "", "no"]) assert.equal(isPublicAddress(a, []), false, a);
  for (const a of ["8.8.8.8", "1.1.1.1", "172.32.0.1", "169.253.0.1", "100.128.0.1", "2606:4700:4700::1111", "2a00:1450:4003:80f::200e"]) assert.equal(isPublicAddress(a, []), true, a);
  assert.equal(isPublicAddress("8.8.8.8", ["8.8.8.8"]), false, "la propia máquina por su dirección pública");
});

/** Un servidor en 127.0.0.1 y una resolución de nombres de mentira que lleva ahí a todos menos a los de `names`. */
async function site(t, routes, names = {}) {
  const hits = [];
  const server = createServer((req, res) => {
    hits.push(req.headers.host + req.url);
    const [status, headers, body] = routes[req.url] ?? [404, {}, ""];
    res.writeHead(status, headers).end(body);
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  t.after(() => server.close());
  const { port } = server.address();
  const lookup = (name, options, done) => done(null, [names[name] ?? ["127.0.0.1"]].flat().map((address) => ({ address, family: address.includes(":") ? 6 : 4 })));
  // En estos tests el servidor local hace de internet; lo demás de 127/8, no.
  const isAllowed = (a) => a === "127.0.0.1" || isPublicAddress(a, []);
  return { port, hits, get: (u, o) => fetchPublic(u, { ...o, lookup, isAllowed }) };
}

test("no se conecta a direcciones privadas, se escriban como se escriban", async () => {
  for (const url of ["http://127.0.0.1:1/", "http://2130706433/", "http://0x7f.1/", "http://0177.0.0.1/", "http://127.1/", "http://[::1]/", "http://[::ffff:169.254.169.254]/", "http://169.254.169.254/latest/meta-data/", "http://10.0.0.1/"]) {
    await assert.rejects(fetchPublic(url), /remote media refused: .* is not a public address/, url);
  }
  await assert.rejects(fetchPublic("http://localhost:1/"), /does not lead to a public address/);
  for (const url of ["file:///etc/passwd", "ftp://a.example/x", "data:,x"]) await assert.rejects(fetchPublic(url), /is not http or https/, url);
});

test("comprueba la dirección de cada nombre y de cada redirección", async (t) => {
  const s = await site(t, {
    "/a.png": [200, { "Content-Type": "image/png" }, PNG],
    "/ok": [302, { Location: "/a.png" }, ""],
    "/meta": [302, { Location: "http://169.254.169.254/latest/" }, ""],
    "/name": [307, { Location: "http://inside.example/x" }, ""],
    "/file": [301, { Location: "file:///etc/passwd" }, ""],
    "/loop": [302, { Location: "/loop" }, ""],
  }, { "inside.example": "10.0.0.5", "mixed.example": ["127.0.0.1", "192.168.0.1"] });
  const at = (path, host = "web.example") => s.get(`http://${host}:${s.port}${path}`);
  assert.equal((await at("/ok")).statusCode, 200);
  await assert.rejects(at("/meta"), /not a public address/);
  await assert.rejects(at("/name"), /does not lead to a public address/);
  await assert.rejects(at("/file"), /not http or https/);
  await assert.rejects(at("/loop"), /redirects too many times/);
  await assert.rejects(at("/none"), /HTTP 404/);
  const before = s.hits.length;
  await assert.rejects(at("/a.png", "inside.example"), /does not lead/);
  await assert.rejects(at("/a.png", "mixed.example"), /does not lead/, "basta con una privada");
  assert.equal(s.hits.length, before, "ni siquiera se ha conectado");
});

test("descarga con un tope, y nada que haga leer otros archivos", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "fullgpu-remote-media-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const svg = (inside) => [200, { "Content-Type": "image/svg+xml" }, `<svg xmlns="http://www.w3.org/2000/svg">${inside}</svg>`];
  const s = await site(t, {
    "/a": [200, { "Content-Type": "image/png; x" }, PNG],
    "/b.jpg": [200, { "Content-Type": "application/octet-stream" }, PNG],
    "/c.sh": [200, {}, PNG],
    "/big.png": [200, { "Content-Type": "image/png" }, Buffer.concat([PNG, Buffer.alloc(5000)])],
    "/list.mp4": [200, { "Content-Type": "video/mp4" }, "#EXTM3U\n#EXT-X-TARGETDURATION:1\n#EXTINF:1,\nfile:///etc/passwd\n"],
    "/hidden.mp4": [200, { "Content-Type": "video/mp4" }, "#EXTM3U\n\x01#EXTINF:1,\nfile:///etc/passwd\n"],
    "/concat.mp4": [200, { "Content-Type": "video/mp4" }, "ffconcat version 1.0\nfile /etc/passwd\n"],
    "/page.png": [200, { "Content-Type": "text/html" }, "<!doctype html><title>Entra en tu cuenta</title>"],
    "/dash.mp4": [200, { "Content-Type": "video/mp4" }, '\ufeff<?xml version="1.0"?><MPD xmlns="urn:mpeg:dash:schema:mpd:2011"/>'],
    "/ok.svg": svg('<rect width="5" height="5"/><use href="#a"/><image href="data:image/png;base64,AA"/>'),
    "/film.cube": [200, { "Content-Type": "text/plain" }, `\ufeffTITLE "Film <1>"\r\n# note\r\nLUT_3D_SIZE 2\r\nDOMAIN_MIN 0 0 0\r\n\r\n${"-.5 1e-3 +1\r\n".repeat(8)}`],
    "/list.cube": [200, {}, "#EXTM3U\n#EXTINF:1,\n0 0 0\n"],
    "/dash.cube": [200, {}, "# <MPD>\nLUT_3D_SIZE 2\n<MPD/>\n"],
    "/film.mp4": [200, { "Content-Type": "video/mp4" }, "LUT_3D_SIZE 2\n0 0 0\n"],
    "/bad.svg": svg('<image xlink:href="/etc/x.png"/>'),
    "/entity.svg": svg("<!DOCTYPE svg [<!ENTITY a 'b'>]>"),
  });
  const get = (path, maxBytes = 1000) => downloadMedia(`http://web.example:${s.port}${path}`, dir, { get: s.get, maxBytes });
  const a = await get("/a");
  assert.match(a, /\.png$/);
  assert.deepEqual(readFileSync(a), PNG);
  assert.match(await get("/b.jpg"), /\.jpg$/);
  assert.match(await get("/c.sh"), /\/[0-9a-f]{24}$/, "una extensión que no es de un medio no se conserva");
  assert.match(await get("/ok.svg"), /\.svg$/);
  assert.match(await get("/film.cube"), /\.cube$/);
  const kept = readdirSync(dir).length;
  await assert.rejects(get("/big.png"), /larger than/);
  for (const path of ["/list.mp4", "/hidden.mp4", "/concat.mp4", "/dash.mp4", "/page.png", "/film.mp4"]) await assert.rejects(get(path), /is not an image, a video or a sound/, path);
  for (const path of ["/list.cube", "/dash.cube"]) await assert.rejects(get(path), /is not a \.cube LUT/, path);
  for (const path of ["/bad.svg", "/entity.svg"]) await assert.rejects(get(path), /links to other files/, path);
  assert.equal(readdirSync(dir).length, kept, "lo rechazado no se queda en el disco");
});

test("reconoce una URL escrita en el código, y no un trozo de ella", () => {
  const code = `a("https://x.example/a.png"); b('https://y.example/b.png'); c(\`https://z.example/\${id}\`);`;
  assert.ok(isWritten("https://x.example/a.png", code) && isWritten("https://y.example/b.png", code));
  for (const url of ["https://x.example/a", "https://x.example/", "https://z.example/", "https://z.example/1"]) assert.ok(!isWritten(url, code), url);
});
