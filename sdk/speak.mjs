// De un guion a una voz que lo lee, en la GPU y sin mandar nada a ningún sitio, con el tiempo de cada palabra. Cada frase que lee la voz la
// oye después Whisper: así se sabe si la ha dicho bien (si no, la lee otra vez) y cuándo suena cada palabra, que se escribe como en el guion.
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, extname, join, resolve } from "node:path";
import { endsSentence } from "./captions.mjs";
import { getVoice, startVoice } from "./llama.mjs";
import { probeLater } from "./probe.mjs";
import { badFps, FPS, writeScenes } from "./scenes.mjs";
import { checkLanguage, hear, pcmOf, run, spread, sccWarnings, wav, WRITE } from "./transcribe.mjs";

// ---------- El guion ----------

const LONGEST = 300; // letras que se leen de un tirón: más, y la voz se cansa o se inventa cosas
const ENOUGH = 200; // hasta aquí, las frases seguidas se leen juntas, que suena más natural
const SAID = /[\p{L}\p{N}\u{E000}-\u{F8FF}]/u;
const TWO_WAYS = /\{([^{}|]+)\|([^{}|]+)\}/g;
const JOINED = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Thai}\p{Script=Lao}\p{Script=Khmer}\p{Script=Myanmar}]/u;

const cut = (text, granularity) => Array.from(new Intl.Segmenter(undefined, { granularity }).segment(text), (s) => s.segment);

/** Una frase que no cabe, en trozos que sí: detrás de una coma o, si no hay, entre palabras. */
function shorten(sentence) {
  const out = [];
  let rest = sentence;
  while (rest.length > LONGEST) {
    const head = rest.slice(0, LONGEST + 1);
    const comma = Math.max(...Array.from(head.matchAll(/[,;:](?=\s)|[、，；：]/g), (m) => m.index + 1), 0);
    const at = comma > LONGEST / 4 ? comma : head.lastIndexOf(" ") > 0 ? head.lastIndexOf(" ") : LONGEST;
    out.push(rest.slice(0, at).trim());
    rest = rest.slice(at).trim();
  }
  return [...out, rest];
}

/** Lo que se ve y lo que se dice de un texto: {escrito|dicho}. */
export const written = (text) => text.replace(TWO_WAYS, "$1");
export const spoken = (text) => text.replace(TWO_WAYS, "$2");

/** Un texto con cada {escrito|dicho} en una sola letra, de uso privado, para partirlo sin romperlos, y la función que los devuelve. */
function sealed(text) {
  const all = [];
  const short = text.replace(TWO_WAYS, (x) => String.fromCharCode(0xe000 + all.push(x) - 1));
  return [short, (part) => part.replace(/[\u{E000}-\u{F8FF}]/gu, (c) => all[c.charCodeAt(0) - 0xe000] ?? c)];
}

/** Los párrafos de un guion: { style, lines }. `lines`: lo que se lee de cada vez; `style`: cómo, si empieza por (algo). */
export function readScript(script) {
  return script.split(/\r?\n[^\S\n]*(?:\r?\n[^\S\n]*)+/).flatMap((p) => {
    const [, style = null, own] = /^(?:\(([^()]+)\))?(.*)$/s.exec(p.replace(/\s+/g, " ").trim());
    const [text, open] = sealed(own);
    const lines = [];
    const sentences = [];
    for (const s of cut(text.trim(), "sentence")) sentences.push(sentences.length && !endsSentence(sentences.at(-1).trim()) ? sentences.pop() + s : s);
    for (const s of sentences.flatMap((s) => shorten(s.trim()))) {
      if (!SAID.test(s)) {
        if (lines.length && s) lines[lines.length - 1] += ` ${s}`;
      } else if (lines.length && lines.at(-1).length + s.length < ENOUGH) lines[lines.length - 1] += `${JOINED.test(s[0]) ? "" : " "}${s}`;
      else lines.push(s);
    }
    return lines.length ? [{ style, lines: lines.map(open) }] : [];
  });
}

/** Las palabras de un texto como van en un Caption[]: con su espacio delante y los signos pegados. */
export function wordsIn(text) {
  const words = [];
  for (const token of text.match(/\s*\S+/g) ?? []) {
    for (const piece of JOINED.test(token) ? cut(token, "word") : [token]) {
      if (words.length && !SAID.test(piece)) words[words.length - 1] += piece;
      else words.push(words.length && !SAID.test(words.at(-1)) ? words.pop() + piece : piece);
    }
  }
  return words;
}

// ---------- El guion y lo que se oye ----------

const lettersOf = (word) => word.normalize("NFKD").toLowerCase().match(/[\p{L}\p{N}]/gu) ?? [];
const NUMBER = /\p{N}/u;
const SYMBOL = /[%‰$€£¥₹°+=&@#]/; // se leen con palabras: 20% es "20 persen"
const WORD = 4; // letras seguidas de más o de menos que ya son una palabra
const CLEAR = 0.15; // lo que puede apartarse lo que se oye de lo escrito: Whisper también se equivoca, sobre todo con los nombres

/** Las letras de unas palabras, cada una con la suya. */
const spell = (words) => words.flatMap((w, word) => lettersOf(w).map((letter, i, all) => ({ letter, word, from: i / all.length, to: (i + 1) / all.length })));

/**
 * Las parejas [i, j] de letras iguales de dos textos, con los menos cambios posibles entre uno y otro. Las letras de más junto a una cifra
 * casi no cuentan: así "1.250.000" se queda con "satu juta dua ratus lima puluh ribu" entero, y no con letras sueltas de más allá.
 */
function pairs(a, b) {
  const wide = b.length + 1;
  const cost = new Uint32Array((a.length + 1) * wide);
  const digit = (l) => l !== undefined && NUMBER.test(l.letter);
  const [inA, inB] = [a, b].map((x) => x.map(digit));
  const drop = (own, i, other, j) => (!own[i - 1] && (other[j - 1] || other[j]) ? 1 : 10); // lo que cuesta quitar la letra i de uno, en la j del otro
  const swap = (i, j) => (a[i - 1].letter === b[j - 1].letter ? 0 : 10);
  for (let i = 0; i <= a.length; i++) {
    for (let j = 0; j <= b.length; j++) {
      cost[i * wide + j] = !i && !j ? 0 : Math.min(
        i ? cost[(i - 1) * wide + j] + drop(inA, i, inB, j) : Infinity,
        j ? cost[i * wide + j - 1] + drop(inB, j, inA, i) : Infinity,
        i && j ? cost[(i - 1) * wide + j - 1] + swap(i, j) : Infinity,
      );
    }
  }
  const out = [];
  for (let [i, j] = [a.length, b.length]; i && j; ) {
    const here = cost[i * wide + j];
    if (here === cost[(i - 1) * wide + j - 1] + swap(i, j)) {
      if (!swap(i, j)) out.push([i - 1, j - 1]);
      i--, j--;
    } else if (here === cost[(i - 1) * wide + j] + drop(inA, i, inB, j)) i--;
    else j--;
  }
  return out.reverse();
}

/** Los sitios en que lo que se oye (palabras de un Caption[]) no es lo escrito: { mine, theirs, wrong, fault }, con las letras de cada uno. */
function differences(words, heard) {
  const all = [words, heard.map((w) => w.text)];
  const [a, b] = all.map(spell);
  const symbol = (l, k) => l && SYMBOL.test(all[k][l.word]);
  /** Las palabras en que están las letras de `from` a `to`, con una a cada lado; sin letras, las dos entre las que faltan. */
  const around = (list, from, to) => {
    const [first, last] = from < to ? [list[from].word, list[to - 1].word] : [(list[from - 1] ?? list[from]).word, (list[to] ?? list[to - 1]).word];
    return from < to || first === last ? [Math.max(0, first - 1), last + 1] : [first, last];
  };
  const out = [];
  if (!a.length || !b.length) return { list: out, letters: Math.max(a.length, b.length), empty: true };
  let [i, j] = [0, 0];
  for (const [p, q] of [...pairs(a, b), [a.length, b.length]]) {
    const [mine, theirs] = [a.slice(i, p), b.slice(j, q)];
    const [n, m] = [mine, theirs].map((x) => x.some((l) => NUMBER.test(l.letter)));
    // Un número puede estar en letras o en cifras, y un símbolo se lee con palabras.
    const same = (n && !m && theirs.length) || (m && !n && mine.length) || [a[i - 1], a[p]].some((l) => symbol(l, 0)) || [b[j - 1], b[q]].some((l) => symbol(l, 1));
    if ((mine.length || theirs.length) && (!same || (n && m))) {
      const fault = n || m || Math.abs(mine.length - theirs.length) >= WORD;
      out.push({ wrong: Math.max(mine.length, theirs.length), fault, mine: around(a, i, p), theirs: around(b, j, q) });
    }
    [i, j] = [p + 1, q + 1];
  }
  return { list: out, letters: Math.max(a.length, b.length), empty: false };
}

/**
 * Cuánto se aparta lo que se oye de lo que había que decir: de 0, lo mismo, a 1. Lo que cambia el sentido (una palabra de más o de menos,
 * otra cifra) pasa de CLEAR por larga que sea la línea.
 */
export function strayed(text, heard) {
  const { list, letters, empty } = differences(wordsIn(text), heard);
  if (empty) return letters ? 1 : 0;
  // Una letra de diferencia es la misma palabra escrita de otro modo.
  const wrong = Math.max(0, list.reduce((n, d) => n + d.wrong, 0) - 1);
  return Math.min(1, wrong / letters + list.filter((d) => d.fault).length * CLEAR * 1.01);
}

/** Dónde se aparta más una línea del guion de lo que se oye: { text, heard, ms }, lo escrito y lo oído en ese sitio, y cuándo suena. */
export function whereWrong(line, heard) {
  const [text, open] = sealed(line);
  const words = wordsIn(text).map(open);
  const { list } = differences(words.map(spoken), heard);
  const weight = (d) => d.fault * 1000 + d.wrong;
  // El peor, con los que tiene al lado: una frase dicha de otra manera se aparta en muchos sitios seguidos.
  let from = list.reduce((k, d, i) => (weight(d) > weight(list[k]) ? i : k), 0);
  let to = from;
  while (list[from - 1]?.mine[1] > list[from].mine[0]) from--;
  while (list[to].mine[1] > list[to + 1]?.mine[0]) to++;
  const [mine, theirs] = [[words, "mine"], [heard, "theirs"]].map(([all, key]) => all.slice(list[from][key][0], list[to][key][1] + 1));
  return { text: mine.map(written).join("").trim(), heard: theirs.map((w) => w.text).join("").trim(), ms: theirs[0].startMs };
}

/** Las palabras de una línea del guion, tal como están escritas, con el tiempo de las que se oyen. */
export function fitWords(line, heard) {
  const [text, open] = sealed(line);
  const words = wordsIn(text).map(open);
  const [a, b] = [spell(words.map(spoken)), spell(heard.map((w) => w.text))];
  if (!a.length || !b.length) return [];
  const [first, last] = [heard[0].startMs, heard.at(-1).endMs];
  const at = ({ word, from, to }) => [from, to].map((f) => heard[word].startMs + (heard[word].endMs - heard[word].startMs) * f);
  const when = [];
  for (const [i, j] of pairs(a, b)) when[i] = at(b[j]);
  // Las letras que no se han oído se reparten el hueco entre las que sí.
  for (let i = 0; i < a.length; i++) {
    if (when[i]) continue;
    let n = i;
    while (n < a.length && !when[n]) n++;
    const [from, to] = [i ? when[i - 1][1] : first, n < a.length ? when[n][0] : last];
    for (let k = i; k < n; k++) when[k] = [k, k + 1].map((x) => from + ((to - from) * (x - i)) / (n - i));
  }
  const out = words.map((w) => ({ text: written(w), start: Infinity, end: 0, sure: 0 }));
  a.forEach(({ word }, i) => {
    out[word].start = Math.min(out[word].start, when[i][0] / 1000);
    out[word].end = Math.max(out[word].end, when[i][1] / 1000);
  });
  spread(out, first / 1000, last / 1000);
  return out.map(({ text, start, end }) => ({ text, startMs: Math.round(start * 1000), endMs: Math.round(end * 1000) }));
}

// ---------- La voz ----------

const NARRATOR = "A calm, clear narrator with a natural pace";
const TRIES = 3;
const TELLING = 60; // con menos letras, una línea no enseña bien cómo es la voz
const SAMPLE = 15; // segundos de otro sonido que bastan para imitar su voz
const BETWEEN = 0.3; // silencio entre dos líneas del mismo párrafo, en segundos
const PAUSE = 0.8; // y entre dos párrafos
const [BEFORE, AFTER] = [0.05, 0.15]; // lo que se deja alrededor de la voz, que empieza y acaba más suave de lo que nota el detector
const SOFT = 0.03;
const APART = 1; // silencio entre las tomas que oye Whisper de una vez
// Va dentro de cada archivo: dice que la voz no es de nadie, y que `like` la puede imitar.
const MARK = "Synthetic voice made by fullgpu speak";
const FORMATS = [".wav", ".mp3", ".m4a", ".flac", ".ogg", ".opus"];
const thousandths = (n) => Math.round(n * 1000) / 1000;

/** El sonido de un WAV de un canal y 16 bits: { pcm, rate }. */
function readWav(file) {
  let [at, rate] = [12, 0];
  while (at + 8 <= file.length) {
    const [id, size] = [file.toString("latin1", at, at + 4), file.readUInt32LE(at + 4)];
    if (id === "fmt ") {
      if (file.readUInt16LE(at + 10) !== 1 || file.readUInt16LE(at + 22) !== 16) break;
      rate = file.readUInt32LE(at + 12);
    } else if (id === "data" && rate) return { pcm: file.subarray(at + 8, Math.min(file.length, at + 8 + size)), rate };
    at += 8 + size + (size % 2);
  }
  throw new Error("the voice did not give a 16 bit WAV of one channel");
}

/** Lo que se oye en unas tomas ({ pcm, rate }): { heard, language }. De cada una, { captions, from, to } en segundos de la toma, o null. */
async function listen(takes, dir, options) {
  const { rate } = takes[0];
  const silence = Buffer.alloc(Math.round(APART * rate) * 2);
  const spans = [];
  let at = 0;
  for (const { pcm } of takes) {
    const start = at + APART;
    spans.push({ start, end: (at = start + pcm.length / 2 / rate) });
  }
  const file = join(dir, "takes.wav");
  writeFileSync(file, wav(Buffer.concat([...takes.flatMap((t) => [silence, t.pcm]), silence]), rate));
  const split = (speech) =>
    spans.flatMap(({ start, end }, take) => {
      const own = speech.filter((s) => s.end > start && s.start < end).map((s) => ({ start: Math.max(s.start, start), end: Math.min(s.end, end) }));
      return own.length ? [{ take, start: Math.max(start, own[0].start - 0.2), end: Math.min(end, own.at(-1).end + 0.2), speech: own }] : [];
    });
  const { parts, language } = await hear(await pcmOf(file, options), { ...options, split });
  const heard = takes.map(() => null);
  for (const { take, captions, speech } of parts) {
    if (!captions.some((c) => SAID.test(c.text))) continue;
    const { start, end } = spans[take];
    heard[take] = {
      captions: captions.map((c) => ({ ...c, startMs: c.startMs - start * 1000, endMs: c.endMs - start * 1000 })),
      from: Math.max(0, speech[0].start - BEFORE - start),
      to: Math.min(end, speech.at(-1).end + AFTER) - start,
    };
  }
  return { heard, language };
}

/** Lo que se dice en una toma, sin el silencio de alrededor y con los bordes suavizados para que no chasqueen. */
function voiceOf({ pcm, rate, from, to }) {
  const own = Buffer.from(pcm.subarray(Math.round(from * rate) * 2, Math.round(to * rate) * 2));
  const n = own.length / 2;
  const soft = Math.min(Math.round(SOFT * rate), n >> 1);
  for (let i = 0; i < soft; i++) for (const k of [i, n - 1 - i]) own.writeInt16LE(Math.round((own.readInt16LE(k * 2) * i) / soft), k * 2);
  return own;
}

/** La voz de un archivo que hizo speak(), en un WAV. */
async function voiceIn(file, dir, signal) {
  const { streams, format } = await probeLater(resolve(file)).catch((e) => Promise.reject(new Error(`could not read ${file}: ${e.why ?? e.message}`)));
  // En Ogg, las etiquetas son del sonido y no del archivo.
  if (![format, ...streams].some((x) => Object.values(x?.tags ?? {}).includes(MARK))) throw new Error(`${file} was not made by fullgpu speak: only its own voices can be used again, not a recording of a person`);
  await run("ffmpeg", ["-v", "error", "-i", resolve(file), "-map", "0:a:0", "-ac", "1", "-ar", "48000", "-c:a", "pcm_s16le", "-t", String(SAMPLE), join(dir, "like.wav")], { signal });
  return readFileSync(join(dir, "like.wav"));
}

/** Los párrafos ({ text, startMs, endMs }) como escenas de una composición a `fps`, igual que las de detectScenes(): cambian a mitad de cada pausa. */
export function scenesFor(paragraphs, durationSeconds, fps) {
  const starts = paragraphs.map((p, i) => (i ? Math.round(((paragraphs[i - 1].endMs + p.startMs) / 2000) * fps) : 0));
  const end = Math.ceil(durationSeconds * fps - 1e-4);
  return paragraphs.map(({ text }, i) => {
    const [from, to] = [starts[i], starts[i + 1] ?? end];
    return { startFrame: from, durationInFrames: to - from, startSeconds: thousandths(from / fps), endSeconds: thousandths(to / fps), text };
  });
}

/** Lo que vale para speak() y para la CLI. */
function checkOptions({ out, voice, like, seed, language, pause, fps }) {
  if (!FORMATS.includes(extname(out).toLowerCase())) throw new Error(`${out}: the sound must end in ${FORMATS.join(", ")}`);
  if (voice != null && like != null) throw new Error("voice and like cannot be used together: like already says how the voice is");
  if (voice != null && !/^[^()]*[^()\s][^()]*$/.test(voice)) throw new Error(`voice cannot have parentheses or be empty: ${voice}`);
  if (seed != null && !(Number.isInteger(seed) && seed >= 0 && seed < 1e9)) throw new Error(`seed must be a whole number from 0 to 999999999, not ${seed}`);
  if (pause != null && !(Number.isFinite(pause) && pause >= 0)) throw new Error(`pause must be a number of seconds from 0, not ${pause}`);
  if (fps != null && badFps(fps)) throw new Error(`${FPS}, not ${fps}`);
  checkLanguage(language);
}

const clock = (ms) => `${Math.floor(ms / 60000)}:${String(Math.floor(ms / 1000) % 60).padStart(2, "0")}`;
const short = (text) => (text.length > 60 ? `${text.slice(0, 60)}...` : text);

/**
 * Lee `script` en voz alta y lo guarda en `out`: { file, captions, scenes, fps, durationSeconds, language, seconds, warnings }. `captions` es
 * el Caption[] de @remotion/captions con las palabras del guion, y `scenes` tiene una por párrafo. `voice`: cómo es la voz; con otra `seed`,
 * otra persona. `like`: un sonido hecho por speak(), para que lea la misma voz. onProgress recibe { stage: "download" | "build" | "load" |
 * "speak" | "check", progress }.
 */
export async function speak({ script, out, voice, like, seed = 1, language, pause = PAUSE, fps = 30, signal, onProgress, onLog = (line) => console.error(line) } = {}) {
  signal?.throwIfAborted();
  const began = performance.now();
  if (typeof script !== "string") throw new Error("speak() needs a script: the text to read");
  if (!out) throw new Error("speak() needs an out: the sound file to write");
  checkOptions({ out, voice, like, seed, language, pause, fps });
  if (like != null && !existsSync(like)) throw new Error(`${like} not found`);
  const paragraphs = readScript(script);
  if (!paragraphs.length) throw new Error("the script has no text to read");
  const lines = paragraphs.flatMap(({ style, lines }, paragraph) => lines.map((text) => ({ text, style, paragraph, best: null, tries: 0 })));

  const warnings = [];
  const setup = ({ stage, ...p }) => (stage === "download" || stage === "build") && onProgress?.({ stage, ...p });
  const dir = mkdtempSync(join(tmpdir(), "fullgpu-speak-"));
  try {
    let sample = like == null ? null : await voiceIn(like, dir, signal);
    const programs = await getVoice({ signal, onLog, onProgress: setup });
    /** Lee unas líneas: una toma de cada una. Al acabar se apaga, porque la voz y Whisper no caben a la vez en una GPU de 8 GB. */
    const read = async (some) => {
      onProgress?.({ stage: "load", progress: 0 });
      const server = await startVoice({ ...programs, signal, warnings });
      const takes = new Map();
      try {
        for (const l of some) {
          onProgress?.({ stage: "speak", progress: takes.size / some.length });
          // Con una muestra, la voz es la suya, y entre paréntesis solo va cómo se lee esta línea.
          const how = [...(sample ? [] : [voice ?? NARRATOR]), ...(l.style ? [l.style] : [])].join(". ");
          const said = await server.say({ text: `${how && `(${how})`}${spoken(l.text)}`, seed: seed + 1000 * l.tries++, sample });
          takes.set(l, readWav(said));
          sample ??= said;
        }
      } finally {
        await server.close();
      }
      return takes;
    };
    // Una línea pone la voz y las demás la imitan, para que sea la misma en todo el guion. Mejor una sin estilo, que se contagiaría.
    const plain = lines.some((l) => !l.style) ? lines.filter((l) => !l.style) : lines;
    const first = plain.find((l) => l.text.length >= TELLING) ?? plain.reduce((a, l) => (l.text.length > a.text.length ? l : a));
    let tongue = language;
    for (let left = [first, ...lines.filter((l) => l !== first)]; left.length; left = left.filter((l) => !(l.best?.strayed <= CLEAR) && l.tries < TRIES)) {
      const takes = [...(await read(left))];
      onProgress?.({ stage: "check", progress: 0 });
      const { heard, language: found } = await listen(takes.map(([, take]) => take), dir, { signal, onLog, warnings, onProgress: setup, language: tongue });
      // Lo que dice Whisper la primera vez, con todo el guion: en una frase suelta, el indonesio puede pasar por malayo.
      tongue ??= found ?? undefined;
      for (const [i, [l, take]] of takes.entries()) {
        if (!heard[i]) continue;
        const far = strayed(spoken(l.text), heard[i].captions);
        // Se queda la toma que más se parece a lo escrito.
        if (!l.best || far < l.best.strayed) l.best = { ...take, ...heard[i], strayed: far };
      }
    }
    const mute = lines.find((l) => !l.best);
    if (mute) throw new Error(`the voice could not read "${short(written(mute.text))}"`);

    const { rate } = lines[0].best;
    const captions = [];
    const spans = paragraphs.map(({ lines }) => ({ text: written(lines.join(" ")), startMs: null, endMs: 0 }));
    const sound = [];
    let at = 0; // en muestras
    for (const [i, { text, paragraph, best }] of lines.entries()) {
      const silence = i ? Math.round((paragraph === lines[i - 1].paragraph ? BETWEEN : pause) * rate) : 0;
      const own = voiceOf(best);
      sound.push(Buffer.alloc(silence * 2), own);
      at += silence;
      const start = (at / rate) * 1000;
      if (best.strayed > CLEAR) {
        const { text: mine, heard, ms } = whereWrong(text, best.captions);
        warnings.push(`listen to "${short(mine)}" at ${clock(start + ms - best.from * 1000)}: it sounds like "${short(heard)}"`);
      }
      for (const [k, c] of fitWords(text, best.captions).entries()) {
        const [startMs, endMs] = [c.startMs, c.endMs].map((ms) => Math.max(0, Math.round(ms + start - best.from * 1000)));
        captions.push({ text: captions.length && !k && !JOINED.test(c.text[0]) ? ` ${c.text}` : c.text, startMs, endMs, timestampMs: Math.round((startMs + endMs) / 2), confidence: null });
      }
      if (captions.length) captions.at(-1).pageBreakAfter = true;
      at += own.length / 2;
      spans[paragraph].startMs ??= Math.round(start);
      spans[paragraph].endMs = Math.round((at / rate) * 1000);
    }
    if (lines.some((l) => l.best.strayed > CLEAR)) warnings.push("to have something read another way, write it in the script as {written|said}: {Rp 1.250.000|satu juta dua ratus lima puluh ribu rupiah}");
    const durationSeconds = thousandths(at / rate);
    const file = resolve(out);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(join(dir, "all.wav"), wav(Buffer.concat(sound), rate));
    const part = join(dirname(file), `.${process.pid}.part.${basename(file)}`);
    try {
      await run("ffmpeg", ["-v", "error", "-y", "-i", join(dir, "all.wav"), "-metadata", `comment=${MARK}`, part], { signal });
      renameSync(part, file);
    } finally {
      rmSync(part, { force: true });
    }
    return { file: out, captions, scenes: scenesFor(spans, durationSeconds, fps), fps, durationSeconds, language: tongue ?? null, seconds: thousandths((performance.now() - began) / 1000), warnings: [...new Set(warnings)] };
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
  }
}

// ---------- La CLI ----------

export const USAGE = `Usage: fullgpu speak <script.txt> <out.wav> [captions] [options]

Reads a script aloud with a synthetic voice, on the GPU and on this computer: nothing is uploaded. It listens to every
sentence it makes, reads again the ones that came out wrong, and knows when each word is said.

The script is plain text, in Indonesian, English, Spanish and 27 other languages:
  a blank line          starts another paragraph, after a longer pause
  (whispering) Hey...   at the start of a paragraph, how to read it: the words in parentheses are not said
  {NASA|nassa}          written one way in the captions and said another: for names, prices and long numbers

Outputs, by extension:
  .wav .mp3 .m4a .flac .ogg .opus     the sound (48 kHz, mono)
  .json .srt .vtt .scc .txt           the words and when they are said, as in \`fullgpu transcribe\`, but spelled as in the
                                      script (none, one or more)

Options:
  --voice <text>        who reads, in English: "A warm old woman, slow and close" (default: a calm narrator)
  --seed <n>            another voice that fits the same description (default: 1)
  --like <file>         read with the voice of a file that this command made, instead of --voice
  --scenes <out.json>   one scene per paragraph, in frames, as in \`fullgpu scenes\`; --fps <n> of the composition
                        (default: 30)
  --pause <seconds>     silence between paragraphs (default: ${PAUSE})
  --language <code>     the language of the script: id, en, es... (default: detected). It only helps to check what is said
  --json                print one JSON object on stdout ({ "ok": true|false, ... })

The first time it downloads the voice (VoxCPM2, 3.6 GB) and llama.cpp, and it needs what \`fullgpu transcribe\` needs. It
takes about 6 GB of GPU memory. FULLGPU_LLAMA: a folder with your own build of llama.cpp.`;

const VALUES = { "--voice": "voice", "--like": "like", "--language": "language", "--scenes": "scenes", "--seed": "seed", "--pause": "pause", "--fps": "fps" };
const NUMBERS = new Set(["seed", "pause", "fps"]);

export function parseSpeakArgs(argv) {
  const files = [];
  const args = {};
  for (let i = 0; i < argv.length; i++) {
    const [, name, inline] = /^(--[^=]+)=(.*)$/s.exec(argv[i]) ?? [null, argv[i]];
    if (name === "--help" || name === "-h") return { help: true };
    if (name === "--json") args.json = true;
    else if (VALUES[name]) {
      const value = inline ?? argv[++i];
      if (value == null) throw new Error(`${name} needs a value`);
      const key = VALUES[name];
      args[key] = value;
      if (NUMBERS.has(key) && Number.isNaN((args[key] = value.trim() ? Number(value) : NaN))) throw new Error(`${key} must be a number, not ${value}`);
    } else if (name.startsWith("--")) throw new Error(`Unknown option: ${name}`);
    else files.push(argv[i]);
  }
  const [input, out, ...outputs] = files;
  if (!input || !out) throw new Error("speak needs a script and a sound file to write");
  checkOptions({ ...args, out });
  for (const o of outputs) if (!WRITE[extname(o).toLowerCase()]) throw new Error(`${o}: the captions must end in .json, .srt, .vtt, .scc or .txt`);
  if (args.scenes != null && extname(args.scenes).toLowerCase() !== ".json") throw new Error(`${args.scenes}: the scenes must end in .json`);
  const all = [input, out, ...outputs, ...(args.scenes != null ? [args.scenes] : [])].map((f) => resolve(f));
  const twice = all.find((f, i) => all.indexOf(f) !== i);
  if (twice) throw new Error(`${basename(twice)} is used twice`);
  return { input, out, outputs, ...args };
}

/** Lo que se va haciendo, en una línea de stderr que se reescribe. */
function progressText({ stage, file, progress }) {
  const percent = `${Math.round(progress * 100)}%`;
  return { download: `downloading ${file}: ${percent}`, build: "building whisper.cpp...", load: "loading the voice...", speak: `reading: ${percent}`, check: `listening to it: ${percent}` }[stage];
}

/** Orden de la CLI: `argv` es lo que va detrás de `speak`. Devuelve el código de salida. */
export async function main(argv) {
  const json = argv.includes("--json");
  const failed = (e, text) => (json ? console.log(JSON.stringify({ ok: false, command: "speak", error: e.message })) : console.error(text));
  let args;
  try {
    args = parseSpeakArgs(argv);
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
    const { input, out, outputs, scenes: list, json: _, ...options } = args;
    if (!existsSync(input)) throw new Error(`${input} not found`);
    const { captions, scenes, fps, durationSeconds, language, seconds, warnings } = await speak({
      ...options, script: readFileSync(input, "utf8"), out, signal: cancel.signal,
      onLog: (line) => console.error(`${clear}${line}`),
      ...(live && { onProgress: (p) => process.stderr.write(`${clear}${progressText(p)}`) }),
    });
    warnings.push(...sccWarnings(captions, outputs));
    const texts = outputs.map((o) => [o, WRITE[extname(o).toLowerCase()](captions)]);
    if (list != null) texts.push([list, writeScenes({ fps, durationSeconds, scenes })]);
    for (const [o, text] of texts) {
      mkdirSync(dirname(resolve(o)), { recursive: true });
      const part = `${resolve(o)}.${process.pid}.part`;
      writeFileSync(part, text);
      renameSync(part, resolve(o));
    }
    const files = [out, ...texts.map(([o]) => o)];
    if (json) console.log(JSON.stringify({ ok: true, command: "speak", files, language, words: captions.length, durationSeconds, seconds, warnings }));
    else {
      process.stderr.write(clear);
      for (const w of warnings) console.error(`warning: ${w}`);
      console.log(`${files.join(", ")}: ${captions.length} words${language ? ` (${language})` : ""}, ${durationSeconds.toFixed(1)} s of voice in ${seconds.toFixed(1)} s`);
    }
    return 0;
  } catch (e) {
    failed(e, `${clear}Error: ${e.message}`);
    return cancel.signal.aborted ? 130 : 1;
  }
}
