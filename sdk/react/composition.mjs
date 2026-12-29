// Una composición React como composición del SDK. No usa nada de Node: también corre en el navegador (browser/player/).
import { composition } from "../compose.mjs";
import { createElement, renderFrame } from "./runtime.mjs";
import { layoutFrame } from "./layout.mjs";

/**
 * Composición del SDK a partir de una composición React: cada fotograma se evalúa y pasa por el layout. `sourceDuration(src)`
 * da los segundos de un archivo, o null; hace falta para `loop`.
 */
export function reactComposition(info, { props = {}, measure, warn = () => {}, sourceDuration = () => null }) {
  const { width, height, fps, durationInFrames } = info;
  const all = { ...info.defaultProps, ...props };
  const known = new Map();
  const duration = (src) => {
    if (!known.has(src)) known.set(src, sourceDuration(src));
    return known.get(src);
  };
  // Sin fondo, como en Remotion: negro en un vídeo opaco y nada en uno con transparencia.
  return composition({ width, height, fps, durationInFrames, background: "transparent" }, async ({ frame }) => {
    const host = renderFrame(createElement(info.component, all), { ...info, frame, props: all, sourceDuration: duration });
    return layoutFrame(host, { width, height, fps, measure, warn });
  });
}
