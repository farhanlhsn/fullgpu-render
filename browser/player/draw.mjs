// De la lista de dibujo de un fotograma a pasadas de GPU, sin tocar la GPU: es la traducción a JavaScript de la parte de
// native/src/gpu.rs que decide qué se dibuja, dónde y en qué capa (Compositor::record y record_layer). gpu.mjs ejecuta lo que
// sale de aquí. Al añadir un campo al layout JSON hay que tocar KNOWN y el `case` de su dibujo, y nada más: el sitio de cada
// campo del uniform se lee de `struct Draw` en compose.wgsl.

/** Paradas o vértices de una máscara (Mask::MAX_POINTS del motor). */
export const MAX_POINTS = 32;
/** Con más sigma que esto se difumina a la mitad de resolución (o a un cuarto...). */
const MAX_SIGMA = 6;
/** Por debajo de esto el desenfoque no mueve ni un nivel de color. */
const MIN_SIGMA = 0.05;

// ---------- El uniform ----------

const FLOATS = { f32: 1, vec2f: 2, vec4f: 4 };

/**
 * Sitio de cada campo de `struct Draw`: { fields: { quad: { at, size } }, floats }, en números de 4 bytes. Un campo que el shader
 * tenga y aquí no se rellene vale 0, que por convenio es "como si no estuviera" (DrawUniform hace lo mismo en Rust).
 */
export function drawStruct(wgsl) {
  const body = /struct\s+Draw\s*\{([\s\S]*?)\n\}/.exec(wgsl)?.[1];
  if (!body) throw new Error("struct Draw not found in the shader");
  const fields = {};
  let floats = 0;
  for (const [, name, array, item, count] of body.replace(/\/\/.*$/gm, "").matchAll(/(\w+)\s*:\s*(?:(array)<\s*)?(\w+)(?:\s*,\s*(\d+)\s*>)?/g)) {
    const one = FLOATS[item];
    if (!one || (array && one !== 4)) throw new Error(`struct Draw: ${name} has a type the player cannot pack (${item})`);
    floats = Math.ceil(floats / one) * one;
    fields[name] = { at: floats, size: one * (array ? Number(count) : 1) };
    floats += fields[name].size;
  }
  return { fields, floats: Math.ceil(floats / 4) * 4 };
}

/** Escribe los campos de un dibujo en `out` a partir de `offset`, que ya está a cero. */
export function pack(struct, values, out = new Float32Array(struct.floats), offset = 0) {
  for (const name in values) {
    const field = struct.fields[name];
    if (field) out.set(values[name].length > field.size ? values[name].slice(0, field.size) : values[name], offset + field.at);
  }
  return out;
}

// ---------- Geometría ----------

/** Giro y desplazamiento acumulados de los grupos, [cos, sin, x, y]: p' = R p + t. */
export const NO_TURN = [1, 0, 0, 0];
const apply = ([c, s, tx, ty], x, y) => [c * x - s * y + tx, s * x + c * y + ty];

/** Un giro de `angle` en torno a (px, py) dentro de `turn`. */
function around(turn, [angle, px, py]) {
  const [sin, cos] = [Math.sin(angle), Math.cos(angle)];
  const [x, y] = apply(turn, px - (cos * px - sin * py), py - (sin * px + cos * py));
  return [turn[0] * cos - turn[1] * sin, turn[1] * cos + turn[0] * sin, x, y];
}

/** Caja del lienzo [x0, y0, x1, y1] que ocupa girado un rectángulo [x, y, w, h]. */
function turnedBox(turn, [x, y, w, h]) {
  const c = [apply(turn, x, y), apply(turn, x + w, y), apply(turn, x, y + h), apply(turn, x + w, y + h)];
  const [xs, ys] = [c.map((p) => p[0]), c.map((p) => p[1])];
  return [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)];
}

const overlap = (a, b) => [Math.max(a[0], b[0]), Math.max(a[1], b[1]), Math.min(a[2], b[2]), Math.min(a[3], b[3])];
const union = (a, b) => [Math.min(a[0], b[0]), Math.min(a[1], b[1]), Math.max(a[2], b[2]), Math.max(a[3], b[3])];

/** Recorte en vigor: { rect, radius, turn }, un rectángulo redondeado en las coordenadas de un grupo girado. */
function clipOf({ rect: [x, y, w, h], radius = 0 }, turn) {
  return { rect: [x, y, Math.max(0, w), Math.max(0, h)], radius: Math.max(0, Math.min(radius, w / 2, h / 2)), turn };
}

const sides = ({ rect: [x, y, w, h] }) => [x, y, x + w, y + h];

/** Si el recorte `b` cabe entero en `a`, también en las esquinas. */
function holds(a, b) {
  const [p, q] = [sides(a), sides(b)];
  const fits = (m) => q[0] >= p[0] + m && q[1] >= p[1] + m && q[2] <= p[2] - m && q[3] <= p[3] - m;
  return fits(0) && (fits(a.radius * 0.2929) || (p.every((v, i) => v === q[i]) && b.radius >= a.radius));
}

/** Un solo recorte que hace lo que dos, o null si no lo hay. */
export function joinClips(a, b) {
  if (!a.turn.every((v, i) => v === b.turn[i])) return null;
  if (holds(a, b)) return b;
  if (holds(b, a)) return a;
  if (a.radius !== 0 || b.radius !== 0) return null;
  const [x0, y0, x1, y1] = overlap(sides(a), sides(b));
  return { ...a, rect: [x0, y0, Math.max(0, x1 - x0), Math.max(0, y1 - y0)] };
}

// ---------- Lo que se sabe leer ----------

const KNOWN = {
  shape: ["quad", "rect", "radius", "softness", "color", "opacity", "gradient", "stroke", "cutout"],
  video: ["source", "quad", "rect", "radius", "softness", "opacity", "uv"],
  text: ["id", "cx", "cy", "opacity", "bg", "anchorBottom", "scale", "align"],
  image: ["id", "quad", "radius", "opacity"],
  svg: ["id", "x", "y", "scale", "opacity"],
  group: ["draws", "rotate", "blur", "opacity", "clip", "mask"],
};
const KNOWN_SETS = Object.fromEntries(Object.entries(KNOWN).map(([k, v]) => [k, new Set(["kind", ...v])]));

/** Avisa (una vez por campo, cosa de `warn`) de lo que el layout pide y el reproductor no pinta; false si es todo el dibujo. */
function understood(d, warn) {
  const known = KNOWN_SETS[d.kind];
  if (!known) {
    warn(`the player cannot draw "${d.kind}" yet: it is skipped`);
    return false;
  }
  for (const k in d) if (!known.has(k) && d[k] != null) warn(`the player does not know "${k}" of ${d.kind} yet: it is ignored`);
  return true;
}

// ---------- Grabación ----------

/**
 * Pasadas de un fotograma: { passes: [{ target, clear, draws: [{ pipe, slot, texture }] }], uniforms, count, skipped }.
 * `target` y `texture` son "canvas", una capa { w, h, wide } de `layers` (que se conservan de un fotograma a otro) o lo que den
 * `textures`: text(id, scale) -> { size, bleed, raster, k, view }, image(id) -> vista, svg(id, scale) -> { view, rect } y
 * video(source) -> { external | view }; null si algo no se pudo cargar (no se pinta).
 */
export function record(draws, { width, height, struct, slot, textures, layers = new Map(), maxSide = 8192, warn = () => {} }) {
  const passes = [{ target: "canvas", clear: true, draws: [] }];
  const values = [];

  function push(pipe, u, turn, to, texture = null) {
    if (to.clip) Object.assign(u, { clip: to.clip.rect, clip_turn: to.clip.turn, clip_extra: [to.clip.radius, 1, 0, 0] });
    passes.at(-1).draws.push({ pipe, slot: values.length, texture });
    values.push({ ...u, canvas: to.canvas, turn });
  }

  /** Rectángulos de un texto en el lienzo: el del raster y el de su píldora, si la tiene. */
  function textQuads({ cx, cy, bg, anchorBottom = false, scale = 1, align }, text) {
    const [bx, by] = [text.bleed[0] * scale, text.bleed[1] * scale];
    const [w, h] = [text.size[0] * scale - 2 * bx, text.size[1] * scale - 2 * by];
    const x0 = align === "left" ? cx : cx - w / 2;
    const y0 = (anchorBottom ? cy - (bg?.padY ?? 0) - h / 2 : cy) - h / 2;
    const pill = bg ? [x0 - bg.padX, y0 - bg.padY, w + 2 * bg.padX, h + 2 * bg.padY] : null;
    return [[x0 - bx, y0 - by, w + 2 * bx, h + 2 * by], pill];
  }

  function svgQuad({ id, x, y, scale = 1 }) {
    const svg = textures.svg(id, scale);
    if (!svg) return null;
    const [rx, ry, w, h] = svg.rect.map((v) => v * scale);
    return { view: svg.view, quad: [x + rx, y + ry, w, h] };
  }

  /** Caja del lienzo [x0, y0, x1, y1] que pueden tocar unos dibujos, o null si no hay ninguno. */
  function bounds(list, turn) {
    const turned = (rect) => {
      const [x0, y0, x1, y1] = turnedBox(turn, rect);
      return [x0 - 1, y0 - 1, x1 + 1, y1 + 1];
    };
    let all = null;
    for (const d of list) {
      let b = null;
      if (d.kind === "text") {
        const text = textures.text(d.id, d.scale ?? 1);
        if (!text) continue;
        const [quad, pill] = textQuads(d, text);
        b = pill ? union(turned(quad), turned(pill)) : turned(quad);
      } else if (d.kind === "svg") {
        const svg = svgQuad(d);
        b = svg && turned(svg.quad);
      } else if (d.kind === "group") {
        const inner = d.rotate ? around(turn, d.rotate) : turn;
        const m = 3 * (d.blur ?? 0);
        b = bounds(d.draws, inner);
        if (b) b = [b[0] - m, b[1] - m, b[2] + m, b[3] + m];
        if (b && d.clip) b = overlap(b, turnedBox(inner, d.clip.rect));
        if (b && !(b[2] > b[0] && b[3] > b[1])) b = null;
      } else if (d.quad) b = turned(d.quad);
      if (b) all = all ? union(all, b) : b;
    }
    return all;
  }

  function paint(list, turn, to, depth) {
    for (const d of list) {
      if (!understood(d, warn)) continue;
      const opacity = d.opacity ?? 1;
      switch (d.kind) {
        case "shape": {
          const u = { quad: d.quad, rect: d.rect, color: d.color, params: [d.radius, d.softness, opacity, 0], extra: [0, 0, 0, d.stroke ?? 0] };
          if (d.gradient) {
            u.color2 = d.gradient.to;
            u.extra = [d.gradient.dir[0], d.gradient.dir[1], 1, d.stroke ?? 0];
          }
          if (d.cutout) {
            u.color2 = d.cutout;
            u.extra[2] = 2;
          }
          push("shape", u, turn, to);
          break;
        }
        case "video": {
          const video = textures.video(d.source, d);
          if (!video) break;
          push(video.external ? "video" : "frame", { quad: d.quad, rect: d.rect, color2: d.uv ?? [0, 0, 1, 1], params: [d.radius, d.softness, opacity, 0] }, turn, to, video);
          break;
        }
        case "text": {
          const text = textures.text(d.id, d.scale ?? 1);
          if (!text) break;
          const [quad, pill] = textQuads(d, text);
          if (pill) push("shape", { quad: pill, rect: pill, color: d.bg.color, params: [d.bg.radius, 1, opacity, 0] }, turn, to);
          // Ampliado, el raster no mide un múltiplo exacto: manda su tamaño de verdad.
          if (text.k !== 1) [quad[2], quad[3]] = text.raster.map((v) => (v / text.k) * (d.scale ?? 1));
          push("image", { quad, rect: quad, params: [0, 1, opacity, 0] }, turn, to, text);
          break;
        }
        case "image": {
          const image = textures.image(d.id);
          if (image) push("image", { quad: d.quad, rect: d.quad, params: [d.radius, 1, opacity, 0] }, turn, to, image);
          break;
        }
        case "svg": {
          const svg = svgQuad(d);
          if (svg) push("image", { quad: svg.quad, rect: svg.quad, params: [0, 1, opacity, 0] }, turn, to, svg);
          break;
        }
        case "group": {
          const inner = d.rotate ? around(turn, d.rotate) : turn;
          let clip = to.clip;
          if (d.clip) {
            const own = clipOf(d.clip, inner);
            clip = to.clip ? joinClips(to.clip, own) : own;
            if (!clip) {
              // No hay un solo recorte que valga por los dos: el de fuera se aplica a una capa con este grupo.
              layer([d], turn, {}, to, depth);
              break;
            }
          }
          const target = { ...to, clip };
          if ((d.blur ?? 0) > MIN_SIGMA || opacity < 1 || d.mask) layer(d.draws, inner, { sigma: d.blur ?? 0, opacity, mask: d.mask }, target, depth);
          else paint(d.draws, inner, target, depth);
        }
      }
    }
  }

  /**
   * Pinta `list` en su propia textura, la difumina y la mezcla sobre `to` con su máscara y su recorte. Todo en px del lienzo:
   * el giro ya está aplicado (una gaussiana es igual en todas las direcciones).
   */
  function layer(list, turn, { sigma = 0, opacity = 1, mask }, to, depth) {
    const b = bounds(list, turn);
    if (!b) return;
    const levels = sigma > MAX_SIGMA ? Math.ceil(Math.log2(sigma / MAX_SIGMA)) : 0;
    const f = 2 ** levels;
    // Hace falta lo que se ve más 3 sigmas alrededor. La esquina va a múltiplos de `f` para que la reducción no tiemble.
    const reach = 3 * sigma;
    const a = to.clip ? overlap(to.area, turnedBox(to.clip.turn, to.clip.rect)) : to.area;
    const span = (k) => {
      const m = Math.max(0, Math.min(reach, (maxSide - (a[k + 2] - a[k])) / 2 - f));
      const lo = Math.max(b[k] - reach, a[k] - m);
      const hi = Math.min(b[k + 2] + reach, a[k + 2] + m);
      return [Math.floor(lo / f) * f, Math.ceil(hi / f) * f];
    };
    const [[x0, x1], [y0, y1]] = [span(0), span(1)];
    if (!(x1 > x0 && y1 > y0)) return;
    let dims = [x1 - x0, y1 - y0];
    let src = layerTexture(depth, 0, 0, dims);
    passes.push({ target: src, clear: true, draws: [] });
    paint(list, turn, { target: src, canvas: [src.w, src.h, x0, y0], area: [x0, y0, x1, y1], clip: null }, depth + 1);

    for (let level = 1; level <= levels; level++) {
      const half = dims.map((v) => Math.floor(v / 2));
      const dst = layerTexture(depth, level, 0, half);
      filter("halve", src, dims, dst, half, [0, 0, 1, 0]);
      [src, dims] = [dst, half];
    }
    if (sigma > MIN_SIGMA) {
      // Reducir y volver a ampliar ya difumina un poco: una varianza de f² / 4.
      const s = Math.sqrt((sigma / f) ** 2 - (levels > 0 ? 0.25 : 0));
      for (const [role, dx, dy] of [[1, 1, 0], [2, 0, 1]]) {
        const dst = layerTexture(depth, levels, role, dims);
        filter("blur", src, dims, dst, dims, [dx / src.w, dy / src.h, 0, s]);
        src = dst;
      }
    }

    passes.push({ target: to.target, clear: false, draws: [] });
    const quad = [x0, y0, x1 - x0, y1 - y0];
    push("layer", { quad, rect: quad, params: [0, 1, opacity, 0], color2: [0, 0, dims[0] / src.w, dims[1] / src.h], ...maskFields(mask, turn) }, NO_TURN, to, src);
  }

  /** Una pasada que llena la parte `dstDims` de una textura leyendo la parte `srcDims` de otra. */
  function filter(pipe, src, srcDims, dst, dstDims, params) {
    const quad = [0, 0, ...dstDims];
    passes.push({ target: dst, clear: true, draws: [] });
    push(pipe, { quad, rect: quad, params, color2: [0, 0, srcDims[0] / src.w, srcDims[1] / src.h] }, NO_TURN, { canvas: [dst.w, dst.h, 0, 0], clip: null }, src);
  }

  /** Textura de una capa con sitio para [w, h]: solo crecen. `wide`: 16 bits por canal, para lo difuminado. */
  function layerTexture(depth, level, role, [w, h]) {
    const key = `${depth}/${level}/${role}`;
    const old = layers.get(key);
    if (old && old.w >= w && old.h >= h) return old;
    const grow = (v, was = 0) => Math.max(was, Math.min(maxSide, Math.ceil(v / 256) * 256));
    const next = { layer: key, w: grow(w, old?.w), h: grow(h, old?.h), wide: level > 0 || role > 0 };
    layers.set(key, next);
    return next;
  }

  paint(draws, NO_TURN, { target: "canvas", canvas: [width, height, 0, 0], area: [0, 0, width, height], clip: null }, 0);

  const step = slot / 4;
  const uniforms = new Float32Array(values.length * step);
  values.forEach((v, i) => pack(struct, v, uniforms, i * step));
  return { passes: passes.filter((p) => p.clear || p.draws.length), uniforms, count: values.length };
}

/** Máscara de una capa, en las coordenadas del grupo girado `turn` (ver mask_opacity en compose.wgsl). */
function maskFields(mask, turn) {
  if (!mask) return null;
  const { kind } = mask;
  const points = (mask.stops ?? mask.points ?? []).slice(0, MAX_POINTS);
  const rect = kind === "linear" ? [...mask.from, ...mask.to] : kind === "polygon" ? [0, 0, 0, 0] : [...mask.center, ...mask.radius];
  return { rect, color: turn, extra: [{ linear: 1, radial: 2, ellipse: 3, polygon: 4 }[kind], points.length, 0, 0], points: points.flat() };
}
