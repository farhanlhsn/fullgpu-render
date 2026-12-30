// Una fuente de prueba (TrueType) hecha a mano: con letras que son rectángulos se sabe qué píxeles pinta y cuánto mide un texto.

/** Una fuente en la que cada letra de la «a» a la «z» es un bloque de 1 em de alto y `wide` em de ancho. Con `tnum`, los em que mide con esa función de la fuente. */
export function blocks(wide, { tnum } = {}) {
  const w = wide * 1000;
  const widths = [w, ...(tnum ? [tnum * 1000] : [])];
  const widest = Math.max(...widths);
  const u16 = (...v) => Buffer.from(v.flatMap((n) => [(n >> 8) & 255, n & 255]));
  const u32 = (...v) => Buffer.concat(v.map((n) => u16(n >>> 16, n & 65535)));
  const letters = Array.from({ length: 26 }, (_, i) => 97 + i);
  const map = [[...letters, 0xffff], [0], [...letters, 0xffff], [...letters.map((c) => 1 - c), 1], [...letters, 0xffff].map(() => 0)].flat();
  const glyphs = widths.map((w) => Buffer.concat([u16(1, 0, 0, w, 1000, 3, 0), Buffer.from([1, 1, 1, 1]), u16(0, 0, w, 0), u16(0, 1000, 0, -1000)])); // un rectángulo
  const tag = (s) => u16(...[0, 2].map((i) => s.charCodeAt(i) * 256 + s.charCodeAt(i + 1)));
  // Una sustitución: con la función «tnum», en vez del glifo 1 va el 2.
  const swap = () => Buffer.concat([u16(1, 0, 10, 30, 44), u16(1), tag("DFLT"), u16(8, 4, 0, 0, 0xffff, 1, 0), u16(1), tag("tnum"), u16(8, 0, 1, 0), u16(1, 4, 1, 0, 1, 8, 1, 6, 1, 1, 1, 1)]);
  const names = [[1, "Blocks"], [2, "Regular"], [4, "Blocks"], [6, "Blocks"]].map(([id, s]) => [id, u16(...[...s].map((c) => c.charCodeAt(0)))]);
  let at = 0;
  const tables = {
    ...(tnum && { GSUB: swap() }),
    "OS/2": Buffer.concat([u16(4, w, 400, 5, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0), Buffer.alloc(10), u32(1, 0, 0, 0), Buffer.from("TEST"), u16(64, 97, 122, 1000, 0, 0, 1000, 0), u32(1, 0), u16(500, 1000, 0, 32, 1)]),
    cmap: Buffer.concat([u16(0, 1, 3, 1), u32(12), u16(4, 16 + map.length * 2 - 2, 0, 54, 32, 4, 22), u16(...map)]),
    glyf: Buffer.concat(glyphs),
    head: Buffer.concat([u32(0x10000, 0x10000, 0, 0x5f0f3cf5), u16(3, 1000), Buffer.alloc(16), u16(0, 0, widest, 1000, 0, 8, 2, 0, 0)]),
    hhea: u16(1, 0, 1000, 0, 0, widest, 0, 0, widest, 1, 0, 0, 0, 0, 0, 0, 0, 1 + widths.length),
    hmtx: u16(w, 0, ...widths.flatMap((w) => [w, 0])),
    loca: u16(0, ...glyphs.map((g, i) => (i * g.length) / 2), (glyphs.length * glyphs[0].length) / 2),
    maxp: u16(1, 0, 1 + widths.length, 4, 1, 0, 0, 1, 0, 0, 0, 0, 0, 0, 0, 0),
    name: Buffer.concat([u16(0, names.length, 6 + names.length * 12), ...names.map(([id, s]) => u16(3, 1, 0x409, id, s.length, (at += s.length) - s.length)), ...names.map(([, s]) => s)]),
    post: Buffer.concat([u32(0x30000, 0), u16(0, 0), u32(0, 0, 0, 0, 0)]),
  };
  const list = Object.entries(tables);
  let offset = 12 + list.length * 16;
  const [dir, body] = [[], []];
  for (const [tag, t] of list) {
    const padded = Buffer.concat([t, Buffer.alloc(-t.length & 3)]);
    let sum = 0;
    for (let i = 0; i < padded.length; i += 4) sum = (sum + padded.readUInt32BE(i)) >>> 0;
    dir.push(Buffer.from(tag), u32(sum, offset, t.length));
    body.push(padded);
    offset += padded.length;
  }
  return Buffer.concat([u32(0x10000), u16(list.length, 128, 3, list.length * 16 - 128), ...dir, ...body]);
}
