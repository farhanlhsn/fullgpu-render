// Tests del layout: nodos anfitrión (div, img, video, audio, texto) con estilos CSS -> flexbox (Yoga) -> nodos del SDK.
// Los textos se miden con un medidor falso (ancho = 0,5 x tamaño por carácter, línea normal = 1,25 x tamaño).
import { test } from "node:test";
import assert from "node:assert/strict";
import { createElement as h } from "./react.mjs";
import { AbsoluteFill, Sequence, Video, Audio, Img, useCurrentFrame } from "./remotion.mjs";
import { renderFrame } from "./runtime.mjs";
import { layoutFrame } from "./layout.mjs";
import { compile } from "../compose.mjs";

const CONFIG = { id: "T", width: 1920, height: 1080, fps: 30, durationInFrames: 300 };

export async function fakeMeasure(specs) {
  return specs.map((s) => {
    const natural = s.text.length * s.fontSize * 0.5;
    const wraps = s.maxWidth != null && natural > s.maxWidth;
    return { width: wraps ? s.maxWidth : natural, lines: wraps ? Math.ceil(natural / s.maxWidth) : 1, normalLineHeight: s.fontSize * 1.25 };
  });
}

async function draw(el, { frame = 0, warnings = [] } = {}) {
  const host = renderFrame(el, { ...CONFIG, frame });
  return resolve(await layoutFrame(host, { ...CONFIG, measure: fakeMeasure, warn: (m) => warnings.push(m) }));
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
    for (const k of ["width", "height", "radius", "size"]) if (k in n) r[k] = n[k] * ctx.s;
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
  assert.deepEqual([t.size, t.weight, t.color, t.font, t.lineHeight], [64, 600, "#1f1f1f", '"Segoe UI", sans-serif', 80]);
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
  await draw(h("div", { style: { letterSpacing: "1ch" } }, "a"), { warnings });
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
  await draw(h("div", null, "a ", h("span", { style: { transform: "scale(2)", padding: 4, color: "red", willChange: "transform" } }, "b"), h("u", null, "c")), { warnings });
  assert.deepEqual(warnings.sort(), [
    "<u> inside a line of text is drawn without its default look",
    'style.padding on <span> inside a line of text is not supported yet: add display: "inline-block"',
    'style.transform has no effect on an inline <span>, as in a browser: add display: "inline-block"',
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

test("los textos con estilos y las cajas en línea caen en píxeles enteros aunque la línea mida un número con decimales", async () => {
  // Línea de 20,3 px de ancho y 30,4 de alto: el motor redondea el raster hacia arriba y lo centra en (x, y).
  const measure = async (specs) => specs.map((s) => ({ width: 20.3, lines: 1, normalLineHeight: 30.4, height: 30.4, baseline: 20.2, boxes: (s.spans ?? []).filter((p) => p.box).map(() => [5.25, 7.4]) }));
  const out = resolve(await layoutFrame(renderFrame(h("div", { style: { fontSize: 20 } }, h("i", null, "a"), word({}, "b")), { ...CONFIG, frame: 0 }), { ...CONFIG, measure }));
  const [para, b] = out;
  assert.deepEqual([para.x - 21 / 2, para.y - 31 / 2], [0, 0]);
  assert.deepEqual([b.x - 21 / 2, b.y - 31 / 2], [5.25, 7], "la caja cae en una fila entera, como en Chrome; en horizontal, no");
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

test("lo que filter y transform no soportan se avisa y el elemento se pinta igual", async () => {
  const warnings = [];
  const [r] = await draw(h("div", { style: { width: 10, height: 10, background: "red", transform: "rotateY(45deg)", filter: "grayscale(1)" } }), { warnings });
  assert.equal(r.type, "rect");
  assert.match(warnings.join("\n"), /rotateY/);
  assert.match(warnings.join("\n"), /filter grayscale\(\) is not supported/);
  const more = [];
  await draw(h("div", { style: { zIndex: 2, width: 1, height: 1 } }), { warnings: more });
  assert.match(more[0], /zIndex is ignored/);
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
  near(t1.y, 40 * 0.67 + 25, "h1 con margen por defecto");
  near(r1.y, 40 * 0.67 * 2 + 50, "el bloque siguiente baja");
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
