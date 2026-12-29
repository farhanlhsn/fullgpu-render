// Rust/wgpu: el vídeo llega en NV12 (plano Y R8 + plano UV RG8) y se convierte a RGB aquí (BT.709).
// d.params.w = 1 si la fuente es de rango completo (yuvj420p), 0 si es de rango limitado.
@group(0) @binding(4) var tex_y: texture_2d<f32>;
@group(0) @binding(5) var tex_uv: texture_2d<f32>;

fn planes(uv: vec2f) -> vec3f {
  return vec3f(textureSampleLevel(tex_y, samp, uv, 0.0).r, textureSampleLevel(tex_uv, samp, uv, 0.0).rg);
}

// Y, U y V como si el fotograma tuviera mipmaps y se leyera el nivel `lod`, igual que una imagen (ver level): los cuatro texels de
// ese nivel que rodean el punto, cada uno la media de los que resume. Cada lectura ya junta 2 x 2, así que son 4^lod.
fn shrunk(uv: vec2f, lod: f32) -> vec3f {
  if (lod < 1.0) {
    return planes(uv);
  }
  let size = floor(vec2f(textureDimensions(tex_y)) / exp2(lod));
  let p = uv * size - 0.5;
  let first = floor(p);
  let n = i32(exp2(lod - 1.0));
  var sum = vec3f(0.0);
  for (var i = 0; i < 4; i++) {
    let corner = vec2f(f32(i % 2), f32(i / 2));
    let texel = clamp(first + corner, vec2f(0.0), size - 1.0);
    let share = mix(1.0 - fract(p), fract(p), corner);
    var mean = vec3f(0.0);
    for (var j = 0; j < n * n; j++) {
      mean += planes((texel + (vec2f(f32(j % n), f32(j / n)) + 0.5) / f32(n)) / size);
    }
    sum += mean * share.x * share.y;
  }
  return sum / f32(n * n);
}

@fragment
fn fs_video(v: VOut) -> @location(0) vec4f {
  let uv = video_uv(v.uv);
  let full = vec2f(textureDimensions(tex_y));
  var lod = min(level_at(uv * full), 4.0);
  var yuv: vec3f;
  if (d.mat[0].w == 1.0) {
    let part = d.color2.zw - d.color2.xy;
    let size = full * abs(part);
    let step = texels(v.px, size);
    lod = min(level(min(step.x, step.y)), 4.0);
    // Aquí las lecturas de más cubren lo que en la otra dirección encoge de más.
    let n = min(taps(v.px, size / exp2(lod)), vec2i(i32(16.0 / exp2(lod))));
    for (var i = 0; i < n.x * n.y; i++) {
      yuv += shrunk(uv + tap(v.px, n, i) * part, lod);
    }
    yuv /= f32(n.x * n.y);
  } else {
    yuv = shrunk(uv, lod);
  }
  var y = yuv.x;
  var c = yuv.yz - vec2f(0.5);
  if (d.params.w < 0.5) {
    y = (y - 16.0 / 255.0) * (255.0 / 219.0);
    c = c * (255.0 / 224.0);
  }
  let rgb = vec3f(y + 1.5748 * c.y, y - 0.1873 * c.x - 0.4681 * c.y, y + 1.8556 * c.x);
  return screen_out(clamp(rgb, vec3f(0.0), vec3f(1.0)), v);
}
