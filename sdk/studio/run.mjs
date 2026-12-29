// `fullgpu studio`: arranca el servidor, abre el navegador y espera a Ctrl+C.
import { spawn } from "node:child_process";
import { startStudio } from "./server.mjs";

/** Programa que abre una dirección en el navegador de cada sistema. */
export function openCommand(url, platform = process.platform) {
  if (platform === "darwin") return ["open", [url]];
  if (platform === "win32") return ["cmd", ["/c", "start", "", url]];
  return ["xdg-open", [url]];
}

export async function runStudio({ entry, props, port, open, exe, cli, can, mediaRoot }) {
  const studio = await startStudio({ entry, props, port, exe, cli, can, mediaRoot, log: (m) => console.error(m) }).catch((e) => {
    throw e.code === "EADDRINUSE" ? new Error(`port ${port} is in use: choose another with --port`) : e;
  });
  console.log(`Studio running at ${studio.url} (Ctrl+C to stop)`);
  if (open) {
    const [program, args] = openCommand(studio.url);
    const child = spawn(program, args, { stdio: "ignore", detached: true });
    child.on("error", () => {}); // sin navegador que abrir queda la dirección escrita
    child.unref();
  }
  await new Promise((stop) => {
    let asked = false;
    const quit = () => {
      if (asked) process.exit(130); // la segunda vez no espera
      asked = true;
      studio.close().then(stop);
    };
    for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) process.on(signal, quit);
  });
  process.exit(0);
}
