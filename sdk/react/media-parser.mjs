// @remotion/media-parser es el del proyecto; aquí solo se le dice de dónde leer.
import { toFile, track } from "./env.mjs";

/** Una función suya que lee un archivo (`src`): el de una ruta, del disco con `reader`. El fotograma espera a que acabe. En una página no hay `reader`. */
export const fromDisk = (parse, reader) => (options) => {
  const { src } = options;
  const local = typeof src === "string" && !/^(https?|blob|data):/i.test(src);
  return track(parse(local ? { ...(reader && { reader }), ...options, src: toFile(src) } : options));
};
