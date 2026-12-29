// canvaskit.mjs para una página: el CanvasKit (`init`) va en el código del proyecto y su .wasm, entre los medios. Es el mismo si el
// player.js se renderiza en un servidor.
import { toFile } from "./env.mjs";

let loading = null;
export function startCanvasKit(init, wasm) {
  const file = toFile(wasm);
  return (loading ??= init({ locateFile: () => file }).then((kit) => (globalThis.CanvasKit = kit)));
}
