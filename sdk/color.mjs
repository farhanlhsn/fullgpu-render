// Colores de CSS (Color 4 y color-mix de Color 5) -> sRGB. Lo que queda fuera de sRGB se recorta canal a canal, como al
// pintar en una pantalla sRGB.

// Nombres de CSS: "nombre rrggbb" seguidos.
const NAMES = `aliceblue f0f8ff antiquewhite faebd7 aqua 00ffff aquamarine 7fffd4 azure f0ffff beige f5f5dc bisque ffe4c4 black 000000
blanchedalmond ffebcd blue 0000ff blueviolet 8a2be2 brown a52a2a burlywood deb887 cadetblue 5f9ea0 chartreuse 7fff00 chocolate d2691e
coral ff7f50 cornflowerblue 6495ed cornsilk fff8dc crimson dc143c cyan 00ffff darkblue 00008b darkcyan 008b8b darkgoldenrod b8860b
darkgray a9a9a9 darkgreen 006400 darkgrey a9a9a9 darkkhaki bdb76b darkmagenta 8b008b darkolivegreen 556b2f darkorange ff8c00
darkorchid 9932cc darkred 8b0000 darksalmon e9967a darkseagreen 8fbc8f darkslateblue 483d8b darkslategray 2f4f4f darkslategrey 2f4f4f
darkturquoise 00ced1 darkviolet 9400d3 deeppink ff1493 deepskyblue 00bfff dimgray 696969 dimgrey 696969 dodgerblue 1e90ff
firebrick b22222 floralwhite fffaf0 forestgreen 228b22 fuchsia ff00ff gainsboro dcdcdc ghostwhite f8f8ff gold ffd700 goldenrod daa520
gray 808080 green 008000 greenyellow adff2f grey 808080 honeydew f0fff0 hotpink ff69b4 indianred cd5c5c indigo 4b0082 ivory fffff0
khaki f0e68c lavender e6e6fa lavenderblush fff0f5 lawngreen 7cfc00 lemonchiffon fffacd lightblue add8e6 lightcoral f08080
lightcyan e0ffff lightgoldenrodyellow fafad2 lightgray d3d3d3 lightgreen 90ee90 lightgrey d3d3d3 lightpink ffb6c1 lightsalmon ffa07a
lightseagreen 20b2aa lightskyblue 87cefa lightslategray 778899 lightslategrey 778899 lightsteelblue b0c4de lightyellow ffffe0
lime 00ff00 limegreen 32cd32 linen faf0e6 magenta ff00ff maroon 800000 mediumaquamarine 66cdaa mediumblue 0000cd mediumorchid ba55d3
mediumpurple 9370db mediumseagreen 3cb371 mediumslateblue 7b68ee mediumspringgreen 00fa9a mediumturquoise 48d1cc mediumvioletred c71585
midnightblue 191970 mintcream f5fffa mistyrose ffe4e1 moccasin ffe4b5 navajowhite ffdead navy 000080 oldlace fdf5e6 olive 808000
olivedrab 6b8e23 orange ffa500 orangered ff4500 orchid da70d6 palegoldenrod eee8aa palegreen 98fb98 paleturquoise afeeee
palevioletred db7093 papayawhip ffefd5 peachpuff ffdab9 peru cd853f pink ffc0cb plum dda0dd powderblue b0e0e6 purple 800080
rebeccapurple 663399 red ff0000 rosybrown bc8f8f royalblue 4169e1 saddlebrown 8b4513 salmon fa8072 sandybrown f4a460 seagreen 2e8b57
seashell fff5ee sienna a0522d silver c0c0c0 skyblue 87ceeb slateblue 6a5acd slategray 708090 slategrey 708090 snow fffafa
springgreen 00ff7f steelblue 4682b4 tan d2b48c teal 008080 thistle d8bfd8 tomato ff6347 turquoise 40e0d0 violet ee82ee wheat f5deb3
white ffffff whitesmoke f5f5f5 yellow ffff00 yellowgreen 9acd32 transparent 00000000`.split(/\s+/);
const NAMED = new Map(NAMES.flatMap((n, i) => (i % 2 ? [] : [[n, NAMES[i + 1]]])));

// ---------- Espacios de color: todos pasan por sRGB lineal ----------

const times = (m, [a, b, c]) => m.map(([x, y, z]) => x * a + y * b + z * c);
const linear = (v) => (Math.abs(v) <= 0.04045 ? v / 12.92 : Math.sign(v) * ((Math.abs(v) + 0.055) / 1.055) ** 2.4);
const encoded = (v) => (Math.abs(v) <= 0.0031308 ? v * 12.92 : Math.sign(v) * (1.055 * Math.abs(v) ** (1 / 2.4) - 0.055));
const turn = (h) => ((h % 360) + 360) % 360;

const LINEAR_TO_LMS = [[0.4122214708, 0.5363325363, 0.0514459929], [0.2119034982, 0.6806995451, 0.1073969566], [0.0883024619, 0.2817188376, 0.6299787005]];
const LMS_TO_LINEAR = [[4.0767416621, -3.3077115913, 0.2309699292], [-1.2684380046, 2.6097574011, -0.3413193965], [-0.0041960863, -0.7034186147, 1.707614701]];
const LMS_TO_OKLAB = [[0.2104542553, 0.793617785, -0.0040720468], [1.9779984951, -2.428592205, 0.4505937099], [0.0259040371, 0.7827717662, -0.808675766]];
const OKLAB_TO_LMS = [[1, 0.3963377774, 0.2158037573], [1, -0.1055613458, -0.0638541728], [1, -0.0894841775, -1.291485548]];
// Lab de CSS usa el blanco D50: estas matrices ya llevan la adaptación desde el D65 de sRGB.
const LINEAR_TO_XYZ50 = [[0.4360747, 0.3850649, 0.1430804], [0.2225045, 0.7168786, 0.0606169], [0.0139322, 0.0971045, 0.7141733]];
const XYZ50_TO_LINEAR = [[3.1338561, -1.6168667, -0.4906146], [-0.9787684, 1.9161415, 0.033454], [0.0719453, -0.2289914, 1.4052427]];
const LINEAR_TO_XYZ65 = [[0.4123908, 0.3575843, 0.1804808], [0.212639, 0.7151687, 0.0721923], [0.0193308, 0.1191948, 0.9505322]];
const XYZ65_TO_LINEAR = [[3.2409699, -1.5373832, -0.4986108], [-0.9692436, 1.8759675, 0.0415551], [0.0556301, -0.203977, 1.0569715]];
const P3_TO_LINEAR = [[1.2249402, -0.2249402, 0], [-0.0420569, 1.0420569, 0], [-0.0196376, -0.0786361, 1.0982736]];
const LINEAR_TO_P3 = [[0.8224621, 0.1775379, 0], [0.0331942, 0.9668058, 0], [0.0170827, 0.0723974, 0.9105199]];
const D50 = [0.9642956, 1, 0.8251046];

const polar = ([l, a, b]) => [l, Math.hypot(a, b), turn((Math.atan2(b, a) * 180) / Math.PI)];
const flat = ([l, c, h]) => [l, c * Math.cos((h * Math.PI) / 180), c * Math.sin((h * Math.PI) / 180)];

const oklab = { to: (v) => times(LMS_TO_LINEAR, times(OKLAB_TO_LMS, v).map((x) => x ** 3)), from: (v) => times(LMS_TO_OKLAB, times(LINEAR_TO_LMS, v).map(Math.cbrt)) };
const lab = {
  to: ([l, a, b]) => {
    const y = (l + 16) / 116;
    const f = [a / 500 + y, y, y - b / 200].map((t) => (t > 6 / 29 ? t ** 3 : (116 * t - 16) / 903.2963));
    return times(XYZ50_TO_LINEAR, f.map((v, i) => v * D50[i]));
  },
  from: (v) => {
    const [x, y, z] = times(LINEAR_TO_XYZ50, v).map((t, i) => t / D50[i]).map((t) => (t > 216 / 24389 ? Math.cbrt(t) : (903.2963 * t + 16) / 116));
    return [116 * y - 16, 500 * (x - y), 200 * (y - z)];
  },
};

/** hsl con s y l de 0 a 1 -> rgb de 0 a 1. */
function hslToRgb([h, s, l]) {
  const c = (1 - Math.abs(2 * l - 1)) * s;
  const hp = turn(h) / 60;
  const x = c * (1 - Math.abs((hp % 2) - 1));
  const rgb = hp < 1 ? [c, x, 0] : hp < 2 ? [x, c, 0] : hp < 3 ? [0, c, x] : hp < 4 ? [0, x, c] : hp < 5 ? [x, 0, c] : [c, 0, x];
  return rgb.map((v) => v + l - c / 2);
}
function rgbToHsl([r, g, b]) {
  const [max, min] = [Math.max(r, g, b), Math.min(r, g, b)];
  const [l, d] = [(max + min) / 2, max - min];
  if (!d) return [0, 0, l];
  const h = max === r ? (g - b) / d : max === g ? (b - r) / d + 2 : (r - g) / d + 4;
  return [turn(h * 60), d / (1 - Math.abs(2 * l - 1)), l];
}
const hwbToRgb = ([h, w, b]) => (w + b >= 1 ? Array(3).fill(w / (w + b)) : hslToRgb([h, 1, 0.5]).map((v) => v * (1 - w - b) + w));
const rgbToHwb = (rgb) => [rgbToHsl(rgb)[0], Math.min(...rgb), 1 - Math.max(...rgb)];

/** Cada espacio: de sus coordenadas a sRGB (0 a 1, sin recortar) y vuelta; `hue`: cuál de ellas es un ángulo. */
const viaLinear = ({ to, from }) => ({ to: (v) => to(v).map(encoded), from: (v) => from(v.map(linear)) });
const matrix = (to, from) => viaLinear({ to: (v) => times(to, v), from: (v) => times(from, v) });
const SPACES = {
  srgb: { to: (v) => v, from: (v) => v },
  "srgb-linear": viaLinear({ to: (v) => v, from: (v) => v }),
  hsl: { to: hslToRgb, from: rgbToHsl, hue: 0 },
  hwb: { to: hwbToRgb, from: rgbToHwb, hue: 0 },
  oklab: viaLinear(oklab),
  oklch: { ...viaLinear({ to: (v) => oklab.to(flat(v)), from: (v) => polar(oklab.from(v)) }), hue: 2 },
  lab: viaLinear(lab),
  lch: { ...viaLinear({ to: (v) => lab.to(flat(v)), from: (v) => polar(lab.from(v)) }), hue: 2 },
  "display-p3": viaLinear({ to: (v) => times(P3_TO_LINEAR, v.map(linear)), from: (v) => times(LINEAR_TO_P3, v).map(encoded) }),
  xyz: matrix(XYZ65_TO_LINEAR, LINEAR_TO_XYZ65),
  "xyz-d65": matrix(XYZ65_TO_LINEAR, LINEAR_TO_XYZ65),
  "xyz-d50": matrix(XYZ50_TO_LINEAR, LINEAR_TO_XYZ50),
};

// ---------- Lectura ----------

const ANGLE = { deg: 1, rad: 180 / Math.PI, turn: 360, grad: 0.9, "": 1 };

/** Número de una función de color: `full` es lo que vale el 100 %. NaN si no lo es. */
function amount(t, full = 1) {
  if (t === "none") return 0;
  return /^[-+]?(\d+\.?\d*|\.\d+)(e[-+]?\d+)?%$/i.test(t) ? (Number(t.slice(0, -1)) / 100) * full : /^[-+]?(\d+\.?\d*|\.\d+)(e[-+]?\d+)?$/i.test(t) ? Number(t) : NaN;
}
function hue(t) {
  if (t === "none") return 0;
  const m = t.match(/^([-+]?[\d.]+(?:e[-+]?\d+)?)(deg|rad|turn|grad|)$/i);
  return m ? Number(m[1]) * ANGLE[m[2].toLowerCase()] : NaN;
}

/** Cómo se leen los tres primeros argumentos de cada función, en las coordenadas de su espacio. */
const percent = (t) => (t === "none" ? 0 : Math.min(1, Math.max(0, parseFloat(t) / 100)));
const some = (full) => (t) => amount(t, full);
const light = (full) => (t) => Math.min(full, Math.max(0, amount(t, full)));
const chroma = (full) => (t) => Math.max(0, amount(t, full));
const FUNCTIONS = {
  hsl: [hue, percent, percent],
  hwb: [hue, percent, percent],
  oklab: [light(1), some(0.4), some(0.4)],
  oklch: [light(1), chroma(0.4), hue],
  lab: [light(100), some(125), some(125)],
  lch: [light(100), chroma(150), hue],
};

const split = (s) => {
  const out = [""];
  let depth = 0;
  for (const ch of s) {
    if (ch === "(") depth++;
    if (ch === ")") depth--;
    if (ch === "," && !depth) out.push("");
    else out[out.length - 1] += ch;
  }
  return out.map((p) => p.trim());
};

const clamp01 = (v) => Math.min(1, Math.max(0, v));

/** color-mix(in <espacio> [<rumbo> hue], c1 p1, c2 p2) -> [r, g, b, a] de 0 a 1, o null. */
function colorMix(args, current) {
  const [how, ...rest] = split(args);
  const [, space, route = "shorter"] = how.match(/^in\s+([\w-]+)(?:\s+(shorter|longer|increasing|decreasing)\s+hue)?$/) ?? [];
  if (!SPACES[space] || rest.length !== 2) return null;
  const parts = rest.map((p) => {
    const at = p.match(/^([\d.]+)%\s+|\s+([\d.]+)%$/);
    const c = read(at ? p.replace(at[0], "").trim() : p, current);
    return c && { c, p: at ? Number(at[1] ?? at[2]) / 100 : null };
  });
  if (parts.some((p) => !p)) return null;
  let [p, q] = parts.map((v) => v.p);
  if (p == null) p = q == null ? 0.5 : 1 - q;
  q ??= 1 - p;
  if (!(p + q > 0)) return null;
  const mixed = mix(parts[0].c, parts[1].c, q / (p + q), space, route);
  mixed[3] *= Math.min(1, p + q);
  return mixed;
}

/** Mezcla de dos colores [r, g, b, a] de 0 a 1 en un espacio, con el alfa premultiplicado. `t` = 0 es el primero. */
export function mix(a, b, t, space = "srgb", route = "shorter") {
  const { to, from, hue: h } = SPACES[space];
  const [x, y] = [from(a.slice(0, 3)), from(b.slice(0, 3))];
  const alpha = a[3] + (b[3] - a[3]) * t;
  if (h != null) {
    // Un gris (o un transparente) no tiene tono: toma el del otro.
    const vague = (c, v) => c[3] === 0 || (space === "hwb" ? v[1] + v[2] > 0.9999 : Math.abs(v[1]) < (space === "lch" ? 0.02 : 2e-4));
    if (vague(a, x)) x[h] = y[h];
    else if (vague(b, y)) y[h] = x[h];
    let d = y[h] - x[h];
    // A media vuelta justa se va en el sentido en el que están escritos.
    if (route === "shorter") d = Math.abs(d) > 180.01 ? d - Math.sign(d) * 360 : d;
    else if (route === "longer") d += d > 0 && d < 180 ? -360 : d > -180 && d <= 0 ? 360 : 0;
    else if (route === "increasing") d = turn(d);
    else d = -turn(-d);
    y[h] = x[h] + d;
  }
  const one = x.map((v, i) => (i === h ? v + (y[i] - v) * t : alpha ? (v * a[3] * (1 - t) + y[i] * b[3] * t) / alpha : 0));
  return [...to(one), alpha];
}

/** Nombres de los espacios en los que se puede mezclar. */
export const mixSpaces = Object.keys(SPACES);

/** [r, g, b, a] de 0 a 1 sin recortar, o null si no es un color. */
function read(css, current) {
  const s = css.trim().toLowerCase();
  const hex = NAMED.get(s) ?? (/^#([\da-f]{3,4}|[\da-f]{6}|[\da-f]{8})$/.test(s) ? s.slice(1) : null);
  if (hex) {
    const h = hex.length <= 4 ? [...hex].map((c) => c + c).join("") : hex;
    const n = (i) => parseInt(h.slice(i, i + 2), 16) / 255;
    return [n(0), n(2), n(4), h.length === 8 ? n(6) : 1];
  }
  if (s === "currentcolor") return read(current ?? "black");
  const [, name, args] = s.match(/^([a-z-]+)\((.*)\)$/s) ?? [];
  if (!name) return null;
  if (name === "color-mix") return colorMix(args, current);
  if (name === "light-dark") return read(split(args)[0], current); // sin tema oscuro
  const parts = args.split(/[\s,/]+/).filter(Boolean);
  const space = name === "color" ? parts.shift() : null;
  if (parts.length !== 3 && parts.length !== 4) return null;
  const alpha = parts[3] == null ? 1 : clamp01(amount(parts[3]));
  let rgb;
  if (space) rgb = SPACES[space]?.hue == null && !/lab$/.test(space) ? SPACES[space]?.to(parts.slice(0, 3).map((p) => amount(p))) : null;
  else if (/^rgba?$/.test(name)) rgb = parts.slice(0, 3).map((p) => amount(p, 255) / 255);
  else {
    const fn = name.replace(/^hsla$/, "hsl");
    rgb = FUNCTIONS[fn] && SPACES[fn].to(FUNCTIONS[fn].map((f, i) => f(parts[i])));
  }
  return rgb && [...rgb, alpha].every(Number.isFinite) ? [...rgb, alpha] : null;
}

/** Como toColor pero sin recortar lo que se sale de sRGB (de 0 a 255 lo que cabe): para mezclarlo en otro espacio. */
export function wideColor(css, current) {
  const c = read(String(css ?? ""), current);
  return c && [...c.slice(0, 3).map((v) => v * 255), c[3]];
}

const known = new Map();

/** Color CSS -> [r, g, b, a] con r, g, b en 0..255 y a en 0..1, o null si no se entiende. `current`: el valor de currentColor. */
export function toColor(css, current) {
  const s = String(css ?? "");
  const cached = known.get(s);
  if (cached !== undefined) return cached && [...cached];
  const c = read(s, current);
  // Los canales de rgb() se quedan como se escriben; los calculados, en enteros.
  const channel = /^\s*rgb/i.test(s) ? (v) => Math.round(v * 255e6) / 1e6 : (v) => Math.round(v * 255);
  const out = c && [...c.slice(0, 3).map((v) => clamp(channel(v))), c[3]];
  if (!/currentcolor/i.test(s)) {
    if (known.size > 5000) known.clear(); // un color animado es uno nuevo por fotograma
    known.set(s, out);
  }
  return out && [...out];
}
const clamp = (v) => Math.min(255, Math.max(0, v));

/** Como toColor, pero un color que no se entiende es un error. */
export function parseColor(css, current) {
  const c = toColor(css, current);
  if (!c) throw new Error(`unknown color: ${JSON.stringify(String(css))} (use a CSS name, hex, rgb(), hsl(), hwb(), lab(), lch(), oklab(), oklch(), color() or color-mix())`);
  return c;
}
