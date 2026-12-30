<p align="center">
  <img src="docs/logo.png" width="120" alt="fullgpu-render logo">
</p>

<h1 align="center">fullgpu-render</h1>

<p align="center">
  <b>Write videos in code. Render them entirely on the GPU.</b><br>
  A Remotion-style API (<code>spring</code>, <code>interpolate</code>, sequences) with a native engine:
  NVDEC → wgpu → NVENC. No headless browser, no screenshots, no CPU encode.
</p>

<p align="center">
  <a href="https://github.com/WassimAarab08/fullgpu-render/actions/workflows/ci.yml"><img alt="CI" src="https://github.com/WassimAarab08/fullgpu-render/actions/workflows/ci.yml/badge.svg"></a>
  <img alt="License: MIT OR Apache-2.0" src="https://img.shields.io/badge/license-MIT%20OR%20Apache--2.0-blue">
  <img alt="Rust 1.89+" src="https://img.shields.io/badge/rust-1.89%2B-orange">
  <img alt="Node 22+" src="https://img.shields.io/badge/node-22%2B-green">
  <img alt="Status: early" src="https://img.shields.io/badge/status-early%20preview-yellow">
</p>

<p align="center">
  <img src="docs/examples/app-promo.gif" width="560" alt="App promo rendered with fullgpu-render: kinetic headline, a phone springing in and a live fitness UI">
</p>

<p align="center"><b>23× faster than Remotion</b> on the same scene and laptop · every example below renders in 2–4 seconds<br>
New in 0.4: <a href="#bring-your-remotion-components">render your Remotion components as they are</a> (early)</p>

---

## Examples

Every clip here is a single `.mjs` file in [`examples/`](examples/), rendered with `npx fullgpu render <file> <out.mp4>`.

<table>
<tr>
<td width="50%"><img src="docs/examples/benchmark-story.gif" alt="Animated bar chart of the benchmark"><br>
<b><a href="examples/benchmark-story.mjs">benchmark-story</a></b> — data story with spring-driven bars, counting labels and a punchline. 270 frames in 2.0 s.</td>
<td width="50%"><img src="docs/examples/multilingual-titles.gif" alt="Kinetic typography in seven scripts"><br>
<b><a href="examples/multilingual-titles.mjs">multilingual-titles</a></b> — kinetic type in 7 scripts (Arabic RTL, Chinese, Cyrillic…) over color-shifting gradients. 264 frames in 1.6 s.</td>
</tr>
<tr>
<td><img src="docs/examples/social-vertical.gif" width="220" alt="Vertical social clip with word-by-word captions"><br>
<b><a href="examples/social-vertical.mjs">social-vertical</a></b> — 9:16 clip: full-bleed video (cropped like <code>object-fit: cover</code>), story progress bar, one-word-at-a-time captions. 300 frames in 3.1 s.</td>
<td><b><a href="examples/app-promo.mjs">app-promo</a></b> (top of this page) — product promo: two-line headline with springs, CTA with glow, a phone rising in and a fitness app UI built from shapes (cards popping in, a step counter, animated bars). 240 frames in 3.2 s.<br><br>
<b><a href="examples/launch-video.mjs">launch-video</a></b> — the project's own 24-second launch video (4:5), which plays the other examples inside cards. 720 frames in 4.7 s. Download the MP4s from the <a href="https://github.com/WassimAarab08/fullgpu-render/releases/latest">latest release</a>.</td>
</tr>
</table>

## Write a video

```js
// hello.mjs
import { composition, rect, text, group, spring, interpolate } from "fullgpu-render";

export default composition({ width: 1920, height: 1080, fps: 30, durationInFrames: 90 }, ({ frame, fps }) => {
  const pop = spring({ frame, fps, config: { damping: 12 } });
  return [
    rect({ x: 0, y: 0, width: 1920, height: 1080, gradient: { from: "#0B0F24", to: "#26136B", angle: 135 } }),
    group({ x: 960, y: 540, scale: 0.6 + 0.4 * pop, opacity: pop }, [
      text({ text: "Hello, GPU", x: 0, y: 0, size: 160, weight: 900, color: "#7CF3CF" }),
    ]),
    text({ text: "rendered with fullgpu-render", x: 960, y: 700, size: 40, color: "#C9C6F5",
           opacity: interpolate(frame, [20, 40], [0, 1], { extrapolateLeft: "clamp", extrapolateRight: "clamp" }) }),
  ];
});
```

```bash
npx fullgpu render hello.mjs hello.mp4
```

If you know Remotion you already know the model: a composition is a function of the frame. `interpolate`,
`spring`, `measureSpring`, `Easing` and `interpolateColors` keep Remotion's signatures, and the test suite checks
them value by value against Remotion's own output. The implementation is written from scratch.

| Building block | What it does |
|---|---|
| `rect` | Rounded rectangle with a color or a gradient (linear, radial, conic), borders and shadows |
| `text` | Shaped text (bidi, Arabic, CJK, your own fonts), weight, wrapping, shadows, outlines, gradients, underlines, pill background |
| `image` | PNG/JPEG/WebP with rounded corners and `fit` |
| `svg` | Icons, lines and charts from SVG markup or a file, sharp at any scale |
| `video` | Clip with `from`, `durationInFrames`, `startFrom`, `playbackRate` and `fit: "cover"` cropping, decoded by NVDEC. Any file ffmpeg reads, HDR and transparent ones included. `smooth: true` makes the frames that slow motion lacks, `stabilize` takes the shake out, and `reframe` follows the person in a wide video to show it tall or square |
| `group` | Move, scale, rotate, skew and tilt in 3D, fade, filter, blend, clip and mask a subtree, or show it through another layer (`matte`): a video inside a title |
| `sequence` | Time-shifted subtree, like Remotion's `<Sequence>` |
| `transition` | From one scene to another with a shader: dissolve, ripple, zoom blur, page flip... |

## Bring your Remotion components

Point the CLI at a Remotion entry file and a composition id. The same `.tsx` that `npx remotion render` uses:

```bash
npx fullgpu render src/index.tsx MyComposition out.mp4 --public-dir public --props '{"title":"Hello"}'
```

<p align="center">
  <img src="docs/examples/remotion-project.gif" width="560" alt="A Remotion project rendered by fullgpu-render: spring title, cards in a flex row, captions in a Series">
</p>

There is no browser involved, except to draw the web page of an `<iframe>`. `react`, `remotion` and `@remotion/media` are mapped at bundle time (esbuild) to a small
runtime that evaluates your components once per frame, lays the result out with flexbox
([Yoga](https://github.com/facebook/yoga)) and CSS grid, measures text with the same font engine that draws it, and hands the
native engine a draw list.

How close it gets, measured with SSIM against Remotion 4.0.539 stills of the same frames (1.0 = identical):

| Project (unmodified) | Frames compared | SSIM vs Remotion |
|---|---|---:|
| [`remotion-baseline/src/index.tsx`](remotion-baseline/src/index.tsx): the benchmark scene, two videos in device frames, shadows, CJK title | 30, 450, 1350 | 0.997 |
| [`examples/remotion-project`](examples/remotion-project/src/index.tsx): spring title, flex row of cards with borders and shadows, `Img`, `Series` captions | 12, 75, 130 | 0.995 |

Measured on Linux. The remaining differences are the anti-aliasing of the letters and rounded corners, and one level of color in gradients.

**Supported:**
- `remotion`: every export. `Sequence`, `Series`, `Loop`, `Freeze`, `Img`, `Video`, `Audio` (several at once, with volume curves, speed and loops),
  `calculateMetadata`, `delayRender`...
- Packages: `@remotion/transitions`, `media`, `media-utils`, `motion-blur`, `layout-utils`, `google-fonts`, `fonts`, `gif`, `lottie`, `noise`, `paths`, `shapes`, `captions`,
  `light-leaks`, `gsap`, `rough-notation`, `three`, `skia`, `rive`, `effects` and more, and icon and chart packages such as lucide-react or d3.
- CSS: stylesheets, CSS modules, Tailwind 3 and 4, flexbox, grid and tables, gradients, borders, shadows, `calc()`, gradient and outlined text, words that move on their own,
  2D and 3D transforms, filters, `backdropFilter`, blend modes, `clipPath` and `mask` (images, gradients, several layers).
- Not in Remotion: `grade` (white balance, wheels, curves, one color at a time, `.cube` LUTs) and `chromaKey` (green screen) on any element, `<Video smooth>`: slow motion with
  the frames in between made on the GPU by following the motion, `<Video stabilize>`: a handheld clip without its shake, `<Video reframe>`: a wide clip made tall or square, following the person in it, `<Matte>`: a layer seen only through another, such as a video inside a title, and `<Tracked>`: a blur, a label or anything else that stays on a face or on something that moves.
- `<svg>`, `<canvas>` (2D, WebGL and WebGPU), GLSL shaders, `<HtmlInCanvas>`, web fonts, media from URLs.
- Form elements: `<button>`, `<input>` of every type, `<textarea>`, `<select>`, `<progress>`, `<fieldset>`, `<dialog>` and more, with the look of Chrome or your own.
- `<iframe>` and `<IFrame>`: a picture of the page, taken with the Chrome, Chromium, Edge or Brave that you have (or the one in `FULLGPU_CHROME`). It is never
  downloaded, and never started if there is no iframe.

`<canvas>`, WebGL, Three.js, Skia, Rive and effects need packages that are not installed by default:

```bash
npm install @napi-rs/canvas                                        # <canvas> 2D
npm install @napi-rs/canvas @kmamal/gl@next                        # <canvas> with WebGL, shader transitions
npm install @remotion/three three @react-three/fiber @kmamal/gl@next   # Three.js, GLSL materials, postprocessing
npm install @remotion/three three @react-three/fiber webgpu        # Three.js on WebGPU, without GLSL
npm install @remotion/skia @shopify/react-native-skia              # Skia
npm install @remotion/rive @napi-rs/canvas                         # Rive
npm install @remotion/effects webgpu @napi-rs/canvas               # effects
```

**Not supported:** `@keyframes` and `transition`: animate from the frame.
Anything unsupported is reported once as a warning and skipped, so the render still finishes. The full list is in
[`docs/llms-full.txt`](docs/llms-full.txt).

## See it while you write it

```bash
npx fullgpu studio src/index.tsx
```

A live preview in the browser, drawn by the same engine as the final video: timeline, props form, sound, reload on save, and a Render button.

To put a composition in a web page, `npx fullgpu bundle src/index.tsx --out public/promo` writes a `<fullgpu-player>` that draws it with WebGPU in the
visitor's browser, with its stylesheets, fonts, media, effects and canvases (Three.js, Skia, Rive, 2D). React apps can use `Player` from `fullgpu-render/player`. It is tested in Chrome and Firefox on Linux;
Firefox there needs `dom.webgpu.enabled` in `about:config`.

## Any format

```bash
npx fullgpu render src/index.tsx Promo promo.mp4 --codec h265 --crf 20     # also av1
npx fullgpu render src/index.tsx Promo promo.mov --prores-profile 4444     # transparent, for editors
npx fullgpu render src/index.tsx Promo promo.mp4 --hdr hlg                 # HDR; --hdr pq for HDR10
npx fullgpu render src/index.tsx Promo promo.mxf                           # DNxHR in MXF, for broadcast
npx fullgpu render src/index.tsx Promo promo.gif --every-nth-frame 2 --scale 0.5
npx fullgpu render src/index.tsx Promo part.mp4 --frames 60-119
```

H.264, H.265 and AV1 stay on the GPU. VP8, VP9, ProRes, DNxHR, GIF, MP3, WAV and image sequences are encoded on the CPU. In an HDR output, HDR footage keeps its light and
its colors, and titles and graphics stay as bright as in SDR. The same from JavaScript:
`import { render, still, getCompositions } from "fullgpu-render"`.

`fullgpu serve` turns a machine with a GPU into a render server, and `renderOnServer()` sends it work, or splits a video over several: see
[`examples/cloud`](examples/cloud/README.md).

## Captions from a voice

```bash
npx fullgpu transcribe voice.mp3 captions.json     # also from a video, and to .srt, .vtt or .txt
```

Whisper runs on the same GPU, on your computer: 8.5 minutes of speech take 18 s on an RTX 5060. The JSON has every word with its time, ready for
`@remotion/captions` or for `captionPages()` in the SDK: [`examples/captions.mjs`](examples/captions.mjs) lights up each word as it is said. The first time it
downloads the model (574 MB) and builds [whisper.cpp](https://github.com/ggml-org/whisper.cpp), for which you need cmake, glslc and a C++ compiler. So far it is
only tested on Linux.

## Captions for television

```bash
npx fullgpu render src/index.tsx Promo promo.mp4 --captions captions.json      # CEA-608, the closed captions of the United States
npx fullgpu render src/index.tsx Promo promo.ts --captions captions.json --teletext 888 --captions-language ind      # DVB Teletext
npx fullgpu captions captions.json captions.scc                                # from one format to another
```

Captions that the viewer turns on, inside the file: in the pictures of H.264 and H.265, as a track in a ProRes or DNxHR `.mov`, as ancillary data in an `.mxf`, or as teletext in a
`.ts`. `fullgpu captions` also puts them in a video that exists without encoding it again (12 minutes, 370 MB: 2.4 s), and takes CEA-608 out of one.

## A voice from a script

```bash
npx fullgpu speak script.txt voice.wav captions.json --scenes scenes.json --voice "A warm young woman, lively and clear"
```

Reads a text aloud on the same GPU, in 30 languages, and writes the time of each word and one scene per paragraph, so the pictures and the captions follow the voice:
[`examples/narration.mjs`](examples/narration.mjs) is a whole video made from a text file. Whisper listens to every sentence; the ones that came out wrong are read again, and
if they are still wrong it says which words and when. A minute of voice takes about 25 s on an RTX 5060. The first time it downloads
[VoxCPM2](https://huggingface.co/ggml-org/VoxCPM2-GGUF) (3.6 GB) and [llama.cpp](https://github.com/ggml-org/llama.cpp), and it needs what `transcribe` needs, plus 6 GB of GPU
memory. It makes up voices from a description: it does not copy the voice of a person. So far it is only tested on Linux.

## Scenes of a video

```bash
npx fullgpu scenes film.mp4 scenes.json --fps 30     # without scenes.json it prints the list
```

Splits a finished video or a long recording into its scenes, each with the `startFrame` and `durationInFrames` to use in a composition at that fps. It follows the motion
and evens out the light, so a moving camera or a flash is not taken for a cut, and the frames that mix two scenes belong to neither. Three minutes of 1080p take about 3 s on
an RTX 5060. In a film of 15 minutes that was never used to set it up, it found 177 of the 180 cuts, with 4 false ones. Dissolves are less certain (28 of 37 in two
films, with 10 false ones; `--no-dissolves` leaves them out), and wipes are hardly ever found. From a program: `detectScenes()`.

## Matching the color of two clips

```bash
npx fullgpu match cam-b.mp4 cam-a.mp4 cam-b.json --preview match.png
```

Finds the color correction that makes a clip look like it was shot with the camera and the light of another, ready for `<Video grade={grade} />` or `video({ grade })`. It
looks for what both show, even from another angle or closer, and compares those colors, so the rest of the picture can be different; when they have too little in common it
says so and only brings the overall colors closer. On 64 shots with made-up differences of camera, an average difference of 5.9 goes down to 1.2 (below 2 is hard to see). It
has not been measured with two real cameras side by side yet. From a program: `matchColor()`.

## Steadying a shaky video

```bash
npx fullgpu stabilize walk.mp4 walk.json     # or walk-steady.mp4, a new video
```

Finds how the camera moved and writes what to do to each frame, ready for `<Video stabilize={steady} />` or `video({ stabilize })`: the original file is the one that is used, so
nothing is encoded twice. What stood still stays still, a pan stays a pan without the shake, and somebody who walks by is not taken for the camera. It enlarges the picture as
little as it can to hide the moving edges (20 % at most, `--max-zoom`). A minute of 1080p takes 3 s on an RTX 5060, or 7 s with the new video. On nine shots with a made-up
shake, an average jolt of 5.9 pixels goes down to 0.5 (at 1280 pixels wide). **Of real handheld footage we only had one short clip**, where 1.9 goes down to 0.8. It does not undo
the wobble of a rolling shutter or the blur of a shaken frame. From a program: `stabilize()`.

## Seeing if the light and the color are right

```bash
npx fullgpu scopes shot.mp4 scopes.png --at 12     # or 2,8,15. Without scopes.png, only the numbers
```

Measures a frame of a video or an image and draws the four graphs of a grading suite: waveform, RGB parade, vectorscope and histogram. It also prints the numbers: how dark and how
bright it gets, how much of it is burnt or pure black, and the level of each color, so a program or an AI agent can check a `grade` without looking at it. The Studio has them
live, in its **Scopes** tab. A frame takes about a second. HDR videos are measured as they are rendered, as SDR. From a program: `scopes()`.

## Following faces and things: blur them, or put something on them

```bash
npx fullgpu track talk.mp4 talk-safe.mp4 --faces                    # every face blurred. --cover "#000" for a solid color
npx fullgpu track street.mp4 car.json --box "car=420,180,90,60@12.5"   # what is in that box at 12.5 s, for <Tracked>
```

Finds every face of a video, or follows what is inside a box that you mark in one frame, forwards and backwards until the scene changes. It writes the video with all of it covered,
or a `.json` with where each thing is in every frame, how much it has grown and turned, for `<Tracked by={car}>` or `tracked({ by })`: a blur, a label, an arrow, or a color
correction inside a mask, with any trim, speed, `reframe` or `stabilize` of the clip. If something passes in front, it waits and finds it again. On 7881 frames of three films, a
box around a face stays on the face in 99 %, with a typical error of 5 to 7 % of its size. 100 s of film take 30 s when it looks for faces. **It can miss a face**, above all one turned away,
very small or very dark: watch the whole video before you publish it if somebody must not be recognized. From a program: `track()`.

## From wide to tall, following the person

```bash
npx fullgpu reframe talk.mp4 talk.json                         # for <Video reframe>, 9:16
npx fullgpu reframe talk.mp4 talk-tall.mp4 --size 1080x1920    # or a new video. --aspect 1:1, 4:5, 16:9...
```

Finds the faces, people, animals, vehicles and balls of a video, chooses who matters in each scene, and writes which part of each frame to show, ready for
`<Video reframe={crop} />` or `video({ reframe })`: the original file is the one that is used, so nothing is encoded twice. The picture stays still while the person fits in it,
follows them gently when they do not, and changes right at the cuts. Two people are both shown if they fit; if not, the one who stands out the most, and a warning says so. A
minute of 1080p takes 4 s on an RTX 5060, or 8 s with the new video. On 82 frames of three films (live action, animation and the 1930s) in which we marked by hand what had to be
seen, it is whole in the picture in 63, against 44 for the middle of the frame. **It looks and does not listen**: it does not know who is speaking. It does not look for text
either, so titles that are part of the picture get cut, and it often misses creatures and drawings. From a program: `reframe()`.

The first time it downloads two small models, 4 MB in all: [YuNet](https://github.com/opencv/opencv_zoo/tree/main/models/face_detection_yunet) (MIT) for faces and
[YOLOX-Nano](https://github.com/Megvii-BaseDetection/YOLOX) (Apache 2.0) for the rest. Nothing of your video leaves your computer.

## Going on in a video editor

```bash
npx fullgpu timeline src/index.tsx MyVideo project/
```

Makes a project for Adobe Premiere Pro (File > Import) or DaVinci Resolve (File > Import > Timeline). Videos, large images and sounds arrive as clips of the original files that
can still be trimmed and moved, with their position, scale, rotation, crop, opacity and volume, keyframes included; fades between scenes are cross dissolves. What an editor
does not have (texts, shapes, effects, blend modes) is rendered, each `<Sequence>` as a layer with transparency on its own track, and it says which videos ended up inside one and why.
Five minutes of 1080p with 25 clips and 400 captions take 3 s. Read back and rendered again, the projects that we tried look like the original (SSIM of 0.996 to 0.999); **they
have not been opened in Premiere Pro or Resolve themselves yet**. From a program: `exportTimeline()`.

## What it improves

Remotion and similar tools render each frame in a headless browser, take a screenshot, pipe it to FFmpeg and encode
it on the CPU. On a laptop with an RTX 4050, that pipeline leaves the NVIDIA GPU **at 0 %** and renders at
**~9 fps**. fullgpu-render keeps every frame on the GPU:

```
 clips ──NVDEC──▶ GPU textures ──wgpu (WGSL compositor)──▶ GPU canvas ──RGB→NV12 on GPU──▶ NVENC ──▶ MP4
```

Measured on the same 60-second 1080p scene (two screen recordings in device frames, animated Chinese and Arabic
titles, a transition) on the same laptop:

| Renderer | Wall time | fps | Speed-up |
|---|---:|---:|---:|
| Remotion 4.0.539 (`--gl=angle --concurrency=8 --crf=20`) | 204.1 s | 8.8 | 1× |
| Remotion + `--hardware-acceleration=required` (NVENC) | 172.8 s | 10.4 | 1.18× |
| **fullgpu-render, browser engine** (WebGPU + WebCodecs) | 13.2 s | 136 | **15×** |
| **fullgpu-render, native engine** (Rust + wgpu + NVDEC/NVENC) | **8.7 s** | **206** | **23×** |

A real-world check: a 3 min 47 s explainer (12 scenes, 42 clips at different speeds, 69 captions, censored
regions, voice-over) took **~10 min** in Remotion and **43 s** in the native engine.

| | NVIDIA 3D / NVDEC / NVENC | Intel iGPU | CPU |
|---|---|---|---:|
| Remotion | 0 % / 0 % / 0 % | 3D 5 % (Chrome draws here) | 45 % |
| Browser engine | 15 % / 45 % / 0 % | media engine 54 % (QuickSync encodes) | 25 % |
| Native engine | 85 % / 55 % / 45 % | — | 67 % |

- **Remotion is pipeline-bound, not compute-bound.** CPU stays under 50 % while the discrete GPU idles; NVENC only
  removes the last step (1.18×).
- **Browsers can't reach NVENC on Optimus laptops.** Chrome composes on the RTX, but Media Foundation picks the Intel
  QuickSync encoder (`chrome://media-internals`), capped around 172 fps.
- **The native engine still has headroom.** The GPU is half idle; the CPU time is spent copying frames through
  ffmpeg pipes, which CUDA↔Vulkan interop would remove (see the roadmap).

## How it works

- **The SDK** ([`sdk/`](sdk/)) evaluates your composition frame by frame and compiles it to a compact draw list:
  shapes, texts, images and video streams (one NVDEC decoder per clip, with its own playback rate).
- **The same shaders, two runtimes.** [`shaders/`](shaders/) runs unchanged in WebGPU (web player) and wgpu (native
  engine). Rounded corners, soft shadows and gradients are signed-distance fields.
- **Native engine** ([`native/`](native/)):
  - ffmpeg NVDEC with GPU scaling (`scale_cuda`) per clip;
  - wgpu composition, then RGB→NV12 on the GPU, so only 1.5 bytes per pixel are read back;
  - a 3-slot readback ring feeding ffmpeg NVENC;
  - sound mixed in parallel with the picture: ffmpeg decodes each file once, the engine applies the effects of each clip and adds
    them up with their volume curves, and the result is muxed without re-encoding the video.
- **Node and Rust at the same time.** The CLI hands frames to the engine as it compiles them, so rendering starts before the last
  frame has been laid out.
- **SVG** is drawn by [resvg](https://github.com/linebender/resvg) at the size it is shown. Like texts, SVGs are drawn on CPU threads a
  little before the frame that needs them and uploaded once; the frames themselves stay on the GPU.
- **Text without a browser:** [cosmic-text](https://github.com/pop-os/cosmic-text) (rustybuzz shaping, bidi, system
  font fallback, centered wrapping).

## Quick start

You need an NVIDIA GPU, ffmpeg with `h264_nvenc` and CUDA on the `PATH`, and Node 22+. **No Rust needed:** the
first render downloads the prebuilt engine for your platform (Windows or Linux, x64) from the matching GitHub release.

```bash
npm install --allow-git=root github:WassimAarab08/fullgpu-render#v0.6.0
npx fullgpu doctor                      # checks GPU, ffmpeg (NVENC + CUDA) and the engine
npx fullgpu render hello.mjs hello.mp4  # in your compositions: import { ... } from "fullgpu-render"
```

npm 12 installs from GitHub only when asked (`EALLOWGIT`). So that `npm install` and `npm ci` work later too, add the line `allow-git=root` to the `.npmrc` of your project.

`fullgpu render` resolves `video`, `image` and `audio` paths from the current directory (or `--media-root <dir>`).
Set `FULLGPU_BIN` to use your own engine build.

| Command | What it does |
|---|---|
| `fullgpu render <entry> [id] <out.mp4>` | Render a video, a GIF, the sound alone or a folder of images |
| `fullgpu still <entry> [id] <out.png> --frame 0,45,90` | Render single frames in about a second each |
| `fullgpu studio <entry>` | Live preview in the browser |
| `fullgpu compositions <entry>` | List compositions with size, fps and duration |
| `fullgpu check <entry> [id]` | Compile every frame without rendering: unsupported CSS, missing media and fonts |
| `fullgpu bundle <entry> [id] --out <dir>` | Write the composition as a web page |
| `fullgpu serve --entry <id>=<path>` | Render on request over HTTP |
| `fullgpu doctor` | Check GPU, ffmpeg and the engine |

Add `--json` to any command for one machine-readable object on stdout.

### Use it from an AI agent

fullgpu-render is built to be driven by coding agents (Claude Code, Codex, Cursor...): every command has `--json`
output, `check` explains what will not render and why, and `still` lets the agent look at its own frames before
rendering the whole video.

- **Claude Code plugin** with a skill that teaches the check → still → render loop:
  ```bash
  claude plugin marketplace add WassimAarab08/fullgpu-render
  claude plugin install fullgpu-render@fullgpu-render
  ```
  For other agents, copy [`skills/fullgpu-render/`](skills/fullgpu-render/SKILL.md) into their skills folder.
- **MCP server**, for assistants without a terminal, or that should see the frames as pictures instead of looking for files. Every command is a tool, and nothing is written outside
  the project. In its folder, with fullgpu-render installed:
  ```bash
  claude mcp add fullgpu -- npx fullgpu mcp    # Claude Code
  codex mcp add fullgpu -- npx fullgpu mcp     # Codex
  ```
  For Cursor, Claude Desktop and others, `npx fullgpu mcp --help` has what to put in their configuration.
- **[`llms.txt`](llms.txt)** and **[`docs/llms-full.txt`](docs/llms-full.txt)**: the whole reference (CLI, JSON
  output, SDK, supported Remotion API and CSS, limits) in one file, generated from the source so it stays current.
- **[`AGENTS.md`](AGENTS.md)**: build, test and conventions for agents working on fullgpu-render itself.

### Working on the repo

```bash
git clone https://github.com/WassimAarab08/fullgpu-render
cd fullgpu-render
npm install
npm run build        # native engine (Rust 1.89+); otherwise the prebuilt one is downloaded
npm run media        # synthetic test clips in media/ (used by the video examples)
npm run examples     # renders the examples into out/
```

**GPU-only path (Linux, opt-in).** `cargo build --release --manifest-path native/Cargo.toml --features zerocopy` links
the installed FFmpeg libraries and runs NVDEC and NVENC inside the engine, sharing memory between Vulkan and CUDA, so
frames never cross the CPU. Output is identical to the default path. It needs FFmpeg's headers, `pkg-config` and a C
compiler, and the binary only works with that FFmpeg version. If it cannot start, the engine says why and uses the
ffmpeg pipes; `FULLGPU_ZEROCOPY=0` forces them.

## Reproducing the benchmark

```bash
cd remotion-baseline && npm install && cd ..    # only for the Remotion rows
npm run bench                                   # ~20 min, results in out/bench/*.json
```

- [`tools/bench.mjs`](tools/bench.mjs) records wall time, `nvidia-smi` (GPU, NVENC, NVDEC) and CPU. Without
  `BENCH_ENGINES=0` it also samples the Windows *GPU Engine* counters, which see the Intel iGPU.
- The table was measured on real screen recordings (not distributed). The synthetic clips from `npm run media` are
  heavier to decode, so absolute numbers will differ.
- Laptop GPUs throttle: check `nvidia-smi --query-gpu=clocks.sm,clocks_event_reasons.active --format=csv` first.
  With power or thermal capping active, the same build runs about 2× slower.

## How it compares

| Project | How it draws | Hardware decode / encode | Text (RTL, CJK) | License |
|---|---|---|---|---|
| Remotion | DOM in headless Chrome + screenshot | Encode: NVENC/VideoToolbox. Decode: CPU | Chrome | Source-available (paid for companies of 4+) |
| HyperFrames | HTML/GSAP in headless Chrome | Encode: NVENC/QSV/VAAPI/VT. Decode: frames pre-extracted to JPEG | Chrome | Apache-2.0 |
| Revideo / Motion Canvas | Canvas 2D in a browser | FFmpeg; no documented HW encode | Canvas | MIT |
| Smelter | Native GPU compositor | Vulkan Video; Linux/macOS binaries | Not verified | Custom, not OSI |
| GStreamer / FFmpeg filter graphs | `cudacompositor`, `overlay_cuda`, libplacebo | NVDEC/NVENC | Pango/HarfBuzz, rasterized on CPU | LGPL/GPL |
| **fullgpu-render** | **wgpu / WebGPU, shared WGSL** | **NVDEC → NVENC (native)** | **cosmic-text (bidi, Arabic, CJK)** | **MIT OR Apache-2.0** |

## Status and roadmap

Early preview: the API may change. It is not a browser: most of the CSS that videos use works, but not every page will (see
[what is supported](#bring-your-remotion-components)).

- [x] Remotion-compatible animation core (`interpolate`, `spring`, `Easing`, `interpolateColors`)
- [x] Composition SDK: `rect`, `text`, `image`, `svg`, `video`, `group`, `sequence`
- [x] Native engine with NVDEC/NVENC, gradients, `object-fit: cover`, voice-over mixing
- [x] Remotion components rendered as they are (`<AbsoluteFill>`, `<Sequence>`, `useCurrentFrame()`...)
- [x] Flexbox layout (Yoga), CSS borders, text alignment and line height
- [x] Rotation and blur
- [x] Italic, letter spacing and per-word text styles
- [x] Words that move on their own inside a paragraph
- [x] Audio: several files, volume and fades, speed, loops, the sound of `<Video>`
- [x] Sound treatment: noise reduction, loudness (LUFS), EQ, compressor, limiter, reverb and automatic ducking
- [x] Color on the GPU: white balance, wheels, curves, one color at a time, `.cube` LUTs, and green screen
- [x] SVG: icons, lines and charts
- [x] Text shadows, underlines, clipping and gradient masks
- [x] Track mattes (by shape or by light) and CSS masks with images
- [x] Streaming draw lists from Node to Rust
- [x] Stylesheets, Tailwind, web fonts, CSS grid
- [x] 3D transforms, filters, blend modes
- [x] Live preview with a timeline, and a player for web pages
- [x] H.265, AV1, ProRes, DNxHR, MXF, GIF, WebM, transparency
- [x] HDR output (HDR10 and HLG)
- [x] Closed captions for television: SCC, CEA-608 and DVB Teletext
- [x] An MCP server, so that AI assistants can use it by themselves
- [x] Render servers, and one video split over several GPUs
- [x] Zero-copy decode/encode on Linux (CUDA↔Vulkan), opt-in
- [ ] Zero-copy on Windows (D3D12↔Vulkan)
- [ ] Prebuilt engines with zero-copy
- [ ] QuickSync / VideoToolbox / AMF backends

## Contributing

Issues and PRs are welcome. Read [CONTRIBUTING.md](CONTRIBUTING.md) and the [Code of Conduct](CODE_OF_CONDUCT.md).
Security reports go through [SECURITY.md](SECURITY.md).

## License

Licensed under either of [MIT](LICENSE-MIT) or [Apache-2.0](LICENSE-APACHE), at your option.

Most shader transitions are WGSL versions of [GL Transitions](https://github.com/gl-transitions/gl-transitions) (MIT). Their authors and notice are in
[`shaders/transitions.wgsl`](shaders/transitions.wgsl).
