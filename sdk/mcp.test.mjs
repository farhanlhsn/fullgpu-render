import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { createServer, parseMcpArgs } from "./mcp.mjs";
import { placeIn, toolsFor, topicsOf } from "./mcp-tools.mjs";

const VERSION = "2026-07-28";
const META = { "io.modelcontextprotocol/protocolVersion": VERSION, "io.modelcontextprotocol/clientCapabilities": {} };
const later = (ms) => new Promise((r) => setTimeout(r, ms));

/** Un servidor con herramientas de mentira: `ask(method, params)` da { result } o { error }; `sent`, todo lo que ha dicho. */
function serving(tools = [], options = {}) {
  const sent = [];
  const waiting = new Map();
  const server = createServer({
    tools, version: "1.2.3", instructions: "Make videos.",
    send: (m) => {
      m = JSON.parse(JSON.stringify(m)); // como llega al otro lado
      sent.push(m);
      waiting.get(m.id)?.(m);
    },
    ...options,
  });
  let id = 0;
  const post = (method, params) => {
    const mine = ++id;
    const answer = new Promise((r) => waiting.set(mine, r));
    server.receive(JSON.stringify({ jsonrpc: "2.0", id: mine, method, params }));
    return { id: mine, answer };
  };
  return { server, sent, post, ask: (method, params) => post(method, params).answer, call: (name, args, meta) => post("tools/call", { name, arguments: args, _meta: { ...META, ...meta } }).answer };
}
const tool = (name, call, more) => ({ name, description: name, inputSchema: { type: "object", properties: { n: { type: "integer", minimum: 1 } }, additionalProperties: false }, call, ...more });
const textOf = (r) => JSON.parse(r.result.content[0].text);

test("MCP 2026-07-28: sin saludo, y cada respuesta dice de qué tipo es y quién la da", async () => {
  const { ask } = serving([tool("hi", async () => ({ data: { a: 1 } }))]);
  const { result } = await ask("server/discover", { _meta: META });
  assert.deepEqual(result, {
    resultType: "complete", supportedVersions: [VERSION], capabilities: { tools: {} }, instructions: "Make videos.", ttlMs: 3600000, cacheScope: "public",
    _meta: { "io.modelcontextprotocol/serverInfo": { name: "fullgpu-render", title: "fullgpu-render", version: "1.2.3" } },
  });
  const list = (await ask("tools/list", { _meta: META })).result;
  assert.deepEqual([list.resultType, list.ttlMs, list.cacheScope, list.tools.filter((t) => t.name !== "job")], ["complete", 3600000, "public", [{ name: "hi", description: "hi", inputSchema: { type: "object", properties: { n: { type: "integer", minimum: 1 } }, additionalProperties: false } }]]);
  const done = (await ask("tools/call", { name: "hi", arguments: {}, _meta: META })).result;
  assert.deepEqual([done.resultType, done.isError, done.content], ["complete", false, [{ type: "text", text: '{"a":1}' }]]);
  const { error } = await ask("tools/list", { _meta: { ...META, "io.modelcontextprotocol/protocolVersion": "1900-01-01" } });
  assert.deepEqual([error.code, error.data], [-32022, { supported: [VERSION], requested: "1900-01-01" }]);
  assert.equal((await ask("tools/list", {})).error.code, -32602, "sin versión ni saludo");
  assert.equal((await ask("resources/list", { _meta: META })).error.code, -32601);
  assert.equal((await ask("tools/call", { name: "no", _meta: META })).error.code, -32602);
});

test("MCP de antes: el saludo elige la versión, y las respuestas van como entonces", async () => {
  const { ask, server, sent } = serving([tool("hi", async () => ({ data: 1 }))]);
  const { result } = await ask("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "x", version: "1" } });
  assert.deepEqual(result, { protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "fullgpu-render", title: "fullgpu-render", version: "1.2.3" }, instructions: "Make videos." });
  const before = sent.length;
  server.receive('{"jsonrpc":"2.0","method":"notifications/initialized"}');
  assert.equal(sent.length, before, "una notificación no se contesta");
  assert.deepEqual(Object.keys((await ask("tools/list", {})).result), ["tools"]);
  assert.deepEqual((await ask("ping")).result, {});
  assert.deepEqual((await ask("tools/call", { name: "hi", arguments: {} })).result, { content: [{ type: "text", text: "1" }], isError: false });
  assert.equal((await serving().ask("initialize", { protocolVersion: "2031-01-01" })).result.protocolVersion, "2025-11-25");
});

test("lo que no es un mensaje se contesta sin caerse", () => {
  const { server, sent } = serving();
  for (const line of ["", "{", "3", '{"id":1}']) server.receive(line);
  assert.deepEqual(sent.map((m) => [m.id, m.error.code]), [[null, -32700], [null, -32600], [1, -32600]]);
});

test("los argumentos se comprueban, y un fallo se le cuenta a la IA en lugar de romper la conexión", async () => {
  const { call } = serving([tool("hi", async ({ n }) => { if (n === 7) throw new Error("no hay GPU"); return { data: n, warnings: [] }; })]);
  const wrong = async (args) => { const { result } = await call("hi", args); assert.equal(result.isError, true); return result.content[0].text; };
  assert.match(await wrong({ n: "a" }), /n must be an integer/);
  assert.match(await wrong({ n: 0 }), /n must be at least 1/);
  assert.match(await wrong({ m: 1 }), /unknown argument: m \(known: n\)/);
  assert.equal(await wrong({ n: 7 }), "no hay GPU");
});

test("un trabajo largo sigue en marcha, y `job` lo espera o lo para", async () => {
  let finish;
  let signal;
  const slow = tool("slow", (_, tools) => { signal = tools.signal; tools.onProgress({ progress: 0.4, doing: "reading" }); return new Promise((r, no) => { finish = r; signal.addEventListener("abort", () => no(signal.reason)); }); });
  const { call, ask } = serving([slow], { wait: 20 });
  const first = textOf(await call("slow", {}));
  assert.deepEqual([first.job, first.state, first.progress, first.doing], ["slow-1", "running", 0.4, "reading"]);
  assert.equal(textOf(await call("job", { job: "slow-1" })).state, "running");
  finish({ data: { ok: 1 } });
  assert.deepEqual(textOf(await call("job", { job: "slow-1" })), { ok: 1 });
  assert.deepEqual(textOf(await call("job", { job: "slow-1" })), { ok: 1 }, "si la respuesta se perdió, se puede volver a pedir");
  assert.match((await call("job", { job: "nada" })).result.content[0].text, /no job called nada/);
  await call("slow", {});
  const stopped = await call("job", { job: "slow-2", stop: true });
  assert.ok(signal.aborted);
  assert.match(stopped.result.content[0].text, /stopped/);
  assert.ok((await ask("tools/list", { _meta: META })).result.tools.some((t) => t.name === "job"));
});

test("los que usan la GPU van de uno en uno, y los demás no esperan", async () => {
  const order = [];
  const gpu = tool("gpu", async ({ n }) => { order.push(`+${n}`); await later(20); order.push(`-${n}`); return { data: n }; }, { gpu: true });
  const { call } = serving([gpu, tool("free", async () => (order.push("free"), { data: 0 }))]);
  await Promise.all([call("gpu", { n: 1 }), call("gpu", { n: 2 }), call("free", {})]);
  assert.deepEqual(order.filter((o) => o !== "free"), ["+1", "-1", "+2", "-2"]);
  assert.ok(order.indexOf("free") < order.indexOf("-1"), order.join());
});

test("el progreso solo se dice si se pide, sube siempre y calla al acabar; cancelar para el trabajo y no contesta", async () => {
  let tell;
  let signal;
  const slow = tool("slow", (_, tools) => { ({ signal, onProgress: tell } = tools); return new Promise((_, no) => signal.addEventListener("abort", () => no(new Error("cancelled")))); });
  const { post, server, sent } = serving([slow], { every: 0 });
  const { id } = post("tools/call", { name: "slow", arguments: {}, _meta: { ...META, progressToken: "t" } });
  await later(5);
  for (const progress of [0.1, 0.9, 0, 0.5]) tell({ progress, doing: `p${progress}` });
  const told = sent.filter((m) => m.method === "notifications/progress").map((m) => m.params);
  assert.deepEqual(told.map((p) => [p.progressToken, p.total, p.message]), [["t", 1, "p0.1"], ["t", 1, "p0.9"], ["t", 1, "p0"], ["t", 1, "p0.5"]]);
  assert.ok(told.every((p, i) => p.progress < 1 && (!i || p.progress > told[i - 1].progress)), JSON.stringify(told));
  server.receive(JSON.stringify({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: id } }));
  await later(5);
  assert.ok(signal.aborted);
  const count = sent.length;
  tell({ progress: 0.95, doing: "tarde" });
  await later(5);
  assert.ok(sent.length === count && !sent.some((m) => m.id === id));
});

test("cerrar para todo lo que esté en marcha", async () => {
  let signal;
  const { post, server } = serving([tool("slow", (_, t) => { signal = t.signal; return new Promise((_, no) => signal.addEventListener("abort", () => no(new Error("x")))); })]);
  post("tools/call", { name: "slow", arguments: {}, _meta: META });
  await later(5);
  await server.close();
  assert.ok(signal.aborted);
});

// ---------- Las herramientas ----------

function project(t) {
  const dir = mkdtempSync(join(tmpdir(), "fullgpu-mcp-test-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, "video"));
  for (const f of ["v.mp4", "b.mp4", "c.json", "s.txt", "video/main.mjs"]) writeFileSync(join(dir, f), "x");
  const seen = [];
  const run = async (argv) => (seen.push(argv), { files: argv.filter((a) => a.startsWith(dir)) });
  const tools = Object.fromEntries(toolsFor({ dir, run }).map((x) => [x.name, x]));
  return { dir, seen, tools, at: (f) => join(dir, f), do: async (name, args) => (await tools[name].call(args, { signal: new AbortController().signal, onProgress() {} }), seen.at(-1)) };
}

test("placeIn: fuera de la carpeta no se escribe, ni en lo oculto, ni encima de lo que no es suyo", (t) => {
  const { dir, at } = project(t);
  const place = placeIn(dir);
  assert.equal(place.read("v.mp4"), at("v.mp4"));
  assert.throws(() => place.read("no.mp4"), /no\.mp4 not found in /);
  assert.equal(place.write("out/new.mp4"), at("out/new.mp4"));
  assert.throws(() => place.write("../x.mp4"), /outside/);
  assert.throws(() => place.write("/etc/x.json"), /outside/);
  assert.throws(() => place.write(".git/x.json"), /hidden/);
  symlinkSync(tmpdir(), at("link"));
  assert.throws(() => place.write("link/x.mp4"), /outside/);
  assert.throws(() => place.write("v.mp4"), /v\.mp4 already exists.*overwrite/);
  assert.equal(place.write("v.mp4", { overwrite: true }), at("v.mp4"));
  place.made("b.mp4");
  assert.equal(place.write("b.mp4"), at("b.mp4"), "lo que ha hecho este servidor se puede rehacer");
  assert.throws(() => placeIn("/").write("x.mp4"), /--dir/);
});

test("cada herramienta es su orden de la CLI, con sus opciones", async (t) => {
  const p = project(t);
  const { at } = p;
  assert.deepEqual(await p.do("render", { entry: "video/main.mjs", composition: "Promo", out: "out/a.mp4", frames: "0-9", crf: 20, muted: true, props: { a: 1 }, captions: "c.json" }),
    ["render", at("video/main.mjs"), "Promo", at("out/a.mp4"), '--props={"a":1}', "--frames=0-9", "--crf=20", `--captions=${at("c.json")}`, "--muted", "--no-overwrite"]);
  assert.deepEqual(await p.do("check", { entry: "video/main.mjs" }), ["check", at("video/main.mjs")]);
  assert.deepEqual(await p.do("compositions", { entry: "video/main.mjs", publicDir: "video" }), ["compositions", at("video/main.mjs"), `--public-dir=${at("video")}`]);
  assert.deepEqual(await p.do("transcribe", { file: "v.mp4", out: ["a.json", "a.srt"], language: "id" }), ["transcribe", at("v.mp4"), at("a.json"), at("a.srt"), "--language=id"]);
  assert.deepEqual(await p.do("speak", { script: "s.txt", out: "a.wav", captions: ["a.vtt"], scenes: "sc.json", voice: "warm", fps: 30 }), ["speak", at("s.txt"), at("a.wav"), at("a.vtt"), `--scenes=${at("sc.json")}`, "--voice=warm", "--fps=30"]);
  assert.deepEqual(await p.do("captions", { from: "c.json", out: ["cc.mp4"], video: "v.mp4" }), ["captions", at("c.json"), at("cc.mp4"), `--video=${at("v.mp4")}`]);
  assert.deepEqual(await p.do("scenes", { file: "v.mp4", dissolves: false }), ["scenes", at("v.mp4"), "--no-dissolves"]);
  assert.deepEqual(await p.do("match", { file: "v.mp4", reference: "b.mp4", out: "g.json", at: "12-18" }), ["match", at("v.mp4"), at("b.mp4"), at("g.json"), "--at=12-18"]);
  assert.deepEqual(await p.do("stabilize", { file: "v.mp4", out: "st.json", maxZoom: 1.1 }), ["stabilize", at("v.mp4"), at("st.json"), "--max-zoom=1.1"]);
  assert.deepEqual(await p.do("reframe", { file: "v.mp4", out: "r.json", aspect: "9:16" }), ["reframe", at("v.mp4"), at("r.json"), "--aspect=9:16"]);
  assert.deepEqual(await p.do("track", { file: "v.mp4", out: "t.json", faces: true, boxes: ["car=1,2,3,4@5"] }), ["track", at("v.mp4"), at("t.json"), "--box=car=1,2,3,4@5", "--faces"]);
  assert.deepEqual(await p.do("timeline", { entry: "video/main.mjs", out: "edit", copy: false }), ["timeline", at("video/main.mjs"), at("edit"), "--no-copy", "--no-overwrite"]);
  assert.deepEqual(await p.do("render", { entry: "video/main.mjs", out: "v.mp4", overwrite: true }), ["render", at("video/main.mjs"), at("v.mp4")]);
  writeFileSync(at("out/a.mp4"), "x");
  assert.deepEqual(await p.do("render", { entry: "video/main.mjs", out: "out/a.mp4" }), ["render", at("video/main.mjs"), at("out/a.mp4")], "lo que ha hecho antes, sin pedir permiso");
  await assert.rejects(p.do("render", { entry: "video/main.mjs", out: "/tmp/fuera.mp4" }), /outside/);
  await assert.rejects(p.do("render", { entry: "video/main.mjs", composition: "--allow", out: "a.mp4" }), /composition/);
});

test("lo que una orden dibuja se ve en la respuesta, y una región tiene que estar dentro de la imagen", async (t) => {
  const { dir, at } = project(t);
  const run = async (argv) => {
    const file = argv.find((a) => a.endsWith(".png")).replace("--preview=", "");
    execFileSync("ffmpeg", ["-v", "error", "-f", "lavfi", "-i", "color=red:s=2000x1000", "-frames:v", "1", "-y", file]);
    return { files: [file], width: 2000, height: 1000 };
  };
  const tools = Object.fromEntries(toolsFor({ dir, run }).map((x) => [x.name, x]));
  const size = ({ images }) => {
    assert.equal(images.length, 1);
    assert.equal(images[0].mimeType, "image/jpeg");
    return execFileSync("ffprobe", ["-v", "error", "-show_entries", "stream=width,height", "-of", "csv=p=0", "-"], { input: Buffer.from(images[0].data, "base64"), encoding: "utf8" }).trim();
  };
  const ask = (name, args) => tools[name].call(args, { signal: new AbortController().signal, onProgress() {} });
  assert.equal(size(await ask("scopes", { file: "v.mp4", out: "s.png" })), "1280,640");
  assert.equal(size(await ask("match", { file: "v.mp4", reference: "b.mp4", preview: "p.png" })), "1280,640");
  const still = (region) => ask("still", { entry: "video/main.mjs", region });
  assert.equal(size(await still([1900, 900, 100, 100])), "400,400", "un trozo pequeño se amplía");
  const { images } = await toolsFor({ dir, run: async (argv) => ({ ...(await run(argv)), files: Array(5).fill((await run(argv)).files[0]) }) }).find((x) => x.name === "still").call({ entry: "video/main.mjs" }, { signal: new AbortController().signal });
  assert.equal(size({ images: images.slice(4) }), "800,400", "muchas a la vez, más pequeñas");
  for (const region of [[1950, 0, 100, 100], [-1, 0, 10, 10], [0, 0, 0, 10]]) await assert.rejects(still(region), /region .* is not inside the picture, which is 2000x1000/);
});

test("cada herramienta dice lo que hace, y solo las que no cambian nada dicen que no", (t) => {
  const { tools } = project(t);
  for (const x of Object.values(tools)) {
    assert.ok(x.description.length > 40 && x.inputSchema.type === "object" && x.inputSchema.additionalProperties === false, x.name);
    for (const [k, s] of Object.entries(x.inputSchema.properties)) assert.ok(s.description, `${x.name}.${k}`);
    if ("out" in x.inputSchema.properties) assert.ok(!x.annotations.readOnlyHint || x.name === "x", x.name);
  }
  assert.deepEqual(Object.values(tools).filter((x) => x.annotations.readOnlyHint).map((x) => x.name), ["guide", "compositions", "check", "look", "doctor"]);
});

test("guide: el índice, un apartado, y qué hacer si no existe", async (t) => {
  const { tools } = project(t);
  const guide = async (args) => (await tools.guide.call(args)).text;
  const index = await guide({});
  assert.match(index, /SDK compositions[\s\S]*Remotion projects/);
  assert.doesNotMatch(index, /npx|- (Install|CLI|Workflow for agents)$/m, "lo que es para una terminal no se ofrece");
  assert.doesNotMatch(tools.guide.description, /Install|CLI,/);
  assert.match(await guide({ topic: "SDK compositions" }), /^## SDK compositions[\s\S]*### Fonts/);
  assert.match(await guide({ topic: "css" }), /^### CSS/);
  await assert.rejects(guide({ topic: "nada" }), /no topic called "nada".*SDK compositions/s);
  assert.deepEqual(topicsOf("# T\n## A\na\n### B\nb\n```\n## no\n```\n## C\nc"), [{ title: "A", level: 2, text: "## A\na\n### B\nb\n```\n## no\n```" }, { title: "B", level: 3, text: "### B\nb\n```\n## no\n```" }, { title: "C", level: 2, text: "## C\nc" }]);
});

test("las listas largas no se le echan encima a la IA: unas cuantas, cuántas son y dónde están las demás", async (t) => {
  const { dir } = project(t);
  const files = Array.from({ length: 5400 }, (_, i) => `${dir}/seq/frame-${i}.png`);
  const scenes = Array.from({ length: 700 }, (_, i) => ({ startFrame: i }));
  const tools = Object.fromEntries(toolsFor({ dir, run: async ([name]) => (name === "render" ? { files } : { count: 700, scenes }) }).map((x) => [x.name, x]));
  const frames = (await tools.render.call({ entry: "video/main.mjs", out: "seq", sequence: true }, {})).data;
  assert.deepEqual(frames, { files: [files[0], files[5399]], fileCount: 5400, note: "files has only the first and the last one" });
  const found = (await tools.scenes.call({ file: "v.mp4" }, {})).data;
  assert.equal(found.scenes.length, 200);
  assert.match(found.note, /first 200 of 700.*`out`/);
  assert.deepEqual((await toolsFor({ dir, run: async () => ({ scenes: scenes.slice(0, 3) }) }).find((x) => x.name === "scenes").call({ file: "v.mp4" }, {})).data, { scenes: scenes.slice(0, 3) });
});

test("doctor: el arreglo solo de lo que falla", async (t) => {
  const { dir } = project(t);
  const checks = [{ ok: true, label: "GPU", fix: "Install a driver", optional: false }, { ok: false, label: "No ffmpeg", fix: "Install it", optional: false }];
  const doctor = toolsFor({ dir, run: async () => ({ ok: false, checks }) }).find((x) => x.name === "doctor");
  assert.deepEqual((await doctor.call({}, {})).data, { ok: false, checks: [{ ok: true, label: "GPU" }, { ok: false, label: "No ffmpeg", fix: "Install it", optional: false }] });
});

test("parseMcpArgs", () => {
  assert.deepEqual(parseMcpArgs(["--dir", "x", "--wait=20"]), { dir: "x", wait: 20 });
  assert.throws(() => parseMcpArgs(["--wait", "0"]), /--wait/);
  assert.throws(() => parseMcpArgs(["x"]), /x/);
});

test("fullgpu mcp de verdad: habla por stdin y stdout, y acaba cuando se cierra", { timeout: 60_000 }, async (t) => {
  const { dir, at } = project(t);
  const sdk = new URL("./index.mjs", import.meta.url).href;
  writeFileSync(at("video/main.mjs"), `import { composition, rect } from "${sdk}"; console.log("ruido"); export default composition({ width: 64, height: 36, fps: 30, durationInFrames: 3 }, () => [rect({ width: 9, height: 9 })]);`);
  const child = spawn(process.execPath, [fileURLToPath(new URL("./cli.mjs", import.meta.url)), "mcp", "--dir", dir], { stdio: ["pipe", "pipe", "inherit"] });
  t.after(() => child.kill("SIGKILL"));
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  const ask = async (method, params) => {
    child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: method, method, params: { ...params, _meta: META } })}\n`);
    return JSON.parse((await lines.next()).value).result;
  };
  assert.equal((await ask("tools/list")).tools.length, 18);
  const { content, isError } = await ask("tools/call", { name: "compositions", arguments: { entry: "video/main.mjs" } });
  assert.equal(isError, false, content[0].text);
  assert.deepEqual(JSON.parse(content[0].text).compositions, [{ id: "main", width: 64, height: 36, fps: 30, durationInFrames: 3 }]);
  child.stdin.end();
  assert.equal(await new Promise((r) => child.on("close", r)), 0);
});
