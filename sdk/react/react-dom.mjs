// react-dom: aquí no hay DOM; solo lo que otros paquetes miran al cargarse.
export { version } from "./react.mjs";
export const flushSync = (fn) => fn();
export default { flushSync };
