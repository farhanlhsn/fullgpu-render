// Generado por tools/shaders.mjs (npm run shaders) a partir de shaders/. No editar a mano.
export const compose = "// Compositor compartido por la variante navegador (WebGPU) y la variante Rust (wgpu).\n\
// Cada primitiva de scene.mjs/drawList se dibuja como un quad; el recorte redondeado sale de un SDF y la sombra, de una\n\
// gaussiana.\n\
// Salida en alfa premultiplicado (blend one / one-minus-src-alpha).\n\
// La lectura del vídeo (fs_video) va en otro archivo: video_external.wgsl (navegador) o video_nv12.wgsl (Rust).\n\
\n\
struct Draw {\n\
  quad: vec4f,   // área dibujada en px: x, y, w, h\n\
  rect: vec4f,   // rectángulo redondeado en px: x, y, w, h\n\
  color: vec4f,  // rgba sin premultiplicar\n\
  color2: vec4f, // forma: color final del degradado o rectángulo recortado; vídeo: parte de la fuente mostrada (u0, v0, u1, v1)\n\
  params: vec4f, // radio, suavizado en px, opacidad, rango completo (1) o limitado (0) del vídeo\n\
  extra: vec4f,  // forma: dirección del degradado (x, y), 1 si hay degradado o 2 si color2 es un recorte, y ancho del trazo\n\
  canvas: vec4f, // ancho y alto del destino, y punto del lienzo que cae en su esquina\n\
  turn: vec4f,   // giro del grupo (coseno, seno) y desplazamiento: p' = R p + t\n\
  clip: vec4f,      // rectángulo que recorta (x, y, w, h), sin girar\n\
  clip_turn: vec4f, // su giro, como turn\n\
  clip_extra: vec4f, // su radio y 1 si hay recorte (0: no se recorta)\n\
  points: array<vec4f, 16>, // paradas (posición, opacidad) o vértices de la máscara de una capa, de dos en dos\n\
};\n\
\n\
@group(0) @binding(0) var<uniform> d: Draw;\n\
@group(0) @binding(1) var samp: sampler;\n\
\n\
struct VOut {\n\
  @builtin(position) pos: vec4f,\n\
  @location(0) px: vec2f,\n\
  @location(1) uv: vec2f,\n\
};\n\
\n\
@vertex\n\
fn vs(@builtin(vertex_index) i: u32) -> VOut {\n\
  var corners = array<vec2f, 6>(vec2f(0, 0), vec2f(1, 0), vec2f(0, 1), vec2f(0, 1), vec2f(1, 0), vec2f(1, 1));\n\
  // Girado, el borde cruza los píxeles en diagonal: el quad crece 1 px para que quepa el suavizado.\n\
  let grow = select(0.0, 1.0, d.turn.y != 0.0);\n\
  let uv = corners[i] + (corners[i] * 2.0 - 1.0) * grow / max(d.quad.zw, vec2f(1e-3));\n\
  let px = d.quad.xy + uv * d.quad.zw;\n\
  let at = vec2f(d.turn.x * px.x - d.turn.y * px.y, d.turn.y * px.x + d.turn.x * px.y) + d.turn.zw - d.canvas.zw;\n\
  var o: VOut;\n\
  o.pos = vec4f(at.x / d.canvas.x * 2.0 - 1.0, 1.0 - at.y / d.canvas.y * 2.0, 0.0, 1.0);\n\
  o.px = px;\n\
  o.uv = uv;\n\
  return o;\n\
}\n\
\n\
fn sd_round_rect(p: vec2f, r: vec4f, radius: f32) -> f32 {\n\
  let q = abs(p - (r.xy + r.zw * 0.5)) - r.zw * 0.5 + vec2f(radius);\n\
  return length(max(q, vec2f(0.0))) + min(max(q.x, q.y), 0.0) - radius;\n\
}\n\
\n\
// Punto del lienzo en las coordenadas sin girar de un grupo.\n\
fn unturned(p: vec2f, turn: vec4f) -> vec2f {\n\
  let q = p - turn.zw;\n\
  return vec2f(turn.x * q.x + turn.y * q.y, turn.x * q.y - turn.y * q.x);\n\
}\n\
\n\
// Parte del píxel que deja ver el recorte del grupo.\n\
fn clip_coverage(pos: vec4f) -> f32 {\n\
  if (d.clip_extra.y < 0.5) {\n\
    return 1.0;\n\
  }\n\
  let q = unturned(pos.xy + d.canvas.zw, d.clip_turn);\n\
  // Uno más estrecho que un píxel no lo cubre entero.\n\
  return clamp(0.5 - sd_round_rect(q, d.clip, d.clip_extra.x), 0.0, min(1.0, min(d.clip.z, d.clip.w)));\n\
}\n\
\n\
fn coverage(px: vec2f) -> f32 {\n\
  let s = max(d.params.y, 1.0);\n\
  return 1.0 - smoothstep(-s * 0.5, s * 0.5, sd_round_rect(px, d.rect, d.params.x));\n\
}\n\
\n\
// Color de la forma: liso o degradado lineal a lo largo de d.extra.xy (de borde a borde del rectángulo).\n\
fn fill(px: vec2f) -> vec4f {\n\
  if (abs(d.extra.z - 1.0) > 0.5) {\n\
    return d.color;\n\
  }\n\
  let dir = d.extra.xy;\n\
  let half = 0.5 * (abs(dir.x) * d.rect.z + abs(dir.y) * d.rect.w);\n\
  let t = clamp(dot(px - (d.rect.xy + d.rect.zw * 0.5), dir) / max(half, 1e-3) * 0.5 + 0.5, 0.0, 1.0);\n\
  return mix(d.color, d.color2, t);\n\
}\n\
\n\
// Parte de una gaussiana de sigma 1 a la izquierda de x (aproximación de erf con error < 5e-4).\n\
fn gauss_cdf(x: f32) -> f32 {\n\
  let z = abs(x) * 0.70710678;\n\
  let p = 1.0 + z * (0.278393 + z * (0.230389 + z * (0.000972 + z * 0.078108)));\n\
  let tail = 0.5 / (p * p * p * p);\n\
  return select(tail, 1.0 - tail, x >= 0.0);\n\
}\n\
\n\
// Rectángulo redondeado difuminado como box-shadow: convolución con una gaussiana. En x es exacta; en y se suma en 16\n\
// franjas, cada una con el ancho del rectángulo a esa altura (así entran las esquinas).\n\
fn blurred_rect(px: vec2f, r: vec4f, radius: f32, sigma: f32) -> f32 {\n\
  let half = r.zw * 0.5;\n\
  let p = px - (r.xy + half);\n\
  let lo = max(-half.y, p.y - 3.0 * sigma);\n\
  let step = (min(half.y, p.y + 3.0 * sigma) - lo) / 16.0;\n\
  if (step <= 0.0) {\n\
    return 0.0;\n\
  }\n\
  var sum = 0.0;\n\
  for (var i = 0; i < 16; i++) {\n\
    let y = lo + (f32(i) + 0.5) * step;\n\
    let c = max(abs(y) - (half.y - radius), 0.0);\n\
    let w = half.x - radius + sqrt(max(radius * radius - c * c, 0.0));\n\
    let g = (y - p.y) / sigma;\n\
    sum += exp(-0.5 * g * g) * (gauss_cdf((p.x + w) / sigma) - gauss_cdf((p.x - w) / sigma));\n\
  }\n\
  return sum * step / (sigma * 2.50662827);\n\
}\n\
\n\
// Con trazo (d.extra.w > 0) solo cuenta el anillo entre el rectángulo y el interior con el radio menos el trazo (CSS border).\n\
fn shape_coverage(px: vec2f) -> f32 {\n\
  let w = d.extra.w;\n\
  if (w <= 0.0) {\n\
    if (d.params.y > 1.0) {\n\
      return blurred_rect(px, d.rect, d.params.x, d.params.y * 0.5); // CSS: sigma = blur / 2\n\
    }\n\
    return coverage(px);\n\
  }\n\
  let s = max(d.params.y, 1.0);\n\
  let inner = vec4f(d.rect.xy + vec2f(w), max(d.rect.zw - vec2f(2.0 * w), vec2f(0.0)));\n\
  let hole = 1.0 - smoothstep(-s * 0.5, s * 0.5, sd_round_rect(px, inner, max(d.params.x - w, 0.0)));\n\
  return clamp(coverage(px) - hole, 0.0, 1.0);\n\
}\n\
\n\
@fragment\n\
fn fs_shape(v: VOut) -> @location(0) vec4f {\n\
  let c = fill(v.px);\n\
  var a = c.a * d.params.z * shape_coverage(v.px) * clip_coverage(v.pos);\n\
  if (d.extra.z > 1.5) {\n\
    a *= 1.0 - clamp(0.5 - sd_round_rect(v.px, d.color2, d.params.x), 0.0, 1.0);\n\
  }\n\
  return vec4f(c.rgb * a, a);\n\
}\n\
\n\
@group(0) @binding(2) var img: texture_2d<f32>;\n\
\n\
// Texto o imagen ya rasterizados (premultiplicados) en una textura que cubre el quad; d.params.x redondea esquinas.\n\
@fragment\n\
fn fs_image(v: VOut) -> @location(0) vec4f {\n\
  return textureSample(img, samp, v.uv) * d.params.z * coverage(v.px) * clip_coverage(v.pos);\n\
}\n\
\n\
// Coordenada de la fuente de vídeo dentro de la parte mostrada (d.color2), para recortar como object-fit: cover.\n\
fn video_uv(uv: vec2f) -> vec2f {\n\
  return mix(d.color2.xy, d.color2.zw, uv);\n\
}\n\
\n\
// Pantalla: color del vídeo recortado con el rectángulo redondeado.\n\
fn screen_out(rgb: vec3f, v: VOut) -> vec4f {\n\
  let a = d.params.z * coverage(v.px) * clip_coverage(v.pos);\n\
  return vec4f(rgb * a, a);\n\
}\n\
\n\
fn point(i: i32) -> vec2f {\n\
  let two = d.points[i / 2];\n\
  return select(two.zw, two.xy, i % 2 == 0);\n\
}\n\
\n\
// Opacidad de un degradado en t: lineal entre dos paradas, y la de la primera o la última por fuera.\n\
fn stop_opacity(t: f32, n: i32) -> f32 {\n\
  var a = point(0);\n\
  for (var i = 1; i < n; i++) {\n\
    let b = point(i);\n\
    if (t < b.x) {\n\
      return mix(a.y, b.y, clamp((t - a.x) / max(b.x - a.x, 1e-6), 0.0, 1.0));\n\
    }\n\
    a = b;\n\
  }\n\
  return a.y;\n\
}\n\
\n\
fn inside(sd: f32) -> f32 {\n\
  return clamp(0.5 - sd, 0.0, 1.0);\n\
}\n\
\n\
// Distancia a un polígono, negativa dentro (con la regla nonzero de CSS).\n\
fn sd_polygon(p: vec2f, n: i32) -> f32 {\n\
  var dist = 1e9;\n\
  var winding = 0;\n\
  for (var i = 0; i < n; i++) {\n\
    let a = point(i);\n\
    let b = point((i + 1) % n);\n\
    let e = b - a;\n\
    let w = p - a;\n\
    dist = min(dist, length(w - e * clamp(dot(w, e) / max(dot(e, e), 1e-9), 0.0, 1.0)));\n\
    let side = e.x * w.y - e.y * w.x;\n\
    if (a.y <= p.y && b.y > p.y && side > 0.0) {\n\
      winding++;\n\
    } else if (a.y > p.y && b.y <= p.y && side < 0.0) {\n\
      winding--;\n\
    }\n\
  }\n\
  return select(dist, -dist, winding != 0);\n\
}\n\
\n\
// Máscara de una capa: d.extra.x es la clase (0, ninguna) y d.extra.y, cuántos puntos lleva; d.color es el giro del grupo y\n\
// d.rect, los dos extremos del degradado lineal o el centro y los radios.\n\
fn mask_opacity(pos: vec4f) -> f32 {\n\
  let kind = i32(d.extra.x);\n\
  if (kind == 0) {\n\
    return 1.0;\n\
  }\n\
  let n = i32(d.extra.y);\n\
  let p = unturned(pos.xy + d.canvas.zw, d.color);\n\
  let axis = d.rect.zw - d.rect.xy;\n\
  let q = p - d.rect.xy;\n\
  switch (kind) {\n\
    case 1: { return stop_opacity(dot(q, axis) / max(dot(axis, axis), 1e-6), n); }\n\
    case 2: { return stop_opacity(length(q / max(d.rect.zw, vec2f(1e-3))), n); }\n\
    case 3: {\n\
      // Distancia aproximada a la elipse: la función partida por lo que crece por píxel.\n\
      let r = max(d.rect.zw, vec2f(1e-3));\n\
      let f = length(q / r);\n\
      return inside((f - 1.0) * f / max(length(q / (r * r)), 1e-6));\n\
    }\n\
    default: { return inside(sd_polygon(p, n)); }\n\
  }\n\
}\n\
\n\
// Capa ya compuesta (premultiplicada); d.color2 es la parte de la textura que cubre el quad. También reduce a la mitad:\n\
// el muestreo lineal en la esquina de cuatro texels es su media.\n\
@fragment\n\
fn fs_layer(v: VOut) -> @location(0) vec4f {\n\
  return textureSampleLevel(img, samp, video_uv(v.uv), 0.0) * d.params.z * mask_opacity(v.pos) * clip_coverage(v.pos);\n\
}\n\
\n\
// Una pasada de gaussiana separable: d.params.xy es el paso de un texel y d.params.w, sigma en texels. Cada muestra\n\
// lineal lee dos texels con su peso.\n\
@fragment\n\
fn fs_blur(v: VOut) -> @location(0) vec4f {\n\
  let uv = video_uv(v.uv);\n\
  let k = -0.5 / (d.params.w * d.params.w);\n\
  var sum = textureSampleLevel(img, samp, uv, 0.0);\n\
  var total = 1.0;\n\
  for (var i = 1.0; i <= ceil(3.0 * d.params.w); i += 2.0) {\n\
    let a = exp(k * i * i);\n\
    let b = exp(k * (i + 1.0) * (i + 1.0));\n\
    let off = d.params.xy * (i + b / max(a + b, 1e-30));\n\
    sum += (textureSampleLevel(img, samp, uv + off, 0.0) + textureSampleLevel(img, samp, uv - off, 0.0)) * (a + b);\n\
    total += 2.0 * (a + b);\n\
  }\n\
  return sum / total;\n\
}\n\
";

export const video_external = "// Navegador: el VideoFrame decodificado entra como texture_external (sin copia; el navegador convierte YUV->RGB).\n\
@group(0) @binding(3) var vid: texture_external;\n\
\n\
@fragment\n\
fn fs_video(v: VOut) -> @location(0) vec4f {\n\
  return screen_out(textureSampleBaseClampToEdge(vid, samp, video_uv(v.uv)).rgb, v);\n\
}\n\
";

export const video_frame = "// Reproductor web: un fotograma de vídeo que ya está en una textura RGB normal, porque se ha reducido antes (ver Reducer en\n\
// browser/player/gpu.mjs) o porque no venía de un VideoFrame. Usa la textura `img` de compose.wgsl.\n\
@fragment\n\
fn fs_frame(v: VOut) -> @location(0) vec4f {\n\
  return screen_out(textureSampleLevel(img, samp, video_uv(v.uv), 0.0).rgb, v);\n\
}\n\
";
