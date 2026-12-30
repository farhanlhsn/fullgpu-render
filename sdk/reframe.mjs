// Reencuadrar: de un vídeo ancho a uno alto o cuadrado (o al revés), siguiendo a quien sale en él. El motor busca caras, personas, animales,
// vehículos y pelotas (native/src/subjects.rs), follow.mjs elige a quién se sigue y por dónde va el encuadre, y aquí se guarda para
// `<Video reframe>` o se renderiza ya recortado.
import { existsSync, mkdirSync, renameSync, writeFileSync } from "node:fs";
import { dirname, extname, resolve } from "node:path";
import { render } from "./api.mjs";
import { composition, probeSize, video } from "./compose.mjs";
import { followOf } from "./follow.mjs";
import { probeFile } from "./probe.mjs";
import { survey } from "./scenes.mjs";
import { outputFps, writeSteady as writeCrop } from "./stabilize.mjs";
import { paceOf } from "./steady.mjs";
import { getModel } from "./whisper.mjs";

const VIDEOS = [".mp4", ".mov", ".mkv", ".webm"];

/** Las redes que buscan caras (YuNet, MIT) y lo demás (YOLOX-Nano, Apache 2.0). */
export const MODELS = [
  { url: "https://huggingface.co/opencv/face_detection_yunet/resolve/main/face_detection_yunet_2023mar.onnx", bytes: 232589, sha256: "8f2383e4dd3cfbb4553ea8718107fc0423210dc964f9f4280604804ed2552fa4" },
  { url: "https://github.com/Megvii-BaseDetection/YOLOX/releases/download/0.1.1rc0/yolox_nano.onnx", bytes: 3659407, sha256: "c789161ed43c8269fcd4e67c67eeeb4e80c622da2eb296a20bc6007bd18a0b7d" },
];

export const USAGE = `Usage: fullgpu reframe <video> <out.json | out.mp4> [options]

Turns a wide video into a tall or a square one (or the other way round), and keeps the person who matters in the picture. In
each scene it follows one: the one who is seen the largest, the most centred and for the longest, and those next to them when
they fit too. Without people it follows an animal, a vehicle or a ball, and without any of them it stays in the middle.

  out.json              what part of each frame is seen, for the reframe option of video() and <Video>. The original file is the
                        one that is used, so nothing is encoded twice:
                          import crop from "./clip.json";
                          <Video src={staticFile("clip.mp4")} reframe={crop} style={{ width: 1080, height: 1920 }} />
  out.mp4               the cropped video, with its sound (also .mov, .mkv or .webm)

Options:
  --aspect <w:h>        the shape to crop to, such as 9:16, 4:5, 1:1 or 16:9 (default 9:16)
  --size <WxH>          the size of the new video, such as 1080x1920, instead of --aspect. Without it, that of the piece that is
                        cropped: 608x1080 from a video of 1920x1080
  --json                print one JSON object on stdout ({ "ok": true|false, ... })

The first time it downloads two small models that find faces and things (4 MB). It looks at the pictures, not at the sound: it
does not know who is speaking.`;

const ASPECT = 'must be a width and a height, such as "9:16", or a number above 0';
const SIZE = "must be a width and a height in even numbers of pixels, such as 1080x1920";
/** A partir de esta parte del vídeo se avisa. */
const LARGE = 0.05;

/** El ancho entre el alto de una forma: "9:16" o 0.5625. NaN: no lo es. */
function ratioOf(aspect) {
  const [, w, h = 1] = /^\s*(\d*\.?\d+)\s*(?:[:/]\s*(\d*\.?\d+)\s*)?$/.exec(aspect) ?? [];
  const ratio = w / h;
  return ratio > 0 && Number.isFinite(ratio) ? ratio : NaN;
}
const badSize = (...sides) => sides.some((v) => !(Number.isInteger(v) && v > 0 && v % 2 === 0));

/**
 * Qué parte de cada fotograma de un vídeo se ve en otro con la forma `aspect` ("9:16" o ancho entre alto), siguiendo a quien sale. `out`: si
 * se da, un vídeo donde dejarlo ya recortado, con su sonido, de `width` x `height` (que también dicen la forma) o del tamaño de lo que se
 * recorta. Da { crop, aspect, empty, apart, frames, durationSeconds, seconds, warnings } y, con `out`, width y height. `crop` es para
 * `video({ reframe })`; `empty`, la parte del vídeo en la que no hay a quién seguir, y `apart`, en la que alguien más que importa no cabe.
 */
export async function reframe({ input, out, aspect, width, height, signal, onLog, onProgress } = {}) {
  signal?.throwIfAborted();
  const began = performance.now();
  if (!input) throw new Error("reframe() needs an input: the path of a video file");
  if ((width == null) !== (height == null)) throw new Error("reframe() needs both width and height, or neither of them");
  if (width != null && badSize(width, height)) throw new Error(`the size ${SIZE}, not ${width}x${height}`);
  if (width != null && aspect != null) throw new Error("width and height already say the shape: leave aspect out");
  const ratio = width != null ? width / height : ratioOf(aspect ?? "9:16");
  if (Number.isNaN(ratio)) throw new Error(`aspect ${ASPECT}, not ${aspect}`);
  if (!existsSync(input)) throw new Error(`${input} not found`);
  const file = resolve(input);
  const models = [];
  for (const model of MODELS) models.push(await getModel(model, { signal, onLog }));
  const part = out ? 0.6 : 1; // lo que ocupa mirar de todo el trabajo
  const found = await survey("--subjects", file, { args: models, signal, onProgress: ({ progress }) => progress < 1 && onProgress?.({ progress: progress * part }) });
  const natural = probeSize(file); // con la forma de sus píxeles, que el motor no mira
  if (out && width == null) {
    const [w, h] = [natural.w, natural.h].map((v) => 2 * Math.floor(v / 2));
    width = Math.max(2, Math.min(w, 2 * Math.round((h * ratio) / 2)));
    height = Math.max(2, Math.min(h, 2 * Math.round(w / ratio / 2)));
  }
  const { fps, start, slack, times } = found;
  const { frames, empty, apart } = followOf({ ...found, width: natural.w, height: natural.h }, { aspect: width != null ? width / height : ratio });
  const crop = { fps, start, ...(slack && { slack }), aspect: Math.round(ratio * 1e6) / 1e6, ...(times && { times }), frames };
  const durationSeconds = times ? times.at(-1) - times[0] + 1 / paceOf(found) : frames.length / fps;

  const warnings = new Set(found.warnings);
  if (Math.abs(natural.w / natural.h / ratio - 1) < 0.005) warnings.add("the video already has that shape, so nothing is cropped");
  else {
    const percent = (v) => `${Math.round(v * 100)}%`;
    if (empty > LARGE) warnings.add(`nobody was found in ${percent(empty)} of the video, nor an animal or a vehicle: the middle of the picture is what is seen there`);
    if (apart > LARGE) warnings.add(`in ${percent(apart)} of the video there are people too far apart to be seen together: only the one who stands out the most is`);
  }
  if (out) {
    const speed = outputFps(crop);
    const heard = probeFile(file).streams.some((s) => s.codec_type === "audio");
    const comp = composition({ id: "reframe", width, height, fps: speed, durationInFrames: Math.max(1, Math.round((start + durationSeconds) * speed)) }, () => video({ src: file, x: 0, y: 0, width, height, ...(heard && { volume: 1 }), reframe: crop }));
    const done = await render({ composition: comp, out, mediaRoot: "/", overwrite: true, signal, onProgress: ({ progress }) => progress < 1 && onProgress?.({ progress: part + progress * (1 - part) }) });
    done.warnings.forEach((w) => warnings.add(w));
  }
  onProgress?.({ progress: 1 });
  const short = (v) => Math.round(v * 1000) / 1000;
  return {
    crop,
    aspect: crop.aspect,
    ...(out && { width, height }),
    empty: short(empty),
    apart: short(apart),
    frames: frames.length,
    durationSeconds: short(durationSeconds),
    seconds: short((performance.now() - began) / 1000),
    warnings: [...warnings],
  };
}

export function parseReframeArgs(argv) {
  const files = [];
  const args = {};
  for (let i = 0; i < argv.length; i++) {
    const [, name, inline] = /^(--[^=]+)=(.*)$/s.exec(argv[i]) ?? [null, argv[i]];
    if (name === "--help" || name === "-h") return { help: true };
    if (name === "--json") args.json = true;
    else if (name === "--aspect" || name === "--size") {
      const value = inline ?? argv[++i];
      if (value == null) throw new Error(`${name} needs a value`);
      if (name === "--aspect") {
        if (Number.isNaN(ratioOf((args.aspect = value)))) throw new Error(`--aspect ${ASPECT}, not ${value}`);
        continue;
      }
      const sides = (/^(\d+)x(\d+)$/i.exec(value) ?? [0, 0, 0]).slice(1).map(Number);
      if (badSize(...sides)) throw new Error(`--size ${SIZE}, not ${value}`);
      [args.width, args.height] = sides;
    } else if (name.startsWith("--")) throw new Error(`Unknown option: ${name}`);
    else files.push(argv[i]);
  }
  const [input, output, more] = files;
  if (!output) throw new Error("reframe needs a video and an output: a .json for <Video reframe>, or a new video");
  if (more) throw new Error(`${more}: reframe writes only one output file`);
  const type = extname(output).toLowerCase();
  if (![".json", ...VIDEOS].includes(type)) throw new Error(`${output}: the output must end in .json, .mp4, .mov, .mkv or .webm`);
  if (resolve(output) === resolve(input)) throw new Error(`${output}: the input and the output are the same file`);
  if (args.width && type === ".json") throw new Error("--size is for a new video: use --aspect for a .json");
  if (args.width && args.aspect) throw new Error("--size already says the shape: leave --aspect out");
  return { input, output, ...args };
}

/** Orden de la CLI: `argv` es lo que va detrás de `reframe`. Devuelve el código de salida. */
export async function main(argv) {
  const json = argv.includes("--json");
  const failed = (e, text) => (json ? console.log(JSON.stringify({ ok: false, command: "reframe", error: e.message })) : console.error(text));
  let args;
  try {
    args = parseReframeArgs(argv);
  } catch (e) {
    failed(e, `${e.message}\n\n${USAGE}`);
    return 2;
  }
  if (args.help) return console.log(USAGE), 0;
  const cancel = new AbortController();
  const stop = () => (cancel.signal.aborted ? process.exit(130) : cancel.abort(new Error("cancelled")));
  for (const s of ["SIGINT", "SIGTERM"]) process.on(s, stop);
  const live = process.stderr.isTTY && !json;
  const clear = live ? "\r\x1b[K" : "";
  try {
    const { input, output, aspect, width, height } = args;
    const data = extname(output).toLowerCase() === ".json";
    const { crop, warnings, ...numbers } = await reframe({
      input, aspect, width, height, signal: cancel.signal,
      ...(!data && { out: output }),
      onLog: (line) => console.error(`${clear}${line}`),
      ...(live && { onProgress: ({ progress }) => process.stderr.write(`${clear}reframing: ${Math.round(progress * 100)}%`) }),
    });
    if (data) {
      mkdirSync(dirname(resolve(output)), { recursive: true });
      const part = `${resolve(output)}.${process.pid}.part`;
      writeFileSync(part, writeCrop(crop));
      renameSync(part, resolve(output));
    }
    if (json) console.log(JSON.stringify({ ok: true, command: "reframe", files: [output], ...numbers, warnings }));
    else {
      process.stderr.write(clear);
      for (const w of warnings) console.error(`warning: ${w}`);
      const how = [width ? null : `at ${aspect ?? "9:16"}`, data ? null : `${numbers.width}x${numbers.height}`].filter(Boolean).join(", ");
      console.log(`${output}: ${numbers.durationSeconds.toFixed(1)} s of video ${width ? `at ${how}` : how}, in ${numbers.seconds.toFixed(1)} s`);
    }
    return 0;
  } catch (e) {
    failed(e, `${clear}Error: ${e.message}`);
    return cancel.signal.aborted ? 130 : 1;
  }
}
