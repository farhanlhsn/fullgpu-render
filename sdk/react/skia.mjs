// @remotion/skia y el <Canvas> de @shopify/react-native-skia: el reconciliador y los componentes son los del paquete del
// proyecto (su versión web, sobre CanvasKit), y aquí se pinta en una superficie de memoria en vez de en un <canvas> con WebGL.
import { skiaFonts } from "./canvas-fonts.mjs";
import { cancelRender, track, warn } from "./env.mjs";
import { useImperativeHandle, useLayoutEffect, useProjectReact, useRef } from "./hooks.mjs";
import { BLANK } from "./image.mjs";
import { createElement as h, currentContexts, passThrough } from "./runtime.mjs";

const tick = () => new Promise((r) => setImmediate(r));

/**
 * @param kit { React, SkiaSGRoot, Skia, colorSpace }, del proyecto. `colorSpace`: el que tiene el <Canvas> de su versión si no se le
 * dice otro. Con "p3", el navegador toma los colores que pinta Skia por colores de Display P3, y salen más vivos.
 */
export function setup(kit) {
  useProjectReact(kit.React);
  kit.Skia.Surface.MakeOffscreen = (width, height) => kit.Skia.Surface.Make(width, height); // la web la pide a WebGL
  skiaFonts(kit.Skia);

  const Canvas = ({ children, style, ref, onSize, onLayout, debug, opaque, colorSpace = kit.colorSpace, highBitDepth, androidWarmup, android, mode, ...box }) => {
    const drawing = useRef(null);
    drawing.current ??= new Drawing(kit);
    const contexts = currentContexts();
    useLayoutEffect(() => void track(drawing.current.update(children, contexts)).catch(fail));
    useLayoutEffect(() => () => drawing.current.dispose(), []);
    if (onSize) warn("<Canvas onSize> of @shopify/react-native-skia is not supported: use the size from useVideoConfig()");
    useImperativeHandle(ref, () => ({
      makeImageSnapshot: (rect) => drawing.current.snapshot(rect),
      makeImageSnapshotAsync: async (rect) => drawing.current.snapshot(rect),
      redraw() {},
      getNativeId: () => -1,
      measure: (done) => done(0, 0, ...drawing.current.size, 0, 0),
      measureInWindow: (done) => done(0, 0, ...drawing.current.size),
    }));
    const media = { fluid: true, paint: (width, height, scale) => ({ ...drawing.current.paint(width, height, scale, opaque), p3: colorSpace === "p3" }) };
    // Una View de React Native: columna, sin encoger y con el borde dentro.
    return h("div", { ...box, style: { display: "flex", flexDirection: "column", alignItems: "stretch", flexShrink: 0, position: "relative", boxSizing: "border-box", ...flatten(style) } }, h("canvas", { style: { flex: 1, width: "100%", minHeight: 0 }, __media: media }));
  };
  passThrough(Canvas);
  return { Canvas };
}

export function skiaCanvas(Canvas) {
  const SkiaCanvas = ({ width, height, style, ...props }) => h(Canvas, { ...props, style: { width, height, ...flatten(style) } });
  passThrough(SkiaCanvas);
  return SkiaCanvas;
}

/** Los estilos de React Native pueden ser listas. */
const flatten = (style) => (Array.isArray(style) ? Object.assign({}, ...style.map(flatten)) : (style ?? {}));

function fail(error) {
  try {
    cancelRender(error);
  } catch {
    // también lo lanza: aquí basta con que quede apuntado
  }
}

class Drawing {
  constructor(kit) {
    Object.assign(this, { kit, size: [0, 0], pixels: [0, 0], scale: 1, idle: [], root: new kit.SkiaSGRoot(kit.Skia) });
    // El paquete manda los errores a la consola; así anulan el render.
    this.failed = new Promise((_, reject) => (this.reject = reject));
    this.failed.catch(() => {});
    if (this.root.root) Object.assign(this.root.root, { onUncaughtError: this.reject, onCaughtError: () => {} });
  }

  /** Pone los hijos de este fotograma. */
  async update(children, contexts) {
    const { React } = this.kit;
    // Los contextos de fuera (la línea de tiempo, los del proyecto) no cruzan de un reconciliador a otro: se vuelven a dar.
    let tree = React.createElement(React.Fragment, null, children);
    for (const [context, value] of contexts) tree = React.createElement(context, { value }, tree);
    await Promise.race([this.failed, this.root.render(tree)]);
    await tick(); // efectos que cambian el estado
  }

  /** Dibuja lo que hay ahora en un lienzo de CanvasKit que tiene `scale` píxeles por cada uno de la página. */
  draw(canvas, scale = 1) {
    const recorder = this.kit.Skia.PictureRecorder();
    this.root.drawOnCanvas(recorder.beginRecording());
    const picture = recorder.finishRecordingAsPicture();
    canvas.save();
    canvas.scale(scale, scale);
    canvas.drawPicture(picture.ref);
    canvas.restore();
    picture.dispose?.();
    recorder.dispose?.();
  }

  /** Superficie de memoria de este tamaño; se conserva mientras no cambie. */
  surface(width, height) {
    const { CanvasKit } = globalThis;
    if (this.own && this.pixels[0] === width && this.pixels[1] === height) return this.own;
    this.free();
    const info = { width, height, colorType: CanvasKit.ColorType.RGBA_8888, alphaType: CanvasKit.AlphaType.Premul, colorSpace: CanvasKit.ColorSpace.SRGB };
    const memory = CanvasKit.Malloc(Uint8Array, width * height * 4);
    const surface = CanvasKit.MakeRasterDirectSurface(info, memory, width * 4);
    if (!surface) throw new Error(`Skia could not make a surface of ${width}x${height}`);
    this.pixels = [width, height];
    return (this.own = { surface, memory });
  }

  paint(width, height, scale, opaque) {
    if (!(width > 0 && height > 0) || !this.root.container?.recording) return BLANK;
    const { surface, memory } = this.surface(width, height);
    this.size = [width / scale, height / scale];
    const canvas = surface.getCanvas();
    canvas.clear(opaque ? globalThis.CanvasKit.BLACK : globalThis.CanvasKit.TRANSPARENT);
    this.draw(canvas, scale);
    surface.flush();
    // Fuera de la memoria de CanvasKit, que el fotograma siguiente vuelve a usar mientras este se escribe.
    const data = this.idle.pop() ?? Buffer.allocUnsafe(width * height * 4);
    data.set(memory.toTypedArray());
    return { data, width, height, premultiplied: true, release: () => data.length === this.pixels[0] * this.pixels[1] * 4 && this.idle.push(data) };
  }

  snapshot(rect) {
    const [width, height] = this.size[0] ? this.size : [rect?.width ?? 1, rect?.height ?? 1];
    const surface = this.kit.Skia.Surface.Make(width, height);
    this.draw(surface.getCanvas().ref);
    surface.flush();
    return surface.makeImageSnapshot(rect);
  }

  free() {
    this.own?.surface.delete();
    if (this.own) globalThis.CanvasKit.Free(this.own.memory);
    this.own = null;
    this.idle = [];
  }
  dispose() {
    this.root.unmount();
    this.free();
  }
}
