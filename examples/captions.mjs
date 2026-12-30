// Word-by-word captions of a voice, timed by `fullgpu transcribe`: the word being said lights up and grows.
// 1. Put a recording at media/voice.mp3 (not in the repo; a video works too).
// 2. node sdk/cli.mjs transcribe media/voice.mp3 media/voice.json
// 3. node sdk/cli.mjs render examples/captions.mjs out/captions.mp4
import { composition, rect, text, audio, captionPages, spring, interpolate } from "../sdk/index.mjs";
import captions from "../media/voice.json" with { type: "json" };

const W = 1080;
const H = 1920;
const FPS = 30;
const SOFT = "rgba(255,255,255,0.45)";
const pages = captionPages(captions, { maxWords: 5, maxChars: 26 });
const frameOf = (ms) => Math.round((ms / 1000) * FPS);
const end = frameOf(captions.at(-1)?.endMs ?? 0) + FPS;

export default composition({ width: W, height: H, fps: FPS, durationInFrames: end, background: "#0E0F13" }, ({ frame }) => {
  const now = (frame / FPS) * 1000;
  const page = pages.find((p) => now >= p.startMs && now < p.endMs);
  const enter = page && spring({ frame: frame - frameOf(page.startMs), fps: FPS, config: { damping: 14, stiffness: 200 } });
  return [
    rect({ x: 0, y: 0, width: W, height: H, gradient: { from: "#12142B", to: "#0E0F13", angle: 180 } }),
    rect({ x: 80, y: H - 120, width: W - 160, height: 8, radius: 4, color: "rgba(255,255,255,0.12)" }),
    rect({ x: 80, y: H - 120, width: Math.max(8, (W - 160) * (frame / (end - 1))), height: 8, radius: 4, color: "#7CF3CF" }),
    page &&
      text({
        // Each piece is one word, with its own color and size at every moment. The space before it is a piece too, so that it does not
        // count when the line is centered.
        text: page.words.flatMap((w) => {
          const said = interpolate(now, [w.startMs, w.startMs + 80], [0, 1], { extrapolateLeft: "clamp", extrapolateRight: "clamp" });
          const talking = now >= w.startMs && now < w.endMs;
          const word = { text: w.text.trim(), color: talking ? "#7CF3CF" : said ? "#FFFFFF" : SOFT, scale: talking ? 1 + 0.08 * said : 1 };
          return w.text.startsWith(" ") ? [" ", word] : [word];
        }),
        x: W / 2,
        y: H / 2 + (1 - enter) * 40,
        size: 104,
        weight: 800,
        maxWidth: W - 160,
        lineHeight: 132,
        textAlign: "center",
        opacity: Math.min(1, enter * 1.5),
      }),
    audio({ src: "media/voice.mp3" }),
  ];
});
