// Transformaciones de una caja (transform, translate, rotate, scale, perspective, preserve-3d...) -> opciones de su group
// del SDK. Lo que ya hacía un group sin matriz (desplazar, escalar por igual y girar) se sigue diciendo así.
import * as css from "./css.mjs";
import { BLEND_MODES } from "../filters.mjs";
import * as mat from "../matrix.mjs";

/** Propiedades de este módulo, además de `transform`. */
export const EFFECT_PROPS = ["scale", "translate", "perspective", "perspectiveOrigin", "transformStyle", "backfaceVisibility", "WebkitBackfaceVisibility", "backdropFilter", "WebkitBackdropFilter", "mixBlendMode", "isolation"];
/** Las que mueven o deforman un elemento: en uno en línea no hacen nada. */
export const TRANSFORMS = new Set(["transform", "transformOrigin", "rotate", "scale", "translate", "perspective", "perspectiveOrigin", "transformStyle", "backfaceVisibility"]);

const isSet = (v, none = "none") => v != null && String(v).trim() !== none && String(v).trim() !== "";
/** Lo que hace de una caja una sola capa: se filtra, se recorta o se mezcla entera. */
const isLayer = (s) => Number(s.opacity ?? 1) < 1 || ["filter", "clipPath", "mask", "maskImage", "WebkitMask", "WebkitMaskImage", "backdropFilter", "WebkitBackdropFilter"].some((k) => isSet(s[k])) || isSet(s.mixBlendMode, "normal");

/** transform-origin o perspective-origin en una caja de w x h -> [x, y, z]. */
export function origin(v, w, h, opts) {
  if (v == null) return [w / 2, h / 2, 0];
  const words = { left: "0%", top: "0%", center: "50%", right: "100%", bottom: "100%" };
  const parts = css.splitTop(String(v), " ");
  const first = parts[0];
  if (parts.length === 1) parts.push("50%");
  if (["top", "bottom"].includes(first) || ["left", "right"].includes(parts[1])) [parts[0], parts[1]] = [parts[1], parts[0]];
  const [x, y, z = 0] = parts.map((p, i) => css.along(words[p] ?? p, [w, h, 0][i], opts));
  return [x, y, z];
}

/** Las propiedades translate, rotate y scale y luego transform, como un solo transform (en ese orden, como en CSS). */
function wholeTransform(s) {
  const out = [];
  if (isSet(s.translate)) {
    const [x, y = "0px", z] = css.splitTop(typeof s.translate === "number" ? `${s.translate}px` : s.translate, " ");
    out.push(z == null ? `translate(${x}, ${y})` : `translate3d(${x}, ${y}, ${z})`);
  }
  if (isSet(s.rotate)) {
    const parts = css.splitTop(String(s.rotate), " ");
    const at = parts.findIndex((p) => /(deg|rad|turn)$|(deg|rad|turn)\b.*\)$/.test(p));
    const [angle] = parts.splice(Math.max(0, at), 1);
    const axis = { x: "1, 0, 0", y: "0, 1, 0", z: "0, 0, 1" }[parts[0]] ?? parts.join(", ");
    out.push(parts.length ? `rotate3d(${axis}, ${angle})` : `rotate(${angle})`);
  }
  if (isSet(s.scale)) {
    const parts = css.splitTop(String(s.scale), " ");
    out.push(`${parts.length > 2 ? "scale3d" : "scale"}(${parts.join(", ")})`);
  }
  if (isSet(s.transform)) out.push(s.transform);
  return out.join(" ");
}

/** Si una caja mantiene a sus hijos en su mismo espacio 3D. Lo que la convierte en una sola capa la aplana, como en CSS. */
function keeps3d(s) {
  if (s.transformStyle !== "preserve-3d") return false;
  const clips = ["overflow", "overflowX", "overflowY"].some((k) => s[k] != null && !/^visible\b/.test(s[k]));
  return !clips && !isLayer(s) && s.isolation !== "isolate";
}

/** Si una transformación (ver css.transform) hace algo más que desplazar. */
const turns = ({ matrix, scale, rotate }) => (matrix ? matrix.some((v, i) => v !== mat.IDENTITY[i] && !(i >= 12 && i < 15)) : scale !== 1 || rotate !== 0);

/**
 * Colocación del group de una caja que está en (L, T) y mide W x H -> { place, rest, page }: `place` es { x, y, scale, rotate } o
 * { matrix, ... }. Como en Chrome, sin contar lo que la mueve transform sale siempre de un píxel entero, y `rest` es [x, y] desde ahí
 * hasta la esquina de verdad, de la que cuenta lo de dentro. `view`: la perspectiva que le pone su padre (ver viewOf). `from` y `page`:
 * dónde están en la página su padre y ella, sin contar lo que mueven los transform (ver onPixel en layout.mjs).
 */
export function placement(s, { L, T, W, H, from }, view, opts, warn) {
  let t = { tx: 0, ty: 0, scale: 1, rotate: 0 };
  let [ox, oy, oz] = [W / 2, H / 2, 0];
  try {
    t = css.transform(wholeTransform(s), W, H, opts);
    [ox, oy, oz] = origin(s.transformOrigin, W, H, opts);
  } catch (e) {
    warn(e.message);
  }
  // Media caja justa es la forma de centrar (`translate(-50%, -50%)`), no un movimiento.
  const half = (v, size) => (Math.abs(v) === size / 2 ? v : 0);
  let rest = [L, T];
  [L, T] = [css.toPixel(L), css.toPixel(T)];
  let page = [from[0] + L + half(t.tx, W), from[1] + T + half(t.ty, H)];
  rest = [rest[0] - L, rest[1] - T];
  // Lo que se gira o cambia de tamaño olvida lo que le faltaba para ese píxel: dentro se cuenta desde él.
  if (turns(t)) [rest, page] = [[0, 0], [0, 0]];
  const deep = keeps3d(s);
  const back = (s.backfaceVisibility ?? s.WebkitBackfaceVisibility) === "hidden" ? { backface: "hidden" } : null;
  if (!t.matrix && !deep && !back) {
    // El grupo gira en torno a su propio origen, la esquina de la caja: se desplaza para que lo fijo sea el transform-origin.
    const a = (t.rotate * Math.PI) / 180;
    const [fx, fy] = [Math.cos(a) * ox - Math.sin(a) * oy, Math.sin(a) * ox + Math.cos(a) * oy];
    return { place: { x: L + ox + t.tx - t.scale * fx, y: T + oy + t.ty - t.scale * fy, scale: t.scale, rotate: t.rotate }, rest, page };
  }
  const own = t.matrix ?? mat.multiply(mat.translation(t.tx, t.ty), mat.rotation(t.rotate), mat.scaling(t.scale));
  const matrix = mat.multiply(view ? mat.around(mat.perspective(view.d), view.x, view.y) : mat.IDENTITY, mat.translation(L, T), mat.around(own, ox, oy, oz));
  return { place: { matrix, box: [0, 0, W, H], ...back, ...(deep && { preserve3d: true }) }, rest, page };
}

/** Lo mismo que `placement` para una caja que no se transforma. */
export function unmoved(L, T, W, H, from) {
  const [x, y] = [css.toPixel(L), css.toPixel(T)];
  return { place: { x: x + W / 2 - W / 2, y: y + H / 2 - H / 2, scale: 1, rotate: 0 }, rest: [L - x, T - y], page: [from[0] + x, from[1] + y] };
}

/** La perspectiva que una caja pone a sus hijos: { d, x, y } (el punto de fuga, en sus coordenadas) o undefined. */
export function viewOf(s, W, H, opts, warn) {
  if (!isSet(s.perspective)) return undefined;
  try {
    const d = css.length(s.perspective, opts);
    if (typeof d !== "number") throw new Error(`"${s.perspective}" is not supported (use px, em or rem)`);
    const [x, y] = origin(s.perspectiveOrigin, W, H, opts);
    return { d, x, y };
  } catch (e) {
    warn(`perspective: ${e.message}`);
    return undefined;
  }
}

/** Si sus efectos hacen de una caja un contexto de apilado: se pinta entera de una vez y lo que se mezcla dentro no ve lo de detrás. */
export const stacks = (s) =>
  isLayer(s) || s.isolation === "isolate" || ["transform", "rotate", "scale", "translate", "perspective"].some((k) => isSet(s[k])) || s.transformStyle === "preserve-3d" ||
  /\b(transform|rotate|scale|translate|opacity|filter|perspective|clip-path|mask|mix-blend-mode|isolation)\b/.test(s.willChange ?? "");

/**
 * Filtros y mezcla de una caja de W x H con esquinas `radius`, como opciones de su group: { blur, filter, backdrop, blend,
 * isolate }, solo lo que lleve. `own`: si es un contexto de apilado (ver layerOf en layout.mjs).
 */
export function looks(s, W, H, radius, opts, warn, own) {
  const out = { blur: 0 };
  const read = (name, v) => {
    try {
      const f = css.filter(v, opts);
      for (const m of f.unsupported) warn(name === "filter" ? m : m.replace(/^filter/, name));
      return f;
    } catch (e) {
      warn(`${name}: ${e.message}`);
      return { blur: 0, steps: [] };
    }
  };
  const front = read("filter", s.filter);
  out.blur = front.blur;
  if (front.steps.length) out.filter = front.steps;
  const behind = read("backdropFilter", s.backdropFilter ?? s.WebkitBackdropFilter);
  const steps = behind.blur > 0 ? [{ kind: "blur", sigma: behind.blur }] : behind.steps;
  if (steps.length) out.backdrop = { filter: steps, x: 0, y: 0, width: W, height: H, radius };
  if (isSet(s.mixBlendMode, "normal")) {
    if (BLEND_MODES.includes(s.mixBlendMode)) out.blend = s.mixBlendMode;
    else warn(`mixBlendMode "${s.mixBlendMode}" is not supported`);
  }
  if (own) out.isolate = "auto"; // una capa solo si se nota (ver grouped en compose.mjs)
  return out;
}
