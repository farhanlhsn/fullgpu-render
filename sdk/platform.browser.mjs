// platform.mjs para un navegador: no hay ffprobe (el reproductor da los tamaños y las duraciones con `probe` y
// `sourceDuration`, ver browser/player/media.mjs) y base64 se lee con atob.
export const ffprobe = () => {
  throw new Error("ffprobe is not available in a browser: pass `probe` to compile()");
};

export const decodeBase64 = (data) => new TextDecoder().decode(Uint8Array.from(atob(data), (c) => c.charCodeAt(0)));
