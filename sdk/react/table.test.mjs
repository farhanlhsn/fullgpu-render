// Tests de las tablas. Las medidas de PAGES son las que da Chrome con el mismo HTML, con contenidos de tamaño fijo: el último test lo
// comprueba con uno de verdad si se dice cuál en FULLGPU_CHROME.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createElement as h } from "./react.mjs";
import { compile, composition } from "../compose.mjs";
import { renderFrame } from "./runtime.mjs";
import { layoutFrame, SUPPORTED_STYLE } from "./layout.mjs";
import { frameStyles } from "./styles.mjs";
import { CHROME, launchChrome } from "../../tools/chrome.mjs";

const CONFIG = { id: "T", width: 1280, height: 720, fps: 30, durationInFrames: 300 };
const measure = async (specs) => specs.map((s) => {
  const natural = s.text.length * s.fontSize * 0.5;
  const wraps = s.maxWidth != null && natural > s.maxWidth;
  return { width: wraps ? s.maxWidth : natural, lines: wraps ? Math.ceil(natural / Math.max(1, s.maxWidth)) : 1, normalLineHeight: s.fontSize * 1.25, baseline: s.fontSize };
});

/** Nodos del SDK de un elemento, en coordenadas de la página: { ...nodo, x, y, opacity }. */
async function draw(el, warnings = [], css = null) {
  const out = [];
  const walk = (nodes, x, y, o) => {
    for (const n of nodes) {
      if (n.type === "group") walk(n.children, x + (n.x ?? 0), y + (n.y ?? 0), o * (n.opacity ?? 1));
      else out.push({ ...n, x: x + n.x, y: y + n.y, opacity: o * (n.opacity ?? 1) });
    }
  };
  const root = h("div", { style: { position: "absolute", top: 0, left: 0, width: 1280, height: 720 } }, el);
  const warn = (m) => warnings.push(m);
  let host = renderFrame(root, { ...CONFIG, frame: 0 });
  if (css) ({ host } = await frameStyles({ css, width: 1280, height: 720, warn })(host));
  walk(await layoutFrame(host, { ...CONFIG, measure, warn }), 0, 0, 1);
  return out;
}

const round = (v) => Math.round(v * 100) / 100;
/** Sitio de lo que tiene cada color: { color: "x y ancho alto" } (varios, en una lista). */
async function places(el, warnings, css) {
  const out = {};
  for (const n of await draw(el, warnings, css)) {
    if (n.type !== "rect" || !n.color || n.color === "transparent") continue;
    const at = [n.x, n.y, n.width, n.height].map(round).join(" ");
    out[n.color] = out[n.color] ? [].concat(out[n.color], at) : at;
  }
  return out;
}

const box = (width, height, background) => h("div", { style: { width, height, background } });
const td = (style, ...kids) => h("td", { style }, ...kids);
const tr = (...kids) => h("tr", null, ...kids);
/** Tabla de una lista de filas, cada una una lista de celdas. */
const table = (style, ...rows) => h("table", { style }, h("tbody", null, ...rows.map((cells) => (Array.isArray(cells) ? tr(...cells) : cells))));
const div = (display, style, ...kids) => h("div", { style: { display, ...style } }, ...kids);


const bare = { padding: 0 };
const span = (props, color, w, t) => h("td", { ...props, style: { ...bare, background: color } }, box(w, t));
const joined = (...rows) => table({ borderCollapse: "collapse", background: "gold" }, ...rows);
const lined = (width, color, more) => td({ ...bare, border: `${width}px solid black`, background: color, ...more }, box(20, 20));
/** Cada página: qué es, un elemento y dónde queda lo que tiene cada color. */
const PAGES = [
  ["ancho automático: cada columna, lo que su contenido; las celdas, con su padding y sus huecos", () => table({ background: "gold" }, [td({ background: "red" }, box(50, 20, "tan")), td({ background: "blue" }, box(100, 30))], [td({ background: "lime" }, box(33, 20)), td({ background: "pink" }, box(10, 10, "navy"))]), { gold: "0 0 160 60", red: "2 2 52 32", tan: "3 8 50 20", blue: "56 2 102 32", lime: "2 36 52 22", pink: "56 36 102 22", navy: "57 42 10 10" }],
  ["lo que sobra de ancho y de alto se reparte según lo que mide cada columna y cada fila", () => table({ width: 500, height: 200, background: "gold" }, [td({ background: "red" }, box(50, 20)), td({ background: "blue" }, box(100, 30))], [td({ background: "lime" }, box(33, 20)), td({}, box(10, 10, "navy"))]), { gold: "0 0 500 200", red: "2 2 167 115", blue: "171 2 327 115", lime: "2 119 167 79", navy: "172 153 10 10" }],
  ["los px no crecen si otra columna puede, y los % salen del ancho sin los huecos", () => table({ width: 420, borderSpacing: 5, background: "gold" }, [td({ width: 80, background: "red" }), td({ width: "25%", background: "blue" }), td({ background: "lime" }, box(10, 10)), td({ background: "pink" }, box(30, 10))]), { gold: "0 0 420 22", red: "5 5 80 12", blue: "90 5 99 12", lime: "194 5 59 12", pink: "258 5 157 12" }],
  ["sin ancho, un % ensancha la tabla", () => table({ background: "gold" }, [td({ width: "20%", background: "red" }, box(38, 10)), td({ background: "blue" }, box(60, 10))]), { gold: "0 0 206 16", red: "2 2 40 12", blue: "44 2 160 12" }],
  ["min-width y max-width de una celda, y una tabla que no baja de lo que lleva dentro", () => table({ width: 60, maxWidth: 40, background: "gold" }, [td({ minWidth: 70, background: "red" }), td({ maxWidth: 30, background: "blue" }, box(50, 10))]), { gold: "0 0 106 16", red: "2 2 70 12", blue: "74 2 30 12" }],
  ["colSpan y rowSpan", () => table({ borderSpacing: 4, background: "gold" }, [span({ colSpan: 2 }, "red", 100, 20), span({ rowSpan: 2 }, "blue", 30, 90)], [span({}, "lime", 20, 20), span({}, "pink", 40, 20)], [span({ colSpan: 3 }, "tan", 200, 10)]), { gold: "0 0 208 112", red: "4 4 150 43", blue: "158 4 46 90", lime: "4 51 49 43", pink: "57 51 97 43", tan: "4 98 200 10" }],
  ["un colSpan con px ensancha las columnas que ya decían los suyos, y uno que se sale de la tabla no le quita el turno a los de antes", () => h("div", null, table({ background: "gold" }, [td({ width: 100, background: "red" }), td({ width: 50, background: "blue" })], [h("td", { colSpan: 2, style: { width: 300 } })]), table({ width: 400, background: "lime" }, [h("td", { colSpan: 3 }, box(60, 10)), td({}, box(20, 10)), td({}, box(30, 10)), h("td", { colSpan: 3, style: { background: "pink" } }, box(25, 10))], [td({}, box(66, 10)), td({ background: "tan" }, box(71, 10)), td({}, box(67, 10)), h("td", { colSpan: 3 }, box(180, 10))])), { gold: "0 0 304 10", red: "2 2 199 2", blue: "203 2 99 2", lime: "0 10 429 30", pink: "400 12 27 12", tan: "72 26 73 12" }],
  ["lo que lleva dentro un colSpan sin ancho no ensancha una columna en px si otra puede", () => table({ width: 600, background: "gold" }, [td({ width: "40%", background: "red" }, box(60, 10)), td({ width: 20, background: "blue" }, box(40, 10)), td({ background: "lime" }, box(30, 10))], [h("td", { colSpan: 2 }, div("flex", { flexWrap: "wrap" }, ...Array.from({ length: 10 }, () => box(50, 10)))), td({}, box(10, 10))]), { gold: "0 0 600 40", red: "2 2 237 12", blue: "241 2 42 12", lime: "285 2 313 12" }],
  ["una columna que solo existe por un colSpan no cuenta", () => table({ width: 200, background: "gold" }, [span({ colSpan: 3 }, "red", 10, 10)], [span({}, "blue", 10, 10), span({}, "lime", 30, 10)]), { gold: "0 0 200 26", red: "2 2 196 10", blue: "2 14 49 10", lime: "53 14 145 10" }],
  ["table-layout: fixed: mandan las columnas y la primera fila, y el contenido se sale", () => h("table", { style: { tableLayout: "fixed", width: 400, borderSpacing: 0, background: "gold" } }, h("colgroup", null, h("col", { style: { width: 50 } }), h("col", { style: { width: "20%" } })), h("tbody", null, tr(td({ ...bare, background: "red" }, box(90, 10)), td({ ...bare, background: "blue" }), td({ ...bare, width: 100, background: "lime" }), td({ ...bare, background: "pink" })), tr(td({ width: 300 })))), { gold: "0 0 400 12", red: "0 0 50 10", blue: "50 0 80 10", lime: "130 0 100 10", pink: "230 0 170 10" }],
  ["filas con alto en px y en %, y celdas con el suyo", () => table({ height: 300, borderSpacing: 0, background: "gold" }, h("tr", { style: { height: 40 } }, td({ ...bare, background: "red" }, box(10, 10))), h("tr", { style: { height: "50%" } }, td({ ...bare, background: "blue" }, box(10, 10))), [td({ ...bare, height: 30, background: "lime" }, box(10, 10))], [td({ ...bare, background: "pink" }, box(10, 10))]), { gold: "0 0 10 300", red: "0 0 10 40", blue: "0 40 10 150", lime: "0 190 10 30", pink: "0 220 10 80" }],
  ["cabecera arriba y pie abajo, estén donde estén; si sobra alto, es para el cuerpo", () => h("table", { style: { height: 200, borderSpacing: 0, background: "gold" } }, h("tfoot", null, tr(td({ ...bare, background: "red" }, box(20, 20)))), h("tbody", null, tr(td({ ...bare, background: "blue" }, box(20, 10)))), h("thead", null, tr(td({ ...bare, background: "lime" }, box(20, 30))))), { gold: "0 0 20 200", lime: "0 0 20 30", blue: "0 30 20 150", red: "0 180 20 20" }],
  ["vertical-align: arriba, en medio, abajo y en la línea base", () => table({ borderSpacing: 0, background: "gold" }, [td({ ...bare, height: 80, verticalAlign: "top" }, box(10, 10, "red")), td(bare, box(10, 10, "blue")), td({ ...bare, verticalAlign: "bottom" }, box(10, 10, "lime")), td({ ...bare, verticalAlign: "baseline" }, box(10, 10, "pink")), td({ ...bare, verticalAlign: "baseline", paddingTop: 30 }, box(10, 10, "tan"))]), { gold: "0 0 50 80", red: "0 0 10 10", blue: "10 35 10 10", lime: "20 70 10 10", pink: "30 30 10 10", tan: "40 30 10 10" }],
  ["un alto en % de dentro sale de la celda si ella o la tabla dicen el suyo", () => table({ height: 100, borderSpacing: 0 }, [td({ ...bare, background: "gold" }, h("div", { style: { width: 20, height: "50%", background: "red" } })), td({ ...bare, verticalAlign: "bottom" }, h("div", { style: { width: 20, height: "25%", background: "blue" } }))]), { gold: "0 0 20 100", red: "0 25 20 50", blue: "20 75 20 25" }],
  ["la leyenda ensancha la tabla, va encima o debajo y no cuenta en el alto ni en el fondo", () => h("table", { style: { height: 60, margin: 10, border: "3px solid black", background: "gold" } }, h("caption", { style: { margin: 5, background: "red" } }, box(90, 10, "tan")), h("caption", { style: { captionSide: "bottom", background: "blue" } }, box(20, 20)), h("tbody", null, tr(td({ background: "lime" }, box(20, 20))))), { red: "15 15 90 10", tan: "15 15 90 10", blue: "10 90 100 20", gold: "10 30 100 60", lime: "15 35 90 50" }],
  ["una leyenda larga mide de alto lo que con el ancho que acaba teniendo la tabla", () => h("table", { style: { width: 60, background: "gold" } }, h("caption", null, div("flex", { flexWrap: "wrap", background: "red" }, box(40, 10), box(40, 10), box(40, 10), box(40, 10))), h("tbody", null, tr(td({ background: "blue" }, box(196, 20))))), { red: "0 0 202 10", gold: "0 10 202 26", blue: "2 12 198 22" }],
  ["bordes fundidos: la mitad para cada celda, y gana el más ancho", () => joined([lined(2, "red"), lined(10, "blue")], [lined(6, "lime"), lined(4, "pink")]), { gold: "0 0 64 65", red: "3 5 26 30", blue: "29 5 30 30", lime: "3 35 26 27", pink: "29 35 30 27", black: ["2 4 22 2", "24 0 40 10", "0 32 24 6", "24 30 40 10", "0 59 32 6", "32 60 29 4", "2 4 2 28", "0 32 6 33", "24 0 10 40", "26 40 6 25", "54 0 10 40", "57 40 4 24"] }],
  ["bordes fundidos: una fila marcada a la izquierda deja también sitio en la segunda columna, como en Chrome", () => h("div", null, joined([td(bare, box(20, 20, "red")), td(bare, box(20, 20)), td(bare, box(20, 20, "blue"))], [td({ ...bare, borderLeft: "8px solid lime" }, box(20, 20)), td(bare, box(20, 20)), td(bare, box(20, 20))]), joined([td(bare, box(20, 20, "pink")), td(bare, box(20, 20)), td({ ...bare, borderBottom: "2px solid tan" }, box(20, 20, "navy"))], [td({ ...bare, borderLeft: "8px solid tan" }, box(20, 20)), td(bare, box(20, 20)), td(bare, box(20, 20))])), { gold: ["0 0 72 40", "0 40 68 42"], red: "4 0 20 20", blue: "52 0 20 20", lime: "0 20 8 20", pink: "4 41 20 20", navy: "48 40 20 20", tan: ["48 60 20 2", "0 61 8 21"] }],
  ["bordes fundidos de filas y columnas, que solo valen así; hidden los quita", () => h("table", { style: { borderCollapse: "collapse", padding: 20, background: "gold" } }, h("colgroup", null, h("col", { style: { borderLeft: "8px solid black" } }), h("col")), h("tbody", null, h("tr", { style: { borderBottom: "4px solid black" } }, td({ ...bare, background: "red" }, box(20, 20)), td({ ...bare, borderBottom: "hidden", background: "blue" }, box(20, 20))), tr(td({ ...bare, background: "lime" }, box(20, 20)), td({ ...bare, background: "pink" }, box(20, 20))))), { gold: "0 0 48 44", red: "4 0 24 22", blue: "28 0 20 22", lime: "4 22 24 22", pink: "28 22 20 22", black: ["8 20 20 4", "0 0 8 44"] }],
  ["una table-cell suelta centra en vertical, y las seguidas van juntas", () => h("div", { style: { width: 300, background: "gold" } }, div("table-cell", { width: 120, height: 90, verticalAlign: "middle", background: "red" }, box(40, 20, "tan")), div("table-cell", { background: "blue" }, box(30, 20)), h("div", { style: { height: 10, background: "lime" } })), { gold: "0 0 300 100", red: "0 0 120 90", tan: "0 35 40 20", blue: "120 0 30 90", lime: "0 90 300 10" }],
  ["lo mismo con display: table, y con las cajas que faltan", () => div("table", { width: 200, background: "gold" }, div("table-cell", { background: "red" }, box(20, 20)), div("table-row", {}, div("table-cell", { background: "blue" }, box(30, 10)), div("table-cell", { background: "lime" }, box(30, 10))), box(50, 15, "pink")), { gold: "0 0 200 45", red: "0 0 125 20", blue: "0 20 125 10", lime: "125 20 75 10", pink: "0 30 50 15" }],
  ["en un bloque mide lo que su contenido y los márgenes la centran; en flex y en una rejilla se estira", () => h("div", { style: { width: 300 } }, table({ margin: "0 auto", background: "red" }, [td({}, box(20, 20))]), h("div", { style: { display: "flex", height: 50 } }, table({ background: "blue" }, [td({}, box(20, 20))]), table({ flex: 1, background: "lime" }, [td({}, box(20, 20))])), h("div", { style: { display: "grid", gridTemplateColumns: "100px 1fr" } }, table({ background: "pink" }, [td({}, box(20, 20))]))), { red: "137 0 26 26", blue: "0 26 26 50", lime: "26 26 274 50", pink: "0 76 100 26" }],
  ["fuera del flujo no se estira entre sus lados, y los márgenes la centran", () => table({ position: "absolute", inset: 0, margin: "auto", background: "red" }, [td({}, box(98, 48))]), { red: "588 333 104 54" }],
  ["los atributos de HTML", () => h("table", { border: 2, cellPadding: 10, cellSpacing: 5, width: "300", align: "center", bgcolor: "gold" }, h("tbody", null, h("tr", { valign: "top", align: "right" }, h("td", { width: 100, bgcolor: "red" }, box(20, 20, "tan")), h("td", { height: 80, bgcolor: "blue" }, box(20, 20))))), { gold: "490 0 300 94", red: "497 7 100 80", tan: "566 18 20 20", blue: "602 7 181 80" }],
  ["una tabla dentro de una celda, y una imagen en % que cede", () => table({ width: 300, borderSpacing: 0 }, [td({ ...bare, background: "gold" }, table({ width: "100%", height: 40, background: "red" }, [td({ background: "blue" }, box(20, 20))])), td({ ...bare, background: "lime" }, div("flex", { gap: 10 }, box(20, 20), box(20, 20, "pink")))]), { gold: "0 0 103 40", red: "0 0 103 40", blue: "2 2 99 36", lime: "103 0 197 40", pink: "133 10 20 20" }],
];

for (const [name, el, expected] of PAGES) {
  test(name, async () => {
    const warnings = [];
    assert.deepEqual(await places(el(), warnings), expected);
    assert.deepEqual(warnings, []);
  });
}

/** Colores de lo que se pinta, de abajo arriba. */
const order = async (el) => (await draw(el)).filter((n) => n.type === "rect" && n.color !== "transparent").map((n) => n.color);

test("las capas: tabla, grupo de columnas, columna, grupo, fila y celda, y solo donde hay celdas", async () => {
  const el = h("table", { style: { background: "red", borderSpacing: 10 } }, h("colgroup", { style: { background: "orange" } }, h("col", { style: { background: "gold" } }), h("col")),
    h("tbody", { style: { background: "lime" } }, h("tr", { style: { background: "blue" } }, td({ ...bare, background: "pink" }, box(20, 20)), td(bare, box(20, 20)))));
  assert.deepEqual(await order(el), ["red", "orange", "orange", "gold", "lime", "lime", "blue", "blue", "pink"]);
  const at = await places(el);
  assert.deepEqual([at.gold, at.blue], ["10 10 20 20", ["10 10 20 20", "40 10 20 20"]]);
});

test("el degradado de una fila va de punta a punta de la fila, y sin huecos es un solo rectángulo", async () => {
  const row = (gap) => h("table", { style: { borderSpacing: gap } }, h("tbody", null, h("tr", { style: { background: "linear-gradient(90deg, red, blue)" } }, td(bare, box(20, 20)), td(bare, box(20, 20)))));
  const apart = (await draw(row(10))).filter((n) => n.gradient);
  assert.deepEqual(apart.map((n) => [n.x, n.width, n.tile.x, n.tile.width]), [[10, 20, 0, 50], [40, 20, -30, 50]]);
  const [one, ...rest] = (await draw(row(0))).filter((n) => n.gradient);
  assert.deepEqual([one.x, one.width, rest.length], [0, 40, 0]);
});

test("las esquinas redondas de una celda recortan también lo que hay detrás: filas, grupos y columnas", async () => {
  const row = (style, collapse) => h("table", { style: { borderCollapse: collapse, borderSpacing: 0 } }, h("colgroup", null, h("col", { style: { background: "gold" } }), h("col")), h("tbody", null, h("tr", { style: { background: "red" } }, td({ ...bare, borderRadius: "8px 0 0 8px" }, box(20, 20)), td(bare, box(20, 20)), td({ ...bare, ...style }, box(20, 20)))));
  const seen = async (...a) => (await draw(row(...a))).filter((n) => /^(red|gold)$/.test(n.color)).map((n) => [n.color, n.x, n.width, n.radius]);
  const left = [[8, 8], [0, 0], [0, 0], [8, 8]];
  for (const collapse of ["separate", "collapse"]) {
    assert.deepEqual(await seen({}, collapse), [["gold", 0, 20, left], ["red", 0, 20, left], ["red", 20, 40, 0]]);
    assert.deepEqual((await seen({ borderRadius: 30 }, collapse)).slice(-2), [["red", 20, 20, 0], ["red", 40, 20, 10]]);
  }
});

test("una fila con opacity y transform se lleva su fondo y sus celdas, y deja en su sitio a las demás", async () => {
  const row = (style, a, b) => h("tr", { style: { background: a, ...style } }, td({ ...bare, background: b }, box(20, 20)), td(bare, box(20, 20)));
  const nodes = await layoutFrame(renderFrame(h("table", { style: { borderSpacing: 0 } }, h("tbody", null, row({}, "red", "tan"), row({ opacity: 0.5, transform: "translateX(30px)" }, "blue", "navy"))), { ...CONFIG, frame: 0 }), { ...CONFIG, measure });
  const find = (list, want) => list.flatMap((n) => (want(n) ? [n] : find(n.children ?? [], want)));
  const [faded, ...others] = find(nodes, (n) => n.opacity === 0.5);
  assert.equal(others.length, 0);
  assert.deepEqual(find([faded], (n) => n.type === "rect" && n.color !== "transparent").map((n) => n.color), ["blue", "navy"]);
  assert.match(JSON.stringify(faded), /30/);
  assert.deepEqual(find(nodes, (n) => n.color === "red").length, 1);
});

test("los bordes fundidos van encima de las celdas, y una fila que se mueve, encima de ellos y sin pisarlos", async () => {
  const el = (style) => h("table", { style: { borderCollapse: "collapse" } }, h("tbody", null, tr(lined(4, "red")), h("tr", { style }, lined(4, "blue"))));
  const still = await order(el({}));
  assert.deepEqual([still.slice(0, 2), new Set(still.slice(2))], [["red", "blue"], new Set(["black"])]);
  const moved = await order(el({ opacity: 0.5 }));
  assert.deepEqual([moved[0], moved.at(-1)], ["red", "blue"]);
});

test("un borde fundido discontinuo o doble conserva su estilo, y en las esquinas pasa el más ancho", async () => {
  const cell = (border) => td({ ...bare, border }, box(20, 20));
  const lines = (await draw(table({ borderCollapse: "collapse" }, [cell("4px dashed red"), cell("8px double blue")]))).filter((n) => n.border);
  assert.deepEqual([...new Set(lines.map((n) => `${n.border.color} ${[n.border.style].flat().find((s) => s !== "solid")}`))].sort(), ["blue double", "red dashed"]);
  const at = await places(joined([lined(2, "red"), lined(10, "blue")]));
  assert.ok(at.black.includes("22 0 40 10"), at.black.join(", "));
});

test("con leyenda, overflow: hidden recorta la tabla entera por dentro de su borde, y el borde queda fuera", async () => {
  const cuts = async (style) => {
    const said = {};
    const walk = (nodes, x, y, cut) => {
      for (const n of nodes) {
        const at = [x + (n.x ?? 0), y + (n.y ?? 0)];
        if (n.type === "group") walk(n.children, ...at, n.clip ? [at[0] + n.clip.x, at[1] + n.clip.y, n.clip.width, n.clip.height, n.clip.radius].map((v) => (typeof v === "number" ? round(v) : v)) : cut);
        else if (n.border || n.color === "gold") said.box = cut;
        else if (n.color) said[n.color] = cut;
      }
    };
    const el = h("table", { style: { borderSpacing: 0, background: "gold", ...style } }, h("caption", null, div("flex", { height: 20, background: "red" })), h("tbody", null, h("tr", null, h("td", { style: { padding: 0, background: "blue", width: 100, height: 40 } }))));
    walk(await layoutFrame(renderFrame(h("div", { style: { position: "absolute", top: 0, left: 0, width: 1280, height: 720 } }, el), { ...CONFIG, frame: 0 }), { ...CONFIG, measure, warn: assert.fail }), 0, 0, null);
    return said;
  };
  const style = { overflow: "hidden", borderRadius: 10 };
  const all = [0, 0, 100, 60, 10];
  assert.deepEqual(await cuts(style), { red: all, blue: all, box: null });
  const inner = [4, 4, 100, 60, 6];
  assert.deepEqual(await cuts({ ...style, border: "4px solid black" }), { red: inner, blue: inner, box: null });
  assert.deepEqual(await cuts({ ...style, border: "4px solid black", captionSide: "bottom" }), { red: inner, blue: inner, box: null });
  assert.deepEqual(await cuts({ borderRadius: 10 }), { red: null, blue: null, box: null });
});

test("con esquinas redondas y overflow: hidden, se recorta por el borde de la tabla", async () => {
  const [clip] = (await layoutFrame(renderFrame(h("div", null, table({ borderCollapse: "collapse", borderRadius: 12, overflow: "hidden", background: "gold" }, [lined(4, "red")])), { ...CONFIG, frame: 0 }), { ...CONFIG, measure })).flatMap(function deep(n) { return n.clip ? [n.clip] : (n.children ?? []).flatMap(deep); });
  assert.deepEqual([clip.x ?? 0, clip.y ?? 0, clip.width, clip.height, clip.radius], [0, 0, 28, 28, 12]);
});

test("empty-cells: hide no pinta las celdas vacías, y una fila con visibility: collapse no ocupa", async () => {
  assert.deepEqual(await order(table({ emptyCells: "hide" }, [td({ width: 20, background: "red" }), td({ background: "blue" }, box(5, 5))])), ["blue"]);
  const at = await places(h("table", { style: { borderSpacing: 0 } }, h("tbody", null, h("tr", { style: { visibility: "collapse" } }, td(bare, box(20, 20, "red"))), tr(td({ ...bare, background: "blue" }, box(20, 20))))));
  assert.deepEqual([at.red, at.blue], [undefined, "0 0 20 20"]);
});

test("un <th> va en negrita y centrado, si nadie de fuera ha dicho cómo se alinea", async () => {
  const text = async (outer, own) => (await draw(h("div", { style: outer }, h("table", { style: { width: 300 } }, h("tbody", null, h("tr", null, h("th", { style: own }, "ab"))))))).find((n) => n.type === "text");
  const x = async (...a) => Math.round((await text(...a)).x);
  assert.equal((await text({}, {})).weight, 700);
  assert.deepEqual([await x({}, {}), await x({ textAlign: "right" }, {}), await x({}, { textAlign: "left" })], [150, 289, 11]);
});

test("las hojas de estilos llegan a cada parte, por clase, por etiqueta y por orden", async () => {
  const css = `table { border-collapse: collapse; background: gold } td { padding: 4px 10px } tr:nth-child(even) { background: red } td.wide { width: 100px } th, td { border-bottom: 2px solid blue }
    .t { display: table; border-spacing: 6px } .t > * { display: table-cell; background: lime }`;
  const el = h("div", null, h("table", null, h("tbody", null, h("tr", null, h("td", { className: "wide" }, box(10, 10)), h("td", null, box(10, 10))), h("tr", null, h("td", null, box(10, 10)), h("td", null, box(10, 10))))), h("div", { className: "t" }, box(10, 10), box(20, 10)));
  const warnings = [];
  const at = await places(el, warnings, css);
  assert.deepEqual([at.gold, at.red, at.lime], ["0 0 130 40", "0 19 130 20", ["6 46 10 10", "22 46 20 10"]]);
  assert.ok(at.blue.length >= 2);
  assert.deepEqual(warnings, []);
});

test("lo que no se sabe hacer avisa", async () => {
  const warnings = [];
  await draw(h("table", null, h("colgroup", null, h("col", { style: { visibility: "collapse" } })), h("tbody", null, tr(td({}, "a")))), warnings);
  await draw(h("table", { rules: "all", frame: "box", align: "right" }, h("tbody", null, tr(td({}, "a")))), warnings);
  for (const what of [/visibility: collapse on a column/, /rules="all" on a table/, /frame="box" on a table/, /align="right" on a table/]) assert.match(warnings.join("\n"), what);
});

test("ningún valor de estilo ni de atributo para el render ni deja números imposibles", async () => {
  const junk = [0, "garbage", "none", -5, NaN, Infinity, "10%", "calc(1px + 5%)", "calc(1px +", ",,,", "a b c", "1e999px", true, {}, "table-row", "inherit"];
  const check = async (el, what) => {
    const nodes = await layoutFrame(renderFrame(el, { ...CONFIG, frame: 0 }), { ...CONFIG, measure });
    const { frames, scene } = await compile(composition({ width: 640, height: 360, fps: 30, durationInFrames: 1 }, () => nodes), { probe: async () => ({ w: 10, h: 10 }) });
    assert.ok(!/null/.test(JSON.stringify([frames, scene.texts])), what);
  };
  const page = (parts, attributes) => {
    const at = (type) => ({ ...attributes, style: parts.includes(type) ? attributes.style : {} });
    return h("table", at("table"), h("caption", at("caption"), "a"), h("colgroup", at("colgroup"), h("col", at("col"))), h("tbody", at("tbody"), h("tr", at("tr"), h("td", at("td"), "a ", h("b", null, "x")), h("th", at("th"), box(10, 10)))));
  };
  for (const v of junk) {
    for (const [i, k] of [...SUPPORTED_STYLE].entries()) {
      const collapse = i % 2 ? "separate" : "collapse";
      await check(page(["table"], { style: { borderCollapse: collapse, [k]: v } }), `table ${k}: ${v}`);
      await check(page(["tr", "tbody", "col"], { style: { borderCollapse: collapse, [k]: v } }), `tr ${k}: ${v}`);
      await check(page(["td", "th", "caption"], { style: { borderCollapse: collapse, [k]: v } }), `td ${k}: ${v}`);
    }
    await check(page([], { colSpan: v, rowSpan: v, span: v, width: v, height: v, align: v, valign: v, bgcolor: v, border: v, cellPadding: v, cellSpacing: v }), `atributos: ${v}`);
  }
});

/** El HTML de un elemento, con su color en data-c. */
function html({ type, props: { children, style = {}, ...attributes } }) {
  const css = Object.entries(style).map(([k, v]) => `${k.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`)}: ${typeof v === "number" && k !== "flex" ? `${v}px` : v}`).join("; ");
  const all = { ...attributes, style: css, "data-c": style.background ?? attributes.bgcolor ?? "" };
  return `<${type} ${Object.entries(all).map(([k, v]) => `${k}="${v}"`).join(" ")}>${[children].flat(Infinity).filter((c) => c?.type).map(html).join("")}</${type}>`;
}

test("las medidas de estas páginas son las de Chrome", { skip: !CHROME && "necesita FULLGPU_CHROME", timeout: 60000 }, async () => {
  const chrome = await launchChrome();
  try {
    const page = await chrome.open(`data:text/html,${encodeURIComponent("<!DOCTYPE html><style>* { box-sizing: border-box } body { margin: 0 }</style><body>")}`, { width: 1280, height: 720 });
    for (const [name, el, expected] of PAGES) {
      const seen = await page.evaluate(`(document.body.innerHTML = ${JSON.stringify(html(h("div", { style: { position: "absolute", top: 0, left: 0, width: 1280, height: 720 } }, el())))}, [...document.querySelectorAll("[data-c]")].filter((e) => e.dataset.c && !(e.tagName === "TABLE" && e.caption)).map((e) => {
        const r = e.getBoundingClientRect();
        const [x, y, right, bottom] = [r.left, r.top, r.right, r.bottom].map((v) => Math.round(v));
        return [e.dataset.c, [x, y, right - x, bottom - y].join(" ")];
      }))`);
      const known = Object.entries(expected).flatMap(([c, at]) => [at].flat().map((v) => `${c} ${v}`));
      for (const [color, at] of seen) assert.ok(known.includes(`${color} ${at}`), `${name}: ${color} ${at} no está en ${known.join(", ")}`);
    }
  } finally {
    await chrome.close();
  }
});
