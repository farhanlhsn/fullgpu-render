// Paquetes que en Remotion pintan con WebGL o mueven el DOM. Lo que no se puede dibujar avisa y se deja como está; el proyecto
// se carga igual. `<Starburst>` sí se dibuja: son sectores, que caben en un <svg>; `<LightLeak>`, con un shader del motor.
import { warn } from "./env.mjs";
import { createElement as h } from "./react.mjs";
import { interpolateColors, Sequence, timeline, useVideoConfig } from "./remotion.mjs";

const descriptor = (name) => () => ({ effect: name });
/** Módulo con cualquier nombre que se le pida: los efectos son muchos, y quien los recibe en `effects` ya avisa. */
globalThis[Symbol.for("fullgpu.effects")] = new Proxy({}, { get: (_, name) => (typeof name === "string" && name !== "__esModule" && name !== "default" ? descriptor(name) : undefined) });

export const [starburst, lightLeak] = [descriptor("starburst"), descriptor("lightLeak")];
export const [starburstEffectSchema, lightLeakEffectSchema] = [{}, {}];

function Leak({ seed, hueShift, style }) {
  const { frame, duration } = timeline();
  const box = { position: "absolute", top: 0, left: 0, width: "100%", height: "100%", ...style };
  return h("div", { style: box, transition: { effect: "lightLeak", progress: Math.min(1, frame / Math.max(1, duration)), seed, hueShift, side: "before" } });
}

/** Con el tiempo y los colores de Remotion, pero con otra forma: la suya sale de su shader. */
export function LightLeak({ seed = 0, hueShift = 0, style, className, children, ...sequence }) {
  warn("<LightLeak> is drawn with fullgpu-render's own pattern: a seed gives another shape than in Remotion");
  return h(Sequence, sequence, h(Leak, { seed, hueShift, style }));
}

/** GSAP mueve elementos del DOM, que aquí no existe. */
export function useGsapTimeline() {
  warn("useGsapTimeline() is not supported by fullgpu-render: the elements are drawn without their animation");
  return { current: null };
}

const STEPS = 24; // tramos de color a cada lado de un rayo suavizado
const smooth = (t) => t * t * (3 - 2 * t);

function Rays({ rays, colors, rotation, smoothness, vignette, originOffsetX, originOffsetY, style }) {
  const { width, height } = useVideoConfig();
  const [x, y, far] = [width * (0.5 + originOffsetX), height * (0.5 - originOffsetY), 2 * (width + height)];
  const color = (ray) => colors[(ray + colors.length) % colors.length];
  // De un rayo a otro se va en contra de las agujas del reloj, desde la izquierda. Cada sector sigue un poco por debajo del
  // siguiente, para que no se vea el fondo entre los dos.
  const point = (t) => {
    const a = Math.PI * (1 - (2 * t) / rays) + (rotation * Math.PI) / 180;
    return `${x + far * Math.cos(a)} ${y + far * Math.sin(a)}`;
  };
  const sectors = [];
  const sector = (from, to, fill) => {
    const middle = to - from > rays / 4 ? ` L${point((from + to) / 2)}` : "";
    sectors.push(h("path", { d: `M${x} ${y} L${point(from)}${middle} L${point(to)}Z`, fill }));
  };
  const under = Math.min(0.05, 0.002 * rays);
  const soft = smoothness / 2;
  for (let i = 0; i < rays; i++) {
    sector(i, i + 1 + (i < rays - 1 ? under : 0), color(i));
    for (const [edge, side, other] of soft > 0 ? [[i, 1, color(i - 1)], [i + 1, -1, color(i + 1)]] : []) {
      for (let k = 0; k < STEPS; k++) {
        const [a, b] = [edge + (side * soft * k) / STEPS, edge + (side * soft * (k + 1)) / STEPS];
        sector(Math.min(a, b), Math.max(a, b), interpolateColors(smooth((k + 0.5) / STEPS), [0, 1], [other, color(i)]));
      }
    }
  }
  // El borde de la viñeta, medido en fotogramas de Remotion: un círculo según el alto, que acaba en transparente.
  const [clear, end] = [1.49 * vignette * height, 2.83 * vignette * height];
  const stops = Array.from({ length: 13 }, (_, k) => h("stop", { offset: (clear + ((end - clear) * k) / 12) / end, stopColor: "#fff", stopOpacity: (1 - smooth(k / 12)) ** 2.2 }));
  const faded = clear < Math.hypot(width, height) / 2;
  return h(
    "svg",
    { width, height, viewBox: `0 0 ${width} ${height}`, style: { display: "block", ...style } },
    faded && h("defs", null, h("radialGradient", { id: "v", gradientUnits: "userSpaceOnUse", cx: width / 2, cy: height / 2, r: end }, ...stops), h("mask", { id: "m", maskUnits: "userSpaceOnUse", x: 0, y: 0, width, height }, h("rect", { width, height, fill: "url(#v)" }))),
    h("g", faded ? { mask: "url(#m)" } : null, h("rect", { width, height, fill: color(rays - 1) }), ...sectors),
  );
}

export function Starburst({ rays, colors, rotation = 0, smoothness = 0, vignette = 1, originOffsetX = 0, originOffsetY = 0, style, className, ...sequence }) {
  if (!(rays >= 2 && rays <= 100)) throw new RangeError(`rays of <Starburst> must be between 2 and 100, got ${rays}`);
  if (!(colors?.length >= 2)) throw new TypeError("colors of <Starburst> must have at least 2 colors");
  if (!(vignette > 0)) return null;
  return h(Sequence, sequence, h(Rays, { rays, colors, rotation, smoothness, vignette, originOffsetX, originOffsetY, style }));
}
