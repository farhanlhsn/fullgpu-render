// Fotogramas de un vídeo en RGBA para las texturas de Three.js: un ffmpeg por vídeo y ritmo, que se lee en orden mientras los
// tiempos avancen de paso en paso. Pasan por la CPU: es lo más lento de una escena que los usa.
import { execFile, spawn } from "node:child_process";
import { promisify } from "node:util";
import { mediaPath } from "../media-cache.mjs";
import { mediaRoot, track } from "./env.mjs";

const run = promisify(execFile);
const infos = new Map();
const readers = new Map();

/** El fotograma de `src` en el segundo `time`: { data, width, height }. `step`: segundos entre un fotograma y el siguiente que se pedirá. */
export function videoFrame(src, time, step) {
  const key = `${src}|${step}`;
  const last = readers.get(key);
  if (last?.time === time) return last.frame;
  const own = last ?? { reader: null, next: 0 };
  readers.set(key, own);
  own.time = time;
  // Uno detrás de otro: el siguiente espera a que se haya leído este.
  own.frame = track(Promise.resolve(own.frame).catch(() => {}).then(() => read(own, src, time, step)));
  own.frame.catch(() => {});
  return own.frame;
}

async function read(own, src, time, step) {
  const file = mediaPath(mediaRoot(), src);
  if (!infos.has(src)) infos.set(src, probe(file));
  const info = await infos.get(src);
  const at = Math.max(0, time);
  if (!own.reader || Math.abs(at - own.next) > step / 4) {
    own.reader?.close();
    own.reader = open(file, info, at, step);
  }
  own.next = at + step;
  const data = (await own.reader.read()) ?? own.data; // después del final se queda el último
  if (!data) throw new Error(`could not read a frame of ${src} at ${at.toFixed(2)} s`);
  own.data = data;
  return { data, width: info.width, height: info.height };
}

async function probe(file) {
  const { stdout } = await run("ffprobe", ["-v", "error", "-select_streams", "v:0", "-show_entries", "stream=width,height,color_space,codec_name:stream_tags=alpha_mode:stream_side_data=rotation", "-of", "json", file]);
  const [s] = JSON.parse(stdout).streams ?? [];
  if (!s) throw new Error(`${file} has no video`);
  const turned = Math.abs(s.side_data_list?.find((d) => d.rotation != null)?.rotation ?? 0) % 180 === 90;
  const alpha = s.tags?.alpha_mode === "1" || s.tags?.ALPHA_MODE === "1";
  // Sin etiqueta, un navegador supone BT.709 en alta definición y BT.601 por debajo.
  const matrix = !s.color_space || s.color_space === "unknown" ? (s.height >= 720 ? "bt709" : "bt601") : "auto";
  return { width: turned ? s.height : s.width, height: turned ? s.width : s.height, matrix, decoder: alpha && { vp8: "libvpx", vp9: "libvpx-vp9" }[s.codec_name] };
}

/** Lee desde el segundo `at` un fotograma cada `step`: en cada momento, el último que ya ha empezado. */
function open(file, { width, height, matrix, decoder }, at, step) {
  const early = Math.min(Math.floor(at / step + 1e-6), Math.max(1, Math.ceil(0.2 / step))); // el que se ve en `at` puede empezar antes
  const args = ["-v", "error", "-ss", String(Math.max(0, at - early * step)), ...(decoder ? ["-c:v", decoder] : []), "-i", file, "-map", "0:v:0"];
  args.push("-vf", `fps=${1 / step}:start_time=0:round=up,scale=in_color_matrix=${matrix}`, "-pix_fmt", "rgba", "-f", "rawvideo", "-");
  const child = spawn("ffmpeg", args, { stdio: ["ignore", "pipe", "ignore"] });
  // Que un vídeo a medias no impida acabar al proceso: mientras se espera un fotograma ya lo mantiene vivo settle().
  child.unref();
  child.once("spawn", () => child.stdout.unref?.());
  const size = width * height * 4;
  const chunks = child.stdout[Symbol.asyncIterator]();
  let rest = null;
  const one = async () => {
    const out = new Uint8Array(size);
    for (let n = 0; n < size; ) {
      if (!rest?.length) {
        const { value, done } = await chunks.next();
        if (done) return null;
        rest = value;
      }
      const part = rest.subarray(0, size - n);
      out.set(part, n);
      n += part.length;
      rest = rest.subarray(part.length);
    }
    return out;
  };
  let skip = early;
  return {
    async read() {
      for (; skip > 0; skip--) if (!(await one())) return null;
      return one();
    },
    close: () => child.kill("SIGKILL"),
  };
}

/** Cierra los que queden abiertos (al acabar el proceso lo hace solo). */
process.on("exit", () => {
  for (const { reader } of readers.values()) reader?.close();
});
