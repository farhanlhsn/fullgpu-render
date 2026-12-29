// Hilo que carga el proyecto y calcula sus fotogramas para el Studio. Cada recarga estrena hilo: los módulos se leen de nuevo, y lo que
// el código del proyecto haga mal (un bucle sin fin, process.exit) no se lleva por delante al servidor.
//
// Recibe { id, do, ... } y contesta { id, ok } o { id, error }. Por su cuenta manda { event, ... }: "inputs" (archivos de los que
// sale el proyecto), "media" (los que usan sus fotogramas), "ready", "failed", "tracks", "pass" (repaso de toda la composición: avisos,
// sonido), "measure" (textos por medir) y "capture" (páginas de <iframe> por fotografiar).
import { existsSync, rmSync } from "node:fs";
import { basename, extname, isAbsolute, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { parentPort, workerData } from "node:worker_threads";
import { parseColor } from "../animation.mjs";
import { pickComposition, sdkEntry, withMetadata } from "../api.mjs";
import { bitmapStore } from "../bitmap.mjs";
import { compile, drawCount, probeDuration, probeSize, probeSizeLater } from "../compose.mjs";
import { FontBook } from "../fonts.mjs";
import { sizeReader } from "../media-size.mjs";
import { checkMedia, probeAhead, stampOf } from "../probe.mjs";
import { measurers } from "../react/composition.mjs";
import * as env from "../react/env.mjs";
import { syncMeasurer } from "../react/measure.mjs";
import { describeError } from "./errors.mjs";
import { describeFields } from "./fields.mjs";
import { alongTimes, packFrame, ramps, soundWindow, streamId } from "./frame.mjs";
import { sdkTracks, tracks } from "./timeline.mjs";

process.setSourceMapsEnabled(true);
const { entry, props: inputProps, mediaRoot: roots, exe, bitmaps: keep, pages: camera, patience } = workerData;
const MAX_DRAWS = 512; // gpu.rs
const KEEP = 600; // fotogramas calculados que se guardan por composición
const AHEAD = 45; // los que se calculan por delante mientras se reproduce
const DOWNLOAD = 10_000; // ms para cada fuente de la web: varias seguidas no pueden parecer un bucle sin fin (compiler.mjs)

const post = (m) => parentPort.postMessage(m);
setInterval(post, patience / 5, { event: "alive" }).unref(); // esperar a algo (delayRender, una descarga) no es un bucle sin fin
const tick = () => new Promise((r) => setImmediate(r));

// ---------- Textos: los mide el servidor, que recuerda lo ya medido entre recargas ----------

let asked = 0;
const measuring = new Map();
const request = (m) =>
  new Promise((ok, bad) => {
    measuring.set(++asked, { ok, bad });
    post({ ...m, ask: asked });
  });
const ask = (specs, fonts) => request({ event: "measure", specs, fonts });
// Las páginas de los <iframe> también: el navegador es suyo, y sigue abierto entre recargas.
const pages = camera && {
  capture(spec) {
    const file = spec.srcDoc == null && !/^([a-z][\w+.-]*:|\/\/)/i.test(spec.src) && pathOf(spec.src.replace(/[?#].*$/, ""));
    if (file && existsSync(file)) post({ event: "media", files: [file] });
    return request({ event: "capture", spec });
  },
};

/** `measure` para los textos de un FontBook. Con cada petición van todas las fuentes que hay que conocer: quien mide puede ser nuevo. */
function ruler(book) {
  const known = new Map();
  return async (specs) => {
    for (const s of specs) if (s.fonts) known.set(JSON.stringify(s), s);
    const rest = specs.filter((s) => !s.fonts);
    const results = rest.length ? await ask(rest, { key: book.key(stamp), fonts: [...known.values()] }) : [];
    let i = 0;
    return specs.map((s) => (s.fonts ? {} : results[i++]));
  };
}

// measureText() y los textos que pinta el proyecto en un lienzo no pueden esperar: los mide otro motor, con este hilo parado.
const sync = exe ? syncMeasurer(exe) : null;
const meters = sync && { measureNow: (specs, book) => sync.ask({ specs }, book), fontsNow: (specs, book) => sync.ask({ need: specs }, book) };
/** Desde ahora, el proyecto mide con las fuentes de `book` y sus avisos van a `warn`. */
const listen = (book, warn) => env.enter({ mediaRoot, warn, ...(meters && measurers(meters, book)) });

// ---------- Archivos ----------

let mediaRoot = roots.react; // se sabe cuál es al cargar
const once = (fn) => {
  const known = new Map();
  return (k) => (known.has(k) ? known.get(k) : known.set(k, fn(k)).get(k));
};
const pathOf = (file) => (isAbsolute(file) && existsSync(file) ? file : join(mediaRoot, file));
const stamp = once((file) => stampOf(pathOf(file)));
// Un vídeo que no está se avisa por su nombre al pedir el fotograma, como `check`: aquí no puede romper el resto.
const probe = once(async (src) => {
  if (!existsSync(pathOf(src))) return { w: 1920, h: 1080 };
  try {
    return await probeSizeLater(pathOf(src));
  } catch {
    throw new Error(`could not read ${src} as a video`);
  }
});
/** Archivos que usan los fotogramas, para vigilarlos. */
const used = new Set();
let natural;
/** Tamaño natural de una imagen o un vídeo. Cambia con el archivo, y entonces este hilo ya es otro. */
const sizeOf = (src) => {
  if (!src.startsWith("data:")) used.add(src);
  return (natural ??= sizeReader(mediaRoot, (f) => probeSize(pathOf(f))))(src);
};
const sourceDuration = once((src) => probeDuration(pathOf(src)));
const missing = (files) => files.filter((f) => stamp(f) == null).map((f) => `missing media: ${f} (looked in ${mediaRoot}; point --public-dir at the folder that has it)`);

// ---------- Carga ----------

let comps = [];
let kind = "react";

async function load() {
  const file = resolve(entry);
  if (!existsSync(file)) throw new Error(`Entry file not found: ${entry}`);
  const inputs = (list) => post({ event: "inputs", files: [...new Set([file, ...list.map((f) => resolve(f)).filter((f) => existsSync(f))])] });
  if (/\.m?js$/.test(file)) {
    // Una composición del SDK se carga tal cual. esbuild solo dice de qué archivos sale y señala mejor los errores de sintaxis.
    const { build } = await import("esbuild");
    const { metafile } = await build({ entryPoints: [file], bundle: true, write: false, metafile: true, platform: "node", format: "esm", packages: "external", logLevel: "silent" });
    inputs(Object.keys(metafile.inputs));
    const uses = Object.values(metafile.inputs).flatMap((i) => i.imports.map((x) => x.path));
    if (!uses.some((p) => /^(react|remotion)$/.test(p))) {
      const mod = await import(pathToFileURL(file).href);
      const c = mod.default;
      if (!c?.render) throw new Error(`${basename(file)} has no composition: it must \`export default composition(...)\`, or be a Remotion entry that calls registerRoot()`);
      ({ kind, comps } = sdkEntry(c, basename(file, extname(file))));
      mediaRoot = roots.sdk;
      return;
    }
  }
  const { loadProject } = await import("../react/project.mjs");
  let bundle = [];
  const onBuild = (list, outputs) => {
    bundle = outputs;
    inputs(list);
  };
  try {
    comps = await loadProject(file, { mediaRoot, inputProps, sourcemap: true, onBuild });
  } finally {
    for (const f of bundle) rmSync(f, { force: true });
  }
}

const plain = (v) => {
  try {
    return JSON.parse(JSON.stringify(v ?? {}));
  } catch {
    return {}; // con referencias circulares no se puede enseñar
  }
};

// ---------- Composiciones preparadas: una por id y props ----------

const prepared = new Map();

async function select({ comp: id, props }) {
  const key = JSON.stringify([id, props ?? null]);
  const found = prepared.get(key);
  if (found) return enter(found);
  const picked = pickComposition(comps, id);
  const warnings = new Map(); // aviso -> componentes que lo dan
  const warn = (m, component) => {
    if (!warnings.has(m)) warnings.set(m, new Set());
    if (component) warnings.get(m).add(component);
  };
  const authors = new Map(); // vídeo -> componente que lo ha escrito
  const sourceAhead = (srcs, by) => {
    for (const [src, who] of by) authors.set(src, who);
    return probeAhead(srcs.map(pathOf));
  };
  const { projectFonts, reactComposition } = kind === "react" ? await import("../react/project.mjs") : {};
  const book = kind === "react" ? await projectFonts(picked, { mediaRoot, warn, timeout: DOWNLOAD }) : new FontBook({ mediaRoot, timeout: DOWNLOAD, warn });
  if (kind === "react") listen(book, warn); // calculateMetadata también puede medir textos
  const { info, props: own } = await withMetadata(picked, props);
  for (const k of ["width", "height", "fps", "durationInFrames"]) {
    if (!(Number.isFinite(info[k]) && info[k] > 0)) throw new Error(`${id} has no valid ${k} (got ${info[k]}): set it on <Composition> or return it from calculateMetadata`);
  }
  const list = tracks(info.durationInFrames);
  const measure = ruler(book);
  if (kind === "sdk") for (const f of info.comp.fonts ?? []) book.add(f);
  // Dos copias: los componentes guardan su estado de un fotograma al siguiente, y el repaso va por su cuenta.
  const react = kind === "react" && reactComposition(info, { props: own, mediaRoot, measure, ...meters, pages, warn, sourceDuration, sourceSize: sizeOf, sourceAhead, fonts: book });
  const make = (track) => {
    if (react) return inTurn(track ? react.again({ track }) : react);
    const c = { ...info.comp, fonts: book, measure: book.wrap(measure) };
    if (!track) return inTurn(c);
    const render = async (ctx) => {
      const tree = await c.render(ctx);
      sdkTracks(tree, { frame: ctx.frame, fps: ctx.fps, track });
      return tree;
    };
    return inTurn({ ...c, render });
  };
  const comp = make();
  const p = {
    key, warnings, warn, list, comp, book, authors,
    warnOf: (m, file) => warn(m, authors.get(file)),
    fonts: null, // con qué fuentes están calculados los de `frames`
    full: make(list.root),
    frames: new Map(),
    sizes: new Map(),
    ramps: new Set(),
    errors: new Map(),
    pass: null, // promesa del repaso
    audio: undefined, // undefined: aún no se sabe
    info: {
      sel: key, id, width: info.width, height: info.height, fps: info.fps, durationInFrames: Math.floor(info.durationInFrames), still: !!info.still,
      background: `rgb(${parseColor(comp.background).slice(0, 3).join(" ")})`, // el de un vídeo sin transparencia
      props: plain({ ...info.defaultProps, ...own }), defaultProps: plain(info.defaultProps), fields: describeFields(info.schema),
    },
  };
  prepared.set(key, p);
  // Cambiar props en el editor prepara una composición por pulsación: solo se guardan las últimas.
  for (const old of [...prepared.values()].slice(0, -4)) leave(old);
  return enter(p);
}

let tail = Promise.resolve();
/**
 * La misma composición, pero sin empezar un fotograma antes de acabar el anterior, tampoco los de las demás: comparten los componentes, y
 * todas lo que espera el proyecto (delayRender) y sus errores (cancelRender), que se olvidan con el fotograma en que salen.
 */
function inTurn(c) {
  const render = (ctx) => {
    const mine = tail.then(() => c.render(ctx)).catch((e) => {
      env.forgetFailure();
      throw e;
    });
    tail = mine.catch(() => {});
    return mine;
  };
  return { ...c, render };
}

let current = null;
function enter(p) {
  current = p;
  if (kind === "react") listen(p.book, p.warn);
  p.pass ??= review(p);
  setImmediate(tell, p, true); // detrás de la respuesta
  return p.info;
}
function leave(p) {
  prepared.delete(p.key);
  p.gone = true;
  p.comp.close?.();
  p.full.close?.();
}
const of = (sel) => {
  const p = prepared.get(sel);
  if (!p) throw Object.assign(new Error("this composition was reloaded"), { stale: true });
  return p;
};

// ---------- Fotogramas ----------

/** Las fuentes declaradas hasta ahora. Pueden salir más en cualquier fotograma, y entonces los demás pueden cambiar. */
function fontsOf(p) {
  const now = p.book.key(stamp);
  if (p.fonts !== now) p.frames.clear();
  return (p.fonts = now);
}

// Lo que pinta el proyecto en sus lienzos va en archivos de píxeles. Los borra quien los hace, cuando ya no caben: los fotogramas
// guardados siguen valiendo mientras estén los suyos.
const pixels = keep ? bitmapStore({ keep }) : null;
let painted = null; // de qué composición es el último fotograma pintado
const bytesOf = (packed) => packed?.bitmaps?.reduce((n, b) => n + b.bytes, 0) ?? 0;

async function frame(p, f) {
  fontsOf(p);
  const known = p.frames.get(f);
  p.frames.delete(f); // al final: es el usado más recientemente
  if (known && (!known.bitmaps || pixels.reuse(known.bitmaps))) {
    p.frames.set(f, known);
    return known;
  }
  // Solo vale lo pintado para el fotograma anterior de la misma composición.
  if (painted !== p) pixels?.begin(NaN);
  painted = p;
  const bitmaps = pixels && { ...pixels, begin: () => pixels.begin(f) };
  const told = p.warnings.size;
  const layout = await compile(p.comp, { mediaRoot, range: [f, f + 1], alpha: true, probe, sizeOf, bitmaps, warn: p.warnOf }).catch((e) => {
    env.forgetFailure(); // también los hay al pintar un lienzo, cuando ya ha pasado su turno
    throw e;
  });
  if (p.warnings.size > told) tell(p, true); // los de un lienzo solo salen al pintarlo
  const draws = drawCount(layout.frames[0].draws);
  if (draws > MAX_DRAWS) throw new Error(`${draws} draws in frame ${f}: the engine draws at most ${MAX_DRAWS} per frame`);
  const packed = packFrame(layout, { frame: f, stamp });
  const own = pixels?.used() ?? [];
  if (own.length) packed.bitmaps = own;
  const [lost] = missing(packed.files);
  if (lost) throw new Error(lost);
  for (const s of packed.streams) grow(p, s.id, s);
  fontsOf(p);
  p.frames.set(f, packed);
  for (const near of [p.frames.get(f - 1), p.frames.get(f + 1)]) if (near) for (const file of ramps(near, packed)) p.ramps.add(file);
  if (p.frames.size > KEEP) p.frames.delete(p.frames.keys().next().value);
  return packed;
}

// Por debajo de la mitad (`shrink`) se decodifica a más tamaño del que se ve: manda cuánto encoge.
const rank = ({ w, shrink }) => (shrink ? -shrink : w);
const grow = (p, id, { w, h, halve, shrink }) => {
  const now = p.sizes.get(id);
  if (!now || rank({ w, shrink }) > rank(now)) p.sizes.set(id, { w, h, halve, shrink });
};
// Suelto, un vídeo se decodifica al tamaño de ese fotograma, como en `still`; seguido, al mayor que va a tener, como en `render`.
const sized = (p, s, live) => (live ? { ...s, ...p.sizes.get(s.id) } : s);

/** En reproducción, un vídeo que cambia de velocidad es uno solo. */
function moving(p, packed) {
  const now = alongTimes(packed, { files: p.ramps, stamp });
  if (now !== packed) for (const s of now.streams) grow(p, s.id, s);
  return now;
}

/** Vídeos que empiezan en los próximos fotogramas ya calculados, para que el motor los vaya abriendo. */
function upcoming(p, f, streams) {
  const seen = new Set(streams.map((s) => s.id));
  const soon = [];
  for (let k = f + 1; k <= f + AHEAD; k++) {
    for (const s of p.frames.has(k) ? moving(p, p.frames.get(k)).streams : []) {
      if (seen.has(s.id)) continue;
      seen.add(s.id);
      soon.push(sized(p, s, true));
    }
  }
  return soon;
}

async function frameJob({ sel, frame: f, live, pace = 1 }) {
  const p = of(sel);
  const still = await frame(p, f);
  const { json, streams } = live ? moving(p, still) : still;
  if (live) wanted = { p, next: f + pace, last: f + AHEAD * pace, pace, bytes: 0 };
  return { json: `{${json},"streams":${JSON.stringify(streams.map((s) => sized(p, s, live)))}}`, ahead: live ? upcoming(p, f, streams) : [], fonts: fontsOf(p) };
}

// ---------- Repaso de toda la composición, sin prisa: avisos y errores (como `check`), sonido y línea de tiempo ----------

async function review(p) {
  await tick();
  const total = p.info.durationInFrames;
  const { fps } = p.info;
  const look = async (f) => {
    await breathe();
    if (p.gone) throw new Error("gone");
    if (p.list.news() || f % 10 === 0) tell(p);
    return p.full.render({ frame: f, fps, width: p.info.width, height: p.info.height, durationInFrames: total });
  };
  const files = (p.files = new Set());
  const streams = [];
  let posted = 0;
  /** Los archivos que se van viendo, para vigilarlos sin esperar al final. */
  const share = () => {
    for (const f of files) used.add(f);
    if (used.size > posted) post({ event: "media", files: [...used].map(pathOf) });
    posted = used.size;
  };
  try {
    // Primero, un vistazo donde empieza cada secuencia: la línea de tiempo sale casi entera enseguida.
    const seen = new Set();
    for (let f = 0; f != null && seen.size < 60; f = p.list.starts().find((s) => !seen.has(s))) {
      seen.add(f);
      await look(f);
    }
    tell(p, true);
    let worst = [0, 0];
    const sink = (part) => {
      for (const [k, v] of Object.entries(part)) if (Array.isArray(v) && k !== "frames") for (const x of v) if (x.file) files.add(x.file);
      for (const s of part.streams ?? []) (grow(p, streamId(s, { frame: s.from, fps, stamp }), s), streams.push(s));
      for (const { draws } of part.frames ?? []) {
        const n = drawCount(draws);
        if (n > worst[0]) worst = [n, p.counted ?? 0];
        p.counted = (p.counted ?? 0) + 1;
      }
      if (part.end) p.audio = part.audio;
      share();
    };
    const comp = { ...p.full, render: async (ctx) => ((p.done = ctx.frame + 1), look(ctx.frame)) };
    // Un vídeo que no se puede leer no impide revisar lo demás.
    await compile(comp, { mediaRoot, probe: (src) => probe(src).catch(() => ({ w: 1920, h: 1080 })), sizeOf, sink, bitmaps: null, warn: p.warnOf }); // sin pintar los lienzos: eso, al verlos
    const media = await checkMedia({ scene: { fps }, streams, audio: p.audio }, { mediaRoot });
    for (const [m, file] of media.about) p.warnOf(m, file);
    for (const m of media.errors) p.errors.set(m, null);
    for (const c of p.audio?.clips ?? []) files.add(c.file ?? p.audio.file);
    for (const m of missing([...files])) p.errors.set(m, null);
    if (worst[0] > MAX_DRAWS) p.errors.set(`${worst[0]} draws in frame ${worst[1]}: the engine draws at most ${MAX_DRAWS} per frame`, worst[1]);
    share();
  } catch (e) {
    if (p.gone) return;
    p.errors.set(`frame ${Math.max(0, (p.done ?? 1) - 1)}: ${e.message}`, Math.max(0, (p.done ?? 1) - 1));
    p.audio ??= null;
  }
  p.finished = true;
  tell(p, true);
}

let notes = []; // lo que ha dicho el motor de cada archivo: { file, stamp, message }
async function noted({ notes: all }) {
  notes = all;
  if (current) tell(current, true);
}

/** Los avisos del repaso y los del motor sobre los mismos archivos, sin cambiar desde entonces. De cada archivo y problema, uno. */
function problems(p) {
  const what = (m) => m.split(": ")[0]; // lo de detrás son detalles
  const all = new Map(p.warnings);
  const seen = new Set([...all.keys()].map(what));
  for (const n of notes) {
    if (!p.files?.has(n.file) || n.stamp !== stamp(n.file) || seen.has(what(n.message))) continue;
    seen.add(what(n.message));
    all.set(n.message, new Set([p.authors.get(n.file)].filter(Boolean)));
  }
  return [...all].map(([m, who]) => (who.size ? `${m} (in ${[...who].slice(0, 3).map((c) => `<${c}>`).join(", ")}${who.size > 3 ? "…" : ""})` : m));
}

let told = 0;
/** Cuenta cómo va el repaso; sin `now`, como mucho cinco veces por segundo. */
function tell(p, now = false) {
  if (p !== current || (!now && performance.now() - told < 200)) return;
  told = performance.now();
  post({
    event: "pass", sel: p.key, done: p.finished ? p.info.durationInFrames : (p.done ?? 0), total: p.info.durationInFrames, finished: !!p.finished, audio: p.audio === undefined ? null : !!p.audio,
    tracks: p.list.all(), warnings: problems(p), errors: [...p.errors].map(([message, frame]) => ({ message, frame })),
  });
}

// ---------- Sonido ----------

async function sound({ sel, from, seconds }) {
  const p = of(sel);
  // Si el repaso está a punto de acabar merece la pena esperarlo: un tramo suelto no conoce lo que empezó antes y no se ve.
  await Promise.race([p.pass, new Promise((r) => setTimeout(r, 1200))]);
  if (p.audio !== undefined) return soundWindow(p.audio, from, from + seconds);
  const { fps, durationInFrames } = p.info;
  const first = Math.floor(from * fps);
  // La copia del repaso: con la otra, un lienzo podría pintarse con lo de estos fotogramas.
  const comp = { ...p.full, render: async (ctx) => (await breathe(), p.full.render(ctx)) };
  const { audio } = await compile(comp, { mediaRoot, probe, sizeOf, bitmaps: null, range: [first, Math.min(durationInFrames, Math.ceil((from + seconds) * fps))] });
  if (!audio) return null;
  return soundWindow({ ...audio, clips: audio.clips.map((c) => ({ ...c, fromSec: c.fromSec + first / fps })) }, from, from + seconds);
}

// ---------- Turnos: primero lo que se ha pedido, luego los fotogramas siguientes y, cuando no hay nada, el repaso ----------

const queue = [];
let wanted = null;
let running = null;
let last = performance.now();

function pump() {
  running ??= (async () => {
    for (;;) {
      if (performance.now() - last > 8) {
        await tick(); // deja entrar los mensajes: puede haber algo más urgente, o ya no hacer falta lo que hay
        last = performance.now();
      }
      const job = queue.shift();
      if (job) await answer(job);
      else if (wanted && wanted.next <= wanted.last && wanted.next < wanted.p.info.durationInFrames && !wanted.p.gone && (!pixels || wanted.bytes < keep.bytes / 2)) {
        const { p, next, pace } = wanted;
        wanted.next += pace;
        const mine = wanted;
        await frame(p, next).then((x) => (mine.bytes += bytesOf(x)), () => {}); // si falla, ya fallará cuando se pida
      } else break;
    }
    running = null;
  })();
  return running;
}

/** El repaso espera aquí a que no haya nada más urgente. */
async function breathe() {
  if (performance.now() - last > 8) {
    await tick();
    last = performance.now();
  }
  while (running) await running;
}

async function answer({ id, ...args }) {
  try {
    post({ id, ok: await frameJob(args) });
  } catch (e) {
    post({ id, error: describeError(e) });
  }
}

parentPort.on("message", (m) => {
  if (m.measured) {
    const w = measuring.get(m.measured);
    measuring.delete(m.measured);
    return m.error ? w.bad(new Error(m.error)) : w.ok(m.results);
  }
  // Elegir composición y el sonido no hacen cola detrás de los fotogramas.
  const direct = { select, sound, noted }[m.do];
  if (direct) return void direct(m).then((ok) => post({ id: m.id, ok }), (e) => post({ id: m.id, error: describeError(e) }));
  queue.push(m);
  pump();
});

process.on("uncaughtException", (e) => post({ event: "problem", error: describeError(e) }));
process.on("unhandledRejection", (e) => post({ event: "problem", error: describeError(e) }));

load().then(
  () => post({ event: "ready", kind, comps: comps.map(({ id, width, height, fps, durationInFrames, folder, still }) => ({ id, width, height, fps, durationInFrames, folder: folder ?? [], still: !!still })) }),
  (e) => post({ event: "failed", error: describeError(e) }),
);
