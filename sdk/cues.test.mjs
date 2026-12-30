import { test } from "node:test";
import assert from "node:assert/strict";
import { parseSrt, parseVtt, toCues, wrap, cutCues } from "./cues.mjs";
import { captionPages, toSrt } from "./captions.mjs";

const cue = (text, startMs, endMs) => ({ text, startMs, endMs });
const plain = (captions) => captions.map(({ text, startMs, endMs }) => ({ text, startMs, endMs }));

test("wrap: el menor número de líneas y que salgan parejas", () => {
  assert.deepEqual(wrap("Hello there", 32), ["Hello there"]);
  assert.deepEqual(wrap("The quick brown fox jumps over the lazy dog", 32), ["The quick brown fox", "jumps over the lazy dog"]);
  assert.deepEqual(wrap("", 32), []);
});

test("wrap: una palabra más larga que la línea se parte", () => {
  assert.deepEqual(wrap("a" + "b".repeat(40), 32), ["a" + "b".repeat(31), "b".repeat(9)]);
});

test("parseSrt: con BOM, CRLF, etiquetas y varias líneas", () => {
  const srt = "\uFEFF1\r\n00:00:01,500 --> 00:00:03,000\r\n<i>Hello</i>\r\n{\\an8}there\r\n\r\n2\r\n01:00:00,000 --> 01:00:01.250 X1:40\r\n5 < 6 & 7\r\n";
  assert.deepEqual(plain(parseSrt(srt)), [cue("Hello\nthere", 1500, 3000), cue("5 < 6 & 7", 3600000, 3601250)]);
});

test("parseVtt: sin horas, con ajustes, notas, estilos, voces y entidades", () => {
  const vtt = "WEBVTT - title\nKind: captions\n\nNOTE one\ntwo\n\nSTYLE\n::cue { color: red }\n\nintro\n00:01.000 --> 00:02.500 line:0 align:start\n<v Ana>Hi <c.loud>there</c></v> &amp; &lt;you&gt;\n\n01:00:03.000 --> 01:00:04.000\nBye<01:00:03.500><c> now</c>\n";
  assert.deepEqual(plain(parseVtt(vtt)), [cue("Hi there & <you>", 1000, 2500), cue("Bye now", 3603000, 3604000)]);
});

test("un archivo sin subtítulos lo dice", () => {
  assert.throws(() => parseSrt("hello"), /no captions/);
  assert.throws(() => parseVtt("1\n00:00:01,000 --> 00:00:02,000\nhi"), /WEBVTT/);
});

test("los de un archivo siguen siendo uno por página, con sus tiempos", () => {
  const captions = parseSrt("1\n00:00:01,000 --> 00:00:02,000\nOne\n\n2\n00:00:02,200 --> 00:00:03,000\ntwo and three\n");
  assert.deepEqual(captionPages(captions).map((p) => p.text), ["One", "two and three"]);
  assert.match(toSrt(captions), /00:00:01,000 --> 00:00:02,000\nOne\n\n2\n00:00:02,200 --> 00:00:03,000\ntwo and three/);
});

test("toCues: las palabras de una transcripción, en dos líneas como mucho y sin pasar de la anchura", () => {
  const words = "This is a rather long sentence that somebody says without ever stopping to breathe at all, really.".split(" ").map((w, i) => ({ text: (i ? " " : "") + w, startMs: i * 300, endMs: i * 300 + 280 }));
  const cues = toCues(words, { width: 32, rows: 2 });
  assert.ok(cues.length >= 2);
  for (const c of cues) {
    assert.ok(c.lines.length <= 2, c.lines.join("|"));
    for (const l of c.lines) assert.ok(l.length <= 32, l);
  }
  assert.equal(cues.flatMap((c) => c.lines).join(" "), "This is a rather long sentence that somebody says without ever stopping to breathe at all, really.");
  assert.equal(cues[0].startMs, 0);
});

test("toCues: respeta las líneas de un archivo si caben y las rehace si no", () => {
  const [a, b] = toCues(parseSrt("1\n00:00:01,000 --> 00:00:02,000\n- Hi.\n- Hello.\n\n2\n00:00:03,000 --> 00:00:04,000\nThis line does not fit in thirty-two\nletters\n"), { width: 32, rows: 2 });
  assert.deepEqual(a.lines, ["- Hi.", "- Hello."]);
  assert.deepEqual(b.lines, ["This line does not fit", "in thirty-two letters"]);
});

test("toCues: uno que no cabe entero sale en varios, cada uno con su parte del tiempo", () => {
  const text = "one two three four five six seven eight nine ten eleven twelve thirteen fourteen fifteen sixteen";
  const cues = toCues([{ text, startMs: 0, endMs: 4000, pageBreakAfter: true }], { width: 20, rows: 2 });
  assert.equal(cues.flatMap((c) => c.lines).join(" "), text);
  assert.ok(cues.length >= 3);
  assert.equal(cues[0].startMs, 0);
  assert.equal(cues.at(-1).endMs, 4000);
  for (let i = 1; i < cues.length; i++) assert.equal(cues[i].startMs, cues[i - 1].endMs);
});

test("cutCues: de los trozos que se renderizan, seguidos y cortados por los bordes", () => {
  const cues = [cue("a", 0, 1000), cue("b", 1500, 2500), cue("c", 4000, 6000)].map((c) => ({ ...c, lines: [c.text] }));
  const cut = cutCues(cues, [[30, 59], [135, 149]], 30); // segundos 1-2 y 4,5-5
  assert.deepEqual(plain(cut), [cue("b", 500, 1000), cue("c", 1000, 1500)]);
});
