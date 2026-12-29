// Sustituto de `@remotion/transitions` y de todas sus rutas (`/fade`, `/slide`...). Los tiempos y los estilos son los que se ven en
// Remotion 4.0.552. Las presentaciones que allí son un shader sobre una captura de las escenas las hace el motor (ver
// ../transitions.mjs), con shaders propios.
import { interpolate, measureSpring, spring } from "../animation.mjs";
import { canPaintHtml, Painter, paintedTransition } from "./html-canvas.mjs";
import { AbsoluteFill, Sequence, seriesChildren, timeline } from "./remotion.mjs";
import { average, centered, checkShutter } from "./motion-blur.mjs";
import { useContext, useId, useLayoutEffect, useRef } from "./hooks.mjs";
import { createContext, createElement as h, Fragment, passThrough } from "./runtime.mjs";

// ---------- Tiempos ----------

export const linearTiming = ({ durationInFrames, easing }) => ({
  getDurationInFrames: () => durationInFrames,
  getProgress: ({ frame }) => interpolate(frame, [0, durationInFrames], [0, 1], { easing, extrapolateLeft: "clamp", extrapolateRight: "clamp" }),
});

export const springTiming = ({ config, durationInFrames, durationRestThreshold, reverse } = {}) => ({
  getDurationInFrames: ({ fps }) => durationInFrames ?? measureSpring({ config, threshold: durationRestThreshold, fps }),
  getProgress: ({ frame, fps }) => spring({ fps, frame, config, durationInFrames, durationRestThreshold, reverse }),
});

// ---------- TransitionSeries ----------

const Progress = createContext({ entering: 1, exiting: 0, isInTransitionSeries: false });
/** Cuánto ha entrado y salido la escena (0 a 1) que envuelve al componente. */
export const useTransitionProgress = () => useContext(Progress);

const only = (name) =>
  Object.assign(
    () => {
      throw new Error(`<TransitionSeries.${name}> can only be used inside <TransitionSeries>`);
    },
    { displayName: `TransitionSeries.${name}` },
  );
const [Scene, Transition, Overlay] = ["Sequence", "Transition", "Overlay"].map(only);

const integer = (v, what) => {
  if (!Number.isInteger(v)) throw new TypeError(`${what} must be an integer, got ${v}`);
  return v;
};

/** Lo que hay que pintar de la serie: escenas y encimeras, con el fotograma en que empiezan, y las transiciones de cada escena. */
function plan(children, fps) {
  const items = seriesChildren(children);
  const wrong = items.find((c) => ![Scene, Transition, Overlay].includes(c?.type));
  if (wrong) throw new Error("<TransitionSeries> only accepts <TransitionSeries.Sequence>, <TransitionSeries.Transition> and <TransitionSeries.Overlay> children");
  if (!items.some((c) => c.type === Scene) && items.length) throw new Error("<TransitionSeries> needs at least one <TransitionSeries.Sequence>");
  const transitionAt = (i) => {
    if (items[i]?.type !== Transition) return null;
    const { timing, presentation = slide(), motionBlur } = items[i].props;
    if (!timing) throw new Error("<TransitionSeries.Transition> needs a timing, such as linearTiming({ durationInFrames: 30 })");
    const blur = motionBlur && { shutterAngle: 180, samples: 16, ...motionBlur };
    if (blur) checkShutter(blur);
    return { timing, presentation, blur, length: timing.getDurationInFrames({ fps }) };
  };
  const [scenes, overlays] = [[], []];
  let end = 0; // en que acaba la última escena
  items.forEach((item, i) => {
    if (item.type !== Scene) {
      if (i && items[i - 1].type !== Scene) throw new Error("two transitions or overlays cannot be next to each other in a <TransitionSeries>: put a <TransitionSeries.Sequence> between them");
      if (item.type === Overlay) {
        const { durationInFrames, offset = 0, ...rest } = item.props;
        const from = end - Math.floor(integer(durationInFrames, "durationInFrames of <TransitionSeries.Overlay>") / 2) + integer(offset, "offset of <TransitionSeries.Overlay>");
        if (from < 0) throw new Error("a <TransitionSeries.Overlay> starts before frame 0: make it shorter or move it with offset");
        overlays.push({ key: item.key, from, durationInFrames, rest });
      }
      return;
    }
    const { durationInFrames, offset = 0, children: content, ...rest } = item.props;
    const length = durationInFrames / (typeof rest.playbackRate === "number" ? rest.playbackRate : 1);
    const [entering, exiting] = [transitionAt(i - 1), transitionAt(i + 1)];
    const pairs = [i - 1, i + 1];
    for (const [t, side] of [[entering, "previous"], [exiting, "next"]]) {
      if (t && t.length > length) throw new Error(`a <TransitionSeries.Sequence> of ${length} frames is shorter than its ${side} transition, of ${t.length} frames`);
    }
    const from = end - (entering && i > 1 ? entering.length : 0) + integer(offset, "offset of <TransitionSeries.Sequence>");
    end = from + length;
    scenes.push({ key: item.key, from, durationInFrames, length, rest, content, entering, exiting, pairs });
  });
  return { scenes, overlays };
}

/**
 * Los hijos dentro de una presentación, y el avance de la escena a su alcance. `pair`: lo mismo para las dos escenas de la
 * transición, y null fuera de ella (la presentación envuelve a la escena siempre, para que no pierda su estado). `alone`: a qué lado
 * está la escena si no hay ninguna en marcha y le toca a esta. `painter()`: quien pinta las que pasan por un lienzo.
 */
function present(content, { presentation, length }, direction, progress, both, { pair, alone, painter }) {
  const { component, props, effect, shader, whip } = presentation;
  if (effect || shader || whip) {
    // Sin transformar ni fundir: es el motor quien compone las dos escenas, o el proyecto a partir de lo que pinta el motor.
    const side = direction === "entering" ? "after" : "before";
    const media = (pair || alone) && paintedTransition(presentation, { painter, progress, length, pair, side: alone ?? side });
    const transition = pair && !media && { ...props, effect, progress, pair, side };
    return h("div", { style: { position: "absolute", top: 0, left: 0, width: "100%", height: "100%", display: "flex", flexDirection: "column", zIndex: 0 }, ...(transition && { transition }), ...(media && { __media: media }) }, content);
  }
  return h(
    component,
    { passedProps: props, presentationDirection: direction, presentationProgress: progress, presentationDurationInFrames: length, bothEnteringAndExiting: both, onElementImage: () => {}, onUnmount: () => {} },
    content,
  );
}

/** Los de las transiciones que pasan por un lienzo: cada una guarda el suyo mientras dura. */
class Painters extends Map {
  of(pair, frame) {
    if (!this.has(pair)) this.set(pair, Object.assign(new Painter(), { frame }));
    return Object.assign(this.get(pair), { frame });
  }
  /** Suelta los que no se han usado en el fotograma `frame`. */
  tidy(frame) {
    for (const [pair, painter] of this) if (painter.frame !== frame && this.delete(pair)) painter.dispose();
  }
}

function Scenes({ children }) {
  const { frame, config } = timeline();
  const { fps } = config;
  const { scenes, overlays } = plan(children, fps);
  // El desenfoque es solo del movimiento de la transición: en todas las copias las escenas están en el mismo fotograma.
  const blur = scenes.map(({ from, entering }) => (entering && frame >= from && frame < from + entering.length ? entering.blur : null)).find(Boolean) ??
    scenes.map(({ from, length, exiting }) => (exiting && frame >= from + length - exiting.length && frame < from + length ? exiting.blur : null)).find(Boolean);
  const id = useId();
  const painters = useRef(null);
  painters.current ??= new Painters();
  useLayoutEffect(() => painters.current.tidy(frame));
  useLayoutEffect(() => () => painters.current.tidy(NaN), []);
  const layer = (shift) => scenes.map((s) => h(Shown, { key: `s${s.key}`, scene: s, frame, shift, fps, id, painterOf: (pair) => painters.current.of(pair, frame) }));
  return [
    blur ? h(Fragment, { key: "blur" }, average(blur.samples, (i) => layer(centered(i, blur.samples, blur.shutterAngle)))) : h(Fragment, { key: "scenes" }, layer(0)),
    // Encima de las escenas entre las que están.
    ...overlays.map(({ key, from, durationInFrames, rest }) => h(Sequence, { ...rest, key: `o${key}`, from, durationInFrames })),
  ];
}

/** Una escena con sus presentaciones, `shift` fotogramas antes o después. */
function Shown({ scene: { from, durationInFrames, length, rest, content, entering, exiting, pairs }, frame, shift, fps, id, painterOf }) {
  const at = frame - from;
  if (at < 0 || at >= length) return h(Sequence, { ...rest, from, durationInFrames });
  const progress = (t, f) => (f <= 0 ? 0 : t.timing.getProgress({ frame: f, fps }));
  const both = !!(entering && exiting);
  const [enter, exit] = [entering ? progress(entering, at + shift) : 1, exiting ? progress(exiting, at + shift - (length - exiting.length)) : 0];
  // Como en Remotion, un shader del proyecto y los `effects` siguen puestos cuando la escena se queda sola: los de la transición por la que
  // ha entrado o, si no, los de aquella por la que va a salir.
  const [first, second] = pairs.map((n) => `${id}-${n}`);
  const [comes, goes] = [entering && at < entering.length, exiting && at >= length - exiting.length];
  const alone = comes || goes ? null : exiting ? "before" : "after";
  let el = content;
  if (entering) el = present(el, entering, "entering", enter, both, { pair: comes ? first : null, alone, painter: () => painterOf(first) });
  if (exiting) el = present(el, exiting, "exiting", exit, both, { pair: goes ? second : null, alone: entering ? null : alone, painter: () => painterOf(second) });
  if (entering || exiting) el = h(Progress.Provider, { value: { entering: enter, exiting: exit, isInTransitionSeries: true } }, el);
  return h(Sequence, { ...rest, from, durationInFrames }, el);
}

export const TransitionSeries = ({ children, ...props }) => h(Sequence, props, h(Scenes, null, children));
Object.assign(TransitionSeries, { Sequence: Scene, Transition, Overlay });

// ---------- Presentaciones con CSS ----------

const presentation = (component) => (props = {}) => ({ component, props });
const CENTERED = { justifyContent: "center", alignItems: "center" };

export const none = presentation(({ children, presentationDirection: dir, passedProps: p }) => h(AbsoluteFill, { style: dir === "entering" ? p.enterStyle : p.exitStyle }, children));

export const fade = presentation(({ children, presentationDirection: dir, presentationProgress: t, passedProps: p }) => {
  const style = dir === "entering" ? { opacity: t, ...p.enterStyle } : { opacity: p.shouldFadeOutExitingScene ? 1 - t : 1, ...p.exitStyle };
  return h(AbsoluteFill, { style }, children);
});

const OVERLAP = 0.01; // las dos escenas se pisan un poco, para que no se vea el fondo entre ellas
const SIGN = { "from-left": 1, "from-top": 1, "from-right": -1, "from-bottom": -1 };
/** Desplazamiento de una escena al deslizar, en % de su lado. */
function slideTransform(direction, dir, t) {
  const sign = SIGN[direction];
  if (!sign) throw new Error(`"${direction}" is not a direction of slide(): use from-left, from-right, from-top or from-bottom`);
  const at = dir === "entering" ? (t - 1) * 100 : t * 100 - OVERLAP;
  if (dir === "entering" ? t === 1 : t === 0) return undefined; // quieta
  return `translate${/left|right/.test(direction) ? "X" : "Y"}(${sign * at}%)`;
}
export const slide = presentation(({ children, presentationDirection: dir, presentationProgress: t, passedProps: p }) =>
  h(AbsoluteFill, { style: { ...CENTERED, transform: slideTransform(p.direction ?? "from-left", dir, t), ...(dir === "entering" ? p.enterStyle : p.exitStyle) } }, children),
);

/** Una caja que recibe outerEnterStyle/outerExitStyle y dentro otra, la que se transforma, con innerEnterStyle/innerExitStyle. */
const nested = ({ children, dir, p, outer, inner }) => {
  const own = (where) => p[`${where}${dir === "entering" ? "Enter" : "Exit"}Style`];
  return h(AbsoluteFill, { style: { ...outer, ...own("outer") } }, h(AbsoluteFill, { style: { ...inner, ...own("inner") } }, children));
};

/** Parte visible (en % de la caja) al barrer desde `side`; la que sale enseña lo que queda, o sea la del lado contrario. */
function wipePolygon(side, t) {
  const c = t * 100;
  const corner = (x, y) => [[x, y], [x + (x ? -2 : 2) * c, y], [x, y + (y ? -2 : 2) * c]];
  const strips = {
    "from-left": [[0, 0], [c, 0], [c, 100], [0, 100]],
    "from-right": [[100, 0], [100, 100], [100 - c, 100], [100 - c, 0]],
    "from-top": [[0, 0], [100, 0], [100, c], [0, c]],
    "from-bottom": [[0, 100], [100, 100], [100, 100 - c], [0, 100 - c]],
    "from-top-left": corner(0, 0),
    "from-top-right": corner(100, 0),
    "from-bottom-right": corner(100, 100),
    "from-bottom-left": corner(0, 100),
  };
  if (!strips[side]) throw new Error(`"${side}" is not a direction of wipe(): use ${Object.keys(strips).join(", ")}`);
  return `polygon(${strips[side].map(([x, y]) => `${x}% ${y}%`).join(", ")})`;
}
const opposite = (side) => side.replace(/left|right|top|bottom/g, (w) => ({ left: "right", right: "left", top: "bottom", bottom: "top" })[w]);
export const wipe = presentation(({ children, presentationDirection: dir, presentationProgress: t, passedProps: p }) => {
  const side = p.direction ?? "from-left";
  const [from, seen] = dir === "entering" ? [side, t] : [opposite(side), 1 - t];
  return nested({ children, dir, p, inner: { ...CENTERED, ...(seen < 1 && { clipPath: wipePolygon(from, seen) }) } });
});

/** Sector de reloj desde las doce, en px. Llega más allá de las esquinas: lo que se ve es el sector entero. */
function wedge(t, w, hh) {
  const reach = Math.hypot(w, hh) * 2;
  const at = (turn) => [w / 2 + Math.sin(turn * 2 * Math.PI) * reach, hh / 2 - Math.cos(turn * 2 * Math.PI) * reach];
  const points = [[w / 2, hh / 2]];
  for (let turn = 0; turn < t; turn += 0.125) points.push(at(turn));
  return `polygon(${[...points, at(t)].map(([x, y]) => `${x}px ${y}px`).join(", ")})`;
}
/** Presentación en la que solo cambia la escena que entra, recortada con `clip(avance, ancho, alto)`. */
const revealed = (name, clip) => (props) => {
  if (!(props?.width > 0 && props?.height > 0)) throw new Error(`${name}() needs the width and height of the composition`);
  return { component: Revealed, props: { ...props, clip } };
};
function Revealed({ children, presentationDirection: dir, presentationProgress: t, passedProps: { clip, ...p } }) {
  return nested({ children, dir, p, inner: dir === "entering" && t < 1 ? { clipPath: clip(Math.max(0, t), p.width, p.height) } : {} });
}
export const clockWipe = revealed("clockWipe", wedge);
export const iris = revealed("iris", (t, w, hh) => `circle(${(t * Math.hypot(w, hh)) / 2}px at ${w / 2}px ${hh / 2}px)`);

const HIDDEN_BACK = { backfaceVisibility: "hidden" };
/** Giro en 3D. En reposo no hay transformación, para que la escena se pinte tal cual. */
const solid = (perspective, transform) => (transform ? { outer: { perspective: `${perspective}px`, transformStyle: "preserve-3d" }, inner: { ...HIDDEN_BACK, ...transform } } : {});
const AXIS = { "from-left": ["Y", 1], "from-right": ["Y", -1], "from-top": ["X", -1], "from-bottom": ["X", 1] };

export const flip = presentation(({ children, presentationDirection: dir, presentationProgress: t, passedProps: p }) => {
  const [axis, sign] = AXIS[p.direction ?? "from-left"];
  const angle = sign * (dir === "entering" ? t - 1 : t) * 180;
  return nested({ children, dir, p, ...solid(p.perspective ?? 1000, angle && { transform: `rotate${axis}(${angle}deg)` }) });
});

const EDGES = { "from-left": ["right", "left"], "from-right": ["left", "right"], "from-top": ["bottom", "top"], "from-bottom": ["top", "bottom"] };
export const cube = presentation(({ children, presentationDirection: dir, presentationProgress: t, passedProps: p }) => {
  const direction = p.direction ?? "from-left";
  const [axis, sign] = AXIS[direction];
  const turn = dir === "entering" ? t - 1 : t;
  const transform = turn && {
    transformOrigin: EDGES[direction][dir === "entering" ? 0 : 1],
    transform: `translate${axis === "Y" ? "X" : "Y"}(${SIGN[direction] * turn * 100}%) rotate${axis}(${sign * turn * 90}deg)`,
  };
  return nested({ children, dir, p, ...solid(p.perspective ?? 1000, transform) });
});

const clamp = (v) => Math.min(1, Math.max(0, v));
/** Corte con un pequeño empujón: la que sale se acerca, la que entra sigue el movimiento y un destello tapa el corte. */
export const pushCut = presentation(({ children, presentationDirection: dir, presentationProgress: t, presentationDurationInFrames: length, passedProps: p }) => {
  const { cutProgress = 5 / 11, outgoingScale = 1.04, incomingStartScale = 1.04, incomingEndScale = 1.07, transformOrigin = "50% 50%", flashColor = "#f5f2ed", flashOpacity = 0.2, flashFrames = 2 } = p;
  const entering = dir === "entering";
  const [before, after] = [cutProgress > 0 ? clamp(t / cutProgress) : 1, cutProgress < 1 ? clamp((t - cutProgress) / (1 - cutProgress)) : 0];
  const scale = entering ? incomingStartScale + (incomingEndScale - incomingStartScale) * (1 - (1 - after) ** 2) : 1 + (outgoingScale - 1) * before ** 2;
  const late = (t - cutProgress) * length; // fotogramas desde el corte
  const flash = flashOpacity * (entering ? (flashFrames > 0 ? clamp(1 - Math.max(0, late) / flashFrames) : 0) : clamp(1 + late));
  const own = (where) => p[`${where}${entering ? "Enter" : "Exit"}Style`];
  return h(
    AbsoluteFill,
    { style: { opacity: entering && t < cutProgress ? 0 : 1, overflow: "hidden", ...own("outer") } },
    h(AbsoluteFill, { style: { ...(scale !== 1 && { transform: `scale(${scale})` }), transformOrigin, ...own("inner") } }, children),
    flash > 0 && h(AbsoluteFill, { style: { backgroundColor: flashColor, opacity: flash } }),
  );
});

// ---------- Las que en Remotion son un shader ----------

/** Una de las transiciones del motor (ver ../transitions.mjs). `component` funde las escenas, por si alguien la usa por su cuenta. */
const shader = (effect) => ({ effects, effectsOutputSize, ...props } = {}) => {
  const ready = effects?.length && canPaintHtml(`${effect}({ effects })`, "the transition is drawn without them");
  return { component: fade().component, props, effect, ...(ready && { effects, effectsOutputSize }) };
};
export const [bookFlip, crosswarp, crossZoom, dissolve, dreamyZoom, filmBurn, linearBlur, ripple, swap, zoomBlur] = ["bookFlip", "crosswarp", "crossZoom", "dissolve", "dreamyZoom", "filmBurn", "linearBlur", "ripple", "swap", "zoomBlur"].map(shader);
/** Una transición del proyecto: `shader(canvas)` da { clear, draw, cleanup }, que pintan las dos escenas en ese lienzo. */
export const makeHtmlInCanvasPresentation = (shader) => ({ effects, effectsOutputSize, ...props } = {}) => {
  const ready = canPaintHtml("a custom HTML-in-canvas transition", "the scenes cross-fade");
  return { component: fade().component, props, ...(ready && { shader, effects, effectsOutputSize }) };
};

const smooth = (v) => v * v * (3 - 2 * v);

/** Ver blur-slide.mjs: aquí no hace falta un shader. */
export const blurSlide = ({ effects, effectsOutputSize, ...props } = {}) => {
  const ready = effects?.length && canPaintHtml("blurSlide({ effects })", "the transition is drawn without them");
  return { component: fade().component, props, whip: true, ...(ready && { effects, effectsOutputSize }) };
};

const MOST = 20; // más ampliación no se distingue: se pasa en un fotograma o dos
export const zoomInOut = presentation(({ children, presentationDirection: dir, presentationProgress: t }) => {
  const near = dir === "entering" ? smooth(clamp(2 * t - 1)) : 1 - smooth(clamp(2 * t));
  const scale = Math.min(MOST, 1 / Math.max(near, 1e-6));
  return h(AbsoluteFill, { style: { overflow: "hidden", ...(dir === "entering" && t < 0.5 && { opacity: 0 }), ...(scale !== 1 && { transform: `scale(${scale})` }) } }, children);
});

passThrough(TransitionSeries, Scenes, Shown, Revealed);
