# AGENTS.md

Instructions for AI coding agents working **on** fullgpu-render. To **use** it to make a video, read
[`skills/fullgpu-render/SKILL.md`](skills/fullgpu-render/SKILL.md) and [`docs/llms-full.txt`](docs/llms-full.txt) instead.

## What this is

A programmatic video renderer that keeps every frame on an NVIDIA GPU: NVDEC decode, wgpu compositing (WGSL shared
with a WebGPU variant), NVENC encode. JavaScript describes the video and compiles it to a layout JSON (draw list per
frame); a Rust engine renders that JSON.

```
SDK composition (.mjs) ─┐
                        ├─▶ sdk/compose.mjs compile() ─▶ layout JSON ─▶ native/ (Rust) ─▶ MP4
Remotion entry (.tsx) ──┘    ▲
  └─ sdk/react/: esbuild bundle → own React runtime → Yoga layout (text measured by `fullgpu-render --measure`)
```

## Layout

| Path | What |
|---|---|
| `sdk/cli.mjs`, `api.mjs`, `output.mjs` | The `fullgpu` CLI on top of the JavaScript API (`render`, `still`, `getCompositions`), and what each output format means |
| `sdk/compose.mjs` | SDK nodes and `compile()` to the engine's layout JSON. Helpers: `paint.mjs` (backgrounds, borders, shadows), `color.mjs`, `filters.mjs`, `matrix.mjs` and `extent.mjs` (3D, what a layer covers), `bitmap.mjs` (pixels made in JS), `sound.mjs` (sound effects and ducking: options and defaults), `grade.mjs` (color grading and chroma key: options and the numbers for the shader) |
| `sdk/chrome.mjs`, `pages.mjs` | An installed browser over a DevTools pipe, and the pictures it takes of the pages of `<iframe>` (`react/iframe.mjs`). Loaded only when a frame has one |
| `sdk/transcribe.mjs`, `whisper.mjs`, `captions.mjs` | `fullgpu transcribe`: speech to words with their times (voice detector + whisper.cpp in its own process), where whisper.cpp and the models come from, and pages, SRT and VTT |
| `sdk/subtitles.mjs`, `embed.mjs` | `fullgpu captions` and `render --captions`: captions between formats, and into a video for television without encoding it. `cues.mjs` (SRT, VTT, and words into lines on screen), `cea608.mjs` (CEA-608 and SCC), `teletext.mjs`, `sei.mjs` (captions inside H.264 and H.265 pictures), `mp4.mjs` (rewrites an MP4 or MOV sample by sample) |
| `sdk/speak.mjs`, `llama.mjs` | `fullgpu speak`: a script read aloud (VoxCPM2 in llama.cpp's own server), checked and timed by listening to it with `transcribe.mjs`; the voice and Whisper take turns, because both do not fit in 8 GB |
| `sdk/scenes.mjs` | `fullgpu scenes`: from the changes of scene that the engine finds to a list of scenes in frames of a composition |
| `sdk/match.mjs`, `match-frames.mjs` | `fullgpu match`: the `grade` that gives a clip the colors of another. The engine takes a few frames of each (`still()`), and `match-frames.mjs` finds the details that both show and fits the color wheels to them |
| `sdk/stabilize.mjs`, `steady.mjs` | `fullgpu stabilize`: the engine says how the camera moved, and `steady.mjs` finds the calm path that stays close to it, what that does to each frame, and which of them `video({ stabilize })` needs |
| `sdk/reframe.mjs`, `follow.mjs` | `fullgpu reframe`: the engine says who is seen and where, and `follow.mjs` chooses who to follow in each scene, the path of the crop, and what `video({ reframe })` shows in each frame. The two models are downloaded like those of `transcribe` |
| `sdk/track.mjs`, `tracked.mjs` | `fullgpu track`: the engine says where the faces and the marked boxes are, and `tracked.mjs` turns it into what is saved and says where each thing is in a frame, for `tracked()` and `<Tracked>` (`react/tracked.mjs`) |
| `sdk/scopes.mjs` | `fullgpu scopes`: waveform, parade, vectorscope and histogram of a frame. The sums and the drawings are in `studio/ui/scope.js`, which the Scopes tab of the Studio also uses (`studio/ui/scopes.js`) |
| `sdk/mcp.mjs`, `mcp-tools.mjs` | `fullgpu mcp`: an MCP server over stdio. `mcp.mjs` is the protocol (both kinds of revision, jobs, progress, cancelling); `mcp-tools.mjs`, the tools: each one is a command of the CLI in a process of its own, and a new option of a command has to be added there too |
| `sdk/command.mjs` | What the commands with a file of their own share: `--json`, Ctrl-C, progress and exit codes |
| `sdk/timeline.mjs`, `timeline-clips.mjs`, `xmeml.mjs` | `fullgpu timeline`: a project for Premiere Pro or DaVinci Resolve. `timeline-clips.mjs` compiles the composition with `layers: true` and decides which clips there are and which draws belong to each; `timeline.mjs` copies the media and has the engine render the rest; `xmeml.mjs` writes the XML |
| `sdk/engine.mjs` | Starts the engine and hands it the layout in parts while it is compiled (`render`) |
| `sdk/animation.mjs` | `interpolate`, `spring`, `Easing`, `interpolateColors` (checked against Remotion as an oracle) |
| `sdk/fonts.mjs`, `media-cache.mjs`, `media-size.mjs` | Project fonts, downloads and their cache in the user's folder, natural sizes |
| `sdk/react/` | Remotion compatibility. Core: `project.mjs` (esbuild, which package maps to what), `runtime.mjs` (JSX + hooks), `remotion.mjs`, `react.mjs`, `layout.mjs` (Yoga → SDK nodes), `flex.mjs` + `wrap.mjs` (what Yoga does differently from CSS), `grid.mjs` + `cells.mjs` (CSS grid), `table.mjs` + `table-sizes.mjs` (tables), `measure.mjs` |
| `sdk/react/`, CSS | `values.mjs` (`calc()`, units), `css.mjs`, `paint.mjs`, `effects.mjs` (transforms), `lists.mjs`, `svg.mjs`; stylesheets: `stylesheet.mjs`, `styles.mjs`, `css-bundle.mjs`, `tailwind.mjs` |
| `sdk/react/`, packages | One file per `@remotion/*` package that needs its own version (`transitions.mjs`, `lottie.mjs`, `gif.mjs`...), and `matte.mjs` and `tracked.mjs`, the `<Matte>` and `<Tracked>` that Remotion does not have; canvases: `canvases.mjs`, `three.mjs`, `skia.mjs`, `rive.mjs`, `image.mjs` (2D), `effect-chain.mjs`, `gl.mjs` + `drawing-buffer.mjs` (WebGL), `html-canvas.mjs` + `snapshot.mjs` (HTML in a canvas), `blur-slide*.mjs`; `iframe.mjs` + `forms.mjs` |
| `sdk/bundle.mjs`, `browser/player/` | `fullgpu bundle` and the web player: `element.mjs` (`<fullgpu-player>`), `react.mjs` (`Player`), `core.mjs`, `draw.mjs` + `gpu.mjs` (the compositor in WebGPU), `cube.mjs` (the twin of `cube.rs`), `smooth.mjs` (the twin of `smooth.rs`), `text.mjs`, `media.mjs`, `mixer.mjs` + `treatment.mjs` + `dsp.mjs` (sound; `dsp.mjs` is the twin of `dsp.rs`). `sdk/platform.mjs` is what differs between Node and a browser (`platform.browser.mjs`) |
| `sdk/serve.mjs`, `remote.mjs`, `job.mjs`, `media-rules.mjs` | Render server, its client (`renderOnServer`), one render in its own process, and what a request may read |
| `sdk/studio/` | `fullgpu studio`: server, project thread (`worker.mjs`), props form, timeline, and the page in `ui/` |
| `native/src/` | Engine: `main.rs` (scheduling, `--measure`), `serve.rs` (`--serve`, the Studio), `layout.rs` (JSON schema), `feed.rs` (layout from a file or, in parts, from stdin) |
| `native/src/`, pictures | `gpu.rs` (wgpu compositor), `paint.rs` (CSS boxes), `matrix.rs`, `text.rs` (cosmic-text), `fonts.rs`, `fontconfig.rs`, `emoji.rs`, `svg.rs` (resvg), `sharp.rs` (raster sizes), `cube.rs` (`.cube` LUTs), `rasters.rs` (which textures each frame needs) |
| `native/src/`, media | `source.rs` (what an input video is), `develop.rs` (color, rotation, HDR), `ffmpeg.rs`, `zerocopy.rs` (feature), `moments.rs` (which frames of the source each output frame needs), `smooth.rs` (the frames in between of a slowed video), `skim.rs` (reads a whole video as small pictures), `scenes.rs` (`--scenes`, where a video changes to another scene), `motion.rs` (`--motion`, how its camera moves), `subjects.rs` (`--subjects`, who is seen in it) + `net.rs` (runs its ONNX models on the CPU), `track.rs` (`--track`, where faces and marked boxes go) + `patch.rs` (follows a piece of the picture), `audio.rs` (sound mixing), `dsp.rs` (its effects and loudness), `export.rs` + `pixels.rs` (output formats) |
| `shaders/` | WGSL, used by the engine and the player. `compose.wgsl` is the compositor, `paint.wgsl` the CSS boxes, `effects.wgsl` filters and blends, `grade.wgsl` color grading and chroma key, `smooth.wgsl` the optical flow of slow motion, `transitions.wgsl` the shader transitions |
| `browser/render.mjs`, `server.mjs` | WebGPU + WebCodecs engine of the benchmark (same shaders) and its local server |
| `scene/`, `tools/bench.mjs` | Benchmark scene and measurement tooling |
| `remotion-baseline/` | The same benchmark scene as a real Remotion project (reference and acceptance test) |
| `examples/` | SDK examples and `examples/remotion-project` (rendered GIFs in `docs/examples/`) |
| `docs/llms/llms-full.template.md` → `docs/llms-full.txt` | Reference for LLMs, generated by `npm run llms` |
| `skills/fullgpu-render/`, `.claude-plugin/` | Agent skill, installable as a Claude Code plugin |

## Commands

```bash
npm install
npm test                                   # all JS tests (no GPU needed); a new test file has to be added to the `test` script
FULLGPU_CHROME=/path/to/chrome npm test    # also the tests of the web player and the Studio, in a real browser; FULLGPU_FIREFOX does it in Firefox
npm run build                              # cargo build --release of the engine
cd native && cargo test --release          # Rust tests; on a machine with an NVIDIA GPU add `-- --include-ignored --test-threads=1`
npm run shaders                            # regenerate browser/player/shaders.mjs after changing shaders/
npm run llms                               # regenerate docs/llms-full.txt after changing the CLI, the API or CSS support
claude plugin validate .                   # after touching .claude-plugin/ or the skill
npm run media                              # synthetic inputs in media/ (needs ffmpeg)
node sdk/cli.mjs still examples/remotion-project/src/index.tsx out/x.png --frame 75 --public-dir examples/remotion-project/public
```

The CLI prefers `native/target/release/fullgpu-render` over the downloaded engine, so a local `npm run build` is what
`node sdk/cli.mjs` runs.

## Rules

- **Tests first.** Every feature or bug fix starts with a failing test (`node:test` in `*.test.mjs` next to the code,
  `#[test]` in Rust; GPU tests are `#[ignore = "necesita una GPU NVIDIA"]`).
- **Look at the frames.** For anything visual, render a still before and after (`fullgpu still`) and look at it. For
  Remotion fidelity, compare with `npx remotion still ... --gl=swangle` (from `remotion-baseline/`) using ffmpeg SSIM.
  Never run two Remotion renders at once; prefer stills over full Remotion renders (they are heavy on this laptop).
- **Do not regress existing output.** Engine changes must leave existing layouts pixel-identical unless intended:
  render the same layout JSON with the previous release binary and compare (SSIM 1.0).
- **Keep frames on the GPU.** Say whether a change adds a CPU round trip; include `tools/bench.mjs` numbers for render
  path changes, and check `nvidia-smi` clocks (the laptop GPU throttles).
- **New fields are optional.** The layout JSON and SDK options stay backward compatible: new fields get serde defaults
  and SDK defaults that keep the old behavior (see `shadow.clip`).
- **The SDK does not use an engine older than it.** When the SDK starts to need something new from the engine (a mode, a field of the layout), raise `SPEAKS` in
  `sdk/engine.mjs` and `native/src/main.rs`: the engine of the last release is what people have downloaded.
- **Unsupported CSS warns, never crashes.** In `sdk/react/layout.mjs`, anything the engine cannot draw goes through
  `warn()` and is skipped, so `fullgpu check` can report it.
- **Docs follow the code.** After changing the CLI, exported API or supported CSS, run `npm run llms`; the test in
  `tools/llms.test.mjs` fails otherwise. Update `skills/fullgpu-render/SKILL.md`, `README.md` and `CHANGELOG.md` when
  behavior changes.
- **Style.** Source comments are in Spanish, like the existing code; README, docs, CLI messages and errors are English.
  Match the surrounding code's naming and comment density.
- **Commits.** Small commits with a descriptive message. No `Co-Authored-By` or other AI attribution lines.
- **Never commit** `media/`, `out/`, third-party logos or private material (`.gitignore` covers `media/` and `out/`).

## Releasing

The CLI downloads the engine binary of the release that matches `package.json`'s version, so any engine change ships
as a release:

1. Bump the version in `package.json`, `package-lock.json`, `native/Cargo.toml` (+ `Cargo.lock`) and
   `.claude-plugin/plugin.json`, and in the install commands of `README.md` and `skills/fullgpu-render/SKILL.md`; then `npm run llms` (tests check that they match).
2. Add the `CHANGELOG.md` entry, run `npm test` and the Rust tests with `--include-ignored`.
3. Push `main`, then tag `vX.Y.Z` and push the tag: `.github/workflows/release.yml` builds and attaches the Windows
   and Linux binaries.
4. Verify from an empty folder: `npm install --allow-git=root github:WassimAarab08/fullgpu-render#vX.Y.Z` and render something.
