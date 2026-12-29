// Medios que no son archivos del proyecto (URL, data: URL) e imágenes animadas, y cómo llegan al layout.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const dir = mkdtempSync(join(tmpdir(), "fullgpu-media-"));
process.env.FULLGPU_MEDIA_CACHE = join(dir, "cache");
const { animation, dataFile, download, mediaPath, fromRoot, videoStill } = await import("./media-cache.mjs");
const { composition, compile, image } = await import("./compose.mjs");
const { createElement: h, Root } = await import("./react/runtime.mjs");
const { AnimatedImage, Freeze, Img, Video } = await import("./react/remotion.mjs");
const { Gif, getGifDurationInSeconds } = await import("./react/gif.mjs");
const { resetEnv } = await import("./react/env.mjs");

const hasFfmpeg = (() => {
  try {
    return !!execFileSync("ffmpeg", ["-version"]);
  } catch {
    return false;
  }
})();
const ffmpeg = { skip: hasFfmpeg ? false : "ffmpeg no instalado" };
const PIXEL = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/iZk9HQAAAABJRU5ErkJggg==";

test("data: URL: se escribe una vez, con la extensión de su tipo", () => {
  const file = dataFile(`data:image/png;base64,${PIXEL}`);
  assert.match(file, /\.png$/);
  assert.deepEqual(readFileSync(file), Buffer.from(PIXEL, "base64"));
  assert.equal(dataFile(`data:image/png;base64,${PIXEL}`), file);
  assert.equal(readFileSync(dataFile("data:text/plain,a%20b"), "utf8"), "a b");
});

test("URL: se descarga una vez, se vuelve a usar si el servidor dice que no ha cambiado, y un fallo dice cuál era", async () => {
  const asked = [];
  const server = createServer((req, res) => {
    asked.push(req.url);
    if (req.url === "/no.png") return res.writeHead(404).end();
    if (req.headers["if-none-match"] === '"1"') return res.writeHead(304).end();
    res.writeHead(200, { "content-type": "image/png", etag: '"1"' }).end(Buffer.from(PIXEL, "base64"));
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const comp = composition({ width: 10, height: 10, fps: 30, durationInFrames: 3 }, () => [image({ src: `${base}/a?x=1`, x: 0, y: 0, width: 5, height: 5 }), image({ src: `data:image/png;base64,${PIXEL}`, x: 0, y: 0, width: 5, height: 5 })]);
    const { images } = await compile(comp, { mediaRoot: dir });
    assert.equal(images.length, 2);
    for (const { file } of images) assert.deepEqual(readFileSync(join(dir, file)), Buffer.from(PIXEL, "base64"));
    assert.deepEqual(asked, ["/a?x=1"]);
    const again = await import("./media-cache.mjs?otro-proceso");
    assert.equal(await again.download(`${base}/a?x=1`), await download(`${base}/a?x=1`));
    assert.deepEqual(asked, ["/a?x=1", "/a?x=1"]);
    await assert.rejects(download(`${base}/no.png`), /could not download http.*\/no\.png \(HTTP 404\)/);
  } finally {
    server.close();
  }
});

test("mediaPath y fromRoot van y vuelven", () => {
  assert.equal(fromRoot("/a/public", "/a/cache/x.png"), "../cache/x.png");
  assert.equal(resolve(mediaPath("/a/public", "../cache/x.png")), resolve("/a/cache/x.png"));
  assert.equal(mediaPath("C:/a", "D:/x.png"), "D:/x.png");
});

/** Cuatro fotogramas de 0,1 s: cuadrado rojo que avanza sobre fondo transparente. */
function make(name, ...args) {
  const file = join(dir, name);
  const source = "color=c=black:s=40x20:r=10:d=0.4,format=rgba,geq=r=255:g=0:b=0:a='255*between(X,N*10,N*10+9)'";
  if (!existsSync(file)) execFileSync("ffmpeg", ["-v", "error", "-y", "-f", "lavfi", "-i", source, ...args, file]);
  return file;
}
const FORMATS = { "a.gif": ["-filter_complex", "split[a][b];[a]palettegen=reserve_transparent=1[p];[b][p]paletteuse", "-gifflags", "-offsetting"], "a.png": ["-f", "apng", "-plays", "0"], "a.webp": ["-c:v", "libwebp_anim", "-lossless", "1", "-loop", "0"] };
const alpha = (file) => [...execFileSync("ffmpeg", ["-v", "error", "-i", file, "-vf", "alphaextract,format=gray", "-f", "rawvideo", "-"])].filter((_, i) => i < 40);

for (const [name, args] of Object.entries(FORMATS)) {
  test(`animation() saca los fotogramas de ${name} con su alfa y su momento`, ffmpeg, async (t) => {
    let file;
    try {
      file = make(name, ...args);
    } catch {
      return t.skip("este ffmpeg no escribe el formato");
    }
    const a = await animation(file);
    assert.deepEqual([a.width, a.height, a.frames.length], [40, 20, 4]);
    assert.ok(Math.abs(a.duration - 0.4) < 0.011, `dura ${a.duration}`);
    assert.deepEqual(a.frames.map((f) => Math.round(f.at * 10)), [0, 1, 2, 3]);
    assert.deepEqual(alpha(a.frames[2].file).map((v) => (v > 128 ? 1 : 0)).join(""), "0".repeat(20) + "1".repeat(10) + "0".repeat(10));
  });
}

test("AnimatedImage y Gif: el fotograma que toca según el tiempo, la velocidad y el final", ffmpeg, async () => {
  const src = make("a.png", ...FORMATS["a.png"]);
  resetEnv({ mediaRoot: dir });
  const { frames } = await animation(src);
  const root = new Root();
  const shown = async (el, frame) => {
    const [n] = await root.render(el, { width: 100, height: 100, fps: 30, durationInFrames: 100, frame });
    const img = n?.type === "img" ? n : n?.children[0];
    return img ? frames.findIndex((f) => fromRoot(dir, f.file) === img.props.src) : n?.type;
  };
  const at = async (props) => {
    const out = [];
    for (const f of [0, 4, 11, 13]) out.push(await shown(h(Gif, { src: "a.png", ...props }), f));
    return out;
  };
  assert.deepEqual(await at({}), [0, 1, 3, 0]);
  assert.deepEqual(await at({ playbackRate: 2 }), [0, 2, 3, 0]);
  assert.deepEqual(await at({ loopBehavior: "pause-after-finish" }), [0, 1, 3, 3]);
  assert.deepEqual(await at({ loopBehavior: "clear-after-finish" }), [0, 1, 3, "div"]);
  assert.deepEqual([await shown(h(AnimatedImage, { src: "a.png" }), 1), await shown(h(AnimatedImage, { src: "a.png" }), 2)], [0, 1]); // la más cercana
  assert.equal(await shown(h(Gif, { src: "a.png", loopBehavior: "unmount-after-finish" }), 13), undefined);
  assert.equal(await shown(h(Freeze, { frame: 4 }, h(AnimatedImage, { src: "a.png" })), 50), 1);
  const [box] = await root.render(h(AnimatedImage, { src: "a.png", width: 100, height: 100, fit: "contain" }), { width: 100, height: 100, fps: 30, durationInFrames: 100, frame: 0 });
  assert.deepEqual(box.children[0].props.style, { position: "absolute", left: 0, top: 25, width: 100, height: 50 });
  assert.ok(Math.abs((await getGifDurationInSeconds("a.png")) - 0.4) < 1e-6);
});

test("AnimatedImage: onError recibe el fallo; sin él, falla el render", async () => {
  resetEnv({ mediaRoot: dir });
  const errors = [];
  const render = (props) => new Root().render(h(AnimatedImage, { src: "nada.gif", ...props }), { width: 10, height: 10, fps: 30, durationInFrames: 10, frame: 0 });
  assert.deepEqual(await render({ onError: (e) => errors.push(e.message) }), []);
  assert.match(errors[0], /file not found: .*nada\.gif/);
  await assert.rejects(render(), /file not found/);
});

test("un vídeo congelado con <Freeze> es una imagen fija de ese momento", ffmpeg, async () => {
  execFileSync("ffmpeg", ["-v", "error", "-y", "-f", "lavfi", "-i", "color=c=black:s=64x64:r=30:d=1,format=gray,geq=lum='N*8'", "-c:v", "ffv1", join(dir, "v.mkv")]);
  resetEnv({ mediaRoot: dir });
  const [img] = await new Root().render(h(Freeze, { frame: 15 }, h(Video, { src: "v.mkv" })), { width: 64, height: 64, fps: 30, durationInFrames: 100, frame: 40 });
  assert.equal(img.type, "img");
  const [r] = execFileSync("ffmpeg", ["-v", "error", "-i", join(dir, img.props.src), "-pix_fmt", "rgb24", "-f", "rawvideo", "-"]);
  assert.ok(Math.abs(r - 120) <= 3, `gris ${r}`);
  assert.ok(existsSync(await videoStill(join(dir, "v.mkv"), 9)), "más allá del final queda el último");
});

test("Img con una data: URL y con un archivo", async () => {
  resetEnv({ mediaRoot: dir });
  const src = async (s) => (await new Root().render(h(Img, { src: s }), { width: 10, height: 10, fps: 30, durationInFrames: 1, frame: 0 }))[0].props.src;
  assert.match(await src(`data:image/png;base64,${PIXEL}`), /^cache\/\w+\.png$/);
  assert.equal(await src("/x/y.png"), "x/y.png");
  mkdirSync(join(dir, "z"), { recursive: true });
  writeFileSync(join(dir, "z/a.png"), "");
  assert.equal(await src(`file://${dir}/z/a.png`), "z/a.png");
});
