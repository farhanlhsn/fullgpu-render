// Servidor del Studio: una página local que enseña las composiciones de un proyecto pintadas por el motor. Solo escucha en 127.0.0.1 y
// solo contesta a su propia página: ninguna otra web puede leer el proyecto a través del navegador.
//
//   GET /            la página (sdk/studio/ui)
//   GET /frame.png   un fotograma exacto: ?sel=&frame=, igual que con `fullgpu still`
//   GET /renders/N/  un archivo ya renderizado
//   WebSocket /ws    todo lo demás; los mensajes están en `client`
import { spawn } from "node:child_process";
import { createReadStream, existsSync, mkdirSync, readFileSync, readdirSync, statSync } from "node:fs";
import { createServer } from "node:http";
import { createInterface } from "node:readline";
import { basename, dirname, extname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { bitmapFolder } from "../bitmap.mjs";
import { fontCache } from "../font-files.mjs";
import { mediaCache, mediaPath } from "../media-cache.mjs";
import { stampOf } from "../probe.mjs";
import { startMeasurer } from "../react/measure.mjs";
import { ProjectError, startCompiler } from "./compiler.mjs";
import { startFrames } from "./frames.mjs";
import { renderOptions } from "./ui/formats.js";
import { watchFiles } from "./watch.mjs";
import { acceptSocket } from "./ws.mjs";

const UI = fileURLToPath(new URL("./ui/", import.meta.url));
const TYPES = { ".html": "text/html; charset=utf-8", ".css": "text/css; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".svg": "image/svg+xml", ".png": "image/png", ".mp4": "video/mp4", ".webm": "video/webm", ".mov": "video/quicktime", ".gif": "image/gif", ".mp3": "audio/mpeg", ".wav": "audio/wav", ".m4a": "audio/mp4", ".aac": "audio/aac", ".mkv": "video/x-matroska", ".ts": "video/mp2t", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".webp": "image/webp" };
const SOUND = 2; // segundos de cada trozo de sonido
const PIXELS = 512 << 20; // bytes que se guardan de lo que pinta el proyecto en sus lienzos (Three.js, Skia...)

/** Si una petición viene de la propia página (o de quien escribe la dirección en el navegador) y no de otra web. */
export function allowed({ host, origin, "sec-fetch-site": site, "sec-fetch-mode": mode }, port, { page = false } = {}) {
  // Un dominio ajeno que apunte a 127.0.0.1 llega con su nombre en Host.
  const own = [`127.0.0.1:${port}`, `localhost:${port}`];
  if (!own.includes(host)) return false;
  if (origin && !own.some((h) => origin === `http://${h}`)) return false;
  // Seguir un enlace a la página está bien; pedir sus datos desde otra, no.
  return !site || site === "same-origin" || site === "none" || (page && mode === "navigate");
}

/** Trozo de un archivo que pide `Range`: { start, end }, o null si no pide ninguno que valga. */
export function parseRange(header, size) {
  const [, a, b] = /^bytes=(\d*)-(\d*)$/.exec(header ?? "") ?? [];
  if (a == null || (a === "" && b === "")) return null;
  const start = a === "" ? Math.max(0, size - Number(b)) : Number(a);
  const end = a === "" || b === "" ? size - 1 : Math.min(Number(b), size - 1);
  return start <= end && start < size ? { start, end } : null;
}

/** Cabecera de un mensaje binario: su longitud (uint32 LE) y el JSON, con espacios para que lo que sigue empiece en un múltiplo de 4. */
export function blobHead(head) {
  let json = Buffer.from(JSON.stringify(head));
  if (json.length % 4) json = Buffer.concat([json, Buffer.alloc(4 - (json.length % 4), " ")]);
  const size = Buffer.alloc(4);
  size.writeUInt32LE(json.length);
  return Buffer.concat([size, json]);
}

/**
 * Arranca el Studio de `entry`. `exe`: el motor; `cli`: el programa que renderiza; `mediaRoot(kind)`: la carpeta de los medios según el tipo
 * de proyecto. Devuelve { url, port, close() }.
 */
export async function startStudio({ entry, props, port = 0, exe, cli, mediaRoot, patience, log = () => {} }) {
  const file = resolve(entry);
  const clients = new Set();
  const say = (m, to = clients) => {
    for (const c of to) c.ws.send(m);
  };

  // ---------- Textos: lo medido vale mientras viva el Studio, también después de recargar ----------

  // Quien mide no olvida las fuentes que ya conoce ni relee las que cambian: hay uno por cada juego de fuentes del proyecto.
  const rulers = new Map(); // key -> { measurer, told: fuentes que ya conoce, measured }
  async function measure(specs, { key, fonts }) {
    const r = rulers.get(key) ?? { measurer: null, told: new Set(), measured: new Map() };
    rulers.delete(key);
    rulers.set(key, r); // al final: el usado más recientemente
    for (const [old, { measurer }] of [...rulers].slice(0, -3)) (rulers.delete(old), measurer?.close());
    const { told, measured } = r;
    const fresh = fonts.filter((f) => !told.has(JSON.stringify(f)));
    for (const line of fresh) {
      told.add(JSON.stringify(line));
      // Lo que se midió con otra a falta de esta (no se pudo descargar).
      const families = line.fonts.map((f) => f.family.toLowerCase());
      for (const k of measured.keys()) if (families.some((f) => k.toLowerCase().includes(f))) measured.delete(k);
    }
    const keys = specs.map((s) => JSON.stringify(s));
    const news = [...new Set(keys.filter((k) => !measured.has(k)))];
    if (!news.length && !fresh.length) return keys.map((k) => measured.get(k));
    const own = (r.measurer ??= startMeasurer(exe));
    const results = await own.measure([...fresh, ...news.map((k) => JSON.parse(k))]).catch((e) => {
      // Se ha cerrado, o ha contestado con un error: la próxima vez, otro.
      if (r.measurer === own) (told.clear(), (r.measurer = null), own.close());
      throw e;
    });
    if (measured.size > 50_000) measured.clear();
    news.forEach((k, i) => measured.set(k, results[fresh.length + i]));
    return keys.map((k) => measured.get(k) ?? results[fresh.length + news.indexOf(k)]);
  }

  // ---------- Páginas de los <iframe>: un navegador para todo el Studio, que no se busca hasta la primera ----------

  let camera = null;
  const capture = (spec) => (camera ??= import("../pages.mjs").then((m) => m.pageCamera({ mediaRoot: mediaRoot("react"), idle: 60_000 }))).then((c) => c.capture(spec));

  // ---------- Proyecto ----------

  let root = mediaRoot(/\.mjs$/.test(file) ? "sdk" : "react");
  // Lo que el motor va diciendo de los archivos. Solo lo dice una vez: cada carga del proyecto lo recibe todo, y se queda con lo que sigue valiendo.
  const notes = new Map();
  const warned = ({ about, warning }) => {
    const note = { file: about, stamp: stampOf(mediaPath(root, about)), message: warning };
    notes.set(JSON.stringify(note), note);
    pass(project?.compiler);
  };
  const pass = (compiler) => compiler?.call("noted", { notes: [...notes.values()] }).catch(() => {});
  const pixels = bitmapFolder(PIXELS); // los de los lienzos: una carpeta dentro para cada carga del proyecto
  let loads = 0;
  let frames = startFrames(exe, root, { litter: pixels.path, warned });
  let faces = ""; // el juego de fuentes que conoce ese motor
  frames.warm();
  const renew = () => {
    frames.close(); // acaba antes lo que tenía a medias
    frames = startFrames(exe, root, { litter: pixels.path, warned });
  };
  /** El motor que pinta con estas fuentes. Tampoco las olvida ni las relee: si ya tiene otras, se estrena uno. */
  const painter = (fonts) => {
    if (faces && fonts !== faces) renew();
    faces = fonts;
    return frames;
  };
  let project = null; // { rev, compiler, comps }
  let broken = null; // error de la última carga
  let loading = null;
  let rev = 0;
  let inputs = [file];
  const media = new Set();

  const watcher = watchFiles((changed) => {
    log(`changed: ${changed.map((f) => relative(process.cwd(), f)).join(", ")}`);
    load();
  });
  const watchAll = () => {
    // Si la carpeta de los medios es la del proyecto entero (con out/, node_modules...), solo se vigila lo que se usa de ella.
    const whole = !file.startsWith(root + "/") && !file.startsWith(root + "\\");
    watcher.set({ list: [...inputs, ...media], dir: whole ? root : null, any: !!broken });
  };

  async function load() {
    const mine = { compiler: null };
    loading?.compiler?.close();
    loading = mine;
    say({ t: "building" });
    const t0 = performance.now();
    const own = [];
    const roots = { sdk: mediaRoot("sdk"), react: mediaRoot("react") };
    camera?.then((c) => c.forget());
    const compiler = (mine.compiler = startCompiler({
      entry: file, mediaRoot: roots, props, measure, exe, bitmaps: { dir: join(pixels.path, String(loads++)), bytes: PIXELS }, capture, ...(patience && { patience }),
      on(e) {
        if (e.event === "inputs") {
          own.push(...e.files);
          if (loading === mine) (inputs = [...new Set([...inputs, ...e.files])]), watchAll(); // si falla, los de antes también cuentan
        } else if (e.event === "media") {
          const before = media.size;
          const kept = [fontCache(), mediaCache()].map((d) => d + sep); // lo descargado no cambia
          for (const f of e.files) if (!kept.some((d) => f.startsWith(d))) media.add(f);
          if (project?.compiler === compiler && media.size > before) watchAll();
        } else if (project?.compiler !== compiler) return;
        else if (e.event === "gone") {
          // Se ha cortado: los siguientes fotogramas necesitan otro hilo.
          project = null;
          broken = new ProjectError({ message: e.message, excerpt: [], stack: [], more: 0 });
          say({ t: "broken", error: broken.detail });
          watchAll();
        } else say({ t: e.event, ...e });
      },
    }));
    try {
      const { kind, comps } = await compiler.ready;
      if (loading !== mine) return;
      if (roots[kind] !== root) {
        root = roots[kind];
        renew();
        faces = "";
      }
      project?.compiler.close();
      media.clear();
      [project, broken, loading] = [{ rev: ++rev, compiler, comps }, null, null];
      sounds.clear();
      pass(compiler);
      inputs = own;
      log(`loaded ${comps.length} composition${comps.length === 1 ? "" : "s"} in ${Math.round(performance.now() - t0)} ms`);
      say(state());
    } catch (e) {
      if (loading !== mine) return;
      [broken, loading] = [e, null];
      compiler.close();
      const { message, file: at, line } = e.detail ?? e;
      log(`error: ${message}${at ? ` (${relative(process.cwd(), at)}:${line})` : ""}`);
      say({ t: "broken", error: detail(e) });
    }
    watchAll();
  }

  /** Desde la carpeta de trabajo, o entera si está fuera. */
  const short = (f) => (f && !relative(process.cwd(), f).startsWith("..") ? relative(process.cwd(), f) || f : f);
  const detail = (e) => {
    const d = e.detail ?? { message: e.message, excerpt: [], stack: [], more: 0 };
    return { ...d, file: short(d.file), stack: d.stack.map((s) => ({ ...s, file: short(s.file) })) };
  };
  const state = () => ({ t: "project", rev, name: basename(file), entry: short(file), root, comps: project?.comps ?? [], props: props ?? null, sound: SOUND });
  const live = () => {
    if (project) return project.compiler;
    throw broken ?? new Error("the project is still loading");
  };

  // ---------- Sonido ----------

  const sounds = new Map();
  /** Trozo `index` de la mezcla: Promise<Buffer | null> en f32 estéreo de 48 kHz. */
  async function sound(sel, index) {
    const plan = await live().call("sound", { sel, from: index * SOUND, seconds: SOUND });
    if (!plan) return null;
    const key = `${index}|${JSON.stringify(plan)}`;
    if (!sounds.has(key)) {
      const mixing = frames.bytes(`"audio":${JSON.stringify(plan)},"start":${index * SOUND * 48000},"samples":${SOUND * 48000}`);
      sounds.set(key, mixing);
      mixing.catch(() => sounds.delete(key));
      if (sounds.size > 60) sounds.delete(sounds.keys().next().value);
    }
    return (await sounds.get(key)).data;
  }

  // ---------- Renders: los hace la CLI, como desde la terminal ----------

  const renders = [];
  function render({ comp, out, own, frame, range, ...choice }) {
    const target = resolve(out || `out/${comp}.mp4`);
    const { still, options } = renderOptions(choice, target);
    if (still) options.push("--frame", String(frame ?? 0));
    else if (range) options.push("--frames", range.join("-"));
    if (own && Object.keys(own).length) options.push("--props", JSON.stringify(own));
    mkdirSync(dirname(target), { recursive: true });
    const job = { id: renders.length + 1, comp, out: short(target), file: target, state: "running", done: 0, total: 0, left: null };
    renders.push(job);
    const args = [cli, still ? "still" : "render", file, ...(project?.comps.length > 1 ? [comp] : []), target, "--json", "--progress", "--public-dir", root, ...options];
    const child = spawn(process.execPath, args, { stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, FULLGPU_BIN: exe } });
    job.child = child;
    let [json, soon] = ["", null];
    const t0 = performance.now();
    const said = [];
    child.stdout.setEncoding("utf8").on("data", (d) => (json += d));
    createInterface({ input: child.stderr }).on("line", (line) => {
      if (!line.startsWith('{"progress"')) return void (said.push(line) > 3 && said.shift());
      const { renderedFrames, totalFrames, etaSeconds } = JSON.parse(line).progress;
      Object.assign(job, { done: renderedFrames, total: totalFrames, left: etaSeconds });
      soon ??= setTimeout(() => ((soon = null), tellRender(job)), 100);
    });
    child.on("error", (e) => (json = JSON.stringify({ ok: false, error: e.message })));
    child.on("close", () => {
      clearTimeout(soon);
      let r;
      try {
        r = JSON.parse(json.trim().split("\n").at(-1));
      } catch {
        r = { ok: false, error: said.join("\n") || "the render stopped" };
      }
      job.child = null;
      if (job.state !== "stopped") job.state = r.ok ? "done" : "failed";
      Object.assign(job, r.ok ? { seconds: (performance.now() - t0) / 1000, bytes: existsSync(target) ? statSync(target).size : 0 } : { error: r.error });
      log(`render ${job.state}: ${job.out}`);
      tellRender(job);
    });
    return job;
  }
  const publicJob = ({ child, file: f, ...job }) => ({ ...job, url: job.state === "done" ? `/renders/${job.id}/${encodeURIComponent(basename(f))}` : null });
  const tellRender = (job) => say({ t: "render", job: publicJob(job) });

  // ---------- Una página abierta ----------

  function client(ws) {
    const self = { ws, stale: 0 };
    clients.add(self);
    ws.onclose = () => clients.delete(self);
    const fail = (m, e) => ws.send({ t: "failed", id: m.id, what: m.t, frame: m.frame, error: detail(e) });
    const handlers = {
      /** { id, comp, props } → { t: "selected", id, info } */
      async select(m) {
        ws.send({ t: "selected", id: m.id, rev, info: await live().call("select", { comp: m.comp, props: m.props ?? undefined }) });
      },
      /** { id, sel, frame, divide, live, scrub, pace } → binario { t: "frame", id, frame, width, height } + RGBA */
      async frame(m) {
        const compiler = live();
        const { json, ahead, fonts } = await compiler.call("frame", { sel: m.sel, frame: m.frame, live: !!m.live, pace: m.pace });
        if (m.id < self.stale || !ws.open) return;
        const options = `"divide":${Math.max(1, Math.round(m.divide) || 1)},"live":${!!m.live},"scrub":${!!m.scrub},"ahead":${JSON.stringify(ahead)}`;
        let out = null;
        painter(fonts).render(`"layout":${json},${options}`, {
          head({ width, height, bytes, ms }) {
            const head = blobHead({ t: "frame", id: m.id, frame: m.frame, width, height, ms });
            out = ws.binary(head.length + bytes);
            out.write(head);
          },
          data: (b) => out.write(b),
          end() {},
          // A medio mandar no hay forma de arreglarlo: la página vuelve a conectarse.
          // Si el proyecto se ha recargado mientras, puede haber fallado porque ya no están los píxeles de sus lienzos.
          fail: (e, halfway) => (halfway ? ws.close() : e && fail(m, compiler === project?.compiler ? e : new ProjectError({ message: "the project was reloaded", stale: true, excerpt: [], stack: [], more: 0 }))),
        });
      },
      /** { id, sel, index } → binario { t: "sound", id, index } + f32 estéreo, vacío si es silencio */
      async sound(m) {
        const pcm = await sound(m.sel, m.index);
        ws.blob(Buffer.concat([blobHead({ t: "sound", id: m.id, index: m.index }), pcm ?? Buffer.alloc(0)]));
      },
      /** Lo pedido antes de `before` ya no hace falta. */
      async cancel(m) {
        self.stale = Math.max(self.stale, m.before);
        if (clients.size === 1) frames.cancel();
      },
      /** { comp, out, own: props, frame, range: [a, b] | null, format, quality, scale, alpha } (ui/formats.js) → { t: "render", job }, y otro cada vez que cambia */
      async render(m) {
        tellRender(render(m));
      },
      async stop(m) {
        const job = renders.find((r) => r.id === m.job);
        if (!job?.child) return;
        job.state = "stopped";
        job.child.kill("SIGINT");
      },
      async reload() {
        await load();
      },
    };
    ws.onmessage = (m) => {
      const run = Object.hasOwn(handlers, m?.t) && handlers[m.t];
      if (run) run(m).catch((e) => fail(m, e));
    };
    if (project || broken) ws.send(state());
    if (broken) ws.send({ t: "broken", error: detail(broken) });
    if (loading) ws.send({ t: "building" });
    for (const r of renders) ws.send({ t: "render", job: publicJob(r) });
  }

  // ---------- HTTP ----------

  const pages = new Map(readdirSync(UI).map((f) => [f === "index.html" ? "/" : `/${f}`, join(UI, f)]));
  const secure = {
    "Content-Security-Policy": "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' blob: data:; media-src 'self'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
    "Cross-Origin-Resource-Policy": "same-origin",
    "Cross-Origin-Opener-Policy": "same-origin",
    "X-Content-Type-Options": "nosniff",
    "Referrer-Policy": "no-referrer",
    "Cache-Control": "no-store",
  };

  const server = createServer(async (req, res) => {
    const url = new URL(req.url, "http://studio");
    const page = url.pathname === "/";
    if (!allowed(req.headers, server.address().port, { page })) return res.writeHead(403, secure).end("Forbidden: the studio only answers to its own page");
    if (req.method !== "GET" && req.method !== "HEAD") return res.writeHead(405, secure).end();
    try {
      const asset = pages.get(url.pathname);
      if (asset) return res.writeHead(200, { ...secure, "Content-Type": TYPES[extname(asset)] ?? "application/octet-stream" }).end(readFileSync(asset));
      if (url.pathname === "/frame.png") {
        const frame = Number(url.searchParams.get("frame"));
        const { json, fonts } = await live().call("frame", { sel: url.searchParams.get("sel"), frame });
        const { data } = await painter(fonts).bytes(`"layout":${json},"png":true`);
        return res.writeHead(200, { ...secure, "Content-Type": "image/png", "Content-Disposition": `attachment; filename="frame-${frame}.png"` }).end(data);
      }
      const [, id] = /^\/renders\/(\d+)\//.exec(url.pathname) ?? [];
      const job = renders[id - 1];
      if (job?.state === "done" && existsSync(job.file)) return sendFile(req, res, job.file);
      res.writeHead(404, secure).end("Not found");
    } catch (e) {
      res.writeHead(500, { ...secure, "Content-Type": "text/plain; charset=utf-8" }).end(e.message);
    }
  });
  function sendFile(req, res, path) {
    const { size } = statSync(path);
    const headers = { ...secure, "Content-Security-Policy": "default-src 'none'; media-src 'self'; style-src 'unsafe-inline'", "Content-Type": TYPES[extname(path).toLowerCase()] ?? "application/octet-stream", "Accept-Ranges": "bytes" };
    const range = parseRange(req.headers.range, size);
    if (req.headers.range && !range) return res.writeHead(416, { ...secure, "Content-Range": `bytes */${size}` }).end();
    if (range) res.writeHead(206, { ...headers, "Content-Range": `bytes ${range.start}-${range.end}/${size}`, "Content-Length": range.end - range.start + 1 });
    else res.writeHead(200, { ...headers, "Content-Length": size });
    if (req.method === "HEAD") return res.end();
    createReadStream(path, range ?? {}).on("error", () => res.destroy()).pipe(res);
  }
  server.on("upgrade", (req, socket, head) => {
    if (req.url !== "/ws" || !allowed(req.headers, server.address().port)) return socket.end("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n");
    const ws = acceptSocket(req, socket, head);
    if (ws) client(ws);
  });
  await new Promise((ok, bad) => server.once("error", bad).listen(port, "127.0.0.1", ok));
  load();

  let closing = null;
  return {
    port: server.address().port,
    url: `http://127.0.0.1:${server.address().port}/`,
    /** Cierra todo: no queda ningún motor abierto. */
    close: () =>
      (closing ??= (async () => {
        watcher.close();
        for (const c of clients) c.ws.close();
        server.close();
        server.closeAllConnections();
        const jobs = renders.filter((r) => r.child);
        for (const r of jobs) r.child.kill("SIGINT");
        const quick = (p) => Promise.race([p, new Promise((r) => setTimeout(r, 2000))]);
        await Promise.all([loading?.compiler?.close(), project?.compiler.close(), frames.close(), camera?.then((c) => c.close()), ...[...rulers.values()].map((r) => r.measurer && quick(r.measurer.close())), ...jobs.map((r) => quick(new Promise((ok) => r.child?.once("close", ok) ?? ok())))]);
        pixels.remove();
      })()),
  };
}
