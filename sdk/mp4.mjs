// Lo justo de MP4 y MOV para cambiar los fotogramas de un vídeo sin tocar nada más: sus cajas, dónde está cada muestra y a qué hora se ve.
import { open } from "node:fs/promises";

const PARENTS = ["moov", "trak", "mdia", "minf", "stbl", "edts"];

function parse(data) {
  const boxes = [];
  for (let i = 0; i + 8 <= data.length; ) {
    let size = data.readUInt32BE(i);
    const type = data.toString("latin1", i + 4, i + 8);
    let head = 8;
    if (size === 1) (size = Number(data.readBigUInt64BE(i + 8))), (head = 16);
    if (size === 0) size = data.length - i;
    if (size < head || i + size > data.length) throw new Error("the file is damaged");
    const body = data.subarray(i + head, i + size);
    boxes.push(PARENTS.includes(type) ? { type, kids: parse(body) } : { type, body });
    i += size;
  }
  return boxes;
}

const u32 = (...ns) => {
  const b = Buffer.alloc(ns.length * 4);
  ns.forEach((n, i) => b.writeUInt32BE(n >>> 0, i * 4));
  return b;
};
export const box = (type, ...parts) => {
  const body = Buffer.concat(parts);
  return Buffer.concat([u32(body.length + 8), Buffer.from(type, "latin1"), body]);
};
const write = (b) => (b.kids ? box(b.type, ...b.kids.map(write)) : box(b.type, b.body));
const find = (b, ...path) => path.reduce((at, type) => at?.kids?.find((k) => k.type === type), b);

/** Las cajas de fuera: [{ type, at, head, size }]. */
async function outside(file, total) {
  const boxes = [];
  const head = Buffer.alloc(16);
  for (let at = 0; at + 8 <= total; ) {
    await file.read(head, 0, 16, at);
    let size = head.readUInt32BE(0);
    let start = 8;
    if (size === 1) (size = Number(head.readBigUInt64BE(8))), (start = 16);
    if (size === 0) size = total - at;
    if (size < start) throw new Error("the file is damaged");
    boxes.push({ type: head.toString("latin1", 4, 8), at, head: start, size });
    at += size;
  }
  return boxes;
}

/** Los trozos de una pista: [{ at, first, sizes }], con el número de su primera muestra y lo que ocupa cada una. */
function chunksOf(table) {
  const stsz = find(table, "stsz")?.body;
  const stsc = find(table, "stsc")?.body;
  const wide = find(table, "co64")?.body;
  const narrow = find(table, "stco")?.body;
  if (!stsz || !stsc || !(wide ?? narrow)) throw new Error("the file has no list of samples");
  const [same, count] = [stsz.readUInt32BE(4), stsz.readUInt32BE(8)];
  const sizes = same ? null : Array.from({ length: count }, (_, i) => stsz.readUInt32BE(12 + 4 * i));
  const runs = Array.from({ length: stsc.readUInt32BE(4) }, (_, i) => [stsc.readUInt32BE(8 + 12 * i), stsc.readUInt32BE(12 + 12 * i)]);
  const n = (wide ?? narrow).readUInt32BE(4);
  const chunks = [];
  let first = 0;
  for (let i = 0, run = 0; i < n; i++) {
    while (run + 1 < runs.length && runs[run + 1][0] <= i + 1) run++;
    const many = Math.min(runs[run][1], count - first);
    chunks.push({ at: wide ? Number(wide.readBigUInt64BE(8 + 8 * i)) : narrow.readUInt32BE(8 + 4 * i), first, count: many, sizes: sizes ? sizes.slice(first, first + many) : null, bytes: sizes ? sizes.slice(first, first + many).reduce((a, b) => a + b, 0) : many * same });
    first += many;
  }
  return chunks;
}

/** El segundo en el que se ve cada muestra de una pista, en el orden en el que están. */
function timesOf(trak) {
  const mdhd = find(trak, "mdia", "mdhd").body;
  const scale = mdhd.readUInt32BE(mdhd[0] === 1 ? 20 : 12);
  const table = find(trak, "mdia", "minf", "stbl");
  const runs = (type, read) => {
    const b = find(table, type)?.body;
    return b ? Array.from({ length: b.readUInt32BE(4) }, (_, i) => [b.readUInt32BE(8 + 8 * i), read(b, 12 + 8 * i)]).flatMap(([n, v]) => Array(n).fill(v)) : [];
  };
  const steps = runs("stts", (b, i) => b.readUInt32BE(i));
  const shifts = runs("ctts", (b, i) => b.readInt32BE(i));
  let start = 0; // lo que se salta la lista de edición
  const elst = find(trak, "edts", "elst")?.body;
  for (let i = 0; elst && i < elst.readUInt32BE(4); i++) {
    const at = 8 + i * (elst[0] === 1 ? 20 : 12);
    const from = elst[0] === 1 ? Number(elst.readBigInt64BE(at + 8)) : elst.readInt32BE(at + 4);
    if (from >= 0) {
      start = from;
      break;
    }
  }
  let t = 0;
  return steps.map((step, i) => {
    const shown = (t + (shifts[i] ?? 0) - start) / scale;
    t += step;
    return shown;
  });
}

/** Códec, tamaño de los tamaños de unidad y tiempos de la pista de vídeo H.264 o H.265, o null si no la hay. */
function videoOf(trak) {
  if (find(trak, "mdia", "hdlr")?.body.toString("latin1", 8, 12) !== "vide") return null;
  const stsd = find(trak, "mdia", "minf", "stbl", "stsd").body;
  const name = stsd.toString("latin1", 12, 16);
  const codec = { avc1: "h264", avc3: "h264", hvc1: "h265", hev1: "h265" }[name];
  const at = codec ? stsd.indexOf(codec === "h264" ? "avcC" : "hvcC", 0, "latin1") + 4 : 0;
  return at > 4 ? { trak, codec, width: (stsd[at + (codec === "h264" ? 4 : 21)] & 3) + 1, times: timesOf(trak) } : null;
}

/**
 * Copia un MP4 o MOV con los fotogramas de su vídeo H.264 o H.265 cambiados: `change({ codec, times })` recibe los segundos en los que se ve
 * cada uno, en orden, y da la función (muestra, puesto, octetos del tamaño) => muestra nueva. Lo demás se queda como estaba. El índice pasa delante, para que se
 * pueda ver mientras se descarga. false: no es uno que sepa leer (fragmentado, por ejemplo), y no escribe nada.
 */
export async function rewrite(input, output, change, { signal } = {}) {
  const from = await open(input, "r");
  let to;
  try {
    const { size: total } = await from.stat();
    const boxes = await outside(from, total);
    const index = boxes.find((b) => b.type === "moov");
    if (!index || boxes.some((b) => b.type === "moof")) return false;
    const data = Buffer.alloc(index.size - index.head);
    await from.read(data, 0, data.length, index.at + index.head);
    const moov = { type: "moov", kids: parse(data) };
    const traks = moov.kids.filter((b) => b.type === "trak");
    const video = traks.map(videoOf).find(Boolean);
    if (!video) return false;
    const order = video.times.map((t, i) => [t, i]).sort((a, b) => a[0] - b[0] || a[1] - b[1]);
    const place = [];
    order.forEach(([, i], k) => (place[i] = k));
    const changed = change({ codec: video.codec, times: order.map(([t]) => t) });

    const tables = traks.map((trak) => find(trak, "mdia", "minf", "stbl"));
    const chunks = tables.flatMap((table, track) => chunksOf(table).map((c, i) => ({ ...c, track, i }))).sort((a, b) => a.at - b.at);
    const mine = traks.indexOf(video.trak);
    const read = async (c) => {
      signal?.throwIfAborted();
      const bytes = Buffer.alloc(c.bytes);
      for (let done = 0; done < c.bytes; ) {
        const { bytesRead } = await from.read(bytes, done, c.bytes - done, c.at + done);
        if (!bytesRead) throw new Error("the file is cut short");
        done += bytesRead;
      }
      if (c.track !== mine) return [bytes];
      let at = 0;
      return Array.from({ length: c.count }, (_, k) => {
        const size = c.sizes?.[k] ?? c.bytes / c.count;
        const sample = bytes.subarray(at, (at += size));
        return changed(sample, place[c.first + k], video.width);
      });
    };
    // Una vuelta para saber lo que ocupa cada una, que va en el índice, y otra para escribirlas.
    const sizes = [];
    let length = 0;
    for (const c of chunks) {
      c.offset = length;
      if (c.track !== mine) {
        length += c.bytes;
        continue;
      }
      for (const [k, s] of (await read(c)).entries()) {
        sizes[c.first + k] = s.length;
        length += s.length;
      }
    }
    const wide = total + length > 2 ** 32 - 2 ** 20;
    const table = tables[mine];
    table.kids.find((b) => b.type === "stsz").body = u32(0, 0, sizes.length, ...sizes);
    const place64 = (offsets) => {
      const b = Buffer.alloc(offsets.length * 8);
      offsets.forEach((o, i) => b.writeBigUInt64BE(BigInt(o), i * 8));
      return b;
    };
    const setOffsets = (start) => tables.forEach((t, track) => {
      const own = chunks.filter((c) => c.track === track).sort((a, b) => a.i - b.i).map((c) => start + c.offset);
      const at = t.kids.findIndex((b) => b.type === "stco" || b.type === "co64");
      t.kids[at] = wide ? { type: "co64", body: Buffer.concat([u32(0, own.length), place64(own)]) } : { type: "stco", body: Buffer.concat([u32(0, own.length), ...own.map((o) => u32(o))]) };
    });
    const before = [];
    for (const b of boxes.filter((b) => !["moov", "mdat", "free", "skip", "wide"].includes(b.type))) {
      const bytes = Buffer.alloc(b.size);
      await from.read(bytes, 0, b.size, b.at);
      before.push(bytes);
    }
    setOffsets(0);
    const head = wide ? 16 : 8;
    setOffsets(before.reduce((n, b) => n + b.length, 0) + write(moov).length + head);
    const mdat = Buffer.alloc(head);
    mdat.write("mdat", 4, "latin1");
    if (wide) (mdat.writeUInt32BE(1, 0), mdat.writeBigUInt64BE(BigInt(length + head), 8));
    else mdat.writeUInt32BE(length + head, 0);
    to = await open(output, "w");
    await to.writeFile(Buffer.concat([...before, write(moov), mdat]));
    for (const c of chunks) await to.writeFile(Buffer.concat(await read(c)));
    return true;
  } finally {
    await to?.close();
    await from.close();
  }
}

/** Un MOV con solo una pista c608: un trozo de `frames` (los pares de cada fotograma) cada `den`/`num` segundos. */
export function captionMovie(frames, [num, den]) {
  const second = num / den > 40;
  const bytes = (words) => Buffer.from(words.flatMap((w) => [w >> 8, w & 255]));
  const samples = frames.map((pairs) => {
    const blank = pairs.length ? (second ? [] : pairs.map(() => 0x8080)) : [0x8080];
    return Buffer.concat([...(pairs.length ? [box("cdat", bytes(pairs))] : []), ...(blank.length ? [box("cdt2", bytes(blank))] : [])]);
  });
  const matrix = u32(0x10000, 0, 0, 0, 0x10000, 0, 0, 0, 0x40000000);
  const length = frames.length * den;
  const ftyp = box("ftyp", Buffer.from("qt  "), u32(0x200), Buffer.from("qt  "));
  const moov = (at) =>
    box("moov",
      box("mvhd", u32(0, 0, 0, num, length, 0x10000, 0x01000000, 0, 0), matrix, u32(0, 0, 0, 0, 0, 0, 2)),
      box("trak",
        box("tkhd", u32(7, 0, 0, 1, 0, length, 0, 0, 0, 0), matrix, u32(0, 0)),
        box("mdia",
          box("mdhd", u32(0, 0, 0, num, length, 0x55c40000)),
          box("hdlr", u32(0), Buffer.from("mhlrclcp"), u32(0, 0, 0), Buffer.from([0])),
          box("minf",
            box("gmhd", box("gmin", u32(0, 0x00408000, 0x80008000, 0))),
            box("dinf", box("dref", u32(0, 1), box("url ", u32(1)))),
            box("stbl",
              box("stsd", u32(0, 1), box("c608", u32(0, 1))),
              box("stts", u32(0, 1, frames.length, den)),
              box("stsc", u32(0, 1, 1, frames.length, 1)),
              box("stsz", u32(0, 0, frames.length, ...samples.map((s) => s.length))),
              box("stco", u32(0, 1, at)))))));
  return Buffer.concat([ftyp, moov(ftyp.length + moov(0).length + 8), box("mdat", ...samples)]);
}
