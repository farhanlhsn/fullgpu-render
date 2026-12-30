// `fullgpu mcp`: un servidor MCP (Model Context Protocol) por stdin y stdout, para que un asistente de IA use la herramienta sin terminal. Un
// mensaje JSON-RPC por línea. Habla la revisión 2026-07-28, sin saludo y con la versión en cada petición, y las de antes, que empiezan con
// `initialize`. Aquí está el protocolo; lo que se puede pedir, en mcp-tools.mjs.
import { once } from "node:events";
import { readFileSync, statSync } from "node:fs";
import { resolve } from "node:path";
import { createInterface } from "node:readline";
import { optionOf } from "./command.mjs";

export const USAGE = `Usage: fullgpu mcp [options]

An MCP server (Model Context Protocol, over stdio), so that an AI assistant can check, look at and render videos by itself. The
assistant starts it: do not run it by hand.

  Claude Code                       claude mcp add fullgpu -- npx fullgpu mcp
  Codex                             codex mcp add fullgpu -- npx fullgpu mcp
  Cursor, Claude Desktop, others    { "mcpServers": { "fullgpu": { "command": "node", "args": [
                                      "/path/to/project/node_modules/fullgpu-render/sdk/cli.mjs", "mcp", "--dir", "/path/to/project"] } } }

Options:
  --dir <folder>        the project. Paths start there, and nothing is written outside it (default: the folder it is started in)
  --wait <seconds>      how long a call may take before it answers "still running" and the assistant has to ask again (default:
                        50, because many assistants give up after 60)

The assistant can run the code of the project and read the media files that it names, wherever they are, with your permissions.`;

const NAME = "fullgpu-render";
const VERSION = "2026-07-28";
/** Las revisiones con saludo, de la más nueva a la más vieja. */
const GREETED = ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"];
const KEY = "io.modelcontextprotocol";
/** La lista de herramientas no cambia mientras el servidor vive. */
const CACHED = { ttlMs: 3600000, cacheScope: "public" };
/** Trabajos acabados que se guardan, por si se pierde la respuesta. */
const KEPT = 50;

const JOB = {
  name: "job",
  title: "Wait for a job, or stop it",
  description: "Waits for a call that answered with a `job` because it was still running, and gives its result when it is done. Call it again while it says \"running\". `stop: true` stops the job instead.",
  inputSchema: {
    type: "object",
    properties: { job: { type: "string", description: "The name of the job, such as \"render-1\"" }, stop: { type: "boolean", description: "Stop it. It leaves no half-written file" } },
    required: ["job"], additionalProperties: false,
  },
  annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
};

const TYPES = {
  string: (v) => typeof v === "string", boolean: (v) => typeof v === "boolean", number: (v) => Number.isFinite(v), integer: (v) => Number.isInteger(v),
  array: Array.isArray, object: (v) => v !== null && typeof v === "object" && !Array.isArray(v),
};
/** Lo que está mal en `value` según la parte de JSON Schema que usan las herramientas, o null. */
export function problemWith(schema, value, name = "") {
  if (!TYPES[schema.type](value)) return `${name || "arguments"} must be ${/^[aio]/.test(schema.type) ? "an" : "a"} ${schema.type}`;
  if (schema.enum && !schema.enum.includes(value)) return `${name} must be one of: ${schema.enum.join(", ")}`;
  if (value < schema.minimum) return `${name} must be at least ${schema.minimum}`;
  if (value > schema.maximum) return `${name} must be at most ${schema.maximum}`;
  if (schema.type === "array") {
    if (value.length < (schema.minItems ?? 0)) return `${name} needs at least ${schema.minItems}`;
    if (value.length > (schema.maxItems ?? Infinity)) return `${name} takes at most ${schema.maxItems}`;
    for (const [i, v] of value.entries()) {
      const bad = problemWith(schema.items, v, `${name}[${i}]`);
      if (bad) return bad;
    }
  }
  if (schema.type === "object" && schema.properties) {
    for (const k of schema.required ?? []) if (value[k] === undefined) return `${k} is missing: ${schema.properties[k].description}`;
    for (const [k, v] of Object.entries(value)) {
      if (!Object.hasOwn(schema.properties, k)) return `unknown argument: ${k} (known: ${Object.keys(schema.properties).join(", ")})`;
      const bad = problemWith(schema.properties[k], v, k);
      if (bad) return bad;
    }
  }
  return null;
}

const said = (text, isError = false) => ({ content: [{ type: "text", text }], isError });
const contentOf = ({ data, text = JSON.stringify(data), images = [] }) => ({ content: [{ type: "text", text }, ...images.map((i) => ({ type: "image", ...i }))], isError: false });

/**
 * El servidor, sin saber por dónde habla: `receive(línea)` y `send(mensaje)`. `tools`: { name, description, inputSchema, gpu, call(args, { signal,
 * onProgress }) }, donde call da { data | text, images }. `wait`: milisegundos que espera una llamada antes de dejar el trabajo en marcha.
 * `every`: cada cuántos se cuenta el progreso.
 */
export function createServer({ tools, version, instructions, send, wait = 50_000, every = 500 }) {
  const all = [...tools, JOB];
  const jobs = new Map();
  const counts = {};
  /** Peticiones a medias: su id y lo que las cancela. */
  const pending = new Map();
  let turn = Promise.resolve();
  let greeted = false;

  /** De una en una, las que usan la GPU: dos a la vez van más despacio, y puede que no quepan en su memoria. */
  function inTurn(job, work) {
    const mine = turn.then(() => {
      job.cancel.signal.throwIfAborted();
      job.state = "running";
      return work();
    });
    turn = mine.catch(() => {});
    return Promise.race([mine, new Promise((_, no) => job.cancel.signal.addEventListener("abort", () => job.state === "waiting" && no(new Error("stopped"))))]);
  }

  function start(tool, args) {
    const id = `${tool.name}-${(counts[tool.name] = (counts[tool.name] ?? 0) + 1)}`;
    const job = { id, state: tool.gpu ? "waiting" : "running", at: {}, cancel: new AbortController(), listeners: new Set(), result: null };
    const onProgress = (p) => {
      if (job.result) return;
      Object.assign(job.at, p);
      for (const l of job.listeners) l(job.at);
    };
    const work = async () => tool.call(args, { signal: job.cancel.signal, onProgress });
    job.done = (tool.gpu ? inTurn(job, work) : work())
      .then(contentOf, (e) => (job.cancel.signal.aborted ? said(`${id} was stopped`) : said(e.message, true)))
      .then((r) => {
        job.state = "done";
        return (job.result = r);
      });
    jobs.set(id, job);
    for (const [old, { result }] of jobs) if (jobs.size > KEPT && result) jobs.delete(old);
    return job;
  }

  /** Cuenta por dónde va un trabajo a quien lo pidió con `token`. Tiene que subir siempre, aunque una parte nueva empiece de cero. */
  function teller(token) {
    let [value, last] = [-1, -Infinity];
    return ({ progress = 0, doing }) => {
      const now = performance.now();
      if (now - last < every) return;
      last = now;
      const next = Math.min(progress, 0.99);
      value = next > value ? next : value + (1 - value) / 1000;
      send({ jsonrpc: "2.0", method: "notifications/progress", params: { progressToken: token, progress: value, total: 1, ...(doing && { message: doing }) } });
    };
  }

  /** El resultado de un trabajo o, si tarda, por dónde va. null: han cancelado la petición, que ya no se contesta. */
  async function follow(job, { id, token }) {
    const tell = token != null && teller(token);
    if (tell) job.listeners.add(tell);
    let timer;
    const late = new Promise((r) => (timer = setTimeout(r, wait, "late")));
    const cancelled = new Promise((r) => pending.set(id, () => (job.cancel.abort(new Error("cancelled")), r(null))));
    try {
      const got = await Promise.race([job.done, cancelled, late]);
      if (got !== "late") return got;
      const { progress, doing, etaSeconds } = job.at;
      return said(JSON.stringify({ job: job.id, state: job.state, progress: progress && Math.round(progress * 1000) / 1000, doing, etaSeconds, next: `it goes on: call the tool "job" with {"job":"${job.id}"} to wait for its result` }));
    } finally {
      clearTimeout(timer);
      job.listeners.delete(tell);
      pending.delete(id);
    }
  }

  async function call({ id, params }) {
    const { name, arguments: args = {}, _meta } = params;
    const tool = all.find((t) => t.name === name);
    const problem = problemWith(tool.inputSchema, args);
    if (problem) return said(problem, true);
    const asked = { id, token: _meta?.progressToken };
    if (tool !== JOB) return follow(start(tool, args), asked);
    const job = jobs.get(args.job);
    if (!job) return said(`there is no job called ${args.job}${jobs.size ? ` (known: ${[...jobs.keys()].join(", ")})` : ""}`, true);
    if (args.stop) job.cancel.abort(new Error("stopped"));
    return follow(job, asked);
  }

  const known = ({ name, title, description, inputSchema, annotations }) => ({ name, title, description, inputSchema, annotations });
  const serverInfo = { name: NAME, title: NAME, version };
  const capabilities = { tools: {} };
  const METHODS = {
    "server/discover": () => ({ supportedVersions: [VERSION], capabilities, instructions, ...CACHED }),
    "tools/list": (_, modern) => ({ tools: all.map(known), ...(modern && CACHED) }),
    "tools/call": call,
    ping: () => ({}),
    initialize({ params }) {
      greeted = true;
      return { protocolVersion: GREETED.find((v) => v === params?.protocolVersion) ?? GREETED[0], capabilities, serverInfo, instructions };
    },
  };

  /** La respuesta a un mensaje (o su promesa); undefined si no se contesta. */
  function handle(m) {
    const answer = (more) => ({ jsonrpc: "2.0", id: m?.id ?? null, ...more });
    const fail = (code, message, data) => answer({ error: { code, message, ...(data && { data }) } });
    if (!TYPES.object(m) || typeof m.method !== "string") return m?.result !== undefined || m?.error !== undefined ? undefined : fail(-32600, "Invalid request");
    if (m.id == null) {
      if (m.method === "notifications/cancelled") pending.get(m.params?.requestId)?.();
      return undefined;
    }
    const asked = m.params?._meta?.[`${KEY}/protocolVersion`];
    if (asked != null && asked !== VERSION) return fail(-32022, "Unsupported protocol version", { supported: [VERSION], requested: asked });
    const modern = asked != null;
    if (!modern && !greeted && !["initialize", "ping"].includes(m.method)) return fail(-32602, `Missing _meta["${KEY}/protocolVersion"] (${VERSION}), or an \`initialize\` request before this one (${GREETED.join(", ")})`);
    if (!Object.hasOwn(METHODS, m.method)) return fail(-32601, `Method not found: ${m.method}`);
    if (m.method === "tools/call" && !all.some((t) => t.name === m.params?.name)) return fail(-32602, `Unknown tool: ${m.params?.name}`);
    const wrap = (r) => (r === null ? undefined : answer({ result: modern ? { resultType: "complete", ...r, _meta: { [`${KEY}/serverInfo`]: serverInfo } } : r }));
    const r = METHODS[m.method](m, modern);
    return r instanceof Promise ? r.then(wrap, (e) => fail(-32603, e.message)) : wrap(r);
  }

  return {
    receive(line) {
      if (!line.trim()) return;
      let m;
      try {
        m = JSON.parse(line);
      } catch {
        return send({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } });
      }
      // Varios en uno: solo los hubo en la revisión 2025-03-26.
      const r = Array.isArray(m) && m.length ? Promise.all(m.map(handle)).then((l) => ((l = l.filter(Boolean)), l.length ? l : undefined)) : handle(m);
      if (r instanceof Promise) r.then((x) => x && send(x));
      else if (r) send(r);
    },
    async close() {
      for (const { cancel } of jobs.values()) cancel.abort(new Error("closed"));
      await Promise.all([...jobs.values()].map((j) => j.done));
    },
  };
}

export function parseMcpArgs(argv) {
  const args = {};
  for (let i = 0; i < argv.length; i++) {
    const [name, inline] = optionOf(argv[i]);
    if (name === "--help" || name === "-h") return { help: true };
    if (name !== "--dir" && name !== "--wait") throw new Error(`Unknown option: ${argv[i]}`);
    const value = inline ?? argv[++i];
    if (!value) throw new Error(`${name} needs a value`);
    args[name.slice(2)] = name === "--wait" ? Number(value) : value;
  }
  if (args.wait != null && !(args.wait >= 1 && args.wait <= 3600)) throw new Error("--wait takes seconds, from 1 to 3600");
  return args;
}

/** Orden de la CLI: `argv` es lo que va detrás de `mcp`. Vuelve cuando se cierra stdin, con el código de salida. */
export async function main(argv) {
  let args;
  try {
    args = parseMcpArgs(argv);
    if (args.dir != null && !statSync(resolve(args.dir), { throwIfNoEntry: false })?.isDirectory()) throw new Error(`--dir: ${args.dir} is not a folder`);
  } catch (e) {
    console.error(`${e.message}\n\n${USAGE}`);
    return 2;
  }
  if (args.help || process.stdin.isTTY) return console.log(USAGE), 0;
  // En stdout solo puede haber mensajes.
  console.log = console.info = console.error;
  const { INSTRUCTIONS, runner, toolsFor } = await import("./mcp-tools.mjs");
  const dir = resolve(args.dir ?? ".");
  const { version } = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
  const server = createServer({
    tools: toolsFor({ dir, run: runner(dir) }), version, instructions: INSTRUCTIONS,
    send: (m) => process.stdout.write(`${JSON.stringify(m)}\n`),
    ...(args.wait && { wait: args.wait * 1000 }),
  });
  const lines = createInterface({ input: process.stdin }).on("line", (l) => server.receive(l));
  for (const s of ["SIGINT", "SIGTERM"]) process.on(s, () => lines.close());
  process.stdout.on("error", () => lines.close()); // quien lo abrió ya no está
  await once(lines, "close");
  await server.close();
  return 0;
}
