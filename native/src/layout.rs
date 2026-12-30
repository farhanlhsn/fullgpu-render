//! Formato de entrada del motor (lo generan `scene/scene.mjs` y `timeline/compile.mjs`):
//! textos a rasterizar, flujos de vídeo (uno por plano), clips de voz y la lista de dibujo de cada fotograma.

use crate::matrix::Matrix;
use crate::moments::Moment;
use crate::paint::Paint;
use std::sync::Arc;
use serde::Deserialize;
use std::collections::BTreeMap;

use crate::export::Export;
use crate::source::{Look, Source};

#[derive(Deserialize)]
pub struct Layout {
    pub scene: Scene,
    pub streams: Vec<Stream>,
    pub audio: Option<Audio>,
    /// Fuentes que trae el proyecto.
    #[serde(default)]
    pub fonts: Vec<crate::fonts::FontSpec>,
    #[serde(default)]
    pub images: Vec<ImageSpec>,
    #[serde(default)]
    pub svgs: Vec<SvgSpec>,
    pub frames: Vec<Frame>,
    /// Qué archivo sale (ver export.rs).
    #[serde(default)]
    pub output: Export,
}

/// Imagen (PNG, JPEG...) que se carga una vez como textura.
#[derive(Deserialize)]
pub struct ImageSpec {
    pub id: String,
    pub file: String,
    /// `file` son píxeles RGBA de 8 bits sin cabecera (los que calcula JS en cada fotograma), no un formato de imagen.
    #[serde(default)]
    pub raw: Option<RawSpec>,
    /// El archivo es solo para el motor, que lo borra al leerlo: así quien lo escribe sabe que puede seguir. Solo vale
    /// para fotogramas seguidos: la textura se suelta en cuanto uno no la usa.
    #[serde(default)]
    pub temp: bool,
}

#[derive(Deserialize, Clone, Copy, Debug)]
pub struct RawSpec {
    pub width: u32,
    pub height: u32,
    /// Bytes de una fila, si lleva relleno al final.
    #[serde(default)]
    pub stride: Option<u32>,
    /// Si el color ya va multiplicado por su alfa.
    #[serde(default)]
    pub premultiplied: bool,
    /// Si sus colores son de Display P3 y no de sRGB.
    #[serde(default)]
    pub p3: bool,
}

/// SVG como marcado (`svg`) o como archivo, en una caja de `width` x `height` px.
#[derive(Deserialize, Default)]
#[serde(default)]
pub struct SvgSpec {
    pub id: String,
    pub svg: Option<String>,
    pub file: Option<String>,
    pub width: f32,
    pub height: f32,
    /// También se ve lo que se sale de la caja.
    pub overflow: bool,
}

/// Degradado lineal: de `color` a `to` en la dirección `dir` (vector unitario en px de pantalla).
#[derive(Deserialize)]
pub struct Gradient {
    pub to: [f32; 4],
    pub dir: [f32; 2],
}

fn full_uv() -> [f32; 4] {
    [0.0, 0.0, 1.0, 1.0]
}

fn one() -> f32 {
    1.0
}

#[derive(Deserialize)]
pub struct Scene {
    pub width: u32,
    pub height: u32,
    pub fps: f64,
    pub background: String,
    /// Ampliación de toda la salida (`--scale`), que ya va en los dibujos: los textos se rasterizan a ese tamaño y no al normal.
    #[serde(default = "unit")]
    pub scale: f32,
    #[serde(default)]
    pub texts: Vec<TextSpec>,
    /// Si la salida es HDR (`Export::color`).
    #[serde(skip)]
    pub hdr: bool,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
#[derive(Clone)]
pub struct TextSpec {
    #[serde(default)]
    pub id: String,
    pub text: String,
    pub font_size: f32,
    #[serde(default = "white")]
    pub color: String,
    pub weight: Option<u16>,
    pub max_width: Option<f32>,
    /// Familia tipográfica o lista CSS ("Inter, Segoe UI, sans-serif"); por defecto Segoe UI.
    pub font: Option<String>,
    /// Altura de línea en px (como CSS). Sin ella: 1,6 x tamaño, o 1,3 si se parte en líneas.
    pub line_height: Option<f32>,
    /// Alineación de las líneas partidas: "left", "center" (por defecto) o "right".
    pub text_align: Option<String>,
    /// Cursiva: la cara cursiva de la familia o, si no tiene, la normal inclinada (como Chrome).
    #[serde(default)]
    pub italic: bool,
    /// Espacio extra detrás de cada carácter, en px (`letter-spacing` de CSS).
    #[serde(default)]
    pub letter_spacing: f32,
    /// Lo que no traiga `line_height` usa la altura de línea de su fuente (`line-height: normal`) y no la de por defecto.
    #[serde(default)]
    pub normal_line_height: bool,
    /// Tramos con estilo propio, en orden. Si los hay, el texto es su unión (`text` solo es informativo).
    #[serde(default)]
    pub spans: Vec<TextSpan>,
    /// Líneas bajo, sobre o a través del texto (`text-decoration` de CSS), también de sus tramos.
    #[serde(default)]
    pub decorations: Vec<Decoration>,
    /// Pinta la silueta de los emojis con el color del texto (la sombra de un texto).
    #[serde(default)]
    pub flat: bool,
    /// Trazo por el contorno de las letras (`-webkit-text-stroke`).
    pub stroke: Option<Stroke>,
    /// Funciones de la fuente (OpenType): etiqueta de cuatro letras -> valor (0 la quita). Por ejemplo, tnum: cifras igual de anchas.
    #[serde(default)]
    pub features: BTreeMap<String, u32>,
    /// Espacio extra en cada espacio, en px (`word-spacing`).
    #[serde(default)]
    pub word_spacing: f32,
    /// Sangría de la primera línea, en px (`text-indent`).
    #[serde(default)]
    pub indent: f32,
    /// Dónde se puede partir una línea que no cabe.
    #[serde(default)]
    pub wrap: Breaks,
    /// Líneas que se ven como mucho; si hay más, la última acaba en puntos suspensivos (`line-clamp`).
    pub max_lines: Option<usize>,
    /// Con `max_width`: las líneas no se parten, y la que no cabe acaba en puntos suspensivos (`text-overflow: ellipsis`).
    #[serde(default)]
    pub ellipsis: bool,
    /// Reparte el texto en líneas de ancho parecido (`text-wrap: balance`).
    #[serde(default)]
    pub balance: bool,
    /// Fracción de píxel de la página en la que empieza el texto: cada línea base se redondea contando con ella, como en Chrome.
    /// Sin ella se trunca.
    pub snap: Option<f32>,
    /// Idioma (`lang` de HTML): con `normal_line_height`, decide qué fuente de reserva sale en Linux y la forma de los ideogramas. Sin
    /// él, inglés.
    pub lang: Option<String>,
    /// Píxeles de la salida que ocupa cada px, si no es uno: con `normal_line_height`, las medidas de las fuentes y las líneas base se
    /// redondean a ellos y no a px, como Chrome con ese devicePixelRatio.
    pub density: Option<f32>,
}

/// Dónde se parten las líneas: entre palabras y, si una no cabe entera, por dentro (lo de siempre); solo entre palabras, aunque una
/// se salga (lo normal en CSS); o en cualquier letra (`word-break: break-all`).
#[derive(Deserialize, Clone, Copy, Default, PartialEq, Debug)]
#[serde(rename_all = "camelCase")]
pub enum Breaks {
    #[default]
    WordOrGlyph,
    Word,
    Glyph,
}

/// Trazo centrado en el contorno de cada letra.
#[derive(Deserialize, Clone, PartialEq, Debug)]
#[serde(rename_all = "camelCase")]
pub struct Stroke {
    /// Grosor en px.
    pub width: f32,
    pub color: String,
    /// Va debajo del relleno (`paint-order: stroke`) y no encima.
    #[serde(default)]
    pub under: bool,
}

/// Tramo de un texto: lo que no diga lo toma del TextSpec.
#[derive(Deserialize, Clone, Default)]
#[serde(rename_all = "camelCase")]
pub struct TextSpan {
    pub text: String,
    /// Ver TextSpec::lang.
    pub lang: Option<String>,
    pub font_size: Option<f32>,
    pub color: Option<String>,
    pub opacity: Option<f32>,
    pub weight: Option<u16>,
    pub font: Option<String>,
    pub italic: Option<bool>,
    pub letter_spacing: Option<f32>,
    pub line_height: Option<f32>,
    /// Hueco para una caja que se dibuja aparte (`display: inline-block`): ancho, alto y altura de su línea base. Ocupa
    /// su sitio en la línea y no se pinta; `--measure` dice dónde queda. Su `text` es un solo carácter, U+FFFC.
    #[serde(rename = "box")]
    pub hole: Option<[f32; 3]>,
    /// Líneas propias, además de las del texto.
    #[serde(default)]
    pub decorations: Vec<Decoration>,
    /// Hueco antes de su primera letra y después de la última (`padding` de un elemento en línea), pegado a ellas. Con
    /// él, aunque sea [0, 0], `--measure` dice qué ocupa el tramo en cada línea.
    pub pad: Option<[f32; 2]>,
    /// Un trazo de grosor 0 quita el del texto.
    pub stroke: Option<Stroke>,
    pub features: Option<BTreeMap<String, u32>>,
    pub word_spacing: Option<f32>,
    /// Cuánto sube su línea base sobre la del texto, en px (`vertical-align`).
    #[serde(default)]
    pub rise: f32,
}

/// Una línea de `text-decoration`. Lo que no diga lo pone como Chrome.
#[derive(Deserialize, Clone, Default)]
#[serde(rename_all = "camelCase")]
pub struct Decoration {
    pub line: Line,
    /// Por defecto, el color de quien la lleva.
    pub color: Option<String>,
    /// Grosor en px; por defecto, un décimo del tamaño de letra.
    pub thickness: Option<f32>,
    /// Distancia de la línea base al subrayado, en px; por defecto, medio grosor.
    pub offset: Option<f32>,
    /// Tamaño de letra de quien la lleva, si no es el del tramo.
    pub font_size: Option<f32>,
}

#[derive(Deserialize, Clone, Copy, Default, PartialEq, Debug)]
#[serde(rename_all = "kebab-case")]
pub enum Line {
    #[default]
    Underline,
    Overline,
    LineThrough,
}

fn white() -> String {
    "#FFFFFF".into()
}

impl Default for TextSpec {
    fn default() -> Self {
        Self {
            id: String::new(),
            text: String::new(),
            font_size: 16.0,
            color: white(),
            weight: None,
            max_width: None,
            font: None,
            line_height: None,
            text_align: None,
            italic: false,
            letter_spacing: 0.0,
            normal_line_height: false,
            spans: vec![],
            decorations: vec![],
            flat: false,
            stroke: None,
            features: BTreeMap::new(),
            word_spacing: 0.0,
            indent: 0.0,
            wrap: Breaks::default(),
            max_lines: None,
            ellipsis: false,
            balance: false,
            snap: None,
            lang: None,
            density: None,
        }
    }
}

fn is_left<'de, D: serde::Deserializer<'de>>(d: D) -> Result<bool, D::Error> {
    Ok(String::deserialize(d)? == "left")
}

/// Fotogramas por segundo como fracción: las tasas de televisión (29,97, 23,976...) son n * 1000 / 1001.
pub fn rational(fps: f64) -> (i32, i32) {
    let whole = fps.round();
    if (fps - whole).abs() < 1e-6 {
        return (whole as i32, 1);
    }
    let ntsc = fps * 1.001;
    if (ntsc - ntsc.round()).abs() < 2e-3 {
        return (ntsc.round() as i32 * 1000, 1001);
    }
    let (mut a, mut b) = ((fps * 1000.0).round() as i32, 1000);
    let (n, d) = (a, b);
    while b != 0 {
        (a, b) = (b, a % b);
    }
    (n / a, d / a)
}

fn unit() -> f32 {
    1.0
}

fn every_frame() -> usize {
    1
}

/// Un tramo de una fuente: el fotograma `from + k` muestra el segundo `src_start_sec + k * rate / fps`.
#[derive(Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct Stream {
    pub id: String,
    pub file: String,
    pub src_start_sec: f64,
    pub rate: f64,
    pub from: usize,
    pub frames: usize,
    pub w: u32,
    pub h: u32,
    /// El segundo de la fuente que muestra cada fotograma, si la velocidad cambia: entonces `rate` no cuenta. No cambia de sentido.
    #[serde(default)]
    pub times: Option<Vec<f64>>,
    /// Si solo sale uno de cada `step` fotogramas de la composición: la fuente se muestrea a todos sus fps y se queda uno de
    /// cada tantos, para que cada fotograma sea el mismo que en el vídeo entero. 0: todos los de la fuente, vayan al ritmo que vayan.
    #[serde(default = "every_frame")]
    pub step: usize,
    /// Cuántas veces hay que partir la fuente por la mitad para llegar a `w` x `h`; 0: se escala de golpe.
    #[serde(default)]
    pub halve: u32,
    /// Si se pinta sin su transparencia, en caso de tenerla.
    #[serde(default)]
    pub opaque: bool,
    /// Si es HDR y se deja tal cual, sin pasarlo a SDR (sale lavado, como en Remotion con toneMapped={false}).
    #[serde(default)]
    pub raw: bool,
    /// Si lo que cae entre dos fotogramas de la fuente se hace siguiendo el movimiento, en vez de repetir el anterior (cámara lenta).
    #[serde(default)]
    pub smooth: bool,
    /// Lo que se le sumaría a `srcStartSec` si no fuera suave: un fotograma se ve desde un poco antes de empezar.
    #[serde(default)]
    pub slack: f64,
    /// Con `step` 0, si no sale nada de antes de `src_start_sec`: si no, puede salir también lo que se lee de más para llegar ahí.
    #[serde(skip)]
    pub sharp: bool,
    /// En la vista previa, lo que se ve de un plano suave en este fotograma.
    #[serde(skip)]
    pub moment: Option<Moment>,
    /// Lo que hay en el archivo; lo averigua el motor.
    #[serde(skip)]
    pub source: Arc<Source>,
}

impl Stream {
    pub fn look(&self) -> Look {
        Look { opaque: self.opaque, raw: self.raw, smooth: self.smooth, hdr: false }
    }

    /// ¿Va hacia atrás? Entonces se decodifica entero antes de mostrar el primer fotograma.
    pub fn is_backward(&self) -> bool {
        self.times.as_ref().is_some_and(|t| t.last() < t.first())
    }
}

impl Default for Stream {
    fn default() -> Self {
        Self { id: String::new(), file: String::new(), src_start_sec: 0.0, rate: 1.0, from: 0, frames: 1, w: 2, h: 2, times: None, step: 1, halve: 0, opaque: false, raw: false, smooth: false, slack: 0.0, sharp: false, moment: None, source: Default::default() }
    }
}

#[derive(Deserialize)]
pub struct Audio {
    /// Archivo de los tramos que no dicen el suyo.
    pub file: String,
    pub clips: Vec<Clip>,
    /// Segundos que dura el vídeo: lo que sigue sonando de una reverberación no pasa de ahí.
    #[serde(default, rename = "endSec")]
    pub end_sec: Option<f64>,
}

#[derive(Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct Clip {
    #[serde(default)]
    pub file: Option<String>,
    pub from_sec: f64,
    pub src_start_sec: f64,
    /// Lo que dura en el vídeo; a velocidad `rate` gasta `rate` veces más de fuente.
    pub duration_sec: f64,
    #[serde(default = "normal_rate")]
    pub rate: f64,
    /// Con `rate`: true conserva el tono; false lo sube o lo baja, como una cinta.
    #[serde(default = "yes")]
    pub preserve_pitch: bool,
    /// Si la velocidad cambia: puntos [segundos desde el inicio del tramo, segundo de la fuente] unidos por rectas. `rate` no cuenta.
    #[serde(default)]
    pub times: Option<Vec<[f64; 2]>>,
    #[serde(default)]
    pub volume: Volume,
    /// Lo que se baja el ruido de fondo del archivo, en dB.
    #[serde(default)]
    pub denoise: Option<f64>,
    /// LUFS a los que se pone el archivo entero antes de sus efectos.
    #[serde(default)]
    pub loudness: Option<f64>,
    /// En orden, y antes del volumen.
    #[serde(default)]
    pub effects: Vec<SoundEffect>,
    /// Baja mientras suenan otros.
    #[serde(default)]
    pub duck: Option<Duck>,
}

/// Efecto de un sonido. Frecuencias en Hz, ganancias en dB y tiempos en segundos.
#[derive(Deserialize, Debug, Clone, PartialEq)]
#[serde(tag = "type", rename_all = "camelCase", rename_all_fields = "camelCase")]
pub enum SoundEffect {
    Highpass { frequency: f64, q: f64 },
    Lowpass { frequency: f64, q: f64 },
    Lowshelf { frequency: f64, gain: f64, q: f64 },
    Highshelf { frequency: f64, gain: f64, q: f64 },
    Peak { frequency: f64, gain: f64, q: f64 },
    Compressor { threshold: f64, ratio: f64, attack: f64, release: f64, knee: f64, makeup: f64 },
    Limiter { ceiling: f64, release: f64 },
    Reverb { decay: f64, mix: f64, damping: f64, pre_delay: f64 },
}

/// Cuánto baja (`amount`, dB) un sonido mientras los demás pasan de `threshold` (dBFS). Empieza a bajar `attack` segundos antes, aguanta
/// `hold` en las pausas y tarda `release` en volver.
#[derive(Deserialize, Debug, Clone, PartialEq)]
pub struct Duck {
    pub amount: f64,
    pub threshold: f64,
    pub attack: f64,
    pub hold: f64,
    pub release: f64,
    /// Los archivos que lo bajan; sin ella, todos los tramos sin `duck`.
    #[serde(default)]
    pub under: Option<Vec<String>>,
}

fn normal_rate() -> f64 {
    1.0
}

fn yes() -> bool {
    true
}

/// Volumen de un tramo (1 = el del archivo): fijo, o puntos [segundos desde el inicio del tramo, volumen] unidos por rectas.
#[derive(Deserialize, Debug, Clone, PartialEq)]
#[serde(untagged)]
pub enum Volume {
    Level(f64),
    Curve(Vec<[f64; 2]>),
}

impl Default for Volume {
    fn default() -> Self {
        Volume::Level(1.0)
    }
}

#[derive(Deserialize)]
pub struct Frame {
    pub draws: Vec<Draw>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TextBg {
    pub color: [f32; 4],
    pub pad_x: f32,
    pub pad_y: f32,
    pub radius: f32,
}

#[derive(Deserialize)]
#[serde(tag = "kind", rename_all = "lowercase", rename_all_fields = "camelCase")]
pub enum Draw {
    Shape {
        quad: [f32; 4],
        rect: [f32; 4],
        radius: f32,
        softness: f32,
        color: [f32; 4],
        opacity: f32,
        #[serde(default)]
        gradient: Option<Gradient>,
        /// Ancho del trazo en px: si es mayor que 0 solo se pinta el borde (como CSS border), no el relleno.
        #[serde(default)]
        stroke: f32,
        /// Rectángulo (x, y, w, h, con el mismo radio) que se recorta de la forma: una sombra no se ve debajo de su caja.
        #[serde(default)]
        cutout: Option<[f32; 4]>,
        /// Ancho y opacidad del borde que irá encima, por todo el canto: los dos se recortan a la vez y este relleno no asoma por
        /// fuera.
        #[serde(default)]
        under: Option<[f32; 2]>,
    },
    /// `uv`: parte de la fuente que se muestra (u0, v0, u1, v1), para recortar como `object-fit: cover`.
    Video {
        source: String,
        quad: [f32; 4],
        rect: [f32; 4],
        radius: f32,
        softness: f32,
        opacity: f32,
        #[serde(default = "full_uv")]
        uv: [f32; 4],
    },
    Text {
        id: String,
        cx: f32,
        cy: f32,
        opacity: f32,
        bg: Option<TextBg>,
        #[serde(default)]
        anchor_bottom: bool,
        #[serde(default = "one")]
        scale: f32,
        /// `align: "left"`: `cx` es el borde izquierdo en vez del centro.
        #[serde(default, rename = "align", deserialize_with = "is_left")]
        align_left: bool,
    },
    Image { id: String, quad: [f32; 4], radius: f32, opacity: f32 },
    /// La esquina de su caja en (x, y), a `scale` veces su tamaño.
    Svg {
        id: String,
        x: f32,
        y: f32,
        #[serde(default = "one")]
        scale: f32,
        opacity: f32,
    },
    /// Dibujos que giran juntos o se mezclan como una sola capa (en CSS: `rotate` y `filter: blur` de un elemento).
    Group {
        draws: Vec<Draw>,
        /// Ángulo horario en radianes y punto en torno al que giran, en las coordenadas sin girar de `draws`.
        #[serde(default)]
        rotate: Option<[f32; 3]>,
        /// Transformación de `draws`, ya girados, a las coordenadas de fuera. Conviene que `draws` vaya más o menos al tamaño
        /// con que se ve: de él depende el de los textos y los SVG.
        #[serde(default)]
        matrix: Option<Matrix>,
        /// Sigma del desenfoque, en px del lienzo.
        #[serde(default)]
        blur: f32,
        /// Opacidad de la capa ya compuesta.
        #[serde(default = "one")]
        opacity: f32,
        /// Solo se ve lo que cae dentro (`overflow: hidden`), en las coordenadas sin girar de `draws`.
        #[serde(default)]
        clip: Option<ClipRect>,
        /// Lo que se ve de cada punto (`mask-image`, `clip-path`), en las mismas coordenadas.
        #[serde(default)]
        mask: Option<Mask>,
        /// Otros dibujos, que no se ven, según los que se ve cada punto. En las mismas coordenadas.
        #[serde(default)]
        matte: Option<Matte>,
        /// Pasos de `filter`, en orden, después de `blur` y antes de recortar.
        #[serde(default)]
        filters: Vec<Filter>,
        /// Lo que ya hay pintado detrás, filtrado, bajo los dibujos (`backdrop-filter`).
        #[serde(default)]
        backdrop: Option<Backdrop>,
        /// Cómo se mezcla con lo que hay detrás en su capa (`mix-blend-mode`).
        #[serde(default)]
        blend: Blend,
        /// Una capa aparte aunque nada más lo pida: lo de dentro no se mezcla con lo de detrás (`isolation: isolate`).
        #[serde(default)]
        isolate: bool,
    },
    /// El paso de una escena (`before`) a otra (`after`) con un shader de transitions.wgsl, dentro de `rect`.
    Transition {
        effect: Effect,
        rect: [f32; 4],
        /// De 0 a 1.
        progress: f32,
        /// Los del efecto: ver transitions.wgsl.
        #[serde(default)]
        params: [f32; 4],
        #[serde(default)]
        colors: [[f32; 4]; 2],
        #[serde(default = "one")]
        opacity: f32,
        #[serde(default)]
        before: Vec<Draw>,
        #[serde(default)]
        after: Vec<Draw>,
    },
    /// Una caja con lo que no sabe pintar `Shape` ni `Image`: ver paint.rs.
    Paint(Box<Paint>),
}

#[derive(Deserialize, Clone, Copy, PartialEq, Debug)]
#[serde(rename_all = "camelCase")]
pub enum Effect {
    BookFlip,
    Crosswarp,
    CrossZoom,
    Dissolve,
    DreamyZoom,
    FilmBurn,
    /// Una luz sobre lo que haya debajo, sin escenas.
    LightLeak,
    LinearBlur,
    Ripple,
    Swap,
    ZoomBlur,
}

impl Effect {
    /// Su función en transitions.wgsl.
    pub fn shader(self) -> &'static str {
        match self {
            Self::BookFlip => "tr_book_flip",
            Self::Crosswarp => "tr_crosswarp",
            Self::CrossZoom => "tr_cross_zoom",
            Self::Dissolve => "tr_dissolve",
            Self::DreamyZoom => "tr_dreamy_zoom",
            Self::FilmBurn => "tr_film_burn",
            Self::LightLeak => "tr_light_leak",
            Self::LinearBlur => "tr_linear_blur",
            Self::Ripple => "tr_ripple",
            Self::Swap => "tr_swap",
            Self::ZoomBlur => "tr_zoom_blur",
        }
    }
}

/// Un paso de `filter`. Las medidas, en las coordenadas de los dibujos del grupo.
#[derive(Deserialize, Clone)]
#[serde(tag = "kind", rename_all = "lowercase")]
pub enum Filter {
    Blur { sigma: f32 },
    /// Filas de r, g y b: tres factores del color sin premultiplicar y un término fijo. El resultado se limita a [0, 1].
    Color { matrix: [[f32; 4]; 3] },
    Opacity { amount: f32 },
    /// Una sombra con la forma de lo pintado, debajo.
    Shadow { offset: [f32; 2], sigma: f32, color: [f32; 4] },
    /// Una pasada de grade.wgsl. `values` son los números que pide cada una (hasta `Grading::MAX_VALUES`), e `image`, la tabla de `Lut`: el id,
    /// en `images`, de un archivo .cube.
    Grade {
        effect: Grading,
        #[serde(default)]
        values: Vec<[f32; 4]>,
        #[serde(default)]
        image: Option<String>,
    },
}

#[derive(Deserialize, Clone, Copy, PartialEq, Debug)]
#[serde(rename_all = "lowercase")]
pub enum Grading {
    Balance,
    Curves,
    /// Quita una pantalla de color.
    Key,
    Lut,
}

impl Grading {
    pub const MAX_VALUES: usize = Mask::MAX_POINTS / 2;

    /// Su función en grade.wgsl.
    pub fn shader(self) -> &'static str {
        match self {
            Self::Balance => "gr_balance",
            Self::Curves => "gr_curves",
            Self::Key => "gr_key",
            Self::Lut => "gr_lut",
        }
    }
}

/// Solo se ve dentro del rectángulo; el desenfoque refleja lo de dentro en sus bordes, como Chrome.
#[derive(Deserialize)]
pub struct Backdrop {
    pub filters: Vec<Filter>,
    pub rect: [f32; 4],
    #[serde(default)]
    pub radius: f32,
    /// En vez de `radius`, uno [x, y] por esquina, como en `Mask::Box`.
    #[serde(default)]
    pub radii: Option<[[f32; 2]; 4]>,
}

/// Modos de `mix-blend-mode`. El orden es el de `blended` en effects.wgsl.
#[derive(Deserialize, Clone, Copy, Default, PartialEq, Debug)]
#[serde(rename_all = "kebab-case")]
pub enum Blend {
    #[default]
    Normal,
    Multiply,
    Screen,
    Overlay,
    Darken,
    Lighten,
    ColorDodge,
    ColorBurn,
    HardLight,
    SoftLight,
    Difference,
    Exclusion,
    Hue,
    Saturation,
    Color,
    Luminosity,
    PlusLighter,
}

#[derive(Deserialize, Clone, Copy)]
pub struct ClipRect {
    pub rect: [f32; 4],
    #[serde(default)]
    pub radius: f32,
}

/// Con más puntos o paradas de color que `MAX_POINTS`, sobran los últimos.
#[derive(Deserialize)]
#[serde(tag = "kind", rename_all = "lowercase")]
pub enum Mask {
    /// Degradados de opacidad: `stops` son [posición, opacidad], en orden.
    Linear { from: [f32; 2], to: [f32; 2], stops: Vec<[f32; 2]> },
    Radial { center: [f32; 2], radius: [f32; 2], stops: Vec<[f32; 2]> },
    /// Formas: se ve lo de dentro.
    Ellipse { center: [f32; 2], radius: [f32; 2] },
    Polygon { points: Vec<[f32; 2]> },
    /// Caja con un radio [x, y] por esquina, desde la de arriba a la izquierda y en sentido horario.
    Box { rect: [f32; 4], radii: [[f32; 2]; 4] },
}

impl Mask {
    pub const MAX_POINTS: usize = 32;
}

/// Un grupo se ve donde `draws` tienen alfa; con `luma`, según lo claros que son; con `invert`, al revés.
#[derive(Deserialize)]
pub struct Matte {
    pub draws: Vec<Draw>,
    #[serde(default)]
    pub luma: bool,
    #[serde(default)]
    pub invert: bool,
}

impl Layout {
    pub fn parse(json: &str) -> anyhow::Result<Self> {
        Ok(serde_json::from_str(json)?)
    }
}

/// "#RRGGBB" o "#RRGGBBAA" -> [r, g, b, a] en 0..1.
pub fn hex_color(hex: &str) -> [f32; 4] {
    let c = |i: usize| u8::from_str_radix(&hex[i..i + 2], 16).unwrap_or(0) as f32 / 255.0;
    [c(1), c(3), c(5), if hex.len() >= 9 { c(7) } else { 1.0 }]
}

#[cfg(test)]
mod tests {
    use super::*;

    const SAMPLE: &str = r##"{
      "scene": { "width": 1920, "height": 1080, "fps": 30, "background": "#F4F1EC",
        "texts": [ { "id": "t", "text": "مرحبا 你好", "fontSize": 36, "color": "#FFFFFF", "weight": 700, "maxWidth": 1440 } ] },
      "streams": [ { "id": "s5-0-phone", "file": "media/phone.mp4", "srcStartSec": 0, "rate": 0.3, "from": 2261, "frames": 571, "w": 364, "h": 788 } ],
      "audio": { "file": "audio/voz2.mp3", "clips": [ { "fromSec": 0.5, "srcStartSec": 0, "durationSec": 12.38 } ] },
      "frames": [
        { "draws": [
          { "kind": "shape", "censor": true, "quad": [0,0,10,10], "rect": [0,0,10,10], "radius": 4, "softness": 1, "color": [0,0,0,1], "opacity": 1 },
          { "kind": "video", "source": "s5-0-phone", "quad": [0,0,364,788], "rect": [0,0,364,788], "radius": 44, "softness": 1, "opacity": 1 },
          { "kind": "text", "id": "t", "cx": 960, "cy": 1046, "opacity": 0.5, "anchorBottom": true,
            "bg": { "color": [0.12,0.12,0.12,0.86], "padX": 30, "padY": 12, "radius": 18 } },
          { "kind": "text", "id": "t", "cx": 960, "cy": 70, "opacity": 1 } ] }
      ]
    }"##;

    #[test]
    fn lee_los_estilos_y_los_tramos_de_un_texto() {
        let t: TextSpec = serde_json::from_str(
            r##"{ "text": "uno dos", "fontSize": 40, "italic": true, "letterSpacing": -0.5, "normalLineHeight": true,
                  "spans": [ { "text": "uno " }, { "text": "dos", "fontSize": 60, "color": "#FF0000", "opacity": 0.5, "weight": 700, "font": "Inter", "italic": false, "letterSpacing": 2, "lineHeight": 70 }, { "text": "\uFFFC", "box": [30, 20, 15.5] } ] }"##,
        )
        .unwrap();
        assert!(t.italic && t.normal_line_height);
        assert_eq!((t.letter_spacing, t.spans.len(), t.spans[0].font_size), (-0.5, 3, None));
        assert_eq!((t.spans[0].hole, t.spans[2].hole), (None, Some([30.0, 20.0, 15.5])));
        let s = &t.spans[1];
        assert_eq!((s.font_size, s.opacity, s.weight, s.italic, s.letter_spacing, s.line_height), (Some(60.0), Some(0.5), Some(700), Some(false), Some(2.0), Some(70.0)));
        assert_eq!((s.color.as_deref(), s.font.as_deref()), (Some("#FF0000"), Some("Inter")));
        let plain: TextSpec = serde_json::from_str(r#"{ "text": "a", "fontSize": 40 }"#).unwrap();
        assert!(!plain.italic && plain.spans.is_empty() && plain.letter_spacing == 0.0 && !plain.normal_line_height);
    }

    #[test]
    fn parsea_textos_flujos_voz_y_primitivas() {
        let l = Layout::parse(SAMPLE).unwrap();
        assert_eq!((l.scene.width, l.scene.height, l.scene.fps), (1920, 1080, 30.0));
        assert_eq!(l.scene.texts[0].weight, Some(700));
        assert_eq!(l.scene.texts[0].max_width, Some(1440.0));
        assert_eq!(l.streams[0].from, 2261);
        assert_eq!(l.audio.as_ref().unwrap().clips[0].duration_sec, 12.38);
        let d = &l.frames[0].draws;
        assert!(matches!(&d[1], Draw::Video { source, .. } if source == "s5-0-phone"));
        assert!(matches!(&d[2], Draw::Text { anchor_bottom: true, bg: Some(b), .. } if b.pad_x == 30.0));
        assert!(matches!(&d[3], Draw::Text { anchor_bottom: false, bg: None, .. }));
    }

    #[test]
    fn los_campos_nuevos_de_un_tramo_de_audio_son_opcionales() {
        let a: Audio = serde_json::from_value(serde_json::json!({ "file": "a.mp3", "clips": [
            { "fromSec": 0, "srcStartSec": 0, "durationSec": 1 },
            { "fromSec": 0, "srcStartSec": 0, "durationSec": 1, "file": "b.mp4", "rate": 1.5, "preservePitch": false, "volume": 0.3 },
            { "fromSec": 0, "srcStartSec": 0, "durationSec": 1, "volume": [[0, 0], [0.5, 1]] },
        ] }))
        .unwrap();
        let [old, new, faded] = &a.clips[..] else { panic!() };
        assert_eq!((old.file.as_deref(), old.rate, old.preserve_pitch, &old.volume), (None, 1.0, true, &Volume::Level(1.0)));
        assert_eq!((new.file.as_deref(), new.rate, new.preserve_pitch, &new.volume), (Some("b.mp4"), 1.5, false, &Volume::Level(0.3)));
        assert_eq!(faded.volume, Volume::Curve(vec![[0.0, 0.0], [0.5, 1.0]]));
    }

    #[test]
    fn los_fps_con_decimales_son_una_fraccion_exacta() {
        let all = [30.0, 60.0, 29.97, 30000.0 / 1001.0, 23.976, 59.94, 12.5, 7.5, 14.985, 10.0 / 3.0].map(rational);
        assert_eq!(all, [(30, 1), (60, 1), (30000, 1001), (30000, 1001), (24000, 1001), (60000, 1001), (25, 2), (15, 2), (15000, 1001), (3333, 1000)]);
    }

    #[test]
    fn convierte_colores_hex() {
        assert_eq!(hex_color("#FF0000"), [1.0, 0.0, 0.0, 1.0]);
    }

    #[test]
    fn parsea_degradados_recorte_de_video_escala_de_texto_e_imagenes() {
        let l = Layout::parse(
            r##"{
          "scene": { "width": 64, "height": 32, "fps": 30, "background": "#000000", "texts": [] },
          "streams": [], "audio": null,
          "images": [ { "id": "logo", "file": "docs/logo.png" } ],
          "frames": [ { "draws": [
            { "kind": "shape", "quad": [0,0,8,8], "rect": [0,0,8,8], "radius": 0, "softness": 1, "color": [0,0,0,1], "opacity": 1,
              "gradient": { "to": [1,1,1,1], "dir": [1,0] } },
            { "kind": "shape", "quad": [0,0,8,8], "rect": [0,0,8,8], "radius": 0, "softness": 1, "color": [0,0,0,1], "opacity": 1, "stroke": 2, "cutout": [1,1,6,6] },
            { "kind": "video", "source": "v", "quad": [0,0,8,8], "rect": [0,0,8,8], "radius": 0, "softness": 1, "opacity": 1, "uv": [0.5,0,1,1] },
            { "kind": "video", "source": "v", "quad": [0,0,8,8], "rect": [0,0,8,8], "radius": 0, "softness": 1, "opacity": 1 },
            { "kind": "text", "id": "t", "cx": 1, "cy": 1, "opacity": 1, "scale": 1.5 },
            { "kind": "image", "id": "logo", "quad": [0,0,8,8], "radius": 2, "opacity": 1 }
          ] } ]
        }"##,
        )
        .unwrap();
        assert_eq!(l.images[0].file, "docs/logo.png");
        let d = &l.frames[0].draws;
        assert!(matches!(&d[0], Draw::Shape { gradient: Some(g), .. } if g.dir == [1.0, 0.0] && g.to[0] == 1.0));
        assert!(matches!(&d[0], Draw::Shape { stroke, .. } if *stroke == 0.0), "sin stroke es un relleno");
        assert!(matches!(&d[1], Draw::Shape { gradient: None, stroke, .. } if *stroke == 2.0));
        assert!(matches!(&d[1], Draw::Shape { cutout: Some(c), .. } if *c == [1.0, 1.0, 6.0, 6.0]));
        assert!(matches!(&d[0], Draw::Shape { cutout: None, .. }));
        assert!(matches!(&d[2], Draw::Video { uv, .. } if *uv == [0.5, 0.0, 1.0, 1.0]));
        assert!(matches!(&d[3], Draw::Video { uv, .. } if *uv == [0.0, 0.0, 1.0, 1.0]));
        assert!(matches!(&d[4], Draw::Text { scale, .. } if *scale == 1.5));
        assert!(matches!(&d[5], Draw::Image { id, radius, .. } if id == "logo" && *radius == 2.0));
        assert!(Layout::parse(SAMPLE).unwrap().images.is_empty(), "images es opcional");
    }

    #[test]
    fn una_imagen_puede_ser_de_pixeles_sin_cabecera() {
        let all: Vec<ImageSpec> = serde_json::from_str(
            r#"[ { "id": "a", "file": "a.png" }, { "id": "b", "file": "/t/b", "temp": true, "raw": { "width": 3, "height": 2 } },
                 { "id": "c", "file": "/t/c", "raw": { "width": 3, "height": 2, "stride": 256, "premultiplied": true, "p3": true } } ]"#,
        )
        .unwrap();
        assert!(all[0].raw.is_none() && !all[0].temp && all[1].temp && !all[2].temp);
        let [b, c] = [1, 2].map(|i| all[i].raw.unwrap());
        assert_eq!((b.width, b.height, b.stride, b.premultiplied, b.p3), (3, 2, None, false, false));
        assert_eq!((c.stride, c.premultiplied, c.p3), (Some(256), true, true));
    }

    #[test]
    fn parsea_grupos_con_giro_desenfoque_y_opacidad_opcionales() {
        let d: Vec<Draw> = serde_json::from_str(
            r#"[ { "kind": "group", "rotate": [1.5, 10, 20], "draws": [ { "kind": "image", "id": "i", "quad": [0,0,8,8], "radius": 2, "opacity": 1 } ] },
                 { "kind": "group", "blur": 4, "opacity": 0.5, "draws": [] } ]"#,
        )
        .unwrap();
        assert!(matches!(&d[0], Draw::Group { draws, rotate: Some([_, x, y]), blur, opacity, .. } if draws.len() == 1 && (*x, *y, *blur, *opacity) == (10.0, 20.0, 0.0, 1.0)));
        assert!(matches!(&d[1], Draw::Group { rotate: None, blur, opacity, .. } if (*blur, *opacity) == (4.0, 0.5)));
    }

    #[test]
    fn parsea_fuente_y_alineacion_del_texto() {
        let l = Layout::parse(
            r##"{ "scene": { "width": 8, "height": 8, "fps": 30, "background": "#000000",
                  "texts": [ { "id": "c", "text": "x", "fontSize": 20, "color": "#FFFFFF", "font": "Consolas" } ] },
              "streams": [], "audio": null,
              "frames": [ { "draws": [ { "kind": "text", "id": "c", "cx": 1, "cy": 1, "opacity": 1, "align": "left" },
                                       { "kind": "text", "id": "c", "cx": 1, "cy": 1, "opacity": 1 } ] } ] }"##,
        )
        .unwrap();
        assert_eq!(l.scene.texts[0].font.as_deref(), Some("Consolas"));
        assert!(matches!(&l.frames[0].draws[0], Draw::Text { align_left: true, .. }));
        assert!(matches!(&l.frames[0].draws[1], Draw::Text { align_left: false, .. }));
    }
}
