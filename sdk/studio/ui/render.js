// Cuadro de renderizar: qué archivo sale, con qué formato y qué trozo.
import { $, clock, h, saved } from "./dom.js";
import { FORMATS, formatOf, withFormat } from "./formats.js";

const SCALES = [0.5, 1, 1.5, 2, 3];

/** `start(elegido)` recibe { out, format, quality, scale, alpha, range } al aceptar. Devuelve la función que lo abre. */
export function createRenderDialog(start) {
  const dialog = $("render-dialog");
  const [out, format, quality, scale, alpha, range] = ["out", "format", "quality", "scale", "alpha", "range"].map((n) => $(`render-${n}`));
  let now = null; // { key, frame, range } de la composición con la que se ha abierto

  /** Enseña solo lo que vale para el formato elegido. */
  function draw() {
    const f = FORMATS[format.value];
    $("render-quality-row").hidden = !f.crf && !f.jpeg;
    $("render-scale-row").hidden = !!f.sound;
    $("render-alpha-row").hidden = !f.alpha;
    $("render-range-row").hidden = !now.range || !!f.still;
    $("render-what").textContent = f.still ? `${now.what}, frame ${now.frame}` : `${now.what}, ${now.length}`;
  }

  format.onchange = () => {
    out.value = withFormat(out.value.trim(), format.value);
    draw();
  };
  // Escribir otra extensión también elige el formato; con una que vale para varios se queda el que había.
  out.onchange = () => {
    const name = formatOf(out.value.trim());
    if (!name || FORMATS[name].ext === FORMATS[format.value].ext || ![...format.options].some((o) => o.value === name)) return;
    format.value = name;
    draw();
  };
  dialog.addEventListener("click", (e) => e.target === dialog && dialog.close("cancel"));
  dialog.onclose = () => {
    if (dialog.returnValue !== "ok") return;
    const choice = { out: out.value.trim(), format: format.value, quality: quality.value, scale: Number(scale.value), alpha: alpha.checked };
    saved.set(now.key, choice);
    start({ ...choice, range: range.checked && !$("render-range-row").hidden ? now.range : null });
  };

  /** `marked`: [primero, último] si hay un trozo marcado. */
  return ({ project, info, frame, marked }) => {
    const { id, width, height, still, durationInFrames, fps } = info;
    now = { key: `render.${project}.${id}`, what: id, length: `${durationInFrames} frames (${clock(durationInFrames, fps)})`, frame, range: still ? null : marked };
    const first = still ? "png" : "h264";
    const last = saved.get(now.key, { out: `out/${id}.${FORMATS[first].ext}`, format: first, quality: "", scale: 1, alpha: false });
    format.replaceChildren(...Object.entries(FORMATS).filter(([, f]) => f.still || !still).map(([k, f]) => h("option", { value: k }, f.label)));
    scale.replaceChildren(...SCALES.map((k) => h("option", { value: k }, `${Math.floor(width * k)}×${Math.floor(height * k)}${k === 1 ? "" : ` (${k}×)`}`)));
    [out.value, format.value, quality.value, scale.value, alpha.checked] = [last.out, last.format, last.quality, last.scale, last.alpha];
    range.checked = true;
    if (marked) $("render-range-text").textContent = `Only the selected range, frames ${marked[0]} to ${marked[1]}`;
    draw();
    dialog.returnValue = "";
    dialog.showModal();
  };
}
