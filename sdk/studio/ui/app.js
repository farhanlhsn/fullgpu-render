// La página del Studio: une la conexión, el reproductor, la línea de tiempo y los paneles.
import { $, clock, h, saved, setIcon } from "./dom.js";
import { connect } from "./link.js";
import { createPlayer } from "./player.js";
import { createProps } from "./props.js";
import { createSound } from "./sound.js";
import { createTimeline } from "./timeline.js";

let project = null;
let selected = null; // id de la composición
let own = {}; // props cambiadas de cada composición
let pass = null; // cómo va el repaso de la que se ve: pistas, avisos y errores
const passes = new Map(); // lo último que se sabe de cada una: puede llegar antes que la respuesta a select
let loadFault = null; // el proyecto no carga
let frameFault = null; // un fotograma no se puede pintar
const jobs = new Map();

const link = connect({
  status(on) {
    if (!on) status("Disconnected. Is the studio still running?", true);
    else status("");
  },
  message: (m) => messages[m.t]?.(m),
});
const sound = createSound(link);
const scale = () => ($("sheet").clientWidth * devicePixelRatio) / (player.info?.width ?? 1) || 1;
const player = createPlayer({
  canvas: $("canvas"), link, sound, scale,
  on: {
    frame(n) {
      timeline.frame(n, { follow: player.playing });
      $("clock").textContent = clock(n, player.info.fps);
      if (document.activeElement !== $("frame")) $("frame").value = n;
      remember();
    },
    state: drawState,
    fault(e, n) {
      frameFault = e && { ...(e.detail ?? { message: e.message }), frame: n };
      drawFault();
    },
    fps(n, wanted) {
      $("fps").textContent = n == null ? "" : `${n} / ${Math.round(wanted)} fps`;
    },
  },
});
const timeline = createTimeline($("lanes"), { seek: (f, o) => player.seek(f, o) });
const props = createProps($("pane-props"), {
  change(changed) {
    own[selected] = changed;
    clearTimeout(props.timer);
    props.timer = setTimeout(() => select(selected, player.frame), 120);
  },
});

// ---------- Lo que cuenta el servidor ----------

const messages = {
  building: () => status("Building…"),
  project(m) {
    const first = !project;
    project = m;
    player.soundLength = m.sound;
    document.title = `${m.name} · Studio`;
    $("project").textContent = m.entry;
    if (m.rev) (loadFault = null), status(""), passes.clear();
    drawFault();
    drawComps();
    if (!m.comps.length) return;
    // Al recargar se sigue en la misma composición y el mismo fotograma; al abrir, en los de la dirección.
    const wanted = first ? readHash() : { id: selected, frame: player.frame };
    const id = m.comps.some((c) => c.id === wanted.id) ? wanted.id : m.comps[0].id;
    select(id, id === wanted.id ? wanted.frame : 0);
  },
  broken({ error }) {
    loadFault = error;
    status("The project has an error", true);
    if (player.playing) player.pause();
    drawFault();
  },
  problem({ error }) {
    loadFault = error;
    drawFault();
  },
  pass(m) {
    passes.set(m.sel, m);
    if (passes.size > 20) passes.delete(passes.keys().next().value);
    if (m.sel === player.info?.sel) review(m);
  },
  render({ job }) {
    const old = jobs.get(job.id);
    jobs.set(job.id, job);
    if (!old && job.state === "running") openTab("renders");
    drawJobs();
  },
};

/** Cómo va el repaso de la composición que se ve. */
function review(m) {
  pass = m;
  if (m) {
    if (m.audio != null) player.hasSound = m.audio;
    timeline.tracks(m.tracks, !m.finished);
  } else timeline.tracks([], true);
  drawProblems();
}

let asked = 0;
async function select(id, frame = 0) {
  const mine = ++asked;
  const other = id !== selected;
  selected = id;
  for (const b of $("comps").querySelectorAll("button")) b.setAttribute("aria-current", String(b.dataset.id === id));
  const mineProps = { ...project.props, ...own[id] };
  try {
    const { info, rev } = await link.ask("select", { comp: id, props: Object.keys(mineProps).length ? mineProps : null });
    if (mine !== asked || rev !== project.rev) return;
    player.hasSound = true;
    // Mientras tanto se ha podido seguir escribiendo.
    props.load(info.defaultProps, { ...project.props, ...own[id] }, info.fields);
    if (loadFault?.props) loadFault = null;
    timeline.load(info);
    player.load(info, frame);
    $("length").textContent = clock(info.durationInFrames, info.fps);
    $("frame").max = info.durationInFrames - 1;
    $("size").textContent = `${info.width}×${info.height}${info.still ? "" : ` · ${+info.fps.toFixed(3)} fps · ${info.durationInFrames} frames`}`;
    $("empty").hidden = true;
    document.body.classList.toggle("still", info.still);
    // Al recargar, las pistas de antes se quedan hasta que llegan las nuevas.
    if (passes.has(info.sel) || other) review(passes.get(info.sel) ?? null);
    drawState();
    fit();
    drawFault();
  } catch (e) {
    if (e.stale || mine !== asked) return;
    // calculateMetadata o las props: lo anterior se queda a la vista debajo del error.
    loadFault = { ...(e.detail ?? { message: e.message }), props: true };
    drawFault();
  }
}

// ---------- Dirección: #/Composición?f=75, para volver al mismo sitio al recargar la página ----------

function readHash() {
  const [, id, query] = /^#\/([^?]*)\??(.*)$/.exec(location.hash) ?? [];
  return { id: id && decodeURIComponent(id), frame: Number(new URLSearchParams(query).get("f")) || 0 };
}
let remembering = 0;
function remember() {
  if (player.playing || remembering) return;
  remembering = setTimeout(() => {
    remembering = 0;
    history.replaceState(null, "", `#/${encodeURIComponent(selected)}${player.frame ? `?f=${player.frame}` : ""}`);
  }, 300);
}
addEventListener("hashchange", () => {
  const { id, frame } = readHash();
  if (project?.comps.some((c) => c.id === id) && (id !== selected || frame !== player.frame)) select(id, frame);
});

// ---------- Composiciones ----------

function drawComps() {
  const root = { folders: new Map(), comps: [] };
  for (const c of project.comps) {
    let at = root;
    for (const f of c.folder) at = at.folders.get(f) ?? at.folders.set(f, { folders: new Map(), comps: [] }).get(f);
    at.comps.push(c);
  }
  const about = (c) => (c.still ? `Still · ${c.width}×${c.height}` : [c.width && `${c.width}×${c.height}`, c.durationInFrames && c.fps && clock(c.durationInFrames, c.fps)].filter(Boolean).join(" · "));
  const draw = (node, path) => [
    ...node.comps.map((c) => h("li", {}, h("button", { "data-id": c.id, "aria-current": String(c.id === selected), onclick: () => (select(c.id), $("side").classList.remove("open")) }, h("b", {}, c.id), h("small", {}, about(c))))),
    ...[...node.folders].map(([name, inner]) => {
      const key = `folder.${project.name}/${path}${name}`;
      const box = h("details", { open: saved.get(key, true), ontoggle: () => saved.set(key, box.open) }, h("summary", {}, name), h("ul", {}, draw(inner, `${path}${name}/`)));
      return h("li", {}, box);
    }),
  ];
  $("comps").replaceChildren(...draw(root, ""));
  $("empty").hidden = project.comps.length > 0 || !project.rev;
  $("empty").textContent = "This entry has no compositions. Register one with <Composition> or export default composition(…).";
}

// ---------- Errores y avisos ----------

function drawFault() {
  const e = loadFault ?? frameFault;
  const box = $("fault");
  box.hidden = !e;
  if (!e) return;
  const where = e.file && `${e.file}:${e.line}${e.column ? `:${e.column}` : ""}`;
  box.replaceChildren(h("div", {},
    h("p", { class: "dim" }, loadFault ? (e.props ? "The composition could not be prepared" : "The project could not be loaded") : `Frame ${e.frame} could not be drawn`),
    h("h2", {}, e.message),
    where && h("p", { class: "where" }, h("button", { class: "link", title: "Copy", onclick: () => navigator.clipboard?.writeText(where) }, where)),
    e.excerpt?.length > 0 && h("pre", {}, e.excerpt.map((l) => h("span", { class: l.n === e.line && "hit" }, h("i", {}, String(l.n)), l.text))),
    e.more > 0 && h("p", { class: "dim" }, `and ${e.more} more error${e.more > 1 ? "s" : ""}`),
    e.stack?.length > 1 && h("details", {}, h("summary", {}, "Call stack"), h("ul", {}, e.stack.map((s) => h("li", {}, `${s.name || "(anonymous)"}  ${s.file}:${s.line}`)))),
    h("p", { class: "dim" }, loadFault && !e.props ? "Save a fix and the preview comes back by itself." : ""),
  ));
}

function drawProblems() {
  const { errors = [], warnings = [], finished } = pass ?? {};
  const go = (e) => (e.frame == null ? e.message : [h("button", { class: "link", onclick: () => player.seek(e.frame) }, `Go to frame ${e.frame}`), h("br"), e.message]);
  const list = [...errors.map((e) => h("li", { class: "bad" }, go(e))), ...warnings.map((w) => h("li", {}, w))];
  const head = !finished ? h("p", { class: "dim" }, `Checking every frame… ${pass ? Math.floor((pass.done / pass.total) * 100) : 0}%`) : !list.length && h("p", { class: "dim" }, "No problems: every frame was checked.");
  $("pane-problems").replaceChildren(...[head, list.length > 0 && h("ul", { class: "problems" }, list)].filter(Boolean));
  $("count").hidden = !list.length;
  $("count").textContent = list.length;
  $("count").classList.toggle("bad", errors.length > 0);
}

let statusText = "";
function status(text, bad = false) {
  if (text === statusText) return;
  statusText = text;
  $("status").textContent = text;
  $("status").classList.toggle("bad", bad);
}

// ---------- Renders ----------

function drawJobs() {
  const all = [...jobs.values()].reverse();
  const size = (b) => (b > 1e6 ? `${(b / 1e6).toFixed(1)} MB` : `${Math.ceil(b / 1e3)} kB`);
  const one = (j) => h("li", {},
    h("div", { class: "row" }, j.url ? h("a", { href: j.url, target: "_blank" }, j.out) : h("span", {}, j.out)),
    j.state === "running" && h("div", { class: "row" }, h("progress", { max: j.total || 1, value: j.total ? j.done : null, "aria-label": `Rendering ${j.out}` }), h("button", { onclick: () => link.send({ t: "stop", job: j.id }) }, "Stop")),
    h("small", { class: j.state === "failed" ? "error-text" : "dim" }, { running: j.total ? `${j.done} of ${j.total} frames` : "Rendering…", done: `Done in ${j.seconds?.toFixed(1)} s · ${size(j.bytes)}`, failed: j.error, stopped: "Stopped" }[j.state]));
  $("pane-renders").replaceChildren(all.length ? h("ul", { class: "jobs" }, all.map(one)) : h("p", { class: "dim" }, "Nothing rendered yet. Files are written on this computer, by the same command as fullgpu render."));
  const running = all.filter((j) => j.state === "running").length;
  $("active").hidden = !running;
  $("active").textContent = running;
}
drawJobs();

$("render").onclick = () => {
  if (!player.info) return;
  const { id, still, durationInFrames, fps } = player.info;
  const ranged = project.ranges && !still && (player.in != null || player.out != null);
  const [a, b] = player.range();
  $("render-what").textContent = still ? `${id}, as an image` : `${id}, ${durationInFrames} frames (${clock(durationInFrames, fps)})`;
  $("render-out").value = saved.get(`out.${project.name}.${id}`, `out/${id}.${still ? "png" : "mp4"}`);
  $("render-range-row").hidden = !ranged;
  $("render-range").checked = ranged;
  $("render-range-text").textContent = `Only the selected range, frames ${a} to ${b}`;
  $("render-dialog").showModal();
};
$("render-dialog").onclose = () => {
  if ($("render-dialog").returnValue !== "ok") return;
  const { id, durationInFrames, still } = player.info;
  const out = $("render-out").value.trim();
  saved.set(`out.${project.name}.${id}`, out);
  const range = $("render-range").checked && !$("render-range-row").hidden ? player.range() : null;
  link.send({ t: "render", comp: id, out, own: { ...project.props, ...own[id] }, range, frame: still ? 0 : player.frame, total: range ? range[1] - range[0] + 1 : durationInFrames });
};
$("render-dialog").addEventListener("click", (e) => e.target === e.currentTarget && e.currentTarget.close("cancel"));

$("save-frame").onclick = () => {
  if (!player.info) return;
  const a = h("a", { href: `/frame.png?${new URLSearchParams({ sel: player.info.sel, frame: player.frame, ...(player.clear && { clear: 1 }) })}`, download: `${player.info.id}-${player.frame}.png` });
  a.click();
};

// ---------- Mandos ----------

function drawState() {
  const { playing, info } = player;
  setIcon($("play"), playing ? "pause" : "play");
  $("play").setAttribute("aria-label", playing ? "Pause" : "Play");
  $("play").title = playing ? "Pause (Space)" : "Play (Space)";
  $("loop").setAttribute("aria-pressed", String(player.loop));
  const alone = !info || info.durationInFrames < 2;
  for (const id of ["play", "first", "prev", "next", "last", "loop", "mark-in", "mark-out", "rate", "frame"]) $(id).disabled = alone;
  $("mark-clear").hidden = player.in == null && player.out == null;
  for (const id of ["render", "save-frame"]) $(id).disabled = !info;
  // Una velocidad elegida con J y L puede no estar en la lista.
  const rate = $("rate");
  rate.querySelector("[data-extra]")?.remove();
  if (![...rate.options].some((o) => Number(o.value) === player.rate)) rate.append(h("option", { value: player.rate, "data-extra": true }, `${player.rate}×`));
  rate.value = player.rate;
}

for (const [id, name] of Object.entries({ first: "first", last: "last", prev: "prev", next: "next", loop: "loop", "mark-in": "in", "mark-out": "out", "mark-clear": "clear", grid: "grid", theme: "theme", help: "help", "toggle-side": "list", "toggle-panel": "sliders" })) setIcon($(id), name);

const step = (n) => player.seek(player.frame + n);
const toggle = () => (player.playing ? player.pause() : player.play(player.rate < 0 ? 1 : player.rate));
function mark(side) {
  if (!player.info) return;
  player[side] = player.frame;
  if (player.in != null && player.out != null && player.in > player.out) player[side === "in" ? "out" : "in"] = null;
  ranged();
}
function ranged() {
  timeline.range(player.in, player.out);
  if (player.playing) player.seek(player.frame);
  drawState();
}
const clear = () => (([player.in, player.out] = [null, null]), ranged());
function loop() {
  player.loop = !player.loop;
  saved.set("loop", player.loop);
  if (player.playing) player.seek(player.frame);
  drawState();
}
/** J y L: hacia atrás o adelante, y más deprisa cada vez que se repite. */
function shuttle(dir) {
  const going = player.playing && Math.sign(player.rate) === dir;
  player.play(going ? Math.max(-4, Math.min(4, player.rate * 2)) : dir);
}
function setMuted(on) {
  $("mute").setAttribute("aria-pressed", String(on));
  setIcon($("mute"), on ? "mute" : "sound");
  sound.setVolume(on ? 0 : Number($("volume").value) ** 2);
  saved.set("muted", on);
}
const muted = () => $("mute").getAttribute("aria-pressed") === "true";
function transparency() {
  player.clear = $("sheet").classList.toggle("grid");
  $("grid").setAttribute("aria-pressed", String(player.clear));
  if (player.info) player.refresh();
}

$("play").onclick = toggle;
$("first").onclick = () => player.seek(player.range()[0]);
$("last").onclick = () => player.seek(player.range()[1]);
$("prev").onclick = () => step(-1);
$("next").onclick = () => step(1);
$("loop").onclick = loop;
$("mark-in").onclick = () => mark("in");
$("mark-out").onclick = () => mark("out");
$("mark-clear").onclick = clear;
$("grid").onclick = transparency;
$("mute").onclick = () => setMuted(!muted());
$("volume").oninput = () => (setMuted(false), saved.set("volume", Number($("volume").value)));
$("frame").onchange = () => player.seek(Number($("frame").value));
$("rate").onchange = () => {
  const rate = Number($("rate").value);
  if (player.playing) player.play(rate);
  else player.rate = rate;
};
$("quality").onchange = () => {
  player.quality = $("quality").value;
  saved.set("quality", player.quality);
  if (player.playing) player.seek(player.frame);
};

// ---------- Tamaño del fotograma en pantalla ----------

function fit() {
  const { info } = player;
  if (!info) return;
  const view = $("view");
  const pad = 32;
  const zoom = $("zoom").value;
  const k = zoom === "fit" ? Math.min((view.clientWidth - pad) / info.width, (view.clientHeight - pad) / info.height) : Number(zoom) / devicePixelRatio;
  const sheet = $("sheet");
  sheet.style.width = `${Math.max(1, info.width * k)}px`;
  sheet.style.height = `${Math.max(1, info.height * k)}px`;
  sheet.classList.toggle("big", k * devicePixelRatio >= 2);
  view.style.overflow = zoom === "fit" ? "hidden" : "";
  $("zoom").options[0].textContent = zoom === "fit" ? `Fit (${Math.round(k * devicePixelRatio * 100)}%)` : "Fit";
}
new ResizeObserver(fit).observe($("view"));
$("zoom").onchange = fit;
function zoomBy(n) {
  const box = $("zoom");
  const now = scale();
  const all = [...box.options].slice(1);
  const to = n > 0 ? all.find((o) => Number(o.value) > now + 0.01) : all.findLast((o) => Number(o.value) < now - 0.01);
  if (to) (box.value = to.value), fit();
}
$("view").addEventListener("wheel", (e) => {
  if (!e.ctrlKey && !e.metaKey) return;
  e.preventDefault();
  if (Math.abs(e.deltaY) > 3) zoomBy(-Math.sign(e.deltaY));
}, { passive: false });

// ---------- Pestañas, paneles y tema ----------

const TABS = ["props", "problems", "renders"];
function openTab(name, focus = false) {
  for (const t of TABS) {
    const on = t === name;
    $(`tab-${t}`).setAttribute("aria-selected", String(on));
    $(`tab-${t}`).tabIndex = on ? 0 : -1;
    $(`pane-${t}`).hidden = !on;
    if (on && focus) $(`tab-${t}`).focus();
  }
}
for (const [i, t] of TABS.entries()) {
  $(`tab-${t}`).onclick = () => openTab(t);
  $(`tab-${t}`).onkeydown = (e) => {
    const to = { ArrowRight: i + 1, ArrowLeft: i - 1, Home: 0, End: TABS.length - 1 }[e.key];
    if (to == null) return;
    e.preventDefault();
    e.stopPropagation();
    openTab(TABS[(to + TABS.length) % TABS.length], true);
  };
}
for (const [button, box] of [["toggle-side", "side"], ["toggle-panel", "panel"]]) $(button).onclick = () => $(button).setAttribute("aria-expanded", String($(box).classList.toggle("open")));

const root = document.documentElement;
if (saved.get("theme")) root.dataset.theme = saved.get("theme");
$("theme").onclick = () => {
  const dark = root.dataset.theme ? root.dataset.theme === "dark" : matchMedia("(prefers-color-scheme: dark)").matches;
  root.dataset.theme = dark ? "light" : "dark";
  saved.set("theme", root.dataset.theme);
};

const setTime = (px) => {
  const height = Math.round(Math.max(110, Math.min(innerHeight * 0.6, px)));
  root.style.setProperty("--time", `${height}px`);
  saved.set("time", height);
};
if (saved.get("time")) setTime(saved.get("time"));
$("resize").onpointerdown = (e) => {
  e.preventDefault();
  $("resize").setPointerCapture(e.pointerId);
  $("resize").onpointermove = (m) => setTime(innerHeight - m.clientY);
  $("resize").onpointerup = () => ($("resize").onpointermove = null);
};
$("resize").onkeydown = (e) => {
  const n = { ArrowUp: 20, ArrowDown: -20 }[e.key];
  if (!n) return;
  e.preventDefault();
  e.stopPropagation();
  setTime(document.querySelector(".time").offsetHeight + n);
};

// ---------- Teclado ----------

const KEYS = [
  ["Space", "Play or pause"],
  ["← →", "Previous or next frame"],
  ["Shift ← →", "Back or forward one second"],
  ["Home End", "First or last frame"],
  ["J K L", "Play backwards, stop, play forwards. Press J or L again to go faster"],
  ["I O X", "Start the range here, end it here, clear it"],
  ["Shift L", "Loop"],
  ["M", "Mute"],
  ["+ − 0", "Zoom in, zoom out, fit"],
  ["G", "Show transparency"],
  ["?", "This list"],
];
$("keys").append(...KEYS.flatMap(([k, what]) => [h("dt", {}, k.split(" ").flatMap((x, i) => [i ? " " : "", h("kbd", {}, x)])), h("dd", {}, what)]));
const help = () => $("help-dialog").showModal();
$("help").onclick = help;

const second = () => Math.round(player.info?.fps ?? 30);
const ACTIONS = {
  " ": toggle,
  ArrowLeft: (e) => step(e.shiftKey ? -second() : -1),
  ArrowRight: (e) => step(e.shiftKey ? second() : 1),
  Home: () => player.seek(player.range()[0]),
  End: () => player.seek(player.range()[1]),
  j: () => shuttle(-1),
  k: () => player.pause(),
  l: (e) => (e.shiftKey ? loop() : shuttle(1)),
  i: () => mark("in"),
  o: () => mark("out"),
  x: clear,
  m: () => setMuted(!muted()),
  g: transparency,
  "+": () => zoomBy(1),
  "=": () => zoomBy(1),
  "-": () => zoomBy(-1),
  0: () => (($("zoom").value = "fit"), fit()),
  "?": help,
};
addEventListener("keydown", (e) => {
  if (e.ctrlKey || e.metaKey || e.altKey || document.querySelector("dialog[open]")) return;
  const at = e.target;
  // En un campo se escribe; en un botón, el espacio lo pulsa.
  if (at.matches?.("input:not([type=range], [type=checkbox]), textarea, select")) return;
  if (at.matches?.("input[type=range]") && /^(Arrow|Home|End)/.test(e.key)) return;
  if (e.key === " " && at.matches?.("button, input, summary, a")) return;
  const act = ACTIONS[e.key.length === 1 ? e.key.toLowerCase() : e.key];
  if (!act) return;
  e.preventDefault();
  act(e);
});

// Con el ratón, los mandos no se quedan con el foco: si no, el espacio los repetiría en vez de reproducir. Con el teclado sí.
let mouse = false;
addEventListener("pointerdown", () => (mouse = true), true);
addEventListener("keydown", () => (mouse = false), true);
addEventListener("click", (e) => mouse && e.target.closest?.("button")?.blur());
for (const id of ["rate", "quality", "zoom"]) $(id).addEventListener("change", () => mouse && $(id).blur());
$("frame").addEventListener("keydown", (e) => e.key === "Enter" && $("frame").blur());

// ---------- Preferencias ----------

player.loop = saved.get("loop", true);
player.quality = $("quality").value = saved.get("quality", "auto");
$("volume").value = saved.get("volume", 1);
setMuted(saved.get("muted", false));
drawState();
drawProblems();
