import { test } from "node:test";
import assert from "node:assert/strict";
import { compile, composition, group, image, rect, video } from "./compose.mjs";
import { gradeSteps } from "./grade.mjs";

const steps = (node) => gradeSteps(node, (src) => `id:${src}`);
const near = (got, want, eps = 1e-4, what = "") => got.forEach((v, i) => assert.ok(Math.abs(v - want[i]) < eps, `${what}[${i}]: ${v}, no ${want[i]}`));
const compiled = (node) => compile(composition({ width: 200, height: 100, fps: 30, durationInFrames: 1 }, () => [node]), { mediaRoot: "/", probe: async () => ({ w: 100, h: 50 }) });

test("sin nada que corregir no hay pasos", () => {
  for (const node of [{}, { grade: null }, { grade: {} }, { grade: false }, { chromaKey: false }, { grade: { exposure: 0, contrast: 1, lift: 0, gain: [1, 1, 1], curves: {}, colors: { red: {} } } }, { grade: [null, {}] }]) {
    assert.deepEqual(steps(node), [], JSON.stringify(node));
  }
});

test("chromaKey da el tono de la pantalla, sus límites y su color", () => {
  const [s] = steps({ chromaKey: "#00b140" });
  assert.deepEqual([s.kind, s.effect, s.values.length], ["grade", "key", 3]);
  const [kx, ky, size, spill] = s.values[0];
  near([Math.hypot(kx, ky), spill], [1, 1]);
  assert.ok(kx < 0 && ky < 0 && size > 0.2, "el verde está en contra de los dos ejes");
  near(s.values[1], [0.75, 0.25, 0, 0]);
  near(s.values[2], [0, 177 / 255, 64 / 255, 3]);
  assert.deepEqual(steps({ chromaKey: true }), steps({ chromaKey: { color: "#00b140" } }));
  near(steps({ chromaKey: { color: "blue", tolerance: 0.1, softness: 0.3, spill: 0.5, shrink: 2, view: "matte" } })[0].values[1], [0.9, 0.6, 2, 1]);
});

test("la exposición y el balance de blancos son una matriz del color lineal", () => {
  const [s] = steps({ grade: { exposure: 1 } });
  assert.equal(s.effect, "balance");
  near(s.values.slice(0, 3).flatMap((r) => r.slice(0, 3)), [2, 0, 0, 0, 2, 0, 0, 0, 2]);
  const white = (grade) => steps({ grade })[0].values.slice(0, 3).map((r) => r[0] + r[1] + r[2]);
  const luma = ([r, g, b]) => 0.2126 * r + 0.7152 * g + 0.0722 * b;
  const [warm, cool, pink, green] = [{ temperature: 50 }, { temperature: -50 }, { tint: 50 }, { tint: -50 }].map(white);
  assert.ok(warm[0] > 1.05 && warm[2] < 0.85, `más cálido: ${warm}`);
  assert.ok(cool[0] < 0.95 && cool[2] > 1.1, `más frío: ${cool}`);
  assert.ok(pink[1] < 0.99 && pink[0] > 1 && pink[2] > 1, `hacia el magenta: ${pink}`);
  assert.ok(green[1] > 1.01 && green[0] < 1 && green[2] < 1, `hacia el verde: ${green}`);
  for (const w of [warm, cool, pink, green]) near([luma(w)], [1], 2e-3, "la luz del blanco no cambia");
});

test("contraste, saturación, ruedas y colores van en sus sitios", () => {
  const [s] = steps({ grade: { contrast: 1.2, saturation: 0.5, vibrance: 0.3, lift: 0.1, gamma: [1, 1.1, 1.2], gain: [0.9, 1, 1], colors: { green: { hue: 36, saturation: 2, lightness: -0.5 } } } });
  assert.deepEqual(s.values.slice(0, 3).map((r) => r[3]), [1.2, 0.5, 0.3]);
  assert.deepEqual(s.values[3], [0.1, 0.1, 0.1, 1]);
  assert.deepEqual(s.values[4], [1, 1.1, 1.2, 0], "sin exposición ni balance no se pasa a lineal");
  assert.deepEqual(s.values[5], [0.9, 1, 1, 0]);
  assert.equal(s.values.length, 14);
  assert.deepEqual(s.values[6 + 3], [0.1, 2, -0.5, 0], "el verde es el cuarto");
  assert.deepEqual(s.values[6], [0, 1, 0, 0]);
  assert.equal(steps({ grade: { contrast: 1.2 } })[0].values.length, 6, "sin colores no hacen falta sus filas");
});

test("las curvas llevan sus puntos por orden, y las que no están no gastan", () => {
  const [s] = steps({ grade: { curves: { rgb: [[1, 1], [0, 0], [0.5, 0.7]], blue: [[0, 0.1], [1, 0.9]] } } });
  assert.equal(s.effect, "curves");
  assert.deepEqual(s.values, [[0, 0, 2, 3], [0, 0.1, 1, 0.9], [0, 0, 0.5, 0.7], [1, 1, 0, 0]]);
  assert.deepEqual(steps({ grade: { curves: { rgb: [[0, 0], [1, 1]] } } }), [], "una recta no hace nada");
});

test("lut lleva su archivo y cuánto se nota, y todo va en orden", () => {
  const all = steps({ chromaKey: true, grade: { lut: { src: "cine.cube", amount: 0.4 }, curves: { rgb: [[0, 0.1], [1, 1]] }, exposure: 0.5 } });
  assert.deepEqual(all.map((s) => s.effect), ["key", "balance", "curves", "lut"]);
  assert.deepEqual(all[3], { kind: "grade", effect: "lut", values: [[0.4, 0, 0, 0]], image: "id:cine.cube" });
  assert.deepEqual(steps({ grade: { lut: "a.cube" } })[0].values, [[1, 0, 0, 0]]);
  assert.deepEqual(steps({ grade: { lut: { src: "a.cube", amount: 0 } } }), []);
  assert.deepEqual(steps({ grade: [{ exposure: 1 }, null, { lut: "a.cube" }] }).map((s) => s.effect), ["balance", "lut"]);
});

test("lo que no se entiende se dice con su nombre", () => {
  const fails = (node, message) => assert.throws(() => steps(node), message, JSON.stringify(node));
  fails({ grade: { exposition: 1 } }, /grade has no "exposition" \(it has: exposure, /);
  fails({ grade: { exposure: "1" } }, /exposure in grade must be a number from -10 to 10 \(got "1"\)/);
  fails({ grade: { saturation: -1 } }, /saturation in grade must be a number from 0 to 4/);
  fails({ grade: { gamma: [1, 1] } }, /gamma in grade must be a number or \[red, green, blue\]/);
  fails({ grade: { gamma: 0 } }, /gamma in grade must be a number from 0\.1 to 10/);
  fails({ grade: { colors: { teal: {} } } }, /colors in grade has no "teal" \(it has: red, orange, /);
  fails({ grade: { curves: { rgb: [[0, 0]] } } }, /curve "rgb" in grade needs at least two points/);
  fails({ grade: { curves: { rgb: [[0, 0], [0, 1]] } } }, /curve "rgb" in grade has two points at 0/);
  fails({ grade: { curves: { rgb: [[0, 0], [2, 1]] } } }, /curve "rgb" in grade must be a list of points like \[\[0, 0\], \[0\.5, 0\.6\], \[1, 1\]\]/);
  fails({ grade: { curves: { rgb: Array.from({ length: 31 }, (_, i) => [i / 30, 0.5]) } } }, /the curves in grade have 31 points, and 30 is the most/);
  fails({ grade: { lut: "a.png" } }, /lut in grade must be a \.cube file \(got "a\.png"\)/);
  fails({ grade: "warm" }, /grade must be an object like \{ exposure: 0\.5 \}/);
  fails({ chromaKey: "#808080" }, /chromaKey needs a color that stands out, like "#00b140" \(got "#808080"\)/);
  fails({ chromaKey: { colour: "red" } }, /chromaKey has no "colour"/);
  fails({ chromaKey: { view: "alpha" } }, /view in chromaKey must be "matte"/);
});

test("en cualquier nodo van antes que blur y filter, y encogen con la escala", async () => {
  const { frames, images } = await compiled(group({ scale: 0.5 }, [video({ src: "a.mp4", x: 0, y: 0, width: 100, height: 50, chromaKey: { shrink: 2 }, grade: { lut: "cine.cube" }, blur: 4, filter: "brightness(2)" })]));
  const find = (draws) => draws.flatMap((d) => [d, ...(d.draws ? find(d.draws) : [])]);
  const g = find(frames[0].draws).find((d) => d.filters);
  assert.deepEqual(g.filters.map((f) => f.effect ?? f.kind), ["key", "lut", "blur", "color"]);
  assert.deepEqual([g.filters[0].values[1][2], g.filters[0].values[2][3]], [1, 1.5], "la mitad de 2 px, y de los 3 que son borde");
  assert.equal(g.filters[2].sigma, 2);
  assert.equal(g.blur, undefined);
  assert.deepEqual(images, [{ id: g.filters[1].image, file: "cine.cube" }]);
});

test("un group se corrige entero, y sin corrección el layout es el de siempre", async () => {
  const box = rect({ x: 0, y: 0, width: 10, height: 10, color: "red" });
  const { frames } = await compiled(group({ grade: { saturation: 0 } }, [box, box]));
  assert.deepEqual([frames[0].draws.length, frames[0].draws[0].draws.length, frames[0].draws[0].filters[0].effect], [1, 2, "balance"]);
  assert.deepEqual((await compiled(group({ grade: {} }, [box]))).frames, (await compiled(group({}, [box]))).frames);
  assert.deepEqual((await compiled(image({ src: "a.png", x: 0, y: 0, width: 10, height: 10, grade: null }))).frames, (await compiled(image({ src: "a.png", x: 0, y: 0, width: 10, height: 10 }))).frames);
});
