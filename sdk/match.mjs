// Igualar el color de dos planos filmados con otra cámara o con otra luz: `fullgpu match`. El motor saca unos fotogramas de cada uno, con los
// mismos colores con los que luego se renderizan (HDR, giro y etiquetas de color incluidos), y match-frames.mjs calcula el `grade`.
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, extname, join, resolve } from "node:path";
import { still } from "./api.mjs";
import { composition, image, probeDuration, probeSize, rect, text, video } from "./compose.mjs";
import { matchFrames, trimmed } from "./match-frames.mjs";
import { sizeReader } from "./media-size.mjs";
import { decodePng } from "./pages.mjs";
import { probeFile } from "./probe.mjs";
import { temporaryFolder } from "./temp.mjs";

export { matchFrames };

export const USAGE = `Usage: fullgpu match <clip> <reference> [grade.json] [options]

Finds the color correction that makes a clip look like it was shot with the camera and the light of the reference, to cut from
one to the other. Both can be videos or images. Without grade.json it prints the correction.

grade.json: { lift, gamma, gain, saturation }, to use as it is in \`grade\`: <Video grade={grade} />, video({ grade }). It is {} when
they already match.

It looks for details that both show (the same room, the same face) and compares their colors. If there are not enough, it
warns and matches the overall colors, which is only a guess: what is in each picture counts as much as the camera.

Options:
  --at <s>              what to look at in the clip: a second (12) or a stretch (12-18). Default: all of it. For a file with
                        several shots, or to choose a moment that shows the same as the reference
  --reference-at <s>    the same, in the reference
  --preview <file>      also makes a picture (.png, .jpg or .webp) with the clip, the clip matched and the reference side by side
  --json                print one JSON object on stdout ({ "ok": true|false, ... })`;

/** Cuántos fotogramas se miran de cada plano. */
const LOOKS = 4;
/** Píxeles de los que se comparan, más o menos, y a cuántas veces su tamaño los da el motor: la media quita lo que se pierde al encoger. */
const PIXELS = 128 * 72;
const FINER = 4;

const isTime = (v) => typeof v === "number" && v >= 0 && v < Infinity;
const isWhen = (at) => isTime(at) || (Array.isArray(at) && at.length === 2 && at.every(isTime) && at[0] <= at[1]);
const WHEN = "must be a second or a stretch";

/** Los segundos que se miran de algo que dura `duration` (null: una imagen). `at`: un segundo o un trozo, [de, a]; por defecto, todo. */
export function moments(duration, at, name = "the clip") {
  if (at != null && !isWhen(at)) throw new Error(`at ${WHEN}, such as 12 or [12, 18] (got ${JSON.stringify(at)})`);
  if (duration == null) return [0];
  const [from, to] = at == null ? [0, duration] : [at].flat().length === 2 ? at : [at, at];
  if (from >= duration) throw new Error(`${name} lasts ${Math.round(duration * 100) / 100} s: there is nothing to see at ${from} s`);
  if (from === to) return [from];
  const length = Math.min(to, duration) - from;
  return Array.from({ length: LOOKS }, (_, i) => from + ((i + 0.5) / LOOKS) * length);
}

/** Un plano: su ruta, si es un vídeo, su tamaño, lo que dura y los segundos que se miran. */
export function open(path, at) {
  if (!existsSync(path)) throw new Error(`${path} not found`);
  const file = resolve(path);
  let isVideo = false;
  const size = sizeReader("/", () => ((isVideo = true), probeSize(file)))(file);
  if (!size) {
    probeFile(file); // si no se puede leer, falla y dice por qué
    throw new Error(`${path} has no picture`);
  }
  const duration = isVideo ? (probeDuration(file) ?? Infinity) : null;
  return { path, file, isVideo, width: size.w, height: size.h, duration, ratio: size.w / size.h, times: moments(duration, at, path) };
}

/** El plano en uno de sus momentos, en una caja. */
export const shown = ({ file, isVideo }, at, box) => (isVideo ? video({ src: file, at, muted: true, ...box }) : image({ src: file, ...box }));
const mediaRoot = "/"; // las rutas ya son absolutas

/** Los fotogramas pequeños de un plano, y los avisos del motor. */
async function look(source, dir, signal) {
  const w = Math.max(8, Math.round(Math.sqrt(PIXELS * source.ratio)));
  const h = Math.max(8, Math.round(PIXELS / w));
  const [width, height] = [w * FINER, h * FINER];
  const comp = composition({ id: "match", width, height, fps: 30, durationInFrames: source.times.length }, ({ frame }) => shown(source, source.times[frame], { width, height, fit: "fill" }));
  const { files, warnings } = await still({ composition: comp, out: join(dir, "look.png"), frame: source.times.map((_, i) => i), mediaRoot, overwrite: true, signal });
  const frames = [];
  for (const file of files) {
    const { data } = await decodePng(readFileSync(file), width, height);
    const px = new Float32Array(w * h * 3);
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) for (let k = 0; k < 3; k++) px[3 * (Math.floor(y / FINER) * w + Math.floor(x / FINER)) + k] += data[4 * (y * width + x) + k] / 255 / FINER ** 2;
    }
    frames.push({ w, h, px });
  }
  return { frames, warnings };
}

const NAMES = ["clip", "matched", "reference"];
const BAR = 48;

/** Una imagen con el plano como estaba, corregido y la referencia, en hasta tres de los momentos que se han mirado. */
async function preview(clip, reference, grade, out, signal) {
  const rows = Math.min(3, Math.max(clip.times.length, reference.times.length));
  const even = (v) => 2 * Math.round(v / 2);
  const w = even(Math.sqrt(640 * 360 * clip.ratio));
  const h = even((640 * 360) / w);
  const pick = ({ times }, row) => times[Math.floor(((row + 0.5) * times.length) / rows)];
  const comp = composition({ id: "match", width: 3 * w, height: BAR + rows * h, fps: 30, durationInFrames: 1, background: "#111111" }, () => NAMES.flatMap((name, i) => [
    ...Array.from({ length: rows }, (_, row) => {
      const source = i === 2 ? reference : clip;
      return shown(source, pick(source, row), { x: i * w, y: BAR + row * h, width: w, height: h, fit: i === 2 ? "contain" : "fill", ...(i === 1 && { grade }) });
    }),
    text({ text: name, x: (i + 0.5) * w, y: BAR / 2, size: 26, weight: 600, color: "#ffffff" }),
    ...(i ? [rect({ x: i * w - 1, y: 0, width: 2, height: BAR + rows * h, color: "#111111" })] : []),
  ]));
  mkdirSync(dirname(resolve(out)), { recursive: true });
  await still({ composition: comp, out, frame: 0, mediaRoot, overwrite: true, signal });
}

/**
 * El `grade` que iguala un plano (`input`) con otro (`reference`), vídeos o imágenes. `at` y `referenceAt`: el segundo o el trozo
 * ([de, a]) que se mira de cada uno. `preview`: imagen donde pintar el antes, el después y la referencia. Da { grade, by, shared,
 * difference, seconds, warnings }: ver matchFrames().
 */
export async function matchColor({ input, reference, at, referenceAt, preview: picture, signal } = {}) {
  signal?.throwIfAborted();
  const began = performance.now();
  if (!input || !reference) throw new Error("matchColor() needs an input and a reference: the paths of two videos or images");
  const sources = [open(input, at), open(reference, referenceAt)];
  const folder = temporaryFolder("fullgpu-match-", tmpdir());
  const warnings = new Set();
  try {
    const seen = [];
    for (const [i, source] of sources.entries()) {
      const { frames, warnings: said } = await look(source, folder.path, signal);
      said.forEach((w) => warnings.add(w));
      if (!trimmed(frames)) throw new Error(`${source.path} is black${source.isVideo ? ` there: choose another moment with ${i ? "--reference-at" : "--at"}` : ""}`);
      seen.push(frames);
    }
    const { grade, by, ...rest } = matchFrames(...seen);
    if (by === "overall") warnings.add(`${input} and ${reference} have little in common to compare, so this only matches their overall colors: look at the result, or choose with --at and --reference-at moments that show the same place or person`);
    if (picture) await preview(...sources, grade, picture, signal);
    return { grade, by, ...rest, seconds: Math.round(performance.now() - began) / 1000, warnings: [...warnings] };
  } finally {
    folder.remove();
  }
}

const PICTURES = [".png", ".jpg", ".jpeg", ".webp"];

export function parseMatchArgs(argv) {
  const files = [];
  const args = {};
  const when = (name, value) => {
    const at = /^\d+(\.\d+)?(-\d+(\.\d+)?)?$/.test(value) ? value.split("-").map(Number) : [];
    if (!at.length || !isWhen(at.length === 1 ? at[0] : at)) throw new Error(`${name} ${WHEN}, such as 12 or 12-18 (got ${value})`);
    return at.length === 1 ? at[0] : at;
  };
  for (let i = 0; i < argv.length; i++) {
    const [, name, inline] = /^(--[^=]+)=(.*)$/s.exec(argv[i]) ?? [null, argv[i]];
    const value = () => {
      const v = inline ?? argv[++i];
      if (v == null) throw new Error(`${name} needs a value`);
      return v;
    };
    if (name === "--help" || name === "-h") return { help: true };
    if (name === "--json") args.json = true;
    else if (name === "--at") args.at = when(name, value());
    else if (name === "--reference-at") args.referenceAt = when(name, value());
    else if (name === "--preview") args.preview = value();
    else if (name.startsWith("--")) throw new Error(`Unknown option: ${name}`);
    else files.push(argv[i]);
  }
  const [input, reference, output, more] = files;
  if (!reference) throw new Error("match needs a clip and a reference");
  if (more) throw new Error(`${more}: match writes only one output file`);
  if (output != null && extname(output).toLowerCase() !== ".json") throw new Error(`${output}: the output must end in .json`);
  if (args.preview != null && !PICTURES.includes(extname(args.preview).toLowerCase())) throw new Error(`--preview must be a .png, .jpg or .webp file (got ${args.preview})`);
  for (const out of [output, args.preview]) if (out != null && [input, reference].some((f) => resolve(f) === resolve(out))) throw new Error(`${out}: the input and the output are the same file`);
  return { input, reference, ...(output != null && { output }), ...args };
}

/** El .json de un grade, con un ajuste en cada línea. */
function writeGrade(grade) {
  const lines = Object.entries(grade).map(([k, v]) => `  ${JSON.stringify(k)}: ${JSON.stringify(v).replace(/[,:]/g, "$& ")}`);
  return lines.length ? `{\n${lines.join(",\n")}\n}\n` : "{}\n";
}

/** Lo que se cuenta al acabar. */
function summary({ grade, by, shared, difference }) {
  if (by === "overall") return "matched by the overall colors";
  if (!Object.keys(grade).length) return `they already match: ${shared} details that both show are ${difference.before.toFixed(1)} apart`;
  return `${shared} details that both show were ${difference.before.toFixed(1)} apart and are now ${difference.after.toFixed(1)} apart (below 2 is hard to see)`;
}

/** Orden de la CLI: `argv` es lo que va detrás de `match`. Devuelve el código de salida. */
export async function main(argv) {
  const json = argv.includes("--json");
  const failed = (e, said) => (json ? console.log(JSON.stringify({ ok: false, command: "match", error: e.message })) : console.error(said));
  let args;
  try {
    args = parseMatchArgs(argv);
  } catch (e) {
    failed(e, `${e.message}\n\n${USAGE}`);
    return 2;
  }
  if (args.help) return console.log(USAGE), 0;
  const cancel = new AbortController();
  const stop = () => (cancel.signal.aborted ? process.exit(130) : cancel.abort(new Error("cancelled")));
  for (const s of ["SIGINT", "SIGTERM"]) process.on(s, stop);
  try {
    const { output, json: _, ...options } = args;
    const found = await matchColor({ ...options, signal: cancel.signal });
    if (output) {
      mkdirSync(dirname(resolve(output)), { recursive: true });
      const part = `${resolve(output)}.${process.pid}.part`;
      writeFileSync(part, writeGrade(found.grade));
      renameSync(part, resolve(output));
    }
    const files = [output, args.preview].filter(Boolean);
    if (json) console.log(JSON.stringify({ ok: true, command: "match", ...(files.length && { files }), ...found }));
    else {
      for (const w of found.warnings) console.error(`warning: ${w}`);
      // Sin archivo, en stdout va solo el grade, para poder guardarlo o pasarlo a otro programa.
      if (output) console.log(`${files.join(", ")}: ${summary(found)}`);
      else {
        process.stdout.write(writeGrade(found.grade));
        console.error(`${args.preview ? `${args.preview}: ` : ""}${summary(found)}`);
      }
    }
    return 0;
  } catch (e) {
    failed(e, `Error: ${e.message}`);
    return cancel.signal.aborted ? 130 : 1;
  }
}
