// Ver el color y la claridad de un vídeo o de una imagen en gráficas y en números: `fullgpu scopes`. El motor da los fotogramas con los colores
// con los que se renderizan, y las cuentas y los dibujos son los del panel del Studio (studio/ui/scope.js).
import { mkdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, extname, join, resolve } from "node:path";
import { still } from "./api.mjs";
import { command, optionOf } from "./command.mjs";
import { bitmap, composition, group, image, rect, text } from "./compose.mjs";
import { open, shown } from "./match.mjs";
import { decodePng } from "./pages.mjs";
import { SCOPES, countOf, draw, levelsOf, marksOf } from "./studio/ui/scope.js";
import { temporaryFolder } from "./temp.mjs";

export const USAGE = `Usage: fullgpu scopes <video | image> [scopes.png] [options]

Measures the light and the color of a video or an image, to know if it is too dark, burnt or tinted without trusting the screen.
It prints the numbers and, with a second file (.png, .jpg or .webp), makes a picture with the frame and four graphs:

  Waveform      how bright each part of the frame is, from left to right. 0 is black and 100 is white
  Parade        the same for red, green and blue. In something grey or white the three have the same height
  Vectorscope   which colors there are, and how strong: grey is the middle. The boxes are the color bars at 75 %, and the
                slanted line, the tone of the skin of anybody
  Histogram     how much there is of each level

Options:
  --at <s>[,<s>...]     the seconds to look at (12, or 2,8,15). Default: the middle of the video
  --json                print one JSON object on stdout ({ "ok": true|false, ... })

HDR videos are measured as they are rendered: as SDR.`;

const PICTURES = [".png", ".jpg", ".jpeg", ".webp"];
const TIMES = "must be seconds, such as 12 or [2, 8, 15]";
const isTime = (v) => typeof v === "number" && v >= 0 && v < Infinity;
const mediaRoot = "/"; // las rutas ya son absolutas
const even = (v) => Math.max(2, 2 * Math.round(v / 2));

// La imagen con todo: arriba el fotograma y la forma de onda; abajo los canales, el vectorscopio y el histograma.
const PAGE = { pad: 24, title: 34, wide: 840, tall: 440 };
const WIDTH = 2 * PAGE.wide + 3 * PAGE.pad;
const ROW = 2 * (PAGE.tall + PAGE.title) + 2 * PAGE.pad;
const NAMES = { waveform: "Waveform", parade: "Parade", vectorscope: "Vectorscope", histogram: "Histogram" };
const LINE = "rgba(255, 255, 255, 0.22)";
const DIM = "#9a9eab";

function boxes() {
  const { pad, title, wide, tall } = PAGE;
  const [right, below] = [2 * pad + wide, title + tall + pad + title];
  return {
    frame: { x: pad, y: title, width: wide, height: tall },
    waveform: { x: right, y: title, width: wide, height: tall },
    parade: { x: pad, y: below, width: wide, height: tall },
    vectorscope: { x: right, y: below, width: tall, height: tall },
    histogram: { x: right + tall + pad, y: below, width: wide - tall - pad, height: tall },
  };
}

/** Un letrero. El motor deja 8 px a la izquierda de los que no van centrados. */
const name = ({ x, align, ...t }) => text({ size: 13, color: DIM, ...t, x: align === "left" ? x - 8 : x, align });

/** Un scope en su caja, con sus marcas. */
function panel(kind, counts, { x, y, width, height }) {
  const { data, width: pixelWidth, height: pixelHeight } = draw(kind, counts);
  const { lines, labels, boxes: targets } = marksOf(kind);
  return group({ x, y }, [
    bitmap({ data, x: 0, y: 0, width, height, pixelWidth, pixelHeight, radius: 4 }),
    ...lines.map(([a, b, c, d]) => {
      const [dx, dy] = [(c - a) * width, (d - b) * height];
      return group({ x: a * width, y: b * height, rotate: (Math.atan2(dy, dx) * 180) / Math.PI }, rect({ x: 0, y: -0.5, width: Math.hypot(dx, dy), height: 1, color: LINE }));
    }),
    ...targets.map((b) => rect({ x: (b.x - b.size / 2) * width, y: (b.y - b.size / 2) * height, width: b.size * width, height: b.size * height, color: "transparent", border: { width: 1, color: "rgba(255, 255, 255, 0.5)" } })),
    ...targets.map((b) => name({ text: b.text, x: b.x * width, y: (b.y + (b.y < 0.5 ? -1 : 1) * (b.size / 2 + 0.025)) * height })),
    ...labels.map((l) => (kind === "histogram"
      ? name({ text: l.text, x: Math.min(width - 11, Math.max(4, l.x * width)), y: height + 12, align: "center" })
      : name({ text: l.text, x: 6, y: Math.min(height - 9, Math.max(9, l.y * height - 9)), align: "left" }))),
    name({ text: NAMES[kind], x: 0, y: -17, size: 17, weight: 600, color: "#e9eaee", align: "left" }),
  ]);
}

/** La imagen con el fotograma y los scopes de cada momento, uno debajo de otro. */
async function picture(source, looks, out, signal) {
  const comp = composition({ id: "scopes", width: WIDTH, height: looks.length * ROW, fps: 30, durationInFrames: 1, background: "#17181c" }, () => looks.map(({ file, at, counts }, i) => {
    const { frame, ...rest } = boxes();
    return group({ x: 0, y: i * ROW }, [
      image({ src: file, ...frame, fit: "contain" }),
      name({ text: source.isVideo ? `${source.name}, ${at} s` : source.name, x: frame.x, y: frame.y - 17, size: 17, weight: 600, color: "#e9eaee", align: "left" }),
      ...SCOPES.map((kind) => panel(kind, counts, rest[kind])),
    ]);
  }));
  mkdirSync(dirname(resolve(out)), { recursive: true });
  return still({ composition: comp, out, frame: 0, mediaRoot, overwrite: true, signal });
}

/**
 * Los scopes de un vídeo o de una imagen (`input`). `at`: el segundo que se mira, o varios; por defecto, el de en medio. `out`: imagen donde
 * dibujarlos. Da { looks, seconds, warnings }: de cada momento, `at` y los números de levelsOf(), de 0 a 100.
 */
export async function scopes({ input, at, out, signal } = {}) {
  signal?.throwIfAborted();
  const began = performance.now();
  if (!input) throw new Error("scopes() needs an input: the path of a video or an image");
  if (at != null && !([at].flat().length && [at].flat().every(isTime))) throw new Error(`at ${TIMES} (got ${JSON.stringify(at)})`);
  const source = open(input);
  const times = !source.isVideo ? [0] : at != null ? [at].flat().map((t) => open(input, t).times[0]) : [Math.round(500 * (Number.isFinite(source.duration) ? source.duration : 0)) / 1000];
  const folder = temporaryFolder("fullgpu-scopes-", tmpdir());
  try {
    // A su tamaño: al encogerla se perderían los brillos pequeños.
    const small = Math.min(1, 3840 / Math.max(source.width, source.height));
    const [width, height] = [source.width, source.height].map((v) => even(v * small));
    const comp = composition({ id: "scopes", width, height, fps: 30, durationInFrames: times.length }, ({ frame }) => shown(source, times[frame], { width, height, fit: "fill" }));
    const { files, warnings } = await still({ composition: comp, out: join(folder.path, "look.png"), frame: times.map((_, i) => i), mediaRoot, overwrite: true, signal });
    const looks = [];
    for (const [i, file] of files.entries()) {
      const { data } = await decodePng(readFileSync(file), width, height);
      looks.push({ at: times[i], file, counts: countOf(data, width, height) });
    }
    const said = new Set(warnings);
    if (out) (await picture({ ...source, name: input.split(/[\\/]/).at(-1) }, looks, out, signal)).warnings.forEach((w) => said.add(w));
    return { looks: looks.map(({ at, counts }) => ({ at, ...levelsOf(counts) })), seconds: Math.round(performance.now() - began) / 1000, warnings: [...said] };
  } finally {
    folder.remove();
  }
}

export function parseScopesArgs(argv) {
  const files = [];
  const args = {};
  for (let i = 0; i < argv.length; i++) {
    const [name, inline] = optionOf(argv[i]);
    if (name === "--help" || name === "-h") return { help: true };
    if (name === "--json") args.json = true;
    else if (name === "--at") {
      const value = inline ?? argv[++i] ?? "";
      const at = value.split(",").map((v) => (/^\s*\d+(\.\d+)?\s*$/.test(v) ? Number(v) : NaN));
      if (!at.every(isTime)) throw new Error(`--at must be seconds, such as 12 or 2,8,15 (got ${value || "nothing"})`);
      args.at = at;
    } else if (name.startsWith("--")) throw new Error(`Unknown option: ${name}`);
    else files.push(argv[i]);
  }
  const [input, out, more] = files;
  if (!input) throw new Error("scopes needs a video or an image");
  if (more) throw new Error(`${more}: scopes writes only one picture`);
  if (out != null && !PICTURES.includes(extname(out).toLowerCase())) throw new Error(`${out}: the picture must be a .png, .jpg or .webp file`);
  if (out != null && resolve(input) === resolve(out)) throw new Error(`${out}: the input and the output are the same file`);
  return { input, ...(out != null && { out }), ...args };
}

/** Lo que se cuenta de un momento. */
function said(name, { at, luma, red, green, blue, clipped, crushed, saturation }) {
  const rgb = [["red", red], ["green", green], ["blue", blue]].map(([k, v]) => `${k} ${v.black}-${v.middle}-${v.white}`).join(", ");
  return [
    `${name}${at == null ? "" : ` at ${at} s`}: from ${luma.black} % (the darkest 1 %) to ${luma.white} % (the brightest 1 %), ${luma.middle} % in the middle`,
    `  ${clipped} % of the picture is pure white and ${crushed} % pure black; saturation ${saturation} %`,
    `  dark-middle-bright: ${rgb}`,
  ];
}

/** Orden de la CLI: `argv` es lo que va detrás de `scopes`. Devuelve el código de salida. */
export const main = (argv) => command(argv, {
  name: "scopes", usage: USAGE, doing: "measuring", parse: parseScopesArgs,
  async run({ input, out, at }, { signal }) {
    const found = await scopes({ input, out, at, signal });
    const video = open(input).isVideo;
    return { files: out ? [out] : [], ...found, lines: [...(out ? [`${out}: the graphs`] : []), ...found.looks.flatMap((l) => said(input, video ? l : { ...l, at: null }))] };
  },
});
