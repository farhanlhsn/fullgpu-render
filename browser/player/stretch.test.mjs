// Tests del cambio de velocidad sin cambio de tono.
import { test } from "node:test";
import assert from "node:assert/strict";
import { stretch } from "./stretch.mjs";

const RATE = 48000;
const tone = (hz, seconds) => Float32Array.from({ length: RATE * seconds }, (_, i) => Math.sin((2 * Math.PI * hz * i) / RATE));
/** Frecuencia de un tono por sus cruces por cero hacia arriba, sin contar los extremos. */
const pitch = (s) => {
  const mid = s.subarray(4096, s.length - 4096);
  let n = 0;
  for (let i = 1; i < mid.length; i++) if (mid[i - 1] < 0 && mid[i] >= 0) n++;
  return (n * RATE) / mid.length;
};

for (const rate of [0.5, 1.5, 2]) {
  test(`a ${rate}x dura lo que toca, conserva el tono y el volumen`, async () => {
    const [out] = await stretch([tone(440, 1)], rate);
    assert.equal(out.length, Math.round(RATE / rate));
    assert.ok(Math.abs(pitch(out) - 440) < 6, `${pitch(out)} Hz`);
    const loud = Math.sqrt(out.subarray(4096, out.length - 4096).reduce((n, v) => n + v * v, 0) / (out.length - 8192));
    assert.ok(Math.abs(loud - Math.SQRT1_2) < 0.05, `RMS ${loud}`);
  });
}

test("los dos canales se mueven a la vez y a 1x no se toca nada", async () => {
  const [a, b] = [tone(300, 0.5), tone(300, 0.5).map((v) => v / 2)];
  const [x, y] = await stretch([a, b], 1.3);
  assert.ok(x.every((v, i) => Math.abs(v - 2 * y[i]) < 1e-6));
  const same = [a];
  assert.equal(await stretch(same, 1), same);
});
