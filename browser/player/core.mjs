// `fullgpu-render/player/core`: el reproductor sin interfaz y lo que hace falta para darle composiciones.
export { Player, UnsupportedError } from "./player.mjs";
export { registerCompositions, sdkEntry } from "./compositions.mjs";
export { Renderer, openDevice } from "./gpu.mjs";
