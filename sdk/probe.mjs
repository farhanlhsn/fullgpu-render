// Lo que dice ffprobe de los archivos de medios (una sola vez por archivo, y de varios a la vez) y los problemas que se ven en ello
// antes de renderizar. Los avisos son los del motor (native/src/ffmpeg.rs y source.rs): probe.fixture.json comprueba que coinciden.
import { execFile, execFileSync } from "node:child_process";
import { statSync } from "node:fs";
import { availableParallelism } from "node:os";
import { mediaPath } from "./media-cache.mjs";

const INFO = ["-v", "error", "-show_streams", "-show_format", "-of", "json"];
const MANY = Math.min(16, availableParallelism()); // ffprobe a la vez: casi todo lo que tarda uno es arrancar
const MAX = { maxBuffer: 1 << 28 };

const known = new Map(); // archivo -> { stamp, info | error | later }

/** Distinto en cuanto cambia el archivo; null si no está. */
export function stampOf(file) {
  try {
    const { mtimeMs, size } = statSync(file);
    return `${mtimeMs}-${size}`;
  } catch {
    return null;
  }
}

/** Lo que ya se sabe de un archivo, si no ha cambiado desde entonces. */
function entry(file) {
  const stamp = stampOf(file);
  const old = known.get(file);
  if (old && old.stamp === stamp) return old;
  const fresh = { stamp };
  if (stamp) known.set(file, fresh); // lo que no está puede aparecer
  return fresh;
}

function failure(file, e) {
  const why = String(e.stderr ?? "").trim().split("\n").at(-1).replace(`${file}: `, "") || e.message;
  return Object.assign(new Error(`could not read the video ${file}: ${why}`), { why });
}

/** Lo que dice ffprobe de un archivo: { streams, format }. Falla si no lo sabe leer. */
export function probeFile(file) {
  const e = entry(file);
  if (!e.info && !e.error) {
    try {
      e.info = JSON.parse(execFileSync("ffprobe", [...INFO, file], { ...MAX, stdio: ["ignore", "pipe", "pipe"] }));
    } catch (err) {
      e.error = failure(file, err);
    }
  }
  if (e.error) throw e.error;
  return e.info;
}

/** Lo mismo sin parar el hilo: varios archivos se miran a la vez. */
export async function probeLater(file) {
  const e = entry(file);
  if (!e.info && !e.error) {
    e.later ??= ffprobe([...INFO, file]).then((out) => (e.info = JSON.parse(out))).catch((err) => (e.error = failure(file, err)));
    await e.later;
  }
  if (e.error) throw e.error;
  return e.info;
}

/** Mira a la vez los archivos que se van a preguntar uno a uno. Lo que falle fallará al preguntarlo. */
export const probeAhead = (files) => Promise.all(files.map((f) => probeLater(f).catch(() => {})));

let running = 0;
const waiting = [];
async function ffprobe(args) {
  if (running >= MANY) await new Promise((r) => waiting.push(r));
  else running++;
  try {
    return await new Promise((ok, bad) => execFile("ffprobe", args, MAX, (e, out, stderr) => (e ? bad(Object.assign(e, { stderr })) : ok(out))));
  } finally {
    const next = waiting.shift();
    next ? next() : running--;
  }
}

/** La pista que se ve: la primera que no es una carátula, la misma que decodifica el motor. */
export const picture = ({ streams = [] }) => streams.find((s) => (s.codec_type ?? "video") === "video" && !s.disposition?.attached_pic);

const number = (v) => (Number.isFinite(Number.parseFloat(v)) ? Number.parseFloat(v) : null);

/** Segundo del vídeo en que acaba lo que hay de verdad en el archivo, o null si no se sabe. No decodifica nada. */
export async function lastSecond(file) {
  const info = await probeLater(file);
  const track = picture(info);
  if (!track) return null;
  const read = async (...where) => {
    const out = await ffprobe(["-v", "quiet", "-select_streams", String(track.index), ...where, "-show_entries", "packet=pts_time,duration_time", "-of", "csv=p=0", file]).catch(() => "");
    return out.split("\n").reduce((end, line) => {
      const [at, length] = line.split(",").map(number);
      return at == null ? end : Math.max(end, at + (length ?? 0));
    }, -Infinity);
  };
  // En un MP4 cortado, el último fotograma clave de su índice ya no está: hay que recorrerlo entero.
  let end = await read("-read_intervals", "9999%");
  if (end === -Infinity) end = await read();
  return end === -Infinity ? null : Math.round((end - (number(info.format?.start_time) ?? 0)) * 1e3) / 1e3;
}

const RGB = /rgb|bgr|gbr|pal8/;
const ALPHA = /^(yuva|rgba|bgra|argb|abgr|gbrap|ya|pal8|ayuv|vuya)/;
const NVDEC = /^(h264|hevc|av1|vp8|vp9|mpeg1video|mpeg2video|mpeg4|vc1|wmv3|mjpeg)$/;

/** Si ninguna GPU de NVIDIA lo decodifica. Lo que depende de cuál sea solo lo sabe el motor. */
function neverOnGpu(codec, pixels) {
  if (!NVDEC.test(codec)) return true;
  if (codec === "hevc") return false;
  return codec === "h264" ? /444|440/.test(pixels) : /4(44|40|22|11|10)p/.test(pixels);
}

const clock = (t) => t.split(":").reduce((sum, part) => sum * 60 + Number(part), 0);

/** Segundo en que dice acabar la pista (Source::end en source.rs). */
function declaredEnd(track, format) {
  const from = number(format?.start_time) ?? 0;
  const length = number(track.duration);
  if (length != null) return (number(track.start_time) ?? 0) - from + length;
  const tag = Object.entries(track.tags ?? {}).find(([k]) => /^duration$/i.test(k))?.[1];
  return tag ? clock(tag) - from : null;
}

/**
 * Avisos de un vídeo. `info`: lo que dice ffprobe; `uses`: los planos que salen de él ({ opaque, raw, srcStartSec, rate,
 * frames, times }); `fps`: los de la salida; `last`: el segundo en que acaba de verdad, si se ha mirado.
 */
export function videoProblems(file, info, uses, { fps = 30, last = null } = {}) {
  const name = file.split(/[/\\]/).at(-1);
  const track = picture(info);
  if (!track) return [`${name} has no video track, so it shows nothing`];
  const { codec_name: codec, pix_fmt: pixels = "" } = track;
  const tag = Object.entries(track.tags ?? {}).find(([k]) => /^alpha_mode$/i.test(k))?.[1];
  const rgb = RGB.test(pixels);
  const says = new Set();
  for (const { opaque, raw } of uses) {
    const alpha = !opaque && (ALPHA.test(pixels) || (/^vp[89]$/.test(codec) && tag === "1"));
    const why = rgb ? "it is stored as RGB" : alpha ? "it has transparency" : track.height % 2 ? "the GPU gets the colors of an odd height wrong" : codec === "mpeg4" && track.has_b_frames > 0 ? "the GPU gets the B-frames of MPEG-4 wrong" : neverOnGpu(codec, pixels) ? "the GPU cannot decode it" : null;
    if (why) says.add(`${name} (${codec} ${pixels}) is decoded on the CPU, which is slower: ${why}`);
    const vivid = /^(smpte2084|arib-std-b67)$/.test(track.color_transfer) || track.color_primaries === "bt2020" || (!track.color_primaries && /^bt2020/.test(track.color_space));
    if (track.side_data_list?.some((d) => Number(d.dv_profile) === 5)) says.add(`${name} will show wrong colors: it is Dolby Vision profile 5, which is not supported: export it as HLG, HDR10 or SDR`);
    else if ((rgb || alpha) && !raw && vivid) says.add(`${name} will show wrong colors: HDR and BT.2020 are not converted in a video with transparency`);
  }
  const end = declaredEnd(track, info.format);
  // Los de velocidad variable dicen el segundo de cada fotograma (`times`, ver compose.mjs).
  const seen = Math.max(...uses.map((u) => (u.times ? u.times.reduce((a, b) => Math.max(a, b)) : (u.srcStartSec ?? 0) + ((u.frames ?? 0) * (u.rate ?? 1)) / fps)));
  if (last != null && end != null && Math.min(end, seen) - last > 0.25) says.add(`${name} is cut short: it ends at ${last.toFixed(1)} s of the ${end.toFixed(1)} s it declares, and its last picture stays on screen`);
  return [...says];
}

/**
 * Problemas de los vídeos y los sonidos de un layout compilado, sin decodificar nada: { errors, warnings, about }, con `about` de qué
 * archivo es cada aviso. De los que no están no dice nada. Un fallo a mitad de un archivo solo se ve al renderizar.
 */
export async function checkMedia({ scene, streams, audio }, { mediaRoot }) {
  const at = (f) => mediaPath(mediaRoot, f);
  const videos = Map.groupBy(streams, (s) => s.file);
  const sounds = audio ? [audio.file, ...(audio.clips ?? []).flatMap((c) => c.file ?? [])] : [];
  const errors = [];
  const about = new Map();
  const look = async (f) => {
    if (!stampOf(at(f))) return;
    try {
      const info = await probeLater(at(f));
      const uses = videos.get(f);
      if (uses) for (const m of videoProblems(f, info, uses, { fps: scene.fps, last: await lastSecond(at(f)) })) about.set(m, f);
    } catch (e) {
      errors.push(`could not read ${f}: ${e.why ?? e.message}`);
    }
  };
  await Promise.all([...new Set([...videos.keys(), ...sounds])].map(look));
  return { errors, warnings: [...about.keys()], about };
}
