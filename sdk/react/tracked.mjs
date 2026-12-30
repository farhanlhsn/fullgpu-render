// <Tracked>, que Remotion no tiene: lo que se pega a algo que se mueve en un vídeo (`fullgpu track`). El vídeo va aparte, debajo.
import { shownAt } from "../steady.mjs";
import { trackedAt, wanted } from "../tracked.mjs";
import { media, timeline } from "./remotion.mjs";
import { createElement as h, passThrough } from "./runtime.mjs";

/** Con el estilo de su vídeo cae encima de él: si no dice dónde va, en la esquina de la caja que los contiene a los dos. */
const over = (style = {}) => {
  const free = (...sides) => sides.every((k) => style[k] == null);
  return { position: "absolute", ...(free("inset", "left", "right") && { left: 0 }), ...(free("inset", "top", "bottom") && { top: 0 }), width: "100%", height: "100%", ...style, isolation: "isolate" };
};

/**
 * `by`: lo que escribe `fullgpu track`. Lo demás, lo mismo que en su <Video>: src, style, trimBefore, playbackRate, loop, smooth, stabilize,
 * reframe... `children`: lo que lleva cada cosa que se sigue, o una función que recibe cuál es, { index, kind, name, width, height, x, y, scale,
 * turn }. Se coloca en una caja como la que se ha seguido, donde un píxel es uno del vídeo, y va, crece y gira con ella (sin crecer con
 * resize={false}, y derecho con turn={false}). `only`: a cuáles (un nombre, "face", "box", un índice o varios).
 */
export function Tracked({ by, only, resize, turn, style, children, slack = 0.001, ...props }) {
  const el = media("tracked", { ...props, slack });
  if (!el) return null;
  const { now, config } = timeline();
  const { __media: at, smooth, stabilize, reframe } = el.props;
  const time = { startFrom: at.startFromSec, playbackRate: at.rate, smooth, stabilize, reframe, ...(at.slack && { slack: at.slack }), ...(at.at != null && { at: at.at }), ...(at.still && { still: true }) };
  const seen = wanted(trackedAt(by, ...shownAt(time, by, now - at.start, config.fps)), only);
  // Dónde va cada una se sabe al colocar la caja (ver emitBox).
  return h(
    "div",
    { style: over(style), tracked: { ...time, by, resize, turn, only: seen.map((t) => t.index), from: at.start, durationInFrames: at.end - at.start } },
    ...seen.map((t) => h("div", { key: t.index, tracked: t.index, style: { position: "absolute", left: 0, top: 0, width: t.width, height: t.height } }, typeof children === "function" ? children(t) : children)),
  );
}

passThrough(Tracked);
