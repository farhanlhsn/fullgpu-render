// Generado por tools/shaders.mjs (npm run shaders) a partir de shaders/. No editar a mano.
export const compose = "struct Draw {\n\
quad: vec4f,\n\
rect: vec4f,\n\
color: vec4f,\n\
color2: vec4f,\n\
params: vec4f,\n\
extra: vec4f,\n\
canvas: vec4f,\n\
turn: vec4f,\n\
clip: vec4f,\n\
clip_turn: vec4f,\n\
clip_extra: vec4f,\n\
points: array<vec4f, 16>,\n\
mat: array<vec4f, 3>,\n\
clip_mat: array<vec4f, 3>,\n\
};\n\
@group(0) @binding(0) var<uniform> d: Draw;\n\
@group(0) @binding(1) var samp: sampler;\n\
struct VOut {\n\
@builtin(position) pos: vec4f,\n\
@location(0) px: vec2f,\n\
@location(1) uv: vec2f,\n\
};\n\
fn by_rows(m: array<vec4f, 3>, p: vec2f) -> vec3f {\n\
let q = vec3f(p, 1.0);\n\
return vec3f(dot(m[0].xyz, q), dot(m[1].xyz, q), dot(m[2].xyz, q));\n\
}\n\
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
fn sd_round_rect(p: vec2f, r: vec4f, radius: f32) -> f32 {\n\
let q = abs(p - (r.xy + r.zw * 0.5)) - r.zw * 0.5 + vec2f(radius);\n\
return length(max(q, vec2f(0.0))) + min(max(q.x, q.y), 0.0) - radius;\n\
}\n\
fn round_rect_normal(p: vec2f, r: vec4f, radius: f32) -> vec2f {\n\
let c = p - (r.xy + r.zw * 0.5);\n\
let q = abs(c) - r.zw * 0.5 + vec2f(radius);\n\
let side = select(vec2f(0.0, 1.0), vec2f(1.0, 0.0), q.x > q.y);\n\
return select(side, normalize(max(q, vec2f(1e-6))), min(q.x, q.y) > 0.0) * select(vec2f(-1.0), vec2f(1.0), c >= vec2f(0.0));\n\
}\n\
fn pixel(px: vec2f, n: vec2f) -> f32 {\n\
if (d.mat[0].w != 1.0) {\n\
return 1.0;\n\
}\n\
let h = by_rows(d.mat, px);\n\
let x = (d.mat[0].xy - h.x / h.z * d.mat[2].xy) / h.z;\n\
let y = (d.mat[1].xy - h.y / h.z * d.mat[2].xy) / h.z;\n\
return length(vec2f(n.x * y.y - n.y * y.x, n.y * x.x - n.x * x.y)) / max(abs(x.x * y.y - x.y * y.x), 1e-9);\n\
}\n\
fn unturned(p: vec2f, turn: vec4f) -> vec2f {\n\
let q = p - turn.zw;\n\
return vec2f(turn.x * q.x + turn.y * q.y, turn.x * q.y - turn.y * q.x);\n\
}\n\
fn clip_coverage(pos: vec4f) -> f32 {\n\
if (d.clip_extra.y < 0.5) {\n\
return 1.0;\n\
}\n\
if (d.clip_mat[0].w == 1.0) {\n\
let h = by_rows(d.clip_mat, pos.xy + d.canvas.zw);\n\
if (h.z <= 0.0) {\n\
return 0.0;\n\
}\n\
let q = h.xy / h.z;\n\
let x = (d.clip_mat[0].xy - q.x * d.clip_mat[2].xy) / h.z;\n\
let y = (d.clip_mat[1].xy - q.y * d.clip_mat[2].xy) / h.z;\n\
let n = round_rect_normal(q, d.clip, d.clip_extra.x);\n\
let sd = sd_round_rect(q, d.clip, d.clip_extra.x) / max(length(n.x * x + n.y * y), 1e-9);\n\
return clamp(0.5 - sd, 0.0, min(1.0, min(d.clip.z / max(length(x), 1e-9), d.clip.w / max(length(y), 1e-9))));\n\
}\n\
let q = unturned(pos.xy + d.canvas.zw, d.clip_turn);\n\
return clamp(0.5 - sd_round_rect(q, d.clip, d.clip_extra.x), 0.0, min(1.0, min(d.clip.z, d.clip.w)));\n\
}\n\
fn edge_width(px: vec2f, r: vec4f, radius: f32) -> f32 {\n\
return max(d.params.y, 1.0) * pixel(px, round_rect_normal(px, r, radius));\n\
}\n\
fn thin(px: vec2f, r: vec4f) -> f32 {\n\
if (d.mat[0].w != 1.0) {\n\
return 1.0;\n\
}\n\
return min(1.0, r.z / pixel(px, vec2f(1.0, 0.0))) * min(1.0, r.w / pixel(px, vec2f(0.0, 1.0)));\n\
}\n\
fn coverage(px: vec2f) -> f32 {\n\
let s = edge_width(px, d.rect, d.params.x);\n\
return (1.0 - smoothstep(-s * 0.5, s * 0.5, sd_round_rect(px, d.rect, d.params.x))) * thin(px, d.rect);\n\
}\n\
fn fill(px: vec2f) -> vec4f {\n\
if (abs(d.extra.z - 1.0) > 0.5) {\n\
return d.color;\n\
}\n\
let dir = d.extra.xy;\n\
let half = 0.5 * (abs(dir.x) * d.rect.z + abs(dir.y) * d.rect.w);\n\
let t = clamp(dot(px - (d.rect.xy + d.rect.zw * 0.5), dir) / max(half, 1e-3) * 0.5 + 0.5, 0.0, 1.0);\n\
return mix(d.color, d.color2, t);\n\
}\n\
fn gauss_cdf(x: f32) -> f32 {\n\
let z = abs(x) * 0.70710678;\n\
let p = 1.0 + z * (0.278393 + z * (0.230389 + z * (0.000972 + z * 0.078108)));\n\
let tail = 0.5 / (p * p * p * p);\n\
return select(tail, 1.0 - tail, x >= 0.0);\n\
}\n\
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
fn ring_coverage(px: vec2f, w: f32) -> f32 {\n\
let inner = vec4f(d.rect.xy + vec2f(w), max(d.rect.zw - vec2f(2.0 * w), vec2f(0.0)));\n\
let s = edge_width(px, inner, max(d.params.x - w, 0.0));\n\
let hole = (1.0 - smoothstep(-s * 0.5, s * 0.5, sd_round_rect(px, inner, max(d.params.x - w, 0.0)))) * thin(px, inner);\n\
return clamp(coverage(px) - hole, 0.0, 1.0);\n\
}\n\
fn under_border(outer: f32, border: f32) -> f32 {\n\
return select(clamp((outer - border) / max(1.0 - border, 1e-4), 0.0, 1.0), outer, outer >= 1.0);\n\
}\n\
fn shape_coverage(px: vec2f) -> f32 {\n\
let w = d.extra.w;\n\
if (w <= 0.0) {\n\
if (d.params.y > 1.0) {\n\
return blurred_rect(px, d.rect, d.params.x, d.params.y * 0.5);\n\
}\n\
let above = d.points[0].xy;\n\
if (above.x > 0.0) {\n\
return under_border(coverage(px), above.y * ring_coverage(px, above.x));\n\
}\n\
return coverage(px);\n\
}\n\
return ring_coverage(px, w);\n\
}\n\
@fragment\n\
fn fs_shape(v: VOut) -> @location(0) vec4f {\n\
let c = fill(v.px);\n\
var a = c.a * d.params.z * shape_coverage(v.px) * clip_coverage(v.pos);\n\
if (d.extra.z > 1.5) {\n\
a *= 1.0 - clamp(0.5 - sd_round_rect(v.px, d.color2, d.params.x) / pixel(v.px, round_rect_normal(v.px, d.color2, d.params.x)), 0.0, 1.0);\n\
}\n\
return vec4f(c.rgb * a, a);\n\
}\n\
@group(0) @binding(2) var img: texture_2d<f32>;\n\
fn level(step: f32) -> f32 {\n\
return select(0.0, floor(log2(step) + 1e-3), step > 2.002);\n\
}\n\
fn level_at(texel: vec2f) -> f32 {\n\
return level(min(length(dpdx(texel)), length(dpdy(texel))));\n\
}\n\
fn texels(px: vec2f, size: vec2f) -> vec2f {\n\
return vec2f(pixel(px, vec2f(1.0, 0.0)), pixel(px, vec2f(0.0, 1.0))) / max(d.quad.zw, vec2f(1e-3)) * size;\n\
}\n\
fn taps(px: vec2f, size: vec2f) -> vec2i {\n\
return vec2i(clamp(ceil(texels(px, size) - 0.5), vec2f(1.0), vec2f(16.0)));\n\
}\n\
fn tap(px: vec2f, n: vec2i, i: i32) -> vec2f {\n\
let step = texels(px, vec2f(1.0));\n\
return ((vec2f(f32(i % n.x), f32(i / n.x)) + 0.5) / vec2f(n) - 0.5) * step;\n\
}\n\
@fragment\n\
fn fs_image(v: VOut) -> @location(0) vec4f {\n\
let size = vec2f(textureDimensions(img));\n\
var lod = level_at(v.uv * size);\n\
var c: vec4f;\n\
if (d.mat[0].w == 1.0) {\n\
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
fn video_uv(uv: vec2f) -> vec2f {\n\
return mix(d.color2.xy, d.color2.zw, uv);\n\
}\n\
fn screen_out(rgb: vec3f, v: VOut) -> vec4f {\n\
let a = d.params.z * coverage(v.px) * clip_coverage(v.pos);\n\
return vec4f(rgb * a, a);\n\
}\n\
fn point(i: i32) -> vec2f {\n\
let two = d.points[i / 2];\n\
return select(two.zw, two.xy, i % 2 == 0);\n\
}\n\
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
fn inside(sd: f32) -> f32 {\n\
if (d.mat[0].w > 0.0) {\n\
return clamp(0.5 - sd / max(length(vec2f(dpdx(sd), dpdy(sd))), 1e-6), 0.0, 1.0);\n\
}\n\
return clamp(0.5 - sd, 0.0, 1.0);\n\
}\n\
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
@fragment\n\
fn fs_layer(v: VOut) -> @location(0) vec4f {\n\
return textureSampleLevel(img, samp, video_uv(v.uv), 0.0) * d.params.z * mask_opacity(v.pos, v.px) * clip_coverage(v.pos);\n\
}\n\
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

export const video_external = "@group(0) @binding(3) var vid: texture_external;\n\
@fragment\n\
fn fs_video(v: VOut) -> @location(0) vec4f {\n\
let uv = min(stored(video_uv(v.uv)), vec2f(1.0) - d.extra.zw);\n\
return screen_out(textureSampleBaseClampToEdge(vid, samp, uv).rgb, v);\n\
}\n\
";

export const video_frame = "fn stored(uv: vec2f) -> vec2f {\n\
let p = select(uv, vec2f(1.0 - uv.x, uv.y), d.extra.y > 0.5);\n\
switch (i32(d.extra.x)) {\n\
case 1: { return vec2f(p.y, 1.0 - p.x); }\n\
case 2: { return vec2f(1.0) - p; }\n\
case 3: { return vec2f(1.0 - p.y, p.x); }\n\
default: { return p; }\n\
}\n\
}\n\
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
@vertex\n\
fn vs_copy(@builtin(vertex_index) i: u32) -> @builtin(position) vec4f {\n\
return vec4f(f32(i & 1u) * 4.0 - 1.0, f32(i >> 1u) * 4.0 - 1.0, 0.0, 1.0);\n\
}\n\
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
@fragment\n\
fn fs_premultiply(@builtin(position) pos: vec4f) -> @location(0) vec4f {\n\
let c = textureLoad(img, vec2i(pos.xy), 0);\n\
return vec4f(c.rgb * c.a, c.a);\n\
}\n\
@fragment\n\
fn fs_p3(@builtin(position) pos: vec4f) -> @location(0) vec4f {\n\
let c = textureLoad(img, vec2i(pos.xy), 0);\n\
if (c.a <= 0.0 || (c.r == c.g && c.g == c.b)) {\n\
return c;\n\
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

export const effects = "@group(0) @binding(3) var under: texture_2d<f32>;\n\
override hdr: bool = false;\n\
fn kept_in(c: vec3f) -> vec3f {\n\
if (hdr) {\n\
return c;\n\
}\n\
return clamp(c, vec3f(0.0), vec3f(1.0));\n\
}\n\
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
@fragment\n\
fn fs_warped(v: VOut) -> @location(0) vec4f {\n\
return layer_color(v) * d.params.z * mask_opacity(v.pos, v.px) * clip_coverage(v.pos);\n\
}\n\
@fragment\n\
fn fs_grab(v: VOut) -> @location(0) vec4f {\n\
let size = max(d.rect.zw - d.rect.xy, vec2f(1.0));\n\
let q = v.pos.xy + d.color.xy - d.rect.xy;\n\
let p = size - abs(q - 2.0 * size * floor(q / (2.0 * size)) - size) + d.rect.xy;\n\
return textureLoad(img, vec2i(floor(p - d.color.zw)), 0);\n\
}\n\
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
@fragment\n\
fn fs_color(v: VOut) -> @location(0) vec4f {\n\
let s = textureSampleLevel(img, samp, video_uv(v.uv), 0.0);\n\
var c = vec4f(kept_in(s.rgb / max(s.a, 1e-5)), 1.0);\n\
for (var i = 0; i < i32(d.params.x); i++) {\n\
c = vec4f(kept_in(vec3f(dot(d.points[i * 3], c), dot(d.points[i * 3 + 1], c), dot(d.points[i * 3 + 2], c))), 1.0);\n\
}\n\
return vec4f(c.rgb * s.a, s.a);\n\
}\n\
@fragment\n\
fn fs_shadow(v: VOut) -> @location(0) vec4f {\n\
let s = textureSampleLevel(img, samp, video_uv(v.uv), 0.0) * d.params.z;\n\
let a = textureSampleLevel(under, samp, (v.uv - d.rect.xy) * d.rect.zw, 0.0).a * d.params.z * d.color.a;\n\
return s + vec4f(d.color.rgb * a, a) * (1.0 - s.a);\n\
}\n\
@fragment\n\
fn fs_matte(v: VOut) -> @location(0) vec4f {\n\
let m = textureSampleLevel(under, samp, v.uv * d.rect.zw, 0.0);\n\
let open = clamp(select(m.a, dot(m.rgb, vec3f(0.2126, 0.7152, 0.0722)), d.params.x > 0.5), 0.0, 1.0);\n\
return textureSampleLevel(img, samp, video_uv(v.uv), 0.0) * select(open, 1.0 - open, d.params.y > 0.5);\n\
}\n\
fn lum(c: vec3f) -> f32 {\n\
return dot(c, vec3f(0.3, 0.59, 0.11));\n\
}\n\
fn sat(c: vec3f) -> f32 {\n\
return max(c.r, max(c.g, c.b)) - min(c.r, min(c.g, c.b));\n\
}\n\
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
fn set_sat(c: vec3f, s: f32) -> vec3f {\n\
let lo = min(c.r, min(c.g, c.b));\n\
let range = sat(c);\n\
return select(vec3f(0.0), (c - lo) * s / max(range, 1e-6), range > 0.0);\n\
}\n\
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
fn blended_hard(b: vec3f, s: vec3f) -> vec3f {\n\
return select(b + (2.0 * s - 1.0) - b * (2.0 * s - 1.0), b * 2.0 * s, s <= vec3f(0.5));\n\
}\n\
fn brightest(s: vec4f, b: vec4f) -> vec3f {\n\
return select(vec3f(1.0), max(vec3f(1.0), max(s.rgb, b.rgb)), hdr);\n\
}\n\
@fragment\n\
fn fs_blend(v: VOut) -> @location(0) vec4f {\n\
let s = layer_color(v) * d.params.z * mask_opacity(v.pos, v.px) * clip_coverage(v.pos);\n\
let b = textureLoad(under, vec2i(floor(v.pos.xy - d.params.xy)), 0);\n\
let mode = i32(d.params.w);\n\
if (mode == 17) {\n\
return min(s + b, vec4f(brightest(s, b), 1.0));\n\
}\n\
if (mode == 16) {\n\
return vec4f(min(s.rgb + s.a * b.rgb, brightest(s, b)), s.a);\n\
}\n\
if (mode == 2 && hdr) {\n\
let over = max(s.rgb / max(s.a, 1e-5), vec3f(0.0));\n\
let below = max(b.rgb / max(b.a, 1e-5), vec3f(0.0));\n\
let both = select(over + below - over * below, max(over, below), max(over, below) > vec3f(1.0));\n\
return vec4f(s.rgb * (1.0 - b.a) + s.a * b.a * both, s.a);\n\
}\n\
let cs = clamp(s.rgb / max(s.a, 1e-5), vec3f(0.0), vec3f(1.0));\n\
let cb = clamp(b.rgb / max(b.a, 1e-5), vec3f(0.0), vec3f(1.0));\n\
return vec4f(s.rgb * (1.0 - b.a) + s.a * b.a * blended(mode, cb, cs), s.a);\n\
}\n\
";

export const grade = "@group(0) @binding(3) var table: texture_2d<f32>;\n\
const LUMA = vec3f(0.2126, 0.7152, 0.0722);\n\
override hdr: bool = false;\n\
fn straight(uv: vec2f) -> vec4f {\n\
let s = textureSampleLevel(img, samp, video_uv(uv), 0.0);\n\
return vec4f(s.rgb / max(s.a, 1e-5), s.a);\n\
}\n\
fn graded(c: vec3f, a: f32) -> vec4f {\n\
return vec4f(select(c, clamp(c, vec3f(0.0), vec3f(1.0)), d.params.x > 0.5 && !hdr) * a, a);\n\
}\n\
fn to_linear(c: vec3f) -> vec3f {\n\
return select(pow((c + 0.055) / 1.055, vec3f(2.4)), c / 12.92, c <= vec3f(0.04045));\n\
}\n\
fn to_srgb(c: vec3f) -> vec3f {\n\
return select(1.055 * pow(c, vec3f(1.0 / 2.4)) - 0.055, c * 12.92, c <= vec3f(0.0031308));\n\
}\n\
fn floored(c: vec3f) -> vec3f {\n\
return select(max(c, vec3f(0.0)), c, hdr);\n\
}\n\
fn sided(c: vec3f) -> vec3f {\n\
return select(vec3f(1.0), sign(c), hdr);\n\
}\n\
fn hue_of(c: vec3f, top: f32, chroma: f32) -> f32 {\n\
if (chroma <= 1e-6) {\n\
return 0.0;\n\
}\n\
var h = 4.0 + (c.r - c.g) / chroma;\n\
if (top == c.r) {\n\
h = (c.g - c.b) / chroma;\n\
} else if (top == c.g) {\n\
h = 2.0 + (c.b - c.r) / chroma;\n\
}\n\
return fract(h / 6.0);\n\
}\n\
fn bands(h: f32) -> vec3f {\n\
var at = array<f32, 9>(0.0, 30.0, 60.0, 120.0, 180.0, 240.0, 270.0, 300.0, 360.0);\n\
let deg = h * 360.0;\n\
var i = 0;\n\
while (i < 7 && deg >= at[i + 1]) {\n\
i++;\n\
}\n\
return mix(d.points[6 + i].xyz, d.points[6 + (i + 1) % 8].xyz, smoothstep(at[i], at[i + 1], deg));\n\
}\n\
@fragment\n\
fn gr_balance(v: VOut) -> @location(0) vec4f {\n\
let s = straight(v.uv);\n\
var c = s.rgb;\n\
if (d.points[4].w > 0.5) {\n\
c = floored(c);\n\
let l = sided(c) * to_linear(abs(c));\n\
c = floored(vec3f(dot(d.points[0].xyz, l), dot(d.points[1].xyz, l), dot(d.points[2].xyz, l)));\n\
c = sided(c) * to_srgb(abs(c));\n\
}\n\
c = d.points[5].xyz * (c + d.points[3].xyz * (1.0 - c));\n\
let gamma = d.points[4].xyz;\n\
let up = floored(c);\n\
c = select(sided(up) * pow(abs(up), 1.0 / gamma), c, gamma == vec3f(1.0));\n\
c = (c - 0.5) * d.points[0].w + 0.5;\n\
if (d.points[3].w > 0.5) {\n\
let top = max(c.r, max(c.g, c.b));\n\
let low = min(c.r, min(c.g, c.b));\n\
let h = hue_of(c, top, top - low);\n\
let b = bands(h);\n\
let k = abs(fract(h + b.x + vec3f(0.0, 2.0 / 3.0, 1.0 / 3.0)) * 6.0 - 3.0) - 1.0;\n\
let turned = select(low + (top - low) * clamp(k, vec3f(0.0), vec3f(1.0)), c, b.x == 0.0);\n\
let y = dot(turned, LUMA);\n\
c = (y + (turned - y) * b.y) * (1.0 + b.z * clamp((top - low) / max(top, 1e-5), 0.0, 1.0));\n\
}\n\
let y = dot(c, LUMA);\n\
let strong = clamp(max(c.r, max(c.g, c.b)) - min(c.r, min(c.g, c.b)), 0.0, 1.0);\n\
return graded(y + (c - y) * d.points[1].w * (1.0 + d.points[2].w * (1.0 - strong)), s.a);\n\
}\n\
fn knot(i: i32) -> vec2f {\n\
let two = d.points[1 + i / 2];\n\
return select(two.zw, two.xy, i % 2 == 0);\n\
}\n\
fn slope(i: i32, first: i32, last: i32) -> f32 {\n\
let p = knot(i);\n\
let a = p - knot(max(i - 1, first));\n\
let b = knot(min(i + 1, last)) - p;\n\
if (i == first) {\n\
return b.y / b.x;\n\
}\n\
if (i == last) {\n\
return a.y / a.x;\n\
}\n\
let sa = a.y / a.x;\n\
let sb = b.y / b.x;\n\
if (sa * sb <= 0.0) {\n\
return 0.0;\n\
}\n\
return 3.0 * (a.x + b.x) / ((2.0 * b.x + a.x) / sa + (b.x + 2.0 * a.x) / sb);\n\
}\n\
fn curve(at: f32, first: i32, n: i32) -> f32 {\n\
if (n == 0) {\n\
return at;\n\
}\n\
if (hdr) {\n\
let x = clamp(at, 0.0, 1.0);\n\
return within(x, first, n) + at - x;\n\
}\n\
return within(at, first, n);\n\
}\n\
fn within(x: f32, first: i32, n: i32) -> f32 {\n\
let last = first + n - 1;\n\
if (x <= knot(first).x) {\n\
return knot(first).y;\n\
}\n\
if (x >= knot(last).x) {\n\
return knot(last).y;\n\
}\n\
var i = first;\n\
while (i < last - 1 && x >= knot(i + 1).x) {\n\
i++;\n\
}\n\
let p = knot(i);\n\
let q = knot(i + 1);\n\
let w = q.x - p.x;\n\
let t = (x - p.x) / w;\n\
let t2 = t * t;\n\
let t3 = t2 * t;\n\
return (2.0 * t3 - 3.0 * t2 + 1.0) * p.y + (t3 - 2.0 * t2 + t) * w * slope(i, first, last) + (3.0 * t2 - 2.0 * t3) * q.y + (t3 - t2) * w * slope(i + 1, first, last);\n\
}\n\
@fragment\n\
fn gr_curves(v: VOut) -> @location(0) vec4f {\n\
let s = straight(v.uv);\n\
let n = vec4i(d.points[0]);\n\
let c = vec3f(curve(s.r, 0, n.x), curve(s.g, n.x, n.y), curve(s.b, n.x + n.y, n.z));\n\
let at = n.x + n.y + n.z;\n\
return graded(vec3f(curve(c.r, at, n.w), curve(c.g, at, n.w), curve(c.b, at, n.w)), s.a);\n\
}\n\
fn cell(i: i32) -> vec3f {\n\
return textureLoad(table, vec2i(i % 1024, i / 1024), 0).rgb;\n\
}\n\
fn row(x: f32, n: i32, channel: i32) -> f32 {\n\
let p = clamp(x, 0.0, 1.0) * f32(n - 1);\n\
let i = min(i32(p), n - 2);\n\
return mix(cell(8 + i)[channel], cell(9 + i)[channel], p - f32(i));\n\
}\n\
fn cube(c: vec3f, first: i32, n: i32) -> vec3f {\n\
let p = clamp(c, vec3f(0.0), vec3f(1.0)) * f32(n - 1);\n\
let i = min(vec3i(p), vec3i(n - 2));\n\
let f = p - vec3f(i);\n\
let step = vec3i(1, n, n * n);\n\
let base = first + i.x + i.y * n + i.z * n * n;\n\
var a = step.z;\n\
var b = step.x;\n\
var w = f.zyx;\n\
if (f.r >= f.g) {\n\
if (f.g >= f.b) {\n\
a = step.x; b = step.z; w = f.rgb;\n\
} else if (f.r >= f.b) {\n\
a = step.x; b = step.y; w = f.rbg;\n\
} else {\n\
a = step.z; b = step.y; w = f.brg;\n\
}\n\
} else if (f.r >= f.b) {\n\
a = step.y; b = step.z; w = f.grb;\n\
} else if (f.g >= f.b) {\n\
a = step.y; b = step.x; w = f.gbr;\n\
}\n\
let far = step.x + step.y + step.z;\n\
return cell(base) * (1.0 - w.x) + cell(base + a) * (w.x - w.y) + cell(base + far - b) * (w.y - w.z) + cell(base + far) * w.z;\n\
}\n\
@fragment\n\
fn gr_lut(v: VOut) -> @location(0) vec4f {\n\
let s = straight(v.uv);\n\
let n3 = i32(cell(0).x);\n\
let n1 = i32(cell(0).y * 256.0 + cell(0).z);\n\
var c = clamp(s.rgb, vec3f(0.0), vec3f(1.0));\n\
let over = select(vec3f(0.0), s.rgb - c, hdr);\n\
if (n1 > 0) {\n\
let p = (c - cell(1)) / (cell(2) - cell(1));\n\
c = vec3f(row(p.r, n1, 0), row(p.g, n1, 1), row(p.b, n1, 2));\n\
}\n\
if (n3 > 0) {\n\
c = cube((c - cell(3)) / (cell(4) - cell(3)), 8 + n1, n3);\n\
}\n\
return graded(mix(s.rgb, c + over, d.points[0].x), s.a);\n\
}\n\
fn screen(c: vec3f, aside: f32) -> f32 {\n\
let y = dot(c, LUMA);\n\
let q = vec2f((c.b - y) / 1.8556, (c.r - y) / 1.5748);\n\
let k = d.points[0].xy;\n\
return (dot(q, k) - aside * abs(q.x * k.y - q.y * k.x)) / d.points[0].z;\n\
}\n\
fn kept(likeness: f32) -> f32 {\n\
return clamp((d.points[1].x - likeness) / (d.points[1].x - d.points[1].y), 0.0, 1.0);\n\
}\n\
fn beside(uv: vec2f, i: i32, r: f32) -> vec4f {\n\
let t = (f32(i) + select(0.5, 0.0, i < 8)) * 0.78539816;\n\
return straight(uv + select(0.5, 1.0, i < 8) * r * vec2f(cos(t), sin(t)) / d.quad.zw);\n\
}\n\
@fragment\n\
fn gr_key(v: VOut) -> @location(0) vec4f {\n\
let s = straight(v.uv);\n\
if (s.a <= 0.0) {\n\
return vec4f(0.0);\n\
}\n\
var most = vec4f(s.rgb, -9.0);\n\
var least = vec4f(s.rgb, 9.0);\n\
for (var i = 0; i < 16; i++) {\n\
let near = beside(v.uv, i, d.points[2].w);\n\
if (near.a > 0.0) {\n\
let like = screen(near.rgb, 0.8);\n\
most = select(most, vec4f(near.rgb, like), like > most.w);\n\
least = select(least, vec4f(near.rgb, like), like < least.w);\n\
}\n\
}\n\
let across = least.rgb - most.rgb;\n\
let hue = screen(least.rgb, 0.0);\n\
let tinted = (screen(s.rgb, 0.0) - hue) / max(screen(most.rgb, 0.0) - hue, 1e-3);\n\
let mixed = (1.0 - kept(most.w)) * clamp(1.0 - least.w / 0.3, 0.0, 1.0) * clamp(tinted * 10.0, 0.0, 1.0);\n\
var a = mix(kept(screen(s.rgb, 0.8)), clamp(dot(s.rgb - most.rgb, across) / max(dot(across, across), 1e-4), 0.0, 1.0), mixed);\n\
let back = mix(d.points[2].rgb, most.rgb, mixed);\n\
if (d.points[1].z > 0.0) {\n\
for (var i = 0; i < 16; i++) {\n\
let near = beside(v.uv, i, d.points[1].z);\n\
a = min(a, select(1.0, kept(screen(near.rgb, 0.8)), near.a > 0.0));\n\
}\n\
}\n\
if (d.points[1].w > 0.5) {\n\
return vec4f(vec3f(a) * s.a, s.a);\n\
}\n\
if (a <= 0.0) {\n\
return vec4f(0.0);\n\
}\n\
var c = floored(s.rgb - (1.0 - a) * back) / a;\n\
let extra = max(screen(c, 0.45), 0.0) * d.points[0].z * d.points[0].w;\n\
let y = dot(c, LUMA);\n\
let q = vec2f((c.b - y) / 1.8556, (c.r - y) / 1.5748) - d.points[0].xy * extra;\n\
let red = y + 1.5748 * q.y;\n\
let blue = y + 1.8556 * q.x;\n\
c = floored(vec3f(red, (y - LUMA.r * red - LUMA.b * blue) / LUMA.g, blue));\n\
return graded(c, s.a * a);\n\
}\n\
";

export const paint = "struct Paint {\n\
radii_x: vec4f,\n\
radii_y: vec4f,\n\
hole: vec4f,\n\
hole_x: vec4f,\n\
hole_y: vec4f,\n\
mode: vec4f,\n\
geo: vec4f,\n\
tile: vec4f,\n\
step: vec4f,\n\
art: vec4f,\n\
widths: vec4f,\n\
styles: vec4f,\n\
ring: vec4f,\n\
sides: array<vec4f, 4>,\n\
dashes: array<vec4f, 4>,\n\
at: array<vec4f, 8>,\n\
stops: array<vec4f, 32>,\n\
};\n\
@group(0) @binding(6) var<uniform> p: Paint;\n\
@group(0) @binding(7) var glyphs: texture_2d<f32>;\n\
const TAU = 6.28318530718;\n\
fn from_arc(q: vec2f, half: vec2f, c: vec2f, i: i32) -> vec2f {\n\
let side = vec2f(select(1.0, -1.0, i == 0 || i == 3), select(1.0, -1.0, i < 2));\n\
return q * side - half + c;\n\
}\n\
fn sd_corner(e: vec2f, c: vec2f) -> f32 {\n\
if (abs(c.x - c.y) < 0.01) {\n\
return length(e) - c.x;\n\
}\n\
let f = length(e / c);\n\
return (f - 1.0) * f / max(length(e / (c * c)), 1e-6);\n\
}\n\
fn sd_box(px: vec2f, r: vec4f, rx: vec4f, ry: vec4f) -> f32 {\n\
let half = r.zw * 0.5;\n\
let q = px - (r.xy + half);\n\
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
fn grain(sd: f32) -> f32 {\n\
if (d.mat[0].w != 1.0) {\n\
return 1.0;\n\
}\n\
return max(length(vec2f(dpdx(sd), dpdy(sd))), 1e-6);\n\
}\n\
fn soft(sd: f32) -> f32 {\n\
return 1.0 - smoothstep(-0.5, 0.5, sd / grain(sd));\n\
}\n\
fn grid(px: vec2f) -> vec2f {\n\
return vec2f(pixel(px, vec2f(1.0, 0.0)), pixel(px, vec2f(0.0, 1.0)));\n\
}\n\
fn inset_at(y: f32, c: vec2f) -> f32 {\n\
let k = max(c.y - y, 0.0) / max(c.y, 1e-6);\n\
return c.x * (1.0 - sqrt(max(1.0 - k * k, 0.0)));\n\
}\n\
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
fn shadow_at(px: vec2f) -> f32 {\n\
if (p.step.z > 0.0) {\n\
return blurred_box(px, d.rect, p.radii_x, p.radii_y, p.step.z);\n\
}\n\
return select(0.0, soft(sd_box(px, d.rect, p.radii_x, p.radii_y)), min(d.rect.z, d.rect.w) > 0.0);\n\
}\n\
fn in_tile(px: vec2f) -> vec2f {\n\
let q = px - p.tile.xy;\n\
return q - select(vec2f(0.0), floor(q / max(p.step.xy, vec2f(1e-6))) * p.step.xy, p.step.xy > vec2f(0.0));\n\
}\n\
fn along(q: f32, size: f32, step: f32, unit: f32) -> f32 {\n\
return select(clamp(min(q, size - q) / unit + 0.5, 0.0, 1.0), 1.0, step > 0.0 && step <= size + 1e-3);\n\
}\n\
fn stop_at(i: i32) -> f32 {\n\
return p.at[i / 4][i % 4];\n\
}\n\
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
fn plain(px: vec2f) -> vec4f {\n\
if (p.mode.y < 0.5) {\n\
return vec4f(d.color.rgb * d.color.a, d.color.a);\n\
}\n\
let q = in_tile(px);\n\
let unit = grid(px);\n\
return gradient(q) * along(q.x, p.tile.z, p.step.x, unit.x) * along(q.y, p.tile.w, p.step.y, unit.y);\n\
}\n\
fn picture_at(px: vec2f, unit: vec2f, lod: f32) -> vec4f {\n\
let q = in_tile(px) - p.art.xy;\n\
let seam = select(vec2f(0.0), p.step.xy, p.art.zw >= p.tile.zw - vec2f(1e-3));\n\
let inside = along(q.x, p.art.z, seam.x, unit.x) * along(q.y, p.art.w, seam.y, unit.y);\n\
return textureSampleLevel(img, samp, q / max(p.art.zw, vec2f(1e-3)), lod) * inside;\n\
}\n\
fn picture(px: vec2f) -> vec4f {\n\
let unit = grid(px);\n\
let each = vec2f(textureDimensions(img)) / max(p.art.zw, vec2f(1e-3));\n\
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
fn box_coverage(px: vec2f) -> f32 {\n\
let outer = soft(sd_box(px, d.rect, p.radii_x, p.radii_y));\n\
if (p.mode.x < 3.5 || (d.mat[0].w != 1.0 && (outer <= 0.0 || outer >= 1.0))) {\n\
return outer * thin(px, d.rect);\n\
}\n\
return under_border(outer, border(px).a) * thin(px, d.rect);\n\
}\n\
fn dash(s: f32, n: f32, w: f32, style: f32, on: f32, period: f32, unit: f32) -> f32 {\n\
let m = s - floor(s / period) * period;\n\
if (style > 1.5) {\n\
let near = min(m, period - m);\n\
return clamp(0.5 - (length(vec2f(near, n)) - w * 0.5) / unit, 0.0, 1.0);\n\
}\n\
return clamp(min(m, on - m) / unit + 0.5, 0.0, 1.0);\n\
}\n\
fn around(px: vec2f, r: vec4f, rx: vec4f, ry: vec4f) -> f32 {\n\
let half = r.zw * 0.5;\n\
let q = px - (r.xy + half);\n\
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
let k = atan2(e.y * c.x, e.x * c.y) / (TAU / 4.0);\n\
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
var side = 0;\n\
for (var i = 1; i < 4; i++) {\n\
side = select(side, i, depth[i] < depth[side]);\n\
}\n\
return p.sides[side] * c * select(ring, 1.0, p.styles.x > 1.5);\n\
}\n\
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
let third = max(w / 3.0, 1.0);\n\
let band = select(vec2f(depth[i], w - depth[i]), vec2f(-far, sd_box(px, p.hole, p.hole_x, p.hole_y)), round && has_hole);\n\
mine *= clamp((third - min(band.x, band.y)) / across + 0.5, 0.0, 1.0);\n\
}\n\
out += p.sides[i] * mine * ring;\n\
}\n\
return out;\n\
}\n\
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
@fragment\n\
fn fs_paint_image(v: VOut) -> @location(0) vec4f {\n\
return picture(v.px) * box_coverage(v.px) * d.params.z * clip_coverage(v.pos);\n\
}\n\
@fragment\n\
fn fs_paint_text(v: VOut) -> @location(0) vec4f {\n\
return plain(v.px) * glyph(v) * box_coverage(v.px) * d.params.z * clip_coverage(v.pos);\n\
}\n\
@fragment\n\
fn fs_paint_image_text(v: VOut) -> @location(0) vec4f {\n\
return picture(v.px) * glyph(v) * box_coverage(v.px) * d.params.z * clip_coverage(v.pos);\n\
}\n\
";

export const transitions = "// Transiciones entre dos escenas ya pintadas (Draw::Transition): va detrás de compose.wgsl, del que usa los uniformes y `vs`.\n\
//\n\
// Todas menos tr_zoom_blur son versiones en WGSL de efectos de GL Transitions (https://github.com/gl-transitions/gl-transitions):\n\
//   dissolve de hjm1fb, LinearBlur, ripple y swap de gre, crosswarp de Eke Péter, CrossZoom de rectalogic (adaptado por gre),\n\
//   DreamyZoom de Zeh Fernando, BookFlip de hong y FilmBurn de Anastasia Dunbar.\n\
//\n\
// MIT License. Copyright (c) 2017-present gl-transitions contributors\n\
// Permission is hereby granted, free of charge, to any person obtaining a copy of this software and associated documentation\n\
// files (the \"Software\"), to deal in the Software without restriction, including without limitation the rights to use, copy,\n\
// modify, merge, publish, distribute, sublicense, and/or sell copies of the Software, and to permit persons to whom the Software\n\
// is furnished to do so, subject to the following conditions: The above copyright notice and this permission notice shall be\n\
// included in all copies or substantial portions of the Software. THE SOFTWARE IS PROVIDED \"AS IS\", WITHOUT WARRANTY OF ANY\n\
// KIND, EXPRESS OR IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND\n\
// NONINFRINGEMENT. IN NO EVENT SHALL THE AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER LIABILITY,\n\
// WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM, OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR\n\
// OTHER DEALINGS IN THE SOFTWARE.\n\
//\n\
// Aquí `uv` va de 0 a 1 con la y hacia arriba, como en GLSL. Los uniformes: d.params.w es el avance, d.points[0] y [1] son los\n\
// parámetros de cada efecto y d.color, la esquina de la caja en las texturas (px) y lo que ocupan de ellas.\n\
@group(0) @binding(2) var before: texture_2d<f32>;\n\
@group(0) @binding(3) var after: texture_2d<f32>;\n\
const PI = 3.14159265358979;\n\
fn texel(uv: vec2f) -> vec2f {\n\
return clamp(d.color.xy + vec2f(uv.x, 1.0 - uv.y) * d.rect.zw, vec2f(0.5), d.color.zw - 0.5);\n\
}\n\
fn prev(uv: vec2f) -> vec4f {\n\
return textureSampleLevel(before, samp, texel(uv) / vec2f(textureDimensions(before)), 0.0);\n\
}\n\
fn next(uv: vec2f) -> vec4f {\n\
return textureSampleLevel(after, samp, texel(uv) / vec2f(textureDimensions(after)), 0.0);\n\
}\n\
fn up(v: VOut) -> vec2f {\n\
return vec2f(v.uv.x, 1.0 - v.uv.y);\n\
}\n\
override hdr: bool = false;\n\
fn shown(c: vec4f, v: VOut) -> vec4f {\n\
let a = clamp(c.a, 0.0, 1.0);\n\
return vec4f(select(clamp(c.rgb, vec3f(0.0), vec3f(a)), c.rgb, hdr), a) * d.params.z * coverage(v.px) * clip_coverage(v.pos);\n\
}\n\
fn rand2(co: vec2f) -> f32 {\n\
return fract(sin(dot(co, vec2f(12.9898, 78.233))) * 43758.5453);\n\
}\n\
@fragment\n\
fn tr_dissolve(v: VOut) -> @location(0) vec4f {\n\
let t = d.params.w;\n\
let old = prev(up(v));\n\
let c = old.rgb / max(old.a, 1e-5);\n\
let left = 0.5 + 0.5 * dot(c, vec3f(0.299, 0.587, 0.114)) - t;\n\
if (left < 0.001) {\n\
return shown(next(up(v)), v);\n\
}\n\
let heat = 1.0 - smoothstep(0.0, d.points[0].x, left);\n\
let burn = pow(mix(d.color2.rgb, d.extra.rgb, heat), vec3f(d.points[0].y)) * d.points[0].z;\n\
return shown(vec4f(mix(c, burn, heat * step(0.0001, t)) * old.a, old.a), v);\n\
}\n\
@fragment\n\
fn tr_linear_blur(v: VOut) -> @location(0) vec4f {\n\
let t = d.params.w;\n\
let reach = d.points[0].x * (0.5 - abs(0.5 - t));\n\
let n = 20;\n\
var a = vec4f(0.0);\n\
var b = vec4f(0.0);\n\
for (var i = 0; i < n * n; i++) {\n\
let uv = up(v) + reach * (vec2f(f32(i / n), f32(i % n)) / f32(n) - 0.5);\n\
a += prev(uv);\n\
b += next(uv);\n\
}\n\
return shown(mix(a, b, t) / f32(n * n), v);\n\
}\n\
@fragment\n\
fn tr_ripple(v: VOut) -> @location(0) vec4f {\n\
let t = d.params.w;\n\
let uv = up(v);\n\
let dir = uv - 0.5;\n\
let shift = dir * (sin(t * length(dir) * d.points[0].x - t * d.points[0].y) + 0.5) / 30.0 * t;\n\
return shown(mix(prev(uv + shift), next(uv), smoothstep(0.2, 1.0, t)), v);\n\
}\n\
@fragment\n\
fn tr_crosswarp(v: VOut) -> @location(0) vec4f {\n\
let uv = up(v);\n\
let x = smoothstep(0.0, 1.0, d.params.w * 2.0 + uv.x - 1.0);\n\
return shown(mix(prev((uv - 0.5) * (1.0 - x) + 0.5), next((uv - 0.5) * x + 0.5), x), v);\n\
}\n\
@fragment\n\
fn tr_cross_zoom(v: VOut) -> @location(0) vec4f {\n\
let t = d.params.w;\n\
let uv = up(v);\n\
var fade = select(1.0 - 0.5 * exp2(-20.0 * t + 10.0), 0.5 * exp2(20.0 * t - 10.0), t < 0.5);\n\
fade = select(select(fade, 1.0, t >= 1.0), 0.0, t <= 0.0);\n\
let force = d.points[0].x * 0.5 * (1.0 - cos(2.0 * PI * t));\n\
let to_center = vec2f(0.75 - 0.5 * t, 0.5) - uv;\n\
let offset = rand2(uv);\n\
var sum = vec4f(0.0);\n\
var total = 0.0;\n\
for (var i = 0; i <= 40; i++) {\n\
let part = (f32(i) + offset) / 40.0;\n\
let weight = 4.0 * (part - part * part);\n\
let at = uv + to_center * part * force;\n\
sum += mix(prev(at), next(at), fade) * weight;\n\
total += weight;\n\
}\n\
return shown(sum / total, v);\n\
}\n\
@fragment\n\
fn tr_dreamy_zoom(v: VOut) -> @location(0) vec4f {\n\
let t = d.params.w;\n\
let ratio = d.rect.z / d.rect.w;\n\
let half = select(2.0 - 2.0 * t, 2.0 * t, t < 0.5);\n\
let angle = d.points[0].x * PI / 80.0 * select(-half, half, t < 0.5);\n\
let q = (up(v) - 0.5) / mix(1.0, d.points[0].y, half) * vec2f(ratio, 1.0);\n\
let at = vec2f(cos(angle) * q.x - sin(angle) * q.y, sin(angle) * q.x + cos(angle) * q.y) / vec2f(ratio, 1.0) + 0.5;\n\
var c: vec4f;\n\
if (t < 0.5) {\n\
c = prev(at);\n\
} else {\n\
c = next(at);\n\
}\n\
return shown(vec4f(c.rgb + half * c.a, c.a), v);\n\
}\n\
fn within(p: vec2f) -> bool {\n\
return all(p > vec2f(0.0)) && all(p < vec2f(1.0));\n\
}\n\
fn on_floor(p: vec2f) -> vec2f {\n\
return p * vec2f(1.0, -1.2) + vec2f(0.0, -0.02);\n\
}\n\
@fragment\n\
fn tr_swap(v: VOut) -> @location(0) vec4f {\n\
let t = d.params.w;\n\
let uv = up(v);\n\
let slant = d.points[0].y;\n\
let go = mix(1.0, d.points[0].z, t);\n\
let come = mix(1.0, d.points[0].z, 1.0 - t);\n\
let a = (uv - vec2f(1.0, 0.5)) * vec2f(go / (1.0 - slant * t), go / (1.0 - go * slant * t * (0.5 - uv.x))) + vec2f(1.0, 0.5);\n\
let b = (uv - vec2f(0.0, 0.5)) * vec2f(come / (1.0 - slant * (1.0 - t)), come / (1.0 - come * slant * (1.0 - t) * uv.x)) + vec2f(0.0, 0.5);\n\
if (within(a) && (t < 0.5 || !within(b))) {\n\
return shown(prev(a), v);\n\
}\n\
if (within(b)) {\n\
return shown(next(b), v);\n\
}\n\
var c = vec3f(0.0);\n\
let fa = on_floor(a);\n\
let fb = on_floor(b);\n\
if (within(fa)) {\n\
c += prev(fa).rgb * d.points[0].x * fa.y;\n\
}\n\
if (within(fb)) {\n\
c += next(fb).rgb * d.points[0].x * fb.y;\n\
}\n\
return shown(vec4f(c, 1.0), v);\n\
}\n\
@fragment\n\
fn tr_book_flip(v: VOut) -> @location(0) vec4f {\n\
let t = d.params.w;\n\
let m = mat2x2f(d.points[0].xy, d.points[0].zw);\n\
let p = (up(v) - 0.5) * m + 0.5;\n\
let shade = vec4f(vec3f(max(0.7, abs(t - 0.5) * 2.0)), 1.0);\n\
let turned = p.x >= 1.0 - t;\n\
var at = p;\n\
let lifted = (p.x < 0.5) == turned;\n\
if (p.x < 0.5 && turned) {\n\
at = vec2f((p.x - 0.5) / (t - 0.5) * 0.5 + 0.5, (p.y - 0.5) / (0.5 + (1.0 - t) * (0.5 - p.x) / 0.5) * 0.5 + 0.5);\n\
} else if (p.x >= 0.5 && !turned) {\n\
at = vec2f((p.x - t) / (0.5 - t) * 0.5, (p.y - 0.5) / (0.5 + t * (p.x - 0.5) / 0.5) * 0.5 + 0.5);\n\
}\n\
let back = m * (at - 0.5) + 0.5;\n\
let lit = select(vec4f(1.0), shade, lifted);\n\
if (turned) {\n\
return shown(next(back) * lit, v);\n\
}\n\
return shown(prev(back) * lit, v);\n\
}\n\
fn rand1(co: f32) -> f32 {\n\
return fract(sin(co * 24.9898 + d.points[0].x) * 43758.5453);\n\
}\n\
fn rand3(co: vec2f, k: f32) -> f32 {\n\
return fract(sin(dot(co + 10.0, vec2f(12.9898 + k * 0.5, 78.233 + d.points[0].x))) * 43758.5453);\n\
}\n\
fn ease2(x: f32) -> f32 {\n\
return select(2.0 * x * x, 1.0 - 2.0 * (1.0 - x) * (1.0 - x), x > 0.5);\n\
}\n\
fn corners4(co: vec2f, k: f32) -> vec4f {\n\
let c = floor(co);\n\
return vec4f(rand3(c, k), rand3(c + vec2f(1.0, 0.0), k), rand3(c + vec2f(0.0, 1.0), k), rand3(c + vec2f(1.0, 1.0), k));\n\
}\n\
fn bilinear(c: vec4f, co: vec2f) -> f32 {\n\
let x = ease2(fract(co.x));\n\
return mix(mix(c.x, c.y, x), mix(c.z, c.w, x), ease2(fract(co.y)));\n\
}\n\
fn smooth_random(co: vec2f, k: f32) -> f32 {\n\
return bilinear(mix(corners4(co, floor(k)), corners4(co, floor(k + 1.0)), ease2(fract(k))), co);\n\
}\n\
@fragment\n\
fn tr_film_burn(v: VOut) -> @location(0) vec4f {\n\
let t = 1.0 - d.params.w;\n\
var p = v.uv;\n\
let open = sin(t * PI);\n\
var glow = 0.0;\n\
for (var i = 0.0; i < 13.0; i += 1.0) {\n\
glow += sin(p.x * rand1(i) * 6.0 + t * 8.0 + rand1(i + 1.43)) * sin(p.y * rand1(i + 4.4) * 6.0 + t * 6.0 + rand1(i + 2.4));\n\
let x = p.x - bilinear(corners4(vec2f(t * 1.3), i + 1.0), vec2f(t * 1.3));\n\
let sharp = mix(20.0, 70.0, rand1(i));\n\
glow += 1.0 - clamp(length(vec2f(x, p.y - smooth_random(vec2f(t * 0.5), i + 6.25))) * sharp, 0.0, 1.0);\n\
}\n\
glow = (glow + 4.0) / 11.0;\n\
let light = pow(abs(glow * vec3f(1.0, 0.7, 0.6)), vec3f(1.0, 2.0 - open, 1.3)) * open;\n\
p = (p - 0.5) * (1.0 + smooth_random(vec2f(t * 5.0), 6.3) * open * 0.05) + 0.5;\n\
let blur = open * 0.03;\n\
let turned = select(pow(2.0 * t, 10.0) / 2.0, 1.0 - pow(2.0 - 2.0 * t, 10.0) / 2.0, t > 0.5);\n\
var sum = vec4f(0.0);\n\
for (var i = 0.0; i < 50.0; i += 1.0) {\n\
let a = degrees(i / 50.0 * 360.0);\n\
let at = p + vec2f(cos(a), sin(a)) * (rand2(vec2f(i, p.x + p.y)) + blur) * blur;\n\
sum += mix(next(vec2f(at.x, 1.0 - at.y)), prev(vec2f(at.x, 1.0 - at.y)), turned);\n\
}\n\
sum /= 50.0;\n\
return shown(vec4f(sum.rgb + light * sum.a, sum.a), v);\n\
}\n\
@fragment\n\
fn tr_zoom_blur(v: VOut) -> @location(0) vec4f {\n\
let t = d.params.w;\n\
let ratio = d.rect.z / d.rect.w;\n\
let wide = vec2f(ratio, 1.0);\n\
let p = (up(v) - 0.5) * wide;\n\
let far = vec2f(t, 1.0 - t);\n\
let angle = d.points[0].x * vec2f(t, t - 1.0);\n\
let c = cos(angle);\n\
let s = sin(angle);\n\
let fit = 1.0 / (abs(c) + abs(s) * max(ratio, 1.0 / ratio));\n\
let a = vec2f(c.x * p.x - s.x * p.y, s.x * p.x + c.x * p.y) / wide * fit.x;\n\
let b = vec2f(c.y * p.x - s.y * p.y, s.y * p.x + c.y * p.y) / wide * fit.y;\n\
var sum = vec4f(0.0);\n\
for (var i = 0.0; i < 32.0; i += 1.0) {\n\
let z = 1.0 + (0.0125 - 0.375 * (i + 0.5) / 32.0) * far;\n\
sum += mix(prev(a * z.x + 0.5), next(b * z.y + 0.5), t);\n\
}\n\
return shown(sum / 32.0, v);\n\
}\n\
fn dice(c: vec2f, seed: f32) -> f32 {\n\
var h = (bitcast<u32>(i32(c.x)) * 1597334677u) ^ (bitcast<u32>(i32(c.y)) * 3812015801u) ^ (bitcast<u32>(seed) * 2654435769u);\n\
h = (h ^ (h >> 15u)) * 2246822519u;\n\
h = (h ^ (h >> 13u)) * 3266489917u;\n\
return f32((h ^ (h >> 16u)) >> 8u) / 16777215.0;\n\
}\n\
fn grain(p: vec2f, seed: f32) -> f32 {\n\
let c = floor(p);\n\
let f = smoothstep(vec2f(0.0), vec2f(1.0), p - c);\n\
return mix(mix(dice(c, seed), dice(c + vec2f(1.0, 0.0), seed), f.x), mix(dice(c + vec2f(0.0, 1.0), seed), dice(c + vec2f(1.0), seed), f.x), f.y);\n\
}\n\
@fragment\n\
fn tr_light_leak(v: VOut) -> @location(0) vec4f {\n\
let t = d.params.w;\n\
let seed = d.points[0].x;\n\
let wide = vec2f(d.rect.z / d.rect.w, 1.0);\n\
let p = (up(v) - 0.5) * wide;\n\
let turn = 2.0 * PI * (dice(vec2f(1.0, 7.0), seed) + 0.35 * smoothstep(0.3, 0.7, t));\n\
let side = vec2f(cos(turn), sin(turn));\n\
let drift = vec2f(t * 1.3, -t * 0.9);\n\
let wave = 0.65 * grain(p * 1.5 + drift, seed) + 0.35 * grain(p * 3.1 - drift, seed + 3.0) - 0.5;\n\
let reach = length(wide) * 0.5;\n\
let open = smoothstep(0.12, 0.5, min(t, 1.0 - t));\n\
let depth = dot(p, side) / reach + 0.9 * wave - 1.4 + 2.75 * open;\n\
let light = smoothstep(0.0, 0.55, depth) * min(open * 4.0, 1.0);\n\
let warm = smoothstep(-0.5, 0.6, dot(p, vec2f(-side.y, side.x)) + 0.8 * wave + 0.25 * side.x);\n\
let c = mix(vec3f(1.0, 0.58, 0.09), vec3f(1.0, 1.0, 0.24), warm);\n\
let a = -radians(d.points[0].y);\n\
let axis = vec3f(0.57735);\n\
let hue = c * cos(a) + cross(axis, c) * sin(a) + axis * dot(axis, c) * (1.0 - cos(a));\n\
return shown(vec4f(clamp(hue, vec3f(0.0), vec3f(1.0)) * mix(0.72, 1.0, light) * light, light), v);\n\
}\n\
";

export const smooth = "@group(0) @binding(0) var samp: sampler;\n\
@group(0) @binding(1) var a: texture_2d<f32>;\n\
@group(0) @binding(2) var b: texture_2d<f32>;\n\
@group(0) @binding(3) var flow: texture_2d<f32>;\n\
@group(0) @binding(4) var other: texture_2d<f32>;\n\
@group(0) @binding(5) var tensor: texture_2d<f32>;\n\
@group(0) @binding(6) var rest: texture_2d<f32>;\n\
@group(0) @binding(7) var edges: texture_2d<f32>;\n\
@group(0) @binding(8) var cut: texture_2d<f32>;\n\
@group(0) @binding(9) var<uniform> phase: vec4f;\n\
@vertex\n\
fn vs_all(@builtin(vertex_index) i: u32) -> @builtin(position) vec4f {\n\
return vec4f(vec2f(f32(i & 1u), f32(i >> 1u)) * 4.0 - 1.0, 0.0, 1.0);\n\
}\n\
fn color(t: texture_2d<f32>, p: vec2f) -> vec4f {\n\
return textureSampleLevel(t, samp, p / vec2f(textureDimensions(t)), 0.0);\n\
}\n\
fn rgb(t: texture_2d<f32>, p: vec2f) -> vec3f {\n\
return color(t, p).rgb;\n\
}\n\
fn near(t: texture_2d<f32>, p: vec2i) -> vec4f {\n\
return textureLoad(t, clamp(p, vec2i(0), vec2i(textureDimensions(t)) - 1), 0);\n\
}\n\
fn inside(t: texture_2d<f32>, p: vec2f) -> f32 {\n\
return select(0.0, 1.0, all(p > vec2f(-0.5)) && all(p < vec2f(textureDimensions(t)) + 0.5));\n\
}\n\
@fragment\n\
fn fs_copy(@builtin(position) at: vec4f) -> @location(0) vec4f {\n\
return near(a, vec2i(at.xy));\n\
}\n\
@fragment\n\
fn fs_half(@builtin(position) at: vec4f) -> @location(0) vec4f {\n\
let size = vec2f(textureDimensions(a));\n\
let p = at.xy * size / ceil(size / 2.0);\n\
var sum = vec4f(0.0);\n\
for (var i = 0; i < 4; i++) {\n\
sum += color(a, p + vec2f(f32(i & 1) - 0.5, f32(i >> 1u) - 0.5) * 1.5);\n\
}\n\
return sum / 4.0;\n\
}\n\
const AROUND = array<vec2f, 13>(vec2f(0, 0), vec2f(1, 0), vec2f(-1, 0), vec2f(0, 1), vec2f(0, -1), vec2f(1, 1), vec2f(-1, 1), vec2f(1, -1), vec2f(-1, -1), vec2f(2, 0), vec2f(-2, 0), vec2f(0, 2), vec2f(0, -2));\n\
fn apart(p: vec2f, q: vec2f) -> f32 {\n\
var d: array<vec3f, 13>;\n\
var mean = vec3f(0.0);\n\
for (var i = 0; i < 13; i++) {\n\
d[i] = rgb(a, p + AROUND[i]) - rgb(b, q + AROUND[i]);\n\
mean += d[i] / 13.0;\n\
}\n\
var sum = 0.0;\n\
for (var i = 0; i < 13; i++) {\n\
sum += min(dot(abs(d[i] - mean * 0.7), vec3f(1.0)), 0.6);\n\
}\n\
return sum / 13.0 + 0.1 * (1.0 - inside(b, q));\n\
}\n\
const REACH = 4;\n\
@fragment\n\
fn fs_first(@builtin(position) at: vec4f) -> @location(0) vec4f {\n\
var best = vec2f(0.0);\n\
var least = apart(at.xy, at.xy);\n\
for (var y = -REACH; y <= REACH; y++) {\n\
for (var x = -REACH; x <= REACH; x++) {\n\
let v = vec2f(f32(x), f32(y));\n\
let cost = apart(at.xy, at.xy + v) + 0.004 * length(v);\n\
if (cost < least) {\n\
least = cost;\n\
best = v;\n\
}\n\
}\n\
}\n\
return vec4f(best, 0.0, 0.0);\n\
}\n\
@fragment\n\
fn fs_next(@builtin(position) at: vec4f) -> @location(0) vec4f {\n\
let small = vec2f(textureDimensions(flow));\n\
let k = vec2f(textureDimensions(a)) / small;\n\
let p = at.xy / k;\n\
var best = color(flow, p).xy * k;\n\
var least = apart(at.xy, at.xy + best) - 0.003;\n\
for (var i = 0; i < 9; i++) {\n\
let v = near(flow, vec2i(floor(p + AROUND[i] * 1.5))).xy * k;\n\
let cost = apart(at.xy, at.xy + v);\n\
if (cost < least) {\n\
least = cost;\n\
best = v;\n\
}\n\
}\n\
if (apart(at.xy, at.xy) + 0.004 < least) {\n\
best = vec2f(0.0);\n\
}\n\
return vec4f(best, 0.0, 0.0);\n\
}\n\
const SPAN = 2;\n\
@fragment\n\
fn fs_median(@builtin(position) at: vec4f) -> @location(0) vec4f {\n\
let p = vec2i(at.xy);\n\
let c = near(a, p).rgb;\n\
var v: array<vec3f, 25>;\n\
var n = 0;\n\
for (var y = -SPAN; y <= SPAN; y++) {\n\
for (var x = -SPAN; x <= SPAN; x++) {\n\
let q = p + vec2i(x, y);\n\
let d = near(a, q).rgb - c;\n\
v[n] = vec3f(near(flow, q).xy, exp(-60.0 * dot(d, d) - 0.05 * f32(x * x + y * y)) + 0.001);\n\
n++;\n\
}\n\
}\n\
var best = v[12].xy;\n\
var least = 1e9;\n\
for (var i = 0; i < n; i++) {\n\
var sum = 0.0;\n\
for (var j = 0; j < n; j++) {\n\
sum += v[j].z * length(v[i].xy - v[j].xy);\n\
}\n\
if (sum < least) {\n\
least = sum;\n\
best = v[i].xy;\n\
}\n\
}\n\
return vec4f(best, 0.0, 0.0);\n\
}\n\
struct Tensor {\n\
@location(0) j: vec4f,\n\
@location(1) c: vec4f,\n\
};\n\
fn slope(t: texture_2d<f32>, p: vec2f, d: vec2f) -> vec3f {\n\
return ((rgb(t, p + d) - rgb(t, p - d)) * 8.0 - (rgb(t, p + 2.0 * d) - rgb(t, p - 2.0 * d))) / 12.0;\n\
}\n\
const X = vec2f(1.0, 0.0);\n\
const Y = vec2f(0.0, 1.0);\n\
@fragment\n\
fn fs_tensor(@builtin(position) at: vec4f) -> Tensor {\n\
let p = at.xy;\n\
let q = p + textureLoad(flow, vec2i(p), 0).xy;\n\
var o: Tensor;\n\
if (any(q < vec2f(0.0)) || any(q > vec2f(textureDimensions(b)))) {\n\
return o;\n\
}\n\
let from_x = slope(a, p, X);\n\
let from_y = slope(a, p, Y);\n\
let to_x = slope(b, q, X);\n\
let to_y = slope(b, q, Y);\n\
let there = rgb(b, q);\n\
let ix = (from_x + to_x) * 0.5;\n\
let iy = (from_y + to_y) * 0.5;\n\
let it = there - rgb(a, p);\n\
let ixx = rgb(b, q + X) + rgb(b, q - X) - 2.0 * there;\n\
let iyy = rgb(b, q + Y) + rgb(b, q - Y) - 2.0 * there;\n\
let ixy = (rgb(b, q + X + Y) + rgb(b, q - X - Y) - rgb(b, q + X - Y) - rgb(b, q - X + Y)) * 0.25;\n\
let ixt = to_x - from_x;\n\
let iyt = to_y - from_y;\n\
let n = 1.0 / (ix * ix + iy * iy + 0.0002);\n\
let nx = 1.0 / (ixx * ixx + ixy * ixy + 0.0002);\n\
let ny = 1.0 / (ixy * ixy + iyy * iyy + 0.0002);\n\
let w = n / sqrt(dot(n, it * it) + 0.01);\n\
let g = 0.7 / sqrt(dot(nx, ixt * ixt) + dot(ny, iyt * iyt) + 0.01);\n\
o.j = vec4f(\n\
dot(w, ix * ix) + g * (dot(nx, ixx * ixx) + dot(ny, ixy * ixy)),\n\
dot(w, ix * iy) + g * (dot(nx, ixx * ixy) + dot(ny, ixy * iyy)),\n\
dot(w, iy * iy) + g * (dot(nx, ixy * ixy) + dot(ny, iyy * iyy)), 0.0);\n\
o.c = vec4f(\n\
dot(w, ix * it) + g * (dot(nx, ixx * ixt) + dot(ny, ixy * iyt)),\n\
dot(w, iy * it) + g * (dot(nx, ixy * ixt) + dot(ny, iyy * iyt)), 0.0, 0.0);\n\
return o;\n\
}\n\
@fragment\n\
fn fs_edges(@builtin(position) at: vec4f) -> @location(0) vec4f {\n\
let p = vec2i(at.xy);\n\
let c = near(a, p).rgb;\n\
let v = near(flow, p).xy;\n\
var pull = vec2f(0.0);\n\
for (var i = 0; i < 2; i++) {\n\
let q = p + vec2i(1 - i, i);\n\
if (all(q < vec2i(textureDimensions(a)))) {\n\
let m = near(flow, q).xy - v;\n\
pull[i] = 0.045 * (exp(-12.0 * length(near(a, q).rgb - c)) + 0.02) / sqrt(dot(m, m) + 0.001);\n\
}\n\
}\n\
return vec4f(pull, 0.0, 0.0);\n\
}\n\
fn moved(p: vec2i) -> vec2f {\n\
return near(flow, p).xy + near(other, p).xy;\n\
}\n\
@fragment\n\
fn fs_solve(@builtin(position) at: vec4f) -> @location(0) vec4f {\n\
let p = vec2i(at.xy);\n\
let j = textureLoad(tensor, p, 0);\n\
let here = textureLoad(edges, p, 0).xy;\n\
let left = select(0.0, near(edges, p - vec2i(1, 0)).x, p.x > 0);\n\
let up = select(0.0, near(edges, p - vec2i(0, 1)).y, p.y > 0);\n\
let v = textureLoad(flow, p, 0).xy;\n\
let r = here.x * (moved(p + vec2i(1, 0)) - v) + here.y * (moved(p + vec2i(0, 1)) - v) + left * (moved(p - vec2i(1, 0)) - v) + up * (moved(p - vec2i(0, 1)) - v)\n\
- textureLoad(rest, p, 0).xy;\n\
let k = here.x + here.y + left + up + 1e-5;\n\
let m = vec2f(j.x, j.z) + k;\n\
return vec4f(vec2f(m.y * r.x - j.y * r.y, m.x * r.y - j.y * r.x) / (m.x * m.y - j.y * j.y), 0.0, 0.0);\n\
}\n\
@fragment\n\
fn fs_add(@builtin(position) at: vec4f) -> @location(0) vec4f {\n\
let p = vec2i(at.xy);\n\
let d = textureLoad(other, p, 0).xy;\n\
return vec4f(textureLoad(flow, p, 0).xy + d * min(1.0, 1.5 / max(length(d), 1e-4)), 0.0, 0.0);\n\
}\n\
@fragment\n\
fn fs_cut() -> @location(0) vec4f {\n\
let size = vec2i(textureDimensions(a));\n\
let n = f32(size.x * size.y);\n\
var mean = vec3f(0.0);\n\
for (var y = 0; y < size.y; y++) {\n\
for (var x = 0; x < size.x; x++) {\n\
mean += textureLoad(a, vec2i(x, y), 0).rgb / n;\n\
}\n\
}\n\
var bad = 0.0;\n\
var contrast = 0.0;\n\
for (var y = 0; y < size.y; y++) {\n\
for (var x = 0; x < size.x; x++) {\n\
let p = vec2f(f32(x), f32(y)) + 0.5;\n\
bad += apart(p, p + textureLoad(flow, vec2i(x, y), 0).xy) / n;\n\
contrast += dot(abs(textureLoad(a, vec2i(x, y), 0).rgb - mean), vec3f(1.0)) / n;\n\
}\n\
}\n\
return vec4f(select(0.0, 1.0, bad > 0.28 * max(contrast, 0.1)), 0.0, 0.0, 1.0);\n\
}\n\
fn motion(t: texture_2d<f32>, p: vec2f) -> vec2f {\n\
let k = vec2f(textureDimensions(a)) / vec2f(textureDimensions(t));\n\
return color(t, p / k).xy * k;\n\
}\n\
fn whence(t: texture_2d<f32>, p: vec2f, much: f32) -> vec2f {\n\
var q = p;\n\
for (var i = 0; i < 6; i++) {\n\
q = p - much * motion(t, q);\n\
}\n\
return q;\n\
}\n\
fn meets(p: vec2f, v: vec2f, k: vec2f) -> f32 {\n\
var sum = 0.0;\n\
for (var i = 0; i < 9; i++) {\n\
let q = p + AROUND[i] * 1.5 * k;\n\
sum += min(dot(abs(rgb(a, q - phase.x * v) - rgb(b, q + (1.0 - phase.x) * v)), vec3f(1.0)), 0.6);\n\
}\n\
return sum / 9.0;\n\
}\n\
@fragment\n\
fn fs_meet(@builtin(position) at: vec4f) -> @location(0) vec4f {\n\
if (textureLoad(cut, vec2i(0), 0).x > 0.5) {\n\
return vec4f(0.0, 0.0, 1.0, 0.0);\n\
}\n\
let t = phase.x;\n\
let k = vec2f(textureDimensions(a)) / vec2f(textureDimensions(flow));\n\
let p = at.xy * k;\n\
let from_a = whence(flow, p, t);\n\
let va = motion(flow, from_a);\n\
let from_b = whence(other, p, 1.0 - t);\n\
let vb = motion(other, from_b);\n\
let lost_a = length(va + motion(other, from_a + va));\n\
let lost_b = length(vb + motion(flow, from_b + vb));\n\
let miss_a = length(from_a + t * va - p);\n\
let miss_b = length(from_b + (1.0 - t) * vb - p);\n\
let cost_a = meets(p, va, k) + 0.04 * min(miss_a, 4.0) + 0.01 * min(lost_a, 8.0);\n\
let cost_b = meets(p, -vb, k) + 0.04 * min(miss_b, 4.0) + 0.01 * min(lost_b, 8.0);\n\
if (cost_a <= cost_b) {\n\
return vec4f(va, 1.0, mix(exp(-0.5 * lost_a), 1.0, 0.02));\n\
}\n\
return vec4f(-vb, mix(exp(-0.5 * lost_b), 1.0, 0.02), 1.0);\n\
}\n\
@fragment\n\
fn fs_calm(@builtin(position) at: vec4f) -> @location(0) vec4f {\n\
let p = vec2i(at.xy);\n\
var v: array<vec4f, 9>;\n\
var seen = vec2f(0.0);\n\
for (var i = 0; i < 9; i++) {\n\
v[i] = near(flow, p + vec2i(AROUND[i]));\n\
seen += v[i].zw / 9.0;\n\
}\n\
var best = v[0].xy;\n\
var least = 1e9;\n\
for (var i = 0; i < 9; i++) {\n\
var sum = 0.0;\n\
for (var j = 0; j < 9; j++) {\n\
sum += length(v[i].xy - v[j].xy);\n\
}\n\
if (sum < least) {\n\
least = sum;\n\
best = v[i].xy;\n\
}\n\
}\n\
return vec4f(best, seen);\n\
}\n\
@fragment\n\
fn fs_paint(@builtin(position) at: vec4f) -> @location(0) vec4f {\n\
let t = phase.x;\n\
let p = at.xy;\n\
let q = p / vec2f(textureDimensions(a)) * vec2f(textureDimensions(flow)) - 0.5;\n\
let f = fract(q);\n\
var sum = vec4f(0.0);\n\
for (var i = 0; i < 4; i++) {\n\
let c = vec2f(f32(i & 1), f32(i >> 1u));\n\
let m = near(flow, vec2i(floor(q) + c));\n\
let pa = p - t * m.xy;\n\
let pb = p + (1.0 - t) * m.xy;\n\
let wa = (1.0 - t) * m.z * inside(a, pa) + 1e-4;\n\
let wb = t * m.w * inside(b, pb) + 1e-4;\n\
let u = mix(1.0 - f, f, c);\n\
sum += u.x * u.y * (color(a, pa) * wa + color(b, pb) * wb) / (wa + wb);\n\
}\n\
return sum;\n\
}\n\
";
