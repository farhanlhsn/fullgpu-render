// Lo que se ve en un fotograma de blurSlide(): cada escena se desliza y vuelve a entrar por el otro lado, desenfocada en la dirección en que
// va, y a mitad de camino una se funde con la otra. Medido en fotogramas de Remotion 4.0.552: difiere en un nivel de 255, como mucho.
const clamp = (v) => Math.min(1, Math.max(0, v));
const smooth = (v) => v * v * (3 - 2 * v);
const smoother = (v) => v * v * v * (v * (6 * v - 15) + 10);

const TOWARDS = { "from-left": [0, 1], "from-right": [0, -1], "from-top": [1, 1], "from-bottom": [1, -1] };
/** Lo que alcanza el desenfoque, en partes de lo que falta hasta la escena quieta más cercana. */
const REACH = 33 / 32;

/** Los píxeles { data, width, height } con el color multiplicado por el alfa. */
function multiplied({ data, width, height, premultiplied }) {
  if (premultiplied) return data;
  let out = null;
  for (let i = 3, n = width * height * 4; i < n; i += 4) {
    const a = data[i];
    if (a === 255) continue;
    out ??= new Uint8ClampedArray(data);
    for (let c = i - 3; c < i; c++) out[c] = (data[c] * a) / 255;
  }
  return out ?? data;
}

/**
 * Suma a `into` (una fila) la media de `reach` px a lo largo de cada fila, o de cada columna si es `vertical`, `shift` px más allá y dando
 * la vuelta, por `weight`. Lleva la suma de los píxeles enteros que caen dentro, con lo que entra y lo que sale: cuesta lo mismo sea cual
 * sea el desenfoque. De los dos de los extremos solo cuenta una parte (`head` y `tail`).
 */
class Sweep {
  constructor(picture, { vertical, shift, reach, weight }) {
    const { width, height } = picture;
    const [from, to] = [0.5 + shift - reach / 2, 0.5 + shift + reach / 2];
    const [first, last] = [Math.floor(from), Math.floor(to)];
    Object.assign(this, { px: multiplied(picture), width, along: vertical ? height : width, vertical, weight: weight / reach, first, last, head: from - first, tail: to - last });
    if (!vertical) return;
    this.sum = new Int32Array(width * 4);
    for (let i = first; i < last; i++) for (let k = 0, at = this.at(i); k < width * 4; k++) this.sum[k] += this.px[at + k];
  }
  /** Dónde empieza la columna (o la fila, si es vertical) `i`, que puede quedar fuera. */
  at(i) {
    return (((i % this.along) + this.along) % this.along) * (this.vertical ? this.width : 1) * 4;
  }

  line(y, into) {
    const { px, width, weight, first, last, head, tail, sum } = this;
    const row = width * 4;
    if (this.vertical) {
      const [i, j] = [this.at(first + y), this.at(last + y)];
      for (let k = 0; k < row; k++) {
        const out = px[i + k];
        const next = px[j + k];
        into[k] += (sum[k] + next * tail - out * head) * weight;
        sum[k] += next - out;
      }
      return;
    }
    const start = y * row;
    const end = start + row;
    for (let c = 0; c < 4; c++) {
      let within = 0;
      let i = start + this.at(first) + c;
      let j = i;
      for (let n = first; n < last; n++) {
        within += px[j];
        j += 4;
        if (j >= end) j -= row;
      }
      for (let x = c; x < row; x += 4) {
        const out = px[i];
        const next = px[j];
        into[x] += (within + next * tail - out * head) * weight;
        within += next - out;
        i += 4;
        j += 4;
        if (i >= end) i -= row;
        if (j >= end) j -= row;
      }
    }
  }
}

/** @param before, after { data, width, height, premultiplied }, o null: no hay escena a ese lado. `progress`: de 0 a 1. */
export function blurSlideFrame(before, after, { progress, direction }) {
  if (!TOWARDS[direction]) throw new Error(`"${direction}" is not a direction of blurSlide(): use ${Object.keys(TOWARDS).join(", ")}`);
  const [vertical, sign] = TOWARDS[direction];
  const { width, height } = before ?? after;
  const side = vertical ? height : width;
  const gone = smoother(clamp(progress));
  const mix = smooth(clamp((gone - 0.3) / 0.4));
  const reach = Math.max(1, Math.min(gone, 1 - gone) * side * REACH);
  const sweeps = [[before, gone, 1 - mix], [after, gone - 1, mix]].filter(([picture, , weight]) => picture && weight).map(([picture, at, weight]) => new Sweep(picture, { vertical, shift: sign * at * side, reach, weight }));
  const data = new Uint8Array(width * height * 4);
  const line = new Float32Array(width * 4);
  for (let y = 0, at = 0; y < height; y++) {
    line.fill(0.5); // al guardarlo se queda con la parte entera
    for (const s of sweeps) s.line(y, line);
    for (let k = 0; k < line.length; k++) data[at++] = line[k];
  }
  return { data, width, height, premultiplied: true };
}
