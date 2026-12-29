// Sustituto de `@remotion/preload`: aquí no hay nada que adelantar, cada archivo se descarga cuando hace falta y se guarda.
const nothing = () => () => {};
export const [preloadVideo, preloadAudio, preloadImage, preloadFont] = [nothing, nothing, nothing, nothing];
/** Las descargas ya siguen las redirecciones. */
export const resolveRedirect = async (src) => src;
