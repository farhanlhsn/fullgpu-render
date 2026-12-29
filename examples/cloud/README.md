# Rendering on other machines

**Status.** `fullgpu serve`, `renderOnServer` and the logic of `runpod/handler.py` are tested on one Linux machine with an RTX 5060
(two servers on localhost sharing one video, and the handler with a stand-in for the `runpod` module). The two Dockerfiles have
**not been built**, and nothing here has run on Runpod or any other cloud. Check the first render of a deployment by eye.

## Your own machines

```bash
export FULLGPU_TOKEN=$(openssl rand -hex 32)
fullgpu serve --host 0.0.0.0 --allow-bundles     # on each machine with a GPU
```

```js
import { renderOnServer } from "fullgpu-render/remote";

// After: fullgpu bundle src/index.tsx --out out/web --all-assets
await renderOnServer({
  url: ["http://gpu-1:7788", "http://gpu-2:7788"],
  token: process.env.FULLGPU_TOKEN,
  bundle: "out/web",
  composition: "Promo",
  props: { title: "Hello" },
  out: "promo.mp4", // or .mov, .mkv, .webm, .gif, .mp3...
  codec: "h265", crf: 22, // the output options of render(), except those that name files
  onProgress: ({ progress }) => console.log(progress),
});
```

- `stillOnServer({ ..., frame: 30, out: "poster.png" })` does the same for one frame.
- With several servers the video is cut at keyframes, each server renders a part, the sound is mixed once, and ffmpeg joins it all here
  without encoding again. That works with h264, h265 and av1; one server renders the other formats whole. Splitting only helps with more than one GPU: on a single one it is slower than one render.
- `--allow-bundles` runs the code that clients upload, so give the token only to people you would give a shell on that machine. To render
  only your own projects use `--entry promo=src/index.tsx` and `entry: "promo"` instead of `bundle`.
- Media that comes as a URL in `props` is refused, because it would let a client reach whatever the server can reach. With
  `--allow-remote-media` it is downloaded, but only from public internet addresses. URLs written in the code of an `--entry` project
  always work. This covers images, videos and sounds, not code of yours that calls `fetch()` with something from the props.
- The server speaks plain HTTP. Across the internet put it behind HTTPS (a reverse proxy) or in a VPN; otherwise the token travels in the
  clear.
- Texts use the fonts installed on each server. Install the same ones everywhere, or lines may break differently from one part to the next.

## Docker

See the comments in [`Dockerfile`](../../Dockerfile). `NVIDIA_DRIVER_CAPABILITIES=all` is set in the image because the default leaves out
NVENC and Vulkan.

## Runpod serverless

[`runpod/`](runpod/) has a worker image with your project inside and a handler that passes each job to a `fullgpu serve` in the same
container. Files over 7 MB need an S3-compatible bucket (the `BUCKET_*` variables), because answers are limited to 10 MB.

To split a video over several workers, send one job per part and join the results where ffmpeg is installed:

```js
import { gopSize, joinParts, splitFrames } from "fullgpu-render/remote";

const parts = splitFrames([0, durationInFrames], 4, gopSize(fps));
// One job per part: { part: "video", frames: [first, last - 1] }, and one more: { part: "audio" }. Download their files, and then:
await joinParts({ parts: files.map((file, i) => ({ file, frames: parts[i][1] - parts[i][0] })), fps, audio, out: "promo.mp4" });
```
