// Reproductor web: el VideoFrame decodificado entra como texture_external (sin copia; el navegador convierte YUV->RGB).
// Va detrás de compose.wgsl y de video_frame.wgsl. Un navegador que no tiene texture_external no lo lleva: copia cada fotograma.
@group(0) @binding(3) var vid: texture_external;

// d.extra.zw: lo que hay que apartarse del borde derecho y del de abajo cuando detrás hay relleno (paddingOf en gpu.mjs).
@fragment
fn fs_video(v: VOut) -> @location(0) vec4f {
  let uv = min(stored(video_uv(v.uv)), vec2f(1.0) - d.extra.zw);
  return screen_out(textureSampleBaseClampToEdge(vid, samp, uv).rgb, v);
}
