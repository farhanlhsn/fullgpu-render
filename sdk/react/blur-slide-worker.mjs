// Un hilo de blur-slide-threads.mjs.
import { parentPort } from "node:worker_threads";
import { blurSlideFrame } from "./blur-slide.mjs";

parentPort.on("message", ([before, after, how]) => {
  try {
    const frame = blurSlideFrame(before, after, how);
    parentPort.postMessage({ frame }, [frame.data.buffer]);
  } catch (e) {
    parentPort.postMessage({ error: e.message });
  }
});
