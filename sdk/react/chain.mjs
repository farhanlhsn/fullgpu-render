// La cadena de `effects` de Remotion fuera del navegador (ver effect-chain.mjs): cada efecto trae su propio código para WebGPU, para
// WebGL2 o para un lienzo 2D, y aquí se encadenan sobre Dawn y ANGLE. La imagen de partida sube a la GPU una vez y de un efecto a otro
// del mismo tipo no sale de ella; el resultado sí se lee y va al motor como un mapa de bits.
import { currentAuthor, orWarn, warn } from "./env.mjs";
import { glMissing, hasGl, INSTALL } from "./gl.mjs";
import { GpuCanvas, openGpu } from "./gpu.mjs";
import { canvasFrom, createCanvas, openCanvas, pixelsOfImage } from "./image.mjs";
import { findPackage } from "./optional.mjs";

const implementationsOf = (definition) => definition.implementations ?? { [definition.backend]: definition };

/** Los de WebGPU que además pintan la imagen en un lienzo 2D suyo (para buscar sus bordes, por ejemplo): la necesitan fuera de la GPU. */
const reads2D = new WeakSet();
const UNTIL = "images are drawn without their effects";

/** Una cadena de efectos, que guarda de un fotograma al siguiente lo que prepara cada uno. */
export class Chain {
  constructor() {
    Object.assign(this, { stages: [], turn: Promise.resolve(), input: null });
  }

  /** @param job { source, effects, width, height, outputWidth, outputHeight, fit }; los trabajos van uno detrás de otro, pero no esperan a leer los píxeles del anterior. */
  run(job) {
    const who = currentAuthor();
    const done = this.turn.then(() => this.apply(job, who));
    this.turn = done.catch(() => {});
    return done.then(({ pixels }) => pixels);
  }

  /** Da { pixels }, que puede ser una promesa. */
  async apply({ source, effects, width, height, outputWidth = width, outputHeight = height, fit = "fill" }, who) {
    let image = await source;
    if (!(await orWarn(openCanvas("the effects prop"), who, UNTIL))) return { pixels: pixelsOfImage(image) }; // también los de WebGPU usan alguno, para leer colores
    if (image.width !== width || image.height !== height) {
      const { from, to } = this.sized ?? {}; // la misma imagen en fotogramas seguidos no se vuelve a escalar
      if (from !== image || to.width !== width || to.height !== height || this.sized.fit !== fit) this.sized = { from: image, fit, to: resized(image, width, height, fit) };
      image = this.sized.to;
    }
    const all = effects.map((e) => implementationsOf(e.definition));
    const gl = all.some((own) => own.webgl2) && hasGl() && !glMissing();
    // Los que están en los dos sitios van en WebGPU, y sin su paquete, en WebGL.
    const gpu = all.some((own) => own.webgpu && !(gl && own.webgl2 && !findPackage("webgpu"))) ? await orWarn(openGpu("the effects prop"), who, UNTIL) : null;
    let n = 0;
    for (const { definition, params } of effects) {
      const own = implementationsOf(definition);
      const backend = own.webgpu && gpu ? "webgpu" : own["2d"] ? "2d" : own.webgl2 && gl ? "webgl2" : null;
      if (!backend) {
        if (!own.webgpu) warn(`the effect ${definition.label ?? definition.type} is not drawn: it needs WebGL, ${hasGl() ? `and WebGL ${glMissing()}` : `from the npm package "@kmamal/gl": ${INSTALL}`}`, who);
        continue;
      }
      const { target, state } = this.stage(n++, own[backend], backend, width, height);
      const paint = (from) => own[backend].apply({ source: from, target, state, params, width, height, outputWidth, outputHeight, contentRect: { x: 0, y: 0, width, height }, gpuDevice: gpu?.device ?? null, flipSourceY: true });
      const onCpu = async () => (image instanceof GpuCanvas ? canvasFrom(await image.read()) : image.getContext ? image : canvasFrom(pixelsOfImage(image)));
      if (backend === "webgl2") paint(image instanceof GpuCanvas ? canvasFrom(await image.read()) : image); // gl.mjs hace textura de cualquiera
      else if (backend === "2d" || reads2D.has(own[backend])) paint(await onCpu());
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
    return { pixels: image instanceof GpuCanvas ? image.read() : (image.gpu?.show?.() ?? pixelsOfImage(image)) };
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
    const target = backend === "webgpu" ? new GpuCanvas(width, height) : Object.assign(createCanvas(width, height), { owned: true });
    return (this.stages[n] = { implementation, target, state: implementation.setup(target) });
  }
  close(stage) {
    if (!stage) return;
    stage.implementation.cleanup?.(stage.state);
    (stage.target.gpu ?? stage.target).dispose?.();
  }
  dispose() {
    this.turn = this.turn.then(() => {
      for (const stage of this.stages.splice(0)) this.close(stage);
      this.input?.dispose();
    });
  }
}

/** La imagen en un lienzo de otro tamaño, colocada como `object-fit`. */
function resized(image, width, height, fit) {
  const [w, h] = [image.width, image.height];
  const [sx, sy] = [width / w, height / h];
  const k = fit === "cover" ? Math.max(sx, sy) : Math.min(sx, sy);
  const [dw, dh] = fit === "fill" ? [width, height] : [w * k, h * k];
  const canvas = createCanvas(width, height);
  canvas.getContext("2d").drawImage(image.getContext ? image : canvasFrom(pixelsOfImage(image)), (width - dw) / 2, (height - dh) / 2, dw, dh);
  return canvas;
}
