// Lo que un proyecto pregunta de sus archivos (@remotion/media-utils, GIF, vídeos congelados), contestado por el navegador. Equivale a
// sdk/media-info.mjs y a parte de sdk/media-cache.mjs, que usan ffmpeg.
import { fillSamples, Media } from "./media.mjs";
import { addPicture } from "./pictures.mjs";

const media = new Media((src) => src);

async function get(url, what) {
  const res = await fetch(url).catch((e) => {
    throw new Error(`${what}(): could not load ${url}: ${e.message} (another site must allow it with CORS)`);
  });
  if (!res.ok) throw new Error(`${what}(): could not load ${url}: HTTP ${res.status}`);
  return res;
}
export const readText = async (url, what) => (await get(url, what)).text();

export async function audioInfo(url) {
  const { audio } = await media.info(url);
  if (!audio) throw new Error(`${url} has no audio`);
  return { sampleRate: audio.sampleRate, channels: audio.numberOfChannels, duration: await audio.computeDuration() };
}

export async function pictureInfo(url, what) {
  if (what === "getVideoMetadata") {
    const { w, h, duration } = await media.info(url);
    if (!w) throw new Error(`${what}(): ${url} has no video track`);
    return { width: w, height: h, duration };
  }
  const image = await createImageBitmap(await (await get(url, what)).blob());
  const { width, height } = image;
  image.close();
  return { width, height };
}

export async function decodeAudio(url, { sampleRate, channel = null, from = 0, length = null }) {
  const { audio } = await media.info(url);
  if (!(await audio.canDecode())) throw new Error(`this browser cannot decode the sound of ${url} (${await audio.getCodecParameterString()})`);
  const seconds = Math.min(length ?? Infinity, (await audio.computeDuration()) - from);
  const channels = channel == null ? Array.from({ length: audio.numberOfChannels }, (_, c) => c) : [channel];
  const waves = channels.map(() => new Float32Array(Math.max(0, Math.round(seconds * audio.sampleRate))));
  if (waves[0].length) await fillSamples(audio, waves, { from, channels });
  return sampleRate === audio.sampleRate || !waves[0].length ? waves : resample(waves, audio.sampleRate, sampleRate);
}

async function resample(waves, from, to) {
  const context = new OfflineAudioContext(waves.length, Math.max(1, Math.round((waves[0].length * to) / from)), to);
  const buffer = context.createBuffer(waves.length, waves[0].length, from);
  waves.forEach((w, c) => buffer.copyToChannel(w, c));
  const node = context.createBufferSource();
  node.buffer = buffer;
  node.connect(context.destination);
  node.start();
  const out = await context.startRendering();
  return waves.map((_, c) => out.getChannelData(c));
}

/** Tipo de una imagen según sus primeros bytes: lo que dice el servidor puede ser cualquier cosa. */
function typeOf(bytes) {
  const text = String.fromCharCode(...bytes.subarray(0, 16));
  if (text.startsWith("GIF8")) return "image/gif";
  if (text.startsWith("\x89PNG")) return "image/png";
  if (text.startsWith("RIFF") && text.slice(8, 12) === "WEBP") return "image/webp";
  if (/^ftypavi[fs]/.test(text.slice(4))) return "image/avif";
  return "image/jpeg";
}

const animations = new Map();
/** Fotogramas de una imagen animada: { width, height, duration (s), frames: [{ file, at (s) }] }. Una imagen fija tiene uno. */
export function animation(url, warn) {
  if (!animations.has(url)) animations.set(url, readAnimation(url, warn));
  return animations.get(url);
}

async function readAnimation(url, warn) {
  const data = await (await get(url, "animation")).arrayBuffer();
  const type = typeOf(new Uint8Array(data));
  if (!(await globalThis.ImageDecoder?.isTypeSupported(type))) {
    warn(`this browser cannot play animated images: ${url} shows only its first frame`);
    const image = await createImageBitmap(new Blob([data], { type }));
    const { width, height } = image;
    image.close();
    return { width, height, duration: 0, frames: [{ file: url, at: 0 }] };
  }
  const decoder = new ImageDecoder({ data, type, preferAnimation: true });
  const picture = async (frameIndex) => (await decoder.decode({ frameIndex })).image;
  await decoder.tracks.ready;
  await decoder.completed;
  const frames = [];
  let [width, height, end] = [0, 0, 0];
  for (let i = 0; i < decoder.tracks.selectedTrack.frameCount; i++) {
    const image = await picture(i);
    [width, height] = [image.displayWidth, image.displayHeight];
    const at = image.timestamp / 1e6;
    end = at + (image.duration ?? 0) / 1e6;
    image.close();
    frames.push({ file: addPicture(`${i} ${url}`, () => picture(i)), at });
  }
  return { width, height, duration: end, frames };
}

/** Un fotograma de un vídeo, el que se ve en el segundo `at`. `transparent: false` le quita la transparencia. */
export async function videoStill(url, at, { transparent = true, warn } = {}) {
  return addPicture(`${at.toFixed(4)} ${transparent} ${url}`, async () => {
    const own = new Media((src) => src, warn);
    try {
      return await own.assign([{ src: url, t: at, opaque: !transparent }])[0].picture(at);
    } finally {
      own.close();
    }
  });
}
