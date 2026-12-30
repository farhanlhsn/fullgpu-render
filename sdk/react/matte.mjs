// <Matte>, que Remotion no tiene: enseña a sus hijos solo por donde deja ver otra cosa, que no se ve (un track matte).
import { AbsoluteFill } from "./remotion.mjs";
import { createElement as h, passThrough } from "./runtime.mjs";

/**
 * `by`: lo que deja ver, por su alfa o, con mode="luma", por lo claro que es; `invert`: al revés. Ocupa lo mismo que la caja, que es un
 * AbsoluteFill con el `style` que se le dé. Lo junta el layout (ver emitBox).
 */
export function Matte({ by, mode = "alpha", invert = false, style, children, ...rest }) {
  if (mode !== "alpha" && mode !== "luma") throw new TypeError(`mode of <Matte> must be "alpha" or "luma", got ${mode}`);
  return h(AbsoluteFill, { ...rest, style: { ...style, isolation: "isolate" }, matte: { mode, invert } }, h(AbsoluteFill, { matte: "by" }, by), children);
}

passThrough(Matte);
