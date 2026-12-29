// Sustituto de `@remotion/media`: Video y Audio con trimBefore/trimAfter, evaluados por el runtime propio. A diferencia de los de
// `remotion`, al cambiar la velocidad cambia el tono salvo con preservePitch, y llevan props de tiempo (from, durationInFrames...).
// Un fotograma de la fuente ya se ve un milisegundo antes de empezar (`slack`), así que un vídeo de 29,97 fps no va uno por detrás.
import { warn } from "./env.mjs";
import { createElement as h } from "./runtime.mjs";
import { media, timed } from "./remotion.mjs";

const OWN = ["trimBefore", "playbackRate", "loop", "loopBehavior"]; // los entiende media()
const Media = ({ tag, ...props }) => media(tag, { preservePitch: false, slack: 0.001, ...props });
const component = (tag, name) => (props) =>
  timed(
    props,
    ({ style, effects, effectsOutputSize, ...rest }, crop) => {
      if (effects?.length) warn(`effects on <${name}> are not supported yet: it is drawn without them`);
      return h(Media, { ...rest, tag, ...((style || crop) && { style: { ...style, ...crop?.(style) } }) });
    },
    OWN,
  );

export const Video = component("video", "Video");
export const Audio = component("audio", "Audio");
