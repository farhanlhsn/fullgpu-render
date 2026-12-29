// Tests de las matrices: composición como en CSS, aplanado, caras de atrás y orden de los planos en el espacio.
import { test } from "node:test";
import assert from "node:assert/strict";
import { around, compose, corners, facesAway, flatten, IDENTITY, matrix4, multiply, paintOrder, perspective, rotation, scaling, seenScale, similarity, skewing, stretch, translation } from "./matrix.mjs";

const near = (a, b, eps = 1e-6) => a.forEach((v, i) => assert.ok(Math.abs(v - b[i]) < eps, `${a} != ${b}`));
const at = (h, x, y) => {
  const [X, Y, w] = [0, 3, 6].map((r) => h[r] * x + h[r + 1] * y + h[r + 2]);
  return [X / w, Y / w];
};

test("multiply aplica primero la última, como transform", () => {
  near(at(flatten(multiply(translation(10, 0), scaling(2, 3), rotation(90))), 5, 0), [10, 15]);
  near(at(flatten(matrix4([1, 2, 3, 4, 5, 6])), 1, 1), [9, 12]);
  near(at(flatten(skewing(45)), 0, 10), [10, 10]);
  near(rotation(30, 0, 0, 2), rotation(30));
  assert.throws(() => matrix4([1, 2]), /6 or 16/);
});

test("perspective: lo que se aleja encoge hacia el punto de fuga", () => {
  near(at(flatten(multiply(perspective(100), translation(0, 0, -100))), 50, 20), [25, 10]);
  near(at(flatten(around(multiply(perspective(100), translation(0, 0, -100)), 50, 50)), 50, 50), [50, 50]);
  const m = flatten(multiply(perspective(200), rotation(60, 0, 1, 0)));
  // x = 100 cos 60, z = -100 sin 60.
  near(at(m, 100, 0), [50 / (1 + 86.60254 / 200), 0], 1e-4);
});

test("compose de homografías es aplanar en cada paso", () => {
  const [a, b] = [flatten(multiply(perspective(300), rotation(40, 1, 0, 0))), flatten(multiply(rotation(20), scaling(2, 1)))];
  near(at(compose(a, b), 7, 9), at(a, ...at(b, 7, 9)));
});

test("similarity reconoce lo que ya se dibujaba sin matriz", () => {
  assert.deepEqual(similarity(flatten(IDENTITY)), { x: 0, y: 0, scale: 1, rotate: 0 });
  const s = similarity(flatten(multiply(translation(5, 6), rotation(30), scaling(2))));
  near([s.x, s.y, s.scale, s.rotate], [5, 6, 2, 30]);
  near([similarity(flatten(scaling(-1, -1))).rotate], [180]);
  for (const m of [scaling(-1, 1), scaling(1, 2), skewing(10), multiply(perspective(500), rotation(10, 1, 0, 0))]) assert.equal(similarity(flatten(m)), null);
  assert.deepEqual(similarity(flatten(multiply(perspective(500), rotation(0, 0, 1, 0)))), { x: 0, y: 0, scale: 1, rotate: 0 }, "una tarjeta sin girar");
});

test("stretch y seenScale dan el tamaño con que se ve", () => {
  near([stretch(flatten(scaling(3, 0.5))), stretch(flatten(multiply(rotation(33), scaling(1, 4))))], [3, 4]);
  const m = flatten(multiply(translation(100, 100), perspective(100), rotation(60, 0, 1, 0)));
  assert.ok(seenScale(m, [-50, -50, 100, 100], 200, 200) > 1.4, "el lado que se acerca");
  const away = flatten(multiply(translation(-900, 0), perspective(100), rotation(60, 0, 1, 0)));
  near([seenScale(away, [-50, -50, 100, 100], 200, 200)], [stretch(away)], 1e-9);
});

test("facesAway: media vuelta sí, un espejo no", () => {
  assert.equal(facesAway(IDENTITY), false);
  assert.equal(facesAway(rotation(180, 0, 1, 0)), true);
  assert.equal(facesAway(rotation(100, 1, 0, 0)), true);
  assert.equal(facesAway(rotation(180)), false);
  assert.equal(facesAway(scaling(-1, 1)), false);
  assert.equal(facesAway(multiply(perspective(500), rotation(80, 0, 1, 0))), false);
  assert.equal(facesAway(multiply(rotation(180, 0, 1, 0), rotation(180, 0, 1, 0))), false);
});

test("paintOrder: un cubo se pinta de atrás adelante desde cualquier lado", () => {
  const box = [-50, -50, 100, 100];
  const faces = [[0, 0, 1, 0], [180, 0, 1, 0], [90, 0, 1, 0], [-90, 0, 1, 0], [90, 1, 0, 0], [-90, 1, 0, 0]];
  for (const [ax, ay, d] of [[-20, 30, 400], [35, 200, 400], [10, 100, 1e6], [80, 10, 300]]) {
    const scene = multiply(perspective(d), rotation(ax, 1, 0, 0), rotation(ay, 0, 1, 0));
    const planes = faces.map((f) => multiply(scene, rotation(...f), translation(0, 0, 50)));
    const points = planes.map((m) => corners(m, box));
    const order = paintOrder(points);
    const extent = (i, k) => [Math.min(...points[i].map((p) => p[k])), Math.max(...points[i].map((p) => p[k]))];
    const cross = (i, j) => [0, 1].every((k) => extent(i, k)[0] < extent(j, k)[1] && extent(j, k)[0] < extent(i, k)[1]);
    // En un cuerpo convexo, las caras que dan la espalda van antes que las que se ven y las tapan.
    let pairs = 0;
    for (const i of planes.keys()) for (const j of planes.keys()) {
      if (!facesAway(planes[i]) || facesAway(planes[j]) || !cross(i, j)) continue;
      pairs++;
      assert.ok(order.indexOf(i) < order.indexOf(j), `${ax}, ${ay}: ${i} antes que ${j} en ${order}`);
    }
    assert.ok(pairs >= 3);
  }
});

test("paintOrder avisa de los planos que se atraviesan, y no de los que se tocan ni de los que pasan al lado", () => {
  const box = [-50, -50, 100, 100];
  const crossed = (...ms) => {
    let n = 0;
    const scene = multiply(perspective(600), rotation(-25, 1, 0, 0), rotation(35, 0, 1, 0));
    paintOrder(ms.map((m) => corners(multiply(scene, m), box)), () => n++);
    return n;
  };
  const turn = (deg) => rotation(deg, 0, 1, 0);
  assert.equal(crossed(translation(0, 0, 40), multiply(translation(0, 0, 40), turn(90))), 1, "una cruz");
  const faces = [[0, 0, 1, 0], [180, 0, 1, 0], [90, 0, 1, 0], [-90, 0, 1, 0], [90, 1, 0, 0], [-90, 1, 0, 0]];
  assert.equal(crossed(...faces.map((f) => multiply(rotation(...f), translation(0, 0, 50)))), 0, "un cubo");
  assert.equal(crossed(IDENTITY, multiply(translation(0, 0, 60), turn(90))), 0, "una T que no llega a tocar");
  assert.equal(crossed(IDENTITY, multiply(translation(0, 120, 0), turn(90))), 0, "se cruzan los planos, no los rectángulos");
});

test("paintOrder: respeta el orden del documento entre los que no se tapan o están en el mismo plano", () => {
  const card = (x, z) => corners(translation(x, 0, z), [0, 0, 100, 100]);
  assert.deepEqual(paintOrder([card(0, 0), card(10, 0), card(20, 0)]), [0, 1, 2]);
  assert.deepEqual(paintOrder([card(0, 10), card(10, -10), card(20, 0)]), [1, 2, 0]);
  assert.deepEqual(paintOrder([card(0, 10), card(500, -10)]), [0, 1], "no se tapan");
  // Un plano largo inclinado y otro pequeño pegado a su parte lejana: por el centro saldría al revés.
  const slope = corners(rotation(-80, 0, 1, 0), [0, -50, 1000, 100]);
  const small = corners(translation(0, 0, 60), [0, -20, 30, 40]);
  assert.deepEqual(paintOrder([slope, small]).length, 2);
  assert.deepEqual(paintOrder([[], card(0, 0)]), [0, 1]);
});
