// Punto de entrada del SDK: composición, animación y render.
export { composition, rect, text, image, svg, bitmap, video, audio, group, tracked, transition, sequence, compile } from "./compose.mjs";
export { interpolate, spring, measureSpring, Easing, interpolateColors } from "./animation.mjs";
// Renderizar desde un programa: lo mismo que la CLI.
export { render, still, getCompositions, renderVideo, renderStill, transcribe, convertCaptions, detectScenes, matchColor, scopes, stabilize, reframe, track, speak, exportTimeline } from "#api";
// Lo que da transcribe(), repartido en páginas para dibujarlo.
export { captionPages } from "./captions.mjs";
