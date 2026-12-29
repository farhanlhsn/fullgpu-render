// Lo que un proyecto pregunta de un archivo de medios (@remotion/media-utils), con ffmpeg y ffprobe. En un navegador lo contesta
// browser/player/media-info.mjs.
import { execFile, spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { shownSize } from "./natural-size.mjs";

/** El archivo existe; si no, lanza un error. `what`: quién pregunta. */
function found(file, what) {
  if (!existsSync(file)) throw new Error(`${what}(): file not found: ${file}`);
}

const probe = (file, what) => {
  found(file, what);
  return new Promise((resolve, reject) =>
    execFile("ffprobe", ["-v", "error", "-show_streams", "-show_format", "-of", "json", file], (e, out, err) =>
      e ? reject(new Error(e.code === "ENOENT" ? "ffprobe is needed to read media files" : `ffprobe could not read ${file}: ${err.trim()}`)) : resolve(JSON.parse(out)),
    ),
  );
};

/** { sampleRate, channels, duration } del audio de un archivo. */
export async function audioInfo(file, what) {
  const { streams = [], format = {} } = await probe(file, what);
  const a = streams.find((s) => s.codec_type === "audio");
  if (!a) throw new Error(`${file} has no audio`);
  return { sampleRate: Number(a.sample_rate), channels: a.channels, duration: Number(a.duration ?? format.duration) };
}

/** { width, height, duration } de un vídeo, como se ve (con su giro), o de una imagen, sin duración. */
export async function pictureInfo(file, what) {
  const { streams = [], format = {} } = await probe(file, what);
  const size = shownSize({ streams });
  if (!size) throw new Error(`${what}(): ${file} has no ${what === "getVideoMetadata" ? "video track" : "picture"}`);
  return { width: Math.round(size.w), height: Math.round(size.h), duration: Number(format.duration) };
}

export function readText(file, what) {
  found(file, what);
  return readFile(file, "utf8");
}

/**
 * Muestras de un audio, un Float32Array por canal, desde `from` segundos y como mucho `length`. `channels`: cuántos canales tiene;
 * `channel`: solo ese.
 */
export function decodeAudio(file, { sampleRate, channels, channel = null, from = 0, length = null }) {
  // Un decodificador que arranca a mitad necesita un poco de lo anterior: se decodifica y se tira.
  const lead = Math.min(from, 0.5);
  const args = ["-v", "error", ...(from > 0 ? ["-ss", String(from - lead)] : []), "-i", file, "-map", "0:a:0", "-vn"];
  if (length != null) args.push("-t", String(length + lead));
  if (channel != null) args.push("-af", `pan=mono|c0=c${channel}`);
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
      const count = channel == null ? channels : 1;
      const samples = new Float32Array(bytes.buffer, bytes.byteOffset, Math.floor(bytes.length / 4)).subarray(Math.round(lead * sampleRate) * count);
      if (count === 1) return resolve([samples]);
      const n = Math.floor(samples.length / count);
      resolve(Array.from({ length: count }, (_, c) => {
        const wave = new Float32Array(n);
        for (let i = 0, j = c; i < n; i++, j += count) wave[i] = samples[j];
        return wave;
      }));
    });
  });
}
