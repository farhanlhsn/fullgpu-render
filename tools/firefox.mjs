// Un Firefox sin ventana para las mismas pruebas que tools/chrome.mjs (FULLGPU_FIREFOX es su ruta): lo maneja por WebDriver BiDi, con
// el WebSocket de Node. En Linux su WebGPU aún va detrás de una preferencia, que se activa en un perfil desechable.
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const PREFS = {
  "dom.webgpu.enabled": true, "gfx.webgpu.ignore-blocklist": true, "media.autoplay.default": 0, "media.autoplay.blocking_policy": 0, "browser.shell.checkDefaultBrowser": false,
  "browser.aboutwelcome.enabled": false, "datareporting.policy.dataSubmissionEnabled": false, "toolkit.telemetry.enabled": false, "app.update.enabled": false, "extensions.update.enabled": false,
  "remote.active-protocols": 1, "browser.startup.page": 0, "network.captive-portal-service.enabled": false, "network.connectivity-service.enabled": false,
};
const KEYS = { ArrowLeft: "\uE012", ArrowUp: "\uE013", ArrowRight: "\uE014", ArrowDown: "\uE015", Home: "\uE011", End: "\uE010", Enter: "\uE007", Escape: "\uE00C", Tab: "\uE004" };

export async function launchFirefox({ exe = process.env.FULLGPU_FIREFOX, prefs = {} } = {}) {
  const profile = mkdtempSync(join(tmpdir(), "fullgpu-firefox-"));
  writeFileSync(join(profile, "user.js"), Object.entries({ ...PREFS, ...prefs }).map(([k, v]) => `user_pref(${JSON.stringify(k)}, ${JSON.stringify(v)});\n`).join(""));
  const child = spawn(exe, ["--headless", "--no-remote", "--profile", profile, "--remote-debugging-port=0", "about:blank"], { stdio: ["ignore", "ignore", "pipe"], env: { ...process.env, MOZ_CRASHREPORTER_DISABLE: "1" } });
  let log = "";
  const address = await new Promise((ok, fail) => {
    child.stderr.setEncoding("utf8").on("data", (d) => {
      log += d;
      const m = /WebDriver BiDi listening on (ws:\S+)/.exec(log);
      if (m) ok(m[1]);
    });
    child.on("error", fail);
    child.on("exit", (code) => fail(new Error(`${exe} exited with code ${code}\n${log.slice(-2000)}`)));
  });
  const socket = new WebSocket(`${address}/session`);
  await new Promise((ok, fail) => ((socket.onopen = ok), (socket.onerror = () => fail(new Error(`could not connect to ${address}`)))));
  let last = 0;
  const waiting = new Map();
  const listeners = [];
  socket.onmessage = ({ data }) => {
    const m = JSON.parse(data);
    if (m.id == null) return listeners.forEach((l) => l(m));
    const w = waiting.get(m.id);
    waiting.delete(m.id);
    if (m.type === "error") w?.fail(new Error(`${m.error}: ${m.message}`));
    else w?.ok(m.result);
  };
  const send = (method, params = {}) =>
    new Promise((ok, fail) => {
      waiting.set(++last, { ok, fail });
      socket.send(JSON.stringify({ id: last, method, params }));
    });
  await send("session.new", { capabilities: {} });
  await send("session.subscribe", { events: ["log.entryAdded"] });

  /** Abre una página: { evaluate(código), key(tecla), screenshot(), logs }. */
  async function open(url, { width = 1280, height = 800 } = {}) {
    const { context } = await send("browsingContext.create", { type: "tab" });
    const logs = [];
    listeners.push((m) => m.method === "log.entryAdded" && m.params.source.context === context && logs.push(`${m.params.level}: ${m.params.text}`));
    await send("browsingContext.setViewport", { context, viewport: { width, height } });
    await send("browsingContext.navigate", { context, url, wait: "complete" });
    return {
      logs,
      async evaluate(expression) {
        const r = await send("script.evaluate", { expression: `(async () => JSON.stringify(await (${expression.trim().replace(/;$/, "")})))()`, target: { context }, awaitPromise: true, userActivation: true });
        if (r.type === "exception") throw new Error(r.exceptionDetails.text);
        return r.result.type === "string" ? JSON.parse(r.result.value) : undefined;
      },
      async key(key) {
        const value = KEYS[key] ?? key;
        await send("input.performActions", { context, actions: [{ type: "key", id: "k", actions: [{ type: "keyDown", value }, { type: "keyUp", value }] }] });
      },
      screenshot: async () => Buffer.from((await send("browsingContext.captureScreenshot", { context })).data, "base64"),
    };
  }

  async function close() {
    const gone = new Promise((r) => child.on("exit", r));
    child.kill();
    await gone;
    rmSync(profile, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
  return { open, close, log: () => log };
}
