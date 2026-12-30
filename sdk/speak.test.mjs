// De un guion a una voz con el tiempo de cada palabra: cómo se parte el guion, cómo se casan sus palabras con lo que se oye y qué se repite.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { fitWords, parseSpeakArgs, readScript, scenesFor, spoken, strayed, whereWrong, wordsIn, written } from "./speak.mjs";

const CLI = fileURLToPath(new URL("./cli.mjs", import.meta.url));
const linux = { skip: process.platform === "win32" && "los programas de mentira son scripts" };

const heard = (...words) => words.map(([text, startMs, endMs]) => ({ text, startMs, endMs, confidence: 0.9 }));
const times = (list) => list.map((c) => [c.text, c.startMs, c.endMs]);

// ---------- El guion ----------

const texts = (script) => readScript(script).map((p) => p.lines);

test("readScript: párrafos separados por líneas en blanco, partidos en frases que se dicen de un tirón", () => {
  assert.deepEqual(texts("Halo semua.\r\n\r\n \nHari ini\nkita belajar.\n"), [["Halo semua."], ["Hari ini kita belajar."]]);
  const one = "Kalimat pertama ini cukup panjang untuk berdiri sendiri, dan memang begitu adanya di sini.";
  const two = "Kalimat kedua juga sama panjangnya, supaya keduanya tidak muat dalam satu tarikan napas saja.";
  const three = "Yang ketiga pun begitu, jadi ada dua potongan yang harus dibaca satu per satu oleh suara ini.";
  assert.deepEqual(texts(`${one} ${two} ${three}`), [[`${one} ${two}`, three]]);
  assert.deepEqual(texts(" \n\n "), []);
});

test("readScript: una frase larguísima se parte en una coma o, sin ella, entre palabras; no se pierde ni una letra", () => {
  const clause = "kita berjalan menyusuri jalan setapak yang panjang di tepi sungai yang tenang";
  const [lines] = texts(`${Array(9).fill(clause).join(", ")}.`);
  assert.ok(lines.length > 1 && lines.every((l) => l.length <= 300), JSON.stringify(lines.map((l) => l.length)));
  assert.ok(lines.slice(0, -1).every((l) => l.endsWith(",")));
  assert.equal(lines.join(" "), `${Array(9).fill(clause).join(", ")}.`);
  const [bare] = texts(Array(120).fill("kata").join(" "));
  assert.ok(bare.length > 1 && bare.every((l) => l.length <= 300));
  assert.equal(bare.join(" "), Array(120).fill("kata").join(" "));
});

test("readScript: lo que va entre paréntesis al empezar un párrafo dice cómo se lee, y no se lee", () => {
  assert.deepEqual(readScript("(cheerful, fast) Halo!\n\nBiasa (seperti ini) saja."), [
    { style: "cheerful, fast", lines: ["Halo!"] }, { style: null, lines: ["Biasa (seperti ini) saja."] }]);
  assert.deepEqual(readScript("(whispering)\n\nHalo."), [{ style: null, lines: ["Halo."] }], "sin nada que leer no hay párrafo");
});

test("readScript: el punto de un título o de una inicial no acaba la frase", () => {
  const long = "Penelitian yang panjang ini dikerjakan selama tiga tahun penuh di laboratorium kampus oleh banyak sekali orang yang hebat, dan hasilnya akhirnya diumumkan kemarin sore di Bandung oleh";
  assert.deepEqual(texts(`${long} Dr. Siti Nurhaliza dari kampus itu.`), [[`${long} Dr. Siti Nurhaliza dari kampus itu.`]]);
});

test("{escrito|dicho}: se lee de una manera y se escribe de otra", () => {
  const line = "Harganya {Rp 1.250.000|satu juta dua ratus. Lima puluh ribu rupiah}, ya.";
  assert.deepEqual(texts(`${line} {S.T.|es te}`), [[`${line} {S.T.|es te}`]], "no se parte por dentro");
  assert.deepEqual(texts("{Lumia|lumiya}"), [["{Lumia|lumiya}"]]);
  assert.equal(written(line), "Harganya Rp 1.250.000, ya.");
  assert.equal(spoken(line), "Harganya satu juta dua ratus. Lima puluh ribu rupiah, ya.");
  assert.equal(written("{a} {b|c|d} |"), "{a} {b|c|d} |", "lo demás se queda como está");
  const words = "harganya satu juta dua ratus lima puluh ribu rupiah ya".split(" ").map((t, i) => [` ${t}`, i * 100, i * 100 + 100]);
  assert.deepEqual(times(fitWords(line, heard(...words))), [["Harganya", 0, 100], [" Rp 1.250.000,", 100, 900], [" ya.", 900, 1000]]);
});

test("wordsIn: las palabras como en un Caption[], con el espacio delante y los signos pegados", () => {
  assert.deepEqual(wordsIn("Halo, dunia — ini 100 % baru!"), ["Halo,", " dunia —", " ini", " 100 %", " baru!"]);
  assert.deepEqual(wordsIn("“Halo” … ya"), ["“Halo” …", " ya"]);
  const japanese = wordsIn("今日は、いい天気です。");
  assert.ok(japanese.length > 3, "sin espacios también hay palabras");
  assert.equal(japanese.join(""), "今日は、いい天気です。");
  assert.ok(japanese.every((w) => /[\p{L}\p{N}]/u.test(w)));
});

// ---------- El guion y lo que se oye ----------


test("fitWords: las palabras del guion, escritas como en él, con el tiempo de las que se oyen", () => {
  assert.deepEqual(times(fitWords("Halo, Lumia!", heard(["halo", 100, 400], [" lumya", 500, 900]))), [["Halo,", 100, 400], [" Lumia!", 500, 900]]);
  // Whisper junta y separa palabras a su manera.
  assert.deepEqual(times(fitWords("Al-Qur'an itu", heard(["Al", 0, 200], [" Quran", 200, 600], [" itu", 700, 900]))), [["Al-Qur'an", 0, 600], [" itu", 700, 900]]);
  assert.deepEqual(times(fitWords("terima kasih ya", heard(["terimakasih", 0, 1000], [" ya", 1100, 1200]))), [["terima", 0, 545], [" kasih", 545, 1000], [" ya", 1100, 1200]]);
});

test("fitWords: lo que no se reconoce se reparte el hueco que dejan sus vecinas", () => {
  const number = fitWords("tahun dua ribu dua puluh enam ini", heard(["tahun", 0, 400], [" 2026", 500, 1500], [" ini", 1600, 1800]));
  assert.deepEqual(times(number).at(0), ["tahun", 0, 400]);
  assert.deepEqual(times(number).at(-1), [" ini", 1600, 1800]);
  for (const [i, w] of number.entries()) assert.ok(w.endMs > w.startMs && (!i || w.startMs >= number[i - 1].endMs), JSON.stringify(times(number)));
  assert.ok(number[1].startMs >= 400 && number[5].endMs <= 1600);
  const all = fitWords("satu dua", heard(["xx", 100, 300], [" yy", 300, 900]));
  assert.deepEqual([all[0].startMs, all[1].endMs], [100, 900]);
  assert.deepEqual(fitWords("satu dua", []), []);
});

test("strayed: cuánto se aparta lo que se oye de lo escrito, sin contar mayúsculas, signos ni cómo se escriben los números", () => {
  const far = (text, ...said) => strayed(text, said.map((t, i) => ({ text: t, startMs: i, endMs: i + 1 })));
  assert.equal(far("Halo, Dunia!", "halo", " dunia."), 0);
  assert.equal(far("Résumé", "resume"), 0);
  assert.equal(far("Tahun 2026 ini", "tahun", " dua", " ribu", " dua", " puluh", " enam", " ini"), 0);
  assert.equal(far("tahun dua ribu dua puluh enam ini", "tahun", " 2026", " ini"), 0);
  assert.ok(far("Kami membuat Lumia", "kami", " membuat", " lumya") < 0.1);
  assert.ok(far("Halo dunia", "halo", " dunia", " dunia", " dunia") > 0.3, "se ha repetido");
  assert.ok(far("Selamat pagi semuanya", "selamat") > 0.3, "se ha callado antes de tiempo");
  assert.equal(far("Halo"), 1);
  assert.equal(far("Oke.", "ok"), 0, "una letra de más o de menos no es otra palabra");
});

test("strayed: una palabra de más o de menos y una cifra cambiada se notan también en una línea larga", () => {
  const far = (text, said) => strayed(text, said.split(" ").map((t, i) => ({ text: ` ${t}`, startMs: i, endMs: i + 1 })));
  const line = (x) => `Menurut laporan terbaru yang kami terima kemarin sore, ${x} dibanding paket bulanan yang biasa dipakai semua orang di kantor ini.`;
  for (const [text, said] of [
    ["harganya Rp 1.250.000 per tahun", "harganya Rp250.000 per tahun"],
    ["harganya Rp 1.250.000 per tahun", "harganya Rp 1.250.000 per ribu per tahun"],
    ["pada tahun 2026 naik", "pada tahun 2016 naik"],
    ["harganya tidak naik", "harganya naik"],
  ]) assert.ok(far(line(text), line(said)) > 0.15, `${text} / ${said}`);
  for (const [text, said] of [
    ["harganya Rp 1.250.000 per tahun", "harganya Rp1.250.000 per tahun"],
    ["harganya 1.250.000 rupiah", "harganya 1,25 juta rupiah"],
    ["hemat 20% saja", "hemat 20 persen saja"],
    ["lima ribu orang", "5.000 orang"],
    ["harganya satu juta dua ratus lima puluh ribu rupiah per tahun", "harganya Rp1.250.000 per tahun"],
    ["di nol delapan satu dua, tiga empat lima enam, tujuh delapan sembilan nol itu", "di 081234567890 itu"],
    ["ada 5 ribu orang", "ada 5.000 orang"],
    ["nomor 0812-3456-7890 itu", "nomor 0812 34567890 itu"],
  ]) assert.equal(far(line(text), line(said)), 0, `${text} / ${said}`);
});

test("whereWrong: el sitio de la línea que más se aparta, con una palabra a cada lado, y lo que se oye ahí", () => {
  const say = (text) => text.split(" ").map((t, i) => ({ text: ` ${t}`, startMs: i * 100, endMs: i * 100 + 100 }));
  const line = "Gunung {Rinjani|rinyani} setinggi 3.726 meter adalah gunung berapi, kata Lumia.";
  assert.deepEqual(whereWrong(line, say("gunung rinjani setinggi 376 meter adalah gunung berapi kata lumya")), { text: "setinggi 3.726 meter", heard: "setinggi 376 meter", ms: 200 });
  assert.deepEqual(whereWrong(line, say("gunung rinyani setinggi 3.726 meter adalah itulah gunung berapi kata lumia")), { text: "meter adalah gunung", heard: "meter adalah itulah gunung", ms: 400 });
  assert.deepEqual(whereWrong("Halo Lumia", say("bukan itu")), { text: "Halo Lumia", heard: "bukan itu", ms: 0 });
});

// ---------- La orden entera, con programas de mentira ----------

/**
 * Un llama-server que dice cada texto con un segundo de un nivel fijo, distinto en cada toma, y un Whisper que por el nivel sabe qué toma oye.
 * `mishears`: { trozo del texto: cuántas veces se dice mal }; con -1, no se entiende nada. `babbles`: { trozo: cuántas veces la voz dice antes
 * medio segundo sin sentido }, que Whisper se calla.
 */
function fake({ mishears = {}, babbles = {}, server = "" } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "speak-"));
  const script = (name, body) => {
    writeFileSync(join(dir, name), `#!${process.execPath}\nconst fs = require("fs"), a = process.argv.slice(2), all = (n) => a.flatMap((x, i) => (x === n ? [a[i + 1]] : []));
      const calls = ${JSON.stringify(join(dir, "calls.jsonl"))}, level = (b, at) => b.readInt16LE(44 + 2 * Math.min(at, b.length / 2 - 23));\n${body}`);
    chmodSync(join(dir, name), 0o755);
  };
  const models = join(dir, "fullgpu-render/models");
  mkdirSync(models, { recursive: true });
  for (const f of ["ggml-silero-v6.2.0.bin", "ggml-large-v3-turbo-q5_0.bin", "VoxCPM2-Q8_0.gguf", "mmproj-VoxCPM2-BF16.gguf"]) writeFileSync(join(models, f), "modelo");
  script("llama-server", `
    if (a.includes("--list-devices")) { console.log("Available devices:\\n  Vulkan0: NVIDIA GeForce (8151 MiB, 6819 MiB free)"); process.exit(0); }
    fs.writeFileSync(${JSON.stringify(join(dir, "pid"))}, String(process.pid));
    ${server}
    require("http").createServer(async (q, r) => {
      if (q.url === "/health") return r.end("{}");
      let s = ""; for await (const c of q) s += c;
      const { input, seed, speaker_ref_b64 } = JSON.parse(s);
      fs.appendFileSync(calls, JSON.stringify({ input, seed, sample: speaker_ref_b64 ? Buffer.from(speaker_ref_b64, "base64").length : 0 }) + "\\n");
      const said = fs.readFileSync(calls, "utf8").trim().split("\\n"), n = said.length;
      const [, times = 0] = Object.entries(${JSON.stringify(babbles)}).find(([t]) => input.includes(t)) ?? [];
      const babble = said.filter((l) => JSON.parse(l).input === input).length <= times ? 1 : 0;
      const b = Buffer.alloc(44 + 2 * 48000 * (1.4 + babble));
      b.write("RIFF", 0); b.writeUInt32LE(b.length - 8, 4); b.write("WAVEfmt ", 8); b.writeUInt32LE(16, 16); b.writeUInt16LE(1, 20); b.writeUInt16LE(1, 22);
      b.writeUInt32LE(48000, 24); b.writeUInt32LE(96000, 28); b.writeUInt16LE(2, 32); b.writeUInt16LE(16, 34); b.write("data", 36); b.writeUInt32LE(b.length - 44, 40);
      const loud = (from, to) => { for (let i = 48000 * from; i < 48000 * to; i++) b.writeInt16LE(n * 1000, 44 + 2 * i); };
      if (babble) loud(0.2, 0.7);
      loud(0.2 + babble, 1.2 + babble);
      r.end(b);
    }).listen(all("--port")[0], "127.0.0.1");`);
  script("whisper-vad-speech-segments", `
    const b = fs.readFileSync(all("-f")[0]), out = [];
    for (let i = 0, from = null; i <= (b.length - 44) / 2; i += 16) {
      const loud = i < (b.length - 44) / 2 && Math.abs(b.readInt16LE(44 + 2 * i)) > 500;
      if (loud && from === null) from = i;
      if (!loud && from !== null) { out.push("Speech segment " + out.length + ": start = " + Math.round(from / 1600) * 10 + ".00, end = " + Math.round(i / 1600) * 10 + ".00"); from = null; }
    }
    console.log(out.join("\\n"));`);
  // Los dos modelos a la vez no caben en una GPU de 8 GB.
  script("whisper-cli", `
    try { process.kill(Number(fs.readFileSync(${JSON.stringify(join(dir, "pid"))}, "utf8")), 0); console.error("error: the voice is still in the GPU"); process.exit(3); } catch {}
    if (a.includes("-dl")) { console.error("auto-detected language: id (p = 0.99)"); process.exit(0); }
    const said = fs.readFileSync(calls, "utf8").trim().split("\\n").map((l) => JSON.parse(l).input.replace(/^\\([^)]*\\)/, "")), mishears = ${JSON.stringify(mishears)};
    all("-f").forEach((f, k) => {
      const b = fs.readFileSync(f), size = (b.length - 44) / 2, take = Math.round(b.readInt16LE(44 + 2 * Math.round(size - 16000 * 0.7)) / 1000) - 1;
      const text = said[take], [, times = 0] = Object.entries(mishears).find(([t]) => text.includes(t)) ?? [];
      const words = (times < 0 ? "..." : said.slice(0, take).filter((t) => t === text).length < times ? "bukan itu sama sekali" : text).toLowerCase().split(" ");
      const seconds = size / 16000, from = seconds > 2 ? 1 : 0;
      const tokens = words.map((w, i) => ({ text: " " + w, id: 1, p: 0.9, t_dtw: Math.round((from + ((i + 1) / words.length) * (seconds - from)) * 100 - 14), offsets: { from: 0, to: 0 } }));
      fs.writeFileSync(all("-of")[k] + ".json", JSON.stringify({ result: { language: all("-l")[0] === "auto" ? "ms" : all("-l")[0] }, transcription: [{ text: "", tokens }] }));
    });`);
  const env = { ...process.env, FULLGPU_WHISPER: dir, FULLGPU_LLAMA: dir, XDG_CACHE_HOME: dir };
  return {
    dir,
    calls: () => readFileSync(join(dir, "calls.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l)),
    json: (file) => JSON.parse(readFileSync(join(dir, file), "utf8")),
    run(text, ...args) {
      writeFileSync(join(dir, "script.txt"), text);
      return spawnSync(process.execPath, [CLI, "speak", "script.txt", ...args], { cwd: dir, env, encoding: "utf8" });
    },
    running() {
      try {
        return process.kill(Number(readFileSync(join(dir, "pid"), "utf8")), 0);
      } catch {
        return false;
      }
    },
  };
}

test("fullgpu speak: de un guion a su voz, las palabras con su tiempo y una escena por párrafo", linux, () => {
  const t = fake();
  const r = t.run("(cheerful) Halo, Lumia!\n\nIni kalimat biasa yang cukup panjang untuk mengenali suaranya.\n\nSampai jumpa.", "out/voice.wav", "out/words.json", "out/words.srt", "--scenes", "out/scenes.json", "--fps", "25", "--voice", "An old man", "--seed", "5", "--json");
  assert.equal(r.status, 0, r.stderr + r.stdout);
  assert.deepEqual(t.calls().map(({ input, seed, sample }) => [input, seed, sample > 0]), [
    ["(An old man)Ini kalimat biasa yang cukup panjang untuk mengenali suaranya.", 5, false], // la que pone la voz: sin estilo
    ["(cheerful)Halo, Lumia!", 5, true],
    ["Sampai jumpa.", 5, true],
  ]);
  const out = JSON.parse(r.stdout);
  assert.deepEqual({ ...out, seconds: 0 }, { ok: true, command: "speak", files: ["out/voice.wav", "out/words.json", "out/words.srt", "out/scenes.json"], language: "id", words: 13, durationSeconds: 5.2, seconds: 0, warnings: [] });
  const words = t.json("out/words.json");
  assert.equal(words.map((w) => w.text).join(""), "Halo, Lumia! Ini kalimat biasa yang cukup panjang untuk mengenali suaranya. Sampai jumpa.");
  assert.deepEqual(words.filter((w) => w.pageBreakAfter).map((w) => w.text), [" Lumia!", " suaranya.", " jumpa."]);
  words.forEach((w, i) => assert.ok(w.endMs > w.startMs && w.startMs >= (words[i - 1]?.endMs ?? 0) && w.endMs <= 5200, JSON.stringify(w)));
  assert.ok(Math.abs(words[2].startMs - 2050) < 60, "detrás de 1,2 s de voz y 0,8 de silencio");
  assert.match(readFileSync(join(t.dir, "out/words.srt"), "utf8"), /^1\n00:00:00,0\d\d --> 00:00:01,\d{3}\nHalo, Lumia!\n/);
  const { fps, durationSeconds, scenes } = t.json("out/scenes.json");
  assert.deepEqual([fps, durationSeconds, scenes.map((s) => s.text)], [25, 5.2, ["Halo, Lumia!", "Ini kalimat biasa yang cukup panjang untuk mengenali suaranya.", "Sampai jumpa."]]);
  assert.deepEqual(scenes.map((s) => [s.startFrame, s.durationInFrames]), [[0, 40], [40, 50], [90, 40]], "cambian a mitad de la pausa");
  const [stream] = JSON.parse(execFileSync("ffprobe", ["-v", "error", "-show_entries", "stream=channels,sample_rate,duration", "-of", "json", join(t.dir, "out/voice.wav")])).streams;
  assert.deepEqual([stream.channels, stream.sample_rate, Number(stream.duration)], [1, "48000", 5.2]);
  assert.deepEqual(readdirSync(join(t.dir, "out")).sort(), ["scenes.json", "voice.wav", "words.json", "words.srt"]);
  assert.ok(!t.running(), "la voz no se queda encendida");
});

test("fullgpu speak: lo que se oye mal se lee otra vez con otra semilla, y si no hay manera se avisa", linux, () => {
  const t = fake({ mishears: { sulit: 1, mustahil: 9 } });
  const r = t.run("Kalimat pertama yang mudah dibaca oleh {siapa|siapa} saja di dunia ini.\n\nYang ini {SLT|sulit}.\n\nYang ini mustahil.\n\nSelesai.", "voice.wav", "words.json", "--language", "id");
  assert.equal(r.status, 0, r.stderr);
  const seeds = (word) => t.calls().filter((c) => c.input.includes(word)).map((c) => c.seed);
  assert.deepEqual([seeds("pertama"), seeds("sulit"), seeds("mustahil"), seeds("Selesai")], [[1], [1, 1001], [1, 1001, 2001], [1]]);
  assert.match(r.stderr, /warning: listen to "Yang ini mustahil\." at 0:0\d: it sounds like "bukan itu sama sekali"/);
  assert.match(r.stderr, /\{written\|said\}/);
  assert.doesNotMatch(r.stderr, /SLT|sulit/);
  assert.match(t.json("words.json").map((w) => w.text).join(""), /oleh siapa saja .* Yang ini SLT\. Yang ini mustahil\. Selesai\.$/);
  assert.equal(t.json("words.json").length, 11 + 3 + 3 + 1, "las palabras son las del guion también si no se han reconocido");
});

test("fullgpu speak: lo que la voz dice sin que Whisper oiga ninguna palabra también cuenta", linux, () => {
  const script = "Kalimat pertama yang mudah dibaca oleh siapa saja di dunia ini.\n\nSepanjang tahun ini panen berjalan baik.\n\nSelesai.";
  const run = (babbles) => {
    const t = fake({ babbles });
    const r = t.run(script, "voice.wav", "words.json", "--language", "id", "--json");
    assert.equal(r.status, 0, r.stderr);
    assert.equal(t.json("words.json").map((w) => w.text).join(""), script.replaceAll("\n\n", " "));
    return { seeds: t.calls().filter((c) => c.input.includes("tahun")).map((c) => c.seed), calls: t.calls().length, warnings: JSON.parse(r.stdout).warnings };
  };
  assert.deepEqual(run({ tahun: 1 }), { seeds: [1, 1001], calls: 4, warnings: [] }, "se lee otra vez");
  assert.deepEqual(run({ tahun: 9 }), { seeds: [1, 1001, 2001], calls: 5, warnings: ['listen to "Sepanjang tahun ini panen berjalan baik." at 0:02: something is said there that is not in the script'] });
});

test("fullgpu speak --like: otro guion con la misma voz, solo la de un archivo de speak", linux, () => {
  const t = fake();
  for (const ext of ["wav", "mp3", "m4a", "flac", "ogg", "opus"]) assert.equal(t.run("Halo semuanya.", `a.${ext}`).status, 0, ext);
  for (const ext of ["wav", "mp3", "m4a", "flac", "ogg", "opus"]) {
    const r = t.run("Kalimat lain.", "b.wav", "--like", `a.${ext}`);
    assert.equal(r.status, 0, `${ext}: ${r.stderr}`);
    const { input, sample } = t.calls().at(-1);
    assert.equal(input, "Kalimat lain.");
    assert.ok(sample > 48000, ext);
  }
  const before = t.calls().length;
  execFileSync("ffmpeg", ["-v", "error", "-f", "lavfi", "-i", "sine=d=2", join(t.dir, "someone.wav")]);
  assert.match(t.run("Halo.", "c.wav", "--like", "someone.wav").stderr, /someone\.wav was not made by fullgpu speak/);
  assert.match(t.run("Halo.", "c.wav", "--like", "nada.wav").stderr, /nada\.wav not found/);
  assert.equal(t.calls().length, before);
});

test("fullgpu speak: errores claros, sin dejar nada a medias", linux, () => {
  const t = fake({ server: `console.error("error: failed to load model"); process.exit(1);` });
  const r = t.run("Halo.", "voice.wav", "words.json");
  assert.equal(r.status, 1);
  assert.match(r.stderr, /failed to load model/);
  assert.ok(!existsSync(join(t.dir, "voice.wav")) && !existsSync(join(t.dir, "words.json")));
  const mute = fake({ mishears: { Halo: -1 } });
  assert.match(mute.run("Halo.\n\nSatu dua.", "voice.wav").stderr, /the voice could not read "Halo\."/);
  assert.ok(!existsSync(join(mute.dir, "voice.wav")));
  assert.match(t.run(" \n(whisper)\n", "voice.wav").stderr, /the script has no text to read/);
  assert.match(spawnSync(process.execPath, [CLI, "speak", "nada.txt", "a.wav"], { cwd: t.dir, encoding: "utf8" }).stderr, /nada\.txt not found/);
  assert.equal(t.run("Halo.").status, 2, "un error de uso");
  assert.match(spawnSync(process.execPath, [CLI, "speak", "--help"], { encoding: "utf8" }).stdout, /Usage: fullgpu speak/);
});

test("parseSpeakArgs", () => {
  assert.deepEqual(parseSpeakArgs(["a.txt", "b.mp3", "c.srt", "--seed=3", "--pause", "0.5", "--language", "id"]), { input: "a.txt", out: "b.mp3", outputs: ["c.srt"], seed: 3, pause: 0.5, language: "id" });
  for (const [args, error] of [
    [["a.txt"], /needs a script and a sound file/], [["a.txt", "b.srt"], /b\.srt: the sound must end in \.wav/], [["a.txt", "b.wav", "c.png"], /c\.png: the captions must end in/],
    [["a.txt", "b.wav", "--seed", "x"], /seed must be/], [["a.txt", "b.wav", "--pause", "-1"], /pause must be/], [["a.txt", "b.wav", "--fps", "0"], /fps must be/],
    [["a.txt", "b.wav", "--voice", "x", "--like", "y"], /cannot be used together/], [["a.txt", "b.wav", "--voice"], /--voice needs a value/], [["a.txt", "b.wav", "--what"], /Unknown option: --what/],
    [["a.txt", "b.wav", "--voice", "a (b)"], /voice cannot have parentheses/],
  ]) assert.throws(() => parseSpeakArgs(args), error);
});

test("scenesFor: cada párrafo dura hasta la mitad de la pausa que lo sigue, sin huecos", () => {
  const scenes = scenesFor([{ text: "a", startMs: 0, endMs: 1000 }, { text: "b", startMs: 1800, endMs: 3000 }], 3, 30);
  assert.deepEqual(scenes, [{ startFrame: 0, durationInFrames: 42, startSeconds: 0, endSeconds: 1.4, text: "a" }, { startFrame: 42, durationInFrames: 48, startSeconds: 1.4, endSeconds: 3, text: "b" }]);
});
