// Lo que usan de un navegador las fuentes de un proyecto: `new FontFace()`, `document.fonts` y la parte de `remotion/no-react` con
// la que @remotion/google-fonts y @remotion/fonts cargan las suyas. Aquí solo se apuntan: de descargar las que hacen falta para
// los textos que salen se encarga FontBook (../fonts.mjs), así que un loadFont() sin pesos no trae la familia entera.

/** Las fuentes declaradas, en el orden en que se crean, como las quiere FontBook.add(). */
export const declaredFonts = [];
export const resetFonts = () => void (declaredFonts.length = 0);

/** Los datos de una fuente que todavía no hacen falta. */
class FontData {
  constructor(url) {
    this.url = url;
  }
}

/** `url("a.woff2") format("woff2"), url(b.woff)` -> sus direcciones. */
const urls = (src) => [...src.matchAll(/url\(\s*(?:"([^"]*)"|'([^']*)'|([^)]*?))\s*\)/g)].map((m) => m[1] ?? m[2] ?? m[3]);

export class FontFace {
  status = "unloaded";

  constructor(family, source, descriptors = {}) {
    const { weight = "normal", style = "normal", unicodeRange = "U+0-10FFFF", stretch = "normal", display = "auto", featureSettings = "normal" } = Object.fromEntries(Object.entries(descriptors).filter(([, v]) => v != null));
    Object.assign(this, { family, weight: String(weight), style, unicodeRange, stretch, display, featureSettings });
    this.loaded = Promise.resolve(this);
    const src = typeof source === "string" ? urls(source) : source instanceof FontData ? source.url : source;
    // Se apunta ya, y no en document.fonts.add(), para no depender de cuándo acaben las promesas del proyecto.
    if (src?.length !== 0) declaredFonts.push({ family, src, weight, style, unicodeRange });
  }

  load() {
    this.status = "loaded";
    return this.loaded;
  }
}

/** document.fonts */
class FontFaceSet extends Set {
  status = "loaded";
  ready = Promise.resolve(this);
  check = () => true;
  load = async () => [...this];
  addEventListener() {}
  removeEventListener() {}
}
export const fonts = new FontFaceSet();

export const NoReactInternals = {
  ENABLE_V5_BREAKING_CHANGES: false,
  startFontLoad: () => ({ finish() {}, fail() {} }),
  fetchFontData: async (url) => new FontData(url),
  registerFontFace() {},
};
