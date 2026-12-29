// El uniform de shaders/paint.wgsl: la traducción a JavaScript de native/src/paint.rs.

/** Con más paradas de color, sobran las últimas. */
const MAX_STOPS = 32;
const KINDS = { linear: 1, radial: 2, conic: 3 };
const STYLES = { solid: 0, dashed: 1, dotted: 2, double: 3 };
const SQUARE = [[0, 0], [0, 0], [0, 0], [0, 0]];

/** Área que hay que pintar. */
export function paintQuad({ rect = [0, 0, 0, 0], shadow }) {
  if (!shadow) return rect;
  if (shadow.inset) return shadow.hole;
  const m = 3 * (shadow.sigma ?? 0) + 1;
  return [rect[0] - m, rect[1] - m, rect[2] + 2 * m, rect[3] + 2 * m];
}

/** Raya y periodo con los que un trazo de ancho `w` llena `len` px como en Chrome (ver dashes en paint.rs). */
export function dashes(style, w, len, closed) {
  const [dash, gap] = style === "dotted" ? [w, w] : w >= 3 ? [2 * w, w] : [3 * w, 2 * w];
  if (w <= 0 || len <= dash) return [Math.max(len, 1), 2 * Math.max(len, 1)];
  const few = Math.max(1, Math.floor((closed ? len : len + gap) / (dash + gap)));
  const gapFor = (n) => {
    const gaps = closed ? n : n - 1;
    return gaps > 0 ? (len - n * dash) / gaps : Infinity;
  };
  const [wide, tight] = [gapFor(few), gapFor(few + 1)];
  const best = tight <= 0 || Math.abs(wide - gap) < Math.abs(tight - gap) ? wide : tight;
  return [dash, Number.isFinite(best) ? dash + best : 2 * len];
}

/** Lo que mide el contorno de una caja con esquinas redondas. */
export function perimeter([, , w, h], radii) {
  let sum = 2 * (w + h);
  for (const [x, y] of radii) {
    const k = x + y > 0 ? ((x - y) / (x + y)) ** 2 : 0;
    sum += (Math.PI / 4) * (x + y) * (1 + (3 * k) / (10 + Math.sqrt(4 - 3 * k))) - x - y;
  }
  return sum;
}

const premultiplied = ([r, g, b, a]) => [r * a, g * a, b * a, a];
/** Radios en el orden del shader: los x de las cuatro esquinas y los y. */
const split = (radii) => [radii.map((r) => r[0]), radii.map((r) => r[1])];

function borderFields({ widths, colors, styles = ["solid", "solid", "solid", "solid"] }, [x, y, w, h], radii) {
  const [top, right, bottom, left] = widths;
  // Cada esquina de dentro pierde el ancho de los dos lados que junta.
  const cut = [[left, top], [right, top], [right, bottom], [left, bottom]];
  const inner = radii.map((r, i) => [r[0] - cut[i][0], r[1] - cut[i][1]]).map((r) => (r[0] > 0 && r[1] > 0 ? r : [0, 0]));
  const [hole_x, hole_y] = split(inner);
  const out = {
    hole: [x + left, y + top, w - left - right, h - top - bottom], hole_x, hole_y, widths,
    styles: styles.map((s) => STYLES[s]),
    sides: colors.flatMap(premultiplied),
    // Los puntos van de centro a centro; las rayas, de borde a borde.
    dashes: widths.flatMap((v, i) => [...dashes(styles[i], v, i % 2 === 0 ? w : h, false), 0, 0]),
  };
  const same = (i) => widths[i] === widths[0] && styles[i] === styles[0];
  const round = radii.some((r) => r[0] > 0 && r[1] > 0);
  if (round && ["dashed", "dotted"].includes(styles[0]) && [1, 2, 3].every(same)) {
    const mid = radii.map((r) => r.map((v) => Math.max(0, v - top / 2)));
    out.ring = dashes(styles[0], top, perimeter([x, y, w - top, h - top], mid), true);
  }
  return out;
}

function gradientFields({ kind, geo, angle = 0, stops, repeat = false }, [, , w, h]) {
  const used = stops.slice(0, MAX_STOPS);
  const [sin, cos] = [Math.sin(angle), Math.cos(angle)];
  const half = (w * Math.abs(sin) + h * Math.abs(cos)) / 2;
  const whole = {
    linear: [w / 2 - sin * half, h / 2 + cos * half, w / 2 + sin * half, h / 2 - cos * half],
    radial: [w / 2, h / 2, w * Math.SQRT1_2, h * Math.SQRT1_2],
    conic: [w / 2, h / 2, angle / (2 * Math.PI), 0],
  };
  return { at: used.map((s) => s[0]), stops: used.flatMap(([, ...c]) => premultiplied(c)), geo: geo ?? whole[kind], fill: [KINDS[kind], used.length, repeat ? 1 : 0] };
}

/** Los campos de `struct Paint` de un dibujo. `art`: parte de la baldosa que cubre la textura del relleno. */
export function paintFields({ radii = SQUARE, step = [0, 0], gradient, border, under, shadow }, rect, tile, art = [0, 0, 0, 0]) {
  const [radii_x, radii_y] = split(radii);
  const { fill = [0, 0, 0], ...colors } = gradient ? gradientFields(gradient, tile) : {};
  const out = { radii_x, radii_y, tile, art, step: [...step, 0], ...colors };
  if (border ?? under) Object.assign(out, borderFields(under ?? border, rect, radii));
  if (shadow) {
    const [hole_x, hole_y] = split(shadow.holeRadii ?? SQUARE);
    Object.assign(out, { hole: shadow.hole, hole_x, hole_y, step: [...step, shadow.sigma ?? 0] });
  }
  const mode = shadow ? (shadow.inset ? 3 : 2) : under ? 4 : border ? 1 : 0;
  return { ...out, mode: [mode, ...fill] };
}
