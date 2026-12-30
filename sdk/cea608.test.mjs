import { test } from "node:test";
import assert from "node:assert/strict";
import { schedule, toScc, fromScc, pairsPerFrame, timecode, parseTimecode, ON_AIR, RATE } from "./cea608.mjs";
import { toCues } from "./cues.mjs";

const cue = (startMs, endMs, ...lines) => ({ startMs, endMs, lines });
const hex = (words) => words.map((w) => w.toString(16).padStart(4, "0")).join(" ");
const near = (a, b, by = 1000 / RATE) => assert.ok(Math.abs(a - b) <= by, `${a} is not ${b}`);
const round = (cues) => fromScc(toScc(cues).text);

test("timecode: el de caída salta dos números cada minuto menos los décimos", () => {
  assert.equal(timecode(1799), "00:00:59;29");
  assert.equal(timecode(1800), "00:01:00;02");
  assert.equal(timecode(17982), "00:10:00;00");
  assert.equal(timecode(1800, { drop: false }), "00:01:00:00");
  for (const n of [0, 1799, 1800, 17981, 17982, 17983, 107892]) assert.equal(parseTimecode(timecode(n)).frame, n);
  assert.deepEqual(parseTimecode("01:00:00:00"), { frame: 108000, drop: false });
  assert.throws(() => parseTimecode("1:2"), /timecode/);
});

test("un subtítulo: carga oculta, posición, letras con paridad impar y se enseña a su hora", () => {
  const { words, first } = schedule([cue(2000, 3000, "( horn honking )")]);
  // RCL y ENM dobles, fila 15 columna 8, letras, y EOC doble justo en el fotograma 60
  assert.equal(hex(words.slice(0, words.length - 0)).startsWith("9420 9420 94ae 94ae 94f4 94f4 a820 68ef f26e 2068 ef6e 6be9 6e67 2029 942f 942f"), true, hex(words));
  assert.equal(first + 14, 60);
});

test("se borra a su hora, y no si detrás viene otro seguido", () => {
  const all = (cues) => { const { words, first } = schedule(cues); return words.flatMap((w, i) => (w === 0x942c ? [first + i] : [])); };
  assert.deepEqual(all([cue(2000, 3000, "a")]), [90, 91]);
  assert.deepEqual(all([cue(2000, 3000, "a"), cue(3000, 5000, "b")]), [150, 151]);
});

test("ida y vuelta: líneas, tiempos, letras especiales y repetidas", () => {
  const cues = [
    cue(2000, 4000, "- Where are you?", "- Over here!"),
    cue(4000, 6000, "♪ ♪♪ ½ ¿Qué? ™ à la carte"),
    cue(8000, 9500, "ÀÉÎ Übergröße «ça» — “hi” ‘yo’"),
    cue(10000, 11000, "it's 100% [ok] {no} ~ñ Ñ ç÷ é*"),
  ];
  const back = round(cues);
  assert.deepEqual(back.map((c) => c.text), cues.map((c) => c.lines.join("\n").replace("'", "’")));
  back.forEach((c, i) => (near(c.startMs, cues[i].startMs), near(c.endMs, cues[i].endMs)));
});

test("dos órdenes o letras especiales iguales seguidas no se confunden con la repetición", () => {
  const { words } = schedule([cue(2000, 3000, "♪♪")]);
  const at = words.flatMap((w, i) => (w === 0x9137 ? [i] : []));
  assert.equal(at.length, 4);
  assert.equal(words[at[1] + 1], 0x8080);
});

test("borrar el anterior no parte una orden doble del siguiente", () => {
  for (let end = 3000; end < 4000; end += 33) {
    const cues = [cue(2000, end, "one"), cue(4000, 5000, "♪ Áá Éé Íí Óó", "♪ second ♪ line ♪")];
    const back = round(cues);
    assert.deepEqual(back.map((c) => c.text), cues.map((c) => c.lines.join("\n")), `end ${end}`);
    near(back[0].endMs, end, 70);
    near(back[1].startMs, 4000);
  }
});

test("si no da tiempo a cargarlo sale tarde, y se dice cuánto", () => {
  const { late } = schedule([cue(0, 2000, "A".repeat(32), "B".repeat(32)), cue(2000, 4000, "ok")]);
  assert.equal(late.length, 1);
  assert.ok(late[0].ms > 1000 && late[0].ms < 1600, `${late[0].ms}`);
  assert.deepEqual(schedule([cue(3000, 4000, "ok")]).late, []);
});

test("lo que CEA-608 no tiene se dice, y lo que tiene parecido se cambia", () => {
  const { lost, text } = toScc([cue(2000, 3000, "Łódź 😀 日本")]);
  assert.deepEqual(lost, ["Ł", "ź", "😀", "日", "本"].sort());
  assert.equal(fromScc(text)[0].text, "Lódz ? ??");
  // Las que son dos letras en una se separan antes de repartir las líneas, para que no se salgan.
  const [{ lines }] = toCues([{ text: "Mon cœur… encore une heure, là, Ærø", startMs: 0, endMs: 9 }], ON_AIR);
  assert.deepEqual(lines, ["Mon coeur... encore", "une heure, là, AErø"]);
});

test("fromScc: el ejemplo de la documentación del formato, sin caída", () => {
  const scc = "Scenarist_SCC V1.0\r\n\r\n01:02:53:14\t94ae 94ae 9420 9420 947a 947a 97a2 97a2 a820 68ef f26e 2068 ef6e 6be9 6e67 2029 942c 942c 8080 8080 942f 942f\r\n\r\n01:02:55:14\t942c 942c\r\n\r\n01:03:27:29\t94ae 94ae 9420 9420 94f2 94f2 c845 d92c 2054 c845 5245 ae80 942c 942c 8080 8080 942f 942f\r\n";
  const [a, b] = fromScc(scc);
  assert.equal(a.text, "( horn honking )");
  near(a.startMs, ((62 * 60 + 53) * 30 + 14 + 20) / RATE * 1000, 1);
  near(a.endMs, ((62 * 60 + 55) * 30 + 14) / RATE * 1000, 1);
  assert.equal(b.text, "HEY, THERE.");
  near(fromScc(scc, { start: "01:00:00:00" })[0].startMs, 174307, 5);
  assert.throws(() => fromScc("hello"), /Scenarist_SCC/);
});

test("fromScc: subtítulos que suben línea a línea", () => {
  const w = (s) => s.match(/../gs).map((p) => { const odd = (c) => { let b = c.charCodeAt(0) & 127, n = 0; for (let i = 0; i < 7; i++) n += (b >> i) & 1; return n % 2 ? b : b | 128; }; return ((odd(p[0]) << 8) | odd(p[1])).toString(16); }).join(" ");
  const scc = `Scenarist_SCC V1.0\n\n00:00:01;00\t9425 9425 94ad 94ad 9470 9470 ${w("FIRST LINE")}\n\n00:00:03;00\t9425 9425 94ad 94ad 9470 9470 ${w("SECOND ONE")}\n\n00:00:05;00\t942c 942c\n`;
  const cues = fromScc(scc);
  assert.deepEqual(cues.map((c) => c.text), ["FIRST LINE", "SECOND ONE"]);
  near(cues[0].endMs, cues[1].startMs, 300);
  near(cues[1].endMs, 5000, 40);
});

test("toScc: con el código de tiempo en el que empieza el programa", () => {
  const cues = [cue(2000, 3000, "hi")];
  assert.match(toScc(cues).text, /^Scenarist_SCC V1\.0\n\n00:00:01;\d\d\t9420/);
  assert.match(toScc(cues, { start: "01:00:00;00" }).text, /\n01:00:01;\d\d\t/);
  assert.match(toScc(cues, { start: "01:00:00:00" }).text, /\n01:00:01:\d\d\t/);
});

test("pairsPerFrame: a cualquier velocidad, los mismos pares por segundo y en su sitio", () => {
  const cues = [cue(2000, 3000, "Hello there"), cue(3500, 5000, "Bye")];
  const { words, first } = schedule(cues);
  for (const fps of [10, 23.976, 24, 25, RATE, 30, 50, 2 * RATE, 60]) {
    const times = Array.from({ length: Math.round(6 * fps) }, (_, i) => i / fps);
    const { frames } = pairsPerFrame(cues, times);
    assert.equal(frames.length, times.length);
    const sent = frames.flatMap((pairs, i) => pairs.map((w) => ({ w, t: times[i] })));
    assert.deepEqual(sent.map((s) => s.w).filter((w) => w !== 0x8080), words.filter((w) => w !== 0x8080), `${fps}`);
    const shown = sent.find((s) => s.w === 0x942f);
    near(shown.t * 1000, 2000, 1000 / Math.min(fps, RATE) + 1);
    assert.ok(Math.max(...frames.map((f) => f.length)) <= Math.ceil(RATE / fps) + 0, `${fps}`);
    assert.ok(first > 0 && frames[0].length > 0, `${fps}`); // ffmpeg toma el campo del primer par que ve
  }
});
