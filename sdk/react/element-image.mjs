// La API con la que un <canvas> pinta HTML (https://github.com/WICG/html-in-canvas), sobre la imagen que aquí ya está hecha: la que da
// `elementImage()` de canvas.mjs. No usa nada de Node: también la llevan los lienzos de una página.

/** El `elementImage` de un elemento, o lo que venga. */
const imageOf = (el) => el?.elementImage ?? el;

/** drawElementImage() de un contexto 2D. Sin tamaño, a uno por uno. */
export function drawElement(ctx, el, args) {
  const image = imageOf(el);
  const n = args.filter((v) => typeof v === "number"); // al final puede llevar opciones
  if (![2, 4, 6, 8].includes(n.length)) throw new TypeError(`drawElementImage() needs the image and 2, 4, 6 or 8 numbers (got ${n.length})`);
  if (n.length === 6) n.push(n[2], n[3]);
  ctx.drawImage(image, ...n);
}

/** Lo mismo para una textura de WebGL. `scaled(imagen, recorte, ancho, alto)` da el trozo a otro tamaño. */
export function elementTextures(gl, scaled) {
  gl.texElementSubImage2D = (target, level, x, y, el, { sx = 0, sy = 0, swidth, sheight, width, height } = {}) => {
    let image = imageOf(el);
    [swidth, sheight] = [swidth ?? image.width - sx, sheight ?? image.height - sy];
    [width, height] = [width ?? swidth, height ?? sheight];
    if (sx || sy || width !== image.width || height !== image.height) image = scaled(image, [sx, sy, swidth, sheight], width, height);
    gl.texSubImage2D(target, level, x, y, gl.RGBA, gl.UNSIGNED_BYTE, image);
  };
  // El nombre que ha tenido antes.
  gl.texElementImage2D = (target, level, internal, format, type, el) => gl.texImage2D(target, level, internal, format, type, imageOf(el));
  return gl;
}

/** Lo que tiene el <canvas> al que se le da un HTML, además de lo de todos. */
export const HOST = {
  getElementImageDefaultSize: (el) => ({ width: imageOf(el).width, height: imageOf(el).height }),
  updateElementGeometry() {},
  clearElementGeometry() {},
};
