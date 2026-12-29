// Los lienzos en los que pinta el proyecto por su cuenta: <canvas>, los `effects`, Three.js, Skia y Rive. Este archivo es el de Node, donde
// los hacen paquetes de npm que se cargan si algo los usa; en una página, los empaquetadores toman canvas.browser.mjs (ver "imports"
// en package.json), que usa los del navegador. Los dos exportan lo mismo.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import * as dry from "./dry-canvas.mjs";
import { statics, toFile, warn } from "./env.mjs";
import * as frames from "./frames.mjs";
import * as image from "./image.mjs";
import * as stage from "./three-stage.mjs";

export { Chain } from "./chain.mjs";
export { BLANK, loadImage, pixelsOfImage, readSource } from "./image.mjs";
export { patchLoaders } from "./three-stage.mjs";

// Con `statics.dry` no se pinta: ver dry-canvas.mjs.
export const openCanvas = async (user) => (statics.dry ? dry : image).openCanvas(user);
export const elementImage = (pixels) => (statics.dry ? dry : image).elementImage(pixels);
export const glReady = () => !statics.dry && image.glReady();
export const canvasReady = () => (statics.dry ? null : image.canvasReady());
export const createCanvas = (...size) => (statics.dry ? dry : image).createCanvas(...size);
export const canvasFrom = (pixels) => (statics.dry ? dry.createCanvas(pixels.width, pixels.height) : image.canvasFrom(pixels));
export const videoFrame = (...at) => (statics.dry ? dry : frames).videoFrame(...at);
export const threeStage = (...args) => new (statics.dry ? dry : stage).ThreeStage(...args);

// Lo que el código de un player.js tiene en lugar de las globales del navegador (globals.browser.mjs): las que haya aquí al usarlas.
const late = (name) => {
  const real = () => {
    if (globalThis[name] === undefined) throw new ReferenceError(`${name} is not defined`);
    return globalThis[name];
  };
  return new Proxy(function () {}, { construct: (_, args) => new (real())(...args), get: (_, key) => real()[key] });
};
export const Image = late("Image");
export const OffscreenCanvas = late("OffscreenCanvas");
export const createElement = (...args) => document.createElement(...args);
export const createElementNS = (...args) => document.createElementNS(...args);

/** Lo que hay pintado en un <canvas>, como lo quiere bitmap(). */
export const readCanvas = (el) => (el.gpu ? (el.gpu.show?.() ?? el.gpu.read()) : image.pixelsOfImage(el));

/** La `image` de una textura de Three.js con lo que da videoFrame(). */
export const videoImage = (pixels) => ({ width: pixels.width, height: pixels.height, pixels });

/** Arranca el runtime de Rive (`init`) con el .wasm de su carpeta, o de los medios si es el de un player.js. */
export async function startRive(init, at) {
  const file = /\.wasm$/.test(at) ? toFile(at) : join(at, "rive.wasm");
  const rive = await withoutWebGL(() => init({ locateFile: () => file, wasmBinary: readFileSync(file) }));
  const { prototype } = rive.CanvasRenderer;
  if (prototype._drawImageMesh) prototype._drawImageMesh = () => warn("Rive: images deformed by a mesh are not drawn (they need WebGL)");
  return rive;
}

/** Nada más arrancar, Rive busca WebGL para deformar imágenes y dice por la consola que no lo hay: aquí se avisa si alguna lo usa. */
function withoutWebGL(start) {
  const [{ createElement }, { log }] = [document, console];
  document.createElement = () => ({ getContext: () => null });
  console.log = () => {};
  try {
    return start();
  } finally {
    Object.assign(document, { createElement });
    console.log = log;
  }
}
