// A whole video from a script, narrated by `fullgpu speak`: one scene per paragraph, as long as the voice needs, with captions.
// 1. node sdk/cli.mjs speak examples/narration.txt media/narration.wav media/narration.json --scenes media/narration-scenes.json
// 2. node sdk/cli.mjs render examples/narration.mjs out/narration.mp4
import { composition, rect, text, audio, group, captionPages, interpolate, spring } from "../sdk/index.mjs";
import captions from "../media/narration.json" with { type: "json" };
import narration from "../media/narration-scenes.json" with { type: "json" };

const [W, H] = [1920, 1080];
const { fps, scenes } = narration;
const COLORS = [["#1B1E4B", "#7CF3CF"], ["#4A1942", "#FFB86B"], ["#0F3D3E", "#F9F871"], ["#3A1C1C", "#FF8FA3"]];
const pages = captionPages(captions, { maxWords: 8, maxChars: 44 });
const last = scenes.at(-1);
const clamp = { extrapolateLeft: "clamp", extrapolateRight: "clamp" };

export default composition({ width: W, height: H, fps, durationInFrames: last.startFrame + last.durationInFrames + fps / 2, background: "#0B0C10" }, ({ frame }) => {
  const now = (frame / fps) * 1000;
  const i = Math.max(0, scenes.findLastIndex((s) => frame >= s.startFrame));
  const { startFrame, durationInFrames } = scenes[i];
  const [dark, bright] = COLORS[i % COLORS.length];
  const enter = spring({ frame: frame - startFrame, fps, config: { damping: 200 } });
  const page = pages.find((p) => now >= p.startMs && now < p.endMs);
  return [
    rect({ x: 0, y: 0, width: W, height: H, gradient: { from: dark, to: "#0B0C10", angle: 160 } }),
    group({ opacity: enter }, [
      text({ text: String(i + 1), x: W - 300, y: H - 270 + (1 - enter) * 60, size: 720, weight: 800, color: "rgba(255,255,255,0.06)" }),
    ]),
    // How far each scene is.
    ...scenes.flatMap((s, k) => {
      const width = (W - 240 - 16 * (scenes.length - 1)) / scenes.length;
      const x = 120 + k * (width + 16);
      const done = interpolate(frame, [s.startFrame, s.startFrame + s.durationInFrames], [0, width], clamp);
      return [rect({ x, y: 96, width, height: 8, radius: 4, color: "rgba(255,255,255,0.16)" }), done > 0 && rect({ x, y: 96, width: Math.max(8, done), height: 8, radius: 4, color: bright })];
    }),
    page &&
      text({
        text: page.words.flatMap((w) => {
          const word = { text: w.text.trim(), color: now < w.startMs ? "rgba(255,255,255,0.4)" : now < w.endMs ? bright : "#FFFFFF" };
          return w.text.startsWith(" ") ? [" ", word] : [word];
        }),
        x: W / 2,
        y: H / 2,
        size: 96,
        weight: 800,
        lineHeight: 116,
        maxWidth: W - 480,
        textAlign: "center",
      }),
    audio({ src: "media/narration.wav" }),
  ];
});
