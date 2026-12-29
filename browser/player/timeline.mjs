// Las cuentas del reloj del reproductor, sin nada del navegador: qué fotograma toca y en qué instante se ve cada uno.

/**
 * Fotograma que toca `step` fotogramas después de empezar en `start`, entre `first` y `last` (incluidos): { frame, turn }, con las
 * vueltas que ha dado el bucle, o null si ya se ha acabado.
 */
export function frameAfter(step, { start, first, last, loop }) {
  const at = start + step;
  if (at <= last) return { frame: at, turn: 0 };
  if (!loop) return null;
  const length = last - first + 1;
  const over = at - last - 1;
  return { frame: first + (over % length), turn: 1 + Math.floor(over / length) };
}

/**
 * Un reloj en segundos que sigue a otro más fiable pero a saltos (el del sonido) sin temblar: avanza con `now()` y corrige la
 * diferencia poco a poco, o de golpe si es grande.
 */
export class Clock {
  constructor(now = () => performance.now() / 1000) {
    this.now = now;
    this.offset = -now();
  }

  /** `reference`: el instante del otro reloj, o null si no hay. */
  time(reference = null) {
    const own = this.now() + this.offset;
    if (reference == null) return own;
    const drift = reference - own;
    this.offset += Math.abs(drift) > 0.05 ? drift : drift * 0.02;
    return this.now() + this.offset;
  }
}

/** Tamaño en px de dispositivo de un vídeo de width x height que cabe en una caja de CSS, y su escala. */
export function fitSize({ width, height }, box, { ratio = 1, max = 8192 } = {}) {
  const wanted = Math.min((box.width * ratio) / width, (box.height * ratio) / height);
  const scale = Math.min(wanted > 0 ? wanted : 1, max / Math.max(width, height));
  const w = Math.max(1, Math.round(width * scale));
  return { width: w, height: Math.max(1, Math.round((height * w) / width)), scale: w / width };
}

/** Segundos como 0:07 o 1:02:03. */
export function clockText(seconds) {
  const s = Math.max(0, Math.floor(seconds));
  const two = (v) => String(v).padStart(2, "0");
  return s >= 3600 ? `${Math.floor(s / 3600)}:${two(Math.floor(s / 60) % 60)}:${two(s % 60)}` : `${Math.floor(s / 60)}:${two(s % 60)}`;
}
