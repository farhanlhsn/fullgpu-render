// @remotion/rough-notation: <Highlight>, <Underline>, <Box>... El suyo mide el elemento en el navegador; aquí el trazo se calcula al
// colocar la caja, con el roughjs (MIT) del proyecto. Los valores por defecto son los de su documentación, y los trazos, los que se
// ven en Remotion 4.0.552 (los tests llevan algunos).
import { createElement as h } from "./react.mjs";
import { timed } from "./remotion.mjs";
import { pathLength } from "./dom.mjs";

const SIDES = { left: 0, right: 0, top: 0, bottom: 0 };
const ROUGH = ["maxRandomnessOffset", "bowing", "preserveVertices", "curveFitting", "curveTightness", "curveStepCount"];

/** El generador de números de roughjs: uno por anotación, que comparten sus trazos. */
function random(seed) {
  let s = seed;
  return { next: () => ((2 ** 31 - 1) & (s = Math.imul(48271, s))) / 2 ** 31 };
}

const back = ([x1, y1, x2, y2], yes) => (yes ? [x2, y2, x1, y1] : [x1, y1, x2, y2]);
/** Líneas [x1, y1, x2, y2] de cada tipo sobre un elemento de w x h. `turns`: las pasadas, que van y vuelven; `pad`: su margen. */
const LINES = {
  underline: ({ w, h, pad, turns }) => turns.map((i) => back([0, h + pad.top, w, h + pad.top], i % 2)),
  strikeThrough: ({ w, h, turns }) => turns.map((i) => back([0, h / 2, w, h / 2], i % 2)),
  crossedOff: ({ w, h, turns }) => [[0, 0, w, h], [w, 0, 0, h]].flatMap((line) => turns.map((i) => back(line, i % 2))),
  box: ({ box: [x0, y0, x1, y1], turns }) => turns.flatMap(() => [[x0, y0, x1, y0], [x1, y0, x1, y1], [x1, y1, x0, y1], [x0, y1, x0, y0]]),
  bracket: ({ box: [x0, y0, x1, y1], props: { bracketLeft, bracketRight = true, bracketTop, bracketBottom } }) =>
    [bracketBottom && [x0, y1, x1, y1], bracketTop && [x0, y0, x1, y0], bracketLeft && [x0, y0, x0, y1], bracketRight && [x1, y0, x1, y1]].filter(Boolean),
};

/** Trazos [{ d, width }] de una anotación sobre un elemento de w x h. `rough`: el generador de roughjs. */
export function strokes(rough, kind, props, w, h) {
  const { seed = 1, roughness = kind === "highlight" ? 3 : 1.5, rtl = false, strokeWidth = kind === "box" ? 7 : 20, iterations = ["strikeThrough", "crossedOff", "bracket"].includes(kind) ? 1 : 2 } = props;
  const pad = { ...SIDES, ...props.padding };
  const box = [-pad.left, -pad.top, w + pad.right, h + pad.bottom];
  const own = Object.fromEntries(ROUGH.filter((k) => props[k] !== undefined).map((k) => [k, props[k]]));
  const options = (n) => ({ maxRandomnessOffset: 5, bowing: 1, ...own, roughness, disableMultiStroke: true, randomizer: random(n) });
  const d = (drawable) => drawable.sets[0].ops.map(({ op, data }) => (op === "move" ? `M${data[0]} ${data[1]}` : op === "lineTo" ? `L${data[0]} ${data[1]}` : `C${data[0]} ${data[1]}, ${data[2]} ${data[3]}, ${data[4]} ${data[5]}`)).join(" ");
  const [x0, y0, x1, y1] = box;
  const turns = Array.from({ length: iterations }, (_, i) => i + (rtl ? 1 : 0));
  if (kind === "circle") {
    const wide = props.box === "inside" ? 1 : Math.SQRT2;
    return turns.map((i) => ({ d: d(rough.ellipse((x0 + x1) / 2, (y0 + y1) / 2, (x1 - x0) * wide, (y1 - y0) * wide, options(seed + i))), width: strokeWidth }));
  }
  if (kind === "highlight") {
    const y = (y0 + y1) / 2;
    return turns.map((i) => ({ d: d(rough.line(...back([x0, y, x1, y], i % 2), options(seed + i))), width: y1 - y0 }));
  }
  const shared = options(seed);
  return LINES[kind]({ w, h, box, pad, turns, props }).map((line) => ({ d: d(rough.line(...line, shared)), width: strokeWidth }));
}

/** Los mismos, dibujados hasta `progress`: cada uno gasta la misma parte, uno detrás de otro. */
export function drawn(list, progress) {
  return list.flatMap(({ d, width }, i) => {
    const part = Math.min(1, Math.max(0, progress * list.length - i));
    if (part <= 0) return [];
    const length = pathLength(d);
    return [{ d, width, ...(part < 1 && { dash: [length * part, length + 1] }) }];
  });
}

/** Los componentes del paquete con el generador de roughjs. */
export function annotations(rough) {
  const make = (kind, displayName) => {
    const Annotation = (props) =>
      timed(props, ({ children, style, progress, disabled = false, color = "currentColor", ...rest }) => {
        const draw = (w, hh) => drawn(strokes(rough, kind, rest, w, hh), progress).map(({ d, width, dash }) => ({ type: "path", props: { d, fill: "none", stroke: color, strokeWidth: width, ...(dash && { strokeDasharray: dash.join(" ") }) }, children: [] }));
        const mark = !disabled && h("svg", { key: "mark", draw, style: { position: "absolute", top: 0, left: 0, width: "100%", height: "100%", overflow: "visible" } });
        const content = h("span", { key: "content", style: { display: "inline-block", position: "relative", whiteSpace: "pre", ...style } }, children);
        // Dos cajas: la de fuera se estira si es hija de un flex, y el dibujo mide lo que el contenido.
        const box = { display: "inline-block", position: "relative" };
        return h("span", { style: box }, h("span", { style: box }, kind === "highlight" ? [mark, content] : [content, mark]));
      });
    return Object.assign(Annotation, { displayName });
  };
  const names = { Highlight: "highlight", Underline: "underline", StrikeThrough: "strikeThrough", CrossedOff: "crossedOff", Box: "box", Bracket: "bracket", Circle: "circle" };
  return Object.fromEntries(Object.entries(names).map(([name, kind]) => [name, make(kind, name)]));
}
