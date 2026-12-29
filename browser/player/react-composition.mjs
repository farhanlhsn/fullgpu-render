// Composiciones de React/Remotion para el reproductor (ver compositions.mjs).
import { measurers, projectFonts, reactComposition } from "../../sdk/react/composition.mjs";
import { enter, environment, statics } from "../../sdk/react/env.mjs";
import { isEvaluating } from "../../sdk/react/runtime.mjs";

// El player.js de un paquete también se puede renderizar en un servidor (api.mjs): ahí no hay página.
if (globalThis.document) {
  Object.assign(environment, { isRendering: false, isPlayer: true });
  statics.urls = true; // lo que abren Three.js, una <img> o un fetch() de otro paquete, que no saben de carpetas de medios
}

/**
 * Entrada para una composición como las que da getCompositions(): { id, component, width, height, fps, durationInFrames... }, con las
 * hojas de estilos en `css`. open() también admite `override(datos)`, que puede cambiar su tamaño, fps o duración, y deja en `info` los datos definitivos.
 * `measureNow(textos, fonts, { wait })`: con `wait` puede lanzar una promesa, que un componente sabe esperar.
 */
export const reactEntry = (info) => ({
  kind: "react",
  id: info.id,
  width: info.width,
  height: info.height,
  fps: info.fps,
  durationInFrames: info.durationInFrames,
  async open({ props = {}, override, measureNow, ...help }) {
    let own = { ...info };
    help = { ...help, ...(measureNow && { measureNow: (specs, book) => measureNow(specs, book, { wait: isEvaluating() }) }) };
    const fonts = await projectFonts(info, help);
    enter({ ...measurers(help, fonts), mediaRoot: help.mediaRoot, warn: help.warn, inputProps: props });
    if (info.calculateMetadata) {
      const all = { ...info.defaultProps, ...props };
      const meta = (await info.calculateMetadata({ defaultProps: info.defaultProps, props: all, abortSignal: new AbortController().signal, compositionId: info.id })) ?? {};
      own = { ...own, ...Object.fromEntries(Object.entries(meta).filter(([k, v]) => v != null && k !== "props")) };
      props = meta.props ?? props;
    }
    override?.(own);
    return { ...reactComposition(own, { ...help, props, fonts }), info: own };
  },
});
