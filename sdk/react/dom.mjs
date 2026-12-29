// DOM mínimo para que lottie-web monte su SVG sin navegador: elementos con atributos, estilo e hijos, las pocas medidas que
// pide y las imágenes que carga. No hay layout ni eventos: solo lo que hace falta para leer luego el dibujo como texto.
import { measureSpec } from "../compose.mjs";
import { isForeign, resolveMedia } from "./assets.mjs";
import { measureNow, warn } from "./env.mjs";

const nothing = () => {};
const escape = (s) => String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
const quote = (s) => escape(s).replace(/"/g, "&quot;");
const LOOKS = { "mix-blend-mode": "mix-blend-mode", mixBlendMode: "mix-blend-mode", fontFamily: "font-family", fontSize: "font-size" };
let widths = 0;

class Element {
  constructor(tag) {
    Object.assign(this, { tag, attributes: new Map(), style: {}, childNodes: [], parentNode: null, listeners: {}, text: "" });
  }
  get children() {
    return this.childNodes;
  }
  get firstChild() {
    return this.childNodes[0] ?? null;
  }
  appendChild(child) {
    return this.insertBefore(child, null);
  }
  insertBefore(child, next) {
    child.parentNode?.removeChild(child);
    const at = next ? this.childNodes.indexOf(next) : -1;
    this.childNodes.splice(at < 0 ? this.childNodes.length : at, 0, child);
    child.parentNode = this;
    return child;
  }
  append(...all) {
    for (const c of all) this.appendChild(c);
  }
  removeChild(child) {
    const at = this.childNodes.indexOf(child);
    if (at >= 0) this.childNodes.splice(at, 1);
    child.parentNode = null;
    return child;
  }
  getAttribute(name) {
    return this.attributes.get(name) ?? null;
  }
  setAttribute(name, value) {
    const key = name === "xlink:href" ? "href" : name;
    this.attributes.set(key, String(value));
    if (key === "href" && this.tag === "image") this.load(String(value));
  }
  setAttributeNS(_, name, value) {
    this.setAttribute(name, value);
  }
  removeAttribute(name) {
    this.attributes.delete(name);
  }
  get textContent() {
    return this.text + this.childNodes.map((c) => c.textContent).join("");
  }
  set textContent(v) {
    this.childNodes = [];
    this.text = v == null ? "" : String(v);
  }
  set innerText(v) {
    this.textContent = v;
  }
  addEventListener(name, fn) {
    (this.listeners[name] ??= []).push(fn);
  }
  removeEventListener(name, fn) {
    this.listeners[name] = this.listeners[name]?.filter((f) => f !== fn);
  }
  /** Busca la imagen y avisa a quien la espera. Las del proyecto y las data: URL se quedan como están. */
  async load(src) {
    try {
      const file = /^data:/i.test(src) ? src : isForeign(src) ? await resolveMedia(src) : src.replace(/^\/+/, "");
      await null; // los oyentes se ponen después del atributo
      this.attributes.set("href", file);
      for (const fn of this.listeners.load ?? []) fn({ target: this });
    } catch (e) {
      warn(`an image of a Lottie animation could not be loaded: ${e.message}`);
      this.attributes.delete("href");
      for (const fn of this.listeners.error ?? []) fn({ target: this });
    }
  }
  /** Sirve para saber si una fuente ha llegado: cambia siempre, así que nunca se espera. */
  get offsetWidth() {
    return ++widths;
  }
  getComputedTextLength() {
    const text = this.textContent;
    const size = parseFloat(this.style.fontSize ?? this.getAttribute("font-size") ?? 16);
    const spec = { text, size, weight: Number(this.getAttribute("font-weight")) || 400, font: this.getAttribute("font-family") ?? undefined, italic: this.getAttribute("font-style") === "italic" };
    return text ? measureNow([measureSpec(spec)])[0].width : 0;
  }
  getTotalLength() {
    return pathLength(this.getAttribute("d") ?? "");
  }
  getBBox() {
    return { x: 0, y: 0, width: 0, height: 0 };
  }
  // Un <canvas> solo se crea para medir o como imagen vacía: no se pinta en él.
  getContext() {
    return { fillRect: nothing, clearRect: nothing, measureText: (text) => ({ width: String(text).length * 50 }) };
  }

  /** El elemento en texto; vacío si no se ve. En <defs> no van las imágenes y textos sueltos que solo eran para cargar y medir. */
  markup(parent = null) {
    if (this.style.display === "none") return "";
    if (parent?.tag === "defs" && !this.attributes.has("id") && /^(image|text|style|link)$/.test(this.tag)) return "";
    if (this.tag === "image" && !this.attributes.has("href")) return "";
    const at = [...this.attributes].filter(([k]) => k !== "class" && !k.startsWith("xmlns")).map(([k, v]) => ` ${k}="${quote(v)}"`);
    const look = Object.entries(LOOKS).filter(([k]) => this.style[k]).map(([k, name]) => `${name}:${this.style[k]}`);
    if (look.length) at.push(` style="${quote(look.join(";"))}"`);
    return `<${this.tag}${at.join("")}>${this.content()}</${this.tag}>`;
  }
  content() {
    return escape(this.text) + this.childNodes.map((c) => c.markup(this)).join("");
  }
}

/** Largo de un trazado con M, L, C y Z absolutos, que son los que escribe lottie-web. */
export function pathLength(d) {
  let [length, at, start] = [0, [0, 0], [0, 0]];
  const line = (to) => {
    length += Math.hypot(to[0] - at[0], to[1] - at[1]);
    at = to;
  };
  for (const [, cmd, raw] of d.matchAll(/([MLCZ])([^MLCZ]*)/gi)) {
    const n = raw.match(/-?(?:\d+\.?\d*|\.\d+)(?:e[-+]?\d+)?/gi)?.map(Number) ?? [];
    if (/z/i.test(cmd)) line(start);
    else if (/m/i.test(cmd)) at = start = [n[0], n[1]];
    else if (/l/i.test(cmd)) for (let i = 0; i + 1 < n.length; i += 2) line([n[i], n[i + 1]]);
    else {
      for (let i = 0; i + 5 < n.length; i += 6) {
        const [p, a, b, c] = [at, [n[i], n[i + 1]], [n[i + 2], n[i + 3]], [n[i + 4], n[i + 5]]];
        for (let k = 1; k <= 32; k++) {
          const [t, u] = [k / 32, 1 - k / 32];
          line([0, 1].map((j) => u ** 3 * p[j] + 3 * u * u * t * a[j] + 3 * u * t * t * b[j] + t ** 3 * c[j]));
        }
      }
    }
  }
  return length;
}

export function createDom() {
  const body = new Element("body");
  const document = {
    body,
    readyState: "complete",
    createElement: (tag) => new Element(tag),
    createElementNS: (_, tag) => new Element(tag),
    getElementsByClassName: () => [],
    getElementsByTagName: () => [],
    querySelectorAll: () => [],
    getElementById: () => null,
  };
  const navigator = { userAgent: "Mozilla/5.0 Chrome/140" };
  // Sin bucle de animación: cada fotograma se pide.
  const window = { document, navigator, location: { origin: "", pathname: "", href: "" }, devicePixelRatio: 1, requestAnimationFrame: () => 0, cancelAnimationFrame: nothing };
  return { document, navigator, window };
}
