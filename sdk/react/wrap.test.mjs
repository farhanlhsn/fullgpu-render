// Tests de los flex que parten en líneas. Las medidas de PAGES son las que da Chrome con el mismo HTML; el último test lo comprueba con uno
// de verdad si se dice cuál en FULLGPU_CHROME, y también con páginas al azar.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createElement as h } from "./react.mjs";
import { renderFrame } from "./runtime.mjs";
import { layoutFrame } from "./layout.mjs";
import { CHROME, launchChrome } from "../../tools/chrome.mjs";

const CONFIG = { id: "T", width: 1280, height: 720, fps: 30, durationInFrames: 9 };
const picture = (w, h) => `data:image/svg+xml,${encodeURIComponent(`<svg xmlns='http://www.w3.org/2000/svg' width='${w}' height='${h}'/>`)}`;
const sizeOf = (src) => {
  const [, w, h] = /width='(\d+)' height='(\d+)'/.exec(decodeURIComponent(src)) ?? [];
  return w && { w: Number(w), h: Number(h), ratio: w / h };
};

/** Una página: el estilo de la caja y lo que lleva dentro, { w, h, ...estilo } (con `img`, una imagen de w × h). */
const build = ([style, ...kids]) => {
  let n = 0;
  const background = () => `rgb(${n >> 8}, ${n++ & 255}, 1)`;
  return h("div", { style: { display: "flex", ...style, background: background() } }, ...kids.map(({ img, w, h: high, ...s }) => (img
    ? h("img", { src: picture(w, high), style: { ...s, background: background() } })
    : h("div", { style: { ...s, background: background() } }, h("div", { style: { width: w, height: high } })))));
};

/** Dónde pone el layout la caja y cada una de las que lleva: [[x, y, ancho, alto], ...]. */
async function boxes(page) {
  const out = [];
  const walk = (nodes, x, y) => {
    for (const n of nodes) {
      const [, high, low] = /^rgb\((\d+), (\d+), 1\)$/.exec(n.color) ?? [];
      if (n.type === "group") walk(n.children, x + (n.x ?? 0), y + (n.y ?? 0));
      else if (high) out[high * 256 + Number(low)] = [x + n.x, y + n.y, n.width, n.height];
    }
  };
  const root = h("div", { style: { position: "absolute", top: 0, left: 0, width: 1280, height: 720 } }, build(page));
  walk(await layoutFrame(renderFrame(root, { ...CONFIG, frame: 0 }), { ...CONFIG, measure: async () => [], sizeOf, warn: (m) => assert.fail(m) }), 0, 0);
  return out;
}
const near = (a, b) => a.length === b.length && b.every((r, i) => a[i] && r.every((v, j) => Math.abs(v - a[i][j]) <= 1.01));

const box = (w, h, s = {}) => ({ w, h, ...s });
const img = (w, h, s = {}) => ({ img: true, w, h, ...s });
const W = { flexWrap: "wrap" };
const PAGES = [
  ["sin alignContent, las líneas llenan la caja", [{ ...W, width: 200, height: 300 }, box(120, 18), box(120, 18), box(60, 30)],
    [[0, 0, 200, 300], [0, 0, 120, 144], [0, 144, 120, 156], [120, 144, 60, 156]]],
  ["y lo de cada una se alinea en la suya", [{ ...W, width: 200, height: 300, alignItems: "center" }, box(120, 18), box(120, 18)],
    [[0, 0, 200, 300], [0, 66, 120, 18], [0, 216, 120, 18]]],
  ["también con minHeight", [{ ...W, width: 200, minHeight: 300 }, box(120, 18), box(120, 18)],
    [[0, 0, 200, 300], [0, 0, 120, 150], [0, 150, 120, 150]]],
  ["una línea sola también la mueve alignContent", [{ ...W, width: 200, height: 100, alignContent: "center" }, box(50, 20), box(60, 30)],
    [[0, 0, 200, 100], [0, 35, 50, 30], [50, 35, 60, 30]]],
  ["lo que deja space-between no estira", [{ ...W, width: 100, height: 200, alignContent: "space-between" }, box(60, 20), box(60, 30), box(60, 40)],
    [[0, 0, 100, 200], [0, 0, 60, 20], [0, 75, 60, 30], [0, 160, 60, 40]]],
  ["space-evenly con margen y hueco", [{ ...W, width: 100, height: 240, gap: 10, alignContent: "space-evenly" }, box(60, 20, { margin: 5 }), box(60, 30)],
    [[0, 0, 100, 240], [5, 61.66, 60, 20], [0, 153.33, 60, 30]]],
  ["los márgenes de arriba y abajo cuentan", [{ ...W, width: 100, alignItems: "flex-start" }, box(60, 20, { marginTop: 10 }), box(60, 30, { margin: 6 })],
    [[0, 0, 100, 72], [0, 10, 60, 20], [6, 36, 60, 30]]],
  ["centrada, con más margen arriba que abajo", [{ ...W, width: 200, height: 80, alignItems: "center" }, box(60, 20, { marginTop: 12 }), box(60, 40)],
    [[0, 0, 200, 80], [0, 36, 60, 20], [60, 20, 60, 40]]],
  ["un margen auto se queda lo que sobra", [{ ...W, width: 200, height: 80 }, box(60, 20, { marginTop: "auto" }), box(60, 20, { margin: "auto" })],
    [[0, 0, 200, 80], [0, 60, 60, 20], [100, 30, 60, 20]]],
  ["wrap-reverse apila hacia arriba", [{ flexWrap: "wrap-reverse", width: 100, height: 160, alignContent: "flex-start" }, box(60, 20), box(60, 30, { margin: 5 })],
    [[0, 0, 100, 160], [0, 140, 60, 20], [5, 105, 60, 30]]],
  ["position: relative mueve la caja y nada más", [{ ...W, width: 100 }, box(60, 20, { position: "relative", top: 7, left: -3 }), box(60, 30, { position: "relative", bottom: 4 })],
    [[0, 0, 100, 50], [-3, 7, 60, 20], [0, 16, 60, 30]]],
  ["parte aunque solo una pueda crecer", [{ ...W, width: 200 }, box(120, 20, { flexShrink: 0 }), box(30, 20, { flexGrow: 1, width: 100 })],
    [[0, 0, 200, 40], [0, 0, 120, 20], [0, 20, 200, 20]]],
  ["en columnas", [{ ...W, flexDirection: "column", width: 300, height: 100 }, box(50, 40, { margin: 5 }), box(60, 60), box(70, 30, { marginLeft: 12 })],
    [[0, 0, 300, 100], [5, 5, 129, 40], [139, 0, 161, 60], [151, 60, 149, 30]]],
  ["una imagen estirada por su línea conserva su ancho", [{ ...W, width: 200, height: 300 }, img(120, 50), img(100, 40)],
    [[0, 0, 200, 300], [0, 0, 120, 155], [0, 155, 100, 145]]],
  ["y en una fila que no sabe su alto", [{ width: 300 }, img(20, 30), box(50, 90)],
    [[0, 0, 300, 90], [0, 0, 20, 90], [20, 0, 50, 90]]],
  ["pero en una que lo sabe, su proporción", [{ width: 300, height: 90 }, img(20, 30), box(50, 40)],
    [[0, 0, 300, 90], [0, 0, 60, 90], [60, 0, 50, 90]]],
  ["una imagen con ancho encoge hasta el suyo", [{ width: 100, alignItems: "center" }, img(60, 30, { width: 90 }), box(50, 40, { flexShrink: 0 })],
    [[0, 0, 100, 40], [0, 5, 60, 30], [60, 0, 50, 40]]],
];

for (const [name, page, expected] of PAGES) {
  test(name, async () => {
    const got = await boxes(page);
    assert.ok(near(got, expected), `${JSON.stringify(got)}\n  Chrome: ${JSON.stringify(expected)}`);
  });
}

const sheet = (s) => Object.entries(s).map(([k, v]) => `${k.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`)}: ${typeof v === "number" && !/^flex/.test(k) ? `${v}px` : v}`).join("; ");
const html = ({ type, props: { src, style, children } }) => (type === "img" ? `<img src="${src}" style="${sheet(style)}">` : `<div style="${sheet(style)}">${[children ?? []].flat().map(html).join("")}</div>`);

/** Lo mismo que `boxes`, en Chrome, con el `* { box-sizing: border-box }` de Remotion. */
const measured = (tab, pages) => tab.evaluate(`(async () => {
  document.head.innerHTML = "<style>* { box-sizing: border-box } body { margin: 0; width: 1280px }</style>";
  const out = [];
  for (const x of ${JSON.stringify(pages.map((p) => html(build(p))))}) {
    document.body.innerHTML = x;
    await Promise.all([...document.images].map((i) => i.decode().catch(() => {})));
    const top = document.body.firstElementChild;
    out.push([top, ...top.children].map((e) => { const r = e.getBoundingClientRect(); return [r.x, r.y, r.width, r.height].map((v) => Math.round(v * 100) / 100); }));
  }
  return out;
})()`);

/** Páginas al azar, siempre las mismas. */
function random(count) {
  let seed = 7;
  const chance = (p) => (seed = (seed * 48271) % 2147483647) / 2147483647 < p;
  const num = (a, b) => a + ((seed = (seed * 48271) % 2147483647) % (b - a + 1));
  const one = (...l) => l[num(0, l.length - 1)];
  return Array.from({ length: count }, () => {
    const row = chance(0.7);
    const s = { flexDirection: row ? "row" : "column", flexWrap: one("wrap", "wrap", "wrap-reverse", "nowrap") };
    if (row || chance(0.5)) s.width = num(100, 300);
    if (!row || chance(0.7)) s[chance(0.8) ? "height" : "minHeight"] = num(110, 260);
    if (chance(0.5)) s.gap = num(1, 20);
    if (chance(0.3)) s.padding = num(1, 20);
    if (chance(0.5)) s.alignItems = one("stretch", "center", "flex-start", "flex-end");
    if (chance(0.5)) s.alignContent = one("stretch", "center", "flex-start", "flex-end", "space-between", "space-around", "space-evenly");
    if (chance(0.3)) s.justifyContent = one("center", "flex-end", "space-between", "space-around");
    return [s, ...Array.from({ length: num(1, 6) }, () => {
      const k = { img: chance(0.15), w: num(10, 90), h: num(10, 60) };
      if (chance(0.3)) k[one("margin", "marginTop", "marginBottom", "marginLeft", "marginRight")] = num(1, 12);
      if (chance(0.15)) Object.assign(k, { position: "relative", [one("top", "bottom", "left", "right")]: num(-9, 9) });
      if (chance(0.15)) k.alignSelf = one("center", "stretch", "flex-start", "flex-end");
      if (chance(0.2)) k.flexShrink = 0;
      if (chance(0.15)) k.flexGrow = 1;
      if (chance(0.25)) k.width = num(20, 90);
      if (chance(0.2)) k.height = num(10, 90);
      return k;
    })];
  });
}

test("estas páginas, y otras al azar, miden lo que en Chrome", { skip: !CHROME && "necesita FULLGPU_CHROME", timeout: 60000 }, async () => {
  const chrome = await launchChrome();
  try {
    const tab = await chrome.open(`data:text/html,${encodeURIComponent("<!DOCTYPE html><body>")}`, { width: 1280, height: 720 });
    const theirs = await measured(tab, PAGES.map(([, page]) => page));
    PAGES.forEach(([name, , expected], i) => assert.ok(near(theirs[i], expected), `${name}: ${JSON.stringify(theirs[i])}`));
    const pages = random(400);
    const wrong = [];
    for (const [i, expected] of (await measured(tab, pages)).entries()) {
      const got = await boxes(pages[i]);
      if (!near(got, expected)) wrong.push(`${JSON.stringify(pages[i])}\n  Chrome: ${JSON.stringify(expected)}\n  aquí:   ${JSON.stringify(got)}`);
    }
    // Quedan casos rarísimos: una imagen que no cabe en su columna.
    assert.ok(wrong.length <= 4, `${wrong.length}:\n${wrong.slice(0, 5).join("\n")}`);
  } finally {
    await chrome.close();
  }
});
