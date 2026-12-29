// canvas.mjs para una página (web-canvas.mjs). El player.js de un paquete también se renderiza en un servidor: api.mjs deja aquí antes las
// funciones de canvas.mjs.
import * as web from "./web-canvas.mjs";

export const {
  BLANK, canvasFrom, canvasReady, glReady, Chain, createCanvas, createElement, createElementNS, elementImage, Image, loadImage, OffscreenCanvas, openCanvas, patchLoaders, pixelsOfImage, readCanvas, readSource, startRive, threeStage, videoFrame, videoImage,
} = { ...web, ...globalThis[Symbol.for("fullgpu.canvas")] };
