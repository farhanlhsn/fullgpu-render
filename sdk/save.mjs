import { once } from "node:events";
import { createWriteStream, rmSync } from "node:fs";
import { pipeline } from "node:stream/promises";

/**
 * Guarda un stream en `file`, sin dejar nada si falla. Con más de `maxBytes`, falla con el error que da `tooBig()`. `flags`: los de
 * fs.open().
 */
export async function save(source, file, { maxBytes = Infinity, tooBig, signal, flags = "w" } = {}) {
  const to = createWriteStream(file, { flags });
  let size = 0;
  try {
    await pipeline(source, async function* (chunks) {
      for await (const c of chunks) {
        if ((size += c.length) > maxBytes) throw tooBig();
        yield c;
      }
    }, to, { signal });
    return size;
  } catch (e) {
    // Si falla antes de que el archivo se haya abierto, aparecería después de borrarlo.
    if (!to.closed) await once(to, "close").catch(() => {});
    if (e.code !== "EEXIST") rmSync(file, { force: true });
    throw e;
  }
}
