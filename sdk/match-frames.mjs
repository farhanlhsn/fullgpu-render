// De unos fotogramas pequeños de dos planos, el `grade` que lleva los colores de uno a los del otro. Primero se buscan los detalles que salen
// en los dos (el mismo mueble, la misma cara) y se comparan sus colores: así no engaña lo que solo sale en uno. Si no hay, se iguala
// el color general, que es una aproximación. Los umbrales salen de 64 planos reales (cuatro películas y varios vídeos) con cámaras inventadas.
// Un fotograma es { w, h, px }, con px en RGB de 0 a 1.

const LUMA = [0.2126, 0.7152, 0.0722];
const total = (list) => list.reduce((n, v) => n + v, 0);
const lumaOf = (px, i) => LUMA[0] * px[i] + LUMA[1] * px[i + 1] + LUMA[2] * px[i + 2];

// ---------- El ajuste ----------

// Las incógnitas: lift, gamma y gain de cada canal y la saturación; las que multiplican, en logaritmos.
const N = 10;
/** Cuánto es ya mucho en cada una: lo que se castiga apartarse de donde se empieza. */
const SPAN = [0.1, 0.1, 0.1, ...Array(7).fill(0.4)];
const round = (v) => Math.round(v * 1e4) / 1e4 + 0;
const within = (v, low, high) => Math.min(high, Math.max(low, v));
const scaled = (v, low = 0.25, high = 4) => within(Math.exp(v), low, high);
const wheels = (x) => ({ lift: [0, 1, 2].map((k) => within(x[k], -0.5, 0.5)), gamma: [3, 4, 5].map((k) => scaled(x[k])), gain: [6, 7, 8].map((k) => scaled(x[k])), saturation: scaled(x[9], 0, 3) });

/** Los colores `px` con el grade `x`, como gr_balance en shaders/grade.wgsl pero sin recortar. */
function painted(x, px) {
  const { lift, gamma, gain, saturation } = wheels(x);
  const out = new Float32Array(px.length);
  for (let i = 0; i < px.length; i += 3) {
    for (let k = 0; k < 3; k++) out[i + k] = Math.max(0, gain[k] * (px[i + k] + lift[k] * (1 - px[i + k]))) ** (1 / gamma[k]);
    const y = lumaOf(out, i);
    for (let k = 0; k < 3; k++) out[i + k] = y + (out[i + k] - y) * saturation;
  }
  return out;
}

/** Resuelve a·x = b por eliminación; `rows` es [a | b]. */
function solve(rows) {
  const n = rows.length;
  for (let i = 0; i < n; i++) {
    let top = i;
    for (let k = i + 1; k < n; k++) if (Math.abs(rows[k][i]) > Math.abs(rows[top][i])) top = k;
    [rows[i], rows[top]] = [rows[top], rows[i]];
    for (let k = 0; k < n; k++) {
      if (k === i) continue;
      const f = rows[k][i] / rows[i][i];
      for (let l = i; l <= n; l++) rows[k][l] -= f * rows[i][l];
    }
  }
  return rows.map((r, i) => r[n] / r[i]);
}

/** Mínimos cuadrados (Levenberg-Marquardt) desde `x`: `error(x)` da lo que falla cada cosa, y `keep` frena lo que se aparta de `rest`. */
function fit(error, x, { rest = Array(N).fill(0), keep, turns }) {
  const sum = (a, b) => a.reduce((n, v, i) => n + v * b[i], 0);
  const errors = (at) => {
    const seen = error(at);
    const all = new Float64Array(seen.length + N);
    all.set(seen);
    for (let i = 0; i < N; i++) all[seen.length + i] = (keep * (at[i] - rest[i])) / SPAN[i] / Math.sqrt(N);
    return all;
  };
  let now = errors(x);
  let total = sum(now, now);
  let brake = 0.01;
  for (let turn = 0; turn < turns; turn++) {
    const slopes = x.map((_, j) => {
      const step = 1e-3 * SPAN[j];
      return errors(x.map((v, i) => (i === j ? v + step : v))).map((v, i) => (v - now[i]) / step);
    });
    const dots = slopes.map((a) => slopes.map((b) => sum(a, b)));
    const down = slopes.map((a) => -sum(a, now));
    let gained = 0;
    for (let tries = 0; tries < 6 && !gained; tries++) {
      const move = solve(dots.map((row, i) => [...row.map((v, j) => (i === j ? v * (1 + brake) + 1e-12 : v)), down[i]]));
      const next = x.map((v, i) => v + move[i]);
      const then = errors(next);
      const less = sum(then, then);
      if (less < total) {
        gained = total - less;
        [x, now, total] = [next, then, less];
        brake = Math.max(1e-6, brake / 5);
      } else brake *= 6;
    }
    if (gained <= 1e-5 * total) break;
  }
  return x;
}

// ---------- El color general ----------

const BINS = 24;
/** Lo que pesa un color según lo que ocupa: con 1, una pared grande lo decide todo; con 0, igual que una mota. */
const POWER = 0.25;

/** Los colores que hay, juntando los casi iguales, y lo que pesa cada uno (en total, 1). */
function palette(frames) {
  const bins = new Map();
  const bin = (v) => within(Math.floor(v * BINS), 0, BINS - 1);
  for (const { px } of frames) {
    for (let i = 0; i < px.length; i += 3) {
      const id = (bin(px[i]) * BINS + bin(px[i + 1])) * BINS + bin(px[i + 2]);
      const b = bins.get(id) ?? bins.set(id, [0, 0, 0, 0]).get(id);
      for (let k = 0; k < 3; k++) b[k] += px[i + k];
      b[3]++;
    }
  }
  const all = [...bins.values()];
  const total = all.reduce((n, b) => n + b[3] ** POWER, 0);
  return { px: Float32Array.from(all.flatMap(([r, g, b, n]) => [r / n, g / n, b / n])), weights: all.map((b) => b[3] ** POWER / total) };
}

/** Cada canal, la luz y tres diferencias entre canales: con lo que se reparte en cada una basta para comparar dos nubes de colores. */
const VIEWS = [[1, 0, 0], [0, 1, 0], [0, 0, 1], LUMA, [0.5, -0.5, 0], [-0.25, -0.25, 0.5], [-0.3, 0.6, -0.3]];
const PARTS = 24;

/** De cada vista, ordenados los colores de menos a más y cortados en PARTS partes que pesan lo mismo, la media de cada parte. */
function spread(px, weights) {
  const out = new Float64Array(VIEWS.length * PARTS);
  const order = new Uint32Array(weights.length);
  const values = new Float32Array(weights.length);
  VIEWS.forEach(([r, g, b], view) => {
    for (let i = 0; i < order.length; i++) {
      order[i] = i;
      values[i] = px[3 * i] * r + px[3 * i + 1] * g + px[3 * i + 2] * b;
    }
    order.sort((a, c) => values[a] - values[c]);
    let done = 0;
    for (const i of order) {
      let left = weights[i];
      while (left > 1e-12) {
        const part = Math.min(PARTS - 1, Math.floor(done * PARTS + 1e-9));
        const take = part === PARTS - 1 ? left : Math.min(left, (part + 1) / PARTS - done);
        out[view * PARTS + part] += take * values[i] * PARTS;
        done += take;
        left -= take;
      }
    }
  });
  return out;
}

/** Lo que frena la corrección cuando solo hay el color general: sin nada en común, igualarlo del todo estropea más de lo que arregla. */
const CAUTION = 0.3;

function fitOverall(clip, reference) {
  const [from, to] = [palette(clip), palette(reference)];
  const goal = spread(to.px, to.weights);
  const each = 1 / Math.sqrt(goal.length);
  return fit((x) => spread(painted(x, from.px), from.weights).map((v, i) => (v - goal[i]) * each), Array(N).fill(0), { keep: CAUTION, turns: 25 });
}

// ---------- Los detalles que salen en los dos ----------

const SIDE = 8;
const AREA = SIDE * SIDE;
/** Lo que tiene que variar la luz de un detalle para reconocerlo (desviación típica). */
const TEXTURE = 0.03;
/** Lo que se tienen que parecer dos (1: iguales), y cuánto más que cualquier otro sitio de la misma imagen. */
const LIKENESS = 0.9;
const LEAD = 0.05;
/** Uno de los dos planos puede estar filmado de más cerca. */
const FAR = 0.7;

/** El fotograma a `k` de su tamaño, con la media de lo que cae en cada píxel. */
function shrunk({ w, h, px }, k) {
  const [W, H] = [Math.round(w * k), Math.round(h * k)];
  const out = new Float32Array(W * H * 3);
  const spans = (from, to) => Array.from({ length: to }, (_, i) => {
    const [a, b] = [(i * from) / to, ((i + 1) * from) / to];
    return Array.from({ length: Math.min(from, Math.ceil(b)) - Math.floor(a) }, (_, j) => [Math.floor(a) + j, ((Math.min(b, Math.floor(a) + j + 1) - Math.max(a, Math.floor(a) + j)) * to) / from]);
  });
  const [columns, rows] = [spans(w, W), spans(h, H)];
  rows.forEach((row, y) => columns.forEach((column, x) => {
    for (const [j, a] of row) for (const [i, b] of column) for (let c = 0; c < 3; c++) out[3 * (y * W + x) + c] += a * b * px[3 * (j * w + i) + c];
  }));
  return { w: W, h: H, px: out };
}

/** La transformada del coseno de una fila de SIDE, y sus coeficientes en dos dimensiones de menos a más finos, sin el de la media. */
const WAVES = Array.from({ length: SIDE }, (_, k) => Float64Array.from({ length: SIDE }, (_, i) => Math.sqrt((k ? 2 : 1) / SIDE) * Math.cos(((2 * i + 1) * k * Math.PI) / 2 / SIDE)));
const ORDER = Array.from({ length: AREA - 1 }, (_, i) => i + 1).sort((a, b) => (a >> 3) + (a & 7) - (b >> 3) - (b & 7) || a - b);
const KEPT = ORDER.length;
/**
 * Con cuántos coeficientes se mira si dos detalles aún pueden parecerse. En la primera se descartan casi todos: van en su propia lista,
 * seguidos, porque lo que tarda es ir a buscarlos a la memoria.
 */
const [SOON, LATER] = [8, 20];

/**
 * Los cuadros de SIDE x SIDE con algo reconocible, uno cada `step` píxeles: su luz sin la media y con norma 1, que no cambia con la
 * exposición, en coeficientes del coseno (`heads`, los primeros). `soon` y `later` son lo que queda de esa norma tras los primeros: el producto de los de dos
 * detalles es lo más que puede sumar lo que falta.
 */
function details(frames, step) {
  const most = frames.reduce((n, { w, h }) => n + Math.max(0, Math.ceil((w - SIDE + 1) / step)) * Math.max(0, Math.ceil((h - SIDE + 1) / step)), 0);
  const [heads, parts, soon, later, at] = [new Float32Array(most * SOON), new Float32Array(most * KEPT), new Float32Array(most), new Float32Array(most), []];
  const [half, full] = [new Float64Array(AREA), new Float64Array(AREA)];
  frames.forEach(({ w, h, px }, frame) => {
    const luma = Float32Array.from({ length: w * h }, (_, i) => lumaOf(px, 3 * i));
    for (let y = 0; y + SIDE <= h; y += step) {
      for (let x = 0; x + SIDE <= w; x += step) {
        for (let j = 0; j < SIDE; j++) {
          for (let k = 0; k < SIDE; k++) {
            let sum = 0;
            for (let i = 0; i < SIDE; i++) sum += WAVES[k][i] * luma[(y + j) * w + x + i];
            half[j * SIDE + k] = sum;
          }
        }
        let size = 0;
        for (let j = 0; j < SIDE; j++) {
          for (let k = 0; k < SIDE; k++) {
            let sum = 0;
            for (let i = 0; i < SIDE; i++) sum += WAVES[j][i] * half[i * SIDE + k];
            full[j * SIDE + k] = sum;
            if (j || k) size += sum * sum;
          }
        }
        size = Math.sqrt(size);
        if (size < TEXTURE * SIDE) continue;
        const n = at.length;
        let left = 1;
        for (let i = 0; i < KEPT; i++) {
          if (i === SOON) soon[n] = Math.sqrt(Math.max(0, left));
          if (i === LATER) later[n] = Math.sqrt(Math.max(0, left));
          left -= (parts[n * KEPT + i] = full[ORDER[i]] / size) ** 2;
        }
        heads.set(parts.subarray(n * KEPT, n * KEPT + SOON), n * SOON);
        at.push([frame, x, y]);
      }
    }
  });
  return { frames, heads, parts, soon, later, at };
}

/** Los pares [detalle de a, detalle de b] que son el mismo sin duda. */
function pairs({ parts: P, soon: soonA, later: laterA, at: atA }, { heads, parts: Q, soon: soonB, later: laterB, at: atB }) {
  const found = [];
  const least = LIKENESS - LEAD;
  const count = atB.length;
  for (let i = 0; i < atA.length; i++) {
    const seen = [];
    const [p, soon, later] = [i * KEPT, soonA[i], laterA[i]];
    const [p0, p1, p2, p3, p4, p5, p6, p7] = P.subarray(p, p + SOON);
    let [best, which] = [LIKENESS, -1];
    for (let j = 0, h = 0; j < count; j++, h += SOON) {
      let like = p0 * heads[h] + p1 * heads[h + 1] + p2 * heads[h + 2] + p3 * heads[h + 3] + p4 * heads[h + 4] + p5 * heads[h + 5] + p6 * heads[h + 6] + p7 * heads[h + 7];
      if (like + soon * soonB[j] < least) continue;
      const q = j * KEPT;
      let k = SOON;
      for (; k < LATER; k++) like += P[p + k] * Q[q + k];
      if (like + later * laterB[j] < least) continue;
      for (; k < KEPT; k++) like += P[p + k] * Q[q + k];
      if (like < least) continue;
      seen.push([j, like]);
      if (like >= best) [best, which] = [like, j];
    }
    if (which < 0) continue;
    // Si en otro sitio de esa imagen hay algo casi igual (una reja, unas ventanas), no se sabe cuál es.
    const [frame, x, y] = atB[which];
    const twin = seen.some(([j, like]) => like > best - LEAD && atB[j][0] === frame && (Math.abs(atB[j][1] - x) > 4 || Math.abs(atB[j][2] - y) > 4));
    if (!twin) found.push([i, which]);
  }
  return found;
}

/** Los colores { from, to } de lo que sale en los dos: de cada detalle, el de su parte clara y el de su parte oscura. */
function shared(clip, reference) {
  const small = (frames) => frames.map((f) => shrunk(f, FAR));
  const [a, b] = [details(clip, 4), details(reference, 1)];
  const [from, to] = [[], []];
  /** Dónde empieza cada uno de los píxeles de un detalle. */
  const pixels = ({ at, frames }, item) => {
    const [frame, x, y] = at[item];
    const { w, px } = frames[frame];
    return { px, spots: Array.from({ length: AREA }, (_, i) => 3 * ((y + (i >> 3)) * w + x + (i & 7))) };
  };
  const average = ({ px, spots }, part) => [0, 1, 2].map((k) => part.reduce((sum, i) => sum + px[spots[i] + k], 0) / part.length);
  for (const [p, q] of [[a, b], [a, details(small(reference), 1)], [details(small(clip), 3), b]]) {
    for (const [i, j] of pairs(p, q)) {
      const [mine, other] = [pixels(p, i), pixels(q, j)];
      const luma = mine.spots.map((s) => lumaOf(mine.px, s));
      const mean = total(luma) / AREA;
      for (const light of [true, false]) {
        const part = [...luma.keys()].filter((k) => luma[k] > mean === light);
        from.push(...average(mine, part));
        to.push(...average(other, part));
      }
    }
  }
  return { from: Float32Array.from(from), to: Float32Array.from(to), count: from.length / 3 };
}

const ROUNDS = 14;
/** Lo que se pueden apartar dos colores de un detalle: al empezar, y al acabar. */
const LOOSE = 0.15;
const TIGHT = 0.05;
/** Con pocos detalles manda el color general: con estos, a medias. */
const FEW = 8;

/** Lo que cuenta cada par con el grade `x`: casi nada los que no casan, porque eran otra cosa o les ha cambiado la luz. */
function trust(x, { from, to, count }, slack) {
  const got = painted(x, from);
  return Float64Array.from({ length: count }, (_, i) => {
    const off = [0, 1, 2].reduce((n, k) => n + (got[3 * i + k] - to[3 * i + k]) ** 2, 0);
    return (slack ** 2 / (slack ** 2 + off)) ** 2;
  });
}

/** El grade que casa más detalles, empezando desde el color general y desde los colores como están. */
function fitDetails(both, overall) {
  let best = null;
  for (const start of [overall, Array(N).fill(0)]) {
    let x = start;
    for (let round = 0; round < ROUNDS; round++) {
      const weights = trust(x, both, LOOSE * (TIGHT / LOOSE) ** (round / (ROUNDS - 1)));
      const good = total(weights);
      const each = weights.map((v) => Math.sqrt(v / (good + FEW)));
      x = fit((at) => painted(at, both.from).map((v, i) => (v - both.to[i]) * each[Math.floor(i / 3)]), x, { rest: overall, keep: 0.02 + (0.1 * FEW) / (FEW + good), turns: 3 });
    }
    const weights = trust(x, both, TIGHT);
    const good = total(weights);
    if (!best || good > best.good) best = { x, weights, good };
  }
  return best;
}

// ---------- Los blancos quemados ----------

/** Una ventana, el cielo: algún canal ya no da más y los otros están cerca. Y qué parte del cuadro tiene que estar así. */
const BURNT = 0.98;
const PALE = 0.85;
const WINDOW = 0.003;

/** El color medio de lo que está quemado, o null si no es casi nada. */
function burnt(frames) {
  const sum = [0, 0, 0];
  let [n, all] = [0, 0];
  for (const { px } of frames) {
    all += px.length / 3;
    for (let i = 0; i < px.length; i += 3) {
      if (Math.max(px[i], px[i + 1], px[i + 2]) < BURNT || Math.min(px[i], px[i + 1], px[i + 2]) < PALE) continue;
      n++;
      for (let k = 0; k < 3; k++) sum[k] += px[i + k];
    }
  }
  return n >= WINDOW * all ? sum.map((v) => v / n) : null;
}

/** Las curvas que llevan lo quemado de un plano, que el grade `x` tiñe u oscurece, a como se ve en el otro: su color no es el de nada. */
function whites(x, from, to) {
  if (!from || !to) return {};
  const got = painted(x, Float32Array.from(from));
  const each = ["red", "green", "blue"].map((name, k) => {
    const lost = to[k] - got[k];
    if (lost < 0.01 || lost > 0.4) return null;
    // Hasta cerca de ahí, una recta: el punto de más evita que la curva se combe por debajo.
    const [pin, knee] = [got[k] - lost, got[k] - lost / 2];
    return [name, [[0, 0], [pin, pin], [knee, knee], [got[k], to[k]]].map((p) => p.map(round))];
  }).filter(Boolean);
  return each.length ? { curves: Object.fromEntries(each) } : {};
}

// ---------- Lo que se ve ----------

const linear = (v) => (v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4);

/** Un color en OKLab. */
function oklab(px, i) {
  const [r, g, b] = [0, 1, 2].map((k) => linear(within(px[i + k], 0, 1)));
  const [l, m, s] = [0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b, 0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b, 0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b].map(Math.cbrt);
  return [0.2104542553 * l + 0.793617785 * m - 0.0040720468 * s, 1.9779984951 * l - 2.428592205 * m + 0.4505937099 * s, 0.0259040371 * l + 0.7827717662 * m - 0.808675766 * s];
}

/** Lo que se apartan de media los colores de `a` y `b`, en OKLab x 100: por debajo de 2 cuesta verlo. */
const apart = (a, b, weights) => total(weights.map((v, i) => {
  const [p, q] = [oklab(a, 3 * i), oklab(b, 3 * i)];
  return v * Math.hypot(p[0] - q[0], p[1] - q[1], p[2] - q[2]);
})) * (100 / total(weights));

const DARK = 0.06;

/** Los fotogramas de un plano sin sus bandas negras, o null si no queda nada. */
export function trimmed(frames) {
  const [{ w, h }] = frames;
  const lit = (x, y) => frames.some(({ px }) => [0, 1, 2].some((k) => px[3 * (y * w + x) + k] > DARK));
  const range = (n, m, at) => {
    const full = Array.from({ length: n }, (_, i) => Array.from({ length: m }).some((_, j) => at(i, j)));
    return [full.indexOf(true), full.lastIndexOf(true) + 1];
  };
  const [[left, right], [top, bottom]] = [range(w, h, lit), range(h, w, (y, x) => lit(x, y))];
  if (left < 0) return null;
  if (right - left === w && bottom - top === h) return frames;
  return frames.map(({ px }) => {
    const out = new Float32Array((right - left) * (bottom - top) * 3);
    for (let y = top; y < bottom; y++) out.set(px.subarray(3 * (y * w + left), 3 * (y * w + right)), 3 * (y - top) * (right - left));
    return { w: right - left, h: bottom - top, px: out };
  });
}

/** Cuántos detalles tienen que casar, y qué parte de los que se parecían: con menos, es casualidad. */
const ENOUGH = 15;
const AGREED = 0.25;
/**
 * En cuántos de ellos tiene que haber además la misma diferencia, más o menos, entre la parte clara y la oscura. Si la referencia es casi
 * negra, cualquier cosa oscurecida cae cerca de sus colores; esto no se acierta por casualidad.
 */
const SAME = 0.75;
const NEAR = Math.log(1.3);

function sameContrast({ x, weights }, { from, to }) {
  const got = painted(x, from);
  let [same, all] = [0, 0];
  for (let i = 0; i < weights.length; i += 2) {
    const [a, b] = [got, to].map((px) => lumaOf(px, 3 * i) - lumaOf(px, 3 * i + 3));
    const weight = Math.min(weights[i], weights[i + 1]);
    all += weight;
    if (a > 0 && b > 0 && Math.abs(Math.log(a / b)) < NEAR) same += weight;
  }
  return same >= SAME * all;
}
/** Lo que tiene que mejorar para que valga la pena corregir. */
const WORTH = 0.3;
const tenth = (v) => Math.round(v * 10) / 10;

/**
 * Lo que hay que corregir en los fotogramas de `clip` para que sus colores sean los de `reference`: { grade, by, shared, difference }.
 * `by`: "details" si se ha sacado de lo que sale en los dos (`shared`, cuántos detalles) y "overall" si es una aproximación por el color
 * general. `difference`: { before, after }, lo que se apartan esos detalles, o null. El grade está vacío si ya eran iguales.
 */
export function matchFrames(clip, reference) {
  const [a, b] = [[clip, "the clip"], [reference, "the reference"]].map(([frames, name]) => {
    const seen = trimmed(frames);
    if (!seen) throw new Error(`${name} is black`);
    return seen;
  });
  const overall = fitOverall(a, b);
  const both = shared(a, b);
  const best = both.count ? fitDetails(both, overall) : { good: 0 };
  const count = Math.round(best.good / 2); // cada detalle son dos colores
  const sure = count >= ENOUGH && best.good >= AGREED * both.count && sameContrast(best, both);
  const x = sure ? best.x : overall;
  const { lift, gamma, gain, saturation } = wheels(x);
  const grade = { lift: lift.map(round), gamma: gamma.map(round), gain: gain.map(round), saturation: round(saturation), ...whites(x, burnt(a), burnt(b)) };
  if (!sure) return { grade, by: "overall", shared: count, difference: null };
  const [before, after] = [both.from, painted(best.x, both.from)].map((px) => apart(px, both.to, best.weights));
  if (before - after < WORTH) return { grade: {}, by: "details", shared: count, difference: { before: tenth(before), after: tenth(before) } };
  return { grade, by: "details", shared: count, difference: { before: tenth(before), after: tenth(after) } };
}
