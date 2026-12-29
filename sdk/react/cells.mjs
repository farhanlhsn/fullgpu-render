// Une la rejilla de grid.mjs con Yoga. Para Yoga, un contenedor `display: grid` es una hoja que se mide sola; cada elemento
// tiene su propio árbol, que se calcula con el tamaño de su celda, y su sitio (`cell`) se sabe al final, cuando el contenedor
// ya tiene el suyo.
import { Align, Direction, Edge, FlexDirection, MeasureMode, PositionType } from "yoga-layout";
import * as css from "./css.mjs";
import { isGrid, parse, solve } from "./grid.mjs";

const isOut = (c) => c.kind === "audio" || /^(absolute|fixed)$/.test(c.style.position);
const isReplaced = (c) => ["img", "video", "svg"].includes(c.tag);
const clips = (s) => ["overflow", "overflowX", "overflowY"].some((k) => s[k] != null && !/^visible\b/.test(s[k]));
const edges = (n, a, b) => [a, b].reduce((v, e) => v + n.getComputedPadding(e) + n.getComputedBorder(e), 0);
const margins = (n, a, b) => n.getComputedMargin(a) + n.getComputedMargin(b);
const outer = (n) => [n.getComputedWidth() + margins(n, Edge.Left, Edge.Right), n.getComputedHeight() + margins(n, Edge.Top, Edge.Bottom)];

/** Una medida del estilo en px, o null si no lo es (auto, %, sin poner). */
function pxOf(c, prop) {
  try {
    const v = c.style[prop] == null || c.style[prop] === "auto" ? null : css.length(c.style[prop], c.ts);
    return typeof v === "number" ? v : null;
  } catch {
    return null; // applyStyle avisa
  }
}
const isPercent = (v) => typeof v === "string" && v.includes("%");
const isHug = (v) => /^(-webkit-)?(fit|max|min)-content$/.test(v);

export class Cells {
  /** `tools`: lo que hace falta de layout.mjs ({ yogaTree, calculate, measureText, boxSides, nowrap }). */
  constructor(b, texts, warn, tools) {
    Object.assign(this, { b, texts, tools, last: null });
    this.items = b.children.filter((c) => !isOut(c));
    this.spec = parse(b.style, this.items.map((c) => c.style), b.ts, warn);
    for (const c of this.items) {
      // area: lo que mide su sitio ([ancho, alto], null si no se sabe) y si lo llena a lo alto.
      Object.assign(c, { late: [], area: { size: [null, null], tall: false } });
      texts.inline.push(tools.yogaTree(c, texts, warn, c.late));
    }
    // Lo que sale del flujo se coloca en una caja del tamaño del contenedor.
    const out = b.children.filter(isOut);
    if (out.length) {
      this.over = tools.yogaTree({ kind: "element", tag: "#over", style: {}, ts: b.ts, children: out }, texts, warn, (this.late = []));
      this.over.setPositionType(PositionType.Relative);
      this.over.setFlexDirection(FlexDirection.Column);
      this.over.setAlignItems(Align.FlexStart);
      texts.inline.push(this.over);
    }
  }

  align(c, own, all) {
    const v = c.style[own] ?? "auto";
    const how = v === "auto" ? (this.b.style[all] ?? "normal") : v;
    return String(how).replace(/^(safe|unsafe|first)\s+/, "");
  }

  /** Calcula un elemento en un sitio de `w` x `h` (null: el que pida su contenido). -> [ancho, alto], con márgenes. */
  lay(c, w, h) {
    const n = c.node;
    const s = c.style;
    const m = this.tools.boxSides(s, "margin");
    const fills = (prop, how, a, b) => (s[prop] == null || s[prop] === "auto") && /^(normal|stretch)$/.test(how) && !isReplaced(c) && m[a] !== "auto" && m[b] !== "auto";
    const auto = (prop) => s[prop] == null || s[prop] === "auto" || isHug(s[prop]);
    if (auto("width")) n.setWidthAuto();
    if (auto("height")) n.setHeightAuto();
    // Los porcentajes son del sitio; sin ellos, uno sin definir deja que mande el contenido.
    const owner = (v, ...props) => (v != null && props.some((p) => isPercent(s[p])) ? v : undefined);
    const tall = h != null && s.aspectRatio == null && fills("height", this.align(c, "alignSelf", "alignItems"), "Top", "Bottom");
    const ownerH = owner(h, "height", "minHeight", "maxHeight");
    c.area = { size: [w, h], tall };
    const calc = (ow) => this.tools.calculate(n, c.late, ow, ownerH);
    // Para lo que pide su contenido, lo de dentro que mezcla % y px cuenta como `auto`, y no como en la vuelta anterior.
    const loose = (ow) => {
      for (const e of c.late) {
        e.size = e.b === c ? c.area.size[e.axis] : undefined;
        e.put(e.size == null && !e.space ? undefined : e.l.at(e.size ?? 0));
      }
      n.calculateLayout(ow, ownerH, Direction.LTR);
    };
    const side = (v, a, b) => Math.max(0, v - margins(n, a, b));
    if (w == null) {
      loose(undefined);
      return outer(n);
    }
    loose(owner(w, "width", "minWidth", "maxWidth"));
    if (tall) n.setHeight(side(h, Edge.Top, Edge.Bottom));
    // Sin decirle un ancho, Yoga estira la raíz: el de uno que no llena su sitio es el de su contenido, partido si no cabe.
    const fill = fills("width", this.align(c, "justifySelf", "justifyItems"), "Left", "Right");
    if (auto("width")) {
      const [own, room] = [n.getComputedWidth(), side(w, Edge.Left, Edge.Right)];
      const least = fill || isReplaced(c) || (own <= room && !isHug(s.width)) ? 0 : this.narrow(c) - margins(n, Edge.Left, Edge.Right);
      n.setWidth(fill ? room : isReplaced(c) || /max-content$/.test(s.width) ? own : Math.min(own, Math.max(/min-content$/.test(s.width) ? 0 : room, least)));
    }
    calc(w);
    return outer(n);
  }

  /** Ancho de un elemento con su contenido partido todo lo que se pueda, con márgenes. Después de calcularlo sin límite. */
  narrow(c) {
    if (isOut(c)) return 0;
    if (c.kind === "text") return this.word(c);
    const n = c.node;
    const s = c.style;
    const pad = edges(n, Edge.Left, Edge.Right);
    let w;
    if (pxOf(c, "width") != null) w = Math.max(pad, pxOf(c, "width"));
    else if (isReplaced(c)) w = isPercent(s.width) ? 0 : n.getComputedWidth();
    else if (c.text != null) w = pad + this.word(c);
    else if (isGrid(s)) w = pad + c.grid.size(null, null, true).width;
    else {
      const kids = c.children.filter((k) => !isOut(k)).map((k) => this.narrow(k));
      const row = /flex$/.test(s.display ?? "") && !/^column/.test(s.flexDirection ?? "row") && !/^wrap/.test(s.flexWrap ?? "nowrap");
      const gap = pxOf(c, "columnGap") ?? pxOf(c, "gap") ?? 0;
      w = pad + (row ? kids.reduce((a, b) => a + b, 0) + gap * Math.max(0, kids.length - 1) : Math.max(0, ...kids));
    }
    w = Math.max(Math.min(w, pxOf(c, "maxWidth") ?? Infinity), pxOf(c, "minWidth") ?? 0);
    return w + margins(n, Edge.Left, Edge.Right);
  }

  /** Ancho de la palabra más larga de un texto. */
  word(c) {
    const { measureText, nowrap } = this.tools;
    if (nowrap(c.ts)) return measureText(c, this.texts, null).width;
    let [best, now] = [0, c.ts.textIndent ?? 0];
    for (const r of c.runs ?? [{ text: c.text, ts: c.ts }]) {
      now += r.pad?.[0] ?? 0;
      if (r.box) {
        best = Math.max(best, now, this.narrow(r.box));
        now = 0;
        continue;
      }
      // Se parte en los espacios, tras un guion y entre caracteres de lenguas que no separan palabras; o por cualquier sitio.
      const loose = /^(break-all|break-word)$/.test(r.ts.wordBreak) || r.ts.overflowWrap === "anywhere";
      for (const part of r.text.match(loose ? /\s+|\P{M}\p{M}*/gu : /\s+|[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]|(?:(?![\s\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}])[^-])+-*|-+/gu) ?? []) {
        if (/^\s/.test(part)) {
          best = Math.max(best, now);
          now = 0;
          continue;
        }
        now += measureText({ text: part, ts: { ...r.ts, textIndent: 0 }, exact: c.exact }, this.texts, null).width;
        if (loose || /-$|^[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]$/u.test(part)) {
          best = Math.max(best, now);
          now = 0;
        }
      }
      now += r.pad?.[1] ?? 0;
    }
    // Un poco más, en 1/64 px como Chrome: que al redondear el ancho del texto no se parta la palabra.
    return (Math.ceil(Math.max(best, now) * 64) + 1) / 64;
  }

  /** Línea base de la primera línea de texto de una caja, desde su borde superior; null si no tiene. */
  first(c) {
    const n = c.node;
    if (c.text != null) {
      const [x, y] = c.kind === "text" ? [0, 0] : [edges(n, Edge.Left, Edge.Right), n.getComputedPadding(Edge.Top) + n.getComputedBorder(Edge.Top)];
      const m = this.tools.measureText({ ...c, exact: true, spec: null }, this.texts, this.tools.nowrap(c.ts) ? null : n.getComputedWidth() - x);
      return y + m.baseline - (m.height / m.lines) * (m.lines - 1);
    }
    c.grid?.settle();
    for (const k of c.children.filter((k) => !isOut(k))) {
      const y = this.first(k);
      if (y != null) return (k.cell?.[1] ?? 0) + k.node.getComputedTop() + y;
    }
    return null;
  }

  /** Resuelve la rejilla para un contenido de `width` x `height` (null: el que salga). */
  size(width, height, tight = false) {
    const { justifyContent: justify, alignContent: align } = this.b.style;
    // El mínimo de un elemento: el que dice su estilo o, si no, su contenido hasta donde dejan sus pistas.
    const least = (c, floor, frame, around, { none, cap }, content) => {
      if (pxOf(c, floor) != null) return Math.max(frame, pxOf(c, floor)) + around;
      return clips(c.style) || none ? frame + around : Math.max(frame + around, Math.min(content(), cap));
    };
    const ask = {
      width: (i, crossed) => {
        const c = this.items[i];
        const [max] = this.lay(c, null, null);
        let narrow;
        const min = () => (narrow ??= Math.min(max, this.narrow(c)));
        return {
          max,
          get min() {
            return min();
          },
          get minimum() {
            if (pxOf(c, "width") != null) return max;
            const [frame, around] = [edges(c.node, Edge.Left, Edge.Right), margins(c.node, Edge.Left, Edge.Right)];
            return least(c, "minWidth", frame, around, crossed, min);
          },
        };
      },
      height: (i, w, crossed) => {
        const c = this.items[i];
        const [, h] = this.lay(c, w, null);
        const [frame, around] = [edges(c.node, Edge.Top, Edge.Bottom), margins(c.node, Edge.Top, Edge.Bottom)];
        const minimum = pxOf(c, "height") != null ? h : least(c, "minHeight", frame, around, crossed, () => h);
        const out = { minimum, min: h, max: h };
        if (this.align(c, "alignSelf", "alignItems") === "baseline") out.baseline = (this.first(c) ?? h) + c.node.getComputedMargin(Edge.Top);
        return out;
      },
    };
    return solve(this.spec, { width, height, tight }, ask, { justify, align });
  }

  /** Lo que Yoga pregunta: el tamaño del contenido con el sitio que hay. */
  measure(w, wMode, h, hMode) {
    this.last = null;
    const tall = hMode === MeasureMode.Exactly ? h : null;
    let width = wMode === MeasureMode.Exactly ? w : null;
    if (width == null) {
      width = this.size(null, tall).width;
      if (wMode === MeasureMode.AtMost && width > w) width = Math.max(w, this.size(null, tall, true).width);
    }
    return { width, height: tall ?? this.size(width, null).height };
  }

  /** Con el contenedor ya calculado, pone a cada elemento su tamaño y su sitio. */
  settle() {
    const n = this.b.node;
    const [W, H] = [n.getComputedWidth(), n.getComputedHeight()];
    const key = `${W}|${H}`;
    if (this.last === key) return;
    const [left, top] = [Edge.Left, Edge.Top].map((e) => n.getComputedPadding(e) + n.getComputedBorder(e));
    const { cells } = this.size(Math.max(0, W - edges(n, Edge.Left, Edge.Right)), Math.max(0, H - edges(n, Edge.Top, Edge.Bottom)));
    this.items.forEach((c, i) => {
      const { x, y, width, height, shift } = cells[i];
      const [w, h] = this.lay(c, width, height);
      const m = this.tools.boxSides(c.style, "margin");
      const put = (how, extra, a, b) => {
        if (m[a] === "auto") return m[b] === "auto" ? Math.max(0, extra) / 2 : Math.max(0, extra);
        if (m[b] === "auto") return 0;
        return /end$|^right$/.test(how) ? extra : how === "center" ? extra / 2 : 0;
      };
      c.cell = [left + x + put(this.align(c, "justifySelf", "justifyItems"), width - w, "Left", "Right"), top + y + shift + put(this.align(c, "alignSelf", "alignItems"), height - h, "Top", "Bottom")];
    });
    if (this.over) {
      this.over.setWidth(W);
      this.over.setHeight(H);
      for (const e of [Edge.Left, Edge.Top, Edge.Right, Edge.Bottom]) {
        this.over.setBorder(e, n.getComputedBorder(e));
        this.over.setPadding(e, n.getComputedPadding(e));
      }
      this.tools.calculate(this.over, this.late, W, H);
    }
    this.last = key;
  }
}
