// Sustituto de `@remotion/lottie`: el SVG de cada fotograma lo calcula el lottie-web del proyecto (que pone usePlayer desde el
// bundle, ver project.mjs) sobre el DOM de dom.mjs, y se pinta como cualquier otro <svg>.
import { createDom } from "./dom.mjs";
import { track, warn } from "./env.mjs";
import { timed, timeline } from "./remotion.mjs";
import { createElement as h, passThrough, read, useState } from "./runtime.mjs";

/** Donde el bundle busca `document`, `window` y `navigator` para lottie-web, que los lee al cargarse. */
globalThis[Symbol.for("fullgpu.dom")] ??= createDom();

let player = null;
/** El módulo lottie-web del proyecto, o null si no está instalado. */
export const usePlayer = (module) => (player = module?.loadAnimation ? module : (module?.default ?? null));

const SIDES = ["fr", "w", "h", "op"];
const known = (data) => data != null && SIDES.every((k) => data[k]);
const frames = (data) => Math.floor(data.op - (data.ip ?? 0));

export const getLottieMetadata = (data) =>
  known(data) ? { fps: data.fr, durationInFrames: frames(data), durationInSeconds: (data.op - (data.ip ?? 0)) / data.fr, width: data.w, height: data.h } : null;

/** Carga una animación: { item, root }, con el <svg> que lottie-web va cambiando. */
async function load({ data, preserveAspectRatio, assetsPath, onAnimationLoaded }) {
  if (!player?.loadAnimation) throw new Error("<Lottie> needs the lottie-web package: npm install lottie-web");
  const { document } = globalThis[Symbol.for("fullgpu.dom")];
  const container = document.createElement("div");
  for (const f of data.fonts?.list ?? []) if (f.fPath) warn(`the font ${f.fFamily} of a Lottie animation is not loaded from ${f.fPath}: install it, or load it in the project`);
  const item = player.loadAnimation({
    container,
    renderer: "svg",
    autoplay: false,
    loop: false,
    assetsPath: assetsPath ? `${String(assetsPath).replace(/\/+$/, "")}/` : undefined,
    rendererSettings: { preserveAspectRatio },
  });
  // Los datos van después para enterarse de sus errores, que lottie-web se calla.
  await new Promise((resolve) => {
    item.addEventListener("DOMLoaded", resolve);
    item.addEventListener("error", ({ nativeError: e }) => {
      warn(`lottie-web failed on an animation, so part of it may be missing: ${e?.message ?? e}`);
      resolve();
    });
    item.setupAnimation(data);
  });
  onAnimationLoaded?.(item);
  return { item, root: container.firstChild };
}

const shared = new WeakMap();
/** La misma animación con las mismas opciones se carga una vez, aunque salga en muchos sitios. */
function sharedAnimation(options) {
  const key = JSON.stringify([options.preserveAspectRatio, options.assetsPath]);
  if (!shared.has(options.data)) shared.set(options.data, new Map());
  const all = shared.get(options.data);
  if (!all.has(key)) all.set(key, track(load(options)));
  return all.get(key);
}

function Animation({ animationData, direction, renderer, preserveAspectRatio, assetsPath, onAnimationLoaded, crop, style, ...rest }) {
  // Los mismos datos en un objeto nuevo (escrito en el propio componente) son la misma animación. Se comparan con los de antes
  // de cargarla, porque lottie-web los cambia.
  const [own] = useState(() => ({ data: null, json: null, loading: null }));
  if (own.data !== animationData) {
    const json = JSON.stringify(animationData);
    if (own.json !== json) Object.assign(own, { data: animationData, json, loading: null });
  }
  const { data } = own;
  const options = { data, preserveAspectRatio, assetsPath, onAnimationLoaded };
  // Quien recibe la animación puede cambiarla, así que tiene la suya.
  const { item, root } = read(onAnimationLoaded ? (own.loading ??= track(load(options))) : sharedAnimation(options));
  if (renderer === "html" && data.ddd) warn("the 3D layers of a Lottie animation are drawn flat");
  const last = frames(data) - 1;
  const at = Math.min(last, Math.max(0, timeline().frame));
  item.goToAndStop(direction === "backward" ? last - at : at, true);
  const svg = { viewBox: root.getAttribute("viewBox"), width: data.w, height: data.h, preserveAspectRatio: root.getAttribute("preserveAspectRatio") };
  return h("div", { ...rest, style: { ...style, ...crop?.(style) } }, h("svg", { ...svg, style: { width: "100%", height: "100%" }, dangerouslySetInnerHTML: { __html: root.content() } }));
}

export function Lottie({ animationData, ...props }) {
  if (!known(animationData)) throw new Error("animationData of <Lottie> must be the JSON of a Lottie animation (fr, w, h and op are missing): a URL has to be fetched first");
  if (props.direction != null && !["forward", "backward"].includes(props.direction)) throw new TypeError(`direction of <Lottie> must be forward or backward, got ${props.direction}`);
  // Sin duración, cada vuelta es de la animación entera.
  const whole = props.loop && props.durationInFrames == null ? { durationInFrames: frames(animationData) - (props.trimBefore ?? 0) } : null;
  return timed({ ...props, ...whole }, (rest, crop) => h(Animation, { ...rest, crop, animationData }));
}

passThrough(Lottie, Animation);
