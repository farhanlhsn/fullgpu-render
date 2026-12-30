// Transcripción: los tiempos de cada palabra a partir de lo que dan whisper.cpp y el detector de voz, y la orden entera con un
// whisper de mentira (no hace falta GPU ni red).
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { doubtful, chunks, parseSpeech, parseTranscribeArgs, timeWords, wordless, wordsOf } from "./transcribe.mjs";

const CLI = fileURLToPath(new URL("./cli.mjs", import.meta.url));
const token = (text, dtw, p = 0.9) => ({ text, id: 1, p, t_dtw: dtw, offsets: { from: 0, to: dtw * 10 } });
const spoken = (...tokens) => ({ result: { language: "id" }, transcription: [{ text: "", tokens: [{ text: "[_BEG_]", id: 50365, p: 1, t_dtw: -1 }, ...tokens] }] });

test("parseSpeech: los tramos con voz, de centésimas a segundos", () => {
  const out = "Detected 2 speech segments:\nSpeech segment 0: start = 35.00, end = 224.00\nSpeech segment 1: start = 330.50, end = 438.00\n";
  assert.deepEqual(parseSpeech(out), [{ start: 0.35, end: 2.24 }, { start: 3.305, end: 4.38 }]);
  assert.deepEqual(parseSpeech("Detected 0 speech segments:\n"), []);
});

test("chunks: junta tramos hasta 28 s, corta en los silencios largos y deja un margen sin pisar al vecino", () => {
  const s = (start, end) => ({ start, end });
  assert.deepEqual(chunks([s(1, 5), s(5.5, 9), s(50, 55)], 60), [
    { start: 0.8, end: 9.2, speech: [s(1, 5), s(5.5, 9)] },
    { start: 49.8, end: 55.2, speech: [s(50, 55)] },
  ]);
  const near = chunks([s(0, 20), s(20.2, 40)], 40);
  assert.deepEqual(near.map((c) => [c.start, c.end]), [[0, 20.1], [20.1, 40]], "el margen no pasa de la mitad del silencio");
  assert.equal(chunks([s(0, 100)], 100).length, 1, "un tramo largo sin pausas no se corta a media palabra");
  assert.deepEqual(chunks([], 10), []);
});

test("wordsOf: junta los trozos de cada palabra y le pega la puntuación, que no mueve su final", () => {
  const words = wordsOf(spoken(token(" diam", 100, 0.8), token("-", 110, 1), token("di", 120, 1), token("am", 140, 0.9), token(",", 190, 0.1), token(' "', 200), token("Ya", 230), token('"', 260)), 10);
  assert.deepEqual(words.map((w) => w.text), [" diam-diam,", ' "Ya"']);
  assert.ok(Math.abs(words[0].end - 11.4 - 0.14) < 1e-9, "10 s del trozo + 1,40 de «am» + lo que DTW se adelanta");
  assert.ok(Math.abs(words[0].confidence - 0.9) < 1e-9, "la media de las letras, sin la coma");
});

test("wordsOf: en japonés, chino o tailandés cada trozo es una palabra", () => {
  const ja = { ...spoken(token("今日", 50), token("は", 60), token("。", 70)), result: { language: "ja" } };
  assert.deepEqual(wordsOf(ja, 0).map((w) => w.text), ["今日", "は。"]);
});

test("wordsOf y timeWords: donde Whisper acaba una frase se puede cambiar de página, aunque no ponga punto", () => {
  const said = { result: { language: "id" }, transcription: [{ tokens: [token(" 80", 50), token(" Hari", 100)] }, { tokens: [token(" Ini", 150), token(".", 160)] }, { tokens: [token(" (", 170)] }] };
  const words = wordsOf(said, 0);
  assert.deepEqual(words.map((w) => w.last), [false, true, true]);
  const captions = timeWords(words, [{ start: 0, end: 2 }]);
  assert.deepEqual(captions.map((c) => c.pageBreakAfter), [undefined, true, true]);
  assert.ok(!("pageBreakAfter" in captions[0]));
});

test("wordsOf: sin DTW (un modelo propio) valen los tiempos normales", () => {
  const [w] = wordsOf(spoken({ text: " ya", id: 1, p: 1, t_dtw: -1, offsets: { from: 100, to: 500 } }), 2);
  assert.ok(Math.abs(w.end - 2.64) < 1e-9);
});

const word = (text, end) => ({ text: ` ${text}`, end, confidence: 0.9 });
const times = (words) => words.map((w) => [w.text.trim(), w.startMs, w.endMs]);

test("timeWords: cada palabra empieza donde acaba la anterior, y en las pausas manda el detector de voz", () => {
  const out = timeWords([word("fellow", 1.68), word("Americans,", 2.28), word("ask", 3.92), word("not", 4.48)], [{ start: 1, end: 2.24 }, { start: 3.3, end: 4.38 }]);
  assert.deepEqual(times(out), [["fellow", 1000, 1680], ["Americans,", 1680, 2240], ["ask", 3300, 3920], ["not", 3920, 4380]]);
  assert.deepEqual(out[0], { text: " fellow", startMs: 1000, endMs: 1680, timestampMs: 1340, confidence: 0.9 });
});

test("timeWords: el límite que cae un poco fuera de la pausa se lleva a ella", () => {
  const speech = [{ start: 0, end: 1 }, { start: 1.6, end: 3 }];
  assert.deepEqual(times(timeWords([word("a", 0.85), word("b", 2.2), word("c", 2.9)], speech)), [["a", 0, 1000], ["b", 1600, 2200], ["c", 2200, 3000]]);
  assert.deepEqual(times(timeWords([word("a", 1.75), word("b", 2.2), word("c", 2.9)], speech))[1], ["b", 1600, 2200]);
});

test("wordless: los tramos con voz en los que no se oye ninguna palabra, sin contar los que duran un suspiro", () => {
  const speech = [{ start: 0, end: 0.7 }, { start: 1.2, end: 2.6 }, { start: 3, end: 3.2 }, { start: 3.6, end: 4.2 }];
  assert.deepEqual(wordless([word("Tahun", 1.6), word("2024", 2.7), word("ya", 4.4)], speech), [{ start: 0, end: 0.7 }]);
  assert.deepEqual(wordless([word("Halo", 0.8), word("semua", 2.5)], speech), [{ start: 3.6, end: 4.2 }], "una palabra puede acabar un poco después de la voz");
});

test("timeWords: una palabra que abarca una pausa larga se queda en el lado donde más suena", () => {
  const out = timeWords([word("a", 0.4), word("b", 4.9), word("c", 6)], [{ start: 0, end: 1 }, { start: 4, end: 6 }]);
  assert.deepEqual(times(out)[1], ["b", 4000, 4900]);
});

test("timeWords: las palabras que DTW amontona se reparten el tiempo por sus letras", () => {
  const out = timeWords([word("aku", 1), word("mau", 2), word("mencoba", 2)], [{ start: 0.5, end: 2 }]);
  assert.deepEqual(times(out), [["aku", 500, 1000], ["mau", 1000, 1300], ["mencoba", 1300, 2000]]);
});

test("timeWords: siempre en orden, sin pisarse y con algo de duración", () => {
  const speech = [{ start: 0, end: 0.5 }, { start: 0.7, end: 1.1 }, { start: 1.4, end: 5 }];
  let seed = 7;
  const random = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
  const cases = [[0.1, 0.6, 0.4, 0.9, 0.92, 1.3, 1.31, 9, 9, 3], [0, 0, 0], [5, 5, 5, 5], [0.5, 0.5, 0.7, 0.7, 1.1, 1.4, 1.4]];
  for (let k = 0; k < 300; k++) cases.push(Array.from({ length: 1 + Math.floor(random() * 14) }, () => random() * 6 - 0.3).sort((a, b) => (k % 2 ? a - b : 0)));
  for (const ends of cases) {
    const out = timeWords(ends.map((end, i) => word("x".repeat((i % 9) + 1), end)), speech);
    assert.equal(out.length, ends.length);
    for (const [i, w] of out.entries()) {
      assert.ok(w.endMs > w.startMs, `${ends}: ${i} dura ${w.startMs}-${w.endMs}`);
      assert.ok(i === 0 || w.startMs >= out[i - 1].endMs, `${ends}: ${i} pisa a la anterior`);
      assert.ok(w.startMs >= 0 && w.endMs <= 5000, `${ends}: ${i} acaba en ${w.endMs}`);
    }
  }
});

test("doubtful: las palabras que Whisper no ha entendido bien, y ninguna más", () => {
  const word = (text, startMs, confidence) => ({ text, startMs, confidence });
  assert.equal(doubtful([word("Shouldn't", 0, 0.96), word(" you", 400, 0.31), word(" x", 500, undefined)]), null);
  assert.equal(doubtful([word(" Can", 58180, 0.187), word(" you", 58250, 0.9)]), '1 word may be misheard: "Can" at 58.2 s. Check it before you use it');
  const many = doubtful(Array.from({ length: 12 }, (_, i) => word(` w${i}`, i * 1000, 0.1)));
  assert.match(many, /^12 words may be misheard: "w0" at 0 s, .*"w7" at 7 s and 4 more\. Check them before you use them$/);
});

test("parseTranscribeArgs: entrada, salidas y opciones", () => {
  assert.deepEqual(parseTranscribeArgs(["voz.mp4", "a.json", "a.srt", "--language=id", "--prompt", "Lumia", "--json"]), { input: "voz.mp4", outputs: ["a.json", "a.srt"], language: "id", prompt: "Lumia", json: true });
  assert.throws(() => parseTranscribeArgs(["voz.mp4"]), /output/);
  assert.throws(() => parseTranscribeArgs(["voz.mp4", "a.docx"]), /\.json, \.srt, \.vtt, \.scc or \.txt/);
  assert.throws(() => parseTranscribeArgs(["voz.mp4", "a.json", "--speed", "2"]), /Unknown option: --speed/);
  assert.throws(() => parseTranscribeArgs(["voz.mp4", "a.json", "--language"]), /needs a value/);
  assert.throws(() => parseTranscribeArgs(["a.json", "./a.json"]), /same file/);
});

const linux = { skip: process.platform === "win32" && "los programas de mentira son scripts" };

/** Carpeta con un whisper.cpp de mentira, y el entorno que lo usa. `speech`: tramos con voz, en centésimas. */
function fake({ speech = [[100, 200]], fail = false, refuse = false } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "transcribe-"));
  const script = (name, body) => {
    writeFileSync(join(dir, name), `#!${process.execPath}\n${body}`);
    chmodSync(join(dir, name), 0o755);
  };
  mkdirSync(join(dir, "fullgpu-render/models"), { recursive: true });
  writeFileSync(join(dir, "fullgpu-render/models/ggml-silero-v6.2.0.bin"), "vad");
  writeFileSync(join(dir, "ggml-large-v3-turbo-q5_0.bin"), "modelo");
  script("whisper-vad-speech-segments", `console.log(${JSON.stringify(speech.map(([a, b], i) => `Speech segment ${i}: start = ${a}.00, end = ${b}.00`).join("\n"))})`);
  script("whisper-cli", `
    const fs = require("fs"), a = process.argv.slice(2), all = (n) => a.flatMap((x, i) => (x === n ? [a[i + 1]] : []));
    fs.appendFileSync(${JSON.stringify(join(dir, "calls.txt"))}, a.join(" ") + "\\n");
    console.error("whisper_backend_init_gpu: using Vulkan0 backend");
    if (${fail}) { console.error("error: failed to load model"); process.exit(3); }
    if (${refuse}) { console.error("error: unknown language 'xx'\\n\\nusage: whisper-cli [options] file\\n  -et N, --entropy-thold N   entropy threshold for decoder fail"); process.exit(0); }
    if (a.includes("-dl")) { console.error("whisper_full_with_state: auto-detected language: id (p = 0.99)"); process.exit(0); }
    all("-f").forEach((f, i) => {
      const seconds = (fs.statSync(f).size - 44) / 32000;
      const tokens = [{ text: " kata" + i, id: 1, p: 0.5, t_dtw: Math.round(seconds * 50), offsets: { from: 0, to: 0 } }];
      fs.writeFileSync(all("-of")[i] + ".json", JSON.stringify({ result: { language: all("-l")[0] === "auto" ? "id" : all("-l")[0] }, transcription: [{ text: "", tokens }] }));
    });`);
  const env = { ...process.env, FULLGPU_WHISPER: dir, XDG_CACHE_HOME: dir };
  return {
    dir,
    env,
    calls: () => readFileSync(join(dir, "calls.txt"), "utf8").trim().split("\n"),
    run: (...args) => spawnSync(process.execPath, [CLI, "transcribe", ...args, "--model", join(dir, "ggml-large-v3-turbo-q5_0.bin")], { cwd: dir, env, encoding: "utf8" }),
  };
}
const sound = (file, ...before) => execFileSync("ffmpeg", ["-v", "error", ...before, "-f", "lavfi", "-i", "sine=300:d=6", file]);

test("fullgpu transcribe: de un sonido a .json, .srt y .txt", linux, () => {
  const t = fake({ speech: [[100, 200], [500, 590]] });
  sound(join(t.dir, "voz.wav"));
  const r = t.run("voz.wav", "out/a.json", "out/a.srt", "out/a.txt", "--json");
  assert.equal(r.status, 0, r.stderr);
  const result = JSON.parse(r.stdout);
  assert.deepEqual({ ...result, seconds: 0 }, { ok: true, command: "transcribe", files: ["out/a.json", "out/a.srt", "out/a.txt"], language: "id", words: 2, durationSeconds: 6, seconds: 0, warnings: [] });
  const captions = JSON.parse(readFileSync(join(t.dir, "out/a.json"), "utf8"));
  assert.deepEqual(captions.map((c) => c.text), ["kata0", " kata1"]);
  assert.deepEqual(Object.keys(captions[0]), ["text", "startMs", "endMs", "timestampMs", "confidence", "pageBreakAfter"]);
  assert.equal(captions[0].startMs, 1000);
  assert.equal(captions[1].startMs, 5000);
  assert.match(readFileSync(join(t.dir, "out/a.srt"), "utf8"), /^1\n00:00:01,000 --> /);
  assert.equal(readFileSync(join(t.dir, "out/a.txt"), "utf8"), "kata0\nkata1\n");
  // Dos trozos: se detecta el idioma una vez, con el más largo, y se usa en todos.
  const [detect, all] = t.calls();
  assert.match(detect, /-dl/);
  assert.match(all, /-dtw large\.v3\.turbo .*-l id .*-f 0\.wav -of 0 -f 1\.wav -of 1/);
});

test("fullgpu transcribe: el idioma y las palabras de ayuda llegan a whisper", linux, () => {
  const t = fake();
  sound(join(t.dir, "voz.wav"));
  assert.equal(t.run("voz.wav", "a.json", "--language", "id", "--prompt", "Lumia, Remotion").status, 0);
  const calls = t.calls();
  assert.equal(calls.length, 1, "con un trozo o con el idioma dado no hay que detectarlo aparte");
  assert.match(calls[0], /-l id .*--prompt Lumia, Remotion/);
});

test("fullgpu transcribe: el sonido que empieza tarde en un vídeo conserva su sitio", linux, () => {
  const t = fake();
  sound(join(t.dir, "voz.wav"));
  execFileSync("ffmpeg", ["-v", "error", "-f", "lavfi", "-i", "color=black:s=64x64:r=10:d=8", "-itsoffset", "2", "-i", join(t.dir, "voz.wav"), "-map", "0:v", "-map", "1:a", "-c:a", "pcm_s16le", join(t.dir, "v.mkv")]);
  const r = t.run("v.mkv", "a.json", "--json");
  assert.equal(r.status, 0, r.stderr);
  assert.ok(Math.abs(JSON.parse(r.stdout).durationSeconds - 8) < 0.1, r.stdout);
});

test("fullgpu transcribe: sin voz no hay subtítulos, y lo dice", linux, () => {
  const t = fake({ speech: [] });
  sound(join(t.dir, "voz.wav"));
  const r = t.run("voz.wav", "a.json");
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stderr, /no speech/);
  assert.equal(readFileSync(join(t.dir, "a.json"), "utf8"), "[]\n");
  assert.ok(!existsSync(join(t.dir, "calls.txt")), "no se carga el modelo para nada");
});

test("fullgpu transcribe: errores claros, sin dejar archivos a medias", linux, () => {
  const t = fake({ fail: true });
  assert.match(t.run("nada.wav", "a.json").stderr, /nada\.wav.*not found/i);
  execFileSync("ffmpeg", ["-v", "error", "-f", "lavfi", "-i", "color=black:s=64x64:r=10:d=1", join(t.dir, "mudo.mkv")]);
  assert.match(t.run("mudo.mkv", "a.json").stderr, /mudo\.mkv has no sound/);
  sound(join(t.dir, "voz.wav"));
  const r = t.run("voz.wav", "a.json");
  assert.equal(r.status, 1);
  assert.match(r.stderr, /failed to load model/);
  assert.ok(!existsSync(join(t.dir, "a.json")));
  // whisper-cli rechaza algunas cosas sin decirlo en su código de salida.
  const odd = fake({ refuse: true });
  sound(join(odd.dir, "voz.wav"));
  const refused = odd.run("voz.wav", "a.json", "--language", "xx");
  assert.equal(refused.status, 1);
  assert.match(refused.stderr, /unknown language 'xx'\s*$/);
  assert.equal(t.run("voz.wav").status, 2, "un error de uso");
  assert.match(spawnSync(process.execPath, [CLI, "transcribe", "--help"], { encoding: "utf8" }).stdout, /Usage: fullgpu transcribe/);
});

test("transcribe(): se puede cancelar", linux, async () => {
  const t = fake();
  sound(join(t.dir, "voz.wav"));
  const code = `import { transcribe } from ${JSON.stringify(new URL("./index.mjs", import.meta.url).href)};
    await transcribe({ input: "voz.wav", signal: AbortSignal.abort(new Error("ya no")) }).catch((e) => console.log(e.message));`;
  assert.equal(spawnSync(process.execPath, ["--input-type=module", "-e", code], { cwd: t.dir, env: t.env, encoding: "utf8" }).stdout.trim(), "ya no");
});
