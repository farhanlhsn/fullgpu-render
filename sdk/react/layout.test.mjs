// Tests del layout: nodos anfitrión (div, img, video, audio, texto) con estilos CSS -> flexbox (Yoga) -> nodos del SDK.
// Los textos se miden con un medidor falso (ancho = 0,5 x tamaño por carácter, línea normal = 1,25 x tamaño).
import { test } from "node:test";
import assert from "node:assert/strict";
import { createElement as h } from "./react.mjs";
import { AbsoluteFill, Sequence, Video, Audio, Img, useCurrentFrame } from "./remotion.mjs";
import { Matte } from "./matte.mjs";
import { renderFrame } from "./runtime.mjs";
import { elementSize, layoutFrame, SUPPORTED_STYLE } from "./layout.mjs";
import { compile, composition } from "../compose.mjs";

const CONFIG = { id: "T", width: 1920, height: 1080, fps: 30, durationInFrames: 300 };

export async function fakeMeasure(specs) {
  return specs.map((s) => {
    const natural = s.text.length * s.fontSize * 0.5;
    const wraps = s.maxWidth != null && natural > s.maxWidth;
    return { width: wraps ? s.maxWidth : natural, lines: wraps ? Math.ceil(natural / Math.max(1, s.maxWidth)) : 1, normalLineHeight: s.fontSize * 1.25 };
  });
}

async function draw(el, { frame = 0, warnings = [], measure = fakeMeasure } = {}) {
  const host = renderFrame(el, { ...CONFIG, frame });
  return resolve(await layoutFrame(host, { ...CONFIG, measure, warn: (m) => warnings.push(m) }));
}

/** Aplana los grupos del SDK a coordenadas absolutas para comparar. */
function resolve(nodes, ctx = { x: 0, y: 0, s: 1, o: 1 }, out = []) {
  for (const n of nodes) {
    if (n.type === "group") {
      resolve(n.children, { x: ctx.x + (n.x ?? 0) * ctx.s, y: ctx.y + (n.y ?? 0) * ctx.s, s: ctx.s * (n.scale ?? 1), o: ctx.o * (n.opacity ?? 1) }, out);
      continue;
    }
    const r = { ...n, opacity: ctx.o * (n.opacity ?? 1) };
    if ("x" in n) r.x = ctx.x + n.x * ctx.s;
    if ("y" in n) r.y = ctx.y + n.y * ctx.s;
    for (const k of ["width", "height", "radius", "size"]) if (k in n) r[k] = Array.isArray(n[k]) ? n[k] : n[k] * ctx.s;
    out.push(r);
  }
  return out;
}

const near = (a, b, msg) => assert.ok(Math.abs(a - b) < 0.01, `${msg ?? ""}: ${a} != ${b}`);

test("AbsoluteFill con fondo: un rectángulo que ocupa el lienzo", async () => {
  const [r] = await draw(h(AbsoluteFill, { style: { background: "#F4F1EC" } }));
  assert.deepEqual([r.type, r.x, r.y, r.width, r.height, r.color], ["rect", 0, 0, 1920, 1080, "#F4F1EC"]);
});

test("div absoluto con padding, radio y sombra; el hijo al 100% ocupa la caja de contenido", async () => {
  const el = h(AbsoluteFill, null,
    h("div", { style: { position: "absolute", left: 100, top: 50, padding: 16, background: "#121214", borderRadius: 60, boxShadow: "0 40px 80px rgba(31,31,31,0.28)" } },
      h("div", { style: { width: 400, height: 300, borderRadius: 44, overflow: "hidden", background: "red" } })));
  const [outer, inner] = await draw(el);
  assert.deepEqual([outer.x, outer.y, outer.width, outer.height, outer.radius], [100, 50, 432, 332, 60]);
  assert.deepEqual(outer.shadow, { x: 0, y: 40, blur: 80, color: "rgba(31,31,31,0.28)", clip: true });
  assert.deepEqual([inner.x, inner.y, inner.width, inner.height, inner.radius], [116, 66, 400, 300, 44]);
});

test("flexbox: fila centrada con gap", async () => {
  const box = (c) => h("div", { style: { width: 100, height: 100, background: c } });
  const el = h("div", { style: { position: "absolute", left: 0, top: 0, width: 1000, height: 400, display: "flex", justifyContent: "center", alignItems: "center", gap: 30 } }, box("red"), box("green"), box("blue"));
  const rects = await draw(el);
  assert.deepEqual(rects.map((r) => [r.x, r.y]), [[320, 150], [450, 150], [580, 150]]);
});

test("texto centrado con translateY(-50%): la línea queda centrada en top", async () => {
  const el = h(AbsoluteFill, null,
    h("div", { style: { position: "absolute", left: 0, right: 0, top: 105, transform: "translateY(-50%)", textAlign: "center", font: '600 64px "Segoe UI", sans-serif', color: "#1F1F1F" } }, "Rendered on the GPU"));
  const [t] = await draw(el);
  assert.equal(t.type, "text");
  assert.equal(t.text, "Rendered on the GPU");
  near(t.x, 960, "x");
  near(t.y, 105, "y");
  assert.deepEqual([t.size, t.weight, t.color, t.font, t.lineHeight], [64, 600, "#1f1f1f", '"Segoe UI", sans-serif', "normal"]);
  assert.equal(t.maxWidth, undefined);
});

test("texto alineado a la izquierda o a la derecha dentro de su caja", async () => {
  const line = (textAlign) => h("div", { style: { position: "absolute", left: 100, top: 0, width: 1000, fontSize: 20, lineHeight: "30px", textAlign } }, "abcd");
  const [l] = await draw(line("left"));
  const [r] = await draw(line("right"));
  near(l.x, 100 + 20, "izquierda"); // 4 caracteres x 10 px = 40 de ancho
  near(r.x, 1100 - 20, "derecha");
  near(l.y, 15, "centro de la línea");
  assert.equal(l.lineHeight, 30);
});

test("texto que no cabe: se parte al ancho de la caja y crece en alto", async () => {
  const el = h("div", { style: { position: "absolute", left: 0, top: 0, width: 200, fontSize: 20, lineHeight: 1.5, textAlign: "left" } }, "x".repeat(50));
  const [t] = await draw(el);
  assert.equal(t.maxWidth, 200);
  assert.equal(t.textAlign, "left");
  near(t.x, 100, "centro de la caja partida");
  near(t.y, (3 * 30) / 2, "tres líneas de 30");
});

test("herencia: color, tamaño y familia vienen del ancestro; por defecto Times New Roman negro de 16 px", async () => {
  const [a] = await draw(h("div", { style: { color: "rgba(255,0,0,0.5)", fontFamily: "Inter", fontSize: 30 } }, h("div", null, "hola")));
  assert.deepEqual([a.color, a.font, a.size, a.opacity], ["#ff0000", "Inter", 30, 0.5]);
  const [b] = await draw(h("div", { style: { textTransform: "uppercase" } }, "hola"));
  assert.deepEqual([b.text, b.color, b.font, b.size, b.weight], ["HOLA", "#000000", '"Times New Roman", serif', 16, 400]);
});

test("los hijos en línea sin estilo propio se juntan en un solo texto", async () => {
  const [t, ...rest] = await draw(h("div", null, "Hola ", h("span", null, "mundo"), "!"));
  assert.equal(t.text, "Hola mundo!");
  assert.equal(rest.length, 0);
});

const pieces = (t) => t.text.map((p) => (typeof p === "string" ? p : [p.text, Object.fromEntries(Object.entries(p).filter(([k]) => k !== "text"))]));

test("los hijos en línea con estilo son trozos del mismo texto, con lo que cambia cada uno", async () => {
  const warnings = [];
  const el = h("div", { style: { fontFamily: "Inter", fontSize: 40, color: "#112233" } },
    "Uno ", h("strong", null, "dos"), " ", h("em", { style: { color: "hsl(0, 100%, 50%)" } }, "tres ", h("span", { style: { fontSize: "2em", letterSpacing: "0.1em", opacity: 0.5 } }, "cuatro")));
  const [t, ...rest] = await draw(el, { warnings });
  assert.equal(rest.length, 0);
  assert.deepEqual([t.size, t.weight, t.font, t.color, t.opacity], [40, 400, "Inter", "#112233", 1]);
  assert.deepEqual(pieces(t), [
    "Uno ",
    ["dos", { weight: 700 }],
    " ",
    ["tres ", { color: "rgba(255, 0, 0, 1)", italic: true }],
    ["cuatro", { size: 80, color: "rgba(255, 0, 0, 1)", italic: true, letterSpacing: 8, opacity: 0.5 }],
  ]);
  assert.deepEqual(warnings, []);
});

test("los espacios se colapsan a través de los trozos y <br> los parte, como en un solo texto", async () => {
  const b = (...c) => h("b", null, ...c);
  const joined = async (...c) => {
    const [t] = await draw(h("div", null, ...c));
    return Array.isArray(t.text) ? pieces(t).map((p) => (Array.isArray(p) ? `<${p[0]}>` : p)).join("") : t.text;
  };
  assert.equal(await joined("  a ", b(" b "), " c  "), "a <b >c");
  assert.equal(await joined("a", b("\n  b"), "\n"), "a< b>");
  assert.equal(await joined("a ", h("br"), b(" b"), h("br")), "a\n<b>");
  assert.equal(await joined(b("a"), b("b")), "<ab>", "trozos seguidos con el mismo estilo son uno");
  const [t] = await draw(h("div", { style: { whiteSpace: "pre" } }, "a  ", b(" b\n"), "c"));
  assert.deepEqual(pieces(t), ["a  ", [" b\n", { weight: 700 }], "c"]);
  const [u] = await draw(h("div", { style: { textTransform: "uppercase" } }, "a ", h("span", { style: { textTransform: "none" } }, "b")));
  assert.equal(u.text, "A b", "mismo estilo al pintar: un texto normal");
});

test("cursiva y espacio entre letras de una caja: se heredan y el em se calcula donde se escribe", async () => {
  const warnings = [];
  const el = h("div", { style: { fontSize: 50, letterSpacing: "0.1em", fontStyle: "italic" } }, h("div", { style: { fontSize: 100 } }, "a"), h("div", { style: { letterSpacing: "normal", fontStyle: "normal" } }, "b"));
  const [a, b] = await draw(el, { warnings });
  assert.deepEqual([a.text, a.italic, a.letterSpacing], ["a", true, 5]);
  assert.deepEqual([b.text, b.italic, b.letterSpacing], ["b", undefined, undefined]);
  assert.deepEqual(warnings, []);
  await draw(h("div", { style: { letterSpacing: "1foo" } }, "a"), { warnings });
  assert.match(warnings.join(), /letterSpacing/);
});

test("la altura de línea de cada trozo sigue a CSS: un número va con su tamaño, un largo se hereda", async () => {
  const el = (lineHeight, inner = {}) => h("div", { style: { fontSize: 40, lineHeight } }, "a", h("span", { style: { fontSize: 80, ...inner } }, "b"));
  const heights = async (...a) => {
    const [t] = await draw(el(...a));
    return [t.lineHeight, t.text[1].lineHeight];
  };
  assert.deepEqual(await heights("normal"), ["normal", undefined]);
  assert.deepEqual(await heights(1.5), [60, 120]);
  assert.deepEqual(await heights("60px"), [60, undefined]);
  assert.deepEqual(await heights("1.5em"), [60, undefined], "em y % se calculan en quien los escribe");
  assert.deepEqual(await heights("150%"), [60, undefined]);
  assert.deepEqual(await heights(1.5, { lineHeight: "normal" }), [60, "normal"]);
});

test("un texto con estilos ocupa el alto que mide el motor y se mide sin repetir por el color", async () => {
  const asked = [];
  const measure = async (specs) => (asked.push(...specs), specs.map((s) => ({ width: 100, lines: 2, normalLineHeight: 50, height: s.spans || s.italic ? 170 : 100 })));
  const run = async (color) => resolve(await layoutFrame(renderFrame(h("div", null, h("div", null, "a ", h("b", { style: { color } }, "b")), h("div", { style: { fontStyle: "italic" } }, "c")), { ...CONFIG, frame: 0 }), { ...CONFIG, measure }));
  const [t, c] = await run("red");
  assert.deepEqual([t.y, c.y], [85, 170 + 85]);
  assert.deepEqual(asked[0].spans, [{ text: "a " }, { text: "b", weight: 700 }]);
  assert.equal(asked[0].normalLineHeight, true);
  const before = asked.length;
  await run("blue");
  assert.equal(asked.length, before);
});

test("lo que no se puede aplicar a un trozo se avisa; display saca al hijo del texto o lo oculta", async () => {
  const warnings = [];
  await draw(h("div", null, "a ", h("span", { style: { transform: "scale(2)", width: 4, color: "red", willChange: "transform" } }, "b"), h("sup", null, "c")), { warnings });
  assert.deepEqual(warnings.sort(), [
    'style.transform has no effect on an inline <span>, as in a browser: add display: "inline-block"',
    'style.width on <span> inside a line of text is not supported yet: add display: "inline-block"',
  ]);
  const [t] = await draw(h("div", null, "a", h("span", { style: { display: "none" } }, "b")));
  assert.equal(t.text, "a");
  const blocks = await draw(h("div", null, h("span", { style: { display: "block" } }, "a"), h("span", { style: { display: "block" } }, "b")));
  assert.deepEqual(blocks.map((b) => [b.text, b.y]), [["a", 10], ["b", 30]]);
});

// ---------- Cajas en línea (display: inline-block): palabras que se mueven solas dentro de un párrafo ----------

/** Medidor de una sola línea que coloca los huecos: 0,5 x tamaño por carácter, línea base a 1 x tamaño y alto 1,25 x tamaño. */
function flowMeasure(asked = []) {
  return async (specs) => {
    asked.push(...specs);
    return specs.map((s) => {
      const parts = s.spans ?? [{ text: s.text }];
      const above = Math.max(s.fontSize, ...parts.map((p) => p.box?.[2] ?? 0));
      const below = Math.max(s.fontSize * 0.25, ...parts.map((p) => (p.box ? p.box[1] - p.box[2] : 0)));
      let x = 0;
      const boxes = [];
      for (const p of parts) {
        if (p.box) boxes.push([x, above - p.box[2]]);
        x += p.box ? p.box[0] : p.text.length * (p.fontSize ?? s.fontSize) * 0.5;
      }
      const wraps = s.maxWidth != null && x > s.maxWidth;
      return { width: wraps ? s.maxWidth : x, lines: wraps ? 2 : 1, normalLineHeight: s.fontSize * 1.25, height: (above + below) * (wraps ? 2 : 1), baseline: above, boxes };
    });
  };
}
const word = (style, ...c) => h("span", { style: { display: "inline-block", ...style } }, ...c);
const flow = async (el, { warnings = [], measure = flowMeasure() } = {}) =>
  layoutFrame(renderFrame(el, { ...CONFIG, frame: 0 }), { ...CONFIG, measure, warn: (m) => warnings.push(m) });

test("una palabra inline-block ocupa su sitio en la línea y se transforma en torno a su centro sin mover a las demás", async () => {
  const warnings = [];
  const el = (transform) => h("div", { style: { fontSize: 20, position: "absolute", left: 100, top: 50 } }, "ab ", word({ margin: "0 10px", transform, opacity: 0.5 }, "cd"), " ef");
  const [para, w, ...rest] = resolve(await flow(el("scale(2)"), { warnings }));
  assert.equal(rest.length, 0);
  // "ab " mide 30; la caja, 10 + 20 + 10; " ef", 30.
  assert.deepEqual(para.text, ["ab ", { text: "\uFFFC", box: [40, 25, 20] }, " ef"]);
  assert.deepEqual([para.x, para.y, para.opacity], [150, 62.5, 1]);
  assert.deepEqual([w.text, w.x, w.y, w.size, w.opacity], ["cd", 150, 62.5, 40, 0.5], "crece desde su centro: x = 100 + 30 + 10 + 10");
  const [same, still] = resolve(await flow(el("translateY(-8px)")));
  assert.deepEqual([same.text, same.x, still.x, still.y], [para.text, para.x, 150, 54.5]);
  assert.deepEqual(warnings, []);
});

test("animar una palabra no cambia el texto del párrafo ni se vuelve a medir", async () => {
  const asked = [];
  const measure = flowMeasure(asked);
  const el = (deg) => h("h1", null, "uno ", word({ rotate: `${deg}deg`, filter: `blur(${deg}px)` }, "dos"));
  await flow(el(1), { measure });
  const before = asked.length;
  const nodes = await flow(el(2), { measure });
  assert.equal(asked.length, before);
  const find = (ns, ok) => ns.flatMap((n) => [...(ok(n) ? [n] : []), ...find(n.children ?? [], ok)]);
  assert.equal(find(nodes, (n) => n.rotate === 2 && n.blur === 2).length, 1);
});

test("padding, fondo y estilos heredados de una palabra; un párrafo solo de cajas no pinta texto propio", async () => {
  const el = h("div", { style: { fontSize: 20, color: "#ff0000" } },
    word({ padding: "5px 10px", background: "#00ff00", borderRadius: 6 }, "ab"), " ", h("em", { style: { opacity: 0.5 } }, word({ marginLeft: 8 }, "cd")));
  const [bg, ab, cd, ...rest] = resolve(await flow(el));
  assert.equal(rest.length, 0);
  assert.deepEqual([bg.type, bg.x, bg.y, bg.width, bg.height, bg.radius], ["rect", 0, 0, 40, 35, 6]);
  assert.deepEqual([ab.text, ab.x, ab.y, ab.color], ["ab", 20, 17.5, "#ff0000"]);
  // La segunda caja: 40 + 10 de espacio + 8 de margen, con su línea base (20) a la altura de la primera (25).
  assert.deepEqual([cd.text, cd.x, cd.y, cd.italic, cd.opacity], ["cd", 68, 17.5, true, 0.5]);
});

test("una caja en línea más ancha que la línea se ajusta a ella, y sin texto se apoya en la línea base", async () => {
  const nodes = resolve(await flow(h("div", { style: { fontSize: 20, width: 100, position: "absolute" } }, word({}, "x".repeat(30)))));
  assert.deepEqual([nodes[0].maxWidth, nodes[0].x], [100, 50]);
  const asked = [];
  await flow(h("div", { style: { fontSize: 20 } }, "a", word({ width: 30, height: 12, background: "red" }), word({ overflow: "hidden" }, "b")), { measure: flowMeasure(asked) });
  assert.deepEqual(asked.at(-1).spans.slice(1).map((s) => s.box), [[30, 12, 12], [10, 25, 25]], "overflow: hidden también usa el borde inferior");
});

test("el texto de una caja en línea se mide siempre con su línea base, también con altura de línea fija", async () => {
  const asked = [];
  await flow(h("div", { style: { fontSize: 20, lineHeight: 1.5 } }, "a ", word({}, "b", h("b", null, "c")), word({}, "d")), { measure: flowMeasure(asked) });
  const of = (t) => asked.find((s) => s.text === t);
  assert.deepEqual([of("d").lineHeight, of("d").normalLineHeight], [30, true], "normalLineHeight pide al motor las medidas de CSS; la altura es la escrita");
  assert.deepEqual(of("bc").spans, [{ text: "b", lineHeight: 30 }, { text: "c", weight: 700, lineHeight: 30 }]);
});

test("para colocar las cajas de un texto partido se mide con la alineación con la que se pinta", async () => {
  const last = async (style, ...c) => {
    const asked = [];
    await flow(h("div", { style: { fontSize: 20, width: 100, ...style } }, ...c), { measure: flowMeasure(asked) });
    return asked.filter((s) => s.spans?.some((p) => p.box)).at(-1);
  };
  const long = ["uno dos tres ", word({}, "cuatro")];
  assert.deepEqual([(await last({}, ...long)).textAlign, (await last({}, ...long)).maxWidth], ["left", 100]);
  assert.equal((await last({ textAlign: "right" }, ...long)).textAlign, "right");
  assert.equal((await last({ textAlign: "center" }, "a", h("br"), word({}, "b"))).textAlign, "center", "también con saltos explícitos");
});

test("un texto partido con un elemento con fondo se mide con la alineación con la que se pinta", async () => {
  const asked = [];
  const measure = async (specs) => (asked.push(...specs), partsMeasure(6)(specs));
  const el = h("div", { style: { width: 60 } }, "uno ", h("mark", null, "dos tres"));
  await layoutFrame(renderFrame(el, { ...CONFIG, frame: 0 }), { ...CONFIG, measure });
  assert.deepEqual([asked.at(-1).textAlign, asked.at(-1).maxWidth], ["left", 60]);
});

test("los textos con estilos y las cajas en línea caen en píxeles enteros aunque la línea mida un número con decimales", async () => {
  // Línea de 20,3 px de ancho y 30,4 de alto: el motor redondea el raster hacia arriba y lo centra en (x, y).
  const measure = async (specs) => specs.map((s) => ({ width: 20.3, lines: 1, normalLineHeight: 30.4, height: 30.4, baseline: 20.2, boxes: (s.spans ?? []).filter((p) => p.box).map(() => [5.25, 7.4]) }));
  const out = resolve(await layoutFrame(renderFrame(h("div", { style: { fontSize: 20 } }, h("i", null, "a"), word({}, "b")), { ...CONFIG, frame: 0 }), { ...CONFIG, measure }));
  const [para, b] = out;
  assert.deepEqual([para.x - 21 / 2, para.y - 31 / 2], [0, 0]);
  assert.deepEqual([b.x - 21 / 2, b.y - 31 / 2], [5.25, 7], "la caja cae en una fila entera, como en Chrome; en horizontal, no");
});

test("los textos seguidos de un flex o de una rejilla son una sola caja", async () => {
  for (const display of ["flex", "grid"]) {
    const texts = (await draw(h("div", { style: { display, flexDirection: "column" } }, "Escena ", 3, h("p", null, "aparte"), "fin"))).filter((n) => n.type === "text");
    assert.deepEqual(texts.map((t) => t.text), ["Escena 3", "aparte", "fin"], display);
  }
});

test("cajas dentro de cajas, inline-flex y <div> en línea", async () => {
  const el = h("div", { style: { fontSize: 20 } }, "a ", h("div", { style: { display: "inline-flex", gap: 6 } }, h("span", null, "b"), h("span", null, word({ marginRight: 4 }, "c"), "d")), " e");
  const out = resolve(await flow(el));
  const at = (t) => out.find((n) => n.text === t)?.x;
  assert.deepEqual([at("b"), at("c")], [20 + 5, 20 + 10 + 6 + 5]);
  const inner = out.find((n) => Array.isArray(n.text) && n.text.includes("d"));
  assert.equal(inner.x, 36 + (14 + 10) / 2);
  assert.deepEqual(out[0].text, ["a ", { text: "\uFFFC", box: [40, 25, 20] }, " e"]);
});

test("opacidad y escala alrededor del centro de la caja", async () => {
  const el = h("div", { style: { position: "absolute", left: 0, top: 0, width: 100, height: 100, opacity: 0.5, transform: "scale(2)", background: "#fff" } });
  const [r] = await draw(el);
  assert.deepEqual([r.x, r.y, r.width, r.height, r.opacity], [-50, -50, 200, 200, 0.5]);
});

test("display: none no pinta nada", async () => {
  assert.deepEqual(await draw(h("div", { style: { display: "none", background: "red", width: 10, height: 10 } })), []);
});

test("vídeo recortado por un padre con overflow hidden y radio, con su tramo y fit", async () => {
  const el = h(Sequence, { from: 30, durationInFrames: 60 },
    h("div", { style: { position: "absolute", left: 10, top: 20, width: 400, height: 300, borderRadius: 44, overflow: "hidden" } },
      h(Video, { src: "phone.mp4", trimBefore: 15, muted: true, style: { width: "100%", height: "100%", objectFit: "cover" } })));
  const [v] = await draw(el, { frame: 40 });
  assert.deepEqual(
    [v.type, v.src, v.x, v.y, v.width, v.height, v.radius, v.fit, v.from, v.durationInFrames, v.startFrom, v.playbackRate],
    ["video", "phone.mp4", 10, 20, 400, 300, 44, "cover", 30, 60, 0.5, 1],
  );
});

test("vídeo sin objectFit usa contain (el valor por defecto de <video>)", async () => {
  const warnings = [];
  const [v] = await draw(h(Video, { src: "a.mp4", style: { width: 640, height: 360 } }), { warnings });
  assert.equal(v.fit, "contain");
  assert.deepEqual(warnings, []);
});

test("audio e imagen", async () => {
  const el = h(Sequence, { from: 15 }, h(Audio, { src: "voz.mp3", trimBefore: 30 }), h(Img, { src: "logo.png", style: { position: "absolute", left: 5, top: 6, width: 70, height: 80, borderRadius: 8 } }));
  const [a, img] = await draw(el, { frame: 20 });
  assert.deepEqual([a.type, a.src, a.from, a.startFrom, a.durationInSeconds], ["audio", "voz.mp3", 15, 1, 285 / 30]);
  assert.deepEqual([img.type, img.src, img.x, img.y, img.width, img.height, img.radius], ["image", "logo.png", 5, 6, 70, 80, 8]);
});

/** Audio del layout compilado de un componente, como lo recibe el motor. */
async function mix(render, warnings = []) {
  const Scene = () => render(useCurrentFrame());
  const frame = async ({ frame }) => layoutFrame(renderFrame(h(Scene), { ...CONFIG, frame, sourceDuration: () => 4 }), { ...CONFIG, measure: fakeMeasure, warn: (m) => warnings.push(m) });
  return (await compile({ ...CONFIG, background: "#000000", render: frame }, { probe: async () => ({ w: 640, h: 360 }) })).audio;
}
const box = { style: { width: 640, height: 360 } };

test("<Audio> y <Video> con sonido se mezclan con su volumen y su velocidad", async () => {
  const warnings = [];
  const { file, clips } = await mix(() => [
    h(Audio, { key: 1, src: "musica.mp3", volume: (f) => Math.min(1, f / 30) }),
    h(Sequence, { key: 2, from: 60, durationInFrames: 30 }, h(Video, { src: "charla.mp4", trimBefore: 30, playbackRate: 1.5, volume: 0.8, ...box })),
    h(Video, { key: 3, src: "mudo.mp4", muted: true, ...box }),
    h(Audio, { key: 4, src: "callado.mp3", muted: true }),
  ], warnings);
  assert.equal(file, "musica.mp3");
  assert.deepEqual(clips, [
    { fromSec: 0, srcStartSec: 0, durationSec: 10, volume: [[0, 0], [1, 1], [9.96667, 1]] },
    { file: "charla.mp4", fromSec: 2, srcStartSec: 1, durationSec: 1, rate: 1.5, volume: 0.8 },
  ]);
  assert.deepEqual(warnings, []);
});

test("grade y chromaKey corrigen cualquier elemento entero, antes que su filter y con sus esquinas", async () => {
  const warnings = [];
  const box = { style: { width: 100, height: 50, borderRadius: 10, filter: "blur(2px)" } };
  const el = [
    h(Video, { key: 1, src: "charla.mp4", chromaKey: true, grade: { lut: "/cine.cube" }, ...box }),
    h(AbsoluteFill, { key: 2, grade: { saturation: 0 } }, h("div", { style: { ...box.style, backgroundColor: "red", filter: undefined } })),
    h("div", { key: 3 }, "a ", h("span", { grade: { saturation: 0 } }, "b")),
  ];
  const render = async ({ frame }) => layoutFrame(renderFrame(el, { ...CONFIG, frame }), { ...CONFIG, measure: fakeMeasure, warn: (m) => warnings.push(m) });
  const { frames, images } = await compile({ ...CONFIG, background: "#000000", render }, { range: [0, 1], probe: async () => ({ w: 640, h: 360 }) });
  const find = (draws) => draws.flatMap((d) => [d, ...(d.draws ? find(d.draws) : [])]);
  const filters = find(frames[0].draws).filter((d) => d.filters).map((d) => d.filters.map((f) => f.effect ?? f.kind));
  assert.deepEqual(filters, [["key", "lut", "blur"], ["balance"]]);
  assert.deepEqual(images.map((i) => i.file), ["cine.cube"]);
  assert.deepEqual(warnings, ['grade has no effect on an inline <span>: add display: "inline-block"']);
});

test("un elemento corregido es su propio contexto de apilado, y con mask se corrige antes de recortar", async () => {
  const layer = (z, more) => h("div", { key: z, style: { position: "absolute", zIndex: z, width: 10, height: 10, backgroundColor: "red" }, ...more });
  const [group] = await tree(h("div", { style: { width: 50, height: 50, clipPath: "circle(20px)", maskImage: "linear-gradient(black, transparent)" }, grade: { contrast: 1.2 } }, layer(2), layer(1)));
  const all = (n) => [n, ...[n.children ?? []].flat().flatMap(all)];
  const [graded, ...others] = all(group).filter((n) => n.grade);
  assert.deepEqual([graded.grade, others.length, graded === group], [{ contrast: 1.2 }, 0, false], "va dentro, con el recorte");
  await assert.rejects(compiled(h("div", { style: { width: 10, height: 10, backgroundColor: "red" }, grade: { contrast: "2" } })), /contrast in grade must be a number/);
});

test("los efectos, la sonoridad, el ruido y el duck de <Audio> y <Video> llegan al motor", async () => {
  const warnings = [];
  const { clips } = await mix(() => [
    h(Video, { key: 1, src: "charla.mp4", denoise: true, loudness: -16, audioEffects: [{ type: "highpass", frequency: 80 }], ...box }),
    h(Audio, { key: 2, src: "/musica.mp3", loop: true, duck: { amount: 9, under: "/charla.mp4" } }),
  ], warnings);
  assert.deepEqual([clips[0].denoise, clips[0].loudness, clips[0].effects], [12, -16, [{ type: "highpass", frequency: 80, q: 0.707 }]]);
  assert.deepEqual(clips.slice(1).map((c) => [c.file, c.duck.amount, c.duck.under]), Array(3).fill(["musica.mp3", 9, ["charla.mp4"]]), "cada vuelta, con el archivo que se busca escrito como en su tramo");
  assert.deepEqual(warnings, []);
});

test("un <Audio> que solo está en algunos fotogramas suena solo en ellos, y uno que se silencia calla", async () => {
  const some = await mix((f) => f >= 90 && f < 120 && h(Audio, { src: "a.mp3" }));
  assert.deepEqual(some.clips, [{ fromSec: 3, srcStartSec: 3, durationSec: 1 }]);
  const { clips } = await mix((f) => h(Audio, { src: "a.mp3", muted: f >= 90 && f < 120 }));
  assert.deepEqual(clips[0].volume, [[0, 1], [2.96667, 1], [3, 0], [3.96667, 0], [4, 1], [9.96667, 1]]);
});

test("loop: cada vuelta es un tramo, pegado al anterior aunque no caiga en un fotograma entero", async () => {
  const { clips } = await mix(() => h(Audio, { src: "a.mp3", loop: true, playbackRate: 1.7 }));
  assert.equal(clips.length, Math.ceil((10 * 1.7) / 4));
  for (const [i, c] of clips.entries()) {
    assert.ok(Math.abs(c.fromSec - (i * 4) / 1.7) < 1e-6, `vuelta ${i} en ${c.fromSec}`);
    assert.equal(c.srcStartSec, 0);
    assert.ok(c.volume === undefined);
  }
});

test("avisa de lo que no hace del sonido", async () => {
  const warnings = [];
  await draw([h(Audio, { key: 1, src: "a.mp3", toneFrequency: 1.2 }), h(Audio, { key: 2, src: "a.mp3", loop: true }), h(Video, { key: 3, src: "a.mp4", audioStreamIndex: 1, ...box })], { warnings });
  assert.equal(warnings.length, 3, warnings.join("\n"));
  assert.match(warnings[0], /toneFrequency/);
  assert.match(warnings[1], /loop.*a\.mp3/);
  assert.match(warnings[2], /audioStreamIndex/);
});

/** Dibujos de un elemento compilados para el motor, sin aplanar los grupos. */
async function compiled(el, warnings = []) {
  const render = async ({ frame }) => layoutFrame(renderFrame(el, { ...CONFIG, frame }), { ...CONFIG, measure: fakeMeasure, warn: (m) => warnings.push(m) });
  return (await compile({ ...CONFIG, background: "#000000", render }, { range: [0, 1] })).frames[0].draws;
}

/** Punto (x, y) de un dibujo después del giro de su grupo. */
const turned = ([a, px, py], x, y) => [px + Math.cos(a) * (x - px) - Math.sin(a) * (y - py), py + Math.sin(a) * (x - px) + Math.cos(a) * (y - py)];

test("rotate gira en torno a transform-origin, por defecto el centro, y arrastra a los hijos", async () => {
  const at = (style) => h("div", { style: { position: "absolute", left: 100, top: 200, width: 80, height: 40, background: "red", ...style } });
  const corners = (g) => {
    const [x, y, w, hh] = g.draws[0].rect;
    return [turned(g.rotate, x, y), turned(g.rotate, x + w, y + hh)].flat().map((v) => Math.round(v * 1000) / 1000);
  };
  const [center] = await compiled(at({ transform: "rotate(90deg)" }));
  assert.deepEqual(corners(center), [160, 180, 120, 260]);
  const [corner] = await compiled(at({ transform: "translateX(10px) rotate(90deg) scale(2)", transformOrigin: "0 0" }));
  assert.deepEqual(corners(corner), [110, 200, 30, 360]);
  const [prop] = await compiled(at({ rotate: "0.25turn" }));
  assert.deepEqual(corners(prop), [160, 180, 120, 260], "la propiedad rotate, como el transform");
  const [both] = await compiled(at({ rotate: "30deg", transform: "rotate(60deg)" }));
  assert.deepEqual(corners(both), [160, 180, 120, 260]);
  const [parent] = await compiled(h("div", { style: { position: "absolute", left: 0, top: 0, width: 100, height: 100, transform: "rotate(90deg)" } }, h("div", { style: { width: 20, height: 10, background: "red" } })));
  assert.deepEqual(corners(parent), [100, 0, 90, 20]);
});

test("filter: blur difumina el elemento con sus hijos en su propia escala", async () => {
  const warnings = [];
  const el = h("div", { style: { width: 100, height: 100, background: "red", filter: "blur(6px)", opacity: 0.5, transform: "scale(2)" } }, h("div", { style: { width: 10, height: 10, background: "blue" } }));
  const [g] = await compiled(el, warnings);
  assert.deepEqual([g.kind, g.blur, g.opacity, g.draws.length, g.rotate], ["group", 12, 0.5, 2, undefined]);
  assert.deepEqual(warnings, []);
});

test("lo que filter no soporta se avisa y el elemento se pinta igual", async () => {
  const warnings = [];
  const [r] = await draw(h("div", { style: { width: 10, height: 10, background: "red", filter: "url(#x)" } }), { warnings });
  assert.equal(r.type, "rect");
  assert.match(warnings.join("\n"), /filter url\(#x\): it is not supported/);
});

test("border: un rect con trazo (con o sin fondo) y radio recortado a la mitad de la caja", async () => {
  const [line] = await draw(h("div", { style: { position: "absolute", left: 0, top: 0, width: 100, height: 50, border: "2px solid #fff" } }));
  assert.deepEqual([line.x, line.y, line.width, line.height, line.color, line.border], [0, 0, 100, 50, undefined, { width: 2, color: "#fff" }]);
  const [card] = await draw(h("div", { style: { position: "absolute", left: 0, top: 0, width: 100, height: 50, borderRadius: 999, border: "2px solid #fff", background: "#000" } }));
  assert.deepEqual([card.color, card.radius, card.border], ["#000", 25, { width: 2, color: "#fff" }]);
});

test("h1 lleva los márgenes del navegador, pero margin: 0 del autor los anula", async () => {
  const col = (h1Style) => h("div", { style: { position: "absolute", left: 0, top: 0, width: 500 } }, h("h1", { style: { fontSize: 40, lineHeight: "50px", ...h1Style } }, "T"), h("div", { style: { height: 10, background: "red" } }));
  const [t1, r1] = await draw(col({}));
  near(t1.y, Math.round(40 * 0.67) + 25, "h1 con margen por defecto");
  near(r1.y, Math.round(40 * 0.67 * 2 + 50), "el bloque siguiente baja");
  const [t2, r2] = await draw(col({ margin: 0 }));
  near(t2.y, 25, "sin margen");
  near(r2.y, 50, "pegado al h1");
});

test("saltos de línea: en white-space normal son espacios; <br> y white-space: pre parten, y el motor recibe la alineación", async () => {
  const [a] = await draw(h("div", null, "uno\ndos"));
  assert.equal(a.text, "uno dos");
  const [b] = await draw(h("div", { style: { textAlign: "center", width: 400, position: "absolute" } }, "uno", h("br"), "dos tres"));
  assert.equal(b.text, "uno\ndos tres");
  assert.equal(b.textAlign, "center", "las líneas se centran entre sí");
  const [c] = await draw(h("div", { style: { whiteSpace: "pre", textAlign: "right" } }, "a  b\nc"));
  assert.deepEqual([c.text, c.textAlign], ["a  b\nc", "right"]);
});

// ---------- Sombras y líneas del texto, y elementos en línea con caja ----------

test("textShadow se hereda y llega al texto; en un trozo, solo a él", async () => {
  const warnings = [];
  const [a, b] = await draw(h("div", { style: { fontSize: 20, textShadow: "0 0.1em 4px red" } }, h("div", { style: { fontSize: 40, color: "rgba(0, 0, 0, 0.5)" } }, "a"), h("div", { style: { textShadow: "none" } }, "b")), { warnings });
  assert.deepEqual(a.shadow, [{ x: 0, y: 2, blur: 4, color: "red" }], "el em se calcula donde se escribe");
  assert.deepEqual([a.color, a.opacity], ["rgba(0, 0, 0, 0.5)", 1], "la sombra no hereda la transparencia del texto");
  assert.equal(b.shadow, undefined);
  const [t] = await draw(h("div", null, "a ", h("span", { style: { textShadow: "1px 1px" } }, "b")), { warnings });
  assert.deepEqual([t.shadow, t.text], [undefined, ["a ", { text: "b", shadow: [{ x: 1, y: 1, blur: 0 }] }]]);
  assert.deepEqual(warnings, []);
});

test("textDecoration: cada línea lleva el color y el tamaño de quien la pone, también bajo sus hijos", async () => {
  const warnings = [];
  const [t] = await draw(h("div", { style: { fontSize: 40, color: "#111111", textDecoration: "underline" } }, "a ", h("span", { style: { fontSize: 80, color: "red" } }, "b"), " ", h("s", { style: { color: "blue" } }, "c")), { warnings });
  assert.deepEqual(t.decoration, [{ line: "underline" }]);
  assert.deepEqual(t.text.map((p) => p.decoration), [undefined, undefined, undefined, [{ line: "line-through" }]]);
  const [u] = await draw(h("div", { style: { textDecoration: "underline overline #ff0000 3px", textUnderlineOffset: 5 } }, h("p", { style: { margin: 0, fontSize: 50 } }, "a")), { warnings });
  assert.deepEqual(u.decoration, [{ line: "underline", color: "#ff0000", thickness: 3, offset: 5, size: 16 }, { line: "overline", color: "#ff0000", thickness: 3, size: 16 }]);
  const [w] = await draw(h("div", null, "a ", h("u", { style: { color: "red" } }, "b", h("b", { style: { color: "blue" } }, "c"))), { warnings });
  assert.deepEqual(w.text.map((p) => p.decoration), [undefined, [{ line: "underline" }], [{ line: "underline", color: "red" }]]);
  assert.deepEqual(warnings, []);
});

test("textDecoration no pasa a las cajas en línea ni a lo que sale del flujo, y avisa de los estilos que no pinta", async () => {
  const warnings = [];
  const [abs] = await draw(h("div", { style: { textDecoration: "underline" } }, h("div", { style: { position: "absolute" } }, "a")), { warnings });
  assert.equal(abs.decoration, undefined);
  assert.deepEqual(warnings, []);
  const [t] = await draw(h("div", { style: { textDecoration: "underline wavy" } }, "a"), { warnings });
  assert.deepEqual([t.decoration, warnings], [[{ line: "underline" }], ["textDecoration wavy is drawn as a solid line"]]);
});

/** Medidor de una línea por cada `lines` letras: 10 px por letra, línea base a 20, ascendente 16 y descendente 4 (alto 25). */
const partsMeasure = (perLine = Infinity) => async (specs) =>
  specs.map((s) => {
    const parts = [];
    const boxes = [];
    let [x, line, at] = [0, 0, 0];
    (s.spans ?? [{ text: s.text }]).forEach((p, i) => {
      const first = parts.length;
      [...p.text].forEach((_, k, all) => {
        if (s.maxWidth && at === perLine) [x, line, at] = [0, line + 1, 0];
        const last = parts.at(-1);
        const fresh = parts.length === first || last[3] !== 20 + line * 25;
        const x0 = x;
        x += (p.box?.[0] ?? 10) + (k === 0 ? (p.pad?.[0] ?? 0) : 0) + (k === all.length - 1 ? (p.pad?.[1] ?? 0) : 0);
        if (p.box) boxes.push([x0 + (p.pad?.[0] ?? 0), line * 25]);
        if (p.pad && fresh) parts.push([i, x0, x, 20 + line * 25, 16, 4]);
        else if (p.pad) last[2] = x;
        at++;
      });
    });
    return { width: line ? perLine * 10 : x, lines: line + 1, normalLineHeight: 25, height: (line + 1) * 25, baseline: 20 + line * 25, parts, boxes };
  });
const drawParts = async (el, perLine, warnings = []) => layoutFrame(renderFrame(el, { ...CONFIG, frame: 0 }), { ...CONFIG, measure: partsMeasure(perLine), warn: (m) => warnings.push(m) });

test("fondo, padding, borde y margen de un elemento en línea: una caja detrás de sus letras que empuja a las demás", async () => {
  const warnings = [];
  const out = resolve(await drawParts(h("div", null, "ab ", h("span", { style: { background: "#ff0000", padding: "2px 6px", borderRadius: 5, border: "1px solid blue", marginLeft: 3 } }, "cde"), " f"), undefined, warnings));
  const [r, t] = out;
  assert.deepEqual([r.type, r.color, r.x, r.y, r.width, r.height, r.radius, r.border], ["rect", "#ff0000", 33, 1, 44, 26, 5, { width: 1, color: "blue" }], "del ascendente al descendente, no toda la línea");
  assert.deepEqual(t.text.map((p) => p.pad), [undefined, [10, 7], undefined]);
  assert.deepEqual(warnings, []);
});

test("elementos en línea con caja, uno dentro de otro: cada uno desde su borde", async () => {
  const [out, inn, t] = resolve(await drawParts(h("div", null, h("span", { style: { background: "#00ff00", padding: "0 8px" } }, h("mark", { style: { padding: "0 2px" } }, "ab"), "c"), "d")));
  assert.deepEqual([out.color, out.x, out.width], ["#00ff00", 0, 8 + 2 + 20 + 2 + 10 + 8]);
  assert.deepEqual([inn.color, inn.x, inn.width], ["#ffff00", 8, 24]);
  assert.deepEqual(t.text.map((p) => p.pad), [[10, 2], [0, 8], undefined]);
});

test("un elemento en línea partido es una sola caja cortada: cada línea enseña su parte", async () => {
  const out = await drawParts(h("div", { style: { width: 60 } }, h("span", { style: { background: "linear-gradient(90deg, red, blue)", borderRadius: 4 } }, "abcdefghij")), 6);
  const cuts = out[0].children.filter((n) => n.type === "group");
  assert.deepEqual(cuts.map((g) => g.children[0]).map((r) => [r.x, r.y, r.width, r.radius]), [[0, 4, 100, 4], [-60, 29, 100, 4]]);
  assert.deepEqual(cuts.map((g) => [g.clip.x + g.clip.width, g.clip.x]).map(([right, left], i) => (i ? left : right)), [60, 0], "se cortan por donde se parte la línea");
});

test("una caja en línea dentro de un elemento con fondo entra en él", async () => {
  const [r] = resolve(await drawParts(h("div", null, h("span", { style: { background: "red", paddingLeft: 5 } }, h("span", { style: { display: "inline-block", width: 30, height: 10 } }), "a"))));
  assert.deepEqual([r.x, r.width], [0, 45]);
});

// ---------- overflow, clipPath y maskImage ----------

const tree = async (el, warnings = []) => (await layoutFrame(renderFrame(el, { ...CONFIG, frame: 0 }), { ...CONFIG, measure: partsMeasure(), warn: (m) => warnings.push(m) }));
const clipsOf = (nodes) => nodes.flat(9).flatMap((n) => (n?.type === "group" ? [...(n.clip ? [n.clip] : []), ...clipsOf(n.children)] : []));

test("overflow: hidden recorta a la caja del padding, con su radio y también sin él", async () => {
  const warnings = [];
  const child = h("div", { style: { position: "absolute", left: 80, top: 10, width: 100, height: 20, background: "red" } });
  const box = (style) => tree(h("div", { style: { position: "absolute", width: 100, height: 60, overflow: "hidden", ...style } }, child), warnings);
  assert.deepEqual(clipsOf(await box({})), [{ x: 0, y: 0, width: 100, height: 60, radius: 0 }]);
  assert.deepEqual(clipsOf(await box({ border: "4px solid black", borderRadius: 20, boxSizing: "border-box" })), [{ x: 4, y: 4, width: 92, height: 52, radius: 16 }], "por dentro del borde el radio es menor");
  assert.deepEqual(clipsOf(await box({ overflow: undefined, overflowX: "hidden" })).length, 1);
  assert.deepEqual(clipsOf(await box({ overflow: "visible" })), []);
  assert.deepEqual(warnings, []);
});

test("overflow: hidden no recorta el fondo ni la sombra de la propia caja, y sí su texto", async () => {
  const [root] = await tree(h("div", { style: { position: "absolute", width: 20, height: 10, overflow: "hidden", background: "red", boxShadow: "0 0 9px black" } }, "abcdef"));
  const own = root.children;
  assert.deepEqual(own.map((n) => [n.type, Boolean(n.clip)]), [["rect", false], ["group", true]]);
  assert.equal(own[1].children[0].type, "text");
});

test("un hijo que llena la caja hereda el radio como antes; si se mueve o lleva algo que sobresale, se recorta", async () => {
  const fill = (style, ...kids) => tree(h("div", { style: { position: "absolute", width: 100, height: 60, overflow: "hidden", borderRadius: 9 } }, h("div", { style: { width: 100, height: 60, background: "red", ...style } }, ...kids)));
  assert.deepEqual(clipsOf(await fill({})), []);
  assert.equal(resolve(await fill({})).find((n) => n.type === "rect" && n.color === "red").radius, 9);
  assert.equal(clipsOf(await fill({ transform: "scale(1.2)" })).length, 1);
  assert.equal(clipsOf(await fill({}, h("div", { style: { width: 10, height: 10, background: "blue" } }))).length, 1);
});

test("clipPath y maskImage envuelven la caja entera", async () => {
  const warnings = [];
  const one = async (style) => (await tree(h("div", { style: { position: "absolute", left: 5, width: 100, height: 60, background: "red", ...style } }), warnings))[0];
  const a = await one({ clipPath: "inset(10px round 4px)", opacity: 0.5 });
  assert.deepEqual([a.clip, a.opacity, a.children.map((n) => n.type)], [{ x: 10, y: 10, width: 80, height: 40, radius: 4 }, 0.5, ["rect"]]);
  assert.equal((await one({ clipPath: "circle(20px)" })).mask.kind, "ellipse");
  assert.equal((await one({ WebkitMaskImage: "linear-gradient(black, transparent)" })).mask.kind, "linear");
  assert.equal((await one({ mask: "radial-gradient(black, transparent)" })).mask.kind, "radial");
  const both = await one({ clipPath: "circle(20px)", maskImage: "linear-gradient(black, transparent)" });
  assert.deepEqual([both.mask.kind, both.children[0].mask.kind], ["linear", "ellipse"], "primero el recorte y luego la máscara");
  assert.deepEqual(warnings, []);
  await one({ clipPath: "path('M0 0')", maskImage: "url(#a)", maskBorder: "1px" });
  assert.deepEqual(warnings, ["style.maskBorder is not supported yet", `clipPath "path('M0 0')" is not supported (use inset, circle, ellipse or polygon)`, 'mask: "url(#a)" is not supported (use gradients and the url() of an image)']);
});

test("una máscara de una imagen, con su sitio, o de varias capas es un matte del group; la de un degradado que llena la caja, no", async () => {
  const warnings = [];
  const one = async (style) => (await layoutFrame(renderFrame(h("div", { style: { position: "absolute", left: 5, width: 100, height: 60, background: "red", ...style } }), { ...CONFIG, frame: 0 }), { ...CONFIG, measure: partsMeasure(), sizeOf: () => ({ w: 40, h: 20, ratio: 2 }), warn: (m) => warnings.push(m) }))[0];
  const image = await one({ maskImage: "url(a.png)", maskSize: "50%", maskPosition: "center", maskRepeat: "no-repeat", opacity: 0.5 });
  const { type, src, tile } = image.matte.by[0];
  assert.deepEqual([image.opacity, image.children[0].type, image.matte.by.length, type, src], [0.5, "rect", 1, "image", "a.png"]);
  assert.deepEqual([tile.x, tile.y, tile.width, tile.height, tile.stepX], [25, 18, 50, 25, 0]);
  assert.equal((await one({ mask: "url(a.png) luminance" })).matte.mode, "luma");
  const ring = await one({ padding: 4, border: "2px solid blue", boxSizing: "border-box", mask: "linear-gradient(#000 0 0) content-box, linear-gradient(#000 0 0)", WebkitMaskComposite: "xor", maskComposite: "exclude" });
  const [hole] = ring.matte.by;
  assert.deepEqual([hole.matte.invert, hole.matte.by.map((n) => [n.x, n.y, n.width, n.height])], [true, [[6, 6, 88, 48]]]);
  const cut = await one({ clipPath: "circle(20px)", maskImage: "url(a.png)", filter: "blur(2px)" });
  assert.deepEqual([cut.mask.kind, cut.matte.by.length], ["ellipse", 1]);
  for (const more of [{ maskSize: "100% 100%", maskRepeat: "no-repeat", maskMode: "alpha" }, { maskComposite: "exclude" }]) {
    const plain = await one({ maskImage: "linear-gradient(black, transparent)", ...more });
    assert.deepEqual([plain.mask.kind, plain.matte], ["linear", undefined]);
  }
  for (const more of [{ maskSize: "50% 100%" }, { maskMode: "luminance" }, { maskClip: "content-box", padding: 5 }]) assert.ok((await one({ maskImage: "linear-gradient(black, transparent)", ...more })).matte, JSON.stringify(more));
  assert.ok((await one({ maskImage: "conic-gradient(black, transparent)" })).matte);
  assert.deepEqual(warnings, []);
});

test("una máscara también quita lo que se sale de su caja, como en Chrome", async () => {
  const one = async (style) => (await tree(h("div", { style: { position: "absolute", width: 100, height: 60, borderRadius: 9, maskImage: "linear-gradient(black, transparent)", ...style } }, "a")))[0];
  assert.deepEqual((await one({})).clip, { x: 0, y: 0, width: 100, height: 60, radius: 9 });
  assert.deepEqual((await one({ clipPath: "inset(10px)" })).clip, { x: 10, y: 10, width: 80, height: 40, radius: 0 });
  const round = await one({ clipPath: "circle(20px)" });
  assert.deepEqual([round.clip.width, round.mask.kind, round.children[0].mask.kind], [100, "linear", "ellipse"]);
});

test("<Matte> enseña lo suyo, con su fondo, solo por donde deja ver `by`, que no ocupa sitio ni se ve", async () => {
  const warnings = [];
  const box = (background, more) => h("div", { style: { width: 30, height: 10, background, ...more } });
  const made = await tree(h(AbsoluteFill, null, h(Matte, { by: h(AbsoluteFill, null, box("lime"), h(Sequence, { from: 5, layout: "none" }, box("aqua"))), mode: "luma", invert: true, style: { background: "blue", left: 7 } }, box("red"), box("gold", { position: "absolute", zIndex: -1 }))), warnings);
  const find = (nodes) => [nodes].flat(9).flatMap((n) => (n?.matte ? [n] : n?.type === "group" ? find(n.children) : []));
  const [own, ...others] = find(made);
  assert.deepEqual([others, own.matte.mode, own.matte.invert], [[], "luma", true]);
  const colors = (nodes) => resolve([nodes].flat()).map((n) => [n.color, n.y]);
  assert.deepEqual([colors(own.matte.by), colors(own.children)], [[["lime", 0]], [["blue", 0], ["gold", 0], ["red", 0]]]);
  assert.deepEqual(warnings, []);
  const [plain] = find(await tree(h(Matte, { by: box("lime") }, "hola")));
  assert.deepEqual(plain.matte.mode ?? "alpha", "alpha");
  assert.deepEqual(find(await tree(h(Matte, { by: null }, box("red"))))[0].matte.by.flatMap((n) => n.children), []);
  assert.throws(() => renderFrame(h(Matte, { mode: "red" }), { ...CONFIG, frame: 0 }), /mode of <Matte> must be "alpha" or "luma", got red/);
});

// ---------- SVG ----------

test("<svg> es una caja con su tamaño, su fondo y su dibujo, y solo enseña lo que se sale con overflow: visible", async () => {
  const el = h(AbsoluteFill, { style: { color: "red" } },
    h("svg", { width: 40, height: 20, viewBox: "0 0 2 1", style: { position: "absolute", left: 10, top: 5, padding: 4, background: "#fff", borderRadius: 6 } }, h("path", { d: "M0 0", stroke: "currentColor" })),
    h("svg", { width: 10, height: 10, style: { overflow: "visible", marginLeft: 7 } }));
  const warnings = [];
  const out = await draw(el, { warnings });
  assert.deepEqual(out.map((n) => [n.type, n.x, n.y, n.width, n.height]), [["svg", 7, 0, 10, 10], ["rect", 10, 5, 40, 20], ["svg", 14, 9, 32, 12]], "lo colocado, encima");
  assert.match(out[2].svg, /^<svg width="32" height="12" viewBox="0 0 2 1" style="color:red"><path /);
  assert.deepEqual([out[2].radius, out[2].overflow, out[0].overflow], [2, undefined, true]);
  assert.deepEqual(warnings, []);
});

test("<svg> sin alto ocupa el ancho disponible con la proporción de su viewBox", async () => {
  const [r] = await draw(h(AbsoluteFill, null, h("div", { style: { width: 400 } }, h("svg", { viewBox: "0 0 200 100", style: { display: "block" } }))));
  assert.deepEqual([r.width, r.height], [400, 200]);
});

test("un <svg> suelto entre texto va en la línea, apoyado en la línea base o centrado con vertical-align", async () => {
  const measure = async (specs) => specs.map((s) => (s.spans ? { width: 100, height: 60, baseline: 40, lines: 1, normalLineHeight: 50, boxes: s.spans.filter((p) => p.box).map((p) => [12, 40 - p.box[2]]) } : { width: 50, lines: 1, normalLineHeight: 50 }));
  const line = async (style) => {
    const host = renderFrame(h("div", { style: { fontSize: 40 } }, h("svg", { width: 24, height: 24, style }), " Hola"), { ...CONFIG, frame: 0 });
    return resolve(await layoutFrame(host, { ...CONFIG, measure, warn: assert.fail }));
  };
  const at = (out) => out.filter((n) => n.type === "svg").map((n) => [n.x, n.y]);
  assert.deepEqual(at(await line()), [[12, 16]]);
  assert.deepEqual(at(await line({ verticalAlign: "middle" })), [[12, 18]]); // 40 - (24/2 + 0,25 * 40)
  assert.deepEqual(at(await line({ verticalAlign: -4 })), [[12, 20]]);
  assert.deepEqual(at(await line({ verticalAlign: "50%", lineHeight: "20px" })), [[12, 6]], "el % es de su altura de línea");
});

test("varios <svg> junto a un bloque van en su propia línea", async () => {
  const measure = async (specs) => specs.map((s) => ({ width: 60, height: 30, baseline: 24, lines: 1, normalLineHeight: 30, boxes: (s.spans ?? []).filter((p) => p.box).map((_, i) => [i * 30, 0]) }));
  const icon = (key) => h("svg", { key, width: 24, height: 24 });
  const host = renderFrame(h("div", null, icon(1), " ", icon(2), h("p", { style: { margin: 0 } }, "Hola")), { ...CONFIG, frame: 0 });
  const out = resolve(await layoutFrame(host, { ...CONFIG, measure, warn: assert.fail }));
  assert.deepEqual(out.map((n) => [n.type, n.x]).slice(0, 2), [["svg", 0], ["svg", 30]]);
  assert.equal(out[2].y, 30 + 15, "el párrafo, debajo de la línea de iconos");
});

test("la posición de un <svg> se ajusta al píxel, como en Chrome, salvo la que viene de transform", async () => {
  const icon = h("svg", { width: 10, height: 10, style: { display: "block" } });
  const at = async (el) => (await draw(h(AbsoluteFill, null, el))).map((n) => [n.x, n.y])[0];
  assert.deepEqual(await at(h("div", { style: { marginLeft: 10.3, marginTop: 0.4 } }, h("div", { style: { marginLeft: 0.3 } }, icon))), [11, 0]);
  assert.deepEqual((await at(h("div", { style: { transform: "translate(0.25px, 0.5px)" } }, icon))), [0.25, 0.5]);
});

test("un <svg> o un <img> con el alto en % llena su caja si tiene alto; si no, sale de su proporción", async () => {
  const measure = async (specs) => specs.map((s) => ({ width: 15, height: 18, baseline: 14, lines: 1, normalLineHeight: 18, boxes: (s.runs ?? []).filter((r) => r.box).map(() => ({ x: 15, y: 0 })) }));
  const full = { width: "100%", height: "100%" };
  const svg = (style) => h("svg", { viewBox: "0 0 200 100", width: 200, height: 100, style: { ...full, ...style } });
  const img = h("img", { src: "photo.png", style: full });
  const flat = (list) => list.flatMap((n) => (n.type === "group" ? flat(n.children) : [n]));
  const high = async (el, style, outer) => {
    const box = h("div", { style: { position: "absolute", width: 150, height: 170, ...outer } }, h("div", { style }, el));
    const out = flat(await layoutFrame(renderFrame(h(AbsoluteFill, null, box), { ...CONFIG, frame: 0 }), { ...CONFIG, measure, sizeOf: () => ({ w: 240, h: 160, ratio: 1.5 }) }));
    return out.find((n) => n.type !== "text").height;
  };
  const [w, column] = [{ width: 90 }, { display: "flex", flexDirection: "column" }];
  // Medido en Chrome. En una columna con alto, la caja mide el dibujo y el hueco de debajo, y de eso sale el 100 %.
  assert.deepEqual([await high(svg(), w), await high(img, w)], [45, 60]);
  assert.deepEqual([await high(svg(), w, column), await high(img, w, column)], [49, 64]);
  assert.deepEqual([await high(svg({ display: "block" }), w), await high(svg({ display: "block" }), w, column)], [45, 45]);
  assert.deepEqual([await high(svg(), w, { display: "flex" }), await high(svg(), w, { display: "grid" })], [170, 170]);
  assert.deepEqual([await high(svg(), { width: 90, height: 80 }), await high(svg(), { position: "absolute", top: 0, bottom: 0, width: 50 })], [80, 170]);
  assert.equal(await high(["ab", svg({ key: 1, width: 40 })], { width: 90, height: 60 }), 60);
});

test("una caja colocada que va en una línea de texto se pinta en su turno, no con el texto", async () => {
  const over = h("div", { key: 1, style: { position: "absolute", top: 0, left: 0, width: 5, height: 5, background: "#ff0000" } });
  const line = (style) => h("span", { key: 2, style: { display: "inline-block", ...style } }, h("div", { style: { width: 60, height: 20, background: "#00ff00" } }));
  const colors = async (style, text) => (await draw(h("div", { style: { position: "relative" } }, over, text, line(style)))).map((n) => n.color);
  assert.deepEqual(await colors({}), ["#00ff00", "#ff0000"]);
  assert.deepEqual(await colors({ position: "relative" }), ["#ff0000", "#00ff00"]);
  assert.deepEqual(await colors({ position: "relative", zIndex: -1 }, "ab"), ["#00ff00", "#000000", "#ff0000"]);
});

test("un texto que se parte conserva el ancho que tenía: con el de su línea más larga, redondeado, se partiría otra vez", async () => {
  // El motor mide 421,9000244, y con un límite de 421,90 la primera línea ya no cabe.
  const measure = async (specs) => specs.map((s) => ({ width: !s.maxWidth ? 609.48 : s.maxWidth > 421.9001 ? 421.9000244140625 : 385.84, lines: s.maxWidth ? 2 : 1, normalLineHeight: 27 }));
  const [t] = await draw(h("div", { style: { display: "flex" } }, h("p", { style: { maxWidth: 448, margin: 0 } }, "un texto que ocupa dos líneas")), { measure });
  assert.equal(t.maxWidth, 448);
});

// ---------- Aspecto de las cajas: fondos, bordes, sombras, imágenes ----------

const SIZES = { "photo.png": { w: 240, h: 160, ratio: 1.5 }, "logo.svg": { w: null, h: null, ratio: 2 } };
const looks = async (el, warnings = []) => resolve(await layoutFrame(renderFrame(el, { ...CONFIG, frame: 0 }), { ...CONFIG, measure: fakeMeasure, sizeOf: (src) => SIZES[src] ?? null, warn: (m) => warnings.push(m) }));
const BOX = { position: "absolute", left: 10, top: 20, width: 100, height: 60 };

test("caja con varias sombras, borde por lados y esquinas distintas: sombras de fuera, fondo, las de dentro y el borde", async () => {
  const out = await looks(h("div", { style: { ...BOX, background: "linear-gradient(red, lime, blue), white", borderRadius: "10px 0", borderBottom: "3px dashed red", boxShadow: "0 2px 4px black, inset 0 0 5px red", outline: "1px solid blue", outlineOffset: 2 } }));
  assert.deepEqual(out.map((n) => n.type), ["rect", "rect", "rect", "rect"]);
  const [base, gradient, over, ring] = out;
  assert.deepEqual([base.color, base.radius, base.shadow], ["white", [[10, 10], [0, 0], [10, 10], [0, 0]], { x: 0, y: 2, blur: 4, color: "black", clip: true }]);
  assert.equal(gradient.gradient.stops.length, 3);
  assert.deepEqual([over.shadow.inset, over.border.width, over.border.style[2]], [true, [0, 0, 3, 0], "dashed"]);
  assert.deepEqual([ring.x, ring.y, ring.width, ring.height, ring.border.width], [7, 17, 106, 66, 1]);
  const [one] = await looks(h("div", { style: { ...BOX, background: "red", border: "2px solid blue", boxShadow: "0 1px 2px 3px black, 0 0 1px red" } }));
  assert.deepEqual([one.color, one.border, one.shadow.length, one.shadow[0].spread], ["red", { width: 2, color: "blue" }, 2, 3], "lo de siempre cabe en un solo nodo");
});

test("varios fondos bajo un borde: los que llegan a su canto saben cuál es, si la caja es redonda", async () => {
  const of = async (style) => (await draw(h("div", { style: { width: 100, height: 50, border: "2px solid white", background: "linear-gradient(red, blue), green", ...style } }))).map((n) => [n.border != null, n.under?.color]);
  assert.deepEqual(await of({ borderRadius: 10 }), [[false, "white"], [false, "white"], [true, undefined]]);
  assert.deepEqual(await of({}), [[false, undefined], [false, undefined], [true, undefined]]);
  assert.deepEqual(await of({ borderRadius: 10, backgroundClip: "padding-box" }), [[false, undefined], [false, undefined], [true, undefined]]);
});

test("un borde solo por un lado ocupa solo ese lado", async () => {
  const [, inner] = await looks(h("div", { style: { ...BOX, boxSizing: "border-box", border: "0 solid red", borderLeftWidth: 8, background: "white" } }, h("div", { style: { height: 10, background: "red" } })));
  assert.deepEqual([inner.x, inner.width], [18, 92]);
});

test("un color que no existe avisa y no para el render; currentColor es el del texto", async () => {
  const warnings = [];
  const out = await looks(h("div", { style: { ...BOX, color: "nope", background: "pinkk" } }, h("div", { style: { color: "red" } }, h("div", { style: { width: 5, height: 5, background: "currentColor", border: "1px solid" } }), "a")), warnings);
  assert.match(warnings.join("\n"), /color: unknown color: "nope"/);
  assert.match(warnings.join("\n"), /background: unknown color: "pinkk"/);
  assert.deepEqual([out[0].color, out[0].border.color], ["rgba(255, 0, 0, 1)", "rgba(255, 0, 0, 1)"]);
});

test("inherit, initial y unset", async () => {
  const [, r, t] = await looks(h("div", { style: { ...BOX, color: "#ff0000", background: "#00ff00", borderRadius: 7 } }, h("div", { style: { width: 5, height: 5, background: "inherit", borderRadius: "inherit", color: "unset" } }), h("p", { style: { color: "inherit", margin: "initial" } }, "a")));
  assert.deepEqual([r.color, r.radius, t.color], ["#00ff00", 2.5, "#ff0000"]);
});

test("<Img> sin ancho o sin alto mide lo que su archivo, sin deformarse", async () => {
  const img = async (style, parent, props = {}) => {
    const [n] = await looks(h("div", { style: { position: "absolute", left: 0, top: 0, ...parent } }, h(Img, { src: "photo.png", ...props, style })));
    return [n.width, n.height];
  };
  assert.deepEqual(await img({}, { width: 500 }), [240, 160]);
  assert.deepEqual(await img({ width: 90 }, { width: 500 }), [90, 60]);
  assert.deepEqual(await img({ height: 80 }, { width: 500 }), [120, 80]);
  assert.deepEqual(await img({ maxWidth: "100%" }, { width: 60 }), [60, 40]);
  assert.deepEqual(await img({ width: "100%", height: "auto" }, { width: 300 }), [300, 200]);
  assert.deepEqual(await img({}, { width: 300, height: 80, display: "flex" }), [120, 80], "estirado en una fila");
  assert.deepEqual(await img({}, { width: 300, height: 80, display: "flex", alignItems: "center" }), [240, 160]);
  assert.deepEqual(await img({ width: 40 }, {}, { src: "logo.svg" }), [40, 20]);
});

test("objectFit y objectPosition de <Img>, en píxeles enteros; <Video> con none", async () => {
  const [a] = await looks(h(Img, { src: "photo.png", style: { ...BOX, objectFit: "contain" } }));
  assert.deepEqual(a.tile, { x: 5, y: 0, width: 90, height: 60 });
  const [b] = await looks(h(Img, { src: "photo.png", style: { ...BOX, objectFit: "none", objectPosition: "right 0" } }));
  assert.deepEqual(b.tile, { x: -140, y: 0, width: 240, height: 160 });
  const warnings = [];
  const [c] = await looks(h(Video, { src: "a.mp4", style: { ...BOX, objectFit: "scale-down", objectPosition: "left top" } }), warnings);
  assert.deepEqual([c.fit, c.position.length, warnings], ["scale-down", 2, []]);
});

test("muchos textos con cajas en línea se miden a la vez, y no uno por ronda", async () => {
  let rounds = 0;
  const measure = async (specs) => (rounds++, fakeMeasure(specs));
  const line = (i) => h("div", { key: i }, `text ${i} `, h("span", { style: { display: "inline-block", padding: i } }, `box ${i}`));
  await draw(h("div", null, Array.from({ length: 40 }, (_, i) => line(i))), { measure });
  assert.ok(rounds <= 4, `${rounds} rondas`);
});

test("una caja en línea se aparta lo que miden el margen y el padding del <span> que la lleva", async () => {
  const measure = async (specs) => (await fakeMeasure(specs)).map((r, i) => (specs[i].spans?.some((s) => s.box) ? { ...r, boxes: [[10, 0]] } : r));
  const mark = h("i", { style: { display: "inline-block", width: 13, height: 13, background: "red" } });
  const out = await draw(h("div", null, "ab", h("span", { style: { marginLeft: 16, padding: "0 4px" } }, mark, " light")), { measure });
  const xs = [];
  const walk = (n, x) => (n.type === "rect" && n.width === 13 && xs.push(x + n.x), n.children?.forEach((c) => walk(c, x + (n.x ?? 0))));
  out.forEach((n) => walk(n, 0));
  assert.deepEqual(xs, [30]); // 10 de "ab" + 16 + 4
});

test("vertical-align: middle mira la letra de la línea, no la de la caja", async () => {
  const asked = [];
  const measure = async (specs) => (asked.push(...specs), fakeMeasure(specs));
  const at = (fontSize) => h("div", { style: { fontSize: 40 } }, "ab", h("i", { style: { display: "inline-block", width: 13, height: 20, fontSize, verticalAlign: "middle" } }));
  await draw(h("div", null, at(40), at(10)), { measure });
  assert.deepEqual([...new Set(asked.flatMap((s) => s.spans?.filter((r) => r.box).map((r) => r.box[2]) ?? []))], [20]);
});

test("una etiqueta que no se dibuja avisa", async () => {
  const warnings = [];
  await looks(h("div", null, h("object", { width: 10, height: 10 }), h("ruby", null, "a"), h("table", null)), warnings);
  assert.match(warnings.join("\n"), /<object> is not drawn yet/);
  assert.match(warnings.join("\n"), /<ruby> is laid out like a plain <div>/);
});

test("backgroundClip: text -> el fondo se ve a través de las letras, también en un trozo de una línea", async () => {
  const out = await looks(h("div", { style: { ...BOX, background: "linear-gradient(90deg, red, blue)", WebkitBackgroundClip: "text", color: "transparent", textShadow: "0 1px red" } }, "ab"));
  const [clip, plain] = out;
  assert.deepEqual([clip.type, clip.through.gradient.angle, clip.through.width, clip.shadow, clip.opacity], ["text", 90, 100, undefined, 1]);
  assert.equal(plain.through, undefined);
});

// ---------- Longitudes ----------

const place = async (el, warnings) => (await looks(el, warnings)).map((n) => [n.x, n.y, n.width, n.height].map((v) => Math.round(v * 100) / 100));
const R = (style, ...kids) => h("div", { style: { background: "red", ...style } }, ...kids);

test("calc() con % se calcula sobre la caja que lo contiene, sin su padding", async () => {
  const warnings = [];
  const el = R({ position: "absolute", left: "calc(50% - 100px)", top: "calc(100% - 10vh)", width: "min(50vw, 400px)", height: "calc(10vmin + 1em)", padding: 10, boxSizing: "border-box" }, R({ width: "calc(100% - 20px)", height: "calc(50% + 1px)", marginLeft: "calc(10% + 2px)" }));
  assert.deepEqual(await place(el, warnings), [[860, 972, 400, 124], [910, 982, 360, 53]]);
  assert.deepEqual(warnings, []);
  // Uno dentro de otro, y un alto en % de una caja que no lo dice no vale.
  const deep = await place(R({ position: "absolute", left: 0, top: 0, width: 300 }, R({ width: "calc(100% - 100px)", height: 30 }, R({ width: "calc(50% + 10px)", height: "calc(100% - 5px)" })), R({ height: "calc(100% - 5px)" }, R({ height: 7 }))));
  assert.deepEqual(deep.map((r) => [r[2], r[3]]), [[300, 37], [200, 30], [110, 25], [300, 7], [300, 7]]);
});

test("inset con varios valores y propiedades lógicas", async () => {
  assert.deepEqual(await place(R({ position: "absolute", inset: "10px 20px 30px 40px" })), [[40, 10, 1860, 1040]]);
  assert.deepEqual(await place(R({ position: "absolute", inset: 0, insetInline: "5px 15px" })), [[5, 0, 1900, 1080]]);
  assert.deepEqual(await place(R({ position: "absolute", top: 0, insetInlineStart: 7, inlineSize: 50, blockSize: 20 })), [[7, 0, 50, 20]]);
  const [, inner] = await place(R({ position: "absolute", left: 0, top: 0, width: 100, paddingInline: "4px 6px", paddingBlockStart: 3 }, R({ height: 5, marginInlineStart: 10 })));
  assert.deepEqual(inner, [14, 3, 80, 5]);
});

test("aspectRatio, fit-content, gap con dos valores y ch", async () => {
  assert.deepEqual(await place(R({ position: "absolute", left: 0, top: 0, width: 160, aspectRatio: "16 / 9" })), [[0, 0, 160, 90]]);
  assert.deepEqual(await place(R({ position: "absolute", left: 0, top: 0, width: 160, aspectRatio: "auto 2" })), [[0, 0, 160, 80]]);
  const [, fit] = await place(R({ position: "absolute", left: 0, top: 0, width: 300 }, R({ width: "fit-content", margin: "0 auto", padding: "0 5px" }, R({ width: 40, height: 5 }))));
  assert.deepEqual(fit, [125, 0, 50, 5]);
  const [, a, b, c] = await place(R({ position: "absolute", left: 0, top: 0, width: 50, display: "flex", flexWrap: "wrap", gap: "10px 5px" }, ...[1, 2, 3].map(() => R({ width: 20, height: 5 }))));
  assert.deepEqual([a, b, c].map((r) => r.slice(0, 2)), [[0, 0], [25, 0], [0, 15]]);
  assert.deepEqual(await place(R({ position: "absolute", left: 0, top: 0, fontSize: 40, width: "10ch", height: 5 })), [[0, 0, 200, 5]], 'un "0" mide medio em en este medidor');
});

test("transform con calc, em y vw; una propiedad de flex desconocida avisa", async () => {
  const [r] = await place(R({ position: "absolute", left: 0, top: 0, width: 100, height: 50, fontSize: 10, transform: "translate(calc(-50% + 2em), 10vh)" }));
  assert.deepEqual(r.slice(0, 2), [-30, 108]);
  const warnings = [];
  await place(h("div", { style: { display: "flex", alignItems: "normal", justifyContent: "nope" } }), warnings);
  assert.deepEqual(warnings, ["justifyContent nope is not supported yet"]);
});

test("tamaños de letra con nombre, line-height en texto y bolder", async () => {
  const [t] = await draw(h("div", { style: { fontSize: "clamp(10px, 5vw, 40px)", lineHeight: "1.5", fontWeight: 800 } }, h("b", null, "a")));
  assert.deepEqual([t.size, t.lineHeight, t.text[0].weight], [40, 60, 900]);
  const [u] = await draw(h("div", { style: { fontSize: "x-large", lineHeight: "150%" } }, "a"));
  assert.deepEqual([u.size, u.lineHeight], [24, 36]);
});

test("trazo, relleno propio de las letras, funciones de la fuente y espacio entre palabras", async () => {
  const [t] = await draw(h("div", { style: { fontSize: 40, color: "red", WebkitTextStroke: "2px blue", WebkitTextFillColor: "transparent", paintOrder: "stroke fill", wordSpacing: "0.5em", textIndent: 20, fontVariantNumeric: "tabular-nums slashed-zero", fontFeatureSettings: '"ss01", "liga" 0' } }, "abc"));
  assert.deepEqual(t.stroke, { width: 2, color: "blue", under: true });
  assert.deepEqual([t.color, t.wordSpacing, t.indent, t.features], ["transparent", 20, 20, { tnum: 1, zero: 1, ss01: 1, liga: 0 }]);
  // Sin color, el trazo es del color del texto; un trozo puede quitarlo o poner el suyo.
  const [u] = await draw(h("div", { style: { color: "red", WebkitTextStrokeWidth: 1 } }, "a ", h("b", { style: { WebkitTextStroke: "3px lime" } }, "b"), h("i", { style: { WebkitTextStrokeWidth: 0 } }, "c")));
  assert.deepEqual([u.stroke, u.text[1].stroke, u.text[2].stroke], [{ width: 1, color: "red" }, { width: 3, color: "lime" }, { width: 0, color: "transparent" }]);
  const warnings = [];
  await draw(h("div", { style: { WebkitTextFillColor: "nope", textIndent: "10%" } }, "x"), { warnings });
  assert.equal(warnings.length, 2, warnings.join("; "));
});

test("cómo se parte o se recorta un texto que no cabe", async () => {
  const of = async (style, text = "abcdefgh ijkl mnop") => (await draw(h("div", { style: { width: 60, fontSize: 20, ...style } }, text)))[0];
  const how = ({ maxWidth, wrap, ellipsis, maxLines, balance }) => ({ maxWidth, wrap, ellipsis, maxLines, balance });
  const none = { maxWidth: 60, wrap: undefined, ellipsis: undefined, maxLines: undefined, balance: undefined };
  assert.deepEqual(how(await of({})), { ...none, wrap: "word" }, "CSS no parte una palabra si no se le pide");
  for (const s of [{ overflowWrap: "break-word" }, { wordWrap: "break-word" }, { overflowWrap: "anywhere" }, { wordBreak: "break-word" }]) assert.deepEqual(how(await of(s)), none, JSON.stringify(s));
  assert.equal((await of({ wordBreak: "break-all" })).wrap, "glyph");
  assert.equal((await of({ textWrap: "balance" })).balance, true);
  assert.equal((await of({ display: "-webkit-box", WebkitLineClamp: 2, WebkitBoxOrient: "vertical", overflow: "hidden" })).maxLines, 2);
  const cut = { whiteSpace: "nowrap", textOverflow: "ellipsis" };
  assert.deepEqual(how(await of({ ...cut, overflow: "hidden" })), { ...none, ellipsis: true });
  assert.deepEqual(how(await of(cut)), { ...none, maxWidth: undefined }, "sin overflow, CSS no recorta");
  assert.deepEqual(how(await of({ ...cut, overflow: "hidden" }, "ab")), { ...none, maxWidth: undefined }, "cabe");
  assert.equal((await of({ whiteSpace: "pre-line", width: 500 }, "a   b\n  c")).text, "a b\nc");
});

test("<sup>, <sub> y vertical-align suben o bajan su trozo; small-caps lo pone en mayúsculas pequeñas", async () => {
  const [t] = await draw(h("div", { style: { fontSize: 30 } }, "x", h("sup", null, "2"), h("sub", null, "i"), h("span", { style: { verticalAlign: 4 } }, "u")));
  const [, sup, sub, up] = t.text;
  assert.deepEqual([sup.rise, sub.rise, up.rise], [11, -7, 4]);
  near(sup.size, 25);
  const [c] = await draw(h("div", { style: { fontSize: 30, fontVariantCaps: "small-caps" } }, "Hola"));
  assert.deepEqual(c.text.map((p) => p.text ?? p), ["H", "OLA"]);
  near(c.text[1].size, 21);
});

test("visibility: hidden guarda el sitio sin pintar, y un hijo visible se ve", async () => {
  const hidden = { visibility: "hidden", background: "red" };
  const nodes = await draw(h("div", { style: { width: 200 } }, h("div", { style: { ...hidden, height: 50 } }, "x", h("div", { style: { visibility: "visible", background: "blue", height: 10 } })), h("div", { style: { background: "lime", height: 5 } })));
  assert.deepEqual(nodes.map((n) => [n.color, n.y]), [["blue", 20], ["lime", 50]].map(([c, y]) => [c, y === 20 ? nodes[0].y : y]));
  const [t] = await draw(h("div", null, "a", h("span", { style: { visibility: "hidden" } }, "b"), "c"));
  assert.deepEqual([t.text[1].text, t.text[1].opacity], ["b", 0]);
  // Un vídeo oculto se sigue oyendo.
  const [v] = await draw(h(Video, { src: "a.mp4", style: { visibility: "hidden", width: 100, height: 100 } }));
  assert.deepEqual([v.type, v.opacity], ["video", 0]);
});

test("zIndex y contextos de apilado: el orden de pintura de CSS", async () => {
  const abs = (c, style, ...kids) => h("div", { style: { position: "absolute", left: 0, top: 0, width: 10, height: 10, background: c, ...style } }, ...kids);
  const box = (c, style, ...kids) => h("div", { style: { width: 10, height: 10, background: c, ...style } }, ...kids);
  const order = async (...kids) => (await draw(h("div", { style: { width: 100, height: 100 } }, ...kids))).map((n) => n.color).join(" ");
  assert.equal(await order(abs("red", { zIndex: 2 }), abs("lime", { zIndex: 1 }), abs("blue", { zIndex: -1 }), box("gold")), "blue gold lime red");
  assert.equal(await order(abs("red", {}), box("gold")), "gold red", "lo colocado, encima de lo que no lo está");
  assert.equal(await order(box("red", { opacity: 0.5 }), box("gold"), box("lime", { transform: "scale(1)" })), "gold red lime");
  assert.equal(await order(box("red", { zIndex: 5 }), box("gold")), "red gold", "sin position no cuenta");
  assert.equal(await order(h("div", { style: { display: "flex" } }, box("red", { zIndex: 1 }), box("gold"))), "gold red", "en un hijo de un flex, sí");
  // Dentro de un contexto no se sale; si solo está colocado, sus capas se ordenan con las de fuera.
  assert.equal(await order(abs("red", { zIndex: 1 }, abs("pink", { zIndex: 99 })), abs("lime", { zIndex: 2 })), "red pink lime");
  assert.equal(await order(abs("red", {}, abs("pink", { zIndex: 99 })), abs("lime", { zIndex: 2 })), "red lime pink");
  assert.equal(await order(abs("red", {}, abs("pink", { zIndex: -1 }))), "pink red");
});

test("una capa que se ordena fuera de su caja conserva su sitio y lo que la recorta", async () => {
  const inner = h("div", { style: { position: "absolute", left: 5, top: 6, width: 10, height: 10, background: "red", zIndex: 1 } });
  const el = h("div", { style: { width: 200, height: 200 } },
    h("div", { style: { position: "relative", marginLeft: 20, top: 30, width: 50, height: 50, overflow: "hidden", borderRadius: 4 } }, inner),
    h("div", { style: { position: "absolute", left: 0, top: 0, width: 3, height: 3, background: "blue" } }));
  const [blue, red] = await draw(el);
  assert.deepEqual([blue.color, red.color, red.x, red.y], ["blue", "red", 25, 36]);
  const clips = [];
  const walk = (nodes) => nodes.forEach((n) => (n.clip && clips.push(n.clip), n.children && walk([].concat(n.children))));
  walk(await layoutFrame(renderFrame(el, { ...CONFIG, frame: 0 }), { ...CONFIG, measure: fakeMeasure }));
  assert.equal(clips.length, 1);
  const warnings = [];
  await draw(h("div", { style: { position: "absolute", zIndex: "front" } }), { warnings });
  assert.match(warnings[0], /zIndex: front/);
});

test("listas: puntos, números y marcas de dentro", async () => {
  const li = (props, ...kids) => h("li", props, ...kids);
  const m0 = { margin: 0 };
  const list = (tag, style, ...items) => draw(h("div", { style: { width: 400, fontSize: 20, color: "red" } }, h(tag, { style: { ...m0, ...style } }, ...items)));
  const [dot, text] = await list("ul", {}, li(null, "a"));
  assert.deepEqual([dot.type, dot.width, dot.radius, dot.color, text.text], ["rect", 6, 3, "red", "a"]);
  assert.ok(dot.x + dot.width < 40 && dot.x > 0, "fuera del texto, que empieza en 40");
  assert.equal((await list("ul", { lineHeight: "28px" }, li(null, "a")))[0].y, 10, "de los 3 px que sobran en la línea, 1 va arriba");
  const [n1, , n2] = await list("ol", {}, li({ value: 3 }, "a"), li(null, "b"));
  assert.deepEqual([n1.text, n2.text, n1.features], ["3. ", "4. ", { tnum: 1 }]);
  near(n1.x + (3 * 10) / 2, 40, "acaba donde empieza el texto");
  assert.deepEqual((await list("ul", { listStyle: "none" }, li(null, "a"))).map((n) => n.type), ["text"]);
  const [inside] = await list("ol", { listStylePosition: "inside" }, li(null, "a"));
  assert.deepEqual(inside.text.map((p) => p.text ?? p), ["1. ", "a"]);
  const [, pushed] = await list("ul", { listStylePosition: "inside" }, li(null, "a"));
  assert.equal(pushed.indent, 6 + 1 + 20);
  const nested = await list("ul", {}, li(null, h("div", null, "a"), h("ul", null, li(null, "b"))));
  assert.deepEqual(nested.filter((n) => n.type === "rect").map((n) => [n.border != null, n.x > 40]), [[false, false], [true, true]], "dentro de otra, el punto es un círculo");
  const warnings = [];
  await draw(h("ul", { style: { listStyleType: "katakana", listStyleImage: "url(a.png)" } }, li(null, "a")), { warnings });
  assert.equal(warnings.length, 2, warnings.join("; "));
});

test("etiquetas con aspecto propio: <a href>, <h4>, <hr>, <blockquote>", async () => {
  const [t] = await draw(h("div", null, "a ", h("a", { href: "#" }, "b"), h("a", null, "c")));
  assert.deepEqual([t.text[1].color, t.text[1].decoration.length ?? 1, t.text[2]], ["rgba(0, 0, 238, 1)", 1, "c"]);
  const [line] = await draw(h("div", { style: { width: 100 } }, h("hr", null)));
  assert.deepEqual([line.width, line.height, line.border.width], [100, 2, 1]);
  assert.deepEqual((await draw(h("hr", { style: { border: "none", height: 3, background: "blue", margin: 0 } }))).map((n) => [n.color, n.height, n.border]), [["blue", 3, undefined]]);
});

test("un <svg> se recorta con un radio por esquina", async () => {
  const [n] = await draw(h("svg", { width: 40, height: 40, style: { borderRadius: "10px 0 0 0" } }));
  assert.ok(Array.isArray(n.radius), JSON.stringify(n.radius));
});

test("ningún valor de estilo para el render ni deja números imposibles", async () => {
  const junk = [0, "garbage", "none", -5, NaN, Infinity, "10%", "calc(1px +", "url(", "linear-gradient(red)", "rgb(", "var(--x)", ",,,", "a b c d e f", "1e999px", true, {}];
  for (const k of SUPPORTED_STYLE) {
    for (const v of junk) {
      const style = { [k]: v };
      const el = h("div", { style: { width: 100, height: 50, ...style } }, h("ul", null, h("li", { style }, "a ", h("b", { style }, "x"))));
      const nodes = await layoutFrame(renderFrame(el, { ...CONFIG, frame: 0 }), { ...CONFIG, measure: fakeMeasure });
      const { frames, scene } = await compile(composition({ width: 640, height: 360, fps: 30, durationInFrames: 1 }, () => nodes), { probe: async () => ({ w: 10, h: 10 }) });
      assert.ok(!/null/.test(JSON.stringify([frames, scene.texts])), `${k}: ${v}`);
    }
  }
});

test("tampoco en los formularios, los medios y las demás cajas en línea", async () => {
  const junk = [0, "garbage", "auto", -5, "10%", "-10%", "calc(1px +", "0 0 0 0", 1e6, {}, []];
  const keys = SUPPORTED_STYLE.filter((k) => /^(padding|font|verticalAlign|transformOrigin|backgroundPosition|lineHeight|border$|borderWidth|width|height)/.test(k));
  const measure = async (specs) => (await fakeMeasure(specs)).map((m, i) => ({ ...m, height: m.lines * m.normalLineHeight, baseline: specs[i].fontSize, boxes: (specs[i].spans ?? []).filter((s) => s.box).map(() => [0, 0]) }));
  const made = {
    button: (style) => h("button", { style }, "ok"), input: (style) => h("input", { style, defaultValue: "a" }), color: (style) => h("input", { type: "color", style }), checkbox: (style) => h("input", { type: "checkbox", style }),
    select: (style) => h("select", { style }, h("option", null, "a")), textarea: (style) => h("textarea", { style }), svg: (style) => h("svg", { style }), video: (style) => h("video", { src: "a.mp4", style }), q: (style) => h("q", { style }, "a"),
  };
  for (const tag in made) {
    for (const k of keys) {
      for (const v of junk) {
        const nodes = await layoutFrame(renderFrame(h("div", null, "a ", made[tag]({ [k]: v }), " b"), { ...CONFIG, frame: 0 }), { ...CONFIG, measure });
        const { frames, scene } = await compile(composition({ width: 640, height: 360, fps: 30, durationInFrames: 1 }, () => nodes), { probe: async () => ({ w: 10, h: 10 }) });
        assert.ok(!/null/.test(JSON.stringify([frames, scene.texts])), `${tag} ${k}: ${JSON.stringify(v)}`);
      }
    }
  }
});

test("un fontWeight que no vale deja el de fuera; uno animado vale con decimales", async () => {
  const of = async (fontWeight) => (await draw(h("div", { style: { fontWeight: 300 } }, h("div", { style: { fontWeight } }, "a"))))[0].weight;
  assert.deepEqual([await of("garbage"), await of("10%"), await of(0), await of(-5), await of(1001), await of("350")], [300, 300, 300, 300, 300, 350]);
  assert.equal(await of(412.5), 412.5);
});

test("un fontFamily que no es un texto no cuenta", async () => {
  const [t] = await draw(h("div", { style: { fontFamily: "Arial" } }, h("div", { style: { fontFamily: -5 } }, "a")));
  assert.equal(t.font, "Arial");
});

test("una posición de fondo que no existe avisa", async () => {
  const warnings = [];
  await draw(h("div", { style: { width: 10, height: 10, backgroundImage: "linear-gradient(red, blue)", backgroundPosition: "0 0 0 0" } }), { warnings });
  assert.match(warnings.join(), /position "0 0 0 0" is not supported/);
});

test("un <video> de HTML está parado en su primer fotograma y un <audio> no suena, como en Remotion", async () => {
  const warnings = [];
  const box = { width: 160, height: 90 };
  const scene = (frame) => draw(h(Sequence, { from: 10 }, h("video", { src: "a.mp4", autoPlay: true, style: box }), h("video", { style: box }, h("source", { src: "b.webm" })), h("audio", { src: "a.mp3" })), { frame, warnings });
  for (const frame of [10, 25]) {
    const out = await scene(frame);
    assert.deepEqual(out.map((n) => [n.type, n.src, n.at, n.from, n.durationInFrames, n.volume]), [["video", "a.mp4", 0, frame, 1, undefined], ["video", "b.webm", 0, frame, 1, undefined]]);
  }
  assert.match(warnings.join("\n"), /<video> is drawn paused on its first frame: use <Video> from @remotion\/media/);
  assert.match(warnings.join("\n"), /<audio> is not heard: use <Audio> from @remotion\/media/);
});

test("un tamaño negativo no cuenta, como en CSS", async () => {
  const [r] = await draw(h("div", { style: { width: 100 } }, h("div", { style: { width: -5, padding: "-3px", height: 10, background: "red" } })));
  assert.deepEqual([r.width, r.height], [100, 10]);
  const [t] = await draw(h("div", { style: { fontSize: 30 } }, h("span", { style: { fontSize: -5 } }, "a")));
  assert.equal(t.size, 30);
});

test("opacity en %, y fuera de 0..1 se ajusta; un color de sombra que no existe avisa", async () => {
  const warnings = [];
  const of = async (opacity) => (await draw(h("div", { style: { width: 1, height: 1, background: "red", opacity } }), { warnings }))[0].opacity;
  assert.deepEqual([await of("50%"), await of(3), await of(-1), await of("nope")], [0.5, 1, 0, 1]);
  await draw(h("div", { style: { textShadow: "0 0 4px var(--x)" } }, "a"), { warnings });
  assert.equal(warnings.length, 2, warnings.join("; "));
  assert.match(warnings[1], /^textShadow: unknown color/);
});

test("un <svg> absoluto con el alto en % toma el de su caja aunque ella no lo diga", async () => {
  const mark = (style) => h("svg", { style: { position: "absolute", top: 0, left: 0, width: "100%", height: "100%", ...style } });
  const [node] = (await draw(h("div", { style: { display: "flex" } }, h("div", { style: { position: "relative" } }, mark(), h("div", { style: { width: 60, height: 20 } }))))).filter((n) => n.type === "svg");
  assert.deepEqual([node.width, node.height], [60, 20]);
});

// Los números de estos tests son los de getBoundingClientRect en Chrome.
const PAGE = { position: "absolute", left: 0, top: 0, width: 400 };

test("los márgenes de las cajas en bloque se funden: hermanas, padre e hijo, cajas vacías y negativos", async () => {
  const tops = async (...kids) => (await place(R(PAGE, ...kids))).map((r) => [r[1], r[3]]);
  // Entre hermanas, el mayor; con uno negativo, la suma; dentro de una caja absoluta no se sale ninguno.
  assert.deepEqual(await tops(R({ height: 10, marginTop: 5, marginBottom: 30 }), R({ height: 10, marginTop: 20 })), [[0, 55], [5, 10], [45, 10]]);
  assert.deepEqual(await tops(R({ height: 10, marginBottom: 30 }), R({ height: 10, marginTop: -20 })), [[0, 30], [0, 10], [20, 10]]);
  assert.deepEqual(await tops(R({ height: 10, marginBottom: -4 }), R({ height: 10, marginTop: -7 })), [[0, 13], [0, 10], [3, 10]]);
  // El del primer y el último hijo salen de su padre, salvo que algo los separe.
  const nested = (style) => tops(R({ height: 10 }), R({ marginTop: 5, ...style }, R({ height: 10, marginTop: 20, marginBottom: 15 })), R({ height: 10 }));
  assert.deepEqual(await nested({}), [[0, 65], [0, 10], [30, 10], [30, 10], [55, 10]]);
  assert.deepEqual(await nested({ paddingTop: 1 }), [[0, 71], [0, 10], [15, 31], [36, 10], [61, 10]]);
  for (const style of [{ overflow: "hidden" }, { display: "flow-root" }, { display: "flex", flexDirection: "column" }]) assert.deepEqual(await nested(style), [[0, 70], [0, 10], [15, 45], [35, 10], [60, 10]], JSON.stringify(style));
  // Con alto propio, el margen del último hijo no cuenta.
  assert.deepEqual(await nested({ height: 12 }), [[0, 52], [0, 10], [30, 12], [30, 10], [42, 10]]);
  // A través de una caja vacía se funden todos.
  assert.deepEqual((await tops(R({ height: 10, marginBottom: 8 }), R({ marginTop: 30, marginBottom: 12 }), R({ height: 10, marginTop: 20 }))).filter((r) => r[1]), [[0, 50], [0, 10], [40, 10]]);
});

test("en un flex, y en lo que Remotion pone en su raíz, los márgenes no se funden", async () => {
  const kids = [R({ height: 10, marginBottom: 30 }), R({ height: 10, marginTop: 20 })];
  assert.equal((await place(R({ ...PAGE, display: "flex", flexDirection: "column" }, ...kids)))[2][1], 60);
  const root = await place([R({ height: 10, marginBottom: 30 }), R({ height: 10, marginTop: 20 }, R({ height: 5, marginTop: 7 }))]);
  assert.deepEqual(root.map((r) => r[1]), [0, 60, 67]);
});

test("un margen en % sale del ancho, y el automático de arriba y abajo es 0", async () => {
  assert.deepEqual((await place(R({ ...PAGE, height: 300 }, R({ height: 10, marginTop: "10%", marginBottom: "auto" }), R({ height: 10, marginTop: "auto" })))).map((r) => r[1]), [0, 40, 50]);
});

test("márgenes automáticos a los lados: llenan, y con max-width centran", async () => {
  const [, a, b, c] = await place(R(PAGE, R({ height: 10, margin: "0 auto", maxWidth: 100 }), R({ height: 10, margin: "0 auto" }), R({ height: 10, width: 50, marginLeft: "auto" })));
  assert.deepEqual([a, b, c], [[150, 0, 100, 10], [0, 10, 400, 10], [350, 20, 50, 10]]);
});

test("una caja absoluta se coloca respecto al ancestro con posición, y sin top se queda en su sitio del flujo", async () => {
  const [, , , a, b] = await place(R({ ...PAGE, height: 200 }, R({ height: 40 }), R({ marginTop: 10, padding: 5 }, R({ position: "absolute", left: 7, top: 8, width: "50%", height: "50%" }), R({ position: "absolute", width: 10, height: 10 }))));
  assert.deepEqual([a, b], [[7, 8, 200, 100], [5, 55, 10, 10]]);
  // Un transform también la sujeta; `left` sin posición no hace nada.
  const [, held, inner] = await place(R({ ...PAGE, height: 200 }, R({ height: 40, marginTop: 10, left: 9, transform: "translate(0px, 0px)" }, R({ position: "absolute", right: 0, bottom: 0, width: 10, height: 10 }))));
  assert.deepEqual([held, inner], [[0, 10, 400, 40], [390, 40, 10, 10]]);
});

/** Como fakeMeasure, pero parte entre palabras. */
const wordMeasure = async (specs) => specs.map((s) => {
  const [size, words] = [s.fontSize * 0.5, String(s.text).split(" ")];
  const rows = [];
  for (const w of words) rows.length && s.maxWidth != null && (rows.at(-1) + 1 + w.length) * size > s.maxWidth ? rows.push(w.length) : rows.length ? (rows[rows.length - 1] += 1 + w.length) : rows.push(w.length);
  return { width: Math.max(...rows) * size, lines: rows.length, normalLineHeight: s.fontSize * 1.25 };
});
const fits = async (el) => resolve(await layoutFrame(renderFrame(el, { ...CONFIG, frame: 0 }), { ...CONFIG, measure: wordMeasure, sizeOf: (src) => SIZES[src] ?? null })).filter((n) => n.type !== "text").map((n) => [n.x, n.y, n.width, n.height].map(Math.round));

test("lo que va en un flex no encoge por debajo de su contenido, salvo que recorte o diga su mínimo", async () => {
  const row = async (style, ...kids) => (await fits(R({ ...PAGE, width: 200, fontSize: 20, display: "flex", ...style }, ...kids))).slice(1).map((r) => r[2]);
  const rigid = R({ width: 150, flexShrink: 0, height: 5 });
  assert.deepEqual(await row({}, R({}, "aaaaaaaa bb"), rigid), [80, 150], "la palabra más larga");
  assert.deepEqual(await row({}, R({ width: 60 }, "aaaaaaaa bb"), rigid), [60, 150], "sin pasar de su ancho");
  assert.deepEqual(await row({}, R({ overflow: "hidden" }, "aaaaaaaa bb"), rigid), [50, 150]);
  assert.deepEqual(await row({}, R({ minWidth: 0 }, "aaaaaaaa bb"), rigid), [50, 150]);
  assert.deepEqual(await row({}, R({ flex: 1 }, "aaaaaaaaaaaa"), R({ flex: 1 }, "b")), [120, 80]);
  assert.deepEqual(await row({}, R({ padding: 4 }, R({ marginLeft: 3 }, "aaaaaaaa bb")), rigid), [91, 80, 150]);
  assert.deepEqual(await row({}, h(Img, { src: "photo.png", style: { width: 120, height: 80 } }), R({ width: 190, height: 5 })), [120, 80], "una imagen no se aplasta");
  // En una columna, el alto del contenido.
  const column = async (...kids) => (await fits(R({ ...PAGE, height: 60, fontSize: 20, display: "flex", flexDirection: "column" }, ...kids))).slice(1).map((r) => r[3]);
  assert.deepEqual(await column(R({ padding: 5 }, "a"), R({ height: 50 }), R({ flex: 1 }, "b")), [35, 0, 25]);
  assert.deepEqual(await column(R({ height: 50 }, "a"), R({ height: 50 }, "b")), [30, 30]);
});

test("maxWidth en % dentro de un flex sale de esa caja, y no de la de fuera", async () => {
  assert.equal((await fits(R({ ...PAGE, width: 200, display: "flex" }, R({ maxWidth: "50%", width: 180, height: 5 }))))[1][2], 100);
});

test("una caja absoluta sin ancho no pasa del borde de la que la sujeta: desde su left, el texto se parte", async () => {
  const abs = async (style, text = "aaaa bbbb cc", outer = {}) => (await fits(R({ ...PAGE, width: 200, height: 200, fontSize: 20, ...outer }, R({ position: "absolute", ...style }, text))))[1];
  assert.deepEqual(await abs({ left: 0 }), [0, 0, 120, 25], "cabe");
  assert.deepEqual(await abs({ left: "50%" }), [100, 0, 100, 50], "se parte a la mitad, y mide todo el sitio que tenía");
  assert.deepEqual(await abs({ left: 170 }), [170, 0, 40, 75], "ni menos que su palabra más larga");
  assert.deepEqual(await abs({ right: 110, padding: 5 }), [0, 0, 90, 60]);
  assert.deepEqual(await abs({ left: "50%", maxWidth: 60 }), [100, 0, 60, 75]);
  assert.deepEqual(await abs({}, "aaaa bbbb cc", { paddingLeft: 90 }), [90, 0, 110, 50], "sin left, desde su sitio en el flujo");
});

test("<Img> en una línea se apoya en la línea base, y sola en su caja deja debajo el hueco de las letras", async () => {
  const at = async (el) => (await place(el)).at(-1);
  const boxes = (style, ...kids) => place(R({ ...PAGE, fontSize: 20, ...style }, ...kids));
  const img = (style) => h(Img, { src: "photo.png", style });
  // fakeMeasure: la línea normal son 25 px, con la línea base a 18.
  assert.deepEqual(await boxes({}, img({ width: 60 })), [[0, 0, 400, 47], [0, 0, 60, 40]]);
  assert.deepEqual(await boxes({}, img({ width: 60, height: 6 })), [[0, 0, 400, 25], [0, 12, 60, 6]]);
  assert.deepEqual(await boxes({ lineHeight: 0 }, img({ width: 60 })), [[0, 0, 400, 40], [0, 0, 60, 40]]);
  assert.deepEqual(await boxes({}, img({ width: 60, verticalAlign: "top" })), [[0, 0, 400, 40], [0, 0, 60, 40]]);
  assert.deepEqual(await boxes({}, img({ width: 60, display: "block" })), [[0, 0, 400, 40], [0, 0, 60, 40]]);
  assert.deepEqual(await boxes({ display: "flex", alignItems: "center" }, img({ width: 60 })), [[0, 0, 400, 40], [0, 0, 60, 40]]);
  assert.deepEqual(await at(R({ ...PAGE, textAlign: "center" }, img({ width: 60 }))), [170, 0, 60, 40]);
  assert.deepEqual(await at(R({ ...PAGE, height: 90 }, img({ width: "100%", height: "100%" }))), [0, 0, 400, 90], "llena su caja, como siempre");
  assert.deepEqual(await place(R({ ...PAGE, fontSize: 20, height: 200, display: "flex", flexDirection: "column" }, R({}, img({ width: 60 })))), [[0, 0, 400, 200], [0, 0, 400, 47], [0, 0, 60, 40]], "también en una columna con alto");
  assert.deepEqual(await boxes({}, R({ height: 10 }), img({ width: 60, height: "50%" }), R({ height: 10 })), [[0, 0, 400, 67], [0, 0, 400, 10], [0, 10, 60, 40], [0, 57, 400, 10]]);
});

test("un <canvas> se apoya en la línea base como una imagen, entre texto o solo en su caja", async () => {
  const canvas = (style) => h("canvas", { width: 60, height: 40, style });
  const at = async (el) => {
    const [host] = renderFrame(el, { ...CONFIG, frame: 0 });
    const live = (n) => (n.type === "canvas" && (n.media = { paint: () => null }), n.children?.forEach(live));
    live(host);
    return resolve(await layoutFrame([host], { ...CONFIG, measure: fakeMeasure })).filter((n) => ["rect", "bitmap"].includes(n.type)).map((n) => [n.x, n.y, n.width, n.height]);
  };
  const box = (style, ...kids) => at(R({ ...PAGE, fontSize: 20, ...style }, ...kids));
  assert.deepEqual(await box({}, canvas()), [[0, 0, 400, 47], [0, 0, 60, 40]]);
  assert.deepEqual(await box({}, canvas({ height: 6 })), [[0, 0, 400, 25], [0, 12, 9, 6]]);
  assert.deepEqual(await box({}, canvas({ display: "block" })), [[0, 0, 400, 40], [0, 0, 60, 40]]);
  assert.deepEqual(await box({ display: "flex" }, canvas({ alignSelf: "center" })), [[0, 0, 400, 40], [0, 0, 60, 40]]);
});

test("el tamaño de un elemento suelto cuenta sus mínimos, y los márgenes de dentro pero no los suyos", () => {
  const size = (el) => {
    const { width, height } = elementSize(renderFrame(el, { ...CONFIG, frame: 0 })[0], { measure: (specs) => specs.map((s) => ({ width: s.text.length * 10, lines: 1, normalLineHeight: 25, height: 25 })) });
    return [width, height];
  };
  const p = (m) => h("div", { style: { margin: m } }, "abc");
  assert.deepEqual(size(h("div", { style: { margin: 20, padding: 5 } }, "abc")), [40, 35]);
  assert.deepEqual(size(h("div", { style: { minWidth: 80, minHeight: 60 } }, "abc")), [80, 60]);
  assert.deepEqual(size(h("div", null, p("16px 4px"), p("30px 0"))), [38, 126], "los de en medio se funden, y los de los extremos se quedan dentro");
  assert.deepEqual(size(h("div", { style: { padding: 1 } }, p("16px 4px"), p("30px 0"))), [40, 128]);
  assert.deepEqual(size(h("div", { style: { height: "50%" } }, "abc")), [30, 25], "un % de un alto que no hay es como auto");
});

test("lo que va seguido en línea entre bloques comparte su línea", async () => {
  const texts = (await looks(R({ ...PAGE, fontSize: 20 }, "uno ", h("b", null, "dos"), R({ height: 10 }), h("span", { style: { background: "blue", padding: 3 } }, "tres"), R({ height: 5 })))).filter((n) => n.type === "text");
  assert.deepEqual(texts.map((n) => [].concat(n.text).map((t) => t.text ?? t).join("")), ["uno dos", "tres"]);
});

test("min-content, max-content y fit-content en ancho, alto, mínimos y máximos", async () => {
  const text = "aaaaaaaa bb cccc"; // a 20 px: 160 de largo; la palabra más larga, 80
  const sized = async (style, outer = {}) => (await fits(R({ ...PAGE, fontSize: 20, ...outer }, R(style, text))))[1].slice(2);
  assert.deepEqual(await sized({ width: "min-content" }), [80, 50]);
  assert.deepEqual(await sized({ width: "max-content" }, { width: 100 }), [160, 25]);
  assert.deepEqual(await sized({ width: "fit-content" }), [160, 25]);
  assert.deepEqual(await sized({ width: "fit-content" }, { width: 50 }), [80, 50]);
  assert.deepEqual(await sized({ width: 10, minWidth: "min-content" }), [80, 50]);
  assert.deepEqual(await sized({ maxWidth: "max-content" }), [160, 25]);
  assert.deepEqual(await sized({ height: 10, minHeight: "min-content" }), [400, 25]);
  assert.deepEqual(await sized({ height: 90, maxHeight: "max-content" }), [400, 25]);
  assert.deepEqual(await sized({ height: "fit-content" }, { display: "flex", height: 90 }), [160, 25], "no se estira");
});

test("% de alto dentro de lo que una fila sin alto estira: sale de lo que mide al final, sin hacerla crecer", async () => {
  const row = (item, ...kids) => fits(R({ ...PAGE, fontSize: 20 }, R({ display: "flex" }, R({ height: 40, width: 10 }), R(item, ...kids))));
  assert.deepEqual((await row({ width: 50 }, R({ height: "50%" }), R({ height: 10 }))).slice(3), [[10, 0, 50, 40], [10, 0, 50, 20], [10, 20, 50, 10]]);
  // Al 100 % y con algo más dentro se sale por debajo; la fila mide lo que medía.
  assert.deepEqual((await row({ width: 50 }, R({ height: 10 }), R({ height: "100%" }, "a"))).slice(1), [[0, 0, 400, 40], [0, 0, 10, 40], [10, 0, 50, 40], [10, 0, 50, 10], [10, 10, 50, 40]]);
  assert.deepEqual((await row({ width: 50, marginTop: 10 }, R({ height: "100%", marginTop: 6 }, "a")))[4], [10, 16, 50, 31]);
  // También a través de otra fila estirada, y con min-height.
  assert.deepEqual((await row({ width: 50, display: "flex" }, R({ width: 20 }, R({ height: "25%" })))).slice(4), [[10, 0, 20, 40], [10, 0, 20, 10]]);
  assert.deepEqual((await row({ width: 50 }, R({ minHeight: "50%" }))).slice(4), [[10, 0, 50, 20]]);
});

test("% de alto: en una caja absoluta siempre se sabe, y en una columna con alto vale para todos sus hijos", async () => {
  const out = (await fits(R(PAGE, R({ height: 50 }), R({ position: "absolute", top: 0, width: 20, height: "50%" }, R({ height: "40%" })))));
  assert.deepEqual(out.slice(2), [[0, 0, 20, 25], [0, 0, 20, 10]]);
  assert.deepEqual((await fits(R({ ...PAGE, display: "flex", flexDirection: "column", height: 20 }, R({}, R({ height: 50 }), R({ height: "50%" }))))).slice(1), [[0, 0, 400, 50], [0, 0, 400, 50], [0, 50, 400, 25]]);
  // `flex` no dice nada en una caja absoluta.
  assert.deepEqual((await fits(R({ ...PAGE, display: "flex", flexDirection: "column" }, R({ position: "absolute", flex: 1, width: 20, height: 10 }, R({ height: 30 })))))[1], [0, 0, 20, 10]);
});

test("% de ancho dentro de una caja tan ancha como su contenido: cuenta como auto para medirla, y luego sale de ella", async () => {
  const half = R({ width: "50%" }, "aaaa bb"); // 70 px de largo
  const inside = async (outer, ...kids) => (await fits(R({ ...PAGE, fontSize: 20, ...outer }, ...kids))).slice(1);
  assert.deepEqual(await inside({ display: "flex" }, R({}, half), R({ width: 10 })), [[0, 0, 70, 50], [0, 0, 35, 50], [70, 0, 10, 50]]);
  assert.deepEqual(await inside({}, R({ position: "absolute" }, half)), [[0, 0, 70, 50], [0, 0, 35, 50]]);
  assert.deepEqual(await inside({ display: "flex", flexDirection: "column", alignItems: "center" }, R({}, half)), [[165, 0, 70, 50], [165, 0, 35, 50]]);
  assert.deepEqual(await inside({ display: "flex" }, R({ display: "flex" }, R({}, half))), [[0, 0, 70, 50], [0, 0, 70, 50], [0, 0, 35, 50]]);
  // Si la caja dice su ancho, es de ella.
  assert.deepEqual(await inside({ display: "flex" }, R({ width: 100 }, half)), [[0, 0, 100, 50], [0, 0, 50, 50]]);
});

test("flex-basis: content, max-content y min-content mandan sobre el ancho", async () => {
  const widths = async (style) => (await fits(R({ ...PAGE, fontSize: 20, display: "flex" }, R(style, "aaaa bb"), R({ width: 10 })))).slice(1).map((r) => r[2]);
  assert.deepEqual(await widths({ flexBasis: "max-content", width: 200 }), [70, 10]);
  assert.deepEqual(await widths({ flexBasis: "content", width: 200 }), [70, 10]);
  assert.deepEqual(await widths({ flexBasis: "min-content" }), [40, 10]);
  assert.deepEqual(await widths({ flex: "1 1 min-content" }), [390, 10]);
});

test("al encoger, cada uno cede según lo que mide sin su padding", async () => {
  const [a, b] = (await fits(R({ ...PAGE, width: 100, display: "flex" }, R({ width: 100, height: 5, minWidth: 0 }), R({ width: 100, height: 5, minWidth: 0, paddingLeft: 50 })))).slice(1);
  assert.deepEqual([a[2], b[2]], [33, 67]);
});

test("lh y rlh: la altura de línea de la caja y la de la página", async () => {
  const high = async (style, outer) => (await place(R({ ...PAGE, ...outer }, R(style))))[1][3];
  assert.equal(await high({ height: "2lh" }, { fontSize: 20, lineHeight: 1.5 }), 60);
  assert.equal(await high({ height: "calc(1lh + 1px)" }, { lineHeight: "30px" }), 31);
  assert.equal(await high({ height: "2lh" }, { fontSize: 20 }), 50);
  assert.equal(await high({ height: "1rlh" }, { fontSize: 50 }), 20);
});

test("<q> lleva sus comillas, y otras el de dentro", async () => {
  const [t] = (await looks(h("div", null, "dice ", h("q", null, "uno ", h("q", null, "dos"))))).filter((n) => n.type === "text");
  assert.equal([].concat(t.text).map((r) => r.text ?? r).join(""), "dice “uno ‘dos’”");
});

test("una línea normal con letras de dos fuentes la mide y la reparte el motor", async () => {
  const measure = async (specs) => specs.map((s) => {
    assert.equal(s.normalLineHeight, true, "siempre con las medidas de Chrome");
    return { width: 100, lines: 1, normalLineHeight: 25, height: s.lineHeight ?? (/日/.test(s.text) ? 40 : 25) };
  });
  const page = (style, text) => renderFrame(h("div", null, h("div", { style: { fontSize: 20, ...style } }, text), h("div", { style: { height: 10, background: "red" } })), { ...CONFIG, frame: 0 });
  const at = async (style, text) => resolve(await layoutFrame(page(style, text), { ...CONFIG, measure, warn: assert.fail }));
  const [mixed, below] = await at({}, "a日");
  assert.deepEqual([mixed.lineHeight, below.y], ["normal", 40]);
  const [plain, next] = await at({}, "ab");
  assert.deepEqual([plain.lineHeight, next.y], ["normal", 25]);
  assert.equal((await at({ lineHeight: 2 }, "a日"))[1].y, 40, "con un alto propio no hace falta");
});

test("lang llega al texto y a los trozos de dentro, y el de más adentro manda", async () => {
  const [t] = await draw(h("div", { lang: "ja" }, h("div", null, "直", h("span", { lang: "zh-Hans" }, "骨"), h("b", null, "直"))));
  assert.deepEqual([t.lang, t.text], ["ja", ["直", { text: "骨", lang: "zh-Hans" }, { text: "直", weight: 700 }]]);
  assert.equal((await draw(h("div", null, "直")))[0].lang, undefined);
});

test("la línea base de un texto cae en un píxel entero de la página, esté donde esté su caja", async () => {
  const measure = async (specs) => specs.map((s) => ({ width: 80, lines: s.text.split("\n").length, normalLineHeight: 20, height: s.text.split("\n").length * (s.lineHeight ?? 20) }));
  const at = async (style, text = "a", outer = {}) => {
    const node = renderFrame(h("div", { style: { position: "absolute", ...outer } }, h("div", { style: { position: "absolute", width: 100, height: 21, whiteSpace: "pre", ...style } }, text)), { ...CONFIG, frame: 0 });
    const [t] = resolve(await layoutFrame(node, { ...CONFIG, measure, warn: assert.fail }));
    return [Math.round((t.y - Math.ceil((t.text.split("\n").length * (style.lineHeight ? parseFloat(style.lineHeight) : 20))) / 2) * 1e4) / 1e4, t.snap];
  };
  assert.deepEqual(await at({ top: 10.4 }), [10, undefined]);
  assert.deepEqual(await at({ top: 10.5 }), [11, undefined]);
  assert.deepEqual(await at({ top: 10.3 }, "a", { top: 5.3 }), [16, undefined], "cuenta dónde está en la página, no en su padre");
  // Centrar con la mitad de la caja es colocarla; lo demás es movimiento, y no salta de píxel en píxel.
  assert.deepEqual(await at({ top: 100, transform: "translateY(-50%)" }), [90, undefined]);
  assert.deepEqual(await at({ top: 10, transform: "translateY(3.3px)" }), [13.3, undefined]);
  assert.deepEqual(await at({ top: 10.4, transform: "translateY(3.3px)" }), [13.3, undefined], "al parar no da un salto");
  // Con líneas que no miden un número entero, el motor redondea cada una contando con la fracción de la página.
  assert.deepEqual(await at({ top: 10, lineHeight: "25.5px" }, "a\nb"), [10, 0]);
  assert.deepEqual(await at({ top: 10.75, lineHeight: "25.5px" }, "a\nb"), [10, 0.5]);
  assert.deepEqual(await at({ top: 10.9, lineHeight: "25.5px" }, "a\nb"), [10, 0.5], "el mismo dibujo mientras no salte ninguna línea");
  assert.deepEqual(await at({ top: 10.9, lineHeight: "25px" }, "a\nb"), [11, undefined]);
});

/** Los bordes [izquierda, arriba, derecha, abajo] de lo que pinta un elemento de una página de Chrome, en px de la salida. */
async function edges(el, { scale = 1, type = "rect", warnings = [] } = {}) {
  const host = renderFrame(h(AbsoluteFill, null, el), { ...CONFIG, frame: 0 });
  const out = resolve(await layoutFrame(host, { ...CONFIG, scale, measure: fakeMeasure, warn: (m) => warnings.push(m), sizeOf: () => ({ w: 120, h: 80, ratio: 1.5 }) }));
  return out.filter((n) => n.type === type).map((n) => [n.x, n.y, n.x + n.width, n.y + n.height].map((v) => Math.round(v * scale * 1e4) / 1e4));
}
const placed = (f, style, ...inside) => h("div", { style: { position: "absolute", left: 20 + f, top: 16 + f, width: 60.5, height: 40.3, background: "red", ...style } }, ...inside);

test("los bordes de una caja caen en píxeles enteros de la salida, como en Chrome", async () => {
  // Leídos de sus fotogramas, con devicePixelRatio 1 y 2.
  const all = async (scale, f = [0, 0.25, 0.5, 0.75]) => (await Promise.all(f.map((v) => edges(placed(v), { scale })))).flat();
  assert.deepEqual(await all(1), [[20, 16, 81, 56], [20, 16, 81, 57], [21, 17, 81, 57], [21, 17, 81, 57]]);
  assert.deepEqual(await all(2), [[40, 32, 161, 113], [41, 33, 162, 113], [41, 33, 162, 114], [42, 34, 163, 114]]);
  // Un hijo cuenta desde donde está de verdad su padre, no desde donde se pinta.
  const inner = h("div", { style: { position: "absolute", left: 7.4, top: 5.4, width: "50%", height: "50%", background: "blue" } });
  assert.deepEqual((await edges(placed(0, {}, inner)))[1], [27, 21, 58, 42]);
  assert.deepEqual((await edges(placed(0.25, {}, inner)))[1], [28, 22, 58, 42]);
  assert.deepEqual((await edges(placed(0.5, {}, inner)))[1], [28, 22, 58, 42]);
});

test("los tercios de una rejilla acaban en los píxeles de Chrome, que cuenta en 1/64", async () => {
  const cell = (c) => h("div", { key: c, style: { background: c } });
  const row = (f) => edges(placed(f, { width: 100, background: "none", display: "grid", gridTemplateColumns: "repeat(3, 1fr)", gap: 1.5 }, ...["red", "green", "blue"].map(cell)));
  assert.deepEqual((await row(0.5)).map(([a, , b]) => [a, b]), [[21, 53], [54, 87], [88, 120]]);
  assert.deepEqual((await row(0.75)).map(([a, , b]) => [a, b]), [[21, 53], [55, 87], [88, 121]]);
});

test("una caja muy fina ocupa un píxel, y una de menos de 1/16, ninguno", async () => {
  const tall = async (height, f, scale = 1) => (await edges(placed(0, { top: 10 + f, height }), { scale })).map(([, a, , b]) => [a, b])[0];
  assert.deepEqual([await tall(0.2, 0), await tall(0.5, 0.5), await tall(1.5, 0), await tall(1.5, 0.5)], [[10, 11], [11, 12], [10, 12], [11, 12]]);
  assert.deepEqual([await tall(0.05, 0), await tall(0.05, 0, 2)], [[10, 10], [20, 21]]);
});

test("lo que se mueve con translate guarda su fracción; girado o a escala, sale de un píxel entero", async () => {
  const at = async (f, style, ...inside) => (await edges(placed(f, style, ...inside)))[0];
  // La caja mide lo que en su sitio, y el movimiento no salta de píxel en píxel.
  assert.deepEqual(await at(0, { transform: "translate(0.25px, 0.5px)" }), [20.25, 16.5, 81.25, 56.5]);
  assert.deepEqual(await at(0, { left: 55.25, top: 40.25, width: 61, height: 41, transform: "translate(-50%, -50%)" }), [24.5, 19.5, 85.5, 60.5]);
  const inner = h("div", { style: { position: "absolute", left: 10.4, top: 8.4, width: 20.5, height: 10.5, background: "blue" } });
  const [outer, child] = await edges(placed(0.5, { transform: "scale(2)", transformOrigin: "0 0" }, inner));
  assert.deepEqual([outer, child], [[21, 17, 143, 97], [41, 33, 83, 55]]);
});

test("imágenes, recortes, sombras y fondos siguen los bordes de su caja", async () => {
  assert.deepEqual(await edges(h("img", { src: "a.png", style: { position: "absolute", left: 20.5, top: 16.5, width: 60.5, height: 40.3 } }), { type: "image" }), [[21, 17, 81, 57]]);
  // Con relleno: la imagen redondea los suyos, contados desde la caja de verdad.
  assert.deepEqual(await edges(h("img", { src: "a.png", style: { position: "absolute", left: 20.25, top: 16.25, width: 60.5, height: 40.3, padding: 3.3, border: "2px solid black", boxSizing: "border-box" } }), { type: "image" }), [[26, 22, 75, 51]]);
  const host = renderFrame(h(AbsoluteFill, null, placed(0.25, { overflow: "hidden", border: "1.5px solid blue", boxShadow: "0 0 4px red" }, h("div", { style: { width: 200, height: 100, background: "blue" } }))), { ...CONFIG, frame: 0 });
  const [page] = await layoutFrame(host, { ...CONFIG, measure: fakeMeasure });
  const box = page.children[0];
  const clip = box.children.find((n) => n.clip).clip;
  assert.deepEqual([box.x, box.y, clip.x, clip.y, clip.width, clip.height], [20, 16, 1, 1, 59, 39]);
});

test("con la salida ampliada, los bordes de CSS se redondean en sus píxeles", async () => {
  const width = async (v, scale) => {
    const host = renderFrame(h("div", { style: { width: 50, height: 50, border: `${v}px solid red` } }), { ...CONFIG, frame: 0 });
    return resolve(await layoutFrame(host, { ...CONFIG, scale, measure: fakeMeasure }))[0].border.width;
  };
  assert.deepEqual([await width(2.6, 1), await width(2.6, 2), await width(0.3, 2), await width(1.5, 2)], [2, 2.5, 0.5, 1.5]);
});

test("con la salida ampliada, los textos se miden y se colocan en sus píxeles", async () => {
  const asked = [];
  const measure = async (specs) => (asked.push(...specs), specs.map(() => ({ width: 80, lines: 1, normalLineHeight: 20, height: 20 })));
  const at = async (scale, density) => {
    const host = renderFrame(h("div", { style: { position: "absolute", top: 10.3, width: 100 } }, "a"), { ...CONFIG, frame: 0 });
    return resolve(await layoutFrame(host, { ...CONFIG, scale, density, measure }))[0];
  };
  assert.deepEqual([(await at(1)).y - 10, (await at(2)).y - 10], [10, 10.5]);
  assert.deepEqual([asked[0].density, asked.at(-1).density], [undefined, 2]);
  assert.equal((await at(2)).density, 2);
  assert.deepEqual(await at(2, 1), await at(1)); // el reproductor web: el tamaño de la página no mueve nada
});

test("dos renders de tamaños distintos a la vez no se cambian los vw", async () => {
  const width = async (w) => {
    const config = { ...CONFIG, width: w };
    const host = renderFrame(h("div", null, "texto", h("div", { style: { width: "50vw", height: 5, background: "red" } })), { ...config, frame: 0 });
    const slow = async (specs) => (await new Promise((r) => setTimeout(r, w / 100)), fakeMeasure(specs));
    return resolve(await layoutFrame(host, { ...config, measure: slow })).at(-1).width;
  };
  assert.deepEqual(await Promise.all([width(1000), width(400)]), [500, 200]);
});
