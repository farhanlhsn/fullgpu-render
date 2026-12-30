// El panel de los scopes: los del fotograma que se ve, con las cuentas y los dibujos de scope.js.
import { h } from "./dom.js";
import { SCOPES, countOf, draw, levelsOf, marksOf } from "./scope.js";

const SVG = "http://www.w3.org/2000/svg";
const NAMES = { waveform: "Waveform", parade: "Parade", vectorscope: "Vectorscope", histogram: "Histogram" };
const WHAT = {
  waveform: "How bright each part of the frame is, from left to right",
  parade: "The same for red, green and blue. In something grey the three have the same height",
  vectorscope: "Which colors there are and how strong. The slanted line is the tone of the skin",
  histogram: "How much there is of each level",
};
const MOST = 250_000; // píxeles que se miran
const EVERY = 80; // ms entre dos, como poco

/** Las marcas de un scope, que se estiran con él; los números van aparte para que no se deformen. */
function marks(kind) {
  const { lines, labels, boxes } = marksOf(kind);
  const svg = document.createElementNS(SVG, "svg");
  svg.setAttribute("viewBox", "0 0 1 1");
  svg.setAttribute("preserveAspectRatio", "none");
  svg.setAttribute("aria-hidden", "true");
  const path = document.createElementNS(SVG, "path");
  path.setAttribute("d", [...lines.map(([a, b, c, d]) => `M${a} ${b}L${c} ${d}`), ...boxes.map((b) => `M${b.x - b.size / 2} ${b.y - b.size / 2}h${b.size}v${b.size}h${-b.size}z`)].join(""));
  svg.append(path);
  const at = (x, y, text, center) => {
    const el = h("span", { class: center ? "mid" : null }, text);
    Object.assign(el.style, { left: `${100 * x}%`, top: `${100 * y}%` }); // el atributo `style` lo prohíbe la página (CSP)
    return el;
  };
  return [svg, ...boxes.map((b) => at(b.x, b.y + (b.y < 0.5 ? -1 : 1) * (b.size / 2 + 0.05), b.text, true)), ...labels.filter((l) => kind === "histogram" ? l.x < 1 : l.y > 0).map((l) => at(l.x, l.y, l.text))];
}

export function createScopes(pane) {
  const canvases = SCOPES.map((kind) => h("canvas", { width: 2, height: 2, role: "img", "aria-label": NAMES[kind] }));
  const numbers = h("p", { class: "dim" });
  pane.replaceChildren(...SCOPES.map((kind, i) => h("figure", { class: `scope ${kind}`, title: WHAT[kind] }, h("figcaption", {}, NAMES[kind]), h("div", {}, canvases[i], marks(kind)))), numbers);
  let last = null; // lo último que se ha visto
  let drawn = 0;
  let timer = null;

  function paint() {
    timer = null;
    drawn = performance.now();
    const counts = countOf(last.data, last.width, last.height, { columns: 360, most: MOST });
    SCOPES.forEach((kind, i) => {
      const { data, width, height } = draw(kind, counts);
      if (canvases[i].width !== width || canvases[i].height !== height) Object.assign(canvases[i], { width, height });
      canvases[i].getContext("2d").putImageData(new ImageData(data, width, height), 0, 0);
    });
    const l = levelsOf(counts);
    numbers.textContent = `From ${l.luma.black} to ${l.luma.white} %, ${l.luma.middle} % in the middle. Pure white: ${l.clipped} %, pure black: ${l.crushed} %.`;
  }
  const due = () => {
    if (last && !pane.hidden && timer == null) timer = setTimeout(paint, Math.max(0, drawn + EVERY - performance.now()));
  };
  return {
    /** El fotograma que se acaba de enseñar: { data (RGBA), width, height }. */
    show(frame) {
      last = frame;
      due();
    },
    /** Se ha abierto el panel. */
    open: due,
  };
}
