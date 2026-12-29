// Sustituto de `@remotion/media`: Video y Audio con trimBefore/trimAfter, evaluados por el runtime propio. A diferencia de los de
// `remotion`, al cambiar la velocidad cambia el tono salvo con preservePitch.
import { media } from "./remotion.mjs";
import { passThrough } from "./runtime.mjs";

export const Video = (props) => media("video", { preservePitch: false, ...props });
export const Audio = (props) => media("audio", { preservePitch: false, ...props });
passThrough(Video, Audio);
