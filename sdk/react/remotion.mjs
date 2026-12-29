// Sustituto de `remotion` para el bundle de fullgpu-render: componentes y hooks de la API de Remotion 4 evaluados
// por el runtime propio. Los vídeos, audios e imágenes salen como nodos anfitrión que la capa de layout traduce al motor.
import { childName } from "../studio/timeline.mjs";
import { createElement as h, Fragment, Children, cloneElement, createContext, useContext, Timeline, CompositionCollector, setRoot, passThrough } from "./runtime.mjs";

export { interpolate, spring, measureSpring, Easing, interpolateColors } from "../animation.mjs";

const timeline = () => {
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
export const getInputProps = () => ({});
export const getRemotionEnvironment = () => ({ isStudio: false, isRendering: true, isPlayer: false, isReadOnlyStudio: false, isClientSideRendering: false });

let handles = 0;
export const delayRender = () => ++handles;
export const continueRender = () => {};
export const cancelRender = (err) => {
  throw err instanceof Error ? err : new Error(String(err));
};
export const prefetch = () => ({ free: () => {}, waitUntilDone: () => Promise.resolve() });

/** staticFile("x.mp4") -> "x.mp4": las rutas se resuelven desde la carpeta de medios (--media-root, como --public-dir). */
export const staticFile = (path) => String(path).replace(/^\/+/, "");
const mediaSrc = (src) => (/^[a-z]+:/i.test(src) ? src : staticFile(src));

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

export const AbsoluteFill = ({ style, children, ...rest }) => h("div", { ...rest, style: { ...fillStyle(rest.className), ...style } }, children);

const withTimeline = (value, layout, style, children, rest = {}) =>
  h(Timeline.Provider, { value }, layout === "none" ? children : h(AbsoluteFill, { ...rest, style }, children));

export function Sequence({ from = 0, durationInFrames = Infinity, layout = "absolute-fill", style, name, showInTimeline, premountFor, postmountFor, children, ...rest }) {
  const t = timeline();
  const frame = t.frame - from;
  const start = t.start + from;
  const track = t.track?.({ kind: "sequence", name: name ?? childName(children) ?? "Sequence", from: Math.max(t.start, start), to: Math.min(t.end, start + durationInFrames), hidden: showInTimeline === false });
  if (frame < 0 || frame >= durationInFrames) return null;
  const value = { ...t, track, frame, start, first: Math.max(t.first, start), end: Math.min(t.end, start + durationInFrames), duration: Number.isFinite(durationInFrames) ? durationInFrames : t.duration };
  return withTimeline(value, layout, style, children, rest);
}

function SeriesSequence() {
  throw new Error("<Series.Sequence> can only be used inside <Series>");
}

export function Series({ children }) {
  let from = 0;
  const parts = Children.toArray(children).map((child) => {
    if (child.type !== SeriesSequence) throw new Error("<Series> only accepts <Series.Sequence> children");
    const { durationInFrames, offset = 0, ...rest } = child.props;
    from += offset;
    const el = h(Sequence, { ...rest, key: child.key, from, durationInFrames });
    from += durationInFrames;
    return el;
  });
  return h(Fragment, null, parts);
}
Series.Sequence = SeriesSequence;

export function Loop({ durationInFrames, times = Infinity, layout = "absolute-fill", style, name, children }) {
  const t = timeline();
  const iteration = Math.floor(t.frame / durationInFrames);
  const track = t.track?.({ kind: "loop", name: `${name ?? "Loop"}${Number.isFinite(times) ? ` ×${times}` : ""}`, from: t.start, to: Math.min(t.end, t.start + times * durationInFrames) });
  if (t.frame < 0 || iteration >= times) return null;
  const start = t.start + iteration * durationInFrames;
  // Todas las vueltas llevan lo mismo dentro: a la línea de tiempo va la primera.
  const value = { ...t, track: iteration ? undefined : track, frame: t.frame % durationInFrames, start, first: Math.max(t.first, start), end: Math.min(t.end, start + durationInFrames), duration: durationInFrames };
  return withTimeline(value, layout, style, children);
}

export function Freeze({ frame, active = true, children }) {
  const t = timeline();
  const on = typeof active === "function" ? active(t.frame) : active;
  return on ? h(Timeline.Provider, { value: { ...t, frame } }, children) : children;
}

export const Img = ({ src, ...rest }) => h("img", { ...rest, src: mediaSrc(src) });

/** Volumen (número o función del fotograma) en el fotograma `frame` del sonido. */
function volumeAt(volume, frame) {
  const v = typeof volume === "function" ? volume(frame) : volume;
  if (!Number.isFinite(v)) throw new TypeError(`volume must be a number or a function that returns one (got ${v} for frame ${frame})`);
  return Math.max(0, v);
}

/** Nodo anfitrión de vídeo o audio con su tramo absoluto y el punto de inicio en la fuente. */
export function media(tag, props) {
  const { src, trimBefore, trimAfter, startFrom, endAt, playbackRate = 1, preservePitch = true, muted = false, volume = 1, loop, loopVolumeCurveBehavior = "repeat", ...rest } = props;
  const t = timeline();
  const { fps } = t.config;
  const before = trimBefore ?? startFrom ?? 0;
  const after = trimAfter ?? endAt;
  const file = mediaSrc(src);
  // Con loop, cada vuelta es un tramo propio, como con <Loop>; su duración puede no ser un número entero de fotogramas.
  const source = loop ? (after ?? (t.sourceDuration?.(file) ?? NaN) * fps) : after;
  const length = source == null || Number.isNaN(source) ? Infinity : (source - before) / playbackRate;
  const turn = loop && length > 0 && Number.isFinite(length) ? Math.floor(t.frame / length + 1e-9) : 0;
  const start = t.start + (turn ? turn * length : 0);
  const end = Math.min(t.end, start + length);
  t.track?.({ kind: tag, name: rest.name ?? file.split("/").pop(), src: file, from: t.start, to: loop ? t.end : end, hidden: rest.showInTimeline === false });
  if (t.start + t.frame >= end) return null;
  // El volumen cuenta desde el primer fotograma que se oye del tramo, no desde un `from` negativo.
  const heard = t.start + t.frame - t.first;
  const inTurn = turn && loopVolumeCurveBehavior === "repeat" ? t.start + t.frame - start : heard;
  const __media = { start, end, startFromSec: before / fps, rate: playbackRate, preservePitch, muted, volume: volumeAt(volume, Math.min(heard, inTurn)) };
  if (loop && length === Infinity) __media.unknownLoop = true;
  return h(tag, { ...rest, src: file, __media });
}

export const Video = (props) => media("video", props);
export const Html5Video = Video;
/** Como en Remotion, sin `transparent` un vídeo con transparencia sale opaco. */
export const OffthreadVideo = ({ transparent = false, ...props }) => media("video", { ...props, transparent });
export const Audio = (props) => media("audio", props);
export const Html5Audio = Audio;
passThrough(AbsoluteFill, Sequence, Series, Loop, Freeze, Img, Video, OffthreadVideo, Audio);

/** Durante getCompositions() registra la composición; al renderizar no pinta nada. */
export function Composition({ id, component, lazyComponent, durationInFrames, fps, width, height, defaultProps = {}, calculateMetadata, schema, still }) {
  const found = useContext(CompositionCollector);
  const folder = useContext(FolderPath);
  if (found) found.push({ id, component: component ?? lazyComponent, durationInFrames, fps, width, height, defaultProps, calculateMetadata, ...(schema && { schema }), ...(still && { still }), ...(folder.length && { folder }) });
  return null;
}
export const Still = (props) => h(Composition, { durationInFrames: 1, fps: 1, still: true, ...props });
/** Carpetas del Studio: nombres de fuera adentro. */
const FolderPath = createContext([]);
export const Folder = ({ name, children }) => h(FolderPath.Provider, { value: [...useContext(FolderPath), ...(name ? [name] : [])] }, children);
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

// Lo que usan por dentro los paquetes de Remotion que se empaquetan con el proyecto (@remotion/shapes). Los esquemas y el
// premontado son cosa del Studio: al renderizar no hacen nada.
export const Interactive = {
  withSchema: ({ Component }) => Component,
  baseSchema: {},
  transformSchema: {},
  textSchema: {},
  backgroundSchema: {},
  borderSchema: {},
  borderRadiusSchema: {},
};
export const Internals = {
  useUnsafeVideoConfig: () => useVideoConfig(),
  useMemoizedEffectDefinitions: (effects) => effects,
  resolveSequenceDuration: ({ durationInFrames = Infinity, playbackRate = 1, loop }) => (loop ? Infinity : durationInFrames / playbackRate),
  usePremounting: ({ style }) => ({ effectivePremountFor: 0, effectivePostmountFor: 0, freezeFrame: 0, isPremountingOrPostmounting: false, premountingActive: false, postmountingActive: false, premountingStyle: style }),
};
/** Los efectos de Remotion no están: el contenido sale sin ellos, y el layout avisa de `effects` como de cualquier estilo. */
export const HtmlInCanvas = ({ style, children }) => cloneElement(children, { style: { ...children.props.style, ...style, effects: true } });
export const VERSION = "4.0.0-fullgpu";
