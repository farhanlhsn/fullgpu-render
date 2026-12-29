// Fotogramas de un vídeo en RGBA para lo que se pinta en JS: texturas de Three.js, lienzos y efectos. Salen con los colores, la
// orientación y los tiempos con los que los pinta el motor (source.mjs), de un ffmpeg que se lee en orden mientras los tiempos
// avancen de paso en paso. Pasan por la CPU: es lo más lento de una escena que los usa.
import { execFile, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, renameSync, statSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { promisify } from "node:util";
import { resolveMedia } from "./assets.mjs";
import { derived, mediaCache } from "../media-cache.mjs";
import { currentAuthor, toFile, track, warn } from "./env.mjs";
import { ffmpeg, straight } from "./image.mjs";
import { complaints, decodeArgs, frameAt, lookOf, needsTone, parseSource, reason, toneTable, untrue } from "./source.mjs";

const run = promisify(execFile);
const TAPES = 8; // vídeos abiertos a la vez
const REACH = 90; // fotogramas que se leen de más antes que volver a abrir un vídeo
const RAMP = 1; // segundos que puede avanzar de golpe un vídeo que cambia de velocidad

const infos = new Map();
const tapes = [];

/**
 * El fotograma de `src` en el segundo `time`: { data, width, height, premultiplied }. `rate` y `fps`: el siguiente que se pida será el
 * de `rate / fps` segundos después. `transparent: false` le quita la transparencia; `toneMapped: false` deja el HDR sin pasar a SDR.
 */
export function videoFrame(src, time, { rate = 1, fps, transparent = true, toneMapped = true }) {
  const frame = track(ask(src, Math.max(0, time), { rate, fps }, { transparent, toneMapped }, currentAuthor()));
  frame.catch(() => {});
  return frame;
}

async function ask(src, at, pace, look, author) {
  const file = toFile(await resolveMedia(src));
  const stat = statSync(file, { throwIfNoEntry: false });
  const key = [file, stat?.size, stat?.mtimeMs, look.transparent, look.toneMapped].join("|"); // el Studio sigue abierto si cambia el archivo
  if (!infos.has(key)) infos.set(key, inspect(file, look));
  let info;
  try {
    info = await infos.get(key);
  } catch (e) {
    infos.delete(key);
    throw e;
  }
  let [tape, ahead] = nearest(key, at, pace);
  if (!tape) {
    // Si otro acaba de pasar por aquí a otra velocidad, es que está cambiando: uno que dé todos los fotogramas de la fuente la sigue.
    const ramp = tapes.some((t) => t.key === key && t.step !== pace.rate / pace.fps && at >= t.shown && at - t.shown <= RAMP);
    tape = new Tape(key, file, info, ramp ? { at: frameAt(at, info.fps) / info.fps, rate: 1, fps: info.fps, ramp } : { at, ...pace });
    ahead = 1;
    // Los que se cierran acaban antes lo que estén leyendo.
    while (tapes.length >= TAPES) tapes.shift().retire();
  } else tapes.splice(tapes.indexOf(tape), 1);
  tapes.push(tape); // el último es el más reciente
  tape.shown = at;
  try {
    const data = await tape.advance(ahead);
    return { data, width: info.width, height: info.height, premultiplied: info.alpha };
  } catch (e) {
    if (tapes.includes(tape)) tapes.splice(tapes.indexOf(tape), 1);
    throw e;
  } finally {
    for (const note of info.notes) warn(note, author);
  }
}

/** El fotograma que se ve en el segundo `at`, como PNG: el de un vídeo dentro de un <Freeze>. Da el archivo. */
export async function videoStill(file, at, look = {}) {
  const author = currentAuthor();
  const { transparent = true, toneMapped = true } = look;
  const { dir, notes } = await derived(file, `frame ${at.toFixed(4)} ${transparent} ${toneMapped}`, async (to) => {
    const info = await inspect(file, look);
    const tape = new Tape("", file, info, { at: Math.max(0, at), rate: 1, fps: info.fps });
    try {
      const data = await tape.advance(1);
      const size = `${info.width}x${info.height}`;
      await ffmpeg(["-v", "error", "-f", "rawvideo", "-pix_fmt", "rgba", "-s", size, "-i", "-", "-pix_fmt", info.alpha ? "rgba" : "rgb24", "-y", join(to, "still.png")], info.alpha ? straight(data) : data);
    } finally {
      tape.close();
    }
    return { notes: [...info.notes] };
  });
  for (const note of notes) warn(note, author);
  return join(dir, "still.png");
}

/** El vídeo abierto que antes llega a `at`, y cuántos fotogramas hay que leerle. */
function nearest(key, at, { rate, fps }) {
  let best = [null, REACH];
  for (const t of tapes) {
    if (t.key !== key || (!t.ramp && Math.abs(t.step - rate / fps) > 1e-9)) continue;
    const place = (at - t.from) / t.step;
    const n = t.ramp ? frameAt(at - t.from, 1 / t.step) : Math.round(place);
    const ahead = n - t.asked;
    if (ahead >= 0 && ahead < best[1] && (t.ramp ? at >= t.shown : Math.abs(place - n) < 0.01)) best = [t, ahead];
  }
  return best;
}

async function inspect(file, look) {
  const name = basename(file);
  const { stdout } = await run("ffprobe", ["-v", "error", "-show_streams", "-show_format", "-of", "json", file]).catch((e) => {
    throw new Error(`could not read the video ${file}: ${reason(complaints(String(e.stderr ?? "")).at(-1) ?? e.message, file)}`);
  });
  const found = parseSource(JSON.parse(stdout));
  if (!found) throw new Error(`${file} has no video track`);
  const info = Object.assign(lookOf(found, look), { notes: new Set() }); // notes: sus avisos, que se repiten en cada render
  const why = untrue(info);
  if (why) info.notes.add(`${name} will show wrong colors: ${why}`);
  if (needsTone(info)) info.table = tableOf(info);
  return info;
}

/** El archivo con la tabla de color, en la caché de medios. Se da a ffmpeg por su nombre: una ruta entera habría que escaparla. */
function tableOf(info) {
  const text = toneTable(info);
  const name = `${createHash("sha256").update(text).digest("hex").slice(0, 24)}.cube`;
  const file = join(mediaCache(), name);
  if (!existsSync(file)) {
    writeFileSync(`${file}.${process.pid}.part`, text);
    renameSync(`${file}.${process.pid}.part`, file);
  }
  return name;
}

/** Un vídeo abierto: por qué fotograma va, y el que se ve. */
class Tape {
  constructor(key, file, info, { at, rate, fps, ramp = false }) {
    // asked: el último que se ha pedido, contando desde `from`
    Object.assign(this, { key, file, info, ramp, from: at, step: rate / fps, pace: { rate, fps }, asked: -1, got: 0, data: null, over: false, turn: Promise.resolve() });
    this.reader = null;
  }

  /** Avanza `n` fotogramas y devuelve los píxeles del último. Uno detrás de otro: cada petición espera a las anteriores. */
  advance(n) {
    this.asked += n;
    const turn = this.turn.then(async () => {
      for (let i = 0; i < n && !this.over; i++) await this.pull();
      return this.data;
    });
    this.turn = turn.catch(() => {});
    return turn;
  }

  async pull() {
    this.reader ??= openReader(this.file, this.info, { at: this.from, ...this.pace });
    const { reader, info, file } = this;
    const data = await reader.read();
    // Sin índice se empieza en un fotograma cualquiera, y es normal que falten los de antes.
    const [bad] = info.back && this.from ? [] : complaints(reader.said());
    if (data) {
      if (bad) info.damaged ??= bad;
      this.got++;
      this.data = data;
    } else {
      const ok = await reader.end();
      const why = reason(complaints(reader.said()).at(-1), file);
      if (this.got) {
        if (bad) info.damaged ??= bad;
        this.finish();
      } else if (ok) this.data = await ending(file, info); // se pide cuando el vídeo ya ha terminado
      else if (info.decoder) {
        info.notes.add(`${basename(file)}: its transparency is lost, because this ffmpeg has no ${info.decoder} decoder`);
        info.decoder = null;
        this.reader = null;
        return this.pull();
      }
      if (!this.data) throw new Error(`could not decode any picture of ${file} (${info.format}): ${why}`);
      this.over = true; // desde aquí se queda el último
    }
    if (info.damaged) info.notes.add(`${basename(file)} is damaged, so some of its pictures may be wrong: ${reason(info.damaged, file)}`);
  }

  /** Se ha acabado: avisa si es bastante antes de lo que dice durar el archivo. */
  finish() {
    const { end, notes } = this.info;
    const last = this.from + this.got * this.step;
    if (end - last > 0.25) notes.add(`${basename(this.file)} is cut short: it ends at ${last.toFixed(1)} s of the ${end.toFixed(1)} s it declares, and its last picture stays on screen`);
  }

  retire() {
    this.turn.then(() => this.close());
  }
  close() {
    this.reader?.close();
  }
}

/** El último fotograma. El sonido puede durar más que la imagen, así que se busca cada vez más atrás. */
async function ending(file, info) {
  for (const back of [1, 10, Infinity]) {
    const at = Math.max(0, (info.duration ?? 0) - back);
    const reader = openReader(file, info, { at, rate: 1, fps: info.fps });
    let last = null;
    for (let data; (data = await reader.read()); ) last = data;
    if (last || !at) return last;
  }
}

function openReader(file, info, pace) {
  const child = spawn("ffmpeg", decodeArgs(file, info, pace, info.table), { cwd: mediaCache(), stdio: ["ignore", "pipe", "pipe"] });
  // Un vídeo a medias no impide acabar al proceso; uno del que se espera algo, sí.
  let waiting = false;
  const hold = (on) => {
    waiting = on;
    for (const part of [child, child.stdout, child.stderr]) part[on ? "ref" : "unref"]?.();
  };
  hold(false);
  child.once("spawn", () => hold(waiting));
  const ended = new Promise((ok, bad) => (child.on("close", (code) => ok(code === 0)), child.on("error", bad)));
  ended.catch(() => {});
  let said = "";
  child.stderr.setEncoding("utf8").on("data", (d) => said.length < 10_000 && (said += d));
  const size = info.width * info.height * 4;
  const chunks = child.stdout[Symbol.asyncIterator]();
  let rest = null;
  return {
    said: () => said,
    end: () => (hold(true), ended),
    close: () => child.kill("SIGKILL"),
    async read() {
      const out = new Uint8Array(size);
      for (let n = 0; n < size; ) {
        if (!rest?.length) {
          hold(true);
          const { value, done } = await chunks.next().finally(() => hold(false));
          if (done) return null;
          rest = value;
        }
        const part = rest.subarray(0, size - n);
        out.set(part, n);
        n += part.length;
        rest = rest.subarray(part.length);
      }
      return out;
    },
  };
}

/** Cierra los que queden abiertos (al acabar el proceso lo hace solo). */
process.on("exit", () => {
  for (const tape of tapes) tape.close();
});
