// Sustituto de `react` para el bundle de fullgpu-render: misma API pública que usan los componentes de vídeo.
import {
  createElement, cloneElement, isValidElement, createContext, memo, forwardRef, lazy, Fragment, Children, Component, PureComponent,
} from "./runtime.mjs";
import {
  use, useContext, useState, useReducer, useRef, useMemo, useCallback, useEffect, useLayoutEffect, useInsertionEffect,
  useImperativeHandle, useDebugValue, useId, useTransition, useDeferredValue, useSyncExternalStore, useEffectEvent, useOptimistic, useActionState,
} from "./hooks.mjs";

const api = {
  createElement, cloneElement, isValidElement, createContext, memo, forwardRef, lazy, use, Fragment, Children, Component, PureComponent,
  useContext, useState, useReducer, useRef, useMemo, useCallback, useEffect, useLayoutEffect, useInsertionEffect,
  useImperativeHandle, useDebugValue, useId, useTransition, useDeferredValue, useSyncExternalStore, useEffectEvent, useOptimistic, useActionState,
};
export {
  createElement, cloneElement, isValidElement, createContext, memo, forwardRef, lazy, use, Fragment, Children, Component, PureComponent,
  useContext, useState, useReducer, useRef, useMemo, useCallback, useEffect, useLayoutEffect, useInsertionEffect,
  useImperativeHandle, useDebugValue, useId, useTransition, useDeferredValue, useSyncExternalStore, useEffectEvent, useOptimistic, useActionState,
};

export const StrictMode = Fragment;
export const Profiler = ({ children }) => children;
/** Su `fallback` nunca sale: el fotograma espera a que esté todo. */
export const Suspense = ({ children }) => children;
export const Activity = ({ mode, children }) => (mode === "hidden" ? null : children);
export const createRef = () => ({ current: null });
export const startTransition = (fn) => void fn();
export const cache = (fn) => fn;
export const act = async (fn) => fn();
export const version = "19.2.0-fullgpu";

const React = { ...api, StrictMode, Profiler, Suspense, Activity, createRef, startTransition, cache, act, version };
export default React;
