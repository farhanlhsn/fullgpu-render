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

/** Lo que se ve de cada escena, en px: { vertical, reach, scenes: [{ picture, shift, weight }] }. */
function sweepsAt(before, after, { progress, direction }) {
  if (!TOWARDS[direction]) throw new Error(`"${direction}" is not a direction of blurSlide(): use ${Object.keys(TOWARDS).join(", ")}`);
  const [vertical, sign] = TOWARDS[direction];
  const { width, height } = before ?? after;
  const side = vertical ? height : width;
  const gone = smoother(clamp(progress));
  const mix = smooth(clamp((gone - 0.3) / 0.4));
  const scenes = [{ picture: before, shift: sign * gone * side, weight: 1 - mix }, { picture: after, shift: sign * (gone - 1) * side, weight: mix }];
  return { vertical, width, height, reach: Math.max(1, Math.min(gone, 1 - gone) * side * REACH), scenes: scenes.filter((s) => s.picture && s.weight) };
}

/** @param before, after { data, width, height, premultiplied }, o null: no hay escena a ese lado. `progress`: de 0 a 1. */
export function blurSlideFrame(before, after, how) {
  const { vertical, width, height, reach, scenes } = sweepsAt(before, after, how);
  const sweeps = scenes.map(({ picture, shift, weight }) => new Sweep(picture, { vertical, shift, reach, weight }));
  const data = new Uint8Array(width * height * 4);
  const line = new Float32Array(width * 4);
  for (let y = 0, at = 0; y < height; y++) {
    line.fill(0.5); // al guardarlo se queda con la parte entera
    for (const s of sweeps) s.line(y, line);
    for (let k = 0; k < line.length; k++) data[at++] = line[k];
  }
  return { data, width, height, premultiplied: true };
}

const VERTEX = `#version 300 es
void main() { gl_Position = vec4(float(gl_VertexID & 1) * 4. - 1., float(gl_VertexID >> 1) * 4. - 1., 0., 1.); }`;
const head = `#version 300 es
precision highp float; precision highp int;
uniform sampler2D t; uniform ivec2 size; uniform bool vertical; uniform float reach, taps, shift, weight; out vec4 o;`;
// La media de reach px en torno a lo que hay shift px más allá de cada píxel, con la parte que toca de los dos de los extremos.
const NEAR = `${head}
void main() {
  ivec2 p = ivec2(gl_FragCoord.xy); p.y = size.y - 1 - p.y;
  int along = vertical ? size.y : size.x; float c = float(vertical ? p.y : p.x) + .5 + shift; vec2 edge = vec2(c - reach * .5, c + reach * .5);
  vec4 sum = vec4(0.);
  for (int i = int(floor(edge.x)); float(i) < edge.y; i++) {
    int at = (i + 2 * along) % along; // con negativos, % no está definido
    vec4 v = texelFetch(t, vertical ? ivec2(p.x, at) : ivec2(at, p.y), 0);
    sum += vec4(v.rgb * v.a, v.a) * (min(float(i) + 1., edge.y) - max(float(i), edge.x));
  }
  o = sum / reach;
}`;
// La de taps de esas medias seguidas: juntas son la del desenfoque entero.
const FAR = `${head}
void main() {
  vec4 sum = vec4(0.); float dir = vertical ? -1. : 1.;
  for (float i = 0.; i < taps; i++) { vec2 p = gl_FragCoord.xy; float by = dir * (i - (taps - 1.) * .5) * reach; if (vertical) p.y += by; else p.x += by; sum += texture(t, p / vec2(size)); }
  o = sum / taps * weight;
}`;

/** Lo mismo que blurSlideFrame() en un lienzo con WebGL2: { draw(before, after, { progress, direction }), cleanup() }; null si no lo hay. */
export function blurSlideShader(canvas) {
  const gl = canvas.getContext("webgl2", { antialias: false, depth: false });
  if (!gl) return null;
  const [near, far] = [NEAR, FAR].map((fragment) => {
    const program = gl.createProgram();
    for (const [type, code] of [[gl.VERTEX_SHADER, VERTEX], [gl.FRAGMENT_SHADER, fragment]]) {
      const shader = gl.createShader(type);
      gl.shaderSource(shader, code);
      gl.compileShader(shader);
      gl.attachShader(program, shader);
    }
    gl.linkProgram(program);
    if (!gl.getProgramParameter(program, gl.LINK_STATUS)) throw new Error(`blurSlide(): ${gl.getProgramInfoLog(program)}`);
    return { program, at: (name) => gl.getUniformLocation(program, name) };
  });
  const texture = (filter) => {
    const t = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, t);
    for (const [k, v] of [[gl.TEXTURE_MIN_FILTER, filter], [gl.TEXTURE_MAG_FILTER, filter], [gl.TEXTURE_WRAP_S, gl.REPEAT], [gl.TEXTURE_WRAP_T, gl.REPEAT]]) gl.texParameteri(gl.TEXTURE_2D, k, v);
    return t;
  };
  const [scene, blurred, target] = [texture(gl.NEAREST), texture(gl.LINEAR), gl.createFramebuffer()];
  const pass = ({ program, at }, { size, vertical, ...numbers }) => {
    gl.useProgram(program);
    gl.uniform2i(at("size"), ...size);
    gl.uniform1i(at("vertical"), vertical);
    for (const k in numbers) gl.uniform1f(at(k), numbers[k]);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
  };
  gl.blendFunc(gl.ONE, gl.ONE);
  let made = "";
  return {
    draw(before, after, how) {
      const { vertical, width, height, reach, scenes } = sweepsAt(before, after, how);
      const taps = reach <= 64 ? 1 : Math.ceil(Math.sqrt(reach)); // de una vez es exacto
      gl.viewport(0, 0, width, height);
      if (made !== (made = `${width}x${height}`)) {
        gl.bindTexture(gl.TEXTURE_2D, blurred);
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, width, height, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
        gl.bindFramebuffer(gl.FRAMEBUFFER, target);
        gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, blurred, 0);
      }
      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
      gl.clear(gl.COLOR_BUFFER_BIT);
      for (const { picture, shift, weight } of scenes) {
        gl.bindTexture(gl.TEXTURE_2D, scene);
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, picture);
        gl.bindFramebuffer(gl.FRAMEBUFFER, target);
        gl.disable(gl.BLEND);
        pass(near, { size: [width, height], vertical, reach: reach / taps, shift });
        gl.bindTexture(gl.TEXTURE_2D, blurred);
        gl.bindFramebuffer(gl.FRAMEBUFFER, null);
        gl.enable(gl.BLEND);
        pass(far, { size: [width, height], vertical, reach: reach / taps, taps, weight });
      }
    },
    cleanup() {},
  };
}
