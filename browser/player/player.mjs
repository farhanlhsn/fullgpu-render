// El reproductor sin interfaz: pinta una composición en un canvas con WebGPU, en la GPU de quien la ve. Cada fotograma se compila
// al layout JSON del motor con el mismo sdk/compose.mjs, se preparan sus texturas y sus fotogramas de vídeo, y se pinta con el
// mismo shader. Mientras suena va unos fotogramas por delante; si no llega a tiempo se salta los que ya no toca ver.
import { sizeReader } from "#platform";
import { compile } from "../../sdk/compose.mjs";
import { FontBook } from "../../sdk/fonts.mjs";
import { Bitmaps } from "./bitmaps.mjs";
import { asEntry } from "./compositions.mjs";
import { PageFonts } from "./fonts.mjs";
import { openDevice, Renderer } from "./gpu.mjs";
import { closeShot, Media } from "./media.mjs";
import { Mixer } from "./mixer.mjs";
import { TextEngine } from "./text.mjs";
import { Textures } from "./textures.mjs";
import { Clock, fitSize, frameAfter } from "./timeline.mjs";

/** Segundos que se va por delante, en fotogramas: pocos, que cada uno retiene un fotograma del decodificador. */
const ahead = (fps) => Math.min(8, Math.max(4, Math.ceil(fps * 0.15)));
/** Segundos sin nada que enseñar antes de parar el reloj a esperar. */
const PATIENCE = 0.25;
/** Segundos por delante a los que se mira qué vídeos y sonidos van a hacer falta. */
const SCOUT = 1;
const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));

/** Error que explica por qué no se puede reproducir nada; `code` es "no-webgpu". */
export class UnsupportedError extends Error {
  code = "no-webgpu";
}

/** URL de un medio: las rutas (también las de staticFile) son desde `base`; una URL entera se deja igual. */
export const mediaUrl = (src, base) => (/^([a-z][\w+.-]*:|\/\/)/i.test(src) ? src : new URL(encodeURI(src).replace(/#/g, "%23"), base).href);

export class Player extends EventTarget {
  /**
   * `canvas`: dónde se pinta. `base`: URL desde la que se buscan los medios. `resolution`: "auto" (los px que ocupa el canvas en la
   * pantalla) o cuántas veces el tamaño de la composición.
   */
  constructor(canvas, { base = document.baseURI, resolution = "auto", volume = 1, muted = false, loop = false, playbackRate = 1, initialFrame = 0, inFrame = null, outFrame = null, moveToBeginningWhenEnded = true } = {}) {
    super();
    Object.assign(this, { canvas, base, resolution, loop, playbackRate, inFrame, outFrame, moveToBeginningWhenEnded });
    Object.assign(this, { comp: null, playing: false, frame: initialFrame, run: null, wanted: null, busy: false, box: null, seen: new Set(), durations: new Map(), destroyed: false, scouted: null });
    this.warn = (message) => {
      if (this.seen.has(message)) return;
      this.seen.add(message);
      console.warn(`fullgpu-player: ${message}`);
      this.emit("warning", { message });
    };
    this.text = new TextEngine(document);
    this.media = new Media((src) => mediaUrl(src, this.base), this.warn);
    this.mixer = new Mixer({ load: (src, context) => this.media.sound(src, context), onError: (e) => this.problem(e) });
    this.mixer.set({ volume, muted });
    this.clock = new Clock();
    this.onFonts = () => this.comp && this.refresh();
    this.onVisible = () => this.visibility();
    this.onGesture = () => this.playing && this.sound();
    document.fonts?.addEventListener?.("loadingdone", this.onFonts);
    document.addEventListener("visibilitychange", this.onVisible);
    for (const name of ["pointerdown", "keydown"]) document.addEventListener(name, this.onGesture, { capture: true, passive: true });
  }

  emit(type, detail = {}) {
    this.dispatchEvent(new CustomEvent(type, { detail }));
  }

  /** Un medio que falla se cuenta una vez y el vídeo sigue sin él. */
  problem(error) {
    if (this.destroyed || this.seen.has(`error ${error.message}`)) return;
    this.seen.add(`error ${error.message}`);
    this.emit("error", { error, fatal: false });
  }

  fail(error) {
    if (this.destroyed) return;
    this.pause();
    this.emit("error", { error, fatal: true });
  }

  async openGpu() {
    this.gpu ??= (async () => {
      const device = await openDevice();
      const context = device && this.canvas.getContext("webgpu");
      if (!context) throw new UnsupportedError("This browser cannot play the video: it needs WebGPU");
      // Se lee de él para mezclar con lo que ya hay pintado (mix-blend-mode, backdrop-filter).
      context.configure({ device, format: navigator.gpu.getPreferredCanvasFormat(), alphaMode: "opaque", usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING });
      device.lost.then((info) => {
        // Un driver que se reinicia o un portátil que cambia de GPU: se vuelve a empezar con la que haya.
        if (this.destroyed || info.reason === "destroyed") return;
        this.gpu = null;
        this.warn(`the GPU was lost (${info.message || "no reason given"}): starting again`);
        this.refresh();
      });
      const renderer = new Renderer(device, { warn: this.warn, onError: (e) => this.problem(e) });
      const textures = new Textures({ renderer, text: this.text, document, resolve: (src) => mediaUrl(src, this.base), onError: (e) => this.problem(e) });
      return { device, context, renderer, textures, bitmaps: new Bitmaps(renderer) };
    })();
    return this.gpu;
  }

  /** Pone una composición (del SDK, o una entrada de compositions.mjs) y enseña su fotograma actual. */
  async load(composition, { props = {}, base } = {}) {
    const entry = asEntry(composition);
    if (!entry) throw new Error("the player needs a composition: the result of composition(...) or one made by `fullgpu bundle`");
    this.pause();
    this.base = base ?? entry.base ?? this.base;
    if (entry !== this.entry) this.fonts = new PageFonts(document, { text: this.text, warn: this.warn });
    Object.assign(this, { entry, props });
    await this.open();
  }

  async open() {
    const { entry, props, fonts } = this;
    const { measure, measureNow, fontsNow } = fonts;
    const sourceSize = sizeReader(this.base, (src) => this.media.size(src).catch(() => null));
    // density: colocada siempre como en un vídeo de su tamaño, que cambiar el de la página no mueva nada.
    let comp = await entry.open({ density: 1, props, measure, measureNow, fontsNow, mediaRoot: this.base, warn: this.warn, sourceDuration: (src) => this.duration(src), sourceSize });
    if (entry !== this.entry || props !== this.props || this.destroyed) return comp.close?.();
    if (comp.fonts && !comp.fonts.wrap) {
      // Una del SDK trae una lista; el mismo FontBook para todos sus fotogramas.
      const book = new FontBook({ mediaRoot: this.base, warn: this.warn });
      comp.fonts.forEach((f) => book.add(f));
      comp = { ...comp, fonts: book, measure: book.wrap(measure) };
    }
    this.closeComposition();
    if (this.drawnFonts !== fonts) this.drawnFonts?.close();
    Object.assign(this, { comp, drawnFonts: fonts, measure: comp.measure ?? measure, sizeOf: sourceSize });
    this.frame = clamp(this.frame, this.first, this.last);
    const { width, height, fps, durationInFrames } = comp;
    this.emit("loadedmetadata", { width, height, fps, durationInFrames });
    await this.show(this.frame);
    // Con el vídeo parado se adelanta el primer segundo, para que arranque sin esperas.
    for (const ahead of [1, Math.round(SCOUT * fps)]) this.scout(this.where(ahead, this.frame), () => this.comp === comp);
  }

  closeComposition() {
    this.comp?.close?.();
    this.closeScouted();
  }

  closeScouted() {
    if (this.scouted !== this.comp) this.scouted?.close?.();
    this.scouted = null;
  }

  /** Otras props para la misma composición, sin mover el fotograma. */
  async setProps(props) {
    this.props = props;
    if (this.entry) await this.reopen();
  }

  /** Vuelve a medir y a pintar: han cambiado las fuentes, la GPU o las props. */
  refresh() {
    this.text.clear();
    this.fonts?.installed.clear();
    this.gpu?.then(({ textures }) => textures.clearTexts(), () => {});
    this.reopen().catch((e) => this.fail(e));
  }

  async reopen() {
    const { playing } = this;
    if (playing) this.halt();
    await this.open();
    if (playing && this.playing) this.begin(this.frame);
  }

  /** Segundos de un archivo. Quien pregunta es un componente, que no puede esperar: se lanza la espera, como hace Suspense. */
  duration(src) {
    if (this.durations.has(src)) return this.durations.get(src);
    throw this.media.info(src).then(({ duration }) => this.durations.set(src, duration), (e) => {
      this.durations.set(src, null);
      this.problem(e);
    });
  }

  get first() {
    return clamp(this.inFrame ?? 0, 0, this.comp.durationInFrames - 1);
  }

  get last() {
    return clamp(this.outFrame ?? this.comp.durationInFrames - 1, this.first, this.comp.durationInFrames - 1);
  }

  // ---------- Un fotograma ----------

  size(max) {
    const { width, height } = this.comp;
    if (this.resolution !== "auto") return fitSize(this.comp, { width: width * this.resolution, height: height * this.resolution }, { max });
    return fitSize(this.comp, this.box ?? { width: this.canvas.clientWidth, height: this.canvas.clientHeight }, { ratio: globalThis.devicePixelRatio ?? 1, max });
  }

  /** Layout de un solo fotograma al tamaño pedido. `bitmaps`: dónde dejar lo que pintan sus lienzos; null si no hace falta pintarlos. */
  async compile(frame, { width, height, scale }, bitmaps, comp = this.comp) {
    for (;;) {
      try {
        return await compile(comp, { scale, size: { width, height }, range: [frame, frame + 1], probe: (src) => this.probe(src), sizeOf: this.sizeOf, measure: this.measure, warn: this.warn, bitmaps, snapshot: this.snapshot });
      } catch (e) {
        if (typeof e?.then !== "function") throw e;
        await e;
      }
    }
  }

  /** Tamaño de un vídeo. El que no se puede leer se cuenta una vez y su sitio se queda vacío. */
  probe(src) {
    return this.media.size(src).catch((e) => {
      this.problem(e);
      return { w: 16, h: 9 };
    });
  }

  /** Todo lo que hace falta para pintar un fotograma. Hay que pasarlo por present() o por discard(). */
  async prepare(frame, turn = 0) {
    return this.complete(await this.outline(frame, turn));
  }

  /** Lo primero de prepare(): su layout y lo que suena, sin cargar aún nada de lo que se ve. */
  async outline(frame, turn) {
    const { renderer, bitmaps } = await this.openGpu();
    const size = this.size(renderer.maxSide);
    const painted = bitmaps.frame();
    const layout = await this.compile(frame, size, painted);
    const clips = (layout.audio?.clips ?? []).map((c) => ({ file: layout.audio.file, ...c }));
    return { frame, turn, size, layout, clips, painted };
  }

  /** Lo que le falta a lo que da outline(). */
  async complete(packet) {
    const { layout, frame, turn, size } = packet;
    return Object.assign(packet, await this.gather(layout, { frame, turn, scale: size.scale }));
  }

  /** Los textos, las imágenes y los vídeos de un layout de un fotograma: { textures, videos }. */
  async gather(layout, { frame, turn, scale }) {
    const { textures } = await this.openGpu();
    const { fps } = this.comp;
    const videos = new Map();
    // De los que cambian de velocidad (`times`) no se sabe de dónde vienen: ver assign().
    const readers = this.media.assign(layout.streams.map(({ file, rate, srcStartSec, times, opaque, smooth, slack = 0 }) => {
      const start = Math.round((srcStartSec - (frame / fps) * rate) * 1000);
      return { key: times ? null : [file, rate, start, opaque, smooth, turn].join("|"), src: file, t: srcStartSec, opaque, ...(smooth && { step: times ? 0 : rate / fps, slack }) };
    }));
    const loads = layout.streams.map(async (s, i) => {
      try {
        const shot = await readers[i].at(s.srcStartSec);
        if (shot) videos.set(s.id, { ...shot, width: shot.frame.displayWidth, height: shot.frame.displayHeight });
      } catch (e) {
        this.problem(e);
      }
    });
    const [resolved] = await Promise.all([textures.prepare(layout, scale, this.drawnFonts), ...loads]);
    return { textures: resolved, videos };
  }

  /** El `snapshot` de compile(): HTML ya pintado para un shader del proyecto. Lo pinta el mismo Renderer, en un lienzo aparte. */
  snapshot = {
    store: async () => {
      const own = (await this.openGpu()).bitmaps.frame();
      return { ...own, dispose: own.release };
    },
    take: async (layout, { frame, width, height, bitmaps }) => {
      const { width: w, height: h, background, scale = 1 } = layout.scene;
      const { textures, videos } = await this.gather(layout, { frame, turn: "shot", scale });
      try {
        const { device, renderer } = await this.openGpu();
        if (this.camera?.device !== device) this.camera = { device, context: new OffscreenCanvas(w, h).getContext("webgpu") };
        const { context } = this.camera;
        if (context.canvas.width !== w || context.canvas.height !== h) Object.assign(context.canvas, { width: w, height: h });
        context.configure({ device, format: "rgba8unorm", alphaMode: "premultiplied", usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING });
        renderer.render(layout.frames[0].draws, { width: w, height: h, background, target: context.getCurrentTexture(), textures: { ...textures, video: (id) => videos.get(id) } });
        // Lo de un lienzo de WebGPU dura lo que esta tarea: se copia ya, a uno que cualquier shader puede leer.
        const source = Object.assign(document.createElement("canvas"), { width, height });
        source.getContext("2d").drawImage(context.canvas, 0, 0);
        return { source, width, height };
      } finally {
        for (const shot of videos.values()) closeShot(shot);
        bitmaps.dispose();
      }
    },
  };

  async present(packet) {
    const { context, renderer, textures, bitmaps } = await this.openGpu();
    const { width, height } = packet.size;
    if (this.canvas.width !== width || this.canvas.height !== height) Object.assign(this.canvas, { width, height });
    renderer.render(packet.layout.frames[0].draws, {
      width, height,
      background: packet.layout.scene.background,
      target: context.getCurrentTexture(),
      textures: { ...packet.textures, video: (id) => packet.videos.get(id) },
    });
    this.discard(packet);
    textures.trim(16);
    if (++this.painted % 60 === 0) for (const part of [renderer, bitmaps]) part.trim();
    this.frame = packet.frame;
    this.emit("frameupdate", { frame: packet.frame });
    if (performance.now() - (this.told ?? 0) > 250 || !this.run) {
      this.told = performance.now();
      this.emit("timeupdate", { frame: packet.frame });
    }
  }

  painted = 0;

  discard(packet) {
    for (const shot of packet.videos?.values() ?? []) closeShot(shot);
    packet.videos?.clear();
    packet.painted.release();
  }

  /** Enseña un fotograma con el vídeo parado. Si se piden varios seguidos (al arrastrar la barra), solo el último. */
  async show(frame) {
    this.wanted = frame;
    if (this.busy) return this.busy;
    this.busy = (async () => {
      while (this.wanted != null && !this.destroyed && !this.run) {
        const next = this.wanted;
        this.wanted = null;
        const packet = await this.prepare(next);
        if (this.run || this.destroyed) this.discard(packet);
        else await this.present(packet);
      }
    })();
    try {
      await this.busy;
    } catch (e) {
      if (!this.destroyed) throw e;
    } finally {
      this.busy = null;
    }
  }

  /** El canvas ocupa otra caja: { width, height } en px de CSS. */
  resize(box) {
    this.box = box;
    if (!this.comp || this.run || !this.gpu) return;
    this.gpu.then(({ renderer }) => {
      const { width, height } = this.size(renderer.maxSide);
      if (width !== this.canvas.width || height !== this.canvas.height) return this.show(this.frame);
    }).catch((e) => this.fail(e));
  }

  // ---------- Reproducción ----------

  play() {
    if (this.playing || !this.comp) return;
    this.playing = true;
    this.sound();
    this.emit("play");
    this.started = this.frame >= this.last ? this.first : this.frame;
    this.begin(this.started);
  }

  pause() {
    if (!this.playing) return;
    this.playing = false;
    this.halt();
    this.emit("pause");
  }

  toggle() {
    if (this.playing) this.pause();
    else this.play();
  }

  /** Abre el sonido si el navegador lo deja: sin un gesto de quien lo ve, el vídeo empieza en silencio y suena al primero. */
  sound() {
    if (globalThis.navigator?.userActivation?.hasBeenActive ?? true) this.mixer.open();
  }

  seekTo(frame) {
    if (!this.comp) {
      this.frame = Math.max(0, Math.round(frame));
      return;
    }
    this.frame = clamp(Math.round(frame), this.first, this.last);
    this.emit("seeked", { frame: this.frame });
    if (this.playing) {
      this.halt();
      this.begin(this.frame);
    } else this.show(this.frame).catch((e) => this.fail(e));
  }

  begin(start) {
    if (document.hidden) return; // sigue al volver (ver visibility)
    const run = { start, queue: [], coming: [], loading: null, next: 0, shown: -1, zero: null, audio: null, latency: 0, scheduled: -1, waiting: false, since: performance.now(), cost: 0 };
    this.run = run;
    this.fill(run);
    const tick = () => {
      if (this.run !== run) return;
      this.step(run).catch((e) => this.fail(e));
      if (this.run === run) requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
  }

  /** Para el reloj y suelta lo preparado; `playing` no cambia. */
  halt() {
    const { run } = this;
    this.run = null;
    this.mixer.stop();
    for (const packet of run ? [...run.queue, ...run.coming] : []) this.discard(packet); // el que se está cargando, al acabar
  }

  /** Instante del reloj del reproductor. Con sonido, manda el del sonido. */
  time(run) {
    if (!this.mixer.running) return this.clock.time();
    const { currentTime, outputLatency = 0 } = this.mixer.context;
    if (run.audio == null) {
      run.audio = currentTime - this.clock.time();
      run.latency = Math.min(0.3, outputLatency);
    }
    return this.clock.time(currentTime - run.audio);
  }

  /** Fotogramas desde el principio de la vuelta que ya tocaría haber visto, o -1 si aún no ha arrancado. */
  due(run) {
    if (run.zero == null) return -1;
    return Math.floor((this.time(run) - run.latency - run.zero) * this.comp.fps * this.playbackRate + 1e-3);
  }

  where(step, start) {
    return frameAfter(step, { start, first: this.first, last: this.last, loop: this.loop });
  }

  /**
   * Prepara los próximos fotogramas, uno detrás de otro. La imagen se enseña `latency` más tarde de lo que se manda el sonido, para que
   * coincidan: con unos auriculares inalámbricos son muchos fotogramas, y de los más lejanos solo se calcula lo que suena (`coming`).
   */
  async fill(run) {
    if (run.filling) return;
    run.filling = true;
    const rate = this.comp.fps * this.playbackRate;
    try {
      while (this.run === run) {
        const due = this.due(run);
        const t = performance.now();
        if (run.coming.length && run.queue.length < ahead(rate)) {
          // De los que ya han pasado solo interesa el último.
          while (run.coming.length > 1 && run.coming[0].step <= due) this.discard(run.coming.shift());
          const packet = (run.loading = run.coming.shift());
          await this.complete(packet);
          run.loading = null;
          if (this.run !== run) return this.discard(packet);
          run.cost = run.cost * 0.7 + (packet.cost + performance.now() - t) * 0.3;
          run.queue.push(packet);
          continue;
        }
        if (run.queue.length + run.coming.length >= ahead(rate) + Math.ceil(run.latency * rate)) break;
        // Si se ha quedado atrás, sigue por donde calcula que irá el reloj cuando acabe.
        if (run.next <= due) run.next = due + Math.min(ahead(this.comp.fps), Math.ceil((run.cost / 1000) * rate));
        const step = run.next;
        const at = this.where(step, run.start);
        if (!at) break;
        const packet = await this.outline(at.frame, at.turn);
        if (this.mixer.context && packet.clips.length) {
          const loaded = this.mixer.prepare(packet.clips, this.playbackRate);
          // El primero espera a su sonido; los demás lo reciben cuando llegue.
          if (step === 0) await loaded;
        }
        if (this.run !== run) return this.discard(packet);
        run.coming.push({ ...packet, step, cost: performance.now() - t });
        run.next = Math.max(run.next, step + 1);
        if (step % 8 === 0) this.scout(this.where(step + Math.round(SCOUT * rate), run.start), () => this.run === run);
      }
    } catch (e) {
      if (this.run === run) this.fail(e);
    } finally {
      run.filling = false;
    }
  }

  /** Va trayendo lo que hace falta para un fotograma que aún está lejos, uno detrás de otro. `wanted()`: si sigue interesando. */
  scout(at, wanted) {
    this.scouting = this.scouting.then(() => at && wanted() && this.look(at, wanted)).catch(() => {}); // cuando le toque se verá qué pasa
  }

  scouting = Promise.resolve();

  async look(at, wanted) {
    // Con lienzos propios (Three.js...) no se adelanta nada: la copia abriría los suyos, y hay cosas que no pueden estar en dos escenas.
    if (this.comp.paints?.()) return this.closeScouted();
    const { renderer, textures } = await this.openGpu();
    const size = this.size(renderer.maxSide);
    // Va en una copia: en la misma, los componentes se montarían y desmontarían una y otra vez.
    const { comp } = this;
    const copy = (this.scouted ??= comp.again?.() ?? comp);
    try {
      const layout = await this.compile(at.frame, size, null, copy);
      if (!wanted()) return;
      const sounds = this.mixer.context ? (layout.audio?.clips ?? []).map((c) => ({ file: layout.audio.file, ...c })) : [];
      await Promise.all([textures.prepare(layout, size.scale, this.drawnFonts), this.mixer.prepare(sounds, this.playbackRate), ...layout.streams.map((s) => this.media.info(s.file))]);
    } finally {
      if (comp.paints?.()) this.closeScouted();
      if (this.scouted !== copy && copy !== comp) copy.close?.(); // se ha cambiado de composición mientras tanto
    }
  }

  async step(run) {
    const { fps } = this.comp;
    if (run.zero == null || run.waiting) {
      if (!run.queue.length) return;
      // Un poco de margen para que el primer sonido no llegue tarde.
      run.zero = this.time(run) + 0.03 - run.queue[0].step / (fps * this.playbackRate);
      if (run.waiting) {
        run.waiting = false;
        this.emit("resume");
      }
    }
    const due = this.due(run);
    if (this.mixer.running) {
      for (const p of [...run.queue, run.loading, ...run.coming]) {
        if (!p || p.step <= run.scheduled) continue;
        run.scheduled = p.step;
        this.mixer.frame(p.clips, { frame: p.frame, fps, turn: p.turn, speed: this.playbackRate, when: run.audio + run.zero + p.step / (fps * this.playbackRate) });
      }
    }
    // El más nuevo de los que ya tocan; los de antes llegan tarde.
    let packet = null;
    while (run.queue.length && run.queue[0].step <= Math.max(0, due)) {
      if (packet) this.discard(packet);
      packet = run.queue.shift();
    }
    if (packet) {
      run.shown = packet.step;
      await this.present(packet);
      if (this.run !== run) return;
      if (run.shown % 30 === 0) this.tidy();
    }
    const more = run.loading || run.coming.length;
    if (!this.where(Math.max(due, run.shown + 1), run.start) && !run.queue.length && !more && due > run.shown) return this.finish();
    if (!run.queue.length && due - run.shown > PATIENCE * fps * this.playbackRate + 1 && run.filling) {
      // No hay nada que enseñar (un vídeo que carga): el tiempo no corre hasta que lo haya.
      run.waiting = true;
      if (!more) run.next = Math.min(run.next, run.shown + 1);
      this.mixer.stop();
      run.scheduled = -1;
      this.emit("waiting");
    }
    this.fill(run);
  }

  finish() {
    this.playing = false;
    this.halt();
    this.emit("pause");
    this.emit("ended");
    if (this.moveToBeginningWhenEnded) this.seekTo(this.first);
  }

  /** Cierra los decodificadores de los planos que ya han pasado. */
  tidy() {
    this.media.tidy(2000);
  }

  /** Una pestaña escondida no pinta: se para sin dejar de estar en marcha, y sigue al volver. */
  visibility() {
    if (!this.playing) return;
    if (document.hidden) this.halt();
    else if (!this.run) this.begin(this.frame);
  }

  // ---------- Ajustes ----------

  /** Cambia algo de lo que depende el reloj sin perder el sitio. */
  change(values) {
    Object.assign(this, values);
    if (!this.run) return;
    this.halt();
    this.begin(clamp(this.frame, this.first, this.last));
  }

  setPlaybackRate(rate) {
    if (!(rate > 0 && rate <= 16)) throw new RangeError(`the playback rate must be between 0 and 16 (got ${rate})`);
    if (rate === this.playbackRate) return;
    this.change({ playbackRate: rate });
    this.emit("ratechange", { playbackRate: rate });
  }

  setLoop(loop) {
    if (!!loop !== this.loop) this.change({ loop: !!loop });
  }

  setVolume(volume) {
    if (!(volume >= 0 && volume <= 1)) throw new RangeError(`the volume must be between 0 and 1 (got ${volume})`);
    this.mixer.set({ volume });
    this.emit("volumechange", { volume });
  }

  setMuted(muted) {
    if (!!muted === this.mixer.muted) return;
    this.mixer.set({ muted: !!muted });
    if (!muted && this.playing) this.sound();
    this.emit("mutechange", { isMuted: !!muted });
  }

  get volume() {
    return this.mixer.volume;
  }

  get muted() {
    return this.mixer.muted;
  }

  destroy() {
    this.destroyed = true;
    this.playing = false;
    this.halt();
    this.closeComposition();
    document.fonts?.removeEventListener?.("loadingdone", this.onFonts);
    document.removeEventListener("visibilitychange", this.onVisible);
    for (const name of ["pointerdown", "keydown"]) document.removeEventListener(name, this.onGesture, { capture: true });
    this.media.close();
    this.fonts?.close();
    this.drawnFonts?.close();
    this.text.destroy();
    this.mixer.close();
    this.gpu?.then(({ device, renderer, textures, bitmaps }) => {
      textures.destroy();
      bitmaps.destroy();
      renderer.destroy();
      device.destroy();
    }, () => {});
  }
}
