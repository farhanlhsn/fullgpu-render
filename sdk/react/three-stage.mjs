// Con qué se pinta una escena de Three.js fuera del navegador (ver three.mjs). Con el paquete `@kmamal/gl` en el proyecto, un
// <ThreeCanvas> usa el WebGLRenderer de Three.js, como en Remotion. Sin él, o si la escena tiene materiales de nodos (TSL), el
// WebGPURenderer sobre Dawn con los colores del otro. Lo pintado se lee de la GPU y va al motor como un mapa de bits.
import { track, warn } from "./env.mjs";
import { glMissing, hasGl, INSTALL } from "./gl.mjs";
import { GpuCanvas, openGpu } from "./gpu.mjs";
import { createCanvas, loadImage, openCanvas, provide, readSource } from "./image.mjs";
import { beginFrame, likeWebGL } from "./webgl.mjs";

/** `gl` con las opciones del renderer, y no el renderer o una función que lo crea. */
const isOptions = (gl) => !!gl && typeof gl === "object" && !gl.render;

export class ThreeStage {
  /** `webgpu`: es un <ThreeWebGPUCanvas>; `fail(error)`: anula el render. */
  constructor(kit, { name, webgpu, fail }) {
    Object.assign(this, { kit, name, webgpu, fail, webgl: false, author: undefined });
  }

  /** Abre la GPU y da el lienzo. `nodes`: la escena tiene materiales que solo entiende el WebGPURenderer. */
  async open({ width, height }, nodes = false) {
    await openCanvas("Three.js textures").catch(() => {}); // si falta, las texturas se leen con ffmpeg
    provide({ reportError: this.fail }); // si no, R3F escribe los errores enteros en la consola
    this.webgl = !this.webgpu && !nodes && hasGl();
    const why = this.webgl && glMissing();
    if (why) {
      this.webgl = false;
      warn(`<${this.name}> is drawn with WebGPU and without what is written in GLSL: WebGL ${why}`, this.author);
    }
    if (this.webgl) {
      provide({ self: globalThis, requestAnimationFrame: () => 0, cancelAnimationFrame: () => {} });
      return (this.canvas = Object.assign(createCanvas(width, height, true), { owned: true }));
    }
    if (!this.kit.WEBGPU) throw new Error(`<${this.name}> of a player.js can only be drawn in a browser: to render the video, use the entry file of the project`);
    this.canvas = new GpuCanvas(width, height);
    this.device = (await openGpu(`<${this.name}>`)).device;
    return this.canvas;
  }

  /** El renderer estrena texturas del tamaño del lienzo, y Dawn solo suelta las de antes al enviar algo: sin pintar no se enviaría nada. */
  async resized() {
    this.device?.queue.submit([]);
    await this.device?.queue.onSubmittedWorkDone();
  }

  async renderer(gl) {
    this.gl = await (this.webgl ? this.onWebGL(gl) : this.onWebGPU(gl));
    return this.gl;
  }
  async onWebGL(gl) {
    const defaults = { canvas: this.canvas, antialias: true, alpha: true, powerPreference: "high-performance" };
    this.chosen = typeof gl === "function" || !!gl?.render; // el del proyecto
    if (!this.chosen) return new this.kit.THREE.WebGLRenderer({ ...defaults, ...gl, canvas: this.canvas });
    const renderer = typeof gl === "function" ? await gl(defaults) : gl;
    if (!renderer.isWebGPURenderer) return renderer;
    await renderer.init();
    this.device = renderer.backend?.device;
    return likeWebGL(renderer, this.kit.WEBGPU);
  }
  async onWebGPU(gl) {
    const { WEBGPU } = this.kit;
    const defaults = { canvas: this.canvas, antialias: true, alpha: true, device: this.device };
    let renderer = null;
    if (typeof gl === "function" || gl?.render) {
      try {
        const own = typeof gl === "function" ? await gl(defaults) : gl;
        if (own?.isWebGPURenderer) renderer = own;
      } catch {
        // un WebGLRenderer no se puede crear
      }
      if (!renderer) warn(`<${this.name} gl>: a WebGLRenderer ${this.webgpu ? "cannot draw it" : `needs WebGL, from the npm package "@kmamal/gl" (${INSTALL})`}: the scene is drawn with a WebGPURenderer with the default options`, this.author);
    }
    renderer ??= new WEBGPU.WebGPURenderer({ ...defaults, ...(isOptions(gl) && gl), canvas: this.canvas, device: this.device });
    await renderer.init();
    return this.webgpu ? renderer : likeWebGL(renderer, WEBGPU);
  }

  /** Si la escena ya montada pide el otro renderer: el de WebGL no sabe pintar materiales de nodos. */
  outgrown(scene) {
    if (!this.webgl || this.chosen || !this.kit.WEBGPU) return false;
    let found = false;
    scene.traverse((o) => (found ||= [o.material].flat().some((m) => m?.isNodeMaterial)));
    return found;
  }

  /** Justo antes de pintar el fotograma del segundo `time`. */
  begin(gl, scene, time) {
    if (!gl.isWebGPURenderer) return;
    checkScene(scene, this.kit.THREE);
    beginFrame(gl, scene, time);
  }
  /** Lo pintado: sus píxeles llegan luego, mientras se prepara el siguiente. */
  read() {
    const canvas = this.webgl ? (this.gl.domElement ?? this.canvas) : this.canvas;
    const painted = canvas.gpu ?? canvas;
    return painted.show?.() ?? painted.read();
  }
  dispose() {
    (this.webgl ? this.canvas.gpu : this.canvas)?.dispose();
  }
}

const seen = new WeakSet();
/** Avisa de lo que está escrito en GLSL, que WebGPU no entiende. */
function checkScene(scene, { Material }) {
  scene.traverse((o) => {
    for (const m of Array.isArray(o.material) ? o.material : [o.material]) {
      if (!m || seen.has(m)) continue;
      seen.add(m);
      if (m.isShaderMaterial && !m.isNodeMaterial && !m.isLineMaterial) {
        warn(`a Three.js ${m.type} (GLSL shaders) needs WebGL, from the npm package "@kmamal/gl": ${INSTALL}. Its object is hidden: the scene is drawn with WebGPU`);
        o.visible = false;
      } else if (m.onBeforeCompile !== Material.prototype.onBeforeCompile && !m.isLineMaterial) {
        warn(`onBeforeCompile of a Three.js ${m.type} needs WebGL, from the npm package "@kmamal/gl": ${INSTALL}. It is ignored: the scene is drawn with WebGPU`);
      }
    }
  });
}

/** Los cargadores de Three.js leen de la carpeta de los medios (staticFile()), de data: y blob: o de internet. */
export function patchLoaders({ THREE, WEBGPU }) {
  patchLoadersOf(THREE);
  if (WEBGPU && WEBGPU.FileLoader !== THREE.FileLoader) patchLoadersOf(WEBGPU); // antes de la versión 0.172 cada uno tenía los suyos
}
function patchLoadersOf({ FileLoader, ImageLoader, ImageBitmapLoader }) {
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
