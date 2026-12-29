// Sustituto de `remotion` para el bundle de fullgpu-render: componentes y hooks de la API de Remotion 4 evaluados
// por el runtime propio. Los vídeos, audios e imágenes salen como nodos anfitrión que la capa de layout traduce al motor.
import { createElement as h, Fragment, Children, cloneElement, createContext, useContext, Timeline, CompositionCollector, setRoot, isValidElement, lazy } from "./runtime.mjs";
import { childName } from "../studio/timeline.mjs";
import { listFiles, videoStill } from "#platform";
import * as env from "./env.mjs";
import { localMedia, once } from "./assets.mjs";
import { warn } from "./env.mjs";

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

/** Apunta una <Sequence> en la línea de tiempo del Studio, se vea o no en este fotograma. Da la función que apunta lo de dentro. */
function noted(t, { from = 0, durationInFrames = Infinity, playbackRate = 1, loop, loopBehavior, times = Infinity }, { name, showInTimeline }, children) {
  const outer = t.rate ?? 1;
  const begin = t.start + from / outer;
  const endless = loop && typeof playbackRate === "function" && loopBehavior === "extend";
  const to = endless ? t.end : begin + (lasting(playbackRate, durationInFrames) * (loop ? times : 1)) / outer;
  const label = loop ? `${name ?? "Loop"}${Number.isFinite(times) ? ` ×${times}` : ""}` : (name ?? childName(children) ?? "Sequence");
  return t.track({ kind: loop ? "loop" : "sequence", name: label, from: Math.max(t.first, begin), to: Math.min(t.end, to), hidden: showInTimeline === false });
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
  return any ? h(Sequence, { ...time, name, showInTimeline, layout: "none" }, el) : el;
}

const withTimeline = (value, layout, style, children, rest = {}) =>
  h(Timeline.Provider, { value }, layout === "none" ? children : h(AbsoluteFill, { ...rest, style }, children));

export function Sequence({ from, durationInFrames, trimBefore, playbackRate, loop, loopBehavior, freeze, hidden, times, layout = "absolute-fill", width, height, style, children, ...props }) {
  const t = timeline();
  if (hidden) return null;
  const time = { from, durationInFrames, trimBefore, playbackRate, loop, loopBehavior, times };
  const track = t.track && noted(t, time, props, children);
  const value = span(t, time);
  if (!value) return null;
  // Todas las vueltas llevan lo mismo dentro: a la línea de tiempo va la primera. Con la velocidad cambiando no hay un tramo que apuntar.
  if (track) value.track = value.loop?.iteration || value.ramp ? undefined : track;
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

/** Avisa de los efectos de Remotion (`effects`), que aún no se pintan. */
const noEffects = (effects, tag) => {
  if (effects?.length) warn(`effects on <${tag}> are not supported yet: it is drawn without them`);
};

export const Img = (props) =>
  timed(props, ({ src, effects, effectsOutputSize, onError, onImageError, onImageFrame, maxRetries, delayRenderRetries, delayRenderTimeoutInMilliseconds, crossOrigin, style, ...rest }, crop) => {
    noEffects(effects, "Img");
    if (src == null) throw new Error("<Img> needs a src");
    return h(LocalImg, { ...rest, src, style: crop ? { ...style, ...crop(style) } : style });
  });
const LocalImg = ({ src, style, ...rest }) => h("img", { ...rest, ...(style && { style }), src: localMedia(src) });

/** Una imagen en un <canvas>, para ponerle efectos: aquí, una imagen con su `fit`. */
export const CanvasImage = ({ fit = "fill", width, height, style, ...rest }) =>
  h(Img, { ...rest, style: { ...(width != null && { width }), ...(height != null && { height }), ...(fit !== "fill" && { objectFit: fit }), ...style } });

/** Rectángulo de un color. */
export const Solid = (props) =>
  timed(props, ({ width, height, color = "transparent", effects, effectsOutputSize, pixelDensity, style, ref, ...rest }, crop) => {
    noEffects(effects, "Solid");
    return h("div", { ...rest, style: { width, height, backgroundColor: color, ...style, ...crop?.(style) } });
  });

export function IFrame({ src }) {
  warn(`<IFrame> is not drawn: there is no browser to load ${src ?? "it"}`);
  return null;
}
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
  const { src, trimBefore, trimAfter, startFrom, endAt, playbackRate: own = 1, preservePitch = true, muted = false, volume = 1, loop, loopVolumeCurveBehavior = "repeat", name: label, showInTimeline, ...rest } = props;
  const t = timeline();
  const { fps } = t.config;
  const name = tag === "video" ? "Video" : "Audio";
  if (src == null) throw new Error(`<${name}> needs a src`);
  if (typeof own === "function" || t.ramp) warn(`a speed that changes over time (playbackRate as a function) is not supported yet on <${name}>: it plays at a fixed speed`);
  const file = localMedia(src);
  const before = trimBefore ?? startFrom ?? 0;
  const after = trimAfter ?? endAt;
  const outer = t.ramp ? 1 : (t.rate ?? 1);
  const playbackRate = (typeof own === "function" ? own(0) : own) * outer;
  const began = t.ramp ? t.first : t.start;
  // Con loop, cada vuelta es un tramo propio, como con <Loop>; su duración puede no ser un número entero de fotogramas.
  const source = loop ? (after ?? (t.sourceDuration?.(file) ?? NaN) * fps) : after;
  const length = source == null || Number.isNaN(source) ? Infinity : (source - before) / playbackRate;
  if (t.frozen) return tag === "video" ? frozen(file, (before + (length < Infinity ? t.frame % (length * playbackRate) : t.frame * (playbackRate / outer))) / fps, rest) : null;
  const turn = loop && length > 0 && Number.isFinite(length) ? Math.floor((t.now - began) / length + 1e-9) : 0;
  let start = began + (turn ? turn * length : 0);
  const end = Math.min(t.end, start + length);
  t.track?.({ kind: tag, name: label ?? file.split("/").pop(), src: file, from: Math.max(t.first, began), to: loop ? t.end : end, hidden: showInTimeline === false });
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
  const __media = { start, end, startFromSec: from / fps, rate: playbackRate, preservePitch, muted, volume: volumeAt(volume, Math.min(heard, inTurn) * outer) };
  if (loop && length === Infinity) __media.unknownLoop = true;
  return h(tag, { ...rest, src: file, __media });
}

/** Un vídeo dentro de un <Freeze> es una imagen fija, y no se oye. */
function frozen(file, at, { style, ...rest }) {
  const still = once(`still ${env.toFile(file)} ${at.toFixed(4)}`, () => videoStill(env.toFile(file), at));
  return h("img", { ...rest, src: env.fromRoot(still), style: { objectFit: "contain", ...style } });
}

export const Video = (props) => media("video", props);
export const OffthreadVideo = Video;
export const Html5Video = Video;
export const Audio = (props) => media("audio", props);
export const Html5Audio = Audio;

/** Durante getCompositions() registra la composición; al renderizar no pinta nada. */
export function Composition({ id, component, lazyComponent, durationInFrames, fps, width, height, defaultProps = {}, calculateMetadata, schema, still }) {
  const found = useContext(CompositionCollector);
  const folder = useContext(FolderContext);
  if (found) found.push({ id, component: component ?? lazy(lazyComponent), durationInFrames, fps, width, height, defaultProps, calculateMetadata, ...(schema && { schema }), ...(still && { still }), ...(folder.path && { folder: folder.path }) });
  return null;
}
export const Still = (props) => h(Composition, { durationInFrames: 1, fps: 1, still: true, ...props });
/** Carpetas del Studio. `path`: los nombres de fuera adentro. */
export const FolderContext = createContext({ folderName: null, parentName: null });
export function Folder({ name, children }) {
  const parent = useContext(FolderContext);
  const value = name ? { folderName: name, parentName: parent.path?.join("/") ?? null, path: [...(parent.path ?? []), name] } : parent;
  return h(FolderContext.Provider, { value }, children);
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

export const Internals = {
  useUnsafeVideoConfig: () => (useContext(Timeline) ? useVideoConfig() : null),
  useMemoizedEffectDefinitions: (effects) => effects,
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

/** Los efectos de Remotion no están: el contenido sale sin ellos, y el layout avisa de `effects` como de cualquier estilo. */
export const HtmlInCanvas = (props) => {
  if (props.effects && isValidElement(props.children)) return cloneElement(props.children, { style: { ...props.children.props.style, ...props.style, effects: true } });
  return timed(props, ({ width, height, children, style, effects, effectsOutputSize, onPaint, onInit, pixelDensity, ref, ...rest }, crop) => {
    noEffects(effects, "HtmlInCanvas");
    if (onPaint) warn("onPaint on <HtmlInCanvas> is not supported yet: its content is drawn as it is");
    return h("div", { ...rest, style: { position: "relative", width, height, overflow: "hidden", ...style, ...crop?.(style) } }, children);
  });
};
export const isHtmlInCanvasSupported = () => false;
export const HTML_IN_CANVAS_UNSUPPORTED_MESSAGE = "HTML in canvas is not supported by fullgpu-render.";
export const getHtmlInCanvasUnsupportedMessage = () => HTML_IN_CANVAS_UNSUPPORTED_MESSAGE;
export const createEffect = (definition) => Object.assign((params = {}) => ({ definition, params }), { definition });
export const createEffectImplementation = (implementation) => implementation;

export const Experimental = {
  Clipper: () => null,
  Null: () => null,
  useIsPlayer: () => env.environment.isPlayer,
};
/** Ajustes de remotion.config.ts: aquí manda la CLI, así que se ignoran. */
export const Config = new Proxy({}, { get: (_t, name) => (typeof name === "string" ? () => warn(`Config.${name}() is ignored: use the options of the fullgpu CLI`) : undefined) });
export const VERSION = "4.0.552-fullgpu";
