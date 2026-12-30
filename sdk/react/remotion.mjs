// Sustituto de `remotion` para el bundle de fullgpu-render: componentes y hooks de la API de Remotion 4 evaluados
// por el runtime propio. Los vídeos, audios e imágenes salen como nodos anfitrión que la capa de layout traduce al motor.
import { createElement as h, Fragment, Children, cloneElement, createContext, Timeline, CompositionCollector, setRoot, isValidElement, lazy, passThrough } from "./runtime.mjs";
import { useContext } from "./hooks.mjs";
import { color as parseCss } from "./css.mjs";
import { activeEffects, createCurveSampler, EffectImage, EffectSolid, FrameTap, sourceTime } from "./effect-chain.mjs";
import { childName } from "../studio/timeline.mjs";
import { canvasReady, loadImage, videoFrame } from "#canvas";
import { listFiles, videoStill } from "#platform";
import { canPaintHtml, Sheet } from "./html-canvas.mjs";
import * as env from "./env.mjs";
import { localMedia, once } from "./assets.mjs";
import { warn } from "./env.mjs";
import { reframedAt } from "../follow.mjs";
import { steadyAt } from "../steady.mjs";

export { interpolate, spring, measureSpring, Easing, interpolateColors, assertValidInterpolateEasingOption, assertValidInterpolatePosterizeOption } from "../animation.mjs";
export { delayRender, continueRender, cancelRender } from "./env.mjs";
export { AnimatedImage } from "./animated.mjs";

export const timeline = () => {
  const t = useContext(Timeline);
  if (!t) throw new Error("useCurrentFrame() can only be called while rendering a composition");
  return t;
};

export const useCurrentFrame = () => timeline().frame;
export const useVideoConfig = () => {
  const t = timeline();
  return { ...t.config, durationInFrames: t.duration };
};
export const useCurrentScale = () => 1;
export const usePixelDensity = () => 1;
export const getInputProps = env.inputProps;
export const getRemotionEnvironment = () => ({ ...env.environment });
export const useRemotionEnvironment = getRemotionEnvironment;
export const useDelayRender = () => ({ delayRender: env.delayRender, continueRender: env.continueRender, cancelRender: env.cancelRender });
export const useBufferState = () => ({ delayPlayback: () => ({ unblock: () => {} }) });
export const useIsInsideNonPremountFreeze = () => timeline().frozen === true;
export const prefetch = (src) => ({ free: () => {}, waitUntilDone: () => Promise.resolve(src) });

/** staticFile("x.mp4") -> "x.mp4": las rutas se resuelven desde la carpeta de medios (--media-root, como --public-dir). */
export const staticFile = (path) => {
  const name = String(path).replace(/^\/+/, "");
  return env.statics.urls ? env.toFile(name) : name;
};

/** Archivos de la carpeta de medios. */
export const getStaticFiles = () => listFiles(env.mediaRoot(), warn).map(({ name, size, mtimeMs }) => ({ src: staticFile(name), name, sizeInBytes: size, lastModified: mtimeMs }));
export const watchStaticFile = () => ({ cancel: () => {} });

const FILL = { position: "absolute", top: 0, left: 0, right: 0, bottom: 0, width: "100%", height: "100%", display: "flex", flexDirection: "column" };
// Las clases de Tailwind que dicen lo mismo que alguno de los estilos de AbsoluteFill: un style propio no las dejaría mandar.
const FILL_CLASS = {
  top: /^(top|inset)-/, right: /^(right|inset)-/, bottom: /^(bottom|inset)-/, left: /^(left|inset)-/,
  width: /^w-/, height: /^h-/, flexDirection: /^flex-(row|col)/, display: /^(block|inline-block|inline|flex|inline-flex|flow-root|grid|inline-grid|contents|list-item|hidden)$/,
};
function fillStyle(className) {
  if (!className) return FILL;
  const names = String(className).split(/\s+/).map((c) => c.replace(/^.*:/, "").replace(/^!/, ""));
  return Object.fromEntries(Object.entries(FILL).filter(([k]) => !names.some((n) => FILL_CLASS[k]?.test(n))));
}

export const AbsoluteFill = ({ style, children, ...rest }) =>
  timed(rest, (own, crop) => h("div", { ...own, style: { ...fillStyle(own.className), ...style, ...crop?.(style) } }, children));
export const absoluteFillSchema = {};

// ---------- Tiempo ----------

/** Fotogramas de los hijos que pasan en los primeros `n` del padre. `rate`: la velocidad, o una función del fotograma. */
function played(rate, n) {
  if (typeof rate !== "function") return n * rate;
  let sum = 0;
  for (let i = 0; i < Math.floor(n); i++) sum += rate(i);
  return n > Math.floor(n) ? sum + rate(Math.floor(n)) * (n - Math.floor(n)) : sum;
}

/** Fotogramas del padre que tardan en pasar `length` de los hijos, contando desde el `skip` de estos. */
function lasting(rate, length) {
  if (typeof rate !== "function") return length / rate;
  if (!Number.isFinite(length)) return Infinity;
  for (let [left, n] = [length, 0]; n < 1e6; n++) {
    const step = rate(n);
    if (step >= left - 1e-9) return n + left / step;
    left -= step;
  }
  throw new Error("playbackRate must make the content advance");
}

function checkRate(rate) {
  if (typeof rate !== "function" && !(Number.isFinite(rate) && rate > 0)) throw new TypeError(`playbackRate must be a positive number or a function that returns one, got ${rate}`);
}

/**
 * Tramo de una línea de tiempo: la de sus hijos en este fotograma, o null si no está. `times`: vueltas como mucho.
 * Un fotograma local `f` se ve en el absoluto `start + f / rate`.
 */
function span(t, { from = 0, durationInFrames = Infinity, trimBefore = 0, playbackRate = 1, loop = false, loopBehavior = "repeat", times = Infinity }) {
  checkRate(playbackRate);
  const elapsed = t.frame - from;
  if (elapsed < 0) return null;
  if (loop && !Number.isFinite(durationInFrames)) throw new Error("loop needs a durationInFrames");
  const ramp = typeof playbackRate === "function";
  const extend = loop && ramp && loopBehavior === "extend";
  const length = extend ? NaN : lasting(playbackRate, durationInFrames);
  let [turn, since, local] = [0, elapsed, 0];
  if (extend) {
    const all = played(playbackRate, elapsed);
    turn = Math.floor(all / durationInFrames + 1e-9);
    local = all - turn * durationInFrames;
    since = 0;
  } else {
    if (loop) turn = Math.floor(elapsed / length + 1e-9);
    else if (elapsed >= length) return null;
    since = turn ? elapsed - turn * length : elapsed;
    local = played(playbackRate, since);
  }
  if (turn >= times) return null;
  const outer = t.rate ?? 1;
  const rate = ramp ? playbackRate(Math.floor(elapsed)) : playbackRate;
  const begin = t.start + (t.frame - since) / outer; // fotograma absoluto en que empieza (esta vuelta)
  return {
    ...t,
    frame: local + trimBefore,
    start: ramp ? t.now - (local + trimBefore) / (rate * outer) : begin - trimBefore / (rate * outer),
    first: Math.max(t.first, begin),
    end: Math.min(t.end, extend ? t.end : begin + length / outer),
    duration: Number.isFinite(durationInFrames) ? durationInFrames : t.duration,
    rate: rate * outer,
    ramp: t.ramp || ramp,
    trimmed: t.trimmed || trimBefore !== 0 || rate !== 1,
    loop: loop ? { iteration: turn, durationInFrames } : null,
  };
}

/** Lo que ocupa un tramo entero en la composición, para la línea de tiempo del Studio (ver studio/timeline.mjs). */
function extent(t, { from = 0, durationInFrames = Infinity, playbackRate = 1, loop, loopBehavior, times = Infinity, name, hidden }) {
  const outer = t.rate ?? 1;
  const start = t.start + from / outer;
  const all = loop && loopBehavior === "extend" ? lasting(playbackRate, durationInFrames * times) : lasting(playbackRate, durationInFrames) * (loop ? times : 1);
  const label = loop ? `${name ?? "Loop"}${Number.isFinite(times) ? ` ×${times}` : ""}` : (name ?? "Sequence");
  return { kind: loop ? "loop" : "sequence", name: label, from: Math.max(t.start, start), to: Math.min(t.end, start + all / outer), hidden };
}

const TIMING = ["from", "durationInFrames", "trimBefore", "playbackRate", "loop", "loopBehavior", "freeze", "hidden"];
const CROP = ["cropTop", "cropRight", "cropBottom", "cropLeft"];
// Cosas del Studio y del Player: al renderizar no hacen nada.
const STUDIO = ["name", "showInTimeline", "documentationLink", "premountFor", "postmountFor", "styleWhilePremounted", "styleWhilePostmounted", "refForOutline", "outlineRef", "stack", "controls", "pauseWhenLoading", "pauseWhenBuffering"];

/** Recorte de los props crop*, que son fracciones de la caja, como clip-path. Sigue las esquinas del `style`. */
function cropStyle(props) {
  const v = CROP.map((k) => Math.min(1, Math.max(0, props[k] ?? 0)));
  if (v.every((n) => n === 0)) return null;
  const inset = v.map((n) => `${n * 100}%`).join(" ");
  return (style) => ({ clipPath: `inset(${inset}${style?.borderRadius != null ? ` round ${typeof style.borderRadius === "number" ? `${style.borderRadius}px` : style.borderRadius}` : ""})` });
}

/**
 * Lo que comparten casi todos los componentes de Remotion: los props de tiempo (como si fueran dentro de una <Sequence>), los de
 * recorte y los del Studio. `render(resto, recorte)` recibe los demás. `keep`: props de tiempo que el componente entiende él solo;
 * `name` y `showInTimeline`, los de su tramo en la línea de tiempo.
 */
export function timed(props, render, keep = [], { name = props.name, showInTimeline = props.showInTimeline } = {}) {
  const [rest, time, crop] = [{ ...props }, {}, {}];
  let any = false;
  for (const k of TIMING) {
    if (keep.includes(k) || rest[k] === undefined) continue;
    any ||= rest[k] !== null;
    if (rest[k] !== null) time[k] = rest[k];
    delete rest[k];
  }
  for (const k of CROP) if (k in rest) (crop[k] = rest[k]), delete rest[k];
  for (const k of STUDIO) delete rest[k];
  const el = render(rest, cropStyle(crop));
  // En la línea de tiempo del Studio, los vídeos y audios (los que se quedan con parte del tiempo) se apuntan ellos.
  return any ? h(Sequence, { ...time, layout: "none", name: props.name, showInTimeline: keep.length ? false : props.showInTimeline }, el) : el;
}

const withTimeline = (value, layout, style, children, rest = {}) =>
  h(Timeline.Provider, { value }, layout === "none" ? children : h(AbsoluteFill, { ...rest, style }, children));

export function Sequence({ from, durationInFrames, trimBefore, playbackRate, loop, loopBehavior, freeze, hidden, times, layout = "absolute-fill", width, height, style, children, ...props }) {
  const t = timeline();
  const track = t.track?.(extent(t, { from, durationInFrames, playbackRate, loop, loopBehavior, times, name: props.name ?? (loop ? null : childName(children)), hidden: hidden || props.showInTimeline === false }));
  if (hidden) return null;
  const time = { from, durationInFrames, trimBefore, playbackRate, loop, loopBehavior, times };
  const value = span(t, time);
  if (!value) return null;
  // Todas las vueltas llevan lo mismo dentro: a la línea de tiempo va la primera. Con una velocidad que cambia, lo de dentro no tiene un sitio fijo.
  value.track = value.loop?.iteration || value.ramp ? undefined : track;
  if (track) value.layer = track.layer; // al exportar a un editor (timeline.mjs): de qué tramos es lo que se pinta aquí
  if (freeze != null) Object.assign(value, { frame: freeze, frozen: true });
  if (width != null || height != null) value.config = { ...t.config, ...(width != null && { width }), ...(height != null && { height }) };
  const { ref, ...rest } = props;
  for (const k of STUDIO) delete rest[k];
  const crop = cropStyle(rest);
  for (const k of CROP) delete rest[k];
  const box = { ...(width != null && { width }), ...(height != null && { height }), ...style, ...crop?.(style) };
  return withTimeline(value, layout, Object.keys(box).length ? box : style, children, rest);
}

/** Agrupa piezas en la línea de tiempo del Studio; al renderizar solo cuentan sus props de tiempo. */
export const Track = ({ children, ...props }) => h(Sequence, { ...props, layout: "none" }, children);
export const Marker = () => null;

/**
 * Fotograma local de los vídeos e imágenes animadas. Es el del momento de la salida aunque un componente de desenfoque de
 * movimiento pida otro a sus hijos: como en Remotion, todas sus copias enseñan la misma imagen.
 */
export const mediaFrame = () => {
  const t = timeline();
  return t.frozen ? t.frame : (t.now - t.start) * (t.rate ?? 1);
};

/** Hijos de una serie, también los que van dentro de fragmentos. */
export const seriesChildren = (children) =>
  Children.toArray(children).flatMap((c) => (isValidElement(c) && c.type === Fragment ? seriesChildren(c.props.children).map((k) => cloneElement(k, { key: `${c.key}${k.key}` })) : [c]));

function SeriesSequence() {
  throw new Error("<Series.Sequence> can only be used inside <Series>");
}

export function Series({ children, ...props }) {
  let from = 0;
  const parts = seriesChildren(children).map((child) => {
    if (child.type !== SeriesSequence) throw new Error("<Series> only accepts <Series.Sequence> children");
    const { durationInFrames, offset = 0, ...rest } = child.props;
    from += offset;
    const el = h(Sequence, { ...rest, key: child.key, from, durationInFrames });
    from += lasting(rest.playbackRate ?? 1, durationInFrames);
    return el;
  });
  return Object.keys(props).length ? h(Track, props, parts) : h(Fragment, null, parts);
}
Series.Sequence = SeriesSequence;

export const Loop = ({ durationInFrames, times, ...props }) => h(Sequence, { ...props, durationInFrames, times, loop: true });
/** Vuelta en la que va el <Loop> (o el tramo con `loop`) que envuelve al componente. */
Loop.useLoop = () => timeline().loop ?? null;

export function Freeze({ frame, active = true, children }) {
  const t = timeline();
  const on = typeof active === "function" ? active(t.frame) : active;
  // El Provider está siempre, para que los hijos sigan siendo los mismos al congelarse.
  return h(Timeline.Provider, { value: on ? { ...t, frame, frozen: true } : t }, children);
}

// ---------- Imágenes, vídeo y sonido ----------

export const Img = (props) =>
  timed(props, ({ src, effects, effectsOutputSize, onError, onImageError, onImageFrame, maxRetries, delayRenderRetries, delayRenderTimeoutInMilliseconds, crossOrigin, style, ...rest }, crop) => {
    if (src == null) throw new Error("<Img> needs a src");
    if (activeEffects(effects).length) {
      const { objectFit: fit = rest.fit, ...look } = { ...style, ...crop?.(style) };
      return h(EffectImage, { ...rest, src, fit, effects, effectsOutputSize, style: look });
    }
    return h(LocalImg, { ...rest, src, style: crop ? { ...style, ...crop(style) } : style });
  });
const LocalImg = ({ src, style, ...rest }) => h("img", { ...rest, ...(style && { style }), src: localMedia(src) });
LocalImg.displayName = "Img";

/** Una imagen en un <canvas>, para ponerle efectos: aquí, una imagen con su `fit`. */
export const CanvasImage = ({ fit = "fill", width, height, style, ...rest }) =>
  activeEffects(rest.effects).length ? h(Img, { ...rest, fit, width, height, style }) : h(Img, { ...rest, style: { ...(width != null && { width }), ...(height != null && { height }), ...(fit !== "fill" && { objectFit: fit }), ...style } });

/** Rectángulo de un color. */
export const Solid = (props) =>
  timed(props, ({ width, height, color = "transparent", effects, effectsOutputSize, pixelDensity, style, ref, ...rest }, crop) => {
    if (activeEffects(effects).length) return h(EffectSolid, { ...rest, width, height, color, effects, effectsOutputSize, pixelDensity, style: { ...style, ...crop?.(style) } });
    return h("div", { ...rest, style: { width, height, backgroundColor: color, ...style, ...crop?.(style) } });
  });

/** Una página web. La pinta un navegador ya instalado, si lo hay (ver iframe.mjs). */
export const IFrame = (props) =>
  timed(props, ({ style, ...rest }, crop) => {
    const look = crop ? { ...style, ...crop(style) } : style;
    return h("iframe", { ...rest, ...(look && { style: look }) });
  });
export function Artifact({ filename }) {
  warn(`<Artifact> is not supported yet: ${filename} is not written`);
  return null;
}
Artifact.Thumbnail = Symbol("Artifact.Thumbnail");

export class MediaPlaybackError extends Error {
  name = "MediaPlaybackError";
}

/** Volumen (número o función del fotograma) en el fotograma `frame` del sonido. */
function volumeAt(volume, frame) {
  const v = typeof volume === "function" ? volume(frame) : volume;
  if (!Number.isFinite(v)) throw new TypeError(`volume must be a number or a function that returns one (got ${v} for frame ${frame})`);
  return Math.max(0, v);
}

/** Nodo anfitrión de vídeo o audio con su tramo absoluto y el punto de inicio en la fuente. */
export function media(tag, props) {
  const { src, trimBefore, trimAfter, startFrom, endAt, playbackRate: own = 1, preservePitch = true, muted = false, volume = 1, slack = 0, loop, loopVolumeCurveBehavior = "repeat", ...rest } = props;
  const t = timeline();
  const { fps } = t.config;
  const name = { video: "Video", tracked: "Tracked" }[tag] ?? "Audio";
  if (src == null) throw new Error(`<${name}> needs a src`);
  const file = localMedia(src);
  if (rest.duck?.under) rest.duck = { ...rest.duck, under: [rest.duck.under].flat().map(localMedia) };
  const before = trimBefore ?? startFrom ?? 0;
  const after = trimAfter ?? endAt;
  const outer = t.rate ?? 1;
  // Con loop, cada vuelta es un tramo propio, como con <Loop>; su duración puede no ser un número entero de fotogramas.
  const source = loop ? (after ?? (t.sourceDuration?.(file) ?? NaN) * fps) : after;
  const sourceLength = source == null || Number.isNaN(source) ? Infinity : source - before;
  if (tag !== "tracked") t.track?.({ kind: tag, name: rest.name ?? file.split("/").pop(), src: file, from: t.start, to: loop ? t.end : Math.min(t.end, t.start + lasting(own, sourceLength) / outer), hidden: rest.showInTimeline === false });
  if (typeof own === "function" || t.ramp) {
    // La velocidad cambia: cada fotograma dice qué momento de la fuente le toca (ver `times` en compose.mjs).
    const v = span(t, { durationInFrames: sourceLength, playbackRate: own, loop: loop && sourceLength < Infinity, loopBehavior: rest.loopBehavior });
    if (!v) return null;
    delete rest.loopBehavior;
    const at = (before + v.frame) / fps;
    if (t.frozen) return frozen(tag, file, at, rest);
    const since = v.loop && loopVolumeCurveBehavior === "repeat" ? t.frame - v.loop.iteration * lasting(own, sourceLength) : t.frame;
    const __media = { start: t.now, end: t.now + 1, startFromSec: at, at: at + (rest.smooth ? 0 : slack), rate: v.rate, preservePitch, muted, volume: volumeAt(volume, since) };
    if (loop && sourceLength === Infinity) __media.unknownLoop = true;
    return h(tag, { ...rest, src: file, __media });
  }
  delete rest.loopBehavior;
  const playbackRate = own * outer;
  const began = t.start;
  const length = sourceLength / playbackRate;
  if (t.frozen) return frozen(tag, file, (before + (length < Infinity ? t.frame % (length * playbackRate) : t.frame * (playbackRate / outer))) / fps, rest);
  const turn = loop && length > 0 && Number.isFinite(length) ? Math.floor((t.now - began) / length + 1e-9) : 0;
  let start = began + (turn ? turn * length : 0);
  const end = Math.min(t.end, start + length);
  if (t.now >= end || t.now < start) return null;
  // El volumen cuenta desde el primer fotograma que se oye del tramo, no desde un `from` negativo.
  const heard = t.now - t.first;
  const inTurn = turn && loopVolumeCurveBehavior === "repeat" ? t.now - start : heard;
  let from = before;
  if (t.trimmed && start < t.first) {
    // Lo que se ha recortado no hace falta decodificarlo.
    from += (t.first - start) * playbackRate;
    start = t.first;
  }
  const __media = { start, end, startFromSec: from / fps, ...(slack && { slack }), rate: playbackRate, preservePitch, muted, volume: volumeAt(volume, Math.min(heard, inTurn) * outer) };
  if (loop && length === Infinity) __media.unknownLoop = true;
  return h(tag, { ...rest, src: file, __media });
}

/** Un vídeo dentro de un <Freeze> es una imagen fija, y no se oye. */
function frozen(tag, file, at, { style, transparent, toneMapped, smooth, stabilize, reframe, ...rest }) {
  if (tag === "tracked") {
    const { now } = timeline();
    return h(tag, { ...rest, stabilize, reframe, src: file, __media: { start: now, end: now + 1, at, still: true } });
  }
  if (tag !== "video") return null;
  const still = once(`still ${env.toFile(file)} ${at.toFixed(4)} ${transparent} ${toneMapped}`, () => videoStill(env.toFile(file), at, { transparent, toneMapped, warn }));
  return h("img", { ...rest, ...(stabilize && { steady: steadyAt(stabilize, at) }), ...(reframe && { centre: reframedAt(reframe, at) }), src: env.fromRoot(still), style: { objectFit: "contain", ...style } });
}

/** Un nodo de vídeo, dando sus fotogramas a su `onVideoFrame` si lo tiene. */
export function tapped(el) {
  if (typeof el?.props.onVideoFrame !== "function") return el;
  const { onVideoFrame, src, media: fx, __media: at = fx, transparent, toneMapped } = el.props; // media: el de un <EffectVideo>
  const { now, config } = timeline();
  const time = at && sourceTime(at, now, config.fps);
  const load = () => (at ? videoFrame(src, time, { rate: at.rate, fps: config.fps, transparent, toneMapped }) : loadImage(src)); // sin tramo es una imagen: está congelado
  return h(Fragment, null, el, h(FrameTap, { id: `${src}|${time}`, load, onVideoFrame }));
}

export const Video = (props) => tapped(media("video", props));
export const Html5Video = Video;
/** Como en Remotion, sin `transparent` un vídeo con transparencia sale opaco. */
export const OffthreadVideo = ({ transparent = false, ...props }) => Video({ ...props, transparent });
export const Audio = (props) => media("audio", props);
export const Html5Audio = Audio;
passThrough(AbsoluteFill, Sequence, Track, Series, Loop, Freeze, Img, LocalImg, CanvasImage, Solid, IFrame, Artifact, Video, OffthreadVideo, Audio);

/** Durante getCompositions() registra la composición; al renderizar no pinta nada. */
export function Composition({ id, component, lazyComponent, durationInFrames, fps, width, height, defaultProps = {}, calculateMetadata, schema, still }) {
  const found = useContext(CompositionCollector);
  const folder = useContext(FolderPath);
  if (found) found.push({ id, component: component ?? lazy(lazyComponent), durationInFrames, fps, width, height, defaultProps, calculateMetadata, ...(schema && { schema }), ...(still && { still }), ...(folder.length && { folder }) });
  return null;
}
export const Still = (props) => h(Composition, { durationInFrames: 1, fps: 1, still: true, ...props });
export const FolderContext = createContext({ folderName: null, parentName: null });
/** Carpetas del Studio: nombres de fuera adentro. */
const FolderPath = createContext([]);
export function Folder({ name, children }) {
  const path = useContext(FolderPath);
  if (!name) return h(Fragment, null, children);
  return h(FolderContext.Provider, { value: { folderName: name, parentName: path.join("/") || null } }, h(FolderPath.Provider, { value: [...path, name] }, children));
}
export const registerRoot = setRoot;

// random() determinista de Remotion: mismo valor para la misma semilla.
function mulberry32(a) {
  let t = a + 0x6d2b79f5;
  t = Math.imul(t ^ (t >>> 15), t | 1);
  t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
}
function hashCode(str) {
  let hash = 0;
  for (let i = 0; i < str.length; i++) {
    hash = (hash << 5) - hash + str.charCodeAt(i);
    hash |= 0;
  }
  return hash;
}
export function random(seed) {
  if (seed === null) return Math.random();
  if (typeof seed === "string") return mulberry32(hashCode(seed));
  if (typeof seed === "number") return mulberry32(seed * 10000000000);
  throw new Error("random() argument must be a number or a string");
}

// ---------- Interactive, efectos y lo que usan por dentro los paquetes ----------

// Los elementos de Interactive son los de HTML y SVG con props de tiempo y de recorte; editarlos es cosa del Studio.
const TAGS = "A Article Aside Button Code Div Em Footer H1 H2 H3 H4 H5 H6 Header Label Li Main Nav Ol P Pre Section Small Span Strong Ul Circle Ellipse G Line Path Rect Svg Text".split(" ");
const interactive = (tag) => (props) => timed(props, ({ style, ...rest }, crop) => h(tag, { ...rest, ...((style || crop) && { style: { ...style, ...crop?.(style) } }) }));
const SCHEMAS = ["base", "captions", "children", "transform", "text", "background", "border", "borderRadius", "crop", "svgPaint", "svgStroke", "premount", "sequence"];
export const Interactive = {
  ...Object.fromEntries(TAGS.map((name) => [name, Object.assign(interactive(name.toLowerCase()), { displayName: `Interactive.${name}` })])),
  ...Object.fromEntries(SCHEMAS.map((name) => [`${name}Schema`, {}])),
  withSchema: ({ Component }) => Component,
  /** Envuelve un componente con los props de tiempo y de recorte. */
  create: ({ Component, layout = "none" }) => (props) =>
    timed(props, ({ style, width, height, ...rest }, crop) => {
      const own = { ...style, ...crop?.(style) };
      if (layout === "none") return h(Component, { ...rest, ...(width != null && { width }), ...(height != null && { height }), ...((style || crop) && { style: own }) });
      return h(AbsoluteFill, { style: { overflow: "hidden", ...(width != null && { width }), ...(height != null && { height }), ...own } }, h(Component, rest));
    }),
};
passThrough(...TAGS.map((name) => Interactive[name]));

passThrough(...TAGS.map((name) => Interactive[name]));

export const Internals = {
  useUnsafeVideoConfig: () => (useContext(Timeline) ? useVideoConfig() : null),
  useMemoizedEffectDefinitions: (effects) => effects,
  createEffect: (definition) => createEffect(definition),
  createEffectImplementation: (implementation) => implementation,
  createCurveSampler,
  getEffectChainLink: () => null, // los efectos no se pasan texturas entre ellos: cada uno pinta en su lienzo
  processColor(value) {
    const [r, g, b, a] = parseCss(value);
    return ((Math.round(a * 255) << 24) | (Math.round(r) << 16) | (Math.round(g) << 8) | Math.round(b)) >>> 0;
  },
  resolveSequenceDuration: ({ durationInFrames = Infinity, playbackRate = 1, loop }) => (loop ? Infinity : durationInFrames / playbackRate),
  usePremounting: ({ style }) => ({ effectivePremountFor: 0, effectivePostmountFor: 0, freezeFrame: 0, isPremountingOrPostmounting: false, premountingActive: false, postmountingActive: false, premountingStyle: style }),
  useVideoEnabled: () => true,
  useAudioEnabled: () => true,
  useIsPlayer: () => env.environment.isPlayer,
  getRemotionEnvironment,
  baseSchema: {},
  sequenceSchema: {},
  textSchema: {},
  transformSchema: {},
  Log: { trace() {}, verbose() {}, info() {}, warn: (_options, ...args) => warn(args.join(" ")), error: (_options, ...args) => warn(args.join(" ")) },
};

// Pinta HTML en un <canvas> para pasarle efectos o lo que haga su onPaint (html-canvas.mjs). Si nada lee sus píxeles, va directo al motor.
export const HtmlInCanvas = (props) =>
  timed(props, ({ style, effects, ref, ...rest }, crop) => {
    const on = activeEffects(effects);
    const painted = (on.length || rest.onPaint || rest.onInit) && canPaintHtml("<HtmlInCanvas>", "its content is drawn as normal HTML");
    return h(Sheet, { ...rest, painted, effects: on, style: { ...style, ...crop?.(style) } });
  });
passThrough(HtmlInCanvas);
export const isHtmlInCanvasSupported = () => !canvasReady();
export const isHtmlInCanvasNestingSupported = isHtmlInCanvasSupported;
Object.assign(HtmlInCanvas, { isSupported: isHtmlInCanvasSupported, isNestingSupported: isHtmlInCanvasNestingSupported });
export const HTML_IN_CANVAS_UNSUPPORTED_MESSAGE = 'HTML in canvas needs the npm package "@napi-rs/canvas" in fullgpu-render: npm install @napi-rs/canvas';
export const getHtmlInCanvasUnsupportedMessage = () => HTML_IN_CANVAS_UNSUPPORTED_MESSAGE;
export const useHtmlInCanvasUnsupportedMessage = () => (isHtmlInCanvasSupported() ? null : HTML_IN_CANVAS_UNSUPPORTED_MESSAGE);
/** Fábrica de un efecto para `effects`; sus parámetros se comprueban al crearlo. */
export const createEffect = (definition) => {
  const make = (params = {}) => {
    definition.validateParams?.(params);
    return { definition, params, effectKey: `${definition.type}-${definition.calculateKey?.(params) ?? ""}`, memoized: false };
  };
  return Object.assign(make, { definition });
};
export const createEffectImplementation = (implementation) => implementation;

export const Experimental = {
  Clipper: () => null,
  Null: () => null,
  useIsPlayer: () => env.environment.isPlayer,
};
/** Ajustes de remotion.config.ts: aquí manda la CLI, así que se ignoran. */
export const Config = new Proxy({}, { get: (_t, name) => (typeof name === "string" ? () => warn(`Config.${name}() is ignored: use the options of the fullgpu CLI`) : undefined) });
export const VERSION = "4.0.552-fullgpu";
