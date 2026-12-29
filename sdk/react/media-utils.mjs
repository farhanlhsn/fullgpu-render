// Lo de `@remotion/media-utils` que en Remotion hace el navegador: leer las muestras de un audio y las medidas de un archivo.
// Aquí lo hacen ffmpeg y ffprobe (en una página, ella misma: #platform). Lo que solo calcula (visualizeAudio,
// createSmoothSvgPath...) es el del paquete del proyecto, que se junta con esto en project.mjs.
import { audioInfo as readInfo, decodeAudio, pictureInfo, readText } from "#platform";
import { resolveMedia } from "./assets.mjs";
import { mediaRoot, toFile, track } from "./env.mjs";
import { read, useState } from "./runtime.mjs";
import { svgSize } from "./svg.mjs";

const SAMPLE_RATE = 48000; // la de getAudioData() en Remotion si no se pide otra

/** Trabajo que se hace una vez por clave, también fuera de los componentes. El fotograma lo espera. */
const memo = new Map();
function remember(key, make) {
  if (!memo.has(key)) memo.set(key, track(make()));
  return memo.get(key);
}
/** El mismo `src` en otra carpeta de medios es otro archivo. */
const keyOf = (what, src) => `${what} ${src} in ${mediaRoot()}`;

/** Archivo de un `src`, ya descargado si hace falta. */
async function fileOf(src, what) {
  if (typeof src !== "string") throw new TypeError(`${what}() needs a src, got ${JSON.stringify(src)}`);
  return toFile(await resolveMedia(src));
}
/** { sampleRate, channels, duration } del audio de un archivo. */
const audioInfo = (file, what) => remember(`info ${file}`, () => readInfo(file, what));

const isRemote = (src) => /^(https?|blob):/i.test(src);
let ids = 0;
const result = (src, channelWaveforms, sampleRate, durationInSeconds) => ({
  channelWaveforms,
  sampleRate,
  durationInSeconds,
  numberOfChannels: channelWaveforms.length,
  resultId: `fullgpu-${++ids}`,
  isRemote: isRemote(src),
});

export function getAudioData(src, { sampleRate = SAMPLE_RATE } = {}) {
  return remember(keyOf(`audio ${sampleRate}`, src), async () => {
    const file = await fileOf(src, "getAudioData");
    const { channels } = await audioInfo(file, "getAudioData");
    const waves = await decodeAudio(file, { sampleRate, channels });
    return result(src, waves, sampleRate, waves[0].length / sampleRate);
  });
}

/** Las muestras están desde el primer fotograma: el componente espera a tenerlas. */
export const useAudioData = (src, options) => read(getAudioData(src, options));

// Un audio largo se lee por trozos de un minuto, y solo se guardan los últimos.
const CHUNK = 60;
const KEPT = 4;
const chunks = new Map();
function chunk(file, info, channel, k) {
  const key = `${channel} ${k} ${file}`;
  const found = chunks.get(key) ?? decodeAudio(file, { sampleRate: info.sampleRate, channel, from: k * CHUNK, length: CHUNK }).then(([samples]) => samples);
  chunks.delete(key);
  chunks.set(key, found);
  for (const old of [...chunks.keys()].slice(0, -KEPT)) chunks.delete(old);
  return found;
}
async function samplesBetween(file, info, channel, from, to) {
  const { sampleRate } = info;
  const [first, last] = [from, to].map((t) => Math.round(t * sampleRate));
  const size = CHUNK * sampleRate;
  const parts = [];
  for (let k = Math.floor(first / size); k * size < last; k++) {
    const part = await chunk(file, info, channel, k);
    parts.push(part.subarray(Math.max(0, first - k * size), last - k * size));
    if (part.length < size) break;
  }
  const out = new Float32Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
}

const source = (src) =>
  remember(keyOf("windowed", src), async () => {
    const file = await fileOf(src, "useWindowedAudioData");
    return { file, ...(await audioInfo(file, "useWindowedAudioData")) };
  });
/** El tramo alrededor del fotograma: su ventana, la anterior y la siguiente, de un solo canal. */
export function useWindowedAudioData({ src, frame, fps, windowInSeconds, channelIndex = 0 }) {
  if (!(windowInSeconds > 0)) throw new TypeError(`windowInSeconds of useWindowedAudioData() must be a positive number, got ${windowInSeconds}`);
  const [own] = useState(() => ({ key: null, data: null }));
  const { file, ...info } = read(source(src));
  if (!(channelIndex >= 0 && channelIndex < info.channels)) throw new Error(`channelIndex ${channelIndex} does not exist: ${src} has ${info.channels} channel${info.channels === 1 ? "" : "s"}`);
  const last = Math.max(0, Math.ceil(info.duration / windowInSeconds) - 1);
  const at = Math.min(last, Math.max(0, Math.floor(frame / fps / windowInSeconds)));
  const [from, to] = [Math.max(0, at - 1) * windowInSeconds, Math.min(info.duration, (at + 2) * windowInSeconds)];
  const key = JSON.stringify([file, channelIndex, from, to]);
  if (own.key !== key) {
    const load = async () => result(src, [await samplesBetween(file, info, channelIndex, from, to)], info.sampleRate, info.duration);
    Object.assign(own, { key, data: track(load()) });
  }
  return { audioData: read(own.data), dataOffsetInSeconds: from };
}

export const getAudioDurationInSeconds = (src) =>
  remember(keyOf("duration", src), async () => (await audioInfo(await fileOf(src, "getAudioDurationInSeconds"), "getAudioDurationInSeconds")).duration);
export const getAudioDuration = getAudioDurationInSeconds;

export const getVideoMetadata = (src) =>
  remember(keyOf("video", src), async () => {
    const { width, height, duration } = await pictureInfo(await fileOf(src, "getVideoMetadata"), "getVideoMetadata");
    if (!width) throw new Error(`getVideoMetadata(): ${src} has no video track`);
    return { durationInSeconds: duration, width, height, aspectRatio: width / height, isRemote: isRemote(src) };
  });

export const getImageDimensions = (src) =>
  remember(keyOf("image", src), async () => {
    const inline = /^data:image\/svg\+xml/i.test(src);
    const file = inline ? null : await fileOf(src, "getImageDimensions");
    if (inline || /\.svg([?#]|$)/i.test(file)) {
      const text = inline ? decodeURIComponent(src) : await readText(file, "getImageDimensions");
      const attribute = (name) => text.match(new RegExp(`<svg[^>]*?\\s${name}=["']([^"']+)["']`, "s"))?.[1];
      const { width, height, aspectRatio } = svgSize({ width: attribute("width"), height: attribute("height"), viewBox: attribute("viewBox") }, {});
      const w = parseFloat(width === "100%" ? 300 : (width ?? height * aspectRatio));
      return { width: w, height: parseFloat(height ?? w / aspectRatio) };
    }
    const { width, height } = await pictureInfo(file, "getImageDimensions");
    return { width, height };
  });
