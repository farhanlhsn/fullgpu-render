// Tests de la CLI `fullgpu`: argumentos, nombre del binario por plataforma, orden de búsqueda y diagnóstico.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join, resolve as resolvePath } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs, assetName, binaryCandidates, releaseUrl, repoOf, inspectFfmpeg, cacheDir, defaultMediaRoot, stillPath, pickComposition, checkLayout, engineMissingMessage, progressLine, missingOutputs } from "./cli.mjs";

test("parseArgs: render con composición, salida y carpeta de medios opcional", () => {
  assert.deepEqual(parseArgs(["render", "video.mjs", "out.mp4"]), { command: "render", entry: "video.mjs", compositionId: undefined, out: "out.mp4", mediaRoot: undefined, props: undefined, json: false });
  assert.equal(parseArgs(["render", "v.mjs", "o.mp4", "--media-root", "assets"]).mediaRoot, "assets");
  assert.equal(parseArgs(["doctor"]).command, "doctor");
  assert.equal(parseArgs(["doctor", "--json"]).json, true);
  assert.equal(parseArgs(["--version"]).command, "version");
  assert.equal(parseArgs([]).command, "help");
  assert.equal(parseArgs(["--help"]).command, "help");
  for (const cmd of ["render", "still", "studio", "compositions", "check", "doctor"]) assert.equal(parseArgs([cmd, "--help"]).command, "help", cmd);
  assert.throws(() => parseArgs(["render", "only-one.mjs"]), /output/);
  assert.throws(() => parseArgs(["render", "a", "b", "c", "d"]), /output/);
  assert.throws(() => parseArgs(["fly"]), /Unknown command/);
});

test("assetName: un binario por sistema y arquitectura soportados", () => {
  assert.equal(assetName("win32", "x64"), "fullgpu-render-windows-x64.exe");
  assert.equal(assetName("linux", "x64"), "fullgpu-render-linux-x64");
  assert.throws(() => assetName("darwin", "arm64"), /NVIDIA/);
});

test("binaryCandidates: variable de entorno, compilación local y caché, en ese orden", () => {
  const c = binaryCandidates({ env: { FULLGPU_BIN: "C:/x/mine.exe" }, root: "/repo", cache: "/cache/0.3.0", platform: "win32", arch: "x64" });
  assert.deepEqual(c, [
    "C:/x/mine.exe",
    "/repo/native/target/release/fullgpu-render.exe",
    "/cache/0.3.0/fullgpu-render-windows-x64.exe",
  ]);
  const l = binaryCandidates({ env: {}, root: "/repo", cache: "/c", platform: "linux", arch: "x64" });
  assert.equal(l[0], "/repo/native/target/release/fullgpu-render");
});

test("releaseUrl apunta al binario de la versión publicada", () => {
  assert.equal(
    releaseUrl("0.3.0", "fullgpu-render-linux-x64"),
    `https://github.com/${repoOf(JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")))}/releases/download/v0.3.0/fullgpu-render-linux-x64`,
  );
});

test("repoOf: el motor se descarga del repositorio del que es el paquete, también en un fork", () => {
  assert.equal(repoOf({ repository: "github:otra/copia" }), "otra/copia");
  assert.equal(repoOf({ repository: { type: "git", url: "git+https://github.com/otra/copia.git" } }), "otra/copia");
});

test("cacheDir: LOCALAPPDATA en Windows, XDG_CACHE_HOME o ~/.cache en Linux", () => {
  assert.equal(cacheDir({ platform: "win32", env: { LOCALAPPDATA: "C:/L" }, home: "C:/U", version: "1.0.0" }), "C:/L/fullgpu-render/1.0.0");
  assert.equal(cacheDir({ platform: "linux", env: { XDG_CACHE_HOME: "/x" }, home: "/h", version: "1.0.0" }), "/x/fullgpu-render/1.0.0");
  assert.equal(cacheDir({ platform: "linux", env: {}, home: "/h", version: "1.0.0" }), "/h/.cache/fullgpu-render/1.0.0");
});

test("inspectFfmpeg detecta NVENC y CUDA en la salida de ffmpeg", () => {
  const encoders = " V....D h264_nvenc           NVIDIA NVENC H.264 encoder (codec h264)\n V....D libx264 ...";
  const hwaccels = "Hardware acceleration methods:\ncuda\nd3d11va\n";
  assert.deepEqual(inspectFfmpeg(encoders, hwaccels), { nvenc: true, cuda: true });
  assert.deepEqual(inspectFfmpeg(" V..... libx264", "Hardware acceleration methods:\nvaapi\n"), { nvenc: false, cuda: false });
});

test("missingOutputs: los formatos que ese ffmpeg no puede hacer", () => {
  const all = ["hevc_nvenc", "av1_nvenc", "libvpx", "libvpx-vp9", "prores_ks", "dnxhd", "libmp3lame", "libopus", "libwebp"].map((e) => ` V....D ${e}   x`);
  assert.deepEqual(missingOutputs(all.join("\n")), []);
  assert.deepEqual(missingOutputs(all.filter((l) => !/libvpx |av1/.test(l)).join("\n")), ["av1 (av1_nvenc)", "vp8 (libvpx)"]);
});

test("parseArgs: proyecto React/Remotion con id de composición, props JSON y carpeta public", () => {
  assert.deepEqual(parseArgs(["render", "src/index.tsx", "Bench", "out.mp4", "--json"]), {
    command: "render", entry: "src/index.tsx", compositionId: "Bench", out: "out.mp4", mediaRoot: undefined, props: undefined, json: true,
  });
  const a = parseArgs(["render", "src/index.tsx", "Title", "o.mp4", "--props", '{"title":"Hola"}', "--public-dir", "public"]);
  assert.deepEqual(a.props, { title: "Hola" });
  assert.equal(a.mediaRoot, "public");
  assert.throws(() => parseArgs(["render", "i.tsx", "T", "o.mp4", "--props", "{no"]), /--props/);
});

test("defaultMediaRoot: --media-root si se da; si no, public/ del proyecto (como Remotion) o la carpeta actual", () => {
  assert.equal(defaultMediaRoot({ mediaRoot: "assets", react: true, cwd: "/p", exists: () => true }), resolvePath("/p", "assets"));
  assert.equal(defaultMediaRoot({ react: true, cwd: "/p", exists: (d) => d.endsWith("public") }), resolvePath("/p", "public"));
  assert.equal(defaultMediaRoot({ react: true, cwd: "/p", exists: () => false }), resolvePath("/p"));
  assert.equal(defaultMediaRoot({ react: false, cwd: "/p", exists: () => true }), resolvePath("/p"));
});

test("parseArgs: still con uno o varios fotogramas, compositions y check", () => {
  const a = parseArgs(["still", "src/index.tsx", "Promo", "shot.png", "--frame", "0,45,90"]);
  assert.deepEqual([a.command, a.entry, a.compositionId, a.out, a.frames], ["still", "src/index.tsx", "Promo", "shot.png", [0, 45, 90]]);
  assert.deepEqual(parseArgs(["still", "v.mjs", "shot.png"]).frames, [0]);
  assert.throws(() => parseArgs(["still", "v.mjs", "s.png", "--frame", "x"]), /--frame/);
  assert.throws(() => parseArgs(["still", "v.mjs"]), /output/);
  assert.deepEqual(parseArgs(["compositions", "src/index.tsx", "--json"]), { command: "compositions", entry: "src/index.tsx", json: true });
  const c = parseArgs(["check", "src/index.tsx", "Promo", "--public-dir", "public"]);
  assert.deepEqual([c.command, c.entry, c.compositionId, c.mediaRoot, c.json], ["check", "src/index.tsx", "Promo", "public", false]);
  assert.equal(parseArgs(["check", "v.mjs"]).compositionId, undefined);
  assert.throws(() => parseArgs(["compositions"]), /entry/);
});

test("stillPath: un fotograma usa el nombre tal cual; varios llevan el número", () => {
  assert.equal(stillPath("out/shot.png", 45, false), "out/shot.png");
  assert.equal(stillPath("out/shot.png", 45, true), "out/shot-45.png");
  assert.equal(stillPath("shot", 3, true), "shot-3.png");
});

test("pickComposition: por id, la única si no se da id, y error con las disponibles", () => {
  const comps = [{ id: "A" }, { id: "B" }];
  assert.equal(pickComposition(comps, "B").id, "B");
  assert.equal(pickComposition([{ id: "Solo" }], undefined).id, "Solo");
  assert.throws(() => pickComposition(comps, undefined), /A, B/);
  assert.throws(() => pickComposition(comps, "C"), /No composition "C".*A, B/);
});

test("checkLayout busca las fuentes descargadas en su ruta absoluta, y los medios desde su carpeta", () => {
  const layout = { streams: [{ file: "/clip.mp4" }], images: [], audio: null, fonts: [{ file: "/cache/a.font" }, { file: "b.woff2" }, { local: "Arial" }], frames: [{ draws: [] }] };
  const asked = [];
  checkLayout(layout, { exists: (f) => asked.push(f), mediaRoot: "/m" });
  assert.deepEqual(asked, [join("/m", "clip.mp4"), "/cache/a.font", join("/m", "b.woff2")]);
});

test("checkLayout: medios que faltan y dibujos del fotograma que más lleva, sin límite", () => {
  const layout = {
    streams: [{ file: "clip.mp4" }],
    images: [{ file: "logo.png" }],
    audio: { file: "voz.mp3", clips: [{}, { file: "musica.mp3" }] },
    frames: [{ draws: Array(3).fill({ kind: "shape" }) }, { draws: Array(600).fill({ kind: "shape" }) }],
  };
  const r = checkLayout(layout, { exists: (f) => f.endsWith("clip.mp4"), mediaRoot: "/m" });
  assert.deepEqual(r.missing, ["logo.png", "voz.mp3", "musica.mp3"]);
  assert.equal(r.maxDraws, 600);
  const nested = { ...layout, frames: [{ draws: [{ kind: "group", blur: 2, opacity: 1, draws: Array(10).fill({ kind: "shape" }) }] }] };
  assert.equal(checkLayout(nested, { exists: () => true, mediaRoot: "m" }).maxDraws, 13, "cuenta lo de dentro de los grupos");
  assert.equal(r.errors.length, 3, "muchos dibujos no son un error");
  assert.deepEqual(checkLayout({ streams: [], images: [], audio: null, frames: [{ draws: [] }] }, { exists: () => true, mediaRoot: "/m" }).errors, []);
});

test("check mira los medios sin renderizar: lo que no se puede leer es un error y lo demás, un aviso", { skip: spawnSync("ffmpeg", ["-version"]).error ? "sin ffmpeg" : false }, async () => {
  const { mkdtempSync, writeFileSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { fileURLToPath } = await import("node:url");
  const dir = mkdtempSync(join(tmpdir(), "fullgpu-check-"));
  const wav = Buffer.alloc(44 + 8000);
  wav.write("RIFF\x24\x1f\0\0WAVEfmt \x10\0\0\0\x01\0\x01\0", "latin1");
  wav.writeUInt32LE(8000, 24);
  wav.writeUInt32LE(16000, 28);
  wav.write("\x02\0\x10\0data\x40\x1f\0\0", 32, "latin1");
  writeFileSync(join(dir, "voz.wav"), wav);
  writeFileSync(join(dir, "roto.mp4"), "no es un vídeo");
  const run = (...files) => {
    const sdk = new URL("./index.mjs", import.meta.url).href;
    writeFileSync(join(dir, "v.mjs"), `import { composition, video } from ${JSON.stringify(sdk)};
export default composition({ width: 64, height: 36, fps: 10, durationInFrames: 5 }, () => ${JSON.stringify(files)}.map((src) => video({ src, x: 0, y: 0, width: 64, height: 36, volume: 1 })));`);
    const r = spawnSync(process.execPath, [fileURLToPath(new URL("./cli.mjs", import.meta.url)), "check", join(dir, "v.mjs"), "--public-dir", dir, "--json"], { encoding: "utf8" });
    return { status: r.status, ...JSON.parse(r.stdout) };
  };
  const fine = run("voz.wav");
  assert.deepEqual([fine.status, fine.errors, fine.warnings], [0, [], ["voz.wav has no video track, so it shows nothing"]]);
  const bad = run("roto.mp4", "voz.wav", "no-esta.mp4");
  assert.deepEqual([bad.status, bad.missing, bad.warnings.length], [1, ["no-esta.mp4"], 1]);
  assert.match(bad.errors.join("\n"), /^missing media: no-esta\.mp4 .*\ncould not read roto\.mp4: Invalid data found/);
  // Uno que falta y no dice su tamaño no mide nada.
  writeFileSync(join(dir, "v.tsx"), `import { AbsoluteFill, Composition, OffthreadVideo, registerRoot, staticFile } from "remotion";
const V = () => <AbsoluteFill><OffthreadVideo src={staticFile("no-esta.mp4")} /></AbsoluteFill>;
registerRoot(() => <Composition id="V" component={V} width={64} height={36} fps={10} durationInFrames={5} />);`);
  const unsized = spawnSync(process.execPath, [fileURLToPath(new URL("./cli.mjs", import.meta.url)), "check", join(dir, "v.tsx"), "--public-dir", dir, "--json"], { encoding: "utf8" });
  assert.deepEqual([unsized.status, JSON.parse(unsized.stdout).missing], [1, ["no-esta.mp4"]]);
});

test("check y doctor: un <iframe> necesita un navegador; no lo lanzan, pero dicen si falta", { skip: process.platform === "win32" && "necesita ejecutar un script" }, async () => {
  const { mkdtempSync, writeFileSync, existsSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { fileURLToPath } = await import("node:url");
  const dir = mkdtempSync(join(tmpdir(), "fullgpu-iframe-"));
  const [browser, launched] = [join(dir, "chrome"), join(dir, "launched")];
  writeFileSync(browser, `#!/bin/sh\ntouch '${launched}'\nexit 1\n`, { mode: 0o755 });
  writeFileSync(join(dir, "page.html"), "<p>hola");
  const run = (FULLGPU_CHROME, ...args) => JSON.parse(spawnSync(process.execPath, [fileURLToPath(new URL("./cli.mjs", import.meta.url)), ...args, "--json"], { encoding: "utf8", env: { ...process.env, FULLGPU_CHROME } }).stdout);
  const check = (src, chrome) => {
    writeFileSync(join(dir, "v.jsx"), `import { Composition, registerRoot, IFrame, staticFile } from "remotion";
registerRoot(() => <Composition id="C" component={() => <IFrame src={staticFile("${src}")} />} width={100} height={50} fps={30} durationInFrames={2} />);`);
    // Sin motor (el de una versión que aún no se ha publicado) hay otro aviso, que no es de esto.
    return run(chrome, "check", join(dir, "v.jsx"), "--public-dir", dir).warnings.filter((w) => !w.startsWith("text sizes are estimated"));
  };
  assert.deepEqual(check("page.html", browser), []);
  assert.match(check("nada.html", browser).join("\n"), /^<iframe>: nada\.html is not found in the media folder [^\n]*$/);
  assert.match(check("page.html", join(dir, "no-hay")).join("\n"), /^<iframe>: it needs a browser to draw the page, and FULLGPU_CHROME is [^\n]*$/);
  const line = (chrome) => run(chrome, "doctor").checks.find((c) => /browser/i.test(c.label));
  assert.deepEqual([line(browser).ok, line(browser).optional], [true, true]);
  assert.match(line(browser).label, /Browser for <iframe>: .*chrome$/);
  assert.deepEqual([line(join(dir, "no-hay")).ok, line(join(dir, "no-hay")).optional], [false, true]);
  assert.equal(existsSync(launched), false);
});

test("doctor dice qué modelos faltan por descargar, y cuánto ocupan", async () => {
  const { mkdtempSync, mkdirSync, writeFileSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { fileURLToPath } = await import("node:url");
  const { cacheFolder, whisperFolder } = await import("./whisper.mjs");
  const dir = mkdtempSync(join(tmpdir(), "fullgpu-models-"));
  const env = { ...process.env, XDG_CACHE_HOME: dir, LOCALAPPDATA: dir };
  const doctor = () => JSON.parse(spawnSync(process.execPath, [fileURLToPath(new URL("./cli.mjs", import.meta.url)), "doctor", "--json"], { encoding: "utf8", env }).stdout).checks.find((c) => /models/i.test(c.label));
  assert.ok(cacheFolder({ env }).startsWith(dir));
  assert.deepEqual([doctor().ok, doctor().optional, doctor().label], [false, true, "Models to download: transcribe (575 MB), speak (4148 MB), reframe (3.9 MB), track (0.2 MB)"]);
  const { models } = whisperFolder({ env });
  mkdirSync(models, { recursive: true });
  writeFileSync(join(models, "face_detection_yunet_2023mar.onnx"), "x");
  assert.match(doctor().label, /reframe \(3\.7 MB\)$/);
});

test("la CLI arranca también a través de un enlace simbólico (npm link, instalación local, pnpm)", async () => {
  const { mkdtempSync, symlinkSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { fileURLToPath } = await import("node:url");
  const link = join(mkdtempSync(join(tmpdir(), "fullgpu-link-")), "sdk");
  symlinkSync(fileURLToPath(new URL(".", import.meta.url)), link, "junction");
  const r = spawnSync(process.execPath, [join(link, "cli.mjs"), "--version"], { encoding: "utf8" });
  assert.match(r.stdout, /^\d+\.\d+\.\d+/, `stdout: ${JSON.stringify(r.stdout)} stderr: ${r.stderr}`);
});

test("doctor avisa de un motor más viejo que la CLI", { skip: process.platform === "win32" && "necesita ejecutar un script" }, async () => {
  const { mkdtempSync, writeFileSync, chmodSync } = await import("node:fs");
  const file = join(mkdtempSync(join((await import("node:os")).tmpdir(), "fullgpu-doctor-")), "engine");
  writeFileSync(file, "#!/bin/sh\necho 'Error: usage: fullgpu-render <layout.json> <media root> <out.mp4>' >&2\nexit 1\n");
  chmodSync(file, 0o755);
  const r = spawnSync(process.execPath, [fileURLToPath(new URL("./cli.mjs", import.meta.url)), "doctor", "--json"], { encoding: "utf8", env: { ...process.env, FULLGPU_BIN: file } });
  const check = JSON.parse(r.stdout).checks.find((c) => /^Engine/.test(c.label));
  assert.deepEqual([check.ok, check.optional, check.label], [false, false, `Engine: ${file} is too old`]);
  assert.match(check.fix, /is older than this copy of fullgpu-render/);
  assert.equal(r.status, 1);
});

test("engineMissingMessage explica cómo seguir cuando no hay binario para la versión", () => {
  const m = engineMissingMessage("0.9.0", 404);
  assert.match(m, /v0\.9\.0/);
  assert.match(m, /FULLGPU_BIN/);
});

test("parseArgs entiende studio y su alias preview", () => {
  assert.deepEqual(parseArgs(["studio", "src/index.tsx"]), { command: "studio", entry: "src/index.tsx", mediaRoot: undefined, props: undefined, port: 0, open: true });
  assert.deepEqual(parseArgs(["preview", "a.mjs", "--no-open", "--port", "4000", "--public-dir", "p", "--props", '{"a":1}']), { command: "studio", entry: "a.mjs", mediaRoot: "p", props: { a: 1 }, port: 4000, open: false });
  assert.equal(parseArgs(["studio", "a.mjs", "--port=4000"]).port, 4000);
  for (const bad of [["--port", "x"], ["--port"], ["--port="]]) assert.throws(() => parseArgs(["studio", "a.mjs", ...bad]), /--port takes a port number/);
  assert.throws(() => parseArgs(["studio"]), /entry file/);
});

test("parseArgs: opciones de salida con los nombres de Remotion, separadas o con =", () => {
  const a = parseArgs(["render", "a.mjs", "o.webm", "--codec=vp9", "--crf", "30", "--muted", "--overwrite=false", "--metadata", "title=Hola = tú", "--metadata=x=1", "--frames=0-9", "--gop-size", "12"]);
  assert.deepEqual([a.out, a.codec, a.crf, a.muted, a.overwrite, a.metadata, a.frames, a.gop], ["o.webm", "vp9", "30", true, false, { title: "Hola = tú", x: "1" }, "0-9", "12"]);
  assert.equal(parseArgs(["render", "a.mjs", "o.mp4", "--no-overwrite"]).overwrite, false);
  assert.equal(parseArgs(["render", "a.mjs", "o.mp4", "--quiet"]).log, "error");
  assert.deepEqual(parseArgs(["still", "a.mjs", "o.png", "--frame", "-1"]).frames, [-1]);
});

test("parseArgs: lo que no existe es un error; lo de Remotion sin sentido aquí se acepta y se dice", () => {
  assert.throws(() => parseArgs(["render", "a.mjs", "o.mp4", "--codek", "vp9"]), /Unknown option: --codek/);
  assert.throws(() => parseArgs(["render", "a.mjs", "o.mp4", "--crf"]), /--crf needs a value/);
  assert.throws(() => parseArgs(["render", "a.mjs", "o.mp4", "--muted=quizá"]), /is a switch/);
  assert.throws(() => parseArgs(["render", "a.mjs", "o.mp4", "--metadata", "x"]), /key=value/);
  assert.throws(() => parseArgs(["render", "a.mjs", "o.mp4", "--log", "todo"]), /--log must be one of/);
  const a = parseArgs(["render", "a.mjs", "o.mp4", "--gl", "angle", "--concurrency=4", "--disable-web-security"]);
  assert.deepEqual([a.out, a.ignored], ["o.mp4", ["--gl", "--disable-web-security"]]);
});

test("parseArgs: --props también es la ruta de un archivo JSON", async () => {
  const { mkdtempSync, writeFileSync, rmSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const dir = mkdtempSync(join(tmpdir(), "fullgpu-props-"));
  try {
    writeFileSync(join(dir, "p.json"), '{"a":[1]}');
    writeFileSync(join(dir, "mal.json"), "{");
    assert.deepEqual(parseArgs(["render", "a.tsx", "o.mp4", "--props", join(dir, "p.json")]).props, { a: [1] });
    assert.throws(() => parseArgs(["render", "a.tsx", "o.mp4", "--props", join(dir, "mal.json")]), /mal\.json is not valid JSON/);
    assert.throws(() => parseArgs(["render", "a.tsx", "o.mp4", "--props", join(dir, "nada.json")]), /valid JSON or the path of a JSON file/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("progressLine: fotogramas hechos, velocidad y lo que falta", () => {
  assert.equal(progressLine({ stage: "rendering", renderedFrames: 30, totalFrames: 60, progress: 0.5, fps: 120.4, etaSeconds: 0.3 }), "████████████░░░░░░░░░░░░ 30/60 frames  120 fps, 1 s left");
  assert.match(progressLine({ stage: "rendering", renderedFrames: 1, totalFrames: 60, progress: 0, fps: 1, etaSeconds: 130 }), /2 min 10 s left/);
  assert.match(progressLine({ stage: "rendering", renderedFrames: 60, totalFrames: 60, progress: 1, fps: 1, etaSeconds: 0 }), /finishing/);
});
