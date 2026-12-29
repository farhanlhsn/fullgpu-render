// react-dom: aquí no hay DOM; solo lo que otros paquetes miran al cargarse o lo que tiene sentido al pintar.
import { warn } from "./env.mjs";

export { version } from "./react.mjs";
export const flushSync = (fn) => fn();
export const unstable_batchedUpdates = (fn) => fn();
/** El contenido se pinta donde está el portal: no hay otro sitio al que llevarlo. */
export const createPortal = (children) => children;
const root = (what) => () => {
  warn(`${what}() does nothing here: there is no browser DOM`);
  return { render() {}, unmount() {} };
};
export const createRoot = root("createRoot");
export const hydrateRoot = root("hydrateRoot");
export const preload = () => {};
export const preconnect = () => {};
export const prefetchDNS = () => {};
export const renderToStaticMarkup = () => {
  throw new Error("react-dom/server is not supported by fullgpu-render");
};
export const renderToString = renderToStaticMarkup;
export default { flushSync, createPortal, createRoot, hydrateRoot, unstable_batchedUpdates };
