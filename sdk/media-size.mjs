// Tamaño natural de una imagen leyendo solo su cabecera (PNG, JPEG, WebP, GIF, BMP) o el marcado de un SVG. Hace falta para
// object-fit, background-size y las <Img> sin ancho o sin alto; lo demás no lee ningún archivo.
import { closeSync, openSync, readFileSync, readSync } from "node:fs";
import { mediaPath } from "./media-cache.mjs";
import { sizeOfSvg, svgOfData } from "./natural-size.mjs";

export { sizeOfSvg };

/** Cómo dice el EXIF de un JPEG o de un PNG que hay que girar la imagen: 1 es como está. */
export function turnOf(b) {
  const [mark, skip] = b[0] === 0xff ? ["Exif\0\0", 6] : ["eXIf", 4];
  const at = b.indexOf(mark, 0, "latin1");
  return at < 0 ? 1 : orientation(b.subarray(at + skip));
}

/** Tamaño de un JPEG: el de su marco (SOFn), girado si su EXIF dice que la foto está de lado. */
function jpeg(b) {
  let turned = false;
  for (let i = 2; i + 9 < b.length && b[i] === 0xff; ) {
    const [marker, length] = [b[i + 1], b.readUInt16BE(i + 2)];
    if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) {
      const [h, w] = [b.readUInt16BE(i + 5), b.readUInt16BE(i + 7)];
      return turned ? { w: h, h: w } : { w, h };
    }
    if (marker === 0xe1 && b.toString("latin1", i + 4, i + 10) === "Exif\0\0") turned = orientation(b.subarray(i + 10, i + 2 + length)) >= 5;
    i += 2 + length;
  }
  return null;
}

function orientation(tiff) {
  try {
    const little = tiff.toString("latin1", 0, 2) === "II";
    const [u16, u32] = little ? [(o) => tiff.readUInt16LE(o), (o) => tiff.readUInt32LE(o)] : [(o) => tiff.readUInt16BE(o), (o) => tiff.readUInt32BE(o)];
    const dir = u32(4);
    for (let k = 0; k < u16(dir); k++) if (u16(dir + 2 + 12 * k) === 0x0112) return u16(dir + 10 + 12 * k);
  } catch {
    // EXIF cortado: como si no lo hubiera
  }
  return 1;
}

/** Tamaño de un PNG, girado si lo dice su EXIF. */
function png(b) {
  const [w, h] = [b.readUInt32BE(16), b.readUInt32BE(20)];
  for (let i = 8; i + 8 <= b.length; i += 12 + b.readUInt32BE(i)) {
    if (b.toString("latin1", i + 4, i + 8) === "eXIf" && orientation(b.subarray(i + 8)) >= 5) return { w: h, h: w };
  }
  return { w, h };
}

function webp(b) {
  const kind = b.toString("latin1", 12, 16);
  if (kind === "VP8X") return { w: 1 + b.readUIntLE(24, 3), h: 1 + b.readUIntLE(27, 3) };
  if (kind === "VP8L") return { w: 1 + (b.readUInt32LE(21) & 0x3fff), h: 1 + ((b.readUInt32LE(21) >> 14) & 0x3fff) };
  return { w: b.readUInt16LE(26) & 0x3fff, h: b.readUInt16LE(28) & 0x3fff };
}

/** Tamaño de los bytes de una imagen, o null si no es de una clase conocida. */
export function sizeOfBytes(b) {
  if (b.length < 26) return null;
  if (b.readUInt32BE(0) === 0x89504e47) return png(b);
  if (b.readUInt16BE(0) === 0xffd8) return jpeg(b);
  if (b.toString("latin1", 0, 4) === "RIFF" && b.toString("latin1", 8, 12) === "WEBP") return webp(b);
  if (b.toString("latin1", 0, 3) === "GIF") return { w: b.readUInt16LE(6), h: b.readUInt16LE(8) };
  if (b.toString("latin1", 0, 2) === "BM") return { w: b.readInt32LE(18), h: Math.abs(b.readInt32LE(22)) };
  return null;
}

const HEAD = 1 << 20; // de sobra para las cabeceras, también las de un JPEG con miniatura y perfil de color

/** El principio de un archivo: puede ser un vídeo de varios GB. */
function headOf(file) {
  const fd = openSync(file);
  try {
    const bytes = Buffer.alloc(HEAD);
    return bytes.subarray(0, readSync(fd, bytes, 0, HEAD, 0));
  } finally {
    closeSync(fd);
  }
}

/**
 * Lector de tamaños de una carpeta de medios: `size(src)` -> { w, h, ratio } o null si no se sabe. Lee cada archivo una vez;
 * `probe(src)` (ffprobe) se queda con los formatos que no conoce.
 */
export function sizeReader(mediaRoot, probe = () => null) {
  const known = new Map();
  const read = (src) => {
    const markup = svgOfData(src, (data) => Buffer.from(data, "base64").toString("utf8"));
    if (markup != null) return sizeOfSvg(markup);
    try {
      const file = mediaPath(mediaRoot, src);
      if (/\.svg$/i.test(src)) return sizeOfSvg(readFileSync(file, "utf8"));
      const head = headOf(file);
      let size = sizeOfBytes(head);
      if (size && head.length === HEAD) size = sizeOfBytes(readFileSync(file)); // el EXIF de un PNG puede ir al final
      size ??= probe(src);
      return size && { ...size, ratio: size.w / size.h };
    } catch {
      return null;
    }
  };
  return (src) => {
    if (!known.has(src)) known.set(src, read(src));
    return known.get(src);
  };
}
