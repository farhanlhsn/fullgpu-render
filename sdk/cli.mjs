#!/usr/bin/env node
// CLI `fullgpu`: renderiza composiciones del SDK o proyectos React/Remotion, saca fotogramas sueltos, revisa un proyecto
// sin renderizarlo y comprueba el entorno. Con --json cada orden escribe un único objeto JSON en stdout (para agentes y
// scripts); los avisos del motor van a stderr.
// El binario nativo se busca en FULLGPU_BIN, en native/target/release (compilación local) y en la caché del usuario;
// si no está, se descarga de la release de GitHub que corresponde a la versión del paquete. El render está en api.mjs.
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { isAbsolute, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { bitmapStore } from "./bitmap.mjs";
import { drawCount } from "./compose.mjs";
import { mediaPath } from "./media-cache.mjs";
import * as api from "./api.mjs";
import { compileWith, findBinary, getCompositions, mediaRootFor, prepare, version } from "./api.mjs";

export { assetName, binaryCandidates, releaseUrl, repoOf, cacheDir, defaultMediaRoot, stillPath, engineMissingMessage, pickComposition } from "./api.mjs";

export const USAGE = `Usage:
  fullgpu render <entry> [CompositionId] <out.mp4>         render a video, a GIF, the sound alone (out.mp3) or,
                                                           with --sequence, a folder of images
  fullgpu still <entry> [CompositionId] <out.png> [--frame N[,N...]]
                                                           render single frames as PNG, JPEG or WebP (default: frame 0)
  fullgpu studio <entry> [--port N] [--no-open]            live preview in the browser (alias: preview)
  fullgpu compositions <entry>                             list compositions (id, size, fps, duration)
  fullgpu check <entry> [CompositionId]                    compile every frame without rendering: unsupported
                                                           features, missing media
  fullgpu bundle <entry> [CompositionId...] --out <dir>    make a web player of the composition (bundle --help)
  fullgpu serve --entry <id>=<path>                        render on request over HTTP, for other machines (serve --help)
  fullgpu transcribe <audio|video> <out.json|.srt|.vtt|.scc|.txt>
                                                           the words that are said and when, on the GPU (transcribe --help)
  fullgpu captions <captions> <out.srt|.vtt|.scc...>       captions from one format to another, or into a video for television
                                                           with --video: CEA-608 and teletext (captions --help)
  fullgpu speak <script.txt> <out.wav> [captions.json|.srt|.vtt|.scc|.txt]
                                                           a voice that reads a script, on the GPU, and when it says each word
                                                           (speak --help)
  fullgpu scenes <video> [out.json]                        where a video changes to another scene (scenes --help)
  fullgpu stabilize <video> <out.json|out.mp4>             a shaky handheld video as if it were on a tripod or on rails: data for
                                                           <Video stabilize>, or a new video (stabilize --help)
  fullgpu reframe <video> <out.json|out.mp4>               a wide video made tall or square, following the person in it: data for
                                                           <Video reframe>, or a new video (reframe --help)
  fullgpu track <video> <out.json|out.mp4>                 where the faces, or what is in a box, are in every frame, to cover them
                                                           or to put something on them with <Tracked> (track --help)
  fullgpu match <clip> <reference> [grade.json]            the color correction that makes a clip look like another one, shot
                                                           with other camera or light (match --help)
  fullgpu scopes <video|image> [scopes.png]                how bright it is and which colors it has, in numbers and in graphs:
                                                           waveform, parade, vectorscope and histogram (scopes --help)
  fullgpu timeline <entry> [CompositionId] <folder>        a project for Premiere Pro or DaVinci Resolve, with the videos as clips
                                                           that can still be edited (timeline --help)
  fullgpu mcp [--dir <folder>]                             an MCP server, so that an AI assistant can use all of this by itself
                                                           (mcp --help)
  fullgpu doctor                                           check GPU, ffmpeg and the engine
  fullgpu --version

<entry> is an SDK composition (.mjs with \`export default composition(...)\`) or a Remotion entry file
(.tsx/.jsx/.ts/.js that calls registerRoot). CompositionId is needed when the entry registers more than one.

Options:
  --props <json|file>   input props for a Remotion composition, as JSON or the path of a JSON file
  --public-dir <dir>    where media paths and staticFile() resolve (alias: --media-root)
                        default: ./public for Remotion entries if it exists, otherwise the current directory
  --port <n>            studio: port to listen on (default: a free one)
  --no-open             studio: do not open the browser
  --json                print one JSON object on stdout ({ "ok": true|false, ... })

Options of render and still (named as in Remotion; --name value or --name=value):
  --scale <n>           enlarge the output; texts and SVG are drawn at that size
  --width --height --fps --duration <n>   override the composition (duration in frames)
  --no-overwrite        fail if the output already exists
  --image-format <png|jpeg|webp>, --jpeg-quality <0-100>   format of stills and image sequences (quality: 80)
  --log <error|warn|info|verbose|trace>, --quiet           how much to print
  --progress            print the progress to stderr also without a terminal (with --json, one JSON object per line)

Options of render:
  --codec <name>        h264, h265, av1 (NVENC); vp8, vp9, prores, dnxhr (CPU); gif; mp3, aac, wav (only sound).
                        Default, from the extension: .mp4 .mkv .ts h264, .mov prores, .mxf dnxhr, .webm vp8, .gif, .mp3,
                        .wav, .aac .m4a
  --crf <n>             constant quality, lower is better; or --video-bitrate <8M> (default for NVENC: 8M),
                        with --max-rate and --buffer-size
  --preset <p1..p7>     speed (p1) or quality (p7) of NVENC, default p4; --x264-preset names also work
  --gop <n>             frames between keyframes (default: 2 seconds)
  --pixel-format <f>    yuv420p, yuv444p, yuv420p10le, yuv422p10le, yuv444p10le, yuva420p, yuva444p10le (depends on the codec)
  --color-space <s>     bt709 (default) or bt2020-ncl
  --hdr <pq|hlg>        HDR in 10 bits: pq is HDR10 and hlg the one of phones and television. HDR videos keep their light and
                        white stays at 203 nits. Default codec: h265, .webm vp9. --hdr-peak <nits>: brightest light of the
                        screen it was made on, for HDR10 (default 1000)
  --prores-profile <p>  proxy, light, standard, hq (default), 4444, 4444-xq (these two keep transparency)
  --dnxhr-profile <p>   lb, sq, hq (default), hqx (10 bits), 444
  --audio-codec <c>, --audio-bitrate <192K>, --sample-rate <48000>   aac, mp3, opus, pcm-16 or pcm-24
  --loudness <LUFS>     how loud the whole mix is, with true peaks up to -1 dBTP: -14 for YouTube or Spotify, -16 for
                        podcasts, -23 for European broadcast (default: as mixed)
  --muted, --enforce-audio-track, --separate-audio-to <file>
  --frames <range>      5, 0-59, 100- or 0-29,60-89 (inclusive)
  --every-nth-frame <n> render one of every n frames (a GIF at 30 fps with 2 plays at 15)
  --number-of-gif-loops <n>   0 plays once; default: forever
  --sequence            write one image per frame into the output folder; --image-sequence-pattern "element-[frame].[ext]"
  --metadata <key=value>      repeatable
  --captions <file>     captions for television, that the viewer can turn on (.json of \`transcribe\`, .srt, .vtt or .scc): CEA-608
                        in .mp4, .mov, .mkv, .ts and .mxf, or DVB Teletext in .ts with --teletext <page> (888 in many countries)
                        and --captions-language <eng>

Environment:
  FULLGPU_BIN           path to an engine binary to use instead of the downloaded one
  FULLGPU_CHROME        path to the browser that draws the web pages of <iframe> (default: an installed Chrome,
                        Chromium, Edge or Brave; one is never downloaded, nor started without an <iframe>)
  FULLGPU_WHISPER       folder with your own build of whisper.cpp for \`transcribe\` (default: it is built the first time)
  FULLGPU_LLAMA         folder with your own build of llama.cpp for \`speak\` (default: it is downloaded the first time)`;

const COMMANDS = {
  render: { positional: [2, 3], out: true },
  still: { positional: [2, 3], out: true },
  check: { positional: [1, 2] },
  compositions: { positional: [1, 1] },
};

const LOG_LEVELS = ["error", "warn", "info", "verbose", "trace"];
/** Opciones de render y still con un valor, y su nombre en api.mjs. Las que no valen para la salida pedida las rechaza output.mjs. */
const VALUES = {
  "--codec": "codec", "--crf": "crf", "--video-bitrate": "videoBitrate", "--max-rate": "maxRate", "--buffer-size": "bufferSize",
  "--preset": "preset", "--x264-preset": "x264Preset", "--gop": "gop", "--gop-size": "gop", "--pixel-format": "pixelFormat",
  "--color-space": "colorSpace", "--hdr": "hdr", "--hdr-peak": "hdrPeak", "--prores-profile": "proResProfile", "--dnxhr-profile": "dnxhrProfile", "--audio-codec": "audioCodec", "--audio-bitrate": "audioBitrate",
  "--sample-rate": "sampleRate", "--loudness": "loudness", "--separate-audio-to": "separateAudioTo", "--captions": "captions", "--teletext": "teletext", "--captions-language": "captionsLanguage",
  "--every-nth-frame": "everyNthFrame",
  "--number-of-gif-loops": "numberOfGifLoops", "--frames": "frames", "--image-format": "imageFormat", "--jpeg-quality": "jpegQuality",
  "--image-sequence-pattern": "imageSequencePattern", "--scale": "scale", "--width": "width", "--height": "height", "--fps": "fps",
  "--duration": "duration", "--log": "log",
};
const SWITCHES = { "--muted": "muted", "--enforce-audio-track": "enforceAudioTrack", "--sequence": "sequence", "--overwrite": "overwrite", "--progress": "progress", "--quiet": "quiet", "-q": "quiet" };
/** Opciones de Remotion que aquí no cambian nada (navegador, licencias, varios procesos): se aceptan para poder reutilizar scripts. */
const IGNORED = {
  values: new Set(["concurrency", "gl", "browser-executable", "chrome-mode", "timeout", "port", "public-path", "binaries-directory", "env-file", "config", "user-agent", "hardware-acceleration", "offthreadvideo-cache-size-in-bytes", "offthreadvideo-video-threads", "media-cache-size-in-bytes", "chromium-flags", "chromium-features", "chromium-blink-features", "preferred-effect-backend", "license-key", "public-license-key"].map((n) => `--${n}`)),
  switches: new Set(["bundle-cache", "rspack", "disable-web-security", "disable-headless", "dark-mode", "ignore-certificate-errors", "enable-multiprocess-on-linux", "disallow-parallel-encoding", "disable-shared-memory-capture", "for-seamless-aac-concatenation", "repro", "is-production"].map((n) => `--${n}`)),
};

/** --props: JSON o la ruta de un archivo JSON. */
function readProps(value) {
  const file = !/^\s*[{[]/.test(value) && existsSync(resolve(value));
  try {
    return JSON.parse(file ? readFileSync(resolve(value), "utf8") : value);
  } catch {
    throw new Error(file ? `--props: ${value} is not valid JSON` : "--props must be valid JSON or the path of a JSON file");
  }
}

export function parseArgs(argv) {
  const [cmd, ...rest] = argv;
  if (!cmd || cmd === "--help" || cmd === "-h" || cmd === "help") return { command: "help" };
  if (cmd === "--version" || cmd === "-v") return { command: "version" };
  if (rest.includes("--help") || rest.includes("-h")) return { command: "help" };
  const json = rest.includes("--json");
  if (cmd === "doctor") return { command: "doctor", json };
  if (cmd === "studio" || cmd === "preview") return studioArgs(rest);
  const spec = COMMANDS[cmd];
  if (!spec) throw new Error(`Unknown command: ${cmd}`);

  const positional = [];
  const extra = {};
  let mediaRoot;
  let props;
  let frames = [0];
  for (let i = 0; i < rest.length; i++) {
    const [, name, inline] = /^(--[^=]+)=(.*)$/s.exec(rest[i]) ?? [null, rest[i]];
    const value = () => {
      const v = inline ?? rest[++i];
      if (v == null) throw new Error(`${name} needs a value`);
      return v;
    };
    if (name === "--json") continue;
    if (name === "--media-root" || name === "--public-dir") mediaRoot = value();
    else if (name === "--props") props = readProps(value());
    else if (cmd === "still" && (name === "--frame" || name === "--frames")) {
      frames = value().split(",").map((n) => Number(n.trim() || NaN));
      if (!frames.every(Number.isInteger)) throw new Error("--frame takes frame numbers: --frame 0 or --frame 0,45,90 (negative ones count from the end)");
    } else if (!name.startsWith("--") && name !== "-q") positional.push(rest[i]);
    else if (cmd === "render" || cmd === "still") {
      const no = /^--no-/.test(name) && SWITCHES[`--${name.slice(5)}`];
      if (name === "--metadata") {
        const [, k, v] = /^([^=]+)=(.*)$/s.exec(value()) ?? [];
        if (!k) throw new Error("--metadata takes key=value");
        (extra.metadata ??= {})[k] = v;
      } else if (SWITCHES[name] || no) {
        if (inline != null && !/^(true|false)$/.test(inline)) throw new Error(`${name} is a switch: ${name} or ${name}=false`);
        extra[SWITCHES[name] ?? no] = (inline !== "false") === !no;
      } else if (VALUES[name]) extra[VALUES[name]] = value();
      else if (IGNORED.values.has(name) || IGNORED.switches.has(name)) {
        if (IGNORED.values.has(name)) value();
        // Una composición no se reparte entre procesos: pedir más no cambia nada, ni hace falta saberlo.
        if (name !== "--concurrency") (extra.ignored ??= []).push(name);
      } else throw new Error(`Unknown option: ${name}`);
    } else throw new Error(`Unknown option: ${name}`);
  }
  if (extra.log != null && !LOG_LEVELS.includes(extra.log)) throw new Error(`--log must be one of: ${LOG_LEVELS.join(", ")}`);
  if (extra.quiet) extra.log = "error";
  delete extra.quiet;
  if (!positional.length) throw new Error(`${cmd} needs an entry file`);
  const [min, max] = spec.positional;
  if (positional.length < min || positional.length > max) {
    throw new Error(spec.out ? `${cmd} needs an entry file, an optional composition id and an output file` : `${cmd} takes an entry file and an optional composition id`);
  }
  if (cmd === "compositions") return { command: cmd, entry: positional[0], json };
  const [entry, ...more] = positional;
  const out = spec.out ? more.pop() : undefined;
  const base = { command: cmd, entry, compositionId: more[0], out, mediaRoot, props, json, ...extra };
  if (cmd === "check") delete base.out;
  if (cmd === "still") base.frames = frames;
  return base;
}

function studioArgs(rest) {
  const own = { port: 0, open: true };
  const others = [];
  for (let i = 0; i < rest.length; i++) {
    const [, port] = /^--port(?:=(.*))?$/.exec(rest[i]) ?? [null, null];
    if (rest[i] === "--no-open") own.open = false;
    else if (port !== null) {
      own.port = Number((port ?? rest[++i]) || NaN);
      if (!Number.isInteger(own.port) || own.port < 0 || own.port > 65535) throw new Error("--port takes a port number: --port 3000");
    } else others.push(rest[i]);
  }
  const { entry, mediaRoot, props } = parseArgs(["check", ...others]);
  return { command: "studio", entry, mediaRoot, props, ...own };
}

export function inspectFfmpeg(encoders, hwaccels) {
  return { nvenc: /\bh264_nvenc\b/.test(encoders), cuda: /^\s*cuda\s*$/m.test(hwaccels) };
}

/** Salidas opcionales que esta versión de ffmpeg no puede hacer. */
export function missingOutputs(encoders) {
  const needs = { h265: "hevc_nvenc", av1: "av1_nvenc", vp8: "libvpx", vp9: "libvpx-vp9", prores: "prores_ks", dnxhr: "dnxhd", mp3: "libmp3lame", "webm sound": "libopus", webp: "libwebp" };
  return Object.entries(needs).filter(([, e]) => !new RegExp(`\\s${e}\\s`).test(encoders)).map(([name, e]) => `${name} (${e})`);
}

/** Revisión de un layout compilado: medios que no existen y los dibujos del fotograma que más lleva. */
export function checkLayout(layout, { exists, mediaRoot }) {
  const files = [...layout.streams.map((s) => s.file), ...(layout.images ?? []).filter((i) => !i.raw).map((i) => i.file), ...(layout.svgs ?? []).flatMap((v) => v.file ?? []), ...(layout.audio ? [layout.audio.file, ...(layout.audio.clips ?? []).flatMap((c) => c.file ?? [])] : [])];
  const fonts = (layout.fonts ?? []).flatMap((f) => f.file ?? []); // las descargadas están en la caché, con su ruta entera
  const missing = [...new Set(files)].filter((f) => !exists(mediaPath(mediaRoot, f)));
  missing.push(...[...new Set(fonts)].filter((f) => !exists(isAbsolute(f) ? f : mediaPath(mediaRoot, f))));
  const errors = missing.map((f) => `missing media: ${f} (looked in ${mediaRoot}; point --public-dir at the folder that has it)`);
  const maxDraws = layout.frames.reduce((n, f) => Math.max(n, drawCount(f.draws)), 0);
  return { missing, maxDraws, errors };
}

/** Barra de progreso en stderr: una línea que se reescribe en una terminal; con --json, un objeto por línea. */
export function progressLine({ stage, renderedFrames, totalFrames, progress, fps, etaSeconds }) {
  if (stage === "done") return "";
  const n = Math.round(progress * 24);
  const left = renderedFrames >= totalFrames ? "finishing" : etaSeconds == null ? "" : `${Math.round(fps)} fps, ${etaSeconds < 60 ? `${Math.ceil(etaSeconds)} s` : `${Math.floor(etaSeconds / 60)} min ${Math.round(etaSeconds % 60)} s`} left`;
  return `${"█".repeat(n)}${"░".repeat(24 - n)} ${renderedFrames}/${totalFrames} frames  ${left}`;
}

/** Opciones de api.mjs a partir de las de la CLI, con el progreso y los mensajes del motor. */
function hooks(args, signal) {
  const level = args.log ?? "info";
  const live = process.stderr.isTTY && !args.json && LOG_LEVELS.indexOf(level) >= LOG_LEVELS.indexOf("info");
  const clear = () => live && process.stderr.write("\r\x1b[K");
  return {
    ...args,
    signal,
    // Lo que diga ffmpeg sale siempre; los detalles del motor, desde info.
    onLog: (line) => {
      if (/^wgpu adapter/.test(line) && LOG_LEVELS.indexOf(level) < LOG_LEVELS.indexOf("info")) return;
      clear();
      console.error(line);
    },
    ...((live || args.progress) && {
      onProgress: (p) => {
        if (args.json) console.error(JSON.stringify({ progress: p }));
        else if (live) process.stderr.write(`\r\x1b[K${progressLine(p)}`);
        else console.error(p.stage === "done" ? "done" : progressLine(p));
      },
    }),
  };
}

async function render(args, signal) {
  const { files, ...result } = await api.render(hooks(args, signal));
  const timing = `compiled in ${result.compileSeconds.toFixed(1)} s, rendered at ${result.renderFps} fps (total ${result.totalSeconds.toFixed(1)} s)`;
  const { loudness: l } = result;
  const level = l ? `\nloudness: ${l.input} LUFS mixed, ${l.output} LUFS in the file (true peak ${l.peak} dBTP)` : "";
  return { result: files ? { ...result, files } : result, text: `${args.out}: ${result.frames} frames, ${result.renderFps ? timing : `total ${result.totalSeconds.toFixed(1)} s`}${level}` };
}

async function still(args, signal) {
  const { files, frames, composition, width, height, warnings } = await api.still(hooks(args, signal));
  return { result: { composition, files, frames, width, height, warnings }, text: files.join("\n") };
}

async function compositions(args) {
  const list = await getCompositions(args.entry);
  return { result: { compositions: list }, text: list.map((c) => `${c.id}  ${c.width}x${c.height}  ${c.fps} fps  ${c.durationInFrames} frames`).join("\n") };
}

/** Para revisar: lo que el motor pintaría aparte (HTML que pasa por un shader del proyecto) sale vacío, y sus archivos van a `files`. */
function blankShots() {
  const files = { streams: new Map(), images: new Map(), svgs: new Map(), fonts: new Map() };
  return {
    files: () => Object.fromEntries(Object.entries(files).map(([k, all]) => [k, [...all.values()]])),
    snapshot: {
      store: () => bitmapStore({ discard: true }),
      async take(layout, { width, height }) {
        for (const k in files) for (const x of layout[k] ?? []) if (x.file && !x.raw) files[k].set(String(x.file), x);
        return { data: new Uint8Array(width * height * 4), width, height };
      },
    },
  };
}

async function check(args) {
  const p = await prepare({ ...args, pages: { dry: true } }, { download: false });
  const { snapshot, files } = blankShots();
  const layout = await compileWith(p, { tolerant: true, bitmaps: bitmapStore({ discard: true }), snapshot });
  for (const [k, more] of Object.entries(files())) if (more.length) layout[k] = [...(layout[k] ?? []), ...more];
  const r = checkLayout(layout, { exists: existsSync, mediaRoot: p.mediaRoot });
  const { checkMedia } = await import("./probe.mjs");
  const media = await checkMedia(layout, { mediaRoot: p.mediaRoot });
  r.errors.push(...media.errors);
  const warnings = [...p.warnings, ...media.warnings];
  const lines = [
    `${p.info.id}: ${layout.frames.length} frames, ${layout.scene.width}x${layout.scene.height} at ${layout.scene.fps} fps, up to ${r.maxDraws} draws per frame`,
    ...r.errors.map((e) => `error: ${e}`),
    ...warnings.map((w) => `warning: ${w}`),
    r.errors.length ? "Not renderable: fix the errors above." : warnings.length ? "Renderable, with the warnings above." : "Renderable, nothing unsupported found.",
  ];
  return { ok: r.errors.length === 0, result: { composition: p.info.id, frames: layout.frames.length, durationSeconds: layout.frames.length / layout.scene.fps, maxDraws: r.maxDraws, missing: r.missing, errors: r.errors, warnings }, text: lines.join("\n") };
}

function run(cmd, args) {
  try {
    return execFileSync(cmd, args, { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
  } catch {
    return null;
  }
}

async function doctor() {
  const checks = [];
  const add = (ok, label, fix, optional = false) => checks.push({ ok, label, fix, optional });
  const node = Number(process.versions.node.split(".")[0]);
  add(node >= 22, `Node ${process.versions.node}`, "Node 22 or newer is required");
  const gpu = run("nvidia-smi", ["--query-gpu=name,driver_version", "--format=csv,noheader"]);
  add(!!gpu, gpu ? `NVIDIA GPU: ${gpu.trim().split("\n")[0]}` : "No NVIDIA GPU found", "Install an NVIDIA driver (nvidia-smi must work)");
  const enc = run("ffmpeg", ["-hide_banner", "-encoders"]);
  const hw = run("ffmpeg", ["-hide_banner", "-hwaccels"]);
  const ff = enc && hw ? inspectFfmpeg(enc, hw) : null;
  add(!!ff, ff ? "ffmpeg found" : "ffmpeg not found", "Install ffmpeg and put it on the PATH");
  add(!!ff?.nvenc, "ffmpeg has h264_nvenc", "Use an ffmpeg build with NVENC (e.g. gyan.dev full on Windows)");
  add(!!ff?.cuda, "ffmpeg has CUDA decoding", "Use an ffmpeg build with CUDA hwaccel");
  const without = enc ? missingOutputs(enc) : [];
  if (ff) add(!without.length, without.length ? `ffmpeg cannot write: ${without.join(", ")}` : "ffmpeg has the encoders of every output format", "Only needed for those formats: use a full ffmpeg build", true);
  try {
    const bin = await findBinary({ download: false });
    add(!!bin, bin ? `Engine: ${bin}` : "Engine not downloaded yet", "It downloads on the first render (or build it: npm run build)", true);
  } catch (e) {
    if (!e.olderEngine) throw e;
    add(false, `Engine: ${e.olderEngine} is too old`, e.message);
  }
  const { glMissing, glName, hasGl } = await import("./react/gl.mjs");
  if (hasGl()) {
    const why = glMissing();
    add(!why, why ? `WebGL does not work: @kmamal/gl ${why}` : `WebGL: ${glName()}`, "Only needed by projects that use it: update the GPU driver", true);
  }
  const { findWhisper, missingTools, hasModel, megabytes, MODEL, VOICES } = await import("./whisper.mjs");
  const whisper = findWhisper();
  add(!!whisper, whisper ? `Transcription: ${whisper.cli}` : "Transcription is not set up", `Only needed by \`fullgpu transcribe\`: ${missingTools() ?? "the first time, it downloads the model and builds whisper.cpp"}`, true);
  const { findLlama, VOICE } = await import("./llama.mjs");
  add(!!findLlama(), findLlama() ? `Voice: ${findLlama()}` : "Voice is not set up", "Only needed by `fullgpu speak`: the first time, it downloads llama.cpp and the model (3.6 GB)", true);
  const { MODELS } = await import("./reframe.mjs");
  const models = Object.entries({ transcribe: [MODEL, VOICES], speak: [...VOICE, MODEL, VOICES], reframe: MODELS, track: MODELS.slice(0, 1) });
  const absent = models.map(([name, all]) => [name, all.filter((m) => !hasModel(m)).reduce((n, m) => n + m.bytes, 0)]).filter(([, bytes]) => bytes);
  add(!absent.length, absent.length ? `Models to download: ${absent.map(([name, bytes]) => `${name} (${megabytes(bytes)})`).join(", ")}` : `The models of ${models.map(([name]) => name).join(", ")} are downloaded`, "Each command downloads what it needs the first time that it is used", true);
  const { findChrome, NO_CHROME } = await import("./chrome.mjs");
  let browser = null;
  let reason = NO_CHROME;
  try {
    browser = findChrome();
  } catch (e) {
    reason = e.message;
  }
  add(!!browser, browser ? `Browser for <iframe>: ${browser}` : "No browser for <iframe>", `Only needed to draw web pages: ${reason}`, true);
  const ok = checks.every((c) => c.ok || c.optional);
  const text = checks.map((c) => `${c.ok ? "ok  " : c.optional ? "note" : "fail"}  ${c.label}${c.ok ? "" : `\n      ${c.fix}`}`).join("\n");
  return { ok, result: { checks }, text };
}

/** Vista previa en el navegador; no vuelve hasta que la cierran. */
async function studio(args) {
  if (!existsSync(resolve(args.entry))) throw new Error(`Entry file not found: ${args.entry}`);
  const { runStudio } = await import("./studio/run.mjs");
  return runStudio({ ...args, exe: await findBinary(), cli: fileURLToPath(import.meta.url), mediaRoot: (kind) => mediaRootFor(args, kind) });
}

const CANCELLABLE = new Set(["render", "still"]);
const HANDLERS = { render, still, compositions, check, doctor, studio };

/** Órdenes con su propio archivo: leen sus argumentos y devuelven el código de salida. */
const OWN = { bundle: "./bundle.mjs", captions: "./subtitles.mjs", match: "./match.mjs", mcp: "./mcp.mjs", reframe: "./reframe.mjs", scenes: "./scenes.mjs", scopes: "./scopes.mjs", serve: "./serve.mjs", speak: "./speak.mjs", stabilize: "./stabilize.mjs", timeline: "./timeline.mjs", track: "./track.mjs", transcribe: "./transcribe.mjs" };

export async function main(argv = process.argv.slice(2)) {
  if (Object.hasOwn(OWN, argv[0] ?? "")) {
    process.exitCode = await (await import(OWN[argv[0]])).main(argv.slice(1));
    return;
  }
  let args;
  try {
    args = parseArgs(argv);
  } catch (e) {
    if (argv.includes("--json")) console.log(JSON.stringify({ ok: false, command: argv[0], error: e.message }));
    else console.error(`${e.message}\n\n${USAGE}`);
    process.exit(2);
  }
  if (args.command === "help") return console.log(USAGE);
  if (args.command === "version") return console.log(version());
  // Un Ctrl-C espera a que el motor borre lo que tiene a medias; el segundo, no.
  const cancel = new AbortController();
  const stop = () => {
    if (cancel.signal.aborted) process.exit(130);
    cancel.abort(new Error("cancelled"));
  };
  if (CANCELLABLE.has(args.command)) for (const s of ["SIGINT", "SIGTERM"]) process.on(s, stop);
  try {
    const { ok = true, result, text } = await HANDLERS[args.command](args, cancel.signal);
    if (args.ignored) result.warnings.push(`${args.ignored.join(", ")}: accepted for compatibility with Remotion, without effect here`);
    if (args.json) console.log(JSON.stringify({ ok, command: args.command, ...result }));
    else {
      for (const w of args.command === "check" || args.log === "error" ? [] : result.warnings ?? []) console.error(`warning: ${w}`);
      console.log(text);
    }
    if (!ok) process.exit(1);
  } catch (e) {
    if (args.json) console.log(JSON.stringify({ ok: false, command: args.command, error: e.message }));
    else console.error(`${process.stderr.isTTY && CANCELLABLE.has(args.command) ? "\r\x1b[K" : ""}Error: ${e.message}`);
    process.exit(cancel.signal.aborted ? 130 : 1);
  }
}

// Se ejecuta como programa también a través de enlaces (npm link, instalación desde una carpeta, pnpm): se comparan
// rutas reales, no la del enlace.
const real = (p) => {
  try {
    return realpathSync(p);
  } catch {
    return p;
  }
};
const cliArg = process.argv[1] ? real(resolve(process.argv[1])) : "";
if (cliArg === real(fileURLToPath(import.meta.url)) || /[\\/]fullgpu(\.cmd|\.ps1)?$/.test(process.argv[1] ?? "")) main();
