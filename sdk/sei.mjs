// Los subtítulos CEA-608 dentro de H.264 y H.265: un mensaje SEI en cada fotograma, con el formato de ATSC A/53 (parte 4), que es donde los
// buscan los televisores, los reproductores y los programas de edición.

const NAL = { h264: { header: [0x06], type: (b) => b & 31, sei: [6], isSlice: (t) => t >= 1 && t <= 5 }, h265: { header: [0x4e, 0x01], type: (b) => (b >> 1) & 63, sei: [39, 40], isSlice: (t) => t < 32 } };
const MARK = Buffer.from([0xb5, 0x00, 0x31, 0x47, 0x41, 0x39, 0x34, 0x03]); // Estados Unidos, ATSC, "GA94", cc_data

/** Dentro de una unidad no puede haber 00 00 seguido de 00 a 03: sería el comienzo de otra. */
function escape(bytes) {
  const out = [];
  let zeros = 0;
  for (const b of bytes) {
    if (zeros === 2 && b <= 3) (out.push(3), (zeros = 0));
    out.push(b);
    zeros = b === 0 ? zeros + 1 : 0;
  }
  return Buffer.from(out);
}

function unescape(bytes) {
  const out = [];
  let zeros = 0;
  for (const b of bytes) {
    if (zeros >= 2 && b === 3) {
      zeros = 0;
      continue;
    }
    out.push(b);
    zeros = b === 0 ? zeros + 1 : 0;
  }
  return Buffer.from(out);
}

/** La unidad SEI con los pares de un fotograma. Hay 600 tríos por segundo: los que sobran van vacíos. */
export function captionSei(codec, pairs, fps) {
  const first = pairs.flatMap((w) => [0xfc, w >> 8, w & 255]);
  // El segundo campo va vacío, uno por cada par del primero; a 50 o 60 por segundo, en los fotogramas en los que no toca el primero.
  const second = Array(fps > 40 ? (pairs.length ? 0 : 1) : Math.max(1, pairs.length)).fill([0xfd, 0x80, 0x80]).flat();
  const count = Math.min(31, Math.max((first.length + second.length) / 3, Math.round(600 / fps)));
  const data = [...first, ...second];
  while (data.length < count * 3) data.push(0xfa, 0, 0);
  const payload = [...MARK, 0xc0 | count, 0xff, ...data, 0xff];
  return Buffer.concat([Buffer.from(NAL[codec].header), escape([4, payload.length, ...payload]), Buffer.from([0x80])]);
}

/** Los mensajes de una unidad SEI: [{ type, data }]. */
function messages(nal, codec) {
  const bytes = unescape(nal.subarray(NAL[codec].header.length));
  const out = [];
  for (let i = 0; i + 2 < bytes.length; ) {
    let [type, size] = [0, 0];
    while (bytes[i] === 255) (type += 255), i++;
    type += bytes[i++];
    while (bytes[i] === 255) (size += 255), i++;
    size += bytes[i++];
    out.push({ type, data: bytes.subarray(i, i + size) });
    i += size;
  }
  return out;
}

const isCaption = ({ type, data }) => type === 4 && data.subarray(0, MARK.length).equals(MARK);
export const hasCaptions = (nal, codec) => NAL[codec].sei.includes(NAL[codec].type(nal[0])) && messages(nal, codec).some(isCaption);

/** Un fotograma (unidades con su tamaño delante, en `width` octetos) con `sei` antes de la imagen y sin los subtítulos que tuviera. */
export function withSei(sample, sei, codec, width) {
  const { type, isSlice, sei: kinds, header } = NAL[codec];
  const parts = [];
  const add = (nal) => {
    const size = Buffer.alloc(width);
    size.writeUIntBE(nal.length, 0, width);
    parts.push(size, nal);
  };
  let pending = true;
  for (let i = 0; i + width <= sample.length; ) {
    const size = sample.readUIntBE(i, width);
    const nal = sample.subarray(i + width, i + width + size);
    i += width + size;
    if (!nal.length) continue;
    const kind = type(nal[0]);
    if (pending && isSlice(kind)) (add(sei), (pending = false));
    if (kinds.includes(kind) && hasCaptions(nal, codec)) {
      const rest = messages(nal, codec).filter((m) => !isCaption(m));
      if (!rest.length) continue;
      const sizeOf = (n) => [...Array(Math.floor(n / 255)).fill(255), n % 255];
      add(Buffer.concat([nal.subarray(0, header.length), escape(rest.flatMap((m) => [...sizeOf(m.type), ...sizeOf(m.data.length), ...m.data])), Buffer.from([0x80])]));
    } else add(nal);
  }
  return Buffer.concat(parts);
}
