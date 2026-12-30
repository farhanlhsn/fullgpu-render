// Una línea de tiempo (pistas de planos, ver timeline-clips.mjs) -> el XML de Final Cut Pro 7 ("xmeml"), que abren Premiere Pro y DaVinci
// Resolve. Aquí no se lee ni se escribe nada: los tiempos van en fotogramas de la secuencia y los archivos traen ya lo que dicen de sí mismos.

const TICKS = 254016000000; // de Premiere, por segundo
const NTSC = 1000 / 1001;

/** Fotogramas por segundo como los cuenta el formato: { timebase, ntsc }; null si no son enteros ni una tasa de televisión. */
export function rateOf(fps) {
  const timebase = Math.round(fps);
  if (Math.abs(fps - timebase) < 1e-4) return { timebase, ntsc: false };
  const above = Math.round(fps / NTSC);
  return Math.abs(fps - above * NTSC) < 2e-3 ? { timebase: above, ntsc: true } : null;
}

/** Los fotogramas por segundo exactos: 29.97 son 30000/1001. */
const exact = ({ timebase, ntsc }) => (ntsc ? timebase * NTSC : timebase);

const escape = (v) => String(v).replace(/[<>&"]/g, (c) => ({ "<": "&lt;", ">": "&gt;", "&": "&amp;", '"': "&quot;" })[c]).replace(/[^\t\n\r\x20-\uD7FF\uE000-\uFFFD\u{10000}-\u{10FFFF}]/gu, "");
/** <name>lo de dentro</name>: un valor, o los elementos de una lista (los que son null no cuentan). */
const el = (name, inner, attrs = {}) => {
  const head = `${name}${Object.entries(attrs).filter(([, v]) => v != null).map(([k, v]) => ` ${k}="${escape(v)}"`).join("")}`;
  if (inner == null) return `<${head}/>`;
  if (!Array.isArray(inner)) return `<${head}>${typeof inner === "boolean" ? (inner ? "TRUE" : "FALSE") : escape(inner)}</${name}>`;
  const lines = inner.flat(Infinity).filter((v) => v != null && v !== false);
  return `<${head}>\n${lines.join("\n").replace(/^/gm, "\t")}\n</${name}>`;
};
const number = (v) => String(Math.round(v * 1e6) / 1e6 || 0);

const rateTag = (fps) => {
  const { timebase, ntsc } = rateOf(fps) ?? { timebase: Math.max(1, Math.round(fps)), ntsc: false };
  return el("rate", [el("timebase", timebase), el("ntsc", ntsc)]);
};

/** Una ruta absoluta como la pide el formato. Las de Windows llevan delante su letra. */
export const pathUrl = (path) => `file://localhost/${path.replace(/\\/g, "/").replace(/^\/+/, "").split("/").map((p, i) => (i === 0 && /^[a-z]:$/i.test(p) ? p : encodeURIComponent(p).replace(/%26/g, "&"))).join("/")}`;

/** <timecode> de un archivo que empieza en `at` ("01:00:00:00"; con `;`, el que se salta números para seguir al reloj). */
function timecode(at, fps) {
  const { timebase, ntsc } = rateOf(fps) ?? { timebase: Math.round(fps), ntsc: false };
  const drop = ntsc && /[;.]/.test(at);
  const [h, m, s, f] = at.split(/[:;.]/).map(Number);
  const minutes = h * 60 + m;
  const skipped = drop ? (timebase / 15) * (minutes - Math.floor(minutes / 10)) : 0;
  return el("timecode", [rateTag(fps), el("string", at), el("frame", (minutes * 60 + s) * timebase + f - skipped), el("displayformat", drop ? "DF" : "NDF")]);
}

/** Si un valor de un plano son keyframes ([[fotograma, valor], ...]) y no un valor fijo. */
export const isKeyed = (v) => Array.isArray(v) && Array.isArray(v[0]);

/** Una secuencia: { name, width, height, fps, frames, video: [[plano]], audio: [[sonido]] }, con las pistas de abajo arriba. -> el XML. */
export function xmeml({ name, width, height, fps, frames, video, audio }) {
  const rate = rateOf(fps);
  if (!rate) throw new Error(`editors do not have ${fps} frames per second: use a whole number, or 23.976, 29.97 or 59.94`);
  const speed = exact(rate);
  const files = new Map(); // archivo -> su id
  const ids = new Map(); // plano -> los ids de sus <clipitem>, con su sitio
  let count = 0;

  const look = (w, h, own = fps) => el("samplecharacteristics", [rateTag(own), el("width", w), el("height", h), el("anamorphic", false), el("pixelaspectratio", "square"), el("fielddominance", "none")]);

  const masters = new Map();
  const master = ({ path }) => masters.get(path) ?? (masters.set(path, `masterclip-${masters.size + 1}`), masters.get(path));

  /** El archivo de un plano: entero la primera vez, y luego solo su id. */
  const fileTag = (media) => {
    const known = files.get(media.path);
    if (known) return el("file", null, { id: known });
    const id = `file-${files.size + 1}`;
    files.set(media.path, id);
    // Una imagen dura lo que la secuencia: sin decirlo, Premiere le da horas.
    const own = media.fps ?? fps;
    const length = media.still ? frames : Math.max(1, Math.round(media.seconds * exact(rateOf(own) ?? { timebase: own })));
    return el("file", [
      el("name", media.name),
      el("pathurl", pathUrl(media.path)),
      rateTag(own),
      el("duration", length),
      media.timecode && timecode(media.timecode, own),
      el("media", [
        media.w && el("video", [el("duration", length), look(media.w, media.h, own)]),
        media.channels > 0 && el("audio", [el("samplecharacteristics", [el("depth", 16), el("samplerate", media.sampleRate ?? 48000)]), el("channelcount", media.channels)]),
      ]),
    ], { id });
  };

  const animated = (c, start) => {
    /** Un parámetro: `to(valor)` da lo que se escribe. */
    const parameter = (id, label, value, to, limits = []) => el("parameter", [
      el("parameterid", id),
      el("name", label),
      limits.length > 0 && el("valuemin", limits[0]),
      limits.length > 0 && el("valuemax", limits[1]),
      el("value", to(isKeyed(value) ? value[0][1] : value)),
      isKeyed(value) && value.map(([f, v]) => el("keyframe", [el("when", start + f - c.from), el("value", to(v))])),
    ], { authoringApp: "PremierePro" });
    return parameter;
  };
  const filter = (label, id, type, parameters, mediatype = "video", category = type) =>
    el("filter", [el("effect", [el("name", label), el("effectid", id), el("effectcategory", category), el("effecttype", type), el("mediatype", mediatype), ...parameters])]);

  const SIDES = ["left", "top", "right", "bottom"];
  const still = (v, normal, eps = 1e-6) => !isKeyed(v) && [v].flat().every((x) => Math.abs(x - normal) < eps);

  function filters(c, start) {
    const p = animated(c, start);
    const { scale = 1, rotation = 0, center = [0, 0], crop, opacity = 1, media } = c;
    const out = [];
    const cut = crop ? SIDES.map((side, i) => [side, isKeyed(crop) ? crop.map(([f, v]) => [f, v[i]]) : crop[i]]) : [];
    const percent = (v) => number(v * 100);
    if (c.rate !== 1 && !media.still) {
      out.push(filter("Time Remap", "timeremap", "motion", [
        p("variablespeed", "variablespeed", 0, number, [0, 1]),
        p("speed", "speed", c.rate, percent, [-100000, 100000]),
        el("parameter", [el("parameterid", "reverse"), el("name", "reverse"), el("value", false)]),
        el("parameter", [el("parameterid", "frameblending"), el("name", "frameblending"), el("value", false)]),
      ]));
    }
    if (!still(scale, 1) || !still(rotation, 0) || !still(center, 0) || crop) {
      out.push(filter("Basic Motion", "basic", "motion", [
        p("scale", "Scale", scale, percent, [0, 1000]),
        p("rotation", "Rotation", rotation, number, [-8640, 8640]),
        // La parte del tamaño del vídeo (sin ampliar) que se aparta del centro.
        p("center", "Center", center, ([x, y]) => [el("horiz", number(x / media.w)), el("vert", number(y / media.h))]),
        el("parameter", [el("parameterid", "centerOffset"), el("name", "Anchor Point"), el("value", [el("horiz", 0), el("vert", 0)])]),
        ...cut.map(([side, v]) => p(`${side}crop`, `Crop ${side[0].toUpperCase()}${side.slice(1)}`, v, percent, [0, 100])),
      ]));
    }
    if (crop) out.push(filter("Crop", "crop", "motion", cut.map(([side, v]) => p(side, side, v, percent, [0, 100]))));
    if (!still(opacity, 1)) out.push(filter("Opacity", "opacity", "motion", [p("opacity", "opacity", opacity, percent, [0, 100])]));
    return out;
  }

  /** Lo que tienen todos: { start, tags }, con el sitio en la línea de tiempo y el trozo del archivo. */
  const placed = (c, { before, after } = {}) => {
    const { media, from, to } = c;
    const still = media.still === true;
    // A otra velocidad, la entrada y la salida se cuentan en fotogramas ya acelerados; los ticks, en el tiempo del archivo.
    const rate = still ? 1 : c.rate;
    const start = still ? 0 : Math.round((c.start / rate) * speed + 1e-4);
    const ticks = (s) => String(Math.round(s * TICKS));
    return {
      start,
      tags: [
        el("name", c.name),
        el("enabled", true),
        el("duration", still ? frames : Math.max(start + to - from, Math.round((media.seconds / rate) * speed))),
        rateTag(fps),
        // Quien entra o sale con una transición no dice dónde: lo dice ella.
        el("start", before ? -1 : from),
        el("end", after ? -1 : to),
        el("in", start),
        el("out", start + to - from),
        !still && el("pproTicksIn", ticks(c.start)),
        !still && el("pproTicksOut", ticks(c.start + ((to - from) / speed) * rate)),
      ],
    };
  };

  /** Los que van juntos: la imagen de un plano y sus canales de sonido. */
  const links = (c) => {
    const all = ids.get(c);
    return all.length > 1 && all.map((l) => el("link", [el("linkclipref", l.id), el("mediatype", l.type), el("trackindex", l.track), el("clipindex", l.index), el("groupindex", 1)]));
  };

  // Los ids se reparten antes de escribir, porque unos nombran a otros.
  const place = (c, type, track, index, owner = c) => {
    if (!ids.has(owner)) ids.set(owner, []);
    const own = { id: `clipitem-${++count}`, type, track, index };
    ids.get(owner).push(own);
    return own.id;
  };
  const pictures = video.map((track, t) => track.map((c, i) => ({ c, id: place(c, "video", t + 1, i + 1) })));
  const channels = [];
  for (const track of audio) {
    const sides = Math.max(...track.map((c) => Math.min(2, c.media.channels)));
    for (let side = 0; side < sides; side++) {
      const t = channels.length + 1;
      channels.push({ side, sides, items: track.map((c, i) => ({ c, id: place(c, "audio", t, i + 1, c.linked ?? c) })) });
    }
  }

  const transition = (c) => el("transitionitem", [
    rateTag(fps),
    el("start", c.from),
    el("end", c.from + c.dissolve),
    el("alignment", "center"),
    el("effect", [el("name", "Cross Dissolve"), el("effectid", "Cross Dissolve"), el("effectcategory", "Dissolve"), el("effecttype", "transition"), el("mediatype", "video"), el("wipecode", 0), el("wipeaccuracy", 100), el("startratio", 0), el("endratio", 1), el("reverse", false)]),
  ]);

  const videoTracks = pictures.map((track) => el("track", [
    ...track.map(({ c, id }, i) => {
      const { start, tags } = placed(c, { before: c.dissolve, after: track[i + 1]?.c.dissolve });
      return [
        c.dissolve && transition(c),
        el("clipitem", [
          el("masterclipid", master(c.media)),
          ...tags,
          c.media.still && el("stillframe", true),
          c.media.alpha && el("alphatype", "straight"),
          el("pixelaspectratio", "square"),
          el("anamorphic", false),
          fileTag(c.media),
          el("sourcetrack", [el("mediatype", "video"), el("trackindex", 1)]),
          ...filters(c, start),
          links(c),
          c.note && el("comments", [el("mastercomment1", c.note)]),
        ], { id }),
      ];
    }),
    el("enabled", true),
    el("locked", false),
  ]));

  const audioTracks = channels.map(({ side, sides, items }) => el("track", [
    ...items.map(({ c, id }) => {
      const { start, tags } = placed(c);
      const p = animated(c, start);
      return el("clipitem", [
        el("masterclipid", master(c.media)),
        ...tags,
        fileTag(c.media),
        el("sourcetrack", [el("mediatype", "audio"), el("trackindex", side + 1)]),
        !still(c.volume ?? 1, 1) && filter("Audio Levels", "audiolevels", "audiolevels", [p("level", "Level", c.volume, number, [0, 3.98109])], "audio"),
        links(c.linked ?? c),
      ], { id, premiereChannelType: sides === 2 ? "stereo" : "mono" });
    }),
    el("enabled", true),
    el("locked", false),
    el("outputchannelindex", side + 1),
  ], { currentExplodedTrackIndex: side, totalExplodedTrackCount: sides, premiereTrackType: sides === 2 ? "Stereo" : "Mono" }));

  const group = (index) => el("group", [el("index", index), el("numchannels", 1), el("downmix", 0), el("channel", [el("index", index)])]);
  const body = el("sequence", [
    el("name", name),
    el("duration", frames),
    rateTag(fps),
    timecode("00:00:00:00", fps),
    el("media", [
      el("video", [el("format", [look(width, height)]), ...videoTracks]),
      el("audio", [
        el("numOutputChannels", 2),
        el("format", [el("samplecharacteristics", [el("depth", 16), el("samplerate", 48000)])]),
        el("outputs", [group(1), group(2)]),
        ...audioTracks,
      ]),
    ]),
  ], { id: "sequence-1", explodedTracks: "true" });
  return `<?xml version="1.0" encoding="UTF-8"?>\n<!DOCTYPE xmeml>\n${el("xmeml", [body], { version: "4" })}\n`;
}
