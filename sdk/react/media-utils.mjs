// Lo de `@remotion/media-utils` que en Remotion hace el navegador: leer las muestras de un audio y las medidas de un archivo.
// Aquí lo hacen ffmpeg y ffprobe. Lo que solo calcula (visualizeAudio, createSmoothSvgPath...) es el del paquete del proyecto,
// que se junta con esto en project.mjs.
import { execFile, spawn } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { probeSize } from "../compose.mjs";
import { isRemote } from "../media-cache.mjs";
import { resolveMedia } from "./assets.mjs";
import { toFile, track } from "./env.mjs";
import { read, useState } from "./runtime.mjs";
import { svgSize } from "./svg.mjs";

const SAMPLE_RATE = 48000; // la de getAudioData() en Remotion si no se pide otra

const files = new Map();
/** Archivo de un `src`, ya descargado si hace falta. */
async function fileOf(src, what) {
  if (typeof src !== "string") throw new TypeError(`${what}() needs a src, got ${JSON.stringify(src)}`);
  if (!files.has(src)) files.set(src, resolveMedia(src).then(toFile));
  const file = await files.get(src);
  if (!existsSync(file)) throw new Error(`${what}(): file not found: ${file}`);
  return file;
}

/** Trabajo que se hace una vez por clave, también fuera de los componentes. El fotograma lo espera. */
const memo = new Map();
function remember(key, make) {
  if (!memo.has(key)) memo.set(key, track(make()));
  return memo.get(key);
}

const ffprobe = (file) =>
  new Promise((resolve, reject) =>
    execFile("ffprobe", ["-v", "error", "-show_entries", "stream=codec_type,sample_rate,channels,duration:format=duration", "-of", "json", file], (e, out, err) =>
      e ? reject(new Error(e.code === "ENOENT" ? "ffprobe is needed to read media files" : `ffprobe could not read ${file}: ${err.trim()}`)) : resolve(JSON.parse(out)),
    ),
  );
/** { sampleRate, channels, duration } del audio de un archivo. */
const audioInfo = (file) =>
  remember(`info ${file}`, async () => {
    const { streams = [], format = {} } = await ffprobe(file);
    const a = streams.find((s) => s.codec_type === "audio");
    if (!a) throw new Error(`${file} has no audio`);
    return { sampleRate: Number(a.sample_rate), channels: a.channels, duration: Number(a.duration ?? format.duration) };
  });

/** Muestras intercaladas (f32) de un audio, desde `from` segundos y como mucho `length`. */
function decode(file, { sampleRate, channel = null, from = 0, length = null }) {
  // Un decodificador que arranca a mitad necesita un poco de lo anterior: se decodifica y se tira.
  const lead = Math.min(from, 0.5);
  const args = ["-v", "error", ...(from > 0 ? ["-ss", String(from - lead)] : []), "-i", file, "-map", "0:a:0", "-vn"];
  if (length != null) args.push("-t", String(length + lead));
  const filters = channel == null ? [] : [`pan=mono|c0=c${channel}`];
  if (filters.length) args.push("-af", filters.join(","));
  args.push("-ar", String(sampleRate), "-f", "f32le", "-");
  return new Promise((resolve, reject) => {
    const child = spawn("ffmpeg", args, { stdio: ["ignore", "pipe", "pipe"] });
    const [out, err] = [[], []];
    child.stdout.on("data", (d) => out.push(d));
    child.stderr.on("data", (d) => err.push(d));
    child.on("error", (e) => reject(e.code === "ENOENT" ? new Error("ffmpeg is needed to read the samples of an audio file") : e));
    child.on("close", (code) => {
      if (code) return reject(new Error(`ffmpeg could not read the audio of ${file}: ${Buffer.concat(err).toString().trim()}`));
      const bytes = Buffer.concat(out);
      resolve({ samples: new Float32Array(bytes.buffer, bytes.byteOffset, Math.floor(bytes.length / 4)), skip: Math.round(lead * sampleRate) });
    });
  });
}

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
  return remember(`audio ${sampleRate} ${src}`, async () => {
    const file = await fileOf(src, "getAudioData");
    const { channels } = await audioInfo(file);
    const { samples } = await decode(file, { sampleRate });
    const n = Math.floor(samples.length / channels);
    const waves = Array.from({ length: channels }, (_, c) => {
      const wave = new Float32Array(n);
      for (let i = 0, j = c; i < n; i++, j += channels) wave[i] = samples[j];
      return wave;
    });
    return result(src, waves, sampleRate, n / sampleRate);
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
  const found = chunks.get(key) ?? decode(file, { sampleRate: info.sampleRate, channel, from: k * CHUNK, length: CHUNK }).then(({ samples, skip }) => samples.subarray(skip));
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
  remember(`windowed ${src}`, async () => {
    const file = await fileOf(src, "useWindowedAudioData");
    return { file, ...(await audioInfo(file)) };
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
  const key = JSON.stringify([src, channelIndex, from, to]);
  if (own.key !== key) {
    const load = async () => result(src, [await samplesBetween(file, info, channelIndex, from, to)], info.sampleRate, info.duration);
    Object.assign(own, { key, data: track(load()) });
  }
  return { audioData: read(own.data), dataOffsetInSeconds: from };
}

export const getAudioDurationInSeconds = (src) => remember(`duration ${src}`, async () => (await audioInfo(await fileOf(src, "getAudioDurationInSeconds"))).duration);
export const getAudioDuration = getAudioDurationInSeconds;

export const getVideoMetadata = (src) =>
  remember(`video ${src}`, async () => {
    const file = await fileOf(src, "getVideoMetadata");
    const size = probeSize(file);
    if (!size) throw new Error(`getVideoMetadata(): ${src} has no video track`);
    const { w: width, h: height } = size;
    return { durationInSeconds: Number((await ffprobe(file)).format.duration), width, height, aspectRatio: width / height, isRemote: isRemote(src) };
  });

export const getImageDimensions = (src) =>
  remember(`image ${src}`, async () => {
    const inline = /^data:image\/svg\+xml/i.test(src);
    const file = inline ? null : await fileOf(src, "getImageDimensions");
    if (inline || /\.svg$/i.test(file)) {
      const text = inline ? decodeURIComponent(src) : readFileSync(file, "utf8");
      const attribute = (name) => text.match(new RegExp(`<svg[^>]*?\\s${name}=["']([^"']+)["']`, "s"))?.[1];
      const { width, height, aspectRatio } = svgSize({ width: attribute("width"), height: attribute("height"), viewBox: attribute("viewBox") }, {});
      const w = parseFloat(width === "100%" ? 300 : (width ?? height * aspectRatio));
      return { width: w, height: parseFloat(height ?? w / aspectRatio) };
    }
    const { w, h } = await probeSize(file);
    return { width: w, height: h };
  });
