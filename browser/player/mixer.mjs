// Sonido del reproductor con WebAudio. El reproductor dice, fotograma a fotograma y con algo de antelación, qué suena y a qué
// volumen; aquí cada tramo es una fuente que empieza en su instante exacto, y su volumen va en línea recta de un fotograma al
// siguiente, como en el motor (native/src/audio.rs). Los que cambian de velocidad, o la cambian sin cambiar de tono, se calculan aquí
// trozo a trozo (stretch.mjs), y cada uno se pone justo detrás del anterior. También los que llevan efectos (treatment.mjs).
import { treated } from "../../sdk/sound.mjs";
import { Chain, loudnessOf, noiseOf, twoOf } from "./dsp.mjs";
import { Resampler, stretch } from "./stretch.mjs";
import { Ducker, levelAt, levelsOf, Line } from "./treatment.mjs";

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

/** Lo que tienen que tener igual dos tramos para pasar juntos por sus efectos. */
const treatmentOf = ({ denoise, loudness, effects, duck }) => JSON.stringify([denoise, loudness, effects, duck]);
export class Mixer {
  /** `load(src, context)` -> AudioBuffer o null (sin sonido); `onError(error)`: un archivo no se ha podido leer. */
  constructor({ load, onError = () => {}, createContext = () => new AudioContext({ latencyHint: "interactive" }) }) {
    Object.assign(this, { load, onError, createContext, context: null, voices: new Map(), made: new Map(), known: new Map(), lines: new Set(), duckers: new Map(), turn: 0, ramps: 0, volume: 1, muted: false });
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
  moves({ times, rate = 1, preservePitch = true, ...clip }, speed) {
    return !!times || (preservePitch && rate * speed !== 1) || treated(clip);
  }

  /**
   * De dónde sale un tramo a la velocidad `speed` del reproductor: { buffer, slower }, con el archivo ya `slower` veces más corto si sin
   * conservar el tono hay que ir más deprisa. null si no tiene sonido.
   */
  async source({ file, preservePitch = true, ...clip }, speed) {
    const { context } = this;
    const buffer = await this.load(file, context);
    if (!buffer) return null;
    if (preservePitch || (treated(clip) && speed === 1)) {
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

  /** Lo que hay que saber de un archivo entero para sus efectos: { gain, noise }. Tarda, y se queda guardado. */
  studied({ file, loudness, denoise }) {
    return this.derived(`${file}|${loudness ?? ""}|${denoise != null}`, async () => {
      const source = await this.source({ file, effects: [] }, 1); // a la frecuencia de la salida
      if (!source) return {};
      const two = twoOf(channelsOf(source.buffer));
      const { sampleRate } = source.buffer;
      const is = loudness == null ? null : await this.derived(`${file}|loudness`, () => loudnessOf(two, sampleRate));
      return { gain: is == null ? 0 : loudness - is, noise: denoise == null ? null : await this.derived(`${file}|noise`, () => noiseOf(two, sampleRate)) };
    });
  }

  /** Lo fuerte que suena cada momento de un archivo, en `known`: lo necesitan los que bajan mientras suena. */
  levels(file) {
    return this.derived(`${file}|levels`, async () => {
      const buffer = await this.load(file, this.context);
      if (buffer) this.known.set(`${file}|levels`, levelsOf(channelsOf(buffer), buffer.sampleRate));
    });
  }

  /** Va cargando los sonidos de un fotograma. */
  prepare(clips, speed = 1) {
    const ducks = clips.some((c) => c.duck);
    const jobs = clips.flatMap((c) => [this.source(c, speed), treated(c) && this.studied(c), ducks && this.levels(c.file)]);
    return Promise.all(jobs.filter(Boolean).map((job) => job.catch((e) => this.onError(e))));
  }

  /** La cadena de efectos de un tramo, desde cero. */
  async chain(clip) {
    const { gain, noise } = await this.studied(clip);
    // Como una cinta, el ruido cambia de tono con lo demás.
    const speed = (clip.preservePitch ?? true) || clip.times ? 1 : (clip.rate ?? 1);
    return new Chain({ noise: noise && (speed === 1 ? noise : noise.map((_, k) => noise[Math.round(k / speed)] ?? 0)), denoise: clip.denoise, gain, effects: clip.effects, rate: this.context.sampleRate });
  }

  /** Por dónde sale un tramo: por el volumen general o, si tiene `duck`, antes por lo que lo baja. */
  exit({ duck }) {
    if (!duck) return this.master;
    const key = JSON.stringify(duck);
    if (!this.duckers.has(key)) {
      const node = this.context.createGain();
      node.connect(this.master);
      this.duckers.set(key, { key, node, ducker: new Ducker(duck, node.gain) });
    }
    return this.duckers.get(key).node;
  }

  /** Baja a los que tienen `duck` según lo que suena en este fotograma, de `from` a `to`. */
  duck(clips, from, to, speed) {
    for (const { key, ducker } of this.duckers.values()) {
      const { under } = ducker.duck;
      let late = 0;
      const counts = ({ file, duck }) => (under ? under.includes(file) && JSON.stringify(duck) !== key : !duck);
      const sounds = clips.filter(counts).map((c) => {
        const start = from + c.fromSec / speed; // puede que aún no haya empezado
        const at = motion(c);
        const levels = this.known.get(`${c.file}|levels`);
        const volume = (c.volume ?? 1) ** 2;
        const end = start + c.durationSec / speed;
        if (!treated(c)) return { start, end, power: (t) => volume * levelAt(levels, at.from + (t - start) * at.rate * speed) };
        // Lo que sale de sus efectos, que va algo por detrás.
        const treatment = treatmentOf(c);
        const line = [...this.voices.values()].find((v) => v.file === c.file && v.treatment === treatment)?.line;
        late = Math.max(late, (line?.chain?.latency ?? 0) / this.context.sampleRate);
        return { start, end, power: (t) => volume * (line?.power(t) ?? 0) };
      });
      // Lo que resuena de los que ya han acabado.
      for (const line of this.lines) if (line.finished && !line.over && counts(line.clip)) sounds.push({ start: from, end: to, power: (t) => line.voice.level ** 2 * (line.power(t) ?? 0) });
      const power = (t) => sounds.reduce((sum, s) => (t >= s.start - 1e-4 && t < s.end - 1e-4 ? sum + s.power(t) : sum), 0);
      ducker.frame(from, to, power, { now: this.context.currentTime, sure: to - late });
    }
  }

  /**
   * Lo que suena en un fotograma que se verá en el instante `when` del contexto. Los tramos nuevos empiezan ahí; los que ya no
   * están se callan ahí. Los fotogramas van en orden; `turn` cuenta las vueltas de un bucle.
   */
  frame(clips, { frame, fps, when, speed = 1, turn = 0 }) {
    const here = new Set();
    // En otra vuelta del vídeo no queda nada resonando de la anterior, como en un archivo que se repite.
    if (turn !== this.turn) for (const line of this.lines) this.cut(line, when);
    this.turn = turn;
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
      const treatment = treated(clip) ? treatmentOf(clip) : null;
      const alike = [...this.voices.values()].filter((v) => !here.has(v) && v.file === clip.file && v.keep === keep && v.treatment === treatment);
      // Con efectos no hace falta que sea el mismo para que no se note la unión: basta con que siga por su línea.
      const [last] = alike.filter((v) => far(v) < (treatment ? (2 * Math.max(1, clip.rate ?? 1)) / fps : NEAR)).sort((a, b) => far(a) - far(b));
      // El inicio de una <Sequence> que empieza en cada fotograma está redondeado a fotogramas: si cuadra, vale por donde iba.
      const now = last && !clip.times && far(last) <= 1 / fps + 1e-9 ? { ...clip, srcStartSec: last.due } : clip;
      if (last?.points) {
        this.voices.delete(last.key);
        this.voices.set((last.key = key), last);
        say(last, now, level);
        continue;
      }
      const moving = !!last || this.moves(clip, speed);
      const line = treatment && alike.find((v) => !v.line.over && v.line.voice === v)?.line;
      say(this.start(key, now, { when: when + clip.fromSec / speed, speed, level, moving, treatment, line }), now, level);
    }
    for (const voice of this.voices.values()) if (!here.has(voice)) this.end(voice, when);
    if (this.duckers.size) {
      if (clips.some((c) => c.duck)) for (const c of clips) this.levels(c.file).catch(() => {}); // de lo que no se puede leer ya se avisa
      this.duck(clips, when, when + 1 / (fps * speed), speed);
    }
    for (const line of this.lines) if (line.finished && !line.nodes.size) this.drop(line);
  }

  /** Una línea de efectos nueva para un tramo. */
  line(clip) {
    const { sampleRate } = this.context;
    const line = new Line(clip, { rate: sampleRate, put: (channels, at) => this.put(line, bufferOf(this.context, channels, sampleRate), at / sampleRate) });
    const gain = this.context.createGain();
    gain.connect(this.exit(clip));
    Object.assign(line, { gain, nodes: new Set(), until: Infinity, ready: this.chain(clip).then((chain) => (line.chain = chain)) });
    line.ready.catch(() => {}); // sale en start()
    this.lines.add(line);
    return line;
  }

  /** Calla una línea en el instante `when`, con lo que resuena. */
  cut(line, when) {
    Object.assign(line, { over: true, finished: true, until: when });
    for (const node of line.nodes) node.stop(Math.max(when, this.context.currentTime));
  }

  drop(line) {
    this.lines.delete(line);
    line.gain.disconnect();
  }

  /** Empieza un tramo. `moving`: se calcula aquí; si no, es el archivo tal cual, o más deprisa. `line`: los efectos por los que ya iba el de antes. */
  start(key, clip, { when, speed, level, moving, treatment = null, line = treatment && this.line(clip) }) {
    const { context } = this;
    const gain = line ? line.gain : context.createGain();
    gain.gain.setValueAtTime(level, line?.voice ? when : 0);
    if (!line) gain.connect(this.exit(clip));
    const voice = { key, file: clip.file, keep: clip.preservePitch ?? true, treatment, line, gain, level, at: when, start: when, nodes: new Set(), until: Infinity, points: moving ? [] : null };
    if (line) line.voice = voice;
    this.voices.set(key, voice);
    Promise.all([this.source(clip, speed), line?.ready]).then(([source]) => {
      if (!source || voice.over || voice.until <= context.currentTime) {
        voice.unheard = true;
        return this.finish(voice);
      }
      const { buffer, slower } = source;
      if (moving) {
        const scale = buffer.sampleRate / context.sampleRate;
        // Muestras de la salida desde el inicio, que cae justo en una, y de la fuente.
        voice.zero = line ? Math.round(when * context.sampleRate) : Math.ceil(when * context.sampleRate);
        voice.where = ([t, pos]) => [Math.round(t * context.sampleRate) - voice.zero, (pos / slower) * buffer.sampleRate];
        // A su velocidad basta con copiarlo.
        const keep = voice.keep && !(line && !clip.times && (clip.rate ?? 1) * speed === 1);
        voice.sound = new Resampler(channelsOf(buffer), { keep, scale });
        this.advance(voice);
        return this.finish(voice);
      }
      // Si ha tardado en cargar, entra tarde pero en su sitio.
      const late = Math.max(0, context.currentTime - when);
      const rate = clip.rate ?? 1;
      const offset = (clip.srcStartSec + late * rate * speed) / slower;
      if (offset < buffer.duration) this.put(voice, buffer, when + late, { offset, rate: voice.keep ? 1 : rate });
    }).catch((e) => this.onError(e));
    return voice;
  }

  /** Si un tramo con efectos ya ha acabado, y ninguno sigue por su línea, deja que suene lo que resuena. */
  finish(voice) {
    const { line, until, sound, unheard } = voice;
    if (!line || line.finished || line.voice !== voice || until === Infinity || !(sound || unheard)) return;
    line.finish(Math.round(until * this.context.sampleRate));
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
    if (!part) return;
    if (voice.line) voice.line.feed(voice.zero + part.at, part.channels);
    else this.put(voice, bufferOf(this.context, part.channels, sampleRate), (voice.zero + part.at) / sampleRate);
  }

  /** Pone un trozo de sonido en el instante `when`. */
  put(voice, buffer, when, { offset = 0, rate = 1 } = {}) {
    const node = this.context.createBufferSource();
    node.buffer = buffer;
    node.playbackRate.value = rate;
    node.connect(voice.gain);
    node.onended = () => voice.nodes.delete(node);
    // Lo que sale de unos efectos puede llegar justo: lo que ya ha pasado se salta.
    const late = voice instanceof Line ? Math.max(0, this.context.currentTime - when) : 0;
    if (late >= buffer.duration) return;
    node.start(when + late, Math.max(0, offset) + late);
    if (voice.until < Infinity) node.stop(voice.until);
    voice.nodes.add(node);
  }

  end(voice, when) {
    this.voices.delete(voice.key);
    voice.until = when;
    for (const node of voice.nodes) node.stop(Math.max(when, this.context.currentTime));
    this.finish(voice);
  }

  /** Calla todo ya: pausa o salto. */
  stop() {
    for (const voice of [...this.voices.values()]) {
      voice.over = true;
      if (voice.line) this.voices.delete(voice.key);
      else {
        this.end(voice, 0);
        voice.gain.disconnect();
      }
    }
    for (const line of this.lines) {
      this.cut(line, 0);
      this.drop(line);
    }
    for (const { node } of this.duckers.values()) node.disconnect();
    this.duckers.clear();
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
