// <iframe> y <IFrame> en el layout y en la compilación, con una cámara de mentira en vez de un navegador (el de verdad, en pages.test.mjs).
import { test } from "node:test";
import assert from "node:assert/strict";
import { createElement as h, useState, useEffect, useRef } from "./react.mjs";
import { AbsoluteFill, continueRender, delayRender, IFrame, staticFile, useCurrentFrame } from "./remotion.mjs";
import { Root } from "./runtime.mjs";
import { layoutFrame } from "./layout.mjs";
import { setWarn } from "./env.mjs";
import { compile, composition } from "../compose.mjs";
import { bitmapStore } from "../bitmap.mjs";

const CONFIG = { id: "T", width: 1000, height: 1000, fps: 30, durationInFrames: 300 };
const measure = async (specs) => specs.map((s) => ({ width: s.text.length * s.fontSize * 0.5, lines: 1, normalLineHeight: s.fontSize * 1.25 }));

/** Una cámara que apunta lo que le piden y da un color. */
const camera = (answer = () => ({})) => {
  const asked = [];
  return {
    asked,
    async capture(spec) {
      asked.push(spec);
      const [width, height] = [spec.width, spec.height].map((v) => Math.round(v * spec.scale * spec.zoom));
      return { data: new Uint8Array(width * height * 4).fill(asked.length), width, height, notes: [], ...answer(spec) };
    },
  };
};

/** Compila unos fotogramas de un componente, y da lo que se ha pintado. */
async function film(el, { pages = camera(), frames = 1, scale = 1, warnings = [], bitmaps = bitmapStore({ discard: true }), ...rest } = {}) {
  const root = new Root();
  const warn = (m) => warnings.push(m);
  setWarn(warn);
  const comp = composition({ ...CONFIG, ...rest, durationInFrames: frames, background: "transparent" }, async ({ frame }) => layoutFrame(await root.render(el, { ...CONFIG, frame }), { ...CONFIG, measure, warn, scale, pages }));
  const layout = await compile(comp, { scale, warn, bitmaps, measure });
  root.unmount();
  return { layout, warnings: [...new Set(warnings)], asked: pages?.asked };
}

/** Cajas { x, y, width, height } de los nodos con ese tipo, en px de la página. */
function boxes(nodes, type, [x, y] = [0, 0]) {
  return nodes.flatMap((n) => {
    if (n.type === "group") return boxes(n.children, type, [x + (n.x ?? 0), y + (n.y ?? 0)]);
    return n.type === type ? [{ ...n, x: x + n.x, y: y + n.y }] : [];
  });
}
async function place(el, warnings = []) {
  const root = new Root();
  setWarn((m) => warnings.push(m));
  const host = await root.render(el, { ...CONFIG, frame: 0 });
  return layoutFrame(host, { ...CONFIG, measure, warn: (m) => warnings.push(m), pages: camera() });
}

// Medidas por fuera (con el borde) en Chrome 157 y 159, con `* { box-sizing: border-box }` como en la página de Remotion:
// getBoundingClientRect() de los mismos elementos.
const IN_CHROME = {
  "suelto": [{ width: 400 }, [{}], [[0, 0, 304, 154]]],
  "con atributos": [{ width: 400 }, [{ width: 100, height: "50" }], [[0, 0, 100, 50]]],
  "atributos en %": [{ width: 400, height: 200 }, [{ width: "50%", height: "50%" }], [[0, 0, 200, 100]]],
  "frameBorder": [{ width: 400 }, [{ width: 100, height: 50, frameBorder: "0" }], [[0, 0, 100, 50]]],
  "manda el style": [{ width: 400 }, [{ width: 100, height: 50, style: { width: 120, border: "none" } }], [[0, 0, 120, 50]]],
  "absoluto con inset 0 no se estira": [{ width: 400, height: 300 }, [{ style: { position: "absolute", inset: 0 } }], [[0, 0, 304, 154]]],
  "absoluto al 100%": [{ width: 400, height: 300 }, [{ style: { position: "absolute", inset: 0, width: "100%", height: "100%", border: "none" } }], [[0, 0, 400, 300]]],
  "absoluto a la derecha": [{ width: 400, height: 300 }, [{ style: { position: "absolute", right: 10, bottom: 10 } }], [[86, 136, 304, 154]]],
  "aspect-ratio": [{ width: 400 }, [{ style: { width: "100%", aspectRatio: "16 / 9", border: 0, display: "block" } }], [[0, 0, 400, 225]]],
  "aspect-ratio sin ancho": [{ width: 400 }, [{ style: { aspectRatio: "2 / 1", border: 0, display: "block" } }], [[0, 0, 400, 200]]],
  "fila": [{ width: 800, height: 200, display: "flex" }, [{}, { style: { flex: 1 } }, { style: { alignSelf: "center", height: 40 } }], [[0, 0, 304, 200], [304, 0, 304, 200], [608, 80, 304, 40]]],
  "fila sin sitio": [{ width: 400, height: 200, display: "flex" }, [{}, {}], [[0, 0, 304, 200], [304, 0, 304, 200]]],
  "fila sin sitio, con anchos": [{ width: 400, height: 200, display: "flex" }, [{ style: { width: 500 } }, { style: { width: 100 } }], [[0, 0, 304, 200], [304, 0, 100, 200]]],
  "fila, con padding": [{ width: 800, height: 300, display: "flex" }, [{ style: { border: "none", padding: 10 } }], [[0, 0, 320, 300]]],
  "columna": [{ width: 400, height: 500, display: "flex", flexDirection: "column" }, [{}, { style: { flex: 1 } }, { style: { alignSelf: "center" } }], [[0, 0, 400, 154], [0, 154, 400, 192], [48, 346, 304, 154]]],
  "columna centrada": [{ width: 400, height: 500, display: "flex", flexDirection: "column", alignItems: "center", justifyContent: "center" }, [{ style: { border: 0 } }], [[50, 175, 300, 150]]],
  "rejilla": [{ width: 800, display: "grid", gridTemplateColumns: "1fr 1fr", gridTemplateRows: "250px" }, [{}, { style: { justifySelf: "stretch", alignSelf: "stretch" } }], [[0, 0, 304, 154], [400, 0, 400, 250]]],
  "rejilla al 100%": [{ width: 800, display: "grid", gridTemplateColumns: "1fr 1fr", gridTemplateRows: "250px" }, [{ style: { width: "100%", height: "100%", border: 0 } }, { width: 100, height: 100 }], [[0, 0, 400, 250], [400, 0, 100, 100]]],
  "alto en % de un alto que no se sabe": [{ width: 400 }, [{ style: { height: "50%" } }], [[0, 0, 304, 154]]],
  "max-width": [{ width: 200 }, [{ style: { maxWidth: "100%" } }], [[0, 0, 200, 154]]],
  "más ancho que su caja": [{ width: 200 }, [{}], [[0, 0, 304, 154]]],
  "en bloque y centrado": [{ width: 400 }, [{ style: { display: "block", margin: "0 auto", width: 200, height: 60 } }], [[100, 0, 200, 60]]],
  "con padding": [{ width: 400 }, [{ width: 100, height: 50, style: { padding: 10, borderWidth: 5 } }], [[0, 0, 100, 50]]],
  "min-width y max-height": [{ width: 400 }, [{ style: { minWidth: 350, maxHeight: 80 } }], [[0, 0, 350, 80]]],
};
for (const [name, [outer, frames, expected]] of Object.entries(IN_CHROME)) {
  test(`caja de un <iframe> como en Chrome: ${name}`, async () => {
    const warnings = [];
    const nodes = await place(h("div", { style: { position: "relative", ...outer } }, ...frames.map((p, key) => h("iframe", { ...p, src: "a.html", key }))), warnings);
    const inner = boxes(nodes, "bitmap");
    assert.equal(inner.length, frames.length);
    assert.deepEqual(warnings, []);
    inner.forEach((b, i) => {
      const { style = {}, frameBorder } = frames[i];
      const edge = (frameBorder || style.border === 0 || style.border === "none" ? 0 : (style.borderWidth ?? 2)) + (style.padding ?? 0);
      assert.deepEqual([b.x - edge, b.y - edge, b.width + 2 * edge, b.height + 2 * edge], expected[i], `el ${i + 1}º`);
    });
  });
}

test("el borde de siempre: 2 px hundidos, grises aunque la letra sea de otro color", async () => {
  const nodes = await place(h("div", { style: { color: "red" } }, h("iframe", { src: "a.html" }), h("iframe", { src: "a.html", style: { borderColor: "blue" } }), h("iframe", { src: "a.html", style: { borderStyle: "solid" } })));
  const colors = (n) => JSON.stringify(n).match(/rgba?\([^)]*\)|#[0-9a-f]{6}\b|"red"/gi) ?? [];
  const all = colors(nodes).join(" ");
  assert.match(all, /rgba\(154, 154, 154, 1\)/);
  assert.match(all, /#eeeeee|rgba\(238, 238, 238, 1\)/);
  assert.match(all, /rgba\(0, 0, 171, 1\)/);
});

test("lo que se le pide a la cámara: contenido, tamaño por dentro y atributos", async () => {
  const { asked, warnings, layout } = await film(h(IFrame, { src: staticFile("a.html?x=1"), width: 400, height: 200, sandbox: "allow-scripts", allow: "autoplay", allowFullScreen: true, referrerPolicy: "no-referrer", scrolling: "no", title: "t", delayRenderTimeoutInMilliseconds: 500, delayRenderRetries: 2, style: { border: "none", borderRadius: 20, colorScheme: "dark" } }));
  assert.deepEqual(asked, [{ src: "a.html?x=1", width: 400, height: 200, scale: 1, zoom: 1, attributes: { sandbox: "allow-scripts", allow: "autoplay", allowfullscreen: "", referrerpolicy: "no-referrer", scrolling: "no" }, colorScheme: "dark", timeout: 500, retries: 2 }]);
  assert.deepEqual(warnings, []);
  const [draw] = layout.frames[0].draws;
  assert.deepEqual([draw.kind, draw.quad, draw.radius], ["image", [0, 0, 400, 200], 20]);
  assert.equal((await film(h("div", { style: { colorScheme: "dark" } }, h("iframe", { srcDoc: "x" })))).asked[0].colorScheme, "dark");
  assert.deepEqual((await film(h("iframe", { srcDoc: "<p>a", src: "b.html" }))).asked, [{ srcDoc: "<p>a", width: 300, height: 150, scale: 1, zoom: 1, attributes: {} }]);
});

test("la foto se hace a la escala a la que se ve: la de la salida, y aparte lo que la amplía un transform", async () => {
  const inside = (transform) => h("div", { style: { transform: "scale(2)", transformOrigin: "0 0" } }, h("div", { style: { transform } }, h("iframe", { srcDoc: "x", width: 100, height: 50, frameBorder: 0 })));
  const { asked: [a], layout } = await film(inside("scale(1.5)"), { scale: 2 });
  assert.deepEqual([a.width, a.height, a.scale, a.zoom], [100, 50, 2, 3]);
  assert.deepEqual([layout.images[0].raw.width, layout.images[0].raw.height], [600, 300]);
  // Girada, el motor la vuelve a muestrear: con el doble de píxeles las letras no salen borrosas.
  assert.equal((await film(inside("rotate(30deg) scale(1.5)"), { scale: 2 })).asked[0].zoom, 6);
});

test("una foto por contenido: la misma para todos los fotogramas, o una para cada uno", async () => {
  const same = await film(h("iframe", { srcDoc: "x" }), { frames: 6 });
  assert.equal(same.layout.images.length, 1);
  const Each = () => h("iframe", { srcDoc: `<p>${useCurrentFrame()}` });
  const each = await film(h(Each), { frames: 6 });
  assert.deepEqual([each.layout.images.length, new Set(each.asked.map((a) => a.srcDoc)).size], [6, 6]);
  // Aunque los píxeles salgan iguales, cada fotograma pide el suyo.
  assert.deepEqual(each.layout.frames.map((f) => f.draws.find((d) => d.kind === "image").id), each.layout.images.map((i) => i.id));
});

test("lo que dice la cámara sale como aviso, y sin foto queda solo la caja", async () => {
  const none = camera(() => ({ data: undefined, width: undefined, height: undefined, notes: ["no hay navegador"] }));
  const { warnings, layout } = await film(h("iframe", { src: "a.html", style: { background: "red" } }), { pages: none, frames: 3 });
  assert.deepEqual(warnings, ["<iframe>: no hay navegador"]);
  assert.ok(layout.frames[0].draws.length >= 1);
  const { warnings: other } = await film(h(IFrame, { src: "a.html" }), { pages: null });
  assert.match(other.join(), /<iframe> is not drawn here: there is no browser to draw a\.html/);
});

test("lo invisible no pide foto, y lo oculto guarda su sitio", async () => {
  assert.deepEqual((await film(h("iframe", { src: "a.html", style: { opacity: 0 } }))).asked, []);
  assert.deepEqual((await film(h("iframe", { src: "a.html", style: { visibility: "hidden" } }))).asked, []);
  assert.deepEqual((await film(h("iframe", { src: "a.html", style: { display: "none" } }))).asked, []);
  assert.deepEqual((await film(h("iframe", {}))).asked, []); // sin nada que cargar
  // Al revisar solo el sonido no se pinta nada.
  assert.deepEqual((await film(h("iframe", { src: "a.html" }), { bitmaps: null })).asked, []);
});

test("onLoad: se llama al montarlo y con cada contenido nuevo, y puede tener el render esperando", async () => {
  const loads = [];
  const Page = ({ tag }) => {
    const frame = useCurrentFrame();
    const [handle] = useState(() => delayRender("página"));
    const [text, setText] = useState("espera");
    return h("div", null, h("div", null, text), h(tag, { src: `a.html?n=${frame >> 1}`, onLoad: (e) => {
      loads.push([frame, e.type]);
      setText("ya");
      continueRender(handle);
    } }));
  };
  for (const tag of ["iframe", IFrame]) {
    loads.length = 0;
    const { layout, warnings } = await film(h(Page, { tag }), { frames: 4 });
    assert.deepEqual(loads, [[0, "load"], [2, "load"]]);
    assert.deepEqual([layout.scene.texts.map((t) => t.text), warnings], [["ya"], []]);
  }
});

test("una ampliación que cambia no pide una foto por fotograma, pero lo quieto sale a su tamaño exacto", async () => {
  const zooms = async (at, frames) => {
    const Page = () => h("div", { style: { transform: `scale(${at(useCurrentFrame())})` } }, h("iframe", { srcDoc: "x" }));
    return (await film(h(Page), { frames })).asked.map((a) => a.zoom);
  };
  assert.deepEqual([...new Set(await zooms(() => 1.3, 5))], [1.3]);
  // Creciendo, cada foto vale mientras no se quede pequeña ni sobre más de 1,41.
  const grown = new Set(await zooms((f) => 1 + f / 30, 60));
  assert.ok(grown.size <= 5, [...grown].join());
  const steps = [...grown];
  for (let f = 0; f < 60; f++) assert.ok(steps.some((z) => z >= 1 + f / 30 - 1e-3 && z <= (1 + f / 30) * 1.415), `fotograma ${f}`);
  // Al pararse, la suya.
  assert.equal((await zooms((f) => Math.min(1 + f / 30, 1.2), 20)).at(-1), 1.2);
});

test("<IFrame> con los props de tiempo de una secuencia", async () => {
  const { asked, layout } = await film(h(IFrame, { srcDoc: "x", from: 2, durationInFrames: 1 }), { frames: 4 });
  assert.equal(asked.length, 1);
  assert.deepEqual(layout.frames.map((f) => f.draws.length > 0), [false, false, true, false]);
});

test("una ref se queda vacía, y se avisa: la página no está en este proceso", async () => {
  const Page = () => {
    const ref = useRef(null);
    useEffect(() => ref.current?.contentWindow.postMessage("x", "*"));
    return h(IFrame, { ref, src: "a.html" });
  };
  assert.match((await film(h(Page))).warnings.join(), /<iframe ref> stays empty/);
});

test("dentro de un padre girado y translúcido se pinta con su opacidad", async () => {
  const { layout } = await film(h(AbsoluteFill, { style: { opacity: 0.5 } }, h("iframe", { srcDoc: "x", frameBorder: 0 })));
  assert.match(JSON.stringify(layout.frames[0].draws), /"opacity":0\.5/);
});
