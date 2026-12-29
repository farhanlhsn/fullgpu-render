// Con preserveDrawingBuffer: false, un navegador da el lienzo vacío después de enseñarlo. Aquí se vacía al ir a pintar en él otra vez: si nadie
// pinta, se sigue viendo lo de antes. Vale para WebGL en Node (gl.mjs) y en una página (web-canvas.mjs).

const DRAWS = ["clear", "drawArrays", "drawElements", "drawArraysInstanced", "drawElementsInstanced", "drawRangeElements", "clearBufferfv", "clearBufferiv", "clearBufferuiv", "clearBufferfi", "blitFramebuffer"];
const DRAWING_EXTENSIONS = /^(ANGLE_instanced_arrays|WEBGL_multi_draw)$/i;

/** Cambia la función `name` de `on` por `call(la de antes, argumentos)`. */
export function wrap(on, name, call) {
  const native = on[name].bind(on);
  on[name] = (...args) => call(native, args);
}

/** Llama a `before()` antes de cada cosa que pinta, salvo de lo que pinte ella. */
export function onDraw(gl, before) {
  let within = false;
  const draw = (native, args) => {
    if (!within) {
      within = true;
      try {
        before();
      } finally {
        within = false;
      }
    }
    return native(...args);
  };
  for (const name of DRAWS) if (gl[name]) wrap(gl, name, draw);
  const seen = new Set();
  wrap(gl, "getExtension", (native, [name]) => {
    const ext = native(name);
    if (ext && DRAWING_EXTENSIONS.test(name) && !seen.has(ext)) for (const k in seen.add(ext) && ext) if (typeof ext[k] === "function" && /draw/i.test(k)) wrap(ext, k, draw);
    return ext;
  });
}

/** Deja el lienzo sin nada pintado y el estado como estaba. Si se está pintando en una textura no hace nada, salvo con `now`, y da false. */
export function wipe(gl, now = false) {
  const bound = gl.getParameter(gl.FRAMEBUFFER_BINDING);
  if (bound && !now) return false; // pinta en una textura
  if (bound) gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER ?? gl.FRAMEBUFFER, null);
  const scissor = gl.isEnabled(gl.SCISSOR_TEST);
  const [color, mask, depth, depthMask, stencil, front, back] = ["COLOR_CLEAR_VALUE", "COLOR_WRITEMASK", "DEPTH_CLEAR_VALUE", "DEPTH_WRITEMASK", "STENCIL_CLEAR_VALUE", "STENCIL_WRITEMASK", "STENCIL_BACK_WRITEMASK"].map((k) => gl.getParameter(gl[k]));
  const discard = gl.RASTERIZER_DISCARD && gl.isEnabled(gl.RASTERIZER_DISCARD);
  if (scissor) gl.disable(gl.SCISSOR_TEST);
  if (discard) gl.disable(gl.RASTERIZER_DISCARD);
  gl.clearColor(0, 0, 0, 0);
  gl.colorMask(true, true, true, true);
  gl.clearDepth(1);
  gl.depthMask(true);
  gl.clearStencil(0);
  gl.stencilMask(0xffffffff);
  gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT | gl.STENCIL_BUFFER_BIT);
  gl.clearColor(...color);
  gl.colorMask(...mask);
  gl.clearDepth(depth);
  gl.depthMask(depthMask);
  gl.clearStencil(stencil);
  gl.stencilMaskSeparate(gl.FRONT, front);
  gl.stencilMaskSeparate(gl.BACK, back);
  if (scissor) gl.enable(gl.SCISSOR_TEST);
  if (discard) gl.enable(gl.RASTERIZER_DISCARD);
  if (bound) gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER ?? gl.FRAMEBUFFER, bound);
  return true;
}
