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
  clip: vec4f,      // rectángulo que recorta (x, y, w, h), sin girar
  clip_turn: vec4f, // su giro, como turn
  clip_extra: vec4f, // su radio y 1 si hay recorte (0: no se recorta)
  points: array<vec4f, 16>, // capa: paradas (posición, opacidad) o vértices de su máscara, de dos en dos; forma: ancho y opacidad del borde que irá encima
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

// Punto del lienzo en las coordenadas sin girar de un grupo.
fn unturned(p: vec2f, turn: vec4f) -> vec2f {
  let q = p - turn.zw;
  return vec2f(turn.x * q.x + turn.y * q.y, turn.x * q.y - turn.y * q.x);
}

// Parte del píxel que deja ver el recorte del grupo.
fn clip_coverage(pos: vec4f) -> f32 {
  if (d.clip_extra.y < 0.5) {
    return 1.0;
  }
  let q = unturned(pos.xy + d.canvas.zw, d.clip_turn);
  // Uno más estrecho que un píxel no lo cubre entero.
  return clamp(0.5 - sd_round_rect(q, d.clip, d.clip_extra.x), 0.0, min(1.0, min(d.clip.z, d.clip.w)));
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

fn ring_coverage(px: vec2f, w: f32) -> f32 {
  let s = max(d.params.y, 1.0);
  let inner = vec4f(d.rect.xy + vec2f(w), max(d.rect.zw - vec2f(2.0 * w), vec2f(0.0)));
  let hole = 1.0 - smoothstep(-s * 0.5, s * 0.5, sd_round_rect(px, inner, max(d.params.x - w, 0.0)));
  return clamp(coverage(px) - hole, 0.0, 1.0);
}

// Lo que cubre un relleno con un borde encima, que ahí deja pasar 1 - `border`. Chrome los recorta juntos por el canto de la caja:
// con esto, pintar uno detrás de otro da lo mismo y el fondo no asoma por fuera del borde.
fn under_border(outer: f32, border: f32) -> f32 {
  return select(clamp((outer - border) / max(1.0 - border, 1e-4), 0.0, 1.0), outer, outer >= 1.0);
}

// Con trazo (d.extra.w > 0) solo cuenta el anillo entre el rectángulo y el interior con el radio menos el trazo (CSS border).
fn shape_coverage(px: vec2f) -> f32 {
  let w = d.extra.w;
  if (w <= 0.0) {
    if (d.params.y > 1.0) {
      return blurred_rect(px, d.rect, d.params.x, d.params.y * 0.5); // CSS: sigma = blur / 2
    }
    let above = d.points[0].xy;
    if (above.x > 0.0) {
      return under_border(coverage(px), above.y * ring_coverage(px, above.x));
    }
    return coverage(px);
  }
  return ring_coverage(px, w);
}

@fragment
fn fs_shape(v: VOut) -> @location(0) vec4f {
  let c = fill(v.px);
  var a = c.a * d.params.z * shape_coverage(v.px) * clip_coverage(v.pos);
  if (d.extra.z > 1.5) {
    a *= 1.0 - clamp(0.5 - sd_round_rect(v.px, d.color2, d.params.x), 0.0, 1.0);
  }
  return vec4f(c.rgb * a, a);
}

@group(0) @binding(2) var img: texture_2d<f32>;

// Nivel de una textura que toca leer donde un píxel del lienzo avanza `dx` y `dy` texels: el normal hasta la mitad de su tamaño
// y, por debajo, el más pequeño que aún tiene un texel por píxel, como en Chrome.
fn level(dx: vec2f, dy: vec2f) -> f32 {
  let step = min(length(dx), length(dy));
  return select(0.0, floor(log2(step) + 1e-3), step > 2.002);
}

// Texto o imagen ya rasterizados (premultiplicados) en una textura que cubre el quad; d.params.x redondea esquinas.
@fragment
fn fs_image(v: VOut) -> @location(0) vec4f {
  let texel = v.uv * vec2f(textureDimensions(img));
  return textureSampleLevel(img, samp, v.uv, level(dpdx(texel), dpdy(texel))) * d.params.z * coverage(v.px) * clip_coverage(v.pos);
}

// Coordenada de la fuente de vídeo dentro de la parte mostrada (d.color2), para recortar como object-fit: cover.
fn video_uv(uv: vec2f) -> vec2f {
  return mix(d.color2.xy, d.color2.zw, uv);
}

// Pantalla: color del vídeo recortado con el rectángulo redondeado.
fn screen_out(rgb: vec3f, v: VOut) -> vec4f {
  let a = d.params.z * coverage(v.px) * clip_coverage(v.pos);
  return vec4f(rgb * a, a);
}

fn point(i: i32) -> vec2f {
  let two = d.points[i / 2];
  return select(two.zw, two.xy, i % 2 == 0);
}

// Opacidad de un degradado en t: lineal entre dos paradas, y la de la primera o la última por fuera.
fn stop_opacity(t: f32, n: i32) -> f32 {
  var a = point(0);
  for (var i = 1; i < n; i++) {
    let b = point(i);
    if (t < b.x) {
      return mix(a.y, b.y, clamp((t - a.x) / max(b.x - a.x, 1e-6), 0.0, 1.0));
    }
    a = b;
  }
  return a.y;
}

fn inside(sd: f32) -> f32 {
  return clamp(0.5 - sd, 0.0, 1.0);
}

// Distancia a un polígono, negativa dentro (con la regla nonzero de CSS).
fn sd_polygon(p: vec2f, n: i32) -> f32 {
  var dist = 1e9;
  var winding = 0;
  for (var i = 0; i < n; i++) {
    let a = point(i);
    let b = point((i + 1) % n);
    let e = b - a;
    let w = p - a;
    dist = min(dist, length(w - e * clamp(dot(w, e) / max(dot(e, e), 1e-9), 0.0, 1.0)));
    let side = e.x * w.y - e.y * w.x;
    if (a.y <= p.y && b.y > p.y && side > 0.0) {
      winding++;
    } else if (a.y > p.y && b.y <= p.y && side < 0.0) {
      winding--;
    }
  }
  return select(dist, -dist, winding != 0);
}

// Máscara de una capa: d.extra.x es la clase (0, ninguna) y d.extra.y, cuántos puntos lleva; d.color es el giro del grupo y
// d.rect, los dos extremos del degradado lineal, el centro y los radios, o una caja.
fn mask_opacity(pos: vec4f) -> f32 {
  let kind = i32(d.extra.x);
  if (kind == 0) {
    return 1.0;
  }
  let n = i32(d.extra.y);
  let p = unturned(pos.xy + d.canvas.zw, d.color);
  let axis = d.rect.zw - d.rect.xy;
  let q = p - d.rect.xy;
  switch (kind) {
    case 1: { return stop_opacity(dot(q, axis) / max(dot(axis, axis), 1e-6), n); }
    case 2: { return stop_opacity(length(q / max(d.rect.zw, vec2f(1e-3))), n); }
    case 3: {
      // Distancia aproximada a la elipse: la función partida por lo que crece por píxel.
      let r = max(d.rect.zw, vec2f(1e-3));
      let f = length(q / r);
      return inside((f - 1.0) * f / max(length(q / (r * r)), 1e-6));
    }
    case 5: {
      // Caja con un radio por esquina (d.points), circular o elíptico.
      let half = d.rect.zw * 0.5;
      let c = q - half;
      var sd = -1e9;
      for (var i = 0; i < 4; i++) {
        let r = point(i);
        let e = c * vec2f(select(1.0, -1.0, i == 0 || i == 3), select(1.0, -1.0, i < 2)) - half + r;
        if (e.x > 0.0 && e.y > 0.0 && r.x > 0.0 && r.y > 0.0) {
          let f = length(e / r);
          sd = max(sd, (f - 1.0) * f / max(length(e / (r * r)), 1e-6));
        }
      }
      if (sd > -1e8) {
        return inside(sd);
      }
      let a = abs(c) - half;
      return inside(max(a.x, a.y));
    }
    default: { return inside(sd_polygon(p, n)); }
  }
}

// Capa ya compuesta (premultiplicada); d.color2 es la parte de la textura que cubre el quad. También reduce a la mitad:
// el muestreo lineal en la esquina de cuatro texels es su media.
@fragment
fn fs_layer(v: VOut) -> @location(0) vec4f {
  return textureSampleLevel(img, samp, video_uv(v.uv), 0.0) * d.params.z * mask_opacity(v.pos) * clip_coverage(v.pos);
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
