// Lo que el SDK pide a la máquina en la que corre. Este archivo es el de Node; en un navegador, los empaquetadores toman
// platform.browser.mjs (ver "imports" en package.json), así que compose.mjs y sdk/react/ no importan nada de node:.
import { execFileSync } from "node:child_process";

/** Salida de ffprobe con esos argumentos. */
export const ffprobe = (args, options) => String(execFileSync("ffprobe", ["-v", "error", ...args], options));

/** Texto UTF-8 guardado en base64. */
export const decodeBase64 = (data) => Buffer.from(data, "base64").toString("utf8");
