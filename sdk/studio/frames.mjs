// Cliente del motor en modo servidor (`fullgpu-render --serve <carpeta>`, ver native/src/serve.rs): manda peticiones en JSON por líneas
// y recibe { id, bytes, ... } seguido de los bytes. Los fotogramas se entregan por trozos según llegan, sin juntarlos.
import { spawn } from "node:child_process";

/** Reparte un flujo de `cabecera JSON\n` + bytes en on.head(cabecera), on.data(trozo) y on.end(). */
export function splitReplies(on) {
  let line = [];
  let left = 0;
  let open = false;
  return (chunk) => {
    let at = 0;
    while (at < chunk.length || (open && !left)) {
      if (open) {
        const part = chunk.subarray(at, at + left);
        if (part.length) on.data(part);
        [at, left] = [at + part.length, left - part.length];
        if (left) return;
        open = false;
        on.end();
        continue;
      }
      const nl = chunk.indexOf(10, at);
      line.push(chunk.subarray(at, nl < 0 ? undefined : nl));
      if (nl < 0) return;
      const head = JSON.parse(Buffer.concat(line).toString("utf8"));
      [line, at, left, open] = [[], nl + 1, head.bytes, true];
      on.head(head);
    }
  };
}

/**
 * Motor abierto para los medios de `root`. `litter`: carpeta temporal que tiene que borrar él si este proceso muere de golpe. `warned({ about, warning })` recibe lo que diga de un archivo. `quiet`: lo que escribe el motor en su salida de errores solo sale si falla. Si se cierra solo, lo pedido falla y se vuelve a abrir con lo siguiente que se pida.
 *   render(json, sink) — `json`: los campos de la petición sin el id; `sink`: { head(h), data(b), end(), fail(error) }
 *   bytes(json) — lo mismo, pero junta la respuesta: Promise<{ head, data }>. No le afecta cancel(): se vuelve a pedir
 */
export function startFrames(exe, root, { litter = null, warned = () => {}, quiet = false } = {}) {
  const waiting = new Map();
  let child = null;
  let ids = 0;
  let closed = false;

  function open() {
    const own = spawn(exe, ["--serve", root], { stdio: ["pipe", "pipe", "pipe"] });
    if (litter) own.stdin.write(`${JSON.stringify({ litter })}\n`);
    let said = "";
    own.stderr.setEncoding("utf8").on("data", (d) => {
      said = (said + d).slice(-2000);
      if (!quiet) process.stderr.write(d);
    });
    own.stdin.on("error", () => {}); // se ha cerrado: el motivo es su código de salida
    let now = null;
    const read = splitReplies({
      head(h) {
        if (h.warning) warned(h);
        now = waiting.get(h.id);
        waiting.delete(h.id);
        if (h.error || h.cancelled) {
          now?.fail(h.error ? new Error(h.error) : null);
          now = null;
        } else now?.head(h);
      },
      data: (b) => now?.data(b),
      end() {
        now?.end();
        now = null;
      },
    });
    own.stdout.on("data", read);
    const stop = (why) => {
      if (child !== own) return;
      child = null;
      const error = new Error(`the engine stopped (${why})${said.trim() ? `: ${said.trim().split("\n").slice(-3).join("\n")}` : ""}`);
      now?.fail(error, true);
      now = null;
      for (const w of waiting.values()) w.fail(error);
      waiting.clear();
    };
    own.on("error", (e) => stop(e.message));
    own.on("exit", (code, signal) => stop(signal ?? `code ${code}`));
    own.gone = new Promise((r) => (own.on("close", r), own.on("error", r)));
    return own;
  }

  const api = {
    /** Abre ya el motor, para que la GPU esté lista con la primera petición. */
    warm: () => void (child ??= open()),
    render(json, sink) {
      if (closed) return sink.fail(new Error("the studio is closing"));
      child ??= open();
      waiting.set(++ids, sink);
      child.stdin.write(`{"id":${ids},${json}}\n`);
      return ids;
    },
    bytes: (json) =>
      new Promise((ok, bad) => {
        let [head, data, at] = [null, null, 0];
        const got = (h) => ([head, data] = [h, Buffer.allocUnsafeSlow(h.bytes)]); // con su memoria para él solo: se puede pasar a otro hilo
        api.render(json, { head: got, data: (b) => (at += b.copy(data, at)), end: () => ok({ head, data }), fail: (e) => (e ? bad(e) : ok(api.bytes(json))) });
      }),
    /** Si el proceso tiene que seguir abierto por él. */
    hold(on) {
      for (const part of child ? [child, ...child.stdio] : []) part[on ? "ref" : "unref"]?.();
    },
    /** Lo pedido hasta ahora que no haya empezado ya no hace falta. */
    cancel: () => void child?.stdin.write(`{"cancel":${ids + 1}}\n`),
    async close() {
      closed = true;
      const own = child;
      if (!own) return;
      own.stdin.end(litter ? '{"litter":""}\n' : undefined);
      const timer = setTimeout(() => own.kill("SIGKILL"), 1500);
      await own.gone;
      clearTimeout(timer);
    },
  };
  return api;
}
