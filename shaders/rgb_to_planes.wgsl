// Rust/wgpu: pasa el lienzo a un plano de cualquiera de los formatos de native/src/pixels.rs (8 o 10 bits, con o sin
// submuestreo de color, con alfa o RGBA). El NV12 BT.709 de siempre sale de rgb_to_nv12.wgsl.
// El lienzo va en alfa premultiplicado; los archivos con transparencia guardan el color sin premultiplicar.
@group(0) @binding(0) var src: texture_2d<f32>;

override part: u32 = 0;      // 0 Y, 1 U, 2 V, 3 U y V juntos, 4 alfa, 5 RGBA
override dx: u32 = 1;        // píxeles del lienzo por muestra, a lo ancho y a lo alto
override dy: u32 = 1;
override bits: u32 = 8;
override lift: u32 = 0;      // bits a la izquierda (P010 y los de 16 bits de NVENC los quieren arriba)
override matrix: u32 = 0;    // 0 BT.709 limitado, 1 BT.2020 limitado, 2 BT.601 completo (JPEG), 3 BT.2100 PQ, 4 BT.2100 HLG
override straight: bool = false; // con alfa: quita el premultiplicado

@vertex
fn vs_full(@builtin(vertex_index) i: u32) -> @builtin(position) vec4f {
  var p = array<vec2f, 3>(vec2f(-1.0, -1.0), vec2f(3.0, -1.0), vec2f(-1.0, 3.0));
  return vec4f(p[i], 0.0, 1.0);
}

const TO_2020 = mat3x3f(
  vec3f(0.627403896, 0.069097289, 0.016391439),
  vec3f(0.329283038, 0.919540395, 0.088013308),
  vec3f(0.043313066, 0.011362316, 0.895595253),
);

fn linear(c: vec3f) -> vec3f {
  return select(pow((c + 0.099) / 1.099, vec3f(1.0 / 0.45)), c / 4.5, c < vec3f(0.081));
}

fn curve(c: vec3f) -> vec3f {
  return select(1.099 * pow(max(c, vec3f(1e-6)), vec3f(0.45)) - 0.099, c * 4.5, c < vec3f(0.018));
}

/// Un color del lienzo en HDR. El lienzo va en sRGB, con más de 1 lo que es más claro que el blanco y menos de 0 los colores que no caben en
/// BT.709; el blanco es de 203 nits (BT.2408).
fn bright(c: vec3f) -> vec3f {
  let v = abs(c);
  let light = sign(c) * select(pow((v + 0.055) / 1.055, vec3f(2.4)), v / 12.92, v <= vec3f(0.04045));
  let nits = max(TO_2020 * light, vec3f(0.0)) * 203.0;
  if (matrix == 3u) {
    let l = pow(min(nits / 10000.0, vec3f(1.0)), vec3f(2610.0 / 16384.0));
    return pow((0.8359375 + 18.8515625 * l) / (1.0 + 18.6875 * l), vec3f(2523.0 / 32.0));
  }
  // De la luz de una pantalla de 1000 nits a la de la escena: al revés que en source.wgsl.
  let shown = nits / 1000.0;
  let scene = min(shown * pow(max(dot(shown, vec3f(0.2627, 0.678, 0.0593)), 1e-6), -0.2 / 1.2), vec3f(1.0));
  return select(0.17883277 * log(max(12.0 * scene - 0.28466892, vec3f(1e-6))) + 0.55991073, sqrt(3.0 * scene), scene <= vec3f(1.0 / 12.0));
}

/// Media de los píxeles de una muestra (en un borde impar se repite el último), sin premultiplicar si hace falta.
fn sample_at(at: vec2u) -> vec4f {
  let last = textureDimensions(src) - 1u;
  var sum = vec4f(0.0);
  for (var y = 0u; y < dy; y++) {
    for (var x = 0u; x < dx; x++) {
      var c = textureLoad(src, min(at * vec2u(dx, dy) + vec2u(x, y), last), 0);
      if (matrix >= 3u) {
        // La media, de lo que se guarda: la de una luz muy fuerte con algo oscuro tiraría toda a la fuerte.
        c = vec4f(bright(c.rgb / max(c.a, 1e-6)) * c.a, c.a);
      }
      sum += c;
    }
  }
  sum /= f32(dx * dy);
  if (straight) {
    return vec4f(select(vec3f(0.0), clamp(sum.rgb / max(sum.a, 1e-6), vec3f(0.0), vec3f(1.0)), sum.a > 0.0), sum.a);
  }
  return sum;
}

fn code(v: vec4f) -> vec4u {
  let top = f32((1u << bits) - 1u);
  return vec4u(clamp(floor(v + 0.5), vec4f(0.0), vec4f(top))) << vec4u(lift);
}

@fragment
fn fs_plane(@builtin(position) pos: vec4f) -> @location(0) vec4u {
  let c = sample_at(vec2u(pos.xy));
  let top = f32((1u << bits) - 1u);
  if (part == 5u) {
    return code(c * top);
  }
  if (part == 4u) {
    return code(vec4f(c.a * top));
  }
  var rgb = c.rgb;
  var k = vec3f(0.2126, 0.7152, 0.0722);
  if (matrix == 1u) {
    k = vec3f(0.2627, 0.678, 0.0593);
    rgb = curve(TO_2020 * linear(rgb));
  } else if (matrix == 2u) {
    k = vec3f(0.299, 0.587, 0.114);
  } else if (matrix >= 3u) {
    k = vec3f(0.2627, 0.678, 0.0593); // sample_at ya lo ha puesto en su curva
  }
  let y = dot(rgb, k);
  let uv = vec2f((rgb.b - y) / (2.0 * (1.0 - k.b)), (rgb.r - y) / (2.0 * (1.0 - k.r)));
  let unit = f32(1u << (bits - 8u));
  let full = matrix == 2u;
  let luma = select((16.0 + 219.0 * y) * unit, y * top, full);
  let chroma = select((vec2f(128.0) + 224.0 * uv) * unit, vec2f(128.0) * unit + uv * top, full);
  switch (part) {
    case 0u: { return code(vec4f(luma)); }
    case 1u: { return code(vec4f(chroma.x)); }
    case 2u: { return code(vec4f(chroma.y)); }
    default: { return code(vec4f(chroma, 0.0, 0.0)); }
  }
}
