// Lo que tienen en común las órdenes de la CLI con su propio archivo: leer lo que se pide, --json, Ctrl+C y el progreso.
import { mkdirSync, renameSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";

/** Escribe un archivo entero o nada, con su carpeta. */
export function save(path, data) {
  mkdirSync(dirname(resolve(path)), { recursive: true });
  const part = `${resolve(path)}.${process.pid}.part`;
  writeFileSync(part, data);
  renameSync(part, resolve(path));
}

/** [nombre, valor en el mismo argumento] de una opción: "--a=b" o "--a". */
export const optionOf = (arg) => {
  const [, name, inline] = /^(--[^=]+)=(.*)$/s.exec(arg) ?? [null, arg];
  return [name, inline];
};

/**
 * Hace la orden `name` con `argv` (lo que va detrás de ella) y da el código de salida. `parse(argv)`: sus argumentos, o { help: true }; un
 * error suyo enseña `usage`. `run(args, { signal, onLog, onProgress })`: el trabajo; da { files, lines, notes, warnings } y lo demás que lleva
 * --json. `lines` es el resultado, y `notes`, lo que se dice además por stderr. `doing`: lo que se dice mientras tanto, o la función que lo dice
 * con cada progreso. Con --progress se dice también sin terminal: con --json, un objeto por línea en stderr.
 */
export async function command(argv, { name, usage, doing, parse, run }) {
  const tells = argv.includes("--progress");
  argv = argv.filter((a) => a !== "--progress");
  const json = argv.includes("--json");
  const failed = (e, text) => (json ? console.log(JSON.stringify({ ok: false, command: name, error: e.message })) : console.error(text));
  let args;
  try {
    args = parse(argv);
  } catch (e) {
    failed(e, `${e.message}\n\n${usage}`);
    return 2;
  }
  if (args.help) return console.log(usage), 0;
  const cancel = new AbortController();
  const stop = () => (cancel.signal.aborted ? process.exit(130) : cancel.abort(new Error("cancelled")));
  for (const s of ["SIGINT", "SIGTERM"]) process.on(s, stop);
  const live = process.stderr.isTTY && !json;
  const clear = live ? "\r\x1b[K" : "";
  const text = typeof doing === "function" ? doing : ({ progress }) => `${doing}: ${Math.round(progress * 100)}%`;
  let last;
  const tell = (p) => {
    // Con lo mismo que antes no se dice nada: hay quien avisa con cada fotograma.
    const now = json ? `${p.stage} ${Math.round(p.progress * 100)}` : text(p);
    if (now === last) return;
    last = now;
    if (live) process.stderr.write(`${clear}${now}`);
    else console.error(json ? JSON.stringify({ progress: p }) : now);
  };
  try {
    const { files, lines = [], notes = [], warnings = [], ...numbers } = await run(args, {
      signal: cancel.signal,
      onLog: (line) => console.error(`${clear}${line}`),
      ...((live || tells) && { onProgress: tell }),
    });
    if (json) console.log(JSON.stringify({ ok: true, command: name, files, ...numbers, warnings }));
    else {
      process.stderr.write(clear);
      for (const w of warnings) console.error(`warning: ${w}`);
      if (lines.length) console.log(lines.join("\n"));
      for (const n of notes) console.error(n);
    }
    return 0;
  } catch (e) {
    failed(e, `${clear}Error: ${e.message}`);
    return cancel.signal.aborted ? 130 : 1;
  } finally {
    for (const s of ["SIGINT", "SIGTERM"]) process.off(s, stop);
  }
}
