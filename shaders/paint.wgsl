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
  mode: vec4f,     // 0 relleno, 1 borde, 2 sombra, 3 sombra interior o 4 relleno que lleva encima el borde descrito; clase de relleno (0 liso, 1 lineal, 2 radial, 3 cónico); paradas; 1 si se repite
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

// Punto visto desde el centro del arco de la esquina i, hacia fuera; dentro de ella si los dos son positivos.
fn from_arc(q: vec2f, half: vec2f, c: vec2f, i: i32) -> vec2f {
  let side = vec2f(select(1.0, -1.0, i == 0 || i == 3), select(1.0, -1.0, i < 2));
  return q * side - half + c;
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
  // Dos esquinas opuestas grandes se pisan: manda la que más recorta.
  var sd = -1e9;
  for (var i = 0; i < 4; i++) {
    let c = vec2f(rx[i], ry[i]);
    let e = from_arc(q, half, c, i);
    if (e.x > 0.0 && e.y > 0.0 && c.x > 0.0 && c.y > 0.0) {
      sd = max(sd, sd_corner(e, c));
    }
  }
  if (sd > -1e8) {
    return sd;
  }
  let a = abs(q) - half;
  return length(max(a, vec2f(0.0))) + min(max(a.x, a.y), 0.0);
}

// Lo que mide un píxel de pantalla al cruzar el borde del que `sd` es la distancia, en las coordenadas de lo dibujado (1 si
// solo gira).
fn grain(sd: f32) -> f32 {
  if (d.mat[0].w != 1.0) {
    return 1.0;
  }
  return max(length(vec2f(dpdx(sd), dpdy(sd))), 1e-6);
}

fn soft(sd: f32) -> f32 {
  return 1.0 - smoothstep(-0.5, 0.5, sd / grain(sd));
}

// Lo que mide un píxel de pantalla en cada eje.
fn grid(px: vec2f) -> vec2f {
  return vec2f(pixel(px, vec2f(1.0, 0.0)), pixel(px, vec2f(0.0, 1.0)));
}

// Cuánto se mete el lado de la caja por una esquina, a `y` px de su borde de arriba o de abajo.
fn inset_at(y: f32, c: vec2f) -> f32 {
  let k = max(c.y - y, 0.0) / max(c.y, 1e-6);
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
    let above = half.y + y;
    let below = half.y - y;
    let left = half.x - max(inset_at(above, vec2f(rx.x, ry.x)), inset_at(below, vec2f(rx.w, ry.w)));
    let right = half.x - max(inset_at(above, vec2f(rx.y, ry.y)), inset_at(below, vec2f(rx.z, ry.z)));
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

// Parte del píxel (que mide `unit`) que cae dentro de un tramo de 0 a `size`; una baldosa pegada a la siguiente no tiene borde.
fn along(q: f32, size: f32, step: f32, unit: f32) -> f32 {
  return select(clamp(min(q, size - q) / unit + 0.5, 0.0, 1.0), 1.0, step > 0.0 && step <= size + 1e-3);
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
  let unit = grid(px);
  return gradient(q) * along(q.x, p.tile.z, p.step.x, unit.x) * along(q.y, p.tile.w, p.step.y, unit.y);
}

// Color del fondo sacado de la textura de una imagen.
fn picture_at(px: vec2f, unit: vec2f, lod: f32) -> vec4f {
  let q = in_tile(px) - p.art.xy;
  let seam = select(vec2f(0.0), p.step.xy, p.art.zw >= p.tile.zw - vec2f(1e-3));
  let inside = along(q.x, p.art.z, seam.x, unit.x) * along(q.y, p.art.w, seam.y, unit.y);
  return textureSampleLevel(img, samp, q / max(p.art.zw, vec2f(1e-3)), lod) * inside;
}

fn picture(px: vec2f) -> vec4f {
  let unit = grid(px);
  let each = vec2f(textureDimensions(img)) / max(p.art.zw, vec2f(1e-3)); // texels por px de la caja
  let flat_lod = level_at(px * each);
  if (d.mat[0].w != 1.0) {
    return picture_at(px, unit, flat_lod);
  }
  let size = each * d.quad.zw;
  let step = texels(px, size);
  let lod = min(level(min(step.x, step.y)), f32(textureNumLevels(img) - 1u));
  let n = taps(px, size / exp2(lod));
  var sum = vec4f(0.0);
  for (var i = 0; i < n.x * n.y; i++) {
    sum += picture_at(px + tap(px, n, i) * d.quad.zw, unit, lod);
  }
  return sum / f32(n.x * n.y);
}

// Tinta del texto que cubre el quad.
fn glyph(v: VOut) -> f32 {
  if (d.mat[0].w != 1.0) {
    return textureSampleLevel(glyphs, samp, v.uv, 0.0).a;
  }
  let n = taps(v.px, vec2f(textureDimensions(glyphs)));
  var sum = 0.0;
  for (var i = 0; i < n.x * n.y; i++) {
    sum += textureSampleLevel(glyphs, samp, v.uv + tap(v.px, n, i), 0.0).a;
  }
  return sum / f32(n.x * n.y);
}

fn box_coverage(px: vec2f) -> f32 {
  let outer = soft(sd_box(px, d.rect, p.radii_x, p.radii_y));
  // Con homografía, `border` mira cuánto cambia de un píxel al de al lado: tienen que llegar todos.
  if (p.mode.x < 3.5 || (d.mat[0].w != 1.0 && (outer <= 0.0 || outer >= 1.0))) {
    return outer * thin(px, d.rect);
  }
  return under_border(outer, border(px).a) * thin(px, d.rect);
}

// Parte de un trazo a rayas (o a puntos) de ancho w que cubre el punto a `s` px de su principio y a `n` de su eje. Un píxel
// de pantalla mide `unit`.
fn dash(s: f32, n: f32, w: f32, style: f32, on: f32, period: f32, unit: f32) -> f32 {
  let m = s - floor(s / period) * period;
  if (style > 1.5) {
    let near = min(m, period - m);
    return clamp(0.5 - (length(vec2f(near, n)) - w * 0.5) / unit, 0.0, 1.0);
  }
  return clamp(min(m, on - m) / unit + 0.5, 0.0, 1.0);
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
  let from_top = top + arcs.y;
  let from_right = from_top + right + arcs.z;
  let from_bottom = from_right + bottom + arcs.w;
  for (var i = 0; i < 4; i++) {
    let c = vec2f(rx[i], ry[i]);
    let e = from_arc(q, half, c, i);
    if (e.x > 0.0 && e.y > 0.0) {
      let k = atan2(e.y * c.x, e.x * c.y) / (TAU / 4.0); // 0 en el lado vertical, 1 en el horizontal
      switch (i) {
        case 0: { return from_bottom + left + arcs.x * k; }
        case 1: { return top + arcs.y * (1.0 - k); }
        case 2: { return from_top + right + arcs.z * k; }
        default: { return from_right + bottom + arcs.w * (1.0 - k); }
      }
    }
  }
  let gap = half - abs(q);
  if (gap.y < gap.x) {
    return select(from_right + (r.x + r.z - rx.z - px.x), px.x - r.x - rx.x, q.y < 0.0);
  }
  return select(from_bottom + (r.y + r.w - ry.w - px.y), from_top + (px.y - r.y - ry.y), q.x >= 0.0);
}

// Borde: el anillo entre la forma y su interior, con el color y el estilo del lado en el que cae cada punto.
fn border(px: vec2f) -> vec4f {
  let far = sd_box(px, d.rect, p.radii_x, p.radii_y);
  let outer = soft(far);
  let round = any(p.radii_x > vec4f(0.0));
  let has_hole = min(p.hole.z, p.hole.w) > 0.0;
  let inner = select(0.0, soft(sd_box(px, p.hole, p.hole_x, p.hole_y)), has_hole);
  let ring = clamp(outer - inner, 0.0, 1.0);
  let q = px - d.rect.xy;
  let depth = vec4f(q.y, d.rect.z - q.x, d.rect.w - q.y, q.x);
  let unit = grid(px);
  let mean = (unit.x + unit.y) * 0.5;
  if (p.ring.y > 0.0) {
    let w = p.widths.x;
    let mid = vec4f(d.rect.xy + vec2f(w * 0.5), d.rect.zw - vec2f(w));
    let rx = max(p.radii_x - vec4f(w * 0.5), vec4f(0.0));
    let ry = max(p.radii_y - vec4f(w * 0.5), vec4f(0.0));
    let c = dash(around(px, mid, rx, ry), sd_box(px, mid, rx, ry), w, p.styles.x, p.ring.x, p.ring.y, mean);
    // El color, el del lado que tiene más cerca su orilla.
    var side = 0;
    for (var i = 1; i < 4; i++) {
      side = select(side, i, depth[i] < depth[side]);
    }
    return p.sides[side] * c * select(ring, 1.0, p.styles.x > 1.5);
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
    let across = select(unit.x, unit.y, i % 2 == 0);
    if (style > 0.5 && style < 2.5) {
      // Cada lado es una línea de esquina a esquina: en ellas se ven los dos.
      let s = select(q.y, q.x, i % 2 == 0) - select(0.0, w * 0.5, style > 1.5);
      let c = dash(s, depth[i] - w * 0.5, w, style, p.dashes[i].x, p.dashes[i].y, select(unit.y, unit.x, i % 2 == 0));
      let strip = select(clamp(min(depth[i], w - depth[i]) / across + 0.5, 0.0, 1.0), 1.0, style > 1.5) * outer;
      let one = p.sides[i] * c * strip;
      out = one + out * (1.0 - one.a);
      continue;
    }
    var mine = 1.0;
    for (var j = 0; j < 4; j++) {
      if (j != i && p.widths[j] > 0.0) {
        mine *= clamp(0.5 + (share[j] - share[i]) / length(vec2f(1.0 / w, 1.0 / p.widths[j])) / mean, 0.0, 1.0);
      }
    }
    if (style > 2.5) {
      // Doble: el tercio de fuera y el de dentro.
      let third = max(w / 3.0, 1.0);
      // Con esquinas redondas se cuenta desde la curva de fuera y desde la de dentro.
      let band = select(vec2f(depth[i], w - depth[i]), vec2f(-far, sd_box(px, p.hole, p.hole_x, p.hole_y)), round && has_hole);
      mine *= clamp((third - min(band.x, band.y)) / across + 0.5, 0.0, 1.0);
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
  return plain(v.px) * glyph(v) * box_coverage(v.px) * d.params.z * clip_coverage(v.pos);
}

@fragment
fn fs_paint_image_text(v: VOut) -> @location(0) vec4f {
  return picture(v.px) * glyph(v) * box_coverage(v.px) * d.params.z * clip_coverage(v.pos);
}
