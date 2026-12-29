// `npm test` lo carga antes que nada: los tests escriben en una carpeta temporal propia, que se borra al terminar todos. Cada
// archivo de tests corre en su proceso, que hereda la de quien lo lanza.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

if (!process.env.FULLGPU_TEST_TMP) {
  const dir = mkdtempSync(join(tmpdir(), "fullgpu-tests-"));
  Object.assign(process.env, { FULLGPU_TEST_TMP: dir, TMPDIR: dir, TEMP: dir, TMP: dir });
  process.on("exit", () => rmSync(dir, { recursive: true, force: true, maxRetries: 3 }));
}
