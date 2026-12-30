// Runtime JSX propio: evalúa un árbol de elementos React para un fotograma y devuelve nodos anfitrión:
//   { type: "div" | "img" | "video" | "audio" | ..., props, children, media?, owner? }  y  { type: "#text", text, children: [] }
// `owner`: el nombre del componente que lo ha escrito, para los avisos.
// No hay DOM. Cada fotograma vuelve a llamar a todos los componentes, pero lo que guardan sus hooks sigue mientras están en
// el árbol, como en una pestaña de Remotion que pasa de un fotograma al siguiente. Los efectos corren después de evaluar; si
// cambian el estado, o dejan un delayRender() o una carga pendiente, el mismo fotograma se espera y se evalúa otra vez: lo que
// un componente carga está ya en el primer fotograma en que sale. Sin efectos no hay esperas ni segundas pasadas.
// En una página con su propio React (browser/player/react.mjs) los elementos, los contextos, las clases y lazy() son los suyos: también
// valen.
import { authored, effectFailed, pending, settle, throwIfCancelled, track, warn } from "./env.mjs";

const ELEMENT = Symbol.for("react.transitional.element");
const OLD_ELEMENT = Symbol.for("react.element"); // React 18
export const Fragment = Symbol.for("react.fragment");
const PROVIDER = Symbol.for("react.provider");
const CONTEXT = Symbol.for("react.context");
const CONSUMER = Symbol.for("react.consumer");
const MEMO = Symbol.for("react.memo");
const FORWARD_REF = Symbol.for("react.forward_ref");
const LAZY = Symbol.for("react.lazy");

const element = (type, props, key = null, owner = current?.name) => ({ $$typeof: ELEMENT, type, props, key: key == null ? null : String(key), owner });

export function createElement(type, config, ...children) {
  const { key, ...props } = config ?? {};
  if (children.length === 1) props.children = children[0];
  else if (children.length > 1) props.children = children;
  return element(type, props, key);
}

/** Lo que genera esbuild con `jsx: "automatic"`: los hijos ya vienen en props. */
export const jsx = (type, props, key) => element(type, { ...props }, key);

export const isValidElement = (v) => typeof v === "object" && v !== null && (v.$$typeof === ELEMENT || v.$$typeof === OLD_ELEMENT);

export function cloneElement(el, config, ...children) {
  const { key = el.key, ...props } = config ?? {};
  const merged = { ...el.props, ...props };
  if (children.length === 1) merged.children = children[0];
  else if (children.length > 1) merged.children = children;
  return element(el.type, merged, key, el.owner);
}

export function createContext(defaultValue) {
  // Con los campos y el Provider de los de React 19: dentro de un <ThreeCanvas> los lee el React del proyecto.
  const ctx = { $$typeof: CONTEXT, _default: defaultValue, _currentValue: defaultValue, _currentValue2: defaultValue, _threadCount: 0 };
  ctx.Provider = ctx;
  ctx.Consumer = { $$typeof: CONSUMER, _context: ctx };
  return ctx;
}

export const memo = (type, compare = null) => ({ $$typeof: MEMO, type, compare });
export const forwardRef = (render) => ({ $$typeof: FORWARD_REF, render });
/** Componente que se importa al usarlo; el fotograma espera a que llegue. */
export const lazy = (load) => ({ $$typeof: LAZY, load, _init: read, get _payload() { return loading(this); } });
const loading = (type) => (type.loading ??= track(Promise.resolve(type.load())).then((m) => m?.default ?? m));

const isEmpty = (v) => v == null || typeof v === "boolean";
/** Hijos aplanados, sin los vacíos. Cada elemento lleva una key según su sitio: al quitar uno, los demás siguen siendo ellos. */
function flatten(children, out = [], path = "") {
  if (!Array.isArray(children)) {
    if (!isEmpty(children)) out.push(children);
    return out;
  }
  children.forEach((c, i) => {
    if (Array.isArray(c)) flatten(c, out, `${path}.${i}:`);
    else if (isValidElement(c)) out.push(element(c.type, c.props, c.key == null ? `${path}.${i}` : `${path}.$${c.key}`, c.owner));
    else if (!isEmpty(c)) out.push(c);
  });
  return out;
}
export const Children = {
  toArray: (c) => flatten(c),
  map: (c, fn) => (c == null ? c : flatten(flatten(c).map(fn))),
  forEach: (c, fn) => flatten(c).forEach(fn),
  count: (c) => flatten(c).length,
  only: (c) => {
    if (!isValidElement(c)) throw new Error("React.Children.only expected one element");
    return c;
  },
};

// ---------- Hooks ----------

/** Lo que se guarda de un elemento entre fotogramas: lo de sus hooks y lo de sus hijos. */
class Fiber {
  constructor(root, type, key) {
    Object.assign(this, { root, type, key, kids: [], hooks: [], pass: 0, gone: false });
  }
}

// Componente que se está evaluando: los hooks lo leen.
let current = null;
const dispatcher = () => {
  if (!current) throw new Error("Hooks can only be called inside a component that fullgpu-render is rendering");
  return current;
};
/** Celda del hook que toca; `make` la crea la primera vez. */
function cell(make) {
  const c = dispatcher();
  return (c.fiber.hooks[c.next++] ??= make(c.fiber));
}
/** Si el que evalúa ahora es este runtime, y no el React del proyecto. */
export const isEvaluating = () => current !== null;
/** Los valores de los contextos que ve el componente que se está evaluando. */
export const currentContexts = () => dispatcher().contexts;
const changedDeps = (a, b) => !a || !b || a.length !== b.length || a.some((v, i) => !Object.is(v, b[i]));

/** Valor de un contexto; el de fábrica de uno de React está en `_currentValue`. */
const contextValue = (contexts, ctx) => (contexts.has(ctx) ? contexts.get(ctx) : "_currentValue" in ctx ? ctx._currentValue : ctx._default);
export const useContext = (ctx) => contextValue(dispatcher().contexts, ctx);
/** Un contexto o una promesa: si no está resuelta, el fotograma la espera. */
export const use = (v) => (v?.$$typeof === CONTEXT ? useContext(v) : read(v));

const apply = (v, prev) => (typeof v === "function" ? v(prev) : v);
export function useState(init) {
  const c = cell((fiber) => {
    const own = { value: typeof init === "function" ? init() : init };
    own.set = (v) => {
      const next = apply(v, own.value);
      if (Object.is(next, own.value)) return;
      own.value = next;
      fiber.root.touch(fiber);
    };
    return own;
  });
  return [c.value, c.set];
}
export function useReducer(reducer, arg, init) {
  const c = cell((fiber) => {
    const own = { value: init ? init(arg) : arg };
    own.dispatch = (action) => {
      const next = own.reducer(own.value, action);
      if (Object.is(next, own.value)) return;
      own.value = next;
      fiber.root.touch(fiber);
    };
    return own;
  });
  c.reducer = reducer;
  return [c.value, c.dispatch];
}
export const useRef = (initial = null) => cell(() => ({ current: initial }));
export function useMemo(fn, deps) {
  const c = cell(() => ({}));
  if (changedDeps(c.deps, deps)) Object.assign(c, { value: fn(), deps });
  return c.value;
}
export const useCallback = (fn, deps) => useMemo(() => fn, deps);

const effect = (order) => (create, deps) => {
  const { fiber } = dispatcher();
  const c = cell(() => ({}));
  if (changedDeps(c.deps, deps)) fiber.root.effects.push({ order, fiber, cell: c, create, deps });
};
export const useInsertionEffect = effect(0);
export const useLayoutEffect = effect(1);
export const useEffect = effect(2);
export const useImperativeHandle = (ref, create, deps) => useLayoutEffect(() => setRef(ref, create()), deps && [...deps, ref]);
function setRef(ref, value) {
  if (typeof ref === "function") return ref(value) ?? (() => ref(null));
  if (!ref) return;
  ref.current = value;
  return () => (ref.current = null);
}
export const useDebugValue = () => {};
export const useId = () => cell((fiber) => ({ id: `fg${fiber.root.ids++}` })).id;
export const useTransition = () => (dispatcher(), [false, (fn) => void fn()]);
export const useDeferredValue = (v) => (dispatcher(), v);
export function useSyncExternalStore(subscribe, getSnapshot) {
  const { fiber } = dispatcher();
  const value = getSnapshot();
  useEffect(() => subscribe(() => fiber.root.touch(fiber)), [subscribe]);
  return value;
}
/** Función estable que llama siempre a la última que se le dio. */
export function useEffectEvent(fn) {
  const c = cell(() => {
    const own = { call: (...args) => own.fn(...args) };
    return own;
  });
  c.fn = fn;
  return c.call;
}
export const useOptimistic = (state) => (dispatcher(), [state, () => {}]);
export const useActionState = (action, initial) => {
  const [state, set] = useState(initial);
  return [state, async (payload) => set(await action(state, payload)), false];
};

/** Resultado de una promesa; mientras no lo tiene, la lanza (como Suspense) y su componente se evalúa otra vez al llegar. */
const settled = new WeakMap();
export function read(promise) {
  let s = settled.get(promise);
  if (!s) {
    settled.set(promise, (s = { status: "pending" }));
    promise.then(
      (value) => Object.assign(s, { status: "done", value }),
      (error) => Object.assign(s, { status: "failed", error }),
    );
  }
  if (s.status === "pending") throw promise;
  if (s.status === "failed") throw s.error;
  return s.value;
}

// Componentes de clase: lo justo para los paquetes que aún los usan (sobre todo los que capturan errores).
export class Component {
  constructor(props, context) {
    Object.assign(this, { props, context, state: this.state ?? null, refs: {} });
  }
  // El `updater` lo pone quien la monta: classElement(), o el React del proyecto. Las clases que heredan de su Component cambian igual.
  setState(update, done) {
    this.updater?.enqueueSetState(this, update, done, "setState");
  }
  forceUpdate(done) {
    this.updater?.enqueueForceUpdate(this, done, "forceUpdate");
  }
}
Component.prototype.isReactComponent = {};
export class PureComponent extends Component {}

function classElement(Type, props) {
  const { fiber, contexts } = dispatcher();
  const c = cell(() => {
    const ctx = Type.contextType;
    const own = new Type(props, ctx && contextValue(contexts, ctx));
    own.props = props;
    const touch = () => fiber.root.touch(fiber);
    own.updater = {
      isMounted: () => !fiber.gone,
      enqueueSetState(_, update, done) {
        const next = apply(update, own.state);
        if (next == null) return;
        own.state = { ...own.state, ...next };
        touch();
        done?.();
      },
      enqueueForceUpdate: touch,
    };
    return { own };
  });
  const { own } = c;
  const before = c.shown && { props: own.props, state: c.shown.state };
  own.props = props;
  const derived = Type.getDerivedStateFromProps?.(props, own.state);
  if (derived) own.state = { ...own.state, ...derived };
  useLayoutEffect(() => {
    if (before) own.componentDidUpdate?.(before.props, before.state);
    else own.componentDidMount?.();
    c.shown = { state: own.state };
  });
  useLayoutEffect(() => () => own.componentWillUnmount?.(), []);
  return own;
}

// ---------- Evaluación ----------

const thin = new WeakSet();
/** Componentes que no cuentan como autores de lo que pintan: el que cuenta es quien los usa (los de Remotion). */
export const passThrough = (...components) => components.forEach((c) => thin.add(c));

/** Llama al componente de un elemento con sus hooks; `fn(...args)`. */
function call(fiber, contexts, { type, owner }, fn, ...args) {
  const prev = current;
  const name = (thin.has(type) ? null : nameOf(type)) || owner;
  fiber.name = name;
  current = { contexts, fiber, next: 0, name };
  try {
    return authored(name, () => fn(...args));
  } finally {
    current = prev;
  }
}

/** El sitio de un hijo dentro de su padre: el del fotograma anterior si sigue siendo del mismo tipo (y con la misma key). */
function slot(at, type, key) {
  const { fiber, now } = at;
  const same = (f) => f && f.type === type && f.key === key && f.pass !== fiber.root.pass;
  let own = fiber.kids[now.length];
  if (!same(own)) own = key == null ? null : fiber.kids.find(same);
  own ??= new Fiber(fiber.root, type, key);
  own.pass = fiber.root.pass;
  now.push(own);
  return own;
}

/** Evalúa los hijos de `fiber` y suelta los que ya no están. */
function inside(fiber, node, contexts) {
  const at = { fiber, now: [] };
  const out = Array.isArray(node) ? node.flatMap((n) => evaluate(n, contexts, at)) : evaluate(node, contexts, at);
  const { kids } = fiber;
  fiber.kids = at.now;
  for (const k of kids) if (k && k.pass !== fiber.root.pass) unmount(k);
  return out;
}

function unmount(fiber) {
  fiber.gone = true;
  for (const k of fiber.kids) if (k) unmount(k);
  for (const h of fiber.hooks) clean(h);
}
function clean(c) {
  const { cleanup } = c;
  c.cleanup = null;
  if (typeof cleanup !== "function") return;
  try {
    cleanup();
  } catch {
    // sin DOM, lo que deshace puede no estar
  }
}

const LIST = Symbol("list");

function evaluate(node, contexts, at) {
  if (typeof node === "object" && node !== null) {
    if (Array.isArray(node)) return inside(slot(at, LIST, null), node, contexts);
    if (isValidElement(node)) return evaluateElement(node, contexts, slot(at, node.type, node.key));
    if (typeof node.then === "function") return inside(slot(at, LIST, null), guard(at.fiber, () => read(node)), contexts);
    if (typeof node[Symbol.iterator] === "function") return inside(slot(at, LIST, null), [...node], contexts);
  }
  at.now.push(undefined); // ocupa su sitio
  if (node == null || typeof node === "boolean" || node === "") return [];
  if (typeof node === "string" || typeof node === "number" || typeof node === "bigint") return [{ type: "#text", text: String(node), children: [] }];
  throw new Error(`Objects are not valid as a React child (found: ${Object.prototype.toString.call(node)})`);
}

const nameOf = (type) => type?.displayName ?? type?.name ?? (type?.type ? nameOf(type.type) : type?.render ? nameOf(type.render) : null);

/** Lo que devuelve `fn`. Si lanza una promesa, nada: el fotograma se evaluará otra vez cuando esté. */
function guard(fiber, fn) {
  try {
    return fn();
  } catch (e) {
    if (typeof e?.then === "function") {
      fiber.root.waiting.push(e);
      return null;
    }
    if (e instanceof Error && !("component" in e)) Object.defineProperty(e, "component", { value: nameOf(fiber.type), enumerable: false });
    throw e;
  }
}

/** Un <video> o <audio> de HTML, que nadie pone en marcha: está parado en su primer fotograma, sin sonido. */
function paused({ props, children }, contexts) {
  const { now } = contexts.get(Timeline);
  const src = props.src ?? children.find((c) => c.type === "source" && c.props.src)?.props.src;
  return { props: { ...props, src }, media: { start: now, end: now + 1, startFromSec: 0, at: 0, rate: 1, muted: true, paused: true } };
}

function evaluateElement(node, contexts, fiber) {
  const { type, props } = node;
  if (typeof type === "symbol") return inside(fiber, props.children, contexts); // Fragment, y StrictMode o Suspense del React de la página
  if (typeof type === "string") {
    const { children, __media, ...rest } = props;
    const host = { type, props: rest, children: inside(fiber, children, contexts) };
    if (__media) host.media = __media;
    else if (type === "video" || type === "audio") Object.assign(host, paused(host, contexts));
    if (node.owner) host.owner = node.owner;
    const { layer } = contexts.get(Timeline) ?? {};
    if (layer) host.layer = layer;
    if (type === "iframe" && props.onLoad) call(fiber, contexts, node, () => useLoaded(props));
    if (props.ref && (type === "canvas" || type === "video")) fiber.root.elements.push({ fiber, host, contexts, setRef });
    return [host];
  }
  if (typeof type === "function") {
    if (type.prototype?.isReactComponent) return evaluateClass(node, contexts, fiber);
    return inside(fiber, guard(fiber, () => call(fiber, contexts, node, type, props)), contexts);
  }
  switch (type?.$$typeof) {
    case CONTEXT: // React 19: <Context value={...}> es el Provider; en React 18 es el Consumer
      if (typeof props.children === "function") return inside(fiber, props.children(contextValue(contexts, type)), contexts);
    // falls through
    case PROVIDER: {
      const ctx = type.$$typeof === CONTEXT ? type : type._context;
      return inside(fiber, props.children, new Map(contexts).set(ctx, props.value));
    }
    case CONSUMER:
      return inside(fiber, props.children(contextValue(contexts, type._context)), contexts);
    case MEMO:
      return inside(fiber, element(type.type, props, null, node.owner), contexts);
    case LAZY: {
      const own = guard(fiber, () => (type._init ? type._init(type._payload) : read(loading(type))));
      return own ? inside(fiber, element(own.default ?? own, props, null, node.owner), contexts) : [];
    }
    case FORWARD_REF: {
      const { ref = null, ...rest } = props;
      return inside(fiber, guard(fiber, () => call(fiber, contexts, node, type.render, rest, ref)), contexts);
    }
  }
  throw new Error(`Unsupported element type: ${String(type?.toString?.() ?? type)}`);
}

/**
 * El onLoad de un <iframe>, cada vez que cambia de página. No espera a la foto, que se hace con el fotograma ya acabado: quien tiene el render
 * parado hasta que cargue (delayRender) no lo soltaría nunca.
 */
function useLoaded({ onLoad, src, srcDoc }) {
  const target = { tagName: "IFRAME", src, contentWindow: null, contentDocument: null };
  useEffect(() => void onLoad({ type: "load", target, currentTarget: target }), [src, srcDoc]);
}

function evaluateClass(node, contexts, fiber) {
  const { type: Type, props: given } = node;
  const props = Type.defaultProps ? { ...Type.defaultProps, ...given } : given;
  let own;
  const render = () => inside(fiber, guard(fiber, () => call(fiber, contexts, node, () => (own = classElement(Type, props)).render())), contexts);
  try {
    return render();
  } catch (e) {
    if (!own || !(Type.getDerivedStateFromError || own.componentDidCatch)) throw e;
    own.state = { ...own.state, ...Type.getDerivedStateFromError?.(e) };
    own.componentDidCatch?.(e, { componentStack: "" });
    return render();
  }
}

// ---------- Fotogramas ----------

/**
 * Línea de tiempo vista por un componente: fotograma local, el de la salida (`now`), inicio y fin absolutos del tramo, el primero
 * que se ve (`first`), su duración y su velocidad (`rate`: fotogramas locales por cada uno de la salida; 1 si no está).
 */
export const Timeline = createContext(null);
const Collector = createContext(null);
export const CompositionCollector = Collector;

const MAX_PASSES = 100;

/**
 * Una composición montada: guarda el estado de sus componentes de un fotograma al siguiente. `around(fn)` llama a `fn`, que evalúa los
 * componentes, con lo que haga falta preparado.
 */
export class Root {
  constructor({ around = (fn) => fn() } = {}) {
    Object.assign(this, { around, pass: 0, ids: 0, effects: [], elements: [], waiting: [], dirty: false, open: false, listeners: new Set() });
    this.fiber = new Fiber(this, null, null);
  }

  /** El estado de un componente ha cambiado. */
  touch(fiber) {
    if (fiber.gone) return;
    this.dirty = true;
    if (!this.open) warn("state changed after its frame was rendered (a timer, or a promise without delayRender()): the frame where it shows may differ between renders");
    for (const fn of this.listeners) fn();
  }

  /** Una pasada, sin efectos ni esperas. */
  evaluate(el, contexts) {
    this.pass++;
    this.dirty = false;
    this.effects = [];
    this.elements = [];
    this.waiting = [];
    return this.around(() => inside(this.fiber, el, contexts));
  }

  /** Limpia y corre los efectos de la última pasada, de dentro afuera. */
  runEffects() {
    const due = this.effects.filter((e) => !e.fiber.gone).sort((a, b) => a.order - b.order);
    for (const e of due) clean(e.cell);
    for (const { cell: c, create, deps, fiber } of due) {
      c.deps = deps;
      try {
        c.cleanup = authored(fiber.name, create);
      } catch (e) {
        throwIfCancelled();
        effectFailed();
        warn(`an effect of <${nameOf(fiber.type) ?? "a component"}> failed, there is no browser DOM here: ${e.message}`, null);
      }
    }
    return due.length > 0;
  }

  /** Nodos anfitrión de un fotograma, con sus efectos ya hechos y lo que cargan ya cargado. */
  async render(el, options) {
    const contexts = frameContexts(options);
    this.open = true;
    try {
      for (let passes = 0; ; ) {
        if (passes > MAX_PASSES) throw new Error("Too many re-renders: a component changes its state every time it is rendered");
        const host = this.evaluate(el, contexts);
        const { waiting } = this;
        if (this.elements.length) await (await import("./elements.mjs")).mountElements(this.elements);
        const ran = this.runEffects();
        passes += waiting.length || pending() ? 0.05 : 1; // cargar algo por partes puede llevar muchas
        if (waiting.length) await Promise.allSettled(waiting);
        // Solo hay algo que esperar si ha corrido un efecto o alguien ha dejado algo pendiente.
        else if (ran || pending()) await settle({ woken: () => this.dirty || this.fiber.gone, subscribe: (fn) => (this.listeners.add(fn), () => this.listeners.delete(fn)) });
        if (this.fiber.gone) return []; // la han cerrado mientras esperaba
        if (!waiting.length && !this.dirty) return host;
      }
    } finally {
      this.open = false;
    }
  }

  unmount() {
    unmount(this.fiber);
    for (const fn of this.listeners) fn();
  }
}

/**
 * `sourceDuration(src)` da los segundos que dura un vídeo o audio (null si no se sabe); solo se usa con `loop`. `track(tramo)` recibe
 * las secuencias, vídeos y audios que van saliendo (la línea de tiempo del Studio; ver studio/timeline.mjs).
 */
function frameContexts({ frame, id, width, height, fps, durationInFrames, defaultProps = {}, props, sourceDuration, track }) {
  const config = { id, width, height, fps, durationInFrames, defaultProps, props: props ?? defaultProps };
  return new Map([[Timeline, { frame, now: frame, start: 0, first: 0, end: durationInFrames, duration: durationInFrames, config, sourceDuration, track }]]);
}

/** Un fotograma suelto, sin efectos. `options`: ver frameContexts(). */
export function renderFrame(el, options) {
  const root = new Root();
  const host = root.evaluate(el, frameContexts(options));
  if (root.waiting.length) throw new Error("a component is waiting for data: use Root.render()");
  return host;
}

let registered = null;
export const setRoot = (component) => {
  registered = component;
};

/** Espera a registerRoot(), que puede llegar después de cargar algo (LoadSkia()), como mucho `ms` o hasta que `stop()` dé un error. */
export async function rootRegistered(ms, stop) {
  for (const end = Date.now() + ms; !registered && Date.now() < end && !stop(); ) await new Promise((r) => setTimeout(r, 5));
  if (!registered && stop()) throw new Error(`The entry file failed before it called registerRoot(): ${stop()}`);
}
/** Composiciones declaradas con registerRoot(() => <Composition ... />). */
export function getCompositions() {
  if (!registered) throw new Error("No root registered: the entry file must call registerRoot()");
  const found = [];
  new Root().evaluate(createElement(registered), new Map([[Collector, found]]));
  return found;
}
