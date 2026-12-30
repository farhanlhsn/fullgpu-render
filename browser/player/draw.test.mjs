// Tests del reparto en pasadas y de los uniformes del reproductor, sin GPU.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { drawStruct, pack, record } from "./draw.mjs";
import { joinClips, NO_TURN } from "./geometry.mjs";

const wgsl = (name) => readFileSync(new URL(`../../shaders/${name}.wgsl`, import.meta.url), "utf8");
const struct = drawStruct(wgsl("compose"));
const paintStruct = drawStruct(wgsl("paint"), "Paint");
const SLOT = 768;

const text = { size: [116, 64], bleed: [0, 0], raster: [116, 64], k: 1, view: "texto" };
const textures = { text: () => text, image: (id) => ({ view: id }), svg: () => ({ view: "svg", rect: [2, 3, 10, 20] }), video: () => ({ external: "vídeo" }) };
const run = (draws, more = {}) => record(draws, { width: 1920, height: 1080, struct, paintStruct, slot: SLOT, textures, ...more });
const field = (r, slot, name) => {
  const { at, size } = struct.fields[name];
  return [...r.uniforms.slice((slot * SLOT) / 4 + at, (slot * SLOT) / 4 + at + size)];
};
const steps = (p) => p.draws.map((d) => d.fs).join();
const near = (a, b, eps = 1e-4) => assert.ok(a.length === b.length && a.every((v, i) => Math.abs(v - b[i]) < eps), `${a} != ${b}`);
const shape = (over = {}) => ({ kind: "shape", quad: [0, 0, 100, 50], rect: [0, 0, 100, 50], radius: 4, softness: 1, color: [1, 0, 0, 1], opacity: 1, ...over });

test("el sitio de cada campo sale de struct Draw, en el orden de DrawUniform", () => {
  const rust = readFileSync(new URL("../../native/src/gpu.rs", import.meta.url), "utf8");
  const names = [.../struct DrawUniform \{([\s\S]*?)\n\}/.exec(rust)[1].matchAll(/^\s*(\w+): /gm)].map((m) => m[1]);
  assert.deepEqual(Object.keys(struct.fields), names);
  assert.deepEqual([struct.fields.quad, struct.fields.rect], [{ at: 0, size: 4 }, { at: 4, size: 4 }]);
  assert.ok(struct.floats * 4 <= SLOT, `struct Draw ocupa ${struct.floats * 4} bytes`);
});

test("drawStruct respeta la alineación y rechaza lo que no sabe colocar", () => {
  const s = drawStruct("struct Draw {\n a: f32, // uno\n b: vec4f,\n c: vec2f,\n d: array<vec4f, 3>,\n e: f32,\n}");
  assert.deepEqual(s, { fields: { a: { at: 0, size: 1 }, b: { at: 4, size: 4 }, c: { at: 8, size: 2 }, d: { at: 12, size: 12 }, e: { at: 24, size: 1 } }, floats: 28 });
  assert.throws(() => drawStruct("struct Draw {\n m: mat3x3f,\n}"), /cannot pack/);
  assert.throws(() => drawStruct("struct Draw {\n m: vec4f,\n}", "Paint"), /struct Paint not found/);
});

test("pack deja a cero lo que no se dice e ignora lo que el shader no tiene", () => {
  const u = pack(struct, { rect: [1, 2, 3, 4], desconocido: [9] });
  assert.deepEqual([...u.slice(0, 8)], [0, 0, 0, 0, 1, 2, 3, 4]);
  assert.ok(u.slice(8).every((v) => v === 0));
});

test("una forma con degradado, trazo o recorte lleva los mismos uniformes que en el motor", () => {
  const r = run([shape({ gradient: { to: [0, 0, 1, 1], dir: [1, 0] }, stroke: 3 }), shape({ cutout: [1, 2, 3, 4] })]);
  assert.equal(r.passes.length, 1);
  assert.deepEqual([field(r, 0, "extra"), field(r, 0, "color2")], [[1, 0, 1, 3], [0, 0, 1, 1]]);
  assert.deepEqual([field(r, 1, "extra"), field(r, 1, "color2")], [[0, 0, 2, 0], [1, 2, 3, 4]]);
  assert.deepEqual([field(r, 0, "params"), field(r, 0, "canvas"), field(r, 0, "turn")], [[4, 1, 1, 0], [1920, 1080, 0, 0], [1, 0, 0, 0]]);
});

test("coloca un texto por su centro, por la izquierda o por abajo, con su píldora", () => {
  const bg = { color: [0, 0, 0, 1], padX: 10, padY: 4, radius: 6 };
  const quads = (d) => {
    const r = run([{ kind: "text", id: "t", cx: 500, cy: 300, opacity: 1, ...d }]);
    return Array.from({ length: r.count }, (_, i) => field(r, i, "quad"));
  };
  assert.deepEqual(quads({}), [[442, 268, 116, 64]]);
  assert.deepEqual(quads({ align: "left", scale: 2 }), [[500, 236, 232, 128]]);
  assert.deepEqual(quads({ anchorBottom: true, bg }), [[432, 228, 136, 72], [442, 232, 116, 64]]);
});

test("un SVG se dibuja solo donde tiene tinta, a su escala", () => {
  assert.deepEqual(field(run([{ kind: "svg", id: "s", x: 100, y: 200, scale: 2, opacity: 1 }]), 0, "quad"), [104, 206, 20, 40]);
});

test("los giros se acumulan en torno al punto de cada grupo", () => {
  const r = run([{ kind: "group", rotate: [Math.PI / 2, 100, 100], draws: [shape(), { kind: "group", rotate: [Math.PI / 2, 100, 100], draws: [shape()] }] }]);
  near(field(r, 0, "turn"), [0, 1, 200, 0]);
  near(field(r, 1, "turn"), [-1, 0, 200, 200]);
});

test("un grupo que solo recorta no gasta una capa, y dos recortes compatibles son uno", () => {
  const inner = { kind: "group", clip: { rect: [10, 10, 20, 20], radius: 0 }, draws: [shape()] };
  const r = run([{ kind: "group", clip: { rect: [0, 0, 100, 100], radius: 8 }, draws: [inner, shape()] }]);
  assert.equal(r.passes.length, 1);
  assert.deepEqual([field(r, 0, "clip"), field(r, 0, "clip_extra")], [[10, 10, 20, 20], [0, 1, 0, 0]]);
  assert.deepEqual([field(r, 1, "clip"), field(r, 1, "clip_extra")], [[0, 0, 100, 100], [8, 1, 0, 0]]);
  const round = (x) => ({ rect: [x, 0, 100, 100], radius: 40, turn: NO_TURN });
  assert.equal(joinClips(round(0), round(50)), null, "dos redondeados que se cruzan no caben en uno");
});

test("dos recortes que no se pueden juntar usan una capa", () => {
  const r = run([{ kind: "group", clip: { rect: [0, 0, 100, 100], radius: 40 }, draws: [{ kind: "group", clip: { rect: [50, 0, 100, 100], radius: 40 }, draws: [shape()] }] }]);
  assert.deepEqual(r.passes.map((p) => (p.target === "canvas" ? "canvas" : p.target.layer)), ["canvas", "0/0/0", "canvas"]);
  assert.deepEqual(r.passes[2].draws.map((d) => d.fs), ["fs_layer"]);
  assert.deepEqual(field(r, 1, "clip"), [0, 0, 100, 100], "la capa se mezcla con el recorte de fuera");
});

test("opacidad y máscara pasan por una capa; el desenfoque grande se hace reducido", () => {
  const faded = run([{ kind: "group", opacity: 0.5, draws: [shape()] }]);
  assert.deepEqual(faded.passes.map(steps), ["", "fs_shape", "fs_layer"]);
  assert.equal(field(faded, 1, "params")[2], 0.5);

  const masked = run([{ kind: "group", mask: { kind: "linear", from: [0, 0], to: [100, 0], stops: [[0, 1], [1, 0]] }, draws: [shape()] }]);
  assert.deepEqual([field(masked, 1, "extra"), field(masked, 1, "rect"), field(masked, 1, "points").slice(0, 4)], [[1, 2, 0, 0], [0, 0, 100, 0], [0, 1, 1, 0]]);

  const blurred = run([{ kind: "group", blur: 20, draws: [shape({ quad: [500, 500, 100, 50], rect: [500, 500, 100, 50] })] }]);
  assert.deepEqual(blurred.passes.map(steps), ["", "fs_shape", "fs_layer", "fs_layer", "fs_blur", "fs_blur", "fs_layer"]);
  assert.deepEqual(blurred.passes.slice(1, 6).map((p) => p.target.wide), [false, true, true, true, true]);
  near([field(blurred, 3, "params")[3]], [Math.sqrt(25 - 0.25)]);
  assert.deepEqual(field(blurred, 5, "quad"), [436, 436, 228, 176], "3 sigmas alrededor, en múltiplos de 4");
});

test("un matte se pinta aparte, solo donde deja ver, y la capa pasa por él antes de mezclarse", () => {
  const full = shape({ quad: [0, 0, 800, 600], rect: [0, 0, 800, 600] });
  const by = shape({ quad: [100, 50, 60, 40], rect: [100, 50, 60, 40] });
  const at = (matte, more) => run([{ kind: "group", matte, draws: [full], ...more }]);
  const r = at({ draws: [by] });
  assert.deepEqual(r.passes.map(steps), ["", "fs_shape", "fs_shape", "fs_matte", "fs_layer"]);
  assert.deepEqual(r.passes.map((p) => p.target.layer), [undefined, "0/0/0", "0/0/24", "0/0/25", undefined]);
  assert.deepEqual(r.passes.slice(1, 4).map((p) => p.target.wide), [false, false, true]);
  assert.deepEqual([field(r, 3, "quad"), field(r, 2, "params").slice(0, 2), field(r, 2, "rect")], [[99, 49, 62, 42], [0, 0], [0, 0, 62 / 256, 42 / 256].map(Math.fround)]);
  assert.deepEqual(field(at({ draws: [by], luma: true, invert: true }), 2, "params").slice(0, 2), [1, 1]);
  assert.deepEqual(field(at({ draws: [by], invert: true }), 3, "quad"), [0, 0, 801, 601], "al revés hace falta todo");
  assert.equal(at({ draws: [] }).passes.length, 1);
  assert.deepEqual(at({ draws: [], invert: true }).passes.map(steps), ["", "fs_shape", "", "fs_matte", "fs_layer"]);
  assert.deepEqual(field(at({ draws: [by] }, { blur: 5 }), 5, "quad"), [84, 34, 92, 72], "con lo que hace falta alrededor para difuminar");
});

test("las capas se reutilizan y solo crecen", () => {
  const layers = new Map();
  const at = (w) => run([{ kind: "group", opacity: 0.5, draws: [shape({ quad: [0, 0, w, 50] })] }], { layers }).passes[1].target;
  const first = at(300);
  assert.deepEqual([first.w, first.h], [512, 256]);
  assert.equal(at(200), first);
  assert.deepEqual([at(700).w, at(700).h], [768, 256]);
});

test("lo que no conoce lo salta con un aviso, y lo que no ha cargado no se pinta", () => {
  const warnings = new Set();
  const r = run([{ kind: "holograma" }, shape({ filtro: 1 }), { kind: "image", id: "x", quad: [0, 0, 1, 1], radius: 0, opacity: 1 }], { warn: (m) => warnings.add(m), textures: { ...textures, image: () => null } });
  assert.equal(r.count, 1);
  assert.deepEqual([...warnings], ['the player cannot draw "holograma" yet: it is skipped', 'the player does not know "filtro" of shape yet: it is ignored']);
});

test("con una matriz, el dibujo la lleva entera con lo que crece su quad; de canto no se pinta", () => {
  const r = run([{ kind: "group", matrix: [0.5, 0, 0, 2, 10, 20], draws: [shape(), { kind: "group", rotate: [Math.PI / 2, 0, 0], draws: [shape()] }] }]);
  near(field(r, 0, "mat"), [0.5, 0, 10, 1, 0, 2, 20, 2, 0, 0, 1, 0.5]);
  near(field(r, 1, "mat"), [0, -0.5, 10, 1, 2, 0, 20, 0.5, 0, 0, 1, 2]);
  assert.equal(run([{ kind: "group", matrix: [0, 0, 0, 1, 0, 0], draws: [shape()] }]).count, 0);
});

test("el recorte y la máscara de algo deformado van con la inversa de su matriz", () => {
  const matrix = [2, 0, 0, 2, 0, 0];
  const r = run([{ kind: "group", matrix, clip: { rect: [0, 0, 50, 50] }, draws: [shape()] }]);
  near(field(r, 0, "clip_mat"), [0.5, 0, 0, 1, 0, 0.5, 0, 0, 0, 0, 1, 0]);
  const masked = run([{ kind: "group", matrix, mask: { kind: "box", rect: [0, 0, 50, 50], radii: Array(4).fill([4, 4]) }, draws: [shape()] }]);
  assert.deepEqual(masked.passes.map(steps), ["", "fs_shape", "fs_layer"]);
  near(field(masked, 1, "mat"), [0.5, 0, 0, 2, 0, 0.5, 0, 0, 0, 0, 1, 0]);
  assert.deepEqual([field(masked, 1, "extra"), field(masked, 1, "rect")], [[5, 4, 0, 0], [0, 0, 50, 50]]);
});

test("lo que se difumina deformado se pinta derecho y se deforma al mezclarlo", () => {
  const r = run([{ kind: "group", matrix: [1, 0, 1, 1, 0, 0], blur: 2, draws: [shape()] }]);
  assert.deepEqual(r.passes.map(steps), ["", "fs_shape", "fs_blur", "fs_blur", "fs_warped"]);
  assert.equal(field(r, 0, "mat")[3], 0, "la forma, sin matriz");
  assert.equal(field(r, 3, "mat")[3], 1);
});

test("los filtros van en orden: las matrices seguidas en una pasada y la opacidad, en la siguiente mezcla", () => {
  const matrix = [[1, 0, 0, 0], [0, 1, 0, 0], [0, 0, 1, 0.5]];
  const color = { kind: "color", matrix };
  const r = run([{ kind: "group", filters: [color, color, { kind: "opacity", amount: 0.5 }, { kind: "shadow", offset: [3, 4], sigma: 2, color: [0, 0, 0, 1] }, color], draws: [shape()] }]);
  assert.deepEqual(r.passes.map(steps), ["", "fs_shape", "fs_color", "fs_blur", "fs_blur", "fs_shadow", "fs_color", "fs_layer"]);
  assert.deepEqual([field(r, 1, "params")[0], field(r, 1, "points").slice(0, 12)], [2, matrix.flat()]);
  assert.equal(field(r, 4, "params")[2], 0.5);
  assert.equal(field(r, 6, "params")[2], 1, "la opacidad ya está aplicada");
  assert.deepEqual(Object.keys(r.passes[5].draws[0].bind), ["2", "3"]);
  assert.notEqual(r.passes[5].target, r.passes[2].target, "no lee y escribe la misma textura");
});

test("cada paso de color es una pasada, y solo la última de las seguidas se queda entre 0 y 1", () => {
  const grade = (effect, values, more) => ({ kind: "grade", effect, values, ...more });
  const list = [grade("key", [[1, 2, 3, 4]]), grade("lut", [[0.5, 0, 0, 0]], { image: "cine" }), { kind: "opacity", amount: 1 }, grade("balance", [[1, 0, 0, 1], [0, 1, 0, 1]])];
  const more = { textures: { ...textures, lut: (id) => (id === "cine" ? { view: "tabla" } : null) } };
  const r = run([{ kind: "group", filters: list, draws: [shape()] }], more);
  assert.deepEqual(r.passes.map(steps), ["", "fs_shape", "gr_key", "gr_lut", "gr_balance", "fs_layer"]);
  assert.deepEqual([1, 2, 3].map((i) => field(r, i, "params")[0]), [0, 1, 1]);
  assert.deepEqual([field(r, 1, "points").slice(0, 5), field(r, 3, "points").slice(0, 8)], [[1, 2, 3, 4, 0], [1, 0, 0, 1, 0, 1, 0, 1]]);
  assert.deepEqual([r.passes[3].draws[0].bind[3], Object.keys(r.passes[2].draws[0].bind)], [{ view: "tabla" }, ["2"]]);
  assert.ok(r.passes.slice(2, 5).every((p) => p.target.wide), "en 16 bits");

  // Un LUT que no se ha podido cargar no cuenta, y entonces el último es el de antes.
  const lost = run([{ kind: "group", filters: [list[0], grade("lut", [[1, 0, 0, 0]], { image: "no" })], draws: [shape()] }], more);
  assert.deepEqual([lost.passes.map(steps), field(lost, 1, "params")[0]], [["", "fs_shape", "gr_key", "fs_layer"], 1]);
  const warnings = [];
  run([{ kind: "group", filters: [grade("sepia", [])], draws: [shape()] }], { warn: (w) => warnings.push(w) });
  assert.deepEqual(warnings, ['the player does not know the filter "grade sepia" yet: it is ignored']);
});

test("una mezcla lee una copia de lo de detrás, menos las que sabe hacer la GPU", () => {
  const blended = (blend) => run([shape(), { kind: "group", blend, draws: [shape({ quad: [10.5, 10, 20, 20] })] }]);
  const r = blended("multiply");
  assert.deepEqual(r.passes.map(steps), ["fs_shape", "fs_shape", "fs_grab", "fs_blend"]);
  assert.deepEqual([r.passes[2].draws[0].bind[2], r.passes[3].target], ["canvas", "canvas"]);
  assert.deepEqual(field(r, 3, "params"), [8, 8, 1, 1], "dónde cae la copia, opacidad y modo");
  assert.deepEqual(blended("screen").passes.at(-1).draws[0].mix, "screen");
  assert.deepEqual(blended("plus-lighter").passes.at(-1).draws[0].mix, "add");
  assert.deepEqual(field(blended("luminosity"), 3, "params")[3], 15);
});

test("varias capas seguidas que suman se acumulan en 16 bits", () => {
  const add = { kind: "group", blend: "plus-lighter", opacity: 0.1, draws: [shape()] };
  const r = run([add, add, shape()]);
  assert.deepEqual(r.passes.map((p) => [steps(p), p.draws[0]?.mix, p.target.wide ?? false]), [
    ["", undefined, false], ["", undefined, true], ["fs_shape", "over", false], ["fs_layer", "add", true], ["fs_shape", "over", false], ["fs_layer", "add", true], ["fs_layer,fs_shape", "add", false],
  ]);
});

test("backdrop copia lo de detrás, lo filtra y lo pinta en su caja antes que los dibujos", () => {
  const backdrop = { rect: [100, 100, 200, 100], radius: 10, filters: [{ kind: "blur", sigma: 3 }] };
  const r = run([shape(), { kind: "group", backdrop, draws: [shape()] }]);
  assert.deepEqual(r.passes.map(steps), ["fs_shape", "fs_grab", "fs_blur", "fs_blur", "fs_backdrop,fs_shape"]);
  assert.deepEqual([field(r, 1, "rect"), field(r, 1, "color")], [[100, 100, 300, 200], [91, 91, 0, 0]], "reflejado en los bordes de su caja");
  assert.deepEqual([field(r, 4, "quad"), field(r, 4, "params")], [[99, 99, 202, 102], [10, 1, 1, 0]]);
});

test("un grupo con recorte incompatible deja ver a sus mezclas lo que hay detrás de su capa", () => {
  const inner = { kind: "group", clip: { rect: [50, 0, 100, 100], radius: 40 }, draws: [{ kind: "group", blend: "multiply", draws: [shape()] }] };
  const r = run([shape(), { kind: "group", clip: { rect: [0, 0, 100, 100], radius: 40 }, draws: [inner] }]);
  const grab = r.passes.find((p) => steps(p).startsWith("fs_grab"));
  assert.deepEqual(grab.draws.map((d) => d.bind[2].layer ?? d.bind[2]), ["canvas", "0/0/0"]);
});

test("un paint lleva su propio uniforme y las texturas de su relleno y de su texto", () => {
  const d = { kind: "text", id: "t", cx: 100, cy: 100, opacity: 1 };
  const r = run([
    { kind: "paint", rect: [0, 0, 100, 50], opacity: 0.5, color: [1, 0, 0, 1] },
    { kind: "paint", rect: [0, 0, 100, 50], opacity: 1, image: "i", tile: [0, 0, 10, 10], step: [10, 10] },
    { kind: "paint", opacity: 1, color: [1, 0, 0, 1], text: d },
    { kind: "paint", rect: [0, 0, 100, 50], opacity: 1, svg: { id: "s", scale: 2 }, text: d },
  ]);
  assert.equal(steps(r.passes[0]), "fs_paint,fs_paint_image,fs_paint_text,fs_paint_image_text");
  assert.deepEqual(r.passes[0].draws.map((p) => [p.paint, Object.keys(p.bind).join()]), [[0, ""], [1, "2"], [2, "7"], [3, "2,7"]]);
  assert.deepEqual([field(r, 2, "quad"), field(r, 2, "rect")], [[42, 68, 116, 64], [42, 68, 116, 64]], "sin caja, la de su texto");
  const { at } = paintStruct.fields.art;
  assert.deepEqual([...r.paints.slice(256 * 3 + at, 256 * 3 + at + 4)], [4, 6, 20, 40]);
});

test("una transición pinta sus dos escenas en su textura y las mezcla con su función", () => {
  const r = run([{ kind: "transition", effect: "dreamyZoom", rect: [0.5, 0, 100, 50], progress: 0.25, params: [6, 1.2], before: [shape()], after: [shape()] }]);
  assert.deepEqual(r.passes.map(steps), ["", "fs_shape", "fs_shape", "tr_dreamy_zoom"]);
  assert.deepEqual([field(r, 2, "params"), field(r, 2, "color")], [[0, 1, 1, 0.25], [0.5, 0, 101, 50]]);
});
