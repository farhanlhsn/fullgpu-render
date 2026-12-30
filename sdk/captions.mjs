// Subtítulos: las palabras con su tiempo que da transcribe() (el Caption[] de @remotion/captions: { text, startMs, endMs... }, con el
// espacio de delante dentro del texto) repartidas en páginas para dibujarlas, y los archivos .srt y .vtt.

const DEFAULTS = { maxWords: 6, maxChars: 42, maxGapMs: 600 };
// Un punto acaba frase aunque detrás se cierren comillas o paréntesis; en chino y japonés, los suyos.
const ENDS_SENTENCE = /[.!?…。！？]["'”’»)\]]*$/;
const TITLE = /(?:^|[\s"'“‘«([])(?:Drs?|Dra|Prof|Ir|Mrs?|Ms|Sra?|St|\p{Lu})\.$/u;
/** Si un texto acaba con el final de una frase: el punto de un título (Dr.) o de una inicial no lo es. */
export const endsSentence = (text) => ENDS_SENTENCE.test(text) && !TITLE.test(text);

const ENDS_CLAUSE = /[,;:、，；：]["'”’»)\]]*$/;

const pageOf = (words) => ({ text: words.map((w) => w.text).join(""), startMs: words[0].startMs, endMs: words.at(-1).endMs, words });

/** Las palabras que siguen a la última coma pasan a la página de la que no cabe, si la que queda no se vacía. null: no hay dónde partir. */
function splitAtComma({ text, words }) {
  const i = words.findLastIndex((w, k) => k < words.length - 1 && ENDS_CLAUSE.test(w.text));
  if (i < 0) return null;
  const head = pageOf(words.slice(0, i + 1));
  if (head.text.length < text.length * 0.4) return null;
  const [first, ...rest] = words.slice(i + 1);
  return [head, pageOf([{ ...first, text: first.text.trimStart() }, ...rest])];
}

/**
 * Las palabras repartidas en páginas: una nueva al acabar una frase, tras un silencio de más de `maxGapMs` o cuando no caben
 * `maxWords` palabras o `maxChars` letras (mejor detrás de una coma, si la hay). Cada página: { text, startMs, endMs, words: [{ text, startMs, endMs }] }. Se ve hasta que
 * empieza la siguiente, para que no parpadee, salvo que haya un silencio largo.
 */
export function captionPages(captions, options = {}) {
  const o = { ...DEFAULTS, ...options };
  for (const [name, v] of Object.entries(o)) {
    if (!(name in DEFAULTS)) throw new Error(`captionPages: unknown option ${name} (it takes ${Object.keys(DEFAULTS).join(", ")})`);
    if (!(typeof v === "number" && v > 0)) throw new Error(`captionPages: ${name} must be a number above 0`);
  }
  const fits = (p, text) => p.words.length < o.maxWords && (p.text + text).length <= o.maxChars;
  const pages = [];
  let page = null;
  for (const { text, startMs, endMs, pageBreakAfter } of captions) {
    if (page && startMs - page.endMs > o.maxGapMs) page = null;
    if (page && !fits(page, text)) {
      const parts = splitAtComma(page);
      if (parts) pages.splice(-1, 1, ...parts);
      page = parts && fits(parts[1], text) ? parts[1] : null;
    }
    if (!page) pages.push((page = { text: "", startMs, endMs, words: [] }));
    const own = page.words.length ? text : text.trimStart();
    page.words.push({ text: own, startMs, endMs });
    page.text += own;
    page.endMs = endMs;
    if (pageBreakAfter || endsSentence(text)) page = null;
  }
  for (const [i, p] of pages.entries()) {
    const next = pages[i + 1];
    if (next && next.startMs - p.endMs <= o.maxGapMs) p.endMs = next.startMs;
  }
  return pages;
}

function clock(ms, comma) {
  const part = (n, size = 2) => String(Math.floor(n)).padStart(size, "0");
  return `${part(ms / 36e5)}:${part((ms / 6e4) % 60)}:${part((ms / 1000) % 60)}${comma}${part(ms % 1000, 3)}`;
}

/** Una línea de hasta 42 letras cada vez, que es lo que se lee cómodo; los que vienen de un archivo (cues.mjs) se quedan como estaban. */
const lines = (captions) => (captions.every((c) => c.pageBreakAfter) ? captions : captionPages(captions, { maxWords: Infinity }));

export const toSrt = (captions) =>
  lines(captions).map((p, i) => `${i + 1}\n${clock(p.startMs, ",")} --> ${clock(p.endMs, ",")}\n${p.text}\n`).join("\n");

export const toVtt = (captions) =>
  `WEBVTT\n\n${lines(captions).map((p) => `${clock(p.startMs, ".")} --> ${clock(p.endMs, ".")}\n${p.text.replace(/&/g, "&amp;").replace(/</g, "&lt;")}\n`).join("\n")}`;
