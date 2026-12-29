import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, existsSync, readFileSync, readdirSync, writeFileSync, mkdirSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { composition, compile, svg, text } from "./compose.mjs";
import { checkLayout } from "./cli.mjs";
import { FontBook } from "./fonts.mjs";

const WOFF2 = Buffer.concat([Buffer.from("wOF2"), Buffer.alloc(40)]);
const folder = () => mkdtempSync(join(tmpdir(), "fullgpu-fonts-"));
const spec = (text, font, more) => ({ text, fontSize: 20, weight: 400, font, ...more });

function book(faces = [], more = {}) {
  const mediaRoot = folder();
  mkdirSync(join(mediaRoot, "fonts"));
  for (const f of ["a", "b", "c", "d"]) writeFileSync(join(mediaRoot, "fonts", `${f}.woff2`), WOFF2);
  const warnings = [];
  const b = new FontBook({ mediaRoot, cache: join(mediaRoot, "cache"), warn: (m) => warnings.push(m), ...more });
  faces.forEach((f) => b.add(f));
  return Object.assign(b, { warnings });
}
const files = (entries) => entries.map((e) => e.file).sort();

/** Un servidor de fuentes; `hits` cuenta lo que se le pide. */
async function server(t, answer) {
  const hits = [];
  const s = createServer((req, res) => (hits.push({ url: req.url, agent: req.headers["user-agent"] }), answer(req, res)));
  await new Promise((r) => s.listen(0, "127.0.0.1", r));
  t.after(() => s.close());
  return { url: `http://127.0.0.1:${s.address().port}`, hits, close: () => new Promise((r) => (s.closeAllConnections(), s.close(r))) };
}

test("de una familia solo hacen falta las caras que piden los textos: peso, inclinación y caracteres", async () => {
  const b = book([
    { family: "Uno", src: "fonts/a.woff2", weight: 400, unicodeRange: "U+0000-00FF" },
    { family: "Uno", src: "fonts/b.woff2", weight: 400, unicodeRange: "U+0400-04FF" },
    { family: "Uno", src: "fonts/c.woff2", weight: "700", unicodeRange: "U+0000-00FF" },
    { family: "Uno", src: "fonts/d.woff2", weight: "normal", style: "italic" },
  ]);
  assert.deepEqual(await b.need([spec("hola", "Arial")]), []);
  assert.deepEqual(files(await b.need([spec("hola", "'uno', serif")])), ["fonts/a.woff2"]);
  assert.deepEqual(files(await b.need([spec("hola да", "Uno")])), ["fonts/a.woff2", "fonts/b.woff2"]);
  assert.deepEqual(files(await b.need([spec("hola", "Uno", { weight: 600 })])), ["fonts/c.woff2"]);
  assert.deepEqual(files(await b.need([spec("ab", "Arial", { spans: [{ text: "a" }, { text: "b", font: "Uno", italic: true }] })])), ["fonts/d.woff2"]);
});

test("los puntos suspensivos que pone el motor también piden su fuente", async () => {
  const b = book([{ family: "Uno", src: "fonts/a.woff2", unicodeRange: "U+0-FF" }, { family: "Uno", src: "fonts/b.woff2", unicodeRange: "U+2026" }]);
  assert.deepEqual(files(await b.need([spec("hola", "Uno")])), ["fonts/a.woff2"]);
  for (const cut of [{ ellipsis: true, maxWidth: 10 }, { maxLines: 2 }, { maxLines: 2, spans: [{ text: "hola", font: "Arial" }] }]) assert.deepEqual(files(await b.need([spec("hola", "Uno", cut)])), ["fonts/a.woff2", "fonts/b.woff2"]);
});

test("si quien carga las fuentes no puede con una, cuenta la siguiente de la lista", async () => {
  const b = book([{ family: "Uno", src: "fonts/a.woff2" }, { family: "Dos", src: "fonts/b.woff2" }]);
  const asked = [spec("hola", "Uno, Dos")];
  const [first, ...rest] = await b.need(asked);
  assert.deepEqual([first.family, rest], ["Uno", []]);
  assert.deepEqual([b.lose([first]), b.lose([first])], [true, false]);
  assert.deepEqual((await b.need(asked)).map((f) => f.family), ["Uno", "Dos"]);
  // wrap() lo hace solo, hasta que el medidor se queda conforme.
  const seen = [];
  const c = book([{ family: "Uno", src: "fonts/a.woff2" }, { family: "Dos", src: "fonts/b.woff2" }]);
  const measure = c.wrap(async (specs) =>
    specs.map(({ fonts }) => {
      if (!fonts) return { width: 1 };
      seen.push(fonts.map((f) => f.family));
      return { lost: fonts.filter((f) => f.family === "Uno") };
    }),
  );
  assert.deepEqual(await measure(asked), [{ width: 1 }]);
  assert.deepEqual(seen, [["Uno"], ["Dos"]]);
});

test("cada cara se describe una vez, con los campos del motor", async () => {
  const b = book([{ family: "Var", src: "fonts/a.woff2", weight: "100 900", unicodeRange: "U+0-FF" }, { family: "Fija", src: "fonts/b.woff2", style: "italic" }]);
  const [first] = await b.need([spec("x", "Var")]);
  assert.deepEqual(first, { family: "Var", file: "fonts/a.woff2", weight: [100, 900], unicodeRange: "U+0-FF" });
  assert.equal((await b.need([spec("y", "Var", { weight: 800 })]))[0], first);
  assert.deepEqual(await b.need([spec("x", "Fija")]), [{ family: "Fija", file: "fonts/b.woff2", weight: 400, style: "italic" }]);
});

test("con la misma descripción manda la última cara", async () => {
  const b = book([{ family: "Uno", src: "fonts/a.woff2" }, { family: "uno", src: "fonts/b.woff2" }]);
  assert.deepEqual(files(await b.need([spec("x", "Uno")])), ["fonts/b.woff2"]);
});

test("los textos de un SVG también piden sus fuentes, con el peso que dicen", async () => {
  const b = book([{ family: "Uno", src: "fonts/a.woff2" }, { family: "Uno", src: "fonts/b.woff2", weight: 700 }]);
  assert.deepEqual(files(await b.need([{ svg: `<svg><text font-family="Uno">a</text></svg>` }])), ["fonts/a.woff2"]);
  assert.deepEqual(files(await b.need([{ svg: `<svg><text style="font-family: 'Uno', serif; font-weight: bold">a</text></svg>` }])), ["fonts/a.woff2", "fonts/b.woff2"]);
  assert.deepEqual(files(await b.need([{ svg: `<svg><text style="font-family: &quot;Uno&quot;; fill: red">a</text></svg>` }])), ["fonts/a.woff2"]);
  assert.deepEqual(await b.need([{ svg: `<svg font-family="Uno"><rect/></svg>` }]), []);
});

test("un @font-face da la primera fuente que se puede leer", async () => {
  const b = book();
  b.addFontFace({ "font-family": "'Mi Fuente'", src: `local("Otra"), url("fonts/x.eot?#iefix") format("embedded-opentype"), url(fonts/a.woff2) format("woff2"), url(fonts/b.woff2)`, "font-weight": "bold", "unicode-range": "U+0-7F" });
  assert.deepEqual(await b.need([spec("x", "Mi Fuente")]), [{ family: "Mi Fuente", file: "fonts/a.woff2", weight: 700, unicodeRange: "U+0-7F" }]);
});

test("una fuente en una URL data: o en memoria va a un archivo de la caché", async () => {
  const b = book([{ family: "Datos", src: `data:font/woff2;base64,${WOFF2.toString("base64")}` }, { family: "Bytes", src: new Uint8Array(WOFF2).buffer }]);
  const [a] = await b.need([spec("x", "Datos")]);
  const [c] = await b.need([spec("x", "Bytes")]);
  assert.deepEqual(readFileSync(a.file), WOFF2);
  assert.equal(a.file, c.file);
});

test("una fuente de la web se descarga una vez y luego vale sin conexión", async (t) => {
  const s = await server(t, (req, res) => res.end(WOFF2));
  const src = `${s.url}/f.woff2`;
  const b = book([{ family: "Web", src }]);
  const [[one], [two]] = await Promise.all([b.need([spec("x", "Web")]), b.need([spec("y", "Web")])]);
  assert.equal(one, two);
  assert.deepEqual(readFileSync(one.file), WOFF2);
  assert.equal(s.hits.length, 1);
  assert.equal(s.hits[0].agent, "fullgpu-render");
  await s.close();
  const later = new FontBook({ mediaRoot: b.mediaRoot, cache: b.cache, warn: assert.fail });
  later.add({ family: "Web", src });
  assert.deepEqual(files(await later.need([spec("x", "Web")])), [one.file]);
});

test("una descarga que falla, o que no trae una fuente, avisa una vez y no deja nada en la caché", async (t) => {
  const s = await server(t, (req, res) => (req.url === "/html" ? res.end("<html>") : ((res.statusCode = 404), res.end())));
  const b = book([{ family: "No", src: `${s.url}/no` }, { family: "Html", src: `${s.url}/html` }]);
  for (let i = 0; i < 2; i++) assert.deepEqual(await b.need([spec("x", "No"), spec("x", "Html")]), []);
  assert.equal(b.warnings.length, 2);
  assert.match(b.warnings.join("\n"), /"No" could not be downloaded from .*\/no: .*404/);
  assert.match(b.warnings.join("\n"), /"Html" could not be downloaded .*not a font/);
  assert.ok(!existsSync(b.cache) || readdirSync(b.cache).length === 0);
});

test("una descarga que no responde se deja al cabo de un tiempo", async (t) => {
  const s = await server(t, () => {});
  const b = book([{ family: "Lenta", src: `${s.url}/f` }], { timeout: 100 });
  const t0 = Date.now();
  assert.deepEqual(await b.need([spec("x", "Lenta")]), []);
  assert.ok(Date.now() - t0 < 3000);
  assert.match(b.warnings[0], /"Lenta" could not be downloaded/);
});

test("el medidor recibe cada fuente antes del primer texto que la usa, y ninguna que no exista", async () => {
  const b = book([{ family: "Uno", src: "fonts/a.woff2" }, { family: "Falta", src: "fonts/no.woff2" }]);
  const asked = [];
  const measure = b.wrap(async (specs) => (asked.push(specs), specs.map((s) => ({ width: s.text?.length }))));
  assert.deepEqual(await measure([spec("hola", "Arial")]), [{ width: 4 }]);
  assert.deepEqual(await measure([spec("abc", "Uno"), spec("x", "Falta")]), [{ width: 3 }, { width: 1 }]);
  await measure([spec("z", "Uno")]);
  assert.deepEqual(asked.map((l) => l.map((s) => s.fonts?.map((f) => f.file) ?? s.text)), [["hola"], [["fonts/a.woff2"], "abc", "x"], ["z"]]);
  assert.equal(asked[1][0].root, b.mediaRoot);
});

test("composition({ fonts }) pone en el layout las que se usan, y al ir por partes antes de su texto", async () => {
  const { mediaRoot } = book();
  const comp = composition({ width: 100, height: 100, durationInFrames: 3, fonts: [{ family: "Uno", src: "fonts/a.woff2" }, { family: "Dos", src: "fonts/b.woff2" }, { family: "Nadie", src: "fonts/c.woff2" }] }, ({ frame }) => [
    text({ text: "a", font: "Uno", weight: 400 }),
    frame === 2 && svg({ svg: `<svg><text font-family="Dos">b</text></svg>`, width: 10, height: 10 }),
  ]);
  const layout = await compile(comp, { mediaRoot });
  assert.deepEqual(files(layout.fonts), ["fonts/a.woff2", "fonts/b.woff2"]);
  const parts = [];
  await compile(comp, { mediaRoot, sink: (p) => void parts.push(p) });
  assert.deepEqual(parts.filter((p) => p.fonts).map((p) => [files(p.fonts), !!p.texts, !!p.svgs]), [[["fonts/a.woff2"], true, false], [["fonts/b.woff2"], false, true]]);
  const plain = await compile(composition({ width: 100, height: 100, durationInFrames: 1 }, () => text({ text: "a" })), {});
  assert.ok(!("fonts" in plain));
});

test("una fuente sin familia o sin archivo es un error que lo dice", async () => {
  const comp = (f) => compile(composition({ width: 10, height: 10, durationInFrames: 1, fonts: [f] }, () => null), {});
  await assert.rejects(comp({ src: "a.woff2" }), /fonts: .*family/);
  await assert.rejects(comp({ family: "Uno" }), /fonts: "Uno" needs src/);
  await assert.rejects(comp({ family: "Uno", src: "a.woff2", weight: "gorda" }), /weight/);
});

test("check dice qué archivo de fuente falta", async () => {
  const { mediaRoot } = book();
  const comp = composition({ width: 10, height: 10, durationInFrames: 1, fonts: [{ family: "Uno", src: "fonts/no.woff2" }] }, () => text({ text: "a", font: "Uno" }));
  const layout = await compile(comp, { mediaRoot });
  const r = checkLayout(layout, { exists: existsSync, mediaRoot });
  assert.deepEqual(r.missing, ["fonts/no.woff2"]);
  assert.match(r.errors[0], /missing media: fonts\/no\.woff2/);
});

test("avisa una vez de cada familia que no está, y no de las genéricas ni de las que trae el proyecto", async () => {
  const { mediaRoot } = book();
  const asked = [];
  const measure = async (specs) => specs.map((s) => (s.families ? (asked.push(...s.families), { families: s.families.map((f) => (/^No Está/.test(f) ? "Liberation Sans" : null)) }) : {}));
  const run = async (fonts, own = []) => {
    const warnings = [];
    await compile(composition({ width: 10, height: 10, durationInFrames: 2, fonts: own }, () => fonts.map((font, i) => text({ text: `t${i}`, font }))), { mediaRoot, measure, warn: (m) => warnings.push(m) });
    return warnings;
  };
  assert.deepEqual(await run([undefined, "sans-serif", "Arial, sans-serif", "system-ui, X", "-apple-system, BlinkMacSystemFont, Helvetica", "Uno"], [{ family: "Uno", src: "fonts/a.woff2" }]), []);
  assert.deepEqual(asked, []);
  const [w, ...rest] = await run(["No Está, sans-serif", "No Está, sans-serif", "Inter"]);
  assert.match(w, /font "No Está" is not installed .*Liberation Sans/);
  assert.deepEqual(rest, []);
});

test("para sacar solo el sonido no se carga ninguna fuente ni se avisa de ellas", async (t) => {
  const s = await server(t, (req, res) => res.end(WOFF2));
  const comp = composition({ width: 10, height: 10, durationInFrames: 1, fonts: [{ family: "Web", src: `${s.url}/f` }] }, () => [text({ text: "a", font: "Web" }), text({ text: "b", font: "Nadie" })]);
  const layout = await compile(comp, { loadFonts: false, warn: assert.fail, measure: assert.fail });
  assert.ok(!("fonts" in layout));
  assert.equal(s.hits.length, 0);
});

test("cancelar el render deja a medias una descarga", async (t) => {
  const s = await server(t, () => {});
  const ctl = new AbortController();
  const comp = composition({ width: 10, height: 10, durationInFrames: 2, fonts: [{ family: "Web", src: `${s.url}/f` }] }, () => text({ text: "a", font: "Web" }));
  setTimeout(() => ctl.abort(), 50);
  const t0 = Date.now();
  await assert.rejects(compile(comp, { signal: ctl.signal, sink: () => {} }), { name: "AbortError" });
  assert.ok(Date.now() - t0 < 3000);
});

/** Un motor en el que están instaladas las de `names`; `asked` guarda lo que se le pregunta. */
const engine = (names, asked = []) => async (specs) => specs.map((s) => {
  if (s.locals) return asked.push(...s.locals), { locals: s.locals.map((n) => names.includes(n)) };
  return s.families ? { families: s.families.map(() => "Liberation Sans") } : {};
});

test("local() usa la instalada con ese nombre sin descargar nada, y si no está sigue con la siguiente", async () => {
  const b = book();
  const sent = [];
  const known = engine(["Arial Bold"]);
  const measure = b.wrap((specs) => (sent.push(...specs), known(specs)));
  b.addFontFace({ "font-family": "Una", src: `local("No Está"), local('Arial Bold'), url(http://127.0.0.1:1/no.woff2)`, "font-weight": "700" });
  b.addFontFace({ "font-family": "Otra", src: `local(No Está), url(fonts/a.woff2)` });
  assert.deepEqual(await b.need([spec("x", "Una")]), [{ family: "Una", local: "Arial Bold", weight: 700 }]);
  assert.deepEqual(await b.need([spec("x", "Otra")]), [{ family: "Otra", file: "fonts/a.woff2", weight: 400 }]);
  await measure([spec("x", "Una")]);
  assert.deepEqual(sent.find((s) => s.fonts).fonts[0].local, "Arial Bold");
  assert.deepEqual(b.warnings, []);
});

test("si local() no encuentra ninguna, avisa de con qué sale el texto", async () => {
  const warnings = [];
  const run = (names) => compile(composition({ width: 10, height: 10, durationInFrames: 1, fonts: [{ family: "Mía", src: { local: "Rara Regular" } }] }, () => text({ text: "a", font: "Mía" })), { measure: engine(names), warn: (m) => warnings.push(m) });
  assert.deepEqual((await run(["Rara Regular"])).fonts, [{ family: "Mía", local: "Rara Regular", weight: 400 }]);
  assert.deepEqual(warnings, []);
  assert.ok(!("fonts" in (await run([]))));
  assert.match(warnings.join(), /font "Mía" is not installed .*Liberation Sans/);
});

test("size-adjust y los *-override llegan al motor en partes del tamaño de letra", async () => {
  const b = book();
  b.addFontFace({ "font-family": "Uno", src: "url(fonts/a.woff2)", "ascent-override": "90.5%", "descent-override": "normal", "line-gap-override": "0%", "size-adjust": "107%" });
  b.add({ family: "Dos", src: "fonts/b.woff2", ascentOverride: 1.2, descentOverride: "20%" });
  assert.deepEqual(await b.need([spec("x", "Uno")]), [{ family: "Uno", file: "fonts/a.woff2", weight: 400, ascentOverride: 0.905, lineGapOverride: 0, sizeAdjust: 1.07 }]);
  assert.deepEqual(await b.need([spec("x", "Dos")]), [{ family: "Dos", file: "fonts/b.woff2", weight: 400, ascentOverride: 1.2, descentOverride: 0.2 }]);
  assert.throws(() => b.add({ family: "Tres", src: "x.woff2", sizeAdjust: "mucho" }), /sizeAdjust of "Tres" must be a percentage/);
});

test("lo que no se admite de un @font-face avisa una vez, y lo que no cambia nada no", () => {
  const b = book();
  const rule = { "font-family": "Uno", src: "url(fonts/a.woff2)" };
  b.addFontFace({ ...rule, "font-stretch": "100%", "font-feature-settings": "normal", "font-display": "swap" });
  b.addFontFace({ ...rule, "font-stretch": "75% 125%" });
  assert.deepEqual(b.warnings, []);
  for (let i = 0; i < 2; i++) b.addFontFace({ ...rule, "font-stretch": "75%", "font-feature-settings": `"ss01"` });
  assert.equal(b.warnings.length, 2);
  assert.match(b.warnings.join("\n"), /font-stretch: 75% of the font "Uno" is not supported[\s\S]*font-feature-settings: "ss01"/);
});

test("key identifica las fuentes declaradas y el contenido de sus archivos", () => {
  const book = (...faces) => faces.reduce((b, f) => b.add(f), new FontBook({ mediaRoot: "/x" }));
  const one = { family: "Uno", src: "uno.woff2" };
  const key = (b, stamp = () => "1") => b.key(stamp);
  assert.equal(key(book()), "");
  assert.equal(key(book(one)), key(book({ ...one })));
  const others = [book({ ...one, weight: 700 }), book({ ...one, src: "dos.woff2" }), book({ ...one, sizeAdjust: "90%" }), book(one, { family: "Dos", src: { local: "Dos" } }), book({ ...one, src: new Uint8Array([1]) }), book({ ...one, src: new Uint8Array([2]) })];
  assert.equal(new Set([book(one), ...others].map((b) => key(b))).size, 7);
  const seen = [];
  const watch = (f) => (seen.push(f), "2");
  assert.notEqual(key(book(one), watch), key(book(one)));
  key(book({ ...one, src: ["file:///a/b%20c.woff2", "https://x.example/f.woff2", "data:font/woff2;base64,AA"] }), watch);
  assert.deepEqual(seen, ["uno.woff2", "/a/b c.woff2"], "lo de la web no tiene archivo que mirar");
  // Las que se declaran después cuentan.
  const list = [];
  const live = new FontBook().follow(list);
  assert.equal(key(live), "");
  list.push(one);
  assert.equal(key(live), key(book(one)));
});
