// Los `effects` de Remotion (@remotion/effects y createEffect()): una imagen, un vídeo o un color en un <canvas>, que pasa por el
// código que trae cada efecto. Quien los encadena es Chain: el de chain.mjs, sobre Dawn, o el de canvas.browser.mjs en una página.
import { canvasFrom, Chain, loadImage, openCanvas, videoFrame } from "#canvas";
import { localMedia } from "./assets.mjs";
import { color as parse } from "./css.mjs";
import { authored, cancelRender, currentAuthor, orWarn, track, warn } from "./env.mjs";
import { useLayoutEffect, useRef, useState } from "./hooks.mjs";
import { createElement as h, passThrough } from "./runtime.mjs";

/** Los que se pintan: ni apagados con `disabled`, ni sin código (los de stubs.mjs), que avisan. */
export const activeEffects = (effects) =>
  (effects ?? []).filter((e) => {
    if (e && !e.definition) warn(`the effect ${e.effect ?? "?"}() ${e.needs ? `needs the npm package "${e.needs}": npm install ${e.needs} (until then, images are drawn without it)` : "is not supported yet: images are drawn without it"}`);
    return e?.definition && !e.params?.disabled;
  });

function fail(error) {
  try {
    cancelRender(error);
  } catch {
    // también lo lanza: aquí basta con que quede apuntado
  }
}

/** Un <canvas> con una imagen y sus efectos. `load()` da la imagen, y se llama cuando cambia `id`. Sin medidas, tiene las de la imagen. */
export function EffectCanvas({ load, id, width, height, fit, effects, effectsOutputSize, ...rest }) {
  const [size, setSize] = useState(null);
  const chain = useRef(null);
  chain.current ??= new Chain();
  const source = useRef(null);
  useLayoutEffect(() => {
    source.current = track(Promise.resolve(load()));
    source.current.then((image) => setSize((last) => (last?.[0] === image.width && last[1] === image.height ? last : [image.width, image.height])), fail);
  }, [id]);
  useLayoutEffect(() => () => chain.current.dispose(), []);
  const [w, hh] = [width ?? size?.[0], height ?? size?.[1]];
  const job = { effects: activeEffects(effects), width: effectsOutputSize?.width ?? w, height: effectsOutputSize?.height ?? hh, outputWidth: w, outputHeight: hh, fit };
  const media = size && { paint: () => chain.current.run({ ...job, source: source.current }) };
  return h("canvas", { ...rest, ...(w && { width: w }), ...(hh && { height: hh }), ...(media && { __media: media }) });
}

const images = new Map();
/** Las últimas imágenes cargadas: un efecto animado usa la misma en todos los fotogramas. */
function image(src) {
  const found = images.get(src) ?? loadImage(src);
  images.delete(src);
  images.set(src, found);
  if (images.size > 8) images.delete(images.keys().next().value);
  return found;
}

export const EffectImage = ({ src, ...rest }) => h(EffectCanvas, { ...rest, id: src, load: () => image(localMedia(src)) });

export function EffectSolid({ width, height, color, pixelDensity = 1, style, ...rest }) {
  const [w, hh] = [Math.round(width * pixelDensity), Math.round(height * pixelDensity)];
  const load = () => {
    const [r, g, b, a] = parse(color);
    const alpha = Math.round(a * 255);
    const data = new Uint8Array(new Uint32Array(w * hh).fill(((alpha << 24) | (Math.round(b * a) << 16) | (Math.round(g * a) << 8) | Math.round(r * a)) >>> 0).buffer);
    return { width: w, height: hh, pixels: { data, width: w, height: hh, premultiplied: true } };
  };
  return h(EffectCanvas, { ...rest, id: `${color}|${w}|${hh}`, load, width: w, height: hh, style: { width, height, ...style } });
}

/** Segundo de su fuente por el que va un vídeo. `media`: dónde está en la línea de tiempo (ver media() en remotion.mjs). */
export const sourceTime = ({ at, startFromSec, slack = 0, start, rate }, now, fps) => at ?? startFromSec + slack + ((now - start) / fps) * rate;

/** @param now el fotograma de la composición */
export function EffectVideo({ src, media, now, fps, transparent, toneMapped, smooth, style, ...rest }) {
  if (smooth) warn("smooth does nothing in a <Video> with effects: it shows the frames of its file");
  const time = sourceTime(media, now, fps);
  const load = () => videoFrame(src, time, { rate: media.rate, fps, transparent, toneMapped });
  return h(EffectCanvas, { ...rest, id: `${src}|${time}|${transparent}|${toneMapped}`, load, style: { objectFit: "contain", ...style } });
}

/** Da a `onVideoFrame` cada fotograma de un vídeo, en un lienzo que se puede pintar en otro. `load()` da sus píxeles o su imagen. */
export function FrameTap({ id, load, onVideoFrame }) {
  useLayoutEffect(() => {
    const [who, name] = [currentAuthor(), "onVideoFrame"];
    let gone = false; // en una página se cierra una composición sin esperar a lo que estaba cargando
    const send = async () => {
      if (!(await orWarn(openCanvas(name), who, `${name} is not called`))) return;
      const image = await load();
      if (!gone) authored(who, () => onVideoFrame(image.getContext || image.src ? image : canvasFrom(image)));
    };
    track(send()).catch((e) => gone || fail(e));
    return () => (gone = true);
  }, [id]);
  return null;
}

passThrough(EffectCanvas, EffectImage, EffectSolid, EffectVideo, FrameTap);

/** Spline cúbico natural que pasa por `v` en los instantes `t`. */
function spline(t, v) {
  const n = t.length - 1;
  const bend = Array(n + 1).fill(0); // la segunda derivada en cada punto; 0 en los extremos
  const c = [0];
  for (let i = 1; i < n; i++) {
    const [h0, h1] = [t[i] - t[i - 1], t[i + 1] - t[i]];
    const p = 2 * (h0 + h1) - h0 * c[i - 1];
    c[i] = h1 / p;
    bend[i] = (6 * ((v[i + 1] - v[i]) / h1 - (v[i] - v[i - 1]) / h0) - h0 * bend[i - 1]) / p;
  }
  for (let i = n - 1; i > 0; i--) bend[i] -= c[i] * bend[i + 1];
  return (i, b) => {
    const [a, h] = [1 - b, t[i + 1] - t[i]];
    return a * v[i] + b * v[i + 1] + (((a ** 3 - a) * bend[i] + (b ** 3 - b) * bend[i + 1]) * h * h) / 6;
  };
}

/**
 * Curva que pasa por unos puntos [entrada, salida] de 0 a 1 (la de curves()): por rectas, o "smooth", con un spline natural en el
 * plano, cuyo parámetro es la distancia entre los puntos. Medida sobre fotogramas de Remotion: coincide salvo el redondeo a 8 bits.
 */
export function createCurveSampler(points, interpolation = "smooth") {
  let line = points;
  if (interpolation === "smooth" && points.length > 2) {
    const t = [0];
    for (let i = 1; i < points.length; i++) t[i] = t[i - 1] + Math.hypot(points[i][0] - points[i - 1][0], points[i][1] - points[i - 1][1]);
    const [x, y] = [0, 1].map((k) => spline(t, points.map((p) => p[k])));
    line = [];
    for (let i = 0; i < points.length - 1; i++) for (let s = 0; s < 256; s++) line.push([x(i, s / 256), y(i, s / 256)]);
    line.push(points.at(-1));
    for (let i = 1; i < line.length; i++) line[i][0] < line[i - 1][0] && (line[i] = [line[i - 1][0], line[i][1]]); // sin volver atrás
  }
  return (input) => {
    if (input <= line[0][0]) return line[0][1];
    const i = line.findIndex((p) => p[0] > input);
    if (i < 0) return line.at(-1)[1];
    const [[x0, y0], [x1, y1]] = [line[i - 1], line[i]];
    return Math.min(1, Math.max(0, y0 + ((y1 - y0) * (input - x0)) / (x1 - x0)));
  };
}
