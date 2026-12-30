// Lo que `fullgpu mcp` deja hacer a un asistente de IA. Cada herramienta es una orden de la CLI en su propio proceso: carga el código del
// proyecto de nuevo cada vez, se puede parar, y si se cae no se lleva el servidor. Las imágenes van dentro de la respuesta, para que el
// asistente vea lo que hace.
import { execFile, spawn } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, readFileSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, extname, isAbsolute, join, parse, relative, resolve, sep } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { temporaryFolder } from "./temp.mjs";

export const INSTRUCTIONS = `fullgpu-render makes videos from code on the NVIDIA GPU of this computer. A video is a file that you write in the project: an SDK composition (.mjs) or Remotion components (.tsx).

1. \`guide\` says how to write one: read "SDK compositions" or "Remotion projects" before the first, and the topic of anything else that you use.
2. \`check\` says what will not render or will be skipped. Fix its errors and read its warnings.
3. \`still\` shows you frames. Look at them (entrances, the middle of a movement, the end), correct the code and look again. A still takes about a second.
4. \`render\` writes the video when the stills look right. \`look\` shows you frames of any video or image, such as the footage that you are given.

Never write by hand what a tool measures: \`transcribe\` for the times of words, \`scenes\` for cuts, \`match\` for colors, \`track\` for positions. The guide names the commands of a terminal; each tool here is the command of the same name.
Paths start in the folder of the project, and nothing is written outside it. A tool that takes long answers with a \`job\`: call \`job\` to wait for it.`;

/** Lado mayor de las imágenes que ve el asistente: más grandes las encoge, y cuestan más. Con muchas a la vez basta con menos. */
const sideOf = (count) => (count > 4 ? 800 : 1280);
/** Apartados de la guía que solo sirven con una terminal. */
const TERMINAL = /^(Install|CLI|Progress .*|JSON output .*|Workflow for agents|Without a terminal.*)$/;
const CLI = fileURLToPath(new URL("./cli.mjs", import.meta.url));
/** Órdenes que cuentan su progreso con --progress. */
const QUIET = new Set(["check", "compositions", "doctor"]);
/** Lo que se espera a que una orden cancelada borre lo que tenía a medias. */
const PATIENCE = 10_000;

/** Lo que se dice mientras tanto, de lo que cuenta --progress. */
function doingOf({ stage, file, renderedFrames, totalFrames }) {
  if (totalFrames) return `${renderedFrames} of ${totalFrames} frames`;
  return [stage, file].filter(Boolean).join(" ") || undefined;
}

/** Ejecuta la CLI en `dir`: `run(argv, { signal, onProgress })` da lo que dice con --json, o falla con su error. */
export const runner = (dir) => (argv, { signal, onProgress }) =>
  new Promise((ok, no) => {
    signal.throwIfAborted();
    const child = spawn(process.execPath, [CLI, ...argv, "--json", ...(QUIET.has(argv[0]) ? [] : ["--progress"])], { cwd: dir, stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
    let out = "";
    let hard;
    const said = [];
    const stop = () => {
      child.kill("SIGINT");
      hard = setTimeout(() => child.kill("SIGKILL"), PATIENCE);
    };
    signal.addEventListener("abort", stop, { once: true });
    child.stdout.setEncoding("utf8").on("data", (d) => (out += d));
    createInterface({ input: child.stderr }).on("line", (line) => {
      if (line.startsWith('{"progress"')) {
        const { progress: p } = JSON.parse(line);
        return onProgress({ progress: p.progress, doing: doingOf(p), etaSeconds: p.etaSeconds ?? undefined });
      }
      if (!line.trim()) return;
      said.push(line);
      if (said.length > 8) said.shift();
      onProgress({ doing: line }); // "Downloading ggml-... (574 MB, only once)"
    });
    child.on("error", no);
    child.on("close", () => {
      clearTimeout(hard);
      signal.removeEventListener("abort", stop);
      if (signal.aborted) return no(signal.reason);
      // El código del proyecto también puede escribir en stdout: lo nuestro es la última línea.
      const last = out.trimEnd().split("\n").at(-1);
      let answer;
      try {
        answer = JSON.parse(last);
      } catch {
        return no(new Error(said.join("\n") || `fullgpu ${argv[0]} stopped without saying why`));
      }
      const { command, ...result } = answer;
      if (!result.ok && result.error) return no(new Error(result.error));
      if (!["check", "doctor"].includes(argv[0])) delete result.ok; // en estas dos es el resultado
      ok(result);
    });
  });

/** Dónde se puede leer y escribir: rutas desde `dir`. `made(archivo)`: lo ha hecho este servidor, así que se puede rehacer. */
export function placeIn(dir) {
  const ours = new Set();
  const root = realpathSync(resolve(dir));
  /** La ruta sin enlaces, aunque todavía no exista. */
  const real = (path) => (existsSync(path) ? realpathSync(path) : join(real(dirname(path)), basename(path)));
  return {
    read(path) {
      const file = resolve(root, path);
      if (!existsSync(file)) throw new Error(`${path} not found in ${root}`);
      return file;
    },
    write(path, { overwrite = false } = {}) {
      if (root === parse(root).root) throw new Error(`the server was started in ${root}, so it does not know where the project is: add --dir <folder of the project> to its command`);
      const file = resolve(root, path);
      const inside = relative(root, real(file));
      if (!inside || inside.split(sep)[0] === ".." || isAbsolute(inside)) throw new Error(`${path} is outside the project (${root}): nothing is written there`);
      if (inside.split(sep).some((p) => p.startsWith("."))) throw new Error(`${path} is in a hidden folder or is a hidden file: nothing is written there`);
      if (existsSync(file) && !overwrite && !ours.has(file)) throw new Error(`${path} already exists: choose another name, or pass "overwrite": true to replace it`);
      return file;
    },
    made: (path) => void ours.add(resolve(root, path)),
  };
}

/** Los apartados ## y ### de un texto en Markdown, cada uno con lo que lleva dentro. */
export function topicsOf(markdown) {
  const lines = markdown.split("\n");
  let code = false;
  const heads = lines.flatMap((l, at) => {
    if (l.startsWith("```")) code = !code;
    const [, marks, title] = (!code && /^(##|###) (.+)$/.exec(l)) || [];
    return title ? [{ at, level: marks.length, title: title.trim() }] : [];
  });
  return heads.map(({ at, level, title }, i) => ({ title, level, text: lines.slice(at, heads.slice(i + 1).find((h) => h.level <= level)?.at).join("\n").trimEnd() }));
}

const string = (description, more) => ({ type: "string", description, ...more });
const number = (description, more) => ({ type: "number", description, ...more });
const integer = (description, more) => ({ type: "integer", description, ...more });
const flag = (description) => ({ type: "boolean", description });
const list = (items, description, more) => ({ type: "array", items, description, ...more });
const object = (properties, required = []) => ({ type: "object", properties, required, additionalProperties: false });

const ENTRY = {
  entry: string("The file with the video: an SDK composition (.mjs) or the entry of a Remotion project (.tsx)"),
  composition: string("The id of the composition, if the file has several"),
  props: { type: "object", description: "Input props, for the compositions of a Remotion project" },
  publicDir: string("The folder where the media paths of the composition start (default: ./public for Remotion, else the project)"),
};
const OVERWRITE = { overwrite: flag("Replace a file that already exists. Not needed for the files that this server made") };
const REGION = { region: list({ type: "number" }, "Look closer at a part of the picture: [x, y, width, height] in its pixels", { minItems: 4, maxItems: 4 }) };
const OUT_DATA = (what, option) => string(`${what}, to import in the code and pass as \`${option}\`, or a new video (.mp4, .mov, .mkv, .webm)`);

/** De una opción a su nombre en la CLI. */
const flagOf = (name) => (name === "proResProfile" ? "--prores-profile" : `--${name.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`)}`);

/** Una lista que no cabe en una conversación: una secuencia de miles de imágenes, o las escenas de una película. */
function shortened({ files, scenes, ...data }) {
  if (files?.length > 50) return { ...data, files: [files[0], files.at(-1)], fileCount: files.length, note: "files has only the first and the last one" };
  if (scenes?.length > 200) return { ...data, scenes: scenes.slice(0, 200), note: `these are the first 200 of ${scenes.length}: save them all with \`out\` and read the file` };
  return { ...data, ...(files && { files }), ...(scenes && { scenes }) };
}

/** Una región que no cabe en la imagen se dice: ffmpeg la movería sin avisar. */
function checkRegion(region, { width, height }) {
  const [x, y, w, h] = region ?? [0, 0, 1, 1];
  if (!(x >= 0 && y >= 0 && w >= 1 && h >= 1 && x + w <= width && y + h <= height)) throw new Error(`region [${region.join(", ")}] is not inside the picture, which is ${width}x${height}: give [x, y, width, height]`);
}

/** Una imagen de un archivo para el asistente: entera o la parte `region`, sin pasar de `side`. Lo transparente sale sobre negro, como en un vídeo. */
const seen = (file, { region, side = sideOf(1), signal }) =>
  new Promise((ok, no) => {
    // Un trozo pequeño se amplía, hasta cuatro veces: para eso se pide.
    const fit = `scale=w='min(${side},iw*${region ? 4 : 1})':h='min(${side},ih*${region ? 4 : 1})':force_original_aspect_ratio=decrease:force_divisible_by=2:flags=lanczos`;
    const [x, y, w, h] = (region ?? []).map((v, i) => Math.max(Math.round(v), i > 1 ? 1 : 0));
    const chain = ["format=gbrap", "premultiply=inplace=1", ...(region ? [`crop=${w}:${h}:${x}:${y}`] : []), fit, "format=yuvj444p"].join(",");
    execFile("ffmpeg", ["-v", "error", "-nostdin", "-i", file, "-frames:v", "1", "-vf", chain, "-c:v", "mjpeg", "-q:v", "3", "-f", "image2pipe", "-"], { encoding: "buffer", maxBuffer: 1 << 26, signal }, (e, out, err) =>
      e ? no(signal?.aborted ? signal.reason : new Error(String(err) || e.message)) : ok({ data: out.toString("base64"), mimeType: "image/jpeg" }));
  });

/** Lo que es un archivo, para saber qué hacer con él. */
function described({ streams, format }) {
  const own = streams.find((s) => s.codec_type === "video" && !s.disposition?.attached_pic);
  const sound = streams.find((s) => s.codec_type === "audio");
  const fps = (own?.avg_frame_rate ?? own?.r_frame_rate ?? "0/1").split("/").map(Number);
  return {
    ...(own && { video: own.codec_name, fps: Math.round((1000 * fps[0]) / (fps[1] || 1)) / 1000 || undefined }),
    ...(/smpte2084|arib-std-b67/.test(own?.color_transfer) && { hdr: own.color_transfer === "smpte2084" ? "PQ" : "HLG" }),
    ...(sound && { audio: `${sound.codec_name}, ${sound.sample_rate} Hz, ${sound.channels} channel${sound.channels > 1 ? "s" : ""}` }),
    ...(Number(format?.duration) > 0 && { durationSeconds: Math.round(1000 * format.duration) / 1000 }),
  };
}

/** Los fotogramas de un vídeo o una imagen cualquiera, tal como los vería una composición: girados, y el HDR pasado a SDR. */
async function look(file, { at, region }, signal) {
  const [{ still }, { composition }, { open, shown }, { probeLater }] = await Promise.all([import("./api.mjs"), import("./compose.mjs"), import("./match.mjs"), import("./probe.mjs")]);
  const info = await probeLater(file).catch(() => null);
  if (info && !info.streams.some((s) => s.codec_type === "video")) return { data: { file, ...described(info), note: "it has no picture. For what is said in it, use transcribe" } };
  const source = open(file);
  checkRegion(region, source);
  const times = !source.isVideo ? [0] : (at?.map((t) => open(file, t).times[0]) ?? source.times);
  const folder = temporaryFolder("fullgpu-mcp-", tmpdir());
  try {
    const small = Math.min(1, 3840 / Math.max(source.width, source.height));
    const [width, height] = [source.width, source.height].map((v) => Math.max(2, 2 * Math.round((v * small) / 2)));
    const comp = composition({ id: "look", width, height, fps: 30, durationInFrames: times.length }, ({ frame }) => shown(source, times[frame], { width, height, fit: "fill" }));
    const { files, warnings } = await still({ composition: comp, out: join(folder.path, "look.png"), frame: times.map((_, i) => i), mediaRoot: "/", overwrite: true, signal });
    const part = region?.map((v) => v * small);
    const images = await Promise.all(files.map((f) => seen(f, { region: part, side: sideOf(files.length), signal })));
    return { data: { file, width: source.width, height: source.height, ...(source.isVideo && info && described(info)), ...(source.isVideo && { at: times.map((t) => Math.round(t * 1000) / 1000) }), warnings }, images };
  } finally {
    folder.remove();
  }
}

/** Las herramientas de un proyecto en `dir`. `run`: ver runner(). */
export function toolsFor({ dir, run, reference = new URL("../docs/llms-full.txt", import.meta.url) }) {
  const place = placeIn(dir);
  const topics = topicsOf(readFileSync(reference, "utf8")).filter((t) => !TERMINAL.test(t.title));
  const names = topics.filter((t) => t.level === 2).map((t) => t.title);

  /**
   * Una herramienta que es una orden: `files(args, read, write)` da sus argumentos sin nombre, `reads` y `writes` son las opciones que son
   * rutas, y las demás propiedades pasan como --opción=valor. Un `false` solo dice algo en las de `off`: --no-opción.
   */
  const command = (name, { title, description, properties, required, files, reads = [], writes = [], off = [], keeps = false, gpu = true, net = false, result = shortened }) => ({
    name, title, description, gpu,
    inputSchema: object({ ...properties, ...((properties.out || writes.length) && OVERWRITE) }, required),
    annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: net },
    async call(args, tools) {
      const made = [];
      const write = (path) => {
        const file = place.write(path, args);
        made.push(file);
        return file;
      };
      const used = new Set();
      const own = new Proxy(args, { get: (o, k) => (used.add(k), o[k]) });
      const argv = [name, ...files(own, place.read, write).filter((v) => v != null)];
      const rest = Object.keys(properties).filter((k) => !used.has(k) && args[k] !== undefined);
      const value = (k, v) => (reads.includes(k) ? place.read(v) : writes.includes(k) ? write(v) : typeof v === "object" && !Array.isArray(v) ? JSON.stringify(v) : v);
      for (const k of rest) if (typeof args[k] !== "boolean") for (const v of k === "boxes" ? args[k] : [args[k]]) argv.push(`${k === "boxes" ? "--box" : flagOf(k)}=${value(k, v)}`);
      for (const k of rest) if (args[k] === true) argv.push(flagOf(k));
      for (const k of rest) if (args[k] === false && off.includes(k)) argv.push(flagOf(k).replace("--", "--no-"));
      if (keeps && !made.some(existsSync)) argv.push("--no-overwrite"); // por si aparece mientras tanto; si ya estaba, write() ha dado permiso
      for (const f of made) mkdirSync(dirname(f), { recursive: true });
      const data = result(await run(argv, tools));
      made.forEach(place.made);
      return { data, images: await Promise.all(made.filter((f) => /\.(png|jpe?g)$/i.test(f) && existsSync(f)).map((f) => seen(f, { signal: tools.signal }))) };
    },
  });
  const reading = (tool) => ({ ...tool, annotations: { readOnlyHint: true, openWorldHint: false } });

  /** entry y composition, con cuidado de que un id no parezca una opción. */
  const entryOf = ({ entry, composition }, read) => {
    if (composition != null && !/^[\w\p{L}][\w\p{L}-]*$/u.test(composition)) throw new Error(`composition: ${composition} is not an id (call \`compositions\` to see them)`);
    return [read(entry), composition];
  };

  const still = {
    name: "still", title: "Look at frames of a composition", gpu: true,
    description: "Renders frames of a composition and shows them to you, exactly as they will be in the video. Use it after every change, and choose frames where something happens. `region` enlarges a part, to check small text and edges. With `out` it also saves them at full size.",
    inputSchema: object({
      ...ENTRY, frames: list({ type: "integer" }, "Frame numbers, such as [0, 45, 90]. Negative ones count from the end (default: [0])", { minItems: 1, maxItems: 12 }), ...REGION,
      out: string("Also save them here (.png, .jpg or .webp). Several frames become name-<frame>.png"), ...OVERWRITE,
    }, ["entry"]),
    annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: false },
    async call(args, tools) {
      const { frames = [0], region, out, props, publicDir } = args;
      const target = out && place.write(out, { overwrite: true });
      const folder = temporaryFolder("fullgpu-mcp-", tmpdir());
      try {
        const shot = join(folder.path, `${target ? parse(target).name : "still"}${target ? extname(target) : ".png"}`);
        const argv = ["still", ...entryOf(args, place.read).filter((v) => v != null), shot, `--frame=${frames.join(",")}`];
        if (props) argv.push(`--props=${JSON.stringify(props)}`);
        if (publicDir != null) argv.push(`--public-dir=${place.read(publicDir)}`);
        const { files, ...data } = await run(argv, tools);
        checkRegion(region, data);
        const images = await Promise.all(files.map((f) => seen(f, { region, side: sideOf(files.length), signal: tools.signal })));
        if (target) {
          const saved = files.map((f) => [f, place.write(join(dirname(target), basename(f)), args)]);
          mkdirSync(dirname(target), { recursive: true });
          for (const [from, to] of saved) copyFileSync(from, to), place.made(to);
          data.files = saved.map(([, to]) => to);
        }
        return { data, images };
      } finally {
        folder.remove();
      }
    },
  };

  return [
    {
      name: "guide", title: "How to write a video",
      description: `The reference of fullgpu-render: how to write compositions, and every feature with its options. Without \`topic\` it lists them with their parts. Topics: ${names.join(", ")}.`,
      inputSchema: object({ topic: string("A topic of the list, such as \"SDK compositions\" or \"CSS\"") }),
      annotations: { readOnlyHint: true, openWorldHint: false },
      async call({ topic }) {
        const index = topics.map((t) => `${t.level === 3 ? "  " : ""}- ${t.title}`).join("\n");
        if (topic == null) return { text: `Ask for one of these with \`topic\`. It comes with the ones inside it:\n${index}` };
        const wanted = topic.trim().toLowerCase();
        const found = topics.find((t) => t.title.toLowerCase() === wanted) ?? topics.find((t) => t.title.toLowerCase().includes(wanted));
        if (!found) throw new Error(`there is no topic called "${topic}". Topics:\n${index}`);
        return { text: found.text };
      },
    },
    reading(command("compositions", {
      title: "List the compositions of a file", gpu: false, properties: { entry: ENTRY.entry, publicDir: ENTRY.publicDir }, required: ["entry"],
      description: "The videos that a file defines: the id, size, fps and number of frames of each one.",
      files: ({ entry }, read) => [read(entry)], reads: ["publicDir"],
    })),
    reading(command("check", {
      title: "Check a composition", gpu: false, properties: ENTRY, required: ["entry"],
      description: "Goes through every frame of a composition without rendering it, and says what would fail (`errors`: media or fonts that are missing) and what would be skipped or look different (`warnings`: unsupported CSS, damaged videos). Call it before `render`, and after changing the code.",
      files: (args, read) => entryOf(args, read), reads: ["publicDir"],
    })),
    still,
    command("render", {
      title: "Render a composition to a file", keeps: true, required: ["entry", "out"],
      description: "Renders a composition to a video, a GIF, an audio file or a folder of images. The extension of `out` chooses the format: .mp4, .mov (ProRes), .mxf, .webm, .mkv, .ts, .gif, .mp3, .wav. Look at some stills first. You cannot hear the result: ask the user to listen. Only `entry` and `out` are needed; the topic \"Output formats\" of `guide` explains the rest.",
      properties: {
        ...ENTRY, out: string("Where to write it, such as out/promo.mp4"),
        frames: string("Only some frames: \"0-59\", \"100-\" or \"0-29,60-89\""), scale: number("Render larger or smaller: 2 makes 4K out of 1080p, with sharp text", { minimum: 0.1, maximum: 8 }),
        codec: string("When the extension is not enough", { enum: ["h264", "h265", "av1", "vp8", "vp9", "prores", "dnxhr", "gif", "mp3", "wav", "aac"] }),
        crf: number("Quality: about 18 is excellent and 28 small (default: a bitrate of 8 Mbit/s)", { minimum: 0, maximum: 63 }), videoBitrate: string("Instead of crf, such as \"12M\""),
        hdr: string("An HDR video: pq (HDR10) or hlg", { enum: ["pq", "hlg"] }), hdrPeak: integer("Nits of the screen that an HDR10 video was made on (default: 1000)"),
        pixelFormat: string("Such as yuv420p10le, or yuva420p for a transparent .webm"), proResProfile: string("Such as hq, or 4444 for transparency"), dnxhrProfile: string("lb, sq, hq, hqx or 444"),
        loudness: number("How loud the whole mix is, in LUFS: -14 for YouTube and most social networks, -16 for podcasts, -23 for European television", { minimum: -70, maximum: 0 }),
        audioCodec: string("aac, mp3, opus, pcm-16 or pcm-24"), audioBitrate: string("Such as \"192K\""), everyNthFrame: integer("Render one of every n frames, for a lighter GIF", { minimum: 1 }),
        numberOfGifLoops: integer("0 plays it once (default: forever)", { minimum: 0 }),
        captions: string("A file with captions for television (.json of `transcribe`, .srt, .vtt or .scc), that the viewer can turn on. To always see them, draw them in the composition instead"),
        teletext: integer("Send the captions as teletext on this page, in a .ts", { minimum: 100, maximum: 899 }), captionsLanguage: string("Language of the teletext, with three letters"),
        width: integer("Another width for the composition", { minimum: 2 }), height: integer("Another height", { minimum: 2 }), fps: number("Another frame rate", { minimum: 1 }), duration: integer("Another length, in frames", { minimum: 1 }),
        muted: flag("Without sound"), sequence: flag("One image per frame, in the folder `out`"),
      },
      files: (args, read, write) => [...entryOf(args, read), write(args.out)], reads: ["publicDir", "captions"],
    }),
    {
      name: "look", title: "Look at a video or an image", gpu: true,
      description: "Shows you frames of any video or image file, with its size, length, codecs and sound. Use it to know the footage that you are given before you cut it, and to check a video that you have rendered. More than four pictures at once come smaller.",
      inputSchema: object({ file: string("The video or image"), at: list({ type: "number", minimum: 0 }, "The seconds to look at, such as [2, 8.5] (default: four, spread over it)", { minItems: 1, maxItems: 12 }), ...REGION }, ["file"]),
      annotations: { readOnlyHint: true, openWorldHint: false },
      call: ({ file, ...how }, { signal }) => look(place.read(file), how, signal),
    },
    command("transcribe", {
      title: "Transcribe speech", net: true, required: ["file", "out"],
      description: "Writes the words that are said in an audio or video file and when, to draw captions or to know what a video is about. Read the text afterwards: names are often misspelled, and `warnings` says which words may be misheard. The first time it downloads a model of 574 MB and builds whisper.cpp, so tell the user before.",
      properties: {
        file: string("The audio or video"), out: list({ type: "string" }, "One or more files: .json (one entry per word, for the composition), .srt, .vtt, .scc or .txt", { minItems: 1 }),
        language: string("The language that is spoken: id, en, es... (default: detected)"), prompt: string("Names and words that may be misspelled, separated by commas"),
      },
      files: ({ file, out }, read, write) => [read(file), ...out.map(write)],
    }),
    command("speak", {
      title: "Read a script aloud", net: true, required: ["script", "out"],
      description: "Makes a narration from a text file with a synthetic voice, and says when each word is said and how long each paragraph lasts, for a video that follows it. Make it before the composition. Read `warnings`: they name what still sounds wrong. You cannot hear it: ask the user to listen. The first time it downloads 3.6 GB, so ask the user before. See \"A voice from a script\" in `guide`.",
      properties: {
        script: string("The text file: one paragraph per scene"), out: string("The sound: .wav, .mp3, .m4a, .flac or .ogg"), captions: list({ type: "string" }, "Also the words with their times: .json, .srt, .vtt, .scc or .txt"),
        scenes: string("Also a .json with the frames of each paragraph"), voice: string("Who reads, in English: \"A warm young woman, lively and clear\""), seed: integer("Another voice for the same description"),
        like: string("Read with the voice of a file that this tool made, instead of `voice`"), pause: number("Seconds of silence between paragraphs", { minimum: 0 }), language: string("The language of the script: id, en, es... (default: detected)"),
        fps: number("Frames per second of the composition, for `scenes` (default: 30)", { minimum: 1 }),
      },
      files: ({ script, out, captions = [] }, read, write) => [read(script), write(out), ...captions.map(write)], reads: ["like"], writes: ["scenes"],
    }),
    command("captions", {
      title: "Convert captions, or put them in a video", gpu: false, required: ["from", "out"],
      description: "Turns a file of captions into other formats (.json, .srt, .vtt, .scc, .txt), takes the CEA-608 captions out of a video or, with `video`, puts captions in one without encoding it again, for television: the viewer turns them on.",
      properties: {
        from: string("The captions: .json of `transcribe`, .srt, .vtt, .scc, or a video that has CEA-608"), out: list({ type: "string" }, "The files to write, or the new video", { minItems: 1 }), video: string("The video to put them in"),
        teletext: integer("As teletext on this page, in a .ts", { minimum: 100, maximum: 899 }), language: string("Language of the teletext, with three letters"), start: string("Timecode of the first frame in an .scc, such as 01:00:00;00"),
      },
      files: ({ from, out }, read, write) => [read(from), ...out.map(write)], reads: ["video"],
    }),
    command("scenes", {
      title: "Find the scenes of a video", required: ["file"], off: ["dissolves"],
      description: "Finds where a video changes to another scene, by a cut, a dissolve or a fade, and gives the first frame and the length of each one, to use pieces of it. It does not say what is in them: look at the middle of each one with `look`.",
      properties: { file: string("The video"), out: string("Save the list here (.json). Without it, it is in the answer"), fps: number("Frames per second of the composition that will use it (default: those of the video)", { minimum: 1 }), dissolves: flag("false: only cuts and fades, for footage without dissolves") },
      files: ({ file, out }, read, write) => [read(file), out && write(out)],
    }),
    command("match", {
      title: "Match the color of two clips", required: ["file", "reference"],
      description: "Finds the color correction that makes a clip look like it was shot with the camera and the light of another one: the `grade` for `video()` or `<Video>`. If `by` is \"overall\", they had too little in common and it is only a guess: choose seconds that show the same place or person.",
      properties: {
        file: string("The clip to correct"), reference: string("The clip or image that looks right"), out: string("Save the grade here (.json). Without it, it is in the answer"), at: string("Seconds of the clip to look at: \"12\" or \"12-18\""),
        referenceAt: string("The same, in the reference"), preview: string("Also a picture with the clip, the clip matched and the reference side by side (.png or .jpg), which you will see"),
      },
      files: ({ file, reference, out }, read, write) => [read(file), read(reference), out && write(out)], writes: ["preview"],
    }),
    command("scopes", {
      title: "Measure light and color", required: ["file"],
      description: "Measures if a video or an image is too dark, burnt or tinted: black, white and middle levels, clipped and crushed parts, balance and saturation, from 0 to 100. Use it before and after a `grade` instead of trusting your eyes.",
      properties: { file: string("The video or image"), out: string("Also a picture with waveform, parade, vectorscope and histogram (.png or .jpg), which you will see"), at: string("The seconds to measure: \"12\" or \"2,8,15\" (default: the middle)") },
      files: ({ file, out }, read, write) => [read(file), out && write(out)],
    }),
    command("stabilize", {
      title: "Steady a shaky video", required: ["file", "out"],
      description: "Makes a handheld video steady. It enlarges the picture a little to hide its moving edges, so look at stills to see that nothing important is lost.",
      properties: { file: string("The video"), out: OUT_DATA("What to do to each frame (.json)", "stabilize"), maxZoom: number("The most it may enlarge the picture (default: 1.2)", { minimum: 1.01, maximum: 3 }) },
      files: ({ file, out }, read, write) => [read(file), write(out)],
    }),
    command("reframe", {
      title: "Crop a video following the person", net: true, required: ["file", "out"],
      description: "Turns a wide video into a tall or square one (or the other way round) and keeps the main person of each scene in the picture. It does not know who is speaking: look at a still of each scene. The first time it downloads two models of 4 MB.",
      properties: { file: string("The video"), out: OUT_DATA("What part of each frame is seen (.json)", "reframe"), aspect: string("The shape, such as 9:16 (default), 4:5 or 1:1"), size: string("The size of the new video, such as 1080x1920, instead of `aspect`") },
      files: ({ file, out }, read, write) => [read(file), write(out)],
    }),
    command("track", {
      title: "Follow faces or things", net: true, required: ["file", "out"],
      description: "Follows every face, or what is inside a box that you mark in one frame, to put something on it with `tracked()` or `<Tracked>`, or to cover it in a new video. It can miss a face: tell the user to watch the whole video before publishing it if somebody must not be recognized. The first time it looks for faces it downloads a model of 0.2 MB.",
      properties: {
        file: string("The video"), out: OUT_DATA("Where each thing is in every frame (.json)", "by"), boxes: list({ type: "string" }, "What to follow: \"name=x,y,width,height@seconds\" in pixels of the video, such as \"car=420,180,90,60@12.5\". Find them with `look`"),
        cover: string("What covers them in a new video: blur (default), a CSS color, or outline, which only marks them, to check it"), faces: flag("Follow every face"),
      },
      files: ({ file, out }, read, write) => [read(file), write(out)],
    }),
    command("timeline", {
      title: "Make a project for a video editor", keeps: true, required: ["entry", "out"], off: ["copy"],
      description: "Turns a composition into a project that Adobe Premiere Pro or DaVinci Resolve can open, with the videos, images and sounds as clips that can still be edited, and the rest rendered as layers with transparency.",
      properties: { ...ENTRY, out: string("The folder of the project"), copy: flag("false: use the original media where they are, instead of copying them") },
      files: (args, read, write) => [...entryOf(args, read), write(args.out)], reads: ["publicDir"],
    }),
    reading(command("doctor", {
      title: "Check this computer", gpu: false, properties: {},
      result: (data) => ({ ...data, checks: data.checks.map(({ fix, optional, ...c }) => (c.ok ? c : { ...c, fix, optional })) }),
      description: "Says if this computer has what it needs to render (GPU, driver, ffmpeg, engine), and how to fix what is missing. Call it when something fails for a reason that is not in the code, or to know which tools still have to download their models.",
      files: () => [],
    })),
  ];
}
