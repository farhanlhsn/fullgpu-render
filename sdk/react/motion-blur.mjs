// Sustituto de `@remotion/motion-blur`: los hijos se evalúan en varios momentos y se suman. Los momentos y los pesos son los que
// se ven en Remotion 4.0.552. Los vídeos y las imágenes animadas enseñan en todas las copias el fotograma actual (mediaFrame).
import { AbsoluteFill, timed, timeline } from "./remotion.mjs";
import { createElement as h, passThrough, Timeline } from "./runtime.mjs";

/** Los hijos como si el fotograma fuera `frame`. */
export const At = ({ frame, children }) => {
  const t = timeline();
  return h(Timeline.Provider, { value: { ...t, frame: Math.min(t.duration - 1, Math.max(0, frame)) } }, children);
};

/** Media de `count` copias: `copy(i)` da cada una. Se suman, no se tapan: así también vale donde hay transparencia. */
export const average = (count, copy, style) =>
  h(
    AbsoluteFill,
    { style: { isolation: "isolate", ...style } },
    Array.from({ length: count }, (_, i) => h(AbsoluteFill, { key: i, style: { opacity: 1 / count, mixBlendMode: "plus-lighter" } }, copy(i))),
  );

/** Desfase, en fotogramas, de cada muestra de una exposición centrada en el fotograma. */
export const centered = (i, samples, shutterAngle) => (shutterAngle / 360) * ((i + 0.5) / samples - 0.5);

export function checkShutter({ shutterAngle, samples }) {
  if (!(shutterAngle >= 0 && shutterAngle <= 360)) throw new TypeError(`shutterAngle must be a number between 0 and 360, got ${shutterAngle}`);
  if (!(Number.isInteger(samples) && samples > 0)) throw new TypeError(`samples must be a positive integer, got ${samples}`);
}

export function Trail({ layers, lagInFrames, trailOpacity, children }) {
  const { frame } = timeline();
  if (!(Number.isInteger(layers) && layers >= 0)) throw new TypeError(`layers of <Trail> must be an integer, got ${layers}`);
  for (const [k, v] of Object.entries({ lagInFrames, trailOpacity })) if (!Number.isFinite(v)) throw new TypeError(`${k} of <Trail> must be a number, got ${v}`);
  return h(
    AbsoluteFill,
    null,
    Array.from({ length: layers }, (_, i) => h(AbsoluteFill, { key: i, style: { opacity: (trailOpacity * i) / layers } }, h(At, { frame: frame - lagInFrames * (layers - i) }, children))),
    h(AbsoluteFill, { key: "now" }, children),
  );
}

/** La exposición va hacia delante, y al principio hay menos muestras, como en Remotion. */
export function CameraMotionBlur({ children, shutterAngle = 180, samples = 10 }) {
  checkShutter({ shutterAngle, samples });
  const { frame } = timeline();
  const open = shutterAngle / 360;
  const count = open > 0 ? Math.min(samples, Math.round(frame / open)) : 1;
  if (count <= 1) return h(AbsoluteFill, null, children);
  return average(count, (i) => h(At, { frame: frame + 1 - (open * (i + 1)) / count }, children));
}

function Snapshots({ children, width, height, shutterAngle, samples, disabled, style, ...rest }) {
  checkShutter({ shutterAngle, samples });
  const { frame } = timeline();
  const box = { position: "relative", width, height, overflow: "hidden", ...style };
  if (disabled || shutterAngle === 0) return h("div", { ...rest, style: box }, children);
  return h("div", { ...rest, style: box }, average(samples, (i) => h(At, { frame: frame + centered(i, samples, shutterAngle) }, children)));
}
export const HtmlInCanvasMotionBlur = ({ disabledInPreview, ...props }) =>
  timed(props, ({ style, shutterAngle = 180, samples = 8, ...rest }, crop) => h(Snapshots, { ...rest, shutterAngle, samples, style: { ...style, ...crop?.(style) } }));

passThrough(At, Trail, CameraMotionBlur, Snapshots, HtmlInCanvasMotionBlur);
