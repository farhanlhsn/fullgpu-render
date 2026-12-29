// Fotogramas de un vídeo en RGBA para las texturas de Three.js: un ffmpeg por vídeo y ritmo, que se lee en orden mientras los
// tiempos avancen de paso en paso. Pasan por la CPU: es lo más lento de una escena que los usa.
import { execFile, spawn } from "node:child_process";
import { promisify } from "node:util";
import { mediaPath } from "../media-cache.mjs";
import { mediaRoot, track } from "./env.mjs";

const run = promisify(execFile);
const infos = new Map();
const readers = new Map();

/**
 * De un vídeo colocado en la línea de tiempo (`__media`, ver media() en remotion.mjs): por qué segundo de la fuente va en el fotograma
 * `now` y cuánto avanza en cada uno. Si su velocidad cambia no se sabe el siguiente, y se busca cada vez.
 */
export const momentOf = ({ at, startFromSec, slack = 0, start, rate }, now, fps) =>
  at != null ? { time: at, step: 1 / fps } : { time: startFromSec + slack + ((now - start) / fps) * rate, step: rate / fps };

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
  // Sin etiqueta es BT.709 con cualquier tamaño, como en Remotion y en los vídeos que lee el motor.
  const matrix = !s.color_space || s.color_space === "unknown" ? "bt709" : "auto";
  return { width: turned ? s.height : s.width, height: turned ? s.width : s.height, matrix, decoder: alpha && { vp8: "libvpx", vp9: "libvpx-vp9" }[s.codec_name] };
}

/** Lee desde el segundo `at` un fotograma cada `step`: en cada momento, el último que ya ha empezado. */
function open(file, { width, height, matrix, decoder }, at, step) {
  const early = Math.min(at, 0.2); // el que se ve en `at` puede empezar antes: `fps` deja en su primer instante el último que lo ha hecho
  const args = ["-v", "error", "-ss", String(at - early), ...(decoder ? ["-c:v", decoder] : []), "-i", file, "-map", "0:v:0"];
  args.push("-vf", `settb=1/1000000,setpts=PTS-${Math.round(early * 1e6) + 50},fps=${1 / step}:start_time=0:round=up,scale=in_color_matrix=${matrix}`, "-pix_fmt", "rgba", "-f", "rawvideo", "-");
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
  return {
    read: one,
    close: () => child.kill("SIGKILL"),
  };
}

/** Cierra los que queden abiertos (al acabar el proceso lo hace solo). */
process.on("exit", () => {
  for (const { reader } of readers.values()) reader?.close();
});
