// Prepara un fotograma de vídeo que la composición no sabe leer tal cual (otra matriz, HDR, colores BT.2020, girado): lo deja
// derecho y en RGB premultiplicado (develop.rs).
struct Source {
  rgb: array<vec4f, 3>,    // filas de la matriz YUV -> RGB, con su desplazamiento
  narrow: array<vec4f, 3>, // filas de la matriz de los colores de la fuente a los de BT.709, en luz lineal
  turn: vec4f,             // de lo que se ve a lo guardado, desde el centro
  kind: vec4f,             // x: 0 SDR, 1 PQ, 2 HLG; y: 1 si llega en RGBA o, en planos, con U y V a la mitad de ancho; z: 1 si hay que
                           // pasar por luz lineal, y 2 si, además, se conserva lo que no cabe en SDR; w: lo que vale el byte bajo en `planes`
};
@group(0) @binding(0) var<uniform> s: Source;
@group(0) @binding(1) var samp: sampler;
@group(0) @binding(2) var tex_y: texture_2d<f32>; // o el RGBA entero
@group(0) @binding(3) var tex_uv: texture_2d<f32>;
@group(0) @binding(4) var planes: texture_2d_array<f32>; // Y, U y V; con más de 8 bits, el byte bajo en r y el alto en g

struct VOut {
  @builtin(position) pos: vec4f,
  @location(0) uv: vec2f,
};

@vertex
fn vs_source(@builtin(vertex_index) i: u32) -> VOut {
  let p = vec2f(f32(i & 1u), f32(i >> 1u)) * 2.0;
  var o: VOut;
  o.pos = vec4f(p.x * 2.0 - 1.0, 1.0 - p.y * 2.0, 0.0, 1.0);
  o.uv = p;
  return o;
}

fn rows(m: array<vec4f, 3>, v: vec3f) -> vec3f {
  let p = vec4f(v, 1.0);
  return vec3f(dot(m[0], p), dot(m[1], p), dot(m[2], p));
}

// Luz de pantalla de BT.2100, con 1 = 203 nits, el blanco de un vídeo SDR (BT.2408).
fn pq(e: vec3f) -> vec3f {
  let p = pow(clamp(e, vec3f(0.0), vec3f(1.0)), vec3f(32.0 / 2523.0));
  let l = max(p - 0.8359375, vec3f(0.0)) / (18.8515625 - 18.6875 * p);
  return pow(l, vec3f(16384.0 / 2610.0)) * (10000.0 / 203.0);
}

fn hlg(e: vec3f) -> vec3f {
  let v = clamp(e, vec3f(0.0), vec3f(1.0));
  let scene = select((exp((v - 0.55991073) / 0.17883277) + 0.28466892) / 12.0, v * v / 3.0, v <= vec3f(0.5));
  // Pantalla de 1000 nits: gamma 1.2 sobre la luma.
  return scene * pow(max(dot(scene, vec3f(0.2627, 0.6780, 0.0593)), 1e-6), 0.2) * (1000.0 / 203.0);
}

// HDR a SDR como lo hace Chrome: baja la luz a la mitad y, desde el blanco SDR, comprime hasta 1000 nits con una curva suave
// (una Bézier de (1, k) a (PEAK, 1), ajustada a lo que sale de Chrome). Se aplica al canal más alto, para no cambiar el tono.
const PEAK = 5.2;
const BEND = 1.72;
const SLOPE = 0.49;
fn dim(l: vec3f) -> vec3f {
  let x = max(l.r, max(l.g, l.b));
  if (x <= 1.0) {
    return l * SLOPE;
  }
  if (x >= PEAK) {
    return l / x;
  }
  let a = 1.0 - 2.0 * BEND + PEAK;
  let b = 2.0 * (BEND - 1.0);
  let t = (sqrt(b * b + 4.0 * a * (x - 1.0)) - b) / (2.0 * a);
  let u = 1.0 - t;
  return l / x * (u * u * SLOPE + 2.0 * t * u * SLOPE * BEND + t * t);
}

fn srgb(l: vec3f) -> vec3f {
  return select(1.055 * pow(max(l, vec3f(0.0031308)), vec3f(1.0 / 2.4)) - 0.055, l * 12.92, l <= vec3f(0.0031308));
}

// Curva de cámara de BT.709 y BT.2020, y su inversa.
fn linear(e: vec3f) -> vec3f {
  return select(pow((max(e, vec3f(0.081)) + 0.099) / 1.099, vec3f(1.0 / 0.45)), e / 4.5, e < vec3f(0.081));
}

fn camera(l: vec3f) -> vec3f {
  return select(1.099 * pow(max(l, vec3f(0.018)), vec3f(0.45)) - 0.099, l * 4.5, l < vec3f(0.018));
}

// Las mismas curvas también para lo que no cabe en SDR: más luz que el blanco (más de 1) y colores más vivos (menos de 0).
fn srgb_wide(l: vec3f) -> vec3f {
  return sign(l) * srgb(abs(l));
}

/// Dónde está guardado lo que se ve en `uv`.
fn stored(uv: vec2f) -> vec2f {
  let p = uv - vec2f(0.5);
  return vec2f(dot(s.turn.xy, p), dot(s.turn.zw, p)) + vec2f(0.5);
}

/// De YUV al color de la pantalla.
fn shown(yuv: vec3f) -> vec4f {
  var rgb = clamp(rows(s.rgb, yuv), vec3f(0.0), vec3f(1.0));
  if (s.kind.z > 1.5) {
    if (s.kind.x > 1.5) {
      rgb = srgb_wide(rows(s.narrow, hlg(rgb)));
    } else if (s.kind.x > 0.5) {
      rgb = srgb_wide(rows(s.narrow, pq(rgb)));
    } else {
      let l = rows(s.narrow, linear(rgb));
      rgb = sign(l) * camera(abs(l));
    }
  } else if (s.kind.z > 0.5) {
    if (s.kind.x > 1.5) {
      rgb = srgb(clamp(rows(s.narrow, dim(hlg(rgb))), vec3f(0.0), vec3f(1.0)));
    } else if (s.kind.x > 0.5) {
      rgb = srgb(clamp(rows(s.narrow, dim(pq(rgb))), vec3f(0.0), vec3f(1.0)));
    } else {
      rgb = camera(clamp(rows(s.narrow, linear(rgb)), vec3f(0.0), vec3f(1.0)));
    }
  }
  return vec4f(rgb, 1.0);
}

@fragment
fn fs_source(v: VOut) -> @location(0) vec4f {
  let uv = stored(v.uv);
  let y = textureSample(tex_y, samp, uv);
  let c = textureSample(tex_uv, samp, uv).rg;
  if (s.kind.y > 0.5) {
    return y;
  }
  return shown(vec3f(y.r, c));
}

/// Un vídeo con un color para cada píxel, o para cada dos de una fila, que lo repiten. Se lee sin interpolar: sale al mismo tamaño.
@fragment
fn fs_planes(v: VOut) -> @location(0) vec4f {
  let at = vec2i(stored(v.uv) * vec2f(textureDimensions(planes)));
  let color = vec2i(at.x / (1 + i32(s.kind.y)), at.y);
  let read = mat3x2f(textureLoad(planes, at, 0, 0).rg, textureLoad(planes, color, 1, 0).rg, textureLoad(planes, color, 2, 0).rg);
  return shown(vec2f(s.kind.w, 1.0) * read);
}
