// Transformaciones de una caja (transform, translate, rotate, scale, perspective, preserve-3d...) -> opciones de su group
// del SDK. Lo que ya hacía un group sin matriz (desplazar, escalar por igual y girar) se sigue diciendo así.
import * as css from "./css.mjs";
import * as mat from "../matrix.mjs";

/** Propiedades de este módulo, además de `transform`. */
export const EFFECT_PROPS = ["scale", "translate", "perspective", "perspectiveOrigin", "transformStyle", "backfaceVisibility", "WebkitBackfaceVisibility"];
/** Las que mueven o deforman un elemento: en uno en línea no hacen nada. */
export const TRANSFORMS = new Set(["transform", "transformOrigin", "rotate", "scale", "translate", "perspective", "perspectiveOrigin", "transformStyle", "backfaceVisibility"]);

const isSet = (v, none = "none") => v != null && String(v).trim() !== none && String(v).trim() !== "";

/** transform-origin o perspective-origin en una caja de w x h -> [x, y, z]. */
export function origin(v, w, h, opts) {
  const words = { left: "0%", top: "0%", center: "50%", right: "100%", bottom: "100%" };
  const parts = (v == null ? "50% 50%" : String(v)).trim().split(/\s+/);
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
    const at = parts.findIndex((p) => /(deg|rad|turn)$/.test(p));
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
  const one = (k, none) => isSet(s[k], none);
  const clips = ["overflow", "overflowX", "overflowY"].some((k) => s[k] != null && !/^visible\b/.test(s[k]));
  return !(clips || Number(s.opacity ?? 1) < 1 || ["filter", "clipPath", "mask", "maskImage", "WebkitMask", "WebkitMaskImage", "backdropFilter", "WebkitBackdropFilter"].some((k) => one(k)) || one("mixBlendMode", "normal") || s.isolation === "isolate");
}

/**
 * Colocación del group de una caja que está en (L, T) y mide W x H: { x, y, scale, rotate } o { matrix, ... }, y `moved`, si
 * algo la transforma. `view`: la perspectiva que le pone su padre (ver viewOf).
 */
export function placement(s, { L, T, W, H }, view, opts, warn) {
  let t = { tx: 0, ty: 0, scale: 1, rotate: 0 };
  let [ox, oy, oz] = [W / 2, H / 2, 0];
  try {
    t = css.transform(wholeTransform(s), W, H, opts);
    [ox, oy, oz] = origin(s.transformOrigin, W, H, opts);
  } catch (e) {
    warn(e.message);
  }
  const deep = keeps3d(s);
  const back = (s.backfaceVisibility ?? s.WebkitBackfaceVisibility) === "hidden" ? { backface: "hidden" } : null;
  if (!t.matrix && !deep && !back) {
    // El grupo gira en torno a su propio origen, la esquina de la caja: se desplaza para que lo fijo sea el transform-origin.
    const a = (t.rotate * Math.PI) / 180;
    const [fx, fy] = [Math.cos(a) * ox - Math.sin(a) * oy, Math.sin(a) * ox + Math.cos(a) * oy];
    return { x: L + ox + t.tx - t.scale * fx, y: T + oy + t.ty - t.scale * fy, scale: t.scale, rotate: t.rotate, moved: Boolean(t.tx || t.ty || t.rotate || t.scale !== 1) };
  }
  const own = t.matrix ?? mat.multiply(mat.translation(t.tx, t.ty), mat.rotation(t.rotate), mat.scaling(t.scale));
  const matrix = mat.multiply(view ? mat.around(mat.perspective(view.d), view.x, view.y) : mat.IDENTITY, mat.translation(L, T), mat.around(own, ox, oy, oz));
  return { matrix, box: [0, 0, W, H], ...back, ...(deep && { preserve3d: true }), moved: true };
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
