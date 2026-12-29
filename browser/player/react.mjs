// <Player> de React con las props y los métodos del de @remotion/player, sobre <fullgpu-player>. La página pone su React, y en su
// empaquetador `remotion` tiene que apuntar a `fullgpu-render/remotion` (y `@remotion/media` a `fullgpu-render/media`).
//
//   <Player component={Promo} inputProps={{ title }} durationInFrames={150} fps={30} compositionWidth={1920} compositionHeight={1080}
//     controls loop ref={player} style={{ width: "100%" }} />
//
// La composición no se monta en la página: cada fotograma se evalúa con el runtime propio, sin estado entre fotogramas, como al
// renderizar. Los contextos de fuera del Player no llegan dentro: lo que necesite va en inputProps.
import * as React from "react";
import * as runtime from "../../sdk/react/react.mjs";
import "./element.mjs";
import { reactEntry } from "./react-composition.mjs";

const { createElement, forwardRef, useEffect, useMemo, useRef } = React;

/** Los hooks que un componente pide al React de la página, contestados por el runtime propio. */
const HOOKS = {
  ...Object.fromEntries(Object.entries(runtime).filter(([name]) => /^use[A-Z]/.test(name))),
  readContext: runtime.useContext,
  useMemoCache: (size) => new Array(size).fill(Symbol.for("react.memo_cache_sentinel")),
  useOptimistic: (value) => [value, () => {}],
  useActionState: (_action, state) => [state, () => {}, false],
  useEffectEvent: (fn) => fn,
  getCacheForType: (create) => create(),
  use(v) {
    if (typeof v?.then !== "function") return runtime.useContext(v);
    if (v.status === "fulfilled") return v.value;
    if (v.status === "rejected") throw v.reason;
    v.status = "pending";
    throw v.then((value) => Object.assign(v, { status: "fulfilled", value }), (reason) => Object.assign(v, { status: "rejected", reason }));
  },
};

/** Ejecuta `fn` con los hooks del React de la página cambiados por los nuestros, y luego los deja como estaban. */
function withHooks(fn) {
  const now = React.__CLIENT_INTERNALS_DO_NOT_USE_OR_WARN_USERS_THEY_CANNOT_UPGRADE; // React 19
  const old = React.__SECRET_INTERNALS_DO_NOT_USE_OR_YOU_WILL_BE_FIRED?.ReactCurrentDispatcher; // React 18
  const [at, key] = now ? [now, "H"] : [old, "current"];
  if (!at) throw new Error(`fullgpu-render/player does not know this version of React (${React.version}): use React 18 or 19, or a player made by \`fullgpu bundle\``);
  const before = at[key];
  at[key] = HOOKS;
  try {
    return fn();
  } finally {
    at[key] = before;
  }
}

const explain = (e) => {
  if (e instanceof Error && /useCurrentFrame|useVideoConfig|remotion/i.test(e.message)) e.message += ". In a page with fullgpu-render/player, the bundler must resolve `remotion` to `fullgpu-render/remotion`";
  throw e;
};

/** Una composición con componentes del React de la página como entrada de compositions.mjs. */
export function hostEntry(info) {
  const entry = reactEntry(info);
  return {
    ...entry,
    async open(help) {
      const comp = await entry.open(help);
      // render() evalúa los componentes antes de su primer await: basta con cambiar los hooks mientras se la llama.
      return { ...comp, render: (at) => withHooks(() => comp.render(at)).catch(explain) };
    },
  };
}

const same = (a, b) => a === b || (a && b && Object.keys(a).length === Object.keys(b).length && Object.keys(a).every((k) => Object.is(a[k], b[k])));
/** El mismo objeto mientras no cambie nada de lo que lleva: `inputProps={{ ... }}` es otro en cada render. */
function useStable(value) {
  const last = useRef(value);
  if (!same(last.current, value)) last.current = value;
  return last.current;
}

const SILENT = new Set(["acknowledgeRemotionLicense", "numberOfSharedAudioTags", "logLevel", "noSuspense", "bufferStateDelayInMilliseconds", "audioLatencyHint", "overrideInternalClassName", "initiallyShowControls", "hideControlsWhenPointerDoesntMove"]);
const warned = new Set();

export const Player = forwardRef(function Player(props, ref) {
  const {
    component, lazyComponent, inputProps, durationInFrames, fps, compositionWidth: width, compositionHeight: height, id = "player",
    controls = false, loop = false, autoPlay = false, initiallyMuted = false, volume, playbackRate = 1, initialFrame = 0, inFrame = null, outFrame = null,
    clickToPlay = controls, spaceKeyToPlayOrPause = true, moveToBeginningWhenEnded = true, resolution, base, errorFallback, renderLoading, style, className, children, ...rest
  } = props;
  const element = useRef(null);
  const [error, setError] = React.useState(null);
  const [loaded, setLoaded] = React.useState(false);
  const lazy = useMemo(() => (lazyComponent ? React.lazy(lazyComponent) : null), [lazyComponent]);
  const own = useStable(inputProps ?? {});
  const entry = useMemo(() => hostEntry({ id, component: component ?? lazy, width, height, fps, durationInFrames, defaultProps: {} }), [id, component, lazy, width, height, fps, durationInFrames]);

  for (const name of Object.keys(rest)) {
    if (SILENT.has(name) || /^(aria|data)-/.test(name) || warned.has(name)) continue;
    warned.add(name);
    console.warn(`fullgpu-render/player: the prop "${name}" is not supported and is ignored`);
  }

  React.useImperativeHandle(ref, () => element.current, []);

  useEffect(() => {
    const el = element.current;
    const attribute = (name, value) => (value == null || value === false ? el.removeAttribute(name) : el.setAttribute(name, value === true ? "" : value));
    const all = { controls, loop, autoplay: autoPlay, playbackrate: playbackRate, inframe: inFrame, outframe: outFrame, noclick: !clickToPlay, nokeyboard: !spaceKeyToPlayOrPause && !controls, stayatend: !moveToBeginningWhenEnded, resolution, base };
    for (const [name, value] of Object.entries(all)) attribute(name, value);
    if (volume != null) attribute("volume", volume);
  }, [controls, loop, autoPlay, playbackRate, inFrame, outFrame, clickToPlay, spaceKeyToPlayOrPause, moveToBeginningWhenEnded, resolution, base, volume]);

  // Solo al principio: después mandan los controles y los métodos.
  useEffect(() => {
    const el = element.current;
    if (initialFrame) el.setAttribute("initialframe", initialFrame);
    if (initiallyMuted) el.mute();
    const onError = ({ detail }) => detail.fatal && setError(detail.error);
    const onLoad = () => setLoaded(true);
    el.addEventListener("error", onError);
    el.addEventListener("frameupdate", onLoad, { once: true });
    return () => {
      el.removeEventListener("error", onError);
      el.removeEventListener("frameupdate", onLoad);
    };
  }, []);

  useEffect(() => {
    element.current.props = own;
  }, [own]);
  useEffect(() => {
    setError(null);
    element.current.composition = entry;
  }, [entry]);

  const over = error && errorFallback ? errorFallback({ error }) : !loaded && !error && renderLoading ? renderLoading({ width, height, isBuffering: false }) : null;
  const box = { display: "block", width: style?.height != null ? "auto" : width, maxWidth: "100%", aspectRatio: `${width} / ${height}`, ...style };
  // Hasta la hidratación (o sin JavaScript) el elemento es una caja vacía con el tamaño del vídeo.
  return createElement("fullgpu-player", { ref: element, class: className, style: box }, children, over && createElement("div", { slot: "overlay" }, over));
});

/** Un fotograma quieto de una composición, como <Thumbnail> de @remotion/player. */
export const Thumbnail = forwardRef(function Thumbnail({ frameToDisplay = 0, ...props }, ref) {
  const own = useRef(null);
  React.useImperativeHandle(ref, () => own.current, []);
  useEffect(() => {
    own.current.seekTo(frameToDisplay);
  }, [frameToDisplay]);
  return createElement(Player, { ...props, ref: own, initialFrame: frameToDisplay, controls: false, clickToPlay: false, spaceKeyToPlayOrPause: false });
});
