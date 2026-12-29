// Paquetes de npm que solo hacen falta para algunas escenas (Three.js, <canvas>, Skia, Rive): se buscan cuando una los usa,
// primero en el proyecto y luego junto a este paquete, y si faltan se dice qué instalar.
import { createRequire } from "node:module";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

let project = process.cwd();
/** Carpeta desde la que resuelve sus paquetes el proyecto que se está cargando. */
export const setProjectDir = (dir) => (project = dir);

/** Archivo de un paquete (o de algo de dentro), o null si no está instalado. */
export function findPackage(name) {
  for (const base of [join(project, "_"), import.meta.url]) {
    try {
      return createRequire(base).resolve(name);
    } catch {
      // en el siguiente
    }
  }
  return null;
}

const loaded = new Map();
/** Carga un paquete; `user` es quien lo necesita, para el error si falta. */
export function loadPackage(name, user) {
  const file = findPackage(name);
  if (!file) return Promise.reject(Object.assign(new Error(`${user} needs the npm package "${name}": npm install ${name}`), { missing: name }));
  if (!loaded.has(file)) loaded.set(file, import(pathToFileURL(file).href));
  return loaded.get(file);
}
