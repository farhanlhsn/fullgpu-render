// Cliente del modo medición del motor (`fullgpu-render --measure`): un proceso abierto durante la compilación que
// responde, en orden, una línea JSON por texto. Así el layout mide con las mismas fuentes que luego pintan.
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { isMainThread, MessageChannel, receiveMessageOnPort, Worker, workerData } from "node:worker_threads";

const TIMEOUT = 30_000;

/**
 * Medidor para measureText() y compañía, que tienen que responder sin esperar: otro motor en un hilo aparte, y este hilo
 * parado hasta que contesta. Arranca con la primera medida.
 */
function syncMeasurer(exe) {
  let worker = null;
  const signal = new Int32Array(new SharedArrayBuffer(4));
  const { port1: port, port2 } = new MessageChannel();
  return {
    ask(specs) {
      worker ??= new Worker(new URL(import.meta.url), { workerData: { measure: exe, port: port2, signal }, transferList: [port2] });
      worker.unref();
      Atomics.store(signal, 0, 0);
      port.postMessage(specs);
      if (Atomics.wait(signal, 0, 0, TIMEOUT) === "timed-out") throw new Error(`the text measurer did not answer in ${TIMEOUT / 1000} s`);
      const { error, res } = receiveMessageOnPort(port).message;
      if (error) throw new Error(error);
      return res;
    },
    async close() {
      port.close();
      await worker?.terminate();
    },
  };
}

if (!isMainThread && workerData?.measure) {
  const { measure: exe, port, signal } = workerData;
  const { measure } = startMeasurer(exe);
  port.on("message", async (specs) => {
    port.postMessage(await measure(specs).then((res) => ({ res }), (e) => ({ error: e.message })));
    Atomics.store(signal, 0, 1);
    Atomics.notify(signal, 0);
  });
}

export function startMeasurer(exe) {
  const child = spawn(exe, ["--measure"], { stdio: ["pipe", "pipe", "inherit"] });
  const waiting = [];
  let failure = null;
  createInterface({ input: child.stdout }).on("line", (line) => waiting.shift()?.resolve(JSON.parse(line)));
  const fail = (err) => {
    failure = err;
    for (const w of waiting.splice(0)) w.reject(err);
  };
  child.on("error", fail);
  child.on("exit", (code) => fail(new Error(`the text measurer exited (code ${code})`)));

  const one = (spec) =>
    new Promise((resolve, reject) => {
      if (failure) return reject(failure);
      waiting.push({ resolve, reject });
      child.stdin.write(JSON.stringify(spec) + "\n");
    }).then((r) => {
      if (r.error) throw new Error(`measuring "${spec.text?.slice(0, 30)}": ${r.error}`);
      return r;
    });

  // Lo que no es un texto prepara el motor (sus fuentes): también vale para el otro, en el mismo orden.
  const sync = syncMeasurer(exe);
  const setup = [];
  return {
    measure: (specs) => {
      setup.push(...specs.filter((s) => s.text == null));
      return Promise.all(specs.map(one));
    },
    /** Lo mismo sin promesas. */
    measureNow: (specs) => {
      const before = setup.splice(0);
      return sync.ask([...before, ...specs]).slice(before.length);
    },
    close: async () => {
      await sync.close();
      await new Promise((resolve) => {
        if (failure) return resolve(); // ya se ha cerrado solo
        child.removeAllListeners("exit");
        child.on("exit", resolve);
        child.stdin.end();
      });
    },
  };
}
