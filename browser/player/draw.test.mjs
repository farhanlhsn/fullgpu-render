// Tests del reparto en pasadas y de los uniformes del reproductor, sin GPU.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { drawStruct, joinClips, pack, record } from "./draw.mjs";

const WGSL = readFileSync(new URL("../../shaders/compose.wgsl", import.meta.url), "utf8");
const struct = drawStruct(WGSL);
const SLOT = 512;

const text = { size: [116, 64], bleed: [0, 0], raster: [116, 64], k: 1, view: "texto" };
const textures = { text: () => text, image: (id) => ({ view: id }), svg: () => ({ view: "svg", rect: [2, 3, 10, 20] }), video: () => ({ external: "vídeo" }) };
const run = (draws, more = {}) => record(draws, { width: 1920, height: 1080, struct, slot: SLOT, textures, ...more });
const field = (r, slot, name) => {
  const { at, size } = struct.fields[name];
  return [...r.uniforms.slice((slot * SLOT) / 4 + at, (slot * SLOT) / 4 + at + size)];
};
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
  const round = (x) => ({ rect: [x, 0, 100, 100], radius: 40, turn: [1, 0, 0, 0] });
  assert.equal(joinClips(round(0), round(50)), null, "dos redondeados que se cruzan no caben en uno");
});

test("dos recortes que no se pueden juntar usan una capa", () => {
  const r = run([{ kind: "group", clip: { rect: [0, 0, 100, 100], radius: 40 }, draws: [{ kind: "group", clip: { rect: [50, 0, 100, 100], radius: 40 }, draws: [shape()] }] }]);
  assert.deepEqual(r.passes.map((p) => (p.target === "canvas" ? "canvas" : p.target.layer)), ["canvas", "0/0/0", "canvas"]);
  assert.deepEqual(r.passes[2].draws.map((d) => d.pipe), ["layer"]);
  assert.deepEqual(field(r, 1, "clip"), [0, 0, 100, 100], "la capa se mezcla con el recorte de fuera");
});

test("opacidad y máscara pasan por una capa; el desenfoque grande se hace reducido", () => {
  const faded = run([{ kind: "group", opacity: 0.5, draws: [shape()] }]);
  assert.deepEqual(faded.passes.map((p) => p.draws.map((d) => d.pipe).join()), ["", "shape", "layer"]);
  assert.equal(field(faded, 1, "params")[2], 0.5);

  const masked = run([{ kind: "group", mask: { kind: "linear", from: [0, 0], to: [100, 0], stops: [[0, 1], [1, 0]] }, draws: [shape()] }]);
  assert.deepEqual([field(masked, 1, "extra"), field(masked, 1, "rect"), field(masked, 1, "points").slice(0, 4)], [[1, 2, 0, 0], [0, 0, 100, 0], [0, 1, 1, 0]]);

  const blurred = run([{ kind: "group", blur: 20, draws: [shape({ quad: [500, 500, 100, 50], rect: [500, 500, 100, 50] })] }]);
  assert.deepEqual(blurred.passes.map((p) => p.draws.map((d) => d.pipe).join()), ["", "shape", "halve", "halve", "blur", "blur", "layer"]);
  assert.deepEqual(blurred.passes.slice(1, 6).map((p) => p.target.wide), [false, true, true, true, true]);
  near([field(blurred, 3, "params")[3]], [Math.sqrt(25 - 0.25)]);
  assert.deepEqual(field(blurred, 5, "quad"), [436, 436, 228, 176], "3 sigmas alrededor, en múltiplos de 4");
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
