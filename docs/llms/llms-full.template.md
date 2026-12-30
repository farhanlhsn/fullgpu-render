# fullgpu-render {{VERSION}}: complete reference for LLMs and coding agents

> Generated from docs/llms/llms-full.template.md and the source code by `npm run llms`. Do not edit docs/llms-full.txt by hand.

fullgpu-render renders programmatic videos entirely on an NVIDIA GPU: clips are decoded with NVDEC, every frame is
composited with wgpu (WGSL shaders) and encoded with NVENC. There is no headless browser. You describe a video in one
of two ways:

1. **SDK composition** (`.mjs`): a function from frame number to a list of nodes (`rect`, `text`, `image`, `svg`,
   `video`, `audio`, `group`, `sequence`). Smallest surface, every feature of the engine.
2. **Remotion project** (`.tsx`, `.jsx`, `.ts`, `.js`): the same entry file `npx remotion render` uses. React components
   are evaluated per frame by an own runtime and laid out with flexbox; a subset of HTML/CSS is supported (listed below).

Requirements: an NVIDIA GPU on Windows or Linux x64, `ffmpeg` with `h264_nvenc` and CUDA on the PATH, Node 22+.
`npx fullgpu doctor` checks all of it. The native engine downloads on first use (no Rust needed). If it cannot be
downloaded (no network, or a version without published binaries), set `FULLGPU_BIN` to an engine binary. An engine older than
the CLI is not used, and the error says how to get the right one.

## Install

```bash
npm install --allow-git=root {{REPOSITORY}}#v{{VERSION}}
npx fullgpu doctor
```

npm 12 installs from GitHub only when asked (`EALLOWGIT`): for later installs, `npm ci` included, put `allow-git=root` in the project's `.npmrc`.
npm may warn that esbuild's install script is not allowed (`allow-scripts`). It is harmless: esbuild works without
it. A Remotion entry needs no `package.json`, `react`, `remotion` or `tsconfig` of its own; those imports are provided.

## CLI

```
{{CLI_USAGE}}
```

### Progress (`--progress`)

The commands that take more than a few seconds (`render`, `still`, `transcribe`, `speak`, `scenes`, `stabilize`, `reframe`, `track` and `timeline`) say how far they are on stderr. With `--json` each line is an object, `{ "progress": { stage, progress, ... } }`, where `progress` goes from 0 to 1 (`render` adds `renderedFrames`,
`totalFrames`, `fps` and `etaSeconds`).

### JSON output (`--json`)

Every command prints exactly one JSON object on stdout. Engine logs go to stderr.

- `ok: true` plus the result, or `ok: false` plus `error` (a sentence that says what to change).
- `render`: `{ ok, command, out, composition, codec, pixelFormat, frames, durationSeconds, width, height, fps, files, compileSeconds,
  renderFps, totalSeconds, warnings }`. `files` is the list of images of `--sequence`; `pixelFormat` is missing when there is no picture.
- `still`: `{ ok, command, composition, files: ["shot-0.png", ...], frames, width, height, warnings }`
- `compositions`: `{ ok, command, compositions: [{ id, width, height, fps, durationInFrames }] }`
- `check`: `{ ok, command, composition, frames, durationSeconds, maxDraws, missing, errors, warnings }`. `ok` is false when it would not
  render (media that is missing or cannot be read, missing font files); `warnings` are effects that will be skipped and videos that are slow to decode, cut
  short or shown with wrong colors. It reads the files but does not decode them, so damage in the middle of one is only seen by `render` and the Studio. `maxDraws` is only informative: there is no limit. If the engine is not
  available, `check` still runs with estimated text sizes and says so in a warning: line breaks may then differ.
- `transcribe` and `speak`: `{ ok, command, files, language, words, durationSeconds, seconds, warnings }`
- `captions`: `{ ok, command, files, captions, warnings }`, plus `kind` (`"cea608"` or `"teletext"`) and `page` with `--video`. In `render`, `captions: { count, kind, page }`
- `scenes`: `{ ok, command, files, count, fps, durationSeconds, seconds, warnings }`; without an output file, `scenes` (the list) instead of `files`
- `stabilize`: `{ ok, command, files, zoom, shake: { before, after }, frames, durationSeconds, seconds, warnings }`
- `reframe`: `{ ok, command, files, aspect, empty, apart, frames, durationSeconds, seconds, warnings }`, and `width` and `height` when it writes a video
- `scopes`: `{ ok, command, files, looks: [{ at, luma, red, green, blue, clipped, crushed, saturation }], seconds, warnings }`: see Measuring the light and the color
- `track`: `{ ok, command, files, faces, boxes: [{ name, start, end }], frames, durationSeconds, seconds, warnings }`: how many faces, and between which seconds each box was followed
- `timeline`: `{ ok, command, out, composition, width, height, fps, frames, clips: { videos, photos, layers, sounds }, files, seconds, warnings }`
- `doctor`: `{ ok, command, checks: [{ ok, label, fix, optional }] }`

Exit codes: 0 success, 1 failure (or `check` found errors), 2 wrong arguments, 130 cancelled (Ctrl-C leaves no half-written file).

## Output formats

The extension of the output chooses the format, and `--codec` changes it. Impossible combinations fail before rendering and say what is valid.

| Output | Codec | Drawn and encoded on |
|---|---|---|
| `.mp4`, `.mkv`, `.ts` | `h264` (default), `h265`, `av1` (not in `.ts`) | GPU |
| `.mov` | `prores` (default, profile `hq`), `dnxhr`, `h264`, `h265` | ProRes, DNxHR: CPU |
| `.mxf` | `dnxhr` (default, profile `hq`), `prores`, `h264` | DNxHR, ProRes: CPU |
| `.webm` | `vp8` (default), `vp9`, `av1` | VP8, VP9: CPU, slower |
| `.gif` | `gif` | CPU |
| `.mp3`, `.wav`, `.aac`, `.m4a` | only the sound | CPU |
| a folder, with `--sequence` | `png`, `jpeg` or `webp` images | CPU |

- **Quality.** NVENC formats use 8 Mbit/s unless you pass `--crf` or `--video-bitrate`. `--crf` takes the usual x264, x265 and SVT-AV1
  numbers (18 is close to lossless, 28 is small) and is translated to the NVENC setting that looks the same.
- **Transparency.** ProRes `4444`, PNG and WebP keep it. VP8, VP9 and GIF keep it if the SDK composition has `background: "transparent"`, or with
  `--pixel-format yuva420p` (`--image-format png` for a GIF). Everything else is painted over the background, or over black.
- **HDR.** `--hdr pq` (HDR10) or `--hdr hlg` (HLG, the one of phones and television) gives a 10-bit BT.2020 video, with `h265` (default), `av1`, `vp9`, `prores` or
  `dnxhr`. HDR videos in the composition keep their light and their colors instead of being converted to SDR, also through blurs, `grade`, opacity and transitions.
  Everything else keeps the brightness it has in SDR: white is at 203 nits (BT.2408). Light above 1000 nits is cut off in HLG. `--hdr-peak 4000` says how bright the
  screen was on which an HDR10 video was made (default 1000). Its MaxCLL and MaxFALL are left out, which means unknown. Images, GIF and H.264 cannot be HDR, and
  `mixBlendMode` other than `plus-lighter` and `screen` cuts HDR light off at white. The Studio, `still` and the web player show SDR.
- **For editing programs and broadcast.** DNxHR: `--dnxhr-profile lb`, `sq`, `hq` (default), `hqx` (10 bits, default with `--hdr`) or `444`; at least 256x120. MXF
  needs 23.976, 24, 25, 29.97, 30, 48, 50, 59.94, 60, 100, 119.88 or 120 fps, and its sound is PCM at 48 kHz. `--audio-codec pcm-24` gives 24-bit sound in `.mov`,
  `.mkv`, `.mp4` and `.wav`; it is the default of `.mxf` and `dnxhr`. Captions for television go in with `--captions`: see Captions for television.
- **Parts.** `--frames 60-119` renders those frames with their sound; `--frames 0-29,60-89` joins several. `--every-nth-frame 2` halves the
  frame rate. `--scale 2` doubles the size, with texts and SVG drawn at the larger size, not stretched. In React components texts and boxes
  sit on whole pixels of the output, as in Chrome, so a line height can change slightly between scales.
- **Loudness.** `--loudness -14` (LUFS, measured as in ITU-R BS.1770) sets how loud the whole mix is, with true peaks up to -1 dBTP: -14 for YouTube or Spotify,
  -16 for podcasts, -23 for European broadcast. The result says how loud it was and how loud it is now.
- `calculateMetadata` may return `defaultCodec`, `defaultPixelFormat`, `defaultProResProfile`, `defaultVideoImageFormat` and `defaultSampleRate`.
- Flags of Remotion that have no meaning here (`--gl`, `--concurrency`...) are accepted, so existing scripts keep working.

## Treating the sound

`audio()` and `video()` in the SDK, and every `<Audio>` and `<Video>` in React components, take these options. They apply in this order, before `volume`:

- `denoise: true` lowers steady background noise (hiss, a fan) by up to 12 dB; a number from 0 to 40 changes how much. It finds the noise in the quietest moments of the file.
- `loudness: -16` brings the whole file to that many LUFS, so that voices recorded at different levels match.
- `audioEffects`: a list, applied in order. Frequencies in Hz, gains and levels in dB, times in seconds; these are the defaults, and `frequency` and `gain` have none:
  - `{ type: "highpass", frequency: 80, q: 0.707 }` and `lowpass`: cut what is below or above.
  - `{ type: "peak", frequency: 3000, gain: 4, q: 1 }`, `lowshelf` and `highshelf` (`q: 0.707`): equalizer bands.
  - `{ type: "compressor", threshold: -24, ratio: 3, attack: 0.005, release: 0.15, knee: 6, makeup: 0 }`: evens out loud and quiet parts.
  - `{ type: "limiter", ceiling: -1, release: 0.1 }`: no true peak goes over the ceiling.
  - `{ type: "reverb", decay: 1.5, mix: 0.25, damping: 0.5, preDelay: 0.02 }`: a room. It keeps ringing after the clip ends, until the end of the video.
- `duck: true` lowers this sound while others play, and starts just before they do. `duck: { amount: 12, threshold: -40, attack: 0.2, hold: 0.4, release: 0.6, under: "voice.mp3" }`:
  `amount` dB while the others are over `threshold` dBFS; `hold` keeps it down in short pauses; `under` (a `src` or a list) says which sounds count,
  by default all that have no `duck`.

```tsx
<Audio src={staticFile("voice.mp3")} denoise loudness={-16} audioEffects={[{ type: "highpass", frequency: 80 }, { type: "compressor" }]} />
<Audio src={staticFile("music.mp3")} loop volume={0.6} duck />
```

They cannot change while a sound plays (`volume` can): the first values stay, with a warning. The turns of a `loop` go through the effects as one sound. With `--frames`, effects
start from silence on the first frame.

## Captions from a voice

```bash
npx fullgpu transcribe voice.mp4 public/captions.json captions.srt --language id --prompt "Lumia, Remotion"
```

It writes the words that are said in an audio or video file, with the time of each one. It runs Whisper large-v3-turbo on the GPU of this computer; nothing is
uploaded. The extension of each output chooses its format:

- `.json`: `[{ "text": " word", "startMs": 3300, "endMs": 3920, "timestampMs": 3610, "confidence": 0.97 }]`, the `Caption[]` of `@remotion/captions`. `text` keeps the
  space before the word. `timestampMs` is the middle, `confidence` goes from 0 to 1, and `pageBreakAfter: true` marks the end of a phrase.
- `.srt` and `.vtt`: subtitles in lines of up to 42 characters. `.txt`: the text, one phrase per line. `.scc`: see Captions for television.

Options:

- `--language <code>`: the language that is spoken. Without it, it is detected once for the whole file.
- `--prompt <text>`: names and words that it would misspell.
- `--model <file>`: another [whisper.cpp model](https://huggingface.co/ggerganov/whisper.cpp) (`ggml-*.bin`). Keep its file name: the times of the words depend on it.

What to expect:

- The first run downloads the model (574 MB) and builds whisper.cpp, which takes a couple of minutes and needs cmake, glslc and a C++ compiler; the error says how to
  install them. `FULLGPU_WHISPER` is a folder with your own `whisper-cli` and `whisper-vad-speech-segments`. It is tested on Linux.
- 8.5 minutes of speech take 18 s on an RTX 5060, with 1.3 GB of GPU memory.
- At every pause the times come from the voice detector. Between words said without a pause they are an estimate: checked against 122 pauses, half were within 0.04 s
  and nine out of ten within 0.12 s for long pauses and 0.17 s for short ones.
- Numbers come out as digits ("80%"), and names may be misspelled: read the text, and correct the JSON if needed. A warning names the words with a `confidence` under 0.3: many of
  those are wrong, and their times too. It does not tell speakers apart, and it does not translate.
- The times are those of the file: if the video starts at another point (`startFrom`) or plays at another speed, move them the same way.

In React, load the JSON with `import` or `fetch(staticFile())` and use `createTikTokStyleCaptions()` of `@remotion/captions`. In the SDK:

```js
import { composition, text, captionPages } from "fullgpu-render";
import captions from "./captions.json" with { type: "json" };

const pages = captionPages(captions, { maxWords: 5 });
export default composition({ width: 1080, height: 1920, fps: 30, durationInFrames: 300 }, ({ frame, fps }) => {
  const now = (frame / fps) * 1000;
  const page = pages.find((p) => now >= p.startMs && now < p.endMs);
  return page && text({ x: 540, y: 960, size: 100, maxWidth: 900,
    text: page.words.map((w) => ({ text: w.text, color: now >= w.startMs && now < w.endMs ? "#7CF3CF" : "#FFFFFF" })) });
});
```

`captionPages(captions, { maxWords = 6, maxChars = 42, maxGapMs = 600 })` returns `[{ text, startMs, endMs, words: [{ text, startMs, endMs }] }]`. A new page starts after a
sentence, a phrase, or a silence longer than `maxGapMs`, or when the words do not fit (after a comma if there is one). A page stays until the next one starts, unless
there is such a silence. To leave it a little longer, `pages.findLast((p) => now >= p.startMs && now < p.endMs + 400)`. For words that appear one by one, give each piece
`opacity: now >= w.startMs ? 1 : 0`: the others do not move. [`examples/captions.mjs`](https://github.com/WassimAarab08/fullgpu-render/blob/main/examples/captions.mjs) is a complete video.

From a program: `const { captions, language, durationSeconds, warnings } = await transcribe({ input: "voice.mp4" })`, with the options `language`, `prompt`, `model`, `signal`,
`onLog` and `onProgress({ stage, progress })` (`"download"`, `"build"`, `"listen"`, `"transcribe"`).

## Captions for television

Captions that the viewer turns on, inside the video file, as broadcasters ask for them. To have them always in the picture, draw them in the composition instead.

```bash
npx fullgpu render src/index.tsx Promo promo.mp4 --captions captions.json                          # CEA-608
npx fullgpu render src/index.tsx Promo promo.ts --captions captions.srt --teletext 888 --captions-language ind
npx fullgpu captions captions.json promo-cc.mp4 --video promo.mp4      # in a video that exists; it is not encoded again
npx fullgpu captions captions.json captions.scc --start 01:00:00;00    # from one format to another
npx fullgpu captions broadcast.ts captions.srt                         # out of a video that has CEA-608
```

`--captions` and the first file of `captions` take what `transcribe` and `speak` write (`.json`), `.srt`, `.vtt` or `.scc`; `captions` also takes a video. It writes `.json`, `.srt`,
`.vtt`, `.scc`, `.txt`, or a video with `--video`.

| In | What it is | Where |
|---|---|---|
| `.mp4`, `.mov`, `.mkv`, `.ts` with `h264` or `h265` | CEA-608 (channel CC1) inside the pictures, as ATSC A/53 | United States, Canada, Mexico... |
| `.mov` with `prores` or `dnxhr` | a CEA-608 track (`c608`) | delivery to those broadcasters |
| `.mxf` | CEA-608 as ancillary data (SMPTE 436M) | the same |
| `.ts` with `--teletext <page>` | DVB Teletext subtitles (EN 300 472); `h264` or `h265` | Europe and others |

- `--teletext` is the page, from 100 to 899: 888 in many countries, 801 in others; ask the broadcaster. `--captions-language` (`--language` in `captions`) is its language, with
  three letters.
- `--start` is the timecode of the first frame of the video in an `.scc`, both when writing and reading. With `;` it is drop-frame, as television at 29.97 fps uses.
- CEA-608 has 32 columns and the letters of English, Spanish, French, Portuguese, German, Italian, Swedish and Indonesian. A letter that it lacks (as in Polish) is replaced by the
  closest one, or by a `?` if there is none (as in Arabic or Japanese), with a warning. It sends about 60 letters per second, so captions that follow each other very fast come up to a few tenths late, also with a warning. Teletext has 35 columns
  and every Latin alphabet. Lines are split again to fit, at most two at a time.
- With `--frames`, only the captions of those frames go in, moved to their place. A video keeps one set of these captions: the ones that it had are replaced.
- They cannot go in AV1, VP8, VP9, GIF or images. Teletext is written but not read back. CEA-708 captions, colors and positions are not written.
- In a player: `mpv --sub-create-cc-track=yes promo.mp4`, or the subtitle menu. Players draw CEA-608 with their own letters, so it may look a little to the left of the center.

From a program: `render({ ..., captions: "captions.json", teletext: 888, captionsLanguage: "ind" })` (`captions` can also be the list itself; `renderOnServer()` takes them too), and
`convertCaptions()`: `await convertCaptions({ input, output, video, teletext, language, start })` gives `{ files, captions, warnings }`.

## A voice from a script

```bash
npx fullgpu speak script.txt public/voice.wav public/captions.json --scenes public/scenes.json --fps 30 --voice "A warm young woman, lively and clear"
```

It reads a script aloud with a synthetic voice, on the GPU of this computer; nothing is uploaded. Whisper then listens to every sentence: the ones that came out wrong
are read again with another seed, up to three times, and the rest tell when each word is said. The script is plain text:

```
Welcome back. Today we build a video from a text file.

(whispering, slow) Nobody recorded this voice.

It costs {$4,250|four thousand two hundred and fifty dollars} less, says {Nguyen|win}.
```

- A blank line starts another paragraph, after a longer pause (`--pause`, 0.8 s).
- `(…)` at the start of a paragraph says how to read it, in English, and is not read. Anywhere else, parentheses are read like the rest.
- `{written|said}` shows one thing in the captions and says another. Use it for names, acronyms, prices and long numbers: "Rp 1.250.000" is often misread, and the same
  number in words is not.

Outputs, by extension: the sound first (`.wav`, `.mp3`, `.m4a`, `.flac`, `.ogg` or `.opus`; 48 kHz, mono), and then any number of `.json`, `.srt`, `.vtt` or `.txt`, as in
`fullgpu transcribe`, but with the words spelled as in the script and `confidence: null`. `--scenes` writes `{ fps, durationSeconds, scenes }` as `fullgpu scenes` does, with
one scene per paragraph and no gaps: `{ "startFrame": 184, "durationInFrames": 258, "startSeconds": 6.133, "endSeconds": 14.733, "text": "…" }`. Take the length of
each part of the video from there, never by hand.

Options:

- `--voice <text>`: who reads, described in English: age, gender, tone, pace. Without it, a calm narrator. `--seed <n>` is another person who fits the same description.
- `--like <file>`: the voice of a file that `fullgpu speak` made. Use it for the next scripts of a series, and after changing the first sentences, because the voice comes
  from them. It rejects any other recording: it is not for copying the voice of a person.
- `--language <code>`: the language of the script, which only helps to check it. The voice speaks Arabic, Burmese, Chinese, Danish, Dutch, English, Finnish, French, German,
  Greek, Hebrew, Hindi, Indonesian, Italian, Japanese, Khmer, Korean, Lao, Malay, Norwegian, Polish, Portuguese, Russian, Spanish, Swahili, Swedish, Tagalog, Thai,
  Turkish and Vietnamese.

What to expect:

- The first run downloads the voice, [VoxCPM2](https://huggingface.co/ggml-org/VoxCPM2-GGUF) (3.6 GB, Apache 2.0), and [llama.cpp](https://github.com/ggml-org/llama.cpp)
  (29 MB, already built), and it needs what `fullgpu transcribe` needs. `FULLGPU_LLAMA` is a folder with your own `llama-server`. It is tested on Linux.
- A minute of voice takes about 25 s on an RTX 5060, and up to 6 GB of GPU memory: close other programs that use the GPU if it runs out.
- A `listen to "…"` warning says which words still sound wrong after three tries, and when. Rewrite them, or use `{written|said}`. With `something is said there that is not in
  the script`, the voice adds sounds of its own: another `--seed` or other words usually help. The check does not notice a strange
  accent or intonation, nor a word that sounds almost like another: listen to it before publishing.
- The same script, voice and seed give the same voice, but another computer may read it a little differently: keep the sound file with the project.
- The file says in its metadata that the voice is synthetic. Some platforms ask to declare it.

[`examples/narration.mjs`](https://github.com/WassimAarab08/fullgpu-render/blob/main/examples/narration.mjs) is a complete video made this way. From a program:
`const { captions, scenes, durationSeconds, language, warnings } = await speak({ script: "Hello.", out: "voice.wav" })`, with the options `voice`, `seed`, `like`, `language`,
`pause`, `fps`, `signal`, `onLog` and `onProgress({ stage, progress })` (`"download"`, `"build"`, `"load"`, `"speak"`, `"check"`).

## Scenes of a video

```bash
npx fullgpu scenes film.mp4 scenes.json --fps 30
```

It finds where a finished video or a long recording changes to another scene, to use its pieces in a composition. The GPU decodes and shrinks the frames, and nothing is
downloaded or uploaded. Without `scenes.json` it prints the list. The file is `{ fps, durationSeconds, scenes }`, and each scene:

`{ "startFrame": 150, "durationInFrames": 62, "startSeconds": 5.005, "endSeconds": 7.0737, "transition": "cut" }`

- `startFrame` and `durationInFrames` are counted in `--fps`: pass the fps **of the composition**. Without it, they are those of the video.
- `transition` is how the scene begins: `"cut"`, `"dissolve"`, `"fade"` (through black or another flat color), or `null` for the first one. The frames of a dissolve or a fade
  belong to no scene, so no scene shows a trace of its neighbours.
- `--no-dissolves` counts only cuts and fades, and leaves inside its scene what looks like a dissolve. Use it with footage that has none.

In React, `trimBefore` and `trimAfter` take those frames:

```tsx
import film from "./scenes.json"; // made with --fps 30, the fps of this composition

export const Shot = ({ scene }) => (
  <OffthreadVideo src={staticFile("film.mp4")} trimBefore={scene.startFrame} trimAfter={scene.startFrame + scene.durationInFrames}
    style={{ width: "100%", height: "100%", objectFit: "cover" }} />
);
export const Film = () => (
  <Series>
    {film.scenes.filter((s) => s.durationInFrames >= 45).map((s) => (
      <Series.Sequence key={s.startFrame} durationInFrames={45}><Shot scene={s} /></Series.Sequence>
    ))}
  </Series>
);
```

In the SDK, `startFrom` takes seconds:

```js
import { composition, sequence, video } from "fullgpu-render";
import film from "./scenes.json" with { type: "json" };

const shots = film.scenes.filter((s) => s.durationInFrames >= 45);
export default composition({ width: 1920, height: 1080, fps: film.fps, durationInFrames: shots.length * 45 }, () =>
  shots.map((s, i) => sequence({ from: i * 45, durationInFrames: 45 }, () => [
    video({ src: "film.mp4", x: 0, y: 0, width: 1920, height: 1080, startFrom: s.startFrame / film.fps }),
  ])));
```

What to expect, checked against films marked by hand:

- Cuts: in an animated film of 15 minutes that was never used to set it up, 177 of 180, all on the exact frame, and 4 that are not cuts. In one of 1951, which led to two
  corrections, 94 of 97 and 3 that are not. Camera movement, flashes and changes of light do not count as cuts.
- Fades: the 11 of both films. Dissolves: 28 of 37, and 10 that are not dissolves, mostly slow camera moves over fog or sky. Look at them, or use `--no-dissolves`.
- Wipes (one picture pushing or uncovering another) are hardly ever found.
- Three minutes of 1080p H.264 take about 3 s on an RTX 5060. Codecs that the GPU cannot decode are slower, with a warning.

From a program, `detectScenes()` does the same: `const { scenes, fps, durationSeconds, warnings } = await detectScenes({ input: "film.mp4", fps: 30 })`, with the options
`dissolves` (`true`), `signal` and `onProgress({ progress })`.

## Color and green screen

`rect`, `image`, `svg`, `video`, `text` and `group` in the SDK, and any element in React components (`<Video>`, `<Img>`, a `<div>` with everything inside), take `chromaKey` and
`grade`. They run on the GPU, before `filter` and `blur`, on the element and its children as one layer. Values can change on every frame.

`chromaKey: true` removes a green screen, `chromaKey: "#0047bb"` one of another color, and an object adjusts it (these are the defaults):
`{ color: "#00b140", tolerance: 0.25, softness: 0.5, spill: 1, shrink: 0 }`.
- `color`: take it from the footage, a clean spot of the screen near the subject. Grays are an error.
- `tolerance` (0 to 1): how different from `color` something can be and still disappear. Raise it if some of the screen is left, lower it if parts of the subject go.
- `softness` (0.01 to 1): how gradual the step from hidden to visible is; hair, smoke and glass need it.
- `spill` (0 to 1): how much of the light that the screen throws on the subject is removed.
- `shrink` (px, 0 to 20): eats the edge, for footage with a dirty outline.
- `view: "matte"` shows the cutout, white for what stays, to adjust the rest. Remove it before rendering.

`grade` is an object with any of these, or a list of objects that are applied in order:
- `exposure` (stops), `temperature` (-100 to 100, warmer above 0) and `tint` (-100 to 100, magenta above 0), computed in linear light.
- `lift`, `gamma` and `gain` (0, 1 and 1 change nothing): the wheels for shadows, midtones and highlights. A number, or `[red, green, blue]`.
- `contrast` and `saturation` (0 to 4, `1` changes nothing), and `vibrance` (-1 to 1), a saturation that acts more on the dull colors.
- `colors: { blue: { hue: 10, saturation: 1.2, lightness: -0.1 } }`: one range at a time, among `red`, `orange`, `yellow`, `green`, `aqua`, `blue`, `purple` and `magenta`.
  `hue` in degrees; `lightness` from -1 to 1.
- `curves: { rgb: [[0, 0], [0.3, 0.25], [0.7, 0.8], [1, 1]] }`: smooth curves through those points, from 0 to 1, also `red`, `green` and `blue`. 30 points at most in all.
- `lut: "film.cube"`, or `{ src: "film.cube", amount: 0.6 }`: a 1D or 3D `.cube` file, from the same places as an image, with tetrahedral interpolation. LUTs are applied to
  the colors as they are stored: one made for log footage needs log footage.

One object is applied as white balance and exposure, wheels, contrast, colors, saturation, curves and LUT. What a step makes brighter than white is still there for the next one.

```tsx
<AbsoluteFill><Img src={staticFile("office.jpg")} /></AbsoluteFill>
<Video src={staticFile("presenter.mp4")} chromaKey={{ color: "#12a84b", shrink: 1 }} grade={{ exposure: 0.2, temperature: 10, lut: staticFile("film.cube") }} />
```

Remotion does not have these props: it ignores them on its components, and TypeScript only accepts them spread, `{...{ grade: { exposure: 0.2 } }}`. An inline element, such as
a `<span>` in a line of text, needs `display: "inline-block"`; otherwise there is a warning and nothing changes.

## Matching the color of two clips

Two cameras, or the same one in another light, never give the same colors, and it shows at the cut. `fullgpu match` finds the `grade` that makes a clip look like another:

```bash
npx fullgpu match cam-b.mp4 cam-a.mp4 src/cam-b.json --preview out/match.png
```

```jsx
import grade from "./cam-b.json";
<Video src={staticFile("cam-b.mp4")} grade={grade} />
```

In the SDK, `video({ src: "cam-b.mp4", grade: JSON.parse(readFileSync("cam-b.json", "utf8")) })`. The file is `{ lift, gamma, gain, saturation }`, plus `curves` when something is
burnt out in both (a window, the sky), so that it stays white; `{}` means that they already match. Both can be videos or images. To add a look on top, `grade={[grade, look]}`.

- It looks for details that both show (the same room, the same face), from another angle or closer, and compares their colors, so it does not matter that the rest of the
  picture is different. The result says how far apart those details were and are, `{ before, after }`: below 2 is hard to see.
- `by: "overall"`, with a warning, means that there was too little in common. It then only brings the overall colors closer, on purpose not all the way, because it cannot tell
  what is the camera from what is in the picture. Choose better moments, or grade by hand.
- `--at 12` or `--at 12-18`, in seconds, says what to look at in the clip, and `--reference-at` in the reference: for a file with several shots, or to choose a moment that shows
  the same as the other one. By default, four frames spread over each file.
- `--preview` makes a picture with the clip, the clip matched and the reference side by side. Look at it before rendering.
- With several cameras, choose the one that looks best as the reference and match each of the others to it.
- One correction for the whole clip: if the light changes in the middle (auto exposure, a cloud), split it in two. It evens out exposure, white balance, contrast and
  saturation, not a color that only one camera sees differently: use `colors` for that. Log footage and normal footage are too far apart: give the log one its LUT first.
- Measured on 64 shots of films and videos, with made-up differences of camera: an average difference of 5.9 goes down to 1.2 when both show the same place, and 1.4 when they only
  share part of it. It gives up, and says so, in 1 of every 7 of the first and 1 of every 3 of the second. It takes about 5 s, and one more for the preview.

From a program, `matchColor()` does the same: `const { grade, by, shared, difference, warnings } = await matchColor({ input: "cam-b.mp4", reference: "cam-a.mp4" })`, with the
options `at` and `referenceAt` (a second or `[from, to]`), `preview` (a file) and `signal`.

## Steadying a shaky video

`fullgpu stabilize` finds how the camera of a handheld clip moved and writes what to do to each frame so that it looks as if it had been shot on a tripod or on rails:

```bash
npx fullgpu stabilize public/walk.mp4 src/walk.json
```

```jsx
import steady from "./walk.json";
<Video src={staticFile("walk.mp4")} stabilize={steady} />
```

In the SDK, `video({ src: "walk.mp4", stabilize: JSON.parse(readFileSync("walk.json", "utf8")) })`. The original file is the one that is used, so nothing is encoded twice, and it
goes with any trim, `playbackRate`, `at`, `smooth`, `loop`, `objectFit`, `grade` and the rest. The file has to be the same one: after cutting or converting it, run it again.
With `.mp4`, `.mov`, `.mkv` or `.webm` instead of `.json` it writes the steady video, with its sound, for other programs. HDR comes out as SDR there.

- What stood still stays still. A pan or a walk stays, without the shake. It follows the background, so a person who passes in front is not taken for the camera, unless they
  cover nearly all of it.
- To hide the moving edges it enlarges the picture, 20 % at most (`--max-zoom 1.2`), and less when that is enough: `zoom` in the result. What is near the edges can be lost: look at
  stills, and lower `--max-zoom` if something important is. A higher one hides a stronger shake. There are never black edges.
- `shake` is what changes the speed of the picture from one frame to the next, on average, in pixels of the file, before and after.
- A file with several scenes is steadied one scene at a time. Where it could not follow the camera (a plain wall, the dark) it can still shake, and a warning says how much of the
  video that is. A scene that is nearly all like that is left as it was.
- It does not undo the wobble of a rolling shutter ("jello"), the blur of a frame that was shaken (it shows more when the picture no longer moves) or changes of perspective.
- A `<Video>` with `effects` ignores it, with a warning: put the effects on a video that `fullgpu stabilize` has already written.
- Measured on nine shots with a made-up shake: an average of 5.9 px at 1280 px wide goes down to 0.5. Tried on one real handheld clip only: 1.9 to 0.8. On an RTX 5060, a minute
  of 1080p takes 3 s, or 7 s with the new video.

From a program, `stabilize()` does the same: `const { steady, zoom, shake, warnings } = await stabilize({ input: "walk.mp4" })`, with the options `maxZoom` (`1.2`), `out` (a video to
write), `signal` and `onProgress({ progress })`. `steady` is what goes in the `.json`.

## From wide to tall, following the person

`fullgpu reframe` finds who is in a video and writes which part of each frame to show, to turn a wide video into a tall or square one (Reels, TikTok, Shorts) or the other way round:

```bash
npx fullgpu reframe public/talk.mp4 src/talk.json
```

```jsx
import crop from "./talk.json";
<Video src={staticFile("talk.mp4")} reframe={crop} style={{ width: 1080, height: 1920 }} />
```

In the SDK, `video({ src: "talk.mp4", width: 1080, height: 1920, reframe: JSON.parse(readFileSync("talk.json", "utf8")) })`. The original file is the one that is used, so nothing is
encoded twice, and it goes with any trim, `playbackRate`, `at`, `smooth`, `loop`, `stabilize`, `grade` and the rest. It fills the box, so `objectFit` and `objectPosition` do not
count. The file has to be the same one: after cutting or converting it, run it again. With `.mp4`, `.mov`, `.mkv` or `.webm` instead of `.json` it writes the cropped video, with
its sound, for other programs. HDR comes out as SDR there.

- `--aspect` is the shape to crop to: `9:16` (the default), `4:5`, `1:1`, `16:9`... Give it that of the box where the video goes. In a box of another shape it still works, but what
  fits was decided for the first one.
- The new video has the size of the piece that is cropped: 608x1080 from 1920x1080. `--size 1080x1920` gives another one, instead of `--aspect`. Enlarging adds no detail.
- In each scene it follows one: the one who is seen the largest, the most centred and for the longest, and a face counts more than a back. Those next to them are seen too if they fit.
  Without people it follows an animal, a vehicle or a ball. Without any of them it stays in the middle.
- The picture stays still while the person fits in it, follows them gently if they move away, and changes right at the cuts. If the one it follows goes and another one stays, it
  moves to that one, or jumps when they are far apart.
- `empty` is the part of the video, from 0 to 1, where it found nobody, and `apart` the part where somebody else who matters does not fit. There are warnings for both.
- It looks at the pictures and not at the sound: **it does not know who is speaking**. In a conversation with two people far apart in the same shot, cut the clip into sequences, and
  give each one its own `objectPosition` (`position` in the SDK) instead of `reframe`, or show both, one above the other, with two `<Video>`.
- Text in the picture (titles, subtitles, slides) gets cut. For those scenes use `objectFit: "contain"`, for example over the same video with `objectFit: "cover"` and a blur.
- To frame a moment by hand, change it in the `.json`: `frames` has the center of what is seen in each frame of the file, `[x, y]` from 0 to 1, and `fps` says how many there are
  in a second.
- It often misses creatures and drawings, and it can take a dark shape for a person: look at stills of the scenes that matter.
- A `<Video>` with `effects` ignores it, with a warning: put the effects on a video that `fullgpu reframe` has already written.
- Measured on 82 frames of three films, live action, animation and the 1930s, in which what had to be seen was marked by hand: it is whole in the picture in 63, against 44 for the
  middle of the frame. Where a face is seen, 25 of 29. On an RTX 5060, a minute of 1080p takes 4 s, or 8 s with the new video.

The first time it downloads two models that find faces (YuNet, MIT) and things (YOLOX-Nano, Apache 2.0), 4 MB in all, to the same folder as those of `transcribe`. They run on this
computer.

From a program, `reframe()` does the same: `const { crop, empty, apart, warnings } = await reframe({ input: "talk.mp4", aspect: "9:16" })`, with the options `aspect` (also a number, width
divided by height), `out` (a video to write), `width` and `height` (its size, instead of `aspect`), `signal`, `onLog(line)` and `onProgress({ progress })`. `crop` is what goes in
the `.json`.

## Measuring the light and the color

`fullgpu scopes` measures a frame of a video or an image, to know if it is too dark, burnt or tinted without trusting a screen (or without being able to see one):

```bash
npx fullgpu scopes public/shot.mp4 --at 2,8,15 --json
npx fullgpu scopes out/frame.png scopes.png
```

- Without `--at` it looks at the middle of the video. With a second file (`.png`, `.jpg` or `.webp`) it draws each frame with its waveform (how bright each part is, from left to right), RGB
  parade (the same for red, green and blue), vectorscope (which colors, and how strong) and histogram.
- For a composition, take a `still` of the frame and measure that image. The Studio has the graphs live, in its Scopes tab.
- All the numbers go from 0 to 100. In `luma`, `red`, `green` and `blue`: `black` is the level of the darkest 1 % of the picture, `middle` the one in the middle and `white` the one of the brightest
  1 %. In the colors, `full` and `empty` are the parts of the picture where that color is at its top or at zero. `clipped` and `crushed` are the parts that are pure white and pure
  black, where there is no detail left, and `saturation` is the average strength of the color.
- How to read them, to choose a `grade`: a normal scene goes from about 2-8 to about 85-98, with nothing or almost nothing in `clipped` (a lamp, the sun and a white background are fine). If `white` is
  60, the picture is flat or dark: raise `gain` or `exposure`. If `black` is 15, the blacks are grey: lower `lift`. If in something that has to be white or grey the three colors do
  not have the same level, there is a tint: correct it with `temperature` and `tint`. A night scene is dark because it has to be. The black bars of a film count as black.
- To give two shots the same look, `fullgpu match` does it by itself (see Matching the color of two clips).
- HDR videos are measured as they are rendered: as SDR.

From a program, `scopes()` does the same: `const { looks, warnings } = await scopes({ input: "shot.mp4", at: [2, 8] })`, with the options `out` (the picture) and `signal`.

## Following faces and things

`fullgpu track` says where something is in every frame of a video, so that a blur, a label or anything else stays on it:

```bash
npx fullgpu track public/talk.mp4 src/faces.json --faces
npx fullgpu track public/street.mp4 src/car.json --box "car=420,180,90,60@12.5"
```

```jsx
import { Tracked } from "fullgpu-render/track"; // nothing to install: the renderer provides it
import faces from "./faces.json";

const clip = { src: staticFile("talk.mp4"), style: { width: "100%", height: "100%" }, trimBefore: 60 };
<AbsoluteFill>
  <Video {...clip} />
  <Tracked {...clip} by={faces}>
    <div style={{ position: "absolute", inset: "-25%", borderRadius: "50%", backdropFilter: "blur(30px)" }} />
  </Tracked>
</AbsoluteFill>
```

`<Tracked>` draws only what is attached, on top of the video: **give it the same `src`, `style` and times as its `<Video>`** (`trimBefore`, `playbackRate`, `loop`, `smooth`, `stabilize`,
`reframe`...). It covers the box that holds them both, so put the two in one `<AbsoluteFill>` or in a box with `position: "relative"`. Its children are drawn once for each thing that is seen, in a
box of the size of that thing, where **1 px is a pixel of the original video**, and they move, grow and turn with it. In the SDK:

```js
const faces = JSON.parse(readFileSync("faces.json", "utf8"));
const clip = { src: "talk.mp4", x: 0, y: 0, width: 1920, height: 1080, startFrom: 2 };
[video(clip), tracked({ ...clip, by: faces }, ({ width, height }) => rect({ width, height, radius: 20, color: "transparent", backdrop: "blur(30px)" }))];
```

- `--faces` finds every face of the whole video. `--box "[name=]x,y,width,height[@seconds]"`, in pixels of the video, marks one thing in one frame (at 0 s without `@`), and it is followed
  forwards and backwards until the scene changes; give one `--box` for each thing. Choose a frame where it is seen whole and sharp, and a box with little background. Something plain, such
  as a clear sky, cannot be followed.
- `children` may be a function that gets each thing: `{(t) => <Label text={t.name} />}`, with `index`, `kind` (`"face"` or `"box"`), `name`, `width`, `height`, `x`, `y`, `scale` and `turn`.
  `only` chooses some: a name, `"face"`, `"box"`, an index, or a list of them. Faces have no names: to know which is which, render a video with `--cover outline`, which draws
  a box and a number on each one; `only={0}` is `face 1`.
- `resize={false}` keeps the size of what is attached, for a label, and `turn={false}` keeps it upright.
- With an `.mp4`, `.mov`, `.mkv` or `.webm` instead of the `.json` it writes the video with all of it covered, with its sound. `--cover` is `blur` (the default), a CSS color, or `outline`.
- To change the colors only there, use it as a mask: `<Matte by={<Tracked {...clip} by={faces}><div style={{ width: "100%", height: "100%", background: "#fff" }} /></Tracked>}>` around
  another `<Video {...clip} grade={...} />` (see Track mattes).
- **It can miss a face**: turned away, very small, very dark or half hidden. It also takes some things for faces. When somebody must not be recognized, render the video, watch all of it,
  and add a `--box` where one is missing. A strong blur hides better than a light one, and a solid color, better than a blur.
- `<Tracked>` goes with the `<Video>` of `@remotion/media`. With `<OffthreadVideo>` and the `<Video>` of `remotion`, add `slack={0}` if the video has not the frame rate of the
  composition.
- Measured on 7881 frames of three films, with boxes marked on faces: 99 % stay on the face, with a typical error of 5 to 7 % of its size. On a Ryzen 5 5600G and an RTX 5060, 100 s of film
  take 30 s with `--faces`, and a box, about 1 s for each 10 s of its scene.

The model that finds faces is the one of `reframe` (YuNet, MIT, 0.2 MB), downloaded the first time. It runs on this computer.

From a program, `track()` does the same: `const { paths, faces, boxes, warnings } = await track({ input: "talk.mp4", faces: true, boxes: [{ name: "car", x: 420, y: 180, width: 90, height: 60, at: 12.5 }] })`,
with the options `out` (a video to write), `cover`, `signal`, `onLog(line)` and `onProgress({ progress })`. `paths` is what goes in the `.json`.

## Going on in a video editor

`fullgpu timeline` turns a composition into a project that Adobe Premiere Pro (File > Import) and DaVinci Resolve (File > Import > Timeline) read, for someone who wants to go
on with it by hand:

```bash
npx fullgpu timeline src/index.tsx MyVideo project/
```

It writes `project/MyVideo.xml` (Final Cut Pro 7 XML) and `project/MyVideo media/` with every file it uses. Move or send the whole folder; if the editor does not find the
files, point it at that media folder.

- **Clips that can still be edited:** videos, images that fill a good part of the frame, and sounds, as the original files. Position, uniform scale, rotation, rectangular crops
  (`objectFit: "cover"`, `overflow: "hidden"`), opacity, volume and constant speed go with them, with keyframes when they move. A fade between two scenes (`fade()` of
  `@remotion/transitions`) is a cross dissolve, and the sound of a video is linked to its picture.
- **Rendered:** everything else. Each outermost `<Sequence>` (`sequence()` in the SDK) that does not last the whole video is one layer with its `name`: a PNG if it does not
  move, or a ProRes 4444 `.mov` with transparency. What is outside of any goes in a layer called Graphics. Its texts cannot be changed in the editor: change the code and export again.
- A video is rendered too when an editor could not show it the same: `grade`, `chromaKey`, filters, rounded corners, borders, 3D, `smooth`, a speed that changes, transitions
  other than a fade, or a format that editors do not open (WebM, MKV, AV1, VP9). The warnings name each one, its frames and the reason. To keep a clip editable, take that off it and
  do it in the editor.
- A layer with a blend mode or a `backdropFilter` is rendered together with the picture behind it.
- Sounds with `playbackRate`, `loudness`, `denoise`, `audioEffects` or `duck` are rendered to a WAV, each on its own.
- Give a `name` to each `<Sequence>`: it is what the person will see on the tracks. Without one they are all called Sequence.
- `--no-copy` uses the videos, images and sounds from where they are, instead of copying them. The project then only opens on this computer.
- Exporting again replaces the project and the files with the same name. An `.xml` that the editor already imported does not change by itself: import the new one.
- The frame rate has to be a whole number, or 23.976, 29.97 or 59.94 (`30000 / 1001`).
- It follows what is documented of the format, and it was checked by reading the projects back and rendering them again; it has not been tried inside Premiere Pro or Resolve yet.

From a program, `exportTimeline()` does the same: `const { out, clips, files, warnings } = await exportTimeline({ entry: "src/index.tsx", id: "MyVideo", out: "project" })`, with the options `composition` (instead of
`entry`), `props`, `publicDir`, `copy`, `overwrite`, `signal`, `onLog` and `onProgress({ stage, progress })` (`"reading"`, `"rendering"`, `"done"`).

## Smooth slow motion

A clip that plays slower than it was shot repeats frames, and it stutters. `smooth: true` on `video()`, or `<Video smooth>`, makes the frames that are missing: the GPU
finds where everything moves between two frames of the file and draws the moment in between.

```jsx
<Video src={staticFile("jump.mp4")} playbackRate={0.25} smooth muted style={{ width: "100%", height: "100%" }} />
```

- It only works where frames are missing: a clip shot at 120 fps and played at half speed in a 60 fps video already has them all, and stays as it is. At normal speed it
  also makes the ones that a 24 fps clip lacks in a 60 fps video. A frame of the file is shown untouched when its time comes.
- The speed can change, stop and go backwards. Files with an uneven frame rate (phones) go by the real time of each frame. At a cut inside the file, and over a pause of
  more than a quarter of a second, the picture holds instead of morphing.
- The more frames the file has, the better: film at 60 fps or more if you can. What is very fast or blurred (hands, a ball, spokes) and the edges of what gets covered can
  come out deformed. Look at a still in the middle of the fastest motion, and if it does not hold, use a speed closer to 1.
- Each new pair of frames costs GPU time, so it is almost free at low speeds: on an RTX 5060, with 25 fps footage in a 60 fps 1080p video, a quarter of the speed renders
  at 302 fps (397 without `smooth`) and normal speed at 179 (398).
- A `<Video>` with `effects`, or painted in a canvas, shows the frames of its file, with a warning for `effects`. The sound is the one of the clip at that speed.

## Track mattes

A layer that shows only through the shape, or the light, of another: a video inside a title, a wipe with a soft edge, a logo that uncovers a scene. What does the
uncovering is not drawn, and it can be anything, animated or not: a text, a picture with transparency, an SVG, a video, a group. In the SDK it is `matte` on `group()`:

```js
group({ matte: text({ text: "BERLIN", x: 960, y: 540, size: 400, weight: 900 }) }, video({ src: "city.mp4", width: 1920, height: 1080 }));
group({ matte: { by: video({ src: "ink.mp4", width: 1920, height: 1080 }), mode: "luma" } }, image({ src: "photo.jpg", width: 1920, height: 1080 }));
```

In React, `<Matte>`, which Remotion does not have:

```tsx
import { Matte } from "fullgpu-render/matte"; // nothing to install: the renderer provides it

<Matte by={<AbsoluteFill style={{ justifyContent: "center", alignItems: "center", fontSize: 400, fontWeight: 900 }}>BERLIN</AbsoluteFill>}>
  <Video src={staticFile("city.mp4")} muted style={{ width: "100%", height: "100%", objectFit: "cover" }} />
</Matte>
```

- `mode`: `"alpha"` (default) lets through where the other layer is opaque; `"luma"`, where it is light: white shows, black hides, and so does what is transparent. Use it
  for black and white footage without transparency. `invert` swaps both: a hole in the shape of the title.
- In the SDK, `matte` is a node, a list of nodes or `{ by, mode, invert }`, in the coordinates of the group's children, and it moves and turns with the group. An empty one
  hides everything.
- `<Matte>` is an `<AbsoluteFill>`: it takes `style`, and its `background` is cut too. `by` is laid out in the same box, and `<Sequence>` and `useCurrentFrame()` work in it.
  Sounds inside `by` are heard: use `muted`.
- For the shape of a picture or a gradient, CSS masks are enough (`maskImage: "url(...)"`, see CSS).
- Limits: the edges are as soft as what does the uncovering, so blur it (`blur`, `filter: "blur(20px)"`) for a feathered wipe. A component with `<Matte>` no longer
  renders in Remotion itself.
- Cost on an RTX 5060 at 1080p: one matte over a video, none that can be measured (168 fps, limited by the video); twenty as large as the frame, 380 fps for 401.

## Rendering from JavaScript

```js
import { render, still, getCompositions } from "fullgpu-render";

const abort = new AbortController();
const comps = await getCompositions("src/index.tsx"); // [{ id, width, height, fps, durationInFrames }]
await render({
  entry: "src/index.tsx", id: "Promo", out: "out/promo.mp4",
  props: { title: "Hello" }, codec: "h265", crf: 20, frames: "0-89",
  onProgress: ({ progress, etaSeconds }) => console.log(progress, etaSeconds),
  signal: abort.signal,
});
await still({ entry: "src/index.tsx", id: "Promo", out: "out/cover.png", frame: 45, scale: 2 });
```

- `render(options)` and `still(options)` (also exported as `renderVideo` and `renderStill`) take `entry` or `composition` (one made with
  `composition()`), `id`, `out`, `props`, `publicDir`, `overwrite`, `onProgress`, `onLog`, `signal`, and every output flag of the CLI in camelCase
  (`videoBitrate`, `pixelFormat`, `proResProfile`, `everyNthFrame`, `numberOfGifLoops`...). They resolve to the same object as `--json`, and throw on failure.
- `getCompositions(entry, { publicDir, props })` lists what an entry registers. The two options are only for entries that need them while they load.

## Studio

`npx fullgpu studio src/index.tsx` (alias `preview`) opens a live preview in the browser. The frames are drawn by the same native engine as the
final video, so what you see is what `render` writes. It listens only on this computer, and reloads when a file of the project is saved: code, CSS, Sass, the
Tailwind config, fonts, images and videos. A font installed in the system while it runs needs a restart.

- Compositions and folders, play, step, seek, loop, speed (0.25x to 4x), volume, in and out points, zoom, transparency grid, and a timeline with the
  nested sequences, videos and sounds.
- A Scopes tab with the waveform, RGB parade, vectorscope and histogram of the frame, also while it plays (see Measuring the light and the color).
- A form for the props (from the zod `schema`, or guessed from `defaultProps`) and the same props as JSON.
- Canvases (Three.js, Skia, Rive, 2D, effects) look as in the final video. The Studio keeps up to 512 MB of their pixels in memory while it is open.
- Warnings and errors with file and line, or the component they come from (also of damaged or slow video files, until the file is fixed), a **Render** button (format, size, quality, transparency, only the marked range) and **Save frame**.
- Keys: Space plays; Enter stops and goes back to where playback started; arrows step (with Shift, one second); A and E (or Home and End) go to
  the first and last frame; G goes to a frame; J, K and L; I and O mark the range and X clears it; Page Up and Page Down change the composition,
  Ctrl+K finds one; T shows the transparency grid; F is full screen; M mutes; R renders; + and - zoom and 0 fits; ? shows the list.
- For agents: the Studio is for people. To look at frames yourself use `still`.

## Workflow for agents

1. `npx fullgpu compositions <entry> --json` to learn ids, size and duration.
2. `npx fullgpu check <entry> [id] --json` before rendering. Fix every `errors` entry; read `warnings`, they name
   CSS or features the engine skips (rewrite those parts with supported features if they matter).
3. `npx fullgpu still <entry> [id] shot.png --frame 0,30,90 --json` and look at the PNGs. Choose frames where things
   happen (entrances, mid-animation, the end). This is the fast loop: a still takes about a second.
4. Change the code, repeat 2-3.
5. `npx fullgpu render <entry> [id] out.mp4 --json` once the stills look right.

Media paths (`src`, `staticFile("x.png")`) are relative to `--public-dir` (default `./public` for Remotion entries,
else the current directory). A missing file is a `check` error that names the folder it looked in.

### Without a terminal: the MCP server

`fullgpu mcp` is an MCP server (Model Context Protocol, over stdio) with the commands above as tools, so that an assistant can do this without a terminal, or without having to
find the files that it renders: `still` and `look` answer with the pictures themselves.

```bash
claude mcp add fullgpu -- npx fullgpu mcp                 # Claude Code, in the folder of the project
codex mcp add fullgpu -- npx fullgpu mcp                  # Codex
```

Other clients (Cursor, Claude Desktop, VS Code...) take a command and its arguments: `node` with `["<project>/node_modules/fullgpu-render/sdk/cli.mjs", "mcp", "--dir", "<project>"]`.

- `guide({ topic })` gives the parts of this reference. `compositions`, `check`, `still`, `render`, `transcribe`, `speak`, `captions`, `scenes`, `match`, `scopes`, `stabilize`,
  `reframe`, `track`, `timeline` and `doctor` are the commands, with the options that make sense there. `look` shows frames of any video or image.
- Paths start in `--dir` (default: the folder it is started in), and nothing is written outside it, in hidden files or folders, or over a file that the server did not make, unless
  the call says `overwrite: true`. It does run the code of the project, and it reads the media that it is told to read, wherever it is.
- A call that takes more than 50 seconds (`--wait`) answers with a `job`, and `job({ job })` waits for it or stops it. Tools that use the GPU run one after another.
- It speaks revision 2026-07-28 of the protocol and the older ones from 2024-11-05. It sends progress to the clients that ask for it, and a cancelled call stops its render.

## SDK compositions

```js
// video.mjs
import { composition, rect, text, image, svg, video, audio, group, sequence, spring, interpolate, Easing } from "fullgpu-render";

export default composition({ width: 1920, height: 1080, fps: 30, durationInFrames: 150, background: "#0B1020" }, ({ frame, fps }) => {
  const pop = spring({ frame, fps, config: { damping: 12 } });
  return [
    rect({ x: 0, y: 0, width: 1920, height: 1080, gradient: { from: "#0B1020", to: "#1D3A8A", angle: 135 } }),
    group({ x: 960, y: 480, scale: 0.6 + 0.4 * pop, opacity: pop }, [
      text({ text: "Hello, GPU", x: 0, y: 0, size: 140, weight: 800, color: "#FFFFFF" }),
    ]),
    sequence({ from: 30 }, (f) =>
      text({ text: "rendered end to end on the GPU", x: 960, y: 640, size: 44, color: "#C9D4FF",
             opacity: interpolate(f, [0, 20], [0, 1], { extrapolateRight: "clamp" }) })),
  ];
});
```

- `composition(config, render)`: config `{ width, height, fps = 30, durationInFrames, background = "#000000" }`.
  `fonts: [{ family, src, weight, style }]` adds font files (see Fonts). `background: "transparent"` keeps transparency in the formats that have it.
  `render({ frame, fps, width, height, durationInFrames })` returns a node, an array (nested arrays are fine) or a
  Promise of them. Falsy children (`null`, `false`, `""`, `0`) are ignored. Must be pure: same frame, same output.
- `rect({ x, y, width, height, radius, color | gradient, shadow: { x, y, blur, spread, color, inset, clip }, border: { width, color }, opacity })`.
  `x, y` is the top-left corner. Colors are any CSS color. `gradient` is `{ from, to, angle }`, or `{ type: "linear" | "radial" | "conic", stops: [[0, "#f00"], [1, "#00f"]], angle,
  center, radius, repeat }`. Angles are CSS angles (`90` = left to right). `radius` is a number or a list of four corners, clamped to half the shorter side. `shadow` can be a list. `shadow.blur` is a CSS `box-shadow` blur radius.
  `shadow.clip: true` hides the shadow under the box like CSS; without it the shadow also shows under a translucent box (handy for glows). With `border` and no
  `color`/`gradient` only the border is drawn.
- `text({ text, x, y, size = 48, weight = 600, color = "#ffffff", font, align, maxWidth, lineHeight, textAlign, italic, letterSpacing, shadow, decoration, anchor, background, scale, opacity })`.
  `(x, y)` is the **center** of the text box, or the left edge with `align: "left"`. `font` is a family or a CSS family
  list (default Segoe UI, or the system sans-serif where it is missing), from the composition's `fonts` or installed on the machine. On
  Linux, generic families and Arial, Times New Roman and Courier New use the same substitutes as Chrome (Liberation). `maxWidth` wraps lines; `textAlign`
  (`"left" | "center" | "right"`) aligns wrapped lines; `lineHeight` is in px, or `"normal"` for the font's own. `letterSpacing` is in px. To style single
  words, pass `text` as a list of strings and `{ text, size, weight, color, font, italic, letterSpacing, lineHeight,
  opacity }`: `text: ["Save ", { text: "40%", color: "#34D399", size: 120 }]`; what a piece leaves out comes from the
  text, and pieces wrap together as one paragraph (put the spaces in the strings). A piece with `x`, `y` (offset in px),
  `scale`, `rotate` or `blur` moves on its own around its center without shifting the other words:
  `{ text: "40%", scale: spring({ frame, fps }) }`. Such a piece never breaks across lines; `opacity` alone does not need it. `anchor: "bottom"` makes `y` the bottom
  edge. `background: { color, padX, padY, radius }` draws a pill behind it. Bidi, Arabic and CJK work.
  `shadow: { x, y, blur, color }`, or a list with the first one on top, is CSS `text-shadow`. `stroke: { width, color, under }` outlines the letters and
  `gradient` paints them. `maxLines` with `ellipsis`, `balance`, `indent`, `wordSpacing` and `features` (`{ tnum: 1 }`) are the CSS properties of the same idea. `decoration` is `"underline"`,
  `"overline"`, `"line-through"`, `{ line, color, thickness, offset }` or a list of them. Pieces take both too.
- `image({ src, x, y, width, height, fit, position, radius, opacity })`: PNG, JPEG or WebP, a file or a URL. `fit` is `"fill"` (default, stretched), `"cover"`, `"contain"`,
  `"none"` or `"scale-down"`, and `position` is the CSS `object-position`. An `.svg` file or a
  `data:image/svg+xml` URL is drawn like `svg()`.
- `svg({ svg | src, x, y, width, height, radius, opacity, overflow })`: `svg` is the markup (`"<svg viewBox=...>...</svg>"`), `src` an
  `.svg` file. It is drawn at the size it is shown, so it stays sharp at any `scale`. Give it a `viewBox`. What leaves the box is cut
  unless `overflow: true`. Animate the shape by building the markup from the frame; move, scale and fade it with the
  node's or a `group`'s properties, which reuses the drawing instead of making a new one per frame.
- `video({ src, x, y, width, height, radius, from, durationInFrames, startFrom, playbackRate, fit, position, opacity })`:
  `from` is the start frame (relative to the enclosing `sequence`), `startFrom` is the offset into the file in
  **seconds**, `fit` is `"cover"` (default), `"contain"` or `"fill"`, and `position` (`["30%", "50%"]`) is what stays seen when it is cut. Decoded with NVDEC at the size it is shown. It
  is silent unless you pass `volume` (`1` plays the file's own sound as it is); a file without sound is fine.
  The picture is the last one of the file that has already started, as in a browser, at any frame rate and speed.
  For a **speed that changes** pass `at`, the second of the file to show in this frame, instead of `startFrom` and `playbackRate`:
  `video({ src, at: interpolate(frame, [0, 60, 120], [0, 1, 5]), ... })`. It can stop and go backwards, and the sound follows it; `audio` takes it too.
  `transparent: false` drops the transparency of the file and `toneMapped: false` keeps HDR colors as stored (see Input videos).
  `smooth: true` makes the frames that a slowed clip lacks (see Smooth slow motion), `stabilize` takes the shake out (see Steadying a shaky video), and `reframe` shows the part
  where the person is in a box of another shape (see From wide to tall).
- `tracked({ by, only, resize, turn, ...the props of its video }, children)`: what is attached to something that moves in a video, from the data of `fullgpu track` (see Following faces and
  things).
- `audio({ src, from, startFrom, durationInSeconds, volume, playbackRate, preservePitch })`: `startFrom` in seconds. Any
  number of clips and files play together. `volume` (`1` by default, `0` is silence) is read on every frame, so
  `volume: interpolate(frame, [0, 30], [0, 1], { extrapolateRight: "clamp" })` is a fade; between two frames it moves in a
  straight line. `playbackRate` keeps the pitch unless `preservePitch: false`.
  It also takes the treatment of the sound, as `video` with a `volume` does: `denoise`, `loudness`, `audioEffects` and `duck` (see Treating the sound).
- `group({ x, y, scale, rotate, opacity, blur, clip, mask, matte }, children)`: translates, scales, rotates (degrees, clockwise; both from
  the group origin) and fades a subtree. `blur` is the radius in px of CSS `filter: blur()`: the children are blurred
  together as one layer. `rect`, `image`, `svg`, `video` and `text` also take `rotate` (around their center; `text` around its
  `(x, y)`) and `blur`. `clip: { x, y, width, height, radius }` cuts the children to a rounded box. `mask` lets them through
  by opacity: `{ kind: "linear", from: [x, y], to: [x, y], stops: [[0, 1], [1, 0]] }` (`[position, opacity]` pairs),
  `{ kind: "radial", center, radius, stops }`, `{ kind: "ellipse", center, radius }` or `{ kind: "polygon", points }`;
  `radius` is a number or `[rx, ry]`, and stops and points are at most 32. Both are in the children's coordinates and turn
  with them. `matte` lets them through where other nodes are (see Track mattes); only `group` has it.
  More options of `group`, which `rect`, `image`, `svg`, `video` and `text` take too:
  - Transforms: `scale` (a number or `[sx, sy]`), `skew: [x, y]` or a number (degrees), `rotateX`, `rotateY` (degrees), `z` and `perspective` (px), or `matrix`
    (6 or 16 numbers, as in CSS). `preserve3d: true` puts the children of a group in the same 3D space and paints them from back to front (a cube,
    a card that flips); `backface: "hidden"` hides what looks away.
  - `filter`: a CSS filter list, such as `"brightness(1.2) saturate(0) drop-shadow(0 4px 8px #0008)"`; every function except `url()`.
  - `chromaKey` and `grade`: green screen, white balance, wheels, curves, LUTs (see Color and green screen).
  - `backdrop: { filter, x, y, width, height, radius }` filters what is already painted behind the box (frosted glass). On a leaf it is just the
    filter string.
  - `blend`: `"multiply"`, `"screen"`, `"overlay"`... (the CSS blend modes and `"plus-lighter"`), and `isolate: true` so that the children only blend with each
    other. An `opacity` below 1 multiplies into the children; add `isolate: true` to fade them together as one layer.
- `transition({ effect, progress, x, y, width, height, opacity }, before, after)`: goes from one scene to another with a shader. `progress` is from `0` to `1`, and `before`
  and `after` are nodes, or lists of them, in the same coordinates as the box. Both are drawn, and what falls outside the box is cut. Effects and their options:
  `"dissolve"` (`lineWidth`, `spreadColor`, `hotColor`, `pow`, `intensity`), `"linearBlur"` (`intensity`), `"zoomBlur"` (`rotation`, in radians), `"ripple"` (`amplitude`, `speed`),
  `"crosswarp"`, `"crossZoom"` (`strength`), `"dreamyZoom"` (`rotation`, `scale`), `"swap"` (`reflection`, `perspective`, `depth`),
  `"bookFlip"` (`direction`: `"from-right"`, `"from-left"`, `"from-top"`, `"from-bottom"`) and `"filmBurn"` (`seed`).
- `bitmap({ data, pixelWidth, pixelHeight, x, y, width, height, radius, opacity, key })`: RGBA pixels made in JavaScript, 4 bytes per pixel, in rows of
  `pixelWidth` (by default `width` x `height`). `data` is a `Uint8Array`, or a function, async or not, that returns it and is called only for the frames that are
  drawn. Pixels that do not change are sent once; with the same `key` as in the frame before, `data` is not even called. `premultiplied: true` if the
  colors are already multiplied by their alpha.
- `sequence({ from, durationInFrames, name }, render)`: `render(localFrame)` runs only inside its span. `name` is for the Studio's timeline.
- `compile(comp, { mediaRoot, range, measure })`: turns a composition into the engine's layout JSON (used by the CLI).
  `measure` is only needed for text pieces that move on their own; the CLI passes it.
- Animation helpers with Remotion's signatures, checked value by value against Remotion: `interpolate(input,
  inputRange, outputRange, { easing, extrapolateLeft, extrapolateRight })`, `spring({ frame, fps, config: { damping,
  mass, stiffness, overshootClamping }, from, to, durationInFrames, delay, reverse })`, `measureSpring({ fps, config })`,
  `Easing` (linear, ease, quad, cubic, poly, sin, circle, exp, bezier, elastic, back, bounce, in/out/inOut),
  `interpolateColors(input, inputRange, colors)`.

### Fonts

Fonts installed on the machine work by name. To bring your own, which also makes the video look the same on every machine:

- SDK: `composition({ fonts: [{ family: "Inter", src: "fonts/Inter.woff2", weight: "100 900" }] }, ...)`. `src` is a path from the media folder, a URL, a data
  URL or `{ local: "Full Font Name" }`; woff2, woff, ttf and otf, variable fonts included. `weight` is a number, `"bold"` or a range.
- React: `@remotion/google-fonts/*`, `@remotion/fonts`, `@font-face` in a stylesheet, `@import url("https://fonts.googleapis.com/...")`, or `new FontFace()`
  with `document.fonts.add()`.
- Only the weights and character ranges that the texts use are downloaded. They are kept in the user's cache folder, so the next renders need no network.
- A family that is neither declared nor installed gives a warning that names the font used instead. In a list (`"Montserrat, Inter"`) the first one that is there is used without a warning, as in CSS.
- Letters that the font does not have are drawn with another installed font; on Linux it is the one Chrome picks. `lang` (`ja`, `ko`, `zh-Hans`, `zh-Hant`...) on
  a React element, or on an SDK `text` or one of its pieces with `lineHeight: "normal"`, chooses the regional shapes. Emoji are in color.

### Input videos

Any file that the installed ffmpeg reads works, in the SDK and in React. The rotation of phone videos, the shape of the pixels, variable frame rates and the
color tags of the file are honored.

| File | Decoded on |
|---|---|
| H.264, H.265, AV1, VP8, VP9, MPEG-2, MPEG-4, MJPEG | GPU. Some 10-bit, 4:2:2 and 4:4:4 files only on some GPUs |
| ProRes, DNxHD, GIF, animated WebP, other codecs, MPEG-4 with B-frames (Xvid, DivX), anything with transparency, stored as RGB or with an odd height, and very small videos | CPU: slower, with a warning |

- To make a slow file fast, if it needs no transparency: `ffmpeg -i in.mov -c:v libx264 -crf 16 -pix_fmt yuv420p out.mp4`.
- **Transparency** of WebM (VP8, VP9), ProRes 4444, QuickTime Animation, GIF and animated WebP. The SDK keeps it unless `transparent: false`; in React,
  `<OffthreadVideo>` needs `transparent`, as in Remotion, and the other components always keep it. Without it, a WebM is decoded on the GPU.
- 4:2:2 and 4:4:4 videos keep all their color and, in a 10-bit output, their 10 bits. In 4K they are the slowest ones: a ProRes 422 renders at about 35 fps on an RTX 5060.
- **HDR** (HLG and PQ) and BT.2020 colors are converted to SDR as Chrome does, unless the output is HDR (`--hdr`, see Output formats). `toneMapped: false` (`toneMapped={false}` in React) leaves them as stored.
  Dolby Vision profile 5 and HDR in a video with transparency are not converted: a warning says so.
- **Problems.** A file that cannot be read stops the render, and is an error of `check`. A damaged file, one that is cut short (its last picture stays on screen) and one
  without a video track give a warning that names the file, and the render goes on.
- Every video on screen has its own decoder: with 50 at once, the first frame takes about 3 s on an RTX 5060.
- **Differences from Remotion.** Mono sound is as loud as in a browser, 3 dB more than in a video exported by Remotion. A file without color tags is read as BT.709, like
  `<Video>` of `@remotion/media`; Remotion's `<OffthreadVideo>` reads the small ones (SD) as BT.601. If the colors of an old SD video look slightly wrong, tag it:
  `ffmpeg -i in.mp4 -c copy -bsf:v h264_metadata=matrix_coefficients=6 out.mp4`.

## Remotion projects

```bash
npx fullgpu render src/index.tsx MyComposition out.mp4 --public-dir public --props '{"title":"Hi"}'
```

`react`, `react/jsx-runtime` and `remotion` are replaced at bundle time (esbuild) by fullgpu-render's own modules. `react-dom` is a stub without a
DOM. Any other package (d3, lucide-react, react-icons, zod...) bundles normally from the project's `node_modules`.

| Package | Notes |
|---|---|
| `@remotion/media`, `media-utils`, `preload`, `gif`, `layout-utils`, `motion-blur`, `fonts`, `google-fonts`, `noise`, `paths`, `shapes`, `captions`, `animation-utils`, `rounded-text-box`, `rough-notation`, `animated-emoji`, `sfx`, `zod-types`, `openai-whisper`, `elevenlabs`, `starburst` | Work as they are |
| `@remotion/transitions` | `TransitionSeries`, timings and all the presentations, also those that are a shader, with their `effects`. Your own `makeHtmlInCanvasPresentation()` needs a package (see Canvases): without it the two scenes cross-fade, with a warning |
| `@remotion/light-leaks` | `<LightLeak>` has the timing and colors of Remotion, but its own pattern: a `seed` gives another shape |
| `@remotion/gsap` | Needs `gsap` in the project. `useGsapTimeline()` animates styles, transforms and SVG attributes. What depends on a size that only the layout knows is taken as 0, with a warning: give the element a size in px. CSS custom properties (`--x`) are not animated |
| `@remotion/media-parser` | `parseMedia()` and `downloadAndParseMedia()`, with URLs and `staticFile()` |
| `@remotion/lottie` | Needs `lottie-web` in the project |
| `@remotion/three`, `skia`, `rive`, `effects` | Need more packages: see Canvases |
| `@remotion/renderer`, `lambda`, `cloudrun`, `bundler`, `cli`... | They are for Node programs, not for compositions: the error names them |

Exports of `remotion`: {{REMOTION_EXPORTS}}.

Exports of `react`: {{REACT_EXPORTS}}.

Semantics to keep in mind:

- Animate from `useCurrentFrame()`, as Remotion recommends anyway: frames may be rendered in any order. State and refs live as long as the component is mounted.
- Dates in `--props` are ISO strings: they arrive as a `Date` when the default value or the zod schema has a date.
- Data can be loaded in `calculateMetadata`, or with `useEffect` + `delayRender` / `continueRender`: the frame waits, and the load runs once per composition.
- `<Video>`/`<OffthreadVideo>`/`@remotion/media` `<Video>`: `trimBefore`/`trimAfter` (or `startFrom`/`endAt`) in
  frames, `playbackRate`, `objectFit` (`cover`, `contain` (the default), `fill`), `muted`. Give it a size, for example
  `style={{ width: "100%", height: "100%" }}`. Its sound is mixed unless it is `muted`.
- A video shows the same picture of its file as in Remotion, at any frame rate and speed. The speed can change: `playbackRate` as a function on
  `@remotion/media`'s `<Video>` and `<Audio>` and on `<Sequence>`, or a `<Sequence from={frame}>` with another `trimBefore` in every frame. It costs one decoder, and the
  sound follows the speed.
- `smooth` on any of those videos makes the frames that a slowed clip lacks. Remotion does not have it (see Smooth slow motion).
- `stabilize` on any of those videos takes the shake out of a handheld clip. Remotion does not have it (see Steadying a shaky video).
- `reframe` on any of those videos fills its box with the part of the picture where the person is, instead of `objectFit`. Remotion does not have it (see From wide to tall).
- `<Tracked by={...}>` of `fullgpu-render/track` puts something on a face or on a thing that moves. Remotion does not have it (see Following faces and things).
- `<Matte by={...}>` of `fullgpu-render/matte` shows its children only through another layer. Remotion does not have it (see Track mattes).
- `<Audio>` / `<Html5Audio>` / `@remotion/media` `<Audio>`, and the sound of the video components: any number of files at once,
  `trimBefore`/`trimAfter`, `playbackRate`, `muted`, `loop`, and `volume` as a number or as a function of the frame (0 is the
  first frame the sound is heard; it starts again on every turn of a `loop`). As in Remotion, a different `playbackRate`
  keeps the pitch in `remotion`'s components and changes it in `@remotion/media`'s; set `preservePitch` to choose.
  A sound plays only on the frames where its component is mounted. Mono files play at full level on both channels.
  They also take `denoise`, `loudness`, `audioEffects` and `duck` (see Treating the sound), which Remotion does not have: it ignores them, and TypeScript only
  accepts them spread, `{...{ duck: true }}`.
- `src` of images, videos, sounds, GIFs and Lottie files, and `url()` in a `background`, can be an `https://` or `data:` URL. Downloads are kept for 14 days in the user's cache folder
  (`FULLGPU_MEDIA_CACHE` changes it).
- `<Sequence>` wraps children in an `AbsoluteFill` unless `layout="none"`, like Remotion, and `useCurrentFrame()`
  inside it starts at 0 at the sequence's `from`. `useVideoConfig().durationInFrames` is the sequence's duration.

### Canvases

What the project paints by itself needs packages that fullgpu-render does not install:

| To use | Install in the project | Notes |
|---|---|---|
| `<canvas ref>` with `getContext("2d")` | `npm install @napi-rs/canvas` | Paint in an effect that depends on the frame |
| `<canvas ref>` with `getContext("webgl")` or `"webgl2"` | `npm install @napi-rs/canvas @kmamal/gl@next` | The same. It is ANGLE, the WebGL of Chrome, and needs a GPU but no display |
| `<canvas ref>` with `getContext("webgpu")` | `npm install @napi-rs/canvas webgpu` | The same |
| `@remotion/three` | `npm install @remotion/three three @react-three/fiber @kmamal/gl@next` | Drawn with the `WebGLRenderer` of Three.js, as in Remotion: `ShaderMaterial`, `RawShaderMaterial`, `onBeforeCompile`, `postprocessing`, `@react-three/postprocessing`, and a renderer that you make yourself |
| `@remotion/three` on WebGPU | `npm install @remotion/three three @react-three/fiber webgpu` | `three` 0.167 or later. For node materials (TSL), a `WebGPURenderer` of yours, and every scene if `@kmamal/gl` is not installed: then what is written in GLSL is skipped with a warning |
| `<HtmlInCanvas>` with `effects` or `onPaint`, `makeHtmlInCanvasPresentation()`, `effects` on a transition | `npm install @napi-rs/canvas @kmamal/gl@next` | What you paint with: `2d` needs the first, WebGL the second (`webgpu`, for WebGPU and `@remotion/effects`) |
| `@remotion/skia` | `npm install @remotion/skia @shopify/react-native-skia` | Drawn on the CPU, the slowest of these. Give the size with `width` and `height`: there is no `onSize` |
| `@remotion/rive` | `npm install @remotion/rive @napi-rs/canvas` | Images deformed by a mesh are not drawn |
| `@remotion/effects`, and `effects` on `<Img>`, `<CanvasImage>`, `<Video>` and `<Solid>` | `npm install @remotion/effects webgpu @napi-rs/canvas` | Without them the content is drawn without effects, with a warning. An effect that only has a WebGL version, or your own `createEffect()` with `webgl2`, needs `@kmamal/gl@next` too |

- Each canvas is copied through the CPU on every frame (about 1.5 ms at 1080p with WebGL): use CSS and `<svg>` for what they can draw.
- HTML that goes through a canvas (`<HtmlInCanvas>`, your own shader transitions, `blurSlide()`) is drawn first by a second engine process, and costs about 15-20 ms per
  frame at 1080p. The transitions of `@remotion/transitions` that are a shader do not: they run inside the engine, unless they have `effects`.
- `@kmamal/gl` is a prerelease and needs Node 22. On Linux it uses the libraries `libX11`, `libXext` and `libxcb`, without a display, and there is no version for Alpine.
  `HEADLESS_GL_BACKEND=vulkan` (or `opengl`, `opengles`, `swiftshader`) chooses how it reaches the GPU, and `fullgpu doctor` says whether it works.
- As in a browser, a WebGL canvas is emptied before it is painted again, unless it was made with `preserveDrawingBuffer: true`. Paint every frame from
  `useCurrentFrame()`, not from the frame before: a render can be split between servers.
- To paint a video in a canvas, use `onVideoFrame` of `<Video>` or `<OffthreadVideo>`, or `drawImage()` with the `ref` of an `<Html5Video>`. Its colors
  (HDR too), rotation, transparency and timing are the same as in a video that is not in a canvas.
- `window.devicePixelRatio` is the `--scale` of the render, and 1 in the Studio. Three.js and Skia use it by themselves; for a sharp 2D canvas, multiply its
  `width` and `height` by it and keep the size in `style`.
- The fonts of the project (see Fonts) also work in the texts of 2D and Skia canvases. `local()` fonts, `size-adjust` and `ascent-override`, `descent-override` and
  `line-gap-override` do not, and give a warning. `matchFont()` of Skia draws a variable font with its default weight.
- The canvas of `<HtmlInCanvas>` keeps what `onPaint` painted in the frame before, as in Remotion: clear it first. It has `width` × `height` × `pixelDensity` pixels,
  whatever the `--scale`.

### CSS

Styles come from `style`, from classes and from stylesheets, with the cascade of a browser:

- **Stylesheets**: `import "./style.css"`, CSS modules (`import styles from "./x.module.css"`), `.scss` / `.sass` (needs `sass` in the project), `<style>` and
  `@import`. Selectors, specificity, `!important`, `@layer`, `@media`, `@supports`, nesting, `var()`, `::before` and `::after`.
- **Tailwind** 4 and 3, compiled with the `tailwindcss` of the project (`npm install tailwindcss`): the stylesheet with `@import "tailwindcss"` or the
  `@tailwind` lines only has to be imported by the entry. `tailwind.config.*` is read.
- `@keyframes`, `animation` and `transition` do not run (warning): animate from the frame.

Style properties the layout reads: {{CSS_PROPS}}.

- **Values**: px (also plain numbers), `%`, `em`, `rem`, `vw`, `vh`, `vmin`, `vmax`, `lh`, `rlh`, `in`, `cm`, `mm`, `pt`, `calc()`, `min()`, `max()`, `clamp()`.
  Colors: every CSS name, hex, `rgb()`, `hsl()`, `hwb()`, `lab()`, `lch()`, `oklab()`, `oklch()`, `color()`, `color-mix()`, `currentColor`.
- **Layout** is flexbox (Yoga) and grid. `display: block` (the default) stacks children vertically and stretches them; `display:
  flex` defaults to `flexDirection: "row"` like the web. `position: absolute` is relative to the parent box;
  `left` + `right` (or `top` + `bottom`) without a size stretch the box between them, as in CSS. `inset`, `aspectRatio`, `zIndex` and stacking contexts work.
  Margins between blocks collapse, flex items do not shrink below their content (`minWidth: 0` lets them), and sizes take `min-content`, `max-content` and
  `fit-content`.
- **Grid**: `gridTemplateColumns` / `gridTemplateRows` with px, %, `fr`, `auto`, `min-content`, `max-content`, `minmax()`, `fit-content()`, `repeat()` (also `auto-fill` and
  `auto-fit`), named lines and areas; spans, negative lines, `gridAutoFlow`, `gap`, and every `justify-*`, `align-*` and `place-*`. No `subgrid`.
- **Tables**: `<table>` with all its parts, and `display: table`, `inline-table` and `table-*` on any element (the missing boxes are added, so a lone `table-cell` with
  `verticalAlign: "middle"` centers). `tableLayout`, sizes in px and % on tables, columns, rows and cells, `colSpan`, `rowSpan`, `borderSpacing`, `borderCollapse`,
  `captionSide`, `emptyCells`, and the HTML attributes `width`, `height`, `align`, `valign`, `border`, `cellPadding`, `cellSpacing` and `bgcolor`. A `<tr>` or a `<td>` takes
  `opacity`, `transform` and `filter`, so rows can come in one by one. Not drawn: `visibility: collapse` on a column, `rules`, `frame`, and `align="left"` or `"right"` on a table.
- **Browser defaults** apply: text is black, 16 px, `"Times New Roman", serif`, weight 400, `line-height: normal`; headings, paragraphs, lists (with their markers),
  `strong`, `em`, `small`, `code`, `pre`, `blockquote`, `hr`, `sup`, `sub` and links look as in a page without styles. Set `fontFamily` explicitly.
- **Text**: a box whose children are all inline (`<span>`, `<strong>`, `<em>`, `<br>`...) is one paragraph, and each child
  keeps its own text styles. It also takes `background`, `padding`, `margin`, `border`, `borderRadius` and `boxShadow` (not in %):
  the box follows the text and is split where the line breaks, as in a browser. `transform` has no effect on it.
  - `textAlign` (also `justify`), `lineHeight`, `letterSpacing`, `wordSpacing`, `textIndent`, `textTransform`, `whiteSpace`, `wordBreak`, `overflowWrap`,
    `textWrap: "balance"`, `textOverflow: "ellipsis"`, `WebkitLineClamp`, `fontVariant*`, `fontFeatureSettings`, `verticalAlign`.
  - `textShadow` (any number of shadows) and `textDecoration` (`underline`, `overline`, `line-through`, with
    `textDecorationColor` and `textDecorationThickness`; `wavy`, `dotted`, `dashed` and `double` are drawn solid, with a warning).
  - Gradient text: `backgroundImage` with `backgroundClip: "text"` and a transparent `color` or `WebkitTextFillColor`. Outlines: `WebkitTextStroke`, with
    `paintOrder: "stroke"` to keep the stroke behind the letters.
  - A line break in the source is a space unless `whiteSpace` keeps it; `<br>` always breaks.
- **Words that move on their own**: give the child `display: "inline-block"` (or `"inline-flex"`). It is then a box that
  takes its place in the line, wraps with the text and sits on its baseline, and `transform`, `filter`,
  `opacity`, `margin`, `padding`, `background`, `border`, `borderRadius` and `width`/`height` work on it. Animating
  `transform` never moves the other words. Spaces go between the boxes, not inside them:
  `{words.map((w, i) => <Fragment key={i}><span style={{ display: "inline-block", transform }}>{w}</span>{" "}</Fragment>)}`.
- Text enlarged with `scale` stays sharp: the engine also draws it at 2x, 4x, 8x... when a draw needs it. Texts and SVGs
  are drawn shortly before the frame that shows them and dropped from GPU memory when it fills up, so a text that changes on
  every frame of a long video is fine.
- **Boxes**: `background` with several layers, each a color, `linear-gradient()`, `radial-gradient()`, `conic-gradient()` (also `repeating-`, up to 32 stops) or
  `url()`, with `backgroundSize`, `backgroundPosition`, `backgroundRepeat`, `backgroundOrigin` and `backgroundClip`; `border` per side, solid, dashed, dotted, double,
  inset or outset; `borderRadius` per corner, also elliptical; any number of `boxShadow`, with spread and `inset`; `outline`; `opacity`; `visibility`.
- **Images and videos**: `objectFit` and `objectPosition`. An `<Img>` without a size takes the size of its file, and photos are turned as their EXIF data says.
  Inside a line of text they sit on its baseline.
  Use `<Video>` and `<Audio>` from `@remotion/media`: a plain `<video>` stays on its first frame and a plain `<audio>` is not heard, with a warning, as nobody plays them.
  Pictures and texts can be as large as the GPU's textures (32768 px per side on recent NVIDIA cards); beyond that they are drawn at a lower resolution.
- **Transforms**: every function of `transform`, 2D and 3D, and `rotate`, `scale`, `translate`, `transformOrigin`, `perspective`, `perspectiveOrigin`, `transformStyle:
  "preserve-3d"`, `backfaceVisibility`.
- **Effects**: `chromaKey` and `grade`, props of any element that Remotion does not have (see Color and green screen); `filter` and `backdropFilter` with every function except `url()`; `mixBlendMode` (all of CSS, and `plus-lighter`), `isolation`.
- **Clipping and masking**: `overflow: "hidden"` (with the rounded corners); `clipPath` with `inset()` (and `round`), `circle()`, `ellipse()` or `polygon()` (up to 32
  points); `mask` and `maskImage` (also `WebkitMask...`) with any number of layers, each a gradient or the `url()` of an image, and `maskSize`, `maskPosition`, `maskRepeat`,
  `maskOrigin`, `maskClip`, `maskMode: "luminance"` and `maskComposite` (`"exclude"` over a `content-box` layer is the usual border with a gradient).
- **`<svg>`**: icons, lines, charts. Paths and basic shapes, groups, gradients, patterns, `<clipPath>`, `<mask>`, filters, `<text>`,
  `<use>`, `strokeDasharray` / `strokeDashoffset` (lines that draw themselves), `currentColor`, and `transform`, `transformOrigin` and
  `transformBox: "fill-box"` in the `style` of its children. The `<svg>` itself is a box: it takes size, margin, `opacity`,
  `transform`, `filter`, `background` and so on, and sits in a line of text like an icon. `<foreignObject>` is skipped with a warning. `<Img src="x.svg">` works too.
  An `<svg>` whose content changes is drawn again on every frame (on the CPU, in parallel); one that only moves, scales or
  fades is drawn once per size.
- **Form elements**: `<button>`, `<input>` of every `type`, `<textarea>`, `<select>` (closed, or a list with `size` / `multiple`), `<label>`, `<fieldset>` and `<legend>`,
  `<progress>`, `<meter>`, `<output>`, `<details>` and `<summary>`, `<dialog open>`. Without styles they look as in Chrome on Linux; any style of yours, inline or in a
  stylesheet, wins, and `appearance: "none"` leaves a plain box. Like in a browser, they do not inherit the font and the color unless a style says so (`font: "inherit"`,
  Tailwind). `accentColor`, `colorScheme`, `fieldSizing`, `::placeholder`, `::file-selector-button`, `::marker` and `:checked`, `:disabled`, `:placeholder-shown`... work.
  - They show what their props say: drive `value`, `checked` and `open` from the frame, e.g. `value={text.slice(0, Math.floor(frame / 3))}`. Nothing has the focus, not even
    with `autoFocus`, as in a Remotion render: draw the caret with a `<span>` next to the text in a box of your own.
  - Give fields a `width`: the default one depends on the font, and in fonts that are not measured it is an estimate, with a warning.

- **`<iframe>`** and `<IFrame>`: only a browser can draw a web page, so a render that has one, and no other, takes a picture of it with a browser that is already
  installed: Chrome, Chromium, Edge, Brave, or the program in `FULLGPU_CHROME`. None is ever downloaded; without one, a warning says what to install.
  - `src` (a URL, `staticFile("page.html")` with its own styles, scripts and images, a `data:` or `blob:` URL), `srcDoc`, `width`, `height`, `sandbox`, `allow`,
    `delayRenderTimeoutInMilliseconds` and `delayRenderRetries` work as in Remotion. The background is transparent unless the page paints one, and the page is
    drawn at the size it is shown, so its text stays sharp when it is enlarged.
  - The page is drawn once, when it has loaded and stopped changing, and used for every frame. What moves by itself (CSS animations, timers, videos) is still,
    with a warning. To animate it, make it depend on the frame: `srcDoc={html(frame)}` or ``src={staticFile("page.html") + `?frame=${frame}`}``. Each different page
    takes about 50 to 100 ms at 1280x720.
  - `onLoad` is called when the element appears, before the picture is taken. A `ref` stays empty: there is no `contentWindow` or `postMessage`.
  - Each render uses a new temporary profile, so nobody is logged in.

Not supported (reported as warnings by `check` and skipped): `@keyframes`, `transition`, `@container`, `::first-letter`, `subgrid`, `url()` filters,
`backgroundBlendMode`, `backgroundAttachment: "fixed"`, `mask` with `url(#id)`, `maskBorder`, `clipPath` with `path()` or `url()`,
`toneFrequency`, `audioStreamIndex`.

## In a web page

`npx fullgpu bundle src/index.tsx Promo --out public/promo` writes `player.js` (the player, the composition and its stylesheets, without dependencies), `assets/` with the media
and the fonts it uses and an example `index.html`. It needs no GPU. The page draws the composition live in the visitor's browser, with the same shaders as the engine:

```html
<script type="module" src="promo/player.js"></script>
<fullgpu-player composition="Promo" props='{"title":"Hello"}' controls loop style="width: 100%"></fullgpu-player>
```

- Attributes: `src` (a `player.js`), `composition`, `props` (JSON), `base` (folder of the media), `controls`, `loop`, `autoplay`, `muted`, `volume`, `playbackrate`,
  `initialframe`, `inframe`, `outframe`, `resolution` (`"auto"` or a factor), `noclick`, `nokeyboard`.
- Methods: `play()`, `pause()`, `toggle()`, `seekTo(frame)`, `getCurrentFrame()`, `isPlaying()`, `setVolume()`, `mute()`, `unmute()`, `requestFullscreen()`... Events:
  `loadedmetadata`, `frameupdate`, `timeupdate`, `play`, `pause`, `ended`, `seeked`, `waiting`, `error`...
- Stylesheets, Tailwind and fonts look the same as in the render. Font files of the project are copied to `assets/`; Google Fonts and other fonts from
  the web are downloaded by each visitor. Files that the code or a stylesheet imports go to `assets/imported/`, with a hash in the name.
- `useEffect`, `delayRender()`, `fetch()` and `measureText()` work as in a render. `getStaticFiles()` is empty and warns.
- The page looks like the video: 3D transforms, filters, color grading and green screen, blend modes, backdrops, gradients, borders, shadows, text strokes, grid, shader transitions, everything that
  a render draws.
  The layout is the one of the video, whatever the size of the player.
- **Canvases** use the 2D, WebGL and WebGPU of the browser: `<canvas>`, `@remotion/three`, `@remotion/skia`, `@remotion/rive`, `effects` and `bitmap()`. They do
  not need the npm packages `webgpu`, `@kmamal/gl` and `@napi-rs/canvas`, and only Skia paints on the CPU. Three.js uses its WebGL renderer, so without `@kmamal/gl` a
  page also shows the GLSL materials that a render skips: check them with `fullgpu still`. While a composition has canvases, no frame is prepared ahead.
- **`<iframe>`** is not drawn in the player, with a warning: a page cannot be put in a canvas. A render of the bundle does draw it.
- **Videos** are decoded by the browser, with their rotation and transparency, also when their speed changes or they go backwards, and so are their sounds. A file that it cannot decode (ProRes, MPEG-4 Part 2, MJPEG, HEVC in some browsers) is not
  shown, and an `error` event gives its name: H.264, VP9 and AV1 are safe. HDR and BT.2020 videos are shown with the colors of the browser, and a warning says that
  they are not the ones of the render.
- Sounds have the same effects as in a render, computed in the page. The first time a file with `denoise` or `loudness` plays, it is read whole. After a seek,
  effects start from silence, so a reverb takes a moment to build up; `duck` may start to lower the music a little later than in a render.
- Media and fonts from other sites need CORS. If the props choose the media, bundle with `--all-assets`. In browsers without `ImageDecoder` a GIF shows its first
  frame and warns. A composition without a background is shown on black, like in an MP4.
- What the page cannot show gives a `warning` event and a line in the console, once.
- It needs WebGPU: Chrome and Edge, Safari 26, and Firefox on Windows and Apple silicon; on Linux, recent Chrome with some GPUs, and Firefox with
  `dom.webgpu.enabled` on in `about:config`. Elsewhere it shows the element's own children. Tested in Chrome and Firefox on Linux, not in Safari. Firefox cannot
  read video frames directly in WebGPU, so they are copied and big videos may skip frames, and it draws `fontVariant*` and `fontFeatureSettings` only with the fonts of the
  project, not with installed ones. Serve the page over HTTP, not `file://`.

In a React app, `import { Player, Thumbnail } from "fullgpu-render/player"` takes the props and `ref` methods of `@remotion/player` (`component`, `inputProps`,
`durationInFrames`, `fps`, `compositionWidth`, `compositionHeight`, `controls`...), and `base`, the URL of the media folder. The app's bundler must resolve
these packages to ours. With Vite:

```js
const ours = { remotion: "remotion", "@remotion/media": "media", "@remotion/gif": "gif", "@remotion/layout-utils": "layout-utils",
  "@remotion/motion-blur": "motion-blur", "@remotion/preload": "preload", "@remotion/transitions": "transitions" };
export default { resolve: { alias: Object.entries(ours).map(([name, own]) => ({
  find: new RegExp(`^${name}${own === "transitions" ? "(/.*)?" : ""}$`), replacement: `fullgpu-render/${own}`, // also @remotion/transitions/fade...
})) } };
```

- The styles of the page do not reach the composition, so a `className` does nothing and warns. Pass the compiled stylesheet as text in the `css` prop:
  `import css from "./video.css?inline"` and `<Player css={css} />` (in Vite; it also works with Tailwind). Inline styles and a `<style>` inside the composition work.
- Fonts that the page loads work, also with `@remotion/google-fonts` and `@remotion/fonts`.
- React contexts outside the `Player` do not reach the composition: pass `inputProps`.
- `staticFile()` gives a full URL from `base` inside a component. Outside, before the first `Player` opens, it only gives the relative path.
- `<canvas>` works, but `@remotion/three`, `@remotion/skia`, `@remotion/rive`, `@remotion/effects`, `@remotion/lottie`, `@remotion/media-utils`, `@remotion/gsap`,
  `@remotion/rough-notation` and `@remotion/light-leaks` only work in a page made with `fullgpu bundle`.

## On other machines

`npx fullgpu serve --entry promo=src/index.tsx` turns a machine with a GPU into a render server, and this renders on it from any other:

```js
import { renderOnServer } from "fullgpu-render/remote";

await renderOnServer({
  url: ["https://gpu-1.example", "https://gpu-2.example"], token: process.env.FULLGPU_TOKEN,
  entry: "promo", composition: "Promo", props: { title: "Hello" }, out: "promo.mp4",
  onProgress: ({ progress }) => console.log(progress),
});
```

- With several servers each one renders a part, and the parts are joined here with ffmpeg without encoding again. On a single GPU splitting is slower.
- A server only renders its `--entry` projects. `--allow-bundles` also accepts folders made with `fullgpu bundle` (`bundle: "out/web"` instead of `entry`): their
  code runs on the server, so give the token only to people you trust.
- It listens on this computer unless you pass `--host`, which then needs a token (`FULLGPU_TOKEN`). It speaks plain HTTP: put HTTPS or a VPN in front.
- A request that brings props cannot choose what the server reads. A URL (media, font or stylesheet) loads if it is whole in the project's code or
  stylesheets. The others are refused; with `--allow-remote-media` they load, but only from public addresses.
- An `<iframe>` is not drawn, with a warning, unless the server has `--allow-iframes`. Its pages can then read the media folder and load anything from public
  addresses, also when a request chooses the page, and nothing from this machine or its network. Do not run such a server as root: the browser would work without its sandbox.
- `fetch()` in your code can complete a URL with the props (`https://api.example.com/users/${id}`) if the site is written in the code and is public. To reach
  this machine or its network, the whole URL must be in the code. Each redirect is checked too.
- Components can only read files from the media folder and files that the code imports. These rules do not cover other ways to use the network or the disk from
  Node, such as `node:http` or `node:fs` in your own code.
- `renderOnServer` takes the output options of `render` (`codec`, `crf`, `scale`, `frames`, `muted`...), and `stillOnServer` renders images. Only h264, h265 and av1 can be split.
- [`examples/cloud`](https://github.com/WassimAarab08/fullgpu-render/tree/main/examples/cloud) has a Dockerfile and a worker for Runpod serverless, not tested yet on a real cloud.

## Limits and pitfalls

- There is no limit of elements per frame. What costs is layers as large as the frame: `filter`, `backdrop-filter`, blend modes other than `screen` and `plus-lighter`.
- Fonts that are not in the project come from the system: declare them (see Fonts) or give a fallback list.
- Intersecting planes in `preserve-3d` are sorted by depth, not cut where they cross.
- Renders are deterministic: the same code, props and media give the same frames. The page of an `<iframe>` is as deterministic as its own code.
- When the GPU is missing or busy the engine fails with an error from wgpu or ffmpeg; run `npx fullgpu doctor`.
- A video that finds the GPU without memory waits for it up to 4 seconds and then is decoded on the CPU, with a warning. It is slower and its pixels differ slightly: run
  fewer renders at once if they have to be identical.
- If the engine crashes in the middle of a render, the command ends with exit code 1 and the reason. In the Studio, the frame shows the error and the next one starts the engine again.
