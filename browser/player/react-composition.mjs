// Composiciones de React/Remotion para el reproductor (ver compositions.mjs).
import { reactComposition } from "../../sdk/react/composition.mjs";
import { environment } from "../../sdk/react/runtime.mjs";

// El player.js de un paquete también se puede renderizar en un servidor (sdk/job.mjs): ahí no hay página.
if (globalThis.document) Object.assign(environment, { isRendering: false, isPlayer: true });

/** Entrada para una composición como las que da getCompositions(): { id, component, width, height, fps, durationInFrames... }. */
export const reactEntry = (info) => ({
  id: info.id,
  width: info.width,
  height: info.height,
  fps: info.fps,
  durationInFrames: info.durationInFrames,
  async open({ props = {}, ...help }) {
    let own = { ...info };
    if (info.calculateMetadata) {
      const all = { ...info.defaultProps, ...props };
      const meta = (await info.calculateMetadata({ defaultProps: info.defaultProps, props: all, abortSignal: new AbortController().signal, compositionId: info.id })) ?? {};
      own = { ...own, ...Object.fromEntries(Object.entries(meta).filter(([k, v]) => v != null && k !== "props")) };
      props = meta.props ?? props;
    }
    return reactComposition(own, { ...help, props });
  },
});
