// Punto de entrada del SDK: composición, animación y render.
export { composition, rect, text, image, svg, bitmap, video, audio, group, sequence, compile } from "./compose.mjs";
export { interpolate, spring, measureSpring, Easing, interpolateColors } from "./animation.mjs";
// Renderizar desde un programa: lo mismo que la CLI.
export { render, still, getCompositions, renderVideo, renderStill } from "./api.mjs";
