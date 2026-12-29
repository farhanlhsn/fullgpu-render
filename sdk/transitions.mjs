// Efectos de `transition()`: los que hacen los shaders de shaders/transitions.wgsl, con lo que admite cada uno y cómo le llega.
import { rgba } from "./paint.mjs";

// Filas de la matriz que lleva a la derecha el lado desde el que gira la página (la y, hacia arriba).
const SIDES = { "from-right": [1, 0, 0, 1], "from-left": [-1, 0, 0, 1], "from-top": [0, 1, 1, 0], "from-bottom": [0, -1, 1, 0] };

const EFFECTS = {
  bookFlip: ({ direction = "from-right" }) => {
    if (!SIDES[direction]) throw new Error(`"${direction}" is not a direction of the bookFlip transition: use ${Object.keys(SIDES).join(", ")}`);
    return { params: SIDES[direction] };
  },
  crosswarp: () => ({}),
  crossZoom: ({ strength = 0.4 }) => ({ params: [strength] }),
  dissolve: ({ lineWidth = 0.1, spreadColor = "#ff0000", hotColor = "#e6e633", pow = 5, intensity = 1 }) => ({ params: [lineWidth, pow, intensity], colors: [rgba(spreadColor), rgba(hotColor)] }),
  dreamyZoom: ({ rotation = 6, scale = 1.2 }) => ({ params: [rotation, scale] }),
  filmBurn: ({ seed = 2.31 }) => ({ params: [seed] }),
  lightLeak: ({ seed = 0, hueShift = 0 }) => ({ params: [seed, hueShift] }), // sin escenas: una luz sobre lo de debajo
  linearBlur: ({ intensity = 0.1 }) => ({ params: [intensity] }),
  ripple: ({ amplitude = 100, speed = 50 }) => ({ params: [amplitude, speed] }),
  swap: ({ reflection = 0.4, perspective = 0.2, depth = 3 }) => ({ params: [reflection, perspective, depth] }),
  zoomBlur: ({ rotation = Math.PI / 6 }) => ({ params: [rotation] }),
};

/** El dibujo de una transición, sin las escenas. */
export function transitionDraw({ effect, progress, ...options }, rect, opacity) {
  if (!Object.hasOwn(EFFECTS, effect)) throw new Error(`"${effect}" is not a transition effect: use ${Object.keys(EFFECTS).join(", ")}`);
  if (!Number.isFinite(progress)) throw new Error(`the progress of a transition must be a number from 0 to 1 (got ${progress})`);
  const { params, colors } = EFFECTS[effect](options);
  if (params?.some((v) => !Number.isFinite(v))) throw new Error(`the options of the ${effect} transition must be numbers`);
  const four = params && [...params, 0, 0, 0].slice(0, 4);
  return { kind: "transition", effect, rect, progress: Math.min(1, Math.max(0, progress)), ...(four && { params: four }), ...(colors && { colors }), ...(opacity < 1 && { opacity }) };
}
