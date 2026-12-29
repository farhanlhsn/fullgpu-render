// Sonido de la vista previa: la mezcla del motor en trozos seguidos, programados uno detrás de otro en el reloj del navegador.

const AHEAD = 5; // segundos programados por delante
const KEEP = 40; // trozos que se guardan

export function createSound(link) {
  let ctx = null;
  let gain = null;
  let volume = 1;
  let now = null; // reproducción en marcha
  const chunks = new Map(); // "sel|trozo" -> Promise<AudioBuffer | null>

  function chunk(sel, index) {
    const key = `${sel}|${index}`;
    if (!chunks.has(key)) {
      const got = link.ask("sound", { sel, index }).then(({ buffer, offset }) => {
        const pcm = new Float32Array(buffer, offset);
        if (!pcm.length) return null;
        const out = ctx.createBuffer(2, pcm.length / 2, 48000);
        for (const c of [0, 1]) {
          const to = out.getChannelData(c);
          for (let i = 0; i < to.length; i++) to[i] = pcm[2 * i + c];
        }
        return out;
      });
      chunks.set(key, got);
      got.catch(() => chunks.delete(key));
      if (chunks.size > KEEP) chunks.delete(chunks.keys().next().value);
    }
    return chunks.get(key);
  }

  const api = {
    /** Hay que llamarlo desde un clic o una tecla: los navegadores no dejan sonar antes. */
    unlock() {
      if (!ctx) {
        ctx = new AudioContext({ sampleRate: 48000, latencyHint: "interactive" });
        gain = ctx.createGain();
        gain.gain.value = volume;
        gain.connect(ctx.destination);
      }
      if (ctx.state === "suspended") ctx.resume().catch(() => {});
    },
    setVolume(v) {
      volume = v;
      if (gain) gain.gain.setTargetAtTime(v, ctx.currentTime, 0.01);
    },
    /** Pide el primer trozo, para que al empezar ya esté. */
    prepare: (sel, second, length) => (ctx ? chunk(sel, Math.floor(second / length)).catch(() => null) : Promise.resolve()),
    /** Suena desde `second` hasta `until` (en segundos de la composición), a `rate`. `length`: segundos de cada trozo. */
    start({ sel, second, until, rate, length }) {
      api.stop();
      if (!ctx || ctx.state !== "running") return;
      now = { sel, second, until, rate, length, at: ctx.currentTime, next: Math.floor(second / length), nodes: new Set() };
      api.tick();
    },
    /** Programa los trozos que tocan pronto. */
    tick() {
      const p = now;
      while (p && p.next * p.length < p.until && p.next * p.length < p.second + (ctx.currentTime - p.at + AHEAD) * p.rate) {
        const index = p.next++;
        chunk(p.sel, index).then((buffer) => {
          if (!buffer || now !== p) return;
          const node = new AudioBufferSourceNode(ctx, { buffer, playbackRate: p.rate });
          node.connect(gain);
          const begin = index * p.length;
          // Si llega tarde se salta lo que ya debería haber sonado.
          const from = Math.max(begin, p.second + Math.max(0, ctx.currentTime - p.at) * p.rate);
          const to = Math.min(begin + p.length, p.until);
          if (from < p.second + 1e-4 || from > begin) node.start(Math.max(ctx.currentTime, p.at + (from - p.second) / p.rate), from - begin, Math.max(0, to - from));
          else node.start(p.at + (begin - p.second) / p.rate, 0, to - begin);
          p.nodes.add(node);
          node.onended = () => p.nodes.delete(node);
        }, () => {});
      }
    },
    /** Segundo de la composición que está sonando, o null: el reloj de la tarjeta de sonido no va igual que el del ordenador. */
    position: () => (now?.nodes.size && ctx.state === "running" ? now.second + (ctx.currentTime - now.at) * now.rate : null),
    stop() {
      for (const n of now?.nodes ?? []) n.stop();
      now = null;
    },
    forget: () => chunks.clear(),
  };
  return api;
}
