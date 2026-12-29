// Lo que el reproductor sabe poner. Una entrada es { id, width, height, fps, durationInFrames, open(ayudas) }, y open() da una
// composición del SDK. Así el reproductor no sabe nada de React, y un paquete hecho con `fullgpu bundle` puede traer su propia
// copia del SDK sin chocar con la de la página (y api.mjs puede renderizar el paquete en un servidor). Las de React están en react-composition.mjs, que arrastra Yoga.

// En globalThis y no en el módulo: en una página puede haber varios paquetes, cada uno con su copia de este archivo.
const registry = (globalThis[Symbol.for("fullgpu.compositions")] ??= new Map());

/** Entrada para una composición del SDK. */
export const sdkEntry = (comp, id = comp.id ?? "video") => {
  const { width, height, fps, durationInFrames } = comp;
  return { id, width, height, fps, durationInFrames, open: async () => comp };
};

/** Cualquier cosa que se le pase al reproductor como `composition` -> entrada, o null si no lo es. */
export const asEntry = (v) => (typeof v?.open === "function" ? v : typeof v?.render === "function" ? sdkEntry(v) : null);

/** Deja unas entradas a disposición de los <fullgpu-player composition="id"> de la página. `base`: dónde están sus medios. */
export function registerCompositions(entries, base) {
  for (const e of entries) registry.set(e.id, { ...asEntry(e), base: base ?? e.base });
  globalThis.dispatchEvent?.(new Event("fullgpu-compositions"));
}

/** La entrada registrada con ese id, o la única que haya; null si no está (todavía). */
export const findComposition = (id) => (id ? (registry.get(id) ?? null) : registry.size === 1 ? [...registry.values()][0] : null);
export const registeredIds = () => [...registry.keys()];
