// Tamaños naturales que se saben leyendo un texto, sin nada de Node: los usan media-size.mjs, compose.mjs y el reproductor web.

/** Tamaño de un SVG: { w, h } con lo que diga (o null) y `ratio`, el de su viewBox si no lo dicen los dos. */
export function sizeOfSvg(markup) {
  const tag = markup.match(/<svg\b[^>]*>/i)?.[0] ?? "";
  const attr = (name) => tag.match(new RegExp(`\\s${name}\\s*=\\s*["']([^"']*)["']`, "i"))?.[1];
  const px = (v) => (/^\s*[\d.]+(px)?\s*$/.test(v ?? "") ? parseFloat(v) : null);
  const [, , vw, vh] = (attr("viewBox") ?? "").trim().split(/[\s,]+/).map(Number);
  let [w, h] = [px(attr("width")), px(attr("height"))];
  const ratio = w && h ? w / h : vw > 0 && vh > 0 ? vw / vh : null;
  if (ratio && w && !h) h = w / ratio;
  if (ratio && h && !w) w = h * ratio;
  return { w, h, ratio };
}

/** El texto de un `data:image/svg+xml`, o null si `src` no lo es. `decodeBase64`: el de #platform. */
export function svgOfData(src, decodeBase64) {
  const [, base64, data] = /^data:image\/svg\+xml[^,]*?(;base64)?,(.*)$/s.exec(src) ?? [];
  if (data == null) return null;
  if (base64) return decodeBase64(data);
  try {
    return decodeURIComponent(data);
  } catch {
    return data;
  }
}

/** La pista que se ve, de lo que dice ffprobe: la primera que no es una carátula, la misma que decodifica el motor (native/src/source.rs). */
export const picture = ({ streams = [] }) => streams.find((s) => (s.codec_type ?? "video") === "video" && !s.disposition?.attached_pic);

/** Su tamaño: con el giro del archivo (los vídeos de móvil en vertical) y con la forma de sus píxeles. */
export function shownSize(info) {
  const track = picture(info);
  if (!track) return null;
  let { width: w, height: h } = track;
  const [n, d] = (track.sample_aspect_ratio ?? "1:1").split(":").map(Number);
  if (n > 0 && d > 0) [w, h] = n > d ? [(w * n) / d, h] : [w, (h * d) / n];
  const angle = track.side_data_list?.find((s) => s.rotation != null)?.rotation ?? 0;
  return Math.abs(Math.round(angle / 90)) % 2 ? { w: h, h: w } : { w, h };
}
