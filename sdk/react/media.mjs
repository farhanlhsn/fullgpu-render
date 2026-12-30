// Sustituto de `@remotion/media`: Video y Audio con trimBefore/trimAfter, evaluados por el runtime propio. A diferencia de los de
// `remotion`, al cambiar la velocidad cambia el tono salvo con preservePitch, y llevan props de tiempo (from, durationInFrames...).
// Un fotograma de la fuente ya se ve un milisegundo antes de empezar (`slack`), así que un vídeo de 29,97 fps no va uno por detrás.
import { activeEffects, EffectImage, EffectVideo } from "./effect-chain.mjs";
import { createElement as h, Fragment, passThrough } from "./runtime.mjs";
import { media, tapped, timed, timeline } from "./remotion.mjs";
import { warn } from "./env.mjs";
import { soundProps } from "../sound.mjs";

const OWN = ["trimBefore", "playbackRate", "loop", "loopBehavior"]; // los entiende media()
const Media = ({ tag, effects, effectsOutputSize, stabilize, reframe, ...props }) => {
  const treated = activeEffects(effects).length > 0;
  for (const [name, on] of Object.entries({ stabilize, reframe })) {
    if (on && treated) warn(`${name} does nothing in a <Video> with effects: put the effects on a video that fullgpu ${name} has already written`);
  }
  const el = media(tag, { preservePitch: false, slack: 0.001, ...props, ...(!treated && { ...(stabilize && { stabilize }), ...(reframe && { reframe }) }) });
  if (!treated) return tapped(el);
  if (el?.type !== "video") return el && h(EffectImage, { ...el.props, fit: "contain", effects, effectsOutputSize }); // congelado: es una imagen
  // La imagen pasa por sus efectos y el sonido sigue igual.
  const { __media, src, ...rest } = el.props;
  const { now, config } = timeline();
  const shown = h(EffectVideo, { ...rest, src, media: __media, now, fps: config.fps, effects, effectsOutputSize });
  return h(Fragment, null, h("audio", { ...soundProps(rest), src, __media }), tapped(shown));
};
const component = (tag) => (props) =>
  timed(
    props,
    ({ style, effects, effectsOutputSize, ...rest }, crop) => {
      const { name, showInTimeline } = props; // para media(): timed() los quita
      return h(Media, { ...rest, name, showInTimeline, ...(tag === "video" && { effects, effectsOutputSize }), tag, ...((style || crop) && { style: { ...style, ...crop?.(style) } }) });
    },
    OWN,
    { showInTimeline: false }, // ya se apunta el propio vídeo
  );

export const Video = component("video");
export const Audio = component("audio");
passThrough(Media, Video, Audio);
