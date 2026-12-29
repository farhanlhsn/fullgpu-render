// Qué puede leer y descargar un render por encargo (job.mjs), cuando no se sabe quién ha elegido las direcciones.
import { mkdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { checkInside } from "./chunks.mjs";
import { givenMedia } from "./media-cache.mjs";
import { checkContent, downloadMedia, guardedFetch, isWritten, namesSite, tooBig } from "./remote-media.mjs";

/**
 * Reglas de un encargo para los medios (ver setRules en media-cache.mjs). Las URL que ha escrito quien ha puesto el proyecto en el servidor
 * (`trusted`) valen siempre: lo son todas si el encargo no trae props, y si las trae, las que están tal cual en el código. Las demás las
 * ha podido elegir el cliente, así que hace falta `allow`, y aun así solo pueden llevar a internet; se guardan en `dir`, que se borra al
 * acabar, y ni miran ni tocan la caché. Los archivos solo se leen de la carpeta de medios, de lo que importa el código y de lo que ya se
 * ha descargado. `project`: { mediaRoot, code, css, assets }, que se completa al cargarlo (onCode): `code` es un archivo y `css` el texto de
 * sus hojas de estilos. Las fuentes y las hojas de estilos de internet van igual. `linked`: las fuentes que nombra una hoja de las suyas,
 * que también valen. `net`: { isAllowed, lookup }, para los tests.
 */
export function mediaRules({ trusted = false, allow = false, maxBytes }, { props, dir, signal, project, linked = [], net }) {
  const chosen = props != null && Object.keys(props).length > 0;
  let code = null;
  const written = () => (code ??= project.code == null ? "" : `${readFileSync(project.code, "utf8")}\n${project.css ?? ""}`);
  const own = new Set(linked);
  const isOwn = (url) => /^blob:/i.test(url) || (trusted && (!chosen || own.has(url) || isWritten(url, written())));
  const refuse = (url) => new Error(`this server does not load remote media chosen in a request: ${url} (its operator can allow it with --allow-remote-media)`);
  const limits = (url) => ({ maxBytes, signal, tooBig: () => tooBig(url, maxBytes) });
  const files = () => [project.mediaRoot, dir, ...(project.assets ?? []), ...givenMedia()];
  return {
    files,
    async download(url, cached, kind = "media") {
      const check = kind === "media" ? checkContent : () => {}; // de las otras se ocupa quien las pide
      if (isOwn(url)) {
        const file = await cached(limits(url));
        check(file, url);
        return file;
      }
      if (!allow) throw refuse(url);
      mkdirSync(dir, { recursive: true });
      return downloadMedia(url, dir, { maxBytes, signal, check });
    },
    vouch: (url, others) => isOwn(url) && others.forEach((o) => own.add(o)),
    /** Para medir textos en otro hilo (react/measure.mjs), que descarga en su propia carpeta. */
    spec: () => ({ remote: { trusted, allow, maxBytes }, props, dir: join(dir, "sync"), project, linked: [...own] }),
    file: (file) => checkInside(file, files(), relative(project.mediaRoot, file)), // sin decir dónde está la carpeta
    /**
     * El código puede completar una dirección con las props: si el sitio es de los suyos, vale, pero solo si está en internet. Con las de
     * esta máquina y su red el cliente llegaría a otras rutas del mismo programa: tienen que estar enteras en el código. Las redirecciones
     * pasan por lo mismo, salvo que una dirección escrita entera puede llevar a cualquier sitio de internet: el cliente no la elige.
     */
    async fetch(input, init) {
      const asked = String(input.url ?? input);
      if (!/^https?:/i.test(asked) || (trusted && !chosen)) return fetch(input, init);
      const isWhole = (url) => isWritten(url, written()) || isWritten(url.replace(/\/$/, ""), written());
      const permit = (url, { method, from }) => {
        if (trusted && (isWhole(url.href) || (!from && isWritten(asked, written())))) return "any";
        if (trusted && (namesSite(url.origin, written()) || (from && isWhole(from.href)))) return "public";
        if (!allow) throw refuse(url.href);
        if (method !== "GET") throw new Error(`this server only reads from addresses chosen in a request: ${method} ${url.href}`);
        return "public";
      };
      return guardedFetch(input, init, { ...net, permit, signal }).catch((e) => {
        if (trusted && /a public address$/.test(e.message)) e.message += ": to read from a private address, the entry's code must have the whole URL";
        throw e;
      });
    },
    /**
     * Lo que piden las páginas de los <iframe>, si se admiten: cualquier sitio de internet y ninguno privado, ni aunque esté en el código, porque la
     * página la puede haber elegido el cliente. Por eso mismo, solo leen; escribir, en los sitios del código.
     */
    page: (input, init) =>
      guardedFetch(input, init, {
        ...net, signal,
        permit(url, { method }) {
          if (!/^(GET|HEAD|OPTIONS)$/.test(method) && !(trusted && (!chosen || namesSite(url.origin, written())))) throw new Error(`this server only reads from addresses chosen in a request: ${method} ${url.href}`);
          return "public";
        },
      }),
  };
}
