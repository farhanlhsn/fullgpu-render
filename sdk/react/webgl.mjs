// Hace que el WebGPURenderer de Three.js dé los mismos colores que el WebGLRenderer que usa Remotion. El de WebGPU pinta en
// lineal en una textura aparte y aplica al final el mapa de tonos y el sRGB; el de WebGL los aplica en cada material, así que
// las transparencias, la niebla y los bordes suavizados se mezclan en sRGB. Aquí se hace igual con lo que va al lienzo.
const done = new WeakSet();
const direct = new WeakMap(); // renderer -> si el fotograma que pinta va directo al lienzo

/** Los materiales de Three.js (de `three/webgpu`) convierten su salida al pintar en el lienzo de un renderer de likeWebGL(). */
function patchMaterials({ NodeMaterial, TSL }) {
  if (done.has(NodeMaterial)) return;
  done.add(NodeMaterial);
  const { vec4, mix, reference, renderOutput, workingToColorSpace, rangeFogFactor, densityFogFactor } = TSL;
  const setupOutput = NodeMaterial.prototype.setupOutput;
  NodeMaterial.prototype.setupOutput = function (builder, color) {
    const { renderer, scene } = builder;
    if (!toCanvas(renderer)) return setupOutput.call(this, builder, color);
    const space = renderer.outputColorSpace;
    // Las normales son datos: el de WebGL las enseña sin mapa de tonos.
    let rgb = renderOutput(vec4(color.rgb, 1), this.toneMapped && !this.isMeshNormalNodeMaterial ? renderer.toneMapping : 0, space).rgb;
    const fog = scene?.fog;
    if (this.fog && fog) {
      const factor = fog.isFogExp2 ? densityFogFactor(reference("density", "float", fog)) : rangeFogFactor(reference("near", "float", fog), reference("far", "float", fog));
      rgb = mix(rgb, workingToColorSpace(vec4(reference("color", "color", fog), 1), space).rgb, factor.toFloat());
    }
    const out = vec4(rgb, color.a);
    return this.premultipliedAlpha ? this.setupPremultipliedAlpha(builder, out) : out;
  };
}

const toCanvas = (renderer) => direct.get(renderer) === true && renderer.getRenderTarget() === null;

/** Si algo de la escena mira lo que ya está pintado (cristal con `transmission`), hace falta el camino de WebGPU, en lineal. */
function readsCanvas(scene) {
  let found = false;
  scene.traverse?.((o) => {
    for (const m of Array.isArray(o.material) ? o.material : [o.material]) found ||= m?.transmission > 0 || !!m?.transmissionNode || !!m?.backdropNode;
  });
  return found;
}

export function likeWebGL(renderer, WEBGPU) {
  const { _nodes: nodes, _background: background } = renderer;
  // Son internos de Three.js: si una versión los cambia, se queda con los colores de su WebGPURenderer.
  if (!nodes?.getCacheKey || !background?.update || !renderer._getFrameBufferTarget || !WEBGPU.TSL?.renderOutput) return renderer;
  patchMaterials(WEBGPU);

  const target = renderer._getFrameBufferTarget;
  renderer._getFrameBufferTarget = function () {
    return direct.get(renderer) ? null : target.call(this);
  };
  // El mismo material sirve para el lienzo y para una textura (useFBO), con programas distintos.
  const cacheKey = nodes.getCacheKey;
  nodes.getCacheKey = function (...args) {
    const key = cacheKey.apply(this, args);
    return toCanvas(renderer) ? (key * 31 + renderer.toneMapping * 2 + (renderer.outputColorSpace === "srgb" ? 1 : 0) + 7) | 0 : key;
  };
  const update = background.update;
  const color = new WEBGPU.Color();
  background.update = function (scene, list, context) {
    update.call(this, scene, list, context);
    const c = context.clearColorValue;
    if (!toCanvas(renderer) || !c?.a) return;
    color.setRGB(c.r / c.a, c.g / c.a, c.b / c.a).getRGB(color, renderer.outputColorSpace);
    Object.assign(c, { r: color.r * c.a, g: color.g * c.a, b: color.b * c.a });
  };
  const render = renderer.render;
  const standIns = makeStandIns(WEBGPU);
  renderer.render = function (scene, camera) {
    direct.set(renderer, !readsCanvas(scene));
    const undo = standIns(scene);
    try {
      return render.call(this, scene, camera);
    } finally {
      undo();
    }
  };
  return renderer;
}

/** Pone en `to` lo que tenga distinto `from`; si no es solo un valor (color, tamaño), su programa se hace otra vez. */
function sync(to, from, values, options) {
  for (const k of values) if (from[k] !== undefined) to[k] = from[k];
  for (const k of options) {
    if (from[k] === undefined || to[k] === from[k]) continue;
    to[k] = from[k];
    to.needsUpdate = true;
  }
}
const BLENDING = ["transparent", "blending", "blendSrc", "blendDst", "blendEquation", "blendSrcAlpha", "blendDstAlpha", "blendEquationAlpha", "premultipliedAlpha", "depthTest", "depthWrite", "depthFunc", "side", "toneMapped", "fog", "colorWrite", "visible", "alphaToCoverage"];

/**
 * WebGPU no tiene puntos de más de un píxel, y las líneas gruesas de Three.js (Line2, <Line> de drei) son GLSL: mientras se pinta
 * los sustituyen cuadrados por instancias y el material de WebGPU de esas líneas. Devuelve la función que lo deshace.
 */
function makeStandIns({ Mesh, PlaneGeometry, InstancedBufferGeometry, PointsNodeMaterial, Line2NodeMaterial, TSL }) {
  const made = new WeakMap();
  const quad = new PlaneGeometry();
  // El de Three.js mezcla leyendo lo pintado, que aquí ya está en sRGB: se deja la mezcla a la GPU, como en WebGL.
  class LineStandIn extends Line2NodeMaterial {
    setup(builder) {
      const { transparent, blending } = this;
      Object.assign(this, { transparent: false, blending: 0, outputNode: null });
      super.setup(builder);
      Object.assign(this, { transparent, blending });
    }
  }
  const points = (o) => {
    let twin = made.get(o);
    if (!twin) {
      const material = new PointsNodeMaterial();
      material.positionNode = TSL.attribute("pointPosition", "vec3");
      twin = new Mesh(quad, material);
      Object.assign(twin, { frustumCulled: false, raycast() {} });
      made.set(o, twin);
      o.geometry.addEventListener("dispose", () => twin.geometry.dispose());
    }
    const { position, color } = o.geometry.attributes;
    if (twin.geometry.of !== position || twin.geometry.colors !== color) {
      const g = Object.assign(new InstancedBufferGeometry(), { of: position, colors: color });
      g.setIndex(quad.index);
      for (const k of ["position", "normal", "uv"]) g.setAttribute(k, quad.attributes[k]);
      for (const [k, a] of [["pointPosition", position], ["color", color]]) {
        if (!a) continue;
        if (a.isInterleavedBufferAttribute) a.data.isInstancedInterleavedBuffer = true;
        else a.isInstancedBufferAttribute = true;
        g.setAttribute(k, a);
      }
      twin.geometry = g;
    }
    const { start, count } = o.geometry.drawRange;
    twin.geometry.instanceCount = Math.max(0, Math.min(position.count, start + count));
    sync(twin.material, o.material, ["color", "size", "opacity", "rotation"], ["map", "alphaMap", "alphaTest", "vertexColors", "sizeAttenuation", ...BLENDING]);
    twin.renderOrder = o.renderOrder;
    twin.parent = o;
    o.children.push(twin); // sin add(): el árbol del proyecto no se entera
    const { mask } = o.layers;
    twin.layers.mask = mask;
    o.layers.mask = 0;
    return () => {
      o.layers.mask = mask;
      o.children.splice(o.children.indexOf(twin), 1);
    };
  };
  const line = (o) => {
    const { material } = o;
    if (!made.has(material)) made.set(material, new LineStandIn({ vertexColors: material.vertexColors, dashed: material.dashed, worldUnits: material.worldUnits }));
    const own = made.get(material);
    if (own.useColor !== material.vertexColors) Object.assign(own, { useColor: material.vertexColors, needsUpdate: true });
    sync(own, { ...pick(material, LINE), ...pick(material, BLENDING) }, LINE, ["dashed", "worldUnits", ...BLENDING]);
    o.material = own;
    return () => (o.material = material);
  };
  /** WebGL pinta todas las instancias que caben en los atributos si no se dice cuántas; WebGPU no admite un infinito. */
  const count = ({ geometry }) => {
    const own = Object.values(geometry.attributes).filter((a) => a.isInstancedBufferAttribute || a.data?.isInstancedInterleavedBuffer);
    geometry.instanceCount = Math.min(...own.map((a) => a.count * (a.meshPerAttribute ?? a.data?.meshPerAttribute ?? 1)), 0xffffffff);
    return () => (geometry.instanceCount = Infinity);
  };
  return (scene) => {
    const found = [];
    scene.traverseVisible((o) => {
      if (o.geometry?.instanceCount === Infinity) found.push([count, o]);
      if (o.isPoints && o.material?.isPointsMaterial && o.geometry?.attributes.position) found.push([points, o]);
      else if (o.isLineSegments2 && o.material?.isLineMaterial) found.push([line, o]);
    });
    const undo = found.map(([swap, o]) => swap(o));
    return () => undo.reverse().forEach((fn) => fn());
  };
}
const LINE = ["color", "linewidth", "opacity", "dashScale", "dashSize", "gapSize", "dashOffset", "dashed", "worldUnits"];
const pick = (o, keys) => Object.fromEntries(keys.map((k) => [k, o[k]])); // en LineMaterial son accesores de la clase

/** Lo que en un navegador hace el bucle de animación del renderer antes de cada fotograma, con el reloj en `time` segundos. */
export function beginFrame(renderer, scene, time) {
  const frame = renderer._nodes?.nodeFrame;
  if (frame) {
    const before = frame.time;
    frame.update();
    Object.assign(frame, { time, deltaTime: Math.max(0, time - before) }); // los de `time` y `deltaTime` de TSL
  }
  renderer.info?.reset?.();
  // Three.js pasa la cámara de cada sombra a las coordenadas de WebGPU al pintarla, tarde para el primer fotograma.
  scene.traverse(({ castShadow, shadow }) => {
    const camera = castShadow && shadow?.camera;
    if (!camera || camera.coordinateSystem === renderer.coordinateSystem) return;
    camera.coordinateSystem = renderer.coordinateSystem;
    camera.updateProjectionMatrix();
  });
}
