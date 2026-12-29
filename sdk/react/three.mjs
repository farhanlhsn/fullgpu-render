// @remotion/three: <ThreeCanvas> con el @react-three/fiber y el `three` del proyecto. El reconciliador de R3F y el React del proyecto
// montan la escena y la conservan entre fotogramas; en cada uno se actualiza, se espera a lo que cargue y se pinta con el reloj
// puesto en su segundo. Con qué se pinta lo dice threeStage(): three-stage.mjs, o web-canvas.mjs en una página.
import { BLANK, patchLoaders, threeStage, videoFrame, videoImage } from "#canvas";
import { tick } from "#platform";
import { localMedia } from "./assets.mjs";
import { cancelRender, currentAuthor, outputScale, track } from "./env.mjs";
import { useLayoutEffect, useProjectReact, useRef, useState } from "./hooks.mjs";
import { useCurrentFrame, useVideoConfig } from "./remotion.mjs";
import { createElement as h, currentContexts, passThrough } from "./runtime.mjs";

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
  patchLoaders(kit);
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
  return { ThreeCanvas: canvas(false), ThreeWebGPUCanvas: canvas(true), ...videoTextures(kit) };
}

/**
 * Texturas con el fotograma de un vídeo que toca en cada momento. Son null hasta que llega el primero, y el render lo espera. Como en
 * Remotion, no dicen su espacio de color: R3F les pone el sRGB si van en `map`, y un shader propio lee los valores del vídeo tal cual.
 */
function videoTextures({ fiber, THREE: { Texture } }) {
  const useFrames = (get, deps, look) => {
    const [texture] = useState(() => Object.assign(new Texture(), look));
    const [ready, setReady] = useState(false);
    useLayoutEffect(() => {
      const frame = get();
      if (!frame) return;
      track(
        frame.then((pixels) => {
          const { width, height } = pixels;
          if (texture.image?.width !== width || texture.image?.height !== height) texture.dispose(); // la de la GPU no cambia de tamaño
          texture.image = videoImage(pixels);
          texture.needsUpdate = true;
          fiber.flushSync(() => setReady(true)); // si no, la escena puede cambiar cuando ya se ha pintado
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
      return useFrames(() => videoFrame(localMedia(src), time, { rate: playbackRate, fps, transparent, toneMapped }), [src, time]); // con los filtros de una imagen: más pequeña, con mipmaps
    },
    // El <video> de la ref es de elements.mjs; en cada fotograma está en otro segundo.
    useVideoTexture: (ref) => useFrames(() => ref.current?.frame?.(), [useCurrentFrame(), ref], { generateMipmaps: false, minFilter: LINEAR }),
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
    Object.assign(this, { kit, Boundary, turn: 0, waiting: [], options: null, stage: threeStage(kit, { name, webgpu, fail }) });
  }

  /** Pone en la escena los hijos de este fotograma; acaba cuando está montada, con lo que tuviera que cargar. */
  async update(children, contexts, options) {
    const { React, fiber } = this.kit;
    this.stage.author = currentAuthor();
    this.root ??= this.open(options);
    const root = await this.root;
    if (this.closed) return;
    if (!same(options, this.options)) {
      await this.configure(root, options);
      await this.stage.resized();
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
    if (!this.stage.outgrown?.(this.state.scene)) return;
    // Se monta otra vez, con el otro renderer.
    const { stage } = this;
    root.unmount();
    stage.dispose();
    this.root = this.open(options, true);
    return this.update(children, contexts, options);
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
    await root.configure({ ...rest, gl: () => this.stage.renderer(gl), size: { width, height, top: 0, left: 0 }, dpr: ratio, frameloop: "never", onCreated: created });
    if (isOptions(gl)) this.kit.fiber.applyProps(this.stage.gl, gl); // toneMapping, toneMappingExposure...
  }

  async open(options, nodes) {
    const root = this.kit.fiber.createRoot(await this.stage.open(options, nodes));
    await this.configure(root, options);
    return root;
  }

  /** Pinta el fotograma; sus píxeles llegan luego, mientras se prepara el siguiente. */
  paint() {
    if (!this.state) return BLANK;
    this.kit.fiber.flushSync(() => {}); // lo que haya cambiado mientras esperaba el resto del fotograma
    const { gl, scene, get } = this.state;
    this.stage.begin(gl, scene, this.time);
    this.kit.fiber.advance(this.time, true, get());
    return this.stage.read();
  }

  dispose() {
    this.closed = true;
    this.root?.then(
      (root) => {
        root.unmount();
        this.stage.dispose();
      },
      () => {},
    );
  }
}
