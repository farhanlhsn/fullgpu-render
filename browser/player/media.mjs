// Vídeos y audios en el navegador con mediabunny (demultiplexado por rangos HTTP) y WebCodecs. Cada fotograma sale por su
// instante, no por un <video> que va a su aire: el que se ve es el mismo que pondría el motor.
import { ALL_FORMATS, AudioBufferSink, Input, UrlSource, VideoSampleSink } from "mediabunny";

/** Un salto hacia delante mayor que esto (s) busca el fotograma clave en vez de decodificar todo lo de en medio. */
const JUMP = 2;
/** Lo que puede separar (s) el momento que toca del último que dio un lector para que siga siendo el mismo plano a otra velocidad. */
const NEAR = 1;
/** Hacia atrás se decodifica de golpe este trozo (s) y se guardan sus últimos fotogramas: volver a abrir en cada uno sería mucho más. */
const BACK = { seconds: 0.5, frames: 16 };
/** Cuándo se hacen los fotogramas que le faltan a un vídeo suave: los mismos límites que en native/src/moments.rs. */
const [CLOSE, PAUSE, ENOUGH] = [1 / 64, 0.25, 0.97];

export class Media {
  /** `resolve(src)`: URL de un medio. `warn(mensaje)`: oye lo que no se va a ver como en el vídeo. */
  constructor(resolve, warn = () => {}) {
    Object.assign(this, { resolve, warn, files: new Map(), readers: new Map(), sounds: new Map(), made: 0 });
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

  /**
   * Los lectores de los vídeos de un fotograma, `shots`: { key, src, t, opaque, step, slack }, con el segundo de la fuente que se ve y sin su
   * transparencia si es `opaque`. `step`, si es suave: los segundos de la fuente que pasan por fotograma, o 0 si no se sabe; y `slack` es el
   * margen que se le sumaría a `t` si al final no lo es. `key` es la misma en todos los fotogramas de un plano, o null si no se sabe. El que no tiene lector con
   * su `key` sigue con el que iba cerca: es un vídeo que cambia de velocidad.
   */
  assign(shots) {
    const taken = new Set();
    const out = shots.map(({ key }) => (key != null && this.readers.get(key)) || null);
    out.forEach((r) => taken.add(r));
    return shots.map(({ key, src, t, opaque = false, step = null, slack = 0 }, i) => {
      let reader = out[i];
      if (!reader) {
        const close = [...this.readers.values()].filter((r) => !taken.has(r) && r.src === src && r.opaque === opaque && r.step === step && Math.abs(r.last - t) <= NEAR);
        [reader] = close.sort((a, b) => Math.abs(a.last - t) - Math.abs(b.last - t));
        if (reader) this.readers.delete(reader.key);
        reader ??= new FrameReader(src, this.info(src), { opaque, step, margin: slack, warn: this.warn });
        reader.key = key ?? this.made++;
        this.readers.set(reader.key, reader);
        taken.add(reader);
      }
      return Object.assign(reader, { last: t, used: performance.now() });
    });
  }

  /** Cierra los lectores que llevan `ms` sin usarse: cada uno tiene abierto un decodificador. */
  tidy(ms) {
    const now = performance.now();
    for (const [key, reader] of this.readers) {
      if (now - reader.used <= ms) continue;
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
    this.tidy(-1);
    this.files.clear();
    this.sounds.clear();
  }
}

/** Suelta lo que da un lector. */
export function closeShot({ frame, between }) {
  frame.close();
  between?.next.close();
}

/** Cómo se llama un archivo en los avisos. */
const nameOf = (src) => (/^[a-z][\w+.-]*:/i.test(src) ? src.replace(/[?#].*$/s, "").split("/").at(-1) : src);

/** Fotogramas de un vídeo por su instante. Pedidos en orden, hacia delante o hacia atrás, se decodifican una vez o poco más. */
class FrameReader {
  constructor(src, info, look) {
    Object.assign(this, { src, info, ...look, tail: Promise.resolve(), closed: false, current: null, next: null, samples: null, kept: [], back: false });
  }

  /**
   * El último fotograma que ya ha empezado en `t` (el primero, si no lo hay), como en el motor (source.mjs): { frame, turn, mirror, alpha }, un VideoFrame que cierra
   * quien lo pide, los cuartos de vuelta en sentido horario con que se enseña, si luego se refleja y si tiene transparencia. En uno suave
   * puede llevar además `between` (tween() en gpu.mjs), con otro VideoFrame que cerrar.
   */
  at(t) {
    const job = this.tail.then(() => this.seek(t)).then((found) => (found ? this.between(t, ...found) : null));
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

  /** Lo que se ve en `t`, si `now` es el fotograma que ya ha empezado y `after` el siguiente: es `between()` de moments.rs. */
  async between(t, now, after) {
    if (this.step == null || !after) return this.shot(now);
    if (!(await this.lacking())) return this.shot(after.timestamp <= t + this.margin + this.slack ? after : now);
    const gap = after.timestamp - now.timestamp;
    const toward = (t - now.timestamp) / gap;
    const close = Math.max(CLOSE, this.slack / gap);
    if (toward > 1 - close) return this.shot(after);
    if (toward < close || gap > PAUSE) return this.shot(now);
    const [shot, next] = [await this.shot(now), await this.shot(after)];
    if (shot && next) return { ...shot, between: { next: next.frame, toward, ids: [now.timestamp, after.timestamp], reader: this } };
    (shot ?? next)?.frame.close();
    return null;
  }

  /** Si la fuente no da un fotograma nuevo para cada uno que se ve. */
  async lacking() {
    if (!this.step) return true;
    this.pace ??= (await (await this.info).video.computePacketStats(200)).averagePacketRate;
    return this.pace * this.step < ENOUGH;
  }

  /** Lo que da seek(): de los guardados, el que ya ha empezado en `t` y el siguiente. */
  held(t) {
    const i = Math.max(0, this.kept.findLastIndex((s) => s.timestamp <= t + 1e-6));
    return [this.kept[i], this.kept[i + 1]];
  }

  /** El fotograma que ya ha empezado en `t` y el siguiente, si lo hay; null si no hay ninguno. */
  async seek(t) {
    if (this.closed) return null;
    t += this.slack ??= await this.rounding();
    if (this.kept.length && t >= this.kept[0].timestamp && t <= this.top) return this.held(t);
    const back = t < this.from - 1e-6;
    // Un paso atrás puede ser alguien que busca un sitio; dos seguidos, un vídeo que va hacia atrás.
    if (back && this.back && this.from - t < NEAR) return this.rewind(t);
    this.back = back;
    if (!this.samples || back || (this.current && t > this.current.timestamp + JUMP && this.next)) await this.open(t);
    while (this.next && (this.next.timestamp <= t + 1e-6 || !this.current)) {
      this.current?.close();
      this.current = this.next;
      this.next = (await this.samples.next()).value ?? null;
    }
    this.from = this.current?.timestamp ?? t;
    return this.current ? [this.current, this.next] : null;
  }

  /** Lo que da at() de un fotograma decodificado. */
  async shot(sample) {
    if (this.closed) return null;
    const { rotation, flip } = sample;
    let frame = sample.toVideoFrame();
    let alpha = /A/.test(frame.format ?? "");
    if (alpha && this.space) frame = await recolored(frame, this.space);
    if (alpha && this.opaque) {
      const whole = frame;
      frame = new VideoFrame(whole, { alpha: "discard" });
      whole.close();
      alpha = false;
    }
    return { frame, turn: rotation / 90, mirror: flip, alpha };
  }

  /** Lo que se desvía un fotograma puntual por el redondeo de los tiempos del archivo (timing() en source.mjs). */
  async rounding() {
    const tick = 1 / ((await this.info).video?.timeResolution ?? Infinity);
    return (tick > 0.002 ? 0 : tick > 0.0005 ? tick : tick * 0.6) + 1e-6;
  }

  /** Decodifica lo que hay justo antes de `t`, que es lo siguiente que se pedirá, y lo guarda. */
  async rewind(t) {
    // De uno suave hace falta además el siguiente, que como mucho es el último que se vio.
    const samples = await this.open(t - BACK.seconds, (this.step == null ? t : this.from) + 1e-6, true);
    for await (const sample of samples) {
      this.kept.push(sample);
      if (this.kept.length > BACK.frames) this.kept.shift().close();
    }
    this.samples = null;
    [this.top, this.from] = [t, this.kept[0]?.timestamp ?? t];
    return this.kept.length ? this.held(t) : null;
  }

  /** Empieza a leer en el segundo `t`. `held`: se van a guardar muchos fotogramas, y los del decodificador de la GPU son pocos. */
  async open(t, until, held = false) {
    this.drop();
    const { video } = await this.info;
    if (!video) throw new Error(`${this.src} has no video track`);
    if (!(await video.canDecode())) throw new Error(`this browser cannot decode ${nameOf(this.src)} (${(await video.getCodecParameterString()) ?? (await video.getInternalCodecId()) ?? "unknown codec"}), so it is not shown: use H.264 to see it here`);
    const { primaries, matrix, transfer, fullRange } = await video.getColorSpace();
    this.space = matrix === "smpte170m" || matrix === "bt470bg" ? { matrix, primaries: "bt709", transfer: "bt709", fullRange: !!fullRange } : null;
    if (this.space) {
      // Chrome convertiría además los primarios, que aquí se dejan como están (en H.264 manda lo que dice el propio vídeo).
      const config = { ...(await video.getDecoderConfig()), colorSpace: this.space };
      video.getDecoderConfig = async () => config;
    }
    const hdr = transfer === "pq" || transfer === "hlg";
    if (hdr || primaries === "bt2020" || matrix === "bt2020-ncl") this.warn(`${nameOf(this.src)} ${hdr ? "is HDR" : "has BT.2020 colors"}: the browser converts its colors in its own way, so they are not exactly the ones of the render`);
    // Quien junta la transparencia, que llega como otro vídeo, necesita los fotogramas en la memoria.
    const how = (await video.canBeTransparent()) || (held && (await video.getCodec()) !== "hevc") ? { hardwareAcceleration: "prefer-software" } : {};
    this.samples = new VideoSampleSink(video, how).samples(Math.max(await video.getFirstTimestamp(), t), until);
    if (!held) this.next = (await this.samples.next()).value ?? null;
    return this.samples;
  }

  drop() {
    this.current?.close();
    this.next?.close();
    this.samples?.return();
    for (const sample of this.kept) sample.close();
    Object.assign(this, { current: null, next: null, samples: null, kept: [] });
  }

  close() {
    this.closed = true;
    this.tail = this.tail.then(() => this.drop());
  }
}

/** Al juntar un fotograma con su transparencia se pierde de qué matriz son sus colores, y el navegador supone BT.709: se le dice. */
async function recolored(frame, colorSpace) {
  const data = new Uint8Array(frame.allocationSize());
  const layout = await frame.copyTo(data);
  const { format, displayWidth, displayHeight, timestamp, visibleRect: { width: codedWidth, height: codedHeight } } = frame;
  frame.close();
  return new VideoFrame(data, { format, codedWidth, codedHeight, displayWidth, displayHeight, timestamp, layout, colorSpace, transfer: [data.buffer] });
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
