// Teletexto, los subtítulos de la televisión europea: una página (la 888, por ejemplo) de filas de 40 letras que se manda entera cada vez que
// cambia. Aquí se hace su pista de MPEG-TS (DVB Teletext), en un archivo que ffmpeg une al vídeo. Normas: EN 300 706 (las páginas) y
// EN 300 472 (cómo van en el flujo de transporte).
import { spellOut } from "./cues.mjs";

/** Letras que caben en una fila: 40 menos las órdenes de altura doble y del recuadro negro. */
const WIDTH = 35;
/** Cómo se reparten aquí los subtítulos en líneas: ver toCues(). */
export const ON_PAGE = { width: WIDTH, rows: 2, spell: spellOut() };
const [ROW, ROW_SHOWN] = [22, 2]; // la última fila, y cuántas ocupa cada una con altura doble

// Los sitios de ASCII que cambian con la lengua, y las letras de cada una (EN 300 706, tabla 36), con sus códigos ISO 639-2. Falta la 6, que
// en unos países es la checa y en otros la turca: esas letras van en los paquetes 26, que se leen igual en todas partes.
const PLACES = [0x23, 0x24, 0x40, 0x5b, 0x5c, 0x5d, 0x5e, 0x5f, 0x60, 0x7b, 0x7c, 0x7d, 0x7e];
const OPTIONS = [
  ["English", 0, "£$@←½→↑#―¼‖¾÷", ["eng"]],
  ["German", 1, "#$§ÄÖÜ^_°äöüß", ["ger", "deu"]],
  ["Swedish/Finnish/Hungarian", 2, "#¤ÉÄÖÅÜ_éäöåü", ["swe", "fin", "hun", "dan", "nor"]],
  ["Italian", 3, "£$é°ç→↑#ùàòèì", ["ita"]],
  ["French", 4, "éïàëêùî#èâôûç", ["fre", "fra"]],
  ["Portuguese/Spanish", 5, "ç$¡áéíóú¿üñèà", ["por", "spa"]],
].map(([name, bits, letters, languages]) => ({ name, bits, languages, codes: new Map([...letters].map((c, i) => [c, PLACES[i]])) }));
/** La tabla G2: lo que se pone encima de una letra con los paquetes 26. */
const G2 = { 0x21: "¡¢£$¥#§¤‘“«←↑→↓°±²³×µ¶·÷’”»¼½¾¿", 0x50: "―¹®©™♪€‰", 0x5c: "⅛⅜⅝⅞ΩÆĐªĦ", 0x66: "ĲĿŁØŒºÞŦŊŉĸæđðħıĳŀłøœßþŧŋ" };
const SIGNS = new Map(Object.entries(G2).flatMap(([from, set]) => [...set].map((c, i) => [c, Number(from) + i])));
/** Acentos que se combinan con una letra: el de Unicode y su modo en el paquete 26. */
const ACCENTS = new Map([..."\u0300\u0301\u0302\u0303\u0304\u0306\u0307\u0308\u0323\u030a\u0327"].map((c, i) => [c, 0x11 + i]).concat([["\u030b", 0x1d], ["\u0328", 0x1e], ["\u030c", 0x1f]]));
const SAME = { "'": "'", "’": "'", "‘": "'", "“": '"', "”": '"', "„": '"', "–": "-", "—": "-", "\u00A0": " " };
/** Lo que ve un televisor que no entiende el paquete 26, cuando la letra no es otra con acento. */
const PLAIN = { "[": "(", "]": ")", "{": "(", "}": ")", "\\": "/", "|": "!", "~": "-", _: "-", "`": "'", "¿": "?", "¡": "!", ß: "s", Æ: "A", æ: "a", Ø: "O", ø: "o", Œ: "O", œ: "o", Ł: "L", ł: "l", Đ: "D", đ: "d", Ð: "D", ð: "d", ı: "i", Þ: "T", þ: "t", "«": '"', "»": '"', "№": "N" };

const odd = (b) => {
  let ones = 0;
  for (let i = 0; i < 7; i++) ones += (b >> i) & 1;
  return ones % 2 ? b : b | 0x80;
};
const HAMMING = [0x15, 0x02, 0x49, 0x5e, 0x64, 0x73, 0x38, 0x2f, 0xd0, 0xc7, 0x8c, 0x9b, 0xa1, 0xb6, 0xfd, 0xea];
export const hamming8 = (n) => HAMMING[n];

/** 18 bits de datos en tres octetos: los de los sitios 1, 2, 4, 8 y 16 hacen impar la suma de los sitios que los llevan en su número. */
export function hamming24(data) {
  let word = 0;
  let k = 0;
  for (let n = 3; n < 24; n++) if (n & (n - 1)) word |= ((data >> k++) & 1) << (n - 1);
  const ones = (mask) => { let sum = 0; for (let n = 1; n <= 24; n++) if (mask(n)) sum += (word >> (n - 1)) & 1; return sum; };
  for (const p of [1, 2, 4, 8, 16]) if (ones((n) => n < 24 && n & p) % 2 === 0) word |= 1 << (p - 1);
  if (ones(() => true) % 2 === 0) word |= 1 << 23;
  return [word & 255, (word >> 8) & 255, (word >> 16) & 255];
}

/** Un número de página: { magazine, page, number }. La revista 8 se escribe 0. */
export function parsePage(text) {
  if (!/^[1-8]\d\d$/.test(String(text))) throw new Error(`the teletext page must be a number between 100 and 899 (888 in many countries), not ${text}`);
  const number = Number(text);
  return { magazine: Math.floor(number / 100) % 8, page: parseInt(String(number % 100).padStart(2, "0"), 16), number };
}

/** Las letras con las que se escriben unos subtítulos: las de su lengua o, si no se sabe, las que tengan más de las que usa el texto. */
export function optionFor(text, language) {
  const own = OPTIONS.find((o) => o.languages.includes(language));
  if (own) return own;
  const count = (o) => [...text].reduce((n, c) => n + (c > "\x7f" && o.codes.has(c)), 0);
  return OPTIONS.reduce((best, o) => (count(o) > count(best) ? o : best));
}

/** Una letra: { code } en la fila y, si a la lengua le falta, { mode, data } con lo que se pone encima. null: el teletexto no la tiene. */
function glyph(c, option) {
  const same = SAME[c] ?? c;
  if (option.codes.has(same)) return { code: option.codes.get(same) };
  const ascii = same.length === 1 && same >= " " && same < "\x7f" ? same.charCodeAt(0) : null;
  if (ascii != null && !PLACES.includes(ascii)) return { code: ascii };
  const over = (like, mode, data) => ({ code: PLACES.includes(like.charCodeAt(0)) ? 0x20 : like.charCodeAt(0), mode, data });
  if (ascii != null && same !== "$") return over(PLAIN[same] ?? " ", 0x10, same === "@" ? 0x2a : ascii);
  const [base, accent, more] = same.normalize("NFD");
  if (accent && !more && /[A-Za-z]/.test(base) && ACCENTS.has(accent)) return over(base, ACCENTS.get(accent), base.charCodeAt(0));
  if (SIGNS.has(same)) return over(PLAIN[same] ?? " ", 0x0f, SIGNS.get(same));
  return null;
}

/** Los paquetes de una página con unas líneas (ninguna: la borra): { packets: [{ row, data }], lost }. Cada uno, 42 octetos. */
export function pagePackets(lines, { magazine, page }, option) {
  const lost = new Set();
  const packet = (row, data) => ({ row, data: Uint8Array.from([hamming8(magazine | ((row & 1) << 3)), hamming8(row >> 1), ...data]) });
  // C4 borra lo que hubiera, C6 dice que son subtítulos y C11 que las páginas van una detrás de otra.
  const header = (number, erase) =>
    packet(0, [number & 15, number >> 4, 0, erase ? 8 : 0, 0, erase ? 8 : 0, 0, 1 | ((option.bits >> 2) << 1) | (((option.bits >> 1) & 1) << 2) | ((option.bits & 1) << 3)].map(hamming8).concat(Array(32).fill(odd(0x20))));
  const over = [];
  const rows = lines.map((text, i) => {
    const row = ROW - (lines.length - 1 - i) * ROW_SHOWN;
    const letters = [...text.normalize("NFC")].slice(0, WIDTH);
    const cells = Array(40).fill(0x20);
    const start = (40 - letters.length - 5) >> 1;
    [0x0d, 0x0b, 0x0b].forEach((b, k) => (cells[start + k] = b));
    let marked = false;
    letters.forEach((c, k) => {
      const g = glyph(c, option);
      if (!g) lost.add(c);
      cells[start + 3 + k] = g?.code ?? 0x3f;
      if (g?.mode == null) return;
      if (!marked) over.push([40 + (row % 24), 0x04, 0]);
      marked = true;
      over.push([start + 3 + k, g.mode, g.data]);
    });
    [0x0a, 0x0a].forEach((b, k) => (cells[start + 3 + letters.length + k] = b));
    return packet(row, cells.map(odd));
  });
  const extra = [];
  for (let i = 0; i * 13 < over.length && i < 15; i++) {
    const some = over.slice(i * 13, (i + 1) * 13);
    while (some.length < 13) some.push([0x3f, 0x1f, 0x7f]);
    extra.push(packet(26, [hamming8(i), ...some.flatMap(([address, mode, data]) => hamming24(address | (mode << 6) | (data << 11)))]));
  }
  return { packets: [header(page, true), ...extra, ...rows, header(0xff, false)], lost: [...lost].sort() };
}

const [PMT_PID, PID] = [0x1000, 0x100];
const mirror = (b) => {
  let r = 0;
  for (let i = 0; i < 8; i++) r |= ((b >> i) & 1) << (7 - i);
  return r;
};

function crc32(bytes) {
  let crc = 0xffffffff;
  for (const b of bytes) {
    crc ^= b << 24;
    for (let i = 0; i < 8; i++) crc = crc & 0x80000000 ? (crc << 1) ^ 0x04c11db7 : crc << 1;
  }
  return [24, 16, 8, 0].map((s) => (crc >>> s) & 255);
}

/** Una tabla de MPEG-TS en su paquete. */
function table(pid, id, number, body) {
  const length = body.length + 9;
  const section = [id, 0xb0 | (length >> 8), length & 255, number >> 8, number & 255, 0xc1, 0, 0, ...body];
  const p = Buffer.alloc(188, 0xff);
  Buffer.from([0x47, 0x40 | (pid >> 8), pid & 255, 0x10, 0, ...section, ...crc32(section)]).copy(p);
  return p;
}

/**
 * La pista de teletexto de unos subtítulos ({ lines, startMs, endMs }), en un MPEG-TS sin nada más: { data, lost }. Empieza con la página
 * vacía en el segundo 0, que además es lo que hace que ffmpeg no mueva las horas al unirla.
 */
export function teletextStream(cues, { page = 888, language }) {
  const where = parsePage(page);
  const option = optionFor(cues.flatMap((c) => c.lines).join(""), language);
  const lost = new Set();
  const code = Buffer.from(language ?? "und").subarray(0, 3);
  const descriptor = [0x56, 5, ...code, (2 << 3) | where.magazine, where.page]; // 2: página de subtítulos
  const out = [table(0, 0, 1, [0, 1, 0xe0 | (PMT_PID >> 8), PMT_PID & 255]), table(PMT_PID, 2, 1, [0xe0 | (PID >> 8), PID & 255, 0xf0, 0, 6, 0xe0 | (PID >> 8), PID & 255, 0xf0, descriptor.length, ...descriptor])];
  let count = 0;
  const send = (lines, ms) => {
    const { packets, lost: missing } = pagePackets(lines, where, option);
    missing.forEach((c) => lost.add(c));
    const units = packets.map((p, i) => Buffer.from([0x03, 0x2c, 0xe0 | (7 + (i % 16)), 0xe4, ...p.data].map((b, k) => (k > 3 ? mirror(b) : b))));
    while ((units.length + 1) % 4) units.push(Buffer.from([0xff, 0x2c, ...Array(44).fill(0xff)]));
    const size = 46 * (units.length + 1);
    const pts = Math.round(ms * 90);
    const head = Buffer.alloc(46, 0xff);
    Buffer.from([0, 0, 1, 0xbd, (size - 6) >> 8, (size - 6) & 255, 0x84, 0x80, 0x24, 0x21 | (Math.floor(pts / 2 ** 30) << 1), (pts >> 22) & 255, 1 | ((pts >> 14) & 0xfe), (pts >> 7) & 255, 1 | ((pts << 1) & 0xfe)]).copy(head);
    head[45] = 0x10;
    const pes = Buffer.concat([head, ...units]);
    for (let i = 0; i < pes.length; i += 184) out.push(Buffer.concat([Buffer.from([0x47, (i ? 0 : 0x40) | (PID >> 8), PID & 255, 0x10 | (count++ & 15)]), pes.subarray(i, i + 184)]));
  };
  if (!(cues[0]?.startMs <= 0)) send([], 0);
  cues.forEach((c, i) => {
    send(c.lines, Math.max(0, c.startMs));
    const next = cues[i + 1];
    if (!next || next.startMs - c.endMs > 40) send([], c.endMs);
  });
  return { data: Buffer.concat(out), lost: [...lost].sort(), option: option.name };
}
