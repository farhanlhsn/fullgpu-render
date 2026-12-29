// Con qué se pinta una escena de Three.js fuera del navegador (ver three.mjs): su WebGPURenderer sobre Dawn, con los colores del de
// WebGL. Lo pintado se lee de la GPU y va al motor como un mapa de bits.
import { track, warn } from "./env.mjs";
import { GpuCanvas, openGpu } from "./gpu.mjs";
import { loadImage, openCanvas, provide, readSource } from "./image.mjs";
import { beginFrame, likeWebGL } from "./webgl.mjs";

/** `gl` con las opciones del renderer, y no el renderer o una función que lo crea. */
const isOptions = (gl) => !!gl && typeof gl === "object" && !gl.render;

export class ThreeStage {
  /** `webgpu`: es un <ThreeWebGPUCanvas>; `fail(error)`: anula el render. */
  constructor(kit, { name, webgpu, fail }) {
    Object.assign(this, { kit, name, webgpu, fail, author: undefined });
  }

  /** Abre la GPU y da el lienzo. */
  async open({ width, height }) {
    if (!this.kit.WEBGPU) throw new Error(`<${this.name}> of a player.js can only be drawn in a browser: to render the video, use the entry file of the project`);
    this.canvas = new GpuCanvas(width, height);
    await openCanvas("Three.js textures").catch(() => {}); // si falta, las texturas se leen con ffmpeg
    this.device = (await openGpu(`<${this.name}>`)).device;
    provide({ reportError: this.fail }); // si no, R3F escribe los errores enteros en la consola
    return this.canvas;
  }

  /** El renderer estrena texturas del tamaño del lienzo, y Dawn solo suelta las de antes al enviar algo: sin pintar no se enviaría nada. */
  async resized() {
    this.device.queue.submit([]);
    await this.device.queue.onSubmittedWorkDone();
  }

  async renderer(gl) {
    const { WEBGPU } = this.kit;
    const defaults = { canvas: this.canvas, antialias: true, alpha: true, device: this.device };
    let renderer = null;
    if (typeof gl === "function" || gl?.render) {
      try {
        const own = typeof gl === "function" ? await gl(defaults) : gl;
        if (own?.isWebGPURenderer) renderer = own;
      } catch {
        // un WebGLRenderer no se puede crear: aquí no hay WebGL
      }
      if (!renderer) warn(`<${this.name} gl>: there is no WebGL here, the scene is drawn with a WebGPURenderer with the default options`, this.author);
    }
    renderer ??= new WEBGPU.WebGPURenderer({ ...defaults, ...(isOptions(gl) && gl), canvas: this.canvas, device: this.device });
    await renderer.init();
    return (this.gl = this.webgpu ? renderer : likeWebGL(renderer, WEBGPU));
  }

  /** Justo antes de pintar el fotograma del segundo `time`. */
  begin(gl, scene, time) {
    checkScene(scene, this.kit.THREE);
    beginFrame(gl, scene, time);
  }
  /** Lo pintado: sus píxeles llegan luego, mientras se prepara el siguiente. */
  read() {
    return this.canvas.read();
  }
  dispose() {
    this.canvas.dispose();
  }
}

const seen = new WeakSet();
/** Avisa de lo que está escrito en GLSL: WebGPU no lo entiende. */
function checkScene(scene, { Material }) {
  scene.traverse((o) => {
    for (const m of Array.isArray(o.material) ? o.material : [o.material]) {
      if (!m || seen.has(m)) continue;
      seen.add(m);
      if (m.isShaderMaterial && !m.isNodeMaterial && !m.isLineMaterial) {
        warn(`a Three.js ${m.type} (GLSL shaders) cannot be drawn: Three.js runs on WebGPU here. Its object is hidden; use a node material (TSL) instead`);
        o.visible = false;
      } else if (m.onBeforeCompile !== Material.prototype.onBeforeCompile && !m.isLineMaterial) {
        warn(`onBeforeCompile of a Three.js ${m.type} is ignored: Three.js runs on WebGPU here, which has no GLSL shaders`);
      }
    }
  });
}

/** Los cargadores de Three.js leen de la carpeta de los medios (staticFile()), de data: y blob: o de internet. */
export function patchLoaders({ WEBGPU }) {
  if (!WEBGPU) return;
  const { FileLoader, ImageLoader, ImageBitmapLoader } = WEBGPU;
  const loader = (Loader, read) => {
    Loader.prototype.load = function (url, onLoad, _onProgress, onError) {
      const { manager } = this;
      const src = manager.resolveURL((this.path ?? "") + (url ?? ""));
      manager.itemStart(src);
      track(read.call(this, src))
        .then((data) => onLoad?.(data))
        .catch((e) => {
          if (onError) onError(e);
          else warn(`Three.js could not load ${src}: ${e.message}`);
          manager.itemError(src);
        })
        .finally(() => manager.itemEnd(src));
      return {};
    };
  };
  loader(FileLoader, async function (src) {
    const bytes = await readSource(src);
    if (this.responseType === "arraybuffer") return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.length);
    if (this.responseType === "blob") return new Blob([bytes], { type: this.mimeType });
    const text = bytes.toString("utf8");
    return this.responseType === "json" ? JSON.parse(text) : text;
  });
  loader(ImageLoader, (src) => loadImage(src));
  loader(ImageBitmapLoader, (src) => loadImage(src));
}
