// SDK de composición: describe un vídeo como una función fotograma -> nodos (como un componente de Remotion) y lo
// compila al formato del motor nativo (textos, imágenes, flujos de vídeo y lista de dibujo por fotograma).
//
//   export default composition({ width: 1920, height: 1080, fps: 30, durationInFrames: 150 }, ({ frame }) => [
//     rect({ x: 0, y: 0, width: 1920, height: 1080, gradient: { from: "#0b1020", to: "#1d3a8a", angle: 135 } }),
//     text({ text: "Hola", x: 960, y: 540, size: 120, opacity: interpolate(frame, [0, 20], [0, 1]) }),
//   ]);
import { bitmapStore, dataFile, decodeBase64, download, fromRoot, isData, isRemote, mediaPath, probeFile, probeLater, sizeReader, snapshot as platformSnapshot, tick } from "#platform";
import { parseColor } from "./color.mjs";
import { extentOf, overlaps, turnAbout } from "./extent.mjs";
import { BLEND_MODES, onlyBlur, parseFilter, scaleSteps } from "./filters.mjs";
import { gradeSteps, lutsOf } from "./grade.mjs";
import * as mat from "./matrix.mjs";
import { shownSize } from "./natural-size.mjs";
import { soundOptions, tail as ringing } from "./sound.mjs";
import { shownAt, steadied, steadyAt } from "./steady.mjs";
import { reframed, reframedAt } from "./follow.mjs";
import { attached, trackedAt, wanted } from "./tracked.mjs";
import { FontBook } from "./fonts.mjs";
import { transitionDraw } from "./transitions.mjs";
import { borderDraw, borderOf, cornersOf, coverOf, fillDraw, fitted, innerShadow, isPlainGradient, outerShadow, pictureDraw, rgba } from "./paint.mjs";

export { shownSize };

export const composition = (config, render) => ({ fps: 30, background: "#000000", ...config, render });

/**
 * Rectángulo redondeado: { x, y, width, height, radius, color | gradient, shadow, border, opacity }. Con border y sin color ni
 * degradado solo se pinta el borde.
 * radius: un número, o uno por esquina [arriba-izda., arriba-dcha., abajo-dcha., abajo-izda.], cada uno px o [x, y].
 * gradient: { from, to, angle }, o { type: "linear" | "radial" | "conic", stops: [[0, "#f00"], [0.5, "#0f0"], ...] (o solo colores),
 * angle, center, radius, repeat }. tile: { x, y, width, height, stepX, stepY } lo repite en baldosas.
 * shadow: { x, y, blur, spread, color, clip, inset } o una lista (la primera, encima).
 * border: { width, color, style: "solid" | "dashed" | "dotted" | "double" }; cada uno puede ser una lista [arriba, derecha, abajo, izquierda].
 */
export const rect = (props) => ({ type: "rect", ...props });
/**
 * Texto centrado en (x, y): { text, x, y, size, weight, color, font, align: "center" | "left", maxWidth, anchor: "center" | "bottom",
 * background, scale, opacity, lineHeight (px, o "normal": la de la fuente), textAlign (líneas partidas: "left" | "center" | "right"),
 * gradient (como el de rect, visto a través de las letras), stroke: { width, color, under } (trazo del contorno; under: por debajo
 * del relleno), features: { tnum: 1 } o ["tnum"] (OpenType), wordSpacing, indent, wrap: "word" | "glyph" (por defecto, entre palabras
 * y, si una no cabe, por dentro), maxLines y ellipsis (con maxWidth: lo que no cabe acaba en "…"), balance (líneas parecidas),
 * italic, letterSpacing (px), shadow: { x, y, blur, color } o una lista (como `text-shadow`), decoration: "underline" |
 * "overline" | "line-through" | { line, color, thickness, offset } o una lista }. `text` también puede ser una lista de trozos,
 * cada uno un string o { text, ...estilo propio } con size, weight, color, font, italic, letterSpacing, lineHeight, opacity,
 * shadow y decoration: ["Uno ", { text: "dos", color: "#f00" }].
 * Un trozo con x, y (desplazamiento), scale, rotate o blur se dibuja aparte, en su sitio de la línea y en torno a su centro:
 * animarlo no mueve a los demás ni crea textos nuevos. No se parte entre líneas, y compile() necesita `measure`.
 */
export const text = (props) => ({ type: "text", ...props });
/**
 * Imagen: { src, x, y, width, height, radius, fit, position, opacity }. fit: "fill" (por defecto, la estira), "cover", "contain",
 * "none" o "scale-down"; position: [x, y] en px o en % ("50%"), como object-position. Un `.svg` (o un `data:image/svg+xml`) se
 * dibuja como svg(). tile: { x, y, width, height, stepX, stepY } la repite en baldosas.
 */
export const image = (props) => ({ type: "image", ...props });
/**
 * SVG: { svg: "<svg ...>" | src: "icono.svg", x, y, width, height, opacity, overflow }. Se rasteriza (en la CPU) al tamaño con
 * que se ve, así que es nítido a cualquier escala. overflow: true enseña también lo que se sale de su caja.
 */
export const svg = (props) => ({ type: "svg", ...props });
/**
 * Mapa de bits calculado en JS para este fotograma: { data, x, y, width, height, radius, opacity }. `data` son sus píxeles RGBA de 8
 * bits por filas, o una función que los da (puede ser asíncrona; solo se llama si se ve). Mide pixelWidth x pixelHeight (por
 * defecto, width x height) y puede llevar `stride` (bytes por fila), `premultiplied: true` y `p3: true` (sus colores son de Display P3
 * y no de sRGB); la función también puede devolver { data, width, height, stride, premultiplied, p3, release }, y `release()` se llama cuando ya no hace falta `data`.
 * El mismo contenido en fotogramas seguidos se manda una sola vez; con `key` igual a la del anterior, ni se pide.
 */
export const bitmap = (props) => ({ type: "bitmap", ...props });
/**
 * Vídeo: { src, x, y, width, height, radius, from, durationInFrames, startFrom (s), playbackRate, fit: "cover" | "contain" | "fill",
 * opacity }. Con volume (1 = el del archivo) se oye también su sonido, si lo tiene; admite preservePitch, como audio. Si el
 * archivo tiene transparencia (WebM con alfa, ProRes 4444, GIF) se ve lo de detrás; transparent: false la quita. El HDR se pasa a
 * SDR, salvo con toneMapped: false. smooth: true, para la cámara lenta: lo que cae entre dos fotogramas de la fuente se hace siguiendo
 * el movimiento, en vez de repetir el anterior.
 * at: segundo de la fuente que se ve en este fotograma, para velocidades que cambian (manda sobre startFrom y playbackRate).
 * stabilize: lo que da stabilize() o el .json de `fullgpu stabilize`, para que no tiemble (ver steady.mjs).
 * reframe: el `crop` que da reframe() o el .json de `fullgpu reframe`: llena la caja con el trozo donde está quien se sigue (follow.mjs).
 */
export const video = (props) => ({ type: "video", ...props });
/**
 * Lo que se pega a algo que se mueve en un vídeo: { by, only, resize, turn, opacity } y lo que diga su video() del sitio y del tiempo (x, y,
 * width, height, fit, position, radius, startFrom, playbackRate, at, from, durationInFrames, smooth, stabilize, reframe). `by` es lo que da
 * `fullgpu track`. `children`: nodos, o una función que recibe cada cosa que se ve, { index, kind, name, width, height, x, y, scale, turn }, y
 * da los suyos. Se pintan desde la esquina de lo que se sigue, en píxeles del vídeo, y van, crecen y giran con ello (sin crecer con
 * resize: false, y derechos con turn: false). `only`: a qué se pegan (un nombre, "face", "box", un índice o varios). El vídeo va aparte, debajo.
 */
export const tracked = (props, children) => ({ type: "tracked", ...props, children });
/**
 * Paso de una escena a otra: { effect, progress: 0 a 1, x, y, width, height, opacity } y las opciones del efecto (ver transitions.mjs):
 * "dissolve", "linearBlur", "zoomBlur", "ripple", "crosswarp", "crossZoom", "dreamyZoom", "swap", "bookFlip" o "filmBurn". `before` y
 * `after` son los nodos de cada escena, en las mismas coordenadas que la transición; se pintan los dos y se ve lo que cae en su caja.
 */
export const transition = (props, before, after) => ({ type: "transition", ...props, before: [before], after: [after] });
/**
 * Audio: { src, from, startFrom (s), durationInSeconds, volume, playbackRate, preservePitch }. volume (1 = el del archivo) se lee
 * en cada fotograma: interpolate(frame, ...) hace un fundido. preservePitch: false cambia el tono con la velocidad, como una cinta.
 * at: segundo de la fuente que suena en este fotograma, como en video.
 * Antes del volumen, y siempre en este orden (ver sound.mjs; también en un video() con volume):
 *   denoise: true, o los dB que baja como mucho el ruido de fondo (12).
 *   loudness: LUFS a los que se pone el archivo entero, para que unas voces y otras suenen igual de fuertes.
 *   audioEffects: [{ type: "highpass" | "lowpass", frequency, q }, { type: "lowshelf" | "highshelf" | "peak", frequency, gain, q },
 *   { type: "compressor", threshold, ratio, attack, release, knee, makeup }, { type: "limiter", ceiling, release },
 *   { type: "reverb", decay, mix, damping, preDelay }], en Hz, dB y segundos. No cambian mientras suena.
 * duck: true, o { amount (12 dB), threshold, attack, hold, release, under: src | [src] }: baja mientras suenan los demás, o solo `under`.
 */
export const audio = (props) => ({ type: "audio", ...props });
/**
 * Grupo: desplaza ({ x, y }), escala y gira desde su origen ({ scale, rotate: grados en sentido horario }) y multiplica la
 * opacidad de sus hijos. blur (px, como `filter: blur()` de CSS) los difumina juntos, como una sola capa.
 * Otras transformaciones: scale: [x, y], skew: [x, y], rotateX, rotateY, z, perspective (grados y px) y matrix (6 o 16 números,
 * como en CSS); preserve3d pone a los hijos en su mismo espacio y backface: "hidden" lo oculta de espaldas.
 * filter: "brightness(1.2) drop-shadow(0 4px 8px #000)"; backdrop: { filter, x, y, width, height, radius } filtra lo que hay
 * detrás; chromaKey: true o "#00b140" o { color, tolerance, softness, spill, shrink, view } quita una pantalla de ese color, y grade:
 * { exposure, contrast, saturation, curves, lut... } corrige el color, por ese orden y antes de blur y filter (ver grade.mjs);
 * blend: "multiply"...; clip: { x, y, width, height, radius }; mask (ver placeMask); matte: otros nodos, que no se pintan y dicen
 * por dónde se ven los hijos, o { by: nodos, mode: "alpha" | "luma", invert }. isolate: true lo compone siempre como
 * una capa: con opacity, lo que se solapa dentro no se transparenta entre sí, y lo que se mezcla no ve lo de fuera.
 * rect, text, image, svg y video también aceptan rotate (en torno a su centro; text, en torno a su punto), blur y todo lo demás
 * menos clip, mask, matte e isolate.
 */
export const group = (props, children) => ({ type: "group", ...props, children });
/** Tramo de tiempo: `render(frameLocal)` solo se llama entre `from` y `from + durationInFrames`. `name`: cómo sale en el Studio. */
export const sequence = ({ from = 0, durationInFrames = Infinity, name }, render) => ({ type: "sequence", from, durationInFrames, render, ...(name && { name }) });

const byte = (v) => Math.round(v).toString(16).padStart(2, "0");
const hex = (css) => "#" + parseColor(css).slice(0, 3).map(byte).join("");
/** Color con su alfa, si lo tiene: "#rrggbb" o "#rrggbbaa". */
const hexa = (css) => {
  const a = parseColor(css)[3];
  return hex(css) + (a < 1 ? byte(a * 255) : "");
};
/** De dónde sale el SVG de un nodo: { svg } o { file }; null si es otra clase de imagen. */
function svgSource({ svg, src = "" }) {
  if (svg != null) return { svg: String(svg) };
  const [, base64, data] = /^data:image\/svg\+xml[^,]*?(;base64)?,(.*)$/s.exec(src) ?? [];
  if (data == null) return /\.svg$/i.test(src) ? { file: src } : null;
  if (base64) return { svg: decodeBase64(data) };
  try {
    return { svg: decodeURIComponent(data) };
  } catch {
    return { svg: data }; // sin codificar y con un % suelto
  }
}

/** Un group cuyo recorte tiene esquinas distintas: el motor las recorta con una máscara. */
function boxed({ clip, mask, blur, filter, chromaKey, grade, ...node }) {
  const look = { blur, filter, chromaKey, grade };
  const { x, y, width, height } = clip;
  const { radius, radii } = cornersOf(clip.radius, [0, 0, width ?? 0, height ?? 0]);
  if (!radii) return { ...node, mask, ...look, clip: { ...clip, radius } };
  const box = { kind: "box", x, y, width, height, radii };
  return mask ? { ...node, mask, children: group({ ...look, mask: box }, node.children) } : { ...node, ...look, mask: box };
}

const listOf = (v) => (v == null ? [] : Array.isArray(v) ? v : [v]);

/** decoration de un texto o de un trozo -> líneas del motor; `size`: tamaño de letra de quien la lleva, si no es el suyo. */
const decorations = (v) =>
  listOf(v).map((d) => {
    if (typeof d === "string") return { line: d };
    const out = { line: d.line ?? "underline" };
    if (d.color != null) out.color = hexa(d.color);
    for (const [from, to] of [["thickness", "thickness"], ["offset", "offset"], ["size", "fontSize"]]) if (d[from] != null) out[to] = d[from];
    return out;
  });

/** Carácter que ocupa el sitio de una caja en una línea de texto; permite partir la línea antes y después, como CSS. */
export const HOLE = "\uFFFC";

/** Trazo de un texto o de un trozo -> el del motor; `opacity`: la del trozo. */
const strokeOf = ({ width, color, under }, opacity = 1) => {
  const [r, g, b, a] = parseColor(color ?? "#000000");
  return { width, color: hexa(`rgba(${r}, ${g}, ${b}, ${a * opacity})`), ...(under && { under: true }) };
};
/** Funciones OpenType -> { etiqueta: valor }. */
const tagsOf = (v) => (Array.isArray(v) ? Object.fromEntries(v.map((t) => [t, 1])) : v);

/** Tamaño de letra para el motor, que no puede con 0 (un texto que crece desde nada) ni con menos: uno que no se ve. */
const sizeOfText = (v) => (v < 0.01 ? 0.01 : v);

/** Peso de la letra para el motor, que lo lee como un entero: uno animado tiene decimales. */
const weightOf = (v) => Math.min(1000, Math.max(1, Math.round(v)));

/** Trozo de un texto con estilos -> tramo del motor, solo con lo que cambia respecto al texto. `stroke`: el trazo del texto. */
function textSpan(piece, stroke) {
  if (typeof piece !== "object") return { text: String(piece) };
  const span = { text: String(piece.text ?? "") };
  if (piece.size != null) span.fontSize = sizeOfText(piece.size);
  const alpha = (piece.color == null ? 1 : parseColor(piece.color)[3]) * (piece.opacity ?? 1);
  if (piece.color != null) span.color = hex(piece.color);
  if (alpha !== 1) span.opacity = alpha;
  if (piece.weight != null) span.weight = weightOf(piece.weight);
  for (const k of ["font", "italic", "letterSpacing", "lang"]) if (piece[k] != null) span[k] = piece[k];
  if (piece.lineHeight != null && piece.lineHeight !== "normal") span.lineHeight = piece.lineHeight;
  if (piece.box) span.box = piece.box; // hueco [ancho, alto, línea base] para algo que se dibuja aparte
  if (piece.pad) span.pad = piece.pad; // hueco [izquierda, derecha] pegado al trozo (padding de un elemento en línea)
  if (piece.decoration != null) span.decorations = decorations(piece.decoration);
  // El color de un tramo lleva dentro su opacidad: la del trazo va en el suyo.
  if (piece.stroke != null || (stroke && piece.opacity != null)) span.stroke = strokeOf(piece.stroke ?? stroke, piece.opacity);
  if (piece.features) span.features = tagsOf(piece.features);
  if (piece.wordSpacing != null) span.wordSpacing = piece.wordSpacing;
  if (piece.rise) span.rise = piece.rise;
  return span;
}

const EMOJI = /\p{Extended_Pictographic}|\p{Regional_Indicator}/u;

/** Texto del SDK -> TextSpec del motor. Los campos opcionales solo se escriben si se usan. */
export function textSpec(node) {
  // En una lista, como React: null, false, true y "" no pintan nada.
  const pieces = Array.isArray(node.text) ? node.text.filter((p) => p != null && typeof p !== "boolean" && p !== "") : [String(node.text)];
  const spans = pieces.map((p) => textSpan(p, node.stroke));
  const spec = { text: spans.map((s) => s.text).join(""), fontSize: sizeOfText(node.size ?? 48), color: hexa(node.color ?? "#ffffff"), weight: weightOf(node.weight ?? 600) };
  if (node.maxWidth) spec.maxWidth = node.maxWidth;
  if (node.font) spec.font = node.font;
  if (node.lang) spec.lang = node.lang;
  if (node.lineHeight && node.lineHeight !== "normal") spec.lineHeight = node.lineHeight;
  if (node.textAlign) spec.textAlign = node.textAlign;
  if (node.italic) spec.italic = true;
  if (node.letterSpacing) spec.letterSpacing = node.letterSpacing;
  if (node.decoration != null) spec.decorations = decorations(node.decoration);
  if (node.flat && EMOJI.test(spec.text)) spec.flat = true;
  if (node.stroke?.width > 0) spec.stroke = strokeOf(node.stroke);
  if (node.features) spec.features = tagsOf(node.features);
  for (const k of ["wordSpacing", "indent", "maxLines", "ellipsis", "balance"]) if (node[k]) spec[k] = node[k];
  if (node.wrap) spec.wrap = node.wrap;
  if (node.snap != null) spec.snap = node.snap; // interno: ver onPixel en react/layout.mjs
  if (node.density) spec.density = node.density; // interno: ver dense en react/layout.mjs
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

/** TextSpec para medir: la de pintar sin colores ni líneas, que no cambian el tamaño. */
export function measureSpec(node) {
  const { color, decorations, flat, stroke, ...spec } = textSpec(node);
  if (spec.spans) spec.spans = spec.spans.map(({ color, opacity, decorations, stroke, ...s }) => s);
  return spec;
}

/**
 * El mismo texto pintado entero de un color (el de una sombra; sin él, cada trozo del suyo). Los trozos que no están en
 * `only` guardan su sitio sin pintarse.
 */
function tinted(node, color, only = () => true) {
  const edge = (v) => (v == null || color == null ? v : { ...v, color });
  const paint = (v) => (v == null || color == null ? v : listOf(v).map((d) => (typeof d === "string" || !d.color ? d : { ...d, color })));
  const piece = (p) => {
    if (p == null || typeof p === "boolean" || p === "" || p.box) return p;
    const { shadow, decoration, color: own, ...rest } = typeof p === "object" ? p : { text: p };
    if (!only(p)) return { ...rest, opacity: 0 };
    if (own != null) rest.color = color ?? own;
    if (decoration != null) rest.decoration = paint(decoration);
    if (rest.stroke) rest.stroke = edge(rest.stroke);
    return rest;
  };
  const { shadow, decoration, gradient, through, ...rest } = node;
  const out = { ...rest, flat: true, color: color ?? node.color, text: Array.isArray(node.text) ? node.text.map(piece) : node.text };
  if (decoration != null) out.decoration = paint(decoration);
  if (out.stroke) out.stroke = edge(out.stroke);
  return out;
}

const MAX_POINTS = 32; // Mask::MAX_POINTS del motor

/** mask de un group -> la del motor, en px del lienzo. */
function placeMask({ kind, ...m }, { tx, ty, s }) {
  const at = ([x, y]) => [tx + x * s, ty + y * s];
  const size = (r) => (Array.isArray(r) ? r : [r, r]).map((v) => v * s);
  const list = (points, what) => {
    if (points.length > MAX_POINTS) throw new Error(`mask: at most ${MAX_POINTS} ${what}, got ${points.length}`);
    return points;
  };
  if (kind === "linear") return { kind, from: at(m.from), to: at(m.to), stops: list(m.stops, "stops") };
  if (kind === "radial") return { kind, center: at(m.center), radius: size(m.radius), stops: list(m.stops, "stops") };
  if (kind === "ellipse") return { kind, center: at(m.center), radius: size(m.radius) };
  if (kind === "polygon") return { kind, points: list(m.points, "points").map(at) };
  if (kind === "box") return { kind, rect: [...at([m.x ?? 0, m.y ?? 0]), m.width * s, m.height * s], radii: m.radii.map(size) };
  throw new Error(`unknown mask kind: ${kind} (use linear, radial, ellipse or polygon)`);
}

/** matte de un group -> { by, luma, invert }, o null si no lleva. */
function matteOf({ matte }) {
  if (!matte) return null;
  if (Array.isArray(matte) || matte.type) return { by: matte };
  const { by, mode = "alpha", invert } = matte;
  if (by === undefined) throw new Error("matte needs a node, a list of nodes or { by: nodes }");
  if (mode !== "alpha" && mode !== "luma") throw new Error(`matte mode "${mode}" is not supported (use alpha or luma)`);
  return { by, ...(mode === "luma" && { luma: true }), ...(invert && { invert: true }) };
}

/** Texto con sombras -> los nodos que lo pintan, de atrás adelante: su fondo, cada sombra (la primera, encima) y el texto. */
function shadowed(node) {
  const shadowOf = (p) => JSON.stringify(listOf(p?.shadow === undefined ? node.shadow : p.shadow));
  const pieces = listOf(node.text).filter((p) => p != null && typeof p !== "boolean" && p !== "" && !p.box);
  const { scale = 1 } = node;
  const outlined = [node, ...pieces].some((p) => p.stroke?.width > 0);
  const layers = [];
  for (const key of new Set(pieces.map(shadowOf))) {
    for (const { x = 0, y = 0, blur = 0, color } of JSON.parse(key).reverse()) {
      // Con trazo, letra y trazo hacen una sola silueta: se pinta opaca y el alfa va en todo el texto.
      const [r, g, b, a] = parseColor(color ?? "#000000");
      const [ink, opacity] = outlined && color != null && a < 1 ? [`rgb(${r}, ${g}, ${b})`, { opacity: (node.opacity ?? 1) * a }] : [color, {}];
      const copy = { ...tinted(node, ink, (p) => shadowOf(p) === key), ...opacity, x: (node.x ?? 0) + x * scale, y: (node.y ?? 0) + y * scale };
      layers.push(blur > 0 ? group({ blur: (blur / 2) * scale }, copy) : copy);
    }
  }
  const { shadow, ...main } = node;
  main.text = Array.isArray(node.text) ? node.text.map((p) => (p?.shadow === undefined ? p : (({ shadow, ...rest }) => rest)(p))) : node.text;
  if (!node.background) return [...layers, main];
  // El fondo va debajo de las sombras; transparente, conserva el sitio de los demás.
  const pill = { ...tinted(node, "transparent", () => false), decoration: undefined };
  const clear = (n) => (n.type === "group" ? { ...n, children: clear(n.children) } : { ...n, background: { ...node.background, color: "transparent" } });
  return [pill, ...layers.map(clear), clear(main)];
}

/** Texto con `gradient` -> su degradado visto a través de las letras y, encima, los trozos que llevan su propio color. */
function gradientText({ gradient, background, ...node }) {
  const own = (p) => p != null && typeof p === "object" && p.color != null && !p.box;
  const mixed = Array.isArray(node.text) && node.text.some(own);
  // Con fondo, una copia sin letras lo pinta debajo; las demás solo guardan su sitio.
  const letters = background ? { ...node, background: { ...background, color: "transparent" } } : node;
  const pick = (keep) => tinted(letters, null, keep);
  return [
    ...(background ? [{ ...tinted({ ...node, background }, "transparent", () => false), decoration: undefined }] : []),
    { ...(mixed ? pick((p) => !own(p)) : letters), flat: undefined, through: { type: "rect", gradient } },
    ...(mixed ? [{ ...pick(own), flat: undefined, decoration: undefined }] : []),
  ];
}

const hasShadow = (node) => listOf(node.shadow).length > 0 || (Array.isArray(node.text) && node.text.some((p) => listOf(p?.shadow).length > 0));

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
    const style = Object.fromEntries(["size", "weight", "color", "font", "italic", "letterSpacing", "shadow", "decoration", "stroke", "features", "wordSpacing"].map((k) => [k, own[k] ?? base[k]]));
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

// ---------- Transformaciones de un group ----------

/** Opciones de un group que hacen algo más que desplazar, escalar por igual y girar. */
const WARPS = ["skew", "rotateX", "rotateY", "z", "perspective", "matrix"];
const isPlain = (n) => !WARPS.some((k) => n[k] != null) && !Array.isArray(n.scale) && !(n.scale < 0);

/** Opacidad desde la que lo de debajo no llega a verse a través: menos de medio nivel de 255 (un muelle tarda en llegar a 1). */
const NEARLY_OPAQUE = 0.998;

/** Lo que hace de un group una sola capa, que en CSS aplana lo que lleve dentro en 3D. */
const flattens = (n) => (n.opacity ?? 1) < 1 || n.blur > 0 || ["clip", "mask", "filter", "backdrop", "blend"].some((k) => n[k] != null) || Boolean(n.matte || n.grade || n.chromaKey) || n.isolate === true;

// ---------- Filtros y mezclas de un group ----------

/** `filter`: texto CSS o los pasos ya leídos. */
function stepsOf(filter) {
  if (Array.isArray(filter)) return filter;
  const { steps, errors } = parseFilter(filter);
  if (errors.length) throw new Error(errors[0]);
  return steps;
}

function blendOf(blend) {
  if (blend != null && !BLEND_MODES.includes(blend)) throw new Error(`blend "${blend}" is not supported (use ${BLEND_MODES.join(", ")})`);
  return blend === "normal" ? undefined : blend;
}

/** Si entre unos dibujos hay algo que mira lo que tiene detrás: { blend, backdrop }. Lo de dentro de otra capa no cuenta. */
function looksBehind(draws) {
  const out = { blend: false, backdrop: false };
  for (const d of draws) {
    if (d.kind !== "group") continue;
    if (d.blend) out.blend = true;
    if (d.backdrop) out.backdrop = true;
    if (d.isolate || d.blend || d.blur || d.filters || d.mask || d.matte || (d.opacity ?? 1) < 1) continue;
    const inner = looksBehind(d.draws);
    out.blend ||= inner.blend;
    out.backdrop ||= inner.backdrop;
  }
  return out;
}

/** Matriz 4x4 de un group: translate(x, y) perspective translateZ(z) rotateX rotateY rotate skew scale matrix, en ese orden. */
function matrixOf(n) {
  const all = [mat.translation(n.x ?? 0, n.y ?? 0)];
  if (n.perspective != null) all.push(mat.perspective(n.perspective));
  if (n.z) all.push(mat.translation(0, 0, n.z));
  if (n.rotateX) all.push(mat.rotation(n.rotateX, 1, 0, 0));
  if (n.rotateY) all.push(mat.rotation(n.rotateY, 0, 1, 0));
  if (n.rotate) all.push(mat.rotation(n.rotate));
  if (n.skew != null) all.push(mat.skewing(...listOf(n.skew)));
  if (n.scale != null) all.push(mat.scaling(...listOf(n.scale)));
  if (n.matrix) all.push(mat.matrix4(n.matrix));
  return mat.multiply(...all);
}

/** Un nodo suelto con efectos -> un group con el nodo dentro, en torno a su centro (text, en torno a su punto). */
const LEAF_FX = ["rotate", "blur", ...WARPS, "backface", "chromaKey", "grade", "filter", "backdrop", "blend"];
function asGroup(node) {
  const array = node.type === "text" ? Array.isArray(node.scale) || node.scale < 0 : node.scale != null && node.scale !== 1;
  if (!["rect", "text", "image", "svg", "video"].includes(node.type) || !(array || LEAF_FX.some((k) => node[k]))) return node;
  const fx = Object.fromEntries([...LEAF_FX, ...(array ? ["scale"] : [])].filter((k) => node[k] != null).map((k) => [k, node[k]]));
  const leaf = Object.fromEntries(Object.entries(node).filter(([k]) => !(k in fx) && k !== "opacity"));
  const { x = 0, y = 0, opacity } = node;
  const [w, h] = [node.width ?? 0, node.height ?? 0];
  // Lo de detrás se ve filtrado a través de la caja del nodo, con sus esquinas.
  if (typeof fx.backdrop === "string") fx.backdrop = { filter: fx.backdrop, x: -w / 2, y: -h / 2, width: w, height: h, radius: node.radius };
  return group({ x: x + w / 2, y: y + h / 2, ...fx, opacity, ...(w && h && { box: [-w / 2, -h / 2, w, h] }) }, { ...leaf, x: -w / 2, y: -h / 2 });
}

const round5 = (v) => Math.round(v * 1e5) / 1e5;
/** Lo que mide el vídeo de unos datos de `fullgpu track`; si no lo son, lo dice trackedAt. */
const sizeOfPaths = (by) => ({ w: by?.width, h: by?.height });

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
 * Un sonido que cambia de velocidad llega como un tramo por fotograma: une los seguidos de la misma fuente en uno con `times`, los
 * puntos [fotograma, segundo de la fuente] por los que pasa. `step`: de cuántos en cuántos fotogramas se ha mirado. `changed(src)`: sus
 * efectos han cambiado por el camino.
 */
function ramps(clips, fps, step, changed) {
  const out = [];
  for (const c of clips) {
    const [f] = c.levels.keys();
    if (c.levels.size > 1 || !(c.whileShown || c.at != null)) {
      out.push(c);
      continue;
    }
    // El inicio de una <Sequence> que empieza en cada fotograma está redondeado a fotogramas: si cuadra, vale lo que da la velocidad.
    const rounded = c.at == null && Math.abs(c.from - f) < 1e-6;
    const at = c.at ?? c.startFrom + ((f - c.from) / fps) * c.rate;
    const [ahead] = out.filter((r) => r.ramp && r.next === f && r.span === c.span && r.src === c.src && r.preservePitch === c.preservePitch).sort((a, b) => (b.treated === c.treated) - (a.treated === c.treated) || Math.abs(a.due - at) - Math.abs(b.due - at));
    const joins = ahead && Math.abs(ahead.due - at) < RAMP.gap * step;
    const due = joins && rounded && Math.abs(ahead.due - at) <= step / fps + 1e-9 ? ahead.due : at;
    const next = { next: f + step, due: due + (c.rate * step) / fps };
    if (joins) {
      if (ahead.treated !== c.treated) changed(c.src);
      Object.assign(ahead, next).ramp.push([f, due]);
      for (const [k, v] of c.levels) ahead.levels.set(k, v);
    } else out.push({ ...c, ...next, levels: new Map(c.levels), ramp: [[f, at]], alone: c });
  }
  return out.map(({ ramp, alone, due, next, ...c }) => {
    if (!ramp) return c;
    if (ramp.length === 1 && alone.at == null) return alone;
    const [from] = ramp[0];
    const times = [...ramp, [next, due]].map(([f, at]) => [round5((f - from) / fps), round5(at)]);
    return { ...c, from, seconds: (ramp.length * step) / fps, startFrom: times[0][1], rate: 1, whileShown: true, times };
  });
}

/**
 * Tramo de audio del motor (con su `src`) a partir de un sonido y del volumen que tuvo en cada fotograma; null si no se oye.
 * `first` es el fotograma que será el 0 de la salida, `step`, de cuántos en cuántos se han mirado, y `limit`, los segundos que
 * se oyen como mucho desde `first`.
 */
function soundClip({ src, from, startFrom, seconds, rate, preservePitch, whileShown, levels, times, treated }, { first, fps, step = 1, limit = Infinity }) {
  let [fromSec, srcStartSec, durationSec] = [from / fps, startFrom, seconds];
  const shown = [...levels.keys()];
  if (whileShown) {
    const late = shown[0] / fps - fromSec;
    // Menos de un fotograma no es tarde: el tramo empieza entre dos (las vueltas de un loop).
    if (late > (step - 1e-6) / fps) [fromSec, srcStartSec, durationSec] = [fromSec + late, round5(srcStartSec + late * rate), durationSec - late];
    const cut = (shown.at(-1) + step) / fps - fromSec;
    if (cut < durationSec - 1e-9) durationSec = round5(cut);
  }
  fromSec -= first / fps;
  if (fromSec < 0) {
    srcStartSec -= fromSec * rate;
    durationSec += fromSec;
    fromSec = 0;
  }
  if (fromSec + durationSec > limit) durationSec = round5(limit - fromSec);
  if (durationSec <= 0) return null;

  // Volumen por fotograma. Uno en el que no salió el nodo es silencio con whileShown; si no, sigue como estaba.
  const start = Math.round((fromSec + first / fps) * fps * 1e6) / 1e6;
  const points = [];
  let level = levels.get(shown[0]);
  for (let f = shown[0]; f <= shown.at(-1); f += step) {
    level = levels.get(f) ?? (whileShown ? 0 : level);
    if (f > start - step && f < start + durationSec * fps) points.push([round5((f - start) / fps), round5(level)]);
  }
  const fixed = points.every(([, v]) => v === points[0][1]);
  if (fixed && level === 0) return null;
  const clip = { src, fromSec, srcStartSec, durationSec };
  if (rate !== 1) clip.rate = rate;
  if (times) clip.times = times;
  if ((rate !== 1 || times) && !preservePitch) clip.preservePitch = false;
  if (!fixed) clip.volume = simplify(points);
  else if (level !== 1) clip.volume = level;
  return Object.assign(clip, treated);
}

const even = (v) => Math.max(2, Math.ceil(v / 2) * 2);

// Un vídeo que cambia de velocidad lleva el momento de la fuente de cada fotograma (`times`), y un solo decodificador los sigue.
// Hacia atrás hay que tener en memoria todo el tramo; hacia delante, un tramo sin fin retendría los fotogramas que lo usan.
const RAMP = { forward: 300, backward: 16, gap: 1 };
/** ¿Puede seguir un plano, que ya ha pasado por `times`, en el momento `at`? `gap`: segundos que puede saltar. */
function follows(times, at, gap) {
  const [last, way] = [times.at(-1), Math.sign(times.at(-1) - times[0])];
  const step = Math.abs(at - last) < 1e-9 ? 0 : Math.sign(at - last);
  if (Math.abs(at - last) > gap || (step && way && step !== way)) return false;
  const back = (step || way) < 0;
  return times.length < (back ? RAMP.backward : RAMP.forward);
}

/** Tamaño { w, h } con el que se ve un vídeo, o null si solo tiene sonido. */
export const probeSize = (file) => shownSize(probeFile(file));
/** Lo mismo sin parar el hilo: varios vídeos se miran a la vez. */
export const probeSizeLater = async (file) => shownSize(await probeLater(file));

/** Los archivos de los vídeos de un árbol de nodos que se ven en el fotograma `frame`. */
function videosIn(node, frame) {
  if (Array.isArray(node)) return node.flatMap((n) => videosIn(n, frame));
  if (!node || node.opacity <= 0) return [];
  if (node.type === "group") return videosIn([node.children, node.matte?.by ?? node.matte], frame);
  if (node.type === "transition") return videosIn([node.before, node.after], frame);
  const local = frame - (node.from ?? 0);
  if (local < 0 || local >= (node.durationInFrames ?? Infinity)) return [];
  return node.type === "sequence" ? videosIn(node.render(local), local) : node.type === "video" ? [node.src] : [];
}

/** Segundos que dura un vídeo o un audio; null si ffprobe no lo sabe leer. */
export function probeDuration(file) {
  try {
    return Number.parseFloat(probeFile(file).format?.duration) || null;
  } catch {
    return null;
  }
}

/** Los píxeles que toca una caja del lienzo, aunque solo sea en parte. */
function touched([x, y, w, h]) {
  const [left, top] = [Math.floor(x + 1e-3), Math.floor(y + 1e-3)];
  return [left, top, Math.ceil(x + w - 1e-3) - left, Math.ceil(y + h - 1e-3) - top];
}

/** Dibujos de un rect en la caja `r` del lienzo: sus sombras, su relleno, las sombras interiores y su borde, de atrás adelante. */
function rectDraws(node, r, s, opacity) {
  const draws = [];
  const corners = cornersOf(node.radius, r, s);
  const { radius } = corners;
  const plain = corners.radii == null;
  const shadows = listOf(node.shadow).toReversed(); // la primera va encima
  for (const sh of shadows.filter((sh) => !sh.inset)) {
    if (!plain || sh.spread) {
      const d = outerShadow(sh, r, corners, s, opacity);
      if (d) draws.push(d);
      continue;
    }
    const at = [r[0] + (sh.x ?? 0) * s, r[1] + (sh.y ?? 0) * s, r[2], r[3]];
    const blur = (sh.blur ?? 0) * s;
    const m = 1.5 * blur; // 3 sigmas: más allá la gaussiana ya no se ve
    const quad = [at[0] - m, at[1] - m, at[2] + 2 * m, at[3] + 2 * m];
    const d = { kind: "shape", rect: at, quad, radius, softness: Math.max(1, blur), color: rgba(sh.color ?? "rgba(0,0,0,0.3)"), opacity };
    // clip: como CSS, la sombra no se ve debajo de la caja (importa con fondos translúcidos). Sin clip también
    // se ve, que es lo que usan los resplandores (un rect translúcido con una sombra grande).
    if (sh.clip) d.cutout = r;
    draws.push(d);
  }
  const { gradient } = node;
  const border = borderOf(node.border, s);
  if (!node.border || node.color || gradient) {
    const above = coverOf(node, corners, s);
    if (!plain || node.tile || (gradient && !isPlainGradient(gradient)) || above?.sides) draws.push(fillDraw(node, r, corners, s, opacity, above));
    else {
      const d = { kind: "shape", rect: r, quad: r, radius, softness: 1, color: rgba(gradient?.from ?? node.color ?? "#ffffff"), opacity };
      if (gradient) {
        // Ángulo CSS: 0deg hacia arriba, 90deg hacia la derecha.
        const a = ((gradient.angle ?? 180) * Math.PI) / 180;
        d.gradient = { to: rgba(gradient.to), dir: [Math.sin(a), -Math.cos(a)] };
      }
      if (above) d.under = [above.plain.width, above.plain.color[3]];
      draws.push(d);
    }
  }
  const widths = border?.sides?.widths ?? Array(4).fill(border?.plain?.width ?? 0);
  for (const sh of shadows.filter((sh) => sh.inset)) draws.push(innerShadow(sh, r, corners, widths, s, opacity));
  if (border?.plain && plain) draws.push({ kind: "shape", rect: r, quad: r, radius, softness: 1, color: border.plain.color, opacity, stroke: border.plain.width });
  else if (border) draws.push(borderDraw(border, r, corners, opacity));
  return draws;
}

/** Pasadas de unos filtros: un desenfoque, una por cada reducción a la mitad (hasta que sigma <= 6, como en gpu.rs) y dos más. */
const passes = (filters) => {
  const blurred = (sigma) => (sigma > 0.05 ? 2 + Math.max(0, Math.ceil(Math.log2(sigma / 6))) : 0);
  // Hasta cinco colores seguidos van en una.
  let colors = 0;
  return filters.reduce((n, f) => {
    if (f.kind === "color") return n + (colors++ % 5 === 0 ? 1 : 0);
    colors = 0;
    return n + (f.kind === "blur" ? blurred(f.sigma) : f.kind === "shadow" ? blurred(f.sigma) + 1 : f.kind === "grade" ? 1 : 0);
  }, 0);
};

/** Con la opción `layers` de compile(), las <Sequence> en las que está un dibujo, de fuera adentro: [{ key, name, from, to }]. */
export const LAYER = Symbol("layer");

/**
 * Dibujos que gasta el motor en una lista, como medida de lo que cuesta un fotograma. Una capa (un group con filtros, opacidad,
 * máscara o mezcla, o con un clip que no se puede juntar con el de fuera, `outer`) añade sus pasadas y la de mezclarla; lo de
 * detrás de un group, las suyas, una copia y pintarlo.
 */
export const drawCount = (draws, outer = null) =>
  draws.reduce((n, d) => {
    if (d.kind === "text") return n + (d.bg ? 2 : 1);
    if (d.kind === "transition") return n + 1 + drawCount(d.before) + drawCount(d.after);
    if (d.kind !== "group") return n + 1;
    const steps = [...(d.blur ? [{ kind: "blur", sigma: d.blur }] : []), ...(d.filters ?? [])];
    const layer = steps.length || (d.opacity ?? 1) < 1 || d.mask || d.matte || d.blend || d.isolate;
    const blend = layer ? passes(steps) + 1 + (d.blend && !["screen", "plus-lighter"].includes(d.blend) ? 1 : 0) : 0;
    const behind = (d.backdrop ? passes(d.backdrop.filters) + 2 : 0) + (d.matte ? drawCount(d.matte.draws) + 1 : 0);
    const turned = d.rotate != null || d.matrix != null;
    const clip = d.clip ? { ...d.clip, turned } : outer && { ...outer, turned: outer.turned || turned };
    const apart = d.clip && outer && !oneClip({ ...outer, turned: outer.turned || turned }, d.clip) ? 1 : 0;
    // Dentro de una capa se empieza sin recorte.
    return n + drawCount(d.draws, layer ? null : clip) + blend + behind + apart;
  }, 0);

/** Si el motor puede hacer dos recortes con uno solo (Clip::and en gpu.rs). */
function oneClip(a, b) {
  if (a.turned) return false;
  if (a.radius === 0 && b.radius === 0) return true;
  const holds = ({ rect: [x, y, w, h], radius }, { rect: [X, Y, W, H], radius: R }) => {
    const fits = (m) => X >= x + m && Y >= y + m && X + W <= x + w - m && Y + H <= y + h - m;
    return (fits(0) && fits(radius * 0.2929)) || (x === X && y === Y && w === W && h === H && R >= radius);
  };
  return holds(a, b) || holds(b, a);
}

/** Fotogramas cuyos mapas de bits pueden estar calculándose a la vez (en la GPU mientras JS prepara el siguiente). */
const IN_FLIGHT = 3;

/** Píxeles de un nodo bitmap: lo que da `data`, con el tamaño y el formato del nodo si no dice los suyos. */
async function pixelsOf(node, ...args) {
  const got = await (typeof node.data === "function" ? node.data(...args) : node.data);
  const own = got != null && !ArrayBuffer.isView(got) && !(got instanceof ArrayBuffer) ? got : { data: got };
  return { width: node.pixelWidth ?? Math.round(node.width), height: node.pixelHeight ?? Math.round(node.height), stride: node.stride, premultiplied: node.premultiplied, p3: node.p3, ...own };
}

/**
 * Compila una composición. `mediaRoot` es la carpeta desde la que se resuelven `src`; `probe(src)` devuelve el tamaño
 * de un vídeo, o null si no tiene imagen (por defecto ffprobe) y `sizeOf(src)`, el de una imagen con `fit` (con `sizeOf.load(src)`, se espera antes a que lo sepa). `warn(mensaje)` oye lo que no va a salir. `range: [inicio, fin)` compila solo esos fotogramas (fotogramas sueltos, tramos):
 * vídeo y audio se reajustan para que el fotograma `inicio` sea el 0 de la salida. `measure(specs)` mide textos (startMeasurer
 * en react/measure.mjs); solo hace falta para los trozos de texto que se mueven solos.
 * `frames: [[inicio, fin], ...]` (con el fin incluido) compila varios tramos, uno detrás de otro, y `every: n`, uno de cada n
 * fotogramas: el vídeo dura lo mismo, a 1/n de los fps. `scale` amplía el lienzo y lo que se pinta en él (los textos y los SVG se
 * rasterizan a ese tamaño), con el tamaño de salida en `size` si no es el redondeo hacia abajo. `alpha: true` conserva un fondo
 * transparente. `signal` (AbortSignal) lo deja a medias.
 * Con `sink(parte)` no devuelve el layout: lo entrega según se sabe, para pintarlo mientras se calcula (ver startEngine en
 * engine.mjs). Primero { scene }; luego partes con textos, imágenes, planos y fotogramas, y al final { audio, end: true }.
 * `bitmaps` (bitmapStore en bitmap.mjs) guarda los mapas de bits en archivos hasta que el motor los lee; quien lo pasa lo
 * cierra con dispose() cuando el motor acaba. Sin él, los archivos duran lo que el proceso; con null ni se calculan (solo se
 * quiere el sonido). `layers: true` apunta en cada dibujo de qué <Sequence> es (LAYER). `snapshot` da los píxeles de un layout de un fotograma, para lo que pasa por un shader del proyecto (ver develop()).
 */
export async function compile(comp, { mediaRoot = ".", probe = async (src) => probeSizeLater(mediaPath(mediaRoot, src)), sizeOf = sizeReader(mediaRoot, (src) => probeSize(mediaPath(mediaRoot, src))), range, frames: spans, every = 1, scale = 1, size, alpha = false, measure, sink, signal, warn = () => {}, loadFonts = true, bitmaps = bitmapStore(), snapshot = platformSnapshot, layers = false } = {}) {
  const { width, height, fps, durationInFrames, background, render } = comp;
  // Una composición React trae ya las suyas, y mide con ellas. En una página su FontBook puede ser de otra copia del SDK.
  const book = comp.fonts?.wrap ? comp.fonts : new FontBook({ mediaRoot, warn, signal, off: !loadFonts });
  if (book === comp.fonts) measure ??= comp.measure;
  else {
    for (const f of comp.fonts ?? []) book.add(f);
    if (measure) measure = book.wrap(measure);
  }
  const fonts = new Set();
  const texts = [];
  const textIds = new Map();
  const images = [];
  const imageIds = new Map();
  const svgs = [];
  const svgIds = new Map();
  const streams = []; // planos, por orden de aparición
  const playing = new Map(); // el último de cada vídeo (su clave)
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
  const textSizes = new Map(); // de los que se sabe: { id: [ancho, alto] }
  /** Lo que mide un texto o un SVG, para extentOf y overlaps. */
  const find = (id) => {
    const i = Number(/\d+$/.exec(id)[0]);
    return id[0] === "t" ? { ...texts[i], size: textSizes.get(id) } : svgs[i];
  };
  // Los group translúcidos en los que algo se pisa: al volver a pasar por ellos ya se sabe.
  const solid = new WeakSet();
  const imageId = (src) => {
    if (!imageIds.has(src)) {
      imageIds.set(src, `img${images.length}`);
      images.push({ id: `img${images.length}`, file: src });
    }
    return imageIds.get(src);
  };

  const svgId = (spec) => {
    const key = JSON.stringify(spec);
    if (!svgIds.has(key)) {
      svgIds.set(key, `svg${svgs.length}`);
      svgs.push({ id: `svg${svgs.length}`, ...spec });
    }
    return svgIds.get(key);
  };

  /** Lo que va a preguntarse a `sizeOf` de una imagen, en una página hay que haberlo cargado. */
  const naturalSize = (node) => (sizeOf.load && node.type !== "rect" && node.src && !node.tile && (node.fit ?? "fill") !== "fill" ? sizeOf.load(node.src) : null);

  /** Relleno de un rect o de una imagen, siempre como dibujos "paint": los que se pueden ver a través de un texto. */
  const fillDraws = (node, q, s, opacity) => {
    const corners = cornersOf(node.radius, q, s);
    if (node.type !== "image") return [fillDraw(node, q, corners, s, opacity)];
    const natural = node.tile ? null : sizeOf(node.src);
    const tile = node.tile ?? fitted(natural ? node.fit : "fill", node.position, node.width, node.height, natural);
    const source = svgSource(node);
    const art = source ? { svg: { id: svgId({ ...source, width: tile.width, height: tile.height }), scale: s } } : { image: imageId(node.src) };
    return [pictureDraw(art, tile, q, corners, s, opacity)];
  };

  /** Dibujos de una imagen o un SVG (`source`) en la caja `q` del lienzo. */
  const pictureDraws = (node, source, q, s, opacity) => {
    const corners = cornersOf(node.radius, q, s);
    const { width: w, height: h, fit = "fill" } = node;
    // Donde cae dentro de su caja, si no la llena estirada.
    const natural = fit === "fill" || node.tile ? null : sizeOf(node.src);
    const tile = node.tile ?? (natural && fitted(fit, node.position, w, h, natural));
    const above = coverOf(node, corners, s);
    const whole = !tile || (tile.x === 0 && tile.y === 0 && tile.width === w && tile.height === h && !tile.stepX && !tile.stepY);
    if (!source) {
      if (whole && !corners.radii && !above) return [{ kind: "image", id: imageId(node.src), quad: q, radius: corners.radius, opacity }];
      return [pictureDraw({ image: imageId(node.src) }, tile, q, corners, s, opacity, above)];
    }
    const [width, height] = tile ? [tile.width, tile.height] : [w, h];
    if (!(width > 0 && height > 0)) return [];
    const id = svgId({ ...source, width, height, ...(node.overflow && { overflow: true }) });
    if (corners.radii || tile?.stepX || tile?.stepY || above) return [pictureDraw({ svg: { id, scale: s } }, tile, q, corners, s, opacity, above)];
    const d = { kind: "svg", id, x: q[0] + (tile?.x ?? 0) * s, y: q[1] + (tile?.y ?? 0) * s, scale: s, opacity };
    const sticksOut = tile && (tile.x < 0 || tile.y < 0 || tile.x + width > w + 1e-6 || tile.y + height > h + 1e-6);
    return [node.radius > 0 || sticksOut ? { kind: "group", clip: { rect: q, radius: corners.radius }, draws: [d] } : d];
  };

  /** Ruta desde la carpeta de los medios de lo que hay que descargar o decodificar; lo demás, como está. */
  /** Los `lut` que venían de una URL -> su archivo. */
  const luts = new Map();
  const localSrc = async (src) => (isRemote(src) || isData(src) ? fromRoot(mediaRoot, isData(src) ? dataFile(src) : await download(src)) : src);

  const treatments = new Map(); // las opciones de cada sonido ya revisadas: las iguales son el mismo objeto
  const treatment = (node) => {
    const { denoise, loudness, audioEffects, duck } = node;
    if (denoise == null && loudness == null && audioEffects == null && duck == null) return undefined;
    const key = JSON.stringify([node.src, denoise, loudness, audioEffects, duck]);
    if (!treatments.has(key)) treatments.set(key, soundOptions(node));
    return treatments.get(key);
  };
  const changing = new Set();
  const steady = (src) => changing.has(src) || (changing.add(src), warn(`the effects, loudness, denoise and duck of ${src} cannot change while it plays: the first ones are used`));

  /** Anota que un sonido está en este fotograma y con qué volumen. */
  const hear = (key, node, ctx, props) => {
    const volume = node.volume ?? 1;
    const frame = ctx.start + ctx.frame;
    if (!Number.isFinite(volume)) throw new Error(`the volume of ${node.src} must be a number (got ${volume} in frame ${frame})`);
    const treated = treatment(node);
    if (clips.has(key) && clips.get(key).treated !== treated) {
      // El mismo sonido dos veces a la vez, con otros efectos, es otro; si no, es que han cambiado.
      if (clips.get(key).levels.has(frame)) key += `|${JSON.stringify(treated)}`;
      else steady(node.src);
    }
    if (!clips.has(key)) {
      const { src, preservePitch = true, whileShown = false } = node;
      clips.set(key, { src, preservePitch, whileShown, rate: node.playbackRate ?? 1, startFrom: node.startFrom ?? 0, at: node.at, treated, levels: new Map(), span, ...props });
    }
    clips.get(key).levels.set(frame, Math.max(0, volume));
  };

  let drawn; // el fotograma que se está compilando
  /** Tamaño de un vídeo. Los que salen por primera vez en un fotograma se piden a la vez: uno a uno, cincuenta tardan segundos. */
  const sizeOfVideo = (src) => {
    if (!sizes.has(src)) {
      for (const s of [src, ...videosIn(drawn.tree, drawn.frame)]) {
        if (sizes.has(s) || isRemote(s) || isData(s)) continue; // lo que aún no se ha descargado, cuando le toque
        const size = (async () => probe(s))();
        size.catch(() => {}); // fallará si se llega a pintar
        sizes.set(s, size);
      }
    }
    return sizes.get(src);
  };

  const measured = new Map();
  const measureOne = (spec) => {
    if (!measure) throw new Error("moving single words of a text needs to measure it: pass `measure` to compile() (the CLI does)");
    const key = JSON.stringify(spec);
    if (!measured.has(key)) measured.set(key, measure([spec]).then(([m]) => m));
    return measured.get(key);
  };

  // Tramos de la composición que salen: [first, last), y en qué fotograma de la salida empieza cada uno.
  const parts = [];
  for (const [first, last] of spans ? spans.map(([a, b]) => [a, b + 1]) : [range ?? [0, durationInFrames]]) {
    const at = parts.length ? parts.at(-1).at + Math.ceil((parts.at(-1).last - parts.at(-1).first) / every) : 0;
    parts.push({ first, last, at });
  }
  let span = parts[0]; // el que se está compilando
  const paint = alpha ? hexa : hex;
  const out = size ?? { width: Math.floor(width * scale + 1e-6), height: Math.floor(height * scale + 1e-6) };
  const scene = { width: out.width, height: out.height, fps: fps / every, background: paint(background), ...(scale !== 1 && { scale }) };
  let shown = new Map(); // vídeos del fotograma que se está compilando
  let maps = []; // y sus mapas de bits
  const pairs = new Map(); // transiciones de las que ya ha salido una escena
  let painted = []; // lo que se pinta aparte (nodos "painted")

  // El motor cuenta en fotogramas enteros desde el primero de la salida; lo que ya ha pasado de un vídeo se salta en la fuente.
  const placed = ({ id, file, w, h, look, slack, near, times, began, srcW, srcH, ...s }) => {
    const own = { id, file, w, h, ...look };
    // Si nunca llega a la mitad de su tamaño, un navegador leería su mipmap más pequeño que aún tenga un píxel por cada uno del lienzo
    // (ver level en compose.wgsl). Se decodifica al doble de ese, partiéndolo por la mitad, y lo que falta lo junta el shader: el
    // color viene a la mitad que la luz, y así no pierde nada.
    if (near > 2.002 && near < Infinity) {
      const halve = Math.floor(Math.log2(near) + 1e-3) - 1;
      [own.w, own.h] = [srcW, srcH].map((v) => Array.from({ length: halve }).reduce((n) => even(n / 2), even(v)));
      if (halve) own.halve = halve;
      own.shrink = near; // el Studio, que lo compila fotograma a fotograma, busca con él dónde se ve más grande
    }
    if (times) return { ...own, srcStartSec: Math.min(times[0], times.at(-1)), rate: 1, from: began, frames: times.length, times };
    const { first, last, at } = s.span;
    const skipped = Math.ceil((Math.max(first, Math.ceil(s.from)) - first) / every);
    const start = first + skipped * every;
    const end = Math.min(Math.ceil(s.from + s.frames - 1e-6), parts.length > 1 ? last : Infinity);
    const srcStartSec = start > s.from ? s.srcStartSec + ((start - s.from) / fps) * s.rate : s.srcStartSec;
    return { ...own, ...(slack && { slack }), srcStartSec, rate: s.rate, from: at + skipped, frames: Math.ceil((end - start) / every), ...(every > 1 && { step: every }) };
  };

  const frames = [];
  let frameCount = 0;
  const sent = { texts: 0, images: 0, svgs: 0, streams: new Set() };
  /** Las fuentes del proyecto que piden unos textos y que no habían salido antes. */
  const newFonts = async (specs) => (await book.need(specs)).filter((f) => !fonts.has(f) && fonts.add(f));
  /** Entrega lo que ya no va a cambiar después del fotograma `f`; un fotograma espera a que se sepan sus planos, salvo con `force`. */
  const deliver = async (f, force = false) => {
    const part = {};
    if (force) {
      for (const s of streams.values()) {
        if (sent.streams.has(s.id) || !frames.some((fr) => fr.used.has(s.id))) continue;
        s.w = even(s.srcW);
        s.h = even((s.w * s.srcH) / s.srcW);
        s.near = 1; // aún puede crecer
      }
    }
    for (const [k, all] of [["texts", texts], ["images", images], ["svgs", svgs]]) {
      if (all.length > sent[k]) part[k] = all.slice(sent[k]);
      sent[k] = all.length;
    }
    // Solo las de los textos de esta parte: mientras se buscan se compila el fotograma siguiente, que puede traer más.
    const fresh = await newFonts([...(part.texts ?? []), ...(part.svgs ?? [])]);
    if (fresh.length) part.fonts = fresh;
    // Un plano está decidido cuando ya se decodifica a su tamaño completo o ha pasado su último fotograma. En el primero aún no se
    // sabe si es un vídeo que cambia de velocidad.
    const over = (s) => (s.times ? s.last < frameCount : s.w === even(s.srcW) || s.span !== span || f + every >= s.from + s.frames - 1e-6);
    const ready = streams.filter((s) => !sent.streams.has(s.id) && (f === Infinity || (force && frames.some((fr) => fr.used.has(s.id))) || ((s.uses > 1 || s.last < frameCount) && over(s))));
    ready.forEach((s) => sent.streams.add(s.id));
    if (ready.length) part.streams = ready.map(placed);
    const held = frames.findIndex((fr) => [...fr.used].some((id) => !sent.streams.has(id)));
    const go = frames.splice(0, held < 0 ? frames.length : held);
    if (go.length) part.frames = go.map(({ draws }) => ({ draws }));
    if (Object.keys(part).length) await sink(part);
  };

  /** Termina el fotograma `f`, el `n` de la salida: cuando están sus mapas de bits, les pone su id y lo entrega. */
  const settle = async (n, f, frame, maps) => {
    bitmaps?.begin(n);
    // Con demasiado por leer se espera al motor; para que pueda leerlo tiene que tener los fotogramas de antes. De vez en
    // cuando se le escribe una parte vacía: si se ha cerrado, sink lo dice.
    const idle = async (turn) => {
      if (!sink) return false;
      if (turn === 0) await deliver(f - every, true);
      else if (turn % 25 === 0) await sink({});
      return true;
    };
    for (const { node, draw, pixels } of maps) {
      let entry = bitmaps.find(node.key);
      if (!entry) {
        const { release, ...own } = await (pixels ?? pixelsOf(node));
        try {
          entry = await bitmaps.put({ ...own, key: node.key }, idle);
        } finally {
          release?.();
        }
      }
      if (!placedBitmaps.has(entry)) images.push(bitmaps.spec(entry));
      placedBitmaps.add(entry);
      draw.id = entry.id;
    }
    frames.push(frame);
    if (sink) await deliver(f);
  };

  if (sink) await sink({ scene });
  const placedBitmaps = new WeakSet();
  const flight = [];
  let tail = Promise.resolve();
  let breath = performance.now();
  try {
    for (let f = Math.max(0, span.first), i = 0; ; f += every) {
      // Al acabar un tramo se sigue con el siguiente.
      while (span && f >= Math.min(span.last, durationInFrames)) {
        span = parts[++i];
        f = Math.max(0, span?.first ?? 0);
      }
      if (!span) break;
      // Quien puede cancelar (un Ctrl-C, un botón) y el progreso del motor necesitan un hueco de vez en cuando.
      if (signal && performance.now() - breath > 20) {
        await tick();
        breath = performance.now();
      }
      signal?.throwIfAborted();
      const draws = [];
      const ctx = { frame: f, start: 0, end: durationInFrames, tx: 0, ty: 0, s: scale, o: 1, m: mat.FLAT };
      const tree = await render({ frame: f, fps, width, height, durationInFrames, scale });
      drawn = { tree, frame: f };
      await walk(tree, ctx, draws);
      for (const p of painted.splice(0)) await develop(p, f);
      const n = frameCount++;
      const used = assign(f);
      const [frame, own] = [sink ? { draws, used } : { draws }, maps];
      [shown, maps] = [new Map(), []];
      pairs.clear();
      tail = tail.then(() => settle(n, f, frame, own));
      tail.catch(() => {}); // el error sale en el await de abajo
      flight.push(tail);
      while (flight.length > (own.length ? IN_FLIGHT : 0)) await flight.shift();
    }
    await tail;
  } finally {
    await tail.catch(() => {}); // que nada se quede escribiendo si falla un fotograma
  }

  /** Da a cada vídeo del fotograma `f` su plano; devuelve los ids de los que se usan. */
  function assign(f) {
    const used = new Set();
    const taken = new Set();
    const join = (s, v) => {
      taken.add(s);
      used.add(s.id);
      s.uses++;
      s.last = frameCount;
      if (v.w > s.w) [s.w, s.h] = [v.w, v.h];
      s.near = Math.min(s.near, v.near);
      for (const d of v.draws) d.source = s.id;
      playing.set(v.key, s);
    };
    const fresh = [];
    for (const v of shown.values()) {
      const s = playing.get(v.key);
      if (s && !s.times && !v.ramp) join(s, v);
      else fresh.push([v, s]);
    }
    for (const [v, own] of fresh) {
      // La misma fuente un momento después (o antes): el vídeo cambia de velocidad.
      const gone = (s) => s && !taken.has(s) && s.file === v.file && Object.keys(s.look).join() === Object.keys(v.look).join() && s.span === span && s.last === frameCount - 1 && !sent.streams.has(s.id) && (s.times || s.uses === 1);
      const goes = (s) => gone(s) && follows(s.times ?? [s.at], v.at, RAMP.gap * every);
      const s = goes(own) ? own : streams.findLast(goes);
      if (s) {
        (s.times ??= [s.at]).push(v.at);
        join(s, v);
        continue;
      }
      const lone = streams.findLast(gone);
      if (lone) lone.times ??= [lone.at]; // da un salto: de lo de antes solo se ve ese fotograma
      // Uno que se empieza a ver con el vídeo en marcha se decodifica desde ahí.
      const from = f > Math.ceil(v.from - 1e-6) ? f : v.from;
      const { file, look, slack, rate, at, srcW, srcH } = v;
      streams.push({ id: `v${streams.length}`, file, look, slack, near: Infinity, srcStartSec: v.startFrom + ((from - v.from) / fps) * rate, rate, from, frames: v.from + v.frames - from, w: 2, h: 2, srcW, srcH, at, span, began: frameCount - 1, uses: 0, times: v.ramp ? [at] : null });
      join(streams.at(-1), v);
    }
    return used;
  }

  /**
   * Pinta aparte lo que hay dentro de un nodo "painted" y se lo da a su `paint([píxeles de cada escena])`, que da los que se ven. Las
   * escenas se compilan aquí, antes de que el proyecto pase al fotograma siguiente: después, sus lienzos ya tendrían otra cosa.
   */
  async function develop({ node, scenes, map }, f) {
    const { width, height, density = scale, shots = ({ after }) => [after] } = node;
    const px = { width: Math.max(1, Math.round(width * density)), height: Math.max(1, Math.round(height * density)) };
    const still = { width, height, fps, durationInFrames, background: "transparent", softEdges: comp.softEdges, fonts: book };
    const pictures = [];
    for (const nodes of shots(scenes, { x: 0, y: 0, width, height })) {
      if (!nodes) {
        pictures.push(null);
        continue;
      }
      const own = await snapshot.store();
      const options = { mediaRoot, probe, sizeOf, range: [f, f + 1], scale: density, size: { width: even(px.width), height: even(px.height) }, alpha: true, measure, signal, warn, bitmaps: own, snapshot };
      const layout = await compile({ ...still, render: () => nodes }, options).catch((e) => {
        own.dispose?.();
        throw e;
      });
      const picture = snapshot.take(layout, { ...px, frame: f, mediaRoot, bitmaps: own });
      picture.catch(() => {}); // sale al usarla
      pictures.push(picture);
    }
    map.pixels = pixelsOf(map.node, pictures);
    map.pixels.catch(() => {});
    if (node.now) await map.pixels;
  }

  /** walk, y en los dibujos que salgan que no lo digan ya, de qué <Sequence> son. */
  async function layered(node, ctx, draws, path) {
    const from = draws.length;
    await walk(node, ctx, draws);
    for (let i = from; i < draws.length; i++) draws[i][LAYER] ??= path;
  }

  async function walk(node, ctx, draws) {
    if (!node) return; // como React: "", 0, false, null y undefined no pintan nada
    // Una URL se descarga (una vez) y una data: URL se escribe: el motor lee archivos.
    if (isRemote(node.src) || isData(node.src)) node = { ...node, src: await localSrc(node.src) };
    for (const src of lutsOf(node)) if (!luts.has(src)) luts.set(src, await localSrc(src));
    if (node.duck?.under) node = { ...node, duck: { ...node.duck, under: await Promise.all([node.duck.under].flat().map(localSrc)) } };
    if (Array.isArray(node)) {
      for (const n of node) await walk(n, ctx, draws);
      return;
    }
    const pt = (x, y) => [ctx.tx + x * ctx.s, ctx.ty + y * ctx.s];
    const box = (n) => [...pt(n.x ?? 0, n.y ?? 0), (n.width ?? 0) * ctx.s, (n.height ?? 0) * ctx.s];
    // Como CSS: el radio no pasa de la mitad del lado corto (si no, el SDF del motor deja de dibujar la forma).
    const round = (n, r) => cornersOf(n.radius, r, ctx.s).radius ?? 0;
    const opacity = ctx.o * (node.opacity ?? 1);

    switch (node.type) {
      case "group": {
        if (node.layer && layers) {
          const { layer, ...own } = node;
          return layered(own, ctx, draws, layer);
        }
        if (Array.isArray(node.clip?.radius)) return walk(boxed(node), ctx, draws);
        if (node.preserve3d && !flattens(node)) return space(node, ctx, draws);
        if (isPlain(node) && !node.backface) return plain(node, node, ctx, draws);
        const m = matrixOf(node);
        if (node.backface === "hidden" && mat.facesAway(m)) return unseen(node.children, ctx);
        return warped(node, mat.flatten(m), ctx, draws);
      }
      case "transition": {
        const { before, after, pair, ...props } = node;
        const scene = async (nodes) => {
          const list = [];
          if (nodes) await walk(nodes, { ...ctx, o: opacity > 0 ? 1 : 0 }, list);
          return list;
        };
        const d = { ...transitionDraw(props, box(node), opacity), before: await scene(before), after: await scene(after) };
        // Las dos escenas pueden venir en nodos distintos, con la misma `pair`: se pintan donde está la segunda, y donde estaba la
        // primera (que ya puede ir dentro de otro dibujo) no queda nada.
        const first = after && pairs.get(pair);
        if (first) {
          d.before = first.before;
          for (const k in first) delete first[k];
          Object.assign(first, { kind: "group", draws: [] });
          pairs.delete(pair);
        } else if (pair != null) pairs.set(pair, d);
        if (opacity > 0 && d.rect[2] > 0 && d.rect[3] > 0) draws.push(d);
        return;
      }
      case "painted": {
        // Interno, de React: ver develop(). Dos escenas con la misma `pair` van juntas, como en "transition".
        const { children, pair = node, side = "after", paint } = node;
        if (!snapshot || !bitmaps) return walk(children, ctx, draws);
        await unseen(children, ctx);
        const q = box(node);
        if (opacity <= 0 || !(q[2] > 0 && q[3] > 0)) return;
        const known = pairs.get(pair);
        // La misma otra vez, si se ha vuelto a pasar por aquí, o la otra escena. Con desenfoque de movimiento hay varias copias de las dos.
        const first = known && (known.seen.has(node) || !known.scenes[side]) ? known : null;
        if (first) {
          for (const k in first.map.draw) delete first.map.draw[k];
          Object.assign(first.map.draw, { kind: "group", draws: [] });
          painted.splice(painted.indexOf(first), 1);
          maps.splice(maps.indexOf(first.map), 1);
        }
        const draw = { kind: "image", id: null, quad: q, radius: 0, opacity };
        const own = { node, scenes: { ...first?.scenes, [side]: children }, seen: new Set([...(first?.seen ?? []), node]), map: { node: { ...node, data: paint }, draw, pixels: null } };
        painted.push(own);
        maps.push(own.map);
        pairs.set(pair, own);
        draws.push(draw);
        return;
      }
      case "sequence": {
        const local = ctx.frame - node.from;
        if (local < 0 || local >= node.durationInFrames) return;
        const start = ctx.start + node.from;
        const end = Math.min(ctx.end, start + node.durationInFrames);
        const inner = { ...ctx, frame: local, start, end };
        if (!layers) return walk(node.render(local), inner, draws);
        const name = node.name ?? "Sequence";
        const path = [...(ctx.path ?? []), { key: `${ctx.path?.at(-1).key ?? ""}/${name}@${round5(start)}+${round5(end - start)}`, name, from: start, to: end }];
        return layered(node.render(local), { ...inner, path }, draws, path);
      }
    }
    // Lo que no se ve se sigue oyendo, como en un navegador.
    const heard = node.type === "audio" || (node.type === "video" && node.volume != null);
    if (opacity <= 0 && !heard) return;
    const fx = asGroup(node);
    if (fx !== node) return walk(fx, ctx, draws);

    switch (node.type) {
      case "rect": {
        const parts = rectDraws(node, box(node), ctx.s, opacity);
        // softEdges (interno, en React): los bordes que caen entre dos píxeles se funden también por la derecha y por abajo, como en Chrome.
        if (comp.softEdges) for (const d of parts) if (d.kind === "shape" && d.quad.some((v) => Math.abs(v - Math.round(v)) > 1e-3)) d.quad = touched(d.quad);
        draws.push(...parts);
        return;
      }
      case "text": {
        if (Array.isArray(node.text) && node.text.some(isApart)) return walk(await splitText(node, measureOne), ctx, draws);
        if (hasShadow(node)) {
          if (opacity >= 1) return walk(shadowed(node), ctx, draws);
          // Se funden juntos: el texto no deja ver su propia sombra.
          const inner = [];
          await walk(shadowed({ ...node, opacity: 1 }), { ...ctx, o: 1 }, inner);
          draws.push({ kind: "group", draws: inner, opacity });
          return;
        }
        if (node.gradient) return walk(gradientText(node), ctx, draws);
        const [cx, cy] = pt(node.x ?? 0, node.y ?? 0);
        const { through } = node;
        const spec = textSpec(through ? tinted(node, "#000000") : node);
        const d = { kind: "text", id: textId(spec), cx, cy, opacity, scale: (node.scale ?? 1) * ctx.s };
        if (node.measured) textSizes.set(d.id, node.measured);
        if (node.anchor === "bottom") d.anchorBottom = true;
        if (node.align === "left") d.align = "left";
        if (through) {
          // Solo se ve el fondo, y solo a través de las letras. Sin caja propia ocupa la del texto.
          await naturalSize(through);
          const fill = through.width == null ? [{ ...fillDraw(through, null, { radius: 0 }, ctx.s, opacity) }] : fillDraws(through, box(through), ctx.s, opacity);
          draws.push(...fill.map((f) => ({ ...f, text: { ...d, opacity: 1 } })));
          return;
        }
        if (node.background) {
          const b = node.background;
          d.bg = { color: rgba(b.color ?? "#000000"), padX: (b.padX ?? 0) * ctx.s, padY: (b.padY ?? 0) * ctx.s, radius: (b.radius ?? 0) * ctx.s };
        }
        draws.push(d);
        return;
      }
      case "audio": {
        const from = ctx.start + (node.from ?? 0);
        hear(`${span.at}|audio|${node.src}|${from}|${node.startFrom ?? 0}|${node.at ?? ""}|${node.whileShown ? (node.playbackRate ?? 1) : ""}`, node, ctx, { from, seconds: node.durationInSeconds ?? (ctx.end - from) / fps });
        return;
      }
      case "svg":
      case "image": {
        const q = box(node);
        const source = svgSource(node);
        if (node.type === "svg" && !source) throw new Error(`svg() needs svg: "<svg ...>" or the src of an .svg file (got ${node.src ?? "nothing"})`);
        if (source && !(q[2] > 0 && q[3] > 0)) return;
        await naturalSize(node);
        draws.push(...pictureDraws(node, source, q, ctx.s, opacity));
        return;
      }
      case "bitmap": {
        const q = box(node);
        if (!bitmaps || !(q[2] > 0 && q[3] > 0)) return;
        // `shown(escala, fotograma, girado)`: su `key` y su `data`, que dependen de los píxeles por px a los que se ve.
        if (node.shown) node = { ...node, ...node.shown(ctx.s, ctx.start + ctx.frame, ctx.m !== mat.FLAT) };
        const { radii } = cornersOf(node.radius, q, ctx.s);
        const draw = { kind: "image", id: null, quad: q, radius: round(node, q), opacity }; // el id lo pone settle()
        // Con key puede que no haga falta; sin ella se empieza ya, que mientras tanto se prepara el fotograma siguiente.
        const pixels = node.key == null || node.shown ? pixelsOf(node) : null;
        pixels?.catch(() => {});
        maps.push({ node, draw, pixels });
        draws.push(radii ? { kind: "group", mask: { kind: "box", rect: q, radii }, draws: [draw] } : draw);
        return;
      }
      case "tracked":
      case "video": {
        const from = ctx.start + (node.from ?? 0);
        const frames = node.durationInFrames ?? ctx.end - from;
        const absFrame = ctx.start + ctx.frame;
        if (absFrame < from || absFrame >= from + frames - 1e-6) return;
        const startFrom = node.startFrom ?? 0;
        const rate = node.playbackRate ?? 1;
        const seen = (slack) => node.at ?? startFrom + slack + ((absFrame - from) / fps) * rate;
        // Primero qué trozo se ve, y luego lo que se mueve para que no tiemble.
        const data = node.reframe || node.stabilize;
        if (data) {
          const { [node.reframe ? "reframe" : "stabilize"]: _, ...plain } = node;
          const [pick, apply] = node.reframe ? [reframedAt, reframed] : [steadyAt, steadied];
          const now = pick(data, ...shownAt(node, data, absFrame - from, fps));
          const natural = node.type === "tracked" ? sizeOfPaths(node.by) : await sizeOfVideo(node.src);
          return walk(natural ? apply(plain, natural, now) : plain, ctx, draws);
        }
        if (node.type === "tracked") {
          const tracks = wanted(trackedAt(node.by, ...shownAt(node, node.by, absFrame - from, fps)), node.only);
          return tracks.length ? walk(attached(node, sizeOfPaths(node.by), tracks), ctx, draws) : undefined;
        }
        const look = { ...(node.transparent === false && { opaque: true }), ...(node.toneMapped === false && { raw: true }), ...(node.smooth && { smooth: true }) };
        // Con el margen, ningún fotograma de la fuente caería justo encima de uno: en uno suave lo suma el motor si al final no lo es.
        const slack = node.slack ?? 0;
        const begin = startFrom + (node.smooth ? 0 : slack);
        const key = `${span.at}|${node.id ?? `${node.src}|${from}|${startFrom}|${node.at ?? ""}|${rate}|${Object.keys(look)}`}`;
        if (node.volume != null) hear(`video|${key}|${node.at ?? ""}`, node, ctx, { from, seconds: (Math.min(from + frames, span.last, durationInFrames) - from) / fps });
        if (opacity <= 0) return;
        const src = await sizeOfVideo(node.src);
        if (!src) return warn(`${node.src} has no video track, so it shows nothing`, node.src);
        let r = box(node);
        let uv = [0, 0, 1, 1];
        let visible = [1, 1];
        const corners = cornersOf(node.radius, r, ctx.s);
        const outer = r;
        if (node.position != null || node.fit === "none" || node.fit === "scale-down") {
          // Se ve lo que cae dentro de la caja.
          const [w, h] = [node.width, node.height];
          const t = fitted(node.fit ?? "cover", node.position, w, h, src);
          const [x0, y0, x1, y1] = [Math.max(0, t.x), Math.max(0, t.y), Math.min(w, t.x + t.width), Math.min(h, t.y + t.height)];
          if (x1 <= x0 || y1 <= y0) return;
          uv = [(x0 - t.x) / t.width, (y0 - t.y) / t.height, (x1 - t.x) / t.width, (y1 - t.y) / t.height];
          visible = [uv[2] - uv[0], uv[3] - uv[1]];
          r = [r[0] + x0 * ctx.s, r[1] + y0 * ctx.s, (x1 - x0) * ctx.s, (y1 - y0) * ctx.s];
        } else if (node.fit === "contain") {
          const scale = Math.min(r[2] / src.w, r[3] / src.h);
          const [w, h] = [src.w * scale, src.h * scale];
          r = [r[0] + (r[2] - w) / 2, r[1] + (r[3] - h) / 2, w, h];
        } else if ((node.fit ?? "cover") === "cover" && (r[2] > 0 || r[3] > 0)) {
          const scale = Math.max(r[2] / src.w, r[3] / src.h);
          visible = [Math.min(1, r[2] / scale / src.w), Math.min(1, r[3] / scale / src.h)];
          uv = [(1 - visible[0]) / 2, (1 - visible[1]) / 2, (1 + visible[0]) / 2, (1 + visible[1]) / 2];
        }
        const at = seen(node.smooth ? 0 : slack);
        if (!shown.has(key)) shown.set(key, { key, file: node.src, startFrom: begin, ...(node.smooth && slack && { slack }), rate, from, frames, at, ramp: node.at != null, look, near: Infinity, w: 2, h: 2, srcW: src.w, srcH: src.h, draws: [] });
        const v = shown.get(key);
        v.near = Math.min(v.near, src.w / (r[2] / visible[0]), src.h / (r[3] / visible[1]));
        // Decodifica a la resolución con la que se ve (lo visible ocupa r[2] px), sin pasar del tamaño de la fuente.
        const w = Math.min(src.w, r[2] / visible[0]);
        if (w > v.w) {
          v.w = even(w);
          v.h = even((v.w * src.h) / src.w);
        }
        const d = { kind: "video", source: null, rect: r, quad: r, radius: round(node, r), softness: 1, opacity, uv };
        v.draws.push(d);
        // Con esquinas distintas se recorta como una capa.
        draws.push(corners.radii ? { kind: "group", mask: { kind: "box", rect: outer, radii: corners.radii }, draws: [d] } : d);
        return;
      }
      default:
        throw new Error(`nodo desconocido: ${node.type}`);
    }
  }

  /** Lo que no se ve se sigue oyendo. */
  function unseen(node, ctx) {
    return walk(node, { ...ctx, o: 0 }, []);
  }

  /** Un group que solo desplaza, escala y gira ({ x, y, scale, rotate } de `place`). */
  function plain(node, place, ctx, draws) {
    const [tx, ty] = [ctx.tx + (place.x ?? 0) * ctx.s, ctx.ty + (place.y ?? 0) * ctx.s];
    const angle = (((place.rotate ?? 0) % 360) * Math.PI) / 180;
    // Los hijos se describen sin girar; el motor gira el grupo entero en torno a (tx, ty).
    const turn = angle ? { rotate: [angle, tx, ty] } : null;
    return grouped(node, { ...ctx, tx, ty, s: ctx.s * (place.scale ?? 1), m: turn ? mat.compose(ctx.m, turnAbout(...turn.rotate)) : ctx.m }, turn, ctx, draws);
  }

  /** Pinta los hijos de un group en las coordenadas `own` y con su efecto; `turn`: lo que el motor hace luego con ellas. */
  async function grouped(node, own, turn, ctx, draws) {
    const { tx, ty, s } = own;
    const opacity = ctx.o * (node.opacity ?? 1);
    const { clip, mask, backdrop } = node;
    const place = ({ x = 0, y = 0, width = 0, height = 0, radius }) => {
      const rect = [tx + x * s, ty + y * s, width * s, height * s];
      return { rect, ...cornersOf(radius, rect, s) };
    };
    const fx = {};
    if (opacity > 0) {
      const steps = node.filter == null ? [] : stepsOf(node.filter);
      const only = onlyBlur(steps);
      const blur = Math.hypot(node.blur ?? 0, only ?? 0) * s;
      // El color se corrige antes que nada: `blur` va delante de los filtros, así que con él pasa a ser uno más.
      const grade = scaleSteps(gradeSteps(node, (src) => imageId(luts.get(src) ?? src)), s);
      if (blur > 0 && !grade.length) fx.blur = blur;
      const filters = [...grade, ...(blur > 0 && grade.length ? [{ kind: "blur", sigma: blur }] : []), ...(only == null ? scaleSteps(steps, s) : [])];
      if (filters.length) fx.filters = filters;
      if (backdrop) fx.backdrop = { filters: scaleSteps(stepsOf(backdrop.filter), s), ...place(backdrop) };
      const blend = blendOf(node.blend);
      if (blend) fx.blend = blend;
      if (node.isolate === true) fx.isolate = true;
      if (mask) fx.mask = true;
    }
    const matte = matteOf(node);
    if (matte) {
      const { by, ...how } = matte;
      const shape = [];
      await walk(by, { ...own, o: opacity > 0 ? 1 : 0 }, shape);
      if (opacity > 0 && (shape.length || !how.invert)) fx.matte = { draws: shape, ...how };
    }
    let layer = Object.keys(fx).length > 0 || solid.has(node);
    // Como una capa, la opacidad se aplica a lo ya compuesto y no a cada hijo.
    let inner = [];
    await walk(node.children, { ...own, o: layer ? 1 : opacity }, inner);
    if (!layer && (opacity < 1 || node.isolate)) {
      const { blend, backdrop } = looksBehind(inner);
      // isolate: "auto" (interno, de React): como en un navegador, lo que se solapa en una caja translúcida no se transparenta
      // entre sí. Si nada se solapa da lo mismo, y sale más barato multiplicar.
      const shows = () => node.isolate === "auto" && (node.opacity ?? 1) < NEARLY_OPAQUE && overlaps(inner, find);
      if (opacity > 0 && opacity < 1 && (blend || backdrop || shows())) {
        layer = true;
        solid.add(node);
        inner = [];
        await walk(node.children, { ...own, o: 1 }, inner);
      } else if (node.isolate && blend) layer = fx.isolate = true;
    }
    if (!turn && !layer && !clip) return void draws.push(...inner);
    if ((!inner.length && !fx.backdrop) || (fx.matte && !fx.matte.draws.length)) return;
    const g = { kind: "group", draws: inner, ...turn };
    if (layer) Object.assign(g, fx, { mask: undefined, opacity });
    // El recorte y la máscara van en las coordenadas de los hijos, y giran con ellos.
    if (clip) g.clip = place(clip);
    delete g.mask;
    if (fx.mask) g.mask = placeMask(mask, own);
    if (fx.backdrop) {
      // Lo de detrás no pasa por el filtro del propio group, y lo de dentro no lo ve.
      const { blur, filters } = fx;
      const behind = looksBehind(inner);
      delete g.blur;
      delete g.filters;
      if (blur || filters || behind.blend || behind.backdrop) g.draws = [{ kind: "group", draws: inner, ...(blur && { blur }), ...(filters && { filters }), ...(!blur && !filters && { isolate: true }) }];
    }
    draws.push(g);
  }

  /** Caja [x, y, w, h] de lo que hay en un nodo, en sus coordenadas; null si no pinta nada. */
  async function boxOf(node, ctx) {
    if (node.box) return node.box;
    const list = [];
    await walk(node.children, { ...ctx, tx: 0, ty: 0, s: 1, o: 1, m: mat.FLAT }, list);
    const b = extentOf(list, find);
    return b && b[2] > b[0] && b[3] > b[1] ? [b[0], b[1], b[2] - b[0], b[3] - b[1]] : null;
  }

  /**
   * Un group que ve sus hijos a través de una homografía `h` (de sus coordenadas a las de fuera). Los hijos se describen al
   * tamaño con que se ven, que es del que depende la nitidez de textos, SVG y vídeos, y el motor los deforma al pintarlos.
   */
  async function warped(node, h, ctx, draws) {
    const same = mat.similarity(h);
    if (same) return plain(node, same, ctx, draws);
    const frame = mat.compose([ctx.s, 0, ctx.tx, 0, ctx.s, ctx.ty, 0, 0, 1], h);
    const total = mat.compose(ctx.m, frame);
    let s = 0;
    if (Math.abs(mat.determinant(h)) > 1e-9) {
      if (total[6] === 0 && total[7] === 0) s = mat.stretch(total);
      else {
        const box = await boxOf(node, ctx);
        if (box) s = mat.seenScale(total, box, out.width, out.height);
      }
    }
    if (!(s > 1e-4)) return unseen(node.children, ctx); // de canto o detrás de la cámara
    s = Math.min(s, 64);
    const own = [1 / s, 0, 0, 0, 1 / s, 0, 0, 0, 1];
    const m = mat.compose(frame, own);
    const matrix = m[6] === 0 && m[7] === 0 ? [m[0], m[3], m[1], m[4], m[2], m[5]].map((v) => v / m[8]) : m;
    return grouped(node, { ...ctx, tx: 0, ty: 0, s, m: mat.compose(total, own) }, { matrix }, ctx, draws);
  }

  /** Un group con `preserve3d`: sus hijos están en el mismo espacio y se pintan de atrás adelante. */
  async function space(node, ctx, draws) {
    const planes = [];
    await gather(node.children, matrixOf(node), ctx, node.backface, planes);
    const seen = [];
    for (const p of planes) {
      const box = p.backface === "hidden" && mat.facesAway(p.m) ? null : await boxOf(p.node, p.ctx);
      if (box) seen.push({ ...p, node: { ...p.node, box }, points: mat.corners(p.m, box) });
      else await unseen(p.node.children, p.ctx);
    }
    const crossed = () => warn?.("3D planes that pass through each other are drawn one in front of the other, not cut where they meet");
    for (const i of mat.paintOrder(seen.map((p) => p.points), crossed)) {
      const p = seen[i];
      await warped(p.node, mat.flatten(p.m), p.ctx, draws);
    }
  }

  /** Planos de un espacio 3D: { m: su matriz, node: el group que lo pinta }. Lo que no es un group está en el plano del padre. */
  async function gather(node, m, ctx, backface, planes) {
    if (!node) return;
    if (Array.isArray(node)) {
      for (const n of node) await gather(n, m, ctx, backface, planes);
      return;
    }
    if (node.type === "sequence") {
      const local = ctx.frame - node.from;
      if (local < 0 || local >= node.durationInFrames) return;
      const start = ctx.start + node.from;
      return gather(node.render(local), m, { ...ctx, frame: local, start, end: Math.min(ctx.end, start + node.durationInFrames) }, backface, planes);
    }
    const n = asGroup(node);
    if (n.type === "group") {
      const own = mat.multiply(m, matrixOf(n));
      if (n.preserve3d && !flattens(n)) return gather(n.children, own, ctx, n.backface, planes);
      planes.push({ m: own, node: n, ctx, backface: n.backface });
      return;
    }
    const last = planes.at(-1);
    if (last?.shared && last.m === m && last.ctx === ctx) last.node.children.push(n);
    else planes.push({ m, node: group({}, [n]), ctx, backface, shared: true });
  }

  const sounds = ramps([...clips.values()], fps, every, steady).flatMap(({ span: { first, last, at }, ...c }) => {
    const clip = soundClip(c, { first, fps, step: every, limit: spans ? (Math.min(last, durationInFrames) - first) / fps : Infinity });
    if (clip && at) clip.fromSec = round5(clip.fromSec + (at * every) / fps);
    return clip ?? [];
  });
  const file = sounds[0]?.src;
  const audio = file ? { file, clips: sounds.map(({ src, ...c }) => (src === file ? c : { file: src, ...c })) } : null;
  if (sounds.some(ringing)) audio.endSec = round5((frameCount * every) / fps);
  await book.report([...texts, ...svgs], measure);
  if (sink) {
    await deliver(Infinity);
    await sink({ audio, end: true });
    return { scene, frameCount };
  }
  await newFonts([...texts, ...svgs]);
  return { scene: { ...scene, texts }, ...(fonts.size && { fonts: [...fonts] }), streams: streams.map(placed), audio, images, ...(svgs.length && { svgs }), frames };
}
