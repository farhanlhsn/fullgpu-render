// Transcripción: de un sonido o un vídeo a sus palabras con el tiempo de cada una, en la GPU y sin mandar nada a ningún sitio.
// Un detector de voz busca dónde se habla; solo eso pasa por Whisper, en trozos cortados en los silencios (con música o silencio de por
// medio, Whisper se inventa frases). Los tiempos salen de los dos: dónde cambia de palabra lo dice Whisper, y dónde empieza y acaba la voz
// en cada pausa, el detector.
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, watch, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, extname, join, resolve } from "node:path";
import { toSrt, toVtt } from "./captions.mjs";
import { complaints, ON_AIR, toScc } from "./cea608.mjs";
import { toCues } from "./cues.mjs";
import { probeLater } from "./probe.mjs";
import { dtwPreset, getModel, getWhisper, MODEL, VOICES } from "./whisper.mjs";

export const USAGE = `Usage: fullgpu transcribe <audio or video> <out.json> [more outputs] [options]

Writes the words that are said and when, on the GPU and on this computer: nothing is uploaded.

Outputs, by extension (one or more):
  .json                 one entry per word: { text, startMs, endMs, timestampMs, confidence, pageBreakAfter }, the
                        Caption[] of @remotion/captions
  .srt, .vtt            subtitles, in lines of up to 42 letters
  .scc                  captions for television in the United States (CEA-608), in two lines of up to 32 letters
  .txt                  the text alone, one phrase per line

Options:
  --language <code>     the language that is spoken: id, en, es... (default: detected)
  --prompt <text>       names and words that may be misspelled, separated by commas
  --model <file>        another whisper.cpp model (ggml-*.bin) instead of large-v3-turbo
  --json                print one JSON object on stdout ({ "ok": true|false, ... })

The first time it downloads the model (574 MB) and builds whisper.cpp, which needs cmake, glslc and a C++ compiler.
Everything is kept in the cache folder of the user. FULLGPU_WHISPER: a folder with your own build of whisper.cpp.`;

const RATE = 16000;
const LAG = 0.14; // lo que DTW se adelanta al final de cada palabra: la mediana en 101 pausas de una lectura de 8 minutos
const MAX_CHUNK = 28; // Whisper oye de 30 en 30 segundos
const LONG_GAP = 2;
const MARGIN = 0.2;
const NEAR = 0.25; // hasta dónde se lleva un cambio de palabra a una pausa
const SHORTEST = 0.04;
const NO_SPACES = new Set(["zh", "yue", "ja", "th", "lo", "my", "km"]);

/** Lo que escribe whisper-vad-speech-segments: tramos con voz, en centésimas. */
export const parseSpeech = (out) => [...out.matchAll(/start = ([\d.]+), end = ([\d.]+)/g)].map(([, a, b]) => ({ start: Number(a) / 100, end: Number(b) / 100 }));

/** Los trozos que oye Whisper, cada uno con los tramos con voz que lleva dentro. */
export function chunks(speech, duration) {
  const out = [];
  for (const s of speech) {
    const last = out.at(-1);
    if (last && s.start - last.end <= LONG_GAP && s.end - last.start <= MAX_CHUNK) {
      last.end = s.end;
      last.speech.push(s);
    } else out.push({ start: s.start, end: s.end, speech: [s] });
  }
  return out.map((c, i) => ({
    start: Math.max(0, c.start - Math.min(MARGIN, i ? (c.start - out[i - 1].end) / 2 : Infinity)),
    end: Math.min(duration, c.end + Math.min(MARGIN, i < out.length - 1 ? (out[i + 1].start - c.end) / 2 : Infinity)),
    speech: c.speech,
  }));
}

/**
 * Las palabras de un trozo que empieza en `offset`: { text, end, confidence, last }, con el segundo en que acaban según Whisper. `last`: con
 * ella acaba una de las frases en que Whisper parte lo que oye, a veces sin poner punto.
 */
export function wordsOf({ result, transcription }, offset) {
  const joined = NO_SPACES.has(result?.language);
  const words = [];
  for (const { tokens = [] } of transcription) {
    for (const t of tokens) {
      if (!t.text || /^\[_.*\]$/.test(t.text)) continue; // marcas de Whisper
      const spoken = /[\p{L}\p{N}]/u.test(t.text);
      const last = words.at(-1);
      const starts = !last || (joined ? spoken && last.sure.length > 0 : t.text.startsWith(" "));
      const word = starts ? { text: "", sure: [] } : last;
      if (starts) words.push(word);
      word.text += t.text;
      if (!spoken && word.end != null) continue; // la puntuación no suena
      word.end = offset + LAG + (t.t_dtw >= 0 ? t.t_dtw / 100 : (t.offsets?.to ?? 0) / 1000);
      if (spoken) word.sure.push(t.p);
    }
    const last = words.findLast((w) => w.sure.length);
    if (last) last.last = true;
  }
  return words.filter((w) => w.sure.length).map(({ text, end, sure, last = false }) => ({ text, end, confidence: sure.reduce((a, b) => a + b) / sure.length, last }));
}

/** Cuándo empieza y acaba cada palabra de un trozo. `speech`: sus tramos con voz. */
export function timeWords(words, speech) {
  if (!words.length) return [];
  const from = speech[0].start;
  const to = speech.at(-1).end;
  const w = words.map((x) => ({ ...x, end: Math.min(Math.max(x.end, from), to) }));
  const n = w.length;
  if (to - w[n - 1].end < 0.6) w[n - 1].end = to;
  for (let i = 1; i < n; i++) w[i].end = Math.max(w[i].end, w[i - 1].end);
  // Cada pausa se queda con el cambio de palabra que tenga más cerca.
  for (let i = 0; i < n; i++) w[i].start = i ? w[i - 1].end : from;
  const taken = new Set();
  for (let k = 1; k < speech.length; k++) {
    const [a, b] = [speech[k - 1].end, speech[k].start];
    let best = -1;
    let near = NEAR;
    for (let i = 0; i < n - 1; i++) {
      const away = Math.max(a - words[i].end, words[i].end - b, 0);
      if (away <= near && !taken.has(i)) [best, near] = [i, away - 1e-9];
    }
    if (best >= 0) {
      taken.add(best);
      w[best].end = a;
      w[best + 1].start = b;
    } else {
      // Ninguno: la palabra que la abarca, si es larga, se queda en el lado donde más suena.
      const over = b - a >= 0.3 && w.find((x) => x.start < a && x.end > b);
      if (over && a - over.start > over.end - b) over.end = a;
      else if (over) over.start = b;
    }
  }
  spread(w, from, to);
  return w.map(({ text, start, end, confidence, last }) => {
    const [startMs, endMs] = [Math.round(start * 1000), Math.round(end * 1000)];
    return { text, startMs, endMs, timestampMs: Math.round((startMs + endMs) / 2), confidence: Math.round(confidence * 1000) / 1000, ...(last && { pageBreakAfter: true }) };
  });
}

/** Las palabras sin tiempo propio (o que se pisan) se reparten el de sus vecinas, según sus letras. */
export function spread(w, from, to) {
  const ok = (i, j) => w[j].end - w[i].start >= SHORTEST * (j - i + 1);
  for (let i = 0; i < w.length; i++) {
    w[i].start = Math.max(w[i].start, i ? w[i - 1].end : from);
    if (ok(i, i)) continue;
    // Hacia atrás hasta la palabra que tiene sitio que ceder; si no hay, hacia delante.
    let a = i;
    let b = i;
    w[i].end = Math.max(w[i].end, w[i].start);
    while (!ok(a, b) && (a > 0 || b < w.length - 1)) {
      if (a > 0 && w[a].start - w[a - 1].end < SHORTEST) a--;
      else if (b < w.length - 1) w[(b += 1)].end = Math.max(w[b].end, w[b - 1].end);
      else a--;
    }
    const start = w[a].start;
    const end = Math.min(to, Math.max(w[b].end, start + 0.001 * (b - a + 1)));
    const letters = (x) => Math.max(1, x.text.trim().length);
    const total = w.slice(a, b + 1).reduce((s, x) => s + letters(x), 0);
    let at = start;
    for (let k = a; k <= b; k++) {
      w[k].start = at;
      w[k].end = at += ((end - start) * letters(w[k])) / total;
    }
    i = b;
  }
}

/** De todo lo que dice un programa, lo que explica por qué ha fallado. */
function reason(said) {
  const all = said.trim().split("\n");
  for (const why of [/^error\b/i, /error|fail|invalid/i]) {
    const lines = all.filter((l) => why.test(l));
    if (lines.length) return lines.slice(-3).join("\n");
  }
  return all.at(-1);
}

/** Ejecuta un programa: { out, err }. `raw`: la salida como Buffer. */
export function run(cmd, args, { signal, cwd, raw = false } = {}) {
  return new Promise((ok, bad) => {
    signal?.throwIfAborted();
    const p = spawn(cmd, args, { cwd, stdio: ["ignore", "pipe", "pipe"] });
    const stop = () => p.kill();
    signal?.addEventListener("abort", stop, { once: true });
    const [out, err] = [[], []];
    p.stdout.on("data", (d) => out.push(d));
    p.stderr.on("data", (d) => err.push(d));
    p.on("error", (e) => bad(new Error(e.code === "ENOENT" ? `${cmd} not found` : `${cmd}: ${e.message}`)));
    p.on("close", (code, killed) => {
      signal?.removeEventListener("abort", stop);
      if (signal?.aborted) return bad(signal.reason);
      const said = Buffer.concat(err).toString();
      if (code === 0) return ok({ out: raw ? Buffer.concat(out) : Buffer.concat(out).toString(), err: said });
      bad(new Error(`${cmd.split(/[\\/]/).at(-1)} failed: ${reason(said) || `it ended with ${killed ?? `code ${code}`}`}`));
    });
  });
}

/** Un WAV de un canal y 16 bits. */
export function wav(pcm, rate = RATE) {
  const h = Buffer.alloc(44);
  h.write("RIFF", 0);
  h.writeUInt32LE(36 + pcm.length, 4);
  h.write("WAVEfmt ", 8);
  h.writeUInt32LE(16, 16);
  h.writeUInt16LE(1, 20);
  h.writeUInt16LE(1, 22);
  h.writeUInt32LE(rate, 24);
  h.writeUInt32LE(rate * 2, 28);
  h.writeUInt16LE(2, 32);
  h.writeUInt16LE(16, 34);
  h.write("data", 36);
  h.writeUInt32LE(pcm.length, 40);
  return Buffer.concat([h, pcm]);
}

/** El sonido de un archivo, como lo oye hear(): a 16 kHz, mono y de 16 bits. */
export async function pcmOf(file, { signal } = {}) {
  // first_pts=0: si el sonido de un vídeo empieza más tarde que la imagen, ese hueco cuenta.
  return (await run("ffmpeg", ["-v", "error", "-i", resolve(file), "-map", "0:a:0", "-af", `aresample=${RATE}:async=1:first_pts=0`, "-ac", "1", "-f", "s16le", "-"], { signal, raw: true })).out;
}

/**
 * Lo que se dice en el sonido `pcm` (ver pcmOf): { parts, language }. Cada trozo: { start, end, speech, captions }. `split`: de los tramos
 * con voz a los trozos que oye Whisper. `warnings`: donde se apunta lo que haya que avisar.
 */
export async function hear(pcm, { split = chunks, language, prompt, model, warnings, signal, onProgress, onLog }) {
  const ready = { signal, onLog, onProgress };
  const programs = await getWhisper(ready);
  const voices = await getModel(VOICES, ready);
  const file = model ? resolve(model) : await getModel(MODEL, ready);
  const dir = mkdtempSync(join(tmpdir(), "fullgpu-transcribe-"));
  let watcher;
  try {
    onProgress?.({ stage: "listen", progress: 0 });
    writeFileSync(join(dir, "all.wav"), wav(pcm));
    const heard = await run(programs.voices, ["-vm", voices, "-vp", "0", "-np", "-f", "all.wav"], { signal, cwd: dir });
    const parts = split(parseSpeech(heard.out), pcm.length / 2 / RATE);
    if (!parts.length) return { parts, language: language ?? null };
    for (const [i, c] of parts.entries()) writeFileSync(join(dir, `${i}.wav`), wav(pcm.subarray(Math.round(c.start * RATE) * 2, Math.round(c.end * RATE) * 2)));
    const preset = dtwPreset(file);
    if (!preset) warnings.push(`${model}: the times of the words are less exact with a model that is not named like the ones of whisper.cpp (ggml-small.bin, ggml-large-v3.bin...)`);
    const base = ["-m", file, ...(preset ? ["-nfa", "-dtw", preset] : [])];
    let spoken = language ?? "auto";
    if (spoken === "auto" && parts.length > 1) {
      // Trozo a trozo, uno corto en indonesio puede pasar por malayo: se decide una vez, con el más largo.
      const longest = parts.reduce((a, c, i) => (c.end - c.start > parts[a].end - parts[a].start ? i : a), 0);
      const { err } = await run(programs.cli, [...base, "-l", "auto", "-dl", "-f", `${longest}.wav`], { signal, cwd: dir });
      spoken = /auto-detected language: (\w+)/.exec(err)?.[1] ?? "auto";
    }
    const finished = new Set();
    const report = (name) => {
      if (/^\d+\.json$/.test(name ?? "")) finished.add(name);
      onProgress?.({ stage: "transcribe", progress: finished.size / parts.length });
    };
    report();
    if (onProgress) watcher = watch(dir, (_, name) => report(name)).on("error", () => {});
    const files = parts.flatMap((_, i) => ["-f", `${i}.wav`, "-of", String(i)]);
    const { err } = await run(programs.cli, [...base, "-l", spoken, "-ojf", "-sns", ...(prompt ? ["--prompt", prompt] : []), ...files], { signal, cwd: dir });
    if (/no GPU found/i.test(err)) warnings.push("no GPU found for whisper.cpp (Vulkan): it ran on the CPU, which is much slower");
    let found = null;
    for (const [i, c] of parts.entries()) {
      const json = join(dir, `${i}.json`);
      if (!existsSync(json)) throw new Error(`whisper-cli did not transcribe the part from ${c.start.toFixed(1)} to ${c.end.toFixed(1)} s: ${reason(err)}`);
      const said = JSON.parse(readFileSync(json, "utf8"));
      found ??= said.result?.language ?? null;
      c.captions = timeWords(wordsOf(said, c.start), c.speech);
    }
    return { parts, language: found };
  } finally {
    watcher?.close();
    rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
  }
}

/**
 * Las palabras de un sonido o un vídeo: { captions, language, durationSeconds, seconds, warnings }. `captions` es el Caption[] de
 * @remotion/captions. onProgress recibe { stage: "download" | "build" | "listen" | "transcribe", progress }.
 */
export async function transcribe({ input, language, prompt, model, signal, onProgress, onLog = (line) => console.error(line) } = {}) {
  signal?.throwIfAborted();
  const began = performance.now();
  if (!input) throw new Error("transcribe() needs an input: the path of an audio or video file");
  checkLanguage(language);
  for (const f of [input, model]) if (f != null && !existsSync(f)) throw new Error(`${f} not found`);
  const { streams } = await probeLater(resolve(input)).catch((e) => Promise.reject(new Error(`could not read ${input}: ${e.why ?? e.message}`)));
  if (!streams.some((s) => s.codec_type === "audio")) throw new Error(`${input} has no sound`);
  const warnings = [];
  const pcm = await pcmOf(input, { signal });
  const heard = await hear(pcm, { language, prompt, model, warnings, signal, onProgress, onLog });
  if (!heard.parts.length) warnings.push(`no speech found in ${input}`);
  const captions = heard.parts.flatMap((c) => c.captions);
  if (captions.length) captions[0].text = captions[0].text.trimStart();
  const thousandths = (n) => Math.round(n * 1000) / 1000;
  return { captions, language: heard.language, durationSeconds: thousandths(pcm.length / 2 / RATE), seconds: thousandths((performance.now() - began) / 1000), warnings };
}

export function checkLanguage(language) {
  if (language != null && !/^[a-z]{2,3}$/.test(language)) throw new Error(`language must be a code like id, en or es, not ${language}`);
}

const scc = (captions) => toScc(toCues(captions, ON_AIR));
/** Lo que hay que saber de los archivos que se van a escribir: en un .scc no cabe todo. */
export const sccWarnings = (captions, files) => (files.some((f) => /\.scc$/i.test(f)) ? complaints(scc(captions)) : []);
export const WRITE = {
  ".json": (c) => `[${c.map((x) => `\n  ${JSON.stringify(x)}`).join(",")}${c.length ? "\n" : ""}]\n`,
  ".srt": toSrt,
  ".vtt": toVtt,
  ".scc": (c) => scc(c).text,
  ".txt": (c) => c.map((x, i) => (i && !c[i - 1].pageBreakAfter ? x.text : x.text.trimStart()) + (x.pageBreakAfter || i === c.length - 1 ? "\n" : "")).join(""),
};
const VALUES = { "--language": "language", "--prompt": "prompt", "--model": "model" };

export function parseTranscribeArgs(argv) {
  const files = [];
  const args = {};
  for (let i = 0; i < argv.length; i++) {
    const [, name, inline] = /^(--[^=]+)=(.*)$/s.exec(argv[i]) ?? [null, argv[i]];
    if (name === "--help" || name === "-h") return { help: true };
    if (name === "--json") args.json = true;
    else if (VALUES[name]) {
      const value = inline ?? argv[++i];
      if (value == null) throw new Error(`${name} needs a value`);
      args[VALUES[name]] = value;
    } else if (name.startsWith("--")) throw new Error(`Unknown option: ${name}`);
    else files.push(argv[i]);
  }
  const [input, ...outputs] = files;
  if (!input || !outputs.length) throw new Error("transcribe needs an audio or video file and an output file");
  for (const o of outputs) {
    if (!WRITE[extname(o).toLowerCase()]) throw new Error(`${o}: the output must end in .json, .srt, .vtt, .scc or .txt`);
    if (resolve(o) === resolve(input)) throw new Error(`${o}: the input and the output are the same file`);
  }
  return { input, outputs, ...args };
}

/** Lo que se va haciendo, en una línea de stderr que se reescribe. */
function progressText({ stage, file, progress }) {
  const percent = `${Math.round(progress * 100)}%`;
  return { download: `downloading ${file}: ${percent}`, build: "building whisper.cpp...", listen: "looking for speech...", transcribe: `transcribing: ${percent}` }[stage];
}

/** Orden de la CLI: `argv` es lo que va detrás de `transcribe`. Devuelve el código de salida. */
export async function main(argv) {
  const json = argv.includes("--json");
  const failed = (e, text) => (json ? console.log(JSON.stringify({ ok: false, command: "transcribe", error: e.message })) : console.error(text));
  let args;
  try {
    args = parseTranscribeArgs(argv);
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
    const { outputs, input, language, prompt, model } = args;
    const { captions, ...rest } = await transcribe({
      input, language, prompt, model, signal: cancel.signal,
      onLog: (line) => console.error(`${clear}${line}`),
      ...(live && { onProgress: (p) => process.stderr.write(`${clear}${progressText(p)}`) }),
    });
    rest.warnings.push(...sccWarnings(captions, outputs));
    for (const o of outputs) {
      mkdirSync(dirname(resolve(o)), { recursive: true });
      const part = `${resolve(o)}.${process.pid}.part`;
      writeFileSync(part, WRITE[extname(o).toLowerCase()](captions));
      renameSync(part, resolve(o));
    }
    if (json) {
      const { language: spoken, durationSeconds, seconds, warnings } = rest;
      console.log(JSON.stringify({ ok: true, command: "transcribe", files: outputs, language: spoken, words: captions.length, durationSeconds, seconds, warnings }));
    } else {
      process.stderr.write(clear);
      for (const w of rest.warnings) console.error(`warning: ${w}`);
      console.log(`${outputs.join(", ")}: ${captions.length} words${rest.language ? ` (${rest.language})` : ""}, ${rest.durationSeconds.toFixed(1)} s of sound in ${rest.seconds.toFixed(1)} s`);
    }
    return 0;
  } catch (e) {
    failed(e, `${clear}Error: ${e.message}`);
    return cancel.signal.aborted ? 130 : 1;
  }
}
