// Transiciones entre dos escenas ya pintadas (Draw::Transition): va detrás de compose.wgsl, del que usa los uniformes y `vs`.
//
// Todas menos tr_zoom_blur son versiones en WGSL de efectos de GL Transitions (https://github.com/gl-transitions/gl-transitions):
//   dissolve de hjm1fb, LinearBlur, ripple y swap de gre, crosswarp de Eke Péter, CrossZoom de rectalogic (adaptado por gre),
//   DreamyZoom de Zeh Fernando, BookFlip de hong y FilmBurn de Anastasia Dunbar.
//
// MIT License. Copyright (c) 2017-present gl-transitions contributors
// Permission is hereby granted, free of charge, to any person obtaining a copy of this software and associated documentation
// files (the "Software"), to deal in the Software without restriction, including without limitation the rights to use, copy,
// modify, merge, publish, distribute, sublicense, and/or sell copies of the Software, and to permit persons to whom the Software
// is furnished to do so, subject to the following conditions: The above copyright notice and this permission notice shall be
// included in all copies or substantial portions of the Software. THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY
// KIND, EXPRESS OR IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND
// NONINFRINGEMENT. IN NO EVENT SHALL THE AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER LIABILITY,
// WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM, OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR
// OTHER DEALINGS IN THE SOFTWARE.
//
// Aquí `uv` va de 0 a 1 con la y hacia arriba, como en GLSL. Los uniformes: d.params.w es el avance, d.points[0] y [1] son los
// parámetros de cada efecto y d.color, la esquina de la caja en las texturas (px) y lo que ocupan de ellas.

@group(0) @binding(2) var before: texture_2d<f32>;
@group(0) @binding(3) var after: texture_2d<f32>;

const PI = 3.14159265358979;

fn texel(uv: vec2f) -> vec2f {
  return clamp(d.color.xy + vec2f(uv.x, 1.0 - uv.y) * d.rect.zw, vec2f(0.5), d.color.zw - 0.5);
}

// Las dos escenas en un punto; fuera de ellas sigue el borde.
fn prev(uv: vec2f) -> vec4f {
  return textureSampleLevel(before, samp, texel(uv) / vec2f(textureDimensions(before)), 0.0);
}

fn next(uv: vec2f) -> vec4f {
  return textureSampleLevel(after, samp, texel(uv) / vec2f(textureDimensions(after)), 0.0);
}

fn up(v: VOut) -> vec2f {
  return vec2f(v.uv.x, 1.0 - v.uv.y);
}

// En una salida HDR hay colores que pasan de 1 (más claros que el blanco) o bajan de 0 (los que no caben en BT.709): no se recortan.
override hdr: bool = false;

fn shown(c: vec4f, v: VOut) -> vec4f {
  let a = clamp(c.a, 0.0, 1.0);
  return vec4f(select(clamp(c.rgb, vec3f(0.0), vec3f(a)), c.rgb, hdr), a) * d.params.z * coverage(v.px) * clip_coverage(v.pos);
}

fn rand2(co: vec2f) -> f32 {
  return fract(sin(dot(co, vec2f(12.9898, 78.233))) * 43758.5453);
}

// Lo claro de la escena que sale aguanta más, y donde cede arde el borde. points: ancho del borde, exponente, intensidad;
// color2 y extra, sus colores.
@fragment
fn tr_dissolve(v: VOut) -> @location(0) vec4f {
  let t = d.params.w;
  let old = prev(up(v));
  let c = old.rgb / max(old.a, 1e-5);
  let left = 0.5 + 0.5 * dot(c, vec3f(0.299, 0.587, 0.114)) - t;
  if (left < 0.001) {
    return shown(next(up(v)), v);
  }
  let heat = 1.0 - smoothstep(0.0, d.points[0].x, left);
  let burn = pow(mix(d.color2.rgb, d.extra.rgb, heat), vec3f(d.points[0].y)) * d.points[0].z;
  return shown(vec4f(mix(c, burn, heat * step(0.0001, t)) * old.a, old.a), v);
}

// points: intensidad.
@fragment
fn tr_linear_blur(v: VOut) -> @location(0) vec4f {
  let t = d.params.w;
  let reach = d.points[0].x * (0.5 - abs(0.5 - t));
  let n = 20;
  var a = vec4f(0.0);
  var b = vec4f(0.0);
  for (var i = 0; i < n * n; i++) {
    let uv = up(v) + reach * (vec2f(f32(i / n), f32(i % n)) / f32(n) - 0.5);
    a += prev(uv);
    b += next(uv);
  }
  return shown(mix(a, b, t) / f32(n * n), v);
}

// points: amplitud y velocidad.
@fragment
fn tr_ripple(v: VOut) -> @location(0) vec4f {
  let t = d.params.w;
  let uv = up(v);
  let dir = uv - 0.5;
  let shift = dir * (sin(t * length(dir) * d.points[0].x - t * d.points[0].y) + 0.5) / 30.0 * t;
  return shown(mix(prev(uv + shift), next(uv), smoothstep(0.2, 1.0, t)), v);
}

@fragment
fn tr_crosswarp(v: VOut) -> @location(0) vec4f {
  let uv = up(v);
  let x = smoothstep(0.0, 1.0, d.params.w * 2.0 + uv.x - 1.0);
  return shown(mix(prev((uv - 0.5) * (1.0 - x) + 0.5), next((uv - 0.5) * x + 0.5), x), v);
}

// points: fuerza.
@fragment
fn tr_cross_zoom(v: VOut) -> @location(0) vec4f {
  let t = d.params.w;
  let uv = up(v);
  // Entre 0 y 1, exponencial al empezar y al acabar.
  var fade = select(1.0 - 0.5 * exp2(-20.0 * t + 10.0), 0.5 * exp2(20.0 * t - 10.0), t < 0.5);
  fade = select(select(fade, 1.0, t >= 1.0), 0.0, t <= 0.0);
  let force = d.points[0].x * 0.5 * (1.0 - cos(2.0 * PI * t));
  // El centro va de derecha a izquierda.
  let to_center = vec2f(0.75 - 0.5 * t, 0.5) - uv;
  let offset = rand2(uv);
  var sum = vec4f(0.0);
  var total = 0.0;
  for (var i = 0; i <= 40; i++) {
    let part = (f32(i) + offset) / 40.0;
    let weight = 4.0 * (part - part * part);
    let at = uv + to_center * part * force;
    sum += mix(prev(at), next(at), fade) * weight;
    total += weight;
  }
  return shown(sum / total, v);
}

// points: giro (en grados; el original usa pi/80 por grado) y escala.
@fragment
fn tr_dreamy_zoom(v: VOut) -> @location(0) vec4f {
  let t = d.params.w;
  let ratio = d.rect.z / d.rect.w;
  let half = select(2.0 - 2.0 * t, 2.0 * t, t < 0.5); // 0 en los extremos y 1 en medio
  let angle = d.points[0].x * PI / 80.0 * select(-half, half, t < 0.5);
  let q = (up(v) - 0.5) / mix(1.0, d.points[0].y, half) * vec2f(ratio, 1.0);
  let at = vec2f(cos(angle) * q.x - sin(angle) * q.y, sin(angle) * q.x + cos(angle) * q.y) / vec2f(ratio, 1.0) + 0.5;
  var c: vec4f;
  if (t < 0.5) {
    c = prev(at);
  } else {
    c = next(at);
  }
  return shown(vec4f(c.rgb + half * c.a, c.a), v);
}

fn within(p: vec2f) -> bool {
  return all(p > vec2f(0.0)) && all(p < vec2f(1.0));
}

// El punto de una escena que se refleja en el suelo en `p`, que está por debajo de ella.
fn on_floor(p: vec2f) -> vec2f {
  return p * vec2f(1.0, -1.2) + vec2f(0.0, -0.02);
}

// points: reflejo, perspectiva y profundidad.
@fragment
fn tr_swap(v: VOut) -> @location(0) vec4f {
  let t = d.params.w;
  let uv = up(v);
  let slant = d.points[0].y;
  // La que sale se va a la derecha y la que entra viene de la izquierda.
  let go = mix(1.0, d.points[0].z, t);
  let come = mix(1.0, d.points[0].z, 1.0 - t);
  let a = (uv - vec2f(1.0, 0.5)) * vec2f(go / (1.0 - slant * t), go / (1.0 - go * slant * t * (0.5 - uv.x))) + vec2f(1.0, 0.5);
  let b = (uv - vec2f(0.0, 0.5)) * vec2f(come / (1.0 - slant * (1.0 - t)), come / (1.0 - come * slant * (1.0 - t) * uv.x)) + vec2f(0.0, 0.5);
  // La que va delante cambia a la mitad.
  if (within(a) && (t < 0.5 || !within(b))) {
    return shown(prev(a), v);
  }
  if (within(b)) {
    return shown(next(b), v);
  }
  var c = vec3f(0.0);
  let fa = on_floor(a);
  let fb = on_floor(b);
  if (within(fa)) {
    c += prev(fa).rgb * d.points[0].x * fa.y;
  }
  if (within(fb)) {
    c += next(fb).rgb * d.points[0].x * fb.y;
  }
  return shown(vec4f(c, 1.0), v);
}

// La página gira desde la derecha; points[0] y [1] son las filas de la matriz que lleva ahí la dirección pedida, y su inversa.
@fragment
fn tr_book_flip(v: VOut) -> @location(0) vec4f {
  let t = d.params.w;
  let m = mat2x2f(d.points[0].xy, d.points[0].zw);
  let p = (up(v) - 0.5) * m + 0.5;
  let shade = vec4f(vec3f(max(0.7, abs(t - 0.5) * 2.0)), 1.0);
  let turned = p.x >= 1.0 - t;
  var at = p;
  let lifted = (p.x < 0.5) == turned;
  if (p.x < 0.5 && turned) {
    at = vec2f((p.x - 0.5) / (t - 0.5) * 0.5 + 0.5, (p.y - 0.5) / (0.5 + (1.0 - t) * (0.5 - p.x) / 0.5) * 0.5 + 0.5);
  } else if (p.x >= 0.5 && !turned) {
    at = vec2f((p.x - t) / (0.5 - t) * 0.5, (p.y - 0.5) / (0.5 + t * (p.x - 0.5) / 0.5) * 0.5 + 0.5);
  }
  let back = m * (at - 0.5) + 0.5;
  let lit = select(vec4f(1.0), shade, lifted);
  if (turned) {
    return shown(next(back) * lit, v);
  }
  return shown(prev(back) * lit, v);
}

fn rand1(co: f32) -> f32 {
  return fract(sin(co * 24.9898 + d.points[0].x) * 43758.5453);
}

fn rand3(co: vec2f, k: f32) -> f32 {
  return fract(sin(dot(co + 10.0, vec2f(12.9898 + k * 0.5, 78.233 + d.points[0].x))) * 43758.5453);
}

fn ease2(x: f32) -> f32 {
  return select(2.0 * x * x, 1.0 - 2.0 * (1.0 - x) * (1.0 - x), x > 0.5);
}

fn corners4(co: vec2f, k: f32) -> vec4f {
  let c = floor(co);
  return vec4f(rand3(c, k), rand3(c + vec2f(1.0, 0.0), k), rand3(c + vec2f(0.0, 1.0), k), rand3(c + vec2f(1.0, 1.0), k));
}

fn bilinear(c: vec4f, co: vec2f) -> f32 {
  let x = ease2(fract(co.x));
  return mix(mix(c.x, c.y, x), mix(c.z, c.w, x), ease2(fract(co.y)));
}

fn smooth_random(co: vec2f, k: f32) -> f32 {
  return bilinear(mix(corners4(co, floor(k)), corners4(co, floor(k + 1.0)), ease2(fract(k))), co);
}

// points: semilla.
@fragment
fn tr_film_burn(v: VOut) -> @location(0) vec4f {
  let t = 1.0 - d.params.w;
  var p = v.uv;
  let open = sin(t * PI);
  var glow = 0.0;
  for (var i = 0.0; i < 13.0; i += 1.0) {
    glow += sin(p.x * rand1(i) * 6.0 + t * 8.0 + rand1(i + 1.43)) * sin(p.y * rand1(i + 4.4) * 6.0 + t * 6.0 + rand1(i + 2.4));
    let x = p.x - bilinear(corners4(vec2f(t * 1.3), i + 1.0), vec2f(t * 1.3));
    let sharp = mix(20.0, 70.0, rand1(i));
    glow += 1.0 - clamp(length(vec2f(x, p.y - smooth_random(vec2f(t * 0.5), i + 6.25))) * sharp, 0.0, 1.0);
  }
  glow = (glow + 4.0) / 11.0;
  let light = pow(abs(glow * vec3f(1.0, 0.7, 0.6)), vec3f(1.0, 2.0 - open, 1.3)) * open;
  p = (p - 0.5) * (1.0 + smooth_random(vec2f(t * 5.0), 6.3) * open * 0.05) + 0.5;
  let blur = open * 0.03;
  let turned = select(pow(2.0 * t, 10.0) / 2.0, 1.0 - pow(2.0 - 2.0 * t, 10.0) / 2.0, t > 0.5);
  var sum = vec4f(0.0);
  for (var i = 0.0; i < 50.0; i += 1.0) {
    let a = degrees(i / 50.0 * 360.0);
    let at = p + vec2f(cos(a), sin(a)) * (rand2(vec2f(i, p.x + p.y)) + blur) * blur;
    sum += mix(next(vec2f(at.x, 1.0 - at.y)), prev(vec2f(at.x, 1.0 - at.y)), turned);
  }
  sum /= 50.0;
  return shown(vec4f(sum.rgb + light * sum.a, sum.a), v);
}

// Las dos escenas giran mientras se funden, ampliadas lo justo para que no se les vean las esquinas y difuminadas hacia fuera:
// la que sale se aleja de su sitio y la que entra llega al suyo. points: giro (radianes).
@fragment
fn tr_zoom_blur(v: VOut) -> @location(0) vec4f {
  let t = d.params.w;
  let ratio = d.rect.z / d.rect.w;
  let wide = vec2f(ratio, 1.0);
  let p = (up(v) - 0.5) * wide;
  // De cada una, cuánto le falta para estar en su sitio, su giro y lo que se amplía.
  let far = vec2f(t, 1.0 - t);
  let angle = d.points[0].x * vec2f(t, t - 1.0);
  let c = cos(angle);
  let s = sin(angle);
  let fit = 1.0 / (abs(c) + abs(s) * max(ratio, 1.0 / ratio));
  let a = vec2f(c.x * p.x - s.x * p.y, s.x * p.x + c.x * p.y) / wide * fit.x;
  let b = vec2f(c.y * p.x - s.y * p.y, s.y * p.x + c.y * p.y) / wide * fit.y;
  var sum = vec4f(0.0);
  for (var i = 0.0; i < 32.0; i += 1.0) {
    let z = 1.0 + (0.0125 - 0.375 * (i + 0.5) / 32.0) * far;
    sum += mix(prev(a * z.x + 0.5), next(b * z.y + 0.5), t);
  }
  return shown(sum / 32.0, v);
}

// ---------- Destello de película: no es una transición, sino una luz que entra y se retira (sin escenas) ----------

// De 0 a 1, según dos enteros y la semilla. Con enteros: un seno redondea distinto en cada celda y se vería la rejilla.
fn dice(c: vec2f, seed: f32) -> f32 {
  var h = (bitcast<u32>(i32(c.x)) * 1597334677u) ^ (bitcast<u32>(i32(c.y)) * 3812015801u) ^ (bitcast<u32>(seed) * 2654435769u);
  h = (h ^ (h >> 15u)) * 2246822519u;
  h = (h ^ (h >> 13u)) * 3266489917u;
  return f32((h ^ (h >> 16u)) >> 8u) / 16777215.0;
}

fn grain(p: vec2f, seed: f32) -> f32 {
  let c = floor(p);
  let f = smoothstep(vec2f(0.0), vec2f(1.0), p - c);
  return mix(mix(dice(c, seed), dice(c + vec2f(1.0, 0.0), seed), f.x), mix(dice(c + vec2f(0.0, 1.0), seed), dice(c + vec2f(1.0), seed), f.x), f.y);
}

// Una mancha de luz de naranja a amarillo, con el borde ondulado, que entra por un lado y a mitad del tiempo lo cubre casi todo.
// points: semilla y giro del tono (grados). La forma es nuestra: no es la que da Remotion con la misma semilla.
@fragment
fn tr_light_leak(v: VOut) -> @location(0) vec4f {
  let t = d.params.w;
  let seed = d.points[0].x;
  let wide = vec2f(d.rect.z / d.rect.w, 1.0);
  let p = (up(v) - 0.5) * wide;
  // El lado por el que entra, y otro por el que se va.
  let turn = 2.0 * PI * (dice(vec2f(1.0, 7.0), seed) + 0.35 * smoothstep(0.3, 0.7, t));
  let side = vec2f(cos(turn), sin(turn));
  let drift = vec2f(t * 1.3, -t * 0.9);
  let wave = 0.65 * grain(p * 1.5 + drift, seed) + 0.35 * grain(p * 3.1 - drift, seed + 3.0) - 0.5;
  let reach = length(wide) * 0.5;
  let open = smoothstep(0.12, 0.5, min(t, 1.0 - t));
  let depth = dot(p, side) / reach + 0.9 * wave - 1.4 + 2.75 * open;
  let light = smoothstep(0.0, 0.55, depth) * min(open * 4.0, 1.0);
  let warm = smoothstep(-0.5, 0.6, dot(p, vec2f(-side.y, side.x)) + 0.8 * wave + 0.25 * side.x);
  let c = mix(vec3f(1.0, 0.58, 0.09), vec3f(1.0, 1.0, 0.24), warm);
  // Giro del tono en torno al gris.
  let a = -radians(d.points[0].y);
  let axis = vec3f(0.57735);
  let hue = c * cos(a) + cross(axis, c) * sin(a) + axis * dot(axis, c) * (1.0 - cos(a));
  return shown(vec4f(clamp(hue, vec3f(0.0), vec3f(1.0)) * mix(0.72, 1.0, light) * light, light), v);
}
