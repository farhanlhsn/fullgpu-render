// Vista previa: el lienzo compuesto, tal cual o reducido N veces (la media de cada bloque de N x N), con el alfa sin premultiplicar.
@group(0) @binding(0) var src: texture_2d<f32>;

override N: i32 = 1;

@vertex
fn vs_full(@builtin(vertex_index) i: u32) -> @builtin(position) vec4f {
  var p = array<vec2f, 3>(vec2f(-1.0, -1.0), vec2f(3.0, -1.0), vec2f(-1.0, 3.0));
  return vec4f(p[i], 0.0, 1.0);
}

@fragment
fn fs_preview(@builtin(position) pos: vec4f) -> @location(0) vec4f {
  let corner = vec2i(pos.xy) * N;
  let last = vec2i(textureDimensions(src)) - 1;
  var sum = vec4f(0.0);
  for (var y = 0; y < N; y++) {
    for (var x = 0; x < N; x++) {
      sum += textureLoad(src, min(corner + vec2i(x, y), last), 0);
    }
  }
  let c = sum / f32(N * N);
  if (c.a <= 0.0) {
    return vec4f(0.0);
  }
  return vec4f(c.rgb / c.a, c.a);
}
