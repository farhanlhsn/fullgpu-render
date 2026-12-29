// Reproductor web: lo que el motor hace con los planos de un fotograma (video_nv12.wgsl) o al cargar una imagen (picture.rs), con
// una textura RGB normal, `img`. Va detrás de compose.wgsl.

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

// Un fotograma de vídeo que se ve a menos de la mitad de su tamaño, deformado o con transparencia (d.params.w = 2: premultiplicado).
@fragment
fn fs_frame(v: VOut) -> @location(0) vec4f {
  let size = vec2f(textureDimensions(img));
  let last = f32(textureNumLevels(img) - 1u);
  let uv = stored(video_uv(v.uv));
  var lod = min(level_at(uv * size), last);
  var c = vec4f(0.0);
  if (d.mat[0].w == 1.0) {
    let part = d.color2.zw - d.color2.xy;
    let shown = select(size, size.yx, i32(d.extra.x) % 2 == 1) * abs(part);
    let step = texels(v.px, shown);
    lod = min(level(min(step.x, step.y)), last);
    let n = taps(v.px, shown / exp2(lod));
    for (var i = 0; i < n.x * n.y; i++) {
      c += textureSampleLevel(img, samp, stored(video_uv(v.uv + tap(v.px, n, i))), lod);
    }
    c /= f32(n.x * n.y);
  } else {
    c = textureSampleLevel(img, samp, uv, lod);
  }
  if (d.params.w > 1.5) {
    return c * d.params.z * coverage(v.px) * clip_coverage(v.pos);
  }
  return screen_out(c.rgb, v);
}

// ---------- De una textura a otra, píxel a píxel ----------

@vertex
fn vs_copy(@builtin(vertex_index) i: u32) -> @builtin(position) vec4f {
  return vec4f(f32(i & 1u) * 4.0 - 1.0, f32(i >> 1u) * 4.0 - 1.0, 0.0, 1.0);
}

// El nivel siguiente de una textura: la media de cada bloque de 2 x 2; por el lado impar, de tres con el del medio contado dos veces.
@fragment
fn fs_mip(@builtin(position) pos: vec4f) -> @location(0) vec4f {
  let odd = vec2i(textureDimensions(img)) % 2;
  let at = vec2i(pos.xy) * 2;
  var sum = vec4f(0.0);
  var total = 0.0;
  for (var y = 0; y < 2 + odd.y; y++) {
    for (var x = 0; x < 2 + odd.x; x++) {
      let w = f32((1 + select(0, 1, x == 1 && odd.x == 1)) * (1 + select(0, 1, y == 1 && odd.y == 1)));
      sum += textureLoad(img, at + vec2i(x, y), 0) * w;
      total += w;
    }
  }
  return sum / total;
}

// Los píxeles que da un proyecto (bitmap(), Skia) a sRGB premultiplicado, uno a uno: en el motor, read_raw y p3.rs.
@fragment
fn fs_premultiply(@builtin(position) pos: vec4f) -> @location(0) vec4f {
  let c = textureLoad(img, vec2i(pos.xy), 0);
  return vec4f(c.rgb * c.a, c.a);
}

// De Display P3 premultiplicado; lo que no cabe en sRGB se recorta.
@fragment
fn fs_p3(@builtin(position) pos: vec4f) -> @location(0) vec4f {
  let c = textureLoad(img, vec2i(pos.xy), 0);
  if (c.a <= 0.0 || (c.r == c.g && c.g == c.b)) {
    return c; // los grises son los mismos
  }
  let e = min(c.rgb / c.a, vec3f(1.0));
  let l = select(pow((e + 0.055) / 1.055, vec3f(2.4)), e / 12.92, e <= vec3f(0.04045));
  let s = clamp(vec3f(
    dot(l, vec3f(1.2249402, -0.22494018, 0.0)),
    dot(l, vec3f(-0.042056955, 1.042057, 0.0)),
    dot(l, vec3f(-0.019637555, -0.07863605, 1.0982736)),
  ), vec3f(0.0), vec3f(1.0));
  let rgb = select(1.055 * pow(max(s, vec3f(0.0031308)), vec3f(1.0 / 2.4)) - 0.055, s * 12.92, s <= vec3f(0.0031308));
  return vec4f(rgb * c.a, c.a);
}
