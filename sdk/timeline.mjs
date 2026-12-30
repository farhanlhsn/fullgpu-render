// Llevar una composición a un editor de vídeo (Premiere Pro, DaVinci Resolve): `fullgpu timeline`. timeline-clips.mjs dice qué planos salen
// y xmeml.mjs los escribe; aquí se copian los vídeos y se pinta con el motor lo que un editor no sabe hacer, cada capa en su archivo.
import { constants, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmdirSync, statSync, writeFileSync } from "node:fs";
import { copyFile, rm } from "node:fs/promises";
import { basename, dirname, extname, join, resolve } from "node:path";
import { compileWith, findBinary, prepare, takeTurn } from "./api.mjs";
import { bitmapStore } from "./bitmap.mjs";
import { startEngine } from "./engine.mjs";
import { mediaCache, mediaPath } from "./media-cache.mjs";
import { sizeOfBytes, turnOf } from "./media-size.mjs";
import { picture, shownSize } from "./natural-size.mjs";
import { stillOutput, videoOutput } from "./output.mjs";
import { probeLater } from "./probe.mjs";
import { tail } from "./sound.mjs";
import { temporaryFolder } from "./temp.mjs";
import { layerTrack, planTimeline } from "./timeline-clips.mjs";
import { rateOf, xmeml } from "./xmeml.mjs";

export const USAGE = `Usage: fullgpu timeline <entry> [CompositionId] <folder> [options]

Makes a project that a video editor can open and go on with: Adobe Premiere Pro (File > Import) or DaVinci Resolve
(File > Import > Timeline). The folder gets <CompositionId>.xml and "<CompositionId> media", with all its files.

What an editor has stays editable: videos, large images and sounds are clips of the original files, with their position, scale,
rotation, crop, opacity and volume (with keyframes), and fades between scenes are cross dissolves. The rest (texts, shapes,
effects, blend modes, sounds with effects) is rendered: each <Sequence> is a layer with transparency, on its own track. It warns about
each video that could not be left as it is, and why.

Options:
  --props <json|file>   input props, as in render
  --public-dir <dir>    where media paths resolve, as in render (alias: --media-root)
  --no-copy             do not copy the videos, images and sounds: the project uses them where they are
  --no-overwrite        fail if the project already exists
  --json                print one JSON object on stdout ({ "ok": true|false, ... })`;

/** Motores a la vez: cada uno pinta un archivo. */
const MANY = 3;
/** Con tantas capas iguales, van todas en un archivo. */
const CROWD = 4;

const VIDEO_FILES = /\.(mp4|mov|m4v|mxf|mts|m2ts|avi)$/i;
const SOUND_FILES = /\.(mp4|mov|m4v|mxf|mts|m2ts|wav|mp3|m4a|aac|aiff?)$/i;
const VIDEO_CODECS = /^(h264|hevc|prores|dnxhd|mpeg2video|mpeg4|mjpeg|cfhd|dvvideo)$/;
const SOUND_CODECS = /^(aac|mp3|pcm_\w+)$/;
const HDR = /^(smpte2084|arib-std-b67)$/;

const number = (v) => (Number.isFinite(Number.parseFloat(v)) ? Number.parseFloat(v) : null);
const ratio = (v) => {
  const [a, b = 1] = String(v ?? "").split("/").map(Number);
  return a > 0 && b > 0 ? a / b : null;
};

/** Una imagen: si un editor la abre como la pinta el motor (sin tener que girarla por su EXIF) y si tiene transparencia. */
function pictureFacts(file) {
  const bytes = readFileSync(file);
  const size = sizeOfBytes(bytes);
  if (!size) return { editable: false };
  const isPng = bytes[0] === 0x89;
  return { editable: turnOf(bytes) === 1, ...size, still: true, channels: 0, alpha: isPng && (bytes[25] >= 4 || bytes.includes("tRNS")) };
}

/** Lo que timeline-clips.mjs y xmeml.mjs tienen que saber de un archivo; si no se puede leer, que no lo abre un editor. */
export async function factsOf(file) {
  try {
    if (/\.(png|jpe?g)$/i.test(file)) return pictureFacts(file);
    const info = await probeLater(file);
    const track = picture(info);
    const sound = info.streams.find((s) => s.codec_type === "audio");
    const start = number(info.format?.start_time) ?? 0;
    const lasts = (s) => (s ? (number(s.duration) == null ? (number(info.format?.duration) ?? 0) : number(s.duration) + (number(s.start_time) ?? start) - start) : null);
    const timecode = [track?.tags, info.format?.tags, ...info.streams.map((s) => s.tags)].find((t) => t?.timecode)?.timecode;
    const facts = {
      editable: false,
      soundEditable: !!sound && SOUND_FILES.test(file) && SOUND_CODECS.test(sound.codec_name),
      soundSeconds: lasts(sound),
      seconds: lasts(track ?? sound),
      channels: sound?.channels ?? 0,
      sampleRate: number(sound?.sample_rate) ?? 48000,
      ...(timecode && { timecode }),
    };
    if (!track) return facts;
    const { codec_name: codec, pix_fmt: pixels = "" } = track;
    const shape = ratio(track.sample_aspect_ratio?.replace(":", "/")) ?? 1;
    const square = Math.abs(shape - 1) < 5e-3;
    const { w, h } = shownSize(info);
    const odd = /^(h264|hevc)$/.test(codec) && /444|440|gbr/.test(pixels);
    const deep = codec === "h264" && /420p1/.test(pixels);
    return {
      ...facts,
      w: Math.round(w),
      h: Math.round(h),
      editable: VIDEO_FILES.test(file) && VIDEO_CODECS.test(codec) && !odd && !deep && square,
      ...(!square && { why: "its pixels, which are not square" }),
      fps: ratio(track.avg_frame_rate) ?? ratio(track.r_frame_rate) ?? 30,
      alpha: /^(yuva|rgba|bgra|argb|abgr|gbrap|ya|pal8|ayuv|vuya)/.test(pixels),
      hdr: HDR.test(track.color_transfer),
    };
  } catch {
    return { editable: false };
  }
}

/** Un nombre que vale para un archivo en cualquier sistema. */
const fileName = (name) => name.replace(/[\\/:*?"<>|\p{Cc}]+/gu, "-").replace(/\s+/g, " ").slice(0, 80).replace(/^[\s.]+|[\s.]+$/g, "") || "Layer";

/** Reparte nombres sin repetir ninguno, tampoco en un disco que no distingue mayúsculas. */
function namer() {
  const taken = new Set();
  return (wanted) => {
    const ext = extname(wanted);
    const stem = wanted.slice(0, wanted.length - ext.length);
    let name = wanted;
    for (let n = 2; taken.has(name.toLowerCase()); n++) name = `${stem} ${n}${ext}`;
    taken.add(name.toLowerCase());
    return name;
  };
}

/** Las muestras de un WAV de 32 bits con coma flotante. */
function samplesOf(wav) {
  let at = 12;
  while (wav.toString("latin1", at, at + 4) !== "data") at += 8 + wav.readUInt32LE(at + 4) + (wav.readUInt32LE(at + 4) % 2);
  const length = Math.min(wav.readUInt32LE(at + 4), wav.length - at - 8);
  return new Float32Array(wav.buffer.slice(wav.byteOffset + at + 8, wav.byteOffset + at + 8 + length - (length % 4)));
}

/** Un WAV estéreo de 48 kHz y 24 bits. */
function wavOf(samples) {
  const out = Buffer.alloc(44 + samples.length * 3);
  out.write("RIFF", 0);
  out.writeUInt32LE(out.length - 8, 4);
  out.write("WAVEfmt ", 8);
  for (const [at, v] of [[16, 16], [24, 48000], [28, 48000 * 6], [40, samples.length * 3]]) out.writeUInt32LE(v, at);
  for (const [at, v] of [[20, 1], [22, 2], [32, 6], [34, 24]]) out.writeUInt16LE(v, at);
  out.write("data", 36);
  samples.forEach((v, i) => out.writeIntLE(Math.round(Math.min(1, Math.max(-1, v)) * 0x7fffff), 44 + i * 3, 3));
  return out;
}

/** Abre un motor, deja que `feed(motor)` le mande el trabajo y espera a que acabe; si algo falla o se cancela, no deja nada. */
async function withEngine({ exe, signal, onLog }, mode, onFrames, feed) {
  signal.throwIfAborted();
  const engine = startEngine(exe, { mode, attended: true, onLog, onFrames });
  const abort = () => void engine.abort();
  signal.addEventListener("abort", abort, { once: true });
  try {
    await feed(engine);
    return await engine.finish();
  } catch (e) {
    await engine.abort();
    signal.throwIfAborted();
    throw e;
  } finally {
    signal.removeEventListener("abort", abort);
  }
}

/** Pinta unas capas, una detrás de otra: en un vídeo o, si son imágenes fijas, cada una en su archivo. */
async function paint(p, { clips, still, output, out }, tools, onFrames) {
  const where = clips.flatMap((c) => Array.from({ length: still ? 1 : c.to - c.from }, (_, i) => [c, c.from + i]));
  const comp = { ...(p.comp.again?.({ track: layerTrack(p.comp.durationInFrames) }) ?? p.comp), background: "transparent" };
  const bitmaps = bitmapStore();
  const [streams, pixels] = [new Map(), new Map()]; // lo que aún no ha hecho falta
  let n = 0;
  const idsIn = (draws, all = new Set()) => {
    JSON.stringify(draws, (k, v) => ((k === "source" || k === "id" || k === "image") && typeof v === "string" && all.add(v), v));
    return all;
  };
  const take = (map, ids) => [...map].filter(([id]) => ids.has(id) && map.has(id)).map(([id, v]) => (map.delete(id), v));
  try {
    return await withEngine(tools, "--stream", onFrames, (engine) => {
      const sink = async (part) => {
        if (part.scene) return engine.write({ ...part, root: p.mediaRoot, out, output, attended: true, progress: true });
        if (part.end) return engine.write({ audio: null, end: true });
        for (const s of part.streams ?? []) streams.set(s.id, s);
        for (const i of part.images ?? []) if (i.temp) pixels.set(i.id, i);
        const seen = idsIn((part.frames ?? []).slice(-1));
        const frames = part.frames?.map(({ draws }) => ({ draws: where[n][0].draw(where[n++][1], draws) }));
        const used = idsIn(frames ?? []);
        const images = [...(part.images ?? []).filter((i) => !i.temp), ...take(pixels, used)];
        await engine.write({ ...part, ...(part.streams && { streams: undefined }), ...(part.images && { images: undefined }), ...(frames && { frames }), ...(streams.size && { streams: take(streams, used) }), ...(images.length && { images }) });
        // Los píxeles que no son de esta capa no los lee nadie: si no se borran, quien los escribe se queda esperando.
        if (frames?.length) for (const [id, i] of pixels) if (!seen.has(id)) pixels.delete(id), await rm(i.file, { force: true });
      };
      return compileWith({ ...p, comp }, { keepOpen: true, sink, bitmaps, signal: tools.signal, alpha: true, layers: true, frames: where.length ? clips.map((c) => [c.from, still ? c.from : c.to - 1]) : [] });
    });
  } finally {
    bitmaps.dispose();
    if (comp.again) comp.close?.();
  }
}

/** Hace un sonido que un editor no sabe hacer. Uno que baja cuando suenan otros se saca de la mezcla de todos, quitando a los otros. */
async function mix(p, { clip, from, to }, sounds, out, tools) {
  const { fps } = p.comp;
  const make = (clips, file, encoder, seconds) => withEngine(tools, "--audio", undefined, async (engine) => {
    const spec = videoOutput({ codec: "wav" }, "x.wav").engine({ seconds, partial: true });
    await engine.write({ scene: { width: 2, height: 2, fps, background: "#000000" }, root: p.mediaRoot, out: file, output: { ...spec, audio: { ...spec.audio, encoder, seconds, silence: true } }, attended: true, progress: false });
    await engine.write({ audio: { file: sounds.file, clips }, end: true });
  });
  const { duck, ...own } = clip;
  if (!duck) return void (await make([{ ...own, fromSec: Math.max(0, clip.fromSec - from / fps) }], out, "pcm_s24le", (to - from) / fps));
  const heard = sounds.clips.filter((c) => c !== clip && (duck.under ? duck.under.includes(c.file ?? sounds.file) && JSON.stringify(c.duck) !== JSON.stringify(duck) : !c.duck)).map(({ duck: _, ...c }) => c);
  const files = ["all", "others"].map((k) => `${out}.${k}.wav`);
  await make([clip, ...heard], files[0], "pcm_f32le", to / fps);
  if (heard.length) await make(heard, files[1], "pcm_f32le", to / fps);
  const [all, others] = files.map((f) => (existsSync(f) ? samplesOf(readFileSync(f)) : null));
  const [a, b] = [from, to].map((f) => 2 * Math.round((f / fps) * 48000));
  const alone = new Float32Array(b - a);
  for (let i = 0; i < alone.length; i++) alone[i] = (all[a + i] ?? 0) - (others?.[a + i] ?? 0);
  writeFileSync(out, wavOf(alone));
  await Promise.all(files.map((f) => rm(f, { force: true })));
}

/** Hace `jobs`, unos cuantos a la vez; si uno falla se paran los demás. */
async function pool(jobs, signal, run) {
  const stop = new AbortController();
  const all = AbortSignal.any([signal, stop.signal]);
  const queue = [...jobs];
  let failure = null;
  await Promise.all(Array.from({ length: MANY }, async () => {
    while (queue.length && !failure) {
      try {
        await run(queue.shift(), all);
      } catch (e) {
        failure ??= e;
        stop.abort(e);
      }
    }
  }));
  signal.throwIfAborted();
  if (failure) throw failure;
}

/**
 * Los archivos que hacen falta: a cada plano le pone su `media` y devuelve { copies: [{ from, name }], paints, mixes }. `name`: el que tendrá en
 * la carpeta de medios.
 */
function filesFor({ video, audio }, { root, folder, copy, fps, size, facts }) {
  const naming = namer();
  const copies = new Map();
  const [paints, mixes] = [[], []];
  const cache = mediaCache();
  const original = (file) => {
    const path = resolve(mediaPath(root, file));
    if (!copies.has(path)) {
      // Lo que se ha descargado está en una caché que se vacía sola.
      const kept = !copy && !path.startsWith(cache);
      copies.set(path, { from: path, name: kept ? basename(path) : naming(basename(path)), kept });
    }
    const { name, kept } = copies.get(path);
    const { alpha, still, ...known } = facts.get(file);
    return { ...known, path: kept ? path : join(folder, name), name, ...(still && { still }), ...(alpha && { alpha }) };
  };
  const all = [...video.flat(), ...audio.flat()];
  for (const c of all) if (c.file && c.kind !== "mix") c.media = original(c.file);

  const [w, h] = size;
  const own = (name, rest) => ({ path: join(folder, name), name, w, h, fps, channels: 0, ...rest });
  // De un vídeo sin su extensión: lo que se pinta ya no es ese archivo.
  const label = (c) => fileName(/\.\w{2,4}$/.test(c.name) ? `${c.name.replace(/\.\w+$/, "")} layer` : c.name);
  const stills = video.flat().filter((c) => c.kind === "still");
  for (const c of stills) c.media = own(naming(`${label(c)}.png`), { still: true, alpha: !c.opaque });
  if (stills.length) paints.push({ still: true, clips: stills, names: stills.map((c) => c.media.name) });
  const flat = (c) => Boolean(c.opaque && w % 2 === 0);
  for (const same of Map.groupBy(video.flat().filter((c) => c.kind === "layer"), (c) => `${flat(c)}|${label(c)}`).values()) {
    for (const clips of same.length >= CROWD ? [same.toSorted((a, b) => a.from - b.from)] : same.map((c) => [c])) {
      const name = naming(`${label(clips[0])}.mov`);
      const frames = clips.reduce((n, c) => n + c.to - c.from, 0);
      let at = 0;
      for (const c of clips) {
        Object.assign(c, { media: own(name, { seconds: frames / fps, alpha: !flat(c) }), start: at / fps });
        at += c.to - c.from;
      }
      paints.push({ clips, names: [name], flat: flat(clips[0]) });
    }
  }
  for (const c of audio.flat().filter((c) => c.kind === "mix")) {
    const name = naming(`${fileName(c.name.replace(/\.\w+$/, ""))} mix.wav`);
    Object.assign(c, { media: { path: join(folder, name), name, seconds: (c.to - c.from) / fps, channels: 2, sampleRate: 48000 }, start: 0, rate: 1, volume: 1 });
    mixes.push({ sound: c, name });
  }
  return { copies: [...copies.values()].filter((c) => !c.kept), paints, mixes };
}

/**
 * Escribe en la carpeta `out` un proyecto para Premiere Pro o DaVinci Resolve. `entry` (o `composition`), `id`, `props`, `publicDir`, `signal`,
 * `onLog` y `overwrite`, como en render(); `copy: false` no copia los medios. `onProgress({ stage, progress })`: "reading", "rendering" y "done".
 */
export async function exportTimeline(options) {
  const { out, copy = true, overwrite = true, signal = new AbortController().signal, onProgress = () => {}, onLog = () => {} } = options;
  const began = performance.now();
  signal.throwIfAborted();
  if (!out) throw new Error("exportTimeline needs `out`, the folder for the project");
  if (!options.composition && !existsSync(resolve(options.entry ?? ""))) throw new Error(`Entry file not found: ${options.entry}`);
  if (existsSync(out) && !statSync(out).isDirectory()) throw new Error(`${out} is a file: the project needs a folder`);
  const exe = await findBinary();
  const release = await takeTurn();
  let p = null;
  let made = null; // la primera carpeta que se ha creado
  let work = null;
  try {
    p = await prepare({ ...options, compositionId: options.id ?? options.compositionId, mediaRoot: options.publicDir ?? options.mediaRoot, signal }, { download: true });
    const { fps, width, height, durationInFrames: frames } = p.comp;
    if (!rateOf(fps)) throw new Error(`editors do not have ${fps} frames per second: use a whole number, or 23.976, 29.97 or 59.94`);
    const name = fileName(p.info.id);
    const [project, folder] = [join(resolve(out), `${name}.xml`), join(resolve(out), `${name} media`)];
    if (existsSync(project) && !overwrite) throw new Error(`${project} already exists and --no-overwrite was given`);
    if (!existsSync(project) && existsSync(folder) && readdirSync(folder).length) throw new Error(`${folder} already has files, and they are not of an exported project: choose another folder`);

    let reached = 0;
    const tell = (stage, progress) => onProgress({ stage, progress: (reached = Math.max(reached, Math.round(progress * 1e3) / 1e3)) });
    tell("reading", 0);
    const facts = new Map();
    const about = async (file) => facts.get(file) ?? (facts.set(file, await factsOf(mediaPath(p.mediaRoot, file))), facts.get(file));
    const comp = p.comp.again?.({ track: layerTrack(frames) }) ?? p.comp;
    const READ = 0.25; // de lo que se tarda, más o menos
    const plan = await planTimeline(comp, { facts: about, signal, onFrames: (n) => tell("reading", (READ * n) / frames), compile: { mediaRoot: p.mediaRoot, measure: p.measure, warn: (w) => p.warnings.add(w) } });
    if (comp !== p.comp) comp.close?.();
    plan.warnings.forEach((w) => p.warnings.add(w));
    for (const s of plan.audio.flat()) if (s.kind === "mix") s.to = Math.min(frames, s.to + Math.ceil(tail(s.clip) * fps));
    const { copies, paints, mixes } = filesFor(plan, { root: p.mediaRoot, folder, copy, fps, size: [width, height], facts });
    for (const c of plan.video.flat()) if (c.kind === "video" && facts.get(c.file).hdr) p.warnings.add(`${c.name} is HDR: the editor turns it into the colors of the project its own way`);

    // Se hace todo aparte, y se pone en su sitio al final.
    made = existsSync(out) ? null : mkdirSync(out, { recursive: true });
    work = temporaryFolder(".fullgpu-timeline-", resolve(out));
    const total = paints.reduce((n, j) => n + (j.still ? j.clips.length : j.clips.reduce((k, c) => k + c.to - c.from, 0)), 0);
    const done = new Map();
    const count = (job, n) => {
      done.set(job, n);
      tell("rendering", READ + ((1 - READ) * [...done.values()].reduce((a, b) => a + b, 0)) / Math.max(1, total));
    };
    tell("rendering", READ);
    const jobs = [
      ...paints.map((job) => async (own) => {
        const files = job.names.map((n) => join(work.path, n));
        const known = { fps, seconds: 1, transparent: "explicit" };
        const output = job.still ? stillOutput({}, "x.png").engine({ ...known, files }) : videoOutput({ codec: "prores", proResProfile: job.flat ? "hq" : "4444", muted: true }, "x.mov").engine(known);
        const { warnings = [] } = await paint(p, { ...job, output, out: files[0] }, { exe, signal: own, onLog }, (n) => count(job, n));
        warnings.forEach((w) => p.warnings.add(w));
      }),
      ...mixes.map(({ sound, name }) => (own) => mix(p, sound, plan.sounds, join(work.path, name), { exe, signal: own, onLog })),
      ...copies.map(({ from, name }) => async (own) => (own.throwIfAborted(), copyFile(from, join(work.path, name), constants.COPYFILE_FICLONE))),
    ];
    await pool(jobs, signal, (job, own) => job(own));

    const media = [...paints.flatMap((j) => j.names), ...mixes.map((m) => m.name), ...copies.map((c) => c.name)];
    const xml = xmeml({ name: p.info.id, width, height, fps, frames, video: plan.video, audio: plan.audio });
    writeFileSync(join(work.path, ".xml"), xml);
    if (media.length) mkdirSync(folder, { recursive: true });
    for (const f of media) renameSync(join(work.path, f), join(folder, f));
    renameSync(join(work.path, ".xml"), project);
    made = null;
    tell("done", 1);
    const kinds = (...names) => plan.video.flat().filter((c) => names.includes(c.kind)).length;
    return {
      out: project, composition: p.info.id, width, height, fps, frames,
      clips: { videos: kinds("video"), photos: kinds("photo"), layers: kinds("layer", "still"), sounds: plan.audio.flat().length },
      files: [project, ...media.map((f) => join(folder, f))],
      seconds: Math.round(performance.now() - began) / 1000,
      warnings: [...p.warnings],
    };
  } finally {
    work?.remove();
    // De las carpetas creadas para esto no queda ninguna si no se ha llegado al final.
    if (made) for (let dir = resolve(out); dir.startsWith(made) && existsSync(dir) && !readdirSync(dir).length; dir = dirname(dir)) rmdirSync(dir);
    await p?.done();
    release();
  }
}

export function parseTimelineArgs(argv) {
  const args = {};
  const files = [];
  for (let i = 0; i < argv.length; i++) {
    const [, name, inline] = /^(--[^=]+)=(.*)$/s.exec(argv[i]) ?? [null, argv[i]];
    const value = () => {
      const v = inline ?? argv[++i];
      if (v == null) throw new Error(`${name} needs a value`);
      return v;
    };
    if (name === "--help" || name === "-h") return { help: true };
    if (name === "--json") args.json = true;
    else if (name === "--no-copy") args.copy = false;
    else if (name === "--no-overwrite") args.overwrite = false;
    else if (name === "--public-dir" || name === "--media-root") args.publicDir = value();
    else if (name === "--props") args.props = readProps(value());
    else if (name.startsWith("--")) throw new Error(`Unknown option: ${name}`);
    else files.push(argv[i]);
  }
  if (files.length < 2) throw new Error("timeline needs an entry and an output folder");
  if (files.length > 3) throw new Error(`${files[3]}: timeline takes an entry, a composition and a folder`);
  const [entry, id] = files;
  const out = files.at(-1);
  if (/\.(mp4|mov|xml|mkv|webm|prproj|drp|fcpxml|otio)$/i.test(out) && !(existsSync(out) && statSync(out).isDirectory())) throw new Error(`${out}: the output is a folder, not a file`);
  return { entry, ...(files.length === 3 && { id }), out, ...args };
}

function readProps(value) {
  const text = /^\s*[[{]/.test(value) ? value : readFileSync(value, "utf8");
  try {
    return JSON.parse(text);
  } catch (e) {
    throw new Error(`--props is not valid JSON: ${e.message}`);
  }
}

/** Lo que se cuenta al acabar. */
function summary({ clips }) {
  const some = (n, one, many = `${one}s`) => (n ? [`${n} ${n === 1 ? one : many}`] : []);
  return [...some(clips.videos, "video"), ...some(clips.photos, "image"), ...some(clips.layers, "rendered layer"), ...some(clips.sounds, "sound")].join(", ");
}

/** Orden de la CLI: `argv` es lo que va detrás de `timeline`. Devuelve el código de salida. */
export async function main(argv) {
  const json = argv.includes("--json");
  const failed = (e, said) => (json ? console.log(JSON.stringify({ ok: false, command: "timeline", error: e.message })) : console.error(said));
  let args;
  try {
    args = parseTimelineArgs(argv);
  } catch (e) {
    failed(e, `${e.message}\n\n${USAGE}`);
    return 2;
  }
  if (args.help) return console.log(USAGE), 0;
  const cancel = new AbortController();
  const stop = () => (cancel.signal.aborted ? process.exit(130) : cancel.abort(new Error("cancelled")));
  for (const s of ["SIGINT", "SIGTERM"]) process.on(s, stop);
  const shows = !json && process.stderr.isTTY;
  try {
    const { json: _, ...options } = args;
    const onProgress = shows ? ({ stage, progress }) => process.stderr.write(stage === "done" ? "\r\x1b[K" : `\r\x1b[K${stage} ${Math.round(progress * 100)}%`) : undefined;
    const result = await exportTimeline({ ...options, signal: cancel.signal, onProgress });
    if (json) console.log(JSON.stringify({ ok: true, command: "timeline", ...result }));
    else {
      for (const w of result.warnings) console.error(`warning: ${w}`);
      console.log(`${result.out}: ${summary(result)} (${result.seconds.toFixed(1)} s)`);
    }
    return 0;
  } catch (e) {
    failed(e, `${shows ? "\r\x1b[K" : ""}Error: ${e.message}`);
    return cancel.signal.aborted ? 130 : 1;
  }
}
