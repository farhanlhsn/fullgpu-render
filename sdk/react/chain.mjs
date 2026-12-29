// La cadena de `effects` de Remotion fuera del navegador (ver effect-chain.mjs): cada efecto trae su propio código para WebGPU o para
// un lienzo 2D, y aquí se encadenan sobre Dawn. La imagen de partida sube a la GPU una vez y de un efecto a otro no sale de ella; el
// resultado sí se lee y va al motor como un mapa de bits.
import { currentAuthor, warn } from "./env.mjs";
import { GpuCanvas, openGpu } from "./gpu.mjs";
import { bitmapOf, createCanvas, openCanvas, pixelsOfImage } from "./image.mjs";

const implementationsOf = (definition) => definition.implementations ?? { [definition.backend]: definition };

/** Los de WebGPU que además pintan la imagen en un lienzo 2D suyo (para buscar sus bordes, por ejemplo): la necesitan fuera de la GPU. */
const reads2D = new WeakSet();

/** Una cadena de efectos, que guarda de un fotograma al siguiente lo que prepara cada uno. */
export class Chain {
  constructor() {
    Object.assign(this, { stages: [], turn: Promise.resolve(), input: null });
  }

  /** @param job { source, effects, width, height, outputWidth, outputHeight, fit }; los trabajos van uno detrás de otro. */
  run(job) {
    const who = currentAuthor();
    const done = this.turn.then(() => this.apply(job, who));
    this.turn = done.catch(() => {});
    return done;
  }

  async apply({ source, effects, width, height, outputWidth = width, outputHeight = height, fit = "fill" }, who) {
    let image = await source;
    if (!(await orWarn(openCanvas("the effects prop"), who))) return pixelsOfImage(image); // también los de WebGPU usan alguno, para leer colores
    if (image.width !== width || image.height !== height) {
      const { from, to } = this.sized ?? {}; // la misma imagen en fotogramas seguidos no se vuelve a escalar
      if (from !== image || to.width !== width || to.height !== height || this.sized.fit !== fit) this.sized = { from: image, fit, to: resized(image, width, height, fit) };
      image = this.sized.to;
    }
    const gpu = effects.some((e) => implementationsOf(e.definition).webgpu) ? await orWarn(openGpu("the effects prop"), who) : null;
    let n = 0;
    for (const { definition, params } of effects) {
      const own = implementationsOf(definition);
      const backend = own.webgpu && gpu ? "webgpu" : own["2d"] ? "2d" : null;
      if (!backend) {
        if (!own.webgpu) warn(`the effect ${definition.label ?? definition.type} is not drawn: it only has a WebGL version`, who);
        continue;
      }
      const { target, state } = this.stage(n++, own[backend], backend, width, height);
      const paint = (from) => own[backend].apply({ source: from, target, state, params, width, height, outputWidth, outputHeight, contentRect: { x: 0, y: 0, width, height }, gpuDevice: gpu?.device ?? null, flipSourceY: true });
      const onCpu = async () => (image instanceof GpuCanvas ? asCanvas(await image.read()) : image.getContext ? image : asCanvas(pixelsOfImage(image)));
      if (backend === "2d" || reads2D.has(own[backend])) paint(await onCpu());
      else {
        try {
          paint(image instanceof GpuCanvas ? image : this.upload(image, gpu.device, width, height));
        } catch (e) {
          if (!e.gpuImage) throw e;
          reads2D.add(own[backend]);
          paint(await onCpu());
        }
      }
      image = target;
    }
    return image instanceof GpuCanvas ? image.read() : pixelsOfImage(image);
  }

  /** La imagen en una textura; la misma en fotogramas seguidos no se vuelve a subir. */
  upload(source, device, width, height) {
    if (this.input?.width !== width || this.input.height !== height) {
      this.input?.dispose();
      this.input = new GpuCanvas(width, height);
      this.input.context.configure({ device, format: "rgba8unorm", usage: GPUTextureUsage.COPY_DST | GPUTextureUsage.TEXTURE_BINDING });
      this.uploaded = null;
    }
    if (this.uploaded !== source || (source.getContext && source !== this.sized?.to)) device.queue.copyExternalImageToTexture({ source }, { texture: this.input.context.getCurrentTexture(), premultipliedAlpha: true }, [width, height]);
    this.uploaded = source;
    return this.input;
  }

  stage(n, implementation, backend, width, height) {
    const last = this.stages[n];
    if (last?.implementation === implementation && last.target.width === width && last.target.height === height) return last;
    this.close(last);
    const target = backend === "webgpu" ? new GpuCanvas(width, height) : createCanvas(width, height);
    return (this.stages[n] = { implementation, target, state: implementation.setup(target) });
  }
  close(stage) {
    if (!stage) return;
    stage.implementation.cleanup?.(stage.state);
    stage.target.dispose?.();
  }
  dispose() {
    this.turn = this.turn.then(() => {
      for (const stage of this.stages.splice(0)) this.close(stage);
      this.input?.dispose();
    });
  }
}

/** Lo que da `opening`, o null con un aviso si falta su paquete: entonces la imagen sale sin sus efectos. */
const orWarn = (opening, who) =>
  opening.catch((e) => {
    if (!e.missing) throw e;
    warn(`${e.message} (until then, images are drawn without their effects)`, who);
    return null;
  });

/** Unos píxeles (los de una imagen, o lo leído de la GPU) en un lienzo 2D. */
function asCanvas({ data, width, height, stride = width * 4, premultiplied, release }) {
  const flat = new Uint8ClampedArray(width * height * 4);
  for (let y = 0; y < height; y++) flat.set(data.subarray(y * stride, y * stride + width * 4), y * width * 4);
  release?.();
  for (let i = 0; premultiplied && i < flat.length; i += 4) {
    const a = flat[i + 3];
    if (a && a !== 255) for (let c = i; c < i + 3; c++) flat[c] = (flat[c] * 255) / a;
  }
  return bitmapOf({ data: flat, width, height });
}

/** La imagen en un lienzo de otro tamaño, colocada como `object-fit`. */
function resized(image, width, height, fit) {
  const [w, h] = [image.width, image.height];
  const [sx, sy] = [width / w, height / h];
  const k = fit === "cover" ? Math.max(sx, sy) : Math.min(sx, sy);
  const [dw, dh] = fit === "fill" ? [width, height] : [w * k, h * k];
  const canvas = createCanvas(width, height);
  canvas.getContext("2d").drawImage(image.getContext ? image : asCanvas(pixelsOfImage(image)), (width - dw) / 2, (height - dh) / 2, dw, dh);
  return canvas;
}
