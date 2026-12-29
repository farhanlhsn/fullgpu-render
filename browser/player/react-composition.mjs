// Composiciones de React/Remotion para el reproductor (ver compositions.mjs).
import { projectFonts, reactComposition } from "../../sdk/react/composition.mjs";
import { enter, environment } from "../../sdk/react/env.mjs";
import { isEvaluating } from "../../sdk/react/runtime.mjs";

// El player.js de un paquete también se puede renderizar en un servidor (api.mjs): ahí no hay página.
if (globalThis.document) Object.assign(environment, { isRendering: false, isPlayer: true });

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
  async open({ props = {}, override, ...help }) {
    let own = { ...info };
    const measureNow = help.measureNow && ((specs, book) => help.measureNow(specs, book, { wait: isEvaluating() }));
    const fonts = await projectFonts(info, help);
    enter({ measurer: measureNow && ((specs) => measureNow(specs, fonts)), mediaRoot: help.mediaRoot, warn: help.warn, inputProps: props });
    if (info.calculateMetadata) {
      const all = { ...info.defaultProps, ...props };
      const meta = (await info.calculateMetadata({ defaultProps: info.defaultProps, props: all, abortSignal: new AbortController().signal, compositionId: info.id })) ?? {};
      own = { ...own, ...Object.fromEntries(Object.entries(meta).filter(([k, v]) => v != null && k !== "props")) };
      props = meta.props ?? props;
    }
    override?.(own);
    return { ...reactComposition(own, { ...help, measureNow, props, fonts }), info: own };
  },
});
