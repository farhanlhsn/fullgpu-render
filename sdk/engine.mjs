// Motor abierto mientras se calcula el layout (`fullgpu-render --stream`): recibe una línea JSON por parte (ver
// native/src/feed.rs) y va renderizando lo que llega, así que calcular y pintar se solapan.
import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { createInterface } from "node:readline";

/** Lo que hace falta que entienda el motor. Sube, aquí y en native/src/main.rs, cuando el SDK empieza a usar algo nuevo de él. */
export const SPEAKS = 1;

const asked = new Map();
/** Si el motor `exe` es más viejo que este código. Los de antes de `--version` contestan con cómo se usan. */
export function isOlder(exe) {
  if (!asked.has(exe)) {
    const answer = new Promise((ok) => {
      execFile(exe, ["--version"], { timeout: 10000 }, (_, out, err) => {
        try {
          ok(JSON.parse(out).speaks < SPEAKS);
        } catch {
          ok(/usage: fullgpu-render/.test(err)); // otra cosa puede ser un programa propio que envuelve al motor
        }
      }).stdin?.end();
    });
    asked.set(exe, answer);
  }
  return asked.get(exe);
}

/**
 * `mode`: "--stream", o "--audio" para sacar solo el sonido. Con `attended` (y lo mismo en la cabecera), stdin sigue abierto hasta
 * que acaba el motor, y así se puede cancelar también cuando ya lo ha recibido todo. `onFrames(n)` oye cuántos fotogramas
 * lleva y `onLog(línea)`, lo que escribe en stderr, que sin él sale tal cual.
 */
export function startEngine(exe, { mode = "--stream", attended = false, onFrames, onLog } = {}) {
  // En su propio grupo, un Ctrl-C de la terminal no lo mata a medias: lo cancela quien lo ha lanzado, y borra sus temporales.
  const child = spawn(exe, [mode], { stdio: ["pipe", "pipe", onLog ? "pipe" : "inherit"], detached: attended && process.platform !== "win32" });
  let out = "";
  let failure = null;
  const said = [];
  const line = (text) => {
    if (!text.startsWith('{"progress"')) out += text;
    else onFrames?.(JSON.parse(text).progress.frames);
  };
  createInterface({ input: child.stdout }).on("line", line);
  if (onLog) {
    createInterface({ input: child.stderr }).on("line", (text) => {
      if (!/^wgpu adapter|^\s*$/.test(text)) said.push(text.replace(/^Error: /, ""));
      if (said.length > 5) said.shift();
      onLog(text);
    });
  }
  child.stdin.on("error", () => {}); // se ha cerrado: el motivo es su código de salida
  const closed = new Promise((resolve) => {
    child.on("error", (e) => resolve((failure = e)));
    child.on("close", (code) => {
      const why = said.length ? `: ${said.join("\n")}` : "";
      resolve((failure ??= code === 0 ? null : new Error(`The engine exited with code ${code}${why}`)));
    });
  });
  const send = (part) => child.stdin.write(JSON.stringify(part) + "\n");

  return {
    /** Manda una parte. Si se acumulan, espera a que el motor las lea. */
    async write(part) {
      if (!send(part) && child.stdin.writable) await Promise.race([once(child.stdin, "drain").catch(() => {}), closed]);
      if (failure) throw failure;
    },
    /** Ya está todo: espera a que acabe y devuelve sus métricas. */
    async finish() {
      if (!attended) child.stdin.end();
      await closed;
      if (failure) throw failure;
      return JSON.parse(out || "{}");
    },
    /** Deja el vídeo sin terminar; el motor borra sus temporales. */
    async abort() {
      if (child.stdin.writable) {
        send({ abort: true });
        child.stdin.end();
      }
      await closed;
    },
  };
}
