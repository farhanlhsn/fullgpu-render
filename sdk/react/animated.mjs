// Imágenes animadas (<AnimatedImage> de remotion y <Gif> de @remotion/gif): ffmpeg (o el navegador) saca una vez sus fotogramas y en
// cada uno del vídeo se pinta el que toca. El motor solo dibuja y sube cada imagen distinta una vez.
import { animation } from "#platform";
import { localMedia, once, resolveMedia } from "./assets.mjs";
import { activeEffects, EffectImage } from "./effect-chain.mjs";
import { fromRoot, toFile, track, warn } from "./env.mjs";
import { createElement as h, passThrough } from "./runtime.mjs";
import { mediaFrame, timed, timeline } from "./remotion.mjs";

/** Componente que pinta una imagen animada. `tag`: su nombre en los avisos. */
const animated = (tag) => (props) => {
  const { loop, loopBehavior, ...rest } = props;
  const end = /finish$/.test(loopBehavior ?? "") ? loopBehavior.split("-")[0] : "loop";
  // Con `loop` y sin duración, la vuelta es la de la propia imagen.
  const turns = loop && rest.durationInFrames != null ? { loop, loopBehavior } : null;
  return timed({ ...rest, ...turns }, (own, crop) => h(Picture, { ...own, tag, end, crop }));
};
export const AnimatedImage = animated("AnimatedImage");
export const Gif = animated("Gif");
passThrough(AnimatedImage, Gif, Picture);

function Picture({ tag, src, width, height, fit = "fill", end, crop, style, effects, effectsOutputSize, onLoad, onError, requestInit, id, delayRenderTimeoutInMilliseconds, delayRenderRetries, ref, ...rest }) {
  if (src == null) throw new Error(`<${tag}> needs a src`);
  const { fps } = timeline().config;
  let info;
  try {
    const file = toFile(localMedia(src));
    info = once(`animation ${file}`, () => animation(file, warn));
  } catch (e) {
    if (typeof e?.then === "function" || !onError) throw e;
    onError(e);
    return null;
  }
  // Como en Remotion, un <Gif> sin medidas tiene las de un <canvas>, no las de la imagen.
  const isGif = tag === "Gif";
  const size = { width: width ?? (isGif ? 300 : info.width), height: height ?? (isGif ? 150 : info.height) };
  const look = { ...style, ...crop?.(style) };
  let at = Math.max(0, mediaFrame() / fps);
  const over = at >= info.duration;
  if (end === "unmount" && over) return null;
  if (end === "clear" && over) return h("div", { ...rest, style: { ...size, ...look } });
  if (end === "loop" && info.duration > 0) at %= info.duration;
  // También como allí: el <Gif> cambia de imagen cuando le toca y <AnimatedImage> enseña la más cercana.
  const last = info.frames.findLastIndex((f) => f.at <= at + 1e-6);
  const next = info.frames[last + 1];
  const shown = info.frames[!isGif && next && next.at - at <= at - info.frames[last].at + 1e-6 ? last + 1 : Math.max(0, last)];
  const file = fromRoot(shown.file);
  if (activeEffects(effects).length) return h(EffectImage, { ...rest, ...size, src: file, fit, effects, effectsOutputSize, style: look });
  if (fit === "fill") return h("img", { ...rest, src: file, style: { ...size, ...look } });
  if (typeof size.width !== "number" || typeof size.height !== "number" || look.width != null || look.height != null) return h("img", { ...rest, src: file, style: { ...size, objectFit: fit, ...look } });
  const scale = Math[fit === "cover" ? "max" : "min"](size.width / info.width, size.height / info.height);
  const [w, hh] = [info.width * scale, info.height * scale];
  const inner = h("img", { src: file, style: { position: "absolute", left: (size.width - w) / 2, top: (size.height - hh) / 2, width: w, height: hh } });
  return h("div", { ...rest, style: { position: "relative", ...size, ...(fit === "cover" && { overflow: "hidden" }), ...look } }, inner);
}

const load = async (src) => animation(toFile(await resolveMedia(src)), warn);
/** Lo que dura una vuelta, en segundos. */
export const getGifDurationInSeconds = (src) => track(load(src).then((i) => i.duration));
export const preloadGif = (src) => ({ waitUntilDone: () => track(load(src).then(() => {})), free: () => {} });
