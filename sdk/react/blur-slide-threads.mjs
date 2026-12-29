// blurSlideFrame() en otros hilos, para lo que no tiene WebGL: son decenas de ms por fotograma, y así van varios a la vez. Se abren según
// hacen falta y se cierran al rato sin usarse.
import { availableParallelism } from "node:os";
import { Worker } from "node:worker_threads";

const MOST = Math.max(1, Math.min(3, availableParallelism() - 1)); // como los fotogramas que lleva a la vez compile()
const IDLE = 10_000; // ms
const idle = [];
const waiting = [];
let open = 0;

function start() {
  const worker = new Worker(new URL("./blur-slide-worker.mjs", import.meta.url), { execArgv: [] });
  const own = { worker, job: null, timer: null };
  const end = (settle) => {
    const { job } = own;
    own.job = null;
    if (job) settle(job);
  };
  worker.on("message", ({ frame, error }) => {
    end(({ ok, bad }) => (error ? bad(new Error(error)) : ok(frame)));
    const next = waiting.shift();
    if (next) return give(own, next);
    worker.unref(); // sin nada que hacer no impide que acabe el proceso
    own.timer = setTimeout(() => (idle.splice(idle.indexOf(own), 1), open--, worker.terminate()), IDLE).unref();
    idle.push(own);
  });
  worker.on("error", (e) => (open--, end(({ bad }) => bad(e))));
  open++;
  return own;
}

function give(own, job) {
  clearTimeout(own.timer);
  own.job = job;
  own.worker.ref();
  // Las escenas se le pasan sin copiarlas: aquí ya no hacen falta.
  own.worker.postMessage(job.args, job.args.slice(0, 2).flatMap((p) => p?.data.buffer ?? []));
}

/** Como blurSlideFrame(), con una promesa. Se queda con los píxeles que recibe. */
export const blurSlideApart = (...args) =>
  new Promise((ok, bad) => {
    const job = { args, ok, bad };
    const own = idle.pop() ?? (open < MOST ? start() : null);
    if (own) give(own, job);
    else waiting.push(job);
  });
