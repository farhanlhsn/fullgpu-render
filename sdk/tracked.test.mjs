// Por dónde va lo que se ha seguido: qué se sabe en cada momento, y lo que se guarda de lo que encuentra el motor.
import { test } from "node:test";
import assert from "node:assert/strict";
import { pathsOf, trackedAt } from "./tracked.mjs";

/** Dos cosas en un vídeo de 25 fps: una en los fotogramas 0 a 9 que va hacia la derecha y falta en el 4, y otra de 5 a 7 que gira. */
const paths = {
  fps: 25, start: 0, width: 400, height: 200, frames: 10,
  tracks: [
    { kind: "box", name: "car", from: 0, size: [40, 20], frames: Array.from({ length: 10 }, (_, i) => (i === 4 ? null : [0.1 + i / 100, 0.5, 1 + i / 10, 0])) },
    { kind: "face", from: 5, size: [10, 12], frames: [[0.5, 0.5, 1, 3], [0.5, 0.6, 1, -3], [0.5, 0.7, 1, -3]] },
  ],
};
const near = (a, b, off = 1e-9) => assert.ok(a.length === b.length && a.every((v, i) => Math.abs(v - b[i]) < off), `${a} != ${b}`);
const at = (seconds, options) => trackedAt(paths, seconds, options);

test("trackedAt: lo que se ve en ese segundo del archivo, y dónde", () => {
  assert.deepEqual(at(0.041), [{ index: 0, kind: "box", name: "car", x: 0.11, y: 0.5, scale: 1.1, turn: 0, width: 40, height: 20 }]);
  assert.deepEqual([0, 0.16, 0.2, 0.3, 0.32, 5].map((t) => at(t).map((f) => f.index)), [[0], [], [0, 1], [0, 1], [0], [0]]);
  // De un ángulo a otro por el lado corto, y sin inventar nada donde uno de los dos no está.
  const [car, face] = at(0.22, { smooth: true });
  near([car.x, car.scale], [0.155, 1.55]);
  near([face.y, Math.abs(face.turn)], [0.55, Math.PI]);
  near([at(0.14, { smooth: true })[0].x], [0.13]);
  near([at(0.3, { smooth: true })[1].y], [0.7]);
});

test("trackedAt dice si no son sus datos", () => {
  for (const by of [null, "faces.json", { fps: 25, frames: [[0, 0]] }, { ...paths, tracks: {} }]) assert.throws(() => trackedAt(by, 0), /by takes the contents of the \.json that "fullgpu track" writes/);
});

const found = {
  fps: 30, start: 0.1, slack: 0.001, width: 100, height: 100, frames: 60, cuts: [], warnings: [],
  marks: [{ from: 3, size: [20, 10], frames: [[0.5, 0.25, 1, 0], null, [0.51234567, 0.25, 1.5, 0.1]] }],
  faces: [{ from: 10, sure: 0.9, frames: Array.from({ length: 30 }, (_, i) => [0.2 + i / 100 + (i % 2 ? 0.004 : -0.004), 0.5, i === 15 ? 0.2 : 0.1, 0.2]) }],
};

test("pathsOf: lo del motor, en píxeles del vídeo como se ve", () => {
  // Con píxeles el doble de anchos que altos, mide 200 x 100.
  const { tracks, ...data } = pathsOf(found, { w: 200, h: 100 }, ["ball"]);
  assert.deepEqual(data, { fps: 30, start: 0.1, slack: 0.001, width: 200, height: 100, frames: 60 });
  assert.deepEqual(tracks[0], { kind: "box", name: "ball", from: 3, size: [40, 10], frames: [[0.5, 0.25, 1, 0], null, [0.51235, 0.25, 1.5, 0.1]] });
  const { frames, ...face } = tracks[1];
  assert.deepEqual(face, { kind: "face", from: 10, size: [20, 20] });
  assert.equal(frames.length, 30);
});

test("pathsOf: una cara no tiembla, no se queda atrás y su caja siempre cabe entera", () => {
  const { frames } = pathsOf(found, { w: 100, h: 100 }).tracks[0 + 1];
  const steps = frames.slice(1).map((f, i) => f[0] - frames[i][0]);
  assert.ok(steps.every((v) => v > 0.008 && v < 0.012), steps.join());
  frames.forEach(([x], i) => assert.ok(Math.abs(x - (0.2 + i / 100)) < 0.0041, `${i}: ${x}`));
  assert.ok(frames[15][2] > 1.2 && frames[0][2] < 1.02);
});
