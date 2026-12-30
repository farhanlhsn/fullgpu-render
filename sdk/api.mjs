// API para renderizar desde JavaScript (`import { render, still, getCompositions } from "fullgpu-render"`); la CLI está hecha
// con ella. No escribe en stdout ni cierra el proceso: devuelve el resultado o lanza el error.
import { existsSync, mkdirSync, mkdtempSync, writeFileSync, readFileSync, chmodSync, realpathSync, rmSync } from "node:fs";
import { resolve, dirname, join, basename, extname } from "node:path";
import { homedir, tmpdir } from "node:os";
import { pathToFileURL, fileURLToPath } from "node:url";
import { parseColor } from "./animation.mjs";
import { bitmapStore } from "./bitmap.mjs";
import { isOlder, startEngine } from "./engine.mjs";
import { mediaPath } from "./media-cache.mjs";
import { videoOutput, withDefaults, partOf, stillOutput, parseFrames, frameList, sequenceFiles, outputSize } from "./output.mjs";
import { describeFields, reviveDates } from "./studio/fields.mjs";

const ROOT = resolve(fileURLToPath(import.meta.url), "../..");
const PACKAGE = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8"));

export const version = () => PACKAGE.version;

/** El repositorio de GitHub de un package.json, "dueño/nombre": en sus publicaciones está el motor. Un fork publica el suyo. */
export const repoOf = ({ repository }) => /([\w.-]+\/[\w.-]+?)(\.git)?$/.exec(repository?.url ?? repository)[1];
const REPO = repoOf(PACKAGE);

export function assetName(platform, arch) {
  if (arch === "x64" && platform === "win32") return "fullgpu-render-windows-x64.exe";
  if (arch === "x64" && platform === "linux") return "fullgpu-render-linux-x64";
  throw new Error(`No prebuilt engine for ${platform}-${arch}: fullgpu-render needs an NVIDIA GPU on Windows or Linux (x64)`);
}

export function binaryCandidates({ env, root, cache, platform, arch }) {
  const exe = platform === "win32" ? ".exe" : "";
  const list = [];
  if (env.FULLGPU_BIN) list.push(env.FULLGPU_BIN);
  list.push(`${root}/native/target/release/fullgpu-render${exe}`);
  list.push(`${cache}/${assetName(platform, arch)}`);
  return list;
}

export const releaseUrl = (version, asset) => `https://github.com/${REPO}/releases/download/v${version}/${asset}`;

export function cacheDir({ platform, env, home, version }) {
  const base = platform === "win32" ? env.LOCALAPPDATA ?? `${home}/AppData/Local` : env.XDG_CACHE_HOME ?? `${home}/.cache`;
  return `${base}/fullgpu-render/${version}`;
}

/** Error cuando no hay motor para esta versión: qué falta y cómo seguir. */
export function engineMissingMessage(version, status) {
  return `Could not download the engine for v${version} (HTTP ${status}): that release may not have binaries yet, or there is no network. Set FULLGPU_BIN to an engine binary, or build one from a checkout of the repository (npm run build)`;
}

/** Error cuando el motor no entiende a este código. `downloaded`: es el que se descarga con la versión `version`. */
export function olderEngine(exe, { downloaded, version }) {
  const what = `The engine ${exe} is older than this copy of fullgpu-render, which needs things that it does not have`;
  if (!downloaded) return `${what}. Build it again (npm run build)`;
  return `${what}: it is the one released with v${version}, and this copy has changes that are not released yet. Build the engine from a checkout of the repository (npm run build) and set FULLGPU_BIN to it, or use the released version: npm install --allow-git=root github:${REPO}#v${version}`;
}

/** El motor, que se descarga si no está. Con uno más viejo que este código, falla. */
export async function findBinary({ download = true } = {}) {
  const cache = cacheDir({ platform: process.platform, env: process.env, home: homedir(), version: version() });
  const candidates = binaryCandidates({ env: process.env, root: ROOT, cache, platform: process.platform, arch: process.arch });
  const found = candidates.find((p) => existsSync(p));
  const target = candidates.at(-1);
  const check = async (exe) => {
    if (await isOlder(exe)) throw Object.assign(new Error(olderEngine(exe, { downloaded: exe === target, version: version() })), { olderEngine: exe });
    return exe;
  };
  if (found) return check(found);
  if (!download) return undefined;
  const url = releaseUrl(version(), basename(target));
  console.error(`Downloading the engine (${basename(target)}) from ${url}`);
  const res = await fetch(url);
  if (!res.ok) throw new Error(engineMissingMessage(version(), res.status));
  mkdirSync(dirname(target), { recursive: true });
  writeFileSync(target, Buffer.from(await res.arrayBuffer()));
  if (process.platform !== "win32") chmodSync(target, 0o755);
  return check(target);
}

/** Carpeta desde la que se resuelven los medios: la indicada, public/ en proyectos React (como Remotion) o la actual. */
export function defaultMediaRoot({ mediaRoot, react, cwd, exists }) {
  if (mediaRoot) return resolve(cwd, mediaRoot);
  if (react && exists(join(cwd, "public"))) return join(resolve(cwd), "public");
  return resolve(cwd);
}

/**
 * La de un punto de entrada (`kind`: ver loadEntry). Es su ruta real: con enlaces simbólicos, "../" desde ella no llegaría a la caché
 * de medios.
 */
export function mediaRootFor({ entry, mediaRoot }, kind) {
  const dir = kind === "bundle" && !mediaRoot ? join(resolve(entry), "assets") : defaultMediaRoot({ mediaRoot, react: kind === "react", cwd: process.cwd(), exists: existsSync });
  return existsSync(dir) ? realpathSync(dir) : dir;
}

/** La composición pedida, o la única si no se indica id. */
export function pickComposition(comps, id) {
  const ids = comps.map((c) => c.id).join(", ") || "none";
  if (id == null) {
    if (comps.length === 1) return comps[0];
    throw new Error(`The entry registers several compositions, pass one of: ${ids}`);
  }
  const found = comps.find((c) => c.id === id);
  if (!found) throw new Error(`No composition "${id}" (found: ${ids})`);
  return found;
}

/** Una composición del SDK, con la misma forma que las de un proyecto React. */
export const sdkEntry = (c, id) => ({ kind: "sdk", comps: [{ id, width: c.width, height: c.height, fps: c.fps, durationInFrames: c.durationInFrames, comp: c }] });

/**
 * El módulo de un player.js. Es para una página, donde da igual la extensión; en Node, si el package.json de más arriba dice
 * "type": "commonjs", solo se puede leer una copia que acabe en .mjs, que sigue creyendo que está en su carpeta.
 */
async function importPlayer(code) {
  const url = pathToFileURL(code).href;
  try {
    return await import(url);
  } catch (e) {
    if (!(e instanceof SyntaxError)) throw e;
  }
  const copy = join(mkdtempSync(join(tmpdir(), "fullgpu-player-")), "player.mjs");
  try {
    writeFileSync(copy, readFileSync(code, "utf8").replaceAll("import.meta.url", JSON.stringify(url)));
    return await import(pathToFileURL(copy).href);
  } finally {
    rmSync(dirname(copy), { recursive: true, force: true });
  }
}

/** Si es una carpeta hecha con `fullgpu bundle`. */
export const isBundle = (path) => existsSync(join(path, "player.js"));

/**
 * Composiciones de un punto de entrada: una composición del SDK (.mjs), un proyecto Remotion empaquetado o una carpeta de
 * `fullgpu bundle`, cuyo player.js también se puede importar en Node y trae las entradas ya hechas (browser/player/compositions.mjs).
 * `mediaRoot` y `props`: los de quien lo pide, que un proyecto puede mirar al cargarse. `onCode`: ver loadProject en react/project.mjs.
 */
export async function loadEntry(entry, { mediaRoot, props, onCode = () => {} } = {}) {
  const file = resolve(entry);
  if (!existsSync(file)) throw new Error(`Entry file not found: ${entry}`);
  if (isBundle(file)) {
    const code = join(file, "player.js");
    onCode({ code, assets: [] });
    const { resetEnv, state } = await import("./react/env.mjs");
    resetEnv({ mediaRoot: mediaRootFor({ entry, mediaRoot }, "bundle"), inputProps: props });
    // Su platform.browser.mjs y su canvas.browser.mjs usan esto en lugar de lo del navegador, y su env.mjs, este mismo estado.
    globalThis[Symbol.for("fullgpu.env")] = state;
    globalThis[Symbol.for("fullgpu.platform")] = await import("./platform.mjs");
    globalThis[Symbol.for("fullgpu.canvas")] = await import("./react/canvas.mjs");
    return { kind: "bundle", comps: (await importPlayer(code)).compositions };
  }
  if (/\.m?js$/.test(file)) {
    let mod = null;
    try {
      mod = await import(pathToFileURL(file).href);
    } catch {
      mod = null; // un .js de Remotion importa "remotion": se empaqueta abajo
    }
    if (mod?.default?.render) return sdkEntry(mod.default, basename(file, extname(file)));
  }
  const { loadProject } = await import("./react/project.mjs");
  return { kind: "react", comps: await loadProject(file, { mediaRoot: mediaRootFor({ entry, mediaRoot }, "react"), inputProps: props, onCode }) };
}

/**
 * El proyecto React cargado y el fotograma que se está calculando son del módulo, no de cada render: de uno en uno. Da la
 * función que deja pasar al siguiente.
 */
let turn = Promise.resolve();
export async function takeTurn() {
  const before = turn;
  let release;
  turn = new Promise((resolve) => (release = resolve));
  await before;
  return release;
}

/** Las composiciones de un punto de entrada: [{ id, width, height, fps, durationInFrames }]. `publicDir` y `props`, como en render(). */
export async function getCompositions(entry, { publicDir, props } = {}) {
  const release = await takeTurn();
  const { comps } = await loadEntry(entry, { mediaRoot: publicDir, props }).finally(release);
  return comps.map(({ id, width, height, fps, durationInFrames }) => ({ id, width, height, fps, durationInFrames }));
}

export const estimateText = (specs) => specs.map((s) => s.text == null ? {} : ({ width: s.text.length * s.fontSize * 0.55, lines: 1, normalLineHeight: s.fontSize * 1.2, height: s.lineHeight ?? s.fontSize * 1.2, baseline: s.fontSize }));

/** Medidor de textos con el motor (o una estimación si falta y se tolera, con su aviso). */
export async function textMeasurer({ download, warnings }) {
  let exe = null;
  try {
    exe = await findBinary({ download: true });
  } catch (e) {
    if (download) throw e;
    warnings.add(`text sizes are estimated because the engine is not available, so line breaks may differ from the render (${e.message})`);
    return { measure: async (specs) => estimateText(specs), measureNow: estimateText, fontsNow: () => [], close: async () => {} };
  }
  const { startMeasurer } = await import("./react/measure.mjs");
  return startMeasurer(exe);
}

/** Lo que decide calculateMetadata() de una composición React: { info, props }, las props que hay que darle al componente. */
export async function withMetadata(from, props, signal = new AbortController().signal) {
  const info = { ...from };
  props = reviveDates(props, info.defaultProps, describeFields(info.schema));
  if (!info.calculateMetadata) return { info, props };
  const meta = await info.calculateMetadata({ defaultProps: info.defaultProps, props: { ...info.defaultProps, ...props }, abortSignal: signal, compositionId: info.id });
  Object.assign(info, Object.fromEntries(Object.entries(meta ?? {}).filter(([k, v]) => v != null && k !== "props")));
  return { info, props: meta?.props ?? props };
}

/** --width, --height, --fps y --duration: lo que se diga manda sobre la composición. */
function override(info, args) {
  for (const [option, key, whole] of [["width", "width", true], ["height", "height", true], ["fps", "fps", false], ["duration", "durationInFrames", true]]) {
    if (args[option] == null) continue;
    const v = Number(args[option]);
    if (!(v > 0) || (whole && !Number.isInteger(v))) throw new Error(`--${option} must be a ${whole ? "whole number" : "number"} greater than 0 (got ${args[option]})`);
    info[key] = v;
  }
}

/**
 * Quien hace las fotos de los <iframe> (pageCamera en pages.mjs, con esas opciones). No se carga hasta la primera. Con `refuse`, un mensaje, no
 * hace ninguna, y lo dice.
 */
function openPages({ refuse, ...options }) {
  let camera = null;
  let closed = false;
  return {
    async capture(spec) {
      if (refuse) return { notes: [refuse] };
      if (closed) throw new Error("the render is over");
      camera ??= import("./pages.mjs").then((m) => m.pageCamera(options));
      return (await camera).capture(spec);
    },
    async close() {
      closed = true;
      await (await camera)?.close();
    },
  };
}

/**
 * Prepara la composición a compilar. Si falta el motor se descarga; si no se puede, `download: false` (check) sigue
 * con los textos estimados en lugar de fallar. `loadFonts: false`: sin las fuentes del proyecto, para sacar solo el sonido.
 * `args.pages`: opciones de openPages().
 */
export async function prepare(args, { download, loadFonts = true }) {
  const { probeDuration, probeSize } = await import("./compose.mjs");
  const { sizeReader } = await import("./media-size.mjs");
  const { probeAhead } = await import("./probe.mjs");
  const { kind, comps } = args.composition ? sdkEntry(args.composition, args.compositionId ?? "composition") : await loadEntry(args.entry, args);
  const picked = pickComposition(comps, args.compositionId);
  const mediaRoot = mediaRootFor(args, kind);
  const warnings = new Set();
  const at = (src) => mediaPath(mediaRoot, src);
  const pages = openPages({ mediaRoot, ...args.pages });
  // Cancelar no espera a que cargue una página.
  args.signal?.addEventListener("abort", () => void pages.close(), { once: true });
  const react = { mediaRoot, pages, warn: (msg) => warnings.add(msg), sourceDuration: (src) => probeDuration(at(src)), sourceSize: sizeReader(mediaRoot, (src) => probeSize(at(src))), sourceAhead: (list) => probeAhead(list.map(at)) };
  /** Cierra el medidor al acabar, o ya si falla `fn(medidor)`, que da la composición. */
  const measured = async (fn) => {
    const { measure, measureNow, fontsNow, close } = await textMeasurer({ download, warnings });
    try {
      const comp = await fn({ measure, measureNow, fontsNow });
      return { comp, measure, done: async () => (comp.close?.(), await Promise.all([close(), pages.close()])) };
    } catch (e) {
      await close();
      throw e;
    }
  };
  if (kind === "bundle") {
    const info = { ...picked };
    let { comp, measure, done } = await measured((m) => info.open({ ...react, ...m, signal: args.signal, loadFonts, props: args.props, override: (own) => override(own, args) }));
    if (comp.info) Object.assign(info, comp.info);
    else {
      override(info, args);
      const { width, height, fps, durationInFrames } = info;
      comp = { ...comp, width, height, fps, durationInFrames };
    }
    return { info, comp, mediaRoot, warnings, measure: comp.measure ?? measure, done, react: info.kind === "react" };
  }
  if (kind === "sdk") {
    const info = { ...picked };
    override(info, args);
    const { width, height, fps, durationInFrames } = info;
    // Las composiciones del SDK casi nunca miden textos: el medidor solo arranca si hace falta.
    let m = null;
    const measure = async (specs) => (await (m ??= textMeasurer({ download, warnings }))).measure(specs);
    return { info, comp: { ...info.comp, width, height, fps, durationInFrames }, mediaRoot, warnings, measure, done: async () => (await m)?.close() };
  }

  const { projectFonts, reactComposition } = await import("./react/project.mjs");
  const { measurers } = await import("./react/composition.mjs");
  const { enter } = await import("./react/env.mjs");
  const help = { ...react, signal: args.signal, loadFonts };
  let info;
  const { comp, done } = await measured(async (m) => {
    const fonts = await projectFonts(picked, help);
    enter(measurers(m, fonts)); // calculateMetadata también puede medir textos
    const found = await withMetadata(picked, args.props, args.signal);
    ({ info } = found);
    override(info, args);
    return reactComposition(info, { ...help, ...m, props: found.props, fonts });
  });
  return { info, comp, mediaRoot, warnings, done, react: true };
}

/** Compila lo que devuelve prepare(). `tolerant`: un vídeo que falta o no se puede leer no lo para (`check` dice luego cuáles son). */
export async function compileWith(p, { tolerant, keepOpen, ...opts } = {}) {
  const { compile, probeSizeLater } = await import("./compose.mjs");
  try {
    return await compile(p.comp, { mediaRoot: p.mediaRoot, ...(tolerant && { probe: (src) => probeSizeLater(mediaPath(p.mediaRoot, src)).catch(() => ({ w: 1920, h: 1080 })) }), measure: p.measure, warn: (msg) => p.warnings.add(msg), ...opts });
  } finally {
    if (!keepOpen) await p.done();
  }
}

const seconds = (ms) => Math.round(ms) / 1000;

/** `out` no se pisa con overwrite: false. */
function guard(paths, overwrite) {
  const taken = overwrite === false && paths.find((p) => existsSync(resolve(p)));
  if (taken) throw new Error(`${taken} already exists and --no-overwrite was given`);
}

/** Cuenta el progreso a `onProgress`: { stage, renderedFrames, totalFrames, progress (0 a 1), fps, etaSeconds }. */
function progress(onProgress) {
  let start = null;
  let total = 0;
  return {
    begin(frames) {
      total = frames;
      onProgress?.({ stage: "rendering", renderedFrames: 0, totalFrames: total, progress: 0, fps: 0, etaSeconds: null });
    },
    at(frames) {
      start ??= { t: performance.now(), frames };
      const s = (performance.now() - start.t) / 1000;
      const fps = s > 0 ? (frames - start.frames) / s : 0;
      onProgress?.({ stage: "rendering", renderedFrames: frames, totalFrames: total, progress: total ? frames / total : 0, fps: Math.round(fps * 10) / 10, etaSeconds: fps > 0 ? Math.round(((total - frames) / fps) * 10) / 10 : null });
    },
    done: () => onProgress?.({ stage: "done", renderedFrames: total, totalFrames: total, progress: 1, fps: 0, etaSeconds: 0 }),
  };
}

/**
 * Lo común de render y still: abre el motor, compila y pinta. `plan` es la salida (output.mjs) y `choose(p)` da, con la
 * composición ya cargada, { spans, every, files }. Para renders por encargo (job.mjs), `options.inspect(parte)` ve cada parte del
 * layout antes que el motor y puede negarse con un error, y `options.onCode` es el de loadEntry().
 */
async function run(options, plan, out, choose) {
  const { signal, onProgress, onLog = () => {}, inspect } = options;
  signal?.throwIfAborted();
  const t0 = performance.now();
  if (!options.composition && !existsSync(resolve(options.entry ?? ""))) throw new Error(`Entry file not found: ${options.entry}`);
  const told = progress(onProgress);
  const soundOnly = plan.kind === "audio" || options.part === "audio";
  // El motor se abre ya: prepara la GPU mientras se carga el proyecto y pinta mientras se calcula el resto.
  const engine = startEngine(await findBinary(), { mode: soundOnly ? "--audio" : "--stream", attended: true, onLog, onFrames: told.at });
  const bitmaps = soundOnly ? null : bitmapStore();
  const abort = () => void engine.abort();
  signal?.addEventListener("abort", abort, { once: true });
  let release = () => {};
  try {
    if (!options.composition) release = await takeTurn();
    signal?.throwIfAborted();
    const p = await prepare(options, { download: true, loadFonts: !soundOnly });
    if (!p.react) release();
    if (plan.kind === "video" || plan.kind === "gif") plan = withDefaults(plan, options, out, p.info, (w) => p.warnings.add(w));
    if (options.part) plan = partOf(plan, options.part);
    let config;
    let spans;
    let every;
    try {
      signal?.throwIfAborted();
      let files;
      ({ spans, every = 1, files } = choose(p));
      const { scale = 1 } = options;
      const count = spans.reduce((n, [a, b]) => n + Math.floor((b - a) / every) + 1, 0);
      const fps = p.comp.fps / every;
      // Sin fondo (React) no se sabe si se quiere transparente; un fondo transparente escrito en el SDK, sí.
      const transparent = p.react ? "implicit" : parseColor(p.comp.background)[3] < 1 && "explicit";
      const partial = spans.length > 1 || spans[0][0] > 0 || spans[0][1] < p.comp.durationInFrames - 1;
      const output = plan.engine({ fps, seconds: count / fps, transparent, partial, files });
      const even = ["nv12", "p010le", "yuv420p10le", "yuva420p"].includes(output.pixels);
      const alpha = typeof plan.alpha === "function" ? plan.alpha(transparent) : plan.alpha;
      if (plan.kind === "gif" && fps > 50) p.warnings.add(`GIF players slow down files faster than 50 fps (this one is ${fps}): use --every-nth-frame`);
      config = { count, fps, output, alpha, size: outputSize(p.comp, scale, even), pixelFormat: plan.pixelFormat?.(transparent) };
      const { width, height } = config.size;
      if (plan.min && (width < plan.min[0] || height < plan.min[1])) throw new Error(`${plan.codec} needs a video of at least ${plan.min.join("x")} (this one is ${width}x${height})`);
    } catch (e) {
      await p.done();
      throw e;
    }
    for (const w of plan.warnings) p.warnings.add(w);
    told.begin(config.count);
    let compiled = 0;
    let silent = false;
    const sink = (part) => {
      inspect?.(part, p.mediaRoot);
      if (part.scene) return engine.write({ ...part, root: p.mediaRoot, out: resolve(out), output: config.output, attended: true, progress: !!onProgress });
      if (part.end && !plan.sound) part.audio = null;
      if (!soundOnly) return engine.write(part);
      if (part.frames) told.at((compiled += part.frames.length));
      if (part.end && !part.audio && !config.output.audio.silence) return void (silent = true);
      return part.end && engine.write({ audio: part.audio, end: true });
    };
    const { probeSize } = await import("./compose.mjs");
    const probe = async (src) => (inspect({ streams: [{ file: src }] }, p.mediaRoot), probeSize(mediaPath(p.mediaRoot, src)));
    const whole = !options.frames && every === 1 && spans.length === 1 && !config.partial && spans[0][0] === 0 && spans[0][1] === p.comp.durationInFrames - 1;
    await compileWith(p, { sink, bitmaps, signal: signal ?? new AbortController().signal, every, scale: options.scale ?? 1, size: config.size, alpha: config.alpha, loadFonts: !soundOnly, ...(inspect && { probe }), ...(!whole && { frames: spans }) });
    release();
    const compileMs = performance.now() - t0;
    if (silent) await engine.abort();
    const stats = silent ? {} : await engine.finish();
    for (const w of stats.warnings ?? []) p.warnings.add(w);
    told.done();
    return { p, plan, config, spans, compileMs, stats, silent, totalMs: performance.now() - t0 };
  } catch (e) {
    await engine.abort();
    signal?.throwIfAborted();
    throw e;
  } finally {
    release();
    bitmaps?.dispose();
    signal?.removeEventListener("abort", abort);
  }
}

const numbers = (o) => ({ ...o, scale: o.scale == null ? 1 : Number(o.scale), everyNthFrame: o.everyNthFrame == null ? 1 : Number(o.everyNthFrame) });

/**
 * Renderiza un vídeo, un GIF, solo el sonido o una carpeta de imágenes.
 *
 *   await render({ entry: "src/index.tsx", id: "Promo", out: "out/promo.mp4", props: { title: "Hola" }, onProgress, signal })
 *
 * `entry` (o `composition`, una del SDK), `id`, `out`, `props`, `publicDir`, `frames`, `scale`, `width`, `height`, `fps`, `duration`,
 * `overwrite` y las opciones de salida de la CLI en camelCase, con los nombres de renderMedia() de Remotion (`codec`, `crf`,
 * `videoBitrate`, `pixelFormat`, `proResProfile`, `audioCodec`, `loudness`, `muted`, `everyNthFrame`, `metadata`...). `captions` (un archivo o
 * un Caption[]) mete en él subtítulos de televisión, con `teletext` y `captionsLanguage`: ver subtitles.mjs. `onProgress` recibe
 * { stage, renderedFrames, totalFrames, progress, fps, etaSeconds }; con `signal` (AbortSignal) se cancela sin dejar nada a
 * medias. `onLog(línea)` recibe lo que dice el motor. Devuelve lo mismo que `fullgpu render --json`.
 *
 * Para repartir un vídeo entre varias máquinas (remote.mjs), `part: "video"` deja en `out` un MP4 sin sonido con la imagen de `frames`, y
 * `part: "audio"`, solo su sonido, tal como iría dentro de `out`; `container` dice en qué formato ha salido, o null si no suena nada.
 */
export async function render(options) {
  const o = numbers({ ...options, compositionId: options.id ?? options.compositionId, mediaRoot: options.publicDir ?? options.mediaRoot });
  if (!o.out) throw new Error("render needs `out`, the output file");
  let plan = videoOutput(o, o.out);
  const wanted = o.captions ?? o.teletext ?? o.captionsLanguage;
  const putCaptions = wanted == null ? null : await (await import("./subtitles.mjs")).captioner(o, { kind: plan.kind, codec: plan.codec, out: o.out });
  if (plan.kind !== "frames") guard([o.out, o.separateAudioTo].filter(Boolean), o.overwrite);
  let files;
  const ran = await run(o, plan, o.out, ({ comp }) => {
    const total = comp.durationInFrames;
    const { spans, images } = o.frames == null ? { spans: [[0, total - 1]] } : parseFrames(o.frames, total);
    if (images && plan.kind !== "frames") throw new Error("a list of single frames is a set of images: add --sequence and an output folder (or use `fullgpu still --frame 0,45,90`)");
    const every = o.everyNthFrame;
    if (plan.kind === "frames") {
      files = sequenceFiles(o.out, frameList(spans, every), plan.container, o.imageSequencePattern);
      guard(files, o.overwrite);
    }
    return { spans, every, files };
  });
  const { p, config, compileMs, stats, silent } = ran;
  let { totalMs } = ran;
  plan = ran.plan;
  let captions;
  if (putCaptions) {
    const t0 = performance.now();
    const { warnings, ...made } = await putCaptions({ spans: ran.spans, fps: p.comp.fps });
    captions = made;
    for (const w of warnings) p.warnings.add(w);
    totalMs += performance.now() - t0;
  }
  return {
    out: o.out,
    composition: p.info.id,
    codec: plan.codec,
    ...(config.pixelFormat && { pixelFormat: config.pixelFormat }),
    frames: config.count,
    durationSeconds: config.count / config.fps,
    ...config.size,
    fps: config.fps,
    ...(files && { files }),
    ...(captions && { captions }),
    ...(o.part && { part: o.part, container: silent ? null : plan.container }),
    ...(stats.loudness && { loudness: stats.loudness }),
    compileSeconds: seconds(compileMs),
    renderFps: Math.round(stats.fps ?? 0),
    totalSeconds: seconds(totalMs),
    warnings: [...p.warnings],
  };
}

/** Nombre de cada imagen de `still`: el indicado si es un solo fotograma; con varios, `nombre-<fotograma>.png`. */
export function stillPath(out, frame, many, ext = ".png") {
  if (!many) return out;
  return `${out.slice(0, out.length - extname(out).length)}-${frame}${extname(out) || ext}`;
}

/**
 * Saca uno o varios fotogramas como imágenes sin pérdida (PNG), JPEG o WebP: las opciones de render() que valen para una imagen y
 * `frame` (un número o una lista; los negativos cuentan desde el final), `imageFormat` y `jpegQuality`.
 */
export async function still(options) {
  const o = numbers({ ...options, compositionId: options.id ?? options.compositionId, mediaRoot: options.publicDir ?? options.mediaRoot });
  if (!o.out) throw new Error("still needs `out`, the image file");
  const plan = stillOutput(o, o.out);
  const asked = [o.frame ?? o.frames ?? 0].flat();
  const names = (frames) => frames.map((f) => stillPath(o.out, f, frames.length > 1, `.${plan.container}`));
  let frames;
  const { p, config } = await run({ ...o, frames: asked }, plan, o.out, ({ comp }) => {
    const total = comp.durationInFrames;
    frames = asked.map((f) => (f < 0 ? total + f : f));
    const bad = frames.findIndex((f) => !Number.isInteger(f) || f < 0 || f >= total);
    if (bad >= 0) throw new Error(`frame ${asked[bad]} is outside the composition (0-${total - 1})`);
    guard(names(frames), o.overwrite);
    return { spans: frames.map((f) => [f, f]), files: names(frames).map((f) => resolve(f)) };
  });
  return { composition: p.info.id, files: names(frames), frames, ...config.size, warnings: [...p.warnings] };
}

export { render as renderVideo, still as renderStill };
export { convertCaptions } from "./subtitles.mjs";
export { matchColor } from "./match.mjs";
export { scopes } from "./scopes.mjs";
export { detectScenes } from "./scenes.mjs";
export { stabilize } from "./stabilize.mjs";
export { reframe } from "./reframe.mjs";
export { speak } from "./speak.mjs";
export { exportTimeline } from "./timeline.mjs";
export { track } from "./track.mjs";
export { transcribe } from "./transcribe.mjs";
