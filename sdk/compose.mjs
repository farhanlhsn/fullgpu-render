// SDK de composición: describe un vídeo como una función fotograma -> nodos (como un componente de Remotion) y lo
// compila al formato del motor nativo (textos, imágenes, flujos de vídeo y lista de dibujo por fotograma).
//
//   export default composition({ width: 1920, height: 1080, fps: 30, durationInFrames: 150 }, ({ frame }) => [
//     rect({ x: 0, y: 0, width: 1920, height: 1080, gradient: { from: "#0b1020", to: "#1d3a8a", angle: 135 } }),
//     text({ text: "Hola", x: 960, y: 540, size: 120, opacity: interpolate(frame, [0, 20], [0, 1]) }),
//   ]);
import { execFileSync } from "node:child_process";
import { parseColor } from "./animation.mjs";

export const composition = (config, render) => ({ fps: 30, background: "#000000", ...config, render });

/**
 * Rectángulo redondeado: { x, y, width, height, radius, color | gradient: { from, to, angle }, shadow: { y, blur, color, clip },
 * border: { width, color }, opacity }. Con border y sin color ni degradado solo se pinta el borde.
 */
export const rect = (props) => ({ type: "rect", ...props });
/**
 * Texto centrado en (x, y): { text, x, y, size, weight, color, font, align: "center" | "left", maxWidth, anchor: "center" | "bottom",
 * background, scale, opacity, lineHeight (px, o "normal": la de la fuente), textAlign (líneas partidas: "left" | "center" | "right"),
 * italic, letterSpacing (px) }. `text` también puede ser una lista de trozos, cada uno un string o { text, ...estilo propio }
 * con size, weight, color, font, italic, letterSpacing, lineHeight y opacity: ["Uno ", { text: "dos", color: "#f00" }].
 * Un trozo con x, y (desplazamiento), scale, rotate o blur se dibuja aparte, en su sitio de la línea y en torno a su centro:
 * animarlo no mueve a los demás ni crea textos nuevos. No se parte entre líneas, y compile() necesita `measure`.
 */
export const text = (props) => ({ type: "text", ...props });
/** Imagen: { src, x, y, width, height, radius, opacity } */
export const image = (props) => ({ type: "image", ...props });
/**
 * Vídeo: { src, x, y, width, height, radius, from, durationInFrames, startFrom (s), playbackRate, fit: "cover" | "contain" | "fill",
 * opacity }. Con volume (1 = el del archivo) se oye también su sonido, si lo tiene; admite preservePitch, como audio.
 */
export const video = (props) => ({ type: "video", ...props });
/**
 * Audio: { src, from, startFrom (s), durationInSeconds, volume, playbackRate, preservePitch }. volume (1 = el del archivo) se lee
 * en cada fotograma: interpolate(frame, ...) hace un fundido. preservePitch: false cambia el tono con la velocidad, como una cinta.
 */
export const audio = (props) => ({ type: "audio", ...props });
/**
 * Grupo: desplaza ({ x, y }), escala y gira desde su origen ({ scale, rotate: grados en sentido horario }) y multiplica la
 * opacidad de sus hijos. blur (px, como `filter: blur()` de CSS) los difumina juntos, como una sola capa.
 * rect, text, image y video también aceptan rotate (en torno a su centro; text, en torno a su punto) y blur.
 */
export const group = (props, children) => ({ type: "group", ...props, children });
/** Tramo de tiempo: `render(frameLocal)` solo se llama entre `from` y `from + durationInFrames`. */
export const sequence = ({ from = 0, durationInFrames = Infinity }, render) => ({ type: "sequence", from, durationInFrames, render });

const rgba = (css) => {
  const [r, g, b, a] = parseColor(css);
  return [r / 255, g / 255, b / 255, a];
};
const hex = (css) => "#" + parseColor(css).slice(0, 3).map((v) => Math.round(v).toString(16).padStart(2, "0")).join("");

/** Carácter que ocupa el sitio de una caja en una línea de texto; permite partir la línea antes y después, como CSS. */
export const HOLE = "\uFFFC";

/** Trozo de un texto con estilos -> tramo del motor, solo con lo que cambia respecto al texto. */
function textSpan(piece) {
  if (typeof piece !== "object") return { text: String(piece) };
  const span = { text: String(piece.text ?? "") };
  if (piece.size != null) span.fontSize = piece.size;
  const alpha = (piece.color == null ? 1 : parseColor(piece.color)[3]) * (piece.opacity ?? 1);
  if (piece.color != null) span.color = hex(piece.color);
  if (alpha !== 1) span.opacity = alpha;
  for (const k of ["weight", "font", "italic", "letterSpacing"]) if (piece[k] != null) span[k] = piece[k];
  if (piece.lineHeight != null && piece.lineHeight !== "normal") span.lineHeight = piece.lineHeight;
  if (piece.box) span.box = piece.box; // hueco [ancho, alto, línea base] para algo que se dibuja aparte
  return span;
}

/** Texto del SDK -> TextSpec del motor. Los campos opcionales solo se escriben si se usan. */
export function textSpec(node) {
  // En una lista, como React: null, false, true y "" no pintan nada.
  const pieces = Array.isArray(node.text) ? node.text.filter((p) => p != null && typeof p !== "boolean" && p !== "") : [String(node.text)];
  const spans = pieces.map(textSpan);
  const spec = { text: spans.map((s) => s.text).join(""), fontSize: node.size ?? 48, color: hex(node.color ?? "#ffffff"), weight: node.weight ?? 600 };
  if (node.maxWidth) spec.maxWidth = node.maxWidth;
  if (node.font) spec.font = node.font;
  if (node.lineHeight && node.lineHeight !== "normal") spec.lineHeight = node.lineHeight;
  if (node.textAlign) spec.textAlign = node.textAlign;
  if (node.italic) spec.italic = true;
  if (node.letterSpacing) spec.letterSpacing = node.letterSpacing;
  // exact (interno): medidas de CSS aunque la altura de línea sea fija, para conocer la línea base (ver splitText).
  const back = node.exact || pieces.some((p) => p?.lineHeight === "normal");
  if (node.lineHeight === "normal" || back) spec.normalLineHeight = true;
  if (spans.some((s) => Object.keys(s).length > 1) || pieces.some((p) => p?.lineHeight === "normal")) {
    // Con normalLineHeight el motor no hereda la altura del texto: los trozos que no la cambian la llevan escrita.
    if (back && spec.lineHeight) spans.forEach((s, i) => pieces[i].lineHeight == null && !s.box && (s.lineHeight = spec.lineHeight));
    spec.spans = spans;
  }
  return spec;
}

/** TextSpec para medir: la de pintar sin colores, que no cambian el tamaño. */
export function measureSpec(node) {
  const { color, ...spec } = textSpec(node);
  if (spec.spans) spec.spans = spec.spans.map(({ color, opacity, ...s }) => s);
  return spec;
}

const APART = ["x", "y", "scale", "rotate", "blur"];
const isApart = (p) => p != null && typeof p === "object" && APART.some((k) => p[k] != null);
const RASTER_PAD = 8; // PAD en text.rs: lo que deja el motor a la izquierda de un texto

/**
 * Texto con trozos que se mueven solos -> un grupo con el texto, que lleva un hueco por cada uno, y cada trozo dibujado
 * encima de su hueco. `measure(spec)` da el tamaño de un texto y dónde quedan sus huecos.
 */
async function splitText(node, measure) {
  const { x = 0, y = 0, scale, opacity, text: pieces, ...base } = node;
  const words = new Map();
  for (const p of pieces.filter(isApart)) {
    const { x: dx, y: dy, scale: s, rotate, blur, opacity: o, ...own } = p;
    const size = own.size ?? base.size ?? 48;
    const lineHeight = own.lineHeight ?? base.lineHeight ?? Math.ceil(size * (base.maxWidth ? 1.3 : 1.6)); // la de por defecto del motor
    const style = Object.fromEntries(["size", "weight", "color", "font", "italic", "letterSpacing"].map((k) => [k, own[k] ?? base[k]]));
    const word = { type: "text", ...style, text: String(own.text ?? ""), lineHeight, exact: true, x: 0, y: 0 };
    const m = await measure(measureSpec(word));
    words.set(p, { word, m, move: { x: dx ?? 0, y: dy ?? 0, scale: s, rotate, blur, opacity: o } });
  }
  const line = { ...base, text: pieces.map((p) => (words.has(p) ? { text: HOLE, box: [words.get(p).m.width, words.get(p).m.height, words.get(p).m.baseline] } : p)) };
  const { maxWidth, ...natural } = measureSpec(line);
  // Con maxWidth la altura de línea por defecto es otra, así que se mide con uno que no parte nada.
  let m = await measure(maxWidth ? { ...natural, maxWidth: 1e6 } : natural);
  let width = m.width;
  if (maxWidth && width > maxWidth) {
    m = await measure({ ...natural, maxWidth });
    width = maxWidth;
  }
  // El motor redondea hacia arriba la caja de cada texto y la centra en su punto.
  const [w, h] = [Math.ceil(width), Math.ceil(m.height)];
  const left = base.align === "left" ? RASTER_PAD : -w / 2;
  const top = base.anchor === "bottom" ? -(base.background?.padY ?? 0) - h : -h / 2;
  const drawn = [...words.values()].map(({ word, m: size, move }, i) => {
    const [bx, by] = m.boxes?.[i] ?? [0, 0];
    return group({ ...move, x: left + bx + Math.ceil(size.width) / 2 + move.x, y: top + by + Math.ceil(size.height) / 2 + move.y }, word);
  });
  return group({ x, y, scale, opacity }, [{ ...line, x: 0, y: 0 }, ...drawn]);
}

const round5 = (v) => Math.round(v * 1e5) / 1e5;

/** Quita de una curva [[t, v], ...] los puntos que sobran: uniendo los demás con rectas, ninguno se aleja más de `eps`. */
function simplify(points, eps = 5e-4) {
  const out = [points[0]];
  let [lo, hi] = [-Infinity, Infinity];
  for (let i = 1; i < points.length; i++) {
    const slope = (v) => (v - out.at(-1)[1]) / (points[i][0] - out.at(-1)[0]);
    const v = points[i][1];
    if (slope(v) < lo || slope(v) > hi) {
      out.push(points[i - 1]);
      [lo, hi] = [-Infinity, Infinity];
    }
    [lo, hi] = [Math.max(lo, slope(v - eps)), Math.min(hi, slope(v + eps))];
  }
  return points.length > 1 ? [...out, points.at(-1)] : out;
}

/**
 * Tramo de audio del motor (con su `src`) a partir de un sonido y del volumen que tuvo en cada fotograma; null si no se oye.
 * `first` es el fotograma que será el 0 de la salida.
 */
function soundClip({ src, from, startFrom, seconds, rate, preservePitch, whileShown, levels }, { first, fps }) {
  let [fromSec, srcStartSec, durationSec] = [from / fps, startFrom, seconds];
  const shown = [...levels.keys()];
  if (whileShown) {
    const late = shown[0] / fps - fromSec;
    // Menos de un fotograma no es tarde: el tramo empieza entre dos (las vueltas de un loop).
    if (late > (1 - 1e-6) / fps) [fromSec, srcStartSec, durationSec] = [fromSec + late, round5(srcStartSec + late * rate), durationSec - late];
    const cut = (shown.at(-1) + 1) / fps - fromSec;
    if (cut < durationSec - 1e-9) durationSec = round5(cut);
  }
  fromSec -= first / fps;
  if (fromSec < 0) {
    srcStartSec -= fromSec * rate;
    durationSec += fromSec;
    fromSec = 0;
  }
  if (durationSec <= 0) return null;

  // Volumen por fotograma. Uno en el que no salió el nodo es silencio con whileShown; si no, sigue como estaba.
  const start = Math.round((fromSec + first / fps) * fps * 1e6) / 1e6;
  const points = [];
  let level = levels.get(shown[0]);
  for (let f = shown[0]; f <= shown.at(-1); f++) {
    level = levels.get(f) ?? (whileShown ? 0 : level);
    if (f > start - 1 && f < start + durationSec * fps) points.push([round5((f - start) / fps), round5(level)]);
  }
  const fixed = points.every(([, v]) => v === points[0][1]);
  if (fixed && level === 0) return null;
  const clip = { src, fromSec, srcStartSec, durationSec };
  if (rate !== 1) clip.rate = rate;
  if (rate !== 1 && !preservePitch) clip.preservePitch = false;
  if (!fixed) clip.volume = simplify(points);
  else if (level !== 1) clip.volume = level;
  return clip;
}

const even = (v) => Math.max(2, Math.ceil(v / 2) * 2);

export function probeSize(file) {
  const out = execFileSync("ffprobe", ["-v", "error", "-select_streams", "v:0", "-show_entries", "stream=width,height", "-of", "csv=p=0:s=x", file]);
  const [w, h] = String(out).trim().split("x").map(Number);
  return { w, h };
}

/** Segundos que dura un vídeo o un audio; null si ffprobe no lo sabe leer. */
export function probeDuration(file) {
  try {
    const out = execFileSync("ffprobe", ["-v", "error", "-show_entries", "format=duration", "-of", "default=nw=1:nk=1", file], { stdio: ["ignore", "pipe", "ignore"] });
    return Number.parseFloat(String(out)) || null;
  } catch {
    return null;
  }
}

/**
 * Dibujos que gasta el motor en una lista (su límite es por fotograma). Un group difuminado añade sus pasadas: una por cada
 * reducción a la mitad (hasta que sigma <= 6, como en gpu.rs), la horizontal, la vertical y la mezcla.
 */
export const drawCount = (draws) =>
  draws.reduce((n, d) => {
    if (d.kind === "text") return n + (d.bg ? 2 : 1);
    if (d.kind !== "group") return n + 1;
    return n + drawCount(d.draws) + (d.blur ? 3 + Math.max(0, Math.ceil(Math.log2(d.blur / 6))) : 0);
  }, 0);

/**
 * Compila una composición. `mediaRoot` es la carpeta desde la que se resuelven `src`; `probe(src)` devuelve el tamaño
 * de un vídeo (por defecto ffprobe). `range: [inicio, fin)` compila solo esos fotogramas (fotogramas sueltos, tramos):
 * vídeo y audio se reajustan para que el fotograma `inicio` sea el 0 de la salida. `measure(specs)` mide textos (startMeasurer
 * en react/measure.mjs); solo hace falta para los trozos de texto que se mueven solos.
 */
export async function compile(comp, { mediaRoot = ".", probe = async (src) => probeSize(`${mediaRoot}/${src}`), range, measure } = {}) {
  const { width, height, fps, durationInFrames, background, render } = comp;
  const texts = [];
  const textIds = new Map();
  const images = [];
  const imageIds = new Map();
  const streams = new Map();
  const sizes = new Map();
  const clips = new Map();

  const textId = (spec) => {
    const key = JSON.stringify(spec);
    if (!textIds.has(key)) {
      textIds.set(key, `t${texts.length}`);
      texts.push({ id: `t${texts.length}`, ...spec });
    }
    return textIds.get(key);
  };
  const imageId = (src) => {
    if (!imageIds.has(src)) {
      imageIds.set(src, `img${images.length}`);
      images.push({ id: `img${images.length}`, file: src });
    }
    return imageIds.get(src);
  };

  /** Anota que un sonido está en este fotograma y con qué volumen. */
  const hear = (key, node, ctx, props) => {
    const volume = node.volume ?? 1;
    if (!Number.isFinite(volume)) throw new Error(`the volume of ${node.src} must be a number (got ${volume} in frame ${ctx.start + ctx.frame})`);
    if (!clips.has(key)) {
      const { src, preservePitch = true, whileShown = false } = node;
      clips.set(key, { src, preservePitch, whileShown, rate: node.playbackRate ?? 1, startFrom: node.startFrom ?? 0, levels: new Map(), ...props });
    }
    clips.get(key).levels.set(ctx.start + ctx.frame, Math.max(0, volume));
  };

  const measured = new Map();
  const measureOne = (spec) => {
    if (!measure) throw new Error("moving single words of a text needs to measure it: pass `measure` to compile() (the CLI does)");
    const key = JSON.stringify(spec);
    if (!measured.has(key)) measured.set(key, measure([spec]).then(([m]) => m));
    return measured.get(key);
  };

  const frames = [];
  const [first, last] = range ?? [0, durationInFrames];
  for (let f = Math.max(0, first); f < Math.min(last, durationInFrames); f++) {
    const draws = [];
    const ctx = { frame: f, start: 0, end: durationInFrames, tx: 0, ty: 0, s: 1, o: 1 };
    const tree = await render({ frame: f, fps, width, height, durationInFrames });
    await walk(tree, ctx, draws);
    frames.push({ draws });
  }

  async function walk(node, ctx, draws) {
    if (!node) return; // como React: "", 0, false, null y undefined no pintan nada
    if (Array.isArray(node)) {
      for (const n of node) await walk(n, ctx, draws);
      return;
    }
    const pt = (x, y) => [ctx.tx + x * ctx.s, ctx.ty + y * ctx.s];
    const box = (n) => [...pt(n.x ?? 0, n.y ?? 0), (n.width ?? 0) * ctx.s, (n.height ?? 0) * ctx.s];
    // Como CSS: el radio no pasa de la mitad del lado corto (si no, el SDF del motor deja de dibujar la forma).
    const round = (n, r) => Math.min((n.radius ?? 0) * ctx.s, r[2] / 2, r[3] / 2);
    const opacity = ctx.o * (node.opacity ?? 1);

    switch (node.type) {
      case "group": {
        const [tx, ty] = pt(node.x ?? 0, node.y ?? 0);
        const s = ctx.s * (node.scale ?? 1);
        const angle = (((node.rotate ?? 0) % 360) * Math.PI) / 180;
        const blur = opacity > 0 ? (node.blur ?? 0) * s : 0;
        if (!angle && !(blur > 0)) return walk(node.children, { ...ctx, tx, ty, s, o: opacity }, draws);
        // Los hijos se describen sin girar; el motor gira el grupo entero en torno a (tx, ty). Difuminado, la opacidad se
        // aplica a la capa ya compuesta y no a cada hijo.
        const inner = [];
        await walk(node.children, { ...ctx, tx, ty, s, o: blur > 0 ? 1 : opacity }, inner);
        if (!inner.length) return;
        const g = { kind: "group", draws: inner };
        if (angle) g.rotate = [angle, tx, ty];
        if (blur > 0) Object.assign(g, { blur, opacity });
        draws.push(g);
        return;
      }
      case "sequence": {
        const local = ctx.frame - node.from;
        if (local < 0 || local >= node.durationInFrames) return;
        const start = ctx.start + node.from;
        const end = Math.min(ctx.end, start + node.durationInFrames);
        await walk(node.render(local), { ...ctx, frame: local, start, end }, draws);
        return;
      }
    }
    if (opacity <= 0) return;
    if (node.rotate || node.blur) {
      const { rotate, blur, opacity: o, x = 0, y = 0, ...leaf } = node;
      const [dx, dy] = [(node.width ?? 0) / 2, (node.height ?? 0) / 2];
      return walk(group({ x: x + dx, y: y + dy, rotate, blur, opacity: o }, { ...leaf, x: -dx, y: -dy }), ctx, draws);
    }

    switch (node.type) {
      case "rect": {
        const r = box(node);
        const radius = round(node, r);
        if (node.shadow) {
          const sh = [r[0] + (node.shadow.x ?? 0) * ctx.s, r[1] + (node.shadow.y ?? 0) * ctx.s, r[2], r[3]];
          const blur = (node.shadow.blur ?? 0) * ctx.s;
          const m = 1.5 * blur; // 3 sigmas: más allá la gaussiana ya no se ve
          const quad = [sh[0] - m, sh[1] - m, sh[2] + 2 * m, sh[3] + 2 * m];
          const d = { kind: "shape", rect: sh, quad, radius, softness: Math.max(1, blur), color: rgba(node.shadow.color ?? "rgba(0,0,0,0.3)"), opacity };
          // clip: como CSS, la sombra no se ve debajo de la caja (importa con fondos translúcidos). Sin clip también
          // se ve, que es lo que usan los resplandores (un rect translúcido con una sombra grande).
          if (node.shadow.clip) d.cutout = r;
          draws.push(d);
        }
        if (!node.border || node.color || node.gradient) {
          const d = { kind: "shape", rect: r, quad: r, radius, softness: 1, color: rgba(node.gradient?.from ?? node.color ?? "#ffffff"), opacity };
          if (node.gradient) {
            // Ángulo CSS: 0deg hacia arriba, 90deg hacia la derecha.
            const a = ((node.gradient.angle ?? 180) * Math.PI) / 180;
            d.gradient = { to: rgba(node.gradient.to), dir: [Math.sin(a), -Math.cos(a)] };
          }
          draws.push(d);
        }
        if (node.border?.width > 0) {
          draws.push({ kind: "shape", rect: r, quad: r, radius, softness: 1, color: rgba(node.border.color ?? "#000000"), opacity, stroke: node.border.width * ctx.s });
        }
        return;
      }
      case "text": {
        if (Array.isArray(node.text) && node.text.some(isApart)) return walk(await splitText(node, measureOne), ctx, draws);
        const [cx, cy] = pt(node.x ?? 0, node.y ?? 0);
        const d = { kind: "text", id: textId(textSpec(node)), cx, cy, opacity, scale: (node.scale ?? 1) * ctx.s };
        if (node.anchor === "bottom") d.anchorBottom = true;
        if (node.align === "left") d.align = "left";
        if (node.background) {
          const b = node.background;
          d.bg = { color: rgba(b.color ?? "#000000"), padX: (b.padX ?? 0) * ctx.s, padY: (b.padY ?? 0) * ctx.s, radius: (b.radius ?? 0) * ctx.s };
        }
        draws.push(d);
        return;
      }
      case "audio": {
        const from = ctx.start + (node.from ?? 0);
        hear(`audio|${node.src}|${from}|${node.startFrom ?? 0}`, node, ctx, { from, seconds: node.durationInSeconds ?? (ctx.end - from) / fps });
        return;
      }
      case "image": {
        const q = box(node);
        draws.push({ kind: "image", id: imageId(node.src), quad: q, radius: round(node, q), opacity });
        return;
      }
      case "video": {
        const from = ctx.start + (node.from ?? 0);
        const frames = node.durationInFrames ?? ctx.end - from;
        const absFrame = ctx.start + ctx.frame;
        if (absFrame < from || absFrame >= from + frames - 1e-6) return;
        const startFrom = node.startFrom ?? 0;
        const rate = node.playbackRate ?? 1;
        const key = node.id ?? `${node.src}|${from}|${startFrom}|${rate}`;
        if (node.volume != null) hear(`video|${key}`, node, ctx, { from, seconds: (Math.min(from + frames, last, durationInFrames) - from) / fps });
        if (!sizes.has(node.src)) sizes.set(node.src, await probe(node.src));
        const src = sizes.get(node.src);
        let r = box(node);
        let uv = [0, 0, 1, 1];
        let visible = [1, 1];
        if (node.fit === "contain") {
          const scale = Math.min(r[2] / src.w, r[3] / src.h);
          const [w, h] = [src.w * scale, src.h * scale];
          r = [r[0] + (r[2] - w) / 2, r[1] + (r[3] - h) / 2, w, h];
        } else if ((node.fit ?? "cover") === "cover") {
          const scale = Math.max(r[2] / src.w, r[3] / src.h);
          visible = [Math.min(1, r[2] / scale / src.w), Math.min(1, r[3] / scale / src.h)];
          uv = [(1 - visible[0]) / 2, (1 - visible[1]) / 2, (1 + visible[0]) / 2, (1 + visible[1]) / 2];
        }
        if (!streams.has(key)) {
          streams.set(key, { id: `v${streams.size}`, file: node.src, srcStartSec: startFrom, rate, from, frames, w: 2, h: 2, srcW: src.w, srcH: src.h });
        }
        const s = streams.get(key);
        // Decodifica a la resolución con la que se ve (lo visible ocupa r[2] px), sin pasar del tamaño de la fuente.
        const w = Math.min(src.w, r[2] / visible[0]);
        if (w > s.w) {
          s.w = even(w);
          s.h = even((s.w * src.h) / src.w);
        }
        draws.push({ kind: "video", source: s.id, rect: r, quad: r, radius: round(node, r), softness: 1, opacity, uv });
        return;
      }
      default:
        throw new Error(`nodo desconocido: ${node.type}`);
    }
  }

  // El motor cuenta en fotogramas enteros desde el primero de la salida; lo que ya ha pasado de un vídeo se salta en la fuente.
  for (const s of streams.values()) {
    const start = Math.max(first, Math.ceil(s.from));
    const end = Math.ceil(s.from + s.frames - 1e-6);
    if (start > s.from) s.srcStartSec += ((start - s.from) / fps) * s.rate;
    [s.from, s.frames] = [start - first, end - start];
  }
  const sounds = [...clips.values()].map((c) => soundClip(c, { first, fps })).filter(Boolean);
  const file = sounds[0]?.src;
  return {
    scene: { width, height, fps, background: hex(background), texts },
    streams: [...streams.values()].map(({ srcW, srcH, ...s }) => s),
    audio: file ? { file, clips: sounds.map(({ src, ...c }) => (src === file ? c : { file: src, ...c })) } : null,
    images,
    frames,
  };
}
