// Cliente del modo medición del motor (`fullgpu-render --measure`): un proceso abierto durante la compilación que
// responde, en orden, una línea JSON por texto. Así el layout mide con las mismas fuentes que luego pintan.
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { isMainThread, MessageChannel, receiveMessageOnPort, Worker, workerData } from "node:worker_threads";
import { FontBook } from "../fonts.mjs";
import { rulesSpec, setRules } from "../media-cache.mjs";

const TIMEOUT = 60_000; // con las descargas de las fuentes que falten

/**
 * Medidor para measureText() y compañía, que tienen que responder sin esperar: otro motor en un hilo aparte, y este hilo
 * parado hasta que contesta. Arranca con la primera medida. Las fuentes del proyecto las busca ese hilo, con su propio FontBook y
 * las reglas de este (setRules en media-cache.mjs).
 */
export function syncMeasurer(exe) {
  let worker = null;
  const signal = new Int32Array(new SharedArrayBuffer(4));
  const { port1: port, port2 } = new MessageChannel();
  let told = null; // las caras que ya conoce el hilo
  return {
    /** `what`: { specs } para medirlos, o { need: specs } para saber dónde están sus fuentes. `book`: el FontBook del proyecto. */
    ask(what, book) {
      const faces = book?.faces();
      const fonts = faces && faces !== told ? { faces, mediaRoot: book.mediaRoot, cache: book.cache, timeout: book.timeout, rules: rulesSpec() } : undefined;
      told = faces ?? told;
      worker ??= new Worker(new URL(import.meta.url), { workerData: { measure: exe, port: port2, signal }, transferList: [port2] });
      worker.unref();
      Atomics.store(signal, 0, 0);
      port.postMessage({ ...what, fonts });
      if (Atomics.wait(signal, 0, 0, TIMEOUT) === "timed-out") throw new Error(`the text measurer did not answer in ${TIMEOUT / 1000} s`);
      const { error, res, warnings = [] } = receiveMessageOnPort(port).message;
      warnings.forEach((m) => book?.warn(m));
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
  let warnings = [];
  let [book, own] = [null, measure];
  port.on("message", async ({ specs, need, fonts }) => {
    if (fonts) {
      if (fonts.rules) setRules((await import("../media-rules.mjs")).mediaRules(fonts.rules.remote, fonts.rules));
      book = new FontBook({ ...fonts, warn: (m) => warnings.push(m) });
      for (const f of fonts.faces) book.add(f);
      own = book.wrap(measure);
    }
    const answer = need ? (book?.files(need) ?? Promise.resolve([])) : own(specs);
    const said = await answer.then((res) => ({ res }), (e) => ({ error: e.message }));
    port.postMessage({ ...said, warnings });
    warnings = [];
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
      if (r.error) throw new Error(spec.text == null ? r.error : `measuring "${spec.text.slice(0, 30)}": ${r.error}`);
      return r;
    });

  const sync = syncMeasurer(exe);
  return {
    measure: (specs) => Promise.all(specs.map(one)),
    /** Lo mismo sin promesas, con las fuentes de `book` (un FontBook). */
    measureNow: (specs, book) => sync.ask({ specs }, book),
    /** Las fuentes de `book` que piden unos textos, con la ruta de cada archivo (ver FontBook.files), también sin promesas. */
    fontsNow: (specs, book) => sync.ask({ need: specs }, book),
    close: async () => {
      await sync.close();
      if (failure) return; // ya se ha cerrado solo
      failure = new Error("the text measurer is closed");
      await new Promise((resolve) => {
        child.removeAllListeners("exit");
        child.on("exit", resolve);
        child.stdin.end();
      });
    },
  };
}
