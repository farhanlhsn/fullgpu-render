// Tests del tratamiento del sonido en el reproductor web, que ha de dar lo mismo que el del motor (native/src/dsp.rs).
import { test } from "node:test";
import assert from "node:assert/strict";
import { Chain, loudnessOf, noiseOf, twoOf } from "./dsp.mjs";

const RATE = 48000;
const now = () => {};
const near = (got, want, off, what) => assert.ok(Math.abs(got - want) <= off, `${what}: ${got}, se esperaba ${want}`);
const tone = (hz, level, seconds) => [0, 1].map(() => Float32Array.from({ length: seconds * RATE }, (_, i) => level * Math.sin((2 * Math.PI * hz * i) / RATE)));

test("igual que el motor: los mismos números que en native/src/dsp.rs", async () => {
  let seed = 1;
  const noise = () => (seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) / 4294967296 - 0.5;
  const sound = [new Float32Array(96000), new Float32Array(96000)];
  for (let i = 0; i < 96000; i++) {
    const t = i / RATE;
    const on = Math.floor(t * 2) % 2 ? 0 : 0.5;
    sound[0][i] = on * Math.sin(2 * Math.PI * 220 * t) + 0.02 * noise();
    sound[1][i] = on * Math.sin(2 * Math.PI * 331 * t) + 0.02 * noise();
  }
  near(await loudnessOf(sound, RATE, now), -8.690281, 1e-6, "sonoridad");
  const profile = await noiseOf(sound, RATE, now);
  for (const [k, want] of [[10, 30.6217492], [100, 0.0863561264], [1000, 0.0636546296]]) near(profile[k] / want, 1, 1e-6, `ruido en ${k}`);
  const q = 0.707;
  const effects = [
    { type: "highpass", frequency: 80, q }, { type: "lowshelf", frequency: 200, gain: -3, q }, { type: "highshelf", frequency: 6000, gain: 4, q },
    { type: "peak", frequency: 1000, gain: 5, q: 1 }, { type: "lowpass", frequency: 12000, q }, { type: "compressor", threshold: -24, ratio: 3, attack: 0.005, release: 0.15, knee: 6, makeup: 14 },
    { type: "reverb", decay: 1.5, mix: 0.25, damping: 0.5, preDelay: 0.02 }, { type: "limiter", ceiling: -3, release: 0.1 },
  ];
  const chain = new Chain({ noise: profile, denoise: 12, gain: 4, effects, rate: RATE });
  // A trozos desiguales: por dónde se corte no cambia nada.
  for (let i = 0, n = 1; i < 96000; i += n, n = (n * 7) % 5003) chain.run(sound.map((c) => c.subarray(i, i + n)));
  assert.equal(chain.latency, 2048 + 240 + 12);
  for (const [i, l, r] of [[10000, 0.15809965, 0.36635596], [40000, 0.05463471, 0.052362286], [70000, 0.13684432, -0.12471114], [95000, 0.025659557, 0.012427081]]) {
    near(sound[0][i], l, 2e-6, `izquierdo en ${i}`);
    near(sound[1][i], r, 2e-6, `derecho en ${i}`);
  }
});

test("la sonoridad de un tono de 1 kHz a -23 dBFS es -23 LUFS, y el silencio no tiene", async () => {
  near(await loudnessOf(tone(1000, 10 ** (-23 / 20), 3), RATE, now), -23, 0.1, "LUFS");
  assert.equal(await loudnessOf(tone(1000, 0, 1), RATE, now), null);
});

test("a dos canales: el mono va entero a los dos y el envolvente se suma", () => {
  const one = (v) => Float32Array.of(v);
  assert.deepEqual(twoOf([one(0.5)]), [one(0.5), one(0.5)]);
  assert.deepEqual(twoOf([one(0.5), one(0.25)]), [one(0.5), one(0.25)]);
  const [l, r] = twoOf([0.1, 0.2, 0.3, 1, 0.4, 0.5].map(one));
  near(l[0], 0.1 + 0.7 * Math.SQRT1_2, 1e-6, "izquierdo");
  near(r[0], 0.2 + 0.8 * Math.SQRT1_2, 1e-6, "derecho");
});
