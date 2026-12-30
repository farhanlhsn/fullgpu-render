// Subtítulos: palabras con su tiempo (el Caption[] de @remotion/captions) repartidas en páginas, y los archivos .srt y .vtt.
import { test } from "node:test";
import assert from "node:assert/strict";
import { captionPages, toSrt, toVtt } from "./captions.mjs";

/** "Halo dunia." con 300 ms por palabra; `gaps` son los ms de silencio que hay antes de una palabra. */
const say = (text, gaps = {}) => {
  let t = 0;
  return text.split(" ").map((w, i) => {
    const startMs = (t += gaps[i] ?? 0);
    return { text: i ? ` ${w}` : w, startMs, endMs: (t += 300), timestampMs: startMs + 150, confidence: 1 };
  });
};

test("captionPages: parte por número de palabras, y cada página llega hasta la siguiente", () => {
  const pages = captionPages(say("satu dua tiga empat lima"), { maxWords: 2 });
  assert.deepEqual(pages.map((p) => p.text), ["satu dua", "tiga empat", "lima"]);
  assert.deepEqual(pages.map((p) => [p.startMs, p.endMs]), [[0, 600], [600, 1200], [1200, 1500]]);
  assert.deepEqual(pages[1].words, [{ text: "tiga", startMs: 600, endMs: 900 }, { text: " empat", startMs: 900, endMs: 1200 }]);
});

test("captionPages: una frase que acaba o un silencio empiezan página", () => {
  assert.deepEqual(captionPages(say("Halo dunia. Apa kabar?")).map((p) => p.text), ["Halo dunia.", "Apa kabar?"]);
  assert.deepEqual(captionPages(say("satu dua tiga", { 2: 900 })).map((p) => p.text), ["satu dua", "tiga"]);
  assert.deepEqual(captionPages(say("Kata Dr. Siti B. Rahma. Lalu")).map((p) => p.text), ["Kata Dr. Siti B. Rahma.", "Lalu"], "ni el punto de un título ni el de una inicial");
  // Las cifras y las abreviaturas con punto dentro no acaban frase; las comillas detrás del punto, sí.
  assert.deepEqual(captionPages(say('versi 1.5 baru. "Bagus." Ya')).map((p) => p.text), ["versi 1.5 baru.", '"Bagus."', "Ya"]);
});

test("captionPages: un hueco corto se cubre, uno largo deja la pantalla vacía", () => {
  const [short] = captionPages(say("satu. dua", { 1: 200 }));
  assert.equal(short.endMs, 500, "hasta que empieza la siguiente");
  const [long] = captionPages(say("satu. dua", { 1: 2000 }));
  assert.equal(long.endMs, 300, "hasta que acaba la palabra");
});

test("captionPages: maxChars no parte una palabra, aunque no quepa", () => {
  assert.deepEqual(captionPages(say("aku mempertanggungjawabkan itu"), { maxChars: 10, maxWords: Infinity }).map((p) => p.text), ["aku", "mempertanggungjawabkan", "itu"]);
});

test("captionPages: si no cabe, parte por la última coma en vez de dejar palabras sueltas", () => {
  const text = "what your country can do for you, ask what you can do for your country.";
  assert.deepEqual(captionPages(say(text), { maxWords: Infinity }).map((p) => p.text), ["what your country can do for you,", "ask what you can do for your country."]);
  const pages = captionPages(say("satu dua tiga empat, lima enam tujuh delapan"), { maxWords: 5 });
  assert.deepEqual(pages.map((p) => p.text), ["satu dua tiga empat,", "lima enam tujuh delapan"]);
  assert.deepEqual([pages[0].endMs, pages[1].startMs, pages[1].words[0].text], [1200, 1200, "lima"]);
  // Una coma al principio no compensa: dejaría una página casi vacía.
  assert.deepEqual(captionPages(say("ya, dua tiga empat lima enam"), { maxWords: 5 }).map((p) => p.text), ["ya, dua tiga empat lima", "enam"]);
});

test("captionPages: los idiomas sin espacios se juntan sin ellos, y pageBreakAfter manda", () => {
  const ja = ["今日", "は", "いい", "天気"].map((text, i) => ({ text, startMs: i * 100, endMs: i * 100 + 100 }));
  assert.deepEqual(captionPages(ja).map((p) => p.text), ["今日はいい天気"]);
  ja[1].pageBreakAfter = true;
  assert.deepEqual(captionPages(ja).map((p) => p.text), ["今日は", "いい天気"]);
  assert.deepEqual(captionPages([]), []);
});

test("captionPages: rechaza opciones que no son números", () => {
  assert.throws(() => captionPages([], { maxWords: 0 }), /maxWords/);
  assert.throws(() => captionPages([], { maxChars: "x" }), /maxChars/);
  assert.throws(() => captionPages([], { words: 3 }), /words/);
});

test("toSrt y toVtt: líneas de lectura, con horas y milisegundos", () => {
  const captions = say("Halo dunia. Apa kabar?", { 0: 3_661_005 });
  assert.equal(toSrt(captions), "1\n01:01:01,005 --> 01:01:01,605\nHalo dunia.\n\n2\n01:01:01,605 --> 01:01:02,205\nApa kabar?\n");
  assert.equal(toVtt(captions), "WEBVTT\n\n01:01:01.005 --> 01:01:01.605\nHalo dunia.\n\n01:01:01.605 --> 01:01:02.205\nApa kabar?\n");
  assert.equal(toVtt(say("a<b & c")), "WEBVTT\n\n00:00:00.000 --> 00:00:00.900\na&lt;b &amp; c\n", "en VTT < y & son marcas");
  const line = toSrt(say("Kepulauan Afrika Timur berada di Samudra Hindia di lepas pantai timur Afrika dan sekitarnya")).split("\n")[2];
  assert.ok(line.length <= 42 && line.length > 30, line);
});
