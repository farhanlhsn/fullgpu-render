// Tests de los trabajos en su propio proceso. Los renders de verdad necesitan una GPU: aquí solo se pregunta por la composición.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mediaRules, startJob } from "./job.mjs";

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

test("un componente solo abre archivos de la carpeta de medios y los que importa el código", () => {
  const logo = join(dir, "src/logo.png");
  const { file } = rulesFor({ trusted: true }, { x: 1 }, { assets: [logo] });
  for (const ok of [join(dir, "public/a/b.json"), logo, join(dir, "m/x.png")]) file(ok);
  for (const bad of ["/etc/passwd", join(dir, "publico/a.json"), join(dir, "src/otro.png")]) assert.throws(() => file(bad), (e) => /outside the media folder/.test(e.message) && !e.message.includes(dir));
});

test("fetch() del código: sus propios sitios sí; los que elige el cliente, como los medios", async (t) => {
  const { fetch: real } = globalThis;
  t.after(() => (globalThis.fetch = real));
  globalThis.fetch = async (url) => `leído ${url}`;
  const code = entry("api", 'fetch(`https://api.invalid/items/${id}`); fetch("http://localhost:3000/x");');
  const ask = (how, url, init) => rulesFor(how, { x: 1 }, { code }).fetch(url, init);
  assert.equal(await ask({ trusted: true }, "https://api.invalid/items/7"), "leído https://api.invalid/items/7");
  assert.equal(await ask({ trusted: true }, "data:,x"), "leído data:,x");
  for (const url of ["https://other.invalid/", "http://localhost:300/x", "http://169.254.169.254/latest"]) await assert.rejects(ask({ trusted: true }, url), DENIED, url);
  await assert.rejects(ask({ trusted: true, allow: true }, "http://169.254.169.254/latest"), /not a public address/);
  await assert.rejects(ask({ trusted: true, allow: true }, "https://other.invalid/", { method: "POST" }), /only reads/);
  await assert.rejects(ask({}, "https://api.invalid/items/7"), DENIED, "un paquete subido no es de quien lleva el servidor");
});
