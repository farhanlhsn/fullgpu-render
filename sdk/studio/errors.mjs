// Errores del proyecto contados para la página del Studio: qué ha pasado, en qué archivo y línea, y el código de alrededor.
import { readFileSync } from "node:fs";
import { dirname, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

const SDK = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const toPath = (f) => (f.startsWith("file:") ? fileURLToPath(f) : f);

/** Pila de un error, sin lo de Node: [{ name, file, line, column }]. */
function frames(stack) {
  return String(stack ?? "").split("\n").flatMap((l) => {
    const [, name, file, line, column] = /^\s*at (?:async )?(?:(.*?) \()?((?:file:\/\/|\/|[A-Za-z]:[\\/])[^()]*?):(\d+):(\d+)\)?$/.exec(l) ?? [];
    return file ? [{ name: name ?? "", file: toPath(file), line: Number(line), column: Number(column) }] : [];
  });
}

/** Líneas de alrededor de `line`: [{ n, text }]. */
function excerpt(file, line) {
  try {
    const lines = readFileSync(file, "utf8").split("\n");
    return lines.slice(Math.max(0, line - 3), line + 2).map((text, i) => ({ n: Math.max(0, line - 3) + i + 1, text: text.slice(0, 300) }));
  } catch {
    return [];
  }
}

/** { message, file?, line?, column?, excerpt, stack, more, stale? } de un error de esbuild o de JavaScript. `stale`: era de antes de recargar. */
export function describeError(e) {
  const [first, ...rest] = e?.errors ?? [];
  if (first?.text) {
    const at = first.location;
    const file = at && resolve(at.file);
    return { message: first.text, ...(at && { file, line: at.line, column: at.column + 1 }), excerpt: at ? excerpt(file, at.line) : [], stack: [], more: rest.length };
  }
  const stack = frames(e?.stack).filter((f) => !f.file.startsWith(SDK + sep));
  const at = stack.find((f) => !/[\\/]node_modules[\\/]/.test(f.file));
  return { message: e?.message ?? String(e), ...(at && { file: at.file, line: at.line, column: at.column }), excerpt: at ? excerpt(at.file, at.line) : [], stack: stack.slice(0, 12), more: 0, ...(e?.stale && { stale: true }) };
}
