// `fullgpu serve`: un servidor HTTP que renderiza por encargo en esta máquina, para usarla desde otra (ver remote.mjs).
//
//   GET    /health                    sin token: { ok, version }
//   GET    /entries                   ids de los proyectos permitidos y si admite paquetes
//   POST   /compositions              { entry | bundle, composition?, props? } -> tamaño, fps y duración
//   POST   /renders                   { entry | bundle, composition?, props?, frameRange?: [primero, último], part? } -> 202 { id, ... }
//   GET    /renders, /renders/:id     estado y progreso
//   GET    /renders/:id/events        lo mismo como eventos (SSE): status, y done, error o canceled al final
//   GET    /renders/:id/file          el vídeo (admite Range)
//   DELETE /renders/:id               lo cancela o, si ya acabó, borra su archivo
//   GET    /bundles/:id               si el paquete está entero
//   PUT    /bundles/:id/<ruta>        sube un archivo de un paquete
//   POST   /bundles/:id               { files: { ruta: sha256 } } -> comprueba el paquete y lo deja listo
//
// Solo ejecuta los proyectos que se le dan al arrancar. Con --allow-bundles también el código de los paquetes que suba quien tenga el
// token: es dejarle ejecutar programas en esta máquina.
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { createReadStream, createWriteStream, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, statSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join, resolve, sep } from "node:path";
import { pipeline } from "node:stream/promises";
import { fileURLToPath } from "node:url";
import { parseRange } from "./range.mjs";
import { startJob } from "./job.mjs";

const ROOT = resolve(fileURLToPath(import.meta.url), "../..");
const LOOPBACK = new Set(["127.0.0.1", "::1", "localhost"]);
const PARTS = { all: ["mp4", "video/mp4"], video: ["mp4", "video/mp4"], audio: ["m4a", "audio/mp4"] };

export const USAGE = `Usage: fullgpu serve --entry <id>=<path> [--entry <id>=<path> ...] [options]

Renders on request over HTTP, so other machines can use this one's GPU (see renderOnServer in the docs).

Options:
  --entry <id>=<path>     a project this server may render, by id (repeatable): an entry file like those of
                          \`fullgpu render\`, or a folder made with \`fullgpu bundle\`
  --allow-bundles         also render folders made with \`fullgpu bundle\` that clients upload. Their code runs on this
                          machine: only for clients you trust
  --public-dir <dir>      media folder of the --entry projects (default: as in \`fullgpu render\`)
  --port <n>              default 7788
  --host <address>        default 127.0.0.1; any other address needs a token
  --token <secret>        what clients must send as "Authorization: Bearer <secret>"; better in FULLGPU_TOKEN, which other
                          users of the machine cannot see
  --concurrency <n>       renders at the same time (default 1: more does not help on one GPU)
  --max-queue <n>         renders waiting before new ones are refused (default 100)
  --max-upload <MB>       largest file of an uploaded bundle (default 1024)
  --keep <minutes>        how long finished videos can be downloaded (default 60)
  --timeout <minutes>     a render that takes longer is stopped (default 60)
  --work-dir <dir>        where videos and bundles are kept (default: a temporary folder, deleted on exit)`;

/** Un fallo con su código HTTP. */
class Refusal extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}
const refuse = (status, message) => {
  throw new Refusal(status, message);
};

export function parseServeArgs(argv, env = {}) {
  const args = { entries: {}, port: 7788, host: "127.0.0.1", token: env.FULLGPU_TOKEN || null, concurrency: 1, maxQueue: 100, maxUpload: 1024, keep: 60, timeout: 60, allowBundles: false };
  const count = (name, v, min) => {
    if (!(Number.isInteger(Number(v)) && v !== "" && Number(v) >= min)) throw new Error(`${name} takes a whole number of at least ${min} (got ${v})`);
    return Number(v);
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--help" || a === "-h") return { help: true };
    if (a === "--allow-bundles") {
      args.allowBundles = true;
      continue;
    }
    const v = argv[++i];
    if (v == null) throw new Error(a.startsWith("--") ? `${a} needs a value` : `Unexpected argument: ${a}`);
    if (a === "--entry") {
      const [, id, file] = /^([\w.-]+)=(.+)$/.exec(v) ?? [];
      if (!id) throw new Error(`--entry takes <id>=<path> (got ${v})`);
      args.entries[id] = resolve(file);
    } else if (a === "--public-dir" || a === "--media-root") args.mediaRoot = resolve(v);
    else if (a === "--port") args.port = count(a, v, 0);
    else if (a === "--host") args.host = v;
    else if (a === "--token") args.token = v;
    else if (a === "--concurrency") args.concurrency = count(a, v, 1);
    else if (a === "--max-queue") args.maxQueue = count(a, v, 1);
    else if (a === "--max-upload") args.maxUpload = count(a, v, 1);
    else if (a === "--keep") args.keep = count(a, v, 1);
    else if (a === "--timeout") args.timeout = count(a, v, 1);
    else if (a === "--work-dir") args.workDir = resolve(v);
    else throw new Error(`Unknown option: ${a}`);
  }
  if (!Object.keys(args.entries).length && !args.allowBundles) throw new Error("serve needs at least one --entry <id>=<path> (or --allow-bundles)");
  if (!LOOPBACK.has(args.host) && !args.token) throw new Error(`listening on ${args.host} needs a token: set FULLGPU_TOKEN`);
  if (args.token != null && args.token.length < 16) throw new Error("the token must have at least 16 characters (for example: openssl rand -hex 32)");
  return args;
}

/** Ruta de un archivo dentro de una carpeta, o null si se sale o no es un nombre normal. */
export function safeJoin(root, path) {
  if (!path || path.includes("\0") || path.includes("\\") || path.split("/").some((p) => p === "" || p === "." || p === ".." || /[:*?"<>|]/.test(p))) return null;
  const full = resolve(root, path);
  return full.startsWith(resolve(root) + sep) ? full : null;
}

/** Id de un paquete: la huella de la lista de sus archivos con las suyas. */
export const bundleId = (files) => createHash("sha256").update(Object.keys(files).sort().map((f) => `${f}\0${files[f]}\n`).join("")).digest("hex");

async function hashFile(file) {
  const hash = createHash("sha256");
  await pipeline(createReadStream(file), hash);
  return hash.digest("hex");
}

const isBundle = (path) => existsSync(join(path, "player.js"));

/** Lo que se pide a POST /renders o /compositions -> trabajo de job.mjs. Lo que no se conoce se rechaza: no se hace otra cosa en silencio. */
export function readRequest(body, { entries, bundleDir, mediaRoot }) {
  if (typeof body !== "object" || body === null || Array.isArray(body)) refuse(400, "the body must be a JSON object");
  const { entry, bundle, composition, props, frameRange, part = "all", ...rest } = body;
  if (Object.keys(rest).length) refuse(400, `unknown field: ${Object.keys(rest)[0]}`);
  if ((entry == null) === (bundle == null)) refuse(400, "give either `entry` or `bundle`");
  const spec = { part };
  if (entry != null) {
    if (typeof entry !== "string" || !Object.hasOwn(entries, entry)) refuse(404, `this server has no entry "${entry}" (it has: ${Object.keys(entries).join(", ") || "none"})`);
    Object.assign(spec, isBundle(entries[entry]) ? { bundle: entries[entry] } : { entry: entries[entry], mediaRoot });
  } else {
    spec.bundle = bundleDir(bundle);
  }
  if (composition != null && typeof composition !== "string") refuse(400, "`composition` must be a string");
  if (props != null && (typeof props !== "object" || Array.isArray(props))) refuse(400, "`props` must be an object");
  if (!Object.hasOwn(PARTS, part)) refuse(400, `\`part\` must be one of: ${Object.keys(PARTS).join(", ")}`);
  if (frameRange != null) {
    if (!Array.isArray(frameRange) || frameRange.length !== 2 || !frameRange.every((n) => Number.isInteger(n) && n >= 0) || frameRange[0] > frameRange[1]) refuse(400, "`frameRange` must be [first, last], both included");
    spec.range = [frameRange[0], frameRange[1] + 1];
  }
  return { ...spec, composition, props };
}

/**
 * Crea el servidor sin abrir el puerto: { server, close() }. Las opciones son las de parseServeArgs; `run(trabajo, { onProgress })` hace
 * el render (startJob, o uno de mentira en los tests).
 */
export function createRenderServer({ entries = {}, mediaRoot, token = null, concurrency = 1, maxQueue = 100, maxUpload = 1024, keep = 60, timeout = 60, allowBundles = false, workDir, run = startJob, log = () => {} }) {
  const work = workDir ?? mkdtempSync(join(tmpdir(), "fullgpu-serve-"));
  const dirs = { renders: join(work, "renders"), bundles: join(work, "bundles"), uploads: join(work, "uploads") };
  for (const d of Object.values(dirs)) mkdirSync(d, { recursive: true });
  const { version } = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8"));
  const jobs = new Map();
  const infos = new Map();
  const queue = [];
  let running = 0;
  const secret = token == null ? null : createHash("sha256").update(token).digest();

  // ---------- Trabajos ----------

  const view = (job) => {
    const { id, status, frames, total, error, result, createdAt, startedAt, finishedAt } = job;
    const out = { id, status, progress: status === "done" ? 1 : total ? Math.min(0.99, frames / total) : 0, frames, total, createdAt, startedAt, finishedAt };
    if (status === "queued") out.position = queue.indexOf(job);
    if (error) out.error = error;
    if (result) Object.assign(out, { result, file: result.bytes ? `/renders/${id}/file` : null });
    return out;
  };
  const tell = (job) => {
    for (const listener of job.listeners) listener();
  };
  const finished = (job) => ["done", "error", "canceled"].includes(job.status);

  function next() {
    while (running < concurrency && queue.length) {
      const job = queue.shift();
      running++;
      Object.assign(job, { status: "rendering", startedAt: Date.now() });
      job.task = run({ ...job.spec, task: "render", confined: true, out: job.out }, { onProgress: (frames, total) => (Object.assign(job, { frames, total }), tell(job)) });
      const late = setTimeout(() => {
        job.error = `the render took more than ${timeout} minutes`;
        job.task.cancel();
      }, timeout * 60000).unref();
      job.task.done.then(
        (result) => Object.assign(job, { status: "done", frames: result.frames, total: result.frames, result: { ...result, bytes: statSync(job.out, { throwIfNoEntry: false })?.size ?? 0 } }),
        (e) => Object.assign(job, e.name === "AbortError" && !job.error ? { status: "canceled" } : { status: "error", error: job.error ?? e.message }),
      ).then(() => {
        clearTimeout(late);
        running--;
        job.finishedAt = Date.now();
        if (job.status !== "done") rmSync(job.out, { force: true });
        log(`${job.id} ${job.status}${job.error ? `: ${job.error}` : ` in ${((job.finishedAt - job.startedAt) / 1000).toFixed(1)} s`}`);
        tell(job);
        next();
      });
      tell(job);
    }
    for (const job of queue) tell(job);
  }

  function add(spec) {
    if (queue.length >= maxQueue) refuse(429, `the queue is full (${maxQueue} renders waiting)`);
    const id = randomBytes(12).toString("hex");
    const job = { id, spec, status: "queued", frames: 0, total: spec.range ? spec.range[1] - spec.range[0] : 0, createdAt: Date.now(), listeners: new Set(), out: join(dirs.renders, `${id}.${PARTS[spec.part][0]}`) };
    jobs.set(id, job);
    queue.push(job);
    next();
    return job;
  }

  function remove(job) {
    if (job.status === "queued") {
      queue.splice(queue.indexOf(job), 1);
      Object.assign(job, { status: "canceled", finishedAt: Date.now() });
      tell(job);
    } else if (job.status === "rendering") {
      job.task.cancel();
    } else {
      rmSync(job.out, { force: true });
      jobs.delete(job.id);
    }
  }

  const cleaner = setInterval(() => {
    for (const job of jobs.values()) if (finished(job) && Date.now() - job.finishedAt > keep * 60000) remove(job);
  }, 30000).unref();

  // ---------- Paquetes ----------

  const bundlePath = (root, id) => (/^[0-9a-f]{64}$/.test(id) ? join(root, id) : refuse(400, "a bundle id is 64 hexadecimal digits"));
  const readyBundle = (id) => {
    if (!allowBundles) refuse(403, "this server does not take bundles (start it with --allow-bundles)");
    if (typeof id !== "string") refuse(400, "`bundle` must be the id of an uploaded bundle");
    const dir = bundlePath(dirs.bundles, id);
    return existsSync(dir) ? dir : refuse(404, `there is no bundle ${id}: upload it first`);
  };

  async function upload(req, id, path) {
    if (!allowBundles) refuse(403, "this server does not take bundles (start it with --allow-bundles)");
    const file = safeJoin(bundlePath(dirs.uploads, id), path) ?? refuse(400, `not a valid file name: ${path}`);
    const limit = maxUpload * 1e6;
    if (Number(req.headers["content-length"] ?? 0) > limit) refuse(413, `files can have at most ${maxUpload} MB`);
    mkdirSync(dirname(file), { recursive: true });
    const tmp = `${file}.${randomBytes(4).toString("hex")}.part`;
    let size = 0;
    try {
      await pipeline(req, async function* (chunks) {
        for await (const c of chunks) {
          if ((size += c.length) > limit) refuse(413, `files can have at most ${maxUpload} MB`);
          yield c;
        }
      }, createWriteStream(tmp, { flags: "wx" }));
      renameSync(tmp, file);
    } catch (e) {
      rmSync(tmp, { force: true });
      throw e;
    }
  }

  async function commit(id, { files } = {}) {
    if (!allowBundles) refuse(403, "this server does not take bundles (start it with --allow-bundles)");
    const [from, to] = [bundlePath(dirs.uploads, id), bundlePath(dirs.bundles, id)];
    if (existsSync(to)) return;
    if (typeof files !== "object" || files === null || !Object.values(files).every((h) => typeof h === "string")) refuse(400, "`files` must be { path: sha256 }");
    if (bundleId(files) !== id) refuse(400, "the bundle id does not match its files");
    for (const [path, hash] of Object.entries(files)) {
      const file = safeJoin(from, path) ?? refuse(400, `not a valid file name: ${path}`);
      if (!existsSync(file)) refuse(409, `missing file: ${path}`);
      if ((await hashFile(file)) !== hash) refuse(409, `${path} arrived damaged: upload it again`);
    }
    if (!files["player.js"]) refuse(400, "a bundle needs a player.js (make it with `fullgpu bundle`)");
    if (!existsSync(to)) renameSync(from, to);
  }

  // ---------- HTTP ----------

  /** Sin token basta con estar en la máquina, pero una web abierta en su navegador no vale: el Host delata un DNS apuntado aquí. */
  function authorize(req) {
    if (secret) {
      const given = /^Bearer (.+)$/.exec(req.headers.authorization ?? "")?.[1] ?? "";
      if (!timingSafeEqual(createHash("sha256").update(given).digest(), secret)) refuse(401, "a valid token is required: Authorization: Bearer <token>");
      return;
    }
    const host = (req.headers.host ?? "").replace(/:\d+$/, "").replace(/^\[|\]$/g, "");
    if (!LOOPBACK.has(host)) refuse(403, `unexpected Host: ${host}`);
    if (req.headers.origin) refuse(403, "requests from web pages need a token");
  }

  async function readJson(req, limit = 1e6) {
    if (!/^application\/json\b/i.test(req.headers["content-type"] ?? "")) refuse(415, "send JSON: Content-Type: application/json");
    let text = "";
    let size = 0;
    for await (const c of req.setEncoding("utf8")) {
      if ((size += Buffer.byteLength(c)) > limit) refuse(413, `the body can have at most ${limit / 1e6} MB`);
      text += c;
    }
    try {
      return JSON.parse(text);
    } catch {
      return refuse(400, "the body is not valid JSON");
    }
  }

  function events(req, res, job) {
    res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-store", "X-Accel-Buffering": "no" });
    const send = () => {
      res.write(`event: ${finished(job) ? job.status : "status"}\ndata: ${JSON.stringify(view(job))}\n\n`);
      if (finished(job)) res.end();
    };
    const ping = setInterval(() => res.write(": ping\n\n"), 15000);
    job.listeners.add(send);
    res.on("close", () => {
      clearInterval(ping);
      job.listeners.delete(send);
    });
    send();
  }

  function download(req, res, job) {
    if (job.status !== "done") refuse(409, `the render is ${job.status}`);
    const size = statSync(job.out, { throwIfNoEntry: false })?.size;
    if (!size) refuse(404, "this render has no file");
    const [ext, type] = PARTS[job.spec.part];
    const headers = { "Content-Type": type, "Accept-Ranges": "bytes", "Content-Disposition": `attachment; filename="${job.id}.${ext}"` };
    const range = parseRange(req.headers.range, size);
    if (req.headers.range && !range) return res.writeHead(416, { "Content-Range": `bytes */${size}` }).end();
    if (range) res.writeHead(206, { ...headers, "Content-Range": `bytes ${range.start}-${range.end}/${size}`, "Content-Length": range.end - range.start + 1 });
    else res.writeHead(200, { ...headers, "Content-Length": size });
    if (req.method === "HEAD") return res.end();
    pipeline(createReadStream(job.out, range ?? {}), res).catch(() => {});
  }

  async function route(req, res) {
    const json = (status, body) => res.writeHead(status, { "Content-Type": "application/json", "Cache-Control": "no-store" }).end(JSON.stringify(body));
    const { method } = req;
    const [path] = req.url.split("?");
    if (method === "GET" && path === "/health") return json(200, { ok: true, version });
    authorize(req);
    let at;
    try {
      at = path.slice(1).split("/").map(decodeURIComponent);
    } catch {
      return refuse(400, "the address is not well formed");
    }
    const [what, id, sub] = at;
    const known = { entries, bundleDir: readyBundle, mediaRoot };

    if (what === "entries" && at.length === 1 && method === "GET") return json(200, { entries: Object.keys(entries), bundles: allowBundles });
    if (what === "compositions" && at.length === 1 && method === "POST") {
      const { part, range, ...spec } = readRequest(await readJson(req), known);
      const key = JSON.stringify(spec);
      if (!infos.has(key)) {
        if (infos.size >= 100) infos.clear();
        infos.set(key, run({ ...spec, task: "info" }, {}).done);
        // Lo aprendido no se guarda: el proyecto puede cambiar. Solo se comparte entre peticiones a la vez.
        infos.get(key).catch(() => {}).finally(() => infos.delete(key));
      }
      return json(200, await infos.get(key).catch((e) => refuse(422, e.message)));
    }
    if (what === "renders" && at.length === 1) {
      if (method === "GET") return json(200, { renders: [...jobs.values()].map(view) });
      if (method === "POST") return json(202, view(add(readRequest(await readJson(req), known))));
    }
    if (what === "renders" && at.length <= 3 && at.length > 1) {
      const job = jobs.get(id) ?? refuse(404, `there is no render ${id}`);
      if (at.length === 2 && method === "GET") return json(200, view(job));
      if (at.length === 2 && method === "DELETE") return remove(job), json(200, { ok: true });
      if (sub === "events" && method === "GET") return events(req, res, job);
      if (sub === "file" && (method === "GET" || method === "HEAD")) return download(req, res, job);
    }
    if (what === "bundles" && at.length > 1) {
      if (at.length === 2 && method === "GET") return readyBundle(id), json(200, { ok: true });
      if (at.length === 2 && method === "POST") return await commit(id, await readJson(req)), json(200, { ok: true });
      if (at.length > 2 && method === "PUT") return await upload(req, id, at.slice(2).join("/")), json(200, { ok: true });
    }
    return refuse(404, `there is no ${method} ${path}`);
  }

  const server = createServer((req, res) => {
    route(req, res).catch((e) => {
      if (!(e instanceof Refusal)) log(`error: ${e.stack ?? e}`);
      if (res.headersSent) return res.destroy();
      // Lo que falte por llegar no se lee: se contesta y se cuelga.
      res.writeHead(e.status ?? 500, { "Content-Type": "application/json", Connection: "close", ...(e.status === 401 && { "WWW-Authenticate": "Bearer" }) });
      res.end(JSON.stringify({ error: e instanceof Refusal ? e.message : "internal error" }));
    });
  });

  async function close() {
    clearInterval(cleaner);
    queue.length = 0;
    const active = [...jobs.values()].filter((j) => j.status === "rendering");
    for (const job of active) job.task.cancel();
    await Promise.allSettled(active.map((j) => j.task.done));
    server.closeAllConnections();
    if (server.listening) await new Promise((r) => server.close(r));
    if (!workDir) rmSync(work, { recursive: true, force: true });
  }
  return { server, close, workDir: work };
}

/** Orden de la CLI: `argv` es lo que va detrás de `serve`. Sigue en marcha hasta que se pare. */
export async function main(argv) {
  let args;
  try {
    args = parseServeArgs(argv, process.env);
    const gone = Object.entries(args.entries ?? {}).find(([, file]) => !existsSync(file));
    if (gone) throw new Error(`--entry ${gone[0]}: file not found: ${gone[1]}`);
    const other = Object.entries(args.entries ?? {}).find(([, path]) => statSync(path).isDirectory() && !isBundle(path));
    if (other) throw new Error(`--entry ${other[0]}: ${other[1]} is a folder without a player.js: give an entry file or a folder made with \`fullgpu bundle\``);
  } catch (e) {
    console.error(`${e.message}\n\n${USAGE}`);
    return 2;
  }
  if (args.help) return console.log(USAGE), 0;
  const { server, close } = createRenderServer({ ...args, log: (m) => console.error(m) });
  try {
    await new Promise((ok, fail) => server.once("error", fail).listen(args.port, args.host, ok));
  } catch (e) {
    await close();
    console.error(`Error: ${e.message}`);
    return 1;
  }
  const { address, port, family } = server.address();
  console.error(`fullgpu serve: http://${family === "IPv6" ? `[${address}]` : address}:${port} (${Object.keys(args.entries).join(", ") || "bundles only"}${args.token ? ", token required" : ", this machine only"})`);
  await new Promise((ok) => {
    for (const s of ["SIGINT", "SIGTERM"]) process.once(s, ok);
  });
  await close();
  return 0;
}
