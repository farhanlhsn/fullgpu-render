// HTML que pasa por un lienzo: <HtmlInCanvas>, y las transiciones que son un shader del proyecto o que llevan `effects`. En un navegador lo
// hace una API que Chrome tiene detrás de una opción; aquí el motor pinta lo de dentro (nodos "painted" de compose.mjs), y con esos
// píxeles se llama al código del proyecto, que pinta los que se ven.
import { canvasReady, Chain, createCanvas, elementImage, glReady, openCanvas, readCanvas } from "#canvas";
import { blurSlideApart } from "#platform";
import { blurSlideShader } from "./blur-slide.mjs";
import { activeEffects } from "./effect-chain.mjs";
import { HOST } from "./element-image.mjs";
import { authored, currentAuthor, outputScale, warn } from "./env.mjs";
import { useLayoutEffect, useRef } from "./hooks.mjs";
import { createElement as h, passThrough } from "./runtime.mjs";

/** Lo que guarda de un fotograma al siguiente quien pinta: su lienzo, lo que ha preparado el proyecto y la cadena de efectos. */
export class Painter {
  constructor() {
    Object.assign(this, { turn: Promise.resolve(), canvas: null, chain: null, made: null, cleanup: null, refused: false });
  }

  /**
   * `paint(este)` da { pixels }, que luego pasan por los efectos. Van de uno en uno y en orden, que un lienzo guarda lo del anterior; pero si
   * `pixels` es una promesa, el siguiente no la espera.
   */
  run(paint, { effects = [], effectsOutputSize } = {}) {
    const who = currentAuthor();
    const done = this.turn.then(() => authored(who, () => paint(this)));
    this.turn = done.catch(() => {});
    const painted = done.then(({ pixels }) => pixels);
    if (!effects.length) return painted;
    return painted.then((pixels) => {
      const { width, height } = pixels;
      this.chain ??= new Chain();
      return authored(who, () => this.chain.run({ effects, width: effectsOutputSize?.width ?? width, height: effectsOutputSize?.height ?? height, outputWidth: width, outputHeight: height, source: { width, height, pixels } }));
    });
  }

  /** Su lienzo, de `width` x `height`. */
  async sheet(width, height) {
    if (!this.canvas) {
      await openCanvas("HTML in canvas").catch((e) => {
        if (!e.missing) throw e; // vale también solo con WebGL
      });
      const canvas = Object.assign(createCanvas(width, height, true), { owned: true, ...HOST });
      const own = canvas.getContext;
      canvas.getContext = (...args) => own.call(canvas, ...args) ?? ((this.refused = true), null);
      this.canvas = canvas;
    }
    if (this.canvas.width !== width || this.canvas.height !== height) Object.assign(this.canvas, { width, height });
    return this.canvas;
  }

  dispose() {
    this.turn = this.turn.then(() => {
      this.cleanup?.();
      this.chain?.dispose();
      this.canvas?.gpu?.dispose?.();
      Object.assign(this, { canvas: null, chain: null, made: null, cleanup: null });
    });
  }
}

/** El <div> de lo que se pinta: lo justo de un elemento. */
const box = (width, height, image) => ({ nodeName: "DIV", tagName: "DIV", style: {}, offsetWidth: width, offsetHeight: height, clientWidth: width, clientHeight: height, elementImage: image, getBoundingClientRect: () => ({ x: 0, y: 0, left: 0, top: 0, right: width, bottom: height, width, height }) });

/** Lo que se ve de <HtmlInCanvas>. `painted`: algo va a leer sus píxeles; `rest` es lo de su <canvas>, que va en línea, como todos. */
export function Sheet({ painted, width, height, children, style, effects, effectsOutputSize, onPaint, onInit, pixelDensity = 1, growBounds = 0, ...rest }) {
  const painter = useRef(null);
  painter.current ??= new Painter();
  useLayoutEffect(() => () => painter.current.dispose(), []);
  const [w, hh] = [width + 2 * growBounds, height + 2 * growBounds];
  const paint = ([picture]) =>
    painter.current.run(async (own) => {
      if (!onPaint && !onInit) return { pixels: picture };
      const pixels = await picture;
      const canvas = await own.sheet(pixels.width, pixels.height);
      const image = elementImage(pixels);
      const given = { canvas, element: box(w, hh, image), elementImage: image, pixelDensity };
      if (onInit && !own.made) {
        own.made = true;
        own.cleanup = await onInit(given);
      }
      if (!onPaint) return { pixels };
      await onPaint(given);
      return { pixels: readCanvas(canvas) };
    }, { effects, effectsOutputSize });
  // `now`: lo que haga el proyecto puede leer sus refs, así que no se pasa al fotograma siguiente hasta que acabe.
  const media = painted ? { paint, around: { density: pixelDensity, now: !!(onPaint || onInit) } } : undefined;
  const inside = growBounds ? h("div", { style: { position: "absolute", left: growBounds, top: growBounds, width, height } }, children) : children;
  return h("div", { ...rest, style: { display: "inline-block", position: "relative", width: w, height: hh, overflow: "hidden", ...(growBounds && { margin: -growBounds }), ...style } }, h("div", { style: { position: "absolute", left: 0, top: 0, width: w, height: hh }, __media: media }, inside));
}
passThrough(Sheet);

/** Si hay con qué pintar un HTML en un lienzo; si no, avisa de lo que falta. `then`: qué se ve entonces. */
export function canPaintHtml(what, then) {
  const missing = canvasReady();
  if (missing) warn(`${what} ${missing} (until then, ${then})`);
  return !missing;
}

/** Las dos escenas fundidas: la que entra, con opacidad `t`, encima de la que sale. */
function faded(before, after, t) {
  const { width, height } = before ?? after;
  const canvas = createCanvas(width, height);
  const ctx = canvas.getContext("2d");
  for (const [pixels, opacity] of [[before, 1], [after, t]]) if (pixels) (ctx.globalAlpha = opacity), ctx.drawImage(elementImage(pixels), 0, 0);
  return readCanvas(canvas);
}

/**
 * Cómo se pinta una transición (`presentation` de transitions.mjs) que pasa por un lienzo, para el `__media` de cada una de sus dos escenas; null
 * si no lo hace. `painter()`: el de la transición. Sin `pair` no hay transición en marcha: es una escena sola, a uno de los lados.
 */
export function paintedTransition({ shader, whip, effect, effects, effectsOutputSize, props }, { painter, progress, length, pair, side }) {
  const on = activeEffects(effects);
  const run = (paint, mine = painter()) => ({
    paint(pictures) {
      const pixelRatio = outputScale();
      return mine.run(async (own) => paint(own, await Promise.all(pictures), pixelRatio), { effects: on, effectsOutputSize });
    },
  });
  const both = ({ before, after }) => [before, after];
  if (!pair && !shader) return on.length ? { ...run((_own, [pixels]) => ({ pixels })), around: { side, shots: ({ before, after }) => [before ?? after] } } : null;
  if (whip) {
    const how = { progress, direction: props.direction ?? "from-left" };
    const sweep = async (own, [before, after]) => {
      const { width, height } = before ?? after;
      const canvas = glReady() && !own.refused ? await own.sheet(width, height) : null;
      own.made ??= canvas && blurSlideShader(canvas);
      if (!own.made) return { pixels: blurSlideApart ? blurSlideApart(before, after, how) : faded(before, after, progress) }; // una página sin WebGL2
      own.made.draw(...[before, after].map((pixels) => pixels && elementImage(pixels)), how);
      return { pixels: readCanvas(canvas) };
    };
    return { ...run(sweep), around: { pair, side, shots: both } };
  }
  if (effect) {
    if (!on.length) return null;
    const shots = (scenes, size) => [[{ type: "transition", ...props, ...scenes, ...size, effect, progress }]];
    return { ...run((_own, [pixels]) => ({ pixels })), around: { pair, side, shots } };
  }
  if (!shader) return null;
  const draw = async (own, [before, after], pixelRatio) => {
    const { width, height } = before ?? after;
    const canvas = await own.sheet(width, height);
    try {
      own.made ??= shader(canvas);
    } catch (e) {
      if (!own.refused) throw e;
      warn("a custom HTML-in-canvas transition cannot be drawn without that context: the scenes cross-fade instead");
      own.made = { faded: true };
    }
    if (own.made.faded) return { pixels: faded(before, after, progress) };
    own.cleanup ??= () => own.made.cleanup?.();
    // Como en Remotion 4.0.552: `prevImage` es la escena que entra, y si falta una de las dos el tiempo no corre.
    const [prevImage, nextImage] = [after, before].map((pixels) => pixels && elementImage(pixels));
    own.made.clear();
    own.made.draw({ prevImage, nextImage, width, height, time: before && after ? progress : 0, pixelRatio, presentationDurationInFrames: length, passedProps: props });
    return { pixels: readCanvas(canvas) };
  };
  return { ...run(draw), around: { pair, side, shots: both } };
}
