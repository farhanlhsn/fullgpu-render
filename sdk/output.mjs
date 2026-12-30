// Qué archivo sale: de las opciones de `render` y `still` (con los nombres de Remotion) y la extensión de la salida a lo que
// entiende el motor (native/src/export.rs). Aquí no se lanza ni se lee nada, así que las combinaciones imposibles se saben
// antes de empezar.
import { extname, join, resolve } from "node:path";
import { availableParallelism } from "node:os";

const NVENC_PIXELS = { yuv420p: "nv12", yuv420p10le: "p010le", yuv444p: "yuv444p", yuv444p10le: "yuv444p16le" };
const same = (...names) => Object.fromEntries(names.map((n) => [n, n]));

/**
 * Códecs de vídeo: contenedores (el primero, el de por defecto), formatos de píxel (nombre de la opción -> cómo sale de la GPU)
 * y límites de --crf.
 */
const VIDEO = {
  h264: { encoder: "h264_nvenc", containers: ["mp4", "mov", "mkv", "ts", "mxf"], pixels: NVENC_PIXELS, crf: [1, 51] },
  h265: { encoder: "hevc_nvenc", containers: ["mp4", "mov", "mkv", "ts"], pixels: NVENC_PIXELS, crf: [0, 51] },
  av1: { encoder: "av1_nvenc", containers: ["mp4", "webm", "mkv"], pixels: { yuv420p: "nv12", yuv420p10le: "p010le" }, crf: [0, 63] },
  vp8: { encoder: "libvpx", containers: ["webm", "mkv"], pixels: { yuv420p: "nv12", yuva420p: "yuva420p" }, crf: [4, 63] },
  vp9: { encoder: "libvpx-vp9", containers: ["webm", "mkv"], pixels: { yuv420p: "nv12", ...same("yuva420p", "yuv444p", "yuv420p10le", "yuv422p10le", "yuv444p10le") }, crf: [0, 63] },
  prores: { encoder: "prores_ks", containers: ["mov", "mkv", "mxf"], pixels: same("yuv422p10le", "yuv444p10le", "yuva444p10le"), profile: "--prores-profile" },
  dnxhr: { encoder: "dnxhd", containers: ["mov", "mxf", "mkv"], pixels: same("yuv422p", "yuv422p10le", "yuv444p10le"), profile: "--dnxhr-profile", min: [256, 120] },
};
/** Los que guardan HDR de forma que los reproductores lo entiendan: un H.264 de 10 bits casi ninguno lo abre. */
const HDR = ["h265", "av1", "vp9", "prores", "dnxhr"];
const SOUND_ONLY = { mp3: ["mp3"], aac: ["aac", "m4a"], wav: ["wav"] };
export const CODECS = [...Object.keys(VIDEO), "h264-mkv", "h264-ts", "gif", ...Object.keys(SOUND_ONLY)];
/** Códec de cada extensión cuando no se dice, como en Remotion. */
const FROM_EXTENSION = { mp4: "h264", mkv: "h264", ts: "h264", mov: "prores", webm: "vp8", gif: "gif", mxf: "dnxhr", mp3: "mp3", aac: "aac", m4a: "aac", wav: "wav" };
const HDR_FROM_EXTENSION = { ...FROM_EXTENSION, mp4: "h265", mkv: "h265", ts: "h265", webm: "vp9" };

/** Códecs de sonido: codificador, si tiene tasa, el archivo en el que se mezcla y en qué contenedores cabe. */
const AUDIO = {
  aac: { encoder: "aac", bitrate: true, temp: "m4a", containers: ["mp4", "mov", "mkv", "ts"] },
  mp3: { encoder: "libmp3lame", bitrate: true, temp: "mp3", containers: ["mp4", "mov", "mkv", "ts"] },
  opus: { encoder: "libopus", bitrate: true, temp: "ogg", containers: ["mp4", "mkv", "webm"] },
  "pcm-16": { encoder: "pcm_s16le", temp: "wav", containers: ["mp4", "mov", "mkv", "mxf"] },
  "pcm-24": { encoder: "pcm_s24le", temp: "wav", containers: ["mp4", "mov", "mkv", "mxf"] },
};
/** Con qué va cada archivo de solo sonido; el primero, si no se dice. */
const AUDIO_FILES = { mp3: ["mp3"], aac: ["aac"], m4a: ["aac"], wav: ["pcm-16", "pcm-24"], ogg: ["opus"], opus: ["opus"] };

const PRORES = { "4444-xq": "4444xq", 4444: "4444", hq: "hq", standard: "standard", light: "lt", proxy: "proxy" };
/** Perfiles de DNxHR, de menos a más calidad, y lo que guarda cada uno. */
const DNXHR = { lb: "yuv422p", sq: "yuv422p", hq: "yuv422p", hqx: "yuv422p10le", 444: "yuv444p10le" };
/** Fotogramas por segundo que admite un MXF. */
const MXF_RATES = [23.976, 24, 25, 29.97, 30, 48, 50, 59.94, 60, 100, 119.88, 120];
/** Los de x264, para los scripts que ya los usan: de más rápido a mejor. */
const X264_PRESETS = { ultrafast: "p1", superfast: "p1", veryfast: "p2", faster: "p3", fast: "p3", medium: "p4", slow: "p5", slower: "p6", veryslow: "p7", placebo: "p7" };
export const IMAGE_FORMATS = { png: "png", jpeg: "jpg", webp: "webp" };
const IMAGE_FROM_EXTENSION = { png: "png", jpg: "jpeg", jpeg: "jpeg", webp: "webp" };

const list = (names) => names.join(", ");
const oneOf = (value, names, option) => {
  if (!names.includes(value)) throw new Error(`${option} must be one of: ${list(names)} (got ${value})`);
  return value;
};
const number = (value, option, { min = -Infinity, max = Infinity, integer = false } = {}) => {
  const n = typeof value === "string" && value.trim() === "" ? NaN : Number(value);
  if (!Number.isFinite(n) || n < min || n > max || (integer && !Number.isInteger(n))) {
    const range = max < Infinity ? ` from ${min} to ${max}` : min > -Infinity ? ` ≥ ${min}` : "";
    throw new Error(`${option} must be ${integer ? "a whole number" : "a number"}${range} (got ${value})`);
  }
  return n;
};
const rate = (value, option) => {
  if (!/^\d+(\.\d+)?[kKmM]?$/.test(String(value))) throw new Error(`${option} takes a bitrate such as 512K, 8M or 8000000 (got ${value})`);
  // Para ffmpeg una "m" minúscula son milésimas.
  return String(value).toUpperCase();
};

/**
 * Calidad constante de NVENC (-cq, preset p4) que da la misma calidad que un --crf de x264 y x265 (medium) y de SVT-AV1 (8):
 * medido con SSIM y VMAF en cuatro vídeos (textos, móviles y capturas de pantalla), con los puntos de en medio interpolados.
 * Depende de lo que se vea: en H.264 y H.265 varía unos ±3, y en AV1, ±6.
 */
const NVENC_QUALITY = {
  h264: [[1, 1], [14, 20], [18, 23.5], [23, 29], [28, 34.5], [33, 40.5], [51, 51]],
  h265: [[0, 1], [14, 22], [18, 26], [23, 30], [28, 34.5], [33, 39], [51, 51]],
  av1: [[0, 1], [15, 31], [23, 35], [30, 38], [40, 42.5], [50, 47], [63, 63]],
};
export function nvencQuality(codec, crf) {
  const t = NVENC_QUALITY[codec];
  const i = Math.max(1, t.findIndex(([c]) => crf <= c));
  const [[a, qa], [b, qb]] = [t[i - 1], t[i]];
  return Math.round((qa + ((crf - a) / (b - a)) * (qb - qa)) * 10) / 10; // el 0 de -cq no es la mejor calidad: es "automático"
}

/** Tasa y calidad de NVENC. Sin nada, 8 Mbit/s. */
function nvencOptions(codec, o, fps) {
  const preset = X264_PRESETS[o.x264Preset] ?? o.preset ?? "p4";
  const out = [["preset", preset], ["tune", "hq"]];
  if (o.crf != null) out.push(["rc", "vbr"], ["cq", String(nvencQuality(codec, o.crf))], ["b", "0"]);
  else out.push(["b", o.videoBitrate ?? "8M"]);
  if (o.maxRate) out.push(["maxrate", o.maxRate]);
  if (o.bufferSize) out.push(["bufsize", o.bufferSize]);
  out.push(["g", String(o.gop ?? Math.round(2 * fps))]);
  return out;
}

/** VP8 y VP9, en la CPU: con los --crf por defecto de Remotion. */
function vpxOptions(codec, o, { alpha, pixels }) {
  const out = [["deadline", "good"], ["cpu-used", codec === "vp8" ? "4" : "3"], ["threads", String(Math.min(16, availableParallelism()))]];
  if (codec === "vp9") out.push(["row-mt", "1"], ["tile-columns", "2"]);
  if (o.videoBitrate) out.push(["b", o.videoBitrate]);
  // En VP8 la tasa es un tope también con calidad constante, y su 0 no significa "sin tope".
  else out.push(["crf", String(o.crf ?? (codec === "vp8" ? 9 : 28))], ["b", codec === "vp8" ? "200M" : "0"]);
  if (o.maxRate) out.push(["maxrate", o.maxRate]);
  if (o.bufferSize) out.push(["bufsize", o.bufferSize]);
  if (o.gop != null) out.push(["g", String(o.gop)]);
  if (alpha) out.push(["auto-alt-ref", "0"]); // sus fotogramas ocultos no pueden llevar alfa
  if (pixels === "nv12") out.push(["pix_fmt", "yuv420p"]);
  return out;
}

const metadataPairs = (m) => {
  const pairs = Object.entries(m ?? {}).map(([k, v]) => [k, String(v)]);
  const bad = pairs.find(([k]) => !k || /[=\s]/.test(k));
  if (bad) throw new Error(`metadata keys cannot be empty or have spaces or "=" (got "${bad[0]}")`);
  return pairs;
};

/** Opciones comunes, ya revisadas y con sus tipos. */
function check(o) {
  const c = { ...o };
  const has = (k) => c[k] != null;
  if (has("x264Preset")) oneOf(c.x264Preset, Object.keys(X264_PRESETS), "--x264-preset");
  if (has("preset")) c.preset = X264_PRESETS[c.preset] ?? oneOf(String(c.preset), ["p1", "p2", "p3", "p4", "p5", "p6", "p7"], "--preset");
  if (has("videoBitrate") && has("crf")) throw new Error("--crf and --video-bitrate cannot be used together: one sets the quality, the other the size");
  for (const [k, option] of [["videoBitrate", "--video-bitrate"], ["maxRate", "--max-rate"], ["bufferSize", "--buffer-size"], ["audioBitrate", "--audio-bitrate"]]) {
    if (has(k)) c[k] = rate(c[k], option);
  }
  if (has("gop")) c.gop = number(c.gop, "--gop", { min: 1, integer: true });
  if (has("sampleRate")) c.sampleRate = number(c.sampleRate, "--sample-rate", { min: 8000, max: 192000, integer: true });
  if (has("loudness")) c.loudness = number(c.loudness, "--loudness", { min: -70, max: -5 });
  if (has("jpegQuality")) c.jpegQuality = number(c.jpegQuality, "--jpeg-quality", { min: 0, max: 100 });
  if (has("everyNthFrame")) c.everyNthFrame = number(c.everyNthFrame, "--every-nth-frame", { min: 1, integer: true });
  if (has("scale")) {
    c.scale = number(c.scale, "--scale", { max: 16, min: 0 });
    if (c.scale === 0) throw new Error("--scale must be greater than 0");
  }
  if (has("numberOfGifLoops")) c.numberOfGifLoops = number(c.numberOfGifLoops, "--number-of-gif-loops", { min: 0, max: 65535, integer: true });
  if (has("proResProfile")) c.proResProfile = oneOf(String(c.proResProfile), Object.keys(PRORES), "--prores-profile");
  if (has("dnxhrProfile")) c.dnxhrProfile = oneOf(String(c.dnxhrProfile), ["lb", "sq", "hq", "hqx", "444"], "--dnxhr-profile");
  if (has("hdr")) oneOf(c.hdr, ["pq", "hlg"], "--hdr");
  if (has("hdrPeak")) {
    if (c.hdr !== "pq") throw new Error("--hdr-peak is only for --hdr pq (HLG adapts to each screen by itself)");
    c.hdrPeak = number(c.hdrPeak, "--hdr-peak", { min: 203, max: 10000 });
  }
  if (has("audioCodec")) oneOf(c.audioCodec, Object.keys(AUDIO), "--audio-codec");
  if (has("colorSpace")) {
    if (c.colorSpace === "bt601") throw new Error("--color-space bt601 is not supported: use bt709 (default) or bt2020-ncl");
    c.colorSpace = c.colorSpace === "default" ? "bt709" : oneOf(c.colorSpace, ["bt709", "bt2020-ncl"], "--color-space");
    if (has("hdr") && c.colorSpace !== "bt2020-ncl") throw new Error("--hdr always uses the colors of BT.2020: drop --color-space");
  }
  c.metadata = metadataPairs(c.metadata);
  return c;
}

const extension = (out) => extname(out).slice(1).toLowerCase();

/** Códec (sin los alias h264-mkv y h264-ts) y contenedor de una salida. */
function codecOf(o, out) {
  const ext = extension(out);
  if (o.codec != null) oneOf(o.codec, CODECS, "--codec");
  const [, base, forced] = /^(h264)-(mkv|ts)$/.exec(o.codec ?? "") ?? [];
  const codec = base ?? o.codec ?? (o.hdr ? HDR_FROM_EXTENSION : FROM_EXTENSION)[ext] ?? o.defaultCodec;
  const known = Object.keys(FROM_EXTENSION).map((e) => `.${e}`);
  if (!ext) throw new Error(`The output needs an extension (${list(known)}) or, for a folder of images, --sequence: ${out}`);
  if (IMAGE_FROM_EXTENSION[ext]) throw new Error(`${out} is an image: use \`fullgpu still\` for one frame or --sequence with a folder for many`);
  if (!FROM_EXTENSION[ext]) throw new Error(`Unknown output extension .${ext} (known: ${list(known)})`);
  const containers = forced ? [forced] : (VIDEO[codec]?.containers ?? SOUND_ONLY[codec] ?? [codec]);
  if (!containers.includes(ext)) {
    throw new Error(`${o.codec ?? codec} cannot go in a .${ext} file: use ${containers.map((e) => `.${e}`).join(" or ")}${o.codec ? ` or drop --codec to get ${FROM_EXTENSION[ext]}` : ""}`);
  }
  return { codec, container: ext };
}

/** Lo que solo vale para algunos códecs, en vez de no hacer nada en silencio. */
function reject(o, codec, rules) {
  for (const [key, option, ok, hint] of rules) if (o[key] != null && !ok) throw new Error(`${option} does not apply to ${codec}${hint ? `: ${hint}` : ""}`);
}

/**
 * Revisa las opciones de un vídeo, un GIF, un audio o una secuencia de imágenes. Da { kind, codec, container, alpha, warnings } y
 * `engine({ fps, seconds, transparent, files })`, que da la salida para el motor cuando ya se conoce la composición.
 */
export function videoOutput(options, out) {
  const o = check(options);
  if (o.sequence) return sequenceOutput(o);
  const { codec, container } = codecOf(o, out);
  const warnings = [];
  const v = VIDEO[codec];
  const nvenc = v?.encoder.endsWith("_nvenc");
  const steps = v?.profile ? `its quality is ${v.profile}` : "";
  reject(o, codec, [
    ["crf", "--crf", v?.crf, steps],
    ["videoBitrate", "--video-bitrate", v?.crf, steps],
    ["maxRate", "--max-rate", v?.crf],
    ["bufferSize", "--buffer-size", v?.crf],
    ["preset", "--preset", nvenc, "it is a preset of NVENC (h264, h265 and av1)"],
    ["x264Preset", "--x264-preset", nvenc, "it is only for h264, h265 and av1"],
    ["gop", "--gop", v?.crf],
    ["proResProfile", "--prores-profile", codec === "prores"],
    ["dnxhrProfile", "--dnxhr-profile", codec === "dnxhr"],
    ["numberOfGifLoops", "--number-of-gif-loops", codec === "gif"],
    ["pixelFormat", "--pixel-format", v],
  ]);
  if (o.hdr && !HDR.includes(codec)) throw new Error(`${codec} cannot store HDR: use ${HDR.slice(0, -1).join(", ")} or ${HDR.at(-1)}`);
  if (o.crf != null) o.crf = number(o.crf, `--crf for ${codec}`, { min: v.crf[0], max: v.crf[1] });
  if ((o.maxRate || o.bufferSize) && !nvenc && !o.videoBitrate) throw new Error(`--max-rate and --buffer-size with ${codec} also need --video-bitrate`);
  // En Remotion es el formato de los fotogramas intermedios, que aquí no existen: solo dice si un GIF es transparente.
  if (o.imageFormat != null) oneOf(o.imageFormat, ["png", "jpeg", "none"], "--image-format for a video");
  const audio = soundOutput(o, codec, container);
  const common = { codec, container, warnings, sound: audio.any };
  const shared = { metadata: o.metadata, audio: undefined };

  if (SOUND_ONLY[codec]) {
    return { ...common, kind: "audio", alpha: false, engine: ({ seconds }) => ({ ...shared, kind: "audio", audio: { ...audio.spec, container, seconds, silence: true } }) };
  }
  if (codec === "gif") {
    const loops = o.numberOfGifLoops == null ? 0 : o.numberOfGifLoops === 0 ? -1 : o.numberOfGifLoops; // ffmpeg: 0 es sin fin
    // Un GIF no tiene medias tintas (un píxel se ve o no), así que solo es transparente si se pide, como en Remotion.
    return { ...common, kind: "gif", alpha: (transparent) => o.imageFormat === "png" || (transparent === "explicit" && o.imageFormat == null), engine: () => ({ ...shared, kind: "gif", pixels: "rgba", loops }) };
  }

  const profile = codec === "dnxhr" ? (o.dnxhrProfile ?? (o.hdr ? "hqx" : "hq")) : (o.proResProfile ?? "hq");
  const four = profile.startsWith("4444");
  let formats = Object.keys(v.pixels);
  if (codec === "prores") formats = four ? ["yuva444p10le", "yuv444p10le"] : ["yuv422p10le"];
  if (codec === "dnxhr") formats = [DNXHR[profile]];
  const asked = o.pixelFormat;
  if (o.hdr) {
    const deep = formats.filter((f) => f.endsWith("10le"));
    if (!deep.length) throw new Error(`HDR needs 10 bits, and dnxhr ${profile} has 8: use --dnxhr-profile hqx or 444`);
    if (asked != null && formats.includes(asked) && !deep.includes(asked)) throw new Error(`HDR needs 10 bits: use --pixel-format ${deep.join(" or ")}`);
    formats = deep;
  }
  if (asked != null && !formats.includes(asked)) {
    const hint = codec === "prores" && asked === "yuva444p10le" ? "; transparency needs --prores-profile 4444 or 4444-xq" : asked.startsWith("yuva") && nvenc ? "; for a transparent video use vp8, vp9 or prores with --prores-profile 4444" : "";
    throw new Error(`${codec}${v.profile ? ` ${profile}` : ""} cannot store ${asked} (it can: ${list(formats)})${hint}`);
  }
  if (codec === "vp8" || codec === "vp9") warnings.push(`${codec} is encoded on the CPU (libvpx), much slower than h264, h265 or av1`);
  const pixelFormat = (transparent) => asked ?? (v.profile || o.hdr ? formats[0] : transparent === "explicit" && v.pixels.yuva420p ? "yuva420p" : "yuv420p");
  return {
    ...common,
    kind: "video",
    ...(v.min && { min: v.min }),
    /** Si el fondo transparente de la composición sale transparente. "explicit": el que se ha pedido, no el de no poner ninguno. */
    alpha: (transparent) => pixelFormat(transparent).startsWith("yuva"),
    pixelFormat,
    engine: ({ fps, seconds, transparent, partial }) => {
      const format = pixelFormat(transparent);
      const pixels = v.pixels[format];
      const spec = { encoder: v.encoder, container };
      if (container === "mxf" && !MXF_RATES.some((r) => Math.abs(r - fps) < 0.002)) throw new Error(`MXF cannot go at ${Number(fps.toFixed(3))} fps: use ${MXF_RATES.slice(0, -1).join(", ")} or ${MXF_RATES.at(-1)}`);
      if (nvenc) spec.options = nvencOptions(codec, o, fps);
      else if (codec === "prores") spec.options = [["profile", PRORES[profile]], ["vendor", "apl0"]];
      else if (codec === "dnxhr") spec.options = [["profile", `dnxhr_${profile}`]];
      else spec.options = vpxOptions(codec, o, { alpha: format.startsWith("yuva"), pixels });
      if (codec === "h265" && (container === "mp4" || container === "mov")) spec.tag = "hvc1";
      return { ...shared, kind: "video", pixels, color: o.hdr ? `bt2020-${o.hdr}` : (o.colorSpace ?? "bt709"), ...(o.hdr === "pq" && { peak: Math.round(o.hdrPeak ?? 1000) }), video: spec, audio: audio.engine({ seconds, partial }) };
    },
  };
}

/** Códecs que se pueden cortar por sus fotogramas clave y volver a unir sin recodificar (chunks.mjs). */
export const SPLITTABLE = Object.keys(VIDEO).filter((c) => VIDEO[c].encoder.endsWith("_nvenc"));

/** La imagen ("video", siempre en un MP4, que guarda los tiempos exactos) o el sonido ("audio") de un vídeo que se hace por partes. */
export function partOf(plan, part) {
  oneOf(part, ["video", "audio"], "part");
  if (plan.kind !== "video" || !SPLITTABLE.includes(plan.codec)) throw new Error(`${plan.codec} cannot be rendered in parts (these can: ${list(SPLITTABLE)})`);
  if (part === "video") {
    const engine = (known) => {
      const out = plan.engine(known);
      return { ...out, metadata: [], video: { ...out.video, container: "mp4" } };
    };
    return { ...plan, container: "mp4", sound: false, engine };
  }
  if (!plan.sound) throw new Error("this video has no sound");
  const { audio } = plan.engine({ fps: 1, seconds: 1 });
  return { ...plan, kind: "audio", container: audio.container, engine: (known) => ({ kind: "audio", metadata: [], audio: plan.engine(known).audio }) };
}

/** Lo que calculateMetadata() puede decir de la salida; lo que se pide al renderizar manda sobre ello. */
const DEFAULTS = { defaultCodec: "codec", defaultPixelFormat: "pixelFormat", defaultProResProfile: "proResProfile", defaultVideoImageFormat: "imageFormat", defaultSampleRate: "sampleRate" };

/** La salida con los valores por defecto de la composición (`info`) que valgan para el archivo pedido; los demás se avisan. */
export function withDefaults(plan, options, out, info, warn) {
  let known = options;
  for (const [from, to] of Object.entries(DEFAULTS)) {
    if (info[from] == null || options[to] != null) continue;
    try {
      const next = videoOutput({ ...known, [to]: info[from] }, out);
      if (next.kind !== "audio") [plan, known] = [next, { ...known, [to]: info[from] }];
    } catch (e) {
      warn(`${from} from calculateMetadata() is ignored: ${e.message}`);
    }
  }
  return plan;
}

/** El sonido de una salida: su códec, y si hace falta que dure lo mismo que el vídeo. */
function soundOutput(o, codec, container) {
  const only = SOUND_ONLY[codec];
  const silent = codec === "gif" || o.muted;
  if (only && o.muted) throw new Error(`--muted leaves nothing in a ${codec} file`);
  if (o.loudness != null && silent) throw new Error(`--loudness needs sound (this one is ${codec === "gif" ? "a GIF" : "muted"})`);
  if (o.separateAudioTo && (only || silent)) throw new Error(`--separate-audio-to needs a video with sound (this one is ${only ? "only audio" : codec === "gif" ? "a GIF" : "muted"})`);
  const own = only && AUDIO_FILES[codec];
  const target = o.separateAudioTo ? extension(o.separateAudioTo) : container;
  const fromFile = o.separateAudioTo && AUDIO_FILES[target];
  if (o.separateAudioTo && !fromFile) throw new Error(`--separate-audio-to takes an audio file (${Object.keys(AUDIO_FILES).map((e) => `.${e}`).join(", ")})`);
  const fallback = container === "webm" || codec === "vp8" || codec === "vp9" ? "opus" : container === "mxf" || codec === "dnxhr" ? "pcm-24" : codec === "prores" ? "pcm-16" : "aac";
  const fits = own || fromFile;
  const name = o.audioCodec ?? fits?.[0] ?? fallback;
  const a = AUDIO[name];
  if (fits ? !fits.includes(name) : codec !== "gif" && !a.containers.includes(container)) {
    const ok = fits || Object.keys(AUDIO).filter((k) => AUDIO[k].containers.includes(container));
    throw new Error(`--audio-codec ${name} cannot go in a .${target} file (it can: ${list(ok)})`);
  }
  if (o.audioBitrate && !a.bitrate) throw new Error(`--audio-bitrate does not apply to ${name}, which is not compressed`);
  const sampleRate = o.sampleRate ?? 48000;
  if (container === "mxf" && !fromFile && sampleRate !== 48000) throw new Error(`the sound of an .mxf file is always at 48000 Hz (got --sample-rate ${sampleRate})`);
  if (name === "opus" && ![48000, 24000, 16000, 12000, 8000].includes(sampleRate)) throw new Error(`opus only works at 48000, 24000, 16000, 12000 or 8000 Hz (got --sample-rate ${sampleRate})`);
  const spec = { encoder: a.encoder, options: a.bitrate ? [["b", o.audioBitrate ?? "192K"]] : [], rate: sampleRate, container: fromFile ? target : a.temp, ...(o.loudness != null && { loudness: o.loudness }) };
  return {
    any: !silent,
    spec,
    engine: ({ seconds, partial }) => {
      const force = (o.enforceAudioTrack || o.separateAudioTo) && !silent;
      const out = { ...spec };
      // El sonido de un vídeo entero puede durar más o menos que la imagen, como siempre; el de un trozo, no.
      if (force || partial) out.seconds = seconds;
      if (force) out.silence = true;
      if (o.separateAudioTo) out.file = resolve(o.separateAudioTo);
      return out;
    },
  };
}

/** `-q:v` de mjpeg más parecido a la calidad de JPEG de siempre (la de libjpeg y la de Chrome). */
export const jpegScale = (quality) => Math.min(31, Math.max(1, Math.round((quality < 50 ? 5000 / Math.max(1, quality) : 200 - 2 * quality) * 0.13)));

function imageSpec(format, quality = 80) {
  if (format === "png") return { pixels: "rgba", video: { encoder: "png", options: [["pred", "mixed"]], container: "png" } };
  if (format === "webp") return { pixels: "rgba", video: { encoder: "libwebp", options: [["quality", String(quality)]], container: "webp" } };
  return { pixels: quality >= 90 ? "yuvj444p" : "yuvj420p", video: { encoder: "mjpeg", options: [["q:v", String(jpegScale(quality))], ["qmin", "1"], ["huffman", "optimal"]], container: "jpg" } };
}

const imageFormat = (format) => {
  if (format === "pdf") throw new Error("pdf output is not supported (png, jpeg and webp are)");
  return oneOf(format, Object.keys(IMAGE_FORMATS), "--image-format");
};

/** Una carpeta con una imagen por fotograma. */
function sequenceOutput(o) {
  if (o.codec != null) throw new Error("--sequence writes images: it cannot be used with --codec");
  if (o.captions != null) throw new Error("--captions needs a video, and this is a set of images");
  if (o.hdr) throw new Error(`images cannot store HDR here: render a video with ${HDR.join(", ")}`);
  const format = imageFormat(o.imageFormat ?? "jpeg");
  const spec = imageSpec(format, o.jpegQuality);
  return { kind: "frames", codec: format, container: IMAGE_FORMATS[format], alpha: spec.pixels === "rgba", sound: false, warnings: [], engine: ({ files }) => ({ ...spec, kind: "frames", files }) };
}

/** Las opciones de `still`: el formato sale de --image-format o de la extensión (PNG si no la hay). */
export function stillOutput(options, out) {
  const o = check(options);
  const ext = extension(out);
  if (ext && !IMAGE_FROM_EXTENSION[ext] && ext !== "pdf") throw new Error(`Unknown image extension .${ext} (known: .png, .jpeg, .jpg, .webp)`);
  const fromFile = ext === "pdf" ? "pdf" : IMAGE_FROM_EXTENSION[ext];
  const format = imageFormat(o.imageFormat ?? fromFile ?? "png");
  if (fromFile && fromFile !== format) throw new Error(`--image-format ${format} does not match the .${ext} extension`);
  const { sequence, codec, ...rest } = o;
  return sequenceOutput({ ...rest, imageFormat: format });
}

/**
 * --frames: "5", "0-9" (con el 9), "100-", o una lista: "0,30-59,90-". También un número, [inicio, fin | null] o una lista de
 * ellos. Da { spans: [[a, b], ...], images }: `images` si son varios fotogramas sueltos, que salen como imágenes.
 */
export function parseFrames(value, total) {
  const bad = (why) => new Error(`--frames takes 5, 0-9, 100- or a list like 0,30-59,90-: ${why}`);
  const pieces = typeof value === "string" ? value.split(",") : Array.isArray(value) && value.some(Array.isArray) ? value : [value];
  const spans = pieces.map((p) => {
    if (typeof p === "number") return [p, p];
    if (Array.isArray(p) && p.length === 2) return [p[0], p[1] ?? total - 1];
    const [, a, dash, b] = /^\s*(\d+)\s*(?:(-)\s*(\d+)?)?\s*$/.exec(String(p)) ?? [];
    if (a == null) throw bad(`got "${p}"`);
    return [Number(a), dash ? (b == null ? total - 1 : Number(b)) : Number(a)];
  });
  spans.forEach(([a, b], i) => {
    if (![a, b].every((n) => Number.isInteger(n) && n >= 0)) throw bad(`got ${JSON.stringify(value)}`);
    if (a >= total || b >= total) throw new Error(`frame ${Math.max(a, b)} is outside the composition (0-${total - 1})`);
    if (b < a) throw bad(`${a}-${b} ends before it starts`);
    if (i && a <= spans[i - 1][1]) throw bad(`the ranges must be in order and not overlap (${a} after ${spans[i - 1][1]})`);
  });
  const alone = pieces.every((p) => typeof p === "number" || (typeof p === "string" && !p.includes("-")));
  return { spans, images: alone && spans.length > 1 };
}

/** Los fotogramas de la composición que salen, en orden. */
export function frameList(spans, every = 1) {
  return spans.flatMap(([a, b]) => Array.from({ length: Math.floor((b - a) / every) + 1 }, (_, i) => a + i * every));
}

/** Rutas de una secuencia de imágenes, con el número del fotograma con tantas cifras como el último. */
export function sequenceFiles(folder, frames, container, pattern = "element-[frame].[ext]") {
  if (!pattern.includes("[frame]") && frames.length > 1) throw new Error(`--image-sequence-pattern needs [frame] (got ${pattern})`);
  const digits = String(frames.at(-1)).length;
  return frames.map((f) => join(resolve(folder), pattern.replaceAll("[frame]", String(f).padStart(digits, "0")).replaceAll("[ext]", container)));
}

/** Tamaño de la salida: hacia abajo, para que lo pintado llegue a todos los bordes. En 4:2:0, ampliado o reducido, en pares. */
export function outputSize({ width, height }, scale = 1, even = false) {
  const fit = (v) => {
    const px = Math.floor(v * scale + 1e-6);
    return Math.max(even ? 2 : 1, scale !== 1 && even ? px - (px % 2) : px);
  };
  return { width: fit(width), height: fit(height) };
}
