// Una composición React como composición del SDK. No usa nada de Node: también corre en el navegador (browser/player/).
import { composition } from "../compose.mjs";
import { FontBook } from "../fonts.mjs";
import { isForeign, resolveMedia } from "./assets.mjs";
import { clearPending, enter } from "./env.mjs";
import { declaredFonts } from "./fonts.mjs";
import { playTimelines } from "./gsap.mjs";
import { createElement, Root } from "./runtime.mjs";
import { layoutFrame } from "./layout.mjs";
import { urlOf } from "./paint.mjs";
import { frameStyles } from "./styles.mjs";

/** Añade a un error del proyecto el componente en que ocurre y, si se sabe, el paquete o archivo (`from`). */
export function explain(error, from = null) {
  if (!(error instanceof Error) || error.explained) return error;
  const where = [error.component && `in <${error.component}>`, from && `from ${from}`].filter(Boolean).join(", ");
  if (where) error.message = `${error.message} (${where})`;
  Object.defineProperty(error, "explained", { value: true });
  return error;
}

const CSS_URL = /url\(\s*(?:"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|(?:[^"'()\\]|\\.)*)\s*\)/gs;
const urlsIn = (value) => (typeof value === "string" && value.includes("url(") ? [...new Set(value.match(CSS_URL))] : []);
/** Un fondo de CSS con lo que hay que descargar o buscar ya en la carpeta de los medios. */
async function localBackground(value) {
  const found = urlsIn(value).filter((u) => isForeign(urlOf(u)));
  const files = new Map(await Promise.all(found.map(async (u) => [u, `url(${JSON.stringify(await resolveMedia(urlOf(u)))})`])));
  return files.size ? value.replace(CSS_URL, (u) => files.get(u) ?? u) : value;
}

/**
 * Deja en disco lo que pintan los <img> puestos a mano, que no pasan por el Img de remotion, y los fondos y las máscaras. `sizeOf`: con `load`, se le
 * piden antes los tamaños que preguntará el layout.
 */
async function localize(nodes, sizeOf) {
  for (const n of nodes) {
    const style = n.props?.style;
    for (const k of ["background", "backgroundImage", "mask", "maskImage", "WebkitMask", "WebkitMaskImage"]) {
      const value = style?.[k];
      const local = value && (await localBackground(value));
      if (local !== value) n.props = { ...n.props, style: { ...n.props.style, [k]: local } };
      if (sizeOf.load && value) for (const u of urlsIn(local)) await sizeOf.load(urlOf(u));
    }
    const picture = n.type === "img" || (n.type === "input" && n.props.type === "image");
    if (picture && isForeign(n.props.src)) n.props = { ...n.props, src: await resolveMedia(n.props.src) };
    if (sizeOf.load && (picture || n.type === "video") && n.props.src) await sizeOf.load(n.props.src);
    if (n.children?.length) await localize(n.children, sizeOf);
  }
}

// Lo que espera un fotograma (env.mjs) es de todo el módulo, así que se evalúan de uno en uno, también los de otras composiciones.
let last = Promise.resolve();
function inTurn(fn) {
  const job = last.then(fn);
  last = job.catch(() => {});
  return job;
}

/** Los vídeos de unos nodos: [archivo, componente que lo ha escrito]. */
const videosIn = (nodes) => nodes.flatMap((n) => (n.type !== "video" ? videosIn(n.children ?? []) : n.props.src ? [[n.props.src, n.owner]] : []));

/** Los nodos que pintan ellos (<canvas>, Three.js...). */
const canvasesIn = (nodes) => nodes.flatMap((n) => [...(n.media?.paint ? [n] : []), ...canvasesIn(n.children ?? [])]);
const mine = new WeakSet();
/** Pintarlos ocurre cuando el fotograma ya está hecho, y entre medias puede haber entrado otra composición. */
function entered(paint, own) {
  if (mine.has(paint)) return paint; // un componente que no ha cambiado da el mismo nodo que en el fotograma anterior
  const fn = function (...args) {
    enter(own);
    return paint.apply(this, args);
  };
  mine.add(fn);
  return fn;
}

/** Lo que enter() necesita para que se midan y se pinten textos sin esperar, con las fuentes de un FontBook. */
export const measurers = ({ measureNow, fontsNow }, fonts) => ({
  measurer: measureNow && ((specs) => measureNow(specs, fonts)),
  fonts: fontsNow ? { faces: () => fonts.faces(), files: (specs) => fontsNow(specs, fonts), note: (...drawn) => fonts.note(...drawn) } : null,
});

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
 * `sourceDuration(src)` da los segundos de un archivo, o null; hace falta para `loop`. `sourceSize(src)`: el tamaño de una imagen o un
 * vídeo (ver sizeReader), para los que no dicen el suyo. `sourceAhead(srcs, autores)`, antes, los vídeos nuevos de un fotograma, para mirarlos a
 * la vez, y el componente que ha escrito cada uno. `fonts`: las de projectFonts(). `measureNow(textos, fonts)`,
 * `fontsNow(textos, fonts)` y `mediaRoot`: ver enter() en env.mjs. `track`: ver frameContexts() en runtime.mjs; cada again() puede tener
 * el suyo. `density` y `pages`: ver layoutFrame(). `around`: ver Root. `unstyled`: ver frameStyles(). `explained(error)`: el error que se da en lugar de uno del proyecto.
 */
export function reactComposition(info, { props = {}, measure, measureNow, fontsNow, mediaRoot = info.mediaRoot, warn = () => {}, sourceDuration = () => null, sourceSize = () => null, sourceAhead, pages, signal, loadFonts, fonts = bookOf(info, { mediaRoot, warn, signal, loadFonts }), track, density, around, unstyled, explained = explain }) {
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
  const own = { warn, mediaRoot, density, ...measurers({ measureNow, fontsNow }, fonts) };
  let painted = false;
  const met = new Set();
  const meet = async (nodes) => {
    const fresh = new Map(videosIn(nodes).filter(([src]) => !met.has(src)));
    for (const src of fresh.keys()) met.add(src);
    if (fresh.size) await sourceAhead([...fresh.keys()], fresh);
  };
  const again = ({ track } = {}) => {
    const root = new Root({ around });
    const evaluate = async (frame, scale) => {
      own.scale = scale;
      enter(own);
      try {
        const page = await styled(await root.render(element, { ...info, frame, props: all, sourceDuration: duration, track }));
        playTimelines(page.host); // detrás de las hojas: anima desde lo que ellas dicen
        await localize(page.host, sourceSize);
        if (sourceAhead) await meet(page.host);
        for (const h of canvasesIn(page.host)) {
          painted = true;
          h.media = { ...h.media, paint: entered(h.media.paint, own) };
        }
        return page;
      } catch (e) {
        clearPending();
        throw explained(e);
      }
    };
    // Sin fondo, como en Remotion: negro en un vídeo opaco y nada en uno con transparencia.
    const comp = composition({ width, height, fps, durationInFrames, background: "transparent", fonts, measure, softEdges: true }, async ({ frame, scale }) => {
      const { host, text } = await inTurn(() => evaluate(frame, scale));
      return layoutFrame(host, { width, height, fps, measure, warn, text, sizeOf: sourceSize, scale, density, pages });
    });
    // Al desmontar se limpian los efectos, que podrían dejar temporizadores en marcha.
    // paints(): si hasta ahora ha salido algún lienzo (de Three.js, 2D...), en esta copia o en otra.
    return { ...comp, close: () => root.unmount(), again, paints: () => painted };
  };
  return again({ track });
}
