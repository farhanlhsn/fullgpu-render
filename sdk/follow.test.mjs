// A quién se sigue y cómo se mueve el encuadre, con escenas inventadas: lo que vería el motor seis veces por segundo.
import { test } from "node:test";
import assert from "node:assert/strict";
import { cropOf, followOf, reframed, reframedAt } from "./follow.mjs";

const EVERY = 5;
const wide = { fps: 30, start: 0, width: 1920, height: 1080 };
/** Una cara de `size` anchos con su centro en (x, y), o una persona o cosa de `w` x `h`. */
const face = (x, y = 0.4, size = 0.08, score = 0.9) => ["face", score, x - size / 2, y - size, x + size / 2, y + size];
const thing = (kind, x, w = 0.2, h = 0.8, score = 0.8) => [kind, score, x - w / 2, 0.55 - h / 2, x + w / 2, 0.55 + h / 2];
/** Un vídeo de `frames` fotogramas en el que se ve lo que dice `see(fotograma)`. */
const film = (frames, see, more) => ({ ...wide, frames, cuts: [], looks: Array.from({ length: Math.ceil(frames / EVERY) }, (_, i) => ({ at: i * EVERY, seen: see(i * EVERY) })), ...more });
const cut = (at) => ({ from: at, to: at, kind: "cut" });
const tall = { aspect: 9 / 16 };
const W = 0.31640625; // lo que se ve del ancho de un 16:9 en uno de 9:16
const xs = (r) => r.frames.map((f) => f[0]);
const still = (list) => assert.ok(Math.max(...list) - Math.min(...list) < 1e-9, `se mueve de ${Math.min(...list)} a ${Math.max(...list)}`);
const inside = (x, from, to) => assert.ok(x - W / 2 <= from && x + W / 2 >= to, `con el centro en ${x} no se ve de ${from} a ${to}`);
/** Lo que parece al azar, entre -1 y 1. */
const noise = (i) => Math.sin(i * 12.9898) * Math.cos(i * 78.233);

test("cropOf: el trozo más grande con esa forma", () => {
  assert.deepEqual(cropOf(16 / 9, 9 / 16), [W, 1]);
  assert.deepEqual(cropOf(16 / 9, 1), [0.5625, 1]);
  assert.deepEqual(cropOf(9 / 16, 16 / 9), [1, W]);
  assert.deepEqual(cropOf(2, 2), [1, 1]);
});

test("quien no se mueve se ve entero y con el encuadre quieto", () => {
  const { frames, empty } = followOf(film(90, (i) => [face(0.7 + 0.01 * noise(i))]), tall);
  assert.deepEqual([frames.length, empty], [90, 0]);
  still(frames.map((f) => f[0]));
  assert.ok(Math.abs(frames[0][0] - 0.7) < 0.03);
  assert.ok(frames.every((f) => f[1] === 0.5));
  // Pegado al borde, el encuadre no se sale.
  assert.ok(Math.abs(followOf(film(60, () => [face(0.97)]), tall).frames[0][0] - (1 - W / 2)) < 1e-4);
});

test("quien se mueve un poco no arrastra el encuadre, y a quien cruza se le sigue sin tirones", () => {
  still(xs(followOf(film(180, (i) => [face(0.5 + 0.05 * Math.sin(i / 20))]), tall)));
  const walk = (i) => 0.2 + (0.6 * i) / 180;
  const x = xs(followOf(film(180, (i) => [face(walk(i) + 0.006 * noise(i))]), tall));
  x.forEach((v, i) => inside(v, Math.max(0, walk(i) - 0.05), walk(i) + 0.05));
  const speed = x.slice(1).map((v, i) => v - x[i]);
  const jolts = speed.slice(1).map((v, i) => Math.abs(v - speed[i]));
  assert.ok(Math.max(...jolts) < 0.0006, `da tirones de ${Math.max(...jolts)}`);
  assert.ok(Math.min(...speed) > -1e-4, "nunca va hacia atrás");
});

test("lo que salta de un lado a otro no da tirones: mejor quieto que persiguiéndolo", () => {
  /** Lo más que se empuja el encuadre, en anchos por segundo al cuadrado. */
  const push = (x) => Math.max(...x.slice(2).map((v, i) => Math.abs(v - 2 * x[i + 1] + x[i]))) * 30 ** 2;
  // Una pelea: la cara va y viene cada medio segundo.
  const fight = xs(followOf(film(300, (i) => [face(0.5 + 0.09 * Math.sign(Math.sin(i / 5)) + 0.02 * noise(i), 0.4, 0.14)]), tall));
  assert.ok(push(fight) < 3, `${push(fight)}`);
  // Uno se va y queda otro a su lado, y al poco vuelve: tampoco.
  const swap = xs(followOf(film(300, (i) => [face(i > 100 && i < 130 ? 0.6 : 0.42, 0.4, 0.2)]), tall));
  assert.ok(push(swap) < 3, `${push(swap)}`);
  // Un solo error al mirar no mueve nada.
  still(xs(followOf(film(300, (i) => [face(i === 150 ? 0.62 : 0.4, 0.4, 0.1)]), tall)));
});

test("cada escena tiene su encuadre, que cambia en el corte", () => {
  const { frames } = followOf(film(120, (i) => [face(i < 47 ? 0.25 : 0.75)], { cuts: [cut(47)] }), tall);
  const x = frames.map((f) => f[0]);
  still(x.slice(0, 47));
  still(x.slice(47));
  assert.ok(Math.abs(x[46] - 0.25) < 0.02 && Math.abs(x[47] - 0.75) < 0.02);
  // En un fundido, a la mitad.
  const slow = xs(followOf(film(120, (i) => [face(i < 60 ? 0.25 : 0.75)], { cuts: [{ from: 50, to: 70, kind: "dissolve" }] }), tall));
  assert.ok(slow[59] < 0.3 && slow[60] > 0.7);
  // Una escena tan corta que no se ha mirado: se queda en el medio.
  const brief = xs(followOf(film(60, () => [face(0.8)], { cuts: [cut(31), cut(34)] }), tall));
  assert.ok(brief[30] > 0.7 && brief[32] === 0.5 && brief[34] > 0.7);
});

test("de dos personas, las dos si caben, y si no, siempre la misma", () => {
  const near = followOf(film(90, () => [face(0.45), face(0.6)]), tall);
  near.frames.forEach(([x]) => inside(x, 0.4, 0.65));
  assert.equal(near.apart, 0);
  const far = followOf(film(180, (i) => [face(0.2, 0.4, 0.08 + 0.01 * noise(i)), face(0.8, 0.4, 0.075)]), tall);
  still(xs(far));
  assert.ok(Math.abs(far.frames[0][0] - 0.2) < 0.03);
  assert.equal(far.apart, 1, "y se dice");
  // Manda la más grande, aunque la otra esté más centrada.
  assert.ok(followOf(film(90, () => [face(0.5, 0.4, 0.03), face(0.85, 0.4, 0.12)]), tall).frames[0][0] > 0.8);
  assert.equal(followOf(film(90, () => [face(0.5, 0.4, 0.02), face(0.85, 0.4, 0.12)]), tall).apart, 0, "quien pasa por detrás no cuenta");
});

test("a quien deja de verse un rato se le espera, y si se va, se pasa a quien queda", () => {
  still(xs(followOf(film(150, (i) => (i > 50 && i < 90 ? [] : [face(0.3)])), tall)));
  const x = xs(followOf(film(300, (i) => [...(i < 150 ? [face(0.2, 0.4, 0.15)] : []), face(0.8, 0.4, 0.08)]), tall));
  assert.ok(Math.abs(x[0] - 0.2) < 0.03 && Math.abs(x[299] - 0.8) < 0.03);
  const jumps = x.slice(1).filter((v, i) => Math.abs(v - x[i]) > 1e-9);
  assert.equal(jumps.length, 1, "de golpe, como otra cámara");
  // Si quien queda está cerca, el encuadre va hasta él.
  const pan = xs(followOf(film(300, (i) => [...(i < 150 ? [face(0.42, 0.4, 0.12)] : []), ...(i < 150 ? [] : [face(0.62, 0.4, 0.12)])]), tall));
  assert.ok(Math.max(...pan.slice(1).map((v, i) => Math.abs(v - pan[i]))) < 0.05);
});

test("cuando el que se sigue ya no está, se va a quien haya, aunque sea por poco tiempo", () => {
  // Uno sale un segundo, nadie durante tres, otro más grande un segundo en el otro lado, y nadie más.
  const x = xs(followOf(film(300, (i) => (i < 30 ? [face(0.25, 0.4, 0.08)] : i >= 120 && i < 150 ? [face(0.8, 0.4, 0.12)] : [])), tall));
  assert.ok(Math.abs(x[10] - 0.25) < 0.05 && Math.abs(x[135] - 0.8) < 0.05, `${x[10]} ${x[135]}`);
});

test("lo que se ve una sola vez no cuenta", () => {
  still(xs(followOf(film(120, (i) => [face(0.3), ...(i === 60 ? [face(0.9, 0.4, 0.3)] : [])]), tall)));
  const { frames, empty } = followOf(film(120, (i) => (i === 60 ? [face(0.9)] : [])), tall);
  assert.deepEqual([frames[60], empty], [[0.5, 0.5], 1]);
});

test("una cara antes que una espalda, y una persona antes que un animal o un coche", () => {
  const at = (...seen) => followOf(film(60, () => seen), tall).frames[0][0];
  assert.ok(at(face(0.2, 0.4, 0.07), thing("person", 0.8, 0.2, 0.9)) < 0.3);
  assert.ok(at(thing("person", 0.75), thing("vehicle", 0.2, 0.4, 0.6)) > 0.7);
  assert.ok(at(thing("animal", 0.75, 0.2, 0.3)) > 0.7);
  assert.equal(at(thing("animal", 0.75, 0.2, 0.3, 0.27)), 0.5, "sin estar seguro, no");
  // La persona de esa cara no es otra más.
  assert.equal(followOf(film(60, () => [face(0.3), thing("person", 0.3, 0.3)]), tall).apart, 0);
  // Quien se da la vuelta sigue siendo el mismo.
  still(xs(followOf(film(180, (i) => [i < 60 || i > 120 ? face(0.3) : thing("person", 0.32, 0.2)]), tall)));
});

test("sin nadie se queda en el medio", () => {
  const { frames, empty } = followOf(film(60, () => []), tall);
  assert.ok(frames.length === 60 && frames.every((f) => f[0] === 0.5 && f[1] === 0.5) && empty === 1);
  assert.equal(followOf(film(60, (i) => (i < 30 ? [] : [face(0.7)]), { cuts: [cut(30)] }), tall).empty, 0.5);
  assert.deepEqual(followOf(film(10, () => [face(0.9)]), { aspect: 16 / 9 }).frames[0], [0.5, 0.5], "con la misma forma no hay nada que elegir");
  assert.deepEqual(followOf(film(0, () => []), tall).frames, []);
});

test("de uno alto a uno ancho, la cara queda en la parte de arriba", () => {
  const [x, y] = followOf(film(60, () => [["face", 0.9, 0.35, 0.2, 0.65, 0.4]], { width: 1080, height: 1920 }), { aspect: 1 }).frames[0];
  assert.equal(x, 0.5);
  const place = (0.3 - (y - 0.28125)) / 0.5625; // dónde queda en lo que se ve
  assert.ok(place > 0.2 && place < 0.5, `a ${place}`);
});

test("quieto en un vídeo del mismo tamaño, cada píxel cae encima de uno del original", () => {
  const whole = (v) => assert.ok(Math.abs(v - Math.round(v)) < 0.03, `${v} px`);
  const { frames } = followOf(film(60, () => [face(0.7123)]), { aspect: 608 / 1080 });
  whole(frames[0][0] * 1920 - 304);
  const portrait = followOf(film(60, () => [["face", 0.9, 0.35, 0.2, 0.65, 0.4123]], { width: 1080, height: 1920 }), { aspect: 1 });
  whole(portrait.frames[0][1] * 1920 - 540);
});

test("de quien no cabe de pie, se ve la cabeza", () => {
  const old = { width: 640, height: 480 };
  const top = (from, to) => { const { frames } = followOf(film(60, () => [["person", 0.8, 0.4, from, 0.6, to]], old), { aspect: 16 / 9 }); return frames[0][1] - 0.375; };
  assert.ok(top(0.05, 0.98) <= 0.05, `${top(0.05, 0.98)}`);
  assert.ok(top(0.15, 0.98) <= 0.15 && top(0.15, 0.98) > 0.05, `${top(0.15, 0.98)}`);
});

test("reframedAt elige el fotograma que enseña el motor", () => {
  const data = { fps: 25, start: 0, aspect: 0.5625, frames: [[0.2, 0.5], [0.22, 0.5], [0.24, 0.5]] };
  assert.deepEqual([0, 0.039, 0.04, 0.09, 9].map((t) => reframedAt(data, t)[0]), [0.2, 0.2, 0.22, 0.24, 0.24]);
  assert.ok(Math.abs(reframedAt(data, 0.02, { smooth: true })[0] - 0.21) < 1e-9);
  // De una escena a otra el motor no hace nada en medio: enseña el de antes, con su encuadre.
  const jump = { ...data, frames: [[0.2, 0.5], [0.2, 0.5], [0.8, 0.5], [0.8, 0.5]] };
  assert.deepEqual([0.055, 0.065, 0.08].map((t) => reframedAt(jump, t, { smooth: true })[0]), [0.2, 0.2, 0.8]);
  assert.throws(() => reframedAt({ fps: 25, frames: [[0, 0, 0, 1]] }, 0), /reframe takes the contents of the \.json that "fullgpu reframe" writes/);
  assert.throws(() => reframedAt("clip.json", 0), /reframe takes the contents/);
});

test("reframed: un vídeo que llena su caja con ese centro, sin salirse", () => {
  const natural = { w: 1920, h: 1080 };
  const at = (box, centre) => {
    const { fit, position } = reframed(box, natural, centre);
    assert.equal(fit, "cover");
    return position.map((p) => Math.round(p * 100) / 100);
  };
  assert.deepEqual(at({ width: 1080, height: 1920 }, [0.5, 0.5]), [-1166.67, 0]);
  assert.deepEqual(at({ width: 1080, height: 1920 }, [0.3, 0.5]), [-484, 0]);
  assert.deepEqual(at({ width: 1080, height: 1920 }, [0.02, 0.5]), [0, 0]);
  assert.deepEqual(at({ width: 1080, height: 1920 }, [0.99, 0.5]), [-2333.33, 0]);
  assert.deepEqual(at({ width: 1920, height: 500 }, [0.5, 0.9]), [0, -580]);
  const { x, src, radius } = reframed({ type: "video", src: "a.mp4", x: 5, width: 10, height: 10, radius: 3, fit: "contain" }, natural, [0.5, 0.5]);
  assert.deepEqual([x, src, radius], [5, "a.mp4", 3]);
});
