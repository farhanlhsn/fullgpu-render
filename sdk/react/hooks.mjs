// Los hooks que ve el proyecto. Dentro de un <ThreeCanvas> o un <SkiaCanvas> no evalúa los componentes el runtime propio, sino
// el React del proyecto (con el reconciliador de la biblioteca que pinta): allí los hooks son los suyos.
import * as own from "./runtime.mjs";

let React = null;
/** El React del proyecto; lo dan los módulos que lo usan (three.mjs, skia.mjs). */
export const useProjectReact = (react) => void (React = react);

const hook = (name) => (...args) => (own.isEvaluating() || !React ? own[name](...args) : React[name](...args));

export const useContext = hook("useContext");
export const useState = hook("useState");
export const useReducer = hook("useReducer");
export const useRef = hook("useRef");
export const useMemo = hook("useMemo");
export const useCallback = hook("useCallback");
export const useEffect = hook("useEffect");
export const useLayoutEffect = hook("useLayoutEffect");
export const useInsertionEffect = hook("useInsertionEffect");
export const useImperativeHandle = hook("useImperativeHandle");
export const useDebugValue = hook("useDebugValue");
export const useId = hook("useId");
export const useTransition = hook("useTransition");
export const useDeferredValue = hook("useDeferredValue");
export const useSyncExternalStore = hook("useSyncExternalStore");
export const useEffectEvent = hook("useEffectEvent");
export const useOptimistic = hook("useOptimistic");
export const useActionState = hook("useActionState");
export const use = hook("use");
