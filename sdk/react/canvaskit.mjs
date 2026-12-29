// CanvasKit (Skia en WebAssembly) del proyecto, con su .wasm del disco. Queda en la global `CanvasKit`, donde lo busca Skia.
import { createRequire } from "node:module";
import { dirname, join } from "node:path";

let loading = null;
/** @param path el canvaskit.js, o null si no está instalado. */
export function loadCanvasKit(path) {
  if (!path) throw new Error('@shopify/react-native-skia needs the npm package "canvaskit-wasm": npm install canvaskit-wasm');
  return (loading ??= createRequire(path)(path)({ locateFile: (file) => join(dirname(path), file) }).then((kit) => (globalThis.CanvasKit = kit)));
}
