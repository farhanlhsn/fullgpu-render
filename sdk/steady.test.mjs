// De los movimientos de la cámara a un vídeo quieto: aquí la cámara es inventada, así que se sabe dónde tendría que quedar cada punto.
import { test } from "node:test";
import assert from "node:assert/strict";
import { steadyAt, steadyOf } from "./steady.mjs";

const [W, H] = [1280, 720];
/** Una cámara que mira a (x, y), en píxeles de 1280 de ancho, girada `r` grados y a `s` aumentos: dónde se ve en ella un punto. */
const seen = ({ x = 0, y = 0, r = 0, s = 1 }, [px, py]) => {
  const [c, n] = [Math.cos((r * Math.PI) / 180), Math.sin((r * Math.PI) / 180)];
  return [s * (c * (px - x) - n * (py - y)), s * (n * (px - x) + c * (py - y))];
};
/** Lo que mide el motor entre dos fotogramas: [x, y, giro, log de la escala], con el ancho como unidad. */
const between = (a, b) => {
  const [turn, s] = [(((b.r ?? 0) - (a.r ?? 0)) * Math.PI) / 180, (b.s ?? 1) / (a.s ?? 1)];
  const middle = [(a.x ?? 0), (a.y ?? 0)];
  // El centro del primero, visto en el segundo.
  const [x, y] = seen(b, middle);
  return [x / W, y / W, turn, Math.log(s)];
};
const measured = (cameras, more) => ({ fps: 30, start: 0, width: W, height: H, motions: cameras.slice(1).map((c, i) => between(cameras[i], c)), cuts: [], ...more });
/** Dónde acaba un punto de la escena en el vídeo corregido. */
const placed = (camera, [x, y, rotate, scale], point) => {
  const [u, v] = seen(camera, point);
  const [c, n] = [Math.cos((rotate * Math.PI) / 180), Math.sin((rotate * Math.PI) / 180)];
  return [x * W + scale * (c * u - n * v), y * W + scale * (n * u + c * v)];
};
const hypot = ([a, b], [c, d]) => Math.hypot(a - c, b - d);
/** Cuánto cambia de un fotograma a otro la velocidad de un punto del vídeo corregido: lo peor. */
const jolt = (cameras, frames, points = [[0, 0], [300, 150], [-300, -150]]) => {
  let worst = 0;
  for (let i = 1; i + 1 < frames.length; i++) {
    for (const p of points) {
      const [a, b, c] = [i - 1, i, i + 1].map((k) => placed(cameras[k], frames[k], [cameras[i].x + p[0], cameras[i].y + p[1]]));
      worst = Math.max(worst, Math.hypot(a[0] - 2 * b[0] + c[0], a[1] - 2 * b[1] + c[1]));
    }
  }
  return worst;
};
/** Lo que se sale el borde del vídeo hacia dentro del cuadro, en píxeles: con 0 o menos no se ve ningún borde negro. */
const gap = (frames, [w, h] = [W, H]) => Math.max(...frames.flatMap(([x, y, rotate, scale]) => [[-1, -1], [1, -1], [-1, 1], [1, 1]].map(([i, j]) => {
  const [c, n] = [Math.cos((rotate * Math.PI) / 180), Math.sin((rotate * Math.PI) / 180)];
  const [u, v] = [(i * w) / 2 - x * w, (j * h) / 2 - y * w];
  return Math.max(Math.abs(c * u + n * v) / scale - w / 2, Math.abs(-n * u + c * v) / scale - h / 2);
})));
/** El pulso de una mano: seno sobre seno, siempre el mismo. */
const hand = (i, size = 1) => ({ x: size * (9 * Math.sin(i * 0.9) + 14 * Math.sin(i * 0.31 + 1)), y: size * (8 * Math.sin(i * 0.77 + 2) + 11 * Math.sin(i * 0.23)), r: size * (0.3 * Math.sin(i * 0.6) + 0.3 * Math.sin(i * 0.17 + 3)), s: 1 + 0.003 * size * Math.sin(i * 0.5) });
const range = (n, f) => Array.from({ length: n }, (_, i) => f(i));

test("una cámara en la mano que no va a ninguna parte se queda quieta del todo", () => {
  const cameras = range(150, (i) => hand(i));
  const { frames, zoom, shake } = steadyOf(measured(cameras));
  assert.equal(frames.length, 150);
  const at = (i) => placed(cameras[i], frames[i], [200, 100]);
  assert.ok(Math.max(...range(150, (i) => hypot(at(i), at(0)))) < 0.5, "se mueve");
  assert.ok(gap(frames) < 0.01, `borde de ${gap(frames)} px`);
  assert.ok(zoom > 1.03 && zoom < 1.12, `zoom ${zoom}`);
  assert.ok(shake.before > 5 && shake.after < 0.1, JSON.stringify(shake));
});

test("un movimiento a propósito sigue ahí, sin el temblor", () => {
  const cameras = range(150, (i) => ({ ...hand(i), x: 12 * i + hand(i).x }));
  const { frames, zoom } = steadyOf(measured(cameras));
  assert.ok(jolt(cameras, frames) < 0.6, `tirón de ${jolt(cameras, frames)}`);
  assert.ok(gap(frames) < 0.01 && zoom < 1.15, `zoom ${zoom}`);
});

test("lo que tiembla más de lo que tapa maxZoom se suaviza hasta donde llega, sin bordes negros", () => {
  const cameras = range(200, (i) => hand(i, 5));
  for (const maxZoom of [1.1, 1.2, 1.4]) {
    const { frames, zoom, limited } = steadyOf(measured(cameras), { maxZoom });
    assert.ok(zoom <= maxZoom + 1e-9 && zoom > 1 + (maxZoom - 1) * 0.8, `zoom ${zoom} con ${maxZoom}`);
    assert.ok(gap(frames) < 0.01, `borde de ${gap(frames)} px con ${maxZoom}`);
    if (maxZoom === 1.1) assert.equal(limited, true);
  }
  const loose = steadyOf(measured(cameras), { maxZoom: 2 });
  assert.equal(loose.limited, false);
  assert.ok(loose.shake.after < 0.2, JSON.stringify(loose.shake));
});

test("en vertical y a 60 fps sale lo mismo", () => {
  const cameras = range(300, (i) => hand(i / 2));
  const { frames } = steadyOf(measured(cameras, { fps: 60 }));
  const at = (i) => placed(cameras[i], frames[i], [200, 100]);
  assert.ok(Math.max(...range(300, (i) => hypot(at(i), at(0)))) < 0.5);
  // De 720 x 1280, con el ancho como unidad.
  const tall = { ...measured(cameras), width: 720, height: 1280 };
  tall.motions = tall.motions.map(([x, y, r, s]) => [(x * W) / 720, (y * W) / 720, r, s]);
  assert.ok(gap(steadyOf(tall).frames, [720, 1280]) < 0.01);
});

test("cada escena va por su cuenta, y lo que no se ha podido medir se deja como está", () => {
  const shaky = range(60, (i) => hand(i));
  const calm = range(60, () => ({ x: 5000, y: 0 }));
  const cameras = [...shaky, ...calm];
  const found = measured(cameras, { cuts: [{ from: 60, to: 60, kind: "cut" }] });
  found.motions[59] = null;
  const { frames } = steadyOf(found);
  for (const f of frames.slice(60)) assert.deepEqual(f, [0, 0, 0, 1]);
  assert.ok(frames.slice(0, 60).some((f) => f[3] > 1.02));
  // Un fundido entre las dos: la mitad con cada una.
  const { frames: faded } = steadyOf({ ...found, cuts: [{ from: 56, to: 64, kind: "dissolve" }] });
  assert.ok(faded[59][3] > 1.02 && faded[60][3] === 1);
  // Todo sin medir, y un vídeo de un fotograma.
  assert.deepEqual(steadyOf(measured(cameras, { motions: range(119, () => null) })).frames[70], [0, 0, 0, 1]);
  assert.deepEqual(steadyOf(measured([{}])).frames, [[0, 0, 0, 1]]);
});

test("no se ahorra ampliación a cambio de un solo tirón, aunque de media apenas se note", () => {
  const cameras = range(150, (i) => ({ ...hand(i, 0.3), y: hand(i, 0.3).y + (i === 0 ? 140 : 0) }));
  const { frames, zoom } = steadyOf(measured(cameras));
  assert.ok(jolt(cameras, frames) < 40 && zoom > 1.19, `tirón de ${jolt(cameras, frames)} con ${zoom}`);
});

test("unos fotogramas sin medir en mitad de un movimiento no lo paran", () => {
  const cameras = range(150, (i) => ({ ...hand(i, 0.3), x: 12 * i + hand(i, 0.3).x }));
  const found = measured(cameras);
  for (const i of [60, 61, 62, 63, 90]) found.motions[i] = null;
  const { frames } = steadyOf(found);
  // Lo que ha hecho en ellos no se sabe, pero seguiría más o menos igual.
  assert.ok(jolt(cameras, frames, [[0, 0]]) < 9, `tirón de ${jolt(cameras, frames, [[0, 0]])}`);
});

test("una escena que casi no se ha podido medir se deja como está", () => {
  const found = measured(range(100, (i) => hand(i)));
  found.motions = found.motions.map((m, i) => (i % 5 < 3 ? null : m));
  assert.ok(steadyOf(found).frames.every((f) => f.join() === "0,0,0,1"));
});

test("un fundido en el que se ha podido seguir a la cámara no la corta: solo lo parecía", () => {
  const cameras = range(150, (i) => hand(i));
  const whole = steadyOf(measured(cameras));
  assert.deepEqual(steadyOf(measured(cameras, { cuts: [{ from: 60, to: 80, kind: "dissolve" }] })), whole);
  // Un corte de verdad, siempre.
  assert.notDeepEqual(steadyOf(measured(cameras, { cuts: [{ from: 70, to: 70, kind: "cut" }] })).frames, whole.frames);
  // Y si se ha perdido por el camino, se corta ahí.
  const lost = measured([...cameras.slice(0, 75), ...range(75, () => ({ x: 9000 }))], { cuts: [{ from: 60, to: 80, kind: "fade" }] });
  lost.motions[74] = null;
  const { frames } = steadyOf(lost);
  assert.ok(frames[74][3] > 1.02 && frames[75].join() === "0,0,0,1");
});

test("steadyAt: el fotograma que enseña el motor en ese segundo", () => {
  const frames = range(10, (i) => [i / 100, 0, 0, 1.1]);
  const x = (data, at, how) => Math.round(steadyAt(data, at, how)[0] * 1e4) / 100;
  const even = { fps: 25, start: 0, frames };
  assert.deepEqual([0, 0.039, 0.04, 0.2, 0.379, 5, -1].map((t) => x(even, t)), [0, 0, 1, 5, 9, 9, 0]);
  // Cámara lenta: entre dos.
  assert.deepEqual([0, 0.01, 0.06, 0.2].map((t) => x(even, t, { smooth: true })), [0, 0.25, 1.5, 5]);
  // De un móvil, cada uno a su tiempo.
  const loose = { ...even, times: range(10, (i) => i * 0.04 + (i % 2 ? 0.006 : 0)) };
  assert.deepEqual([0.04, 0.045, 0.047, 0.08].map((t) => x(loose, t)), [0, 0, 1, 2]);
  // Con una velocidad que cambia, el motor va por una rejilla: el que ya se veía a mitad de su hueco.
  assert.deepEqual([0.041, 0.079].map((t) => x(loose, t, { grid: true })), [1, 1]);
  assert.equal(x({ ...loose, times: loose.times.map((t, i) => (i === 3 ? 0.11 : t)) }, 0.115, { grid: true }), 2, "aunque el siguiente ya haya llegado");
});

test("steadyAt: como el motor en los bordes de un fotograma", () => {
  const frames = range(10, (i) => [i / 100, 0, 0, 1.1]);
  const x = (data, at, how) => Math.round(steadyAt(data, at, how)[0] * 1e4) / 100;
  // Se ve desde un poco antes de lo que dice el archivo, menos con una velocidad que cambia.
  const early = { fps: 30, start: 0, slack: 0.00004, frames };
  assert.deepEqual([0.0999, 0.09997, 0.1].map((t) => x(early, t)), [2, 3, 3]);
  assert.equal(x(early, 0.09997, { grid: true }), 2);
  // Tan cerca de uno, el motor no hace otro en medio; ni entre dos que están lejos: es una pausa.
  assert.deepEqual([0.1003, 0.1331, 0.1167].map((t) => x(early, t, { smooth: true })), [3, 4, 3.5]);
  assert.equal(x({ fps: 30, start: 0, times: [0, 0.5, 0.533], frames: frames.slice(0, 3) }, 0.25, { smooth: true }), 0);
});

test("con un ritmo irregular se tiene en cuenta el de verdad", () => {
  // A 240 fps de rejilla, pero a 30 de media.
  const cameras = range(150, (i) => hand(i));
  const times = range(150, (i) => i / 30 + (i % 3 ? 0.004 : 0));
  const a = steadyOf(measured(cameras));
  const b = steadyOf(measured(cameras, { fps: 240, times }));
  assert.deepEqual(b.frames, a.frames);
});

test("lo que ya está quieto no se toca", () => {
  const { frames, zoom, shake } = steadyOf(measured(range(60, (i) => hand(i, 0.01))));
  assert.ok(frames.every((f) => f.join() === "0,0,0,1"));
  assert.deepEqual([zoom, shake.after === shake.before], [1, true]);
});

test("steadyAt: lo que no es un resultado de fullgpu stabilize se dice", () => {
  for (const wrong of ["clip.json", true, {}, { frames: [] }, { fps: 30, start: 0, frames: [[0, 0]] }]) assert.throws(() => steadyAt(wrong, 0), /stabilize takes the contents of the \.json that "fullgpu stabilize" writes/);
});
