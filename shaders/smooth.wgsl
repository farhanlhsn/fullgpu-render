// Cámara lenta suave: de dos fotogramas seguidos de un vídeo, hacia dónde se mueve cada trozo (flujo óptico) y cómo se vería la
// escena en un momento entre los dos. Lo usan el motor (smooth.rs) y el reproductor web (smooth.mjs), que encadenan las pasadas:
//   fs_half              los dos fotogramas, cada vez a la mitad; el flujo se calcula del más pequeño al más grande
//   fs_first, fs_next    el movimiento que mejor casa trozos de los dos, buscando en el más pequeño o a partir del nivel anterior
//   fs_median            quita los movimientos sueltos
//   fs_tensor, fs_edges, fs_solve (varias veces), fs_add    lo afina por debajo del píxel, liso donde no hay bordes (Brox et al., 2004)
//   fs_cut               si es otra escena y no hay movimiento que seguir
//   fs_meet, fs_calm     para el momento pedido, qué movimiento pasa por cada sitio y en cuál de los dos fotogramas se ve
//   fs_paint             la imagen
// Todos los movimientos van en píxeles de la textura en la que están guardados.
@group(0) @binding(0) var samp: sampler;
@group(0) @binding(1) var a: texture_2d<f32>;      // el fotograma del que sale el movimiento
@group(0) @binding(2) var b: texture_2d<f32>;      // aquel al que llega
@group(0) @binding(3) var flow: texture_2d<f32>;   // de a hacia b
@group(0) @binding(4) var other: texture_2d<f32>;  // de b hacia a; en fs_solve y fs_add, lo que hay que sumar a flow
@group(0) @binding(5) var tensor: texture_2d<f32>;
@group(0) @binding(6) var rest: texture_2d<f32>;
@group(0) @binding(7) var edges: texture_2d<f32>;
@group(0) @binding(8) var cut: texture_2d<f32>;
@group(0) @binding(9) var<uniform> phase: vec4f;   // x: el momento, de 0 (a) a 1 (b)

@vertex
fn vs_all(@builtin(vertex_index) i: u32) -> @builtin(position) vec4f {
  return vec4f(vec2f(f32(i & 1u), f32(i >> 1u)) * 4.0 - 1.0, 0.0, 1.0);
}

fn color(t: texture_2d<f32>, p: vec2f) -> vec4f {
  return textureSampleLevel(t, samp, p / vec2f(textureDimensions(t)), 0.0);
}

fn rgb(t: texture_2d<f32>, p: vec2f) -> vec3f {
  return color(t, p).rgb;
}

/// Un píxel; fuera de la textura, el del borde.
fn near(t: texture_2d<f32>, p: vec2i) -> vec4f {
  return textureLoad(t, clamp(p, vec2i(0), vec2i(textureDimensions(t)) - 1), 0);
}

fn inside(t: texture_2d<f32>, p: vec2f) -> f32 {
  return select(0.0, 1.0, all(p > vec2f(-0.5)) && all(p < vec2f(textureDimensions(t)) + 0.5));
}

@fragment
fn fs_copy(@builtin(position) at: vec4f) -> @location(0) vec4f {
  return near(a, vec2i(at.xy));
}

/// La mitad de grande, con un filtro de [1 3 3 1] en cada eje en cuatro lecturas.
@fragment
fn fs_half(@builtin(position) at: vec4f) -> @location(0) vec4f {
  let size = vec2f(textureDimensions(a));
  let p = at.xy * size / ceil(size / 2.0);
  var sum = vec4f(0.0);
  for (var i = 0; i < 4; i++) {
    sum += color(a, p + vec2f(f32(i & 1) - 0.5, f32(i >> 1u) - 0.5) * 1.5);
  }
  return sum / 4.0;
}

const AROUND = array<vec2f, 13>(vec2f(0, 0), vec2f(1, 0), vec2f(-1, 0), vec2f(0, 1), vec2f(0, -1), vec2f(1, 1), vec2f(-1, 1), vec2f(1, -1), vec2f(-1, -1), vec2f(2, 0), vec2f(-2, 0), vec2f(0, 2), vec2f(0, -2));

/// Lo que se diferencian dos trozos, uno en cada fotograma, sin contar casi un cambio de luz.
fn apart(p: vec2f, q: vec2f) -> f32 {
  var d: array<vec3f, 13>;
  var mean = vec3f(0.0);
  for (var i = 0; i < 13; i++) {
    d[i] = rgb(a, p + AROUND[i]) - rgb(b, q + AROUND[i]);
    mean += d[i] / 13.0;
  }
  var sum = 0.0;
  for (var i = 0; i < 13; i++) {
    sum += min(dot(abs(d[i] - mean * 0.7), vec3f(1.0)), 0.6);
  }
  return sum / 13.0 + 0.1 * (1.0 - inside(b, q));
}

const REACH = 4;

/// En el nivel más pequeño se prueban todos los movimientos de hasta REACH píxeles.
@fragment
fn fs_first(@builtin(position) at: vec4f) -> @location(0) vec4f {
  var best = vec2f(0.0);
  var least = apart(at.xy, at.xy);
  for (var y = -REACH; y <= REACH; y++) {
    for (var x = -REACH; x <= REACH; x++) {
      let v = vec2f(f32(x), f32(y));
      let cost = apart(at.xy, at.xy + v) + 0.004 * length(v);
      if (cost < least) {
        least = cost;
        best = v;
      }
    }
  }
  return vec4f(best, 0.0, 0.0);
}

/// En los demás, los que tenía alrededor el nivel anterior (`flow`), y quedarse quieto.
@fragment
fn fs_next(@builtin(position) at: vec4f) -> @location(0) vec4f {
  let small = vec2f(textureDimensions(flow));
  let k = vec2f(textureDimensions(a)) / small;
  let p = at.xy / k;
  var best = color(flow, p).xy * k;
  var least = apart(at.xy, at.xy + best) - 0.003;
  for (var i = 0; i < 9; i++) {
    let v = near(flow, vec2i(floor(p + AROUND[i] * 1.5))).xy * k;
    let cost = apart(at.xy, at.xy + v);
    if (cost < least) {
      least = cost;
      best = v;
    }
  }
  if (apart(at.xy, at.xy) + 0.004 < least) {
    best = vec2f(0.0);
  }
  return vec4f(best, 0.0, 0.0);
}

const SPAN = 2;

/// La mediana de los movimientos de alrededor, donde pesan más los del mismo color: así no redondea los bordes de las cosas.
@fragment
fn fs_median(@builtin(position) at: vec4f) -> @location(0) vec4f {
  let p = vec2i(at.xy);
  let c = near(a, p).rgb;
  var v: array<vec3f, 25>;
  var n = 0;
  for (var y = -SPAN; y <= SPAN; y++) {
    for (var x = -SPAN; x <= SPAN; x++) {
      let q = p + vec2i(x, y);
      let d = near(a, q).rgb - c;
      v[n] = vec3f(near(flow, q).xy, exp(-60.0 * dot(d, d) - 0.05 * f32(x * x + y * y)) + 0.001);
      n++;
    }
  }
  var best = v[12].xy;
  var least = 1e9;
  for (var i = 0; i < n; i++) {
    var sum = 0.0;
    for (var j = 0; j < n; j++) {
      sum += v[j].z * length(v[i].xy - v[j].xy);
    }
    if (sum < least) {
      least = sum;
      best = v[i].xy;
    }
  }
  return vec4f(best, 0.0, 0.0);
}

struct Tensor {
  @location(0) j: vec4f, // xx, xy, yy
  @location(1) c: vec4f, // xt, yt
};

fn slope(t: texture_2d<f32>, p: vec2f, d: vec2f) -> vec3f {
  return ((rgb(t, p + d) - rgb(t, p - d)) * 8.0 - (rgb(t, p + 2.0 * d) - rgb(t, p - 2.0 * d))) / 12.0;
}

const X = vec2f(1.0, 0.0);
const Y = vec2f(0.0, 1.0);

/// Lo que pide cada píxel cerca de `flow`: que ni su color ni su pendiente cambien al moverse.
@fragment
fn fs_tensor(@builtin(position) at: vec4f) -> Tensor {
  let p = at.xy;
  let q = p + textureLoad(flow, vec2i(p), 0).xy;
  var o: Tensor;
  if (any(q < vec2f(0.0)) || any(q > vec2f(textureDimensions(b)))) {
    return o;
  }
  let from_x = slope(a, p, X);
  let from_y = slope(a, p, Y);
  let to_x = slope(b, q, X);
  let to_y = slope(b, q, Y);
  let there = rgb(b, q);
  let ix = (from_x + to_x) * 0.5;
  let iy = (from_y + to_y) * 0.5;
  let it = there - rgb(a, p);
  let ixx = rgb(b, q + X) + rgb(b, q - X) - 2.0 * there;
  let iyy = rgb(b, q + Y) + rgb(b, q - Y) - 2.0 * there;
  let ixy = (rgb(b, q + X + Y) + rgb(b, q - X - Y) - rgb(b, q + X - Y) - rgb(b, q - X + Y)) * 0.25;
  let ixt = to_x - from_x;
  let iyt = to_y - from_y;
  // En cada canal cuenta lo lejos que queda, no lo fuerte que es su borde.
  let n = 1.0 / (ix * ix + iy * iy + 0.0002);
  let nx = 1.0 / (ixx * ixx + ixy * ixy + 0.0002);
  let ny = 1.0 / (ixy * ixy + iyy * iyy + 0.0002);
  // Y lo que queda muy lejos, menos: será algo que se tapa.
  let w = n / sqrt(dot(n, it * it) + 0.01);
  let g = 0.7 / sqrt(dot(nx, ixt * ixt) + dot(ny, iyt * iyt) + 0.01);
  o.j = vec4f(
    dot(w, ix * ix) + g * (dot(nx, ixx * ixx) + dot(ny, ixy * ixy)),
    dot(w, ix * iy) + g * (dot(nx, ixx * ixy) + dot(ny, ixy * iyy)),
    dot(w, iy * iy) + g * (dot(nx, ixy * ixy) + dot(ny, iyy * iyy)), 0.0);
  o.c = vec4f(
    dot(w, ix * it) + g * (dot(nx, ixx * ixt) + dot(ny, ixy * iyt)),
    dot(w, iy * it) + g * (dot(nx, ixy * ixt) + dot(ny, iyy * iyt)), 0.0, 0.0);
  return o;
}

/// Cuánto tira cada píxel del de su derecha y del de debajo: poco si entre los dos hay un borde o ya se mueven distinto.
@fragment
fn fs_edges(@builtin(position) at: vec4f) -> @location(0) vec4f {
  let p = vec2i(at.xy);
  let c = near(a, p).rgb;
  let v = near(flow, p).xy;
  var pull = vec2f(0.0);
  for (var i = 0; i < 2; i++) {
    let q = p + vec2i(1 - i, i);
    if (all(q < vec2i(textureDimensions(a)))) {
      let m = near(flow, q).xy - v;
      pull[i] = 0.045 * (exp(-12.0 * length(near(a, q).rgb - c)) + 0.02) / sqrt(dot(m, m) + 0.001);
    }
  }
  return vec4f(pull, 0.0, 0.0);
}

fn moved(p: vec2i) -> vec2f {
  return near(flow, p).xy + near(other, p).xy;
}

/// Una vuelta de Jacobi: el paso de cada píxel que mejor cumple lo suyo y se parece a sus cuatro vecinos.
@fragment
fn fs_solve(@builtin(position) at: vec4f) -> @location(0) vec4f {
  let p = vec2i(at.xy);
  let j = textureLoad(tensor, p, 0);
  let here = textureLoad(edges, p, 0).xy;
  let left = select(0.0, near(edges, p - vec2i(1, 0)).x, p.x > 0);
  let up = select(0.0, near(edges, p - vec2i(0, 1)).y, p.y > 0);
  let v = textureLoad(flow, p, 0).xy;
  let r = here.x * (moved(p + vec2i(1, 0)) - v) + here.y * (moved(p + vec2i(0, 1)) - v) + left * (moved(p - vec2i(1, 0)) - v) + up * (moved(p - vec2i(0, 1)) - v)
    - textureLoad(rest, p, 0).xy;
  let k = here.x + here.y + left + up + 1e-5;
  let m = vec2f(j.x, j.z) + k;
  return vec4f(vec2f(m.y * r.x - j.y * r.y, m.x * r.y - j.y * r.x) / (m.x * m.y - j.y * j.y), 0.0, 0.0);
}

/// Da el paso, de píxel y medio como mucho: más allá, lo de fs_tensor ya no vale.
@fragment
fn fs_add(@builtin(position) at: vec4f) -> @location(0) vec4f {
  let p = vec2i(at.xy);
  let d = textureLoad(other, p, 0).xy;
  return vec4f(textureLoad(flow, p, 0).xy + d * min(1.0, 1.5 / max(length(d), 1e-4)), 0.0, 0.0);
}

/// En una textura de un píxel, con el nivel más pequeño: 1 si ni siguiendo el movimiento se parecen. Medido con vídeos y fotos: dentro
/// de una escena sale como mucho 0,16 y entre dos distintas, 0,40 o más.
@fragment
fn fs_cut() -> @location(0) vec4f {
  let size = vec2i(textureDimensions(a));
  let n = f32(size.x * size.y);
  var mean = vec3f(0.0);
  for (var y = 0; y < size.y; y++) {
    for (var x = 0; x < size.x; x++) {
      mean += textureLoad(a, vec2i(x, y), 0).rgb / n;
    }
  }
  var bad = 0.0;
  var contrast = 0.0;
  for (var y = 0; y < size.y; y++) {
    for (var x = 0; x < size.x; x++) {
      let p = vec2f(f32(x), f32(y)) + 0.5;
      bad += apart(p, p + textureLoad(flow, vec2i(x, y), 0).xy) / n;
      contrast += dot(abs(textureLoad(a, vec2i(x, y), 0).rgb - mean), vec3f(1.0)) / n;
    }
  }
  return vec4f(select(0.0, 1.0, bad > 0.28 * max(contrast, 0.1)), 0.0, 0.0, 1.0);
}

/// El movimiento de `t` en el punto `p` de `a`, en píxeles de `a`.
fn motion(t: texture_2d<f32>, p: vec2f) -> vec2f {
  let k = vec2f(textureDimensions(a)) / vec2f(textureDimensions(t));
  return color(t, p / k).xy * k;
}

/// De dónde sale lo que, moviéndose según `t`, a la parte `much` del camino está en `p`.
fn whence(t: texture_2d<f32>, p: vec2f, much: f32) -> vec2f {
  var q = p;
  for (var i = 0; i < 6; i++) {
    q = p - much * motion(t, q);
  }
  return q;
}

/// Lo que se diferencian los dos fotogramas a los dos lados del movimiento `v` que pasa por `p`.
fn meets(p: vec2f, v: vec2f, k: vec2f) -> f32 {
  var sum = 0.0;
  for (var i = 0; i < 9; i++) {
    let q = p + AROUND[i] * 1.5 * k;
    sum += min(dot(abs(rgb(a, q - phase.x * v) - rgb(b, q + (1.0 - phase.x) * v)), vec3f(1.0)), 0.6);
  }
  return sum / 9.0;
}

/// Qué movimiento pasa por aquí en el momento pedido (xy), y cuánto se ve lo que trae en a (z) y en b (w). Hay dos candidatos: el
/// que llega desde a y el que llega desde b. Lo que al volver no acaba donde empezó se tapa o se destapa: solo está en uno.
@fragment
fn fs_meet(@builtin(position) at: vec4f) -> @location(0) vec4f {
  if (textureLoad(cut, vec2i(0), 0).x > 0.5) {
    return vec4f(0.0, 0.0, 1.0, 0.0);
  }
  let t = phase.x;
  let k = vec2f(textureDimensions(a)) / vec2f(textureDimensions(flow));
  let p = at.xy * k;
  let from_a = whence(flow, p, t);
  let va = motion(flow, from_a);
  let from_b = whence(other, p, 1.0 - t);
  let vb = motion(other, from_b);
  let lost_a = length(va + motion(other, from_a + va));
  let lost_b = length(vb + motion(flow, from_b + vb));
  let miss_a = length(from_a + t * va - p);
  let miss_b = length(from_b + (1.0 - t) * vb - p);
  let cost_a = meets(p, va, k) + 0.04 * min(miss_a, 4.0) + 0.01 * min(lost_a, 8.0);
  let cost_b = meets(p, -vb, k) + 0.04 * min(miss_b, 4.0) + 0.01 * min(lost_b, 8.0);
  if (cost_a <= cost_b) {
    return vec4f(va, 1.0, mix(exp(-0.5 * lost_a), 1.0, 0.02));
  }
  return vec4f(-vb, mix(exp(-0.5 * lost_b), 1.0, 0.02), 1.0);
}

/// Lo de fs_meet (en `flow`), sin movimientos sueltos.
@fragment
fn fs_calm(@builtin(position) at: vec4f) -> @location(0) vec4f {
  let p = vec2i(at.xy);
  var v: array<vec4f, 9>;
  var seen = vec2f(0.0);
  for (var i = 0; i < 9; i++) {
    v[i] = near(flow, p + vec2i(AROUND[i]));
    seen += v[i].zw / 9.0;
  }
  var best = v[0].xy;
  var least = 1e9;
  for (var i = 0; i < 9; i++) {
    var sum = 0.0;
    for (var j = 0; j < 9; j++) {
      sum += length(v[i].xy - v[j].xy);
    }
    if (sum < least) {
      least = sum;
      best = v[i].xy;
    }
  }
  return vec4f(best, seen);
}

/// La imagen. Se mezclan los colores a los que llevan los cuatro movimientos de alrededor, y no los movimientos: en el borde de algo
/// que pasa por delante, el de en medio no es de nadie.
@fragment
fn fs_paint(@builtin(position) at: vec4f) -> @location(0) vec4f {
  let t = phase.x;
  let p = at.xy;
  let q = p / vec2f(textureDimensions(a)) * vec2f(textureDimensions(flow)) - 0.5;
  let f = fract(q);
  var sum = vec4f(0.0);
  for (var i = 0; i < 4; i++) {
    let c = vec2f(f32(i & 1), f32(i >> 1u));
    let m = near(flow, vec2i(floor(q) + c));
    let pa = p - t * m.xy;
    let pb = p + (1.0 - t) * m.xy;
    let wa = (1.0 - t) * m.z * inside(a, pa) + 1e-4;
    let wb = t * m.w * inside(b, pb) + 1e-4;
    let u = mix(1.0 - f, f, c);
    sum += u.x * u.y * (color(a, pa) * wa + color(b, pb) * wb) / (wa + wb);
  }
  return sum;
}
