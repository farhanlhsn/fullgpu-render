// Qué hay en un archivo de vídeo y cómo sacar de él los fotogramas en RGBA tal como los pinta el motor: lo mismo que
// native/src/source.rs, ffmpeg.rs y shaders/source.wgsl, para los vídeos que se pintan en JS (frames.mjs). Si cambian allí, aquí también.
import { basename } from "node:path";
import { shownSize } from "../natural-size.mjs";

const UPRIGHT = [1, 0, 0, 1];
const HAS_ALPHA = ["yuva", "rgba", "bgra", "argb", "abgr", "gbrap", "ya", "pal8", "ayuv", "vuya"];

/** De lo que dice ffprobe (-show_streams -show_format); null si no hay vídeo. La pista es la primera que no es una carátula. */
export function parseSource({ streams = [], format = {} }) {
  const track = streams.find((s) => s.codec_type === "video" && !s.disposition?.attached_pic);
  if (!track) return null;
  const { codec_name: codec = "", pix_fmt: pixels = "", color_space: space = "", color_primaries: primaries = "", tags = {} } = track;
  const tag = (name) => Object.entries(tags).find(([k]) => k.toLowerCase() === name)?.[1];
  const side = (key) => track.side_data_list?.find((d) => d[key] != null)?.[key];
  const hidden = /^vp[89]$/.test(codec) && tag("alpha_mode") === "1";
  const loose = ["mpegts", "mpeg"].includes(format.format_name); // sin índice
  const zero = Number(format.start_time) || 0;
  const start = (Number(track.start_time) || 0) - zero;
  const { w, h } = shownSize({ streams: [track] });
  const rates = [track.r_frame_rate, track.avg_frame_rate].map((r) => ratio(r)).filter((r) => r > 0);
  return {
    track: track.index,
    format: `${codec} ${pixels}`,
    width: Math.max(1, Math.round(w)),
    height: Math.max(1, Math.round(h)),
    resized: Math.round(w * h) !== track.width * track.height, // sus píxeles no son cuadrados
    fps: Math.min(...rates, 120), // de sus fotogramas; el máximo, para los que no van a un ritmo fijo
    fullRange: track.color_range === "pc" || pixels.startsWith("yuvj"),
    // JFIF es BT.601, diga lo que diga el contenedor; sin etiqueta, BT.709 con cualquier tamaño.
    matrix: codec === "mjpeg" ? "bt601" : ({ smpte170m: "bt601", bt470bg: "bt601", fcc: "bt601", smpte240m: "smpte240m", bt2020nc: "bt2020", bt2020c: "bt2020" }[space] ?? "bt709"),
    light: { smpte2084: "pq", "arib-std-b67": "hlg" }[track.color_transfer] ?? "sdr",
    wide: primaries === "bt2020" || (!primaries && space.startsWith("bt2020")),
    turn: turnOf(side("displaymatrix")) ?? UPRIGHT,
    alpha: hidden || HAS_ALPHA.some((f) => pixels.startsWith(f)),
    rgb: /rgb|bgr|gbr|pal8/.test(pixels),
    rich: /422|44[04]|411|nv(16|2|42)|p[24]1|y21|v30|xv|vuy|ayuv/.test(pixels), // guarda más color que un píxel de cada cuatro
    decoder: hidden ? { vp8: "libvpx", vp9: "libvpx-vp9" }[codec] : null,
    // La etiqueta de Matroska dice en qué segundo de su reloj acaba, no cuánto dura.
    end: Number(track.duration) ? start + Number(track.duration) : tag("duration") ? clock(tag("duration")) - zero : null,
    duration: Number(format.duration) || null,
    tick: (track.time_base ?? "1/90000").split("/").map(Number),
    back: loose ? 10 : 0,
    late: loose ? start : 0,
    dolby: Number(side("dv_profile")) === 5,
  };
}

const ratio = (text = "") => {
  const [n, d = 1] = text.split("/").map(Number);
  return n / d;
};
/** "00:01:02.500" en segundos. */
const clock = (t) => t.split(":").reduce((sum, part) => sum * 60 + Number(part), 0);

/** De la imagen que se ve a la guardada (u = a x + b y, v = c x + d y), de la matriz que escribe ffprobe; null si no es de cuartos de vuelta. */
function turnOf(matrix) {
  const [x, y] = (matrix ?? "").split("\n").filter((l) => l.includes(":")).map((l) => l.split(":")[1].trim().split(/\s+/).map(Number));
  if (!y) return null;
  const size = Math.hypot(x[0], x[1]);
  const [a, b, c, d] = [x[0], x[1], y[0], y[1]].map((v) => Math.round(v / size) + 0);
  return a * d - b * c !== 0 && a * b === 0 ? [a, b, c, d] : null;
}

/** El vídeo sin su transparencia (`transparent: false`) o con sus colores HDR sin convertir (`toneMapped: false`). */
export function lookOf(source, { transparent = true, toneMapped = true } = {}) {
  return { ...source, ...(!transparent && { alpha: false, decoder: null, flat: source.alpha }), ...(!toneMapped && { light: "sdr", wide: false }) };
}

/** Qué colores suyos no se saben convertir, si es así. */
export function untrue(s) {
  if (s.dolby) return "it is Dolby Vision profile 5, which is not supported: export it as HLG, HDR10 or SDR";
  if ((s.alpha || s.rgb) && (s.light !== "sdr" || s.wide)) return "HDR and BT.2020 are not converted in a video with transparency";
  return null;
}

/** ¿Hay que pasar sus colores por una tabla (toneTable)? */
export const needsTone = (s) => !s.alpha && !s.rgb && (s.light !== "sdr" || s.wide);

// ---------- Qué fotograma ----------

/** Índice del fotograma de una fuente a `fps` que se ve en el segundo `time`: el último que ya ha empezado, como en un navegador. */
export const frameAt = (time, fps) => Math.floor(Math.max(0, time) * fps + 1e-4);

/** Unos fps como fracción: 29.97 es 30000/1001. */
export function rational(fps) {
  const near = (v, d) => Math.abs(v - Math.round(v)) < d;
  if (near(fps, 1e-6)) return [Math.round(fps), 1];
  if (near(fps * 1.001, 2e-3)) return [Math.round(fps * 1.001) * 1000, 1001];
  let [a, b] = [Math.round(fps * 1000), 1000];
  const [n, d] = [a, b];
  while (b) [a, b] = [b, a % b];
  return [n / a, d / a];
}

const COARSE = 0.002; // unidad de tiempo de los contenedores que cuentan fotogramas (AVI, Ogg)

/** En qué segundo se empieza a leer para tener lo que se ve en `at`, y cuánto falta desde ahí. */
function seek(s, time) {
  const at = time - s.late;
  const tick = s.tick[0] / s.tick[1];
  let start = Math.max(0, at - s.back);
  if (tick > COARSE) start = Math.floor(start / tick) * tick; // ffmpeg redondea el desplazamiento a esta unidad
  return [start, at - start];
}

/** Pone los fotogramas en su tiempo, con el 0 en `at`, y los muestrea a `fps`. */
function timing(s, { at, rate, fps }) {
  const [n, d] = s.tick;
  const fine = d <= 2_000_000 ? 1000 : 1; // en milésimas de la unidad: un tiempo dividido por la velocidad no cabe en una entera
  // Lo que se desvía un fotograma puntual por el redondeo del contenedor y del desplazamiento.
  const slack = n / d > COARSE ? 0 : n / d > 0.0005 ? fine : (fine * 6) / 10;
  const [, lead] = seek(s, at);
  const [fn, fd] = rational(fps);
  return `settb=${n}/${d * fine},setpts=(PTS-${slack}${lead ? `${lead > 0 ? "-" : "+"}${Math.abs(lead)}/TB` : ""})/${rate},fps=${fn}/${fd}:start_time=0:round=up`;
}

// ---------- Los colores ----------

/** De lo que se ve a cómo hay que girar lo guardado. */
const TURNS = { "1,0,0,1": [], "-1,0,0,1": ["hflip"], "1,0,0,-1": ["vflip"], "-1,0,0,-1": ["hflip", "vflip"], "0,1,1,0": ["transpose=cclock_flip"], "0,1,-1,0": ["transpose=clock"], "0,-1,1,0": ["transpose=cclock"], "0,-1,-1,0": ["transpose=clock_flip"] };

/**
 * Argumentos de ffmpeg que sacan por stdout un fotograma RGBA cada 1/fps segundos desde `at`, con la fuente a velocidad `rate`. Los de
 * un vídeo con transparencia llegan premultiplicados. `table`: archivo de su toneTable(), si la necesita.
 */
export function decodeArgs(file, s, { at, rate = 1, fps }, table) {
  const [w, h] = s.turn[0] === 0 ? [s.height, s.width] : [s.width, s.height];
  const read = `in_color_matrix=${s.matrix}:in_range=${s.fullRange ? "full" : "limited"}:out_range=full`;
  const exact = "accurate_rnd+full_chroma_int";
  const size = `scale=w=${w}:h=${h}:flags=bicubic`;
  const color = s.alpha
    ? // Premultiplicado antes de escalar: si no, asoma en los bordes el color de lo que no se ve.
      [`scale=${read}:flags=${exact}`, "format=gbrap", "premultiply=inplace=1", size]
    : // El color de cuatro píxeles se estira como al leer una textura: centrado entre ellos y en línea recta. El de dos (4:2:2) se
      // repite, como en Chrome.
      [...(s.resized ? [size] : []), `scale=${read}:flags=${s.rich ? "neighbor" : "bilinear"}+${exact}:in_h_chr_pos=128:in_v_chr_pos=128`, ...(table ? ["format=gbrp16le", `lut3d=file=${table}:interp=tetrahedral`] : s.flat ? ["format=gbrp"] : [])];
  const vf = [timing(s, { at, rate, fps }), ...color, "format=rgba", ...TURNS[s.turn.join()]].join(",");
  return ["-v", "error", ...(s.decoder ? ["-c:v", s.decoder] : []), "-noautorotate", "-noaccurate_seek", "-ss", String(seek(s, at)[0]), "-i", file, "-map", `0:${s.track}`, "-vf", vf, "-f", "rawvideo", "-"];
}

// Luz de pantalla de BT.2100, con 1 = 203 nits, el blanco de un vídeo SDR (BT.2408).
const pq = (e) => {
  const p = e ** (32 / 2523);
  return (Math.max(p - 0.8359375, 0) / (18.8515625 - 18.6875 * p)) ** (16384 / 2610) * (10000 / 203);
};
const hlg = (rgb) => {
  const scene = rgb.map((v) => (v <= 0.5 ? (v * v) / 3 : (Math.exp((v - 0.55991073) / 0.17883277) + 0.28466892) / 12));
  const gain = Math.max(scene[0] * 0.2627 + scene[1] * 0.678 + scene[2] * 0.0593, 1e-6) ** 0.2 * (1000 / 203); // 1000 nits: gamma 1.2 sobre la luma
  return scene.map((v) => v * gain);
};
// HDR a SDR como lo hace Chrome: la mitad de luz y, desde el blanco SDR, una curva suave hasta 1000 nits (ver source.wgsl).
const [PEAK, BEND, SLOPE] = [5.2, 1.72, 0.49];
const dim = (l) => {
  const x = Math.max(...l);
  if (x <= 1) return l.map((v) => v * SLOPE);
  if (x >= PEAK) return l.map((v) => v / x);
  const [a, b] = [1 - 2 * BEND + PEAK, 2 * (BEND - 1)];
  const t = (Math.sqrt(b * b + 4 * a * (x - 1)) - b) / (2 * a);
  const u = 1 - t;
  return l.map((v) => (v / x) * (u * u * SLOPE + 2 * t * u * SLOPE * BEND + t * t));
};
const srgb = (l) => (l <= 0.0031308 ? l * 12.92 : 1.055 * l ** (1 / 2.4) - 0.055);
// Curva de cámara de BT.709 y BT.2020, y su inversa.
const linear = (e) => (e < 0.081 ? e / 4.5 : ((e + 0.099) / 1.099) ** (1 / 0.45));
const camera = (l) => (l < 0.018 ? l * 4.5 : 1.099 * l ** 0.45 - 0.099);
/** Colores de BT.2020 a los de BT.709, en luz lineal (BT.2087). */
const NARROW = [[1.660491, -0.5876411, -0.0728499], [-0.1245505, 1.1328999, -0.0083494], [-0.0181508, -0.1005789, 1.1187297]];

/**
 * Un color [r, g, b] (0..1) de un vídeo HDR o BT.2020 en la pantalla: los mismos pasos que shaders/source.wgsl, pero sin recortar lo
 * que se sale de 0..1. Así la tabla no tiene esquinas, que al interpolar se notarían.
 */
export function toneMap(rgb, { light, wide }) {
  const lit = light === "pq" ? dim(rgb.map(pq)) : light === "hlg" ? dim(hlg(rgb)) : rgb.map(linear);
  const narrow = wide ? NARROW.map((row) => row[0] * lit[0] + row[1] * lit[1] + row[2] * lit[2]) : lit;
  const curve = light === "sdr" ? camera : srgb;
  return narrow.map((v) => Math.sign(v) * curve(Math.abs(v)));
}

/** toneMap() como una tabla de color de ffmpeg (formato .cube). */
export function toneTable(source, size = 65) {
  const at = (i) => i / (size - 1);
  const lines = [`LUT_3D_SIZE ${size}`];
  for (let b = 0; b < size; b++) for (let g = 0; g < size; g++) for (let r = 0; r < size; r++) lines.push(toneMap([at(r), at(g), at(b)], source).map((v) => v.toFixed(5)).join(" "));
  return `${lines.join("\n")}\n`;
}

// ---------- Lo que dice ffmpeg ----------

/** Sus quejas, sin sus avisos ni «Last message repeated 3 times». */
export const complaints = (said) => said.split(/\r?\n/).map((l) => l.trim()).filter((l) => l && !l.includes("warning: ") && !l.startsWith("Last message repeated"));

/** Lo que importa de una queja: sin la ruta ni quién la dice. */
export function reason(line = "no reason given", file = "") {
  let text = (file && line.startsWith(file) ? line.slice(file.length).replace(/^:+/, "") : line).trim();
  for (let m; (m = /^\[[^\]]* @ [^\]]*\] /.exec(text)); ) text = text.slice(m[0].length).trim();
  return text;
}
export const nameOf = (file) => basename(file);
