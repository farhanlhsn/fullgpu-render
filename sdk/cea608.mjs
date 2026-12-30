// CEA-608, los subtítulos de la televisión de Estados Unidos: pares de octetos, uno por fotograma a 29,97 por segundo, que llevan letras y
// órdenes. Aquí se hacen "pop-on" en el canal CC1: cada uno se carga oculto mientras se ve el anterior y sale entero de golpe. Un .scc es la
// misma lista de pares con sus códigos de tiempo. Los números son los de 47 CFR 15.119 y del formato SCC.

import { spellOut } from "./cues.mjs";

export const RATE = 30000 / 1001;
const WIDTH = 32;
/** Cómo se reparten aquí los subtítulos en líneas: ver toCues(). */
export const ON_AIR = { width: WIDTH, rows: 2, spell: spellOut({ œ: "oe", Œ: "OE", æ: "ae", Æ: "AE" }) };
const NULL = 0x8080;
const [RCL, ENM, EDM, EOC] = [0x1420, 0x142e, 0x142c, 0x142f];
/** Filas 1 a 15: primer octeto de su orden de posición y base del segundo. */
const ROWS = [[0x11, 0x40], [0x11, 0x60], [0x12, 0x40], [0x12, 0x60], [0x15, 0x40], [0x15, 0x60], [0x16, 0x40], [0x16, 0x60], [0x17, 0x40], [0x17, 0x60], [0x10, 0x40], [0x13, 0x40], [0x13, 0x60], [0x14, 0x40], [0x14, 0x60]];

// Las letras de un octeto son las de ASCII salvo estas; las demás son dos octetos, y las de EXTENDED van detrás de una parecida, que borran.
const BASIC = { 0x27: "’", 0x2a: "á", 0x5c: "é", 0x5e: "í", 0x5f: "ó", 0x60: "ú", 0x7b: "ç", 0x7c: "÷", 0x7d: "Ñ", 0x7e: "ñ", 0x7f: "█" };
const SPECIAL = [..."®°½¿™¢£♪à\u00A0èâêîôû"];
const EXTENDED = [[0x12, "ÁÉÓÚÜü‘¡*'—©℠•“”ÀÂÇÈÊËëÎÏïÔÙùÛ«»"], [0x13, "ÃãÍÌìÒòÕõ{}\\^_|~ÄäÖöß¥¤¦ÅåØø┌┐└┘"]];
const ALIKE = { "‘": "'", "“": '"', "”": '"', "«": '"', "»": '"', "—": "-", "•": ".", "*": ".", "©": "c", "℠": "s", "¡": "!", "{": "(", "}": ")", "\\": "/", "^": " ", _: "-", "|": "!", "~": "-", "ß": "s", "¥": "Y", "¤": "o", "¦": "!", "Ø": "O", "ø": "o", "'": "’" };

const TO_CODE = new Map();
for (let b = 0x20; b < 0x80; b++) TO_CODE.set(BASIC[b] ?? String.fromCharCode(b), { byte: b });
SPECIAL.forEach((c, i) => TO_CODE.set(c, { pair: 0x1130 + i }));
for (const [hi, set] of EXTENDED) {
  [...set].forEach((c, i) => {
    const like = ALIKE[c] ?? c.normalize("NFD")[0];
    TO_CODE.set(c, { pair: (hi << 8) | (0x20 + i), like: TO_CODE.get(like)?.byte ?? 0x20 });
  });
}
const FROM_PAIR = new Map([...TO_CODE].flatMap(([c, v]) => (v.pair ? [[v.pair, { c, extended: v.like != null }]] : [])));
const PLAIN = { Ł: "L", ł: "l", Đ: "D", đ: "d", ı: "i", "\u2010": "-", "\u2011": "-", "\u2212": "-", "′": "'", "″": '"' };
// El apóstrofo recto existe como letra extendida, pero el de siempre se ve bien en cualquier televisor.
TO_CODE.set("'", TO_CODE.get("’"));
TO_CODE.set("–", TO_CODE.get("—"));

const odd = (b) => {
  let ones = 0;
  for (let i = 0; i < 7; i++) ones += (b >> i) & 1;
  return ones % 2 ? b : b | 0x80;
};
const parity = (w) => (odd(w >> 8) << 8) | odd(w & 0x7f);
const isCommand = (w) => (w & 0x7000) === 0x1000;

/** Lo que hay que mandar para una línea: órdenes (que van dobles, por si se pierde una) y pares de letras. */
function spell(text, lost) {
  const out = [];
  let half = null;
  const flush = () => half != null && (out.push([half << 8]), (half = null));
  const put = (b) => (half == null ? (half = b) : (out.push([(half << 8) | b]), (half = null)));
  for (let c of [...text.normalize("NFC")]) {
    let code = TO_CODE.get(c);
    if (!code) {
      lost.add(c);
      code = TO_CODE.get(PLAIN[c] ?? c.normalize("NFD")[0]) ?? TO_CODE.get("?");
    }
    if (code.byte != null) {
      put(code.byte);
      continue;
    }
    if (code.like != null) put(code.like);
    flush();
    // Dos iguales seguidas parecerían la repetición de la primera.
    if (out.at(-1)?.[0] === code.pair) out.push([0]);
    out.push([code.pair, code.pair]);
  }
  flush();
  return out;
}

function load(lines, lost) {
  const out = [[RCL, RCL], [ENM, ENM]];
  lines.forEach((text, i) => {
    const [hi, base] = ROWS[ROWS.length - lines.length + i];
    const column = Math.max(0, (WIDTH - [...text].length) >> 1);
    const place = (hi << 8) | (base + 0x10 + (column >> 2) * 2);
    out.push([place, place]);
    if (column % 4) out.push([0x1720 + (column % 4), 0x1720 + (column % 4)]);
    out.push(...spell(text, lost));
  });
  return out;
}

/**
 * Los pares de unos subtítulos ({ lines, startMs, endMs }), uno por hueco de 1/29,97 s desde el hueco `first`: { words, first, late, lost }.
 * Cada uno se carga justo antes de verse. `late`: los que salen después de su hora porque no da tiempo a mandarlos.
 */
export function schedule(cues) {
  const slots = new Map();
  const late = [];
  const lost = new Set();
  const free = (at, n) => { for (let i = 0; i < n; i++) if (slots.has(at + i)) return false; return true; };
  const put = (at, unit) => unit.forEach((w, i) => slots.set(at + i, parity(w)));
  let ready = 0; // primer hueco en el que se puede empezar a cargar
  cues.forEach((c, i) => {
    const units = load(c.lines, lost);
    const wanted = Math.round((c.startMs / 1000) * RATE);
    // Hacia atrás desde su hora, sin pisar la orden que borra el anterior ni partir las dobles...
    let at = wanted;
    const places = [];
    for (const u of units.toReversed()) {
      do at--; while (at >= ready && !free(at - u.length + 1, u.length));
      at -= u.length - 1;
      places.unshift(at);
    }
    let shown = wanted;
    if (at < ready) {
      // ...y si no cabe, hacia delante desde que se puede: sale tarde.
      at = ready;
      for (const [k, u] of units.entries()) {
        while (!free(at, u.length)) at++;
        places[k] = at;
        at += u.length;
      }
      while (!free(at, 2)) at++;
      shown = at;
      late.push({ index: i, ms: Math.round(((shown - wanted) * 1000) / RATE) });
    }
    units.forEach((u, k) => put(places[k], u));
    put(shown, [EOC, EOC]);
    ready = shown + 2;
    const next = cues[i + 1];
    const end = Math.max(ready, Math.round((c.endMs / 1000) * RATE));
    if (!next || Math.round((next.startMs / 1000) * RATE) - end >= 2) put(end, [EDM, EDM]);
  });
  const used = [...slots.keys()];
  const first = used.reduce((a, b) => Math.min(a, b), Infinity);
  const last = used.reduce((a, b) => Math.max(a, b), -1);
  return { words: Array.from({ length: Math.max(0, last - first + 1) }, (_, i) => slots.get(first + i) ?? NULL), first: used.length ? first : 0, late, lost: [...lost].sort() };
}

/** Los pares que lleva cada fotograma de un vídeo cuyos fotogramas empiezan en `times` (segundos): { frames, late, lost }. */
export function pairsPerFrame(cues, times) {
  const { words, first, late, lost } = schedule(cues);
  let slot = 0;
  // Los huecos que empiezan antes de `t`: así el primer fotograma siempre lleva un par, que es donde ffmpeg mira de qué campo son los subtítulos.
  // Con un pelo de margen, porque 1/29,97 en coma flotante no da siempre un entero.
  const until = (t) => Math.ceil(t * RATE - 0.01);
  const step = times.length > 1 ? (times.at(-1) - times[0]) / (times.length - 1) : 1 / RATE;
  const frames = times.map((t, i) => {
    const pairs = [];
    for (const end = until(times[i + 1] ?? t + step); slot < end; slot++) pairs.push(words[slot - first] ?? NULL);
    return pairs;
  });
  return { frames, late, lost };
}

/** El código de tiempo del fotograma `frame` a 29,97. Con caída ("00:00:00;00") va con el reloj; sin ella se retrasa 3,6 s por hora. */
export function timecode(frame, { drop = true } = {}) {
  let n = frame;
  if (drop) {
    const [tens, rest] = [Math.floor(n / 17982), n % 17982];
    n += 18 * tens + 2 * Math.max(0, Math.floor((rest - 2) / 1798));
  }
  const two = (v) => String(Math.floor(v)).padStart(2, "0");
  return `${two(n / 108000)}:${two((n / 1800) % 60)}:${two((n / 30) % 60)}${drop ? ";" : ":"}${two(n % 30)}`;
}

export function parseTimecode(text) {
  const m = /^(\d{1,2}):(\d{2}):(\d{2})([:;.,])(\d{2})$/.exec(String(text).trim());
  if (!m || Number(m[5]) > 29) throw new Error(`${text} is not a timecode like 01:00:00;00 (with ; for drop-frame, or : without it)`);
  const minutes = Number(m[1]) * 60 + Number(m[2]);
  const drop = m[4] !== ":";
  return { frame: (minutes * 60 + Number(m[3])) * 30 + Number(m[5]) - (drop ? 2 * (minutes - Math.floor(minutes / 10)) : 0), drop };
}

/** Un archivo .scc: { text, late, lost }. `start`: el código de tiempo del primer fotograma del vídeo, y con él si es con caída o no. */
export function toScc(cues, { start = "00:00:00;00" } = {}) {
  const { words, first, late, lost } = schedule(cues);
  const { frame, drop } = parseTimecode(start);
  const rows = [];
  let row = null;
  let blank = 0;
  words.forEach((w, i) => {
    if (w === NULL) return blank++;
    if (!row || blank > 8) rows.push((row = { at: first + i, words: [] }));
    else for (; blank; blank--) row.words.push(NULL);
    blank = 0;
    row.words.push(w);
  });
  const lines = rows.map((r) => `${timecode(frame + r.at, { drop })}\t${r.words.map((w) => w.toString(16).padStart(4, "0")).join(" ")}\n\n`);
  return { text: `Scenarist_SCC V1.0\n\n${lines.join("")}`, late, lost };
}

/** Los avisos de unos subtítulos ya hechos: los que salen tarde y las letras que faltan. */
export function complaints({ late = [], lost }, what = "CEA-608") {
  const warnings = [];
  const worst = Math.max(0, ...late.map((l) => l.ms));
  if (worst > 150) warnings.push(`${late.length} caption${late.length > 1 ? "s appear" : " appears"} late, up to ${(worst / 1000).toFixed(1)} s: ${what} sends about 60 letters per second, and only while the one before is on screen`);
  if (lost.length) warnings.push(`${what} does not have these characters, so the closest ones are shown, or ? if there is none: ${lost.slice(0, 12).join(" ")}${lost.length > 12 ? "..." : ""}`);
  return warnings;
}

/** La memoria de un descodificador: 15 filas de 32 letras. */
const blankScreen = () => new Map();
const textOf = (screen) => [...screen].sort(([a], [b]) => a - b).map(([, cells]) => Array.from(cells, (c) => c ?? " ").join("").replace(/\u00A0/g, " ").trim()).filter(Boolean).join("\n");

/**
 * Lo que un televisor enseña con unos pares: `sent` es [{ word, ms }] y sale [{ text, startMs, endMs }]. Vale para los subtítulos que salen
 * de golpe (pop-on), los que se van escribiendo (paint-on) y los que suben línea a línea (roll-up), en el canal CC1. `tail`: lo que dura el
 * último, si nadie lo borra, desde el último par.
 */
export function decode(sent, { tail = 2000 } = {}) {
  const cues = [];
  let [shown, hidden] = [blankScreen(), blankScreen()];
  let mode = null;
  let [row, column] = [15, 0];
  let before = null; // la última orden, para no hacer caso a su repetición
  let mine = true; // si lo que llega es de CC1: CC2 va en el mismo campo
  let since = null; // desde cuándo se ve lo que hay
  const screen = () => (mode === "pop" ? hidden : shown);
  const close = (ms) => {
    const text = textOf(shown);
    if (text && since != null && ms > since) cues.push({ text, startMs: since, endMs: ms });
    since = null;
  };
  const write = (c, ms) => {
    if (!mode) return;
    const s = screen();
    if (!s.has(row)) s.set(row, []);
    s.get(row)[column++] = c; // un televisor apretaría en la última columna lo que se sale: aquí interesa el texto entero
    if (mode !== "pop") since ??= ms;
  };
  const last = sent.at(-1)?.ms ?? 0;
  for (const { word, ms } of sent) {
    const w = word & 0x7f7f;
    if (!isCommand(w)) {
      before = null;
      if (mine) for (const b of [w >> 8, w & 0x7f]) if (b >= 0x20) write(BASIC[b] ?? String.fromCharCode(b), ms);
      continue;
    }
    if (w === before) {
      before = null;
      continue;
    }
    before = w;
    mine = !(w & 0x0800);
    if (!mine) continue;
    const [hi, lo] = [w >> 8, w & 0x7f];
    const special = FROM_PAIR.get(w);
    if (special) {
      if (special.extended && column) column--;
      write(special.c, ms);
    } else if (lo >= 0x40) {
      const r = ROWS.findIndex(([h, base]) => h === hi && base === (hi === 0x10 ? 0x40 : lo & 0x60)) + 1;
      if (mode === "roll" && r && r !== row) {
        if (shown.has(row)) (shown.set(r, shown.get(row)), shown.delete(row));
      }
      if (r) row = r;
      column = lo & 0x10 ? ((lo & 0x0e) >> 1) * 4 : 0;
    } else if (hi === 0x17 && lo >= 0x21 && lo <= 0x23) column = Math.min(column + lo - 0x20, WIDTH - 1);
    else if (hi === 0x11 && lo >= 0x20 && lo < 0x30) write(" ", ms); // un cambio de color o de cursiva ocupa un espacio
    else if (hi === 0x14) {
      if (w === RCL) mode = "pop";
      else if (w === ENM) hidden = blankScreen();
      else if (w === EDM) (close(ms), (shown = blankScreen()));
      else if (w === EOC) {
        close(ms);
        [shown, hidden, mode] = [hidden, shown, "pop"];
        since = ms;
      } else if (lo === 0x29) {
        if (mode !== "paint") (close(ms), (shown = blankScreen()));
        mode = "paint";
      } else if (lo >= 0x25 && lo <= 0x27) {
        if (mode !== "roll") (close(ms), (shown = blankScreen()), (row = 15));
        mode = "roll";
      } else if (lo === 0x2d && mode === "roll") {
        close(ms);
        shown = blankScreen();
        column = 0;
      } else if (lo === 0x21 && column) screen().get(row)?.splice(--column, 1);
      else if (lo === 0x24) screen().get(row)?.splice(column);
    }
  }
  close(last + tail); // lo que nadie borra se queda un par de segundos
  return cues;
}

/** Los subtítulos de un .scc: [{ text, startMs, endMs }]. `start`: el código de tiempo en el que empieza el vídeo. */
export function fromScc(text, { start } = {}) {
  if (!/^\uFEFF?Scenarist_SCC V1\.0/.test(text)) throw new Error("it does not start with Scenarist_SCC V1.0");
  const zero = start == null ? 0 : parseTimecode(start).frame;
  const sent = [];
  for (const line of text.split(/\r\n|\r|\n/).slice(1)) {
    const m = /^\s*(\d{1,2}:\d{2}:\d{2}[:;.,]\d{2})\s+(.*)$/.exec(line);
    if (!m) continue;
    const { frame } = parseTimecode(m[1]);
    m[2].trim().split(/\s+/).forEach((h, i) => /^[0-9a-f]{4}$/i.test(h) && sent.push({ word: parseInt(h, 16), ms: ((frame - zero + i) * 1000) / RATE }));
  }
  const cues = decode(sent).filter((c) => c.endMs > 0).map((c) => ({ text: c.text, startMs: Math.max(0, Math.round(c.startMs)), endMs: Math.round(c.endMs) }));
  if (!cues.length) throw new Error("it has no captions in CC1");
  return cues;
}
