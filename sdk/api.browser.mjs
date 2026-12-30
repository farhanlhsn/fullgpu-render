// En un navegador no se puede renderizar un archivo: index.mjs exporta estas en lugar de las de api.mjs (ver "imports" en package.json).
const missing = (name) => async () => {
  throw new Error(`${name}() needs Node and the engine: it does not work in a browser`);
};

export const [render, still, getCompositions, renderVideo, renderStill, transcribe, convertCaptions, detectScenes, matchColor, scopes, stabilize, reframe, track, speak, exportTimeline] = ["render", "still", "getCompositions", "renderVideo", "renderStill", "transcribe", "convertCaptions", "detectScenes", "matchColor", "scopes", "stabilize", "reframe", "track", "speak", "exportTimeline"].map(missing);
