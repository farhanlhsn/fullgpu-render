// Un vídeo por trozos: cada uno se renderiza por su cuenta (en otro proceso o en otra máquina) y luego se unen sin recodificar. El
// sonido no se trocea: se mezcla una vez entero y se añade al final, así que no tiene cortes.
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { compile } from "./compose.mjs";
import { startEngine } from "./engine.mjs";

/** Fotogramas de cada grupo de imágenes del motor (native/src: `2 * fps`). */
export const gopSize = (fps) => Math.max(1, Math.round(2 * fps));

/**
 * Reparte los fotogramas [inicio, fin) en `parts` trozos parecidos: [[inicio, fin), ...]. Los cortes caen en múltiplos de `gop`
 * desde el principio, donde un render entero también pondría un fotograma clave; un vídeo corto puede dar menos trozos.
 */
export function splitFrames([first, last], parts, gop = 1) {
  const groups = Math.ceil((last - first) / gop);
  const n = Math.max(1, Math.min(Math.floor(parts), groups));
  const cuts = Array.from({ length: n + 1 }, (_, i) => Math.min(last, first + Math.round((i * groups) / n) * gop));
  return cuts.slice(1).map((end, i) => [cuts[i], end]);
}

/** El sonido lo mezcla el motor, que siempre pinta algo: un vídeo negro del menor tamaño que admite NVENC, y se tira. */
const SILENT_SCENE = { width: 160, height: 90 };

/**
 * Renderiza una parte de una composición del SDK a `out`. `range`: [inicio, fin) de los fotogramas (todos si falta). `part`: "all",
 * "video" (sin sonido) o "audio" (un .m4a con el sonido de `range`; { audio: false } y ningún archivo si no suena nada). `exe`: el
 * motor. `onProgress(fotogramas, total)`; `signal`: un AbortSignal que lo cancela.
 */
export async function renderPart(comp, { exe, out, mediaRoot = ".", measure, probe, range = [0, comp.durationInFrames], part = "all", onProgress = () => {}, signal }) {
  const t0 = performance.now();
  const total = range[1] - range[0];
  if (!(range[0] >= 0 && total > 0 && range[1] <= comp.durationInFrames)) throw new RangeError(`frames ${range[0]}-${range[1] - 1} are outside the composition (0-${comp.durationInFrames - 1})`);
  const options = { mediaRoot, range, measure, ...(probe && { probe }) };
  const summary = ({ width, height, fps }, more) => ({ frames: total, width, height, fps, ...more, totalSeconds: Math.round(performance.now() - t0) / 1000 });
  if (part === "audio") {
    // Con qué volumen suena cada cosa solo se sabe al acabar: los fotogramas se calculan antes de abrir el motor.
    let [audio, sent] = [null, 0];
    const { scene } = await compile(comp, { ...options, sink: async (p) => {
      signal?.throwIfAborted();
      if (p.frames) onProgress((sent += p.frames.length), total);
      if (p.end) audio = p.audio;
    } });
    if (audio) await mixAudio({ exe, out, mediaRoot, fps: scene.fps, total, audio, signal });
    return summary(scene, { audio: audio != null });
  }

  let [sent, heard] = [0, false];
  const engine = startEngine(exe);
  try {
    const { scene } = await compile(comp, { ...options, sink: async (p) => {
      signal?.throwIfAborted();
      if (p.scene) p = { ...p, root: resolve(mediaRoot), out: resolve(out) };
      if (p.end && part === "video") p = { ...p, audio: null };
      heard ||= p.audio != null;
      await engine.write(p);
      if (p.frames) onProgress((sent += p.frames.length), total);
    } });
    const stats = await engine.finish();
    return summary(scene, { audio: heard, renderFps: Math.round(stats.fps ?? 0) });
  } catch (e) {
    await engine.abort();
    rmSync(out, { force: true });
    throw signal?.aborted ? signal.reason : e;
  }
}

/** Mezcla un sonido (el `audio` de un layout) de `total` fotogramas en un .m4a. */
async function mixAudio({ exe, out, mediaRoot, fps, total, audio, signal }) {
  const video = `${out}.mp4`;
  const engine = startEngine(exe);
  try {
    await engine.write({ scene: { ...SILENT_SCENE, fps, background: "#000000" }, root: resolve(mediaRoot), out: resolve(video) });
    await engine.write({ frames: Array.from({ length: total }, () => ({ draws: [] })) });
    signal?.throwIfAborted();
    await engine.write({ audio, end: true });
    await engine.finish();
    await ffmpeg(["-i", video, "-vn", "-c", "copy", "-movflags", "+faststart", resolve(out)], signal);
  } catch (e) {
    await engine.abort();
    throw signal?.aborted ? signal.reason : e;
  } finally {
    rmSync(video, { force: true });
  }
}

/** Ejecuta ffmpeg sin dejar que lea ni escriba en la terminal. */
export function ffmpeg(args, signal) {
  return new Promise((ok, fail) => {
    const child = spawn("ffmpeg", ["-hide_banner", "-v", "error", "-nostdin", "-y", ...args], { stdio: ["ignore", "ignore", "pipe"], signal });
    let err = "";
    child.stderr.setEncoding("utf8").on("data", (d) => (err = (err + d).slice(-4000)));
    child.on("error", (e) => fail(e.code === "ENOENT" ? new Error("ffmpeg was not found: install it and put it on the PATH") : e));
    child.on("close", (code) => (code === 0 ? ok() : fail(new Error(`ffmpeg failed: ${err.trim() || `code ${code}`}`))));
  });
}

/**
 * Une trozos de vídeo ([{ file, frames }], en orden) y el sonido (`audio`, si lo hay) en `out` sin recodificar. Los trozos tienen que
 * ser de la misma composición y del mismo motor.
 */
export async function joinParts({ parts, fps, audio, out, signal }) {
  const dir = mkdtempSync(join(tmpdir(), "fullgpu-join-"));
  try {
    const list = join(dir, "parts.txt");
    // La duración exacta de cada trozo: si no, ffmpeg usa la del contenedor, que va redondeada.
    writeFileSync(list, ["ffconcat version 1.0", ...parts.flatMap(({ file, frames }) => [`file '${resolve(file).replaceAll("'", "'\\''")}'`, `duration ${(frames / fps).toFixed(9)}`])].join("\n"));
    const total = parts.reduce((n, p) => n + p.frames, 0);
    await ffmpeg([
      "-f", "concat", "-safe", "0", "-i", list,
      ...(audio ? ["-i", resolve(audio)] : []),
      "-map", "0:v:0", ...(audio ? ["-map", "1:a:0"] : []),
      "-c", "copy", "-t", (total / fps).toFixed(9), "-movflags", "+faststart", resolve(out),
    ], signal);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
