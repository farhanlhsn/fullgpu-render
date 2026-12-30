// Seguir lo que se mueve en un vídeo: todas las caras, o lo que hay en un recuadro en un momento. El motor dice por dónde va
// (native/src/track.rs), tracked.mjs lo deja listo para `tracked()` y `<Tracked>`, y aquí se guarda, o se renderiza ya tapado.
import { existsSync } from "node:fs";
import { extname, resolve } from "node:path";
import { render } from "./api.mjs";
import { parseColor } from "./color.mjs";
import { command, optionOf, save } from "./command.mjs";
import { composition, group, probeSize, rect, text, tracked, video } from "./compose.mjs";
import { probeFile } from "./probe.mjs";
import { MODELS } from "./reframe.mjs";
import { survey } from "./scenes.mjs";
import { outputFps } from "./stabilize.mjs";
import { paceOf } from "./steady.mjs";
import { pathsOf } from "./tracked.mjs";
import { getModel } from "./whisper.mjs";

const VIDEOS = [".mp4", ".mov", ".mkv", ".webm"];
/** La red que busca caras, la misma que la de `reframe`. */
export const [FACES] = MODELS;

export const USAGE = `Usage: fullgpu track <video> <out.json | out.mp4> --faces | --box <box> [options]

Follows what moves in a video, so that something can be put on it: a blur that hides a face, a label that stays on a car, an
arrow. It follows every face, or what is inside a box that you mark in one frame, forwards and backwards until the scene
changes. If something passes in front of it, it waits and finds it again.

  out.json              where each thing is in every frame, how much it has grown and turned, for tracked() and <Tracked>:
                          import faces from "./clip.json";
                          import { Tracked } from "fullgpu-render/track";
                          <Video src={src} style={box} />
                          <Tracked by={faces} src={src} style={box}>
                            <div style={{ position: "absolute", inset: "-25%", borderRadius: "50%", backdropFilter: "blur(20px)" }} />
                          </Tracked>
  out.mp4               the video with all of it covered, with its sound (also .mov, .mkv or .webm)

Options:
  --faces               every face that is seen, in the whole video
  --box <box>           [name=]x,y,width,height[@seconds]: a box in pixels of the video and the second in which it is there
                        (default 0), such as "car=420,180,90,60@12.5". Give one --box for each thing
  --cover <what>        what covers them in a new video: blur (default), a CSS color such as "#000", or outline, which only
                        draws where they are, to check it
  --json                print one JSON object on stdout ({ "ok": true|false, ... })

The first time it looks for faces it downloads a small model (0.2 MB). It can miss a face, above all from behind the ear, very
small, or very dark: watch the whole video before you publish it if somebody must not be recognized.`;

const COVER = 'must be "blur", "outline" or a CSS color';
const BOX = 'must be [name=]x,y,width,height[@seconds] in pixels of the video, such as "car=420,180,90,60@12.5"';
/** Lo que se tapa de más alrededor de una cara, de lado a lado: la caja que da la red va de las cejas a la barbilla. */
const FACE = 1.5;

const nameOf = ({ name }, i) => name ?? i + 1;

function goodCover(cover) {
  if (cover === "blur" || cover === "outline") return true;
  try {
    return Boolean(parseColor(cover));
  } catch {
    return false;
  }
}

/** Lo que tapa una cosa: una cara, con un óvalo, y lo demás, con su caja. `unit`: el grosor de una línea en el vídeo. */
function coverOf({ kind, name, index, width, height, scale }, cover, unit) {
  if (cover === "outline") {
    const line = unit / scale; // siempre igual de gruesa, y su letra igual de grande
    return [rect({ width, height, border: { width: line, color: "#00ff66" } }), text({ text: name ?? `${kind} ${index + 1}`, x: width / 2, y: -8 * line, fontSize: 10 * line, color: "#00ff66" })];
  }
  const by = kind === "face" ? FACE : 1;
  const [w, h] = [width * by, height * by];
  const fill = cover === "blur" ? { color: "transparent", backdrop: `blur(${Math.round(Math.max(8, Math.max(width, height) / 4))}px)` } : { color: cover };
  return group({ x: (width - w) / 2, y: (height - h) / 2 }, [rect({ width: w, height: h, radius: kind === "face" ? Array(4).fill([w / 2, h / 2]) : 0, ...fill })]);
}

/**
 * Por dónde va lo que se mueve en un vídeo: todas las caras (`faces: true`) y lo que hay en unos recuadros, [{ x, y, width, height, at, name }]
 * en píxeles del vídeo y en el segundo `at`. `out`: si se da, un vídeo donde dejarlo ya tapado (`cover`: "blur", un color de CSS u
 * "outline"), con su sonido. Da { paths, faces, boxes, frames, durationSeconds, seconds, warnings }: `paths` es para `tracked({ by })`, `faces`
 * cuántas caras hay, y `boxes`, entre qué segundos se ha seguido cada recuadro.
 */
export async function track({ input, out, faces = false, boxes = [], cover = "blur", signal, onLog, onProgress } = {}) {
  signal?.throwIfAborted();
  const began = performance.now();
  if (!input) throw new Error("track() needs an input: the path of a video file");
  if (!faces && !boxes.length) throw new Error("say what to follow: faces, boxes or both");
  if (!goodCover(cover)) throw new Error(`cover ${COVER}, not ${cover}`);
  boxes.forEach((b, i) => {
    const good = [b.x, b.y, b.width, b.height, b.at ?? 0].every((v) => Number.isFinite(v)) && b.width > 0 && b.height > 0 && (b.at ?? 0) >= 0;
    if (!good) throw new Error(`the box ${nameOf(b, i)} must have x, y, width and height in pixels of the video, and the second in which it is there (at)`);
  });
  if (!existsSync(input)) throw new Error(`${input} not found`);
  const file = resolve(input);
  const natural = probeSize(file);
  if (!natural) throw new Error(`${input} has no video`);
  const marks = boxes.map((b, i) => {
    const { x, y, width, height, at = 0 } = b;
    if (x < 0 || y < 0 || x + width > natural.w + 1 || y + height > natural.h + 1) throw new Error(`the box ${nameOf(b, i)} (${x},${y},${width},${height}) does not fit in the picture, which is ${natural.w}x${natural.h}`);
    const part = (v, all) => Math.round(Math.min(1, v / all) * 1e6) / 1e6;
    return { at, area: [part(x, natural.w), part(y, natural.h), part(x + width, natural.w), part(y + height, natural.h)] };
  });
  const model = faces ? await getModel(FACES, { signal, onLog }) : null;
  const share = out ? 0.6 : 1; // lo que ocupa mirar de todo el trabajo
  const wanted = { ...(marks.length && { marks }), ...(model && { faces: model }) };
  const found = await survey("--track", file, { args: [JSON.stringify(wanted)], signal, onProgress: ({ progress }) => progress < 1 && onProgress?.({ progress: progress * share }) });
  const paths = pathsOf(found, natural, boxes.map((b) => b.name));

  const { fps, start, times, frames } = paths;
  const pace = paceOf({ fps, times });
  const durationSeconds = times ? times.at(-1) - times[0] + 1 / pace : frames / fps;
  const secondOf = (i) => (times ? (times[i] ?? times.at(-1) + 1 / pace) : start + i / fps);
  const short = (v) => Math.round(v * 1000) / 1000;
  const warnings = new Set(found.warnings);
  const seen = paths.tracks.filter((t) => t.kind === "face").length;
  if (faces && !seen) warnings.add("no faces were found");
  boxes.forEach((b, i) => {
    if ((b.at ?? 0) > start + durationSeconds) warnings.add(`the box ${nameOf(b, i)} is marked at ${b.at} s, but the video lasts ${short(durationSeconds)} s: its last frame is the one that was used`);
  });
  if (out) {
    const speed = outputFps(paths);
    const heard = probeFile(file).streams.some((s) => s.codec_type === "audio");
    const [width, height] = [natural.w, natural.h].map((v) => Math.max(2, 2 * Math.floor(v / 2)));
    const box = { src: file, x: 0, y: 0, width, height };
    const comp = composition({ id: "track", width, height, fps: speed, durationInFrames: Math.max(1, Math.round((start + durationSeconds) * speed)) }, () => [
      video({ ...box, ...(heard && { volume: 1 }) }),
      tracked({ ...box, by: paths }, (thing) => coverOf(thing, cover, Math.max(2, Math.min(width, height) / 300))),
    ]);
    const done = await render({ composition: comp, out, mediaRoot: "/", overwrite: true, signal, onProgress: ({ progress }) => progress < 1 && onProgress?.({ progress: share + progress * (1 - share) }) });
    done.warnings.forEach((w) => warnings.add(w));
  }
  onProgress?.({ progress: 1 });
  return {
    paths,
    faces: seen,
    boxes: paths.tracks.slice(0, boxes.length).map(({ name, from, frames }) => ({ ...(name != null && { name }), start: short(secondOf(from)), end: short(secondOf(from + frames.length)) })),
    frames,
    durationSeconds: short(durationSeconds),
    seconds: short((performance.now() - began) / 1000),
    warnings: [...warnings],
  };
}

function boxOf(value) {
  const [, name, sides, at] = /^\s*(?:([^=]+?)\s*=)?([^=@]+)(?:@\s*([\d.]+)\s*)?$/.exec(value) ?? [];
  const numbers = sides?.split(",").map((v) => (v.trim() ? Number(v) : NaN)) ?? [];
  if (numbers.length !== 4 || !numbers.every(Number.isFinite) || Number.isNaN(Number(at ?? 0))) throw new Error(`--box ${BOX}, not ${value}`);
  const [x, y, width, height] = numbers;
  return { ...(name && { name }), x, y, width, height, ...(at != null && { at: Number(at) }) };
}

export function parseTrackArgs(argv) {
  const files = [];
  const args = { boxes: [] };
  for (let i = 0; i < argv.length; i++) {
    const [name, inline] = optionOf(argv[i]);
    if (name === "--help" || name === "-h") return { help: true };
    if (name === "--json" || name === "--faces") args[name.slice(2)] = true;
    else if (name === "--box" || name === "--cover") {
      const value = inline ?? argv[++i];
      if (value == null) throw new Error(`${name} needs a value`);
      if (name === "--box") args.boxes.push(boxOf(value));
      else if (goodCover(value)) args.cover = value;
      else throw new Error(`--cover ${COVER}, not ${value}`);
    } else if (name.startsWith("--")) throw new Error(`Unknown option: ${name}`);
    else files.push(argv[i]);
  }
  const [input, output, more] = files;
  if (!output) throw new Error("track needs a video and an output: a .json for tracked() and <Tracked>, or a new video");
  if (more) throw new Error(`${more}: track writes only one output file`);
  const type = extname(output).toLowerCase();
  if (![".json", ...VIDEOS].includes(type)) throw new Error(`${output}: the output must end in .json, .mp4, .mov, .mkv or .webm`);
  if (resolve(output) === resolve(input)) throw new Error(`${output}: the input and the output are the same file`);
  if (!args.faces && !args.boxes.length) throw new Error("say what to follow: --faces, --box or both");
  if (args.cover && type === ".json") throw new Error("--cover is for a new video: what covers them in a composition is up to <Tracked>");
  return { input, output, ...args };
}

/** Lo que se guarda: una cosa en cada línea, para que se pueda leer. */
export function writePaths({ tracks, ...rest }) {
  const head = Object.entries(rest).map(([k, v]) => `${JSON.stringify(k)}: ${JSON.stringify(v)}, `).join("");
  return `{ ${head}"tracks": [${tracks.map((t) => `\n  ${JSON.stringify(t)}`).join(",")}\n] }\n`;
}

/** Orden de la CLI: `argv` es lo que va detrás de `track`. Devuelve el código de salida. */
export const main = (argv) =>
  command(argv, {
    name: "track",
    usage: USAGE,
    doing: "tracking",
    parse: parseTrackArgs,
    run: async ({ input, output, faces, boxes, cover }, options) => {
      const data = extname(output).toLowerCase() === ".json";
      const { paths, ...done } = await track({ input, faces, boxes, cover, ...(!data && { out: output }), ...options });
      if (data) save(output, writePaths(paths));
      const count = (n, one, many) => (n ? [`${n} ${n === 1 ? one : many}`] : []);
      const what = [...count(done.faces, "face", "faces"), ...count(done.boxes.length, "box", "boxes")].join(" and ") || "nothing";
      return {
        files: [output],
        ...done,
        lines: [
          `${output}: ${done.durationSeconds.toFixed(1)} s of video, ${what} followed, in ${done.seconds.toFixed(1)} s`,
          ...done.boxes.map((b, i) => `  ${b.name ?? `box ${i + 1}`}: ${b.start.toFixed(2)} s to ${b.end.toFixed(2)} s`),
        ],
      };
    },
  });
