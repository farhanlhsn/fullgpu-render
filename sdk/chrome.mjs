// Un navegador ya instalado (Chrome o uno hecho con Chromium), sin ventana y con un perfil desechable, manejado por el protocolo
// DevTools. Va por una tubería: no abre ningún puerto, y si este proceso muere el navegador se cierra solo. Nunca se descarga ninguno.
import { spawn } from "node:child_process";
import { accessSync, constants, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, posix, win32 } from "node:path";
import { temporaryFolder } from "./temp.mjs";

export const NO_CHROME = "no browser was found: install Chrome, Chromium, Edge or Brave, or set FULLGPU_CHROME to the program of one";

const NAMES = ["google-chrome-stable", "google-chrome", "chromium", "chromium-browser", "microsoft-edge-stable", "microsoft-edge", "brave-browser", "brave"];
const PLACES = ["/opt/google/chrome/chrome", "/usr/lib/chromium/chromium", "/snap/bin/chromium", "/opt/microsoft/msedge/msedge", "/opt/brave.com/brave/brave"];
const WINDOWS = ["Google\\Chrome\\Application\\chrome.exe", "Chromium\\Application\\chrome.exe", "Microsoft\\Edge\\Application\\msedge.exe", "BraveSoftware\\Brave-Browser\\Application\\brave.exe"];

function isProgram(path) {
  try {
    accessSync(path, constants.X_OK);
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

/** Ruta de un navegador: el de FULLGPU_CHROME o el primero que haya. null si no hay ninguno. */
export function findChrome({ env = process.env, platform = process.platform, exists = isProgram } = {}) {
  const own = env.FULLGPU_CHROME;
  if (own) {
    if (!exists(own)) throw new Error(`FULLGPU_CHROME is ${own}, and there is no program there`);
    return own;
  }
  if (platform === "win32") return WINDOWS.flatMap((w) => [env.PROGRAMFILES, env["PROGRAMFILES(X86)"], env.LOCALAPPDATA].filter(Boolean).map((d) => win32.join(d, w))).find(exists) ?? null;
  const dirs = (env.PATH ?? "").split(":").filter(Boolean);
  return [...NAMES.flatMap((n) => dirs.map((d) => posix.join(d, n))), ...PLACES].find(exists) ?? null;
}

const FLAGS = [
  "--headless=new", "--remote-debugging-pipe", "--no-first-run", "--no-default-browser-check", "--disable-background-networking", "--disable-component-update", "--disable-sync", "--disable-default-apps",
  "--disable-extensions", "--disable-breakpad", "--password-store=basic", "--use-mock-keychain", "--mute-audio",
  // Todas las páginas trabajan igual, aunque no sean la de delante.
  "--disable-background-timer-throttling", "--disable-backgrounding-occluded-windows", "--disable-renderer-backgrounding",
];
const START = 30_000;

/** Si aquí el navegador solo arranca sin su caja de arena: Chrome no la admite como root. */
export const isRoot = () => process.getuid?.() === 0;

/**
 * Lanza el navegador `exe`: { send(método, parámetros, sesión), listen(fn), close(), closed, pid }. `base`: dónde se hace su perfil. `closed` se
 * cumple cuando deja de estar, por lo que sea.
 */
export async function launchChrome(exe, { flags = [], base = tmpdir() } = {}) {
  let child;
  const profile = temporaryFolder("fullgpu-browser-", base, { before: () => kill() });
  const windows = process.platform === "win32";
  // En su propio grupo: un Ctrl+C es para este proceso, que lo cierra, y se puede acabar con todos los suyos a la vez.
  child = spawn(exe, [...FLAGS, ...(isRoot() ? ["--no-sandbox"] : []), `--user-data-dir=${profile.path}`, ...flags], { stdio: ["ignore", "ignore", "pipe", "pipe", "pipe"], detached: !windows, windowsHide: true });
  let ended = false;
  function kill() {
    if (ended || !child?.pid) return;
    try {
      if (windows) child.kill();
      else process.kill(-child.pid, "SIGKILL");
    } catch {
      // ya no está
    }
  }
  let log = "";
  child.stderr.setEncoding("utf8").on("data", (d) => (log = (log + d).slice(-4000)));
  const [, , , input, output] = child.stdio;
  const waiting = new Map();
  const listeners = new Set();
  let why = "the browser is closed";
  const closed = new Promise((resolve) => {
    const end = (code, signal) => {
      if (ended) return;
      ended = true;
      profile.remove();
      for (const w of waiting.values()) w.fail(new Error(why));
      waiting.clear();
      resolve({ code, signal });
    };
    child.on("close", end);
    child.on("error", (e) => {
      log ||= e.message;
      end(e.code);
    });
  });
  for (const s of [input, output]) s.on("error", () => {}); // se ha cerrado: lo cuenta `closed`

  let last = 0;
  const send = (method, params = {}, sessionId) =>
    new Promise((ok, fail) => {
      if (ended) return fail(new Error(why));
      waiting.set(++last, { ok, fail, method });
      input.write(`${JSON.stringify({ id: last, method, params, sessionId })}\0`);
    });
  let parts = [];
  output.on("data", (data) => {
    for (let end; (end = data.indexOf(0)) >= 0; data = data.subarray(end + 1)) {
      parts.push(data.subarray(0, end));
      const m = JSON.parse(parts.length > 1 ? Buffer.concat(parts) : parts[0]);
      parts = [];
      const w = waiting.get(m.id);
      if (!m.id) listeners.forEach((l) => l(m));
      else if (w) {
        waiting.delete(m.id);
        if (m.error) w.fail(new Error(`${w.method}: ${m.error.message}`));
        else w.ok(m.result);
      }
    }
    if (data.length) parts.push(data);
  });

  let closing = null;
  /** Se le pide que se cierre y, si no lo hace, se le corta. */
  const close = () =>
    (closing ??= (async () => {
      send("Browser.close").catch(() => {});
      const timer = setTimeout(kill, 2000);
      await closed;
      clearTimeout(timer);
    })());

  const timer = setTimeout(kill, START);
  const started = await Promise.race([send("Browser.getVersion").then(() => null, () => closed), closed]);
  clearTimeout(timer);
  if (started) {
    const said = log.trim().split("\n").filter((l) => /FATAL|sandbox/i.test(l)).at(-1) ?? log.trim().slice(-500);
    throw new Error(`${basename(exe)} did not start (${started.signal ?? `code ${started.code}`})${said && `: ${said}`}`);
  }
  return { send, listen: (fn) => (listeners.add(fn), () => listeners.delete(fn)), close, closed, pid: child.pid };
}
