// <fullgpu-player>: el reproductor como elemento HTML, con sus controles.
//
//   <fullgpu-player src="out/player.js" composition="Promo" controls loop></fullgpu-player>
//
// Atributos: src (el player.js de `fullgpu bundle`), composition (id), props (JSON), base (carpeta de los medios), controls, loop,
// autoplay, muted, volume, playbackrate, initialframe, inframe, outframe, resolution ("auto" o un factor), noclick y nokeyboard.
// Eventos: loadedmetadata, frameupdate, timeupdate (unas cuatro veces por segundo), play, pause, ended, seeked, waiting, resume,
// ratechange, volumechange, mutechange, fullscreenchange y error ({ error, fatal }). Lo que se ponga dentro del elemento se ve si
// el navegador no tiene WebGPU; con slot="overlay", encima del vídeo.
import { asEntry, findComposition, registeredIds } from "./compositions.mjs";
import { Player, UnsupportedError } from "./player.mjs";
import { clockText, fitSize } from "./timeline.mjs";

const RELAY = ["loadedmetadata", "frameupdate", "timeupdate", "play", "pause", "ended", "seeked", "waiting", "resume", "ratechange", "volumechange", "mutechange", "warning"];
const LABELS = { player: "Video player", play: "Play", pause: "Pause", mute: "Mute", unmute: "Unmute", volume: "Volume", seek: "Seek", fullscreen: "Enter full screen", exitFullscreen: "Exit full screen", time: "{time} of {total}" };

const ICONS = {
  play: '<path d="M7 4.5v15l12.5-7.5z"/>',
  pause: '<path d="M6 4.5h4v15H6zM14 4.5h4v15h-4z"/>',
  sound: '<path d="M4 9v6h4l5 4.5v-15L8 9z"/><path d="M16 8.5a5 5 0 0 1 0 7M18.5 6a8.5 8.5 0 0 1 0 12" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/>',
  muted: '<path d="M4 9v6h4l5 4.5v-15L8 9z"/><path d="M16.5 9.5l5 5m0-5l-5 5" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/>',
  full: '<path d="M4 9V4h5M15 4h5v5M20 15v5h-5M9 20H4v-5" fill="none" stroke="currentColor" stroke-width="2"/>',
  exit: '<path d="M9 4v5H4M20 9h-5V4M15 20v-5h5M4 15h5v5" fill="none" stroke="currentColor" stroke-width="2"/>',
};
const icon = (name) => `<svg viewBox="0 0 24 24" width="22" height="22" fill="currentColor" aria-hidden="true">${ICONS[name]}</svg>`;

const STYLE = `
:host { display: block; position: relative; overflow: hidden; background: #000; color: #fff; aspect-ratio: var(--fullgpu-ratio, 16 / 9); font: 500 13px/1 system-ui, sans-serif; container-type: inline-size; }
:host([hidden]) { display: none; }
:host(:fullscreen) { width: 100%; height: 100%; aspect-ratio: auto; }
:host(:focus-visible) { outline: 2px solid var(--fullgpu-accent, #7dd3fc); outline-offset: 2px; }
.stage { position: absolute; inset: 0; display: grid; place-items: center; }
canvas { display: block; }
.bar { position: absolute; inset: auto 0 0 0; padding: 36px 12px 8px; background: linear-gradient(transparent, rgb(0 0 0 / .65)); transition: opacity .2s; }
.bar[hidden], .spinner[hidden], .message[hidden] { display: none; }
.idle { cursor: none; }
.idle .bar { opacity: 0; }
.row { display: flex; align-items: center; gap: 4px; }
button { all: unset; box-sizing: border-box; display: grid; place-items: center; width: 40px; height: 40px; border-radius: 8px; cursor: pointer; }
button:hover { background: rgb(255 255 255 / .15); }
button:focus-visible, input:focus-visible { outline: 2px solid var(--fullgpu-accent, #7dd3fc); outline-offset: 1px; }
.time { padding: 0 8px; font-variant-numeric: tabular-nums; white-space: nowrap; }
.space { flex: 1; }
input { --at: 0%; appearance: none; -webkit-appearance: none; display: block; width: 100%; height: 20px; margin: 0; background: transparent; cursor: pointer; border-radius: 6px; }
input::-webkit-slider-runnable-track { height: 4px; border-radius: 2px; background: linear-gradient(var(--fullgpu-accent, #7dd3fc) 0 0) 0 / var(--at) 100% no-repeat rgb(255 255 255 / .35); }
input::-moz-range-track { height: 4px; border-radius: 2px; background: linear-gradient(var(--fullgpu-accent, #7dd3fc) 0 0) 0 / var(--at) 100% no-repeat rgb(255 255 255 / .35); }
input::-webkit-slider-thumb { -webkit-appearance: none; width: 14px; height: 14px; margin-top: -5px; border-radius: 50%; background: #fff; }
input::-moz-range-thumb { width: 14px; height: 14px; border: 0; border-radius: 50%; background: #fff; }
.volume { width: 72px; }
@container (max-width: 360px) { .volume { display: none; } }
.spinner { position: absolute; inset: 0; margin: auto; width: 40px; height: 40px; border-radius: 50%; border: 3px solid rgb(255 255 255 / .3); border-top-color: #fff; animation: turn 1s linear infinite; pointer-events: none; }
@keyframes turn { to { rotate: 1turn; } }
@media (prefers-reduced-motion: reduce) { .spinner { animation-duration: 4s; } .bar { transition: none; } }
::slotted([slot="overlay"]) { position: absolute; inset: 0; }
.message { position: absolute; inset: 0; display: grid; place-items: center; padding: 24px; text-align: center; font-size: 15px; line-height: 1.5; background: #111827; }
`;

// En Node (al generar páginas en el servidor) no hay elementos: el módulo se puede importar, pero no hace nada.
const Base = globalThis.HTMLElement ?? class {};

export class FullgpuPlayerElement extends Base {
  static observedAttributes = ["src", "composition", "props", "base", "controls", "loop", "muted", "volume", "playbackrate", "inframe", "outframe", "resolution"];

  constructor() {
    super();
    this.labels = LABELS;
    this.state = { composition: null, props: null };
    const root = this.attachShadow({ mode: "open" });
    root.innerHTML = `<style>${STYLE}</style>
<div class="all">
<div class="stage" part="stage"><canvas part="canvas" role="img"></canvas></div>
<div class="spinner" hidden></div>
<div class="bar" part="controls" hidden>
  <input class="seek" type="range" min="0" max="0" value="0" step="1">
  <div class="row">
    <button class="play" type="button"></button>
    <button class="mute" type="button"></button>
    <input class="volume" type="range" min="0" max="1" step="0.05">
    <span class="time"></span><span class="space"></span>
    <button class="full" type="button"></button>
  </div>
</div>
<div class="message" part="message" role="alert" hidden><slot></slot></div>
<slot name="overlay"></slot>
</div>`;
    this.ui = Object.fromEntries(["all", "stage", "bar", "seek", "play", "mute", "volume", "time", "full", "spinner", "message"].map((n) => [n, root.querySelector(`.${n}`)]));
    this.ui.canvas = root.querySelector("canvas");
    this.wire();
  }

  // ---------- Vida del elemento ----------

  connectedCallback() {
    clearTimeout(this.leaving);
    if (!this.hasAttribute("tabindex") && !this.hasAttribute("nokeyboard")) this.tabIndex = 0;
    if (!this.hasAttribute("role")) this.setAttribute("role", "region");
    if (!this.hasAttribute("aria-label")) this.setAttribute("aria-label", this.labels.player);
    this.observer ??= new ResizeObserver(() => this.fit());
    this.observer.observe(this.ui.stage);
    globalThis.addEventListener("fullgpu-compositions", (this.onCompositions ??= () => !this.entry && this.reload()));
    this.reload();
  }

  disconnectedCallback() {
    this.observer.disconnect();
    globalThis.removeEventListener("fullgpu-compositions", this.onCompositions);
    // Moverlo de sitio en la página lo desconecta y lo conecta otra vez: solo se cierra si se ha ido de verdad.
    this.leaving = setTimeout(() => this.close());
  }

  close() {
    this.player?.destroy();
    this.player = null;
    this.entry = null;
    // Un canvas conserva para siempre su contexto y su GPUDevice: el siguiente reproductor empieza con otro.
    const canvas = this.ui.canvas.cloneNode();
    this.ui.canvas.replaceWith(canvas);
    this.ui.canvas = canvas;
  }

  attributeChangedCallback(name, old, value) {
    if (old === value) return;
    const { player } = this;
    const number = value == null ? null : Number(value);
    if (["src", "composition", "base", "resolution"].includes(name)) {
      if (name === "resolution" && player) player.resolution = value == null || value === "auto" ? "auto" : number;
      if (this.isConnected) this.reload();
    } else if (name === "props") {
      this.props = value == null ? {} : JSON.parse(value);
    } else if (name === "controls") {
      this.ui.bar.hidden = value == null;
      this.wake();
    } else if (!player) return;
    else if (name === "loop") player.setLoop(value != null);
    else if (name === "muted") player.setMuted(value != null);
    else if (name === "volume") player.setVolume(number ?? 1);
    else if (name === "playbackrate") player.setPlaybackRate(number ?? 1);
    else player.change({ [name === "inframe" ? "inFrame" : "outFrame"]: number });
    this.paint();
  }

  /** Una composición del SDK, una entrada de un paquete, o el id de una registrada. */
  get composition() {
    return this.state.composition ?? this.getAttribute("composition");
  }

  set composition(value) {
    if (typeof value === "string") {
      this.state.composition = null;
      this.setAttribute("composition", value);
      return;
    }
    this.state.composition = value;
    if (this.isConnected) this.reload();
  }

  get props() {
    return this.state.props ?? {};
  }

  set props(value) {
    this.state.props = value;
    this.player?.setProps(value ?? {}).catch((e) => this.fail(e));
  }

  /** Busca la composición y la pone. Varios cambios seguidos (al crear el elemento) cuentan como uno. */
  reload() {
    if (this.loading) return;
    this.loading = Promise.resolve().then(async () => {
      this.loading = null;
      if (!this.isConnected) return;
      try {
        const found = await this.find();
        if (!found || !this.isConnected) return;
        const player = (this.player ??= this.create());
        const again = found.entry !== this.entry;
        this.entry = found.entry;
        this.hideMessage();
        if (again) this.ui.spinner.hidden = false;
        await player.load(found.entry, { props: this.props, base: this.hasAttribute("base") ? new URL(this.getAttribute("base"), document.baseURI).href : found.base });
        if (this.player !== player) return;
        this.ui.spinner.hidden = true;
        if (this.hasAttribute("autoplay")) player.play();
      } catch (e) {
        this.fail(e);
      }
    });
  }

  async find() {
    const { composition } = this.state;
    if (composition) {
      const entry = asEntry(composition);
      if (!entry) throw new Error("the `composition` property must be a composition or the id of one");
      return { entry, base: entry.base };
    }
    const id = this.getAttribute("composition");
    const src = this.getAttribute("src");
    if (src) {
      const { compositions, base } = await import(/* @vite-ignore */ /* webpackIgnore: true */ new URL(src, document.baseURI).href);
      if (!compositions) throw new Error(`${src} was not made by \`fullgpu bundle\``);
      const entry = id ? compositions.find((c) => c.id === id) : compositions[0];
      if (!entry) throw new Error(`no composition "${id}" in ${src} (found: ${compositions.map((c) => c.id).join(", ")})`);
      return { entry, base };
    }
    const entry = findComposition(id);
    if (!entry && id && registeredIds().length) throw new Error(`no composition "${id}" (found: ${registeredIds().join(", ")})`);
    return entry && { entry, base: entry.base };
  }

  create() {
    const number = (name, or) => (this.hasAttribute(name) ? Number(this.getAttribute(name)) : or);
    const resolution = this.getAttribute("resolution") ?? "auto";
    const player = new Player(this.ui.canvas, {
      resolution: resolution === "auto" ? "auto" : Number(resolution),
      volume: number("volume", 1),
      muted: this.hasAttribute("muted"),
      loop: this.hasAttribute("loop"),
      playbackRate: number("playbackrate", 1),
      initialFrame: number("initialframe", 0),
      inFrame: number("inframe", null),
      outFrame: number("outframe", null),
      moveToBeginningWhenEnded: !this.hasAttribute("stayatend"),
    });
    for (const type of RELAY) player.addEventListener(type, ({ detail }) => (type === "loadedmetadata" && this.fit(), this.paint(type), this.dispatchEvent(new CustomEvent(type, { detail }))));
    player.addEventListener("error", ({ detail }) => (detail.fatal ? this.fail(detail.error) : this.dispatchEvent(new CustomEvent("error", { detail }))));
    return player;
  }

  /** Algo impide reproducirlo: se explica en su sitio. Sin WebGPU, lo que haya dentro del elemento. */
  fail(error) {
    if (!this.isConnected) return;
    this.ui.spinner.hidden = true;
    const { message } = this.ui;
    message.hidden = false;
    message.replaceChildren(document.createElement(error instanceof UnsupportedError ? "slot" : "span"));
    message.firstChild.textContent = error instanceof UnsupportedError ? `${error.message}. Try a recent Chrome, Edge, Safari or Firefox.` : `The video cannot be played: ${error.message}`;
    this.ui.bar.hidden = true;
    if (!(error instanceof UnsupportedError)) console.error(error);
    this.dispatchEvent(new CustomEvent("error", { detail: { error, fatal: true } }));
  }

  hideMessage() {
    this.ui.message.hidden = true;
    this.ui.bar.hidden = !this.hasAttribute("controls");
  }

  // ---------- Métodos ----------

  play() {
    this.player?.play();
  }
  pause() {
    this.player?.pause();
  }
  toggle() {
    this.player?.toggle();
  }
  pauseAndReturnToPlayStart() {
    this.pause();
    this.seekTo(this.player?.started ?? 0);
  }
  getContainerNode() {
    return this;
  }
  seekTo(frame) {
    if (this.player) this.player.seekTo(frame);
    else this.setAttribute("initialframe", frame);
  }
  getCurrentFrame() {
    return this.player?.frame ?? Number(this.getAttribute("initialframe") ?? 0);
  }
  isPlaying() {
    return this.player?.playing ?? false;
  }
  getDurationInFrames() {
    return this.player?.comp?.durationInFrames ?? 0;
  }
  setVolume(volume) {
    this.setAttribute("volume", volume);
  }
  getVolume() {
    return this.player?.volume ?? Number(this.getAttribute("volume") ?? 1);
  }
  mute() {
    this.toggleAttribute("muted", true);
  }
  unmute() {
    this.toggleAttribute("muted", false);
  }
  isMuted() {
    return this.hasAttribute("muted");
  }
  getScale() {
    return this.player?.comp ? parseFloat(this.ui.canvas.style.width) / this.player.comp.width : 1;
  }
  isFullscreen() {
    return document.fullscreenElement === this;
  }
  requestFullscreen() {
    // Safari en iPhone no deja poner a pantalla completa nada que no sea un <video>.
    if (!super.requestFullscreen) return Promise.reject(new Error("this browser does not allow full screen here"));
    return super.requestFullscreen();
  }
  exitFullscreen() {
    return this.isFullscreen() ? document.exitFullscreen() : Promise.resolve();
  }

  // ---------- Interfaz ----------

  /** Ajusta el canvas a la caja: píxeles de la pantalla uno a uno, centrado y sin deformar. */
  fit() {
    const comp = this.player?.comp;
    if (!comp) return;
    this.style.setProperty("--fullgpu-ratio", `${comp.width} / ${comp.height}`);
    const box = this.ui.stage.getBoundingClientRect();
    if (!box.width || !box.height) return;
    const { width, height } = fitSize(comp, box);
    Object.assign(this.ui.canvas.style, { width: `${width}px`, height: `${height}px` });
    this.player.resize({ width, height });
  }

  wire() {
    const { ui } = this;
    ui.play.onclick = () => this.toggle();
    ui.mute.onclick = () => this.toggleAttribute("muted");
    ui.full.onclick = () => (this.isFullscreen() ? this.exitFullscreen() : this.requestFullscreen()).catch((e) => console.warn(e));
    ui.volume.oninput = () => {
      this.unmute();
      this.setVolume(ui.volume.value);
    };
    // Mientras se arrastra, el vídeo se para donde está el dedo y luego sigue.
    ui.seek.oninput = () => {
      if (!this.player?.comp) return;
      this.dragging ??= { playing: this.isPlaying() };
      this.pause();
      this.seekTo(Number(ui.seek.value));
    };
    ui.seek.onchange = () => {
      const { playing } = this.dragging ?? {};
      this.dragging = null;
      if (playing) this.play();
    };
    ui.stage.onclick = () => this.hasAttribute("controls") && !this.hasAttribute("noclick") && this.toggle();
    this.addEventListener("keydown", (e) => this.key(e));
    for (const type of ["pointermove", "pointerdown", "focusin", "keydown"]) this.addEventListener(type, () => this.wake());
    this.addEventListener("pointerleave", () => this.isPlaying() && this.ui.all.classList.add("idle"));
    this.addEventListener("fullscreenchange", (e) => {
      if (e.detail) return;
      e.stopImmediatePropagation();
      this.paint();
      this.fit();
      this.dispatchEvent(new CustomEvent("fullscreenchange", { detail: { isFullscreen: this.isFullscreen() } }));
    });
  }

  key(e) {
    if (e.defaultPrevented || e.ctrlKey || e.metaKey || e.altKey || !this.player?.comp || this.hasAttribute("nokeyboard") || !this.hasAttribute("controls")) return;
    const from = e.composedPath()[0];
    // La barra espaciadora pulsa el botón que tenga el foco, y las flechas mueven el volumen si es él quien lo tiene.
    if (from.tagName === "BUTTON" && (e.key === " " || e.key === "Enter")) return;
    if (from === this.ui.volume && /^(Arrow|Home|End|Page)/.test(e.key)) return;
    const { fps } = this.player.comp;
    const move = (frames) => () => this.seekTo(this.getCurrentFrame() + frames);
    const act = {
      " ": () => this.toggle(), k: () => this.toggle(), m: () => this.ui.mute.click(), f: () => this.ui.full.click(),
      ArrowLeft: move(-fps), ArrowRight: move(fps), ",": move(-1), ".": move(1), PageDown: move(-10 * fps), PageUp: move(10 * fps),
      Home: () => this.seekTo(this.player.first), End: () => this.seekTo(this.player.last),
    }[e.key.length === 1 ? e.key.toLowerCase() : e.key];
    if (!act) return;
    e.preventDefault();
    act();
  }

  /** Enseña los controles y los esconde al rato si el vídeo está en marcha y nadie los usa. */
  wake() {
    this.ui.all.classList.remove("idle");
    clearTimeout(this.sleeping);
    if (this.ui.bar.hidden) return;
    this.sleeping = setTimeout(() => this.isPlaying() && !this.shadowRoot.activeElement?.matches(":focus-visible") && this.ui.all.classList.add("idle"), 2500);
  }

  /** Pone los controles al día. */
  paint(type) {
    const { ui, player, labels } = this;
    if (type === "waiting" || type === "resume") ui.spinner.hidden = type === "resume";
    if (ui.bar.hidden || !player?.comp) return;
    const { fps } = player.comp;
    const [time, total] = [clockText(player.frame / fps), clockText(player.comp.durationInFrames / fps)];
    Object.assign(ui.seek, { min: player.first, max: player.last });
    if (!this.dragging) ui.seek.value = player.frame;
    ui.seek.style.setProperty("--at", `${player.last > player.first ? ((player.frame - player.first) / (player.last - player.first)) * 100 : 0}%`);
    const say = (el, name, text) => el.getAttribute(name) !== text && el.setAttribute(name, text);
    say(ui.seek, "aria-valuetext", labels.time.replace("{time}", time).replace("{total}", total));
    if (ui.time.textContent !== `${time} / ${total}`) ui.time.textContent = `${time} / ${total}`;
    if (type === "frameupdate") return;
    const show = (button, name, label) => {
      if (button.dataset.icon === name && button.title === label) return;
      button.dataset.icon = name;
      button.innerHTML = icon(name);
      button.title = label;
      button.setAttribute("aria-label", label);
    };
    show(ui.play, player.playing ? "pause" : "play", player.playing ? labels.pause : labels.play);
    show(ui.mute, player.muted ? "muted" : "sound", player.muted ? labels.unmute : labels.mute);
    show(ui.full, this.isFullscreen() ? "exit" : "full", this.isFullscreen() ? labels.exitFullscreen : labels.fullscreen);
    ui.full.style.display = document.fullscreenEnabled ? "" : "none";
    ui.volume.value = player.muted ? 0 : player.volume;
    ui.volume.style.setProperty("--at", `${ui.volume.value * 100}%`);
    say(ui.volume, "aria-label", labels.volume);
    say(ui.seek, "aria-label", labels.seek);
    say(ui.canvas, "aria-label", this.getAttribute("aria-label") ?? labels.player);
    if (type === "play" || type === "pause") this.wake();
  }
}

/** Registra <fullgpu-player>; no hace nada si ya lo está (otro paquete en la misma página) o si no hay DOM. */
export function definePlayer(name = "fullgpu-player") {
  const { customElements } = globalThis;
  if (customElements && !customElements.get(name)) customElements.define(name, FullgpuPlayerElement);
}
definePlayer();
