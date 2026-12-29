// <iframe>: su página solo la sabe pintar un navegador, así que aquí es una foto de ella (sdk/pages.mjs) como mapa de bits.

const NATURAL = { width: 300, height: 150 }; // lo que mide sin decir nada

/** Un tamaño escrito como atributo de HTML: "300", "300px" y "50%". */
function dimension(v) {
  const [, n, unit] = /^\s*\+?(\d+(?:\.\d+)?|\.\d+)(%?)/.exec(String(v ?? "")) ?? [];
  return n == null ? undefined : unit ? `${n}%` : Number(n);
}

/** Lo que el navegador le da: un borde hundido, y lo que dicen sus atributos. */
export function frameStyle({ width, height, frameBorder }) {
  const [w, h] = [dimension(width), dimension(height)];
  // Como en HTML, un frameborder que no es un número quita el borde: "no".
  return { ...(w != null && { width: w }), ...(h != null && { height: h }), border: "2px inset", ...(frameBorder != null && !parseInt(frameBorder, 10) && { borderWidth: 0 }) };
}

/** Tamaño natural en un lado (0: ancho, 1: alto): no guarda ninguna proporción. */
export const natural = (axis) => (axis ? NATURAL.height : NATURAL.width);

const ATTRIBUTES = ["sandbox", "allow", "allowFullScreen", "referrerPolicy", "scrolling", "marginWidth", "marginHeight", "name", "csp"];
/** Los atributos que cambian lo que la página puede hacer o cómo se ve. Como en React, un booleano solo vale donde lo admite HTML. */
function attributesOf(props) {
  const out = {};
  for (const k of ATTRIBUTES) {
    const v = props[k];
    if (k === "allowFullScreen" ? v : v != null && typeof v !== "boolean") out[k.toLowerCase()] = k === "allowFullScreen" ? "" : String(v);
  }
  return out;
}

const STEP = Math.SQRT2;
const seen = new WeakMap(); // cámara -> contenido -> ampliaciones
/**
 * A qué ampliación se hace la foto de un contenido que se ve a `zoom` en el fotograma `f`: a esa, salvo si está cambiando. Entonces
 * vale una hecha un poco más grande, para no hacer una por fotograma.
 */
export function zoomOf(pages, content, zoom, f) {
  if (!seen.has(pages)) seen.set(pages, new Map());
  const all = seen.get(pages);
  const own = all.get(content) ?? { taken: new Set(), at: f, now: new Set(), before: null };
  all.delete(content); // al final: el usado más recientemente
  all.set(content, own);
  if (all.size > 100) all.delete(all.keys().next().value);
  if (own.at !== f) Object.assign(own, { at: f, before: own.now, now: new Set() });
  own.now.add(zoom);
  const take = (z) => (own.taken.add(z), z);
  if (own.taken.has(zoom) || !own.before || own.before.has(zoom)) return take(zoom);
  const near = [...own.taken].filter((z) => z >= zoom && z <= zoom * STEP);
  return near.length ? Math.min(...near) : take(STEP ** Math.ceil(Math.log(zoom) / Math.log(STEP) - 1e-9));
}

const round = (v) => Math.round(v * 1e4) / 1e4;
const NOTHING = { data: new Uint8Array(4), width: 1, height: 1 };

/**
 * Nodo del SDK de la página de un <iframe> en `spot`, o ninguno si no tiene. `pages`: { capture(spec) } hace la foto; en el reproductor web no hay
 * quien la haga, y al hacer un paquete { visit(src) } se entera de qué página es. `say(mensaje)`: los avisos; `colorScheme`: el del elemento.
 */
export function pageNode({ props }, spot, radius, { pages, scale, say, colorScheme }) {
  const { src, srcDoc, delayRenderTimeoutInMilliseconds: timeout, delayRenderRetries: retries } = props;
  if (props.ref) say("<iframe ref> stays empty: the page is drawn by another program, so there is no contentWindow to talk to (pass it what it needs in its src or srcDoc)");
  if (srcDoc == null && !src) return [];
  if (!pages?.capture) {
    say(`<iframe> is not drawn in the web player, whose canvas cannot show a web page (a render does draw it): ${srcDoc == null ? String(src).replace(/[?#].*$/, "").slice(0, 200) : "its srcDoc"}`);
    if (srcDoc == null) pages?.visit?.(String(src));
    return [];
  }
  const content = { ...(srcDoc == null ? { src: String(src) } : { srcDoc: String(srcDoc) }), width: spot.width, height: spot.height, scale };
  const rest = { attributes: attributesOf(props), ...(colorScheme && { colorScheme }), ...(timeout != null && { timeout }), ...(retries != null && { retries }) };
  const shown = (s, f, turned) => {
    const key = JSON.stringify([content, rest]);
    // Girada, el motor la vuelve a muestrear: con el doble de píxeles las letras no salen borrosas.
    const spec = { ...content, zoom: zoomOf(pages, key, round(s / scale), f) * (turned ? 2 : 1), ...rest };
    const data = async () => {
      const { notes, ...picture } = await pages.capture(spec);
      for (const n of notes) say(`<iframe>: ${n}`);
      return picture.data ? picture : NOTHING;
    };
    return { key: `iframe ${spec.zoom} ${key}`, data };
  };
  return [{ type: "bitmap", shown, ...spot, radius }];
}
