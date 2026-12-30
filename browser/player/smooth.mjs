// Cámara lenta suave en WebGPU: el gemelo de native/src/smooth.rs, con el mismo shader (shaders/smooth.wgsl). Si cambian las pasadas
// allí, aquí también.
import { smooth as code } from "./shaders.mjs";

const FLOW = "rg16float";
const COLOR = "rgba16float";
const SIDE = 1300;
const SMALLEST = 24;
const TURNS = 4;

/** Cada pasada: lo que escribe (null: el formato de la imagen que se ve) y si lee con el muestreador y la fase. */
const STAGES = {
  fs_half: [[COLOR], true],
  fs_first: [[FLOW], true],
  fs_next: [[FLOW], true],
  fs_median: [[FLOW]],
  fs_tensor: [[COLOR, FLOW], true],
  fs_edges: [[FLOW]],
  fs_solve: [[FLOW]],
  fs_add: [[FLOW]],
  fs_cut: [[FLOW], true],
  fs_meet: [[COLOR], true, true],
  fs_calm: [[COLOR]],
  fs_paint: [[null], true, true],
};

const half = ([w, h]) => [Math.ceil(w / 2), Math.ceil(h / 2)];

/** Los tamaños a los que se busca el movimiento, del más grande al más pequeño. */
function levels(size) {
  size = half(size);
  while (Math.max(...size) > SIDE) size = half(size);
  const all = [size];
  while (Math.min(...size) >= SMALLEST) all.push((size = half(size)));
  return all;
}

export class Smoother {
  /** `format`: el de las texturas en las que se pinta lo que se ve. */
  constructor(device, format = "rgba8unorm") {
    this.device = device;
    const module = device.createShaderModule({ label: "smooth", code });
    const pipeline = ([entryPoint, [targets]]) =>
      device.createRenderPipeline({ label: entryPoint, layout: "auto", vertex: { module, entryPoint: "vs_all" }, fragment: { module, entryPoint, targets: targets.map((f) => ({ format: f ?? format })) } });
    this.pipes = Object.fromEntries(Object.entries(STAGES).map((s) => [s[0], pipeline(s)]));
    this.sampler = device.createSampler({ magFilter: "linear", minFilter: "linear" });
  }

  /** Para un vídeo de `size` cuyos fotogramas se turnan en las dos texturas de `lanes` y que se ve en `out`; las tres son vistas. */
  tween(size, lanes, out) {
    const { device } = this;
    const textures = [];
    const view = ([width, height], format) => {
      const texture = device.createTexture({ label: "smooth", size: [width, height], format, usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING });
      textures.push(texture);
      return texture.createView();
    };
    const phase = device.createBuffer({ label: "smooth", size: 16, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
    const pass = (name, from, ...to) => {
      const [, sampled, timed] = STAGES[name];
      const entries = Object.entries(from).map(([binding, resource]) => ({ binding: Number(binding), resource }));
      if (sampled) entries.push({ binding: 0, resource: this.sampler });
      if (timed) entries.push({ binding: 9, resource: { buffer: phase } });
      return { pipe: this.pipes[name], group: device.createBindGroup({ label: name, layout: this.pipes[name].getBindGroupLayout(0), entries }), to };
    };

    // Las copias pequeñas de cada textura, y lo que se va calculando, que vale para los dos órdenes.
    const sizes = levels(size);
    const small = lanes.map(() => sizes.map((s) => view(s, COLOR)));
    const shrink = lanes.flatMap((lane, i) => {
      const steps = [];
      let from = lane;
      for (let at = half(size); at[0] !== sizes[0][0] || at[1] !== sizes[0][1]; at = half(at)) {
        const to = view(at, COLOR);
        steps.push(pass("fs_half", { 1: from }, to));
        from = to;
      }
      for (const to of small[i]) {
        steps.push(pass("fs_half", { 1: from }, to));
        from = to;
      }
      return steps;
    });
    const work = sizes.map((s) => {
      const two = () => [view(s, FLOW), view(s, FLOW)];
      return { draft: two(), step: two(), tensor: view(s, COLOR), rest: view(s, FLOW), edges: view(s, FLOW), flow: two() };
    });
    const cut = view([1, 1], FLOW);
    const meet = [view(sizes[0], COLOR), view(sizes[0], COLOR)];

    const flow = (first) =>
      [0, 1].flatMap((way) => {
        const [from, to] = [small[(first + way) % 2], small[(first + way + 1) % 2]];
        return work.flatMap((l, i) => {
          const [a, b, v, before] = [from[i], to[i], l.draft[1], work[i + 1]];
          return [[
            before ? pass("fs_next", { 1: a, 2: b, 3: before.flow[way] }, l.draft[0]) : pass("fs_first", { 1: a, 2: b }, l.draft[0]),
            pass("fs_median", { 1: a, 3: l.draft[0] }, v),
            pass("fs_tensor", { 1: a, 2: b, 3: v }, l.tensor, l.rest),
            pass("fs_edges", { 1: a, 3: v }, l.edges),
            { to: [l.step[0]] }, // solo borra
            ...Array.from({ length: TURNS }, (_, t) => pass("fs_solve", { 3: v, 4: l.step[t % 2], 5: l.tensor, 6: l.rest, 7: l.edges }, l.step[1 - (t % 2)])),
            pass("fs_add", { 3: v, 4: l.step[TURNS % 2] }, l.draft[0]),
            pass("fs_median", { 1: a, 3: l.draft[0] }, l.flow[way]),
            ...(way === 0 && !before ? [pass("fs_cut", { 1: a, 2: b, 3: l.flow[way] }, cut)] : []),
          ]];
        }).reverse().flat();
      });
    const paint = (first) => {
      const [a, b] = [lanes[first], lanes[1 - first]];
      return [
        pass("fs_meet", { 1: a, 2: b, 3: work[0].flow[0], 4: work[0].flow[1], 8: cut }, meet[0]),
        pass("fs_calm", { 3: meet[0] }, meet[1]),
        pass("fs_paint", { 1: a, 2: b, 3: meet[1] }, out),
      ];
    };
    return { phase, shrink, flow: [flow(0), flow(1)], paint: [paint(0), paint(1)], known: null, destroy: () => [...textures, phase].forEach((t) => t.destroy()) };
  }

  /**
   * Pinta lo que se ve a la parte `toward` del camino entre los dos fotogramas; el primero está en la textura `lane`. `pair` dice cuáles
   * son: mientras no cambie, vale el movimiento ya calculado.
   */
  run(encoder, tween, { lane, pair, toward }) {
    if (tween.known !== pair) {
      tween.known = pair;
      for (const p of [...tween.shrink, ...tween.flow[lane]]) this.pass(encoder, p);
    }
    this.device.queue.writeBuffer(tween.phase, 0, new Float32Array([toward, 0, 0, 0]));
    for (const p of tween.paint[lane]) this.pass(encoder, p);
  }

  pass(encoder, { pipe, group, to }) {
    const pass = encoder.beginRenderPass({ label: "smooth", colorAttachments: to.map((view) => ({ view, loadOp: "clear", storeOp: "store", clearValue: [0, 0, 0, 0] })) });
    if (group) {
      pass.setPipeline(pipe);
      pass.setBindGroup(0, group);
      pass.draw(3);
    }
    pass.end();
  }
}
