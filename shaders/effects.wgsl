// Filtros y mezclas de capas de la variante Rust: va detrás de compose.wgsl, del que usa los uniformes, `vs` y la cobertura.

// Segunda textura: lo que hay detrás (fs_blend), la sombra ya difuminada (fs_shadow) o lo que deja ver la capa (fs_matte).
@group(0) @binding(3) var under: texture_2d<f32>;

// En una salida HDR hay colores que pasan de 1 (más claros que el blanco) o bajan de 0 (los que no caben en BT.709): no se recortan.
override hdr: bool = false;

fn kept_in(c: vec3f) -> vec3f {
  if (hdr) {
    return c;
  }
  return clamp(c, vec3f(0.0), vec3f(1.0));
}

// Color de la capa, también si un grupo la deforma (ver taps).
fn layer_color(v: VOut) -> vec4f {
  if (d.mat[0].w != 1.0) {
    return textureSampleLevel(img, samp, video_uv(v.uv), 0.0);
  }
  let n = taps(v.px, vec2f(textureDimensions(img)) * d.color2.zw);
  var sum = vec4f(0.0);
  for (var i = 0; i < n.x * n.y; i++) {
    sum += textureSampleLevel(img, samp, video_uv(v.uv + tap(v.px, n, i)), 0.0);
  }
  return sum / f32(n.x * n.y);
}

@fragment
fn fs_warped(v: VOut) -> @location(0) vec4f {
  return layer_color(v) * d.params.z * mask_opacity(v.pos, v.px) * clip_coverage(v.pos);
}

// Copia de lo pintado en un destino, reflejado en los bordes de d.rect (x0, y0, x1, y1): d.color es el punto del lienzo que
// cae en la esquina de la copia y en la del destino.
@fragment
fn fs_grab(v: VOut) -> @location(0) vec4f {
  let size = max(d.rect.zw - d.rect.xy, vec2f(1.0));
  let q = v.pos.xy + d.color.xy - d.rect.xy;
  let p = size - abs(q - 2.0 * size * floor(q / (2.0 * size)) - size) + d.rect.xy;
  return textureLoad(img, vec2i(floor(p - d.color.zw)), 0);
}

// Lo de detrás ya filtrado, dentro del rectángulo redondeado (con un radio por esquina, si d.extra.x es 1): d.color es la
// parte del lienzo que cubre la textura.
@fragment
fn fs_backdrop(v: VOut) -> @location(0) vec4f {
  let uv = (v.pos.xy + d.canvas.zw - d.color.xy) / d.color.zw * d.color2.zw;
  var shape = 0.0;
  if (d.extra.x > 0.5) {
    shape = inside(sd_corners(v.px, d.rect));
  } else {
    shape = coverage(v.px);
  }
  return textureSampleLevel(img, samp, uv, 0.0) * d.params.z * shape * clip_coverage(v.pos);
}

// Matrices de color seguidas (d.params.x; las filas de cada una, en d.points), sobre el color sin premultiplicar.
@fragment
fn fs_color(v: VOut) -> @location(0) vec4f {
  let s = textureSampleLevel(img, samp, video_uv(v.uv), 0.0);
  var c = vec4f(kept_in(s.rgb / max(s.a, 1e-5)), 1.0);
  for (var i = 0; i < i32(d.params.x); i++) {
    c = vec4f(kept_in(vec3f(dot(d.points[i * 3], c), dot(d.points[i * 3 + 1], c), dot(d.points[i * 3 + 2], c))), 1.0);
  }
  return vec4f(c.rgb * s.a, s.a);
}

// La capa (a d.params.z de opacidad) sobre su sombra: d.rect es el desplazamiento, en partes del quad, y lo que ocupa la
// sombra de su textura.
@fragment
fn fs_shadow(v: VOut) -> @location(0) vec4f {
  let s = textureSampleLevel(img, samp, video_uv(v.uv), 0.0) * d.params.z;
  let a = textureSampleLevel(under, samp, (v.uv - d.rect.xy) * d.rect.zw, 0.0).a * d.params.z * d.color.a;
  return s + vec4f(d.color.rgb * a, a) * (1.0 - s.a);
}

// La capa donde la deja ver otra, que ocupa d.rect.zw de su textura: por su alfa o, si d.params.x es 1, por lo clara que es
// (`mask-mode: luminance`). Si d.params.y es 1, al revés.
@fragment
fn fs_matte(v: VOut) -> @location(0) vec4f {
  let m = textureSampleLevel(under, samp, v.uv * d.rect.zw, 0.0);
  let open = clamp(select(m.a, dot(m.rgb, vec3f(0.2126, 0.7152, 0.0722)), d.params.x > 0.5), 0.0, 1.0);
  return textureSampleLevel(img, samp, video_uv(v.uv), 0.0) * select(open, 1.0 - open, d.params.y > 0.5);
}

fn lum(c: vec3f) -> f32 {
  return dot(c, vec3f(0.3, 0.59, 0.11));
}

fn sat(c: vec3f) -> f32 {
  return max(c.r, max(c.g, c.b)) - min(c.r, min(c.g, c.b));
}

// `c` con la luminosidad `l`, sin salirse de [0, 1].
fn set_lum(c: vec3f, l: f32) -> vec3f {
  let r = c + (l - lum(c));
  let lo = min(r.r, min(r.g, r.b));
  let hi = max(r.r, max(r.g, r.b));
  var o = r;
  if (lo < 0.0) {
    o = l + (o - l) * l / max(l - lo, 1e-6);
  }
  if (hi > 1.0) {
    o = l + (o - l) * (1.0 - l) / max(hi - l, 1e-6);
  }
  return o;
}

fn set_sat(c: vec3f, s: f32) -> vec3f {
  let lo = min(c.r, min(c.g, c.b));
  let range = sat(c);
  return select(vec3f(0.0), (c - lo) * s / max(range, 1e-6), range > 0.0);
}

// B(cb, cs) de la especificación (Compositing and Blending), con los modos numerados como layout::Blend.
fn blended(mode: i32, b: vec3f, s: vec3f) -> vec3f {
  let one = vec3f(1.0);
  switch (mode) {
    case 1: { return b * s; }
    case 2: { return b + s - b * s; }
    case 3: { return blended_hard(s, b); }
    case 4: { return min(b, s); }
    case 5: { return max(b, s); }
    case 6: { return select(min(one, b / max(one - s, vec3f(1e-6))), vec3f(0.0), b <= vec3f(0.0)); }
    case 7: { return select(one - min(one, (one - b) / max(s, vec3f(1e-6))), one, b >= one); }
    case 8: { return blended_hard(b, s); }
    case 9: {
      let dark = b - (one - 2.0 * s) * b * (one - b);
      let root = select(sqrt(b), ((16.0 * b - 12.0) * b + 4.0) * b, b <= vec3f(0.25));
      return select(b + (2.0 * s - one) * (root - b), dark, s <= vec3f(0.5));
    }
    case 10: { return abs(b - s); }
    case 11: { return b + s - 2.0 * b * s; }
    case 12: { return set_lum(set_sat(s, sat(b)), lum(b)); }
    case 13: { return set_lum(set_sat(b, sat(s)), lum(b)); }
    case 14: { return set_lum(s, lum(b)); }
    case 15: { return set_lum(b, lum(s)); }
    default: { return s; }
  }
}

fn blended_hard(b: vec3f, s: vec3f) -> vec3f {
  return select(b + (2.0 * s - 1.0) - b * (2.0 * s - 1.0), b * 2.0 * s, s <= vec3f(0.5));
}

// Hasta dónde llega una suma: el blanco o, en HDR, lo que ya fuera más claro que él.
fn brightest(s: vec4f, b: vec4f) -> vec3f {
  return select(vec3f(1.0), max(vec3f(1.0), max(s.rgb, b.rgb)), hdr);
}

// Capa mezclada con lo que hay detrás (`under`, cuya esquina cae en el píxel d.params.xy del destino) en el modo d.params.w.
// Lo que sale se pinta encima con el alfa de siempre, que pone el (1 - as) * ab * cb de la fórmula.
@fragment
fn fs_blend(v: VOut) -> @location(0) vec4f {
  let s = layer_color(v) * d.params.z * mask_opacity(v.pos, v.px) * clip_coverage(v.pos);
  let b = textureLoad(under, vec2i(floor(v.pos.xy - d.params.xy)), 0);
  let mode = i32(d.params.w);
  if (mode == 17) { // plus-lighter en un lienzo que no se recorta solo: sustituye a lo que había
    return min(s + b, vec4f(brightest(s, b), 1.0));
  }
  if (mode == 16) {
    return vec4f(min(s.rgb + s.a * b.rgb, brightest(s, b)), s.a);
  }
  if (mode == 2 && hdr) { // screen: nunca oscurece, así que donde uno de los dos pasa del blanco se queda el más claro
    let over = max(s.rgb / max(s.a, 1e-5), vec3f(0.0));
    let below = max(b.rgb / max(b.a, 1e-5), vec3f(0.0));
    let both = select(over + below - over * below, max(over, below), max(over, below) > vec3f(1.0));
    return vec4f(s.rgb * (1.0 - b.a) + s.a * b.a * both, s.a);
  }
  let cs = clamp(s.rgb / max(s.a, 1e-5), vec3f(0.0), vec3f(1.0));
  let cb = clamp(b.rgb / max(b.a, 1e-5), vec3f(0.0), vec3f(1.0));
  return vec4f(s.rgb * (1.0 - b.a) + s.a * b.a * blended(mode, cb, cs), s.a);
}
