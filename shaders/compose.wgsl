// Compositor compartido por la variante navegador (WebGPU) y la variante Rust (wgpu).
// Cada primitiva de scene.mjs/drawList se dibuja como un quad; el recorte redondeado sale de un SDF y la sombra, de una
// gaussiana.
// Salida en alfa premultiplicado (blend one / one-minus-src-alpha).
// La lectura del vídeo (fs_video) va en otro archivo: video_external.wgsl (navegador) o video_nv12.wgsl (Rust).

struct Draw {
  quad: vec4f,   // área dibujada en px: x, y, w, h
  rect: vec4f,   // rectángulo redondeado en px: x, y, w, h
  color: vec4f,  // rgba sin premultiplicar
  color2: vec4f, // forma: color final del degradado o rectángulo recortado; vídeo: parte de la fuente mostrada (u0, v0, u1, v1)
  params: vec4f, // radio, suavizado en px, opacidad, rango completo (1) o limitado (0) del vídeo
  extra: vec4f,  // forma: dirección del degradado (x, y), 1 si hay degradado o 2 si color2 es un recorte, y ancho del trazo
  canvas: vec4f, // ancho y alto del destino, y punto del lienzo que cae en su esquina
  turn: vec4f,   // giro del grupo (coseno, seno) y desplazamiento: p' = R p + t
};

@group(0) @binding(0) var<uniform> d: Draw;
@group(0) @binding(1) var samp: sampler;

struct VOut {
  @builtin(position) pos: vec4f,
  @location(0) px: vec2f,
  @location(1) uv: vec2f,
};

@vertex
fn vs(@builtin(vertex_index) i: u32) -> VOut {
  var corners = array<vec2f, 6>(vec2f(0, 0), vec2f(1, 0), vec2f(0, 1), vec2f(0, 1), vec2f(1, 0), vec2f(1, 1));
  // Girado, el borde cruza los píxeles en diagonal: el quad crece 1 px para que quepa el suavizado.
  let grow = select(0.0, 1.0, d.turn.y != 0.0);
  let uv = corners[i] + (corners[i] * 2.0 - 1.0) * grow / max(d.quad.zw, vec2f(1e-3));
  let px = d.quad.xy + uv * d.quad.zw;
  let at = vec2f(d.turn.x * px.x - d.turn.y * px.y, d.turn.y * px.x + d.turn.x * px.y) + d.turn.zw - d.canvas.zw;
  var o: VOut;
  o.pos = vec4f(at.x / d.canvas.x * 2.0 - 1.0, 1.0 - at.y / d.canvas.y * 2.0, 0.0, 1.0);
  o.px = px;
  o.uv = uv;
  return o;
}

fn sd_round_rect(p: vec2f, r: vec4f, radius: f32) -> f32 {
  let q = abs(p - (r.xy + r.zw * 0.5)) - r.zw * 0.5 + vec2f(radius);
  return length(max(q, vec2f(0.0))) + min(max(q.x, q.y), 0.0) - radius;
}

fn coverage(px: vec2f) -> f32 {
  let s = max(d.params.y, 1.0);
  return 1.0 - smoothstep(-s * 0.5, s * 0.5, sd_round_rect(px, d.rect, d.params.x));
}

// Color de la forma: liso o degradado lineal a lo largo de d.extra.xy (de borde a borde del rectángulo).
fn fill(px: vec2f) -> vec4f {
  if (abs(d.extra.z - 1.0) > 0.5) {
    return d.color;
  }
  let dir = d.extra.xy;
  let half = 0.5 * (abs(dir.x) * d.rect.z + abs(dir.y) * d.rect.w);
  let t = clamp(dot(px - (d.rect.xy + d.rect.zw * 0.5), dir) / max(half, 1e-3) * 0.5 + 0.5, 0.0, 1.0);
  return mix(d.color, d.color2, t);
}

// Parte de una gaussiana de sigma 1 a la izquierda de x (aproximación de erf con error < 5e-4).
fn gauss_cdf(x: f32) -> f32 {
  let z = abs(x) * 0.70710678;
  let p = 1.0 + z * (0.278393 + z * (0.230389 + z * (0.000972 + z * 0.078108)));
  let tail = 0.5 / (p * p * p * p);
  return select(tail, 1.0 - tail, x >= 0.0);
}

// Rectángulo redondeado difuminado como box-shadow: convolución con una gaussiana. En x es exacta; en y se suma en 16
// franjas, cada una con el ancho del rectángulo a esa altura (así entran las esquinas).
fn blurred_rect(px: vec2f, r: vec4f, radius: f32, sigma: f32) -> f32 {
  let half = r.zw * 0.5;
  let p = px - (r.xy + half);
  let lo = max(-half.y, p.y - 3.0 * sigma);
  let step = (min(half.y, p.y + 3.0 * sigma) - lo) / 16.0;
  if (step <= 0.0) {
    return 0.0;
  }
  var sum = 0.0;
  for (var i = 0; i < 16; i++) {
    let y = lo + (f32(i) + 0.5) * step;
    let c = max(abs(y) - (half.y - radius), 0.0);
    let w = half.x - radius + sqrt(max(radius * radius - c * c, 0.0));
    let g = (y - p.y) / sigma;
    sum += exp(-0.5 * g * g) * (gauss_cdf((p.x + w) / sigma) - gauss_cdf((p.x - w) / sigma));
  }
  return sum * step / (sigma * 2.50662827);
}

// Con trazo (d.extra.w > 0) solo cuenta el anillo entre el rectángulo y el interior con el radio menos el trazo (CSS border).
fn shape_coverage(px: vec2f) -> f32 {
  let w = d.extra.w;
  if (w <= 0.0) {
    if (d.params.y > 1.0) {
      return blurred_rect(px, d.rect, d.params.x, d.params.y * 0.5); // CSS: sigma = blur / 2
    }
    return coverage(px);
  }
  let s = max(d.params.y, 1.0);
  let inner = vec4f(d.rect.xy + vec2f(w), max(d.rect.zw - vec2f(2.0 * w), vec2f(0.0)));
  let hole = 1.0 - smoothstep(-s * 0.5, s * 0.5, sd_round_rect(px, inner, max(d.params.x - w, 0.0)));
  return clamp(coverage(px) - hole, 0.0, 1.0);
}

@fragment
fn fs_shape(v: VOut) -> @location(0) vec4f {
  let c = fill(v.px);
  var a = c.a * d.params.z * shape_coverage(v.px);
  if (d.extra.z > 1.5) {
    a *= 1.0 - clamp(0.5 - sd_round_rect(v.px, d.color2, d.params.x), 0.0, 1.0);
  }
  return vec4f(c.rgb * a, a);
}

@group(0) @binding(2) var img: texture_2d<f32>;

// Texto o imagen ya rasterizados (premultiplicados) en una textura que cubre el quad; d.params.x redondea esquinas.
@fragment
fn fs_image(v: VOut) -> @location(0) vec4f {
  return textureSample(img, samp, v.uv) * d.params.z * coverage(v.px);
}

// Coordenada de la fuente de vídeo dentro de la parte mostrada (d.color2), para recortar como object-fit: cover.
fn video_uv(uv: vec2f) -> vec2f {
  return mix(d.color2.xy, d.color2.zw, uv);
}

// Pantalla: color del vídeo recortado con el rectángulo redondeado.
fn screen_out(rgb: vec3f, px: vec2f) -> vec4f {
  let a = d.params.z * coverage(px);
  return vec4f(rgb * a, a);
}

// Capa ya compuesta (premultiplicada); d.color2 es la parte de la textura que cubre el quad. También reduce a la mitad:
// el muestreo lineal en la esquina de cuatro texels es su media.
@fragment
fn fs_layer(v: VOut) -> @location(0) vec4f {
  return textureSampleLevel(img, samp, video_uv(v.uv), 0.0) * d.params.z;
}

// Una pasada de gaussiana separable: d.params.xy es el paso de un texel y d.params.w, sigma en texels. Cada muestra
// lineal lee dos texels con su peso.
@fragment
fn fs_blur(v: VOut) -> @location(0) vec4f {
  let uv = video_uv(v.uv);
  let k = -0.5 / (d.params.w * d.params.w);
  var sum = textureSampleLevel(img, samp, uv, 0.0);
  var total = 1.0;
  for (var i = 1.0; i <= ceil(3.0 * d.params.w); i += 2.0) {
    let a = exp(k * i * i);
    let b = exp(k * (i + 1.0) * (i + 1.0));
    let off = d.params.xy * (i + b / max(a + b, 1e-30));
    sum += (textureSampleLevel(img, samp, uv + off, 0.0) + textureSampleLevel(img, samp, uv - off, 0.0)) * (a + b);
    total += 2.0 * (a + b);
  }
  return sum / total;
}
