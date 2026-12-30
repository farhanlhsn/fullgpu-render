// LUT en formato .cube: de texto a la textura que lee `gr_lut` en grade.wgsl. Hace lo mismo que native/src/cube.rs.

/** Téxeles de una fila. */
const ROW = 1024;
/** Los de antes de los colores: ver `table` en grade.wgsl. */
const HEAD = 8;
const MAX_SIDE = 128;
const MAX_LINE = 65536;

const float = new Float32Array(1);
const bits = new Uint32Array(float.buffer);

/** Coma flotante de 16 bits, la de la textura. Lo que no cabe se queda en el mayor. */
export function half(v) {
  float[0] = Math.max(-65504, Math.min(65504, v));
  const sign = (bits[0] >>> 16) & 0x8000;
  bits[0] &= 0x7fffffff;
  const even = (x) => (x % 1 === 0.5 ? 2 * Math.round(x / 2) : Math.round(x));
  if (float[0] < 2 ** -14) return sign | even(float[0] * 2 ** 24); // subnormales: pasos de 2^-24
  // Se suma medio paso (al par más cercano) antes de quitar los 13 bits que sobran.
  const b = bits[0] - (112 << 23);
  return sign | ((b >>> 13) + ((b & 0x1fff) > 0x1000 || (b & 0x3fff) === 0x3000 ? 1 : 0));
}

const NUMBER = /^[-+]?(\d+\.?\d*|\.\d+)(e[-+]?\d+)?$/i;

/** La textura de un .cube: { w, h, data }, con cuatro números de 16 bits por téxel. */
export function parseCube(text) {
  const table = () => ({ size: 0, range: [[0, 0, 0], [1, 1, 1]] });
  const [line, side, colors] = [table(), table(), []];
  text.replace(/^\ufeff/, "").split("\n").forEach((whole, i) => {
    const words = whole.replace(/#.*/, "").trim().split(/\s+/);
    const [first, ...rest] = words;
    if (first === "" || first === "TITLE") return;
    const bad = () => new Error(`line ${i + 1} is not understood`);
    const numbers = (list, n) => {
      if (list.length !== n || !list.every((v) => NUMBER.test(v))) throw bad();
      return list.map(Number);
    };
    const size = (max) => {
      const [n] = numbers(rest, 1);
      if (!Number.isInteger(n) || n < 2) throw bad();
      if (n > max) throw new Error(`it has ${n} points per side, and ${max} is the most`);
      return n;
    };
    if (first === "LUT_1D_SIZE") line.size = size(MAX_LINE);
    else if (first === "LUT_3D_SIZE") side.size = size(MAX_SIDE);
    else if (first === "DOMAIN_MIN" || first === "DOMAIN_MAX") line.range[+(first === "DOMAIN_MAX")] = side.range[+(first === "DOMAIN_MAX")] = numbers(rest, 3);
    else if (first === "LUT_1D_INPUT_RANGE" || first === "LUT_3D_INPUT_RANGE") (first.includes("1D") ? line : side).range = numbers(rest, 2).map((v) => [v, v, v]);
    else colors.push(numbers(words, 3));
  });
  const want = line.size + side.size ** 3;
  if (!want) throw new Error("it has neither LUT_1D_SIZE nor LUT_3D_SIZE");
  if (colors.length !== want) throw new Error(`it has ${colors.length} colors, and its size needs ${want}`);
  if ([line, side].some(({ range: [lo, hi] }) => hi.some((v, k) => !(v > lo[k])))) throw new Error("its input range is empty");

  const h = Math.ceil((HEAD + want) / ROW);
  const data = new Uint16Array(ROW * h * 4);
  const put = (at, c) => data.set([...c, 1].map(half), at * 4);
  [[side.size, line.size >> 8, line.size & 255], ...line.range, ...side.range].forEach((c, i) => put(i, c));
  colors.forEach((c, i) => put(HEAD + i, c));
  return { w: ROW, h, data };
}
