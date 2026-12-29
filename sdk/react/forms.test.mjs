// Tests de los elementos de formulario. Las medidas y los colores que se esperan son los de Chrome en un render de Remotion.
// Los textos se miden con un medidor falso (ancho = 0,5 x tamaño por carácter, línea normal = 1,25 x tamaño).
import { test } from "node:test";
import assert from "node:assert/strict";
import { createElement as h } from "./react.mjs";
import { renderFrame } from "./runtime.mjs";
import { layoutFrame } from "./layout.mjs";
import { frameStyles } from "./styles.mjs";

const CONFIG = { id: "T", width: 1000, height: 600, fps: 30, durationInFrames: 30 };
const LINE = 20; // la de la letra de 16 px con la que se prueba

async function fakeMeasure(specs) {
  return specs.map((s) => {
    const text = s.text.replace(/\u200b/g, "");
    const natural = text.length * s.fontSize * 0.5;
    const wraps = s.maxWidth != null && natural > s.maxWidth;
    const lines = wraps ? Math.ceil(natural / Math.max(1, s.maxWidth)) : text.split("\n").length;
    return { width: wraps ? s.maxWidth : natural, lines, normalLineHeight: s.fontSize * 1.25, baseline: s.fontSize };
  });
}

/** Lo que se pinta, en coordenadas absolutas. `css`: una hoja de estilos del proyecto. */
async function draw(el, { css, warnings = [], measure = fakeMeasure } = {}) {
  const warn = (m) => warnings.push(m);
  let host = renderFrame(h("div", { style: { position: "absolute", left: 0, top: 0, width: 600, fontSize: 16 } }, el), { ...CONFIG, frame: 0 });
  let text;
  if (css) ({ host, text } = await frameStyles({ css, width: 1000, height: 600, warn })(host));
  const out = [];
  const walk = (nodes, x, y, o) => {
    for (const n of [].concat(nodes)) {
      const [nx, ny, no] = [x + (n.x ?? 0), y + (n.y ?? 0), o * (n.opacity ?? 1)];
      if (n.type === "group") walk(n.children, nx, ny, no);
      else out.push({ ...n, x: nx, y: ny, opacity: no });
    }
  };
  walk(await layoutFrame(host, { ...CONFIG, measure, warn, text }), 0, 0, 1);
  return out;
}
const rects = (nodes) => nodes.filter((n) => n.type === "rect");
const words = (nodes) => nodes.filter((n) => n.type === "text");
const text = (n) => [].concat(n.text).map((p) => p.text ?? p).join("").replace(/[\u200b\ufffc]/g, "");
const spot = (r) => [r.x, r.y, r.width, r.height].map((v) => Math.round(v * 100) / 100);
const near = (a, b, msg) => assert.ok(Math.abs(a - b) < 0.02, `${msg ?? ""}: ${a} != ${b}`);
const F = { fontSize: 16, fontFamily: "Arial" };

test("ningún elemento de formulario avisa de que no se sabe pintar", async () => {
  const warnings = [];
  const types = ["text", "search", "email", "url", "tel", "password", "number", "date", "time", "month", "week", "datetime-local", "checkbox", "radio", "range", "color", "file", "hidden", "button", "submit", "reset"];
  await draw(h("div", null, ...types.map((type) => h("input", { key: type, type })),
    h("button", null, "a"), h("textarea"), h("select", null, h("optgroup", { label: "g" }, h("option", null, "a"))), h("progress"), h("meter"), h("label", null, "l"), h("output", null, "o"),
    h("fieldset", null, h("legend", null, "l")), h("datalist", null, h("option", null, "a")), h("details", null, h("summary", null, "s")), h("dialog", { open: true }, "d")), { warnings });
  assert.deepEqual(warnings, []);
});

test("<button> por defecto: letra propia, borde fino y fondo gris; el texto, en el centro", async () => {
  const out = await draw(h("button", { style: { width: 100, height: 40 } }, "abcd"));
  const [r] = rects(out);
  assert.deepEqual([spot(r), r.color, r.border.color, r.border.width], [[0, r.y, 100, 40], "#efefef", "#767676", 1]);
  const [t] = words(out);
  assert.deepEqual([t.size, t.font, t.color], [13.3333, "Arial", "#000000"]);
  assert.ok(Math.abs(t.x - 50) < 0.5, "centro a lo ancho");
  assert.ok(Math.abs(t.y - r.y - 20) <= 0.5, "centro a lo alto");
});

test("<button> con estilo: manda lo del autor, y un borde o un fondo quitan el aspecto del navegador", async () => {
  const [r] = rects(await draw(h("button", { style: { ...F, padding: "10px 20px", background: "red", border: "none", borderRadius: 8 } }, "abcd")));
  assert.deepEqual([spot(r).slice(2), r.color, r.radius, r.border], [[72, LINE + 20], "red", 8, undefined]);
  // Sin aspecto propio, el borde es el de la hoja del navegador: 2px outset negro.
  const [o] = rects(await draw(h("button", { style: { ...F, background: "red" } }, "abcd")));
  assert.deepEqual([o.border.width, o.border.color.map((c) => c.replace(/ /g, ""))], [2, ["rgba(168,168,168,1)", "rgba(84,84,84,1)", "rgba(84,84,84,1)", "rgba(168,168,168,1)"]]);
});

test("<button>: la letra no se hereda salvo que se diga", async () => {
  const wrap = (style) => h("div", { style: { fontSize: 30, color: "red", fontFamily: "Inter", fontWeight: 700 } }, h("button", { style }, "a"));
  const look = async (style, more) => words(await draw(wrap(style), more)).map((t) => [t.size, t.font, t.weight, t.color])[0];
  assert.deepEqual(await look({}), [13.3333, "Arial", 400, "#000000"]);
  assert.deepEqual(await look({ font: "inherit", color: "inherit" }), [30, "Inter", 700, "#ff0000"]);
  assert.deepEqual(await look(undefined, { css: "button { font: inherit; color: inherit }" }), [30, "Inter", 700, "#ff0000"]);
});

test("<button> flex: sus hijos se reparten como en cualquier flex; en un bloque sigue midiendo lo que su contenido", async () => {
  const dot = (c) => h("i", { style: { display: "block", width: 10, height: 10, background: c } });
  const base = { border: 0, padding: 0, background: "gray" };
  const [b, one, two] = rects(await draw(h("button", { style: { ...base, display: "flex", width: 100, height: 40, justifyContent: "space-between" } }, dot("red"), dot("blue"))));
  assert.deepEqual([one.x - b.x, one.y - b.y, two.x - b.x], [0, 0, 90]);
  const [c] = rects(await draw(h("button", { style: { ...base, ...F, display: "block" } }, "abcd")));
  assert.equal(c.width, 32);
});

test("disabled: colores apagados, también dentro de un <fieldset disabled>", async () => {
  for (const el of [h("button", { disabled: true }, "a"), h("fieldset", { disabled: true, style: { border: 0 } }, h("button", null, "a"))]) {
    const [t] = words(await draw(el));
    assert.deepEqual([t.color, t.opacity], ["#101010", 0.3]);
  }
});

test("<input>: ancho por defecto, y el valor en una sola línea, recortado y centrado a lo alto", async () => {
  const out = await draw(h("input", { value: "ab  cd", readOnly: true }));
  const [r] = rects(out);
  assert.deepEqual([r.width, r.color, r.border.color], [185, "#ffffff", "#767676"]);
  const [t] = words(out);
  assert.equal(text(t), "ab  cd");
  near(t.y, r.y + r.height / 2, "centro a lo alto");
  // Con `size`, y con la letra de otro tamaño.
  assert.equal(rects(await draw(h("input", { size: 6 })))[0].width, 73);
  assert.equal(rects(await draw(h("input", { style: { ...F, border: "1px solid red", padding: 0 } })))[0].width, 209);
  const tall = await draw(h("input", { defaultValue: "a", style: { ...F, height: 60 } }));
  near(words(tall)[0].y, rects(tall)[0].y + 30, "centro en una caja alta");
});

test("<input>: un texto que no cabe empieza por la izquierda aunque esté centrado, y no se sale", async () => {
  const nodes = await layoutFrame(renderFrame(h("input", { value: "x".repeat(50), readOnly: true, style: { ...F, position: "absolute", left: 0, top: 0, width: 120, padding: "0 20px", border: "1px solid red", textAlign: "center" } }), { ...CONFIG, frame: 0 }), { ...CONFIG, measure: fakeMeasure });
  let clip;
  let at;
  const walk = (list, x) => list.forEach((n) => {
    if (n.clip) clip ??= [x + (n.x ?? 0) + n.clip.x, n.clip.width];
    if (n.type === "text") at = x + n.x - 200;
    if (n.type === "group") walk(n.children, x + (n.x ?? 0));
  });
  walk(nodes, 0);
  assert.deepEqual([clip, at], [[21, 78], 21]);
});

test("placeholder: gris, y el de ::placeholder si una hoja lo dice; con valor no sale", async () => {
  const [t] = words(await draw(h("input", { placeholder: "name" })));
  assert.deepEqual([text(t), JSON.stringify(t).includes("117, 117, 117") || t.color === "#757575"], ["name", true]);
  const [c] = words(await draw(h("input", { placeholder: "name", className: "a" }), { css: ".a::placeholder { color: rgb(1, 2, 3); opacity: .5 }" }));
  assert.match(JSON.stringify(c), /1, 2, 3|#010203/);
  assert.equal(text(words(await draw(h("input", { placeholder: "name", value: "x", readOnly: true })))[0]), "x");
});

test("contraseñas con puntos, y el sitio que guardan number y search a la derecha", async () => {
  assert.equal(text(words(await draw(h("input", { type: "password", defaultValue: "abc" })))[0]), "•••");
  const right = async (type) => words(await draw(h("input", { type, value: "11", readOnly: true, style: { ...F, width: 200, border: 0, padding: 0, textAlign: "right" } })))[0].x;
  near((await right("text")) - (await right("number")), 15, "flechas de number");
  assert.ok((await right("text")) - (await right("search")) > 10);
});

test("checkbox y radio: marcados con el color de acento", async () => {
  const [off] = rects(await draw(h("input", { type: "checkbox" })));
  assert.deepEqual([off.width, off.height, off.color, off.border.color, off.x], [13, 13, "#ffffff", "#767676", 4]);
  const on = await draw(h("input", { type: "checkbox", defaultChecked: true, style: { accentColor: "#ff0000", width: 20, height: 20 } }));
  assert.deepEqual([rects(on)[0].color, rects(on)[0].width, on.filter((n) => n.type === "svg").length], ["#ff0000", 20, 1]);
  const [ring, dot] = rects(await draw(h("div", { style: { accentColor: "#00aa00" } }, h("input", { type: "radio", checked: true, readOnly: true, style: { width: 20, height: 20 } }))));
  assert.deepEqual([ring.radius, dot.width, dot.color], [10, 12, "#00aa00"]);
  assert.equal(rects(await draw(h("input", { type: "checkbox", checked: true, readOnly: true, style: { appearance: "none" } }))).length, 0);
});

test("una hoja con :checked, :disabled y [type]: cada control con lo suyo", async () => {
  const css = "input { appearance: none; width: 10px; height: 10px; background: gray } input:checked { background: green } input:disabled { background: red } input[type=radio] { width: 20px }";
  const out = rects(await draw(h("div", null, h("input", { type: "checkbox" }), h("input", { type: "checkbox", defaultChecked: true }), h("input", { type: "checkbox", disabled: true }), h("input", { type: "radio" })), { css }));
  assert.deepEqual(out.map((r) => [r.color, r.width]), [["gray", 10], ["green", 10], ["red", 10], ["gray", 20]]);
});

test("range: el tirador en su valor", async () => {
  const knob = async (props) => rects(await draw(h("input", { type: "range", readOnly: true, style: { width: 116, margin: 0 }, ...props }))).find((r) => r.width === 16 || r.width === 15);
  const center = (r) => r.x + r.width / 2;
  near(center(await knob({ value: 0 })), 8, "principio");
  near(center(await knob({ value: 100 })), 108, "final");
  near(center(await knob({ min: 10, max: 30, value: 15 })), 33, "un cuarto");
  near(center(await knob({})), 58, "sin valor, la mitad");
});

test("range con ::-webkit-slider-thumb y -runnable-track", async () => {
  const css = "input { appearance: none; background: none } input::-webkit-slider-runnable-track { height: 4px; background: gray } input::-webkit-slider-thumb { -webkit-appearance: none; width: 20px; height: 20px; margin-top: -8px; background: red; border-radius: 50% }";
  const [track, thumb] = rects(await draw(h("input", { type: "range", defaultValue: 25, style: { width: 220, margin: 0 } }), { css }));
  assert.deepEqual([track.width, track.height, thumb.width, thumb.x, thumb.y - track.y], [220, 4, 20, 50, -8]);
});

test("<textarea>: cols y rows, y su texto se parte", async () => {
  const out = await draw(h("textarea", { cols: 10, rows: 3, defaultValue: "a\nb", style: { ...F, fontFamily: "Courier New", lineHeight: "20px", padding: 0, border: "1px solid red" } }));
  assert.deepEqual([rects(out)[0].width, rects(out)[0].height], [117, 62]);
  assert.equal(text(words(out)[0]), "a\nb");
});

test("<select>: la opción elegida, tan ancho como la más larga, y su flecha", async () => {
  const options = [h("option", { key: 1, value: "a" }, "ab"), h("option", { key: 2, value: "b" }, "abcdef")];
  const out = await draw(h("select", { value: "a", onChange() {}, style: F }, options));
  assert.deepEqual(words(out).map(text), ["ab"]);
  assert.equal(rects(out)[0].width, 48 + 22);
  assert.equal(out.filter((n) => n.type === "svg").length, 1);
  assert.deepEqual(words(await draw(h("select", { defaultValue: "b" }, options))).map(text), ["abcdef"]);
  assert.equal((await draw(h("select", { style: { appearance: "none" } }, options))).filter((n) => n.type === "svg").length, 0);
});

test("<select multiple>: una lista con lo elegido marcado", async () => {
  const out = await draw(h("select", { multiple: true, defaultValue: ["b"] }, h("optgroup", { label: "G" }, h("option", { value: "a" }, "one")), h("option", { value: "b" }, "two")));
  assert.deepEqual(words(out).map(text), ["G", "one", "two"]);
  assert.deepEqual(rects(out).filter((r) => r.color === "#cecece").length, 1);
});

test("<progress> y <meter>: su barra hasta el valor", async () => {
  const bar = async (el) => rects(await draw(el)).map((r) => [r.color, r.width]);
  assert.deepEqual((await bar(h("progress", { value: 0.25, style: { border: 0, width: 200, height: 10 } }))), [["#808080", 200], ["#008000", 50]]);
  const css = "progress { appearance: none } progress::-webkit-progress-bar { background: #eee; border-radius: 9px } progress::-webkit-progress-value { background: red }";
  assert.deepEqual((await draw(h("progress", { value: 30, max: 60, style: { width: 200, height: 10 } }), { css })).map((r) => [r.color, r.width]), [["#eee", 200], ["red", 100]]);
  assert.ok((await draw(h("meter", { value: 0.5 }))).length > 0);
});

test("<fieldset>: el borde empieza a media altura de la leyenda, que lo corta", async () => {
  const out = await draw(h("fieldset", { style: { ...F, margin: 0, border: "2px solid red", padding: 10 } }, h("legend", { style: { padding: 0 } }, "abcd"), h("div", { style: { height: 30, background: "blue" } })));
  const blue = rects(out).find((r) => r.color === "blue");
  assert.deepEqual(spot(blue), [12, LINE + 10, 576, 30]);
  const line = rects(out).find((r) => r.border);
  assert.deepEqual([line.y, line.height], [9, LINE + 10 + 30 + 10 + 2 - 9]);
  near(words(out)[0].x, 12 + 16, "leyenda");
});

test("<details> cerrado enseña solo su <summary>; <dialog>, solo abierto y en el centro", async () => {
  const el = (open) => h("details", { open }, h("summary", null, "title"), h("p", null, "body"));
  assert.deepEqual(words(await draw(el(false))).map(text).map((t) => t.trim()), ["title"]);
  assert.deepEqual(words(await draw(el(true))).map(text).map((t) => t.trim()), ["title", "body"]);
  assert.deepEqual(await draw(h("dialog", null, "x")), []);
  const [d] = rects(await draw(h("dialog", { open: true, style: { width: 200 } }, "x")));
  assert.deepEqual([d.x, d.width, d.border.width], [200, 200, 3]);
});

test("Tailwind (preflight): un control sin borde ni fondo se queda sin aspecto, y hereda la letra", async () => {
  const css = "@layer base { *, ::before, ::after { box-sizing: border-box; border: 0 solid; margin: 0; padding: 0 } button, input, select, textarea { font: inherit; color: inherit; border-radius: 0; background-color: transparent; opacity: 1 } }";
  const out = await draw(h("div", { style: { color: "red" } }, h("button", null, "abcd"), h("input", { placeholder: "x" })), { css });
  assert.deepEqual(rects(out), []);
  assert.deepEqual([words(out)[0].size, words(out)[0].color], [16, "#ff0000"]);
});

test("una casilla se estira como cualquier caja, y sin su aspecto mide lo que lleva dentro", async () => {
  const at = async (style, own) => rects(await draw(h("div", { style: { display: "flex", width: 300, ...style } }, h("input", { type: "checkbox", style: own })))).map(spot);
  assert.deepEqual((await at({ height: 40 }))[0], [4, 13.5, 13, 13]); // 34 de alto y el dibujo en medio
  assert.deepEqual((await at({ flexDirection: "column" }))[0], [144, 3, 13, 13]);
  assert.deepEqual((await at({}, { padding: 9, border: "4px solid red", background: "red" })).length, 1, "el navegador no hace caso del fondo, el borde ni el padding");
  assert.deepEqual((await at({}, { appearance: "none", padding: 10, background: "red" }))[0], [4, 3, 20, 20]);
});

test("<input type=\"image\"> es una imagen, con su width; sin src, su alt", async () => {
  const out = await draw(h("div", null, h("input", { type: "image", src: "/go.png", width: 60, height: "30" })));
  assert.deepEqual(out.filter((n) => n.type === "image").map(spot), [[0, 0, 60, 30]]);
  const warnings = [];
  assert.deepEqual(words(await draw(h("input", { type: "image", alt: "Send" }), { warnings })).map(text), ["Send"]);
  assert.match(warnings.join(), /<input type="image"> without a src/);
});

test("el texto de un botón no se parte por lo que se pierde al contar en 1/64 px", async () => {
  // Lo que mide un navegador de «Go now» a 13.33 px; el hueco de una caja, en cambio, lo trunca.
  const measure = async (specs) => specs.map(({ maxWidth, spans }) => {
    const box = spans?.find((s) => s.box)?.box;
    const [w, height] = box ? [Math.floor(box[0] * 64) / 64, box[1]] : [45.9326171875, 15];
    return maxWidth < w ? { width: 25, height: 30, lines: 2, normalLineHeight: 15 } : { width: w, height, lines: 1, normalLineHeight: 15, boxes: [[0, 0]] };
  });
  const out = await draw(h("div", { style: { position: "absolute", left: 20 } }, h("button", null, "Go now")), { measure });
  assert.deepEqual(words(out).map((n) => n.maxWidth), [undefined]);
});

test("<dialog> y <fieldset> con color-scheme: dark; el borde del diálogo es del color de su letra", async () => {
  const dark = { colorScheme: "dark" };
  const rgb = (c) => (c[0] === "#" ? [1, 3, 5].map((i) => parseInt(c.slice(i, i + 2), 16)) : c.match(/\d+/g).slice(0, 3).map(Number)).join();
  const [box] = rects(await draw(h("div", { style: dark }, h("dialog", { open: true }, "Hi"))));
  assert.deepEqual([box.color, box.border.color].map(rgb), ["18,18,18", "255,255,255"]);
  const [red] = rects(await draw(h("dialog", { open: true, style: { color: "#ff0000" } }, "Hi")));
  assert.deepEqual([red.color, red.border.color].map(rgb), ["255,255,255", "255,0,0"]);
  const [mine] = rects(await draw(h("div", { style: dark }, h("dialog", { open: true, style: { background: "#003300", color: "#00ff00" } }, "Hi"))));
  assert.deepEqual([mine.color, mine.border.color].map(rgb), ["0,51,0", "0,255,0"]);
  const groove = async (style) => JSON.stringify(await draw(h("div", { style: dark }, h("fieldset", { style }, "a"))));
  assert.match(await groove(), /191, 191, 191/);
  assert.doesNotMatch(await groove({ border: "2px groove #efefef" }), /191, 191, 191/);
});
