// Formatos del cuadro de renderizar y las opciones de `fullgpu render` o `fullgpu still` de cada uno. Lo usan la página y el
// servidor, que solo pasa a la CLI lo que sale de aquí.

/**
 * `crf` y `jpeg`: el número de cada calidad (QUALITIES), con --crf o --jpeg-quality. `alpha`: la opción que decide si se conserva la
 * transparencia, con su valor cuando sí y cuando no. `still`: una imagen del fotograma actual. `sound`: sin imagen. `codec` y `more`: el
 * códec, si no se llama como el formato, y las opciones que lo distinguen.
 */
export const FORMATS = {
  h264: { label: "MP4 (H.264)", ext: "mp4", crf: [18, 23, 28] },
  h265: { label: "MP4 (H.265)", ext: "mp4", crf: [20, 25, 30] },
  av1: { label: "MP4 (AV1)", ext: "mp4", crf: [23, 30, 40] },
  hdr10: { label: "MP4 (H.265, HDR10)", ext: "mp4", crf: [20, 25, 30], codec: "h265", more: ["--hdr", "pq"] },
  hlg: { label: "MP4 (H.265, HDR HLG)", ext: "mp4", crf: [20, 25, 30], codec: "h265", more: ["--hdr", "hlg"] },
  vp9: { label: "WebM (VP9)", ext: "webm", crf: [20, 28, 36], alpha: ["--pixel-format", "yuva420p", "yuv420p"] },
  prores: { label: "MOV (ProRes)", ext: "mov", alpha: ["--prores-profile", "4444", "hq"] },
  dnxhr: { label: "MXF (DNxHR)", ext: "mxf" },
  gif: { label: "GIF", ext: "gif", alpha: ["--image-format", "png", "jpeg"] },
  mp3: { label: "Sound only (MP3)", ext: "mp3", sound: true },
  wav: { label: "Sound only (WAV)", ext: "wav", sound: true },
  png: { label: "Image of this frame (PNG)", ext: "png", still: true },
  jpeg: { label: "Image of this frame (JPEG)", ext: "jpg", still: true, jpeg: [95, 80, 60] },
  webp: { label: "Image of this frame (WebP)", ext: "webp", still: true, jpeg: [95, 80, 60] },
};
export const QUALITIES = ["high", "medium", "small"];

/** Formato que corresponde a la extensión de un archivo; null si no es de ninguno. */
export function formatOf(out) {
  const ext = /\.([^./\\]+)$/.exec(out)?.[1].toLowerCase();
  return Object.keys(FORMATS).find((k) => FORMATS[k].ext === ext || k === ext) ?? null;
}

/** El mismo archivo con la extensión de `format`, que se añade si no tenía una conocida. */
export const withFormat = (out, format) => `${formatOf(out) ? out.replace(/\.[^.]+$/, "") : out}.${FORMATS[format].ext}`;

/** Opciones de la CLI de lo elegido: { still, options }. Sin `format`, el de la extensión, y si no es de ninguno, lo que diga la CLI. */
export function renderOptions({ format = null, quality = "", scale = 1, alpha = false }, out) {
  const name = format ?? formatOf(out);
  if (name == null) return { still: false, options: [] };
  if (!Object.hasOwn(FORMATS, name)) throw new Error(`unknown format: ${name}`);
  if (typeof scale !== "number" || !(scale > 0)) throw new Error(`the scale must be a number greater than 0 (got ${scale})`);
  const f = FORMATS[name];
  const level = QUALITIES.indexOf(quality);
  const options = [f.still ? "--image-format" : "--codec", f.codec ?? name, ...(f.more ?? [])];
  if (level >= 0 && f.crf) options.push("--crf", String(f.crf[level]));
  if (level >= 0 && f.jpeg) options.push("--jpeg-quality", String(f.jpeg[level]));
  if (f.alpha) options.push(f.alpha[0], f.alpha[alpha ? 1 : 2]);
  if (scale !== 1 && !f.sound) options.push("--scale", String(scale));
  return { still: !!f.still, options };
}
