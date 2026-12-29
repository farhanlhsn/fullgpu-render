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
  params: vec4f, // radio, suavizado en px, opacidad, rango completo (1) o limitado (0) del vídeo, o ya en RGB (2)\n\
  extra: vec4f,  // forma: dirección del degradado (x, y), 1 si hay degradado o 2 si color2 es un recorte, y ancho del trazo\n\
  canvas: vec4f, // ancho y alto del destino, y punto del lienzo que cae en su esquina\n\
  turn: vec4f,   // giro del grupo (coseno, seno) y desplazamiento: p' = R p + t\n\
  clip: vec4f,      // rectángulo que recorta (x, y, w, h), sin girar\n\
  clip_turn: vec4f, // su giro, como turn\n\
  clip_extra: vec4f, // su radio y 1 si hay recorte (0: no se recorta)\n\
  points: array<vec4f, 16>, // capa: paradas (posición, opacidad) o vértices de su máscara, de dos en dos; forma: ancho y opacidad del borde que irá encima\n\
  // Homografías por filas (en xyz) de los grupos que hacen algo más que girar; en w de la primera fila, si la hay.\n\
  mat: array<vec4f, 3>,      // 1: la de lo dibujado, en vez de turn, y en las otras w lo que crece el quad; 2: la inversa de la máscara\n\
  clip_mat: array<vec4f, 3>, // 1: la inversa del recorte, en vez de clip_turn\n\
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
fn by_rows(m: array<vec4f, 3>, p: vec2f) -> vec3f {\n\
  let q = vec3f(p, 1.0);\n\
  return vec3f(dot(m[0].xyz, q), dot(m[1].xyz, q), dot(m[2].xyz, q));\n\
}\n\
\n\
@vertex\n\
fn vs(@builtin(vertex_index) i: u32) -> VOut {\n\
  var corners = array<vec2f, 6>(vec2f(0, 0), vec2f(1, 0), vec2f(0, 1), vec2f(0, 1), vec2f(1, 0), vec2f(1, 1));\n\
  if (d.mat[0].w == 1.0) {\n\
    var m: VOut;\n\
    m.uv = corners[i] + (corners[i] * 2.0 - 1.0) * vec2f(d.mat[1].w, d.mat[2].w) / max(d.quad.zw, vec2f(1e-3));\n\
    m.px = d.quad.xy + m.uv * d.quad.zw;\n\
    let h = by_rows(d.mat, m.px);\n\
    let at = (h.xy - d.canvas.zw * h.z) / d.canvas.xy * 2.0;\n\
    m.pos = vec4f(at.x - h.z, h.z - at.y, 0.0, h.z);\n\
    return m;\n\
  }\n\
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
// Hacia dónde se sale antes del rectángulo redondeado desde `p`.\n\
fn round_rect_normal(p: vec2f, r: vec4f, radius: f32) -> vec2f {\n\
  let c = p - (r.xy + r.zw * 0.5);\n\
  let q = abs(c) - r.zw * 0.5 + vec2f(radius);\n\
  let side = select(vec2f(0.0, 1.0), vec2f(1.0, 0.0), q.x > q.y);\n\
  return select(side, normalize(max(q, vec2f(1e-6))), min(q.x, q.y) > 0.0) * select(vec2f(-1.0), vec2f(1.0), c >= vec2f(0.0));\n\
}\n\
\n\
// Lo que avanza un píxel de pantalla en la dirección `n`, en las coordenadas de lo dibujado (1 si solo gira).\n\
fn pixel(px: vec2f, n: vec2f) -> f32 {\n\
  if (d.mat[0].w != 1.0) {\n\
    return 1.0;\n\
  }\n\
  let h = by_rows(d.mat, px);\n\
  let x = (d.mat[0].xy - h.x / h.z * d.mat[2].xy) / h.z;\n\
  let y = (d.mat[1].xy - h.y / h.z * d.mat[2].xy) / h.z;\n\
  return length(vec2f(n.x * y.y - n.y * y.x, n.y * x.x - n.x * x.y)) / max(abs(x.x * y.y - x.y * y.x), 1e-9);\n\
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
  if (d.clip_mat[0].w == 1.0) {\n\
    let h = by_rows(d.clip_mat, pos.xy + d.canvas.zw);\n\
    if (h.z <= 0.0) {\n\
      return 0.0; // detrás de la cámara\n\
    }\n\
    let q = h.xy / h.z;\n\
    // Lo que cambia cada coordenada por píxel de pantalla.\n\
    let x = (d.clip_mat[0].xy - q.x * d.clip_mat[2].xy) / h.z;\n\
    let y = (d.clip_mat[1].xy - q.y * d.clip_mat[2].xy) / h.z;\n\
    let n = round_rect_normal(q, d.clip, d.clip_extra.x);\n\
    let sd = sd_round_rect(q, d.clip, d.clip_extra.x) / max(length(n.x * x + n.y * y), 1e-9);\n\
    return clamp(0.5 - sd, 0.0, min(1.0, min(d.clip.z / max(length(x), 1e-9), d.clip.w / max(length(y), 1e-9))));\n\
  }\n\
  let q = unturned(pos.xy + d.canvas.zw, d.clip_turn);\n\
  // Uno más estrecho que un píxel no lo cubre entero.\n\
  return clamp(0.5 - sd_round_rect(q, d.clip, d.clip_extra.x), 0.0, min(1.0, min(d.clip.z, d.clip.w)));\n\
}\n\
\n\
// Ancho del suavizado del borde de un rectángulo redondeado: un píxel de pantalla.\n\
fn edge_width(px: vec2f, r: vec4f, radius: f32) -> f32 {\n\
  return max(d.params.y, 1.0) * pixel(px, round_rect_normal(px, r, radius));\n\
}\n\
\n\
// Un rectángulo que en pantalla es más estrecho que un píxel no lo cubre entero.\n\
fn thin(px: vec2f, r: vec4f) -> f32 {\n\
  if (d.mat[0].w != 1.0) {\n\
    return 1.0;\n\
  }\n\
  return min(1.0, r.z / pixel(px, vec2f(1.0, 0.0))) * min(1.0, r.w / pixel(px, vec2f(0.0, 1.0)));\n\
}\n\
\n\
fn coverage(px: vec2f) -> f32 {\n\
  let s = edge_width(px, d.rect, d.params.x);\n\
  return (1.0 - smoothstep(-s * 0.5, s * 0.5, sd_round_rect(px, d.rect, d.params.x))) * thin(px, d.rect);\n\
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
fn ring_coverage(px: vec2f, w: f32) -> f32 {\n\
  let inner = vec4f(d.rect.xy + vec2f(w), max(d.rect.zw - vec2f(2.0 * w), vec2f(0.0)));\n\
  let s = edge_width(px, inner, max(d.params.x - w, 0.0));\n\
  let hole = (1.0 - smoothstep(-s * 0.5, s * 0.5, sd_round_rect(px, inner, max(d.params.x - w, 0.0)))) * thin(px, inner);\n\
  return clamp(coverage(px) - hole, 0.0, 1.0);\n\
}\n\
\n\
// Lo que cubre un relleno con un borde encima, que ahí deja pasar 1 - `border`. Chrome los recorta juntos por el canto de la caja:\n\
// con esto, pintar uno detrás de otro da lo mismo y el fondo no asoma por fuera del borde.\n\
fn under_border(outer: f32, border: f32) -> f32 {\n\
  return select(clamp((outer - border) / max(1.0 - border, 1e-4), 0.0, 1.0), outer, outer >= 1.0);\n\
}\n\
\n\
// Con trazo (d.extra.w > 0) solo cuenta el anillo entre el rectángulo y el interior con el radio menos el trazo (CSS border).\n\
fn shape_coverage(px: vec2f) -> f32 {\n\
  let w = d.extra.w;\n\
  if (w <= 0.0) {\n\
    if (d.params.y > 1.0) {\n\
      return blurred_rect(px, d.rect, d.params.x, d.params.y * 0.5); // CSS: sigma = blur / 2\n\
    }\n\
    let above = d.points[0].xy;\n\
    if (above.x > 0.0) {\n\
      return under_border(coverage(px), above.y * ring_coverage(px, above.x));\n\
    }\n\
    return coverage(px);\n\
  }\n\
  return ring_coverage(px, w);\n\
}\n\
\n\
@fragment\n\
fn fs_shape(v: VOut) -> @location(0) vec4f {\n\
  let c = fill(v.px);\n\
  var a = c.a * d.params.z * shape_coverage(v.px) * clip_coverage(v.pos);\n\
  if (d.extra.z > 1.5) {\n\
    a *= 1.0 - clamp(0.5 - sd_round_rect(v.px, d.color2, d.params.x) / pixel(v.px, round_rect_normal(v.px, d.color2, d.params.x)), 0.0, 1.0);\n\
  }\n\
  return vec4f(c.rgb * a, a);\n\
}\n\
\n\
@group(0) @binding(2) var img: texture_2d<f32>;\n\
\n\
// Nivel de una textura que toca leer donde un píxel del lienzo avanza `step` texels por donde menos: el normal hasta la mitad de su\n\
// tamaño y, por debajo, el más pequeño que aún tiene un texel por píxel, como en Chrome.\n\
fn level(step: f32) -> f32 {\n\
  return select(0.0, floor(log2(step) + 1e-3), step > 2.002);\n\
}\n\
\n\
fn level_at(texel: vec2f) -> f32 {\n\
  return level(min(length(dpdx(texel)), length(dpdy(texel))));\n\
}\n\
\n\
// Texels por píxel de pantalla, a lo ancho y a lo alto del quad, con una homografía. `size`: texels de la textura en todo el quad.\n\
fn texels(px: vec2f, size: vec2f) -> vec2f {\n\
  return vec2f(pixel(px, vec2f(1.0, 0.0)), pixel(px, vec2f(0.0, 1.0))) / max(d.quad.zw, vec2f(1e-3)) * size;\n\
}\n\
\n\
// Una transformación puede encoger mucho una textura en una dirección: cada píxel hace la media de los texels que le tocan\n\
// con varias lecturas. `size`: los de la textura (en el nivel que se lea) en todo el quad.\n\
fn taps(px: vec2f, size: vec2f) -> vec2i {\n\
  return vec2i(clamp(ceil(texels(px, size) - 0.5), vec2f(1.0), vec2f(16.0)));\n\
}\n\
\n\
// Desplazamiento de la lectura `i` de las n.x * n.y, en uv del quad.\n\
fn tap(px: vec2f, n: vec2i, i: i32) -> vec2f {\n\
  let step = texels(px, vec2f(1.0));\n\
  return ((vec2f(f32(i % n.x), f32(i / n.x)) + 0.5) / vec2f(n) - 0.5) * step;\n\
}\n\
\n\
// Texto o imagen ya rasterizados (premultiplicados) en una textura que cubre el quad; d.params.x redondea esquinas.\n\
@fragment\n\
fn fs_image(v: VOut) -> @location(0) vec4f {\n\
  let size = vec2f(textureDimensions(img));\n\
  var lod = level_at(v.uv * size);\n\
  var c: vec4f;\n\
  if (d.mat[0].w == 1.0) {\n\
    // La misma regla que sin girar; las lecturas solo suman lo que en la otra dirección encoge de más.\n\
    let step = texels(v.px, size);\n\
    lod = min(level(min(step.x, step.y)), f32(textureNumLevels(img) - 1u));\n\
    let n = taps(v.px, size / exp2(lod));\n\
    for (var i = 0; i < n.x * n.y; i++) {\n\
      c += textureSampleLevel(img, samp, v.uv + tap(v.px, n, i), lod);\n\
    }\n\
    c /= f32(n.x * n.y);\n\
  } else {\n\
    c = textureSampleLevel(img, samp, v.uv, lod);\n\
  }\n\
  return c * d.params.z * coverage(v.px) * clip_coverage(v.pos);\n\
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
  if (d.mat[0].w > 0.0) {\n\
    return clamp(0.5 - sd / max(length(vec2f(dpdx(sd), dpdy(sd))), 1e-6), 0.0, 1.0);\n\
  }\n\
  return clamp(0.5 - sd, 0.0, 1.0);\n\
}\n\
\n\
// Distancia a una caja con un radio por esquina (d.points), circular o elíptico.\n\
fn sd_corners(p: vec2f, r: vec4f) -> f32 {\n\
  let half = r.zw * 0.5;\n\
  let c = p - (r.xy + half);\n\
  let a = abs(c) - half;\n\
  var sd = -1e9;\n\
  for (var i = 0; i < 4; i++) {\n\
    let k = point(i);\n\
    let e = c * vec2f(select(1.0, -1.0, i == 0 || i == 3), select(1.0, -1.0, i < 2)) - half + k;\n\
    if (e.x > 0.0 && e.y > 0.0 && k.x > 0.0 && k.y > 0.0) {\n\
      let f = length(e / k);\n\
      sd = max(sd, (f - 1.0) * f / max(length(e / (k * k)), 1e-6));\n\
    }\n\
  }\n\
  return select(max(a.x, a.y), sd, sd > -1e8);\n\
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
// d.rect, los dos extremos del degradado lineal, el centro y los radios, o una caja.\n\
fn mask_opacity(pos: vec4f, px: vec2f) -> f32 {\n\
  let kind = i32(d.extra.x);\n\
  if (kind == 0) {\n\
    return 1.0;\n\
  }\n\
  let n = i32(d.extra.y);\n\
  var p = unturned(pos.xy + d.canvas.zw, d.color);\n\
  if (d.mat[0].w == 1.0) {\n\
    p = px;\n\
  } else if (d.mat[0].w == 2.0) {\n\
    let h = by_rows(d.mat, pos.xy + d.canvas.zw);\n\
    p = h.xy / h.z;\n\
  }\n\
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
    case 5: {\n\
      return inside(sd_corners(p, d.rect));\n\
    }\n\
    default: { return inside(sd_polygon(p, n)); }\n\
  }\n\
}\n\
\n\
// Capa ya compuesta (premultiplicada); d.color2 es la parte de la textura que cubre el quad. También reduce a la mitad:\n\
// el muestreo lineal en la esquina de cuatro texels es su media.\n\
@fragment\n\
fn fs_layer(v: VOut) -> @location(0) vec4f {\n\
  return textureSampleLevel(img, samp, video_uv(v.uv), 0.0) * d.params.z * mask_opacity(v.pos, v.px) * clip_coverage(v.pos);\n\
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

export const video_external = "// Reproductor web: el VideoFrame decodificado entra como texture_external (sin copia; el navegador convierte YUV->RGB).\n\
// Va detrás de compose.wgsl.\n\
@group(0) @binding(3) var vid: texture_external;\n\
\n\
// De un punto de lo que se ve a uno de lo guardado: d.extra.x son los cuartos de vuelta en sentido horario con que se enseña y\n\
// d.extra.y, 1 si después se refleja a lo ancho.\n\
fn stored(uv: vec2f) -> vec2f {\n\
  let p = select(uv, vec2f(1.0 - uv.x, uv.y), d.extra.y > 0.5);\n\
  switch (i32(d.extra.x)) {\n\
    case 1: { return vec2f(p.y, 1.0 - p.x); }\n\
    case 2: { return vec2f(1.0) - p; }\n\
    case 3: { return vec2f(1.0 - p.y, p.x); }\n\
    default: { return p; }\n\
  }\n\
}\n\
\n\
@fragment\n\
fn fs_video(v: VOut) -> @location(0) vec4f {\n\
  return screen_out(textureSampleBaseClampToEdge(vid, samp, stored(video_uv(v.uv))).rgb, v);\n\
}\n\
";

export const video_frame = "// Reproductor web: lo que el motor hace con los planos de un fotograma (video_nv12.wgsl) o al cargar una imagen (picture.rs), con\n\
// una textura RGB normal, `img`. Va detrás de compose.wgsl y de video_external.wgsl.\n\
\n\
// Un fotograma de vídeo que se ve a menos de la mitad de su tamaño, deformado o con transparencia (d.params.w = 2: premultiplicado).\n\
@fragment\n\
fn fs_frame(v: VOut) -> @location(0) vec4f {\n\
  let size = vec2f(textureDimensions(img));\n\
  let last = f32(textureNumLevels(img) - 1u);\n\
  let uv = stored(video_uv(v.uv));\n\
  var lod = min(level_at(uv * size), last);\n\
  var c = vec4f(0.0);\n\
  if (d.mat[0].w == 1.0) {\n\
    let part = d.color2.zw - d.color2.xy;\n\
    let shown = select(size, size.yx, i32(d.extra.x) % 2 == 1) * abs(part);\n\
    let step = texels(v.px, shown);\n\
    lod = min(level(min(step.x, step.y)), last);\n\
    let n = taps(v.px, shown / exp2(lod));\n\
    for (var i = 0; i < n.x * n.y; i++) {\n\
      c += textureSampleLevel(img, samp, stored(video_uv(v.uv + tap(v.px, n, i))), lod);\n\
    }\n\
    c /= f32(n.x * n.y);\n\
  } else {\n\
    c = textureSampleLevel(img, samp, uv, lod);\n\
  }\n\
  if (d.params.w > 1.5) {\n\
    return c * d.params.z * coverage(v.px) * clip_coverage(v.pos);\n\
  }\n\
  return screen_out(c.rgb, v);\n\
}\n\
\n\
// ---------- De una textura a otra, píxel a píxel ----------\n\
\n\
@vertex\n\
fn vs_copy(@builtin(vertex_index) i: u32) -> @builtin(position) vec4f {\n\
  return vec4f(f32(i & 1u) * 4.0 - 1.0, f32(i >> 1u) * 4.0 - 1.0, 0.0, 1.0);\n\
}\n\
\n\
// El nivel siguiente de una textura: la media de cada bloque de 2 x 2; por el lado impar, de tres con el del medio contado dos veces.\n\
@fragment\n\
fn fs_mip(@builtin(position) pos: vec4f) -> @location(0) vec4f {\n\
  let odd = vec2i(textureDimensions(img)) % 2;\n\
  let at = vec2i(pos.xy) * 2;\n\
  var sum = vec4f(0.0);\n\
  var total = 0.0;\n\
  for (var y = 0; y < 2 + odd.y; y++) {\n\
    for (var x = 0; x < 2 + odd.x; x++) {\n\
      let w = f32((1 + select(0, 1, x == 1 && odd.x == 1)) * (1 + select(0, 1, y == 1 && odd.y == 1)));\n\
      sum += textureLoad(img, at + vec2i(x, y), 0) * w;\n\
      total += w;\n\
    }\n\
  }\n\
  return sum / total;\n\
}\n\
\n\
// Los píxeles que da un proyecto (bitmap(), Skia) a sRGB premultiplicado, uno a uno: en el motor, read_raw y p3.rs.\n\
@fragment\n\
fn fs_premultiply(@builtin(position) pos: vec4f) -> @location(0) vec4f {\n\
  let c = textureLoad(img, vec2i(pos.xy), 0);\n\
  return vec4f(c.rgb * c.a, c.a);\n\
}\n\
\n\
// De Display P3 premultiplicado; lo que no cabe en sRGB se recorta.\n\
@fragment\n\
fn fs_p3(@builtin(position) pos: vec4f) -> @location(0) vec4f {\n\
  let c = textureLoad(img, vec2i(pos.xy), 0);\n\
  if (c.a <= 0.0 || (c.r == c.g && c.g == c.b)) {\n\
    return c; // los grises son los mismos\n\
  }\n\
  let e = min(c.rgb / c.a, vec3f(1.0));\n\
  let l = select(pow((e + 0.055) / 1.055, vec3f(2.4)), e / 12.92, e <= vec3f(0.04045));\n\
  let s = clamp(vec3f(\n\
    dot(l, vec3f(1.2249402, -0.22494018, 0.0)),\n\
    dot(l, vec3f(-0.042056955, 1.042057, 0.0)),\n\
    dot(l, vec3f(-0.019637555, -0.07863605, 1.0982736)),\n\
  ), vec3f(0.0), vec3f(1.0));\n\
  let rgb = select(1.055 * pow(max(s, vec3f(0.0031308)), vec3f(1.0 / 2.4)) - 0.055, s * 12.92, s <= vec3f(0.0031308));\n\
  return vec4f(rgb * c.a, c.a);\n\
}\n\
";

export const effects = "// Filtros y mezclas de capas de la variante Rust: va detrás de compose.wgsl, del que usa los uniformes, `vs` y la cobertura.\n\
\n\
// Segunda textura: lo que hay detrás (fs_blend) o la sombra ya difuminada (fs_shadow).\n\
@group(0) @binding(3) var under: texture_2d<f32>;\n\
\n\
// Color de la capa, también si un grupo la deforma (ver taps).\n\
fn layer_color(v: VOut) -> vec4f {\n\
  if (d.mat[0].w != 1.0) {\n\
    return textureSampleLevel(img, samp, video_uv(v.uv), 0.0);\n\
  }\n\
  let n = taps(v.px, vec2f(textureDimensions(img)) * d.color2.zw);\n\
  var sum = vec4f(0.0);\n\
  for (var i = 0; i < n.x * n.y; i++) {\n\
    sum += textureSampleLevel(img, samp, video_uv(v.uv + tap(v.px, n, i)), 0.0);\n\
  }\n\
  return sum / f32(n.x * n.y);\n\
}\n\
\n\
@fragment\n\
fn fs_warped(v: VOut) -> @location(0) vec4f {\n\
  return layer_color(v) * d.params.z * mask_opacity(v.pos, v.px) * clip_coverage(v.pos);\n\
}\n\
\n\
// Copia de lo pintado en un destino, reflejado en los bordes de d.rect (x0, y0, x1, y1): d.color es el punto del lienzo que\n\
// cae en la esquina de la copia y en la del destino.\n\
@fragment\n\
fn fs_grab(v: VOut) -> @location(0) vec4f {\n\
  let size = max(d.rect.zw - d.rect.xy, vec2f(1.0));\n\
  let q = v.pos.xy + d.color.xy - d.rect.xy;\n\
  let p = size - abs(q - 2.0 * size * floor(q / (2.0 * size)) - size) + d.rect.xy;\n\
  return textureLoad(img, vec2i(floor(p - d.color.zw)), 0);\n\
}\n\
\n\
// Lo de detrás ya filtrado, dentro del rectángulo redondeado (con un radio por esquina, si d.extra.x es 1): d.color es la\n\
// parte del lienzo que cubre la textura.\n\
@fragment\n\
fn fs_backdrop(v: VOut) -> @location(0) vec4f {\n\
  let uv = (v.pos.xy + d.canvas.zw - d.color.xy) / d.color.zw * d.color2.zw;\n\
  var shape = 0.0;\n\
  if (d.extra.x > 0.5) {\n\
    shape = inside(sd_corners(v.px, d.rect));\n\
  } else {\n\
    shape = coverage(v.px);\n\
  }\n\
  return textureSampleLevel(img, samp, uv, 0.0) * d.params.z * shape * clip_coverage(v.pos);\n\
}\n\
\n\
// Matrices de color seguidas (d.params.x; las filas de cada una, en d.points), sobre el color sin premultiplicar.\n\
@fragment\n\
fn fs_color(v: VOut) -> @location(0) vec4f {\n\
  let s = textureSampleLevel(img, samp, video_uv(v.uv), 0.0);\n\
  var c = vec4f(clamp(s.rgb / max(s.a, 1e-5), vec3f(0.0), vec3f(1.0)), 1.0);\n\
  for (var i = 0; i < i32(d.params.x); i++) {\n\
    c = vec4f(clamp(vec3f(dot(d.points[i * 3], c), dot(d.points[i * 3 + 1], c), dot(d.points[i * 3 + 2], c)), vec3f(0.0), vec3f(1.0)), 1.0);\n\
  }\n\
  return vec4f(c.rgb * s.a, s.a);\n\
}\n\
\n\
// La capa (a d.params.z de opacidad) sobre su sombra: d.rect es el desplazamiento, en partes del quad, y lo que ocupa la\n\
// sombra de su textura.\n\
@fragment\n\
fn fs_shadow(v: VOut) -> @location(0) vec4f {\n\
  let s = textureSampleLevel(img, samp, video_uv(v.uv), 0.0) * d.params.z;\n\
  let a = textureSampleLevel(under, samp, (v.uv - d.rect.xy) * d.rect.zw, 0.0).a * d.params.z * d.color.a;\n\
  return s + vec4f(d.color.rgb * a, a) * (1.0 - s.a);\n\
}\n\
\n\
fn lum(c: vec3f) -> f32 {\n\
  return dot(c, vec3f(0.3, 0.59, 0.11));\n\
}\n\
\n\
fn sat(c: vec3f) -> f32 {\n\
  return max(c.r, max(c.g, c.b)) - min(c.r, min(c.g, c.b));\n\
}\n\
\n\
// `c` con la luminosidad `l`, sin salirse de [0, 1].\n\
fn set_lum(c: vec3f, l: f32) -> vec3f {\n\
  let r = c + (l - lum(c));\n\
  let lo = min(r.r, min(r.g, r.b));\n\
  let hi = max(r.r, max(r.g, r.b));\n\
  var o = r;\n\
  if (lo < 0.0) {\n\
    o = l + (o - l) * l / max(l - lo, 1e-6);\n\
  }\n\
  if (hi > 1.0) {\n\
    o = l + (o - l) * (1.0 - l) / max(hi - l, 1e-6);\n\
  }\n\
  return o;\n\
}\n\
\n\
fn set_sat(c: vec3f, s: f32) -> vec3f {\n\
  let lo = min(c.r, min(c.g, c.b));\n\
  let range = sat(c);\n\
  return select(vec3f(0.0), (c - lo) * s / max(range, 1e-6), range > 0.0);\n\
}\n\
\n\
// B(cb, cs) de la especificación (Compositing and Blending), con los modos numerados como layout::Blend.\n\
fn blended(mode: i32, b: vec3f, s: vec3f) -> vec3f {\n\
  let one = vec3f(1.0);\n\
  switch (mode) {\n\
    case 1: { return b * s; }\n\
    case 2: { return b + s - b * s; }\n\
    case 3: { return blended_hard(s, b); }\n\
    case 4: { return min(b, s); }\n\
    case 5: { return max(b, s); }\n\
    case 6: { return select(min(one, b / max(one - s, vec3f(1e-6))), vec3f(0.0), b <= vec3f(0.0)); }\n\
    case 7: { return select(one - min(one, (one - b) / max(s, vec3f(1e-6))), one, b >= one); }\n\
    case 8: { return blended_hard(b, s); }\n\
    case 9: {\n\
      let dark = b - (one - 2.0 * s) * b * (one - b);\n\
      let root = select(sqrt(b), ((16.0 * b - 12.0) * b + 4.0) * b, b <= vec3f(0.25));\n\
      return select(b + (2.0 * s - one) * (root - b), dark, s <= vec3f(0.5));\n\
    }\n\
    case 10: { return abs(b - s); }\n\
    case 11: { return b + s - 2.0 * b * s; }\n\
    case 12: { return set_lum(set_sat(s, sat(b)), lum(b)); }\n\
    case 13: { return set_lum(set_sat(b, sat(s)), lum(b)); }\n\
    case 14: { return set_lum(s, lum(b)); }\n\
    case 15: { return set_lum(b, lum(s)); }\n\
    default: { return s; }\n\
  }\n\
}\n\
\n\
fn blended_hard(b: vec3f, s: vec3f) -> vec3f {\n\
  return select(b + (2.0 * s - 1.0) - b * (2.0 * s - 1.0), b * 2.0 * s, s <= vec3f(0.5));\n\
}\n\
\n\
// Capa mezclada con lo que hay detrás (`under`, cuya esquina cae en el píxel d.params.xy del destino) en el modo d.params.w.\n\
// Lo que sale se pinta encima con el alfa de siempre, que pone el (1 - as) * ab * cb de la fórmula.\n\
@fragment\n\
fn fs_blend(v: VOut) -> @location(0) vec4f {\n\
  let s = layer_color(v) * d.params.z * mask_opacity(v.pos, v.px) * clip_coverage(v.pos);\n\
  let b = textureLoad(under, vec2i(floor(v.pos.xy - d.params.xy)), 0);\n\
  let mode = i32(d.params.w);\n\
  if (mode == 17) { // plus-lighter en un lienzo que no se recorta solo: sustituye a lo que había\n\
    return min(s + b, vec4f(1.0));\n\
  }\n\
  if (mode == 16) {\n\
    return vec4f(min(s.rgb + s.a * b.rgb, vec3f(1.0)), s.a);\n\
  }\n\
  let cs = clamp(s.rgb / max(s.a, 1e-5), vec3f(0.0), vec3f(1.0));\n\
  let cb = clamp(b.rgb / max(b.a, 1e-5), vec3f(0.0), vec3f(1.0));\n\
  return vec4f(s.rgb * (1.0 - b.a) + s.a * b.a * blended(mode, cb, cs), s.a);\n\
}\n\
";

export const paint = "// Lo que no sabe pintar fs_shape: radios por esquina, degradados con paradas, fondos en mosaico, bordes por lado (también\n\
// a rayas y a puntos), sombras interiores y textos rellenos con un fondo. Va detrás de compose.wgsl y usa su Draw: d.quad es\n\
// el área dibujada, d.rect la forma, d.color el color liso y d.params.z la opacidad.\n\
\n\
struct Paint {\n\
  // Radios de las esquinas de la forma y de `hole`, en x y en y: arriba-izquierda y en sentido horario.\n\
  radii_x: vec4f,\n\
  radii_y: vec4f,\n\
  hole: vec4f,     // borde: el interior; sombra: la caja que la tapa; sombra interior: la caja en la que se ve\n\
  hole_x: vec4f,\n\
  hole_y: vec4f,\n\
  mode: vec4f,     // 0 relleno, 1 borde, 2 sombra, 3 sombra interior o 4 relleno que lleva encima el borde descrito; clase de relleno (0 liso, 1 lineal, 2 radial, 3 cónico); paradas; 1 si se repite\n\
  geo: vec4f,      // en la baldosa: extremos del lineal, centro y radios del radial, o centro y ángulo (en vueltas) del cónico\n\
  tile: vec4f,     // primera baldosa del fondo: x, y, w, h\n\
  step: vec4f,     // cada cuánto se repite en x y en y (0: no se repite); sigma de la sombra\n\
  art: vec4f,      // parte de la baldosa que cubre la textura\n\
  widths: vec4f,   // borde: ancho arriba, derecha, abajo e izquierda\n\
  styles: vec4f,   // borde: 0 continuo, 1 a rayas, 2 a puntos, 3 doble\n\
  ring: vec4f,     // raya y periodo del trazo que da toda la vuelta (con esquinas redondas); 0: cada lado va por su cuenta\n\
  sides: array<vec4f, 4>,  // color de cada lado, premultiplicado\n\
  dashes: array<vec4f, 4>, // raya y periodo de cada lado\n\
  at: array<vec4f, 8>,     // posición de cada parada, de cuatro en cuatro\n\
  stops: array<vec4f, 32>, // y su color, premultiplicado\n\
};\n\
\n\
@group(0) @binding(6) var<uniform> p: Paint;\n\
@group(0) @binding(7) var glyphs: texture_2d<f32>;\n\
\n\
const TAU = 6.28318530718;\n\
\n\
// Punto visto desde el centro del arco de la esquina i, hacia fuera; dentro de ella si los dos son positivos.\n\
fn from_arc(q: vec2f, half: vec2f, c: vec2f, i: i32) -> vec2f {\n\
  let side = vec2f(select(1.0, -1.0, i == 0 || i == 3), select(1.0, -1.0, i < 2));\n\
  return q * side - half + c;\n\
}\n\
\n\
// Distancia a un cuarto de elipse de radios c: la función partida por lo que crece por píxel.\n\
fn sd_corner(e: vec2f, c: vec2f) -> f32 {\n\
  if (abs(c.x - c.y) < 0.01) {\n\
    return length(e) - c.x;\n\
  }\n\
  let f = length(e / c);\n\
  return (f - 1.0) * f / max(length(e / (c * c)), 1e-6);\n\
}\n\
\n\
fn sd_box(px: vec2f, r: vec4f, rx: vec4f, ry: vec4f) -> f32 {\n\
  let half = r.zw * 0.5;\n\
  let q = px - (r.xy + half);\n\
  // Dos esquinas opuestas grandes se pisan: manda la que más recorta.\n\
  var sd = -1e9;\n\
  for (var i = 0; i < 4; i++) {\n\
    let c = vec2f(rx[i], ry[i]);\n\
    let e = from_arc(q, half, c, i);\n\
    if (e.x > 0.0 && e.y > 0.0 && c.x > 0.0 && c.y > 0.0) {\n\
      sd = max(sd, sd_corner(e, c));\n\
    }\n\
  }\n\
  if (sd > -1e8) {\n\
    return sd;\n\
  }\n\
  let a = abs(q) - half;\n\
  return length(max(a, vec2f(0.0))) + min(max(a.x, a.y), 0.0);\n\
}\n\
\n\
// Lo que mide un píxel de pantalla al cruzar el borde del que `sd` es la distancia, en las coordenadas de lo dibujado (1 si\n\
// solo gira).\n\
fn grain(sd: f32) -> f32 {\n\
  if (d.mat[0].w != 1.0) {\n\
    return 1.0;\n\
  }\n\
  return max(length(vec2f(dpdx(sd), dpdy(sd))), 1e-6);\n\
}\n\
\n\
fn soft(sd: f32) -> f32 {\n\
  return 1.0 - smoothstep(-0.5, 0.5, sd / grain(sd));\n\
}\n\
\n\
// Lo que mide un píxel de pantalla en cada eje.\n\
fn grid(px: vec2f) -> vec2f {\n\
  return vec2f(pixel(px, vec2f(1.0, 0.0)), pixel(px, vec2f(0.0, 1.0)));\n\
}\n\
\n\
// Cuánto se mete el lado de la caja por una esquina, a `y` px de su borde de arriba o de abajo.\n\
fn inset_at(y: f32, c: vec2f) -> f32 {\n\
  let k = max(c.y - y, 0.0) / max(c.y, 1e-6);\n\
  return c.x * (1.0 - sqrt(max(1.0 - k * k, 0.0)));\n\
}\n\
\n\
// Como blurred_rect, con un radio por esquina.\n\
fn blurred_box(px: vec2f, r: vec4f, rx: vec4f, ry: vec4f, sigma: f32) -> f32 {\n\
  let half = r.zw * 0.5;\n\
  let q = px - (r.xy + half);\n\
  let lo = max(-half.y, q.y - 3.0 * sigma);\n\
  let step = (min(half.y, q.y + 3.0 * sigma) - lo) / 16.0;\n\
  if (step <= 0.0 || half.x <= 0.0) {\n\
    return 0.0;\n\
  }\n\
  var sum = 0.0;\n\
  for (var i = 0; i < 16; i++) {\n\
    let y = lo + (f32(i) + 0.5) * step;\n\
    let above = half.y + y;\n\
    let below = half.y - y;\n\
    let left = half.x - max(inset_at(above, vec2f(rx.x, ry.x)), inset_at(below, vec2f(rx.w, ry.w)));\n\
    let right = half.x - max(inset_at(above, vec2f(rx.y, ry.y)), inset_at(below, vec2f(rx.z, ry.z)));\n\
    let g = (y - q.y) / sigma;\n\
    sum += exp(-0.5 * g * g) * (gauss_cdf((q.x + left) / sigma) - gauss_cdf((q.x - right) / sigma));\n\
  }\n\
  return sum * step / (sigma * 2.50662827);\n\
}\n\
\n\
fn shadow_at(px: vec2f) -> f32 {\n\
  if (p.step.z > 0.0) {\n\
    return blurred_box(px, d.rect, p.radii_x, p.radii_y, p.step.z);\n\
  }\n\
  return select(0.0, soft(sd_box(px, d.rect, p.radii_x, p.radii_y)), min(d.rect.z, d.rect.w) > 0.0);\n\
}\n\
\n\
// Punto dentro de su baldosa.\n\
fn in_tile(px: vec2f) -> vec2f {\n\
  let q = px - p.tile.xy;\n\
  return q - select(vec2f(0.0), floor(q / max(p.step.xy, vec2f(1e-6))) * p.step.xy, p.step.xy > vec2f(0.0));\n\
}\n\
\n\
// Parte del píxel (que mide `unit`) que cae dentro de un tramo de 0 a `size`; una baldosa pegada a la siguiente no tiene borde.\n\
fn along(q: f32, size: f32, step: f32, unit: f32) -> f32 {\n\
  return select(clamp(min(q, size - q) / unit + 0.5, 0.0, 1.0), 1.0, step > 0.0 && step <= size + 1e-3);\n\
}\n\
\n\
fn stop_at(i: i32) -> f32 {\n\
  return p.at[i / 4][i % 4];\n\
}\n\
\n\
fn gradient(q: vec2f) -> vec4f {\n\
  let n = i32(p.mode.z);\n\
  var t = 0.0;\n\
  switch (i32(p.mode.y)) {\n\
    case 1: {\n\
      let axis = p.geo.zw - p.geo.xy;\n\
      t = dot(q - p.geo.xy, axis) / max(dot(axis, axis), 1e-9);\n\
    }\n\
    case 2: { t = length((q - p.geo.xy) / max(p.geo.zw, vec2f(1e-4))); }\n\
    default: {\n\
      let v = q - p.geo.xy;\n\
      t = fract(atan2(v.x, -v.y) / TAU - p.geo.z);\n\
    }\n\
  }\n\
  var a = stop_at(0);\n\
  let span = stop_at(n - 1) - a;\n\
  if (p.mode.w > 0.5 && span > 0.0) {\n\
    t = a + (t - a) - floor((t - a) / span) * span;\n\
  }\n\
  if (t < a) {\n\
    return p.stops[0];\n\
  }\n\
  for (var i = 1; i < n; i++) {\n\
    let b = stop_at(i);\n\
    if (t < b) {\n\
      return mix(p.stops[i - 1], p.stops[i], (t - a) / max(b - a, 1e-9));\n\
    }\n\
    a = b;\n\
  }\n\
  return p.stops[n - 1];\n\
}\n\
\n\
// Color del fondo (premultiplicado) sin textura.\n\
fn plain(px: vec2f) -> vec4f {\n\
  if (p.mode.y < 0.5) {\n\
    return vec4f(d.color.rgb * d.color.a, d.color.a);\n\
  }\n\
  let q = in_tile(px);\n\
  let unit = grid(px);\n\
  return gradient(q) * along(q.x, p.tile.z, p.step.x, unit.x) * along(q.y, p.tile.w, p.step.y, unit.y);\n\
}\n\
\n\
// Color del fondo sacado de la textura de una imagen.\n\
fn picture_at(px: vec2f, unit: vec2f, lod: f32) -> vec4f {\n\
  let q = in_tile(px) - p.art.xy;\n\
  let seam = select(vec2f(0.0), p.step.xy, p.art.zw >= p.tile.zw - vec2f(1e-3));\n\
  let inside = along(q.x, p.art.z, seam.x, unit.x) * along(q.y, p.art.w, seam.y, unit.y);\n\
  return textureSampleLevel(img, samp, q / max(p.art.zw, vec2f(1e-3)), lod) * inside;\n\
}\n\
\n\
fn picture(px: vec2f) -> vec4f {\n\
  let unit = grid(px);\n\
  let each = vec2f(textureDimensions(img)) / max(p.art.zw, vec2f(1e-3)); // texels por px de la caja\n\
  let flat_lod = level_at(px * each);\n\
  if (d.mat[0].w != 1.0) {\n\
    return picture_at(px, unit, flat_lod);\n\
  }\n\
  let size = each * d.quad.zw;\n\
  let step = texels(px, size);\n\
  let lod = min(level(min(step.x, step.y)), f32(textureNumLevels(img) - 1u));\n\
  let n = taps(px, size / exp2(lod));\n\
  var sum = vec4f(0.0);\n\
  for (var i = 0; i < n.x * n.y; i++) {\n\
    sum += picture_at(px + tap(px, n, i) * d.quad.zw, unit, lod);\n\
  }\n\
  return sum / f32(n.x * n.y);\n\
}\n\
\n\
// Tinta del texto que cubre el quad.\n\
fn glyph(v: VOut) -> f32 {\n\
  if (d.mat[0].w != 1.0) {\n\
    return textureSampleLevel(glyphs, samp, v.uv, 0.0).a;\n\
  }\n\
  let n = taps(v.px, vec2f(textureDimensions(glyphs)));\n\
  var sum = 0.0;\n\
  for (var i = 0; i < n.x * n.y; i++) {\n\
    sum += textureSampleLevel(glyphs, samp, v.uv + tap(v.px, n, i), 0.0).a;\n\
  }\n\
  return sum / f32(n.x * n.y);\n\
}\n\
\n\
fn box_coverage(px: vec2f) -> f32 {\n\
  let outer = soft(sd_box(px, d.rect, p.radii_x, p.radii_y));\n\
  // Con homografía, `border` mira cuánto cambia de un píxel al de al lado: tienen que llegar todos.\n\
  if (p.mode.x < 3.5 || (d.mat[0].w != 1.0 && (outer <= 0.0 || outer >= 1.0))) {\n\
    return outer * thin(px, d.rect);\n\
  }\n\
  return under_border(outer, border(px).a) * thin(px, d.rect);\n\
}\n\
\n\
// Parte de un trazo a rayas (o a puntos) de ancho w que cubre el punto a `s` px de su principio y a `n` de su eje. Un píxel\n\
// de pantalla mide `unit`.\n\
fn dash(s: f32, n: f32, w: f32, style: f32, on: f32, period: f32, unit: f32) -> f32 {\n\
  let m = s - floor(s / period) * period;\n\
  if (style > 1.5) {\n\
    let near = min(m, period - m);\n\
    return clamp(0.5 - (length(vec2f(near, n)) - w * 0.5) / unit, 0.0, 1.0);\n\
  }\n\
  return clamp(min(m, on - m) / unit + 0.5, 0.0, 1.0);\n\
}\n\
\n\
// Distancia recorrida por el eje del trazo desde el final de la esquina de arriba a la izquierda, en sentido horario.\n\
fn around(px: vec2f, r: vec4f, rx: vec4f, ry: vec4f) -> f32 {\n\
  let half = r.zw * 0.5;\n\
  let q = px - (r.xy + half);\n\
  // Un cuarto de elipse (Ramanujan) y los cuatro lados rectos.\n\
  let sum = rx + ry;\n\
  let h = (rx - ry) * (rx - ry) / max(sum * sum, vec4f(1e-9));\n\
  let arcs = sum * (TAU / 8.0) * (1.0 + 3.0 * h / (10.0 + sqrt(4.0 - 3.0 * h)));\n\
  let top = r.z - rx.x - rx.y;\n\
  let right = r.w - ry.y - ry.z;\n\
  let bottom = r.z - rx.z - rx.w;\n\
  let left = r.w - ry.w - ry.x;\n\
  let from_top = top + arcs.y;\n\
  let from_right = from_top + right + arcs.z;\n\
  let from_bottom = from_right + bottom + arcs.w;\n\
  for (var i = 0; i < 4; i++) {\n\
    let c = vec2f(rx[i], ry[i]);\n\
    let e = from_arc(q, half, c, i);\n\
    if (e.x > 0.0 && e.y > 0.0) {\n\
      let k = atan2(e.y * c.x, e.x * c.y) / (TAU / 4.0); // 0 en el lado vertical, 1 en el horizontal\n\
      switch (i) {\n\
        case 0: { return from_bottom + left + arcs.x * k; }\n\
        case 1: { return top + arcs.y * (1.0 - k); }\n\
        case 2: { return from_top + right + arcs.z * k; }\n\
        default: { return from_right + bottom + arcs.w * (1.0 - k); }\n\
      }\n\
    }\n\
  }\n\
  let gap = half - abs(q);\n\
  if (gap.y < gap.x) {\n\
    return select(from_right + (r.x + r.z - rx.z - px.x), px.x - r.x - rx.x, q.y < 0.0);\n\
  }\n\
  return select(from_bottom + (r.y + r.w - ry.w - px.y), from_top + (px.y - r.y - ry.y), q.x >= 0.0);\n\
}\n\
\n\
// Borde: el anillo entre la forma y su interior, con el color y el estilo del lado en el que cae cada punto.\n\
fn border(px: vec2f) -> vec4f {\n\
  let far = sd_box(px, d.rect, p.radii_x, p.radii_y);\n\
  let outer = soft(far);\n\
  let round = any(p.radii_x > vec4f(0.0));\n\
  let has_hole = min(p.hole.z, p.hole.w) > 0.0;\n\
  let inner = select(0.0, soft(sd_box(px, p.hole, p.hole_x, p.hole_y)), has_hole);\n\
  let ring = clamp(outer - inner, 0.0, 1.0);\n\
  let q = px - d.rect.xy;\n\
  let depth = vec4f(q.y, d.rect.z - q.x, d.rect.w - q.y, q.x);\n\
  let unit = grid(px);\n\
  let mean = (unit.x + unit.y) * 0.5;\n\
  if (p.ring.y > 0.0) {\n\
    let w = p.widths.x;\n\
    let mid = vec4f(d.rect.xy + vec2f(w * 0.5), d.rect.zw - vec2f(w));\n\
    let rx = max(p.radii_x - vec4f(w * 0.5), vec4f(0.0));\n\
    let ry = max(p.radii_y - vec4f(w * 0.5), vec4f(0.0));\n\
    let c = dash(around(px, mid, rx, ry), sd_box(px, mid, rx, ry), w, p.styles.x, p.ring.x, p.ring.y, mean);\n\
    // El color, el del lado que tiene más cerca su orilla.\n\
    var side = 0;\n\
    for (var i = 1; i < 4; i++) {\n\
      side = select(side, i, depth[i] < depth[side]);\n\
    }\n\
    return p.sides[side] * c * select(ring, 1.0, p.styles.x > 1.5);\n\
  }\n\
  // Los lados se juntan en la diagonal que va de la esquina de fuera a la de dentro: manda el que tiene más cerca su orilla.\n\
  let share = depth / max(p.widths, vec4f(1e-6));\n\
  var out = vec4f(0.0);\n\
  for (var i = 0; i < 4; i++) {\n\
    let w = p.widths[i];\n\
    if (w <= 0.0) {\n\
      continue;\n\
    }\n\
    let style = p.styles[i];\n\
    let across = select(unit.x, unit.y, i % 2 == 0);\n\
    if (style > 0.5 && style < 2.5) {\n\
      // Cada lado es una línea de esquina a esquina: en ellas se ven los dos.\n\
      let s = select(q.y, q.x, i % 2 == 0) - select(0.0, w * 0.5, style > 1.5);\n\
      let c = dash(s, depth[i] - w * 0.5, w, style, p.dashes[i].x, p.dashes[i].y, select(unit.y, unit.x, i % 2 == 0));\n\
      let strip = select(clamp(min(depth[i], w - depth[i]) / across + 0.5, 0.0, 1.0), 1.0, style > 1.5) * outer;\n\
      let one = p.sides[i] * c * strip;\n\
      out = one + out * (1.0 - one.a);\n\
      continue;\n\
    }\n\
    var mine = 1.0;\n\
    for (var j = 0; j < 4; j++) {\n\
      if (j != i && p.widths[j] > 0.0) {\n\
        mine *= clamp(0.5 + (share[j] - share[i]) / length(vec2f(1.0 / w, 1.0 / p.widths[j])) / mean, 0.0, 1.0);\n\
      }\n\
    }\n\
    if (style > 2.5) {\n\
      // Doble: el tercio de fuera y el de dentro.\n\
      let third = max(w / 3.0, 1.0);\n\
      // Con esquinas redondas se cuenta desde la curva de fuera y desde la de dentro.\n\
      let band = select(vec2f(depth[i], w - depth[i]), vec2f(-far, sd_box(px, p.hole, p.hole_x, p.hole_y)), round && has_hole);\n\
      mine *= clamp((third - min(band.x, band.y)) / across + 0.5, 0.0, 1.0);\n\
    }\n\
    out += p.sides[i] * mine * ring;\n\
  }\n\
  return out;\n\
}\n\
\n\
@fragment\n\
fn fs_paint(v: VOut) -> @location(0) vec4f {\n\
  var c: vec4f;\n\
  switch (i32(p.mode.x)) {\n\
    case 1: { c = border(v.px); }\n\
    case 2: { c = plain(v.px) * shadow_at(v.px) * (1.0 - inside(sd_box(v.px, p.hole, p.hole_x, p.hole_y))); }\n\
    case 3: { c = plain(v.px) * (1.0 - shadow_at(v.px)) * soft(sd_box(v.px, p.hole, p.hole_x, p.hole_y)); }\n\
    default: { c = plain(v.px) * box_coverage(v.px); }\n\
  }\n\
  return c * d.params.z * clip_coverage(v.pos);\n\
}\n\
\n\
@fragment\n\
fn fs_paint_image(v: VOut) -> @location(0) vec4f {\n\
  return picture(v.px) * box_coverage(v.px) * d.params.z * clip_coverage(v.pos);\n\
}\n\
\n\
// El fondo visto a través de las letras de un texto ya rasterizado, que cubre el quad.\n\
@fragment\n\
fn fs_paint_text(v: VOut) -> @location(0) vec4f {\n\
  return plain(v.px) * glyph(v) * box_coverage(v.px) * d.params.z * clip_coverage(v.pos);\n\
}\n\
\n\
@fragment\n\
fn fs_paint_image_text(v: VOut) -> @location(0) vec4f {\n\
  return picture(v.px) * glyph(v) * box_coverage(v.px) * d.params.z * clip_coverage(v.pos);\n\
}\n\
";
