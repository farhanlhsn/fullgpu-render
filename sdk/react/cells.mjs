// Une la rejilla de grid.mjs con Yoga. Para Yoga, un contenedor `display: grid` es una hoja que se mide sola; cada elemento
// tiene su propio árbol, que se calcula con el tamaño de su celda, y su sitio (`cell`) se sabe al final, cuando el contenedor
// ya tiene el suyo.
import { Align, Direction, Edge, FlexDirection, MeasureMode } from "yoga-layout";
import * as css from "./css.mjs";
import { isGrid, parse, solve } from "./grid.mjs";

const isOut = (c) => c.kind === "audio" || /^(absolute|fixed)$/.test(c.style.position);
const isReplaced = (c) => ["img", "video", "canvas", "svg", "iframe"].includes(c.tag);
const clips = (s) => ["overflow", "overflowX", "overflowY"].some((k) => s[k] != null && !/^visible\b/.test(s[k]));
export const edges = (n, a, b) => [a, b].reduce((v, e) => v + n.getComputedPadding(e) + n.getComputedBorder(e), 0);
export const margins = (n, a, b) => n.getComputedMargin(a) + n.getComputedMargin(b);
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

/** Una caja que coloca ella lo que lleva dentro: una rejilla o una tabla (table.mjs). */
export class Apart {
  /** `tools`: lo que hace falta de layout.mjs ({ yogaTree, hang, calculate, measureText, contentWidth, boxSides, nowrap }). */
  constructor(b, texts, warn, tools) {
    Object.assign(this, { b, texts, warn, tools, last: null, wide: [], top: null });
    b.grid = this;
  }

  /** Una caja del tamaño del contenedor, donde se coloca lo que sale del flujo. */
  get over() {
    if (!this.top) {
      this.top = { kind: "element", tag: "#over", style: {}, ts: this.b.ts, children: [], inside: this.b };
      const node = this.tools.yogaTree(this.top, this.texts, this.warn, []);
      node.setFlexDirection(FlexDirection.Column);
      node.setAlignItems(Align.FlexStart);
    }
    return this.top;
  }

  /** Lo de dentro que mezcla % y px, o que se midió después de calcular, empieza de cero y no como lo dejó la vuelta anterior. */
  fresh(c) {
    for (const e of c.late) {
      if (e.check) {
        e.reset?.();
        continue;
      }
      e.size = e.b === c ? c.area.size[e.axis] : undefined;
      e.put(e.size == null && !e.space ? undefined : e.l.at(e.size ?? 0));
    }
  }

  /** Línea base de la primera línea de texto de una caja, desde su borde superior; null si no tiene. */
  first(c) {
    const n = c.node;
    if (c.text != null) {
      const [x, y] = c.kind === "text" ? [0, 0] : [edges(n, Edge.Left, Edge.Right), n.getComputedPadding(Edge.Top) + n.getComputedBorder(Edge.Top)];
      const m = this.tools.measureText(c, this.texts, this.tools.nowrap(c.ts) ? null : n.getComputedWidth() - x);
      return y + m.baseline - (m.height / m.lines) * (m.lines - 1);
    }
    c.grid?.settle();
    if (c.table) return c.grid.baseline();
    for (const k of c.children.filter((k) => !isOut(k))) {
      const y = this.first(k);
      if (y != null) return (k.cell?.[1] ?? 0) + k.node.getComputedTop() + y;
    }
    return null;
  }

  /** Ancho del contenido sin partir nada (`max`) o partido todo lo que se pueda. No depende del sitio que haya. */
  across(max) {
    return (this.wide[max ? 1 : 0] ??= this.size(null, null, !max).width);
  }

  /** Lo que Yoga pregunta: el tamaño del contenido con el sitio que hay. */
  measure(w, wMode, h, hMode) {
    const tall = hMode === MeasureMode.Exactly ? h : null;
    let width = wMode === MeasureMode.Exactly ? w : null;
    if (width == null) {
      width = this.across(true);
      if (wMode === MeasureMode.AtMost && width > w) width = Math.max(w, this.across(false));
    }
    return { width, height: tall ?? this.size(width, null).height };
  }

  /** Coloca lo que sale del flujo, con todo lo demás en su sitio. */
  settleOver() {
    if (!this.top) return;
    const [n, { node, turns }] = [this.b.node, this.top];
    const [W, H] = [n.getComputedWidth(), n.getComputedHeight()];
    node.setWidth(W);
    node.setHeight(H);
    for (const e of [Edge.Left, Edge.Top, Edge.Right, Edge.Bottom]) {
      node.setBorder(e, n.getComputedBorder(e));
      node.setPadding(e, n.getComputedPadding(e));
    }
    this.tools.calculate(node, turns, W, H);
  }
}

export class Cells extends Apart {
  constructor(b, texts, warn, tools) {
    super(b, texts, warn, tools);
    this.items = b.children.filter((c) => !isOut(c));
    this.spec = parse(b.style, this.items.map((c) => c.style), b.ts, warn);
    for (const c of this.items) {
      // area: lo que mide su sitio ([ancho, alto], null si no se sabe) y si lo llena a lo alto.
      Object.assign(c, { late: [], area: { size: [null, null], tall: false, known: false }, inside: b, widths: null, sizes: new Map() });
      tools.yogaTree(c, texts, warn, c.late);
    }
    for (const c of b.children.filter(isOut)) {
      Object.assign(c, { parent: this.over, parentFlex: false });
      tools.hang(c, this.over, texts, warn);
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
    // Un <iframe> no guarda proporción: se estira si se lo dicen.
    const stretches = isReplaced(c) ? (how) => c.tag === "iframe" && how === "stretch" : (how) => /^(normal|stretch)$/.test(how);
    const fills = (prop, how, a, b) => (s[prop] == null || s[prop] === "auto") && stretches(how) && m[a] !== "auto" && m[b] !== "auto";
    const auto = (prop) => s[prop] == null || s[prop] === "auto" || isHug(s[prop]);
    if (auto("width")) n.setWidthAuto();
    if (auto("height")) n.setHeightAuto();
    // Los porcentajes son del sitio; sin ellos, uno sin definir deja que mande el contenido.
    const owner = (v, ...props) => (v != null && props.some((p) => isPercent(s[p])) ? v : undefined);
    const tall = h != null && s.aspectRatio == null && fills("height", this.align(c, "alignSelf", "alignItems"), "Top", "Bottom");
    const ownerH = owner(h, "height", "minHeight", "maxHeight");
    c.area = { size: [w, h], tall, known: true };
    this.fresh(c);
    const side = (v, a, b) => Math.max(0, v - margins(n, a, b));
    // Los márgenes en % y el tamaño de una imagen se saben después de calcular.
    if (w == null || isReplaced(c) || Object.values(m).some(isPercent)) n.calculateLayout(owner(w, "width", "minWidth", "maxWidth"), ownerH, Direction.LTR);
    if (w == null) return outer(n);
    if (tall) n.setHeight(side(h, Edge.Top, Edge.Bottom));
    // Sin decirle un ancho, Yoga estira la raíz: el de uno que no llena su sitio es el de su contenido, partido si no cabe.
    const fill = fills("width", this.align(c, "justifySelf", "justifyItems"), "Left", "Right");
    if (auto("width")) {
      const room = side(w, Edge.Left, Edge.Right);
      const own = isReplaced(c) ? n.getComputedWidth() : fill ? 0 : this.widths(c).own;
      const least = fill || isReplaced(c) || (own <= room && !isHug(s.width)) ? 0 : this.widths(c).least;
      n.setWidth(fill ? room : isReplaced(c) || /max-content$/.test(s.width) ? own : Math.min(own, Math.max(/min-content$/.test(s.width) ? 0 : room, least)));
    }
    this.tools.calculate(n, c.late, w, ownerH);
    return outer(n);
  }

  /** Lo que mide de ancho un elemento con su contenido sin partir (`own`) y partido todo lo que se pueda (`least`), y con márgenes (`max` y `min`). */
  widths(c) {
    if (!c.widths) {
      const { area, node: n } = c;
      this.lay(c, null, null);
      c.area = area;
      const { tools, texts } = this;
      // Yoga le quita al max-width de lo que no tiene padre sus márgenes.
      const own = c.style.maxWidth != null && !isReplaced(c) ? tools.contentWidth(c, texts, true) : n.getComputedWidth();
      const around = margins(n, Edge.Left, Edge.Right);
      let least;
      c.widths = {
        max: own + around,
        own,
        around,
        frame: edges(n, Edge.Left, Edge.Right),
        get least() {
          return (least ??= Math.min(own, tools.contentWidth(c, texts, false)));
        },
        get min() {
          return this.least + around;
        },
      };
    }
    return c.widths;
  }

  /** Resuelve la rejilla para un contenido de `width` x `height` (null: el que salga). */
  size(width, height, tight = false) {
    this.last = null; // los elementos quedan como los haya medido
    const { justifyContent: justify, alignContent: align } = this.b.style;
    // El mínimo de un elemento: el que dice su estilo o, si no, su contenido hasta donde dejan sus pistas.
    const least = (c, floor, frame, around, { none, cap }, content) => {
      if (pxOf(c, floor) != null) return Math.max(frame, pxOf(c, floor)) + around;
      return clips(c.style) || none ? frame + around : Math.max(frame + around, Math.min(content(), cap));
    };
    const ask = {
      width: (i, crossed) => {
        const c = this.items[i];
        const widths = this.widths(c);
        return {
          max: widths.max,
          get min() {
            return widths.min;
          },
          get minimum() {
            if (pxOf(c, "width") != null) return widths.max;
            return least(c, "minWidth", widths.frame, widths.around, crossed, () => widths.min);
          },
        };
      },
      height: (i, w, crossed) => {
        const c = this.items[i];
        let known = c.sizes.get(w);
        if (!known) {
          const [, h] = this.lay(c, w, null);
          known = { h, frame: edges(c.node, Edge.Top, Edge.Bottom), around: margins(c.node, Edge.Top, Edge.Bottom) };
          if (this.align(c, "alignSelf", "alignItems") === "baseline") known.baseline = (this.first(c) ?? h) + c.node.getComputedMargin(Edge.Top);
          c.sizes.set(w, known);
        }
        const { h, frame, around, baseline } = known;
        const minimum = pxOf(c, "height") != null ? h : least(c, "minHeight", frame, around, crossed, () => h);
        return { minimum, min: h, max: h, ...(baseline != null && { baseline }) };
      },
    };
    return solve(this.spec, { width, height, tight }, ask, { justify, align });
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
    this.last = key;
    this.settleOver();
  }
}
