// Las hojas de estilos y las fuentes de un proyecto en una página: un paquete de `fullgpu bundle` con clases, @font-face y FontFace,
// pintado en un navegador de verdad. Necesita FULLGPU_CHROME (ver tools/chrome.mjs); sin él, se salta.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { bundle } from "../../sdk/bundle.mjs";
import { CHROME, launchChrome, serveFolders } from "../../tools/chrome.mjs";
import { blocks } from "../../tools/font.mjs";

const FILES = {
  "public/half.ttf": blocks(0.5),
  "fonts/one.ttf": blocks(1),
  "fonts/half.ttf": blocks(0.5),
  "video.css": `
    @font-face { font-family: Split; src: url("./fonts/one.ttf"); unicode-range: U+61; }
    @font-face { font-family: Split; src: url("./fonts/half.ttf"); unicode-range: U+62-7a; }
    @font-face { font-family: Small; src: local("No Such Font Anywhere"), url("./fonts/one.ttf"); size-adjust: 50%; }
    .row { position: absolute; left: 0; top: 0; font-size: 40px; line-height: 1; color: rgb(255, 0, 0); white-space: nowrap; }
    .split { font-family: Split; } .small { font-family: Small; top: 0; } .loaded { font-family: "From Public"; } .gone { font-family: Gone, "From Public"; }
    .box { height: 40px; background: var(--fill); }
    @media (width >= 80px) { .split { color: rgb(0, 0, 255); } }`,
  "index.jsx": `
import { useEffect, useState } from "react";
import { Composition, continueRender, delayRender, registerRoot, staticFile } from "remotion";
import { measureText } from "@remotion/layout-utils";
import "./video.css";
for (const [name, file] of [["From Public", "half.ttf"], ["Gone", "gone.ttf"]]) document.fonts.add(new FontFace(name, \`url(\${staticFile(file)})\`));
const Row = (name, text) => () => <div className={"row " + name}>{text}</div>;
const Measured = () => {
  const [now] = useState(() => measureText({ text: "ab", fontFamily: "Split", fontSize: 20 }).width);
  const [late, setLate] = useState(0);
  const [handle] = useState(() => delayRender());
  useEffect(() => { setLate(measureText({ text: "b", fontFamily: "Small", fontSize: 20 }).width); continueRender(handle); }, []);
  return <div className="box" style={{ width: now + late, "--fill": "#ff0000" }} />;
};
const Svg = () => <svg width={80} height={40}><text x={0} y={40} fontSize={40} fontFamily="From Public" fill="#ff0000">b</text></svg>;
const all = { Split: Row("split", "ab"), Small: Row("small", "a"), Loaded: Row("loaded", "a"), Gone: Row("gone", "a"), Measured, Svg };
registerRoot(() => <>{Object.entries(all).map(([id, component]) => <Composition key={id} id={id} component={component} width={80} height={40} fps={30} durationInFrames={16} />)}</>);`,
};

const PAGE = `<!doctype html><meta charset="utf-8"><style>@font-face { font-family: Split; src: local("Liberation Mono"); }</style><body style="margin:0"><script type="module">
  import { compositions, base, Player } from "./player.js";
  /** Los colores de unos puntos del primer fotograma, los avisos y errores que ha dado y las fuentes que deja en la página. */
  window.look = async (id, points) => {
    const said = [];
    const canvas = document.body.appendChild(document.createElement("canvas"));
    const player = new Player(canvas, { base, resolution: 1 });
    player.addEventListener("warning", ({ detail }) => said.push(detail.message));
    player.addEventListener("error", ({ detail }) => said.push(detail.error.message));
    await player.load(compositions.find((c) => c.id === id));
    await player.show(0);
    const copy = Object.assign(document.createElement("canvas"), { width: 80, height: 40 }).getContext("2d");
    copy.drawImage(canvas, 0, 0, 80, 40);
    const colors = points.map((x) => [...copy.getImageData(x, 20, 1, 1).data].slice(0, 3));
    player.destroy();
    canvas.remove();
    return { colors, said, faces: document.fonts.size };
  };
</script>`;

const [RED, BLUE, BLACK] = [[255, 0, 0], [0, 0, 255], [0, 0, 0]];
// Con holgura: hay navegadores que cambian un poco los colores que se leen de un canvas.
const near = (got, want) => got.length === want.length && got.every((c, i) => c.every((v, j) => Math.abs(v - want[i][j]) <= 3));

test("las hojas de estilos y las fuentes de un proyecto, en una página", { skip: !CHROME && "necesita FULLGPU_CHROME", timeout: 90000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "fullgpu-styles-"));
  for (const [name, content] of Object.entries(FILES)) {
    mkdirSync(dirname(join(dir, name)), { recursive: true });
    writeFileSync(join(dir, name), content);
  }
  const web = join(dir, "web");
  const { result } = await bundle({ entry: join(dir, "index.jsx"), ids: [], out: web, mediaRoot: join(dir, "public"), minify: false });
  assert.deepEqual(result.assets.map((a) => a.replace(/-[0-9a-f]{8}\./, "-*.")).sort(), ["half.ttf", "imported/half-*.ttf", "imported/one-*.ttf"]);
  for (const f of result.assets) assert.ok(existsSync(join(web, "assets", f)), f);
  assert.ok(result.warnings.some((w) => /gone\.ttf/.test(w)), result.warnings.join("\n"));
  writeFileSync(join(web, "test.html"), PAGE);
  const server = await serveFolders({ "/": web });
  const chrome = await launchChrome();
  try {
    const page = await chrome.open(`${server.url}/test.html`, { width: 400, height: 300 });
    for (let i = 0; i < 100 && !(await page.evaluate("!!window.look")); i++) await new Promise((r) => setTimeout(r, 50));
    for (const [id, points, want, warning] of [
      ["Split", [20, 50, 70], [BLUE, BLUE, BLACK]], // la «a» de un archivo y la «b» del otro; la Split de la página no se usa
      ["Small", [10, 30], [RED, BLACK]], // local() que no está, y size-adjust
      ["Loaded", [10, 30], [RED, BLACK]],
      ["Gone", [10, 30], [RED, BLACK], /"Gone" could not be loaded from .*gone\.ttf/],
      ["Measured", [36, 44], [RED, BLACK]], // 20 + 10 y 10
      ["Svg", [10, 30], [RED, BLACK]],
    ]) {
      const { colors, said, faces } = await page.evaluate(`look(...${JSON.stringify([id, points])})`);
      assert.ok(near(colors, want), `${id}: ${JSON.stringify(colors)} ${said.join("; ")}`);
      if (warning) assert.match(said.join("; "), warning);
      else assert.deepEqual(said, [], id);
      assert.equal(faces, 1, `${id}: destroy() quita sus fuentes de la página`);
    }
  } finally {
    await chrome.close();
    await server.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
