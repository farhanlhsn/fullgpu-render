// Fotos de páginas web para <iframe>: aquí no hay quien pinte una, así que se le pide a un navegador ya instalado (chrome.mjs), que no
// se busca ni se lanza hasta que un fotograma necesita la primera. La página va en un <iframe> de verdad, dentro de una vacía y
// transparente del mismo tamaño: así su fondo, su `sandbox` y sus rutas valen lo mismo que en el vídeo. Los archivos de la carpeta de
// medios se le dan a mano por una dirección que no existe (HOME), sin abrir ningún servidor.
import { existsSync } from "node:fs";
import { basename, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { inflate } from "node:zlib";
import { findChrome, isRoot, launchChrome, NO_CHROME } from "./chrome.mjs";
import { checkFile } from "./media-cache.mjs";
import { fetchFile } from "./platform.mjs";

const HOME = "http://fullgpu.localhost/";
const HOST = `${HOME}?host`;
const GIVEN = ".fullgpu/"; // lo que no está en la carpeta de medios: blobs y archivos importados
const HOST_PAGE = "<!doctype html><title>fullgpu-render</title><style>html,body{margin:0;overflow:hidden}iframe{position:absolute;top:0;left:0;border:0;transform-origin:0 0}</style>";

const TABS = 4; // páginas a la vez: con más, el navegador ya no va más rápido
const PATIENCE = 3000; // ms a que se quede quieta después de cargar
const QUIET = 500; // ms sin cambiar, para la primera foto de una página con scripts
const LOAD = 30_000; // el de delayRender() en Remotion
const LARGEST = 4096 * 4096; // píxeles de una foto, y sus lados
const SIDE = 16_384;
const BODY = 64e6; // bytes de una respuesta, con `request`

const FLAGS = [
  "--hide-scrollbars", "--disable-gpu", "--font-render-hinting=none", "--force-color-profile=srgb", "--disable-checker-imaging",
  // Como en Remotion, una página de internet puede llevar otra de esta máquina, y al revés.
  "--disable-features=LocalNetworkAccessChecks,BlockInsecurePrivateNetworkRequests,PaintHolding,PaintHoldingForIframes,Translate",
];
const WEBGL = ["--enable-unsafe-swiftshader"]; // por CPU
/** Con `request`: lo que no pasa por Fetch (WebSocket, WebRTC, preconexiones) no llega a ningún sitio. */
const CLOSED = ["--proxy-server=http://fullgpu.invalid:1", "--proxy-bypass-list=<-loopback>", "--host-resolver-rules=MAP * ~NOTFOUND", "--force-webrtc-ip-handling-policy=disable_non_proxied_udp", "--webrtc-ip-handling-policy=disable_non_proxied_udp", "--disable-quic"];

const REPLACED = "it replaces the page that shows it";
const STUCK = "it does not answer, as if one of its scripts never ended";
const MARGIN = 10_000; // ms de más, para el navegador, antes de dar una página por colgada

const pause = (ms) => new Promise((r) => setTimeout(r, ms));
const unzip = promisify(inflate);

/** Un PNG de 8 bits por canal, RGB o RGBA, en `width` x `height` píxeles RGBA: lo que sobra se corta y lo que falta es transparente. */
export async function decodePng(file, width, height) {
  const [w, h, channels] = [file.readUInt32BE(16), file.readUInt32BE(20), file[25] === 6 ? 4 : 3];
  if (file[24] !== 8 || ![2, 6].includes(file[25]) || file[28]) throw new Error("this kind of PNG is not expected here");
  const parts = [];
  for (let at = 8; at < file.length; at += file.readUInt32BE(at) + 12) if (file.toString("latin1", at + 4, at + 8) === "IDAT") parts.push(file.subarray(at + 8, at + 8 + file.readUInt32BE(at)));
  const raw = await unzip(parts.length > 1 ? Buffer.concat(parts) : parts[0]);
  const [rows, across] = [Math.min(h, height), Math.min(w, width)];
  // Cada fila solo depende de lo que tiene encima y a la izquierda: se deshacen ya cortadas.
  const line = across * channels;
  const out = channels === 4 && w >= width ? Buffer.alloc(width * height * 4) : Buffer.alloc(line * rows);
  const words = line % 4 || out.byteOffset % 4 ? null : new Uint32Array(out.buffer, out.byteOffset, out.length >> 2);
  for (let y = 0; y < rows; y++) {
    const from = y * (w * channels + 1);
    const at = y * line;
    raw.copy(out, at, from + 1, from + 1 + line);
    const filter = raw[from];
    const up = (i) => (y ? out[i - line] : 0);
    if (filter === 1) for (let i = at + channels; i < at + line; i++) out[i] += out[i - channels];
    else if (filter === 2 && y && words) {
      // El que usa siempre el navegador: cuatro sumas de un byte en cada una de 32 bits.
      for (let i = at >> 2, end = (at + line) >> 2, above = line >> 2; i < end; i++) {
        const p = words[i];
        const q = words[i - above];
        words[i] = ((p & 0x7f7f7f7f) + (q & 0x7f7f7f7f)) ^ ((p ^ q) & 0x80808080);
      }
    } else if (filter === 2) for (let i = at; i < at + line; i++) out[i] += up(i);
    else if (filter === 3) for (let i = at; i < at + line; i++) out[i] += ((i < at + channels ? 0 : out[i - channels]) + up(i)) >> 1;
    else if (filter === 4) {
      for (let i = at; i < at + line; i++) {
        const [a, b, c] = i < at + channels ? [0, up(i), 0] : [out[i - channels], up(i), up(i - channels)];
        const [pa, pb, pc] = [Math.abs(b - c), Math.abs(a - c), Math.abs(a + b - 2 * c)];
        out[i] += pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
      }
    }
  }
  if (out.length === width * height * 4 && channels === 4) return { data: out, width, height };
  const data = Buffer.alloc(width * height * 4);
  for (let y = 0; y < rows; y++) {
    if (channels === 4) out.copy(data, y * width * 4, y * line, (y + 1) * line);
    else for (let x = 0; x < across; x++) data.set([out[y * line + x * 3], out[y * line + x * 3 + 1], out[y * line + x * 3 + 2], 255], (y * width + x) * 4);
  }
  return { data, width, height };
}

// ---------- Lo que se ejecuta dentro del navegador ----------

/** En la página de fuera: pone el <iframe> y espera a que cargue. */
function put({ attributes, colorScheme }) {
  const frame = document.createElement("iframe");
  for (const [k, v] of Object.entries(attributes)) frame.setAttribute(k, v);
  if (colorScheme) frame.style.colorScheme = colorScheme;
  const loaded = new Promise((ok) => (frame.onload = () => ok(true)));
  document.body.replaceChildren(frame);
  return loaded;
}

function shape({ width, height, zoom }) {
  const { style } = document.querySelector("iframe");
  Object.assign(style, { width: `${width}px`, height: `${height}px`, transform: zoom === 1 ? "none" : `scale(${zoom})` });
}

/**
 * En cada página: la deja quieta. Las animaciones que acaban se dan por acabadas, y las que no, se quitan. `scripts`: si puede
 * cambiar por su cuenta; `moving`: si algo no iba a parar.
 */
async function calm() {
  const within = (ms, job) => Promise.race([job, new Promise((r) => setTimeout(r, ms))]);
  const painted = () => within(1000, new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
  await painted(); // hasta que no la coloca no sabe qué fuentes necesita
  if (document.fonts.status === "loading") await within(3000, document.fonts.ready);
  let moving = false;
  for (let turn = 0; turn < 4; turn++) {
    const live = document.getAnimations().filter((a) => a.playState === "running" && a.timeline === document.timeline);
    if (!live.length) break;
    for (const a of live) {
      const endless = a.effect?.getComputedTiming().endTime === Infinity;
      moving ||= endless;
      try {
        if (endless) a.cancel();
        else a.finish();
      } catch {
        a.cancel();
      }
    }
    await null;
  }
  for (const svg of document.querySelectorAll("svg")) {
    if (svg.ownerSVGElement || svg.animationsPaused() || !svg.querySelector("animate, animateTransform, animateMotion, set")) continue;
    svg.setCurrentTime(0);
    svg.pauseAnimations();
    moving = true;
  }
  for (const v of document.querySelectorAll("video")) {
    if (v.paused) continue;
    v.pause();
    moving = true;
  }
  return { scripts: document.scripts.length > 0, moving };
}

const call = (fn, ...args) => `(${fn})(${args.map((a) => JSON.stringify(a)).join()})`;

// ---------- La cámara ----------

/** Cómo llamar a la página en un aviso: sin lo que cambia de un fotograma a otro. */
const nameOf = ({ src, srcDoc }) => (srcDoc != null ? "the page in srcDoc" : /^data:/i.test(src) ? "the page in a data: URL" : /^blob:/i.test(src) ? "the page in a blob: URL" : String(src).replace(/[?#].*$/, "").slice(0, 200));

/**
 * { capture(spec), forget(), close() }. `spec`: { src o srcDoc, width, height (px de CSS), scale (la de la salida), zoom (lo que la amplía un transform),
 * attributes (los del elemento), colorScheme, timeout, retries }; da { data (RGBA), width, height, notes }, sin `data` si no hay nada que
 * pintar. `notes` son avisos. La misma página no se carga dos veces mientras siga abierta.
 *
 * `dry`: no hace fotos, solo dice si falta el navegador (`fullgpu check`). `request(url, init)`: quien hace las peticiones de las páginas, en
 * lugar del navegador; las que no permite fallan (`fullgpu serve`). `idle`: ms sin fotos hasta que se cierra el navegador; `keep`: bytes
 * de fotos que se guardan.
 */
export function pageCamera({ mediaRoot = ".", find = findChrome, launch = launchChrome, dry = false, request = null, patience = PATIENCE, keep = 256 << 20, idle = 10_000 }) {
  const root = resolve(mediaRoot);
  const shots = new Map(); // clave -> { shot, bytes }, de la usada hace más tiempo a la última
  let total = 0;
  const given = new Map(); // dirección bajo GIVEN -> lo que hay
  const names = new Map(); // y al revés: src -> dirección
  const restless = new Set(); // las que no se quedan quietas
  const quietly = new Map(); // página con scripts -> ms sin cambiar hasta darla por acabada
  let exe; // undefined: aún no se ha buscado
  let missing = null;
  let browser = null; // promesa de { chrome, tabs, ... }
  let shut = false;
  let closing = null;
  let working = 0;
  let resting = null;

  // ---------- Archivos ----------

  const give = (what, name) => {
    const url = `${GIVEN}${given.size}/${encodeURIComponent(name)}`;
    given.set(url, what);
    return HOME + url;
  };
  const known = (src, make) => {
    if (!names.has(src)) names.set(src, make());
    return names.get(src);
  };
  const imported = (url) => known(url, () => give(fileURLToPath(url), basename(fileURLToPath(url))));

  /** Dirección que se le da al navegador para un `src`. */
  async function addressOf(src) {
    const s = String(src).trim();
    if (/^(https?|data|about):|^\/\//i.test(s)) return s;
    if (/^blob:/i.test(s)) {
      return known(s, async () => {
        const res = await fetch(s);
        return give({ type: res.headers.get("content-type") || "text/html", body: Buffer.from(await res.arrayBuffer()) }, "page");
      });
    }
    if (/^file:/i.test(s)) return imported(s);
    const scheme = /^([a-z][\w+.-]*:)/i.exec(s)?.[1];
    if (scheme) throw new Error(`${scheme} addresses are not loaded`);
    const path = (s.startsWith(root + sep) ? s.slice(root.length) : s).replace(/^\/+/, "");
    // Un nombre con espacios, # o ? que es el de un archivo; si no, lo de detrás es la consulta.
    return HOME + (existsSync(resolve(root, path)) ? path.split("/").map(encodeURIComponent).join("/") : path);
  }

  /** Ruta de una dirección de HOME en la carpeta de medios. */
  const pathOf = (url) => {
    const path = url.slice(HOME.length).replace(/[?#].*$/, "");
    try {
      return decodeURIComponent(path);
    } catch {
      return path; // un % que no es de una URL
    }
  };
  const notFound = (url) => `${pathOf(url)} is not found in the media folder${request ? "" : ` (${mediaRoot})`}`;

  /** Lo que contesta HOME a una petición; `null` si no lo hay. */
  async function local(url, headers) {
    if (url === HOST) return new Response(HOST_PAGE, { headers: { "content-type": "text/html" } });
    if (url === `${HOME}favicon.ico`) return new Response(null, { status: 204 });
    const own = given.get(url.slice(HOME.length));
    if (own?.body) return new Response(own.body, { headers: { "content-type": own.type } });
    const name = pathOf(url);
    const file = own ?? resolve(root, name);
    if (!own && !file.startsWith(root + sep)) return null;
    if (!own && request && /(^|[\\/])\./.test(name)) return null; // un .env: la página la puede haber elegido otro
    const res = await fetchFile(checkFile(file), name, { headers: headers.Range ? { range: headers.Range } : {} });
    return res.status === 404 ? null : res;
  }

  // ---------- Navegador ----------

  /** `scale`: sin decírselo al arrancar, las líneas de texto no se redondean a esos píxeles. */
  function start(scale) {
    const opening = (async () => {
      const chrome = await launch(exe, { flags: [...FLAGS, `--force-device-scale-factor=${scale}`, ...(request ? CLOSED : WEBGL)] });
      const own = { chrome, tabs: [], waiting: [], landed: new Map(), handle: opening };
      chrome.closed.then(() => {
        if (browser === own.handle) browser = null;
        for (const t of own.tabs) t.fail(new Error("the browser closed unexpectedly"));
      });
      if (shut) await chrome.close();
      chrome.listen((m) => m.method === "Fetch.requestPaused" && void answer(own, m).catch(() => {})); // la página ya no está
      await Promise.all([chrome.send("Fetch.enable", { patterns: [{ urlPattern: request ? "*" : `${HOME}*` }] }), window(own)]);
      return own;
    })();
    opening.catch(() => browser === opening && (browser = null));
    return opening;
  }

  /** Como una ventana de incógnito: sin extensiones y con su propia caché. */
  async function window(own) {
    const { browserContextId } = await own.chrome.send("Target.createBrowserContext");
    own.context = browserContextId;
    await own.chrome.send("Browser.setDownloadBehavior", { behavior: "deny", browserContextId });
  }

  /** Contesta a una petición del navegador que se ha quedado esperando. */
  async function answer({ chrome, tabs, landed }, { params: { requestId, request: asked, frameId, resourceType }, sessionId }) {
    const { url } = asked;
    const send = (method, params) => chrome.send(method, { requestId, ...params }, sessionId);
    const tab = tabs.find((t) => t.frames.has(frameId));
    const fail = (note) => {
      if (tab) (frameId === tab.frame && resourceType === "Document" ? (tab.refusal = note) : tab.notes.add(note));
      return send("Fetch.failRequest", { errorReason: "BlockedByClient" });
    };
    if (!/^https?:/i.test(url)) return send("Fetch.continueRequest");
    let res = null;
    try {
      if (url.startsWith(HOME)) {
        res = await local(url, asked.headers);
        if (!res) return await fail(notFound(url));
      } else {
        res = landed.get(url);
        landed.delete(url);
        if (!res) {
          const body = asked.postDataEntries?.length ? Buffer.concat(asked.postDataEntries.map((e) => Buffer.from(e.bytes, "base64"))) : undefined;
          res = await request(url, { method: asked.method, headers: asked.headers, body, signal: AbortSignal.timeout(LOAD) });
          // La página tiene que saber dónde ha acabado: sus rutas relativas salen de ahí.
          if (res.redirected && res.url && res.url !== url) {
            landed.set(res.url, res);
            return await send("Fetch.fulfillRequest", { responseCode: 302, responseHeaders: [{ name: "Location", value: res.url }] });
          }
        }
      }
      const body = [];
      let size = 0;
      for await (const part of res.body ?? []) {
        if ((size += part.length) > BODY) throw new Error(`${url} is larger than ${BODY / 1e6} MB`);
        body.push(part);
      }
      const headers = [...res.headers].filter(([k]) => !/^(content-encoding|content-length|transfer-encoding|connection)$/i.test(k)).map(([name, value]) => ({ name, value }));
      await send("Fetch.fulfillRequest", { responseCode: res.status, responseHeaders: headers, body: Buffer.concat(body).toString("base64") });
    } catch (e) {
      await fail(e.cause?.message ? `${e.message}: ${e.cause.message}` : e.message);
    }
  }

  /** Una página de fuera, que lleva una de dentro cada vez. */
  function openTab(own) {
    const { chrome } = own;
    const tab = { chrome, content: null, asked: 0, busy: 0, used: 0, frames: new Set(), sessions: new Set(), requests: new Set(), notes: new Set(), frame: null, last: Promise.resolve() };
    const broken = new Promise((_, fail) => (tab.fail = fail));
    broken.catch(() => {});
    tab.guard = (job) => Promise.race([job, broken]);
    own.tabs.push(tab);
    const heard = ({ method, params: p, sessionId }) => {
      if (!tab.sessions.has(sessionId)) return;
      if (method === "Target.attachedToTarget") join(p.sessionId, p.targetInfo.type);
      else if (method === "Target.detachedFromTarget") tab.sessions.delete(p.sessionId);
      else if (method === "Page.frameAttached") {
        tab.frames.add(p.frameId);
        if (p.parentFrameId === tab.id) tab.frame = p.frameId;
      } else if (method === "Page.frameNavigated") {
        // La de fuera es otra: la que se pone en su lugar, o el navegador, que la recarga al cambiar algo suyo.
        if (p.frame.id === tab.id && tab.shown) tab.fail(new Error(REPLACED));
      } else if (method === "Page.javascriptDialogOpening") chrome.send("Page.handleJavaScriptDialog", { accept: false }, sessionId).catch(() => {});
      else if (method === "Inspector.targetCrashed") tab.fail(new Error("the page crashed"));
      else if (method === "Network.requestWillBeSent") {
        if (!/^(EventSource|WebSocket|Media|Ping|Prefetch)$/.test(p.type)) tab.requests.add(p.requestId);
        if (p.type === "Document" && p.frameId === tab.frame) Object.assign(tab, { main: p.requestId, failure: null, status: null });
      } else if (method === "Network.responseReceived") {
        if (p.requestId === tab.main) tab.status = p.response.status;
      } else if (method === "Network.loadingFinished") tab.requests.delete(p.requestId);
      else if (method === "Network.loadingFailed") {
        tab.requests.delete(p.requestId);
        if (p.requestId === tab.main) {
          tab.failure = p.errorText;
          tab.failed?.();
        }
      }
    };
    /** Una sesión más de esta página: la suya, la de un <iframe> de otro sitio o la de un worker. */
    const join = (session, type) => {
      if (type === "page" || type === "iframe") tab.sessions.add(session);
      const send = (method, params) => chrome.send(method, params, session);
      const jobs = [
        ...(type === "page" || type === "iframe" ? [send("Page.enable"), send("Network.enable"), send("Target.setAutoAttach", { autoAttach: true, waitForDebuggerOnStart: true, flatten: true })] : []),
        send("Runtime.runIfWaitingForDebugger"),
      ];
      return Promise.all(jobs.map((j) => (type === "page" ? j : j.catch(() => {}))));
    };
    tab.ready = (async () => {
      const { targetId } = await chrome.send("Target.createTarget", { url: "about:blank", browserContextId: own.context, newWindow: true });
      const { sessionId } = await chrome.send("Target.attachToTarget", { targetId, flatten: true });
      Object.assign(tab, { id: targetId, session: sessionId, send: (method, params) => tab.guard(chrome.send(method, params, sessionId)) });
      tab.stop = chrome.listen(heard);
      await join(sessionId, "page");
      await tab.send("Emulation.setDefaultBackgroundColorOverride", { color: { r: 0, g: 0, b: 0, a: 0 } });
      await tab.send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-color-scheme", value: "light" }] });
      for (let tries = 1; ; tries++) {
        const loaded = new Promise((r) => {
          const off = chrome.listen((m) => m.sessionId === sessionId && m.method === "Page.loadEventFired" && (off(), r()));
        });
        await tab.send("Page.navigate", { url: HOST });
        await tab.guard(loaded);
        // Si el navegador recarga entre medias la que había, la que ha cargado es esa.
        if ((await evaluate(tab, "location.href")) === HOST) break;
        if (tries > 2) throw new Error("the browser does not open the page that shows it");
      }
      tab.shown = true;
    })();
    tab.ready.catch(() => {});
    return tab;
  }

  function drop(own, tab) {
    const at = own.tabs.indexOf(tab);
    if (at < 0) return;
    own.tabs.splice(at, 1);
    tab.stop?.();
    if (!tab.id) return;
    // Primero sus scripts: con uno que no acaba, no se cierra.
    for (const session of tab.sessions) own.chrome.send("Runtime.terminateExecution", {}, session).catch(() => {});
    own.chrome.send("Target.closeTarget", { targetId: tab.id }).catch(() => {});
  }

  /**
   * La página que ya tiene ese contenido; una libre con otro que solo se ha pedido una vez (los que cambian con el fotograma no vuelven); una
   * nueva, o la que se usó hace más tiempo. Si todas trabajan, espera.
   */
  async function take(own, content) {
    for (;;) {
      const free = own.tabs.filter((t) => !t.busy).sort((a, b) => a.used - b.used);
      const tab = own.tabs.find((t) => t.content === content) ?? free.find((t) => t.asked === 1) ?? (own.tabs.length < TABS ? openTab(own) : free[0]);
      if (tab) {
        if (tab.content !== content) Object.assign(tab, { content, loaded: null, asked: 0 });
        tab.busy++;
        tab.asked++;
        return tab;
      }
      await new Promise((r) => own.waiting.push(r));
    }
  }

  const evaluate = async (tab, expression, awaitPromise = false) => {
    const { exceptionDetails: e, result } = await tab.send("Runtime.evaluate", { expression, awaitPromise, returnByValue: true });
    if (e) throw new Error(e.exception?.description ?? e.text);
    return result.value;
  };

  // ---------- Una foto ----------

  /** Carga el contenido: { nothing } si no hay nada que pintar, { late } si no ha acabado a tiempo. Deja sus avisos en tab.notes. */
  async function load(tab, spec, attributes) {
    const { timeout = LOAD, retries = 0, colorScheme } = spec;
    const name = nameOf(spec);
    for (let tries = 1; ; tries++) {
      Object.assign(tab, { frame: null, main: null, failure: null, refusal: null, status: null });
      tab.notes.clear();
      tab.requests.clear();
      let timer;
      const late = new Promise((r) => (timer = setTimeout(r, timeout, false)));
      // Una respuesta que se descarga, o que no trae nada, no llega a cargar.
      const failed = new Promise((r) => (tab.failed = () => setTimeout(r, 500, true)));
      const done = await Promise.race([evaluate(tab, call(put, { attributes, colorScheme }), true), late, failed]).finally(() => clearTimeout(timer));
      if (tab.refusal) return tab.notes.add(tab.refusal), { nothing: true };
      if (tab.failure) {
        const why = tab.failure.replace(/^net::/, "");
        tab.notes.add(/^ERR_BLOCKED_BY_(RESPONSE|CSP)/.test(why) ? `${name} does not let other pages show it in a frame, so it is not drawn` : `${name} could not be loaded (${why})`);
        return { nothing: true };
      }
      if (tab.status >= 400) tab.notes.add(`${name} answered HTTP ${tab.status}`);
      if (done) return {};
      if (tries > retries) {
        tab.notes.add(`${name} did not finish loading in ${timeout / 1000} s${tries > 1 ? ` (tried ${tries} times)` : ""}: it is drawn as it was then`);
        return { late: true };
      }
    }
  }

  /** Lo que dicen de sí mismas la página y las que lleva dentro, después de dejarlas quietas. */
  async function calmed(tab) {
    const all = [];
    for (const session of tab.sessions) {
      const send = (method, params) => tab.guard(tab.chrome.send(method, params, session));
      const list = ({ frame, childFrames = [] }) => [frame.id, ...childFrames.flatMap(list)];
      const { frameTree } = await send("Page.getFrameTree");
      for (const frameId of list(frameTree)) {
        if (frameId === tab.id) continue;
        const { executionContextId: contextId } = await send("Page.createIsolatedWorld", { frameId, worldName: "fullgpu" });
        const { result } = await send("Runtime.evaluate", { expression: call(calm), contextId, awaitPromise: true, returnByValue: true });
        if (result.value) all.push(result.value);
      }
    }
    return { scripts: all.some((r) => r.scripts), moving: all.some((r) => r.moving) };
  }

  /**
   * Foto en base64 cuando se queda quieta: si no tiene scripts ni pide nada, ya lo está; si los tiene, cuando salen dos iguales. La primera de
   * cada página espera un poco más, por si pinta algo con retraso, y si lo hace esperan también las siguientes.
   */
  async function still(tab, spec) {
    const family = spec.srcDoc != null ? "srcDoc" : nameOf(spec);
    const end = performance.now() + (tab.loaded.late ? 0 : restless.has(family) ? patience / 10 : patience);
    const quiet = quietly.get(family) ?? QUIET;
    let before = null;
    let since = 0; // desde cuándo es la misma
    let moving = false;
    let settled = false; // si ya han salido dos iguales
    let delayed = false; // y luego ha cambiado
    for (;;) {
      const now = performance.now();
      const late = now > end;
      // Se ha ido a otra dirección entre medias: se vuelve a mirar.
      const found = await calmed(tab).catch((e) => {
        if (late || !/context|frame|session/i.test(e.message)) throw e;
        return { scripts: true };
      });
      moving ||= found.moving;
      const { data } = await tab.send("Page.captureScreenshot", { format: "png", optimizeForSpeed: true });
      const same = data === before;
      if (!same) {
        delayed ||= settled;
        since = now;
      }
      settled ||= same;
      if (late && !same) moving = true;
      if (late || (!tab.requests.size && (!found.scripts || (same && now - since >= quiet)))) {
        if (late) restless.add(family);
        else if (found.scripts && quiet) quietly.set(family, delayed || quietly.get(family) ? QUIET : 0);
        if (moving && !tab.loaded.late) tab.notes.add(`${nameOf(spec)} moves by itself, and here it is drawn still: make it depend on the frame instead, for example srcDoc={html(frame)} or src={\`page.html?frame=\${frame}\`}`);
        return data;
      }
      before = data;
      await pause(quiet && settled ? 100 : 30);
    }
  }

  async function shoot(own, spec) {
    const { src, srcDoc, width, height, scale = 1, zoom: asked = 1, attributes: given = {}, colorScheme } = spec;
    const address = srcDoc != null ? { srcdoc: String(srcDoc).replace(/file:\/\/\/[^\s"'<>)\\]+/g, (url) => imported(url)) } : { src: await addressOf(src) };
    const attributes = { referrerpolicy: "strict-origin-when-cross-origin", ...given, ...address };
    const most = Math.min(SIDE / Math.max(width, height), Math.sqrt(LARGEST / (width * height))) / scale;
    const zoom = Math.min(asked, most);
    const tab = await take(own, JSON.stringify([attributes, colorScheme]));
    let timer;
    const turn = tab.last.then(async () => {
      timer = setTimeout(() => tab.fail(new Error(STUCK)), (spec.timeout ?? LOAD) * ((spec.retries ?? 0) + 1) + patience + MARGIN);
      await tab.guard(tab.ready);
      const [w, h] = [width * zoom, height * zoom].map((v) => Math.ceil(v) + 1);
      const metrics = `${w}x${h}@${scale}`;
      if (tab.metrics !== metrics) await tab.send("Emulation.setDeviceMetricsOverride", { width: w, height: h, deviceScaleFactor: scale, mobile: false });
      tab.metrics = metrics;
      const size = call(shape, { width, height, zoom });
      if (!tab.loaded) {
        const loading = load(tab, spec, attributes);
        await evaluate(tab, size);
        tab.loaded = { ...(await loading) };
      } else await evaluate(tab, size);
      if (tab.loaded.nothing) return { notes: [...tab.notes] };
      const data = await still(tab, spec);
      const px = [width, height].map((v) => Math.max(1, Math.round(v * scale * zoom)));
      return { file: Buffer.from(data, "base64"), px, notes: [...tab.notes] };
    });
    tab.last = turn.catch(() => {});
    try {
      const { file, px, notes } = await turn;
      return { ...(file && (await decodePng(file, ...px))), notes };
    } catch (e) {
      drop(own, tab);
      throw e;
    } finally {
      clearTimeout(timer);
      tab.busy--;
      tab.used = performance.now();
      own.waiting.shift()?.();
    }
  }

  async function picture(spec) {
    if (exe === undefined) {
      try {
        exe = find() ?? null;
        if (!exe) missing = NO_CHROME;
      } catch (e) {
        exe = null;
        missing = e.message;
      }
    }
    if (!exe) return { notes: [`it needs a browser to draw the page, and ${missing}`] };
    if (spec.srcDoc == null && !/\S/.test(spec.src ?? "")) return { notes: [] };
    if (dry) {
      const url = spec.srcDoc != null || /^(blob|file):/i.test(spec.src) ? "" : await addressOf(spec.src);
      return { notes: url.startsWith(HOME) && !existsSync(resolve(root, pathOf(url))) ? [notFound(url)] : [] };
    }
    if (!(spec.width > 0 && spec.height > 0)) return { notes: [] };
    working++;
    clearTimeout(resting);
    try {
      for (let tries = 1; ; tries++) {
        let own;
        try {
          own = await (browser ??= start(spec.scale ?? 1));
        } catch (e) {
          if (shut) throw e;
          // No va a ir mejor con la siguiente.
          exe = null;
          missing = `it cannot be used: ${e.message}`;
          return { notes: [`it needs a browser to draw the page, and ${missing}`] };
        }
        try {
          const shot = await shoot(own, spec);
          if (isRoot()) shot.notes.push("the browser that draws the pages runs without its sandbox, because this is running as root: use another user to draw pages you do not trust");
          return shot;
        } catch (e) {
          if (shut) throw e;
          if (tries > 2 || e.message === STUCK || /addresses are not loaded/.test(e.message)) return { notes: [`${nameOf(spec)} could not be drawn: ${/navigated or closed/.test(e.message) ? REPLACED : e.message}`] };
        }
      }
    } catch (e) {
      throw shut ? new Error("the browser that draws the pages is closed") : e;
    } finally {
      if (!--working && !shut) (resting = setTimeout(rest, idle)).unref();
    }
  }

  async function rest() {
    const own = browser;
    browser = null;
    await (await own?.catch(() => null))?.chrome.close();
  }

  return {
    async capture(spec) {
      if (shut) throw new Error("the browser that draws the pages is closed");
      const { timeout, retries, ...what } = spec;
      const key = JSON.stringify(what);
      let entry = shots.get(key);
      if (!entry) {
        entry = { shot: picture(spec), bytes: 0 };
        entry.shot.then(({ data }) => {
          if (shots.get(key) !== entry) return;
          total += entry.bytes = data?.length ?? 0;
          for (const [k, old] of shots) {
            if (total <= keep) break;
            if (old === entry || !old.bytes) continue;
            total -= old.bytes;
            shots.delete(k);
          }
        }, () => shots.get(key) === entry && shots.delete(key));
      }
      shots.delete(key);
      shots.set(key, entry);
      return entry.shot;
    },
    /** Los archivos pueden haber cambiado: ni las fotos ni las páginas de antes valen. */
    forget() {
      shots.clear();
      total = 0;
      restless.clear();
      quietly.clear();
      if (exe === null) exe = undefined; // puede que ya lo haya
      const before = browser;
      if (!before) return;
      const next = before.then(async (own) => {
        const { context } = own;
        own.handle = next;
        for (const t of own.tabs.splice(0)) t.fail(new Error("its files have changed"));
        await window(own);
        await own.chrome.send("Target.disposeBrowserContext", { browserContextId: context }).catch(() => {});
        return own;
      });
      next.catch(() => browser === next && (browser = null));
      browser = next;
    },
    /** Cierra el navegador; las fotos que faltaban fallan. */
    close() {
      shut = true;
      clearTimeout(resting);
      shots.clear();
      return (closing ??= rest());
    },
  };
}
