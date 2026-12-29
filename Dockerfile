# fullgpu serve in a container: renders on request with the host's NVIDIA GPU.
#
#   docker build -t fullgpu-render .
#   docker run --init --gpus all -p 7788:7788 -e FULLGPU_TOKEN=$(openssl rand -hex 32) fullgpu-render --allow-bundles
#
# --allow-bundles runs the code that clients upload. To serve only your own project instead, make it with `fullgpu bundle` and add
# it to an image of your own (see examples/cloud/runpod/Dockerfile), or mount it: -v $PWD/bundle:/bundle:ro ... --entry promo=/bundle
#
# The host needs an NVIDIA driver and the NVIDIA Container Toolkit. The driver's libraries (CUDA, NVENC, NVDEC, Vulkan) come from the
# host, so there is no CUDA image to build on.

FROM rust:1.89-bookworm AS engine
WORKDIR /src
COPY shaders shaders
COPY native native
# The default engine, which uses ffmpeg through pipes: it does not depend on the version of FFmpeg's libraries.
RUN cargo build --release --locked --manifest-path native/Cargo.toml

# Debian's ffmpeg may lack scale_cuda, so a static build that has it is used. If the driver is too old for it ("Driver does not support
# the required nvenc API version"), build with an older one: --build-arg FFMPEG=ffmpeg-n8.1-latest-linux64-gpl-8.1
FROM debian:bookworm-slim AS ffmpeg
ARG FFMPEG=ffmpeg-n9.1-latest-linux64-gpl-9.1
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates curl xz-utils && rm -rf /var/lib/apt/lists/*
RUN curl -fsSL "https://github.com/BtbN/FFmpeg-Builds/releases/download/latest/${FFMPEG}.tar.xz" -o /tmp/ffmpeg.tar.xz \
 && mkdir /ffmpeg && tar -xJf /tmp/ffmpeg.tar.xz -C /ffmpeg --strip-components=1 \
 && /ffmpeg/bin/ffmpeg -hide_banner -encoders | grep -q h264_nvenc \
 && /ffmpeg/bin/ffmpeg -hide_banner -filters | grep -q scale_cuda

FROM node:22-bookworm-slim
# The Vulkan loader, what NVIDIA's Vulkan driver links to, and fonts: texts use the fonts of the machine that renders.
RUN apt-get update && apt-get install -y --no-install-recommends \
      ca-certificates libvulkan1 libglvnd0 libgl1 libegl1 libx11-6 libxext6 \
      fonts-inter fonts-liberation fonts-dejavu-core fonts-noto-core fonts-noto-cjk fonts-noto-color-emoji \
 && rm -rf /var/lib/apt/lists/*
COPY --from=ffmpeg /ffmpeg/bin/ffmpeg /ffmpeg/bin/ffprobe /usr/local/bin/
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts && npm rebuild esbuild
COPY sdk sdk
COPY browser/player browser/player
COPY --from=engine /src/native/target/release/fullgpu-render /usr/local/bin/fullgpu-render
# The toolkit's default is only "compute,utility": NVENC needs `video`, and Vulkan needs `graphics`.
ENV NVIDIA_VISIBLE_DEVICES=all \
    NVIDIA_DRIVER_CAPABILITIES=all \
    FULLGPU_BIN=/usr/local/bin/fullgpu-render \
    NODE_ENV=production
RUN mkdir /work && chown node:node /work
USER node
EXPOSE 7788
HEALTHCHECK --interval=30s --timeout=5s CMD ["node", "-e", "fetch('http://127.0.0.1:7788/health').then((r) => process.exit(r.ok ? 0 : 1), () => process.exit(1))"]
ENTRYPOINT ["node", "/app/sdk/cli.mjs", "serve", "--host", "0.0.0.0", "--port", "7788", "--work-dir", "/work"]
