// Escenas: dónde cambia de plano un vídeo ya montado o una grabación larga, para usar sus trozos en una composición. Lo busca el motor
// (native/src/scenes.rs), que decodifica y encoge los fotogramas en la GPU; aquí los cambios se convierten en una lista de escenas.
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, renameSync, writeFileSync } from "node:fs";
import { dirname, extname, resolve } from "node:path";
import { createInterface } from "node:readline";
import { findBinary } from "./api.mjs";

export const USAGE = `Usage: fullgpu scenes <video> [out.json] [options]

Finds where a video changes to another scene: cuts, dissolves and fades through black. Without out.json it prints the list.

out.json: { fps, durationSeconds, scenes: [{ startFrame, durationInFrames, startSeconds, endSeconds, transition }] }
  transition            how the scene begins: "cut", "dissolve", "fade" or null for the first one. The frames of a dissolve
                        or a fade belong to no scene, so there is no trace of the neighbours in any of them

Options:
  --fps <n>             fps of the composition the scenes are for: startFrame and durationInFrames are counted in it
                        (default: the fps of the video)
  --no-dissolves        only cuts and fades: what looks like a dissolve is left inside its scene. For footage with none,
                        where a slow pan over fog or sky can be taken for one
  --json                print one JSON object on stdout ({ "ok": true|false, ... })`;

/** Margen, en fotogramas, para lo que se pierde al dividir y multiplicar por los fps. */
const SLACK = 1e-4;
/** Lo que puede adelantarse el motor al enseñar un fotograma, en segundos: así cubre el redondeo de los tiempos del archivo. */
const EARLY = 0.003;
const round = (seconds) => Math.round(seconds * 1e6) / 1e6;

/** De los cambios que encuentra el motor, en segundos del archivo, a las escenas en fotogramas de una composición a `fps`. */
export function scenesOf({ fps: own, start, end, changes }, fps = own, { dissolves = true } = {}) {
  const edges = [{ to: start, kind: null }, ...changes.filter((c) => dissolves || c.kind !== "dissolve"), { from: end }];
  // Un fotograma de la composición enseña el último del vídeo que ya ha empezado: el primero de una escena es el que cae en ella. El que
  // cae justo antes ya no es de la anterior.
  const first = (seconds) => Math.max(0, Math.ceil(seconds * fps - SLACK));
  const scenes = [];
  for (let i = 1; i < edges.length; i++) {
    const [startSeconds, endSeconds] = [edges[i - 1].to, edges[i].from];
    const startFrame = first(startSeconds);
    const durationInFrames = first(endSeconds - EARLY) - startFrame;
    if (durationInFrames > 0) scenes.push({ startFrame, durationInFrames, startSeconds: round(startSeconds), endSeconds: round(endSeconds), transition: edges[i - 1].kind });
  }
  return scenes;
}

export const badFps = (fps) => !(Number.isFinite(fps) && fps > 0);
export const FPS = "fps must be a number above 0";

/** Lo que dice el motor al mirar entero el vídeo `file`: `mode` es "--scenes", "--motion" o "--subjects", y `args`, lo que va detrás. */
export async function survey(mode, file, { args = [], signal, onProgress }) {
  const child = spawn(await findBinary(), [mode, file, ...args], { stdio: ["ignore", "pipe", "pipe"] });
  const stop = () => child.kill();
  signal?.addEventListener("abort", stop);
  try {
    let last = "";
    const said = [];
    createInterface({ input: child.stdout }).on("line", (line) => {
      if (!line.startsWith('{"progress"')) last = line;
      else if (!signal?.aborted) {
        const { frames, of } = JSON.parse(line).progress;
        onProgress?.({ progress: of ? Math.min(1, frames / of) : 0 });
      }
    });
    createInterface({ input: child.stderr }).on("line", (line) => line.trim() && said.push(line.replace(/^Error: /, "")));
    if (signal?.aborted) stop(); // mientras se buscaba el motor
    const code = await new Promise((done, fail) => child.on("error", fail).on("close", done));
    signal?.throwIfAborted();
    if (code !== 0) throw new Error(said.slice(-5).join("\n") || `the engine exited with code ${code}`);
    return JSON.parse(last);
  } finally {
    signal?.removeEventListener("abort", stop);
  }
}

/**
 * Las escenas de un vídeo. `fps`: los de la composición en la que se van a usar (por defecto, los del vídeo). `dissolves: false`: sin
 * contar los fundidos encadenados. Da { scenes, fps, durationSeconds, seconds, warnings }; cada escena es { startFrame,
 * durationInFrames, startSeconds, endSeconds, transition }.
 */
export async function detectScenes({ input, fps, dissolves = true, signal, onProgress } = {}) {
  signal?.throwIfAborted();
  const began = performance.now();
  if (!input) throw new Error("detectScenes() needs an input: the path of a video file");
  if (fps != null && badFps(fps)) throw new Error(`${FPS}, not ${fps}`);
  if (!existsSync(input)) throw new Error(`${input} not found`);
  const found = await survey("--scenes", resolve(input), { signal, onProgress });
  onProgress?.({ progress: 1 });
  return {
    scenes: scenesOf(found, fps, { dissolves }),
    fps: fps ?? found.fps,
    durationSeconds: Math.round(found.end * 1000) / 1000,
    seconds: Math.round(performance.now() - began) / 1000,
    warnings: found.warnings,
  };
}

/** El .json de una lista de escenas, con una en cada línea. */
export function writeScenes({ fps, durationSeconds, scenes }) {
  const list = scenes.map((s) => `\n  ${JSON.stringify(s)}`).join(",");
  return `{ "fps": ${fps}, "durationSeconds": ${durationSeconds}, "scenes": [${list}${list ? "\n" : ""}] }\n`;
}

export function parseScenesArgs(argv) {
  const files = [];
  const args = {};
  for (let i = 0; i < argv.length; i++) {
    const [, name, inline] = /^(--[^=]+)=(.*)$/s.exec(argv[i]) ?? [null, argv[i]];
    if (name === "--help" || name === "-h") return { help: true };
    if (name === "--json") args.json = true;
    else if (name === "--no-dissolves") args.dissolves = false;
    else if (name === "--fps") {
      const value = inline ?? argv[++i];
      if (value == null) throw new Error("--fps needs a value");
      if (badFps((args.fps = Number(value)))) throw new Error(`${FPS}, not ${value}`);
    } else if (name.startsWith("--")) throw new Error(`Unknown option: ${name}`);
    else files.push(argv[i]);
  }
  const [input, output, more] = files;
  if (!input) throw new Error("scenes needs a video file");
  if (more) throw new Error(`${more}: scenes writes only one output file`);
  if (output == null) return { input, ...args };
  if (extname(output).toLowerCase() !== ".json") throw new Error(`${output}: the output must end in .json`);
  if (resolve(output) === resolve(input)) throw new Error(`${output}: the input and the output are the same file`);
  return { input, output, ...args };
}

const clock = (s) => `${Math.floor(s / 60)}:${(s % 60).toFixed(2).padStart(5, "0")}`;
const line = (s, i) => `${String(i + 1).padStart(4)}  ${clock(Math.floor(s.startSeconds * 100) / 100).padStart(8)}  ${(s.endSeconds - s.startSeconds).toFixed(2).padStart(7)} s${s.transition && s.transition !== "cut" ? `  ${s.transition}` : ""}`;

/** Orden de la CLI: `argv` es lo que va detrás de `scenes`. Devuelve el código de salida. */
export async function main(argv) {
  const json = argv.includes("--json");
  const failed = (e, text) => (json ? console.log(JSON.stringify({ ok: false, command: "scenes", error: e.message })) : console.error(text));
  let args;
  try {
    args = parseScenesArgs(argv);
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
    const { input, output, fps, dissolves } = args;
    const { scenes, ...rest } = await detectScenes({
      input, fps, dissolves, signal: cancel.signal,
      ...(live && { onProgress: ({ progress }) => process.stderr.write(`${clear}looking for scenes: ${Math.round(progress * 100)}%`) }),
    });
    if (output) {
      mkdirSync(dirname(resolve(output)), { recursive: true });
      const part = `${resolve(output)}.${process.pid}.part`;
      writeFileSync(part, writeScenes({ ...rest, scenes }));
      renameSync(part, resolve(output));
    }
    if (json) {
      const { warnings, ...numbers } = rest;
      console.log(JSON.stringify({ ok: true, command: "scenes", ...(output && { files: [output] }), count: scenes.length, ...numbers, warnings, ...(!output && { scenes }) }));
    } else {
      process.stderr.write(clear);
      for (const w of rest.warnings) console.error(`warning: ${w}`);
      if (!output && scenes.length) console.log(scenes.map(line).join("\n"));
      console.log(`${output ? `${output}: ` : ""}${scenes.length} ${scenes.length === 1 ? "scene" : "scenes"} in ${rest.durationSeconds.toFixed(1)} s of video, found in ${rest.seconds.toFixed(1)} s`);
    }
    return 0;
  } catch (e) {
    failed(e, `${clear}Error: ${e.message}`);
    return cancel.signal.aborted ? 130 : 1;
  }
}
