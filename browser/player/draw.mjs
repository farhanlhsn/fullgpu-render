// De la lista de dibujo de un fotograma a pasadas de GPU, sin tocar la GPU: es la traducción a JavaScript de la parte de
// native/src/gpu.rs que decide qué se dibuja, dónde y en qué capa (Compositor::record y lo que cuelga de él, con los mismos nombres).
// gpu.mjs ejecuta lo que sale de aquí. Al añadir un campo al layout JSON hay que tocar KNOWN y el `case` de su dibujo, y nada más:
// el sitio de cada campo del uniform se lee de `struct Draw` en compose.wgsl.
import { clipOf, grow, inverse, isAffine, isEmpty, joinClips, NO_TURN, overlap, place, projected, rows, spread, turnedBox, turnRow, union } from "./geometry.mjs";
import { paintFields, paintQuad } from "./paint.mjs";

/** Paradas o vértices de una máscara (Mask::MAX_POINTS del motor). */
export const MAX_POINTS = 32;
/** Con más sigma que esto se difumina a la mitad de resolución (o a un cuarto...). */
const MAX_SIGMA = 6;
/** Por debajo de esto el desenfoque no mueve ni un nivel de color. */
const MIN_SIGMA = 0.05;
/** Matrices de color que caben en una pasada. */
const MAX_COLORS = 5;

// ---------- Los uniformes ----------

const FLOATS = { f32: 1, vec2f: 2, vec4f: 4 };

/**
 * Sitio de cada campo de `struct Draw` (o de otro): { fields: { quad: { at, size } }, floats }, en números de 4 bytes. Un campo que el
 * shader tenga y aquí no se rellene vale 0, que por convenio es "como si no estuviera" (DrawUniform hace lo mismo en Rust).
 */
export function drawStruct(wgsl, struct = "Draw") {
  const body = new RegExp(`struct\\s+${struct}\\s*\\{([\\s\\S]*?)\\n\\}`).exec(wgsl)?.[1];
  if (!body) throw new Error(`struct ${struct} not found in the shader`);
  const fields = {};
  let floats = 0;
  for (const [, name, array, item, count] of body.replace(/\/\/.*$/gm, "").matchAll(/(\w+)\s*:\s*(?:(array)<\s*)?(\w+)(?:\s*,\s*(\d+)\s*>)?/g)) {
    const one = FLOATS[item];
    if (!one || (array && one !== 4)) throw new Error(`struct ${struct}: ${name} has a type the player cannot pack (${item})`);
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

/** Los campos de varios dibujos, uno cada `slot` bytes. */
function packAll(struct, values, slot) {
  const out = new Float32Array((values.length * slot) / 4);
  values.forEach((v, i) => pack(struct, v, out, (i * slot) / 4));
  return out;
}

// ---------- Lo que se sabe leer ----------

const KNOWN = {
  shape: ["quad", "rect", "radius", "softness", "color", "opacity", "gradient", "stroke", "cutout", "under"],
  video: ["source", "quad", "rect", "radius", "softness", "opacity", "uv"],
  text: ["id", "cx", "cy", "opacity", "bg", "anchorBottom", "scale", "align"],
  image: ["id", "quad", "radius", "opacity"],
  svg: ["id", "x", "y", "scale", "opacity"],
  paint: ["rect", "radii", "opacity", "color", "gradient", "image", "svg", "tile", "step", "border", "under", "shadow", "text"],
  group: ["draws", "rotate", "matrix", "blur", "opacity", "clip", "mask", "matte", "filters", "backdrop", "blend", "isolate"],
  transition: ["effect", "rect", "progress", "params", "colors", "opacity", "before", "after"],
};
const KNOWN_SETS = Object.fromEntries(Object.entries(KNOWN).map(([k, v]) => [k, new Set(["kind", ...v])]));

/** Mezclas que lee fs_blend (el orden de `Blend` en layout.rs); las que faltan las hace la GPU al escribir. */
const BLENDS = ["normal", "multiply", "screen", "overlay", "darken", "lighten", "color-dodge", "color-burn", "hard-light", "soft-light", "difference", "exclusion", "hue", "saturation", "color", "luminosity", "plus-lighter"];
const MASKS = { linear: 1, radial: 2, ellipse: 3, polygon: 4, box: 5 };
const FILTERS = new Set(["blur", "color", "opacity", "shadow", "grade balance", "grade curves", "grade key", "grade lut"]);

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

// ---------- Filtros ----------

/** Lo que hace falta alrededor de un punto para filtrarlo. */
const reachOf = (filters) => filters.reduce((sum, f) => sum + (f.kind === "blur" ? 3 * f.sigma : f.kind === "shadow" ? 3 * f.sigma + Math.hypot(...f.offset) : 0), 0);
/** Veces que se reduce a la mitad para difuminar con `sigma`. */
const halvings = (sigma) => (sigma > MAX_SIGMA ? Math.ceil(Math.log2(sigma / MAX_SIGMA)) : 0);
/** Las de todos los pasos: la región se alinea a esa reducción. */
const mostHalvings = (filters) => Math.max(0, ...filters.map((f) => halvings(f.kind === "blur" || f.kind === "shadow" ? f.sigma : 0)));

/** Papeles de las texturas de una capa: los filtros de su contenido usan del 0 al 9 y los de lo que tiene detrás, los diez siguientes. */
const [BACKDROP, COPY, SUM, BEFORE, AFTER, MATTE, MATTED] = [10, 20, 21, 22, 23, 24, 25];

// ---------- Grabación ----------

/**
 * Pasadas de un fotograma: { passes: [{ target, clear, draws: [{ fs, mix, wide, slot, paint, bind }] }], uniforms, count, paints,
 * paintCount }. `target` y las texturas de `bind` ({ binding: textura }) son "canvas", una capa { w, h, wide } de `layers` (que se
 * conservan de un fotograma a otro) o lo que den `textures`: text(id, scale) -> { size, bleed, raster, k, view }, image(id) -> { view },
 * svg(id, scale) -> { view, rect } y video(source, dibujo, giro) -> { external | view, turn, mirror, rgba, padding }; null si algo no se pudo
 * cargar (no se pinta). `mix`: "over", "screen", "add" o "replace". `wide`: se pinta en 16 bits por canal.
 */
export function record(draws, { width, height, struct, paintStruct, slot, paintSlot = 1024, textures, layers = new Map(), maxSide = 8192, warn = () => {} }) {
  const passes = [{ target: "canvas", clear: true, draws: [] }];
  const values = [];
  const paints = [];

  /** Empieza a pintar en una textura vacía. */
  const start = (target) => passes.push({ target, clear: true, draws: [] });

  /** Añade un dibujo sobre `to`, en su pasada si es la última. */
  function push(fs, u, turn, to, bind = {}, { mix = "over", paint } = {}) {
    let mat = u.mat;
    if (turn.m) {
      const by = grow(turn.m, u.quad);
      if (!by) return;
      mat = rows(turn.m, [1, ...by]);
    }
    const clip = {};
    if (to.clip) {
      const { rect, radius, turn: own } = to.clip;
      Object.assign(clip, { clip: rect, clip_turn: turnRow(own), clip_extra: [radius, 1, 0, 0] });
      if (own.m) {
        const back = inverse(own.m);
        if (!back) return;
        clip.clip_mat = rows(back, [1, 0, 0]);
      }
    }
    if (passes.at(-1).target !== to.target) passes.push({ target: to.target, clear: false, draws: [] });
    passes.at(-1).draws.push({ fs, mix, wide: to.wide, slot: values.length, ...(paint && { paint: paints.push(paint) - 1 }), bind });
    values.push({ ...u, ...clip, canvas: to.canvas, turn: turnRow(turn), ...(mat && { mat }) });
  }

  /** Lo que se ve de un destino. */
  const seenOf = (to) => (to.clip ? overlap(to.area, turnedBox(to.clip.turn, to.clip.rect)) : to.area);
  /** Lo pintado hasta ahora, de abajo arriba. */
  const stackOf = (to) => [...to.behind, { target: to.target, canvas: to.canvas }];
  const onLayer = (tex, [x0, y0, x1, y1], more = {}) => ({ target: tex, canvas: [tex.w, tex.h, x0, y0], area: [x0, y0, x1, y1], clip: null, wide: tex.wide, sums: false, behind: [], ...more });

  /** Rectángulos de un texto en el lienzo: el del raster y el de su píldora, si la tiene. */
  function textQuads({ cx, cy, bg, anchorBottom = false, scale = 1, align }, text) {
    const [bx, by] = [text.bleed[0] * scale, text.bleed[1] * scale];
    const [w, h] = [text.size[0] * scale - 2 * bx, text.size[1] * scale - 2 * by];
    const x0 = align === "left" ? cx : cx - w / 2;
    const y0 = (anchorBottom ? cy - (bg?.padY ?? 0) - h / 2 : cy) - h / 2;
    const pill = bg ? [x0 - bg.padX, y0 - bg.padY, w + 2 * bg.padX, h + 2 * bg.padY] : null;
    return [[x0 - bx, y0 - by, w + 2 * bx, h + 2 * by], pill];
  }

  /** El mismo rectángulo con el tamaño de verdad de su raster: ampliado, no mide un múltiplo exacto. */
  const rastered = ([x, y, w, h], { k, raster }, scale) => (k === 1 ? [x, y, w, h] : [x, y, ...raster.map((v) => (v / k) * scale)]);

  function svgQuad({ id, x, y, scale = 1 }) {
    const svg = textures.svg(id, scale);
    if (!svg) return null;
    const [rx, ry, w, h] = svg.rect.map((v) => v * scale);
    return { svg, quad: [x + rx, y + ry, w, h] };
  }

  /** Caja del lienzo [x0, y0, x1, y1] que pueden tocar unos dibujos, o null si no hay ninguno. */
  function bounds(list, turn) {
    const turned = (rect, by = turn) => spread(turnedBox(by, rect), 1);
    let all = null;
    for (const d of list) {
      let b = null;
      if (d.kind === "text" || (d.kind === "paint" && d.text)) {
        const own = d.text ?? d;
        const text = textures.text(own.id, own.scale ?? 1);
        if (!text) continue;
        const [quad, pill] = textQuads(own, text);
        b = pill && !d.text ? union(turned(quad), turned(pill)) : turned(quad);
      } else if (d.kind === "paint") b = turned(paintQuad(d));
      else if (d.kind === "svg") {
        const svg = svgQuad(d);
        b = svg && turned(svg.quad);
      } else if (d.kind === "group") {
        const inner = place(turn, d);
        const m = 3 * (d.blur ?? 0) + reachOf(d.filters ?? []);
        if (inner.m && m > 0) {
          // Lo que se difumina deformado crece en sus propias coordenadas.
          const flat = bounds(d.draws, NO_TURN);
          const [x0, y0, x1, y1] = flat ? spread(flat, m) : [];
          b = flat && turnedBox(inner, [x0, y0, x1 - x0, y1 - y0]);
        } else {
          b = bounds(d.draws, inner);
          if (b) b = spread(b, m);
        }
        if (d.backdrop) b = b ? union(b, turned(d.backdrop.rect, inner)) : turned(d.backdrop.rect, inner);
        if (b && d.matte && !d.matte.invert) {
          const open = bounds(d.matte.draws, inner);
          b = open && overlap(b, open);
        }
        if (b && d.clip) b = overlap(b, turnedBox(inner, d.clip.rect));
        if (b && isEmpty(b)) b = null;
      } else if (d.quad ?? d.rect) b = turned(d.quad ?? d.rect);
      if (b) all = all ? union(all, b) : b;
    }
    return all;
  }

  function paint(list, turn, to, depth) {
    for (let i = 0; i < list.length; i++) {
      const d = list[i];
      if (!understood(d, warn)) continue;
      const opacity = d.opacity ?? 1;
      switch (d.kind) {
        case "shape": {
          const u = { quad: d.quad, rect: d.rect, color: d.color, params: [d.radius, d.softness, opacity, 0], extra: [0, 0, 0, d.stroke ?? 0], points: d.under ?? [] };
          if (d.gradient) {
            u.color2 = d.gradient.to;
            u.extra = [d.gradient.dir[0], d.gradient.dir[1], 1, d.stroke ?? 0];
          }
          if (d.cutout) {
            u.color2 = d.cutout;
            u.extra[2] = 2;
          }
          push("fs_shape", u, turn, to);
          break;
        }
        case "video": {
          const video = textures.video(d.source, d, turn);
          if (!video) break;
          const u = { quad: d.quad, rect: d.rect, color2: d.uv ?? [0, 0, 1, 1], params: [d.radius, d.softness, opacity, video.rgba ? 2 : 0], extra: [video.turn ?? 0, video.mirror ? 1 : 0, ...(video.padding ?? [0, 0])] };
          push(video.external ? "fs_video" : "fs_frame", u, turn, to, video.external ? { 3: video } : { 2: video });
          break;
        }
        case "text": {
          const text = textures.text(d.id, d.scale ?? 1);
          if (!text) break;
          const [quad, pill] = textQuads(d, text);
          if (pill) push("fs_shape", { quad: pill, rect: pill, color: d.bg.color, params: [d.bg.radius, 1, opacity, 0] }, turn, to);
          pushImage(text, rastered(quad, text, d.scale ?? 1), 0, opacity, turn, to);
          break;
        }
        case "image": {
          const image = textures.image(d.id);
          if (image) pushImage(image, d.quad, d.radius, opacity, turn, to);
          break;
        }
        case "svg": {
          const svg = svgQuad(d);
          if (svg) pushImage(svg.svg, svg.quad, 0, opacity, turn, to);
          break;
        }
        case "paint":
          box(d, turn, to);
          break;
        case "transition":
          transition(d, turn, to, depth);
          break;
        case "group": {
          // Lo que se suma con `plus-lighter` en varias capas seguidas se acumula en coma flotante: sumar muchas muy tenues (un
          // desenfoque de movimiento) en 8 bits arrastra el redondeo de cada una.
          let end = i;
          while (list[end]?.kind === "group" && list[end].blend === "plus-lighter") end++;
          if (end - i > 1) {
            sum(list.slice(i, end), turn, to, depth);
            i = end - 1;
          } else group(d, turn, to, depth);
        }
      }
    }
  }

  const pushImage = (texture, quad, radius, opacity, turn, to) => push("fs_image", { quad, rect: quad, params: [radius, 1, opacity, 0] }, turn, to, { 2: texture });

  /** Un dibujo "paint": ver paint.wgsl. */
  function box(d, turn, to) {
    const scale = d.text?.scale ?? 1;
    const text = d.text && textures.text(d.text.id, scale);
    if (d.text && !text) return;
    // Sin caja propia, el fondo ocupa la del texto.
    const around = text && textQuads(d.text, text)[0];
    const [bx, by] = text ? text.bleed.map((v) => v * scale) : [0, 0];
    const rect = d.rect ?? (around && [around[0] + bx, around[1] + by, around[2] - 2 * bx, around[3] - 2 * by]);
    if (!rect) return;
    const tile = d.tile ?? rect;
    const picture = d.image != null ? textures.image(d.image) : d.svg ? textures.svg(d.svg.id, d.svg.scale ?? 1) : null;
    const art = !picture ? undefined : d.image != null ? [0, 0, tile[2], tile[3]] : picture.rect.map((v) => v * (d.svg.scale ?? 1));
    if (!picture && (d.image ?? d.svg) != null) return;
    const u = { quad: text ? rastered(around, text, scale) : paintQuad(d), rect, color: d.color ?? [0, 0, 0, 0], params: [0, 1, d.opacity ?? 1, 0] };
    push(`fs_paint${picture ? "_image" : ""}${text ? "_text" : ""}`, u, turn, to, { ...(picture && { 2: picture }), ...(text && { 7: text }) }, { paint: paintFields(d, rect, tile, art) });
  }

  /** Un grupo; `alone`: sin mezclarlo, que ya lo hará quien pinta la capa en que va. */
  function group(d, turn, to, depth, alone = false) {
    const { blur = 0, opacity = 1, mask, matte, filters = [], backdrop, isolate } = d;
    const blend = alone ? "normal" : (d.blend ?? "normal");
    const inner = place(turn, d);
    let clip = to.clip;
    if (d.clip) {
      const own = clipOf(d.clip, inner);
      clip = to.clip ? joinClips(to.clip, own) : own;
      // Sin un solo recorte que valga por los dos, el de fuera se aplica a una capa con este grupo.
      if (!clip) return layer({ alone: d }, turn, { blend }, to, depth);
    }
    const target = { ...to, clip };
    if (blur > MIN_SIGMA || opacity < 1 || mask || matte || filters.length || blend !== "normal" || isolate) {
      return layer({ draws: d.draws }, inner, { sigma: blur, opacity, mask, matte, filters, backdrop, blend }, target, depth);
    }
    if (backdrop) behind(backdrop, inner, target, target, depth);
    paint(d.draws, inner, target, depth);
  }

  /** Grupos que se suman: en una textura en coma flotante, y de ahí a `to`. */
  function sum(groups, turn, to, depth) {
    const b = bounds(groups, turn);
    if (!b) return;
    const area = outward(overlap(b, seenOf(to)));
    if (isEmpty(area)) return;
    const dims = [area[2] - area[0], area[3] - area[1]];
    const total = layerTexture(depth, 0, SUM, dims);
    start(total);
    const all = onLayer(total, area, { clip: to.clip, sums: true, behind: stackOf(to) });
    for (const d of groups) if (understood(d, warn)) group(d, turn, all, depth);
    const quad = [area[0], area[1], ...dims];
    mix(total, dims, { quad, rect: quad, params: [0, 1, 1, 0] }, NO_TURN, "plus-lighter", { ...to, clip: null }, depth);
  }

  /** Pinta en `onto` lo que hay detrás en `from`, filtrado y dentro de su rectángulo. */
  function behind(b, turn, from, onto, depth) {
    const whole = turnedBox(turn, b.rect);
    const seen = overlap(whole, seenOf(onto));
    if (isEmpty(seen)) return;
    const steps = known(b.filters);
    const f = 2 ** mostHalvings(steps);
    const span = (k) => {
      const m = Math.max(0, Math.min(reachOf(steps), (maxSide - (seen[k + 2] - seen[k])) / 2 - f));
      return [Math.floor((seen[k] - m) / f) * f, Math.ceil((seen[k + 2] + m) / f) * f];
    };
    const [[x0, x1], [y0, y1]] = [span(0), span(1)];
    const dims = [x1 - x0, y1 - y0];
    const copy = grab(from, [x0, y0, x1, y1], outward(overlap(whole, from.area)), layerTexture(depth, 0, BACKDROP, dims));
    const { tex, dims: used, gain } = filtered(steps, copy, dims, depth, BACKDROP);
    const [x, y, w, h] = b.rect;
    const u = {
      quad: [x - 1, y - 1, w + 2, h + 2], rect: b.rect, color: [x0, y0, x1 - x0, y1 - y0],
      color2: partOf(tex, used),
      params: [Math.max(0, Math.min(b.radius ?? 0, w / 2, h / 2)), 1, gain, 0],
      ...(b.radii && { extra: [1, 0, 0, 0], points: b.radii.flat() }),
    };
    push("fs_backdrop", u, turn, onto, { 2: tex });
  }

  /** Copia en `copy` la parte `area` del lienzo (en px enteros) de lo pintado en `from`. Fuera de `edges` sale reflejado lo de dentro. */
  function grab(from, area, edges, copy) {
    const quad = [0, 0, area[2] - area[0], area[3] - area[1]];
    start(copy);
    for (const { target, canvas } of stackOf(from)) {
      push("fs_grab", { quad, rect: edges, color: [area[0], area[1], canvas[2], canvas[3]] }, NO_TURN, onLayer(copy, quad), { 2: target });
    }
    return copy;
  }

  /** Mezcla sobre `to` la parte `dims` de una capa, que cubre el quad de `u`. */
  function mix(src, dims, u, turn, blend, to, depth) {
    u.color2 = partOf(src, dims);
    // Con algo más debajo que `to`, la GPU no puede mezclar con ello al escribir.
    const direct = to.sums || !to.behind.length;
    const how = blend === "normal" ? "over" : direct ? { screen: "screen", "plus-lighter": "add" }[blend] : null;
    if (how) return push(turn.m ? "fs_warped" : "fs_layer", u, turn, to, { 2: src }, { mix: how });
    // Una copia de lo que hay detrás, para leerla mientras se pinta encima.
    const [x, y, w, h] = u.quad;
    const at = outward(overlap(turnedBox(turn, [x - 1, y - 1, w + 2, h + 2]), seenOf(to)));
    if (isEmpty(at)) return;
    const copy = grab(to, at, at, layerTexture(depth, 0, COPY, [at[2] - at[0], at[3] - at[1]]));
    u.params = [at[0] - to.canvas[2], at[1] - to.canvas[3], u.params[2], Math.max(0, BLENDS.indexOf(blend))];
    push("fs_blend", u, turn, to, { 2: src, 3: copy });
  }

  /** Los filtros que se saben hacer; de los demás se avisa. */
  function known(filters = []) {
    const name = ({ kind, effect }) => (kind === "grade" ? `grade ${effect}` : kind);
    for (const f of filters) if (!FILTERS.has(name(f))) warn(`the player does not know the filter "${name(f)}" yet: it is ignored`);
    return filters.filter((f) => FILTERS.has(name(f)) && (f.effect !== "lut" || textures.lut(f.image))); // de un LUT que no se ha cargado ya se ha avisado
  }

  /**
   * Aplica unos filtros a la parte `full` de una textura. Devuelve la que queda, cuánto se usa de ella (puede haberse reducido) y una
   * opacidad por aplicar. `base`: el primero de los papeles que usa.
   */
  function filtered(steps, tex, full, depth, base) {
    let [dims, gain, spare] = [full, 1, 0];
    const next = (size) => layerTexture(depth, 0, base + 3 + (spare = 1 - spare), size);
    for (let i = 0; i < steps.length; i++) {
      const f = steps[i];
      // Tras reducirla, un filtro de color vale igual; los demás la quieren a su tamaño.
      if (dims !== full && (f.kind === "blur" || f.kind === "shadow")) {
        const dst = next(full);
        filter("fs_layer", tex, dims, dst, full, { params: [0, 0, 1, 0] });
        [tex, dims] = [dst, full];
      }
      if (f.kind === "blur") ({ tex, dims } = blurred(tex, dims, f.sigma, depth, base));
      else if (f.kind === "opacity") gain *= Math.max(0, Math.min(1, f.amount));
      else if (f.kind === "color") {
        const same = [];
        while (same.length < MAX_COLORS && steps[i + same.length]?.kind === "color") same.push(steps[i + same.length].matrix);
        const dst = next(dims);
        filter("fs_color", tex, dims, dst, dims, { params: [same.length, 0, 0, 0], points: same.flat(2) });
        [tex, i] = [dst, i + same.length - 1];
      } else if (f.kind === "grade") {
        const dst = next(dims);
        // Hasta la última, lo que se pasa de 1 se guarda para la siguiente.
        const last = steps[i + 1]?.kind === "grade" ? 0 : 1;
        filter(`gr_${f.effect}`, tex, dims, dst, dims, { params: [last, 0, 0, 0], points: f.values.flat() }, f.effect === "lut" ? { 3: textures.lut(f.image) } : {});
        tex = dst;
      } else {
        const shadow = blurred(tex, dims, f.sigma, depth, base + 5);
        const dst = next(dims);
        const rect = [f.offset[0] / dims[0], f.offset[1] / dims[1], shadow.dims[0] / shadow.tex.w, shadow.dims[1] / shadow.tex.h];
        filter("fs_shadow", tex, dims, dst, dims, { rect, color: f.color, params: [0, 0, gain, 0] }, { 3: shadow.tex });
        [tex, gain] = [dst, 1];
      }
    }
    return { tex, dims, gain };
  }

  /** Difumina la parte `dims` de una textura con una gaussiana, reduciéndola antes si es muy ancha. */
  function blurred(tex, dims, sigma, depth, base) {
    const levels = halvings(sigma);
    for (let level = 1; level <= levels; level++) {
      const half = dims.map((v) => Math.floor(v / 2));
      const dst = layerTexture(depth, level, base, half);
      filter("fs_layer", tex, dims, dst, half, { params: [0, 0, 1, 0] });
      [tex, dims] = [dst, half];
    }
    if (sigma > MIN_SIGMA) {
      // Reducir y volver a ampliar ya difumina un poco: una varianza de f² / 4.
      const s = Math.sqrt((sigma / 2 ** levels) ** 2 - (levels > 0 ? 0.25 : 0));
      for (const [role, dx, dy] of [[1, 1, 0], [2, 0, 1]]) {
        const dst = layerTexture(depth, levels, base + role, dims);
        filter("fs_blur", tex, dims, dst, dims, { params: [dx / tex.w, dy / tex.h, 0, s] });
        tex = dst;
      }
    }
    return { tex, dims };
  }

  /** Una pasada que llena la parte `dstDims` de una textura leyendo la parte `srcDims` de otra. */
  function filter(fs, src, srcDims, dst, dstDims, u, more = {}) {
    const quad = [0, 0, ...dstDims];
    start(dst);
    push(fs, { quad, rect: quad, color2: partOf(src, srcDims), ...u }, NO_TURN, onLayer(dst, quad), { 2: src, ...more }, { mix: "replace" });
  }

  /**
   * Pinta unos dibujos (o un grupo `alone`, tal cual) en su propia textura, la filtra y la mezcla sobre `to` con su máscara y su recorte.
   * Todo en px del lienzo, con el giro ya aplicado (una gaussiana es igual en todas las direcciones), salvo que haya que difuminar
   * algo deformado: entonces la capa se pinta sin deformar y se deforma al mezclarla.
   */
  function layer({ draws: list, alone }, turn, { sigma = 0, opacity = 1, mask, matte, filters = [], backdrop, blend = "normal" }, to, depth) {
    list ??= [alone];
    let steps = [...(sigma > 0 ? [{ kind: "blur", sigma }] : []), ...known(filters)];
    const reach = reachOf(steps);
    const flat = reach > 0 ? turn.m : null;
    const see = flat ? turn : NO_TURN;
    if (flat) turn = NO_TURN;
    // La sombra cae hacia donde diga el grupo ya girado.
    steps = steps.map((s) => (s.kind === "shadow" ? { ...s, offset: [turn.cos * s.offset[0] - turn.sin * s.offset[1], turn.sin * s.offset[0] + turn.cos * s.offset[1]] } : s));
    let b = bounds(list, turn);
    if (backdrop) {
      const own = spread(turnedBox(turn, backdrop.rect), 1);
      b = b ? union(b, own) : own;
    }
    if (!b) return;
    // Hace falta lo que se ve más 3 sigmas alrededor: lo que queda fuera del lienzo también tiñe el borde. La esquina va a múltiplos
    // de `f` para que la reducción no tiemble cuando el contenido se mueve.
    const f = 2 ** mostHalvings(steps);
    const seen = seenOf(to);
    let a = seen;
    if (flat) {
      // Con perspectiva, lo visible puede llegar hasta el horizonte: se pinta entera, o lo que quepa en una textura.
      const back = inverse(flat);
      if (back && isAffine(back)) a = projected(back, [seen[0], seen[1], seen[2] - seen[0], seen[3] - seen[1]]) ?? b;
      else a = overlap(b, [b[0], b[1], b[0] + maxSide - 2 * f, b[1] + maxSide - 2 * f]);
    }
    if (matte && !matte.invert) {
      // De lo que tapa un matte no hace falta nada.
      const open = bounds(matte.draws, turn);
      a = open && overlap(a, open);
      if (!a || isEmpty(a)) return;
    }
    const span = (k) => {
      const m = Math.max(0, Math.min(reach, (maxSide - (a[k + 2] - a[k])) / 2 - f));
      const lo = Math.max(b[k] - reach, a[k] - m);
      const hi = Math.min(b[k + 2] + reach, a[k + 2] + m);
      return [Math.floor(lo / f) * f, Math.ceil(hi / f) * f];
    };
    const [[x0, x1], [y0, y1]] = [span(0), span(1)];
    if (!(x1 > x0 && y1 > y0)) return;
    const full = [x1 - x0, y1 - y0];
    const src = layerTexture(depth, 0, 0, full);
    const inner = onLayer(src, [x0, y0, x1, y1], { behind: alone ? stackOf(to) : [] });
    start(src);
    if (backdrop) behind(backdrop, turn, to, inner, depth);
    if (alone) group(alone, turn, inner, depth + 1, true);
    else paint(list, turn, inner, depth + 1);

    let { tex, dims, gain } = filtered(steps, src, full, depth, 0);
    if (matte) [tex, dims] = [matted(matte, turn, tex, dims, inner.area, full, depth), full];
    const quad = [x0, y0, ...full];
    mix(tex, dims, { quad, rect: quad, params: [0, 1, opacity * gain, 0], ...maskFields(mask, turn) }, see, blend, to, depth);
  }

  /** Una capa, que cubre `area` del lienzo, por lo que deja ver un matte; sale a su tamaño (`full`). */
  function matted({ draws: list, luma, invert }, turn, tex, dims, area, full, depth) {
    const by = layerTexture(depth, 0, MATTE, full);
    start(by);
    paint(list, turn, onLayer(by, area), depth + 1);
    const dst = layerTexture(depth, 0, MATTED, full);
    filter("fs_matte", tex, dims, dst, full, { rect: partOf(by, full), params: [luma ? 1 : 0, invert ? 1 : 0, 0, 0] }, { 3: by });
    return dst;
  }

  /** Las dos escenas, cada una en su textura, y de ahí a `to` con el shader del efecto (ver transitions.wgsl). */
  function transition({ effect, rect, progress, params = [], colors = [], opacity = 1, before = [], after = [] }, turn, to, depth) {
    if (isEmpty(overlap(turnedBox(turn, rect), seenOf(to)))) return;
    const fs = `tr_${effect.replace(/[A-Z]/g, (c) => `_${c.toLowerCase()}`)}`;
    const u = { quad: rect, rect, params: [0, 1, opacity, progress], color2: colors[0] ?? [], extra: colors[1] ?? [], points: params };
    if (effect === "lightLeak") return push(fs, u, turn, to);
    const [x0, y0, x1, y1] = outward([rect[0], rect[1], rect[0] + rect[2], rect[1] + rect[3]]);
    const area = [x0, y0, Math.min(x1, x0 + maxSide), Math.min(y1, y0 + maxSide)];
    const dims = [area[2] - x0, area[3] - y0];
    const [first, last] = [[BEFORE, before], [AFTER, after]].map(([role, list]) => {
      const tex = layerTexture(depth, 0, role, dims);
      start(tex);
      paint(list, NO_TURN, onLayer(tex, area), depth + 1);
      return tex;
    });
    push(fs, { ...u, color: [rect[0] - x0, rect[1] - y0, ...dims] }, turn, to, { 2: first, 3: last });
  }

  /** Textura de una capa con sitio para [w, h]: solo crecen. El contenido va en 8 bits por canal y lo filtrado, en 16. */
  function layerTexture(depth, level, role, [w, h]) {
    const key = `${depth}/${level}/${role}`;
    const old = layers.get(key);
    if (old && old.w >= w && old.h >= h) {
      old.used = true;
      return old;
    }
    const size = (v, was = 0) => Math.max(was, Math.min(maxSide, Math.ceil(v / 256) * 256));
    const next = { layer: key, w: size(w, old?.w), h: size(h, old?.h), wide: !(level === 0 && [0, BEFORE, AFTER, MATTE].includes(role)), used: true, was: old };
    layers.set(key, next);
    return next;
  }

  paint(draws, NO_TURN, { target: "canvas", canvas: [width, height, 0, 0], area: [0, 0, width, height], clip: null, wide: false, sums: false, behind: [] }, 0);
  return { passes: passes.filter((p) => p.clear || p.draws.length), uniforms: packAll(struct, values, slot), count: values.length, paints: paints.length ? packAll(paintStruct, paints, paintSlot) : null, paintCount: paints.length };
}

const outward = ([x0, y0, x1, y1]) => [Math.floor(x0), Math.floor(y0), Math.ceil(x1), Math.ceil(y1)];
/** La parte `dims` de una textura, en coordenadas de 0 a 1. */
const partOf = (tex, dims) => [0, 0, dims[0] / tex.w, dims[1] / tex.h];

/** Máscara de una capa, en las coordenadas del grupo girado `turn` (ver mask_opacity en compose.wgsl). */
function maskFields(mask, turn) {
  if (!mask) return null;
  const { kind } = mask;
  const points = (mask.stops ?? mask.points ?? mask.radii ?? []).slice(0, MAX_POINTS);
  const rect = { linear: () => [...mask.from, ...mask.to], polygon: () => [0, 0, 0, 0], box: () => mask.rect }[kind]?.() ?? [...mask.center, ...mask.radius];
  const back = turn.m && inverse(turn.m);
  return { rect, color: turnRow(turn), extra: [MASKS[kind], points.length, 0, 0], points: points.flat(), ...(back && { mat: rows(back, [2, 0, 0]) }) };
}
