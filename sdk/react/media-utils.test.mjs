// @remotion/media-utils: las muestras y las medidas que da el navegador en Remotion, leídas con ffmpeg y ffprobe.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resetEnv } from "./env.mjs";
import { getAudioData, getAudioDurationInSeconds, getImageDimensions, getVideoMetadata, useAudioData, useWindowedAudioData } from "./media-utils.mjs";
import { staticFile, useCurrentFrame } from "./remotion.mjs";
import { Root } from "./runtime.mjs";
import { createElement as h } from "./react.mjs";

const RATE = 8000;
const sample = (i, c) => (c ? -1 : 1) * ((i * 37) % 2001) * 10; // no se repite en 2001 muestras
/** WAV de 16 bits con esas muestras en dos canales. */
function wav(seconds) {
  const n = seconds * RATE;
  const b = Buffer.alloc(44 + n * 4);
  b.write("RIFF", 0);
  b.writeUInt32LE(36 + n * 4, 4);
  b.write("WAVEfmt ", 8);
  [[16, 4], [1, 2], [2, 2], [RATE, 4], [RATE * 4, 4], [4, 2], [16, 2]].reduce((at, [v, size]) => b.writeUIntLE(v, at, size), 16);
  b.write("data", 36);
  b.writeUInt32LE(n * 4, 40);
  for (let i = 0; i < n; i++) for (const c of [0, 1]) b.writeInt16LE(sample(i, c), 44 + i * 4 + c * 2);
  return b;
}
const dir = mkdtempSync(join(tmpdir(), "fullgpu-audio-"));
writeFileSync(join(dir, "a.wav"), wav(3));
writeFileSync(join(dir, "largo.wav"), wav(130));
writeFileSync(join(dir, "a.svg"), `<?xml version="1.0"?><svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 40 20" height="50"/>`);
const has = (() => {
  try {
    return !!execFileSync("ffmpeg", ["-version"]);
  } catch {
    return false;
  }
})();
const opts = { skip: has ? false : "sin ffmpeg" };
test.beforeEach(() => resetEnv({ mediaRoot: dir }));

const near = (a, i, c) => assert.ok(Math.abs(a - sample(i, c) / 32768) < 1e-6, `${a} en ${i}`);
async function frames(component, list, props) {
  const root = new Root();
  for (const frame of list) await root.render(h(component, props), { id: "A", width: 10, height: 10, fps: 30, durationInFrames: 9000, frame });
  root.unmount();
}

test("getAudioData da las muestras de cada canal, una sola vez por archivo", opts, async () => {
  const a = await getAudioData(staticFile("a.wav"), { sampleRate: RATE });
  assert.deepEqual([a.sampleRate, a.durationInSeconds, a.numberOfChannels, a.isRemote, a.channelWaveforms.map((w) => w.length)], [RATE, 3, 2, false, [24000, 24000]]);
  for (const i of [0, 1, 12345, 23999]) for (const c of [0, 1]) near(a.channelWaveforms[c][i], i, c);
  assert.equal(await getAudioData(staticFile("a.wav"), { sampleRate: RATE }), a);
  const b = await getAudioData(staticFile("a.wav"));
  assert.deepEqual([b.sampleRate, b.channelWaveforms[0].length, b.resultId === a.resultId], [48000, 144000, false]);
  await assert.rejects(getAudioData(staticFile("no.wav")), /getAudioData\(\): file not found: .*no\.wav/);
  await assert.rejects(getAudioData(staticFile("a.svg")), /ffprobe could not read|has no audio/);
});

test("useAudioData tiene los datos en el primer fotograma, y los mismos en todos", opts, async () => {
  const seen = [];
  await frames(() => (seen.push(useAudioData(staticFile("a.wav"))), null), [0, 1]);
  assert.equal(seen.length, 2);
  assert.equal(seen[0].channelWaveforms.length, 2);
  assert.equal(seen[0], seen[1]);
});

test("useWindowedAudioData da la ventana del fotograma y las de al lado, con las muestras en su sitio", opts, async () => {
  const seen = [];
  const Wave = ({ src, windowInSeconds, channelIndex }) => {
    seen.push(useWindowedAudioData({ src: staticFile(src), frame: useCurrentFrame(), fps: 30, windowInSeconds, channelIndex }));
    return null;
  };
  await frames(Wave, [0, 29, 30, 89], { src: "a.wav", windowInSeconds: 1, channelIndex: 1 });
  assert.deepEqual(seen.map((s) => [s.dataOffsetInSeconds, s.audioData.channelWaveforms.length, s.audioData.channelWaveforms[0].length / RATE]), [[0, 1, 2], [0, 1, 2], [0, 1, 3], [1, 1, 2]]);
  assert.equal(seen[0].audioData, seen[1].audioData);
  near(seen[3].audioData.channelWaveforms[0][5], RATE + 5, 1);
  // Un tramo que cruza el minuto junta dos lecturas.
  seen.length = 0;
  await frames(Wave, [30 * 65], { src: "largo.wav", windowInSeconds: 10 });
  const [{ audioData, dataOffsetInSeconds }] = seen;
  assert.deepEqual([dataOffsetInSeconds, audioData.channelWaveforms[0].length / RATE], [50, 30]);
  for (const t of [50, 59.9, 60, 60.1, 79.9]) near(audioData.channelWaveforms[0][Math.round((t - 50) * RATE)], Math.round(t * RATE), 0);
  await assert.rejects(frames(Wave, [0], { src: "a.wav", windowInSeconds: 1, channelIndex: 2 }), /channelIndex 2 does not exist: .*a\.wav has 2 channels/);
});

test("medidas de audios, vídeos e imágenes", opts, async () => {
  execFileSync("ffmpeg", ["-v", "error", "-y", "-f", "lavfi", "-i", "testsrc=s=64x36:r=10:d=2", join(dir, "v.mp4")]);
  assert.equal(await getAudioDurationInSeconds(staticFile("a.wav")), 3);
  assert.deepEqual(await getVideoMetadata(staticFile("v.mp4")), { durationInSeconds: 2, width: 64, height: 36, aspectRatio: 64 / 36, isRemote: false });
  assert.deepEqual(await getImageDimensions(staticFile("a.svg")), { width: 100, height: 50 });
});

test("getVideoMetadata() de un archivo que solo tiene sonido lo dice", opts, async () => {
  await assert.rejects(getVideoMetadata(staticFile("a.wav")), /getVideoMetadata\(\): .*a\.wav has no video track/);
});
