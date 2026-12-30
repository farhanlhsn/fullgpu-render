---
name: fullgpu-render
description: Make, edit and render videos in code with fullgpu-render, which renders entirely on an NVIDIA GPU with no headless browser. Use when the user wants a programmatic video (promo, explainer, social clip, animated chart, captions, narration from a script), wants to render a Remotion project faster or without Chrome, or mentions fullgpu-render or the `fullgpu` CLI.
---

# Making videos with fullgpu-render

fullgpu-render turns code into an MP4: clips are decoded with NVDEC, frames are composited on the GPU and encoded with
NVENC. You write the video either as an **SDK composition** (`.mjs`) or as a **Remotion project** (`.tsx`), and drive
everything through the `fullgpu` CLI with `--json`.

The complete reference (every SDK option, the supported Remotion API and CSS, the JSON shapes) is
`node_modules/fullgpu-render/docs/llms-full.txt` once installed, or
https://raw.githubusercontent.com/WassimAarab08/fullgpu-render/main/docs/llms-full.txt. Read it before writing anything
beyond the templates below.

## 1. Set up and check the machine

```bash
npm install --allow-git=root github:WassimAarab08/fullgpu-render#v0.6.0
npx fullgpu doctor --json
```

`doctor` must report `ok: true`: it needs an NVIDIA GPU (Windows or Linux x64), `ffmpeg` with `h264_nvenc` and CUDA on
the PATH, and Node 22+. If a check fails, tell the user its `fix` text; do not try to render without a GPU. The engine
binary downloads on the first render.

If you have the tools of its MCP server (`still`, `render`, `guide`...), use them instead of the commands below, which have the same names: `still` and `look` show you the pictures
directly. To give them to an assistant without a terminal: `claude mcp add fullgpu -- npx fullgpu mcp`, or `npx fullgpu mcp --help` for the others.

## 2. Choose the format

- The user already has a Remotion project, or wants React components: keep the `.tsx`, render it as is.
- Otherwise prefer the **SDK**: smaller surface, every engine feature, nothing unsupported to trip over.

## 3. The loop: check, look, fix

Never render the whole video blind. Work in this order and read every JSON result:

1. `npx fullgpu compositions <entry> --json`: ids, size, fps, duration.
2. `npx fullgpu check <entry> [id] --json`: compiles every frame without rendering.
   - `errors` (missing media or fonts) must be fixed: `ok` is false and it would not render.
   - `warnings` name what will be skipped or replaced (`@keyframes`, a font that is not installed...). If it matters, rebuild it with
     supported features instead of leaving it out silently.
3. `npx fullgpu still <entry> [id] shots/frame.png --frame 0,30,75,140 --json`, then **open the PNGs and look at them**.
   Pick frames where something happens: the first frame, mid-entrance, the busiest moment, the last frame. Check
   overlap, cut-off text, contrast, alignment and that every element is where you meant it.
4. Fix and repeat 2-3. A still takes about a second.
5. `npx fullgpu render <entry> [id] out.mp4 --json` and report `out`, `durationSeconds` and `renderFps` to the user.

If the user wants to look and adjust things themselves, start `npx fullgpu studio <entry>`: a live preview with a timeline and a form for the props.

The extension of the output chooses the format: `.mp4` (H.264; `--codec h265` or `av1` for smaller files), `.mov` (ProRes, for editors), `.mxf` (DNxHR, for broadcast), `.webm`, `.gif`, `.mp3`. Add
`--crf 18` for more quality, `--frames 60-119` for a part, `--scale 0.5` for a quick draft. Transparent video: `--prores-profile 4444` with `.mov`, or `--pixel-format
yuva420p` with `.webm`. HDR: `--hdr hlg` or `--hdr pq` (HDR10); only useful when the composition has HDR videos.

Media paths and `staticFile()` resolve from `--public-dir` (default `./public` for Remotion entries, else the current
directory). Pass `--props '<json>'` for Remotion input props.

## 4. Templates

SDK composition (`video.mjs`), coordinates in px, text positioned by its **center**:

```js
import { composition, rect, text, image, group, sequence, spring, interpolate } from "fullgpu-render";

export default composition({ width: 1920, height: 1080, fps: 30, durationInFrames: 150 }, ({ frame, fps }) => {
  const enter = spring({ frame, fps, config: { damping: 200 } });
  return [
    rect({ x: 0, y: 0, width: 1920, height: 1080, gradient: { from: "#0B1020", to: "#1D3A8A", angle: 135 } }),
    group({ x: 960, y: 500 - 40 * (1 - enter), opacity: enter }, [
      text({ text: "Your headline", x: 0, y: 0, size: 110, weight: 800, color: "#FFFFFF", font: "Inter, Segoe UI, sans-serif" }),
    ]),
    sequence({ from: 25 }, (f) => [
      rect({ x: 660, y: 620, width: 600, height: 84, radius: 42, color: "#FFFFFF", opacity: interpolate(f, [0, 15], [0, 1], { extrapolateRight: "clamp" }) }),
      text({ text: "Call to action", x: 960, y: 662, size: 36, weight: 700, color: "#0B1020" }),
    ]),
  ];
});
```

Remotion component (`src/index.tsx`), standard Remotion code:

```tsx
import React from "react";
import { AbsoluteFill, Composition, registerRoot, spring, useCurrentFrame, useVideoConfig } from "remotion";

const Title: React.FC<{ text: string }> = ({ text }) => {
  const frame = useCurrentFrame();
  const { fps } = useVideoConfig();
  const s = spring({ frame, fps, config: { damping: 200 } });
  return (
    <AbsoluteFill style={{ background: "#0B1020", justifyContent: "center", alignItems: "center" }}>
      <h1 style={{ margin: 0, fontFamily: "Inter, Segoe UI, sans-serif", fontSize: 110, color: "white", opacity: s }}>{text}</h1>
    </AbsoluteFill>
  );
};

registerRoot(() => <Composition id="Title" component={Title} durationInFrames={120} fps={30} width={1920} height={1080} defaultProps={{ text: "Hello" }} />);
```

## 5. Rules that avoid most mistakes

- Animate only from the frame (`useCurrentFrame()`, `frame` in the SDK): frames may be drawn in any order, so do not count them in
  state or refs.
- Set `fontFamily` (React) or `font` (SDK). For fonts that are not installed use `@remotion/google-fonts/Inter` or `@font-face` in React, and
  `composition({ fonts: [{ family, src }] })` in the SDK. React text without a family renders in Times New Roman, as in a browser.
- `className`, stylesheets and Tailwind work in React components (install `tailwindcss` in the project). `@keyframes` and `transition` do not run.
- Form elements (`<button>`, `<input>`, `<select>`...) are drawn as in Chrome. Drive `value` and `checked` from the frame; there is no focus or caret, so draw it with a `<span>`.
- Give `<Video>` and `<Img>` a size. `<Video>` defaults to `objectFit: "contain"`; use `cover` for screens.
- Audio: any number of `<Audio>` files play together, with `volume` (a number, or a function of the frame for fades),
  `playbackRate` and `loop`. A `<Video>` plays its own sound: pass `muted` if you do not want it, and do not add an `<Audio>`
  with the same file on top. In the SDK, `video()` is silent unless you pass `volume`.
- Music under a voice: `duck` on the music lowers it while the voice plays; do not write that curve by hand. `loudness={-16}` evens out voices, `denoise` cleans a noisy
  recording, and `audioEffects` has EQ, compressor, limiter and reverb. `--loudness -14` sets the level of the final mix. Details in "Treating the sound" of the reference.
- Captions of a voice or a video: run `npx fullgpu transcribe voice.mp3 public/captions.json --language id --json` and draw them from that file; never write the times by
  hand. In React use `createTikTokStyleCaptions()` of `@remotion/captions`, in the SDK `captionPages()`. Read the text before rendering: names are often misspelled, so
  pass them with `--prompt "Name, Other name"` or correct the JSON. The first run takes minutes (574 MB of model, and a build). Details in "Captions from a voice" of the reference.
- Captions that a broadcaster asks for (closed captions, CEA-608, SCC, teletext), which the viewer turns on: `--captions public/captions.json` in `render`, with `--teletext 888
  --captions-language ind` for teletext in a `.ts`, or `npx fullgpu captions captions.json out.mp4 --video in.mp4 --json` for a video that exists. For social networks they are not
  what you want: draw the captions in the picture. Details in "Captions for television" of the reference.
- A narrated video: write the script as plain text, one paragraph per scene, and run `npx fullgpu speak script.txt public/voice.wav public/captions.json --scenes
  public/scenes.json --fps 30 --voice "A warm young woman, lively and clear" --json` (the fps of the composition) **before** the composition: each scene lasts what that file
  says. Write prices, long numbers, acronyms and difficult names as `{Rp 1.250.000|satu juta dua ratus lima puluh ribu rupiah}` (shown|said), and put how to read a paragraph at
  its start: `(cheerful) ...`. Read `warnings`: each one is a place that still sounds wrong; rewrite it and run it again. You cannot hear the result, so ask the user to listen
  to it. For the next video of a series, `--like` the first voice file. It downloads 3.6 GB the first time: tell the user before. Details in "A voice from a script" of the reference.
- Pieces of a long or finished video: run `npx fullgpu scenes film.mp4 scenes.json --fps 30 --json` (the fps of the composition) and take the scenes from that file; do not
  look for the cuts by eye. In React, `trimBefore={s.startFrame} trimAfter={s.startFrame + s.durationInFrames}`; in the SDK, `startFrom: s.startFrame / fps`. It does not say
  what is in each one: look at a still of its middle before choosing. Add `--no-dissolves` if the footage has none. Details in "Scenes of a video" of the reference.
- Clips shot with different cameras or light that are cut together: run `npx fullgpu match cam-b.mp4 cam-a.mp4 src/cam-b.json --preview out/match.png --json` for each clip
  against the best looking one, import the JSON and pass it as `grade={grade}`. Look at the preview. If `by` is `"overall"` they had too little in common and it is only a rough
  guess: choose with `--at` and `--reference-at` seconds that show the same place or person. Do not guess the numbers of a `grade` by eye when there is a clip to match.
  Details in "Matching the color of two clips" of the reference.
- A shaky handheld clip: run `npx fullgpu stabilize public/walk.mp4 src/walk.json --json`, import the JSON and pass it as `<Video stabilize={steady}>` (`stabilize` in the
  SDK's `video()`), with the same file and any trim or speed. It enlarges the picture up to 20 %, so check with stills that nothing important is lost at the edges, and lower
  `--max-zoom` if it is. Read `warnings`: they say where it still shakes. Do not use it on footage from a tripod or on a shake that is there on purpose. Details in "Steadying a
  shaky video" of the reference.
- A wide clip for a tall or square video (Reels, TikTok, Shorts): run `npx fullgpu reframe public/talk.mp4 src/talk.json --aspect 9:16 --json`, import the JSON and pass it as
  `<Video reframe={crop}>` (`reframe` in the SDK's `video()`), with the same file and any trim or speed. It keeps the main person of each scene in the picture. Read `warnings`: they
  say how much of the video has nobody to follow, or people too far apart to be seen together. Look at a still of each scene: it does not know who is speaking, it cuts titles that
  are part of the picture, and it can miss animals and drawings. Details in "From wide to tall, following the person" of the reference.
- To check a color correction, or whether a shot is too dark, burnt or tinted, measure it instead of guessing: `npx fullgpu scopes public/shot.mp4 --at 2,8 --json`, or on the picture of a `still`.
  How to read the numbers is in "Measuring the light and the color" of the reference.
- Hide faces, or make a label, an arrow or a color correction stay on something that moves: run `npx fullgpu track public/talk.mp4 src/faces.json --faces --json`, or with
  `--box "car=420,180,90,60@12.5"` (pixels of the video and the second when it is there), and put `<Tracked by={faces} {...sameProps}>` of `fullgpu-render/track` over the `<Video>`, with the
  same `src`, `style` and times (`tracked()` in the SDK). Do not guess positions with keyframes. For just a video with the faces blurred: `npx fullgpu track talk.mp4 safe.mp4 --faces`.
  It can miss a face: tell the user to watch the whole result before publishing it. Details in "Following faces and things" of the reference.
- When someone wants to go on in Premiere Pro or DaVinci Resolve: run `npx fullgpu timeline src/index.tsx MyVideo project/ --json` and give them the whole folder. Name every
  `<Sequence>` first, because those names are what they see on the tracks. Read `warnings`: each one is a video that was rendered and cannot be edited there, with the reason. Say
  that texts and effects are rendered layers. It has not been tried inside those editors yet: ask them to check that it opens. Details in "Going on in a video editor" of the reference.
- Slow motion: `<Video smooth playbackRate={0.25}>` (`smooth: true` in the SDK's `video()`) makes the frames that are missing by following the motion, instead of repeating
  frames. Use it whenever a clip plays slower than it was shot, and look at a still in the middle of the fastest motion: what is very fast or blurred can come out
  deformed, and then a speed closer to 1 looks better. Details in "Smooth slow motion" of the reference.
- Something seen only through another layer (a video inside a title, a wipe with a soft edge, black and white footage that uncovers a scene): `<Matte by={<Title />}>` from
  `fullgpu-render/matte`, with `mode="luma"` to go by the light and `invert` for a hole; in the SDK, `group({ matte: text(...) }, video(...))`. For the shape of an image, a
  CSS `mask` with `url()` is enough. Details in "Track mattes" of the reference.
- Green screen and color: `chromaKey` (`true`, or `{ color, tolerance, shrink }` with the color taken from the footage; look at a still with `view: "matte"` to adjust it) and
  `grade={{ exposure: 0.3, temperature: 10, contrast: 1.1, lut: staticFile("film.cube") }}` on any element. Do not imitate them with `filter` or canvas code. Details in
  "Color and green screen" of the reference.
- 3D transforms, filters, `backdropFilter`, blend modes, CSS grid and `<table>` work as in a browser. A blur or a backdrop as large as the frame is the most
  expensive thing you can draw; dozens of them slow the render down.
- Icons, lines and charts: use `<svg>` (icon packages such as lucide-react, `@remotion/shapes`, `@remotion/paths` and d3 scales
  work), or `svg({ svg: "<svg viewBox=...>", x, y, width, height })` in the SDK. To make a line draw itself, animate
  `strokeDashoffset`. To move or scale a finished drawing, put the `transform` on the `<svg>` or a parent, not on its insides: it is
  then drawn once instead of on every frame.
- `<canvas>`, `@remotion/three`, `skia`, `rive` and `effects` work, and need packages in the project: `@napi-rs/canvas` for canvases, `@kmamal/gl@next` for
  WebGL, GLSL and Three.js, `webgpu` for effects. The error or warning gives the `npm install` command. Without `@kmamal/gl`, Three.js runs on `webgpu`
  and GLSL is skipped. A canvas is slower than CSS or `<svg>`: use it only for what they cannot draw.
- `<iframe>` needs an installed Chrome, Chromium, Edge or Brave (or `FULLGPU_CHROME`) and is a still picture of the page: to animate it, put the frame in its
  `srcDoc` or `src`. Each different page takes 50 to 100 ms, so prefer components for what they can draw.
- Style single words inside a paragraph with inline children (`<span style={{ color, fontWeight, fontStyle }}>`), or in
  the SDK with `text: ["one ", { text: "word", color: "#F472B6" }]`. To move, scale, rotate or blur words one by one, add
  `display: "inline-block"` to the span (a plain inline span ignores `transform`, as in a browser) and keep the spaces
  between the spans; in the SDK, give the piece `x`, `y`, `scale`, `rotate` or `blur`.

## 6. When something fails

| Symptom | What to do |
|---|---|
| `missing media: x.mp4 (looked in ...)` | Point `--public-dir` at the folder that has it, or fix the path. |
| `The entry registers several compositions` | Pass the composition id. |
| `... is not supported yet by fullgpu-render` on bundle | That `@remotion/*` package is not available: remove it or replace it. |
| `frame N is outside the composition` | Frames go from 0 to `durationInFrames - 1`. |
| `npm error code EALLOWGIT` | npm 12 installs from GitHub only when asked: use `--allow-git=root`, or put `allow-git=root` in the `.npmrc` of the project. |
| `Could not download the engine for vX (HTTP 404)` | No binaries for that version or no network: set `FULLGPU_BIN` to an engine binary. |
| `The engine ... is older than this copy of fullgpu-render` | Do what it says: install the released version, or build the engine and set `FULLGPU_BIN`. |
| `... is decoded on the CPU ...: the GPU has no room left for it` | Several renders at once fill the GPU: run fewer. |
| `text sizes are estimated ...` warning from `check` | The engine was not available; line breaks may differ. Use `still` to confirm. |
| Centered lines are not centered | Use `<br>` or `whiteSpace: "pre"` for line breaks; a plain `\n` is a space, as in CSS. |
| `doctor` fails on NVENC or CUDA | Install an ffmpeg build with NVENC and CUDA (on Windows: gyan.dev "full"). |
| `font "X" is not installed and the project does not load it` warning | Declare the font (see section 5), or choose one that is installed. |
| `... needs the npm package "webgpu"`, or `needs "three" in your project` | Run the `npm install` of the message in the project. |
| `X.css uses Tailwind, and the project does not have it` | `npm install tailwindcss` in the project. |
