// HTML ya pintado, para lo que hace un shader o un lienzo del proyecto con él (<HtmlInCanvas>, makeHtmlInCanvasPresentation()...). Lo
// pinta otro motor, abierto en modo servidor como el del Studio: el del vídeo recibe una lista de dibujo entera y no devuelve píxeles.
// Se abre con la primera captura, y se cierra al rato sin usarse.
import { bitmapStore } from "../bitmap.mjs";
import { mediaPath } from "../media-cache.mjs";
import { stampOf } from "../probe.mjs";
import { growing, packFrame } from "../studio/frame.mjs";
import { startFrames } from "../studio/frames.mjs";
import { warn } from "./env.mjs";

const IDLE = 10_000; // ms
const engines = new Map(); // carpeta de los medios -> motor

function engineFor(root) {
  if (engines.has(root)) return engines.get(root);
  const own = { sizes: growing(), busy: 0, timer: null };
  own.frames = import("../api.mjs").then(async ({ findBinary }) => startFrames(await findBinary(), root, { quiet: true, warned: ({ about, warning }) => warn(`${about}: ${warning}`, null) }));
  own.frames.catch(() => engines.delete(root));
  engines.set(root, own);
  return own;
}

/** Los mapas de bits de una captura: los lee el motor, y se borran con ella. */
export const store = () => bitmapStore();

/** Los píxeles de un layout de un solo fotograma, el `frame`: { data, width, height }, sin premultiplicar. `width` y `height` pueden ser uno menos que los del layout, que son pares. */
export async function take(layout, { frame, width, height, mediaRoot, bitmaps }) {
  const own = engineFor(mediaRoot);
  clearTimeout(own.timer);
  own.busy++;
  try {
    const frames = await own.frames;
    frames.hold(true);
    const { json, streams } = packFrame(layout, { frame, stamp: (file) => stampOf(mediaPath(mediaRoot, file)) });
    const { data } = await frames.bytes(`"layout":{${json},"streams":${JSON.stringify(streams.map((s) => own.sizes.grow(s)))}},"live":true`);
    return { data: cropped(data, layout.scene.width, width, height), width, height };
  } finally {
    bitmaps.dispose();
    if (!--own.busy) {
      // Sin nada pedido no impide que acabe el proceso, y con él se cierra.
      own.frames.then((frames) => own.busy || frames.hold(false), () => {});
      own.timer = setTimeout(() => {
        engines.delete(mediaRoot);
        own.frames.then((frames) => frames.close(), () => {});
      }, IDLE).unref();
    }
  }
}

function cropped(data, stride, width, height) {
  if (stride === width) return data.subarray(0, width * height * 4);
  const out = new Uint8Array(width * height * 4);
  for (let y = 0; y < height; y++) out.set(data.subarray(y * stride * 4, (y * stride + width) * 4), y * width * 4);
  return out;
}
