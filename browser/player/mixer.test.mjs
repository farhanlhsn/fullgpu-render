// Tests del reparto del sonido con un AudioContext de mentira que apunta lo que se le pide.
import { test } from "node:test";
import assert from "node:assert/strict";
import { Mixer, voiceKey } from "./mixer.mjs";

function fakeContext() {
  const [log, played] = [[], []];
  const param = (name) => ({ value: 1, setValueAtTime: (v, t) => log.push([name, "set", v, t]), linearRampToValueAtTime: (v, t) => log.push([name, "ramp", v, t]), setTargetAtTime: (v) => log.push([name, "target", v]) });
  const node = (more) => ({ connect() {}, disconnect() {}, ...more });
  return {
    log, played, currentTime: 10, state: "running", destination: {}, sampleRate: 1000,
    createGain: () => node({ gain: param("gain") }),
    createBuffer: (channels, length, sampleRate) => {
      const data = Array.from({ length: channels }, () => new Float32Array(length));
      return { numberOfChannels: channels, length, sampleRate, duration: length / sampleRate, getChannelData: (c) => data[c], copyToChannel: (from, c) => data[c].set(from) };
    },
    createBufferSource: () => {
      const rate = { value: 1 };
      const source = node({ playbackRate: rate, start: (t, offset) => (log.push(["start", t, offset, rate.value]), played.push({ t, data: source.buffer.getChannelData(0) })), stop: (t) => log.push(["stop", t]) });
      return source;
    },
  };
}
const setup = (seconds = 60) => {
  const context = fakeContext();
  const mixer = new Mixer({ load: async () => context.createBuffer(2, 1000 * seconds, 1000), createContext: () => context });
  mixer.open();
  return { mixer, log: context.log, context };
};
const settle = () => new Promise((r) => setTimeout(r, 5));
const clip = (over) => ({ file: "a.mp3", fromSec: 0, srcStartSec: 0, durationSec: 5, ...over });

test("un tramo es el mismo en todos sus fotogramas", () => {
  const at = (f, over) => voiceKey(clip({ srcStartSec: 2 + (f / 30) * 1.5, rate: 1.5, ...over }), f, 30);
  assert.equal(at(0), at(37));
  assert.notEqual(at(0), voiceKey(clip({ srcStartSec: 2, rate: 1.5 }), 0, 30, 1), "en otra vuelta del bucle vuelve a empezar");
  assert.notEqual(at(0), at(0, { file: "b.mp3" }));
});

test("empieza cada tramo en su instante, sigue su volumen en línea recta y lo calla cuando ya no está", async () => {
  const { mixer, log } = setup();
  const say = (frame, when, clips) => mixer.frame(clips, { frame, fps: 10, when });
  say(5, 11, [clip({ srcStartSec: 3, volume: 0.5 })]);
  await settle();
  say(6, 11.1, [clip({ srcStartSec: 3.1, volume: 0.5 })]);
  say(7, 11.2, [clip({ srcStartSec: 3.2, volume: 1 })]);
  say(8, 11.3, []);
  assert.deepEqual(log, [["gain", "set", 0.5, 0], ["start", 11, 3, 1], ["gain", "set", 0.5, 11.1], ["gain", "ramp", 1, 11.2], ["stop", 11.3]]);
});

test("lo que tarda en cargar entra tarde pero en su sitio", async () => {
  const { mixer, log, context } = setup();
  mixer.frame([clip({ srcStartSec: 1 })], { frame: 0, fps: 30, when: 10 });
  context.currentTime = 10.5;
  await settle();
  assert.deepEqual(log.at(-1), ["start", 10.5, 1.5, 1]);
});

test("con preservePitch el sonido se calcula aquí, un trozo detrás de otro; sin él, va más deprisa", async () => {
  const { mixer, log } = setup(4);
  for (let f = 0; f < 60; f++) {
    mixer.frame([clip({ srcStartSec: f / 15, rate: 2 })], { frame: f, fps: 30, when: 11 + f / 30 });
    if (f === 0) await settle();
  }
  assert.deepEqual(log.filter(([what]) => what === "start"), [["start", 11, 0, 1], ["start", 12.024, 0, 1]]);
  mixer.stop();
  mixer.frame([clip({ srcStartSec: 2, rate: 2, preservePitch: false })], { frame: 0, fps: 30, when: 11 });
  await settle();
  assert.deepEqual(log.at(-1), ["start", 11, 2, 2]);
});

/** Lo que ha sonado, muestra a muestra desde `from`; NaN donde nada, y falla si dos trozos se pisan. */
function heard({ played }, from, seconds) {
  const out = new Float32Array(seconds * 1000).fill(NaN);
  for (const { t, data } of played) data.forEach((v, i) => {
    const k = Math.round((t - from) * 1000) + i;
    assert.ok(!(out[k] === out[k]), `dos trozos en ${k}`);
    if (k < out.length) out[k] = v;
  });
  return out;
}

test("un sonido que cambia de velocidad pasa en cada fotograma por el segundo de la fuente que dice `times`", async () => {
  const { mixer, context } = setup(8);
  const at = (f) => (f / 10) ** 2; // acelera
  mixer.load = async () => {
    const buffer = context.createBuffer(1, 8000, 1000);
    buffer.copyToChannel(Float32Array.from({ length: 8000 }, (_, i) => i), 0);
    return buffer;
  };
  for (let f = 0; f < 20; f++) {
    const next = at(f) + (at(f + 1) - at(f));
    mixer.frame([clip({ srcStartSec: at(f), times: [[0, at(f)], [0.1, next]], preservePitch: false })], { frame: f, fps: 10, when: 10 + f / 10 });
    if (f === 3) await settle(); // los primeros llegan antes que el archivo
  }
  const got = heard(context, 10, 2);
  for (let f = 1; f < 20; f++) assert.ok(Math.abs(got[f * 100] - at(f) * 1000) < 12, `${f}: ${got[f * 100]}`);
  assert.equal(mixer.voices.size, 1);
});

test("sin `times`, el que da un paso distinto en cada fotograma también es uno solo, y los inicios redondeados no se notan", async () => {
  const { mixer, context } = setup(8);
  mixer.load = async () => {
    const buffer = context.createBuffer(1, 8000, 1000);
    buffer.copyToChannel(Float32Array.from({ length: 8000 }, (_, i) => i), 0);
    return buffer;
  };
  let pos = 1;
  for (let f = 0; f < 20; f++) {
    const rate = 1 + f / 20;
    mixer.frame([clip({ srcStartSec: Math.round(pos * 10) / 10, rate, preservePitch: false })], { frame: f, fps: 10, when: 11 + f / 10 });
    if (f === 0) await settle();
    pos += rate / 10;
  }
  await settle();
  const got = heard({ played: context.played.slice(1) }, 11.1, 1.9);
  for (let i = 1; i < got.length; i++) assert.ok(got[i] > got[i - 1] && got[i] - got[i - 1] < 2.1, `${i}: ${got[i - 1]} ${got[i]}`);
});

test("un tramo más corto que lo que tarda en cargar suena igual, y se corta donde acaba", async () => {
  const { mixer, log } = setup();
  mixer.frame([clip()], { frame: 0, fps: 30, when: 11 });
  mixer.frame([], { frame: 1, fps: 30, when: 11.5 });
  await settle();
  assert.deepEqual(log.slice(-2), [["start", 11, 0, 1], ["stop", 11.5]]);
});

test("una pausa antes de que cargue no deja nada sonando", async () => {
  const { mixer, log } = setup();
  mixer.frame([clip()], { frame: 0, fps: 30, when: 11 });
  mixer.stop();
  await settle();
  assert.ok(!log.some(([what]) => what === "start"));
});

test("un archivo que no se puede leer avisa y no para lo demás", async () => {
  const errors = [];
  const mixer = new Mixer({ load: async () => { throw new Error("roto"); }, onError: (e) => errors.push(e.message), createContext: fakeContext });
  mixer.open();
  await mixer.prepare([clip()]);
  mixer.frame([clip()], { frame: 0, fps: 30, when: 11 });
  await settle();
  assert.deepEqual(errors, ["roto", "roto"]);
});
