// Sonido del reproductor con WebAudio. El reproductor dice, fotograma a fotograma y con algo de antelación, qué suena y a qué
// volumen; aquí cada tramo es una fuente que empieza en su instante exacto, y su volumen va en línea recta de un fotograma al
// siguiente, como en el motor (native/src/audio.rs). Los que cambian de velocidad, o la cambian sin cambiar de tono, se calculan aquí
// trozo a trozo (stretch.mjs), y cada uno se pone justo detrás del anterior.
import { Resampler, stretch } from "./stretch.mjs";

const round = (v) => Math.round(v * 1000) / 1000;

/**
 * Lo que identifica un tramo a lo largo de los fotogramas: el archivo, la velocidad y qué segundo suyo caería en el fotograma 0.
 * `clip` es uno de los de compile({ range: [frame, frame + 1] }).
 */
export const voiceKey = (clip, frame, fps, turn = 0) => [clip.file, clip.rate ?? 1, clip.preservePitch ?? true, round(clip.srcStartSec - (frame / fps + clip.fromSec) * (clip.rate ?? 1)), turn].join("|");

/** Segundo de la fuente con que empieza un tramo, y a qué velocidad va. Si cambia (`times`), las de este fotograma. */
function motion({ times, srcStartSec, rate = 1 }) {
  if (!times) return { from: srcStartSec, rate };
  const [[t0, a], [t1, b]] = [times[0], times.at(-1)];
  return { from: a, rate: (b - a) / (t1 - t0) };
}

/** Lo que puede saltar (s) un sonido de un fotograma al siguiente para que siga siendo el mismo. */
const NEAR = 1;

export class Mixer {
  /** `load(src, context)` -> AudioBuffer o null (sin sonido); `onError(error)`: un archivo no se ha podido leer. */
  constructor({ load, onError = () => {}, createContext = () => new AudioContext({ latencyHint: "interactive" }) }) {
    Object.assign(this, { load, onError, createContext, context: null, voices: new Map(), made: new Map(), ramps: 0, volume: 1, muted: false });
  }

  /** Abre la salida de sonido. Un navegador solo la deja sonar tras un gesto del usuario; hasta entonces no avanza. */
  open() {
    if (!this.context) {
      this.context = this.createContext();
      this.master = this.context.createGain();
      this.master.gain.value = this.level();
      this.master.connect(this.context.destination);
    }
    if (this.context.state === "suspended") this.context.resume()?.catch?.(() => {});
    return this.context;
  }

  get running() {
    return this.context?.state === "running";
  }

  level() {
    return this.muted ? 0 : this.volume;
  }

  set(change) {
    Object.assign(this, change);
    if (this.context) this.master.gain.setTargetAtTime(this.level(), this.context.currentTime, 0.01);
  }

  /** Lo que se saca de un archivo, una vez: `make(buffer)` es de los que tardan. */
  derived(key, make) {
    if (!this.made.has(key)) this.made.set(key, make());
    return this.made.get(key);
  }

  /** ¿Hay que calcular un tramo, o basta con el archivo tal cual? */
  moves({ times, rate = 1, preservePitch = true }, speed) {
    return !!times || (preservePitch && rate * speed !== 1);
  }

  /**
   * De dónde sale un tramo a la velocidad `speed` del reproductor: { buffer, slower }, con el archivo ya `slower` veces más corto si sin
   * conservar el tono hay que ir más deprisa. null si no tiene sonido.
   */
  async source({ file, preservePitch = true, ...clip }, speed) {
    const { context } = this;
    const buffer = await this.load(file, context);
    if (!buffer) return null;
    if (preservePitch) {
      if (buffer.sampleRate === context.sampleRate || !this.moves(clip, speed)) return { buffer, slower: 1 };
      // Los trozos se copian muestra a muestra: han de ir a la frecuencia de la salida.
      return { buffer: await this.derived(`${file}|${context.sampleRate}`, () => resampled(buffer, context.sampleRate)), slower: 1 };
    }
    if (speed === 1) return { buffer, slower: 1 };
    const shorter = await this.derived(`${file}|x${speed}`, async () => {
      const channels = await stretch(channelsOf(buffer), speed);
      return bufferOf(context, channels, buffer.sampleRate);
    });
    return { buffer: shorter, slower: speed };
  }

  /** Va cargando los sonidos de un fotograma. */
  prepare(clips, speed = 1) {
    return Promise.all(clips.map((c) => this.source(c, speed).catch((e) => this.onError(e))));
  }

  /**
   * Lo que suena en un fotograma que se verá en el instante `when` del contexto. Los tramos nuevos empiezan ahí; los que ya no
   * están se callan ahí. Los fotogramas van en orden; `turn` cuenta las vueltas de un bucle.
   */
  frame(clips, { frame, fps, when, speed = 1, turn = 0 }) {
    const here = new Set();
    const say = (voice, clip, level) => {
      if (voice.level !== level) {
        // La rampa sale del último fotograma que fijó un volumen, no del cambio anterior.
        voice.gain.gain.setValueAtTime(voice.level, Math.max(voice.at, 0));
        voice.gain.gain.linearRampToValueAtTime(level, when);
        voice.level = level;
      }
      here.add(voice);
      const { from, rate } = motion(clip);
      Object.assign(voice, { at: when, due: from + rate / fps });
      this.advance(voice, [when, from], [when + 1 / (fps * speed), voice.due]);
    };
    const fresh = clips.filter((clip) => {
      const voice = clip.times ? null : this.voices.get(voiceKey(clip, frame, fps, turn));
      if (voice) say(voice, clip, clip.volume ?? 1);
      return !voice;
    });
    for (const clip of fresh) {
      const [key, level, { from }] = [clip.times ? `ramp|${this.ramps++}` : voiceKey(clip, frame, fps, turn), clip.volume ?? 1, motion(clip)];
      const keep = clip.preservePitch ?? true;
      // El mismo archivo un poco antes o después de donde iba: ha cambiado de velocidad.
      const far = (v) => Math.abs(v.due - from);
      const [last] = [...this.voices.values()].filter((v) => !here.has(v) && v.file === clip.file && v.keep === keep && far(v) < NEAR).sort((a, b) => far(a) - far(b));
      // El inicio de una <Sequence> que empieza en cada fotograma está redondeado a fotogramas: si cuadra, vale por donde iba.
      const now = last && !clip.times && far(last) <= 1 / fps + 1e-9 ? { ...clip, srcStartSec: last.due } : clip;
      if (last?.points) {
        this.voices.delete(last.key);
        this.voices.set((last.key = key), last);
        say(last, now, level);
        continue;
      }
      const moving = !!last || this.moves(clip, speed);
      say(this.start(key, now, { when: when + clip.fromSec / speed, speed, level, moving }), now, level);
    }
    for (const voice of this.voices.values()) if (!here.has(voice)) this.end(voice, when);
  }

  /** Empieza un tramo. `moving`: se calcula aquí; si no, es el archivo tal cual, o más deprisa. */
  start(key, clip, { when, speed, level, moving }) {
    const { context } = this;
    const gain = context.createGain();
    gain.gain.setValueAtTime(level, 0);
    gain.connect(this.master);
    const voice = { key, file: clip.file, keep: clip.preservePitch ?? true, gain, level, at: when, start: when, nodes: new Set(), until: Infinity, points: moving ? [] : null };
    this.voices.set(key, voice);
    this.source(clip, speed).then((source) => {
      if (!source || voice.over || voice.until <= context.currentTime) return;
      const { buffer, slower } = source;
      if (moving) {
        const scale = buffer.sampleRate / context.sampleRate;
        // Muestras de la salida desde el inicio, que cae justo en una, y de la fuente.
        voice.zero = Math.ceil(when * context.sampleRate);
        voice.where = ([t, pos]) => [Math.round(t * context.sampleRate) - voice.zero, (pos / slower) * buffer.sampleRate];
        voice.sound = new Resampler(channelsOf(buffer), { keep: voice.keep, scale });
        return this.advance(voice);
      }
      // Si ha tardado en cargar, entra tarde pero en su sitio.
      const late = Math.max(0, context.currentTime - when);
      const rate = clip.rate ?? 1;
      const offset = (clip.srcStartSec + late * rate * speed) / slower;
      if (offset < buffer.duration) this.put(voice, buffer, when + late, { offset, rate: voice.keep ? 1 : rate });
    }, (e) => this.onError(e));
    return voice;
  }

  /** Hasta dónde se sabe por dónde irá un tramo de los que se calculan aquí: puntos [instante, segundo de la fuente]. */
  advance(voice, ...points) {
    const { points: known, sound } = voice;
    if (!known) return;
    // El primero es el final previsto del fotograma anterior.
    if (points.length && known.length && known.at(-1)[0] >= points[0][0] - 1e-6) known.pop();
    known.push(...points);
    if (!sound) return;
    const { sampleRate, currentTime } = this.context;
    for (const p of known.splice(0)) {
      const [at, pos] = voice.where(p);
      if (sound.points.length && sound.points.at(-1)[0] >= at) sound.points.pop();
      sound.point(at, pos);
    }
    const [until] = sound.points.at(-1);
    // Lo que ya ha pasado mientras cargaba no se calcula.
    const part = sound.run(until, Math.max(sound.done, Math.ceil(currentTime * sampleRate) - voice.zero));
    if (part) this.put(voice, bufferOf(this.context, part.channels, sampleRate), (voice.zero + part.at) / sampleRate);
  }

  /** Pone un trozo de sonido en el instante `when`. */
  put(voice, buffer, when, { offset = 0, rate = 1 } = {}) {
    const node = this.context.createBufferSource();
    node.buffer = buffer;
    node.playbackRate.value = rate;
    node.connect(voice.gain);
    node.onended = () => voice.nodes.delete(node);
    node.start(when, Math.max(0, offset));
    if (voice.until < Infinity) node.stop(voice.until);
    voice.nodes.add(node);
  }

  end(voice, when) {
    this.voices.delete(voice.key);
    voice.until = when;
    for (const node of voice.nodes) node.stop(Math.max(when, this.context.currentTime));
  }

  /** Calla todo ya: pausa o salto. */
  stop() {
    for (const voice of [...this.voices.values()]) {
      voice.over = true;
      this.end(voice, 0);
      voice.gain.disconnect();
    }
  }

  async close() {
    this.stop();
    await this.context?.close();
    this.context = null;
  }
}

const channelsOf = (buffer) => Array.from({ length: buffer.numberOfChannels }, (_, c) => buffer.getChannelData(c));

function bufferOf(context, channels, sampleRate) {
  const out = context.createBuffer(channels.length, channels[0].length, sampleRate);
  channels.forEach((data, c) => out.copyToChannel(data, c));
  return out;
}

/** Un sonido a otra frecuencia, con el filtro del navegador. */
async function resampled(buffer, rate) {
  const context = new OfflineAudioContext(buffer.numberOfChannels, Math.max(1, Math.round(buffer.duration * rate)), rate);
  const node = context.createBufferSource();
  node.buffer = buffer;
  node.connect(context.destination);
  node.start();
  return context.startRendering();
}
