// Vídeos y audios en el navegador con mediabunny (demultiplexado por rangos HTTP) y WebCodecs. Cada fotograma sale por su
// instante, no por un <video> que va a su aire: el que se ve es el mismo que pondría el motor.
import { ALL_FORMATS, AudioBufferSink, Input, UrlSource, VideoSampleSink } from "mediabunny";

/** Un salto hacia delante mayor que esto (s) busca el fotograma clave en vez de decodificar todo lo de en medio. */
const JUMP = 2;

export class Media {
  /** `resolve(src)`: URL de un medio. `warn(mensaje)`: oye lo que no se va a ver como en el vídeo. */
  constructor(resolve, warn = () => {}) {
    Object.assign(this, { resolve, warn, files: new Map(), readers: new Map(), sounds: new Map() });
  }

  /** Pistas y medidas de un archivo: { video, audio, w, h, duration }. Se lee una vez. */
  info(src) {
    if (!this.files.has(src)) {
      this.files.set(src, (async () => {
        const input = new Input({ source: new UrlSource(this.resolve(src)), formats: ALL_FORMATS });
        try {
          const [video, audio, duration] = [await input.getPrimaryVideoTrack(), await input.getPrimaryAudioTrack(), await input.computeDuration()];
          return { video, audio, duration, w: video?.displayWidth ?? 0, h: video?.displayHeight ?? 0 };
        } catch (e) {
          throw new Error(`could not read ${src}: ${e.message}`);
        }
      })());
    }
    return this.files.get(src);
  }

  /** Tamaño de un vídeo, para compile(). */
  async size(src) {
    const { video, w, h } = await this.info(src);
    if (!video) throw new Error(`${src} has no video track`);
    return { w, h };
  }

  /** Lector de un plano: `key` lo distingue de otros planos del mismo archivo. `opaque`: sin su transparencia. */
  reader(key, src, { opaque = false } = {}) {
    if (!this.readers.has(key)) this.readers.set(key, new FrameReader(src, this.info(src), { opaque, warn: this.warn }));
    return this.readers.get(key);
  }

  /** Cierra los lectores que no están en `keys`: cada uno tiene abierto un decodificador. */
  keep(keys) {
    for (const [key, reader] of this.readers) {
      if (keys.has(key)) continue;
      reader.close();
      this.readers.delete(key);
    }
  }

  /** El sonido entero de un archivo como un AudioBuffer, o null si no tiene. */
  sound(src, context) {
    if (!this.sounds.has(src)) this.sounds.set(src, this.info(src).then(({ audio, duration }) => (audio ? readSound(src, audio, duration, context) : null)));
    return this.sounds.get(src);
  }

  close() {
    this.keep(new Set());
    this.files.clear();
    this.sounds.clear();
  }
}

/** Cómo se llama un archivo en los avisos. */
const nameOf = (src) => (/^[a-z][\w+.-]*:/i.test(src) ? src.replace(/[?#].*$/s, "").split("/").at(-1) : src);

/** Fotogramas de un vídeo por su instante. Pedidos en orden se decodifican una sola vez; un salto atrás vuelve a empezar. */
class FrameReader {
  constructor(src, info, look) {
    Object.assign(this, { src, info, ...look, tail: Promise.resolve(), closed: false, current: null, next: null, samples: null });
  }

  /**
   * El último fotograma que empieza en `t` o antes (el primero, si no lo hay): { frame, turn, mirror, alpha }, un VideoFrame que cierra
   * quien lo pide, los cuartos de vuelta en sentido horario con que se enseña, si luego se refleja y si tiene transparencia.
   */
  at(t) {
    const job = this.tail.then(() => this.seek(t));
    this.tail = job.catch(() => {});
    return job;
  }

  /** Lo mismo como una imagen ya derecha, para quien no la va a pintar en la GPU. */
  async picture(t) {
    const shot = await this.at(t);
    if (!shot || !(shot.turn || shot.mirror)) return shot?.frame ?? null;
    const { frame, turn, mirror } = shot;
    const [w, h] = [frame.displayWidth, frame.displayHeight];
    const canvas = new OffscreenCanvas(...(turn % 2 ? [h, w] : [w, h]));
    const ctx = canvas.getContext("2d");
    ctx.translate(canvas.width / 2, canvas.height / 2);
    if (mirror) ctx.scale(-1, 1);
    ctx.rotate((turn * Math.PI) / 2);
    ctx.drawImage(frame, -w / 2, -h / 2);
    frame.close();
    return canvas.transferToImageBitmap();
  }

  async seek(t) {
    if (this.closed) return null;
    if (!this.samples || t < this.from - 1e-6 || (this.current && t > this.current.timestamp + JUMP && this.next)) await this.open(t);
    while (this.next && (this.next.timestamp <= t + 1e-6 || !this.current)) {
      this.current?.close();
      this.current = this.next;
      this.next = (await this.samples.next()).value ?? null;
    }
    this.from = this.current?.timestamp ?? t;
    if (this.closed || !this.current) return null;
    const { rotation, flip } = this.current;
    let frame = this.current.toVideoFrame();
    let alpha = /A/.test(frame.format ?? "");
    if (alpha && this.opaque) {
      const whole = frame;
      frame = new VideoFrame(whole, { alpha: "discard" });
      whole.close();
      alpha = false;
    }
    return { frame, turn: rotation / 90, mirror: flip, alpha };
  }

  async open(t) {
    this.drop();
    const { video } = await this.info;
    if (!video) throw new Error(`${this.src} has no video track`);
    if (!(await video.canDecode())) throw new Error(`this browser cannot decode ${nameOf(this.src)} (${(await video.getCodecParameterString()) ?? (await video.getInternalCodecId()) ?? "unknown codec"}), so it is not shown: use H.264 to see it here`);
    const { primaries, matrix, transfer } = await video.getColorSpace();
    const hdr = transfer === "pq" || transfer === "hlg";
    if (hdr || primaries === "bt2020" || matrix === "bt2020-ncl") this.warn(`${nameOf(this.src)} ${hdr ? "is HDR" : "has BT.2020 colors"}: the browser converts its colors in its own way, so they are not exactly the ones of the render`);
    // Quien junta la transparencia, que llega como otro vídeo, necesita los fotogramas en la memoria.
    const how = (await video.canBeTransparent()) ? { hardwareAcceleration: "prefer-software" } : {};
    this.samples = new VideoSampleSink(video, how).samples(Math.max(await video.getFirstTimestamp(), t));
    this.next = (await this.samples.next()).value ?? null;
  }

  drop() {
    this.current?.close();
    this.next?.close();
    this.samples?.return();
    Object.assign(this, { current: null, next: null, samples: null });
  }

  close() {
    this.closed = true;
    this.tail = this.tail.then(() => this.drop());
  }
}

/** Decodifica una pista de audio a la frecuencia del contexto. Lo que empieza tarde en el archivo conserva su hueco. */
async function readSound(src, track, duration, context) {
  if (!(await track.canDecode())) throw new Error(`this browser cannot decode the sound of ${src} (${await track.getCodecParameterString()})`);
  const { sampleRate, numberOfChannels } = track;
  const out = context.createBuffer(Math.min(2, numberOfChannels), Math.max(1, Math.ceil(duration * sampleRate)), sampleRate);
  await fillSamples(track, Array.from({ length: out.numberOfChannels }, (_, c) => out.getChannelData(c)));
  return out;
}

/** Escribe en `waves`, un Float32Array por canal, las muestras de una pista desde el segundo `from`. `channels`: qué canales son. */
export async function fillSamples(track, waves, { from = 0, channels = waves.map((_, c) => c) } = {}) {
  const { sampleRate } = track;
  const { length } = waves[0];
  for await (const { buffer, timestamp } of new AudioBufferSink(track).buffers(from, from + length / sampleRate)) {
    const at = Math.round((timestamp - from) * sampleRate);
    const room = length - Math.max(0, at);
    if (room <= 0) continue;
    channels.forEach((c, i) => {
      const heard = buffer.getChannelData(c).subarray(Math.max(0, -at));
      waves[i].set(heard.length > room ? heard.subarray(0, room) : heard, Math.max(0, at));
    });
  }
}
