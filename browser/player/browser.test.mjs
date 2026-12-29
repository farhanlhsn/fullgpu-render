// El reproductor en un navegador de verdad. Necesita FULLGPU_CHROME (ver tools/chrome.mjs); sin él, estos tests se saltan.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { bundle } from "../../sdk/bundle.mjs";
import { CHROME, launchChrome, serveFolders } from "../../tools/chrome.mjs";

const VIDEO = `
const box = (x, color) => ({ type: "rect", x, y: 0, width: 20, height: 40, color });
export default { width: 80, height: 40, fps: 30, durationInFrames: 60, background: "#000000", render: ({ frame }) => [
  box(0, "#ff0000"), box(20, frame < 30 ? "#00ff00" : "#0000ff"),
  { type: "group", opacity: 0.5, children: [box(40, "#ffffff")] },
  { type: "svg", svg: '<svg viewBox="0 0 1 1"><rect width="1" height="1" fill="#ffff00"/></svg>', x: 60, y: 0, width: 20, height: 20 },
  { type: "text", text: "\\u2588\\u2588", x: 70, y: 30, size: 30, color: "#00ffff", font: "monospace" },
] };`;

/** Página con un paquete de VIDEO y `body` dentro; `run` recibe la página abierta. */
async function inBrowser({ body, args }, run) {
  const dir = mkdtempSync(join(tmpdir(), "fullgpu-player-"));
  writeFileSync(join(dir, "video.mjs"), VIDEO);
  await bundle({ entry: join(dir, "video.mjs"), ids: [], out: join(dir, "web"), mediaRoot: dir, minify: false });
  writeFileSync(join(dir, "web/test.html"), `<!doctype html><meta charset="utf-8"><body style="margin:0">${body}<script type="module" src="player.js"></script>
<script type="module">
  window.e = document.querySelector("fullgpu-player");
  window.seen = [];
  for (const t of ["frameupdate", "play", "pause", "ended", "seeked", "error"]) e.addEventListener(t, ({ detail }) => seen.push([t, detail.frame ?? detail.error?.message ?? null]));
  window.until = async (test, ms = 15000) => { const t = performance.now(); while (!test()) { if (performance.now() - t > ms) throw new Error("timeout waiting for " + test); await new Promise((r) => setTimeout(r, 20)); } };
  window.pixels = async (frame) => {
    seen.length = 0;
    e.seekTo(frame);
    await until(() => seen.some(([t, f]) => t === "frameupdate" && f === frame));
    // El contenido de un canvas de WebGPU solo se puede leer en la tarea que lo ha pintado: se pinta otra vez.
    await e.player.show(frame);
    const c = document.createElement("canvas");
    Object.assign(c, { width: 80, height: 40 });
    const x = c.getContext("2d");
    x.drawImage(e.player.canvas, 0, 0, 80, 40);
    return [[10, 20], [30, 20], [50, 20], [70, 10], [70, 30]].map(([a, b]) => [...x.getImageData(a, b, 1, 1).data].slice(0, 3));
  };
</script>`);
  const server = await serveFolders({ "/": join(dir, "web") });
  const chrome = await launchChrome(args && { args });
  try {
    await run(await chrome.open(`${server.url}/test.html`, { width: 400, height: 300 }));
  } finally {
    await chrome.close();
    await server.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

const near = (got, want) => got.every((c, i) => c.every((v, j) => Math.abs(v - want[i][j]) <= 2));

test("pinta, salta, reproduce hasta el final y se maneja con el teclado", { skip: !CHROME && "necesita FULLGPU_CHROME", timeout: 60000 }, () =>
  inBrowser({ body: `<fullgpu-player src="player.js" controls style="width: 80px"></fullgpu-player>` }, async (page) => {
    await page.evaluate(`until(() => window.e && seen.length)`);
    const [red, green, blue, grey, yellow, cyan] = [[255, 0, 0], [0, 255, 0], [0, 0, 255], [128, 128, 128], [255, 255, 0], [0, 255, 255]];
    const first = await page.evaluate("pixels(3)");
    assert.ok(near(first, [red, green, grey, yellow, cyan]), JSON.stringify(first));
    const second = await page.evaluate("pixels(40)");
    assert.ok(near(second, [red, blue, grey, yellow, cyan]), JSON.stringify(second));

    const run = await page.evaluate(`(async () => { seen.length = 0; e.play(); await until(() => seen.some(([t]) => t === "ended")); return { seen, playing: e.isPlaying() }; })()`);
    const frames = run.seen.slice(0, run.seen.findIndex(([t]) => t === "ended")).filter(([t]) => t === "frameupdate").map(([, f]) => f);
    assert.ok(frames.every((f, i) => i === 0 || f > frames[i - 1]), "los fotogramas van en orden");
    assert.deepEqual([frames.at(-1), run.playing], [59, false], "llega al último");
    await page.evaluate("until(() => e.getCurrentFrame() === 0)");

    await page.evaluate("e.focus()");
    for (const key of ["ArrowRight", ".", ".", ","]) await page.key(key);
    await page.key("m");
    assert.deepEqual(await page.evaluate(`[e.getCurrentFrame(), e.isMuted(), e.shadowRoot.querySelector(".seek").getAttribute("aria-valuetext")]`), [31, true, "0:01 of 0:02"]);
    assert.equal(await page.evaluate(`[...e.shadowRoot.querySelectorAll("button, input")].filter((b) => !b.getAttribute("aria-label")).length`), 0, "cada control tiene nombre");
  }));

test("sin WebGPU enseña lo que haya dentro del elemento", { skip: !CHROME && "necesita FULLGPU_CHROME", timeout: 60000 }, () =>
  inBrowser({ args: ["--disable-features=WebGPU"], body: `<fullgpu-player src="player.js" controls><b>Descárgalo</b></fullgpu-player><script>delete Navigator.prototype.gpu</script>` }, async (page) => {
    await page.evaluate(`until(() => window.e && seen.length)`);
    const [error, shown, bar] = await page.evaluate(`[seen[0], !e.shadowRoot.querySelector(".message").hidden, e.shadowRoot.querySelector(".bar").hidden]`);
    assert.deepEqual([error[0], shown, bar], ["error", true, true]);
    assert.match(error[1], /needs WebGPU/);
    assert.equal(await page.evaluate(`e.querySelector("b").checkVisibility()`), true);
  }));
