// `fullgpu captions`: pasa subtítulos de un formato a otro, los saca de un vídeo y los mete en uno para la televisión, sin codificarlo otra vez.
import { existsSync, readFileSync } from "node:fs";
import { extname, resolve } from "node:path";
import { complaints, decode, fromScc, ON_AIR, toScc } from "./cea608.mjs";
import { command, optionOf, save } from "./command.mjs";
import { caption, cutCues, parseSrt, parseVtt, toCues } from "./cues.mjs";
import { checkEmbed, embed } from "./embed.mjs";
import { probeLater } from "./probe.mjs";
import { ON_PAGE } from "./teletext.mjs";
import { run, WRITE } from "./transcribe.mjs";

export const USAGE = `Usage:
  fullgpu captions <captions> <out.json|.srt|.vtt|.scc|.txt>...      from one format to others
  fullgpu captions <captions> <out> --video <video> [options]        put them in a video for television, without encoding it again

<captions> is what \`fullgpu transcribe\` or \`speak\` made (.json), an .srt, a .vtt, an .scc, or a video that already has CEA-608 captions.

What goes in the video depends on it. The viewer turns them on in the television or in the player:
  CEA-608 (United States and others)   inside the picture of H.264 and H.265 (.mp4, .mov, .mkv, .ts), as a caption track in a .mov of
                                       ProRes or DNxHR, and as ancillary data (SMPTE 436M) in an .mxf
  Teletext (Europe and others)         in a .ts, with --teletext

Options:
  --video <file>        the video. The captions it had in the same place are replaced
  --teletext <page>     as DVB Teletext, on that page: 888 in many countries, 100 to 899
  --language <code>     language of the teletext, with three letters: eng, ind, spa...
  --start <timecode>    of an .scc: the timecode of the first frame of the video, such as 01:00:00;00 (drop-frame, with ;) or
                        01:00:00:00. Default: 00:00:00;00
  --json                print one JSON object on stdout ({ "ok": true|false, ... })

To do it while rendering: fullgpu render <entry> out.mp4 --captions captions.json`;

const READ = { ".srt": parseSrt, ".vtt": parseVtt, ".json": fromJson, ".scc": (text, start) => fromScc(text, { start }).map((c) => caption(c.text, c.startMs, c.endMs)) };
const KINDS = Object.keys(WRITE).join(", ");
const kind = (file) => extname(file).toLowerCase();

function fromJson(text) {
  let list;
  try {
    list = JSON.parse(text);
  } catch {
    throw new Error("it is not valid JSON");
  }
  const ok = Array.isArray(list) && list.every((c) => typeof c?.text === "string" && Number.isFinite(c.startMs) && Number.isFinite(c.endMs));
  if (!ok) throw new Error("it must be a list of { text, startMs, endMs }, as `fullgpu transcribe` makes it");
  if (!list.length) throw new Error("it has no captions");
  return list;
}

/** Los subtítulos CEA-608 que lleva un vídeo. */
async function fromVideo(file, signal) {
  const { streams } = await probeLater(resolve(file)).catch((e) => Promise.reject(new Error(`could not be read: ${e.why ?? e.message}`)));
  const track = streams.find((s) => s.codec_name === "eia_608");
  // El nombre va dentro de la descripción de un filtro, que tiene sus propias comillas en dos niveles.
  const name = resolve(file).replace(/[\\':]/g, "\\$&").replace(/[\\'[\],;]/g, "\\$&");
  const from = track ? ["-i", resolve(file), "-map", `0:${track.index}`] : ["-f", "lavfi", "-i", `movie=${name}[out0+subcc]`, "-map", "0:s"];
  const { out } = await run("ffmpeg", ["-v", "error", "-nostdin", ...from, "-c", "copy", "-f", "scc", "-"], { signal }).catch((e) => (signal?.aborted ? Promise.reject(e) : { out: "" }));
  // Este .scc va con el reloj aunque sus códigos sean de los de sin caída, y puede llegar al fotograma 30.
  const sent = out.split("\n").flatMap((line) => {
    const [, h, m, s, f, words] = /^(\d+):(\d+):(\d+)[:;](\d+)\s+(.*)$/.exec(line) ?? [];
    return words ? words.trim().split(/\s+/).map((w, i) => ({ word: parseInt(w, 16), ms: ((h * 60 + +m) * 60 + +s + (+f + i) / 30) * 1000 })) : [];
  });
  const cues = decode(sent, { tail: 0 });
  if (!cues.length) throw new Error(`it has no captions${streams.some((s) => s.codec_name === "dvb_teletext") ? " that can be read here (it has teletext, and only CEA-608 is read)" : ""}`);
  return cues.map((c) => caption(c.text, Math.round(c.startMs), Math.round(c.endMs)));
}

/** El Caption[] de un archivo de subtítulos o de un vídeo que los lleva. */
export async function readCaptions(file, { start, signal } = {}) {
  if (!existsSync(resolve(file))) throw new Error(`${file} not found`);
  try {
    const read = READ[kind(file)];
    return read ? read(readFileSync(resolve(file), "utf8"), start) : await fromVideo(file, signal);
  } catch (e) {
    signal?.throwIfAborted();
    throw new Error(`${file}: ${e.message}`);
  }
}

/**
 * `input`: el archivo de subtítulos, o un Caption[]. Con `video`, los mete en él y deja el resultado en el único de `outputs`; sin él, los escribe en cada uno. Da
 * { files, captions, warnings }.
 */
export async function convertCaptions({ input, outputs, output, video, teletext, language, start, signal } = {}) {
  const files = [outputs ?? output ?? []].flat();
  if (!input || !files.length) throw new Error("convertCaptions() needs an `input` and an `output`");
  const captions = Array.isArray(input) ? input : await readCaptions(input, { start: video || kind(input) === ".scc" ? start : undefined, signal });
  if (video) {
    if (!existsSync(resolve(video))) throw new Error(`${video} not found`);
    if (files.length > 1) throw new Error("only one video can be written at a time");
    const { count, ...made } = await embed({ video, captions, out: files[0], teletext, language, signal });
    return { files, captions: count, ...made };
  }
  const warnings = [];
  const texts = files.map((f) => {
    if (!WRITE[kind(f)]) throw new Error(`${f}: the output must end in ${KINDS}`);
    if (kind(f) !== ".scc") return WRITE[kind(f)](captions);
    const made = toScc(toCues(captions, ON_AIR), { start });
    warnings.push(...complaints(made));
    return made.text;
  });
  files.forEach((f, i) => save(f, texts[i]));
  return { files, captions: captions.length, warnings };
}

/**
 * Los subtítulos de un render: los lee y comprueba que caben en su salida antes de empezar, y da la función que los mete al acabar. `spans` y
 * `fps`: qué fotogramas de la composición se han renderizado. null: no se ha pedido ninguno.
 */
export async function captioner({ captions, teletext, captionsLanguage, part, signal }, { kind: what, codec, out }) {
  if (captions == null) {
    if (teletext != null || captionsLanguage != null) throw new Error(`${teletext != null ? "--teletext" : "--captions-language"} needs --captions`);
    return null;
  }
  if (what !== "video") throw new Error(`--captions needs a video, and this is ${what === "frames" ? "a set of images" : what === "gif" ? "a GIF" : "only sound"}`);
  if (part) throw new Error("--captions goes in the whole video, not in one of its parts");
  checkEmbed({ codec: { h265: "hevc", dnxhr: "dnxhd" }[codec] ?? codec, out, teletext, language: captionsLanguage });
  const list = Array.isArray(captions) ? captions : await readCaptions(captions, { signal });
  const cues = toCues(list, teletext != null ? ON_PAGE : ON_AIR);
  return async ({ spans, fps }) => {
    const seen = cutCues(cues, spans, fps);
    const made = await embed({ video: out, out, cues: seen, teletext, language: captionsLanguage, signal });
    if (!seen.length) made.warnings.push("none of the captions falls in the frames that were rendered");
    return made;
  };
}

const VALUES = { "--video": "video", "--teletext": "teletext", "--language": "language", "--start": "start" };
export function parseCaptionsArgs(argv) {
  const files = [];
  const args = {};
  for (let i = 0; i < argv.length; i++) {
    const [name, inline] = optionOf(argv[i]);
    if (name === "--help" || name === "-h") return { help: true };
    if (name === "--json") continue;
    if (VALUES[name]) {
      const value = inline ?? argv[++i];
      if (value == null) throw new Error(`${name} needs a value`);
      args[VALUES[name]] = value;
    } else if (name.startsWith("--")) throw new Error(`Unknown option: ${name}`);
    else files.push(argv[i]);
  }
  const [input, ...outputs] = files;
  if (!input || !outputs.length) throw new Error("captions needs a file with captions and an output file");
  for (const o of outputs) {
    if (args.video ? WRITE[kind(o)] : !WRITE[kind(o)]) {
      throw new Error(args.video ? `${o}: with --video the output is a video` : `${o}: the output must end in ${KINDS}. To put the captions in a video, say which one with --video`);
    }
    if (resolve(o) === resolve(input)) throw new Error(`${o}: the input and the output are the same file`);
  }
  if (args.video && outputs.length > 1) throw new Error("with --video there is only one output file");
  if (!args.video && (args.teletext ?? args.language) != null) throw new Error(`${args.teletext != null ? "--teletext" : "--language"} needs --video`);
  if (args.language != null && args.teletext == null) throw new Error("--language is only for --teletext");
  if (args.start != null && ![input, ...outputs].some((f) => kind(f) === ".scc")) throw new Error("--start is only for .scc files");
  return { input, outputs, ...args };
}

export const main = (argv) =>
  command(argv, {
    name: "captions", usage: USAGE, doing: "writing the captions", parse: parseCaptionsArgs,
    async run(args, { signal }) {
      const made = await convertCaptions({ ...args, signal });
      const how = made.kind && ` (${made.kind === "teletext" ? `teletext, page ${made.page}` : "CEA-608"})`;
      return { ...made, lines: [`${made.files.join(", ")}: ${made.captions} captions${how ?? ""}`] };
    },
  });
