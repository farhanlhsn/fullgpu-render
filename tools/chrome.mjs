// Un Chrome sin ventana para las pruebas del reproductor web: lo lanza con un perfil desechable y lo maneja por el protocolo
// DevTools (con el WebSocket de Node, sin dependencias). FULLGPU_CHROME es la ruta de un Chrome o Chromium completo: el
// chrome-headless-shell de Remotion no tiene WebGPU. Por defecto WebGPU va por CPU (SwiftShader), que es lento pero no gasta la
// GPU y da los mismos píxeles en cualquier máquina; FULLGPU_CHROME_ARGS cambia sus opciones.
import { spawn } from "node:child_process";
import { createReadStream, mkdtempSync, rmSync, statSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { extname, join, resolve, sep } from "node:path";
import { parseRange } from "../sdk/range.mjs";
import { launchFirefox } from "./firefox.mjs";

// Con FULLGPU_FIREFOX en vez de FULLGPU_CHROME, las mismas pruebas van en un Firefox (ver tools/firefox.mjs).
export const CHROME = process.env.FULLGPU_CHROME ?? process.env.FULLGPU_FIREFOX;
export const FIREFOX = !process.env.FULLGPU_CHROME && !!process.env.FULLGPU_FIREFOX;
const SOFTWARE = "--enable-unsafe-webgpu --use-webgpu-adapter=swiftshader --enable-features=Vulkan --use-vulkan=swiftshader --use-angle=swiftshader --enable-unsafe-swiftshader --ignore-gpu-blocklist";
const TYPES = { ".html": "text/html; charset=utf-8", ".js": "text/javascript", ".mjs": "text/javascript", ".mp4": "video/mp4", ".png": "image/png", ".svg": "image/svg+xml", ".wav": "audio/wav", ".mp3": "audio/mpeg", ".webm": "video/webm", ".wasm": "application/wasm" };

/** Sirve carpetas: { "/ruta/": carpeta }. Admite Range, que los vídeos necesitan. */
export async function serveFolders(folders) {
  const server = createServer((req, res) => {
    const path = decodeURIComponent(req.url.split("?")[0]);
    const [prefix, folder] = Object.entries(folders).sort((a, b) => b[0].length - a[0].length).find(([p]) => path.startsWith(p)) ?? [];
    const root = folder && resolve(folder);
    const file = root && resolve(root, path.slice(prefix.length) || "index.html");
    let size;
    try {
      if (!file.startsWith(root + sep)) throw new Error("outside");
      size = statSync(file).size;
    } catch {
      return res.writeHead(404).end();
    }
    const headers = { "Content-Type": TYPES[extname(file)] ?? "application/octet-stream", "Accept-Ranges": "bytes", "Access-Control-Allow-Origin": "*" };
    const range = parseRange(req.headers.range, size);
    if (range) res.writeHead(206, { ...headers, "Content-Range": `bytes ${range.start}-${range.end}/${size}`, "Content-Length": range.end - range.start + 1 });
    else res.writeHead(200, { ...headers, "Content-Length": size });
    createReadStream(file, range ?? {}).pipe(res);
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  return { url: `http://127.0.0.1:${server.address().port}`, close: () => (server.closeAllConnections(), new Promise((r) => server.close(r))) };
}

export async function launchChrome({ onEvent, exe = CHROME, args = (process.env.FULLGPU_CHROME_ARGS ?? SOFTWARE).split(" ").filter(Boolean) } = {}) {
  if (FIREFOX) return launchFirefox({ exe, prefs: args.includes("--disable-features=WebGPU") ? { "dom.webgpu.enabled": false } : {} });
  const profile = mkdtempSync(join(tmpdir(), "fullgpu-chrome-"));
  const child = spawn(exe, ["--headless=new", `--user-data-dir=${profile}`, "--remote-debugging-port=0", "--no-first-run", "--no-default-browser-check", "--disable-background-networking", "--font-render-hinting=none", "--autoplay-policy=no-user-gesture-required", ...args, "about:blank"], { stdio: ["ignore", "ignore", "pipe"] });
  let log = "";
  const address = await new Promise((ok, fail) => {
    child.stderr.setEncoding("utf8").on("data", (d) => {
      log += d;
      const m = /DevTools listening on (ws:\S+)/.exec(log);
      if (m) ok(m[1]);
    });
    child.on("error", fail);
    child.on("exit", (code) => fail(new Error(`${exe} exited with code ${code}\n${log.slice(-2000)}`)));
  });
  const socket = new WebSocket(address);
  await new Promise((r) => (socket.onopen = r));
  let last = 0;
  const waiting = new Map();
  const listeners = [];
  socket.onmessage = ({ data }) => {
    const m = JSON.parse(data);
    if (!m.id) onEvent?.(m);
    if (!m.id) return listeners.forEach((l) => l(m));
    const w = waiting.get(m.id);
    waiting.delete(m.id);
    if (m.error) w.fail(new Error(m.error.message));
    else w.ok(m.result);
  };
  const send = (method, params = {}, sessionId) =>
    new Promise((ok, fail) => {
      waiting.set(++last, { ok, fail });
      socket.send(JSON.stringify({ id: last, method, params, sessionId }));
    });

  /** Abre una página: { evaluate(código), screenshot(), send, logs }. */
  async function open(url, { width = 1280, height = 800, deviceScaleFactor = 1 } = {}) {
    // Cada página en su propio contexto, como una ventana de incógnito: sin nada de otras ni extensiones del navegador.
    const { browserContextId } = await send("Target.createBrowserContext");
    const { targetId } = await send("Target.createTarget", { url: "about:blank", browserContextId });
    const { sessionId } = await send("Target.attachToTarget", { targetId, flatten: true });
    const own = (method, params) => send(method, params, sessionId);
    const logs = [];
    let loaded;
    const ready = new Promise((r) => (loaded = r));
    listeners.push((m) => {
      if (m.sessionId !== sessionId) return;
      if (m.method === "Page.loadEventFired") loaded();
      if (m.method === "Runtime.consoleAPICalled") logs.push(`${m.params.type}: ${m.params.args.map((a) => a.value ?? a.description ?? "").join(" ")}`);
      if (m.method === "Runtime.exceptionThrown") logs.push(`exception: ${m.params.exceptionDetails.exception?.description ?? m.params.exceptionDetails.text}`);
      if (m.method === "Log.entryAdded") logs.push(`log: ${m.params.entry.text} ${m.params.entry.url ?? ""}`);
    });
    for (const domain of ["Runtime", "Page", "Log"]) await own(`${domain}.enable`);
    await own("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor, mobile: false });
    await own("Page.navigate", { url });
    await ready;
    return {
      logs,
      send: own,
      async evaluate(expression) {
        const r = await own("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true, userGesture: true });
        if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description ?? r.exceptionDetails.text);
        return r.result.value;
      },
      async key(key, code = key, modifiers = 0) {
        const text = key.length === 1 ? key : undefined;
        await own("Input.dispatchKeyEvent", { type: "keyDown", key, code, text, modifiers });
        await own("Input.dispatchKeyEvent", { type: "keyUp", key, code, modifiers });
      },
      screenshot: async () => Buffer.from((await own("Page.captureScreenshot", { format: "png" })).data, "base64"),
    };
  }

  async function close() {
    const gone = new Promise((r) => child.on("exit", r));
    child.kill();
    await gone;
    rmSync(profile, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
  // Algún Chromium trae un bloqueador de anuncios de serie que, mientras arranca, retiene las peticiones y luego recarga la página:
  // se espera a que las deje pasar.
  const { targetInfos } = await send("Target.getTargets", { filter: [{}] });
  if (targetInfos.some((t) => t.url.startsWith("chrome-extension:"))) {
    const server = createServer((_, res) => res.end("ok"));
    await new Promise((r) => server.listen(0, "127.0.0.1", r));
    const page = await open(`http://127.0.0.1:${server.address().port}/`);
    for (let calm = 0, i = 0; calm < 3 && i < 60; i++) {
      const ms = await page.evaluate(`(async () => { const t = performance.now(); await fetch("/probe.png?" + t); return performance.getEntriesByType("navigation")[0].type === "reload" ? 0 : performance.now() - t; })()`).catch(() => 1000);
      calm = ms < 100 ? calm + 1 : 0;
      await new Promise((r) => setTimeout(r, 300));
    }
    server.closeAllConnections();
    server.close();
  }

  return { open, close, log: () => log };
}
