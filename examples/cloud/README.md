# Rendering on other machines

**Status.** Tested on one Linux machine with an RTX 5060: `fullgpu serve` and `renderOnServer` (two servers on localhost sharing one video). The two Dockerfiles have
been built with Docker 29 on another machine without a GPU, where the server starts, passes its health check, asks for the token and stops cleanly. What the images
contain has rendered on the RTX 5060 in a sandbox with the driver's libraries of the host: a video, a still and a GIF through the server, and the same video through
`runpod/handler.py`, with version 2.5.0 of the `runpod` package in its local test mode, also uploaded to a test S3 server. `docker run --gpus all` itself, with the
NVIDIA Container Toolkit, has **not been tried**, and nothing here has run on Runpod or any other cloud. Check the first render of a deployment by eye.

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
- A request that brings `props` could use them to make the server read any address that it can reach. So a URL of an image, a video, a sound,
  a font or a stylesheet only loads if it is whole in the code or the stylesheets of an `--entry` project. With `--allow-remote-media` the others load too,
  but only from public internet addresses.
- `fetch()` in the code of an `--entry` project can complete a URL with the props if the site is written in the code and is public. For an address of
  this machine or its network (`http://localhost:3000/...`, `http://10.0.0.5/...`) the whole URL must be in the code. Redirects follow the same rules.
- These rules do not cover other ways to use the network or the disk from Node, such as `node:http` or `node:fs` in your own code.
- The server speaks plain HTTP. Across the internet put it behind HTTPS (a reverse proxy) or in a VPN; otherwise the token travels in the
  clear.
- Fonts of the project (`@font-face`, Google Fonts, `fonts` of an SDK composition) work on every server, also inside a bundle. For the other ones, install
  the same fonts on every server, or lines may break differently from one part to the next.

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
