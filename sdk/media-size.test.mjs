// Tests del tamaño natural de las imágenes, con cabeceras hechas a mano.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, truncateSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sizeOfBytes, sizeOfSvg, sizeReader, turnOf } from "./media-size.mjs";

const pad = (...parts) => Buffer.concat([...parts.map((p) => Buffer.from(p)), Buffer.alloc(40)]);
const segment = (marker, body) => [0xff, marker, (body.length + 2) >> 8, (body.length + 2) & 255, ...body];
const frame = segment(0xc0, [8, 0, 100, 0, 200, 3]); // 100 de alto y 200 de ancho

test("PNG, GIF, BMP y WebP", () => {
  assert.deepEqual(sizeOfBytes(pad([0x89, 0x50, 0x4e, 0x47, 13, 10, 26, 10, 0, 0, 0, 13], "IHDR", [0, 0, 1, 44, 0, 0, 0, 200])), { w: 300, h: 200 });
  assert.deepEqual(sizeOfBytes(pad("GIF89a", [44, 1, 200, 0])), { w: 300, h: 200 });
  assert.deepEqual(sizeOfBytes(pad("BM", Buffer.alloc(16), [44, 1, 0, 0, 0x38, 0xff, 0xff, 0xff])), { w: 300, h: 200 });
  assert.deepEqual(sizeOfBytes(pad("RIFF", [0, 0, 0, 0], "WEBPVP8X", [0, 0, 0, 0, 0, 0, 0, 0], [43, 1, 0, 199, 0, 0])), { w: 300, h: 200 });
  assert.equal(sizeOfBytes(pad("nada")), null);
});

test("JPEG: el tamaño del marco, y de lado si lo dice su EXIF", () => {
  assert.deepEqual(sizeOfBytes(pad([0xff, 0xd8], segment(0xe0, Array(14).fill(0)), frame)), { w: 200, h: 100 });
  const tiff = [...Buffer.from("MM"), 0, 42, 0, 0, 0, 8, 0, 1, 1, 0x12, 0, 3, 0, 0, 0, 1, 0, 6, 0, 0];
  assert.deepEqual(sizeOfBytes(pad([0xff, 0xd8], segment(0xe1, [...Buffer.from("Exif\0\0"), ...tiff]), frame)), { w: 100, h: 200 });
  assert.deepEqual([pad([0xff, 0xd8], segment(0xe1, [...Buffer.from("Exif\0\0"), ...tiff]), frame), pad([0xff, 0xd8], frame)].map((f) => turnOf(f) >= 5), [true, false]);
});

test("de un archivo se lee el principio, no un vídeo entero", () => {
  const dir = mkdtempSync(join(tmpdir(), "fullgpu-size-"));
  const film = join(dir, "largo.mp4");
  writeFileSync(film, "ftyp");
  truncateSync(film, 3e9); // más de lo que cabe en un Buffer de readFileSync
  const asked = [];
  assert.deepEqual(sizeReader(dir, (src) => (asked.push(src), { w: 4, h: 2 }))("largo.mp4"), { w: 4, h: 2, ratio: 2 });
  assert.deepEqual(asked, ["largo.mp4"]);
});

test("PNG: de lado si lo dice su EXIF, vaya delante o detrás de los datos", () => {
  const chunk = (kind, data) => [0, 0, 0, data.length, ...Buffer.from(kind), ...data, 0, 0, 0, 0];
  const head = [0x89, ...Buffer.from("PNG\r\n\x1a\n"), ...chunk("IHDR", [0, 0, 0, 200, 0, 0, 0, 100, 8, 2, 0, 0, 0])];
  const exif = (o) => chunk("eXIf", [...Buffer.from("MM"), 0, 42, 0, 0, 0, 8, 0, 1, 1, 0x12, 0, 3, 0, 0, 0, 1, 0, o, 0, 0]);
  assert.deepEqual(sizeOfBytes(pad(head, exif(6))), { w: 100, h: 200 });
  assert.deepEqual(sizeOfBytes(pad(head, chunk("IDAT", [1, 2]), exif(8))), { w: 100, h: 200 });
  assert.deepEqual(sizeOfBytes(pad(head, exif(3))), { w: 200, h: 100 });
  // Del revés mide lo mismo, pero hay que girarla.
  assert.deepEqual([pad(head, exif(6)), pad(head, chunk("IDAT", [1, 2]), exif(3)), pad(head)].map(turnOf), [6, 3, 1]);
  assert.deepEqual(sizeOfBytes(pad(head, chunk("IDAT", [1, 2]))), { w: 200, h: 100 });
});

test("SVG: width y height, o la proporción del viewBox", () => {
  assert.deepEqual(sizeOfSvg('<svg width="20" height="10px">'), { w: 20, h: 10, ratio: 2 });
  assert.deepEqual(sizeOfSvg('<?xml version="1.0"?><svg viewBox="0 0 30 10" width="100%">'), { w: null, h: null, ratio: 3 });
  assert.deepEqual(sizeOfSvg("<svg width='60' viewBox='0 0 30 10'>"), { w: 60, h: 20, ratio: 3 });
});

test("sizeReader: archivos, data: y lo que no se puede leer", () => {
  const dir = mkdtempSync(join(tmpdir(), "fullgpu-size-"));
  writeFileSync(join(dir, "a.gif"), pad("GIF89a", [44, 1, 200, 0]));
  writeFileSync(join(dir, "a.avif"), pad("????????ftypavif"));
  const size = sizeReader(dir, () => ({ w: 40, h: 10 }));
  assert.deepEqual(size("a.gif"), { w: 300, h: 200, ratio: 1.5 });
  assert.deepEqual(size("a.avif"), { w: 40, h: 10, ratio: 4 }, "con ffprobe");
  assert.equal(size("no.png"), null);
  const idat = Buffer.alloc((1 << 20) + 12);
  idat.writeUInt32BE(1 << 20);
  idat.write("IDAT", 4);
  const exif = Buffer.concat([Buffer.from([0, 0, 0, 26]), Buffer.from("eXIfMM"), Buffer.from([0, 42, 0, 0, 0, 8, 0, 1, 1, 0x12, 0, 3, 0, 0, 0, 1, 0, 6, 0, 0]), Buffer.alloc(8)]);
  writeFileSync(join(dir, "largo.png"), Buffer.concat([Buffer.from([0x89, ...Buffer.from("PNG\r\n\x1a\n"), 0, 0, 0, 13, ...Buffer.from("IHDR"), 0, 0, 0, 200, 0, 0, 0, 100, 8, 2, 0, 0, 0, 0, 0, 0, 0]), idat, exif]));
  assert.deepEqual(size("largo.png"), { w: 100, h: 200, ratio: 0.5 }, "el EXIF va detrás de muchos datos");
  assert.deepEqual(size("data:image/svg+xml,%3Csvg width='4' height='2'%3E"), { w: 4, h: 2, ratio: 2 });
});
