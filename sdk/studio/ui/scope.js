// Los scopes de un fotograma: cuánto hay de cada claridad y de cada color, en números y en dibujos. Lo usan el panel del Studio y
// `fullgpu scopes` (sdk/scopes.mjs), así que aquí no hay nada del navegador ni de Node.

export const SCOPES = ["waveform", "parade", "vectorscope", "histogram"];

const LEVELS = 256;
const CHANNELS = ["red", "green", "blue"];
const LUMA = [0.2126, 0.7152, 0.0722]; // BT.709
const luma = (r, g, b) => LUMA[0] * r + LUMA[1] * g + LUMA[2] * b;
/** Un color de 0 a 1 en el vectorscopio: de -0.5 a 0.5 en cada eje (Cb hacia la derecha y Cr hacia arriba). */
const chroma = (r, g, b) => {
  const y = luma(r, g, b);
  return [(b - y) / 1.8556, (r - y) / 1.5748];
};

/**
 * Lo que hay en un fotograma: `px` son sus píxeles RGBA. `most`: cuántos se miran como mucho, repartidos por toda la imagen. De cada uno de
 * los `columns` trozos del ancho, cuántos píxeles hay de cada claridad y de cada canal.
 */
export function countOf(px, width, height, { columns: wanted = 512, most = Infinity } = {}) {
  const step = Math.max(1, Math.ceil(Math.sqrt((width * height) / most)));
  const [across, down] = [Math.floor((width - 1) / step) + 1, Math.floor((height - 1) / step) + 1];
  const columns = Math.min(wanted, across);
  const [light, red, green, blue] = Array.from({ length: 4 }, () => new Uint32Array(columns * LEVELS));
  const color = new Uint32Array(LEVELS * LEVELS);
  let [white, black, vivid] = [0, 0, 0];
  for (let y = 0; y < down; y++) {
    let i = y * step * width * 4;
    for (let x = 0; x < across; x++, i += step * 4) {
      const [r, g, b] = [px[i], px[i + 1], px[i + 2]];
      const l = LUMA[0] * r + LUMA[1] * g + LUMA[2] * b;
      const at = Math.floor((x * columns) / across) * LEVELS;
      light[at + Math.round(l)]++;
      red[at + r]++;
      green[at + g]++;
      blue[at + b]++;
      const [u, v] = [(b - l) / 1.8556, (r - l) / 1.5748];
      color[Math.min(255, Math.floor(128 - v)) * LEVELS + Math.min(255, Math.floor(128.5 + u))]++;
      vivid += Math.sqrt(u * u + v * v);
      if (r >= 254 && g >= 254 && b >= 254) white++;
      else if (r <= 1 && g <= 1 && b <= 1) black++;
    }
  }
  return { columns, total: across * down, light, red, green, blue, color, white, black, vivid };
}

/** Cuántos hay de cada nivel en toda la imagen. */
function levels(counts) {
  const out = new Uint32Array(LEVELS);
  for (let i = 0; i < counts.length; i++) out[i % LEVELS] += counts[i];
  return out;
}

const short = (v) => Math.round(v * 10) / 10;

/**
 * Los números, todos de 0 a 100. `luma`, `red`, `green` y `blue`: hasta dónde llega el 1 % más oscuro (`black`), el nivel de en medio (`middle`)
 * y el del 1 % más claro (`white`); de los colores, además, qué parte de la imagen está al tope (`full`) o a cero (`empty`). `clipped` y
 * `crushed`: qué parte es blanca o negra del todo. `saturation`: el color que hay de media; un color puro da unos 50-90.
 */
export function levelsOf(counts) {
  const { total } = counts;
  const share = (n) => short((100 * n) / total);
  const spread = (channel) => {
    const of = levels(counts[channel]);
    const reach = (part, order) => {
      let sum = 0;
      for (const i of order) if ((sum += of[i]) >= part * total) return short((100 * i) / 255);
    };
    const up = [...of.keys()];
    const more = channel === "light" ? {} : { full: share(of[254] + of[255]), empty: share(of[0] + of[1]) };
    return { black: reach(0.01, up), middle: reach(0.5, up), white: reach(0.01, [...up].reverse()), ...more };
  };
  return {
    luma: spread("light"),
    ...Object.fromEntries(CHANNELS.map((k) => [k, spread(k)])),
    clipped: share(counts.white),
    crushed: share(counts.black),
    saturation: short((200 * counts.vivid) / 255 / total),
  };
}

// ---------- Los dibujos ----------

const BACK = [12, 13, 16];
const TINTS = [[255, 92, 80], [92, 232, 116], [96, 148, 255]];
const PALE = [222, 230, 224];

function sheet(width, height) {
  const data = new Uint8ClampedArray(width * height * 4);
  data.set([...BACK, 255]);
  new Uint32Array(data.buffer).fill(new Uint32Array(data.buffer, 0, 1)[0]);
  return { data, width, height };
}
/** Suma luz de un color, de 0 a 1, a un píxel. */
function shine({ data, width }, x, y, color, much) {
  const i = 4 * (y * width + x);
  for (let k = 0; k < 3; k++) data[i + k] += (color[k] - BACK[k]) * much;
}

/** Las columnas de `counts` en las de un dibujo, desde `left` y a lo largo de `span`. */
function trace(out, counts, columns, total, color, left, span) {
  const grid = new Uint32Array(span * LEVELS);
  for (let c = 0; c < columns; c++) {
    const to = Math.floor((c * span) / columns) * LEVELS;
    for (let v = 0; v < LEVELS; v++) grid[to + v] += counts[c * LEVELS + v];
  }
  // Con pocos píxeles en un sitio ya se tiene que ver algo, y con muchos no pasa de ahí.
  const gain = (40 * span) / total;
  for (let i = 0; i < grid.length; i++) if (grid[i]) shine(out, left + Math.floor(i / LEVELS), LEVELS - 1 - (i % LEVELS), color, 1 - Math.exp(-0.06 - grid[i] * gain));
}

const PARADE = 256; // ancho de cada canal
const GAP = Math.round(0.02 * PARADE);

const DRAW = {
  waveform({ light, columns, total }) {
    const out = sheet(columns, LEVELS);
    trace(out, light, columns, total, PALE, 0, columns);
    return out;
  },
  parade({ columns, total, ...counts }) {
    const out = sheet(3 * PARADE, LEVELS);
    const span = Math.min(columns, PARADE - 2 * GAP);
    CHANNELS.forEach((k, i) => {
      if (span === PARADE - 2 * GAP) return trace(out, counts[k], columns, total, TINTS[i], i * PARADE + GAP, span);
      // Una imagen con menos columnas que píxeles tiene el dibujo: cada una se repite.
      const wide = PARADE - 2 * GAP;
      const own = new Uint32Array(wide * LEVELS);
      for (let x = 0; x < wide; x++) own.set(counts[k].subarray(Math.floor((x * columns) / wide) * LEVELS).subarray(0, LEVELS), x * LEVELS);
      trace(out, own, wide, (total * wide) / columns, TINTS[i], i * PARADE + GAP, wide);
    });
    return out;
  },
  vectorscope({ color, total }) {
    const out = sheet(LEVELS, LEVELS);
    const top = Math.log1p(400);
    for (let i = 0; i < color.length; i++) {
      if (!color[i]) continue;
      const [x, y] = [i % LEVELS, Math.floor(i / LEVELS)];
      // Cada punto, con el color que representa.
      const [u, v] = [(x - 128) / 255, (128 - y) / 255];
      const rgb = [0.6 + 1.5748 * v, 0.6 - 0.1873 * u - 0.4681 * v, 0.6 + 1.8556 * u].map((c) => Math.max(0.1, c));
      const most = Math.max(...rgb);
      const tint = rgb.map((c) => (255 * c) / most);
      const much = Math.min(1, 0.15 + Math.log1p((color[i] / total) * 40000) / top);
      shine(out, x, y, tint, much);
      // Un color liso es un solo punto: con algo de luz alrededor, se ve.
      if (color[i] > 0.002 * total) for (const [dx, dy] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) if (x + dx >= 0 && x + dx < LEVELS && y + dy >= 0 && y + dy < LEVELS) shine(out, x + dx, y + dy, tint, 0.35 * much);
    }
    return out;
  },
  histogram({ light, red, green, blue }) {
    const tall = 160;
    const out = sheet(LEVELS, tall);
    const [y, ...rgb] = [light, red, green, blue].map((c) => {
      const of = levels(c);
      return Array.from(of, (n, i) => (i > 1 && i < 254 ? (of[i - 1] + 2 * n + of[i + 1]) / 4 : n));
    });
    // Lo que está a cero o al tope suele ser un pico altísimo: que no aplaste lo demás.
    const most = Math.max(1, ...[y, ...rgb].flatMap((c) => c.slice(2, 254)));
    const height = (c, i) => Math.min(tall, Math.round((c[i] / most) * tall));
    const tints = [[214, 60, 52], [52, 176, 74], [62, 104, 232]];
    for (let x = 0; x < LEVELS; x++) {
      rgb.forEach((c, k) => {
        for (let n = 0; n < height(c, x); n++) shine(out, x, tall - 1 - n, tints[k], 0.85);
      });
      const [a, b] = [height(y, Math.max(0, x - 1)), height(y, x)].sort((p, q) => p - q);
      for (let n = Math.max(0, a - 1); n < b; n++) shine(out, x, tall - 1 - n, PALE, 1);
    }
    return out;
  },
};

/** El dibujo de un scope: { data (RGBA), width, height }. Se puede estirar a la caja que haga falta; el vectorscopio es cuadrado. */
export function draw(kind, counts) {
  if (!DRAW[kind]) throw new Error(`unknown scope ${kind}: there are ${SCOPES.join(", ")}`);
  return DRAW[kind](counts);
}

const bars = Object.entries({ R: [1, 0, 0], Mg: [1, 0, 1], B: [0, 0, 1], Cy: [0, 1, 1], G: [0, 1, 0], Yl: [1, 1, 0] }).map(([text, c]) => {
  const [u, v] = chroma(...c.map((n) => 0.75 * n));
  return { text, x: 0.5 + u, y: 0.5 - v, size: 0.07 };
});
const skin = (123 * Math.PI) / 180;
const across = (values) => values.map((v) => ({ line: [0, 1 - v, 1, 1 - v], label: { x: 0, y: 1 - v, text: `${100 * v}` } }));

/**
 * Lo que va encima de un dibujo, en partes de su ancho y de su alto: `lines` [x0, y0, x1, y1], `labels` { x, y, text } y, en el vectorscopio,
 * `boxes`, donde caen las barras de color al 75 % ({ x, y, size, text }, con su centro). La línea inclinada es el tono de la piel.
 */
export function marksOf(kind) {
  if (kind === "vectorscope") {
    return { lines: [[0.5, 0, 0.5, 1], [0, 0.5, 1, 0.5], [0.5, 0.5, 0.5 + 0.5 * Math.cos(skin), 0.5 - 0.5 * Math.sin(skin)]], labels: [], boxes: bars };
  }
  if (kind === "histogram") return { lines: [0.25, 0.5, 0.75].map((x) => [x, 0, x, 1]), labels: [0, 0.25, 0.5, 0.75, 1].map((x) => ({ x, y: 1, text: `${100 * x}` })), boxes: [] };
  const all = across([0, 0.25, 0.5, 0.75, 1]);
  return { lines: [...all.map((a) => a.line), ...(kind === "parade" ? [[1 / 3, 0, 1 / 3, 1], [2 / 3, 0, 2 / 3, 1]] : [])], labels: all.map((a) => a.label), boxes: [] };
}
