// Sonido del reproductor con WebAudio. El reproductor dice, fotograma a fotograma y con algo de antelación, qué suena y a qué
// volumen; aquí cada tramo es una fuente que empieza en su instante exacto, y su volumen va en línea recta de un fotograma al
// siguiente, como en el motor (native/src/audio.rs).
import { stretch } from "./stretch.mjs";

const round = (v) => Math.round(v * 1000) / 1000;

/**
 * Lo que identifica un tramo a lo largo de los fotogramas: el archivo, la velocidad y qué segundo suyo caería en el fotograma 0.
 * `clip` es uno de los de compile({ range: [frame, frame + 1] }).
 */
export const voiceKey = (clip, frame, fps, turn = 0) => [clip.file, clip.rate ?? 1, clip.preservePitch ?? true, round(clip.srcStartSec - (frame / fps + clip.fromSec) * (clip.rate ?? 1)), turn].join("|");

export class Mixer {
  /** `load(src, context)` -> AudioBuffer o null (sin sonido); `onError(error)`: un archivo no se ha podido leer. */
  constructor({ load, onError = () => {}, createContext = () => new AudioContext({ latencyHint: "interactive" }) }) {
    Object.assign(this, { load, onError, createContext, context: null, voices: new Map(), stretched: new Map(), volume: 1, muted: false });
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

  /**
   * Buffer de un tramo a la velocidad `speed` del reproductor, y a cuánto hay que reproducirlo: conservar el tono pide un
   * sonido ya estirado, y lo que cambia de tono es solo ir más deprisa.
   */
  async source(clip, speed) {
    const rate = clip.rate ?? 1;
    const keep = clip.preservePitch ?? true;
    const [slower, playbackRate] = keep ? [rate * speed, 1] : [speed, rate];
    const buffer = await this.load(clip.file, this.context);
    if (!buffer || slower === 1) return buffer && { buffer, playbackRate, slower };
    const key = `${clip.file}|${slower}`;
    if (!this.stretched.has(key)) {
      this.stretched.set(key, (async () => {
        const channels = await stretch(Array.from({ length: buffer.numberOfChannels }, (_, c) => buffer.getChannelData(c)), slower);
        const out = this.context.createBuffer(channels.length, channels[0].length, buffer.sampleRate);
        channels.forEach((data, c) => out.copyToChannel(data, c));
        return out;
      })());
    }
    return { buffer: await this.stretched.get(key), playbackRate, slower };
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
    for (const clip of clips) {
      const key = voiceKey(clip, frame, fps, turn);
      here.add(key);
      const level = clip.volume ?? 1;
      const voice = this.voices.get(key);
      if (!voice) this.start(key, clip, { when: when + clip.fromSec / speed, speed, level });
      else if (voice.level !== level) {
        // La rampa sale del último fotograma que fijó un volumen, no del cambio anterior.
        voice.gain.gain.setValueAtTime(voice.level, Math.max(voice.at, 0));
        voice.gain.gain.linearRampToValueAtTime(level, when);
        voice.level = level;
      }
      const now = this.voices.get(key);
      if (now) now.at = when;
    }
    for (const [key, voice] of this.voices) if (!here.has(key)) this.end(key, voice, when);
  }

  start(key, clip, { when, speed, level }) {
    const gain = this.context.createGain();
    gain.gain.setValueAtTime(level, 0);
    gain.connect(this.master);
    const voice = { gain, level, at: when, node: null, until: Infinity };
    this.voices.set(key, voice);
    this.source(clip, speed).then((source) => {
      if (!source || voice.over) return;
      const { buffer, playbackRate, slower } = source;
      // Si ha tardado en cargar, entra tarde pero en su sitio.
      const late = Math.max(0, this.context.currentTime - when);
      const offset = (clip.srcStartSec + late * (clip.rate ?? 1) * speed) / slower;
      if (offset >= buffer.duration) return;
      voice.node = this.context.createBufferSource();
      voice.node.buffer = buffer;
      voice.node.playbackRate.value = playbackRate;
      voice.node.connect(gain);
      voice.node.start(when + late, Math.max(0, offset));
      if (voice.until < Infinity) voice.node.stop(voice.until);
    }, (e) => this.onError(e));
  }

  end(key, voice, when) {
    this.voices.delete(key);
    voice.over = !voice.node;
    voice.until = when;
    voice.node?.stop(Math.max(when, this.context.currentTime));
  }

  /** Calla todo ya: pausa o salto. */
  stop() {
    for (const [key, voice] of this.voices) {
      this.end(key, voice, 0);
      voice.gain.disconnect();
    }
  }

  async close() {
    this.stop();
    await this.context?.close();
    this.context = null;
  }
}
