// Una composición React como composición del SDK. No usa nada de Node: también corre en el navegador (browser/player/).
import { composition } from "../compose.mjs";
import { isForeign, resolveMedia } from "./assets.mjs";
import { clearPending, enter } from "./env.mjs";
import { createElement, Root } from "./runtime.mjs";
import { layoutFrame } from "./layout.mjs";

/** Añade a un error del proyecto el componente en que ocurre y, si se sabe, el paquete o archivo (`from`). */
export function explain(error, from = null) {
  if (!(error instanceof Error) || error.explained) return error;
  const where = [error.component && `in <${error.component}>`, from && `from ${from}`].filter(Boolean).join(", ");
  if (where) error.message = `${error.message} (${where})`;
  Object.defineProperty(error, "explained", { value: true });
  return error;
}

/** Deja en disco lo que pintan los <img> puestos a mano, que no pasan por el Img de remotion. */
async function localize(nodes) {
  for (const n of nodes) {
    if (n.type === "img" && isForeign(n.props.src)) n.props = { ...n.props, src: await resolveMedia(n.props.src) };
    if (n.children?.length) await localize(n.children);
  }
}

// Lo que espera un fotograma (env.mjs) es de todo el módulo, así que se evalúan de uno en uno, también los de otras composiciones.
let last = Promise.resolve();
function inTurn(fn) {
  const job = last.then(fn);
  last = job.catch(() => {});
  return job;
}

/**
 * Composición del SDK a partir de una composición React: cada fotograma se evalúa y pasa por el layout. Los componentes siguen
 * montados de un fotograma al siguiente; close() los desmonta, y again() da la misma composición con los suyos aparte.
 *
 * `sourceDuration(src)` da los segundos de un archivo, o null; hace falta para `loop`. `measureNow` y `mediaRoot`: ver enter() en
 * env.mjs. `around`: ver Root. `explained(error)`: el error que se da en lugar de uno del proyecto.
 */
export function reactComposition(info, { props = {}, measure, measureNow, mediaRoot, warn = () => {}, sourceDuration = () => null, around, explained = explain }) {
  const { width, height, fps, durationInFrames } = info;
  const all = { ...info.defaultProps, ...props };
  const known = new Map();
  const duration = (src) => {
    if (!known.has(src)) known.set(src, sourceDuration(src));
    return known.get(src);
  };
  const element = createElement(info.component, all);
  const again = () => {
    const root = new Root({ around });
    const evaluate = async (frame) => {
      enter({ warn, mediaRoot, measurer: measureNow });
      try {
        const host = await root.render(element, { ...info, frame, props: all, sourceDuration: duration });
        await localize(host);
        return host;
      } catch (e) {
        clearPending();
        throw explained(e);
      }
    };
    // Sin fondo, como en Remotion: negro en un vídeo opaco y nada en uno con transparencia.
    const comp = composition({ width, height, fps, durationInFrames, background: "transparent" }, async ({ frame }) => layoutFrame(await inTurn(() => evaluate(frame)), { width, height, fps, measure, warn }));
    // Al desmontar se limpian los efectos, que podrían dejar temporizadores en marcha.
    return { ...comp, close: () => root.unmount(), again };
  };
  return again();
}
