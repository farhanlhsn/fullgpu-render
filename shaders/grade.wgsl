// Corrección de color y chroma key de una capa (Filter::Grade del motor): va detrás de compose.wgsl, del que usa los uniformes y `vs`.
// Los números de cada pasada los prepara sdk/grade.mjs y llegan en d.points. d.params.x es 1 en la última: hasta entonces un color puede
// pasar de 1, y así lo que una pasada aclara de más lo recupera la siguiente.

// Una tabla (.cube) en filas de 1024 téxeles. Los cinco primeros: puntos por lado de la de 3 dimensiones; los de la de una (n = x * 256 + y);
// y los colores en que empieza y acaba lo que cubre cada una. Los colores, desde el octavo: primero los de una dimensión.
@group(0) @binding(3) var table: texture_2d<f32>;

const LUMA = vec3f(0.2126, 0.7152, 0.0722);

// En una salida HDR hay colores que pasan de 1 (más claros que el blanco) o bajan de 0 (los que no caben en BT.709): no se recortan.
override hdr: bool = false;

fn straight(uv: vec2f) -> vec4f {
  let s = textureSampleLevel(img, samp, video_uv(uv), 0.0);
  return vec4f(s.rgb / max(s.a, 1e-5), s.a);
}

fn graded(c: vec3f, a: f32) -> vec4f {
  return vec4f(select(c, clamp(c, vec3f(0.0), vec3f(1.0)), d.params.x > 0.5 && !hdr) * a, a);
}

fn to_linear(c: vec3f) -> vec3f {
  return select(pow((c + 0.055) / 1.055, vec3f(2.4)), c / 12.92, c <= vec3f(0.04045));
}

fn to_srgb(c: vec3f) -> vec3f {
  return select(1.055 * pow(c, vec3f(1.0 / 2.4)) - 0.055, c * 12.92, c <= vec3f(0.0031308));
}

// Lo que no puede ser negativo, salvo los colores vivos del HDR.
fn floored(c: vec3f) -> vec3f {
  return select(max(c, vec3f(0.0)), c, hdr);
}

fn sided(c: vec3f) -> vec3f {
  return select(vec3f(1.0), sign(c), hdr);
}

// Matiz de `c`, de 0 a 1; `chroma` es max - min.
fn hue_of(c: vec3f, top: f32, chroma: f32) -> f32 {
  if (chroma <= 1e-6) {
    return 0.0;
  }
  var h = 4.0 + (c.r - c.g) / chroma;
  if (top == c.r) {
    h = (c.g - c.b) / chroma;
  } else if (top == c.g) {
    h = 2.0 + (c.b - c.r) / chroma;
  }
  return fract(h / 6.0);
}

// Lo que piden para el matiz `h` los ajustes por color (desde d.points[6]): giro, saturación y luz. Entre dos colores se pasa de uno a otro.
fn bands(h: f32) -> vec3f {
  var at = array<f32, 9>(0.0, 30.0, 60.0, 120.0, 180.0, 240.0, 270.0, 300.0, 360.0);
  let deg = h * 360.0;
  var i = 0;
  while (i < 7 && deg >= at[i + 1]) {
    i++;
  }
  return mix(d.points[6 + i].xyz, d.points[6 + (i + 1) % 8].xyz, smoothstep(at[i], at[i + 1], deg));
}

// d.points: 0 a 2, la matriz del color lineal (exposición y balance de blancos) y en w el contraste, la saturación y la intensidad; 3, 4 y 5,
// las ruedas (sombras, medios tonos y luces), y en w de las dos primeras, si hay ajustes por color y si hay matriz.
@fragment
fn gr_balance(v: VOut) -> @location(0) vec4f {
  let s = straight(v.uv);
  var c = s.rgb;
  if (d.points[4].w > 0.5) {
    c = floored(c);
    let l = sided(c) * to_linear(abs(c));
    c = floored(vec3f(dot(d.points[0].xyz, l), dot(d.points[1].xyz, l), dot(d.points[2].xyz, l)));
    c = sided(c) * to_srgb(abs(c));
  }
  c = d.points[5].xyz * (c + d.points[3].xyz * (1.0 - c));
  let gamma = d.points[4].xyz;
  let up = floored(c);
  c = select(sided(up) * pow(abs(up), 1.0 / gamma), c, gamma == vec3f(1.0));
  c = (c - 0.5) * d.points[0].w + 0.5;
  if (d.points[3].w > 0.5) {
    let top = max(c.r, max(c.g, c.b));
    let low = min(c.r, min(c.g, c.b));
    let h = hue_of(c, top, top - low);
    let b = bands(h);
    let k = abs(fract(h + b.x + vec3f(0.0, 2.0 / 3.0, 1.0 / 3.0)) * 6.0 - 3.0) - 1.0;
    let turned = select(low + (top - low) * clamp(k, vec3f(0.0), vec3f(1.0)), c, b.x == 0.0);
    let y = dot(turned, LUMA);
    c = (y + (turned - y) * b.y) * (1.0 + b.z * clamp((top - low) / max(top, 1e-5), 0.0, 1.0));
  }
  let y = dot(c, LUMA);
  let strong = clamp(max(c.r, max(c.g, c.b)) - min(c.r, min(c.g, c.b)), 0.0, 1.0);
  return graded(y + (c - y) * d.points[1].w * (1.0 + d.points[2].w * (1.0 - strong)), s.a);
}

fn knot(i: i32) -> vec2f {
  let two = d.points[1 + i / 2];
  return select(two.zw, two.xy, i % 2 == 0);
}

// Pendiente en el punto `i` de una curva: la media armónica de las de sus lados, y 0 en un pico, para que no se pase de los puntos.
fn slope(i: i32, first: i32, last: i32) -> f32 {
  let p = knot(i);
  let a = p - knot(max(i - 1, first));
  let b = knot(min(i + 1, last)) - p;
  if (i == first) {
    return b.y / b.x;
  }
  if (i == last) {
    return a.y / a.x;
  }
  let sa = a.y / a.x;
  let sb = b.y / b.x;
  if (sa * sb <= 0.0) {
    return 0.0;
  }
  return 3.0 * (a.x + b.x) / ((2.0 * b.x + a.x) / sa + (b.x + 2.0 * a.x) / sb);
}

// La curva suave que pasa por los `n` puntos que empiezan en `first`; fuera de ellos, plana. En HDR, lo que pasa del blanco o baja del negro
// se le suma tal cual: una curva no dice nada de eso.
fn curve(at: f32, first: i32, n: i32) -> f32 {
  if (n == 0) {
    return at;
  }
  if (hdr) {
    let x = clamp(at, 0.0, 1.0);
    return within(x, first, n) + at - x;
  }
  return within(at, first, n);
}

fn within(x: f32, first: i32, n: i32) -> f32 {
  let last = first + n - 1;
  if (x <= knot(first).x) {
    return knot(first).y;
  }
  if (x >= knot(last).x) {
    return knot(last).y;
  }
  var i = first;
  while (i < last - 1 && x >= knot(i + 1).x) {
    i++;
  }
  let p = knot(i);
  let q = knot(i + 1);
  let w = q.x - p.x;
  let t = (x - p.x) / w;
  let t2 = t * t;
  let t3 = t2 * t;
  return (2.0 * t3 - 3.0 * t2 + 1.0) * p.y + (t3 - 2.0 * t2 + t) * w * slope(i, first, last) + (3.0 * t2 - 2.0 * t3) * q.y + (t3 - t2) * w * slope(i + 1, first, last);
}

// d.points[0]: cuántos puntos llevan las curvas del rojo, del verde, del azul y de los tres; detrás, los puntos, de dos en dos. La de los tres va al final.
@fragment
fn gr_curves(v: VOut) -> @location(0) vec4f {
  let s = straight(v.uv);
  let n = vec4i(d.points[0]);
  let c = vec3f(curve(s.r, 0, n.x), curve(s.g, n.x, n.y), curve(s.b, n.x + n.y, n.z));
  let at = n.x + n.y + n.z;
  return graded(vec3f(curve(c.r, at, n.w), curve(c.g, at, n.w), curve(c.b, at, n.w)), s.a);
}

fn cell(i: i32) -> vec3f {
  return textureLoad(table, vec2i(i % 1024, i / 1024), 0).rgb;
}

fn row(x: f32, n: i32, channel: i32) -> f32 {
  let p = clamp(x, 0.0, 1.0) * f32(n - 1);
  let i = min(i32(p), n - 2);
  return mix(cell(8 + i)[channel], cell(9 + i)[channel], p - f32(i));
}

// El color `c` en la tabla de `n` puntos por lado que empieza en el téxel `first`, entre los cuatro vértices del tetraedro en que cae.
fn cube(c: vec3f, first: i32, n: i32) -> vec3f {
  let p = clamp(c, vec3f(0.0), vec3f(1.0)) * f32(n - 1);
  let i = min(vec3i(p), vec3i(n - 2));
  let f = p - vec3f(i);
  let step = vec3i(1, n, n * n);
  let base = first + i.x + i.y * n + i.z * n * n;
  // De un vértice al opuesto, primero por el eje en que está más lejos y al final por el que menos.
  var a = step.z;
  var b = step.x;
  var w = f.zyx;
  if (f.r >= f.g) {
    if (f.g >= f.b) {
      a = step.x; b = step.z; w = f.rgb;
    } else if (f.r >= f.b) {
      a = step.x; b = step.y; w = f.rbg;
    } else {
      a = step.z; b = step.y; w = f.brg;
    }
  } else if (f.r >= f.b) {
    a = step.y; b = step.z; w = f.grb;
  } else if (f.g >= f.b) {
    a = step.y; b = step.x; w = f.gbr;
  }
  let far = step.x + step.y + step.z;
  return cell(base) * (1.0 - w.x) + cell(base + a) * (w.x - w.y) + cell(base + far - b) * (w.y - w.z) + cell(base + far) * w.z;
}

// d.points[0].x: cuánto se nota.
@fragment
fn gr_lut(v: VOut) -> @location(0) vec4f {
  let s = straight(v.uv);
  let n3 = i32(cell(0).x);
  let n1 = i32(cell(0).y * 256.0 + cell(0).z);
  var c = clamp(s.rgb, vec3f(0.0), vec3f(1.0));
  let over = select(vec3f(0.0), s.rgb - c, hdr); // como en las curvas
  if (n1 > 0) {
    let p = (c - cell(1)) / (cell(2) - cell(1));
    c = vec3f(row(p.r, n1, 0), row(p.g, n1, 1), row(p.b, n1, 2));
  }
  if (n3 > 0) {
    c = cube((c - cell(3)) / (cell(4) - cell(3)), 8 + n1, n3);
  }
  return graded(mix(s.rgb, c + over, d.points[0].x), s.a);
}

// Cuánto tiene `c` del tono de la pantalla: 1 si es ella y 0 o menos si no se le parece. En el plano de Cb y Cr, lo que avanza hacia su tono
// menos `aside` veces lo que se aparta a los lados.
fn screen(c: vec3f, aside: f32) -> f32 {
  let y = dot(c, LUMA);
  let q = vec2f((c.b - y) / 1.8556, (c.r - y) / 1.5748);
  let k = d.points[0].xy;
  return (dot(q, k) - aside * abs(q.x * k.y - q.y * k.x)) / d.points[0].z;
}

// Cuánto se ve de algo que se parece así a la pantalla.
fn kept(likeness: f32) -> f32 {
  return clamp((d.points[1].x - likeness) / (d.points[1].x - d.points[1].y), 0.0, 1.0);
}

// El vecino `i` de 16: ocho a `r` px y ocho a la mitad.
fn beside(uv: vec2f, i: i32, r: f32) -> vec4f {
  let t = (f32(i) + select(0.5, 0.0, i < 8)) * 0.78539816;
  return straight(uv + select(0.5, 1.0, i < 8) * r * vec2f(cos(t), sin(t)) / d.quad.zw);
}

// Quita una pantalla de color. d.points: 0, su tono (hacia dónde y cuánto) y qué parte de su reflejo se quita; 1, desde qué parecido no se
// ve nada y hasta cuál se ve todo, los px que se come al borde y si se enseña el recorte en vez de la imagen; 2, su color, y hasta cuántos
// px de ella es borde.
@fragment
fn gr_key(v: VOut) -> @location(0) vec4f {
  let s = straight(v.uv);
  if (s.a <= 0.0) {
    return vec4f(0.0);
  }
  // Lo que más y lo que menos se le parece de lo que hay al lado.
  var most = vec4f(s.rgb, -9.0);
  var least = vec4f(s.rgb, 9.0);
  for (var i = 0; i < 16; i++) {
    let near = beside(v.uv, i, d.points[2].w);
    if (near.a > 0.0) {
      let like = screen(near.rgb, 0.8);
      most = select(most, vec4f(near.rgb, like), like > most.w);
      least = select(least, vec4f(near.rgb, like), like < least.w);
    }
  }
  // En el borde, un tono a medio camino es una mezcla de los dos, y lo que tiene de cada uno dice cuánto se ve. Más adentro es un color de
  // verdad, como un verde oliva. En un cristal no hay nada entero al lado: vale lo que diga su color.
  let across = least.rgb - most.rgb;
  let hue = screen(least.rgb, 0.0);
  let tinted = (screen(s.rgb, 0.0) - hue) / max(screen(most.rgb, 0.0) - hue, 1e-3);
  let mixed = (1.0 - kept(most.w)) * clamp(1.0 - least.w / 0.3, 0.0, 1.0) * clamp(tinted * 10.0, 0.0, 1.0);
  var a = mix(kept(screen(s.rgb, 0.8)), clamp(dot(s.rgb - most.rgb, across) / max(dot(across, across), 1e-4), 0.0, 1.0), mixed);
  let back = mix(d.points[2].rgb, most.rgb, mixed);
  if (d.points[1].z > 0.0) {
    for (var i = 0; i < 16; i++) {
      let near = beside(v.uv, i, d.points[1].z);
      a = min(a, select(1.0, kept(screen(near.rgb, 0.8)), near.a > 0.0));
    }
  }
  if (d.points[1].w > 0.5) {
    return vec4f(vec3f(a) * s.a, s.a);
  }
  if (a <= 0.0) {
    return vec4f(0.0);
  }
  // En lo translúcido se ve la pantalla a través: se quita su parte.
  var c = floored(s.rgb - (1.0 - a) * back) / a;
  // Para el reflejo cuentan también los tonos de los lados: la piel con algo de verde es amarilla.
  let extra = max(screen(c, 0.45), 0.0) * d.points[0].z * d.points[0].w;
  let y = dot(c, LUMA);
  let q = vec2f((c.b - y) / 1.8556, (c.r - y) / 1.5748) - d.points[0].xy * extra;
  let red = y + 1.5748 * q.y;
  let blue = y + 1.8556 * q.x;
  c = floored(vec3f(red, (y - LUMA.r * red - LUMA.b * blue) / LUMA.g, blue));
  return graded(c, s.a * a);
}
