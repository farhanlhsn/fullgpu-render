// Tests de las opciones de un sonido (efectos, sonoridad, ruido y duck): lo que recibe el motor y lo que se rechaza.
import { test } from "node:test";
import assert from "node:assert/strict";
import { audio, compile, composition, sequence, video } from "./compose.mjs";
import { soundOptions } from "./sound.mjs";

const probe = async () => ({ w: 640, h: 360 });
/** Lo que se avisa y el audio de una composición de 30 fotogramas a 30 fps. */
async function sound(render, opts = {}) {
  const warnings = [];
  const { audio } = await compile(composition({ width: 640, height: 360, fps: 30, durationInFrames: 30 }, render), { probe, warn: (m) => warnings.push(m), ...opts });
  return { ...audio, warnings };
}

test("sin opciones no se escribe nada", () => {
  assert.deepEqual(soundOptions({ src: "a.mp3" }), {});
  assert.deepEqual(soundOptions({ src: "a.mp3", denoise: false, loudness: null, audioEffects: [], duck: false }), {});
});

test("cada opción va con todos sus valores, los que no se dicen por defecto", () => {
  assert.deepEqual(soundOptions({ src: "a.mp3", denoise: true, loudness: -16, duck: true }), {
    denoise: 12,
    loudness: -16,
    duck: { amount: 12, threshold: -40, attack: 0.2, hold: 0.4, release: 0.6 },
  });
  const audioEffects = [
    { type: "highpass", frequency: 80 },
    { type: "lowpass", frequency: 9000, q: 1 },
    { type: "lowshelf", frequency: 200, gain: -3 },
    { type: "highshelf", frequency: 6000, gain: 2 },
    { type: "peak", frequency: 3000, gain: 4 },
    { type: "compressor" },
    { type: "limiter" },
    { type: "reverb", decay: 3 },
    false, // como en una lista de React: `alto && { ... }`
  ];
  assert.deepEqual(soundOptions({ src: "a.mp3", audioEffects }).effects, [
    { type: "highpass", frequency: 80, q: 0.707 },
    { type: "lowpass", frequency: 9000, q: 1 },
    { type: "lowshelf", frequency: 200, gain: -3, q: 0.707 },
    { type: "highshelf", frequency: 6000, gain: 2, q: 0.707 },
    { type: "peak", frequency: 3000, gain: 4, q: 1 },
    { type: "compressor", threshold: -24, ratio: 3, attack: 0.005, release: 0.15, knee: 6, makeup: 0 },
    { type: "limiter", ceiling: -1, release: 0.1 },
    { type: "reverb", decay: 3, mix: 0.25, damping: 0.5, preDelay: 0.02 },
  ]);
  assert.deepEqual(soundOptions({ src: "a.mp3", duck: { amount: 6, under: "voz.mp3" } }).duck, { amount: 6, threshold: -40, attack: 0.2, hold: 0.4, release: 0.6, under: ["voz.mp3"] });
});

test("lo que está mal dice qué, dónde y qué vale", () => {
  const fails = (props, re) => assert.throws(() => soundOptions({ src: "a.mp3", ...props }), re);
  fails({ audioEffects: [{ type: "echo" }] }, /audioEffects of a\.mp3: "echo" is not an effect \(there are: highpass, lowpass, lowshelf, highshelf, peak, compressor, limiter and reverb\)/);
  fails({ audioEffects: [{ type: "peak", gain: 3 }] }, /peak of a\.mp3 needs frequency/);
  fails({ audioEffects: [{ type: "lowpass", freq: 100, frequency: 100 }] }, /lowpass of a\.mp3 has no "freq" \(it has: frequency and q\)/);
  fails({ audioEffects: [{ type: "reverb", mix: 2 }] }, /mix in the reverb of a\.mp3 must be a number from 0 to 1 \(got 2\)/);
  fails({ audioEffects: { type: "reverb" } }, /audioEffects of a\.mp3 must be a list/);
  fails({ denoise: -3 }, /denoise of a\.mp3 must be true or a number from 0 to 40 \(got -3\)/);
  fails({ loudness: 3 }, /loudness of a\.mp3 must be a number from -70 to 0 \(got 3\)/);
  fails({ duck: { amonut: 3 } }, /duck of a\.mp3 has no "amonut"/);
  fails({ duck: "voz.mp3" }, /duck of a\.mp3 must be true or/);
});

test("las opciones van con cada tramo, y un sonido sin ellas sale como siempre", async () => {
  const { clips, file, endSec, warnings } = await sound(() => [
    audio({ src: "voz.mp3" }),
    audio({ src: "musica.mp3", duck: { under: "voz.mp3" }, loudness: -20 }),
    video({ src: "charla.mp4", x: 0, y: 0, width: 64, height: 36, volume: 1, denoise: 8 }),
  ]);
  assert.equal(file, "voz.mp3");
  assert.deepEqual(clips, [
    { fromSec: 0, srcStartSec: 0, durationSec: 1 },
    { file: "musica.mp3", fromSec: 0, srcStartSec: 0, durationSec: 1, loudness: -20, duck: { amount: 12, threshold: -40, attack: 0.2, hold: 0.4, release: 0.6, under: ["voz.mp3"] } },
    { file: "charla.mp4", fromSec: 0, srcStartSec: 0, durationSec: 1, denoise: 8 },
  ]);
  assert.equal(endSec, undefined, "sin reverberación, nada dura más que su tramo");
  assert.deepEqual(warnings, []);
});

test("una reverberación dice cuándo acaba el vídeo, para no pasar de ahí", async () => {
  const reverb = () => audio({ src: "voz.mp3", durationInSeconds: 0.5, audioEffects: [{ type: "reverb" }] });
  assert.equal((await sound(reverb)).endSec, 1);
  assert.equal((await sound(reverb, { frames: [[0, 5], [10, 14]] })).endSec, round(11 / 30));
});
const round = (v) => Math.round(v * 1e5) / 1e5;

test("los efectos no cambian a mitad de un sonido: se quedan los primeros y se avisa una vez", async () => {
  const { clips, warnings } = await sound(({ frame }) => audio({ src: "a.mp3", audioEffects: [{ type: "lowpass", frequency: 1000 + frame }] }));
  assert.equal(clips.length, 1);
  assert.equal(clips[0].effects[0].frequency, 1000);
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /a\.mp3.*cannot change while it plays/);
  // Tampoco en uno que cambia de velocidad, que llega como un tramo por fotograma.
  const ramp = await sound(({ frame }) => audio({ src: "a.mp3", at: frame ** 2 / 900, whileShown: true, playbackRate: frame / 15 || 0.01, loudness: -20 - frame / 10 }));
  assert.deepEqual([ramp.clips.length, ramp.clips[0].loudness, ramp.warnings.length], [1, -20, 1]);
});

test("el mismo archivo dos veces a la vez, con efectos distintos, son dos sonidos", async () => {
  const both = [audio({ src: "a.mp3" }), audio({ src: "a.mp3", audioEffects: [{ type: "lowpass", frequency: 200 }], volume: 0.5 })];
  const { clips, warnings } = await sound(() => both);
  assert.deepEqual(clips.map((c) => [c.effects?.[0].type, c.volume]), [[undefined, undefined], ["lowpass", 0.5]]);
  assert.deepEqual(warnings, []);
  // Seguidos en el tiempo también: cada uno con los suyos.
  const inTurn = await sound(() => [sequence({ from: 0, durationInFrames: 15 }, () => audio({ src: "a.mp3", loudness: -20 })), sequence({ from: 15 }, () => audio({ src: "a.mp3", loudness: -14 }))]);
  assert.deepEqual(inTurn.clips.map((c) => [c.fromSec, c.loudness]), [[0, -20], [0.5, -14]]);
});
