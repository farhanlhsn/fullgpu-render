// Un vídeo por trozos: cada uno se renderiza por su cuenta, en otra máquina (render() con `part`, en api.mjs), y luego se unen sin
// recodificar. El sonido no se trocea: se mezcla una vez entero y se añade al final, así que no tiene cortes.
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { extname, join, resolve, sep } from "node:path";

/** Fotogramas de cada grupo de imágenes si no se dice otra cosa (output.mjs: `2 * fps`). */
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

/**
 * Reparte en `parts` trozos lo que sale de unos tramos de la composición ([[a, b], ...], con el b, y uno de cada `every`; ver parseFrames
 * en output.mjs): [{ frames: tramos, count }].
 */
export function splitSpans(spans, every, parts, gop = 1) {
  let at = 0;
  const pieces = spans.map(([a, b]) => {
    const n = Math.floor((b - a) / every) + 1;
    return { a, first: at, last: (at += n) };
  });
  return splitFrames([0, at], parts, gop).map(([from, to]) => ({
    count: to - from,
    frames: pieces.filter((p) => p.first < to && p.last > from).map(({ a, first, last }) => [a + (Math.max(from, first) - first) * every, a + (Math.min(to, last) - 1 - first) * every]),
  }));
}

/** Archivos de medios que nombra un trozo de layout. Si el layout gana otro campo con archivos, va aquí. */
export const mediaFiles = (part) => [...(part.images ?? []), ...(part.streams ?? []), ...(part.svgs ?? []), ...(part.fonts ?? []), ...(part.audio ? [part.audio, ...part.audio.clips] : [])].map((m) => m.file).filter((f) => f != null);

/** Lanza un error si un archivo no está entre `allowed` (carpetas y archivos). `name`: cómo se le llama en el error. */
export function checkInside(file, allowed, name = file) {
  if (!allowed.some((path) => file === resolve(path) || file.startsWith(resolve(path) + sep))) throw new Error(`media outside the media folder: ${name}`);
}

/**
 * Lanza un error si algo de un trozo de layout se leería de fuera de la carpeta de medios. Las rutas pueden venir de las props de quien
 * pide el render, y un `../` o un SVG con <image href="/..."> enseñaría archivos de la máquina. `also`: otras carpetas y archivos que valen.
 */
export function confine(part, mediaRoot, also = []) {
  const check = (file) => checkInside(resolve(mediaRoot, file), [mediaRoot, ...also], file);
  mediaFiles(part).forEach(check);
  for (const { svg } of part.svgs ?? []) {
    if (svg == null) continue;
    if (/<!ENTITY/i.test(svg)) throw new Error("SVG with entities is not allowed here");
    for (const [, , href] of svg.matchAll(/\bhref\s*=\s*(["'])(.*?)\1/gs)) {
      if (/^\s*(#|data:)/i.test(href)) continue;
      // Con &#47; se escribe la misma barra sin que se vea.
      check(href.includes("&") ? "/" : href.trim());
    }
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
 * Une trozos de vídeo ([{ file, frames }], en orden) y el sonido (`audio`, si lo hay) en `out` sin recodificar, como une el motor la imagen
 * y el sonido de un vídeo entero (mux_args en native/src/export.rs). Los trozos tienen que ser de la misma composición y del mismo
 * motor. `codec`: el del vídeo; `metadata`: { clave: valor }.
 */
export async function joinParts({ parts, fps, audio, out, codec = "h264", metadata = {}, signal }) {
  const dir = mkdtempSync(join(tmpdir(), "fullgpu-join-"));
  try {
    const list = join(dir, "parts.txt");
    // La duración exacta de cada trozo: si no, ffmpeg usa la del contenedor, que va redondeada.
    writeFileSync(list, ["ffconcat version 1.0", ...parts.flatMap(({ file, frames }) => [`file '${resolve(file).replaceAll("'", "'\\''")}'`, `duration ${(frames / fps).toFixed(9)}`])].join("\n"));
    const pairs = Object.entries(metadata);
    const mp4 = [".mp4", ".mov"].includes(extname(out).toLowerCase());
    await ffmpeg([
      "-f", "concat", "-safe", "0", "-i", list,
      ...(audio ? ["-i", resolve(audio)] : []),
      "-map", "0:v:0", ...(audio ? ["-map", "1:a:0"] : []),
      "-c", "copy", ...(codec === "h265" && mp4 ? ["-tag:v", "hvc1"] : []),
      ...pairs.flatMap(([k, v]) => ["-metadata", `${k}=${v}`]),
      ...(mp4 ? ["-movflags", pairs.length ? "+faststart+use_metadata_tags" : "+faststart"] : []),
      resolve(out),
    ], signal);
  } catch (e) {
    rmSync(out, { force: true });
    throw e;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
