// Línea de tiempo: regla, tramo elegido, cursor y una fila por secuencia, vídeo y sonido.
import { clock, h } from "./dom.js";

/** Fotogramas entre marcas de la regla: siempre enteros, y en segundos redondos en cuanto caben. */
export function steps(fps, perFrame) {
  const all = [1, 2, 5, 10, ...(fps % 2 ? [] : [fps / 2]), ...[1, 2, 5, 10, 15, 30, 60, 120, 300, 600, 1800, 3600].map((s) => Math.round(s * fps))].filter((n) => Number.isInteger(n));
  all.sort((a, b) => a - b);
  const major = all.find((n) => n * perFrame >= 64) ?? all.at(-1);
  const minor = all.find((n) => n * perFrame >= 7 && major % n === 0) ?? major;
  return { major, minor };
}

/** Pistas por filas: los tramos iguales que van uno detrás de otro (subtítulos, escenas de una Series) comparten la suya. */
export function lanes(list) {
  const out = [];
  for (const t of list) {
    const last = out.at(-1)?.at(-1);
    if (last && ["parent", "kind", "name"].every((k) => last[k] === t[k]) && t.from >= last.from + last.duration) out.at(-1).push(t);
    else out.push([t]);
  }
  return out;
}

/** on.seek(frame, { scrub }), on.range(in, out): un extremo null es "sin límite". */
export function createTimeline(root, on) {
  const cursor = h("div", { class: "cursor" });
  const handle = h("b", {});
  const before = h("div", { class: "out" });
  const after = h("div", { class: "out" });
  const ticks = h("div", { class: "ticks", id: "ruler", role: "slider", tabindex: "0", "aria-label": "Current frame", "aria-valuemin": "0" });
  const zoom = h("input", { type: "range", min: "0", max: "1", step: "0.1", value: "0", "aria-label": "Timeline zoom", title: "Timeline zoom", oninput: () => setZoom(2 ** Number(zoom.value)) });
  const rows = h("div", { class: "rows" });
  const note = h("p", { class: "note" });
  rows.append(note);
  const inner = h("div", { class: "inner" }, h("div", { class: "ruler" }, h("div", { class: "corner" }, zoom), ticks), rows, h("div", { class: "head" }, before, after, cursor));
  root.replaceChildren(inner);

  let info = null;
  let frame = 0;
  let range = [null, null];
  let shown = "";
  let dragging = false;
  const pct = (f) => `${(f / info.durationInFrames) * 100}%`;

  function setZoom(v) {
    // El cursor se queda donde está en pantalla.
    const x = () => cursor.getBoundingClientRect().left;
    const was = x();
    inner.style.setProperty("--zoom", v);
    drawTicks();
    root.scrollLeft += x() - was;
  }

  /** Solo las marcas que se ven: ampliada, una composición de una hora tendría cien mil. */
  function drawTicks() {
    if (!info || !ticks.clientWidth) return ticks.replaceChildren();
    const { fps, durationInFrames } = info;
    const perFrame = ticks.clientWidth / durationInFrames;
    const { major, minor } = steps(fps, perFrame);
    const first = Math.max(0, Math.floor(root.scrollLeft / perFrame / major) - 1) * major;
    const last = Math.min(durationInFrames, (root.scrollLeft + root.clientWidth) / perFrame);
    const out = [];
    for (let f = first; f < last; f += minor) {
      const big = f % major === 0;
      const mark = h("i", { class: big && "major", "data-label": big && clock(f, fps, true) });
      mark.style.left = pct(f);
      out.push(mark);
    }
    ticks.replaceChildren(...out, handle);
  }

  const frameAt = (e) => {
    const box = ticks.getBoundingClientRect();
    return Math.max(0, Math.min(info.durationInFrames - 1, Math.floor(((e.clientX - box.left) / box.width) * info.durationInFrames)));
  };
  function drag(e) {
    if (!info || e.button) return;
    e.preventDefault();
    ticks.focus({ preventScroll: true });
    let last = frameAt(e);
    dragging = true;
    on.seek(last, { scrub: true });
    const move = (m) => {
      const f = frameAt(m);
      if (f !== last) on.seek((last = f), { scrub: true });
    };
    const up = () => {
      dragging = false;
      removeEventListener("pointermove", move);
      removeEventListener("pointerup", up);
      removeEventListener("pointercancel", up);
    };
    addEventListener("pointermove", move);
    addEventListener("pointerup", up);
    addEventListener("pointercancel", up);
  }
  ticks.addEventListener("pointerdown", drag);
  rows.addEventListener("pointerdown", (e) => e.target.classList.contains("track") && drag(e));
  root.addEventListener("wheel", (e) => {
    if (!e.ctrlKey && !e.metaKey) return;
    e.preventDefault();
    zoom.value = Number(zoom.value) - Math.sign(e.deltaY) * 0.3;
    setZoom(2 ** Number(zoom.value));
  }, { passive: false });
  root.addEventListener("scroll", drawTicks, { passive: true });
  /** Hasta donde se amplía: que un fotograma ocupe 40 píxeles, sin pasar del ancho que admite un navegador. */
  function limit() {
    if (info) zoom.max = Math.max(1, Math.log2(Math.min(16e6, info.durationInFrames * 40) / (root.clientWidth || 1))).toFixed(1);
  }
  new ResizeObserver(() => (limit(), drawTicks())).observe(root);

  function bar(t, i) {
    const end = t.from + t.duration;
    const label = `${t.name}, frames ${t.from} to ${Math.ceil(end) - 1}`;
    // Con el tabulador se pasa por la primera de cada fila, no por cientos de subtítulos.
    const bar = h("button", { class: `bar ${t.kind}`, tabindex: i > 0 && "-1", title: `${label}${t.src ? `\n${t.src}` : ""}`, "aria-label": `${t.kind} ${label}`, onclick: () => on.seek(Math.ceil(t.from)) }, t.name);
    bar.style.left = pct(t.from);
    bar.style.width = pct(t.duration);
    return bar;
  }
  function row(list) {
    const [t] = list;
    const name = h("div", { class: "name", title: t.name }, h("span", {}, t.name), list.length > 1 && h("small", { class: "dim" }, String(list.length)));
    name.style.paddingLeft = `${10 + Math.min(t.depth, 6) * 12}px`;
    return h("div", { class: "lane" }, name, h("div", { class: "track" }, list.map(bar)));
  }

  const api = {
    /** `next`: la composición que se enseña, o null si no hay ninguna. */
    load(next) {
      const was = info;
      info = next;
      if (!next) return drawTicks(), api.tracks([], true);
      const other = was?.durationInFrames !== next.durationInFrames || was.fps !== next.fps;
      limit();
      if (was?.id !== next.id) (zoom.value = 0), setZoom(1);
      ticks.setAttribute("aria-valuemax", info.durationInFrames - 1);
      if (other) (shown = ""), drawTicks();
      api.range(...range);
    },
    /** `tracks` como los da timeline.mjs; `reading`: todavía se está repasando la composición. */
    tracks(list, reading) {
      const key = JSON.stringify(list);
      if (key !== shown) rows.replaceChildren(...lanes(list).map(row), note);
      shown = key;
      note.textContent = list.length ? "" : reading ? "Reading the composition…" : "No sequences, videos or sounds: everything is on screen the whole time.";
      note.hidden = !note.textContent;
    },
    frame(f) {
      frame = f;
      cursor.style.left = handle.style.left = pct(f + 0.5);
      ticks.setAttribute("aria-valuenow", f);
      ticks.setAttribute("aria-valuetext", `Frame ${f}, ${clock(f, info.fps)}`);
      if (dragging || root.scrollWidth <= root.clientWidth) return;
      // Ampliada, la vista va detrás del cursor cuando se sale, pero no mientras se arrastra.
      const box = root.getBoundingClientRect();
      const names = rows.parentElement.querySelector(".corner").offsetWidth;
      const x = cursor.getBoundingClientRect().left;
      if (x > box.right - 24 || x < box.left + names) root.scrollLeft += x - box.left - names - 24;
    },
    range(a, b) {
      range = [a, b];
      if (!info) return;
      before.style.cssText = `left:0;width:${pct(a ?? 0)}`;
      after.style.cssText = `right:0;width:${pct(info.durationInFrames - 1 - (b ?? info.durationInFrames - 1))}`;
      api.frame(frame);
    },
  };
  return api;
}
