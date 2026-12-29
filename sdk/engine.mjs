// Motor abierto mientras se calcula el layout (`fullgpu-render --stream`): recibe una línea JSON por parte (ver
// native/src/feed.rs) y va renderizando lo que llega, así que calcular y pintar se solapan.
import { spawn } from "node:child_process";
import { once } from "node:events";

export function startEngine(exe) {
  const child = spawn(exe, ["--stream"], { stdio: ["pipe", "pipe", "inherit"] });
  let out = "";
  let failure = null;
  child.stdout.setEncoding("utf8").on("data", (d) => (out += d));
  child.stdin.on("error", () => {}); // se ha cerrado: el motivo es su código de salida
  const closed = new Promise((resolve) => {
    child.on("error", (e) => resolve((failure = e)));
    child.on("close", (code) => resolve((failure ??= code === 0 ? null : new Error(`The engine exited with code ${code}`))));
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
      child.stdin.end();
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
    /** Lo cierra ya, sin esperar a que pinte lo que tiene pendiente. Sus temporales los borra quien lo llama. */
    kill() {
      child.kill("SIGKILL");
      return closed;
    },
  };
}
