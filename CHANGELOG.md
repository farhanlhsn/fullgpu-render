# Changelog

All notable changes are documented here. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/)
and the project uses [Semantic Versioning](https://semver.org/).

## [0.6.0] - 2026-12-31

### Added
- Opt-in `zerocopy` engine feature (Linux + NVIDIA): NVDEC → Vulkan → NVENC without copying frames through the CPU, with
  automatic fallback to the ffmpeg pipes.
- Rotation: `rotate` (degrees) on SDK groups and nodes, and CSS `transform: rotate()` / `rotateZ()` and the `rotate`
  property in React components, around `transformOrigin`.
- Blur: `blur` (px) on SDK groups and nodes, and CSS `filter: blur()`. The element and its children are blurred on the
  GPU as one layer.
- Text styles: `italic` and `letterSpacing` on SDK texts, and `text` also takes a list of pieces, each with its own size,
  weight, color, font, slant, spacing, line height and opacity. In React components, inline children (`<span>`,
  `<strong>`, `<em>`...) keep their own styles, and `fontStyle` and `letterSpacing` work. Lines are measured like in
  Chrome when a paragraph mixes sizes or fonts.
- Words that move on their own inside a paragraph. In React components, `display: "inline-block"` and `"inline-flex"`
  children are boxes in the line of text, placed like in Chrome, with their own `transform`, `filter`, `opacity`, margins,
  padding, background and border. In the SDK, a piece of a text takes `x`, `y`, `scale`, `rotate` and `blur`.
- Audio: any number of files at once, `volume` (a number or a function in React components, a value per frame in the SDK) for
  fades and ducking, `playbackRate` with or without `preservePitch`, `loop`, `loopVolumeCurveBehavior`, and the sound of
  `<Video>`. In the SDK, `video()` plays its sound when it has a `volume`.
- Sound treatment, on `audio()` and `video()` in the SDK and on `<Audio>` and `<Video>`: `denoise` (background noise), `loudness` (a file at a number of LUFS),
  `audioEffects` (high and low pass, shelves, peak, compressor, true-peak limiter and reverb) and `duck` (music that lowers itself while a voice plays). The Studio
  and the web player play them too. Layout JSON: optional `denoise`, `loudness`, `effects` and `duck` on audio clips, and `endSec`.
- Color grading and green screen on the GPU, on SDK nodes and on any element in React components: `grade` (`exposure`, `temperature`, `tint`, `contrast`, `saturation`,
  `vibrance`, `lift`, `gamma`, `gain`, eight `colors`, `curves` and `.cube` LUTs) and `chromaKey` (`color`, `tolerance`, `softness`, `spill`, `shrink`, and `view: "matte"` to
  see the cutout). Also in the Studio and the web player. No frame goes through the CPU. On an RTX 5060, a 1080p video renders at 283 fps with a key and at 278 with
  everything on, for 284 without, and a 4K one at 73 to 76 for 76. Layout JSON: optional `grade` steps in `filters`, and `.cube` files in `images`.
- Smooth slow motion on the GPU: `smooth: true` on `video()` in the SDK and `smooth` on `<Video>` and `<OffthreadVideo>`. The frames that a slowed clip lacks are made by
  following the motion between two of its frames (optical flow in WGSL), instead of repeating the last one. It works with a speed that changes, backwards, with
  transparency and with files of an uneven frame rate, holds the picture at a cut, and also runs in the Studio and the web player. No frame goes through the CPU. On an
  RTX 5060, 1080p footage at 25 fps, slowed to a quarter in a 60 fps video, renders at 302 fps for 397 without it (222 for 248 without the `zerocopy` feature).
  Rebuilding the frames taken out of three real clips gives 25.9 to 31.8 dB (PSNR), for 18.9 to 25.8 when repeating. Layout JSON: optional `smooth` and `slack` on streams.
- Track mattes on the GPU: a layer that shows only through the shape or the light of another one, such as a video inside a title or a wipe with a soft edge. `matte` on
  `group()` in the SDK, and `<Matte by={...} mode="luma" invert>` of `fullgpu-render/matte` in React components, also in the Studio and the web player. No frame goes through
  the CPU. On an RTX 5060 at 1080p, one costs nothing that can be measured, and twenty as large as the frame render at 380 fps for 401 without them. Layout JSON: optional
  `matte` (`draws`, `luma`, `invert`) on groups.
- CSS masks made of images and of any number of layers: `mask` and `maskImage` with `url()` and every gradient, `maskSize`, `maskPosition`, `maskRepeat`, `maskOrigin`,
  `maskClip`, `maskMode` and `maskComposite`, and their `-webkit-` forms. Twenty cases compared with Chrome give SSIM 0.998.
- `fullgpu transcribe <audio or video> <out.json|.srt|.vtt|.txt>` and `transcribe()`: the words that are said and when, with Whisper large-v3-turbo on the GPU, in
  about a hundred languages and without uploading anything. The JSON is the `Caption[]` of `@remotion/captions`. A voice detector finds where someone speaks, so
  silence and music do not turn into made-up sentences, and it corrects the times of the words at every pause. On an RTX 5060, 8.5 minutes of speech take 18 s. The
  first time it downloads the model (574 MB) and builds [whisper.cpp](https://github.com/ggml-org/whisper.cpp), which needs cmake, glslc and a C++ compiler. Tested on Linux.
- `fullgpu scenes <video> [out.json]` and `detectScenes()`: where a video changes to another scene, by a cut, a dissolve or a fade, as a list of `startFrame` and
  `durationInFrames` at the fps of a composition (`--fps`). The GPU decodes and shrinks the frames. They are compared following the motion and with the light evened out,
  and the limits come from the real times of the frames, so no scene shows a frame of its neighbour, not even in files of an uneven frame rate. In a film that was never
  used to set it up, 177 of 180 cuts with 4 false ones; in two films, 28 of 37 dissolves with 10 false ones (`--no-dissolves` leaves them out). Wipes are hardly ever
  found. On an RTX 5060, 3 minutes of 1080p take 2.6 to 3 s.
- `fullgpu speak <script.txt> <out.wav> [captions]` and `speak()`: a synthetic voice that reads a script on the GPU, in 30 languages and without uploading anything, with
  the time of each word (`.json`, `.srt`, `.vtt`, `.txt`) and one scene per paragraph (`--scenes`). The voice is made from a description (`--voice`, `--seed`), stays the same
  through the script, and can be used again (`--like`, only with files made by this command). `(whispering)` at the start of a paragraph says how to read it, and
  `{written|said}` shows one thing and says another. Whisper listens to every sentence: those with a wrong, missing or repeated word or another number are read again, and a
  warning says what is still wrong. On an RTX 5060, a minute of voice takes about 25 s and up to 6 GB of GPU memory. The first time it downloads VoxCPM2 (3.6 GB) and
  llama.cpp. `examples/narration.mjs` is a whole video made from a text file. Tested on Linux.
- `fullgpu match <clip> <reference> [grade.json]` and `matchColor()`: the `grade` that makes a clip look like it was shot with the camera and the light of another, as `lift`,
  `gamma`, `gain` and `saturation`, plus `curves` that keep white what is burnt out in both. It finds the details that both show, from another angle or closer, and compares their
  colors; with too little in common it warns and only brings the overall colors closer. `--at` and `--reference-at` choose the moments, and `--preview` makes a picture of the
  before, the after and the reference. On 64 shots of films and videos with made-up differences of camera, an average difference of 5.9 (OKLab x 100) goes down to 1.2 when both
  show the same place, and to 1.4 when they share part of it. About 5 s.
- `fullgpu stabilize <video> <out.json | out.mp4>` and `stabilize()`: a shaky handheld video that looks as if it had been shot on a tripod or on rails. The `.json` is for
  `stabilize` on `video()`, `<Video>` and the other video components, which moves, turns and enlarges each frame of the original file, also at another speed, in slow motion with
  `smooth` and with an uneven frame rate; the `.mp4` is the steady video with its sound. It follows the background and not what passes in front, each scene of the file goes on
  its own, and it enlarges only what is needed, 20 % at most (`--max-zoom`). Also in the Studio, the web player and `fullgpu timeline`, where a clip that fills the frame can still be
  edited. On nine shots with a made-up shake, an average jolt of 5.9 px (at 1280 px wide) goes down to 0.5. On an RTX 5060, a minute of 1080p takes 3 s. Tried on one real
  handheld clip only.
- `fullgpu reframe <video> <out.json | out.mp4>` and `reframe()`: a wide video made tall or square (or the other way round), following the person in it. The `.json` is for `reframe`
  on `video()`, `<Video>` and the other video components, which fills its box with that part of the original file, also at another speed, in slow motion with `smooth`, with
  `stabilize` and with an uneven frame rate; the `.mp4` is the cropped video with its sound (`--aspect`, `--size`). It finds faces, people, animals, vehicles and balls with two small
  models (4 MB, downloaded once, run on the CPU by the engine itself), chooses who to follow in each scene, stays still while they fit, and changes right at the cuts. Also in the Studio,
  the web player and `fullgpu timeline`, where a clip that fills the frame can still be edited. On 82 frames of three films marked by hand, what matters is whole in the picture in 63,
  against 44 for the middle of the frame. On an RTX 5060, a minute of 1080p takes 4 s. It does not know who is speaking, and it cuts text that is part of the picture.
- `fullgpu track <video> <out.json | out.mp4>` and `track()`: where every face (`--faces`), or what is in a box that you mark (`--box`), is in each frame. The `.json` is for
  `tracked()` in the SDK and `<Tracked>` of `fullgpu-render/track` in React components, which put anything on it (a blur, a label, a mask for `<Matte>`) that moves, grows and turns with it,
  with the trims, speed, `smooth`, `loop`, `reframe` and `stabilize` of its video; the `.mp4` is the video with all of it covered (`--cover`), with its sound. A box is followed
  in both directions until the scene changes, waits while something hides it, and is found again. Also in the Studio and the web player. On 7881 frames of three films, 99 % stay on
  the face, with a typical error of 5 to 7 % of its size. It can miss faces.
- `fullgpu scopes <video | image> [scopes.png]` and `scopes()`: the waveform, RGB parade, vectorscope and histogram of one or more frames (`--at`), as a picture, and as numbers: the
  darkest and the brightest levels of the picture and of each color, how much of it is pure white or pure black, and its saturation. The Studio has them live, in its Scopes tab.
- HDR output: `--hdr pq` (HDR10) and `--hdr hlg`, in 10-bit BT.2020 with H.265, AV1, VP9, ProRes or DNxHR. HDR videos keep their light and their colors, also through blurs,
  color grading and transitions, and everything else is as bright as in SDR (white at 203 nits). HDR10 files say on which screen they were made (`--hdr-peak`). An HDR clip
  that only passes through comes out with an average difference of 0 and an RMS of 0.5 of 1023 levels in ProRes. It stays on the GPU: 129 fps in 1080p and 126 in 4K on an
  RTX 5060, for 141 and 130 in SDR. Layout JSON: `output.color` also takes `bt2020-pq` and `bt2020-hlg`, with an optional `output.peak`.
- DNxHR (`--codec dnxhr`, `--dnxhr-profile`), MXF files (`.mxf`) and 24-bit sound (`--audio-codec pcm-24`), for editing programs and broadcast. The Studio offers MXF and both kinds of HDR.
- Captions for television, that the viewer turns on: `--captions <file>` in `render`, and `fullgpu captions` / `convertCaptions()` for a video that exists (it is not encoded again) and
  between `.json`, `.srt`, `.vtt`, `.scc` and `.txt`. CEA-608 inside H.264 and H.265 (ATSC A/53), as a `c608` track in ProRes and DNxHR `.mov`, and as SMPTE 436M data in `.mxf`; DVB
  Teletext in `.ts` with `--teletext <page>`. `captions` also reads CEA-608 from a video, and `transcribe` and `speak` write `.scc`. Read back with ffmpeg, mpv and libzvbi; not tried yet
  on a television or in the checks of a broadcaster.
- `transcribe` warns about the words that it may have misheard (`confidence` under 0.3), and `doctor` says which models are not downloaded yet.
- `fullgpu mcp`: an MCP server (Model Context Protocol, over stdio), so that an AI assistant can use every command by itself. `still` and `look` show it the frames, `guide` gives it the
  reference, long renders go on as jobs that it can wait for or stop, and nothing is written outside the project. Revision 2026-07-28 of the protocol, and the ones before it.
- `--progress` also in `transcribe`, `speak`, `scenes`, `stabilize`, `reframe`, `track` and `timeline`.
- `fullgpu timeline <entry> [CompositionId] <folder>` and `exportTimeline()`: a project for Adobe Premiere Pro or DaVinci Resolve (Final Cut Pro 7 XML). Videos, large images and
  sounds are clips of the original files, with their position, scale, rotation, crop, opacity, volume and speed, and fades between scenes are cross dissolves. The rest is rendered,
  each `<Sequence>` as a layer with transparency (PNG or ProRes 4444), with a warning for each video that could not be left as it is. Not tried inside those editors yet.
- `captionPages()` in the SDK groups those words into pages, and `examples/captions.mjs` lights up each one as it is said.
- `--loudness <LUFS>` (`loudness` in `render()`): the level of the whole mix, with true peaks up to -1 dBTP.
- Layout JSON: optional `file`, `rate`, `preservePitch` and `volume` (a number, or `[second, volume]` points) on audio clips.
- Layout JSON: new `group` draw (`draws`, `rotate`, `blur`, `opacity`) and optional text fields `italic`,
  `letterSpacing`, `normalLineHeight` and `spans` (a span with `box` reserves room for something drawn apart; `--measure`
  returns where it ends up). Existing layouts render the same.
- SVG. In React components, `<svg>` draws icons, lines and charts, alone or inside a line of text, with CSS `transform`,
  `transformOrigin` and `transformBox: "fill-box"` on its elements. In the SDK, `svg()` takes markup or a file, and `image()` and
  `<Img>` accept `.svg` files and `data:image/svg+xml` URLs. It is drawn with resvg at the size it is shown, so it is sharp at any scale.
- `@remotion/paths` and `@remotion/shapes` work, and packages that import `react-dom` no longer fail to bundle.
- More packages: `@remotion/transitions`, `motion-blur`, `layout-utils`, `gif`, `lottie`, `media-utils`, `preload`, `noise`, `captions`, `animation-utils`,
  `rounded-text-box`, `starburst`, `light-leaks`, `gsap`, `rough-notation`, `media-parser`, `animated-emoji` and others. Every export of `remotion` exists.
- Shader transitions: `transition()` in the SDK, and `dissolve`, `linearBlur`, `zoomBlur`, `ripple`, `crosswarp`, `crossZoom`, `dreamyZoom`, `swap`, `bookFlip` and
  `filmBurn` of `@remotion/transitions`. Most are versions of [GL Transitions](https://github.com/gl-transitions/gl-transitions) (MIT).
- Videos and sounds whose speed changes: `at` in the SDK, and `playbackRate` as a function in React components, also backwards, with one decoder.
- `<canvas>` (2D and WebGPU), `@remotion/three`, `@remotion/skia`, `@remotion/rive`, `@remotion/effects` and the `effects` prop, with optional packages that the project
  installs. They use the fonts of the project, and are sharp with `--scale` through `devicePixelRatio`. SDK: `bitmap()` draws pixels made in JavaScript.
- `<iframe>` and Remotion's `<IFrame>`, in renders and in the Studio: a picture of the page taken with an installed Chrome, Chromium, Edge or Brave (or the one in
  `FULLGPU_CHROME`), one for each different page. The browser is only looked for when a frame has an iframe, and never downloaded. `serve` needs `--allow-iframes`.
- React components: effects run, state lasts between frames, and `delayRender` waits, so data can be loaded with `useEffect`.
- Input videos of any kind that ffmpeg reads: rotated by the phone, with pixels that are not square, a variable frame rate, BT.601, BT.2020 or full-range colors, and
  HDR, which is converted to SDR (`toneMapped: false` leaves it). Transparent videos (VP8, VP9, ProRes 4444, GIF, animated WebP), with `transparent` as in Remotion.
  4:2:2 and 4:4:4 videos keep all their color. What the GPU cannot decode, or decodes wrong, is decoded on the CPU, with a warning.
- Warnings for video files that are damaged, cut short, slow to decode, without a picture or with colors that are not supported. `check` finds most of them without
  rendering, and the Studio lists them with their component until the file is fixed.
- `onVideoFrame` on `<Video>` and `<OffthreadVideo>`, and `drawImage()` with a `<video>`, to paint a video in a canvas.
- WebGL and GLSL, with the optional package `@kmamal/gl` (ANGLE, the WebGL of Chrome): `getContext("webgl" | "webgl2")` on `<canvas>`, `OffscreenCanvas` and
  `document.createElement("canvas")`, `ShaderMaterial`, `RawShaderMaterial`, `onBeforeCompile` and your own `WebGLRenderer` in `@remotion/three`, `postprocessing` and
  `@react-three/postprocessing`, and the effects that only have a WebGL version. It needs a GPU, but no browser and no display. `fullgpu doctor` says whether it works.
- HTML in a canvas: the `effects`, `onInit` and `onPaint` of `<HtmlInCanvas>`, shader transitions of your own with `makeHtmlInCanvasPresentation()`, the `effects` of a
  transition, and the blur of `blurSlide()`. Also in the web player and the Studio.
- Images, videos and sounds from `https://` and `data:` URLs, and `<Gif>` / `<AnimatedImage>`.
- Text shadows and underlines: `textShadow` and `textDecoration` in React components, `shadow` and `decoration` on SDK texts and pieces.
- Inline children (`<span>`) with `background`, `padding`, `margin`, `border`, `borderRadius` or `boxShadow`. `verticalAlign`
  (`middle` or a length) on boxes and icons inside a line of text.
- Clipping and masking: CSS `clipPath` (`inset`, `circle`, `ellipse`, `polygon`) and `maskImage` with a gradient; `clip` and `mask` on
  SDK groups.
- Output formats: H.265, AV1, VP8, VP9, ProRes, GIF, sound alone (MP3, WAV, AAC) and image sequences, chosen by the extension or `--codec`.
  Quality (`--crf`, `--video-bitrate`, `--preset`, `--pixel-format`, 10 bits), transparency, `--frames`, `--every-nth-frame`, `--scale`, `--width`, `--height`,
  `--fps`, `--metadata`, `--no-overwrite`, progress, and sound options, with Remotion's names. `still` also writes JPEG and WebP.
- JavaScript API: `render()`, `still()` and `getCompositions()`, with progress and cancelling. The CLI is built on it.
- `fullgpu studio`: a live preview in the browser, drawn by the native engine, with a timeline, a form for the props, reload on save, and a Render button.
  Canvases are drawn in it too.
- Web player: `fullgpu bundle` writes a composition as a web page, `<fullgpu-player>` plays it with WebGPU, and `fullgpu-render/player` has a React `Player` and
  `Thumbnail` with the props of `@remotion/player`.
- `fullgpu serve` renders on request over HTTP, and `renderOnServer()` uses one or several servers from another machine.
- Stylesheets in React components: imported `.css`, CSS modules, Sass, `<style>`, `className`, pseudo-elements, custom properties, and Tailwind 3 and 4.
- Fonts of the project: `composition({ fonts })`, `@font-face`, `@remotion/fonts`, `@remotion/google-fonts` and the `FontFace` API, with woff2 and variable fonts.
- React components, boxes: gradients with any stops (linear, radial, conic, repeating), several backgrounds, background images, borders per side (dashed, dotted,
  double...), a radius per corner, several and inset shadows, `outline`, `objectFit`, `objectPosition`, `zIndex` with stacking contexts, `visibility`, and every CSS
  color. In the SDK: `gradient` with `stops`, and `fit` and `position` on images.
- React components, text: gradient text, outlines, ellipsis, line clamping, justified and balanced lines, font features, small caps, `sub` and `sup`, list markers.
- `calc()`, `min()`, `max()`, `clamp()`, viewport units and logical sides wherever a length is read.
- CSS grid.
- Form elements in React components: `<button>`, `<input>` of every type, `<textarea>`, `<select>`, `<fieldset>`, `<progress>`, `<meter>`, `<details>`, `<dialog open>`...
  They look as in Chrome until a style says otherwise, and stylesheets can use `::placeholder`, `:checked`, `:disabled` and the like.
- Tables: `<table>` and its parts, and `display: table` and `table-*`, laid out as in Chrome: automatic and fixed columns, spans, collapsed borders, captions, `verticalAlign`,
  and `opacity`, `transform` and `filter` on rows and cells.
- 2D and 3D transforms (`skew`, `rotateX`, `rotateY`, `perspective`, `preserve-3d`, `backfaceVisibility`, `matrix3d`), all the `filter` functions, `backdropFilter`, blend
  modes and `isolation`, in React components and on SDK groups and nodes.
- Layout JSON: optional `times` on streams and audio clips, and the `transition` draw.
- Layout JSON: optional `output`, `fonts`, `scene.scale`, the `paint` draw, `matrix`, `filters`, `backdrop`, `blend` and `isolate` on groups, and more text fields. Engine
  modes `--serve` and `--audio`.
- Engine: `--stream` reads the layout from stdin while it is being compiled. Layout JSON: optional `svgs`, the `svg` draw, `clip` and
  `mask` on groups, and `decorations` on texts.

### Changed
- The documentation installs a released version, `#v0.6.0`, which always has its engine, instead of the latest code of `main`. The engine is downloaded from the repository in
  `package.json`, so a fork can release its own.
- React projects take a little longer to lay out, about 0.15 ms per frame, because more of CSS is resolved. On an RTX 5060 the 1800 frames of the benchmark scene went from 3.8 s
  to 4.1 s; the engine is as fast as before.
- Compositions with many videos start sooner: with 50 in the first frame, about 3 s instead of more than 10 s on an RTX 5060.
- A `.mov` output is now ProRes, as in Remotion. Pass `--codec h264` for the old kind of file.
- `still` writes the pixels without loss (they used to go through H.264), and a React composition without a background gives a transparent PNG.
- There is no limit of 512 draws per frame.
- React components follow CSS where they used to differ: positioned, transformed and translucent boxes are painted above the others; links, lists, headings, `sub`,
  `sup` and `hr` have their browser look; a word longer than its box sticks out of it; `opacity` fades a box and its children as one layer.
- The layout of React components is closer to Chrome: margins between blocks collapse, flex items do not shrink below their content, images sit on the baseline of
  their line, and every line of text and every box edge lands on Chrome's pixel, also with `--scale`. Simple texts may move by up to 1.5 px.
- React components: letters missing from a font use the fallback Chrome picks on Linux, with its line height, and `lang` is honored.
- Emoji that could come out in black and white are now in color.
- Photos are turned as their EXIF data says, and images shown at less than half their size are smoother.
- An unknown color gives a warning in React components instead of stopping the render.
- A font family that is neither installed nor declared gives a warning.
- React components: styles on inline children, which used to be ignored with a warning, are now drawn (`<strong>` is
  bold, `<em>` is italic). An inline child with `display: block` or `flex`, or positioned absolutely, is its own box, and `display: none` hides it.
- React components: a `<Video>` without `muted` is now heard. If you added an `<Audio>` with the same file to get its sound,
  remove it or mute the video.
- `fullgpu render` starts the engine before the layout is ready and renders while Node compiles the rest. On an RTX 5060, 960
  frames of per-word animation go from 2.5 s to 1.95 s in total and the benchmark scene (1800 frames, two videos) from 4.1 s to 3.8 s.
- Texts, images and SVGs are drawn shortly before the frame that shows them, on several CPU threads, and leave GPU memory when they
  add up to 512 MB. A text that changes on every frame no longer fills the GPU's memory.
- React components: `overflow: "hidden"` cuts all the content to the box and its rounded corners. It used to round only the children
  that filled it.
- Building the engine needs Rust 1.89.
- The engine mixes the sound itself instead of building an ffmpeg filter graph, so many clips no longer slow it down (260 clips
  over 10 minutes: 50 s before, 5 s now). The audio track is always 48 kHz stereo and is padded with silence up to the end
  of the last clip.
- React components: a `lineHeight` in `em` or `%` is inherited as the computed length, like in CSS.

### Fixed
- npm 12 refused to install the package from GitHub (`EALLOWGIT`): the documentation gives it the permission it asks for, `--allow-git=root`.
- An engine older than the CLI, such as the one downloaded for a version whose code has changed since its release, failed with only its usage. The CLI does not use it, and
  says what to do; `doctor` reports it too. The engine has `--version`.
- `fullgpu speak`: words without sense that the voice sometimes says before or after a sentence went unnoticed, because Whisper does not write them down. Speech in which no
  word is heard now counts as a bad take: the sentence is read again, and a warning says where it is if it does not go away.
- `transition()` could not be imported from `fullgpu-render`, as its documentation says.
- With the GPU full, for instance with several renders at once, a clip moved to the CPU for the rest of the process and was said to be impossible to decode. It waits up to
  4 seconds for room, only that clip moves, and the warning says why.
- A healthy video at 23.976 fps and similar rates could be called damaged by `stabilize`, `reframe`, `scenes` and `track`.
- Web player in Firefox: `fontVariantNumeric`, `fontFeatureSettings` and `fontKerning` were lost with the fonts of the project (with an installed font there is a warning), and
  texts were up to 0.8% wider or narrower, and big ones a few px out of place.
- React components: a CSS mask also hides what sticks out of its box, as in Chrome.
- React components: `flexWrap` places its lines as in Chrome, in rows and in columns: `alignContent` (also with a single line), the height of stretched lines, margins and
  `position: relative` inside them, and pictures, which keep their own size.
- Texts and pictures more than 8192 px wide or tall, such as a long news ticker or a panorama, stopped the render. They are drawn whole, up to the size that the GPU can
  hold (32768 px on recent NVIDIA cards), and at a lower resolution beyond it.
- A text, a picture or a video that grows from nothing (`fontSize: 0`, `width: 0`) stopped the render, or left it waiting for ever.
- React components: style values that do not exist, such as a `fontWeight` out of 1 to 1000 or a misspelled `padding` on a button, are skipped as in a browser, and an
  animated `fontWeight` may have decimals. `verticalAlign` in `%` works on boxes inside a line of text.
- React components: a plain `<video>` or `<audio>` stopped the render. As in Remotion, nobody plays them: the video shows its first frame, the sound is not heard, and a
  warning says what to use instead.
- `check` and `render` say which video is missing when it has no size, instead of failing with "Invalid array length".
- React components: a page with more than 20 boxes inside lines of text could stop with "text layout did not settle". `margin: auto` centers positioned boxes, boxes inside a
  `<span>` with padding or margins are in their place, `vertical-align: middle` uses the font of the line, and `groove` and `ridge` borders have their two tones.
- `inset` and `outset` borders without a color are gray whatever the color of the text, as in Chrome.
- A crash of the engine in the middle of a render (a lost GPU, a shader that does not compile) left the command waiting for ever. It ends with exit code 1 and the reason,
  and leaves no temporary files.
- The code of a React project, bundled for each command, stayed in the system's temporary folder (up to 5 MB each time).
- `--help` after a command prints the help.
- A video shows the last picture of its file that has already started, like a browser. It used to be the nearest one, so some frames were one picture ahead.
- Videos in Three.js textures, in canvases, with `effects` and inside `<Freeze>` look like the ones that the engine draws: BT.601, full range, HDR, rotated and
  mirrored files, pixels that are not square, transparency, and the same frame at any frame rate or speed. Damaged and cut-short files give the same warnings.
- Videos in compositions that are not 30 fps played at the wrong speed.
- React components: texts that follow each other in a flex or grid container (`Frame {frame}`) are one text, as in CSS, and not one item each. A `<canvas>` in a flex
  container does not shrink below the size of its pixels.
- A render or a still that starts after the end of a clip shows its last frame instead of green.
- A video that starts before frame 0 (`<Sequence from={-15}>`) or whose length is not a whole number of frames
  (`trimAfter` with a `playbackRate`) no longer makes the engine reject the layout.
- Text enlarged with `scale` (above 1.25x) is drawn at that size instead of stretching its normal raster, so it is as
  sharp as in Chrome.
- The alpha of a text's `color`, such as `#ffffffcc` or `rgba(255, 255, 255, 0.8)`, was ignored in SDK compositions unless a piece of the text
  carried it. Those texts are now translucent, as written.
- Colors: the raw NV12 sent to ffmpeg is now tagged as limited-range BT.709. Newer ffmpeg versions converted the untagged
  frames on the CPU, which shifted colors and cost most of the encoder's CPU time.
- Text on Linux: a missing font (including the default Segoe UI) took its spaces from the emoji font, which made them over
  four times too wide. It now falls back to one installed sans-serif, and generic families, Arial, Times New Roman and
  Courier New resolve to the same fonts as in Chrome.
- `inset` and `outset` borders of a color close to black are lighter on both sides, as in Chrome.
- Shadows are blurred with a Gaussian (sigma = blur / 2), like CSS `box-shadow`, instead of a shorter smoothstep ramp.
  Existing shadows look softer and reach farther.

## [0.5.0] - 2026-10-30

### Added
- CLI for agents and scripts: `fullgpu still` (single frames as PNG, `--frame 0,45,90`), `fullgpu compositions`,
  `fullgpu check` (compiles every frame without rendering and reports unsupported CSS, missing media and draw limits)
  and `--json` on every command. The composition id is optional when the entry registers only one.
- `compile(comp, { range })` compiles a span of frames, with video and audio re-based to its start.
- `llms.txt` and `docs/llms-full.txt`, a complete reference for LLMs generated from the source (`npm run llms`).
- Agent skill `skills/fullgpu-render`, installable as a Claude Code plugin from this repository.
- `AGENTS.md` (and `CLAUDE.md`) for agents working on the repository.
- React layer: `zIndex` is reported as ignored instead of being accepted silently.

### Fixed
- The CLI does nothing when started through a symlink (`npm link`, an install from a local folder, pnpm): it now
  compares real paths.
- When the engine cannot be downloaded, the error says why and how to continue (`FULLGPU_BIN`); `check` downloads the
  engine too and falls back to estimated text sizes with a warning that says so.
- Text line breaks follow CSS: a `
` is a space unless `whiteSpace: "pre"`, `<br>` always breaks, and lines from
  explicit breaks are aligned with each other by `textAlign` (SDK texts without `textAlign` keep their old layout).
- `render` and `check` JSON include `durationSeconds`.

## [0.4.0] - 2026-10-30

### Added
- Remotion components rendered without a browser: `fullgpu render src/index.tsx <CompositionId> out.mp4`
  (`--props`, `--public-dir`). `react`, `remotion` and `@remotion/media` map to an own runtime that evaluates each
  frame purely; layout uses Yoga flexbox and text is measured by the engine. SSIM 0.987-0.992 against Remotion on the
  benchmark project and the new `examples/remotion-project`.
- Engine: `--measure` mode, CSS line height, `textAlign` for wrapped lines, CSS font-family lists, stroked shapes
  (CSS borders), shadows clipped under their box, up to 512 draws per frame.
- SDK: `rect` `border` and `shadow.clip`, `video` `fit: "contain"`, text `lineHeight` and `textAlign`, async `render`.

### Changed
- Border radius is clamped to half of the shorter side, like CSS (a larger radius used to hide the shape).

## [0.3.0] - 2026-10-30

### Added
- `fullgpu` CLI: `fullgpu render <composition.mjs> <out.mp4>`, `fullgpu doctor`, `fullgpu --version`.
- Prebuilt engine binaries for Windows and Linux (x64) attached to each release by GitHub Actions; the CLI downloads
  the one matching the package version, so Rust is no longer required to try it.
- SDK: `audio` clips, `font` and `align: "left"` for text; falsy children are ignored like in React.
- Engine: monospace and custom fonts; text stays in its family when a weight is missing (variable fonts).

### Security
- `remotion-baseline`: override `zod` to 4.6.6 (Dependabot alert, high severity).

## [0.2.0] - 2026-10-30

### Added
- Composition SDK (`sdk/`): `composition`, `rect`, `text`, `image`, `video`, `group`, `sequence`, compiled to the
  native engine, and `npm run render -- <file> <out.mp4>`.
- Animation core with Remotion's API (`interpolate`, `spring`, `measureSpring`, `Easing`, `interpolateColors`),
  written from scratch and tested value by value against Remotion.
- Engine: linear gradients, `object-fit: cover` video cropping, scalable text, images, voice-over mixed in parallel.
- Four examples with GIF previews (app promo, benchmark story, vertical social clip, multilingual titles) and a logo.

## [0.1.0] - 2026-10-30

### Added

- Scene model (`scene/scene.mjs`) that compiles to per-frame draw lists, the engine input format.
- Native engine (`native/`): ffmpeg NVDEC + `scale_cuda` → wgpu with shared WGSL → RGB→NV12 on the GPU → ffmpeg NVENC.
  One decoder per clip with its own playback rate, text with cosmic-text (bidi, Arabic, CJK, wrapping) and
  voice-over clips mixed and muxed in the encoder.
- Browser engine (`browser/`): WebCodecs decode → `importExternalTexture` → WebGPU → WebCodecs encode.
- Remotion baseline with the same scene, benchmark harness (`tools/bench.mjs`, `tools/run-bench.sh`) and
  synthetic test media (`tools/make-sample-media.sh`).
