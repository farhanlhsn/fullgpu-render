// Tests de las opciones de salida: qué se le pide al motor con cada combinación, y qué combinaciones se rechazan.
import { test } from "node:test";
import assert from "node:assert/strict";
import { videoOutput, withDefaults, stillOutput, parseFrames, frameList, sequenceFiles, outputSize, jpegScale, nvencQuality, partOf, CODECS } from "./output.mjs";

const spec = (options, out, ctx = {}) => videoOutput(options, out).engine({ fps: 30, seconds: 2, transparent: "implicit", ...ctx });
const opts = (s) => Object.fromEntries(s.video.options);

test("sin opciones, un .mp4 es el de siempre: h264_nvenc p4 a 8 Mbit/s, dos segundos entre claves y aac a 192k", () => {
  assert.deepEqual(spec({}, "out/a.mp4"), {
    metadata: [],
    kind: "video",
    pixels: "nv12",
    color: "bt709",
    video: { encoder: "h264_nvenc", container: "mp4", options: [["preset", "p4"], ["tune", "hq"], ["b", "8M"], ["g", "60"]] },
    audio: { encoder: "aac", options: [["b", "192K"]], rate: 48000, container: "m4a" },
  });
});

test("el códec sale de la extensión, y --codec manda si cabe en ella", () => {
  const codec = (out, options = {}) => videoOutput(options, out).codec;
  const found = ["a.mp4", "a.MKV", "a.ts", "a.mov", "a.webm", "a.gif", "a.mp3", "a.wav", "a.aac", "a.m4a", "a.mxf"].map((f) => codec(f));
  assert.deepEqual(found, ["h264", "h264", "h264", "prores", "vp8", "gif", "mp3", "wav", "aac", "aac", "dnxhr"]);
  assert.equal(codec("a.mov", { codec: "h264" }), "h264");
  assert.equal(codec("a.webm", { codec: "av1" }), "av1");
  assert.equal(codec("a.mkv", { codec: "h264-mkv" }), "h264");
});

test("parejas imposibles: el error dice qué se puede", () => {
  const fails = (options, out, re) => assert.throws(() => videoOutput(options, out), re);
  fails({ codec: "vp9" }, "a.mp4", /vp9 cannot go in a \.mp4 file: use \.webm or \.mkv or drop --codec to get h264/);
  fails({ codec: "h264-ts" }, "a.mp4", /h264-ts cannot go in a \.mp4 file: use \.ts/);
  fails({ codec: "xvid" }, "a.mp4", /--codec must be one of: h264, h265/);
  fails({}, "a.avi", /Unknown output extension \.avi \(known: \.mp4/);
  fails({}, "out", /needs an extension.*--sequence/);
  fails({}, "a.png", /fullgpu still/);
  fails({ audioCodec: "aac" }, "a.webm", /--audio-codec aac cannot go in a \.webm file \(it can: opus\)/);
  fails({ audioCodec: "aac" }, "a.mp3", /it can: mp3/);
  fails({ pixelFormat: "yuva420p" }, "a.mp4", /h264 cannot store yuva420p .*use vp8, vp9 or prores/);
  fails({ pixelFormat: "yuva444p10le" }, "a.mov", /--prores-profile 4444/);
  fails({ pixelFormat: "yuv444p" }, "a.gif", /--pixel-format does not apply to gif/);
  fails({ crf: 20, videoBitrate: "8M" }, "a.mp4", /cannot be used together/);
  fails({ crf: 60 }, "a.mp4", /--crf for h264 must be a number from 1 to 51/);
  fails({ crf: 20 }, "a.mov", /--prores-profile/);
  fails({ preset: "p9" }, "a.mp4", /--preset must be one of: p1/);
  fails({ preset: "p5" }, "a.webm", /preset of NVENC/);
  fails({ videoBitrate: "8 megas" }, "a.mp4", /--video-bitrate takes a bitrate/);
  fails({ numberOfGifLoops: 2 }, "a.mp4", /does not apply to h264/);
  fails({ colorSpace: "bt601" }, "a.mp4", /bt601 is not supported/);
  fails({ muted: true }, "a.wav", /--muted leaves nothing/);
  fails({ scale: 0 }, "a.mp4", /greater than 0/);
  fails({ sequence: true, codec: "h264" }, "frames", /--sequence writes images/);
  fails({ sampleRate: 44100 }, "a.webm", /opus only works at 48000/);
  fails({ audioBitrate: "192k" }, "a.wav", /not compressed/);
  fails({ metadata: { "a b": 1 } }, "a.mp4", /metadata keys/);
});

test("calidad de NVENC: --crf es calidad constante sin tope, y las demás opciones pasan con su nombre", () => {
  const q = opts(spec({ crf: "18" }, "a.mp4"));
  assert.deepEqual([q.rc, q.cq, q.b, q.preset], ["vbr", "23.5", "0", "p4"]);
  for (const [codec, max] of [["h264", 51], ["h265", 51], ["av1", 63]]) {
    const all = Array.from({ length: max }, (_, i) => nvencQuality(codec, i + 1));
    assert.ok(all.every((v, i) => v >= 1 && (!i || v > all[i - 1])), codec);
    assert.equal(all.at(-1), max);
  }
  assert.equal(nvencQuality("h265", 0), 1);
  const o = opts(spec({ codec: "h265", videoBitrate: "12m", maxRate: "15M", bufferSize: "20M", preset: "p7", gop: "15" }, "a.mp4"));
  assert.deepEqual(o, { preset: "p7", tune: "hq", b: "12M", maxrate: "15M", bufsize: "20M", g: "15" });
  assert.equal(opts(spec({ x264Preset: "veryslow" }, "a.mp4")).preset, "p7");
  assert.equal(opts(spec({ preset: "fast" }, "a.mp4")).preset, "p3");
});

test("HDR: BT.2020 con la curva pedida, en 10 bits y con un códec que lo sepa guardar", () => {
  const hdr = (options, out) => {
    const plan = videoOutput(options, out);
    const s = plan.engine({ fps: 30, seconds: 2, transparent: "implicit" });
    return [plan.codec, s.color, s.pixels, s.peak];
  };
  assert.deepEqual(hdr({ hdr: "pq" }, "a.mp4"), ["h265", "bt2020-pq", "p010le", 1000]);
  assert.deepEqual(hdr({ hdr: "hlg" }, "a.mkv"), ["h265", "bt2020-hlg", "p010le", undefined]);
  assert.deepEqual(hdr({ hdr: "pq", hdrPeak: "4000", codec: "av1" }, "a.mp4"), ["av1", "bt2020-pq", "p010le", 4000]);
  assert.deepEqual(hdr({ hdr: "pq" }, "a.webm"), ["vp9", "bt2020-pq", "yuv420p10le", 1000]);
  assert.deepEqual(hdr({ hdr: "hlg", colorSpace: "bt2020-ncl" }, "a.mov"), ["prores", "bt2020-hlg", "yuv422p10le", undefined]);
  assert.deepEqual(hdr({ hdr: "pq", codec: "h265", pixelFormat: "yuv444p10le" }, "a.mov"), ["h265", "bt2020-pq", "yuv444p16le", 1000]);
  assert.deepEqual(hdr({ hdr: "hlg" }, "a.mxf"), ["dnxhr", "bt2020-hlg", "yuv422p10le", undefined]);
  assert.equal("peak" in spec({}, "a.mp4"), false);
  const fails = (options, out, re) => assert.throws(() => videoOutput({ hdr: "pq", ...options }, out), re);
  fails({ hdr: "dolby" }, "a.mp4", /--hdr must be one of: pq, hlg \(got dolby\)/);
  fails({ codec: "h264" }, "a.mp4", /h264 cannot store HDR: use h265, av1, vp9, prores or dnxhr/);
  fails({}, "a.gif", /gif cannot store HDR/);
  fails({}, "a.mp3", /mp3 cannot store HDR/);
  fails({ pixelFormat: "yuv420p" }, "a.mp4", /HDR needs 10 bits.*yuv420p10le/);
  fails({ colorSpace: "bt709" }, "a.mp4", /--hdr always uses the colors of BT\.2020/);
  fails({ codec: "dnxhr", dnxhrProfile: "hq" }, "a.mov", /HDR needs 10 bits.*--dnxhr-profile hqx or 444/);
  fails({ hdr: "hlg", hdrPeak: 1000 }, "a.mp4", /--hdr-peak is only for --hdr pq/);
  fails({ hdr: undefined, hdrPeak: 1000 }, "a.mp4", /--hdr-peak is only for --hdr pq/);
  fails({ hdrPeak: 100 }, "a.mp4", /--hdr-peak must be a number from 203 to 10000/);
  fails({ sequence: true }, "frames", /images cannot store HDR/);
  assert.throws(() => stillOutput({ hdr: "pq" }, "a.png"), /images cannot store HDR/);
});

test("DNxHR: su perfil dice los bits y el color que guarda", () => {
  const dnx = (options, out = "a.mov") => {
    const s = spec({ codec: "dnxhr", ...options }, out);
    return [s.video.encoder, opts(s).profile, s.pixels];
  };
  assert.deepEqual(dnx({}), ["dnxhd", "dnxhr_hq", "yuv422p"]);
  assert.deepEqual(["lb", "sq", "hq", "hqx", "444"].map((p) => dnx({ dnxhrProfile: p }).slice(1)), [["dnxhr_lb", "yuv422p"], ["dnxhr_sq", "yuv422p"], ["dnxhr_hq", "yuv422p"], ["dnxhr_hqx", "yuv422p10le"], ["dnxhr_444", "yuv444p10le"]]);
  assert.deepEqual(videoOutput({ codec: "dnxhr" }, "a.mov").min, [256, 120]);
  assert.throws(() => videoOutput({ codec: "dnxhr" }, "a.mp4"), /dnxhr cannot go in a \.mp4 file: use \.mov or \.mxf or \.mkv/);
  assert.throws(() => videoOutput({ codec: "dnxhr", dnxhrProfile: "x" }, "a.mov"), /--dnxhr-profile must be one of: lb, sq, hq, hqx, 444/);
  assert.throws(() => videoOutput({ codec: "dnxhr", pixelFormat: "yuv422p10le" }, "a.mov"), /dnxhr hq cannot store yuv422p10le \(it can: yuv422p\)/);
  assert.throws(() => videoOutput({ codec: "dnxhr", crf: 20 }, "a.mov"), /--crf does not apply to dnxhr: its quality is --dnxhr-profile/);
  assert.throws(() => videoOutput({ dnxhrProfile: "hq" }, "a.mp4"), /--dnxhr-profile does not apply to h264/);
});

test("MXF: DNxHR si no se dice otra cosa, con sonido sin comprimir a 48 kHz y al ritmo de una televisión o un cine", () => {
  const plan = videoOutput({}, "a.mxf");
  const s = plan.engine({ fps: 25, seconds: 2 });
  assert.deepEqual([plan.codec, s.video.container, s.audio.encoder, s.audio.container, s.audio.rate], ["dnxhr", "mxf", "pcm_s24le", "wav", 48000]);
  assert.deepEqual(["h264", "prores"].map((codec) => spec({ codec }, "a.mxf").audio.encoder), ["pcm_s24le", "pcm_s24le"]);
  assert.equal(spec({ audioCodec: "pcm-16" }, "a.mxf").audio.encoder, "pcm_s16le");
  for (const fps of [23.976, 24000 / 1001, 24, 25, 29.97, 30, 50, 59.94, 60]) assert.doesNotThrow(() => plan.engine({ fps, seconds: 1 }), `${fps}`);
  assert.throws(() => plan.engine({ fps: 15, seconds: 1 }), /MXF cannot go at 15 fps: use 23\.976, 24, 25, 29\.97, 30, 48, 50, 59\.94, 60, 100, 119\.88 or 120/);
  assert.throws(() => videoOutput({ sampleRate: 44100 }, "a.mxf"), /the sound of an \.mxf file is always at 48000 Hz/);
  assert.throws(() => videoOutput({ audioCodec: "aac" }, "a.mxf"), /--audio-codec aac cannot go in a \.mxf file \(it can: pcm-16, pcm-24\)/);
  assert.throws(() => videoOutput({ codec: "h265" }, "a.mxf"), /h265 cannot go in a \.mxf file/);
});

test("el sonido sin comprimir puede ir a 24 bits", () => {
  assert.equal(spec({ audioCodec: "pcm-24" }, "a.mov").audio.encoder, "pcm_s24le");
  assert.equal(spec({ audioCodec: "pcm-24" }, "a.wav").audio.encoder, "pcm_s24le");
  assert.equal(spec({ audioCodec: "pcm-24", separateAudioTo: "voz.wav" }, "a.mp4").audio.encoder, "pcm_s24le");
  assert.throws(() => videoOutput({ audioCodec: "pcm-24" }, "a.webm"), /it can: opus/);
});

test("h265 lleva la marca que pide Apple en mp4 y mov, y sus formatos de píxel son los de NVENC", () => {
  assert.equal(spec({ codec: "h265" }, "a.mp4").video.tag, "hvc1");
  assert.equal(spec({ codec: "h265" }, "a.mkv").video.tag, undefined);
  assert.equal(spec({ codec: "h265", pixelFormat: "yuv420p10le" }, "a.mp4").pixels, "p010le");
  assert.equal(spec({ codec: "h265", pixelFormat: "yuv444p10le" }, "a.mp4").pixels, "yuv444p16le");
});

test("alfa: prores 4444 y los formatos yuva lo guardan; vp8 y vp9 solo si se pide o el fondo es transparente a propósito", () => {
  const alpha = (options, out, transparent = "implicit") => videoOutput(options, out).alpha(transparent);
  assert.equal(alpha({}, "a.mp4", "explicit"), false);
  assert.equal(alpha({}, "a.mov"), false);
  assert.equal(alpha({ proResProfile: "4444" }, "a.mov"), true);
  assert.equal(alpha({ proResProfile: "4444", pixelFormat: "yuv444p10le" }, "a.mov"), false);
  assert.equal(alpha({}, "a.webm"), false);
  assert.equal(alpha({}, "a.webm", "explicit"), true);
  assert.equal(alpha({ pixelFormat: "yuva420p" }, "a.webm"), true);
  assert.equal(alpha({ pixelFormat: "yuv420p" }, "a.webm", "explicit"), false);
  const s = spec({ codec: "vp9" }, "a.webm", { transparent: "explicit" });
  assert.deepEqual([s.pixels, opts(s)["auto-alt-ref"], opts(s).pix_fmt], ["yuva420p", "0", undefined]);
  assert.deepEqual([alpha({}, "a.gif"), alpha({ imageFormat: "png" }, "a.gif"), alpha({}, "a.gif", "explicit"), alpha({ imageFormat: "jpeg" }, "a.gif", "explicit")], [false, true, true, false]);
});

test("sonido: el códec de cada contenedor, y cuánto dura", () => {
  const sound = (options, out, ctx) => spec(options, out, ctx).audio;
  assert.deepEqual(["a.mp4", "a.webm", "a.mov", "a.mp3", "a.wav", "a.m4a"].map((f) => sound({}, f).encoder), ["aac", "libopus", "pcm_s16le", "libmp3lame", "pcm_s16le", "aac"]);
  assert.deepEqual(sound({ audioCodec: "mp3", audioBitrate: "320k", sampleRate: 44100 }, "a.mp4"), { encoder: "libmp3lame", options: [["b", "320K"]], rate: 44100, container: "mp3" });
  assert.equal(sound({}, "a.mp4").seconds, undefined);
  assert.equal(sound({}, "a.mp4", { partial: true }).seconds, 2);
  assert.deepEqual((({ seconds, silence }) => [seconds, silence])(sound({ enforceAudioTrack: true }, "a.mp4")), [2, true]);
  const apart = sound({ separateAudioTo: "voz.mp3" }, "a.mp4");
  assert.deepEqual([apart.encoder, apart.container, apart.file.endsWith("voz.mp3"), apart.silence], ["libmp3lame", "mp3", true, true]);
  assert.equal(videoOutput({ muted: true }, "a.mp4").sound, false);
});

test("--loudness va con el sonido, también por partes, y no con una salida sin él", () => {
  assert.equal(spec({ loudness: "-14" }, "a.mp4").audio.loudness, -14);
  assert.equal(spec({ loudness: -16 }, "a.mp3").audio.loudness, -16);
  assert.equal("loudness" in spec({}, "a.mp4").audio, false);
  assert.equal(partOf(videoOutput({ loudness: -14 }, "a.mp4"), "audio").engine({ fps: 30, seconds: 2 }).audio.loudness, -14);
  assert.throws(() => videoOutput({ loudness: -14 }, "a.gif"), /--loudness needs sound \(this one is a GIF\)/);
  assert.throws(() => videoOutput({ loudness: -14, muted: true }, "a.mp4"), /--loudness needs sound \(this one is muted\)/);
  assert.throws(() => videoOutput({ loudness: 3 }, "a.mp4"), /--loudness must be a number from -70 to -5 \(got 3\)/);
});

test("gif: se repite sin fin si no se dice nada; 0 es una sola vez", () => {
  assert.deepEqual([{}, { numberOfGifLoops: 0 }, { numberOfGifLoops: 3 }].map((o) => spec(o, "a.gif").loops), [0, -1, 3]);
});

test("imágenes: el formato sale de la extensión o de --image-format", () => {
  const still = (options, out) => stillOutput(options, out);
  assert.deepEqual(["a.png", "a.jpg", "a.webp", "a"].map((f) => still({}, f).container), ["png", "jpg", "webp", "png"]);
  assert.equal(still({}, "a.jpeg").alpha, false);
  assert.equal(still({}, "a.png").alpha, true);
  assert.throws(() => still({ imageFormat: "jpeg" }, "a.png"), /does not match the \.png extension/);
  assert.throws(() => still({}, "a.pdf"), /pdf output is not supported/);
  assert.throws(() => still({}, "a.mp4"), /Unknown image extension/);
  assert.equal(videoOutput({ sequence: true }, "frames").container, "jpg");
  assert.equal(still({ jpegQuality: 95 }, "a.jpg").engine({}).pixels, "yuvj444p");
  assert.deepEqual([100, 80, 50, 1].map(jpegScale), [1, 5, 13, 31]);
});

test("parseFrames: un fotograma, un rango con el fin incluido, abierto o una lista", () => {
  assert.deepEqual(parseFrames("5", 90), { spans: [[5, 5]], images: false });
  assert.deepEqual(parseFrames("0-9", 90).spans, [[0, 9]]);
  assert.deepEqual(parseFrames("80-", 90).spans, [[80, 89]]);
  assert.deepEqual(parseFrames("0,30-59,80-", 90), { spans: [[0, 0], [30, 59], [80, 89]], images: false });
  assert.deepEqual(parseFrames("0,45,89", 90), { spans: [[0, 0], [45, 45], [89, 89]], images: true });
  assert.deepEqual([7, [3, 9], [3, null], [[0, 4], [8, 9]]].map((f) => parseFrames(f, 90).spans), [[[7, 7]], [[3, 9]], [[3, 89]], [[0, 4], [8, 9]]]);
  assert.throws(() => parseFrames("0-90", 90), /frame 90 is outside the composition \(0-89\)/);
  assert.throws(() => parseFrames("9-3", 90), /ends before it starts/);
  assert.throws(() => parseFrames("10-20,15-30", 90), /in order and not overlap/);
  assert.throws(() => parseFrames("a-b", 90), /--frames takes/);
});

test("frameList y sequenceFiles: los que salen, con las cifras del último", () => {
  assert.deepEqual(frameList([[0, 4], [98, 101]], 3), [0, 3, 98, 101]);
  const files = sequenceFiles("/x/out", [0, 3, 101], "png");
  assert.deepEqual(files.map((f) => f.replaceAll("\\", "/").split("/").at(-1)), ["element-000.png", "element-003.png", "element-101.png"]);
  assert.match(sequenceFiles("/x", [7], "jpg", "f_[frame].[ext]")[0], /f_7\.jpg$/);
  assert.throws(() => sequenceFiles("/x", [1, 2], "jpg", "f.[ext]"), /needs \[frame\]/);
});

test("outputSize: el de siempre sin escala; con ella, hacia abajo y en pares si hace falta", () => {
  const size = (w, h, ...a) => Object.values(outputSize({ width: w, height: h }, ...a));
  assert.deepEqual(size(641, 361, 1, true), [641, 361]);
  assert.deepEqual(size(1280, 720, 1.5, true), [1920, 1080]);
  assert.deepEqual(size(101, 50, 0.5, true), [50, 24]);
  assert.deepEqual(size(101, 50, 0.5, false), [50, 25]);
});

test("withDefaults: lo que diga calculateMetadata vale si cabe en el archivo y no se ha pedido otra cosa", () => {
  const said = [];
  const of = (options, out, info) => withDefaults(videoOutput(options, out), options, out, info, (w) => said.push(w));
  const alpha = of({}, "a.webm", { defaultCodec: "vp9", defaultPixelFormat: "yuva420p", defaultProResProfile: null });
  assert.deepEqual([alpha.codec, alpha.pixelFormat("implicit"), said.length], ["vp9", "yuva420p", 0]);
  assert.equal(of({ codec: "av1" }, "a.webm", { defaultCodec: "vp9" }).codec, "av1");
  assert.equal(of({}, "a.mp4", { defaultCodec: "prores", defaultPixelFormat: "yuv444p" }).pixelFormat("implicit"), "yuv444p");
  assert.match(said.join(), /^defaultCodec from calculateMetadata\(\) is ignored: prores cannot go in a \.mp4 file/);
});

test("cada códec tiene alguna extensión con la que sale", () => {
  const by = { h264: "mp4", h265: "mp4", av1: "mp4", vp8: "webm", vp9: "webm", prores: "mov", dnxhr: "mov", "h264-mkv": "mkv", "h264-ts": "ts", gif: "gif", mp3: "mp3", aac: "aac", wav: "wav" };
  for (const codec of CODECS) assert.ok(spec({ codec }, `a.${by[codec]}`).kind, codec);
});
