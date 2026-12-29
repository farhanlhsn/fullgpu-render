// Tests del reparto del sonido con un AudioContext de mentira que apunta lo que se le pide.
import { test } from "node:test";
import assert from "node:assert/strict";
import { Mixer, voiceKey } from "./mixer.mjs";

function fakeContext() {
  const log = [];
  const param = (name) => ({ value: 1, setValueAtTime: (v, t) => log.push([name, "set", v, t]), linearRampToValueAtTime: (v, t) => log.push([name, "ramp", v, t]), setTargetAtTime: (v) => log.push([name, "target", v]) });
  const node = (more) => ({ connect() {}, disconnect() {}, ...more });
  return {
    log, currentTime: 10, state: "running", destination: {},
    createGain: () => node({ gain: param("gain") }),
    createBuffer: (channels, length, sampleRate) => ({ numberOfChannels: channels, length, sampleRate, duration: length / sampleRate, getChannelData: () => new Float32Array(length), copyToChannel() {} }),
    createBufferSource: () => {
      const rate = { value: 1 };
      return node({ playbackRate: rate, start: (t, offset) => log.push(["start", t, offset, rate.value]), stop: (t) => log.push(["stop", t]) });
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

test("con preservePitch el sonido se estira; sin él, va más deprisa", async () => {
  const { mixer, log } = setup(4);
  mixer.frame([clip({ srcStartSec: 2, rate: 2 })], { frame: 0, fps: 30, when: 11 });
  await settle();
  assert.deepEqual(log.at(-1), ["start", 11, 1, 1], "el segundo 2 de la fuente es el 1 de la estirada");
  mixer.stop();
  mixer.frame([clip({ srcStartSec: 2, rate: 2, preservePitch: false })], { frame: 0, fps: 30, when: 11 });
  await settle();
  assert.deepEqual(log.at(-1), ["start", 11, 2, 2]);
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
