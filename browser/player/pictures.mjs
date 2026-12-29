// Imágenes que no están en ningún archivo: los fotogramas de un GIF o de un vídeo congelado. Se nombran con un `src` propio, que
// pasa por el layout como cualquier otro, y se decodifican cuando se van a pintar.

// En globalThis y no en el módulo: quien las nombra puede ser un paquete y quien las pinta, el reproductor de otro.
const pictures = (globalThis[Symbol.for("fullgpu.pictures")] ??= new Map());

/** `src` de una imagen; `load()` da (una promesa de) un VideoFrame o un ImageBitmap, que cierra quien lo pide. */
export function addPicture(name, load) {
  const src = `fullgpu-picture:${name}`;
  if (!pictures.has(src)) pictures.set(src, load);
  return src;
}

/** Cómo se consigue la imagen de un `src`, si es una de estas. */
export const findPicture = (src) => pictures.get(src);
