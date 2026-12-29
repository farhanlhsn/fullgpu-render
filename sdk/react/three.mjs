// @remotion/three: <ThreeCanvas> con el @react-three/fiber y el `three` del proyecto, pintado con el WebGPURenderer de
// Three.js sobre Dawn. El reconciliador de R3F y el React del proyecto montan la escena y la conservan entre fotogramas; en
// cada uno se actualiza, se espera a lo que cargue y se pinta con el reloj puesto en su segundo.
import { localMedia } from "./assets.mjs";
import { cancelRender, currentAuthor, outputScale, track, warn } from "./env.mjs";
import { GpuCanvas, openGpu } from "./gpu.mjs";
import { videoFrame } from "./frames.mjs";
import { useLayoutEffect, useProjectReact, useRef, useState } from "./hooks.mjs";
import { BLANK, loadImage, openCanvas, provide, readSource } from "./image.mjs";
import { useCurrentFrame, useVideoConfig } from "./remotion.mjs";
import { createElement as h, currentContexts, passThrough } from "./runtime.mjs";
import { beginFrame, likeWebGL } from "./webgl.mjs";

const tick = () => new Promise((r) => setImmediate(r));
const plain = (v) => !!v && typeof v === "object" && [Object.prototype, Array.prototype, null].includes(Object.getPrototypeOf(v));
/** Si dos opciones del lienzo dicen lo mismo. De una función escrita en el JSX hay otra en cada fotograma: no cuenta. */
const same = (a, b) =>
  Object.is(a, b) || (typeof a === "function" && typeof b === "function") || (plain(a) && plain(b) && !Array.isArray(a) === !Array.isArray(b) && Object.keys(a).length === Object.keys(b).length && Object.keys(a).every((k) => k in b && same(a[k], b[k])));

/** Anula el render con un error de dentro de la escena. */
function fail(error) {
  try {
    cancelRender(error);
  } catch {
    // también lo lanza: aquí basta con que quede apuntado
  }
}

/** @param kit el React del proyecto y sus paquetes: { React, fiber, THREE, WEBGPU } */
export function setup(kit) {
  useProjectReact(kit.React);
  kit.fiber.extend(kit.THREE); // lo que hace el <Canvas> de R3F
  patchLoaders(kit.WEBGPU);
  const Boundary = boundary(kit.React);
  const canvas = (webgpu) => {
    const name = webgpu ? "ThreeWebGPUCanvas" : "ThreeCanvas";
    const Canvas = ({ children, width, height, style, className, ref, id, ...options }) => {
      for (const [k, v] of Object.entries({ width, height })) if (!(Number.isInteger(v) && v > 0)) throw new Error(`<${name}> needs a "${k}" that is a positive integer, got ${v}`);
      const { fps } = useVideoConfig();
      const time = useCurrentFrame() / fps;
      const scene = useRef(null);
      scene.current ??= new Scene(kit, Boundary, name, webgpu);
      const contexts = currentContexts();
      useLayoutEffect(() => {
        scene.current.time = time;
        track(scene.current.update(children, contexts, { ...options, width, height })).catch(fail);
      });
      useLayoutEffect(() => () => scene.current.dispose(), []);
      const box = { position: "relative", width, height, overflow: "hidden", ...style };
      return h("div", { id, className, style: box }, h("canvas", { width, height, style: { display: "block", width: "100%", height: "100%" }, __media: { paint: () => scene.current.paint() } }));
    };
    Canvas.displayName = name;
    passThrough(Canvas);
    return Canvas;
  };
  return { ThreeCanvas: canvas(false), ThreeWebGPUCanvas: canvas(true), ...videoTextures(kit.THREE) };
}

/** Texturas con el fotograma de un vídeo que toca en cada momento. Son null hasta que llega el primero, y el render lo espera. */
function videoTextures({ Texture, SRGBColorSpace }) {
  const useFrames = (get, deps) => {
    const [texture] = useState(() => Object.assign(new Texture(), { colorSpace: SRGBColorSpace, generateMipmaps: false, minFilter: LINEAR }));
    const [ready, setReady] = useState(false);
    useLayoutEffect(() => {
      const frame = get();
      if (!frame) return;
      track(
        frame.then((pixels) => {
          const { width, height } = pixels;
          if (texture.image?.width !== width || texture.image?.height !== height) texture.dispose(); // la de la GPU no cambia de tamaño
          texture.image = { width, height, pixels };
          texture.needsUpdate = true;
          setReady(true);
        }),
      ).catch(fail);
    }, deps);
    useLayoutEffect(() => () => texture.dispose(), []);
    return ready ? texture : null;
  };
  return {
    useOffthreadVideoTexture({ src, playbackRate = 1, trimBefore, startFrom, transparent = false, toneMapped = true }) {
      if (!src) throw new Error("useOffthreadVideoTexture() needs a src");
      const { fps } = useVideoConfig();
      const time = (useCurrentFrame() * playbackRate + (trimBefore ?? startFrom ?? 0)) / fps;
      return useFrames(() => videoFrame(localMedia(src), time, { rate: playbackRate, fps, transparent, toneMapped }), [src, time]);
    },
    // El <video> de la ref es de elements.mjs; en cada fotograma está en otro segundo.
    useVideoTexture: (ref) => useFrames(() => ref.current?.frame?.(), [useCurrentFrame(), ref]),
  };
}
const LINEAR = 1006; // THREE.LinearFilter

/** Los errores de los componentes de la escena anulan el render, como en Remotion. */
const boundary = (React) =>
  class Boundary extends React.Component {
    state = { failed: false };
    static getDerivedStateFromError = () => ({ failed: true });
    componentDidCatch(error) {
      this.props.onError(error);
    }
    render() {
      return this.state.failed ? null : this.props.children;
    }
  };

/** `gl` con las opciones del renderer, y no el renderer o una función que lo crea. */
const isOptions = (gl) => !!gl && typeof gl === "object" && !gl.render;

class Scene {
  constructor(kit, Boundary, name, webgpu) {
    Object.assign(this, { kit, Boundary, name, webgpu, turn: 0, waiting: [], options: null });
  }

  /** Pone en la escena los hijos de este fotograma; acaba cuando está montada, con lo que tuviera que cargar. */
  async update(children, contexts, options) {
    const { React, fiber } = this.kit;
    this.author = currentAuthor();
    this.root ??= this.open(options);
    const root = await this.root;
    if (this.closed) return;
    if (!same(options, this.options)) {
      await this.configure(root, options);
      // El renderer estrena texturas del tamaño del lienzo, y Dawn solo suelta las de antes al enviar algo: sin pintar no se enviaría nada.
      this.device.queue.submit([]);
      await this.device.queue.onSubmittedWorkDone();
    }
    const turn = ++this.turn;
    const committed = new Promise((resolve, reject) => this.waiting.push({ turn, resolve, reject }));
    const settle = (what, value) => {
      const due = this.waiting.filter((w) => what === "reject" || w.turn <= turn);
      this.waiting = this.waiting.filter((w) => !due.includes(w));
      for (const w of due) w[what](value);
    };
    const Mounted = (this.Mounted ??= ({ turn, onMount }) => (React.useLayoutEffect(onMount, [turn]), null));
    // Los contextos de fuera (la línea de tiempo, los del proyecto) no cruzan de un reconciliador a otro: se vuelven a dar.
    let tree = React.createElement(React.Fragment, null, children, React.createElement(Mounted, { turn, onMount: () => settle("resolve") }));
    for (const [context, value] of contexts) tree = React.createElement(context, { value }, tree);
    tree = React.createElement(this.Boundary, { onError: (e) => settle("reject", e) }, React.createElement(React.Suspense, { fallback: null }, tree));
    fiber.flushSync(() => root.render(tree));
    await committed;
    await tick(); // efectos que cambian el estado
    fiber.flushSync(() => {});
  }

  async configure(root, options) {
    this.options = options;
    const { width, height, gl, frameloop, events, dpr, onCreated, resize, fallback, eventSource, eventPrefix, ...rest } = options;
    // Como mínimo un píxel por cada uno de la página, y los que tenga la salida si es mayor.
    const ratio = typeof dpr === "number" ? dpr : Math.max(1, outputScale());
    const created = (state) => {
      this.state = state;
      onCreated?.(state);
    };
    await root.configure({ ...rest, gl: () => this.renderer(gl), size: { width, height, top: 0, left: 0 }, dpr: ratio, frameloop: "never", onCreated: created });
    if (isOptions(gl)) this.kit.fiber.applyProps(this.gl, gl); // toneMapping, toneMappingExposure...
  }

  async open(options) {
    const { fiber } = this.kit;
    this.canvas = new GpuCanvas(options.width, options.height);
    await openCanvas("Three.js textures").catch(() => {}); // si falta, las texturas se leen con ffmpeg
    this.device = (await openGpu(`<${this.name}>`)).device;
    provide({ reportError: fail }); // si no, R3F escribe los errores enteros en la consola
    const root = fiber.createRoot(this.canvas);
    await this.configure(root, options);
    return root;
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

  /** Pinta el fotograma; sus píxeles llegan luego, mientras se prepara el siguiente. */
  paint() {
    if (!this.state) return BLANK;
    this.kit.fiber.flushSync(() => {}); // lo que haya cambiado mientras esperaba el resto del fotograma
    const { gl, scene, get } = this.state;
    checkScene(scene, this.kit.THREE);
    beginFrame(gl, scene, this.time);
    this.kit.fiber.advance(this.time, true, get());
    return this.canvas.read();
  }

  dispose() {
    this.closed = true;
    this.root?.then(
      (root) => {
        root.unmount();
        this.canvas.dispose();
      },
      () => {},
    );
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
function patchLoaders({ FileLoader, ImageLoader, ImageBitmapLoader }) {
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
