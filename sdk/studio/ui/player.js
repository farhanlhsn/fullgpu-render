// Reproductor: pide fotogramas al motor, los guarda unos instantes y los enseña a su hora. Parado, enseña siempre el fotograma exacto a
// tamaño completo; en marcha puede pedirlos más pequeños.

const FLIGHT = 4; // peticiones a la vez
const MEMORY = 220e6; // bytes de fotogramas por delante
const LONGEST = 24; // fotogramas por delante, como mucho

/**
 * on.frame(n): ha cambiado el fotograma actual. on.state(): se ha parado o puesto en marcha. on.fault(error | null, n): el fotograma no se
 * puede pintar, o ya sí. on.fps(n | null). on.picture({ data, width, height }): los píxeles que se acaban de enseñar.
 */
export function createPlayer({ canvas, link, sound, on, scale }) {
  const g = canvas.getContext("2d");
  const p = {
    info: null, frame: 0, playing: false, rate: 1, loop: true, in: null, out: null, quality: "auto", hasSound: true, soundLength: 2,
    /** Primer y último fotograma que se reproducen. */
    range: () => [p.in ?? 0, p.out ?? (p.info?.durationInFrames ?? 1) - 1],
    from: 0, // fotograma en el que se puso en marcha
  };
  let run = null; // reproducción en marcha
  let still = null; // { frame, scrub } que se está pidiendo parado
  let pending = null; // el último que se ha pedido mientras tanto
  let slow = 1; // cuánto hay que reducir para llegar a tiempo, si es automático

  function paint({ buffer, offset, width, height }) {
    if (canvas.width !== width || canvas.height !== height) [canvas.width, canvas.height] = [width, height];
    const data = new Uint8ClampedArray(buffer, offset, width * height * 4);
    g.putImageData(new ImageData(data, width, height), 0, 0);
    on.picture?.({ data, width, height });
  }

  // ---------- Parado ----------

  /** Enseña el fotograma actual. Mientras se arrastra solo se pide el último: los de en medio ya no importan. */
  function show(scrub) {
    if (!p.info) return;
    pending = { frame: p.frame, scrub, sel: p.info.sel };
    if (!still) next();
  }
  async function next() {
    while (pending && !p.playing) {
      still = pending;
      pending = null;
      const { frame, scrub, sel } = still;
      try {
        const m = await link.ask("frame", { sel, frame, scrub, divide: scrub ? divide() : 1 });
        if (p.playing || sel !== p.info?.sel) continue;
        paint(m);
        canvas.dataset.frame = frame;
        canvas.dataset.exact = !scrub;
        on.fault(null, frame);
      } catch (e) {
        if (!e.stale && frame === p.frame) on.fault(e, frame);
      }
      // Al parar de arrastrar, el mismo pero exacto.
      if (scrub && !pending) await new Promise((r) => setTimeout(r, 60));
      if (scrub && !pending && !p.playing) pending = { frame: p.frame, sel: p.info?.sel };
    }
    still = null;
  }

  // ---------- En marcha ----------

  const divide = () => (p.quality === "auto" ? Math.min(6, Math.max(1, Math.floor(1 / scale() + 0.05)) * slow) : Number(p.quality));

  function begin() {
    const [a, b] = p.range();
    const dir = Math.sign(p.rate);
    const own = {
      dir, a, b, first: p.frame,
      span: b - a + 1,
      // A más velocidad de la que da la pantalla, se piden salteados.
      pace: Math.max(1, Math.round((Math.abs(p.rate) * p.info.fps) / 60)),
      ask: 0, flight: 0, ready: new Map(), at: null, shown: -1, times: [], since: performance.now(), checked: performance.now(), turn: 0,
    };
    run = own;
    const heard = p.hasSound && dir > 0 ? sound.prepare(p.info.sel, p.frame / p.info.fps, p.soundLength) : null;
    own.waitSound = !!heard;
    heard?.then(() => (own.waitSound = false));
    feed(own);
    requestAnimationFrame(() => tick(own));
  }

  /** Fotograma del paso `n`; null si se acaba antes. */
  function at(own, n) {
    const f = own.first + own.dir * n;
    if (f >= own.a && f <= own.b) return f;
    if (!p.loop) return null;
    return own.a + ((((f - own.a) % own.span) + own.span) % own.span);
  }

  const deep = (own) => Math.max(4, Math.min(LONGEST, Math.floor(MEMORY / ((p.info.width * p.info.height * 4) / divide() ** 2))));

  function feed(own) {
    while (run === own && own.flight < FLIGHT && own.ready.size + own.flight < deep(own)) {
      const n = own.ask;
      const frame = at(own, n);
      if (frame == null) return;
      own.ask += own.pace;
      own.flight++;
      link.ask("frame", { sel: p.info.sel, frame, live: own.dir > 0, scrub: own.dir < 0, pace: own.pace, divide: divide() }).then(
        (m) => {
          own.flight--;
          if (run !== own) return;
          if (n > own.shown) own.ready.set(n, m);
          feed(own);
        },
        (e) => {
          own.flight--;
          if (run !== own || e.stale) return;
          // Un fotograma que no se puede pintar para la reproducción ahí, y se enseña por qué.
          own.broken ??= { n, frame, e };
        },
      );
    }
  }

  function tick(own) {
    if (run !== own) return;
    requestAnimationFrame(() => tick(own));
    const now = performance.now();
    const { fps } = p.info;
    const speed = (Math.abs(p.rate) * fps) / 1000; // pasos por milisegundo
    if (own.at == null) {
      // Se empieza con unos cuantos guardados (o con todos, si quedan menos).
      const enough = own.ready.size >= Math.min(6, deep(own) / 2) || (at(own, own.ask) == null && !own.flight) || own.broken || now - own.since > 1500;
      if (!enough || (own.waitSound && now - own.since < 1500) || (!own.ready.size && !own.broken)) return;
      // Medio fotograma de margen: a tantos fotogramas por segundo como la pantalla, cualquier temblor del reloj se saltaría uno.
      own.at = now - 0.5 / speed;
      own.checked = now;
      if (own.dir > 0 && p.hasSound) hear(own, 0);
    }
    if (p.hasSound) {
      sound.tick();
      // La imagen sigue al sonido: el oído nota más un salto que la vista.
      const heard = sound.position();
      if (heard != null) {
        const off = (heard * fps - own.heardFrom - (now - own.heardAt) * speed) / speed;
        if (Math.abs(off) > 25 && Math.abs(off) < 500) for (const k of ["at", "heardAt"]) own[k] -= off / 10;
      }
    }
    const due = (now - own.at) * speed;
    let best = -1;
    for (const n of own.ready.keys()) if (n <= due && n > best) best = n;
    if (best > own.shown) {
      const m = own.ready.get(best);
      own.shown = best;
      for (const n of [...own.ready.keys()]) if (n <= best) own.ready.delete(n);
      paint(m);
      p.frame = m.frame;
      canvas.dataset.frame = m.frame;
      canvas.dataset.exact = false;
      on.fault(null, m.frame);
      on.frame(m.frame);
      own.times.push(now);
      // Vuelta: el sonido empieza otra vez desde el principio.
      const turn = Math.floor((own.dir > 0 ? own.first - own.a + best : own.b - own.first + best) / own.span);
      if (turn !== own.turn) {
        own.turn = turn;
        if (own.dir > 0 && p.hasSound) hear(own, best);
      }
    }
    if (own.broken && (own.shown >= own.broken.n - own.pace || due > own.broken.n + fps)) {
      const { frame, e } = own.broken;
      p.frame = frame;
      on.frame(frame);
      on.fault(e, frame);
      return p.pause(); // lo vuelve a pedir: si parado sí se puede pintar, el error se quita
    }
    if (at(own, Math.floor(due)) == null && !own.flight && !own.ready.size) return p.pause();
    // Lo que ya no llegaría a tiempo no se pide.
    if (own.ask < due && at(own, Math.ceil(due)) != null) own.ask = Math.ceil(due / own.pace) * own.pace + own.pace;
    feed(own);
    if (now - own.checked > 1000) measure(own, now);
  }

  function hear(own, n) {
    const frame = at(own, n);
    own.heardFrom = frame;
    own.heardAt = performance.now();
    const { fps } = p.info;
    sound.start({ sel: p.info.sel, second: frame / fps, until: (own.b + 1) / fps, rate: p.rate, length: p.soundLength });
  }

  function measure(own, now) {
    own.times = own.times.filter((t) => now - t < 1000);
    const wanted = Math.min(60, (Math.abs(p.rate) * p.info.fps) / own.pace);
    on.fps(own.times.length, wanted);
    own.checked = now;
    if (own.times.length < wanted * 0.85 && now - own.at > 1500) {
      if (p.quality === "auto" && divide() < 6) slow++;
    }
  }

  // ---------- Mandos ----------

  Object.assign(p, {
    /** Cambia de composición (o la misma, recargada) y sigue en `frame`. */
    load(info, frame = 0) {
      const playing = p.playing;
      if (playing) stop();
      if (p.info?.id !== info.id) [p.in, p.out, slow] = [null, null, 1];
      p.info = info;
      p.out = p.out == null ? null : Math.min(p.out, info.durationInFrames - 1);
      if (p.in != null && p.in > (p.out ?? info.durationInFrames - 1)) p.in = null;
      p.frame = clamp(frame);
      sound.forget();
      on.frame(p.frame);
      if (playing) p.play();
      else show(false);
    },
    /** El proyecto se ha quedado sin composiciones. */
    unload() {
      if (p.playing) stop();
      p.info = pending = null;
    },
    seek(frame, { scrub = false } = {}) {
      if (!p.info) return;
      const playing = p.playing;
      if (playing) stop();
      p.frame = clamp(frame);
      on.frame(p.frame);
      if (playing && !scrub) p.play();
      else {
        if (playing) on.state();
        show(scrub);
      }
    },
    play(rate = p.rate) {
      if (!p.info || p.info.durationInFrames < 2) return;
      if (p.playing) stop();
      p.rate = rate;
      const [a, b] = p.range();
      // En el final se vuelve a empezar.
      if (p.frame < a || p.frame > b || (rate > 0 && p.frame === b)) p.frame = a;
      if (rate < 0 && p.frame === a) p.frame = b;
      sound.unlock();
      link.forget();
      p.playing = true;
      p.from = p.frame;
      begin();
      on.state();
    },
    pause() {
      if (!p.playing) return;
      stop();
      show(false);
      on.state();
    },
  });
  function stop() {
    p.playing = false;
    run = null;
    sound.stop();
    link.forget();
    on.fps(null);
  }
  const clamp = (f) => Math.max(0, Math.min(p.info.durationInFrames - 1, Math.round(f) || 0));
  return p;
}
