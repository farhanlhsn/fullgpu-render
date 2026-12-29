// Lo que no sabe pintar fs_shape: radios por esquina, degradados con paradas, fondos en mosaico, bordes por lado (también
// a rayas y a puntos), sombras interiores y textos rellenos con un fondo. Va detrás de compose.wgsl y usa su Draw: d.quad es
// el área dibujada, d.rect la forma, d.color el color liso y d.params.z la opacidad.

struct Paint {
  // Radios de las esquinas de la forma y de `hole`, en x y en y: arriba-izquierda y en sentido horario.
  radii_x: vec4f,
  radii_y: vec4f,
  hole: vec4f,     // borde: el interior; sombra: la caja que la tapa; sombra interior: la caja en la que se ve
  hole_x: vec4f,
  hole_y: vec4f,
  mode: vec4f,     // 0 relleno, 1 borde, 2 sombra o 3 sombra interior; clase de relleno (0 liso, 1 lineal, 2 radial, 3 cónico); paradas; 1 si se repite
  geo: vec4f,      // en la baldosa: extremos del lineal, centro y radios del radial, o centro y ángulo (en vueltas) del cónico
  tile: vec4f,     // primera baldosa del fondo: x, y, w, h
  step: vec4f,     // cada cuánto se repite en x y en y (0: no se repite); sigma de la sombra
  art: vec4f,      // parte de la baldosa que cubre la textura
  widths: vec4f,   // borde: ancho arriba, derecha, abajo e izquierda
  styles: vec4f,   // borde: 0 continuo, 1 a rayas, 2 a puntos, 3 doble
  ring: vec4f,     // raya y periodo del trazo que da toda la vuelta (con esquinas redondas); 0: cada lado va por su cuenta
  sides: array<vec4f, 4>,  // color de cada lado, premultiplicado
  dashes: array<vec4f, 4>, // raya y periodo de cada lado
  at: array<vec4f, 8>,     // posición de cada parada, de cuatro en cuatro
  stops: array<vec4f, 32>, // y su color, premultiplicado
};

@group(0) @binding(6) var<uniform> p: Paint;
@group(0) @binding(7) var glyphs: texture_2d<f32>;

const TAU = 6.28318530718;

// Radios de la esquina del cuadrante en el que está q (respecto al centro).
fn corner(q: vec2f, rx: vec4f, ry: vec4f) -> vec2f {
  let i = select(select(3, 0, q.y < 0.0), select(2, 1, q.y < 0.0), q.x >= 0.0);
  return vec2f(rx[i], ry[i]);
}

// Distancia a un cuarto de elipse de radios c: la función partida por lo que crece por píxel.
fn sd_corner(e: vec2f, c: vec2f) -> f32 {
  if (abs(c.x - c.y) < 0.01) {
    return length(e) - c.x;
  }
  let f = length(e / c);
  return (f - 1.0) * f / max(length(e / (c * c)), 1e-6);
}

fn sd_box(px: vec2f, r: vec4f, rx: vec4f, ry: vec4f) -> f32 {
  let half = r.zw * 0.5;
  let q = px - (r.xy + half);
  let c = corner(q, rx, ry);
  let a = abs(q) - half;
  if (c.x > 0.0 && c.y > 0.0 && a.x > -c.x && a.y > -c.y) {
    return sd_corner(a + c, c);
  }
  return length(max(a, vec2f(0.0))) + min(max(a.x, a.y), 0.0);
}

fn soft(sd: f32) -> f32 {
  return 1.0 - smoothstep(-0.5, 0.5, sd);
}

// Cuánto se mete el borde de la caja a la altura y (respecto al centro) por una esquina.
fn inset_at(y: f32, half: f32, c: vec2f) -> f32 {
  let k = max(abs(y) - (half - c.y), 0.0) / max(c.y, 1e-6);
  return c.x * (1.0 - sqrt(max(1.0 - k * k, 0.0)));
}

// Como blurred_rect, con un radio por esquina.
fn blurred_box(px: vec2f, r: vec4f, rx: vec4f, ry: vec4f, sigma: f32) -> f32 {
  let half = r.zw * 0.5;
  let q = px - (r.xy + half);
  let lo = max(-half.y, q.y - 3.0 * sigma);
  let step = (min(half.y, q.y + 3.0 * sigma) - lo) / 16.0;
  if (step <= 0.0 || half.x <= 0.0) {
    return 0.0;
  }
  var sum = 0.0;
  for (var i = 0; i < 16; i++) {
    let y = lo + (f32(i) + 0.5) * step;
    let left = half.x - inset_at(y, half.y, corner(vec2f(-1.0, y), rx, ry));
    let right = half.x - inset_at(y, half.y, corner(vec2f(1.0, y), rx, ry));
    let g = (y - q.y) / sigma;
    sum += exp(-0.5 * g * g) * (gauss_cdf((q.x + left) / sigma) - gauss_cdf((q.x - right) / sigma));
  }
  return sum * step / (sigma * 2.50662827);
}

fn shadow_at(px: vec2f) -> f32 {
  if (p.step.z > 0.0) {
    return blurred_box(px, d.rect, p.radii_x, p.radii_y, p.step.z);
  }
  return select(0.0, soft(sd_box(px, d.rect, p.radii_x, p.radii_y)), min(d.rect.z, d.rect.w) > 0.0);
}

// Punto dentro de su baldosa.
fn in_tile(px: vec2f) -> vec2f {
  let q = px - p.tile.xy;
  return q - select(vec2f(0.0), floor(q / max(p.step.xy, vec2f(1e-6))) * p.step.xy, p.step.xy > vec2f(0.0));
}

// Parte del píxel que cae dentro de un tramo de 0 a `size`; una baldosa pegada a la siguiente no tiene borde.
fn along(q: f32, size: f32, step: f32) -> f32 {
  return select(clamp(min(q, size - q) + 0.5, 0.0, 1.0), 1.0, step > 0.0 && step <= size + 1e-3);
}

fn stop_at(i: i32) -> f32 {
  return p.at[i / 4][i % 4];
}

fn gradient(q: vec2f) -> vec4f {
  let n = i32(p.mode.z);
  var t = 0.0;
  switch (i32(p.mode.y)) {
    case 1: {
      let axis = p.geo.zw - p.geo.xy;
      t = dot(q - p.geo.xy, axis) / max(dot(axis, axis), 1e-9);
    }
    case 2: { t = length((q - p.geo.xy) / max(p.geo.zw, vec2f(1e-4))); }
    default: {
      let v = q - p.geo.xy;
      t = fract(atan2(v.x, -v.y) / TAU - p.geo.z);
    }
  }
  var a = stop_at(0);
  let span = stop_at(n - 1) - a;
  if (p.mode.w > 0.5 && span > 0.0) {
    t = a + (t - a) - floor((t - a) / span) * span;
  }
  if (t < a) {
    return p.stops[0];
  }
  for (var i = 1; i < n; i++) {
    let b = stop_at(i);
    if (t < b) {
      return mix(p.stops[i - 1], p.stops[i], (t - a) / max(b - a, 1e-9));
    }
    a = b;
  }
  return p.stops[n - 1];
}

// Color del fondo (premultiplicado) sin textura.
fn plain(px: vec2f) -> vec4f {
  if (p.mode.y < 0.5) {
    return vec4f(d.color.rgb * d.color.a, d.color.a);
  }
  let q = in_tile(px);
  return gradient(q) * along(q.x, p.tile.z, p.step.x) * along(q.y, p.tile.w, p.step.y);
}

// Color del fondo sacado de la textura de una imagen.
fn picture(px: vec2f) -> vec4f {
  let q = in_tile(px) - p.art.xy;
  let seam = select(vec2f(0.0), p.step.xy, p.art.zw >= p.tile.zw - vec2f(1e-3));
  let inside = along(q.x, p.art.z, seam.x) * along(q.y, p.art.w, seam.y);
  return textureSampleLevel(img, samp, q / max(p.art.zw, vec2f(1e-3)), 0.0) * inside;
}

fn box_coverage(px: vec2f) -> f32 {
  return soft(sd_box(px, d.rect, p.radii_x, p.radii_y));
}

// Parte de un trazo a rayas (o a puntos) de ancho w que cubre el punto a `s` px de su principio y a `n` de su eje.
fn dash(s: f32, n: f32, w: f32, style: f32, on: f32, period: f32) -> f32 {
  let m = s - floor(s / period) * period;
  if (style > 1.5) {
    let near = min(m, period - m);
    return clamp(0.5 - (length(vec2f(near, n)) - w * 0.5), 0.0, 1.0);
  }
  return clamp(min(m, on - m) + 0.5, 0.0, 1.0);
}

// Distancia recorrida por el eje del trazo desde el final de la esquina de arriba a la izquierda, en sentido horario.
fn around(px: vec2f, r: vec4f, rx: vec4f, ry: vec4f) -> f32 {
  let half = r.zw * 0.5;
  let q = px - (r.xy + half);
  // Un cuarto de elipse (Ramanujan) y los cuatro lados rectos.
  let sum = rx + ry;
  let h = (rx - ry) * (rx - ry) / max(sum * sum, vec4f(1e-9));
  let arcs = sum * (TAU / 8.0) * (1.0 + 3.0 * h / (10.0 + sqrt(4.0 - 3.0 * h)));
  let top = r.z - rx.x - rx.y;
  let right = r.w - ry.y - ry.z;
  let bottom = r.z - rx.z - rx.w;
  let left = r.w - ry.w - ry.x;
  let c = corner(q, rx, ry);
  let e = abs(q) - half + c;
  let turned = e.x > 0.0 && e.y > 0.0;
  let k = atan2(e.y * c.x, e.x * c.y) / (TAU / 4.0); // 0 en el lado vertical, 1 en el horizontal
  let from_top = top + arcs.y;
  let from_right = from_top + right + arcs.z;
  let from_bottom = from_right + bottom + arcs.w;
  if (turned) {
    if (q.x >= 0.0) {
      return select(from_top + right + arcs.z * k, top + arcs.y * (1.0 - k), q.y < 0.0);
    }
    return select(from_right + bottom + arcs.w * (1.0 - k), from_bottom + left + arcs.x * k, q.y < 0.0);
  }
  let gap = half - abs(q);
  if (gap.y < gap.x) {
    return select(from_right + (r.x + r.z - rx.z - px.x), px.x - r.x - rx.x, q.y < 0.0);
  }
  return select(from_bottom + (r.y + r.w - ry.w - px.y), from_top + (px.y - r.y - ry.y), q.x >= 0.0);
}

// Borde: el anillo entre la forma y su interior, con el color y el estilo del lado en el que cae cada punto.
fn border(px: vec2f) -> vec4f {
  let outer = soft(sd_box(px, d.rect, p.radii_x, p.radii_y));
  let has_hole = min(p.hole.z, p.hole.w) > 0.0;
  let inner = select(0.0, soft(sd_box(px, p.hole, p.hole_x, p.hole_y)), has_hole);
  let ring = clamp(outer - inner, 0.0, 1.0);
  let q = px - d.rect.xy;
  let depth = vec4f(q.y, d.rect.z - q.x, d.rect.w - q.y, q.x);
  if (p.ring.y > 0.0) {
    let w = p.widths.x;
    let mid = vec4f(d.rect.xy + vec2f(w * 0.5), d.rect.zw - vec2f(w));
    let rx = max(p.radii_x - vec4f(w * 0.5), vec4f(0.0));
    let ry = max(p.radii_y - vec4f(w * 0.5), vec4f(0.0));
    let c = dash(around(px, mid, rx, ry), sd_box(px, mid, rx, ry), w, p.styles.x, p.ring.x, p.ring.y);
    return p.sides[0] * c * select(ring, 1.0, p.styles.x > 1.5);
  }
  // Los lados se juntan en la diagonal que va de la esquina de fuera a la de dentro: manda el que tiene más cerca su orilla.
  let share = depth / max(p.widths, vec4f(1e-6));
  var out = vec4f(0.0);
  for (var i = 0; i < 4; i++) {
    let w = p.widths[i];
    if (w <= 0.0) {
      continue;
    }
    let style = p.styles[i];
    if (style > 0.5 && style < 2.5) {
      // Cada lado es una línea de esquina a esquina: en ellas se ven los dos.
      let s = select(q.y, q.x, i % 2 == 0) - select(0.0, w * 0.5, style > 1.5);
      let c = dash(s, depth[i] - w * 0.5, w, style, p.dashes[i].x, p.dashes[i].y);
      let strip = select(clamp(min(depth[i], w - depth[i]) + 0.5, 0.0, 1.0), 1.0, style > 1.5) * outer;
      let one = p.sides[i] * c * strip;
      out = one + out * (1.0 - one.a);
      continue;
    }
    var mine = 1.0;
    for (var j = 0; j < 4; j++) {
      if (j != i && p.widths[j] > 0.0) {
        mine *= clamp(0.5 + (share[j] - share[i]) / length(vec2f(1.0 / w, 1.0 / p.widths[j])), 0.0, 1.0);
      }
    }
    if (style > 2.5) {
      // Doble: el tercio de fuera y el de dentro.
      let third = max(w / 3.0, 1.0);
      mine *= clamp(max(third - depth[i], depth[i] - (w - third)) + 0.5, 0.0, 1.0);
    }
    out += p.sides[i] * mine * ring;
  }
  return out;
}

@fragment
fn fs_paint(v: VOut) -> @location(0) vec4f {
  var c: vec4f;
  switch (i32(p.mode.x)) {
    case 1: { c = border(v.px); }
    case 2: { c = plain(v.px) * shadow_at(v.px) * (1.0 - inside(sd_box(v.px, p.hole, p.hole_x, p.hole_y))); }
    case 3: { c = plain(v.px) * (1.0 - shadow_at(v.px)) * soft(sd_box(v.px, p.hole, p.hole_x, p.hole_y)); }
    default: { c = plain(v.px) * box_coverage(v.px); }
  }
  return c * d.params.z * clip_coverage(v.pos);
}

@fragment
fn fs_paint_image(v: VOut) -> @location(0) vec4f {
  return picture(v.px) * box_coverage(v.px) * d.params.z * clip_coverage(v.pos);
}

// El fondo visto a través de las letras de un texto ya rasterizado, que cubre el quad.
@fragment
fn fs_paint_text(v: VOut) -> @location(0) vec4f {
  return plain(v.px) * textureSampleLevel(glyphs, samp, v.uv, 0.0).a * box_coverage(v.px) * d.params.z * clip_coverage(v.pos);
}

@fragment
fn fs_paint_image_text(v: VOut) -> @location(0) vec4f {
  return picture(v.px) * textureSampleLevel(glyphs, samp, v.uv, 0.0).a * box_coverage(v.px) * d.params.z * clip_coverage(v.pos);
}
