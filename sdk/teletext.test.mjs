import { test } from "node:test";
import assert from "node:assert/strict";
import { hamming8, hamming24, pagePackets, teletextStream, parsePage, optionFor } from "./teletext.mjs";

const cue = (startMs, endMs, ...lines) => ({ startMs, endMs, lines });
const flip = (b) => { let r = 0; for (let i = 0; i < 8; i++) r |= ((b >> i) & 1) << (7 - i); return r; };

test("hamming 8/4: los valores de la norma, a distancia 4 entre sí", () => {
  assert.deepEqual([0, 1, 7, 8, 15].map(hamming8), [0x15, 0x02, 0x2f, 0xd0, 0xea]);
  const bits = (n) => n.toString(2).replace(/0/g, "").length;
  for (let a = 0; a < 16; a++) for (let b = 0; b < a; b++) assert.ok(bits(hamming8(a) ^ hamming8(b)) >= 4);
});

test("hamming 24/18: cada grupo de paridad es impar y los datos están en su sitio", () => {
  for (const v of [0, 1, 0x3ffff, 0x2aaaa, 0x12345]) {
    const [a, b, c] = hamming24(v);
    const word = a | (b << 8) | (c << 16);
    const bit = (n) => (word >> (n - 1)) & 1;
    for (const p of [1, 2, 4, 8, 16]) {
      let sum = 0;
      for (let n = 1; n < 24; n++) if (n & p) sum += bit(n);
      assert.equal(sum % 2, 1, `${v} ${p}`);
    }
    let all = 0;
    for (let n = 1; n <= 24; n++) all += bit(n);
    assert.equal(all % 2, 1);
    let data = 0;
    [3, 5, 6, 7, 9, 10, 11, 12, 13, 14, 15, 17, 18, 19, 20, 21, 22, 23].forEach((n, i) => (data |= bit(n) << i));
    assert.equal(data, v);
  }
});

test("parsePage: de la 100 a la 899, sin letras", () => {
  assert.deepEqual(parsePage("888"), { magazine: 0, page: 0x88, number: 888 });
  assert.deepEqual(parsePage(150), { magazine: 1, page: 0x50, number: 150 });
  for (const bad of ["99", "900", "8F8", "abc", ""]) assert.throws(() => parsePage(bad), /100 and 899/);
});

test("optionFor: las letras propias de cada lengua, o las que más textos cubran", () => {
  assert.equal(optionFor("Grüße aus Köln", undefined).name, "German");
  assert.equal(optionFor("¿Qué mañana?", undefined).name, "Portuguese/Spanish");
  assert.equal(optionFor("Selamat pagi", undefined).name, "English");
  assert.equal(optionFor("ok", "fra").name, "French");
  assert.equal(optionFor("Žluťoučký kůň", "cze").name, "English"); // la suya es la turca en otros países
});

test("una página de subtítulos: cabecera, filas de altura doble en recuadro y fin de página", () => {
  const { packets } = pagePackets(["Hello", "there"], parsePage(888), optionFor("", "eng"));
  assert.deepEqual(packets.map((p) => p.row), [0, 20, 22, 0]);
  for (const p of packets) assert.equal(p.data.length, 42);
  const head = packets[0].data;
  assert.deepEqual([...head.slice(0, 4)], [hamming8(0), hamming8(0), hamming8(8), hamming8(8)]); // revista 8, fila 0, página 88
  assert.equal(head[5], hamming8(8)); // C4: borra lo anterior
  assert.equal(head[7], hamming8(8)); // C6: subtítulo
  const row = [...packets[1].data.slice(2)].map((b) => b & 127);
  assert.equal(String.fromCharCode(...row).replace(/[\x00-\x1f]/g, "|").trim(), "|||Hello||");
  assert.deepEqual(row.filter((b) => b < 32), [0x0d, 0x0b, 0x0b, 0x0a, 0x0a]);
  assert.equal(packets.at(-1).data[2], hamming8(15)); // la página FF no existe: solo cierra la anterior
});

test("lo que la lengua no tiene va como mejora, y en los televisores viejos se ve la letra sola", () => {
  const { packets, lost } = pagePackets(["Čau ñu É"], parsePage(888), optionFor("", "eng"));
  assert.deepEqual(packets.map((p) => p.row), [0, 26, 22, 0]);
  assert.match(String.fromCharCode(...[...packets[2].data.slice(2)].map((b) => b & 127)), /Cau nu E/);
  assert.deepEqual(lost, []);
  assert.deepEqual(pagePackets(["日 ok"], parsePage(888), optionFor("", "eng")).lost, ["日"]);
});

test("teletextStream: paquetes de transporte enteros, con la página en la tabla y PES de 184 en 184", () => {
  const { data } = teletextStream([cue(1000, 2000, "Hello")], { page: 888, language: "eng", endMs: 3000 });
  assert.equal(data.length % 188, 0);
  const packets = Array.from({ length: data.length / 188 }, (_, i) => data.subarray(i * 188, (i + 1) * 188));
  for (const p of packets) assert.equal(p[0], 0x47);
  const pmt = packets.find((p) => (((p[1] & 31) << 8) | p[2]) === 0x1000);
  assert.ok(pmt.includes(Buffer.from([0x56, 5, ...Buffer.from("eng"), 0x10, 0x88]))); // subtítulos, revista 8, página 88
  const pes = packets.filter((p) => (((p[1] & 31) << 8) | p[2]) === 0x100 && p[1] & 0x40).map((p) => p.subarray(4));
  assert.deepEqual([...pes[0].subarray(0, 4)], [0, 0, 1, 0xbd]);
  for (const p of pes) {
    assert.equal((p.readUInt16BE(4) + 6) % 184, 0);
    assert.equal(p[8], 0x24);
    assert.equal(p[45], 0x10);
    assert.deepEqual([...p.subarray(46, 48)], [0x03, 0x2c]);
    assert.equal(flip(p[49]), 0x27);
  }
  const pts = pes.map((p) => (((p[9] >> 1) & 7) * 2 ** 30 + (((p.readUInt16BE(10) >> 1) << 15) | (p.readUInt16BE(12) >> 1))) / 90);
  assert.deepEqual(pts.map(Math.round), [0, 1000, 2000]);
});
