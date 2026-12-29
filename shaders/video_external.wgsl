// Reproductor web: el VideoFrame decodificado entra como texture_external (sin copia; el navegador convierte YUV->RGB).
// Va detrás de compose.wgsl.
@group(0) @binding(3) var vid: texture_external;

// De un punto de lo que se ve a uno de lo guardado: d.extra.x son los cuartos de vuelta en sentido horario con que se enseña y
// d.extra.y, 1 si después se refleja a lo ancho.
fn stored(uv: vec2f) -> vec2f {
  let p = select(uv, vec2f(1.0 - uv.x, uv.y), d.extra.y > 0.5);
  switch (i32(d.extra.x)) {
    case 1: { return vec2f(p.y, 1.0 - p.x); }
    case 2: { return vec2f(1.0) - p; }
    case 3: { return vec2f(1.0 - p.y, p.x); }
    default: { return p; }
  }
}

// d.extra.zw: lo que hay que apartarse del borde derecho y del de abajo cuando detrás hay relleno (paddingOf en gpu.mjs).
@fragment
fn fs_video(v: VOut) -> @location(0) vec4f {
  let uv = min(stored(video_uv(v.uv)), vec2f(1.0) - d.extra.zw);
  return screen_out(textureSampleBaseClampToEdge(vid, samp, uv).rgb, v);
}
