// Estabilizar: que un vídeo grabado con la mano parezca grabado con trípode o sobre raíles. El motor mide cómo se mueve la cámara
// (native/src/motion.rs), steady.mjs calcula lo que hay que corregir, y aquí se guarda para `<Video stabilize>` o se renderiza ya corregido.
import { existsSync, mkdirSync, renameSync, writeFileSync } from "node:fs";
import { dirname, extname, resolve } from "node:path";
import { render } from "./api.mjs";
import { composition, probeSize, video } from "./compose.mjs";
import { probeFile } from "./probe.mjs";
import { survey } from "./scenes.mjs";
import { MAX_ZOOM, paceOf, steadyOf } from "./steady.mjs";

const VIDEOS = [".mp4", ".mov", ".mkv", ".webm"];

export const USAGE = `Usage: fullgpu stabilize <video> <out.json | out.mp4> [options]

Makes a shaky handheld video look as if it had been shot on a tripod or on rails. Every frame is moved, turned and enlarged
a little, so some of the picture is lost at its edges.

  out.json              what to do to each frame, for the stabilize option of video() and <Video>. The original file is the
                        one that is used, so nothing is encoded twice:
                          import steady from "./clip.json";
                          <Video src={staticFile("clip.mp4")} stabilize={steady} />
  out.mp4               the steady video, with its sound (also .mov, .mkv or .webm)

Options:
  --max-zoom <n>        the most it may enlarge the picture to hide its moving edges, above 1 and up to 3 (default ${MAX_ZOOM}). It
                        uses less when that is enough. More hides a stronger shake, and loses more of the picture
  --json                print one JSON object on stdout ({ "ok": true|false, ... })

It follows the background, not what moves in front of it, and keeps the movements made on purpose. It does not undo the wobble
of a rolling shutter ("jello"), the blur of a shaken frame or changes of perspective.`;

const badZoom = (zoom) => !(Number.isFinite(zoom) && zoom > 1 && zoom <= 3);
const ZOOM = "must be a number above 1 and up to 3";
/** A partir de esta parte sin medir se avisa. */
const LOST = 0.05;

/** Los fps de un vídeo nuevo hecho con este: los suyos o, si no van a un ritmo fijo, los normales que más se le parecen. */
export function outputFps(data) {
  if (!data.times) return data.fps;
  const pace = paceOf(data);
  const usual = [24000 / 1001, 24, 25, 30000 / 1001, 30, 50, 60000 / 1001, 60, 120].sort((a, b) => Math.abs(a - pace) - Math.abs(b - pace))[0];
  return Math.abs(usual / pace - 1) < 0.03 ? usual : Math.max(1, Math.round(pace));
}

/**
 * Lo que hay que hacerle a cada fotograma de un vídeo para que no tiemble. `maxZoom`: lo más que se puede ampliar. `out`: si se da, un
 * vídeo donde dejarlo ya corregido, con su sonido. Da { steady, zoom, shake: { before, after }, frames, durationSeconds, seconds, warnings };
 * `steady` es para `video({ stabilize })`, y `shake`, lo que cambia de media la velocidad de la imagen de un fotograma a otro, en píxeles.
 */
export async function stabilize({ input, out, maxZoom = MAX_ZOOM, signal, onProgress } = {}) {
  signal?.throwIfAborted();
  const began = performance.now();
  if (!input) throw new Error("stabilize() needs an input: the path of a video file");
  if (badZoom(maxZoom)) throw new Error(`maxZoom ${ZOOM}, not ${maxZoom}`);
  if (!existsSync(input)) throw new Error(`${input} not found`);
  const part = out ? 0.5 : 1; // lo que ocupa medir de todo el trabajo
  const file = resolve(input);
  const found = await survey("--motion", file, { signal, onProgress: ({ progress }) => progress < 1 && onProgress?.({ progress: progress * part }) });
  const { fps, start, slack, times, motions, cuts } = found;
  const { frames, zoom, shake, limited } = steadyOf(found, { maxZoom });
  const steady = { fps, start, ...(slack && { slack }), zoom, ...(times && { times }), frames };
  const durationSeconds = times ? times.at(-1) - times[0] + 1 / paceOf(found) : frames.length / fps;

  const warnings = new Set(found.warnings);
  const lost = motions.filter((m, i) => !m && !cuts.some((c) => i + 1 >= c.from && i < c.to)).length / Math.max(1, motions.length);
  if (lost > LOST) warnings.add(`the camera could not be followed in ${Math.round(lost * 100)}% of the video (a plain wall, the dark, blurred pictures): it can still shake there`);
  if (limited) warnings.add(`the shake is larger than what a zoom of ${maxZoom} hides, so some of it is still there: a larger --max-zoom hides more, and loses more of the picture`);
  if (out) {
    const size = probeSize(file);
    const [width, height] = [size.w, size.h].map((v) => 2 * Math.floor(v / 2));
    const speed = outputFps(steady);
    const heard = probeFile(file).streams.some((s) => s.codec_type === "audio");
    const comp = composition({ id: "stabilize", width, height, fps: speed, durationInFrames: Math.max(1, Math.round((start + durationSeconds) * speed)) }, () => video({ src: file, x: 0, y: 0, width, height, ...(heard && { volume: 1 }), stabilize: steady }));
    const done = await render({ composition: comp, out, mediaRoot: "/", overwrite: true, signal, onProgress: ({ progress }) => progress < 1 && onProgress?.({ progress: part + progress * (1 - part) }) });
    done.warnings.forEach((w) => warnings.add(w));
  }
  onProgress?.({ progress: 1 });
  return {
    steady, zoom, shake,
    frames: frames.length,
    durationSeconds: Math.round(durationSeconds * 1000) / 1000,
    seconds: Math.round(performance.now() - began) / 1000,
    warnings: [...warnings],
  };
}

/** El .json de una estabilización, con un fotograma en cada línea. */
export function writeSteady({ frames, ...rest }) {
  const head = Object.entries(rest).map(([k, v]) => `${JSON.stringify(k)}: ${JSON.stringify(v)}, `).join("");
  return `{ ${head}"frames": [${frames.map((f) => `\n  ${JSON.stringify(f)}`).join(",")}\n] }\n`;
}

export function parseStabilizeArgs(argv) {
  const files = [];
  const args = {};
  for (let i = 0; i < argv.length; i++) {
    const [, name, inline] = /^(--[^=]+)=(.*)$/s.exec(argv[i]) ?? [null, argv[i]];
    if (name === "--help" || name === "-h") return { help: true };
    if (name === "--json") args.json = true;
    else if (name === "--max-zoom") {
      const value = inline ?? argv[++i];
      if (value == null) throw new Error("--max-zoom needs a value");
      if (badZoom((args.maxZoom = Number(value)))) throw new Error(`--max-zoom ${ZOOM}, not ${value}`);
    } else if (name.startsWith("--")) throw new Error(`Unknown option: ${name}`);
    else files.push(argv[i]);
  }
  const [input, output, more] = files;
  if (!output) throw new Error("stabilize needs a video and an output: a .json for <Video stabilize>, or a new video");
  if (more) throw new Error(`${more}: stabilize writes only one output file`);
  if (![".json", ...VIDEOS].includes(extname(output).toLowerCase())) throw new Error(`${output}: the output must end in .json, .mp4, .mov, .mkv or .webm`);
  if (resolve(output) === resolve(input)) throw new Error(`${output}: the input and the output are the same file`);
  return { input, output, ...args };
}

/** Orden de la CLI: `argv` es lo que va detrás de `stabilize`. Devuelve el código de salida. */
export async function main(argv) {
  const json = argv.includes("--json");
  const failed = (e, text) => (json ? console.log(JSON.stringify({ ok: false, command: "stabilize", error: e.message })) : console.error(text));
  let args;
  try {
    args = parseStabilizeArgs(argv);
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
    const { input, output, maxZoom } = args;
    const data = extname(output).toLowerCase() === ".json";
    const { steady, warnings, ...numbers } = await stabilize({
      input, maxZoom, signal: cancel.signal,
      ...(!data && { out: output }),
      ...(live && { onProgress: ({ progress }) => process.stderr.write(`${clear}stabilizing: ${Math.round(progress * 100)}%`) }),
    });
    if (data) {
      mkdirSync(dirname(resolve(output)), { recursive: true });
      const part = `${resolve(output)}.${process.pid}.part`;
      writeFileSync(part, writeSteady(steady));
      renameSync(part, resolve(output));
    }
    if (json) console.log(JSON.stringify({ ok: true, command: "stabilize", files: [output], ...numbers, warnings }));
    else {
      process.stderr.write(clear);
      for (const w of warnings) console.error(`warning: ${w}`);
      const { shake, zoom, durationSeconds, seconds } = numbers;
      const how = zoom === 1 ? "it was already steady" : `shake of ${shake.before.toFixed(1)} px per frame down to ${shake.after.toFixed(1)}, zoom ${zoom.toFixed(2)}`;
      console.log(`${output}: ${durationSeconds.toFixed(1)} s of video, ${how}, in ${seconds.toFixed(1)} s`);
    }
    return 0;
  } catch (e) {
    failed(e, `${clear}Error: ${e.message}`);
    return cancel.signal.aborted ? 130 : 1;
  }
}
