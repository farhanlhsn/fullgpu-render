// Lo justo para construir la página sin librerías.

/** Elemento `tag` con sus propiedades (`on...`: eventos; `class`, `data-*`, `aria-*`: atributos) e hijos. */
export function h(tag, props, ...children) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(props ?? {})) {
    if (v == null || v === false) continue;
    if (k.startsWith("on")) el.addEventListener(k.slice(2), v);
    else if (k === "value" || k === "checked") el[k] = v;
    else el.setAttribute(k, v === true ? "" : v);
  }
  el.append(...children.flat(9).filter((c) => c != null && c !== false));
  return el;
}

export const $ = (id) => document.getElementById(id);

const ICONS = {
  play: "M7 4.5v15l12-7.5z",
  pause: "M7 5h3.2v14H7zM13.8 5H17v14h-3.2z",
  first: "M6 5v14M19 5.5v13L9 12z",
  last: "M18 5v14M5 5.5v13L15 12z",
  prev: "M15 6l-6 6 6 6",
  next: "M9 6l6 6-6 6",
  loop: "M4 11a5 5 0 0 1 5-5h10m0 0l-3-3m3 3l-3 3M20 13a5 5 0 0 1-5 5H5m0 0l3 3m-3-3l3-3",
  in: "M9 4H5v16h4M10 12h10m0 0l-4-4m4 4l-4 4",
  out: "M15 4h4v16h-4M14 12H4m0 0l4-4m-4 4l4 4",
  clear: "M6 6l12 12M18 6L6 18",
  sound: "M4 9.5v5h3.5L12 18.5v-13L7.5 9.5zM15.5 9a4.2 4.2 0 0 1 0 6M18 6.5a8 8 0 0 1 0 11",
  mute: "M4 9.5v5h3.5L12 18.5v-13L7.5 9.5zM16 9.5l5 5M21 9.5l-5 5",
  grid: "M4 4h16v16H4zM4 12h16M12 4v16",
  full: "M4 9V4h5M15 4h5v5M20 15v5h-5M9 20H4v-5",
  theme: "M12 3a9 9 0 1 0 0 18zM12 3a9 9 0 0 1 0 18",
  help: "M9 9.2a3 3 0 1 1 4.4 2.7c-.9.5-1.4 1-1.4 2.1M12 17.5v.1M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18z",
  list: "M4 6h16M4 12h16M4 18h16",
  sliders: "M5 4v9m0 4v3M12 4v3m0 4v9M19 4v11m0 4v1M3 15h4M10 9h4M17 17h4",
};
export function setIcon(button, name) {
  if (button.dataset.icon === name) return;
  button.dataset.icon = name;
  const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  svg.setAttribute("viewBox", "0 0 24 24");
  svg.setAttribute("aria-hidden", "true");
  const path = document.createElementNS(svg.namespaceURI, "path");
  path.setAttribute("d", ICONS[name]);
  svg.append(path);
  button.replaceChildren(svg);
}

/** 83 fotogramas a 30 por segundo: "0:02.23", o sea dos segundos y 23 fotogramas. `short`: sin los fotogramas si no sobra ninguno. */
export function clock(frame, fps, short = false) {
  const two = (n) => String(n).padStart(2, "0");
  const t = Math.floor(frame / fps + 1e-6);
  const rest = Math.max(0, Math.round(frame - Math.ceil(t * fps - 1e-6)));
  const minutes = Math.floor(t / 60);
  return `${t < 3600 ? minutes : `${Math.floor(minutes / 60)}:${two(minutes % 60)}`}:${two(t % 60)}${short && !rest ? "" : `.${two(rest)}`}`;
}

/** Preferencias que se recuerdan en este navegador. */
export const saved = {
  get(key, otherwise) {
    try {
      return JSON.parse(localStorage.getItem(`studio.${key}`)) ?? otherwise;
    } catch {
      return otherwise;
    }
  },
  set(key, value) {
    try {
      localStorage.setItem(`studio.${key}`, JSON.stringify(value));
    } catch {} // sin almacenamiento no se recuerda, y ya está
  },
};
