// Tests de la rejilla: sola, con elementos que dicen sus medidas, y con Yoga y textos.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createElement as h } from "./react.mjs";
import { renderFrame } from "./runtime.mjs";
import { layoutFrame } from "./layout.mjs";
import { parse, solve } from "./grid.mjs";

/** Celdas "x y ancho alto" de unos elementos ({ style, min, max, tall }) en una rejilla con ese estilo. */
function cells(style, items, box = {}, keep = {}) {
  const warnings = [];
  const spec = parse(style, items.map((it) => it.style ?? {}), {}, (m) => warnings.push(m));
  const ask = {
    width: (i) => ({ minimum: items[i].min ?? 0, min: items[i].min ?? 0, max: items[i].max ?? items[i].min ?? 0 }),
    height: (i) => ({ minimum: items[i].tall ?? 0, min: items[i].tall ?? 0, max: items[i].tall ?? 0 }),
  };
  const out = solve(spec, { width: null, height: null, ...box }, ask, keep);
  const r = (v) => Math.round(v * 100) / 100;
  return { size: [out.width, out.height].map(r), cells: out.cells.map((c) => [c.x, c.y, c.width, c.height].map(r).join(" ")), warnings };
}
const n = (count, more = {}) => Array.from({ length: count }, () => ({ min: 10, max: 30, tall: 20, ...more }));
const at = (style, more = {}) => ({ min: 10, max: 30, tall: 20, ...more, style });

test("px, %, fr y huecos", () => {
  assert.deepEqual(cells({ gridTemplateColumns: "1fr 2fr 100px", gap: 10 }, n(4), { width: 400, height: 150 }).cells, ["0 0 93.33 70", "103.33 0 186.67 70", "300 0 100 70", "0 80 93.33 70"]);
  assert.deepEqual(cells({ gridTemplateColumns: "25% 1fr", rowGap: 5, columnGap: 20 }, n(3), { width: 400 }).cells, ["0 0 100 20", "120 0 280 20", "0 25 100 20"]);
  assert.deepEqual(cells({ gridTemplateColumns: "0.25fr 0.25fr" }, n(2), { width: 400 }).cells, ["0 0 100 20", "100 0 100 20"], "menos de un fr en total no llena");
});

test("un fr no baja de lo que exige su contenido", () => {
  assert.deepEqual(cells({ gridTemplateColumns: "1fr 1fr" }, [at({}, { min: 150 }), at({})], { width: 200 }).cells, ["0 0 150 20", "150 0 50 20"]);
  assert.deepEqual(cells({ gridTemplateColumns: "minmax(0, 1fr) minmax(0, 1fr)" }, [at({}, { min: 150 }), at({})], { width: 200 }).cells, ["0 0 100 20", "100 0 100 20"]);
});

test("auto, min-content, max-content, minmax y fit-content", () => {
  const c = (gridTemplateColumns, width = 400) => cells({ gridTemplateColumns }, n(3), { width }).cells.map((v) => Number(v.split(" ")[2]));
  assert.deepEqual(c("min-content max-content 1fr"), [10, 30, 360]);
  assert.deepEqual(c("auto auto auto"), [133.33, 133.33, 133.33], "lo que sobra se reparte");
  assert.deepEqual(c("auto 100px auto"), [150, 100, 150]);
  assert.deepEqual(c("auto auto auto", 60), [20, 20, 20], "si falta sitio, entre el mínimo y el máximo");
  assert.deepEqual(c("minmax(60px, 120px) minmax(100px, 1fr) 20%"), [120, 200, 80]);
  assert.deepEqual(c("minmax(50px, 20px) 1fr 1fr"), [50, 175, 175], "el mínimo manda");
  assert.deepEqual(c("fit-content(20px) fit-content(200px) 1fr"), [20, 30, 350]);
});

test("un elemento en varias pistas reparte lo que le falta", () => {
  assert.deepEqual(cells({ gridTemplateColumns: "auto auto" }, [at({}, { max: 10 }), at({}, { max: 40 }), at({ gridColumn: "span 2" }, { min: 90, max: 90 })]).cells, ["0 0 30 20", "30 0 60 20", "0 20 90 20"]);
  assert.deepEqual(cells({ gridTemplateColumns: "50px auto" }, [at({ gridColumn: "1 / 3" }, { min: 90, max: 90 })]).size, [90, 20]);
  assert.deepEqual(cells({ gridAutoRows: "auto", gridTemplateColumns: "1fr 1fr" }, [at({ gridRow: "span 2" }, { tall: 100 }), at({}), at({})], { width: 100 }).cells, ["0 0 50 100", "50 0 50 50", "50 50 50 50"]);
});

test("sin ancho, el de su contenido", () => {
  assert.deepEqual(cells({ gridTemplateColumns: "auto auto", gap: 10 }, n(2)).size, [70, 20]);
  assert.deepEqual(cells({ gridTemplateColumns: "1fr 3fr" }, n(2)).size, [120, 20], "el fr que pide el que más");
  assert.deepEqual(cells({ gridTemplateColumns: "auto auto", gap: 10 }, n(2), { tight: true }).size, [30, 20]);
});

test("repeat, auto-fill y auto-fit", () => {
  const widths = (gridTemplateColumns, count, width) => cells({ gridTemplateColumns, gap: 10 }, n(count), { width }).cells.map((v) => v.split(" ").slice(0, 2).join(" "));
  assert.deepEqual(widths("repeat(2, 20px 40px)", 4, 400), ["0 0", "30 0", "80 0", "110 0"]);
  assert.deepEqual(widths("repeat(auto-fill, 90px)", 5, 400), ["0 0", "100 0", "200 0", "300 0", "0 30"]);
  assert.deepEqual(widths("repeat(auto-fill, minmax(90px, 1fr))", 2, 410), ["0 0", "105 0"]);
  assert.deepEqual(widths("repeat(auto-fit, minmax(90px, 1fr))", 2, 410), ["0 0", "210 0"], "las vacías desaparecen");
  assert.deepEqual(widths("50px repeat(auto-fill, 90px)", 4, 260), ["0 0", "60 0", "160 0", "0 30"]);
  assert.deepEqual(widths("repeat(auto-fill, 500px)", 2, 400), ["0 0", "0 30"], "al menos una");
});

test("líneas, spans, negativos y pistas implícitas", () => {
  const grid = { gridTemplateColumns: "repeat(4, 10px)", gridAutoRows: "10px", gridAutoColumns: "7px" };
  const where = (...styles) => cells(grid, styles.map((s) => at(s)), { width: 100 }).cells;
  assert.deepEqual(where({ gridColumn: "2 / 4" }, { gridColumn: "1 / -1" }, { gridColumn: "-2" }), ["10 0 20 10", "0 10 40 10", "30 20 10 10"]);
  assert.deepEqual(where({ gridColumn: "4 / 2", gridRow: "2 / span 2" }), ["10 10 20 20"], "del revés es lo mismo");
  assert.deepEqual(where({ gridColumn: "span 2 / 4" }), ["10 0 20 10"]);
  assert.deepEqual(where({ gridColumn: "4 / span 2" }, {}), ["30 0 17 10", "0 10 10 10"], "con una implícita al final");
  assert.deepEqual(where({ gridColumn: "span 2 / 2" }, { gridArea: "1 / 2 / 2 / 3" }), ["0 0 17 10", "17 0 10 10"], "y al principio");
  assert.deepEqual(where({ gridRowStart: 2, gridColumnStart: 3, gridColumnEnd: "span 2" }), ["20 10 20 10"]);
});

test("áreas y líneas con nombre", () => {
  const style = { gridTemplateAreas: '"head head" "side main" ". main"', gridTemplateColumns: "10px 20px", gridAutoRows: "5px" };
  assert.deepEqual(cells(style, ["main", "side", "head", "2 / main-start / 3 / main-end"].map((gridArea) => at({ gridArea }))).cells, ["10 5 20 10", "0 5 10 5", "0 0 30 5", "10 5 20 5"]);
  const lines = { gridTemplateColumns: "[full-start] 5px [main-start] 10px 10px [main-end] 5px [full-end]", gridAutoRows: "5px" };
  assert.deepEqual(cells(lines, ["full", "main", "main-end / full-end", "main-start / span 1"].map((gridColumn) => at({ gridColumn }))).cells, ["0 0 30 5", "5 5 20 5", "25 5 5 5", "5 10 10 5"]);
  const bad = cells({ gridTemplateAreas: '"a b" "b a"' }, [at({})]);
  assert.match(bad.warnings[0], /gridTemplateAreas: "a" is not a rectangle/);
});

test("colocación automática: en filas, en columnas y densa", () => {
  const grid = { gridTemplateColumns: "repeat(3, 10px)", gridTemplateRows: "10px 10px", gridAutoRows: "10px", gridAutoColumns: "10px" };
  const items = [at({ gridColumn: "span 2" }), at({ gridColumn: "span 2" }), at({}), at({})];
  const xy = (style) => cells({ ...grid, ...style }, items).cells.map((v) => v.split(" ").slice(0, 2).join(" "));
  assert.deepEqual(xy({}), ["0 0", "0 10", "20 10", "0 20"]);
  assert.deepEqual(xy({ gridAutoFlow: "dense" }), ["0 0", "0 10", "20 0", "20 10"]);
  assert.deepEqual(xy({ gridAutoFlow: "column" }), ["0 0", "0 10", "20 0", "20 10"]);
  assert.deepEqual(cells(grid, [at({ gridRow: 1 }), at({}), at({ gridRow: 1, gridColumn: 1 })]).cells, ["10 0 10 10", "20 0 10 10", "0 0 10 10"], "los que dicen su sitio van antes");
});

test("justify-content y align-content", () => {
  const place = (justify, align) => cells({ gridTemplateColumns: "20px 20px", gridTemplateRows: "10px", gap: 10 }, n(2), { width: 110, height: 50 }, { justify, align }).cells.map((v) => v.split(" ").slice(0, 2).join(" "));
  assert.deepEqual(place("center", "end"), ["30 40", "60 40"]);
  assert.deepEqual(place("space-between", "start"), ["0 0", "90 0"]);
  assert.deepEqual(place("space-evenly", "center"), ["20 20", "70 20"]);
  assert.deepEqual(place("space-around", "space-between"), ["15 0", "75 0"]);
  assert.deepEqual(cells({ gridTemplateColumns: "auto auto" }, n(2), { width: 100 }, { justify: "start" }).cells, ["0 0 30 20", "30 0 30 20"], "solo stretch las estira");
});

test("lo que no se entiende se avisa y no cuenta", () => {
  const bad = cells({ gridTemplateColumns: "calc(1px + ) 1fr", gridAutoRows: "10px" }, [at({ gridRow: "1.5" })], { width: 50 });
  assert.deepEqual(bad.cells, ["0 0 50 10"]);
  assert.deepEqual(bad.warnings.map((w) => w.split(":")[0]), ["gridTemplateColumns", "gridRow"]);
});

// ---------- Con Yoga y textos: del estilo a los rectángulos ----------

const measure = async (specs) =>
  specs.map((s) => {
    // Letras de medio em: las palabras que no caben pasan a la línea siguiente, y una que no cabe sola se sale.
    const text = s.text ?? s.spans.map((p) => p.text).join("");
    const w = (t) => t.length * s.fontSize * 0.5;
    let [lines, now, width] = [1, 0, 0];
    for (const word of text.split(" ")) {
      const next = now ? now + w(` ${word}`) : w(word);
      if (s.maxWidth && next > s.maxWidth) [lines, now] = [lines + (now ? 1 : 0), w(word)];
      else now = next;
      width = Math.max(width, now);
    }
    return { width, lines, normalLineHeight: s.fontSize, height: lines * s.fontSize, baseline: (lines - 1) * s.fontSize + s.fontSize * 0.8 };
  });

/** Rectángulos "x y ancho alto" de los fondos que se pintan, en orden. */
async function rects(el, warnings = []) {
  const nodes = await layoutFrame(renderFrame(el, CONFIG), { ...CONFIG, measure, warn: (m) => warnings.push(m) });
  const out = [];
  const walk = (list, x, y) => {
    for (const n of list) {
      if (n.type === "group") walk(n.children, x + n.x, y + n.y);
      else if (n.type === "rect") out.push([x, y, n.width, n.height].map((v) => Math.round(v * 10) / 10).join(" "));
    }
  };
  walk(nodes, 0, 0);
  return out;
}
const CONFIG = { id: "T", width: 1000, height: 500, fps: 30, durationInFrames: 30, frame: 0 };
const grid = (style, ...kids) => h("div", { style: { display: "grid", position: "absolute", left: 100, top: 50, width: 200, ...style } }, ...kids);
const cell = (style, ...kids) => h("div", { style: { background: "#ff0000", fontSize: 20, ...style } }, ...kids);

test("los textos se parten al ancho de su columna y estiran la fila", async () => {
  assert.deepEqual(await rects(grid({ gridTemplateColumns: "1fr 1fr" }, cell({}, "uno dos tres"), cell({}, "a"), cell({}, "b"))), ["100 50 100 40", "200 50 100 40", "100 90 100 20"]);
  // min-content: la palabra más larga, entera.
  assert.deepEqual(await rects(grid({ gridTemplateColumns: "min-content 1fr" }, cell({}, "una palabra"), cell({}, "x"))), ["100 50 70 40", "170 50 130 40"]);
  assert.deepEqual(await rects(grid({ gridTemplateColumns: "1fr 1fr" }, cell({}, "larguisimas"), cell({}, "x"))), ["100 50 110 20", "210 50 90 20"], "un fr no parte una palabra");
});

test("place-items, justify-self, align-self y márgenes automáticos", async () => {
  const box = { height: 100, gridTemplateColumns: "100px 100px" };
  assert.deepEqual(await rects(grid({ ...box, placeItems: "center" }, cell({}, "abc"), cell({ justifySelf: "end", alignSelf: "start" }, "abc"))), ["135 90 30 20", "270 50 30 20"]);
  assert.deepEqual(await rects(grid(box, cell({ margin: "auto" }, "abc"), cell({ marginLeft: "auto" }, "abc"))), ["135 90 30 20", "270 50 30 100"]);
  assert.deepEqual(await rects(grid(box, cell({ margin: 5 }), cell({ width: "50%", height: "50%" }))), ["105 55 90 90", "200 50 50 50"]);
  assert.deepEqual(await rects(grid({ ...box, height: undefined, alignItems: "baseline" }, cell({}, "a"), cell({ fontSize: 40 }, "b"))), ["100 66 100 20", "200 50 100 40"]);
});

test("rejillas dentro de otras, de un flex y de una línea; padding, borde y lo absoluto", async () => {
  assert.deepEqual(await rects(grid({ gridTemplateColumns: "1fr 1fr", height: 100, padding: 10, gap: 20 }, cell({}), h("div", { style: { display: "grid", gridTemplateColumns: "1fr 1fr" } }, cell({}), cell({})))), ["110 60 80 80", "210 60 40 80", "250 60 40 80"]);
  const flex = h("div", { style: { display: "flex", flexDirection: "column", width: 200, height: 100 } }, cell({ height: 20 }), h("div", { style: { display: "grid", flex: 1, gridTemplateColumns: "1fr 1fr" } }, cell({}), cell({})));
  assert.deepEqual(await rects(flex), ["0 0 200 20", "0 20 100 80", "100 20 100 80"]);
  assert.deepEqual(await rects(h("div", { style: { display: "inline-grid", position: "absolute", gridTemplateColumns: "auto auto", gap: 5, background: "#00ff00" } }, cell({}, "ab"), cell({}, "abcd"))), ["0 0 65 20", "0 0 20 20", "25 0 40 20"], "tan ancha como su contenido");
  const over = grid({ height: 100, padding: 10, border: "5px solid #000000" }, cell({ position: "absolute", right: 0, bottom: 0, width: 30, height: 20 }), cell({}));
  assert.deepEqual((await rects(over)).slice(1), ["115 65 170 70", "265 125 30 20"], "lo absoluto no ocupa celda, y va encima");
});

test("en una rejilla los márgenes no se funden, y un flex no aprieta a los suyos por debajo de su contenido", async () => {
  const two = { gridTemplateColumns: "1fr 1fr" };
  assert.deepEqual(await rects(grid(two, cell({}, cell({ height: 20, margin: "10px 0" })), cell({ margin: "5px 0" }))), ["100 50 100 40", "100 60 100 20", "200 55 100 30"]);
  assert.deepEqual(await rects(grid({ ...two, margin: "10px 0", position: "static" }, cell({ height: 10, marginTop: 20 }))), ["0 30 100 10"]);
  const row = (width) => grid({ gridTemplateColumns: `${width}px` }, cell({ display: "flex" }, cell({ width: 60, height: 10 }, "abcd"), cell({ flex: 1 }, "ab")));
  assert.deepEqual(await rects(row(100)), ["100 50 100 20", "100 50 60 10", "160 50 40 20"]);
  assert.deepEqual(await rects(row(50)), ["100 50 50 20", "100 50 40 10", "140 50 20 20"], "se sale");
});

test("lo absoluto de dentro de una celda se coloca en la caja que lo sujeta, aunque esté fuera de la rejilla", async () => {
  const page = (style, ...kids) => rects(h("div", { style: { position: "absolute", left: 10, top: 10, width: 300, height: 200 } }, h("div", { style: { display: "grid", gridTemplateColumns: "1fr 1fr", padding: 20, ...style } }, cell({ height: 30 }), cell({ height: 30 }, ...kids))));
  assert.deepEqual((await page({}, cell({ position: "absolute", inset: 0 }))).at(-1), "10 10 300 200");
  assert.deepEqual((await page({ position: "relative" }, cell({ position: "absolute", inset: 5 }))).at(-1), "15 15 290 60");
  assert.deepEqual((await page({}, cell({ position: "absolute", right: 0, width: "10%", height: 5 }))).at(-1), "280 30 30 5", "a lo alto se queda donde caería");
  assert.deepEqual((await page({}, cell({ height: 12 }), cell({ position: "absolute", bottom: 0, height: 5, width: 7 }))).at(-1), "160 205 7 5");
  // Y lo que es hijo de la propia rejilla, alineado como sus elementos.
  const still = (style) => rects(h("div", { style: { position: "absolute", width: 200, height: 100, display: "grid", padding: 10, ...style } }, cell({ position: "absolute", width: 20, height: 20 })));
  assert.deepEqual(await still({}), ["0 0 20 20"]);
  assert.deepEqual(await still({ justifyItems: "center", alignItems: "end" }), ["90 80 20 20"]);
});

test("calc(), min() y vw en las pistas, los huecos y los elementos", async () => {
  assert.deepEqual(await rects(grid({ gridTemplateColumns: "calc(50% - 10px) minmax(calc(10px + 5%), 1fr)", gridAutoRows: "min(30px, 5vw)", columnGap: "calc(5% + 10px)", rowGap: "1vw" }, cell({}), cell({}), cell({}))), ["100 50 90 30", "210 50 90 30", "100 90 90 30"]);
  const two = { gridTemplateColumns: "1fr 1fr", gridAutoRows: "40px" };
  assert.deepEqual(await rects(grid(two, cell({ width: "calc(100% - 20px)", height: "calc(50% + 5px)" }), cell({ marginLeft: "calc(10% + 1px)" }))), ["100 50 80 25", "211 50 89 40"], "los % son de la celda");
  const inner = h("div", { style: { padding: 5 } }, cell({ width: "calc(100% - 10px)", height: "calc(100% - 10px)" }));
  assert.deepEqual(await rects(grid({ ...two, justifyItems: "stretch" }, inner)), ["105 55 80 20"], "y también dentro de un elemento que llena la suya");
  assert.deepEqual(await rects(grid({ gridTemplateColumns: "auto", width: undefined, gridAutoRows: "10px" }, cell({ marginLeft: "calc(10% + 8px)", width: 40 }))), ["112.8 50 40 10"], "para el ancho de su columna, un margen cuenta sin su %");
  assert.deepEqual(await rects(grid({ gridTemplateColumns: "auto auto", gridAutoRows: "10px" }, h("div", {}, cell({ width: "calc(100% - 6px)", height: 10 })), h("div", { style: { width: 40 } }))), ["100 50 74 10"], "y un hijo de un elemento no cuenta con su %");
  assert.deepEqual(await rects(grid(two, cell({ width: "fit-content" }, "ab"), cell({ width: "max-content", justifySelf: "end" }, "ab cd"))), ["100 50 20 40", "250 50 50 40"]);
});

test("gridTemplate con áreas, tamaños y nombres de línea", async () => {
  const areas = ["a", "b", "c"].map((gridArea) => cell({ gridArea }));
  assert.deepEqual(await rects(grid({ gridTemplate: '"a a" 20px "b c" 30px / 50px 1fr' }, ...areas)), ["100 50 200 20", "100 70 50 30", "150 70 150 30"]);
  assert.deepEqual(await rects(grid({ gridTemplate: `'a a' 'b c' 30px`, gridAutoColumns: "40px" }, cell({ gridArea: "a", height: 10 }), ...areas.slice(1))), ["100 50 80 10", "100 60 40 30", "140 60 40 30"], "sin tamaño es auto, y sin columnas son las de grid-auto-columns");
  const lines = '[top] "a a" 20px [mid] [again] "b b" calc(10px + 5px) [end] / 1fr 1fr';
  assert.deepEqual(await rects(grid({ gridTemplate: lines }, cell({ gridRow: "top / again" }), cell({ gridRow: "mid / end", gridColumn: 2 }))), ["100 50 100 20", "200 70 100 15"]);
  assert.deepEqual(await rects(grid({ gridTemplate: lines, gridTemplateRows: "7px 8px" }, cell({ gridArea: "b" }))), ["100 57 200 8"], "la propiedad suelta manda");
  const warnings = [];
  await rects(grid({ gridTemplate: '"a a" 20px "b" 30px / 1fr 1fr' }, ...areas), warnings);
  assert.match(warnings.join(), /gridTemplate: its rows must have the same number of cells/);
});

test("lo que alinea una rejilla no lo juzga el flex, y space-evenly vale en los dos", async () => {
  const warnings = [];
  assert.deepEqual(await rects(grid({ gridTemplateColumns: "50px", gridAutoRows: "20px", height: 100, alignContent: "space-evenly" }, cell({ alignSelf: "self-end", height: 10 }), cell({})), warnings), ["100 80 50 10", "100 110 50 20"]);
  const rows = h("div", { style: { display: "flex", flexWrap: "wrap", width: 50, height: 100, alignContent: "space-evenly" } }, cell({ width: 50, height: 20 }), cell({ width: 50, height: 20 }));
  assert.deepEqual(await rects(rows, warnings), ["0 20 50 20", "0 60 50 20"]);
  assert.deepEqual(warnings, []);
});

test("order cambia el orden de los elementos de un flex y de una rejilla, y el de pintarse", async () => {
  const at = (order, width) => cell({ order, width, height: 10 });
  const kids = [at(2, 10), at(undefined, 20), at(-1, 30), at("0", 40)];
  assert.deepEqual(await rects(h("div", { style: { display: "flex", width: 200 } }, ...kids)), ["0 0 30 10", "30 0 20 10", "50 0 40 10", "90 0 10 10"]);
  assert.deepEqual(await rects(grid({ gridTemplateColumns: "repeat(4, 50px)" }, ...kids)), ["100 50 30 10", "150 50 20 10", "200 50 40 10", "250 50 10 10"]);
  assert.deepEqual(await rects(h("div", {}, ...kids)), ["0 0 10 10", "0 10 20 10", "0 20 30 10", "0 30 40 10"], "en un bloque no hace nada");
  const over = (order, left) => cell({ position: "absolute", order, left, width: 5, height: 5 });
  assert.deepEqual(await rects(h("div", { style: { display: "flex", position: "relative" } }, over(1, 10), over(0, 20))), ["20 0 5 5", "10 0 5 5"], "lo absoluto se pinta en ese orden");
  const warnings = [];
  await rects(h("div", { style: { display: "flex" } }, at("first", 10)), warnings);
  assert.match(warnings.join(), /order: first is not a whole number/);
});

test("display: grid centra un texto suelto", async () => {
  const nodes = await layoutFrame(renderFrame(h("div", { style: { display: "grid", placeItems: "center", width: 200, height: 100, fontSize: 20 } }, "Hola"), CONFIG), { ...CONFIG, measure });
  const find = (list, x, y) => list.flatMap((n) => (n.type === "group" ? find(n.children, x + n.x, y + n.y) : [[n.type, x + n.x, y + n.y]]));
  assert.deepEqual(find(nodes, 0, 0), [["text", 100, 50]]);
});

test("mínimos de los elementos, comprobados con Chrome", async () => {
  const kid = (width, height) => h("div", { style: { width, height, flexShrink: 0 } });
  // Uno que no llena su celda no baja de su contenido partido: se sale.
  assert.deepEqual(await rects(grid({ gridTemplateColumns: "50px 50px" }, cell({ justifySelf: "start" }, kid(80, 10)), cell({}, kid(20, 10)))), ["100 50 80 10", "150 50 50 10"]);
  // En varias pistas con alguna flexible, el mínimo automático es cero.
  assert.deepEqual(await rects(grid({ gridTemplateColumns: "1fr 1fr 100px" }, cell({ gridColumn: "1 / 3" }, kid(150, 10)), cell({}, kid(10, 10)))), ["100 50 100 10", "200 50 100 10"]);
  // Una fila con máximo fijo no crece más por su contenido; min-height sustituye al mínimo automático.
  assert.deepEqual(await rects(grid({ gridTemplateRows: "minmax(auto, 30px)" }, cell({}, kid(10, 80)), cell({}, kid(10, 10)))), ["100 50 200 30", "100 80 200 10"]);
  assert.deepEqual(await rects(grid({ gridTemplateRows: "minmax(auto, 60px)", height: 20, alignItems: "start" }, cell({ minHeight: 15 }, kid(10, 40)), cell({}, kid(10, 10)))), ["100 50 200 40", "100 65 200 10"]);
  // Con el ancho del contenido, minmax(auto, 72px) mide 72 aunque lo de dentro, recortado, mida más.
  assert.deepEqual(await rects(h("div", { style: { display: "grid", position: "absolute", background: "#00ff00", gridTemplateColumns: "88px minmax(auto, 72px)" } }, cell({}, kid(18, 50)), cell({ overflow: "hidden" }, kid(115, 60)))), ["0 0 160 60", "0 0 88 60", "88 0 72 60"]);
});

test("gap con dos valores, y alineaciones que no se saben hacer", async () => {
  const warnings = [];
  const two = { gridTemplateColumns: "1fr 1fr" };
  const three = [cell({ height: 10 }), cell({ height: 10 }), cell({ height: 10 })];
  assert.deepEqual(await rects(grid({ ...two, gap: "5px 20px" }, ...three), warnings), ["100 50 90 10", "210 50 90 10", "100 65 90 10"]);
  assert.deepEqual(await rects(h("div", { style: { display: "flex", flexWrap: "wrap", width: 100, gap: "5px 20px" } }, ...three.map(() => cell({ width: 40, height: 10 }))), warnings), ["0 0 40 10", "60 0 40 10", "0 15 40 10"], "también en un flex");
  assert.deepEqual(warnings, []);
  await rects(grid({ ...two, alignItems: "last baseline" }, cell({}, "a")), warnings);
  assert.match(warnings[0], /alignItems: last baseline is not supported yet/);
});
