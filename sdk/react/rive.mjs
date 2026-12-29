// @remotion/rive: <RemotionRiveCanvas> con el runtime de Rive del proyecto (WebAssembly sobre un lienzo 2D). La animación
// avanza lo que va de un fotograma a otro, así que cada uno sale siempre igual.
import { BLANK, Chain, createCanvas, openCanvas, pixelsOfImage, readSource, startRive } from "#canvas";
import { activeEffects } from "./effect-chain.mjs";
import { cancelRender, track } from "./env.mjs";
import { useImperativeHandle, useLayoutEffect, useRef } from "./hooks.mjs";
import { useCurrentFrame, useVideoConfig } from "./remotion.mjs";
import { createElement as h, passThrough } from "./runtime.mjs";

const FITS = { contain: "contain", cover: "cover", fill: "fill", "fit-height": "fitHeight", "fit-width": "fitWidth", none: "none", "scale-down": "scaleDown" };
const ALIGNMENTS = ["center", "top-left", "top-center", "top-right", "center-left", "center-right", "bottom-left", "bottom-center", "bottom-right"];
const camel = (s) => s.replace(/-(.)/g, (_, c) => c.toUpperCase());

function fail(error) {
  try {
    cancelRender(error);
  } catch {
    // también lo lanza: aquí basta con que quede apuntado
  }
}

/** @param init el runtime de @rive-app/canvas-advanced; `at`: su carpeta o, en una página, el nombre de su .wasm entre los medios. */
export function setup(init, at) {
  let runtime = null;
  const start = () => (runtime ??= openCanvas("<RemotionRiveCanvas>").then(() => startRive(init, at)));

  function RemotionRiveCanvas({ src, fit = "contain", alignment = "center", artboard, animation, onLoad, assetLoader, enableRiveAssetCdn = true, className, style, effects, effectsOutputSize, ref }) {
    if (!src) throw new Error("<RemotionRiveCanvas> needs a src");
    if (!FITS[fit]) throw new Error(`<RemotionRiveCanvas fit>: "${fit}" is not one of ${Object.keys(FITS).join(", ")}`);
    if (!ALIGNMENTS.includes(alignment)) throw new Error(`<RemotionRiveCanvas alignment>: "${alignment}" is not one of ${ALIGNMENTS.join(", ")}`);
    const { width, height, fps } = useVideoConfig();
    const time = useCurrentFrame() / fps;
    const player = useRef(null);
    useImperativeHandle(ref, () => ({
      getAnimationInstance: () => player.current?.animation ?? null,
      getArtboard: () => player.current?.artboard ?? null,
      getRenderer: () => player.current?.renderer ?? null,
      getCanvas: () => player.current?.rive ?? null,
    }), []);
    useLayoutEffect(() => {
      const own = (player.current = new Player());
      track(own.open(start, { src, artboard, animation, onLoad, assetLoader, enableRiveAssetCdn })).catch(fail);
      return () => own.dispose();
    }, [src, artboard, animation, assetLoader, enableRiveAssetCdn]);
    const chain = useRef(null);
    useLayoutEffect(() => () => chain.current?.dispose(), []);
    const paint = () => {
      const pixels = player.current.paint({ width, height, time, fit, alignment });
      const active = activeEffects(effects);
      if (!active.length || pixels === BLANK) return pixels;
      return (chain.current ??= new Chain()).run({ source: { width, height, pixels }, effects: active, width: effectsOutputSize?.width ?? width, height: effectsOutputSize?.height ?? height, outputWidth: width, outputHeight: height });
    };
    return h("canvas", { width, height, className, style: { width, height, ...style }, __media: { paint } });
  }
  passThrough(RemotionRiveCanvas);
  return { RemotionRiveCanvas };
}

class Player {
  time = 0;

  async open(start, { src, artboard, animation, onLoad, assetLoader, enableRiveAssetCdn }) {
    const [rive, bytes] = await Promise.all([start(), readSource(src)]);
    if (this.closed) return;
    const loader = assetLoader && new rive.CustomFileAssetLoader({ loadContents: assetLoader });
    const file = await rive.load(new Uint8Array(bytes), loader, enableRiveAssetCdn);
    if (!file) throw new Error(`${src} is not a Rive file, or it is for another version of Rive`);
    if (this.closed) return file.delete();
    this.file = file;
    onLoad?.(file);
    const pick = (what, key, byName, byIndex, first) => {
      const found = typeof key === "string" ? byName(key) : typeof key === "number" ? byIndex(key) : first();
      if (!found) throw new Error(`${src} has no ${what} ${key == null ? "" : JSON.stringify(key)}`.trim());
      return found;
    };
    const board = pick("artboard", artboard, (n) => file.artboardByName(n), (i) => file.artboardByIndex(i), () => file.defaultArtboard());
    // Un dibujo sin animaciones también vale.
    const clip = animation == null && !board.animationCount() ? null : pick("animation", animation, (n) => board.animationByName(n), (i) => board.animationByIndex(i), () => board.animationByIndex(0));
    this.artboard = board;
    this.animation = clip && new rive.LinearAnimationInstance(clip, board);
    this.rive = rive;
  }

  /** Lleva la animación a `time` (s) y la dibuja. */
  paint({ width, height, time, fit, alignment }) {
    const { rive, artboard, animation } = this;
    if (!artboard) return BLANK;
    if (this.canvas?.width !== width || this.canvas.height !== height) {
      this.renderer?.delete?.();
      this.canvas = createCanvas(width, height);
      this.renderer = rive.makeRenderer(this.canvas);
    }
    const step = time - this.time;
    this.time = time;
    animation?.advance(step);
    animation?.apply(1);
    artboard.advance(step);
    const { renderer } = this;
    renderer.clear();
    renderer.save();
    renderer.align(rive.Fit[FITS[fit]], rive.Alignment[camel(alignment)], { minX: 0, minY: 0, maxX: width, maxY: height }, artboard.bounds);
    artboard.draw(renderer);
    renderer.restore();
    rive.resolveAnimationFrame();
    return pixelsOfImage(this.canvas);
  }

  dispose() {
    this.closed = true;
    for (const part of [this.renderer, this.animation, this.artboard, this.file]) part?.delete?.();
    this.artboard = null;
  }
}
