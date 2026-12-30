// Meter subtítulos de televisión en un vídeo sin volver a codificarlo: CEA-608 dentro de la imagen de H.264 y H.265 (sei.mjs), en una pista
// c608 en un MOV de ProRes o DNxHR, o como datos ANC (SMPTE 436M) en un MXF; o teletexto en un .ts.
import { renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { extname, join, resolve } from "node:path";
import { complaints, ON_AIR, pairsPerFrame } from "./cea608.mjs";
import { ffmpeg } from "./chunks.mjs";
import { toCues } from "./cues.mjs";
import { captionMovie, rewrite } from "./mp4.mjs";
import { probeLater } from "./probe.mjs";
import { captionSei, withSei } from "./sei.mjs";
import { ON_PAGE, parsePage, teletextStream } from "./teletext.mjs";
import { temporaryFolder } from "./temp.mjs";
import { run } from "./transcribe.mjs";

const MOVIES = [".mp4", ".mov", ".m4v"];
const CODECS = { h264: "h264", hevc: "h265" };
/** Velocidades que puede declarar un paquete CDP, que es como van en un MXF. */
const CDP_RATES = [24000 / 1001, 24, 25, 30000 / 1001, 30, 50, 60000 / 1001, 60];

/** Si un vídeo con ese códec y esa extensión puede llevar subtítulos; si no, un error que dice cuáles. `codec`: como lo llama ffprobe. */
export function checkEmbed({ codec, out, teletext, language }) {
  const ext = extname(out).toLowerCase();
  if (language != null && !/^[a-z]{3}$/.test(language)) throw new Error(`the language of the captions must be a code of three letters like eng, ind or spa, not ${language}`);
  if (teletext != null) {
    parsePage(teletext);
    if (ext !== ".ts") throw new Error(`teletext only goes in .ts files (this one is ${ext || "without extension"})`);
    return;
  }
  const ok = ext === ".mxf" || (CODECS[codec] ? [...MOVIES, ".mkv", ".ts"].includes(ext) : ext === ".mov" && ["prores", "dnxhd"].includes(codec));
  if (!ok) throw new Error(`${codec} in ${ext || "that file"} cannot carry CEA-608 captions: use h264 or h265 in .mp4, .mov, .mkv or .ts, prores or dnxhr in .mov, or an .mxf`);
}

/**
 * Pone `captions` (Caption[]) en `video` y lo escribe en `out`, que puede ser el mismo archivo: { count, kind, warnings }. `teletext`: la
 * página, para teletexto; sin ella, CEA-608. `cues`: en lugar de `captions`, ya en líneas (los de un render con --frames).
 */
export async function embed({ video, captions, out, teletext, language, cues, signal }) {
  const { streams } = await probeLater(resolve(video)).catch((e) => Promise.reject(new Error(`could not read ${video}: ${e.why ?? e.message}`)));
  const own = streams.find((s) => s.codec_type === "video" && !s.disposition?.attached_pic);
  if (!own) throw new Error(`${video} has no video`);
  checkEmbed({ codec: own.codec_name, out, teletext, language });
  const ext = extname(out).toLowerCase();
  cues ??= toCues(captions, teletext != null ? ON_PAGE : ON_AIR);
  const target = resolve(out);
  const part = `${target.slice(0, target.length - ext.length)}.${process.pid}.part${ext}`;
  const dir = temporaryFolder("fullgpu-captions-", tmpdir());
  const copy = (inputs, ...how) => ffmpeg([...inputs.flatMap((f) => ["-i", f]), ...inputs.flatMap((_, i) => ["-map", String(i)]), "-c", "copy", ...how, part], signal);
  try {
    let done;
    if (teletext != null) {
      const { data, lost, option } = teletextStream(cues, { page: teletext, language });
      const track = join(dir.path, "teletext.ts");
      writeFileSync(track, data);
      // ffmpeg cambia las horas del teletexto por las del reloj del flujo, y este no lleva reloj.
      await ffmpeg(["-i", resolve(video), "-fix_teletext_pts", "0", "-i", track, "-map", "0", "-map", "1", "-c", "copy", part], signal);
      done = { kind: "teletext", page: Number(teletext), letters: option, warnings: complaints({ lost }, "teletext") };
    } else if (CODECS[own.codec_name] && ext !== ".mxf") {
      const movie = MOVIES.includes(ext) ? ext : ".mp4";
      let found;
      const change = ({ codec, times }) => {
        found = pairsPerFrame(cues, times);
        const fps = times.length > 1 ? (times.length - 1) / (times.at(-1) - times[0]) : 30;
        return (sample, i, width) => withSei(sample, captionSei(codec, found.frames[i], fps), codec, width);
      };
      const edited = movie === ext ? part : join(dir.path, `edited${movie}`);
      // Lo que no es ya un MP4 o un MOV normal pasa antes a serlo, también sin codificar.
      if (extname(video).toLowerCase() !== movie || !(await rewrite(resolve(video), edited, change, { signal }))) {
        const plain = join(dir.path, `plain${movie}`);
        await ffmpeg(["-i", resolve(video), "-map", "0:v:0", "-map", "0:a?", "-c", "copy", "-strict", "-2", ...(own.codec_name === "hevc" ? ["-tag:v", "hvc1"] : []), plain], signal);
        if (!(await rewrite(plain, edited, change, { signal }))) throw new Error(`could not read the frames of ${video}`);
      }
      if (edited !== part) await copy([edited]);
      done = { kind: "cea608", warnings: complaints(found) };
    } else {
      const rate = own.r_frame_rate.split("/").map(Number);
      const fps = rate[0] / (rate[1] || 1);
      if (ext === ".mxf" && !CDP_RATES.some((r) => Math.abs(r - fps) < 0.002)) throw new Error(`captions in an .mxf need 23.976, 24, 25, 29.97, 30, 50, 59.94 or 60 fps (this one goes at ${Number(fps.toFixed(3))})`);
      const count = Number((await run("ffprobe", ["-v", "error", "-select_streams", "v:0", "-count_packets", "-show_entries", "stream=nb_read_packets", "-of", "csv=p=0", resolve(video)], { signal })).out.split(/[\s,]/)[0]);
      const found = pairsPerFrame(cues, Array.from({ length: count }, (_, i) => i / fps));
      const track = join(dir.path, "captions.mov");
      writeFileSync(track, captionMovie(found.frames, [rate[0], rate[1] || 1]));
      await copy([resolve(video), track], ...(ext === ".mxf" ? ["-bsf:s", `eia608_to_smpte436m=cdp_frame_rate=${own.r_frame_rate}`] : []));
      done = { kind: "cea608", warnings: complaints(found) };
    }
    renameSync(part, target);
    return { count: cues.length, ...done };
  } finally {
    rmSync(part, { force: true });
    dir.remove();
  }
}
