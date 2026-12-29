// Tests del reloj y del reparto de fotogramas del reproductor.
import { test } from "node:test";
import assert from "node:assert/strict";
import { Clock, clockText, fitSize, frameAfter } from "./timeline.mjs";

test("sin bucle se acaba en el último fotograma; con él vuelve al primero y cuenta las vueltas", () => {
  const span = { start: 7, first: 2, last: 9 };
  assert.deepEqual(frameAfter(2, span), { frame: 9, turn: 0 });
  assert.equal(frameAfter(3, span), null);
  const loop = { ...span, loop: true };
  assert.deepEqual([3, 10, 11, 19].map((s) => frameAfter(s, loop)), [{ frame: 2, turn: 1 }, { frame: 9, turn: 1 }, { frame: 2, turn: 2 }, { frame: 2, turn: 3 }]);
});

test("el reloj sigue al del sonido sin temblar y salta si se han separado mucho", () => {
  let now = 100;
  const clock = new Clock(() => now);
  assert.equal(clock.time(), 0);
  now = 101;
  const smooth = clock.time(1.02);
  assert.ok(smooth > 1 && smooth < 1.002, `${smooth}`);
  assert.equal(clock.time(3), 3);
});

test("el lienzo llena su caja a la resolución de la pantalla, sin deformarse", () => {
  const video = { width: 1920, height: 1080 };
  assert.deepEqual(fitSize(video, { width: 960, height: 900 }), { width: 960, height: 540, scale: 0.5 });
  assert.deepEqual(fitSize(video, { width: 960, height: 540 }, { ratio: 2 }), { width: 1920, height: 1080, scale: 1 });
  assert.equal(fitSize(video, { width: 0, height: 0 }).scale, 1, "sin caja todavía, su tamaño");
  assert.equal(fitSize(video, { width: 9000, height: 9000 }, { max: 3840 }).width, 3840);
});

test("los segundos se leen como en cualquier reproductor", () => {
  assert.deepEqual([0, 7.9, 65, 3723].map(clockText), ["0:00", "0:07", "1:05", "1:02:03"]);
});
