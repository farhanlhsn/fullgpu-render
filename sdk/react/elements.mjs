// Los elementos que el proyecto maneja por su `ref`. Un <canvas> es un lienzo de verdad: se le da a la ref antes de que corran
// los efectos, que pintan en él como en un navegador, y dura mientras el elemento está en el árbol. Un <video> da el fotograma
// que toca (useVideoTexture() de @remotion/three). El resto de elementos no existe y su ref se queda en null.
import { canvasFrom, createCanvas, openCanvas, readCanvas, videoFrame } from "#canvas";
import { warn } from "./env.mjs";
import { sourceTime } from "./effect-chain.mjs";
import { Timeline } from "./runtime.mjs";

/** @param found los de esta pasada: { fiber, host, contexts, setRef } */
export async function mountElements(found) {
  const drawn = found.some(({ host }) => host.type === "canvas" && !host.media?.paint); // puede que pinten en él los vídeos
  for (const { fiber, host, contexts, setRef } of found) {
    const own = (fiber.hooks[0] ??= {});
    const el = host.type === "canvas" ? await canvasOf(host, own, contexts.get(Timeline).config) : videoOf(host, own, contexts);
    if (!el) continue;
    if (drawn && host.type === "video") await picture(el, own);
    const { ref } = host.props;
    if (own.ref === ref && own.el === el) continue;
    own.cleanup?.();
    const unset = setRef(ref, el);
    // Su contexto de WebGL se suelta al quitarlo, después de la limpieza de los efectos del proyecto, que aún lo usan.
    const cleanup = () => (unset?.(), fiber.gone && Promise.resolve().then(() => el.gpu?.dispose?.()));
    Object.assign(own, { ref, el, cleanup });
  }
}

/** Lo que mide un <canvas> en la página, que no es lo que miden sus píxeles: hay quien se los pone según eso. Se mira antes de colocar nada, así que un % es del vídeo. */
function boxOf({ style, ...attributes }, config) {
  const [width, height] = [["width", 300], ["height", 150]].map(([k, initial]) => {
    const [, n, unit] = /^([\d.]+)(px|%)?$/.exec(style?.[k] ?? "") ?? [];
    return n ? (unit === "%" ? (config[k] * n) / 100 : Number(n)) : Number(attributes[k] ?? initial);
  });
  return { x: 0, y: 0, left: 0, top: 0, right: width, bottom: height, width, height };
}

async function canvasOf(host, own, config) {
  if (host.media?.paint) return null; // lo pinta <ThreeCanvas>, <SkiaCanvas>...
  try {
    await openCanvas("<canvas>");
  } catch (e) {
    if (e.missing) return void warn(`a <canvas> is not drawn: ${e.message}`, host.owner);
    throw e;
  }
  const el = own.el ?? Object.assign(createCanvas(), { author: host.owner, owned: true });
  for (const [k, initial] of [["width", 300], ["height", 150]]) {
    const v = host.props[k] == null ? initial : Number(host.props[k]);
    // Como en el DOM, asignar el tamaño borra lo pintado: solo cuando cambia el atributo.
    if (own[k] !== v) el[k] = own[k] = v;
  }
  const box = boxOf(host.props, config);
  for (const k of ["width", "height"]) for (const of of ["client", "offset"]) Object.defineProperty(el, of + k[0].toUpperCase() + k.slice(1), { value: Math.round(box[k]), configurable: true });
  el.getBoundingClientRect = () => box;
  host.media = { paint: () => readCanvas(el), size: () => [el.width, el.height] };
  return el;
}

/** Deja en `el` su imagen de ahora: drawImage() no puede esperarla. */
async function picture(el, own) {
  const now = `${el.src}|${el.currentTime}`;
  if (own.now === now || !(await openCanvas("<canvas>").catch(() => null))) return; // el <canvas> ya avisa de lo que falta
  const { width, height } = Object.assign(el, { picture: canvasFrom(await el.frame()) }).picture;
  own.now = now;
  Object.assign(el, { videoWidth: width, videoHeight: height });
}

/** Lo justo de un HTMLVideoElement: de dónde sale su imagen y por qué segundo va. */
function videoOf(host, own, contexts) {
  const { media, props } = host;
  const { now, config } = contexts.get(Timeline);
  const el = own.el ?? { nodeName: "VIDEO", tagName: "VIDEO", style: {}, paused: true, readyState: 4, addEventListener() {}, removeEventListener() {}, play: async () => {}, pause() {} };
  const { src, transparent, toneMapped } = props;
  const time = media ? sourceTime(media, now, config.fps) : 0;
  return Object.assign(el, { src, currentSrc: src, currentTime: time - (media?.slack ?? 0), frame: () => videoFrame(src, time, { rate: media?.rate, fps: config.fps, transparent, toneMapped }) });
}
