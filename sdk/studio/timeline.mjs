// Pistas de la línea de tiempo del Studio. Cada fotograma que se evalúa va apuntando las secuencias, vídeos y audios que
// encuentra: lo que hay dentro de una secuencia solo se sabe al evaluar un fotograma en el que se ve.

/** Nombre de un tramo sin `name`: el del componente que lleva dentro, si es uno solo. */
export function childName(children) {
  const type = children?.type;
  const inner = type?.type ?? type?.render ?? type; // memo y forwardRef
  return typeof inner === "function" ? inner.displayName || inner.name || null : null;
}

/** Lista de pistas de una composición de `duration` fotogramas. `root` es la función que apunta las de fuera (ver `note`). */
export function tracks(duration) {
  const found = new Map();
  let changed = false;

  /**
   * Función que apunta un tramo dentro de `parent`: { kind, name, from, to, src?, hidden? } en fotogramas de la composición. Devuelve la
   * que apunta lo que lleva dentro.
   */
  const note = (parent) => (t) => {
    if (t.hidden) return note(parent);
    const from = Math.max(0, t.from);
    const to = Math.min(duration, t.to);
    if (!(to > from)) return note(parent);
    const id = `${parent?.id ?? ""}/${t.kind}:${t.name}@${round(t.from)}+${round(t.to - t.from)}`;
    let own = found.get(id);
    if (!own) {
      own = { id, parent: parent?.id ?? null, depth: parent ? parent.depth + 1 : 0, kind: t.kind, name: t.name, from: round(from), duration: round(to - from), ...(t.src && { src: t.src }) };
      found.set(id, own);
      changed = true;
    }
    return note(own);
  };

  return {
    root: note(null),
    /** Todas, cada una detrás de la que la contiene y por orden de entrada. */
    all() {
      const inside = Map.groupBy([...found.values()], (t) => t.parent);
      const walk = (id) => (inside.get(id) ?? []).toSorted((a, b) => a.from - b.from).flatMap((t) => [t, ...walk(t.id)]);
      return walk(null);
    },
    /** Primeros fotogramas de las secuencias. */
    starts: () => [...new Set([...found.values()].filter((t) => t.kind === "sequence").map((t) => Math.ceil(t.from)))].filter((f) => f > 0 && f < duration).sort((a, b) => a - b),
    /** Si hay alguna nueva desde la última vez que se preguntó. */
    news() {
      const was = changed;
      changed = false;
      return was;
    },
  };
}

const round = (v) => Math.round(v * 100) / 100;

/** Apunta los tramos del árbol de un fotograma de una composición del SDK. */
export function sdkTracks(node, { frame, fps, track, start = 0, end = Infinity }) {
  if (Array.isArray(node)) {
    for (const n of node) sdkTracks(n, { frame, fps, track, start, end });
  } else if (node?.type === "group") sdkTracks([node.children, node.matte?.by ?? node.matte], { frame, fps, track, start, end });
  else if (node?.type === "sequence") {
    const from = start + node.from;
    const to = Math.min(end, from + node.durationInFrames);
    const inner = track({ kind: "sequence", name: node.name ?? "Sequence", from, to });
    const local = frame - node.from;
    if (local >= 0 && local < node.durationInFrames) sdkTracks(node.render(local), { frame: local, fps, track: inner, start: from, end: to });
  } else if (node?.type === "video" || node?.type === "audio") {
    const from = start + (node.from ?? 0);
    const length = node.type === "audio" ? (node.durationInSeconds ?? Infinity) * fps : (node.durationInFrames ?? Infinity);
    track({ kind: node.type, name: node.src.split("/").pop(), src: node.src, from, to: Math.min(end, from + length) });
  }
}
