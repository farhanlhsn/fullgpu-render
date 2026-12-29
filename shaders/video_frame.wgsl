// Reproductor web: un fotograma de vídeo que ya está en una textura RGB normal, porque se ha reducido antes (ver Reducer en
// browser/player/gpu.mjs) o porque no venía de un VideoFrame. Usa la textura `img` de compose.wgsl.
@fragment
fn fs_frame(v: VOut) -> @location(0) vec4f {
  return screen_out(textureSampleLevel(img, samp, video_uv(v.uv), 0.0).rgb, v);
}
