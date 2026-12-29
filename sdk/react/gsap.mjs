// useGsapTimeline() de @remotion/gsap, con el gsap del proyecto. Como en el suyo, la línea de tiempo se lleva en cada fotograma
// desde cero hasta su segundo. Aquí no hay navegador: gsap recibe unos elementos hechos con los nodos del fotograma ya evaluado, y
// los estilos y atributos que les pone vuelven a esos nodos antes del layout (playTimelines(), que llama composition.mjs).
import * as css from "./css.mjs";
import { warn } from "./env.mjs";
import { useRef } from "./react.mjs";
import { useCurrentFrame, useVideoConfig } from "./remotion.mjs";
import * as mat from "../matrix.mjs";

const camel = (k) => k.replace(/^-ms-/, "ms-").replace(/-+([a-z])/g, (_, c) => c.toUpperCase());
const kebab = (k) => k.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`);
const UNITLESS = /^(opacity|zIndex|fontWeight|lineHeight|flex|flexGrow|flexShrink|order|zoom|fillOpacity|strokeOpacity|strokeDash.*|strokeWidth|strokeMiterlimit|scale|aspectRatio|.*[cC]olumnCount|gridRow.*|gridColumn.*|WebkitLineClamp)$/;
const INHERITED = /^(color|font.*|letterSpacing|lineHeight|text(Align|Transform|Indent|Shadow)|visibility|whiteSpace|wordSpacing|fill.*|stroke.*)$/;
const INITIAL = {
  opacity: "1", transform: "none", translate: "none", rotate: "none", scale: "none", transformOrigin: "50% 50%", color: "rgb(0, 0, 0)", backgroundColor: "rgba(0, 0, 0, 0)", visibility: "visible",
  filter: "none", backdropFilter: "none", clipPath: "none", boxShadow: "none", textShadow: "none", letterSpacing: "normal", lineHeight: "normal", wordSpacing: "0px", fontSize: "16px", display: "block", position: "static", zIndex: "auto", strokeDashoffset: "0", strokeDasharray: "none", strokeWidth: "1", fillOpacity: "1", strokeOpacity: "1",
};

// ---------- Elementos ----------

/** Los estilos que le pone gsap. Dice que tiene cualquier propiedad sin prefijo, que es como gsap busca la buena. */
function styleOf(values) {
  const set = (name, v) => {
    // Las hojas de estilo ya se han resuelto: nadie leería la variable.
    if (name.startsWith("--")) return warn(`useGsapTimeline(): ${name} is not animated, CSS custom properties are read before the timeline runs: animate the property that uses it`);
    const k = camel(name);
    if (v == null || v === "") values.delete(k);
    // Una medida sin unidad no vale, y el navegador se queda con lo que había: es lo que da letterSpacing: 4 desde `normal`.
    else if (UNITLESS.test(k) || !(Number(v) !== 0 && /^[-+]?[\d.]+(e-?\d+)?$/.test(v))) values.set(k, String(v));
  };
  const methods = { setProperty: set, removeProperty: (k) => void values.delete(camel(k)), getPropertyValue: (k) => values.get(camel(k)) ?? "" };
  return new Proxy(methods, {
    has: (_, k) => typeof k === "string" && !/^(Moz|O|ms|Ms|Webkit(?!Text|Mask|Line|Box))/.test(k),
    get: (_, k) => (k === "cssText" ? [...values].map(([p, v]) => `${kebab(p)}: ${v};`).join(" ") : (methods[k] ?? (typeof k === "string" ? (values.get(camel(k)) ?? "") : undefined))),
    set: (_, k, v) => {
      if (k === "cssText") {
        values.clear();
        for (const [, p, x] of String(v).matchAll(/([\w-]+)\s*:\s*([^;]+)/g)) set(p, x.trim());
      } else set(k, v);
      return true;
    },
    deleteProperty: (_, k) => (values.delete(camel(k)), true),
  });
}

/** Lo que da getComputedStyle() de una propiedad, con lo que se sabe sin layout. */
function computed(el, k) {
  const own = el.values.get(k);
  if (own != null) return own;
  const style = el.host?.props.style ?? {};
  const text = (v) => (typeof v === "number" && v !== 0 && !UNITLESS.test(k) ? `${v}px` : v === 0 && !UNITLESS.test(k) ? "0px" : String(v));
  if (k === "transform" && style.transform) return matrixOf(style.transform, style);
  if (style[k] != null) return text(style[k]);
  const attribute = el.host && el.svg ? el.getAttribute(kebab(k)) : null;
  if (attribute != null) return attribute;
  const [, box, side] = k.match(/^(margin|padding)(Top|Right|Bottom|Left)$/) ?? [];
  if (box) return style[box] == null ? "0px" : css.four(text(style[box]))[["Top", "Right", "Bottom", "Left"].indexOf(side)];
  if (/^border\w+(Left|Right)Radius$/.test(k)) return style.borderRadius == null ? "0px" : text(style.borderRadius).split(/[\s/]+/)[0];
  if (/^border\w+Width$/.test(k)) return text(style.borderWidth ?? /(?:^|\s)([\d.]+px)/.exec(style.border ?? "")?.[1] ?? 0);
  if (/^border\w*Color$/.test(k)) return text(style.borderColor ?? /(?:solid|dashed|dotted|double)\s+(.+)$/.exec(style.border ?? "")?.[1] ?? computed(el, "color"));
  if (k === "backgroundColor" && style.background && css.color(style.background)) return style.background;
  if (INHERITED.test(k) && el.parentNode) return computed(el.parentNode, k);
  if (/^(width|height)$/.test(k)) {
    if (el.host) unknown(el, k);
    return "auto";
  }
  return INITIAL[k] ?? (/^(top|left|right|bottom)$/.test(k) ? "auto" : "");
}

/** El `transform` de un estilo, como matrix(...). Los % son de un tamaño que aún no se sabe. */
function matrixOf(value, style) {
  if (/^\s*(none)?\s*$/.test(value)) return "none";
  const [w, h] = [style.width, style.height].map((v) => (typeof v === "number" ? v : /^[\d.]+px$/.test(v ?? "") ? parseFloat(v) : null));
  if (/%/.test(value) && (w == null || h == null)) warn("useGsapTimeline(): a transform in % of an element without a width and height in px, which the timeline also transforms, is taken as 0: use xPercent and yPercent");
  const { tx, ty, scale, rotate, matrix } = css.transform(value, w ?? 0, h ?? 0, {});
  const m = matrix ?? mat.multiply(mat.translation(tx, ty), mat.rotation(rotate), mat.scaling(scale));
  const flat = [2, 3, 6, 7, 8, 9, 11, 14].every((i) => Math.abs(m[i]) < 1e-9);
  return flat ? `matrix(${[0, 1, 4, 5, 12, 13].map((i) => m[i]).join(", ")})` : `matrix3d(${m.join(", ")})`;
}

const SVG = "http://www.w3.org/2000/svg";
const unknown = (el, what) => {
  warn(`useGsapTimeline(): the ${what} of <${el.localName}> is not known before the layout, and is taken as 0: give it one in px, or use fromTo()`);
  return 0;
};

class Element {
  constructor(tag, { host = null, parent = null, svg = false } = {}) {
    this.svg = svg || tag === "svg";
    Object.assign(this, { host, parentNode: parent, nodeType: 1, localName: tag, nodeName: tag.toUpperCase(), tagName: tag.toUpperCase(), values: new Map(), changed: new Map(), namespaceURI: this.svg ? SVG : "http://www.w3.org/1999/xhtml" });
    this.style = styleOf(this.values);
    this.children = (host?.children ?? []).filter((c) => !c.type.startsWith("#")).map((c) => new Element(c.type, { host: c, parent: this, svg: this.svg && tag !== "foreignObject" }));
    this.childNodes = this.children;
    // gsap reconoce por esto lo que es de un <svg>.
    if (this.svg) this.getCTM = () => ({ a: 1, b: 0, c: 0, d: 1, e: 0, f: 0 });
    if (this.svg && parent?.svg) this.ownerSVGElement = parent.ownerSVGElement ?? parent;
  }
  get parentElement() {
    return this.parentNode;
  }
  get offsetParent() {
    return this.parentNode;
  }
  get ownerDocument() {
    return dom.document;
  }
  get id() {
    return this.getAttribute("id") ?? "";
  }
  /** Cómo se llama un atributo en los props de React. */
  key(name) {
    const props = this.host?.props ?? {};
    if (name === "class") return "className";
    return name in props ? name : (Object.keys(props).find((k) => kebab(k) === name || k === camel(name)) ?? (/^(data|aria)-/.test(name) ? name : camel(name)));
  }
  getAttribute(name) {
    const k = this.key(name);
    const v = this.changed.has(k) ? this.changed.get(k) : this.host?.props[k];
    return v == null || v === false || typeof v === "object" ? null : String(v === true && !/^(data|aria)-/.test(name) ? "" : v);
  }
  setAttribute(name, value) {
    this.changed.set(this.key(name), String(value));
  }
  setAttributeNS(_, name, value) {
    this.setAttribute(name, value);
  }
  removeAttribute(name) {
    this.changed.set(this.key(name), null);
  }
  hasAttribute(name) {
    return this.getAttribute(name) != null;
  }
  // Solo los usa para medir, con elementos suyos.
  appendChild(child) {
    child.parentNode = this;
    return child;
  }
  insertBefore(child) {
    return this.appendChild(child);
  }
  removeChild(child) {
    child.parentNode = null;
    return child;
  }
  addEventListener() {}
  removeEventListener() {}
  contains(el) {
    for (let e = el; e; e = e.parentNode) if (e === this) return true;
    return false;
  }
  all() {
    return this.children.flatMap((c) => [c, ...c.all()]);
  }
  matches(selector) {
    return parse(selector).some((s) => matches(this, s));
  }
  querySelectorAll(selector) {
    const list = parse(selector);
    return this.all().filter((e) => list.some((s) => matches(e, s)));
  }
  querySelector(selector) {
    return this.querySelectorAll(selector)[0] ?? null;
  }
  size(k) {
    const v = computed(this, k);
    if (/^[\d.]+px$/.test(v)) return parseFloat(v);
    return this.host && v !== "auto" ? unknown(this, k) : 0;
  }
  get offsetWidth() {
    return this.size("width");
  }
  get offsetHeight() {
    return this.size("height");
  }
  get clientWidth() {
    return this.size("width");
  }
  get clientHeight() {
    return this.size("height");
  }
  getBoundingClientRect() {
    const [width, height] = [this.size("width"), this.size("height")];
    return { x: 0, y: 0, left: 0, top: 0, width, height, right: width, bottom: height };
  }
  /** Caja de una forma de un <svg>, para su origen. */
  getBBox() {
    const n = (k) => parseFloat(this.getAttribute(k) ?? 0) || 0;
    const around = (list) => {
      const boxes = list.filter((b) => b.width || b.height);
      if (!boxes.length) return { x: 0, y: 0, width: 0, height: 0 };
      const [x, y] = [Math.min(...boxes.map((b) => b.x)), Math.min(...boxes.map((b) => b.y))];
      return { x, y, width: Math.max(...boxes.map((b) => b.x + b.width)) - x, height: Math.max(...boxes.map((b) => b.y + b.height)) - y };
    };
    const points = (list) => around(list.map(([x, y]) => ({ x, y, width: 1e-9, height: 1e-9 })));
    switch (this.localName) {
      case "rect": case "image": case "svg": return { x: n("x"), y: n("y"), width: n("width"), height: n("height") };
      case "circle": return { x: n("cx") - n("r"), y: n("cy") - n("r"), width: 2 * n("r"), height: 2 * n("r") };
      case "ellipse": return { x: n("cx") - n("rx"), y: n("cy") - n("ry"), width: 2 * n("rx"), height: 2 * n("ry") };
      case "line": return points([[n("x1"), n("y1")], [n("x2"), n("y2")]]);
      case "polygon": case "polyline": return points((this.getAttribute("points")?.match(/-?[\d.]+/g) ?? []).map(Number).reduce((all, v, i, l) => (i % 2 ? [...all, [l[i - 1], v]] : all), []));
      case "g": return around(this.children.map((c) => c.getBBox()));
    }
    if (this.host) warn(`useGsapTimeline(): the box of an SVG <${this.localName}> is not known: give it an svgOrigin to rotate or scale it`);
    return { x: 0, y: 0, width: 0, height: 0 };
  }
}

// ---------- Selectores ----------

const PART = /([.#]?)((?:[\w-]|[^\x00-\x7f])+)|\[\s*([\w-]+)\s*(?:([~|^$*]?=)\s*("[^"]*"|'[^']*'|[^\]\s]+)\s*)?\]|:(first-child|last-child|only-child|nth-child)(?:\(\s*([^)]*?)\s*\))?|(\*)/y;
const parsed = new Map();

/** Un selector: una lista de cadenas de { by, tests }, de la última pieza a la primera. `by`: lo que la une con la de antes. */
function parse(selector) {
  if (!parsed.has(selector)) parsed.set(selector, css.splitTop(selector).map((one) => chain(one.trim(), selector)));
  return parsed.get(selector);
}
function chain(text, whole) {
  const out = [{ by: null, tests: [] }];
  let at = 0;
  while (at < text.length) {
    const [gap, sign] = /\s*([>+~]?)\s*/y.exec(text.slice(at)) ?? [""];
    if (gap && at > 0) out.unshift({ by: sign || " ", tests: [] });
    at += gap.length;
    PART.lastIndex = at;
    const m = PART.exec(text);
    if (!m) throw new Error(`the selector "${whole}" is not supported by useGsapTimeline() in fullgpu-render (use tags, classes, ids, attributes, :nth-child() and the combinators)`);
    at = PART.lastIndex;
    out[0].tests.push(test(m));
  }
  if (!text) throw new Error(`the selector "${whole}" is empty`);
  return out;
}
function test([, mark, name, attribute, op, raw, child, nth]) {
  if (mark === ".") return (e) => (e.getAttribute("class") ?? "").split(/\s+/).includes(name);
  if (mark === "#") return (e) => e.id === name;
  if (name) return (e) => e.localName.toLowerCase() === name.toLowerCase();
  if (attribute) {
    const want = raw?.replace(/^(["'])(.*)\1$/, "$2");
    const how = { "=": (v) => v === want, "~=": (v) => v.split(/\s+/).includes(want), "|=": (v) => v === want || v.startsWith(`${want}-`), "^=": (v) => v.startsWith(want), "$=": (v) => v.endsWith(want), "*=": (v) => v.includes(want) }[op] ?? (() => true);
    return (e) => e.getAttribute(attribute) != null && how(e.getAttribute(attribute));
  }
  if (!child) return () => true;
  const place = (e) => (e.parentNode?.children.indexOf(e) ?? 0) + 1;
  const count = (e) => e.parentNode?.children.length ?? 1;
  if (child !== "nth-child") return (e) => (child === "last-child" || place(e) === 1) && (child === "first-child" || place(e) === count(e));
  const [, a, b] = /^(?:([-+]?\d*)n)?\s*([-+]?\s*\d+)?$/.exec({ odd: "2n+1", even: "2n" }[nth] ?? nth) ?? [];
  const [step, first] = [a == null ? 0 : /^[-+]?$/.test(a) ? Number(`${a}1`) : Number(a), Number((b ?? "0").replace(/\s/g, ""))];
  return (e) => (step ? (place(e) - first) / step >= 0 && (place(e) - first) % step === 0 : place(e) === first);
}
function matches(el, [last, ...rest]) {
  if (!last.tests.every((t) => t(el))) return false;
  if (!rest.length) return true;
  const { by } = last;
  const siblings = el.parentNode?.children ?? [];
  const before = siblings.slice(0, siblings.indexOf(el)).reverse();
  if (by === "+") return !!before[0] && matches(before[0], rest);
  if (by === "~") return before.some((e) => matches(e, rest));
  if (by === ">") return !!el.parentNode && matches(el.parentNode, rest);
  for (let e = el.parentNode; e; e = e.parentNode) if (matches(e, rest)) return true;
  return false;
}

// ---------- Líneas de tiempo ----------

/** El elemento de la línea de tiempo que se está montando: es lo que ve un selector suelto. */
let scope = null;
const getComputedStyle = (el) => new Proxy({ getPropertyValue: (k) => computed(el, camel(k)) }, { get: (own, k) => own[k] ?? (typeof k === "string" ? computed(el, camel(k)) : undefined) });
const document = {
  documentElement: new Element("html"), body: new Element("body"), nodeType: 9, addEventListener() {}, removeEventListener() {},
  createElement: (tag) => new Element(tag), createElementNS: (ns, tag) => new Element(tag, { svg: /svg/.test(ns) }),
  querySelectorAll: (selector) => scope?.querySelectorAll(selector) ?? [], querySelector: (selector) => scope?.querySelector(selector) ?? null,
};
// Sin bucle de animación: el reloj es el fotograma.
const window = { document, getComputedStyle, requestAnimationFrame: () => 0, cancelAnimationFrame() {}, addEventListener() {}, removeEventListener() {}, matchMedia: () => ({ matches: false, addListener() {}, addEventListener() {} }) };
const dom = { document, window, getComputedStyle };
// project.mjs lo pone delante del código de gsap.
globalThis[Symbol.for("fullgpu.gsap")] = dom;

const CALLBACK = /^on(Start|Update|Complete|Repeat|ReverseComplete|Interrupt|Overwrite)$/;
function check(vars) {
  if (!vars || typeof vars !== "object") return;
  for (const [k, v] of Object.entries(vars)) {
    if (CALLBACK.test(k) && v) throw new Error(`${k} is not supported in useGsapTimeline(): a frame does not know what ran before it`);
    if (typeof v === "string" && /\brandom\(/.test(v)) throw new Error(`"${v}" is not supported in useGsapTimeline(): every frame would get another value. Use random() of remotion`);
    if (k === "repeatRefresh" && v) throw new Error("repeatRefresh is not supported in useGsapTimeline()");
    if (k === "stagger" && v?.from === "random") throw new Error('stagger: { from: "random" } is not supported in useGsapTimeline(): every frame would get another order');
    if (/^(stagger|keyframes|defaults)$/.test(k)) for (const x of Array.isArray(v) ? v : [v]) check(x);
  }
}

/** Monta la línea de tiempo de `build` sobre `el`, la lleva a `seconds` y deja en los nodos lo que ha cambiado. */
function play({ gsap, build, seconds }, el) {
  const loose = new Set(gsap.globalTimeline.getChildren(false, true, true));
  const timeline = gsap.timeline({ paused: true, defaults: { lazy: false } });
  for (const name of ["to", "from", "fromTo", "set"]) {
    const add = timeline[name];
    timeline[name] = function (...args) {
      for (const a of args.slice(1)) check(a);
      return add.apply(this, args);
    };
  }
  timeline.call = () => {
    throw new Error("timeline.call() is not supported in useGsapTimeline(): a frame does not know what ran before it");
  };
  scope = el;
  try {
    const made = build({ timeline, scope: el, selector: gsap.utils.selector(el) });
    if (typeof made?.then === "function" && made !== timeline && !made.getChildren) throw new Error("the builder of useGsapTimeline() must be synchronous: load what it needs before, with delayRender() or calculateMetadata()");
    for (const t of timeline.getChildren(true, true, true)) {
      check(t.vars);
      for (const x of t.targets?.() ?? []) if (!(x instanceof Element)) throw new Error("useGsapTimeline() animates elements: for a number, use useCurrentFrame() and interpolate()");
    }
    const stray = gsap.globalTimeline.getChildren(false, true, true).filter((t) => t !== timeline && !loose.has(t) && t.duration() > 0);
    if (stray.length) throw new Error("an animation made in useGsapTimeline() is not in its timeline: add it with timeline.to(), timeline.from() or timeline.add()");
    timeline.totalTime(seconds, true);
  } finally {
    scope = null;
    timeline.kill();
  }
  for (const e of [el, ...el.all()]) write(e);
}

/** Los estilos y atributos que ha puesto gsap, en los props del nodo. */
function write({ host, values, changed }) {
  if (!values.size && !changed.size) return;
  const style = { ...host.props.style };
  for (const [k, v] of values) {
    // gsap junta translate, rotate y scale en `transform` y los apaga así.
    if (/^(translate|rotate|scale)$/.test(k) && v === "none") delete style[k];
    else style[k] = k === "visibility" && v === "inherit" ? "visible" : v;
  }
  const props = { ...host.props, ...(values.size && { style }) };
  for (const [k, v] of changed) v == null ? delete props[k] : (props[k] = v);
  host.props = props;
}

const scopes = new WeakMap();
let used = false;

/** El hook, con el gsap del proyecto (null si no está instalado). */
export const hook = (gsap) => (build) => {
  if (!gsap) throw new Error("useGsapTimeline() needs the gsap package: npm install gsap");
  const ref = useRef(null);
  const seconds = useCurrentFrame() / useVideoConfig().fps;
  used = true;
  scopes.set(ref, { gsap, build, seconds: Math.max(0, seconds) });
  return ref;
};

/** Anima los nodos de un fotograma ya evaluado que llevan la ref de un useGsapTimeline(). */
export function playTimelines(nodes) {
  if (!used) return;
  for (const host of nodes) {
    const found = scopes.get(host.props?.ref);
    if (found) {
      const el = new Element(host.type, { host });
      host.props.ref.current = el;
      play(found, el);
    }
    if (host.children?.length) playTimelines(host.children);
  }
}
