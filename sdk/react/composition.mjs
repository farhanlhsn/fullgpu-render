// Una composición React como composición del SDK. No usa nada de Node: también corre en el navegador (browser/player/).
import { composition } from "../compose.mjs";
import { FontBook } from "../fonts.mjs";
import { isForeign, resolveMedia } from "./assets.mjs";
import { clearPending, enter } from "./env.mjs";
import { declaredFonts } from "./fonts.mjs";
import { createElement, Root } from "./runtime.mjs";
import { layoutFrame } from "./layout.mjs";
import { frameStyles } from "./styles.mjs";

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

const bookOf = (info, { mediaRoot = info.mediaRoot, warn, signal, timeout, loadFonts = true }) => new FontBook({ mediaRoot, warn, signal, timeout, off: !loadFonts }).follow(declaredFonts);

/** Las fuentes de una composición (un FontBook), con las de sus hojas de estilos ya declaradas: calculateMetadata() puede medir con ellas. */
export async function projectFonts(info, options) {
  const fonts = bookOf(info, options);
  if (!fonts.off) await frameStyles({ css: info.css, width: info.width, height: info.height, warn: options.warn, fonts })([]);
  return fonts;
}

/**
 * Composición del SDK a partir de una composición React: cada fotograma se evalúa y pasa por el layout, con las hojas de estilos de
 * `info.css`. Los componentes siguen montados de un fotograma al siguiente; close() los desmonta, y again() da la misma composición con los suyos aparte.
 *
 * `sourceDuration(src)` da los segundos de un archivo, o null; hace falta para `loop`. `fonts`: las de projectFonts().
 * `measureNow(textos, fonts)` y `mediaRoot`: ver enter() en env.mjs. `track`: ver frameContexts() en runtime.mjs; cada again() puede tener
 * el suyo. `around`: ver Root. `unstyled`: ver frameStyles(). `explained(error)`: el error que se da en lugar de uno del proyecto.
 */
export function reactComposition(info, { props = {}, measure, measureNow, mediaRoot = info.mediaRoot, warn = () => {}, sourceDuration = () => null, signal, loadFonts, fonts = bookOf(info, { mediaRoot, warn, signal, loadFonts }), track, around, unstyled, explained = explain }) {
  const { width, height, fps, durationInFrames } = info;
  const all = { ...info.defaultProps, ...props };
  const known = new Map();
  const duration = (src) => {
    if (!known.has(src)) known.set(src, sourceDuration(src));
    return known.get(src);
  };
  const element = createElement(info.component, all);
  if (measure) measure = fonts.wrap(measure);
  const styled = frameStyles({ css: info.css, width, height, warn, fonts, unstyled });
  const measurer = measureNow && ((specs) => measureNow(specs, fonts));
  const again = ({ track } = {}) => {
    const root = new Root({ around });
    const evaluate = async (frame) => {
      enter({ warn, mediaRoot, measurer });
      try {
        const page = await styled(await root.render(element, { ...info, frame, props: all, sourceDuration: duration, track }));
        await localize(page.host);
        return page;
      } catch (e) {
        clearPending();
        throw explained(e);
      }
    };
    // Sin fondo, como en Remotion: negro en un vídeo opaco y nada en uno con transparencia.
    const comp = composition({ width, height, fps, durationInFrames, background: "transparent", fonts, measure }, async ({ frame }) => {
      const { host, text } = await inTurn(() => evaluate(frame));
      return layoutFrame(host, { width, height, fps, measure, warn, text });
    });
    // Al desmontar se limpian los efectos, que podrían dejar temporizadores en marcha.
    return { ...comp, close: () => root.unmount(), again };
  };
  return again({ track });
}
