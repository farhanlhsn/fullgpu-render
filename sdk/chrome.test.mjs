import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { findChrome, launchChrome, NO_CHROME } from "./chrome.mjs";

const { FULLGPU_CHROME: CHROME } = process.env;
const none = () => false;

test("findChrome: FULLGPU_CHROME manda, y si no está ahí se dice", () => {
  assert.equal(findChrome({ env: { FULLGPU_CHROME: "/mi/chrome", PATH: "/usr/bin" }, platform: "linux", exists: () => true }), "/mi/chrome");
  assert.throws(() => findChrome({ env: { FULLGPU_CHROME: "/no/esta", PATH: "/usr/bin" }, platform: "linux", exists: (p) => p !== "/no/esta" }), /FULLGPU_CHROME is \/no\/esta, and there is no program there/);
});

test("findChrome: en Linux, los nombres de Chrome, Chromium, Edge y Brave en el PATH, y sus carpetas de siempre", () => {
  const at = (...paths) => findChrome({ env: { PATH: "/usr/local/bin:/usr/bin" }, platform: "linux", exists: (p) => paths.includes(p) });
  assert.equal(at("/usr/bin/google-chrome-stable"), "/usr/bin/google-chrome-stable");
  assert.equal(at("/usr/local/bin/chromium"), "/usr/local/bin/chromium");
  assert.equal(at("/usr/bin/microsoft-edge"), "/usr/bin/microsoft-edge");
  assert.equal(at("/usr/bin/brave-browser"), "/usr/bin/brave-browser");
  assert.equal(at("/opt/google/chrome/chrome"), "/opt/google/chrome/chrome");
  assert.equal(at("/usr/bin/brave", "/usr/bin/google-chrome"), "/usr/bin/google-chrome");
  assert.equal(findChrome({ env: {}, platform: "linux", exists: none }), null);
});

test("findChrome: en Windows, donde se instalan", () => {
  const env = { PROGRAMFILES: "C:\\Program Files", "PROGRAMFILES(X86)": "C:\\Program Files (x86)", LOCALAPPDATA: "C:\\Users\\a\\AppData\\Local" };
  const at = (path) => findChrome({ env, platform: "win32", exists: (p) => p === path });
  for (const p of ["C:\\Users\\a\\AppData\\Local\\Google\\Chrome\\Application\\chrome.exe", "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe", "C:\\Program Files\\BraveSoftware\\Brave-Browser\\Application\\brave.exe"]) assert.equal(at(p), p);
  assert.equal(at("C:\\otro.exe"), null);
});

test("lo que se dice sin navegador: qué instalar o qué poner", () => {
  assert.match(NO_CHROME, /Chrome, Chromium, Edge or Brave/);
  assert.match(NO_CHROME, /FULLGPU_CHROME/);
});

test("un programa que no es un navegador da un error que dice lo que ha escrito, y no deja su perfil", { skip: process.platform === "win32", timeout: 20_000 }, async () => {
  const base = mkdtempSync(join(tmpdir(), "falso-"));
  const exe = join(base, "falso");
  writeFileSync(exe, "#!/bin/sh\necho 'cannot open display' >&2\nexit 3\n");
  chmodSync(exe, 0o755);
  mkdirSync(join(base, "perfiles"));
  await assert.rejects(launchChrome(exe, { base: join(base, "perfiles") }), /falso did not start \(code 3\): cannot open display/);
  assert.deepEqual(readdirSync(join(base, "perfiles")), []);
});

const withChrome = { skip: CHROME ? false : "falta FULLGPU_CHROME", timeout: 60_000 };
const running = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};
const until = async (fn, ms = 10_000) => {
  for (const end = Date.now() + ms; Date.now() < end; await new Promise((r) => setTimeout(r, 50))) if (fn()) return true;
  return false;
};

test("launchChrome: habla con él por una tubería, y al cerrarlo no queda ni el proceso ni el perfil", withChrome, async () => {
  const base = mkdtempSync(join(tmpdir(), "perfiles-"));
  const chrome = await launchChrome(CHROME, { base });
  assert.match((await chrome.send("Browser.getVersion")).product, /Chrome\/\d+/);
  await assert.rejects(chrome.send("No.existe"), /No\.existe/);
  assert.equal(readdirSync(base).length, 1);
  const waiting = assert.rejects(chrome.send("Target.attachToTarget", { targetId: "x" }), /./);
  await waiting;
  await chrome.close();
  await chrome.close(); // otra vez no hace nada
  assert.deepEqual(readdirSync(base), []);
  assert.equal(running(chrome.pid), false);
  await assert.rejects(chrome.send("Browser.getVersion"), /the browser is closed/);
});

for (const signal of ["SIGINT", "SIGTERM", "SIGKILL"]) {
  test(`si el proceso acaba con ${signal}, el navegador también`, withChrome, async () => {
    const base = mkdtempSync(join(tmpdir(), "perfiles-"));
    const code = `import { launchChrome } from ${JSON.stringify(new URL("./chrome.mjs", import.meta.url).href)};
      const c = await launchChrome(${JSON.stringify(CHROME)}, { base: ${JSON.stringify(base)} });
      console.log(c.pid); setInterval(() => {}, 1000);`;
    const child = spawn(process.execPath, ["--input-type=module", "-e", code], { stdio: ["ignore", "pipe", "inherit"] });
    const pid = Number(await new Promise((r) => child.stdout.once("data", (d) => r(String(d)))));
    assert.equal(running(pid), true);
    const gone = new Promise((r) => child.once("exit", (c, s) => r(s)));
    child.kill(signal);
    assert.equal(await gone, signal);
    assert.equal(await until(() => !running(pid)), true);
    // Con SIGKILL nadie puede borrar el perfil: lo hace el siguiente que abra un navegador.
    if (signal === "SIGKILL") await (await launchChrome(CHROME, { base })).close();
    assert.equal(await until(() => readdirSync(base).length === 0), true, readdirSync(base).join());
    assert.equal(existsSync(base), true);
  });
}
