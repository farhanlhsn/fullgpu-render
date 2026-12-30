// Subtítulos de archivos (.srt, .vtt) y su reparto en líneas de anchura fija, que es como los quieren los de televisión (cea608.mjs,
// teletext.mjs). Los leídos son un Caption[] con uno por subtítulo, en lugar de uno por palabra: `pageBreakAfter` los deja en su página.
import { captionPages } from "./captions.mjs";

export const caption = (text, startMs, endMs) => ({ text, startMs, endMs, timestampMs: null, confidence: null, pageBreakAfter: true });

const TIME = /(?:(\d+):)?(\d{1,2}):(\d{2})[,.](\d{1,3})/;
const TIMING = new RegExp(`^\\s*${TIME.source}\\s*-->\\s*${TIME.source}`);
const ms = ([h, m, s, f]) => ((Number(h ?? 0) * 60 + Number(m)) * 60 + Number(s)) * 1000 + Number(f.padEnd(3, "0"));

function parse(text, clean) {
  const lines = text.split(/\r\n|\r|\n/);
  const found = [];
  for (let i = 0; i < lines.length; i++) {
    const m = TIMING.exec(lines[i]);
    if (!m) continue;
    const said = [];
    while (i + 1 < lines.length && lines[i + 1].trim()) said.push(lines[++i]);
    const all = clean(said.join("\n")).split("\n").map((l) => l.trim()).filter(Boolean).join("\n");
    const [start, end] = [ms(m.slice(1, 5)), ms(m.slice(5, 9))];
    if (all && end > start) found.push(caption(all, start, end));
  }
  if (!found.length) throw new Error("it has no captions");
  return found.sort((a, b) => a.startMs - b.startMs);
}

export const parseSrt = (text) => parse(text, (t) => t.replace(/<\/?(?:i|b|u|s|font)\b[^>]*>/gi, "").replace(/\{\\[^}]*\}/g, ""));

const ENTITIES = { amp: "&", lt: "<", gt: ">", nbsp: " ", quot: '"', lrm: "", rlm: "" };
export function parseVtt(text) {
  if (!/^\uFEFF?WEBVTT(?:\s|$)/.test(text)) throw new Error("it does not start with WEBVTT");
  return parse(text, (t) => t.replace(/<[^>]*>/g, "").replace(/&(?:#(\d+)|(\w+));/g, (all, n, name) => (n ? String.fromCodePoint(Number(n)) : (ENTITIES[name] ?? all))));
}

/** El texto en líneas de hasta `width` letras: las menos posibles y, con ese número, lo más parejas que salgan. */
export function wrap(text, width) {
  const words = text.split(/\s+/).filter(Boolean).flatMap((w) => {
    const letters = [...w];
    return Array.from({ length: Math.ceil(letters.length / width) }, (_, i) => letters.slice(i * width, (i + 1) * width).join(""));
  });
  const size = (s) => [...s].length;
  const fill = (limit) => {
    const lines = [];
    for (const w of words) {
      const last = lines.at(-1);
      if (last != null && size(last) + 1 + size(w) <= limit) lines[lines.length - 1] = `${last} ${w}`;
      else lines.push(w);
    }
    return lines;
  };
  const fewest = fill(width);
  for (let limit = Math.max(0, ...words.map(size)); limit < width; limit++) {
    const lines = fill(limit);
    if (lines.length === fewest.length) return lines;
  }
  return fewest;
}

/** Los puntos suspensivos y otras letras que son varias en una no están en los juegos de la televisión: `also` son las que además faltan en uno. */
export const spellOut = (also = {}) => {
  const all = { "…": "...", ...also };
  return (text) => text.normalize("NFC").replace(new RegExp(`[${Object.keys(all).join("")}]`, "g"), (c) => all[c]);
};

/**
 * Los subtítulos en `rows` líneas de hasta `width` letras: [{ lines, startMs, endMs }]. Los de un archivo conservan sus líneas si caben, y el
 * que no cabe entero sale en varios, cada uno con la parte del tiempo que le toca por sus letras. `spell`: cómo se escriben sus textos, antes
 * de repartirlos.
 */
export function toCues(captions, { width, rows, spell = (text) => text }) {
  captions = captions.map((c) => ({ ...c, text: spell(c.text) }));
  const own = captions.every((c) => c.pageBreakAfter);
  const pages = own ? captions : captionPages(captions, { maxWords: Infinity, maxChars: width * rows - (width >> 1) });
  return pages.flatMap(({ text, startMs, endMs }) => {
    const given = text.split("\n").map((l) => l.trim()).filter(Boolean);
    const lines = given.length <= rows && given.every((l) => [...l].length <= width) ? given : wrap(text, width);
    if (!lines.length) return [];
    const parts = Array.from({ length: Math.ceil(lines.length / rows) }, (_, i) => lines.slice(i * rows, (i + 1) * rows));
    const letters = parts.map((p) => p.join("").length);
    const total = letters.reduce((a, b) => a + b);
    let before = 0;
    const at = () => Math.round(startMs + ((endMs - startMs) * before) / total);
    return parts.map((p, i) => {
      const from = at();
      before += letters[i];
      return { lines: p, startMs: from, endMs: at() };
    });
  });
}

/** Los subtítulos de los trozos [primero, último] que se renderizan, puestos seguidos: con --frames el vídeo empieza en otro sitio. */
export function cutCues(cues, spans, fps) {
  let done = 0;
  return spans.flatMap(([first, last]) => {
    const [from, to] = [(first / fps) * 1000, ((last + 1) / fps) * 1000];
    const by = done - from;
    done += to - from;
    return cues.filter((c) => c.endMs > from && c.startMs < to).map((c) => ({ ...c, startMs: Math.max(c.startMs, from) + by, endMs: Math.min(c.endMs, to) + by }));
  });
}
