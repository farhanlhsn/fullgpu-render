// Textos en el navegador: medirlos y pintarlos en un canvas 2D con las reglas de native/src/text.rs. El motor imita a Chrome, así
// que aquí se le pregunta directamente: quien parte las líneas y alinea es el DOM (un bloque oculto), y el canvas pinta cada
// trozo donde el DOM lo dejó. Un texto de una línea y un solo estilo no pasa por el DOM.
//
// measure(specs) contesta lo mismo que `fullgpu-render --measure`: { width, lines, normalLineHeight, height, baseline, boxes, parts }.

/** Margen horizontal del raster (los glifos pueden salirse un poco de su avance). */
export const PAD = 8;
const vpad = (size) => Math.ceil(size / 2);
/** Tamaño al que se miran las proporciones de una fuente, para que el redondeo del navegador no cuente. Firefox no pasa de MOST. */
const PROBE = 2048;
const MOST = 2000;

const GENERIC = /(^|,)\s*(serif|sans-serif|monospace|cursive|fantasy|system-ui|ui-[\w-]+|math|emoji)\s*(,|$)/i;
const RTL = /[\u0590-\u08FF\uFB1D-\uFDFF\uFE70-\uFEFF]|[\u{10800}-\u{10FFF}]|[\u{1E800}-\u{1EFFF}]/u;
/** Lo que casi cualquier fuente tiene; lo demás puede salir de otra, que con `line-height: normal` cambia el alto de la línea. */
const PLAIN = /^[\s\u0020-\u052F\u1E00-\u1FFF\u2000-\u206F\u20A0-\u20BF\u2100-\u215F]*$/;
/** A estas letras no les deja sitio el subrayado (text-decoration-skip-ink: auto). */
const CJK = /[\u1100-\u11FF\u2E80-\u9FFF\uAC00-\uD7FF\uF900-\uFAFF\uFF00-\uFFEF]|[\u{20000}-\u{3FFFF}]/u;

/** Lista de familias de CSS para un texto: sin genérica al final, lo que falte sale de la sans-serif, como en el motor. */
export const familyOf = (font) => (font ? (GENERIC.test(font) ? font : `${font}, sans-serif`) : '"Segoe UI", sans-serif');

/** Color del motor ("#rrggbb" o "#rrggbbaa") como [r, g, b, a], con a en 0..1. */
const rgba = (hex) => [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16)).concat(hex.length >= 9 ? parseInt(hex.slice(7, 9), 16) / 255 : 1);
const cssColor = ([r, g, b, a]) => `rgba(${r}, ${g}, ${b}, ${a})`;

const featuresOf = (features) => Object.entries(features ?? {}).map(([tag, value]) => `"${tag}" ${value}`).join(", ");

const lineHeightOf = (spec, size = spec.fontSize) => spec.lineHeight ?? Math.ceil(size * (spec.maxWidth != null ? 1.3 : 1.6));

/** Textos que no van por el camino sencillo del motor (TextRasterizer::is_styled): sus líneas miden lo que manda CSS. */
export const isStyled = (s) =>
  !!(s.italic || s.letterSpacing || s.normalLineHeight || s.spans?.length || s.decorations?.length || s.stroke || (s.features && Object.keys(s.features).length)
    || s.wordSpacing || s.indent || s.maxLines != null || s.ellipsis || s.balance || s.textAlign === "justify");

/** Dónde se puede partir una línea que no cabe (`wrap` de un texto), en CSS. */
const BREAKS = { wordOrGlyph: { "overflow-wrap": "break-word" }, word: { "overflow-wrap": "normal" }, glyph: { "word-break": "break-all" } };
/** Chrome cuenta el alto de las líneas en 1/64 de px. */
const sixtyFourth = (y) => Math.floor(y * 64 + 0.01) / 64;

/** Parte de una línea por encima y por debajo de la línea base, con el redondeo de Chrome. */
export function lineBox([ascent, descent, gap], lineHeight) {
  const l = lineHeight ?? ascent + descent + gap;
  const above = ascent + Math.floor((l - ascent - descent) / 2);
  return [above, l - above];
}

/** Medidas de una línea de `text-decoration`, desde la línea base hacia abajo (TextRasterizer::rule). */
export function ruleOf(d, ascent, size, color) {
  const wide = d.thickness ?? size / 10;
  const height = Math.max(1, d.thickness != null ? Math.round(wide) : Math.floor(wide));
  const line = d.line ?? "underline";
  const top = line === "overline" ? -ascent - height : line === "line-through" ? Math.floor(-ascent / 3 - wide / 2 + 0.5) : d.offset != null ? Math.round(d.offset) : Math.max(1, Math.ceil(wide / 2));
  return { line, color: d.color ? rgba(d.color) : color, top, height, gap: Math.min(wide, 13) };
}

/**
 * Estilos resueltos de un texto: el del texto y uno por tramo. `metrics(font)` da [ascendente, descendente, interlineado] de una
 * fuente en proporción a su tamaño.
 */
export function runsOf(spec, metrics) {
  const base = rgba(spec.color ?? "#FFFFFF");
  return [null, ...(spec.spans ?? [])].map((s) => {
    const size = s?.fontSize ?? spec.fontSize;
    const italic = s?.italic ?? spec.italic ?? false;
    const face = { style: italic ? "italic" : "normal", weight: s?.weight ?? spec.weight ?? 600, family: familyOf(s?.font ?? spec.font) };
    const ratios = metrics(face);
    const px = (of) => ratios.map((v) => Math.round(v * of));
    const color = s?.color ? rgba(s.color) : [...base];
    color[3] *= s?.opacity ?? 1;
    const own = s ? s.lineHeight : spec.lineHeight;
    const stroke = s?.stroke ?? spec.stroke;
    const rules = [
      ...(spec.decorations ?? []).map((d) => ruleOf(d, px(d.fontSize ?? spec.fontSize)[0], d.fontSize ?? spec.fontSize, base)),
      ...(s?.decorations ?? []).map((d) => ruleOf(d, px(d.fontSize ?? size)[0], d.fontSize ?? size, color)),
    ];
    return {
      ...face, size, italic, color, rules, ratios,
      metrics: px(size),
      font: `${face.style} ${face.weight} ${size}px ${face.family}`,
      letterSpacing: s?.letterSpacing ?? spec.letterSpacing ?? 0,
      wordSpacing: s?.wordSpacing ?? spec.wordSpacing ?? 0,
      features: featuresOf(s?.features ?? spec.features),
      stroke: stroke?.width > 0 ? { width: stroke.width, color: rgba(stroke.color), under: !!stroke.under } : null,
      rise: s?.rise ?? 0,
      lang: s?.lang ?? spec.lang ?? "en", // y no el de la página
      // null: la de la fuente (`line-height: normal`). Lo que no trae la suya hereda la del texto; la de por defecto es un factor.
      lineHeight: own ?? (spec.normalLineHeight ? null : (spec.lineHeight ?? lineHeightOf(spec, size))),
      hole: s?.box ?? null,
      pad: s?.pad ?? null,
    };
  });
}

/** Las líneas de decoración de una línea de texto, seguidas de un trozo a otro: [regla, x inicial, x final]. */
export function strokesOf(line, runs) {
  const out = [];
  const same = (a, b) => a === b || (a.line === b.line && a.top === b.top && a.height === b.height && a.color.join() === b.color.join());
  for (const f of line.frags) {
    if (runs[f.run].hole) continue;
    for (const rule of runs[f.run].rules) {
      const last = out.find((s) => same(s[0], rule) && Math.abs(s[2] - f.cell[0]) < 0.05);
      if (last) last[2] = f.cell[1];
      else out.push([rule, ...f.cell]);
    }
  }
  return out;
}

/** Trozos de [from, to] que quedan al quitar los `cuts` ([lo, hi], en cualquier orden), cada uno con `gap` de más por lado. */
export function skipInk([from, to], cuts, gap) {
  const out = [];
  for (const [lo, hi] of cuts.map(([lo, hi]) => [lo - gap, hi + gap]).sort((a, b) => a[0] - b[0])) {
    if (lo > from) out.push([from, Math.min(lo, to)]);
    from = Math.max(from, hi);
  }
  if (to > from) out.push([from, to]);
  return out;
}

export class TextEngine {
  constructor(document) {
    this.document = document;
    this.ctx = document.createElement("canvas").getContext("2d");
    this.scratch = document.createElement("canvas");
    this.rendering = this.precision();
    const wide = (size) => ((this.ctx.font = `${size}px sans-serif`), this.ctx.measureText("m").width / size);
    this.rounds = Math.abs(wide(620) / wide(640) - 1) > 0.003;
    this.probe = wide(PROBE) / wide(PROBE / 2) < 0.99 ? MOST : PROBE;
    /** Ver PageFonts.variant: las familias de un texto con unas funciones de la fuente puestas, y las que se están cargando. */
    Object.assign(this, { variant: null, arriving: new Set() });
    this.clear();
  }

  /**
   * Valor de `text-rendering`. El motor imita el normal, que da forma a cada palabra por separado. Pero en una pantalla de baja
   * densidad algunos navegadores (Chrome en Linux) redondean entonces cada letra a píxeles enteros, y ahí hace falta el preciso.
   */
  precision() {
    this.ctx.font = "100 17.3px sans-serif";
    this.ctx.textRendering = "auto";
    return ["i", "n", "w"].every((c) => Number.isInteger(this.ctx.measureText(c).width)) ? "geometricPrecision" : "auto";
  }

  /**
   * Cuánto hay que ampliar un texto de `size` px para pintarlo con un tamaño que el canvas no cambie. El de Firefox se queda con siete
   * bits de él: pide 620 px y pinta 624, o 17,25 en vez de 17,3.
   */
  zoom(size) {
    if (!this.rounds || !(size > 0)) return 1;
    const step = 2 ** (Math.floor(Math.log2(size)) - 6);
    return size / Math.min(Math.round(size / step) * step, MOST);
  }

  /** Si el canvas coge las funciones de la fuente de su elemento; el de Firefox, no. Si con la letra de aquí no se nota, se supone que sí. */
  takesFeatures() {
    if (this.takes == null) {
      const { canvas } = this.ctx;
      if (!canvas.isConnected) this.root().append(canvas);
      const [drawn, laid] = [[], []];
      for (const features of ["normal", '"kern" 0']) {
        const el = this.element("div", { font: "100px sans-serif", position: "absolute", "white-space": "pre", "font-feature-settings": features });
        el.textContent = "AVATAVo";
        this.root().append(el);
        laid.push(el.getBoundingClientRect().width);
        el.remove();
        canvas.style.fontFeatureSettings = features;
        this.ctx.font = "100px sans-serif";
        drawn.push(this.ctx.measureText("AVATAVo").width);
      }
      canvas.style.fontFeatureSettings = "";
      this.takes = laid[0] === laid[1] || drawn[0] !== drawn[1];
    }
    return this.takes;
  }

  /** Las familias con las que se pinta un tramo. */
  family({ family, features }) {
    return (features && !this.takesFeatures() && this.variant?.(family, features)) || family;
  }

  /** Olvida lo medido: han llegado fuentes nuevas. */
  clear() {
    this.known = new Map();
    this.placed = new Map();
    this.waited = new Set();
  }

  destroy() {
    this.host?.remove();
    this.host = null;
  }

  /** Las fuentes web que usan unos textos y la página aún no ha descargado: las pide y da una promesa por cada una. */
  loads(specs) {
    const { fonts } = this.document;
    const loads = [];
    if (!fonts?.size) return loads;
    for (const spec of specs) {
      for (const s of [spec, ...(spec.spans ?? [])]) {
        const font = `${(s.italic ?? spec.italic) ? "italic " : ""}${s.weight ?? spec.weight ?? 600} 16px ${this.family({ family: familyOf(s.font ?? spec.font), features: featuresOf(s.features ?? spec.features) })}`;
        try {
          if (!fonts.check(font, s.text)) loads.push(fonts.load(font, s.text));
        } catch {
          // una lista de familias que CSS no entiende: se pinta con lo que salga
        }
      }
    }
    return [...loads, ...this.arriving];
  }

  /** Espera a las fuentes de unos textos. Una que no llega no para el vídeo: se usa la siguiente de la lista. */
  async ready(specs) {
    const loads = this.loads(specs);
    if (loads.length) await Promise.allSettled(loads);
  }

  async measure(specs) {
    await this.ready(specs);
    return specs.map((spec) => this.measureOne(spec));
  }

  /**
   * Lo mismo sin promesas, para measureText() y compañía. Con `wait`, si falta una fuente lanza la espera (como Suspense) la primera vez que
   * se mide con ella.
   */
  measureNow(specs, { wait = false } = {}) {
    const key = JSON.stringify(specs);
    if (wait && !this.waited.has(key)) {
      if (this.waited.size > 2000) this.waited.clear();
      this.waited.add(key);
      const loads = this.loads(specs);
      if (loads.length) throw Promise.allSettled(loads);
    }
    return specs.map((spec) => this.measureOne(spec));
  }

  measureOne(spec) {
    const p = this.place(spec);
    const common = { width: p.width, lines: p.lines.length };
    if (!p.styled) return { ...common, normalLineHeight: this.normalHeight(spec, p.runs[0]), height: p.height, baseline: null, boxes: [], parts: [] };
    const parts = [];
    for (const line of p.lines) {
      p.runs.forEach((r, i) => {
        const own = r.pad ? line.frags.filter((f) => f.run === i) : [];
        if (own.length) parts.push([i - 1, Math.min(...own.map((f) => f.cell[0])), Math.max(...own.map((f) => f.cell[1])), line.base - r.rise, r.metrics[0], r.metrics[1]]);
      });
    }
    return { ...common, normalLineHeight: p.runs[0].metrics.reduce((a, b) => a + b), height: p.height, baseline: p.lines.at(-1).base, boxes: p.holes, parts };
  }

  /** Proporciones de una fuente: [ascendente, descendente, interlineado]. */
  metrics({ style, weight, family }) {
    const key = `${style} ${weight} ${this.probe}px ${family}`;
    if (!this.known.has(key)) {
      this.ctx.font = key;
      const m = this.ctx.measureText("x");
      const [ascent, descent] = [m.fontBoundingBoxAscent, m.fontBoundingBoxDescent];
      const probe = this.element("div", { font: key, "line-height": "normal", position: "absolute", "white-space": "pre" });
      probe.textContent = "x";
      this.root().append(probe);
      const height = probe.getBoundingClientRect().height / this.unit();
      probe.remove();
      this.known.set(key, [ascent, descent, Math.max(0, height - ascent - descent)].map((v) => v / this.probe));
    }
    return this.known.get(key);
  }

  /** Altura de línea `normal` de un texto sin estilos. */
  normalHeight({ text }, run) {
    const [above, below, gap = 0] = this.lineMetrics(text.split(/[\n\r]/)[0], run);
    return above + below + gap;
  }

  /** Cuánto sube y baja una línea sin estilos (y su interlineado, si va aparte): lo que mande la fuente más alta de las que usa, que puede no ser la pedida. */
  lineMetrics(text, run) {
    const own = run.ratios.map((v) => v * run.size);
    if (PLAIN.test(text)) return own;
    const runs = [{ ...run, lineHeight: null }];
    const { height, lines } = settle(this.flow([[{ run: 0, text }]], runs, { width: null, align: "left" }), runs);
    const [above, below] = [lines[0].base, height - lines[0].base];
    return above + below > run.metrics[0] + run.metrics[1] + 1 ? [above, below] : own;
  }

  width(text, run) {
    const zoom = this.style(this.ctx, run);
    return this.ctx.measureText(text).width * zoom;
  }

  /** Prepara un canvas para un tramo. Lo que se pinte hay que ampliarlo lo que devuelve. */
  style(ctx, run) {
    const { canvas } = ctx;
    const zoom = this.zoom(run.size);
    if ((run.features || canvas.style.fontFeatureSettings) && this.takesFeatures()) {
      // Un canvas no tiene dónde pedir funciones de la fuente: coge las de su elemento, si está en la página.
      if (!canvas.isConnected) this.root().append(canvas);
      canvas.style.fontFeatureSettings = run.features;
    }
    if (ctx.lang !== run.lang) ctx.lang = run.lang;
    ctx.font = `${run.style} ${run.weight} ${run.size / zoom}px ${this.family(run)}`;
    ctx.letterSpacing = `${run.letterSpacing / zoom}px`;
    ctx.wordSpacing = `${run.wordSpacing / zoom}px`;
    ctx.textRendering = this.rendering;
    return zoom;
  }

  /**
   * Coloca un texto: { styled, runs, lines: [{ base, frags: [{ run, text, x, cell }] }], holes, width, boxW, height }. `cell` va
   * de borde a borde del trozo con sus huecos (`pad`); `boxW` es el ancho de la caja en la que se alinean las líneas.
   */
  place(spec) {
    const { color, ...shape } = spec;
    const key = JSON.stringify(shape);
    let p = this.placed.get(key);
    if (!p) {
      p = this.layout(spec);
      if (this.placed.size > 2000) this.placed.clear();
      this.placed.set(key, p);
    }
    return color == null ? p : { ...p, runs: runsOf(spec, (f) => this.metrics(f)) };
  }

  layout(spec) {
    const styled = isStyled(spec);
    const runs = runsOf(spec, (f) => this.metrics(f));
    const align = { left: "left", start: "left", right: "right", end: "right", justify: "justify" }[spec.textAlign] ?? "center";
    const pieces = spec.spans?.length ? spec.spans.map((s, i) => ({ run: i + 1, text: s.text })) : [{ run: 0, text: spec.text }];
    const paragraphs = split(pieces);
    const last = runs.at(-1);
    const simple = paragraphs.length === 1 && pieces.length === 1 && !last.hole && !last.pad && !spec.indent && (!last.features || this.takesFeatures()) && (last.lineHeight != null || PLAIN.test(pieces[0].text));
    const { maxWidth, indent = 0, snap } = spec;

    if (simple) {
      const { run, text } = pieces[0];
      const width = this.width(text, runs[run]);
      if (maxWidth == null || width <= maxWidth) {
        const lines = [{ base: 0, frags: text ? [{ run, text, x: 0, cell: [0, width] }] : [], rtl: RTL.test(text) }];
        return this.finish({ styled, runs, lines, width, boxW: width }, spec);
      }
    }
    // Sin alineación pedida, las líneas de los saltos explícitos quedan a la izquierda y las partidas, centradas.
    let p = this.flow(paragraphs, runs, { width: null, align: spec.textAlign ? align : "left", indent });
    const { maxLines, ellipsis } = spec;
    if (maxWidth != null && p.width > maxWidth) p = this.flow(paragraphs, runs, { width: maxWidth, align, indent, wrap: ellipsis && maxLines == null ? null : (spec.wrap ?? "wordOrGlyph"), balance: spec.balance });
    const limit = maxLines == null ? p.lines.length : Math.max(1, maxLines);
    const more = p.lines.length > limit;
    const usual = Math.abs(stack(p.lines.map((l) => ({ ...l })), runs) - p.height) < 0.51; // ver settle()
    if (more) Object.assign(p, { lines: p.lines.slice(0, limit), next: p.lines[limit] });
    const whole = p.lines;
    p.lines = p.lines.map((line, i) => {
      const goesOn = more && i === limit - 1;
      if (!goesOn && !(ellipsis && maxWidth != null && line.width > maxWidth + 0.01)) return line;
      return { ...this.ellipsis(line, runs, { width: p.boxW, align: goesOn ? align : "left", more: goesOn }), base: line.base };
    });
    if (p.lines.some((l, i) => l !== whole[i])) {
      p.width = Math.max(0, ...p.lines.map((l) => l.width));
      if (usual) Object.assign(p, { height: null, next: null });
    }
    return this.finish({ styled, runs, ...settle(p, runs, snap) }, spec);
  }

  /** Una línea que no cabe en `width`, o tras la que hay más texto (`more`), recortada para que quepan unos puntos suspensivos con la letra del texto. */
  ellipsis(line, runs, { width, align, more }) {
    const frags = line.frags.map((f) => ({ ...f }));
    if (more && frags.length) frags.at(-1).text = frags.at(-1).text.trimEnd();
    // Se corta entre letras enteras, y un hueco es una.
    const ends = frags.flatMap((f, i) => (runs[f.run].hole ? [[i, 1]] : letters(f.text).map((n) => [i, n])));
    const cut = ([last, n]) => frags.slice(0, last + 1).map((f, i) => (i < last ? f : { ...f, text: runs[f.run].hole ? "\ufffc" : f.text.slice(0, n), last: f.last && n === f.text.length }));
    const wide = (all) => all.reduce((w, { run, text, first, last }) => {
      const { hole, pad } = runs[run];
      return w + (hole ? hole[0] : this.width(text, runs[run]) + (first ? (pad?.[0] ?? 0) : 0) + (last ? (pad?.[1] ?? 0) : 0));
    }, line.indent);
    const dots = { run: 0, text: "\u2026", first: true, last: true };
    let [lo, hi] = [0, ends.length];
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (wide([...cut(ends[mid - 1]), dots]) <= width + 0.01) lo = mid;
      else hi = mid - 1;
    }
    return this.flow([[...(lo ? cut(ends[lo - 1]) : []), dots]], runs, { width, align, indent: line.indent, wrap: null, rtl: line.rtl }).lines[0];
  }

  /** Sin estilos, el motor reparte las líneas a una altura fija y con las medidas de la fuente sin redondear. */
  finish(p, spec) {
    if (p.height == null) Object.assign(p, settle(p, p.runs, spec.snap));
    if (p.styled) return p;
    const lh = lineHeightOf(spec);
    p.lines.forEach((line, i) => {
      const [ascent, descent] = this.lineMetrics(line.frags.map((f) => f.text).join(""), p.runs[0]);
      line.base = i * lh + (lh - ascent - descent) / 2 + ascent;
    });
    return { ...p, height: p.lines.length * lh };
  }

  root() {
    if (!this.host?.isConnected) {
      this.host = this.element("div", { position: "fixed", left: 0, top: 0, width: 0, height: 0, overflow: "hidden", visibility: "hidden", "pointer-events": "none", contain: "layout style" });
      this.host.setAttribute("aria-hidden", "true");
      this.host.lang = "en";
      this.ruler = this.element("div", { position: "absolute", width: "1000px", height: "1px" });
      this.host.append(this.ruler);
      this.document.body.append(this.host);
    }
    return this.host;
  }

  /** Px de pantalla por px de CSS: distinto de 1 si la página está dentro de algo con zoom o con transform. */
  unit() {
    return this.ruler.getBoundingClientRect().width / 1000 || 1;
  }

  element(tag, style) {
    const el = this.document.createElement(tag);
    el.style.cssText = `all: initial; ${Object.entries(style).map(([k, v]) => `${k}: ${v}`).join("; ")}`;
    return el;
  }

  /**
   * Reparte unos párrafos en líneas con el DOM: { lines, width, boxW, height }, que coloca settle(). `width`: el de la caja, o null si
   * no la hay; `wrap`: ver BREAKS, o null si no se parten; `rtl`: el sentido, si no lo dice la primera letra.
   */
  flow(paragraphs, runs, { width, align, indent = 0, wrap: breaks = null, balance = false, rtl: given }) {
    const css = (r) => ({
      font: r.font, "line-height": r.lineHeight == null ? "normal" : `${r.lineHeight}px`, "letter-spacing": `${r.letterSpacing}px`, "word-spacing": `${r.wordSpacing}px`,
      "font-feature-settings": r.features || "normal", "text-rendering": this.rendering,
    });
    const wrap = breaks == null ? { "white-space": "pre" } : { "white-space": "pre-wrap", ...BREAKS[breaks], ...(balance && { "text-wrap": "balance" }) };
    const box = this.element("div", { ...css(runs[0]), ...wrap, display: "block", position: "absolute", left: 0, top: 0, width: width == null ? "max-content" : `${width}px`, "text-align": align });
    const pieces = [];
    for (const [line, paragraph] of paragraphs.entries()) {
      const p = this.element("div", { ...css(runs[0]), ...wrap, display: "block", "text-align": align, ...(line === 0 && indent && { "text-indent": `${indent}px` }) });
      p.lang = runs[0].lang;
      const rtl = given ?? RTL.test(/\p{L}/u.exec(paragraph.map((s) => s.text).join(""))?.[0] ?? "");
      if (rtl) p.style.direction = "rtl";
      for (const { run, text, first, last } of paragraph) {
        const r = runs[run];
        const span = this.element("span", { ...css(r), ...wrap, ...(r.rise && { "vertical-align": `${r.rise}px` }) });
        span.lang = r.lang;
        if (r.hole) {
          const [w, h, base] = r.hole;
          span.style.cssText += `; display: inline-block; width: ${w}px; height: ${h}px; vertical-align: ${base - h}px`;
        } else {
          span.textContent = text;
          if (r.pad) span.style.cssText += `; padding-left: ${first ? r.pad[0] : 0}px; padding-right: ${last ? r.pad[1] : 0}px`;
        }
        p.append(span);
        pieces.push({ run, text, span, paragraph: line, rtl, first, last });
      }
      if (!paragraph.length) p.append(this.document.createElement("br"));
      box.append(p);
    }
    this.root().append(box);
    try {
      return this.read(box, pieces, runs, { width, indent, words: align === "justify" });
    } finally {
      box.remove();
    }
  }

  /** Dónde ha dejado el DOM cada trozo; con `words`, palabra a palabra: los espacios no miden todos lo mismo. */
  read(box, pieces, runs, { width: boxWidth, indent, words }) {
    const unit = this.unit();
    const at = box.getBoundingClientRect();
    const rel = (r) => ({ x0: (r.left - at.left) / unit, x1: (r.right - at.left) / unit, y: (r.top - at.top) / unit, h: r.height / unit });
    const range = this.document.createRange();
    const rows = [...box.children].map((p) => ({ ...rel(p.getBoundingClientRect()), lines: [] }));
    for (const { run, text, span, paragraph, rtl, first, last } of pieces) {
      const r = runs[run];
      const { lines } = rows[paragraph];
      // Los trozos de una línea comparten su línea base, salvo un px: Chrome redondea la de cada fuente por su cuenta.
      const lineAt = (base) => {
        let line = lines.find((l) => Math.abs(l.base - base) < 2);
        if (!line) lines.push((line = { base, frags: [], rtl }));
        return line;
      };
      if (r.hole) {
        const b = rel(span.getBoundingClientRect());
        lineAt(b.y + r.hole[2]).frags.push({ run, text: "", x: b.x0, cell: [b.x0, b.x1] });
        continue;
      }
      const node = span.firstChild;
      if (!node) continue;
      const rect = (from, to) => {
        range.setStart(node, from);
        range.setEnd(node, to);
        const all = [...range.getClientRects()].filter((b) => b.width > 0 || b.height > 0).map(rel);
        return all.length ? { x0: Math.min(...all.map((b) => b.x0)), x1: Math.max(...all.map((b) => b.x1)), y: all[0].y } : null;
      };
      const cuts = cutLines(text, rect);
      for (const [from, to] of words ? cuts.flatMap(([from, to]) => wordsOf(text, from, to)) : cuts) {
        const b = rect(from, to);
        if (!b) continue;
        const [starts, ends] = [first && from === 0, last && to === text.length];
        const pad = [starts ? (r.pad?.[0] ?? 0) : 0, ends ? (r.pad?.[1] ?? 0) : 0];
        lineAt(b.y + r.metrics[0] + r.rise).frags.push({ run, text: text.slice(from, to), first: starts, last: ends, x: b.x0, cell: rtl ? [b.x0 - pad[1], b.x1 + pad[0]] : [b.x0 - pad[0], b.x1 + pad[1]], from, to, rect });
      }
    }
    const lines = rows.flatMap(({ lines, y, h }) => (lines.length ? lines.sort((a, b) => a.base - b.base) : [{ base: y + this.emptyBase(runs[0], h), frags: [], rtl: false }]));
    const natural = Math.max(0, ...rows.map((r) => r.x1 - r.x0));
    if (boxWidth != null) for (const line of lines) trimLine(line);
    lines.forEach((l, i) => {
      l.indent = i === 0 ? indent : 0;
      l.width = l.frags.length ? Math.max(...l.frags.map((f) => f.cell[1])) - Math.min(...l.frags.map((f) => f.cell[0])) + l.indent : 0;
      for (const f of l.frags) delete f.rect;
    });
    return { lines, width: boxWidth == null ? natural : Math.max(0, ...lines.map((l) => l.width)), boxW: boxWidth ?? natural, height: at.height / unit };
  }

  emptyBase(run, height) {
    const [above, below] = lineBox(run.metrics, run.lineHeight);
    return above + (height - above - below) / 2;
  }

  /**
   * Pinta un texto `k` veces ampliado: { canvas, w, h, size, bleed, k }. `size`: lo que mediría sin ampliar; `bleed`: columnas y
   * filas de más a cada lado de su caja, para la tinta que se sale (como TextImage::bleed). El canvas se reutiliza.
   */
  raster(spec, k = 1, maxSide = 8192) {
    const p = this.place({ color: "#FFFFFF", ...spec });
    const { runs } = p;
    const most = (f) => Math.ceil(Math.max(0, ...runs.map(f)));
    let bleed = [Math.ceil(Math.max(0, p.width - p.boxW)), 0]; // una palabra que no cabe
    let top = spec.lineHeight != null ? vpad(spec.fontSize) : 0;
    if (p.styled) {
      const below = most((r) => Math.max(0, ...r.rules.map((d) => d.top + d.height)));
      const stroke = most((r) => 2 * (r.stroke?.width ?? 0)); // las puntas llegan a cuatro medios grosores
      bleed = [bleed[0] + most((r) => (r.italic ? r.size * 0.35 : 0)) + most((r) => -r.letterSpacing) + stroke, Math.max(vpad(most((r) => r.size)), below) + stroke];
      top = bleed[1];
    }
    const size = [Math.ceil(p.boxW) + 2 * (PAD + bleed[0]), Math.ceil(p.height) + 2 * top];
    k = Math.min(k, (maxSide - 1) / size[0], (maxSide - 1) / size[1]);
    const [w, h] = size.map((v) => Math.max(1, Math.ceil(v * k)));
    const left = PAD + bleed[0];
    const { canvas, ctx } = this.surface(w, h);
    // La línea base va a una fila entera de la textura, como la pone Chrome.
    const row = (base) => Math.round((Math.trunc(p.styled ? Math.round(base) : base) + top) * k) / k;

    for (const line of p.lines) {
      const y = (rise = 0) => row(line.base - rise);
      const strokes = p.styled ? strokesOf(line, runs) : [];
      const draw = (over) => strokes.filter(([r]) => (r.line === "line-through") === over).forEach((s) => this.rule(ctx, line, runs, { k, left, y: y(), w }, s));
      draw(false);
      ctx.setTransform(k, 0, 0, k, left * k, 0);
      this.glyphs(ctx, line, runs, y);
      draw(true);
    }
    if (spec.flat) {
      // Los emojis de una sombra van en silueta, del color del texto.
      ctx.setTransform(1, 0, 0, 1, 0, 0);
      ctx.globalCompositeOperation = "source-in";
      ctx.fillStyle = cssColor(runs[0].color);
      ctx.fillRect(0, 0, w, h);
      ctx.globalCompositeOperation = "source-over";
    }
    return { canvas, w, h, size, bleed, k };
  }

  /** `y(rise)`: la línea base de lo que sube `rise` px sobre la de la línea. `color`: todo de uno, y sin trazo. */
  glyphs(ctx, line, runs, y, color) {
    ctx.textBaseline = "alphabetic";
    ctx.textAlign = "left";
    ctx.direction = line.rtl ? "rtl" : "ltr";
    for (const f of line.frags) {
      const r = runs[f.run];
      if (!f.text || r.hole) continue;
      ctx.save();
      const zoom = this.style(ctx, r);
      if (zoom !== 1) ctx.scale(zoom, zoom);
      const at = [f.x / zoom, y(r.rise) / zoom];
      const stroke = color ? null : r.stroke;
      const outline = () => {
        Object.assign(ctx, { lineWidth: stroke.width / zoom, lineJoin: "miter", miterLimit: 4, strokeStyle: cssColor(stroke.color) });
        ctx.strokeText(f.text, ...at);
      };
      if (stroke?.under) outline();
      ctx.fillStyle = color ?? cssColor(r.color);
      ctx.fillText(f.text, ...at);
      if (stroke && !stroke.under) outline();
      ctx.restore();
    }
  }

  /** Canvas vacío de al menos w x h px. En la CPU: así el texto sale siempre igual y leerlo es barato. */
  surface(w, h, canvas = this.scratch) {
    if (canvas.width < w || canvas.height < h) {
      canvas.width = Math.max(canvas.width, Math.ceil(w / 256) * 256);
      canvas.height = Math.max(canvas.height, Math.ceil(h / 256) * 256);
    }
    const ctx = canvas.getContext("2d", { willReadFrequently: true });
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.clearRect(0, 0, w, h);
    return { canvas, ctx };
  }

  /** Dibuja una línea de decoración; la de debajo y la de encima saltan los trazos de las letras que las cruzan. */
  rule(ctx, line, runs, { k, left, y, w }, [rule, x0, x1]) {
    const [top, bottom] = [y * k + rule.top * k, y * k + (rule.top + rule.height) * k];
    const span = [(x0 + left) * k, (x1 + left) * k];
    let cuts = [];
    if (rule.line !== "line-through") cuts = this.inkBetween(line, runs, { k, left, y, w }, Math.floor(top), Math.ceil(bottom));
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.fillStyle = cssColor(rule.color);
    for (const [a, b] of skipInk(span, cuts, rule.gap * k)) ctx.fillRect(a, top, b - a, bottom - top);
  }

  /** Columnas con tinta de una línea entre dos filas de su raster: [[lo, hi], ...]. */
  inkBetween(line, runs, { k, left, y, w }, from, to) {
    const h = Math.max(1, to - from);
    this.band ??= this.document.createElement("canvas");
    const { ctx } = this.surface(w, h, this.band);
    ctx.setTransform(k, 0, 0, k, left * k, -from);
    this.glyphs(ctx, { ...line, frags: line.frags.filter((f) => !CJK.test(f.text)) }, runs, () => y, "#000");
    const { data } = ctx.getImageData(0, 0, w, h);
    const out = [];
    for (let x = 0; x < w; x++) {
      let a = 0;
      for (let r = 0; r < h; r++) a = Math.max(a, data[(r * w + x) * 4 + 3]);
      if (!a) continue;
      const last = out.at(-1);
      if (last && last[1] >= x - 1) last[1] = x + a / 255;
      else out.push([x + 1 - a / 255, x + a / 255]);
    }
    return out;
  }
}

/** Pone a cada línea su línea base, una debajo de otra, y da el alto de todas: cada una mide lo que su contenido más alto. `snap`: ver TextSpec. */
export function stack(lines, runs, snap) {
  let y = 0;
  for (const line of lines) {
    const boxes = [runs[0], ...line.frags.map((f) => runs[f.run])].map((r) => {
      if (r.hole) return [r.hole[2], r.hole[1] - r.hole[2]];
      const [above, below] = lineBox(r.metrics, r.lineHeight);
      return [above + (r.rise ?? 0), below - (r.rise ?? 0)];
    });
    line.base = y + Math.max(...boxes.map((b) => b[0]));
    y = line.base + Math.max(...boxes.map((b) => b[1]));
    if (snap == null) continue;
    y = sixtyFourth(y);
    line.base = Math.round(line.base + snap);
  }
  return y;
}

/**
 * Lo que da flow() con las líneas en su sitio y dónde quedan los huecos. Las líneas miden lo que dicen las fuentes pedidas, con el
 * redondeo del motor. Si no cuadra con lo que ocupa el bloque es que alguna letra ha salido de otra fuente más alta, y entonces
 * manda el DOM. `next`: la primera línea que ya no se enseña, si hay más texto.
 */
function settle({ next, ...p }, runs, snap) {
  const bases = p.lines.map((l) => l.base);
  if (next) {
    // Recortado, el alto es hasta donde empezaba esa línea.
    const first = { ...next };
    stack([first], runs);
    p.height = next.base - first.base;
  }
  let height = stack(p.lines, runs, snap);
  if (p.height != null && Math.abs(height - p.height) >= 0.51) {
    height = p.height;
    p.lines.forEach((l, i) => (l.base = snap == null ? bases[i] : Math.round(bases[i] + snap)));
  }
  const holes = runs.flatMap((r, i) => {
    if (!r.hole) return [];
    const line = p.lines.find((l) => l.frags.some((f) => f.run === i));
    return [line ? [line.frags.find((f) => f.run === i).x, line.base - r.hole[2]] : null]; // null: se ha recortado con el texto
  });
  return { ...p, holes, height };
}

/** Dónde acaba cada letra de un texto, con sus acentos y demás marcas. */
function letters(text) {
  const all = globalThis.Intl?.Segmenter ? Array.from(new Intl.Segmenter().segment(text), (s) => s.segment) : [...text];
  let at = 0;
  return all.map((s) => (at += s.length));
}

/** Las palabras y los espacios de un trozo de texto, como [desde, hasta). */
const wordsOf = (text, from, to) => [...text.slice(from, to).matchAll(/\s+|\S+/g)].map((m) => [from + m.index, from + m.index + m[0].length]);

/** Trozos de un texto separados en párrafos por sus saltos de línea; `first` y `last`: si ahí empieza y acaba el tramo. */
export function split(pieces) {
  const out = [[]];
  for (const { run, text } of pieces) {
    const lines = text.replace(/\r\n/g, "\n").split(/[\n\r\u001c-\u001e\u0085\u2029]/);
    lines.forEach((line, i) => {
      if (i > 0) out.push([]);
      if (line) out.at(-1).push({ run, text: line, first: i === 0, last: i === lines.length - 1 });
    });
  }
  return out;
}

/**
 * Trozos [desde, hasta) de un texto que caen en cada línea. `rect(desde, hasta)` da la caja de unas letras: el orden de las líneas es
 * el de las letras, así que cada corte se busca por mitades.
 */
export function cutLines(text, rect) {
  const out = [];
  const lineOf = (i) => {
    // Un par sustituto o una marca combinada no tienen caja propia: valen las de la letra de antes.
    for (let j = i; j >= 0; j--) {
      const b = rect(j, j + 1);
      if (b) return b.y;
    }
    return null;
  };
  let from = 0;
  while (from < text.length) {
    let y = null;
    let probe = from;
    while (probe < text.length && y == null) {
      const b = rect(probe, probe + 1);
      if (b) y = b.y;
      else probe++;
    }
    if (y == null) break;
    let [lo, hi] = [probe + 1, text.length];
    if (Math.abs((lineOf(hi - 1) ?? y) - y) < 0.51) lo = hi;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (Math.abs((lineOf(mid) ?? y) - y) < 0.51) lo = mid + 1;
      else hi = mid;
    }
    out.push([from, lo]);
    from = lo;
  }
  return out;
}

/** Quita de los extremos de una línea partida los espacios, que no cuentan para su ancho ni para sus decoraciones. */
function trimLine(line) {
  for (const [end, blank] of [["start", /^\s+/], ["end", /\s+$/]]) {
    while (line.frags.length) {
      const f = end === "start" ? line.frags[0] : line.frags.at(-1);
      const spaces = f.rect ? (blank.exec(f.text)?.[0].length ?? 0) : 0;
      if (!spaces) break;
      const keeps = [f.x - f.cell[0], 0];
      if (spaces === f.text.length) {
        line.frags.splice(line.frags.indexOf(f), 1);
        continue;
      }
      const [from, to] = end === "start" ? [f.from + spaces, f.to] : [f.from, f.to - spaces];
      const b = f.rect(from, to);
      Object.assign(f, { from, to, text: end === "start" ? f.text.slice(spaces) : f.text.slice(0, -spaces), x: b.x0, cell: [b.x0 - keeps[0], b.x1] });
      break;
    }
  }
}
