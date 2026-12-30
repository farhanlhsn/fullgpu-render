//! Qué hay en un archivo de vídeo de entrada: su pista, su color, su orientación y si tiene transparencia. De ahí sale
//! cómo se decodifica (ffmpeg.rs) y qué hay que hacerle en la GPU antes de componerlo (develop.rs). Los vídeos que se pintan en JS
//! (lienzos, texturas, efectos) siguen las mismas reglas en sdk/react/source.mjs: lo que cambie aquí, cambia allí.

use crate::warn::warn;
use crate::{ffmpeg, probe};
use anyhow::Context;
use serde_json::Value;
use std::sync::Arc;

/// Matriz YUV -> RGB.
#[derive(Clone, Copy, Debug, Default, PartialEq)]
pub enum Matrix {
    #[default]
    Bt709,
    Bt601,
    Smpte240,
    Bt2020,
}

impl Matrix {
    /// Pesos del rojo y del azul en la luma.
    pub fn luma(self) -> (f32, f32) {
        match self {
            Self::Bt709 => (0.2126, 0.0722),
            Self::Bt601 => (0.299, 0.114),
            Self::Smpte240 => (0.212, 0.087),
            Self::Bt2020 => (0.2627, 0.0593),
        }
    }

    /// Su nombre en el filtro `scale` de ffmpeg.
    pub fn name(self) -> &'static str {
        match self {
            Self::Bt709 => "bt709",
            Self::Bt601 => "bt601",
            Self::Smpte240 => "smpte240m",
            Self::Bt2020 => "bt2020",
        }
    }
}

/// Curva con la que está codificada la luz.
#[derive(Clone, Copy, Debug, Default, PartialEq)]
pub enum Light {
    #[default]
    Sdr,
    Pq,
    Hlg,
}

/// Cómo llegan sus fotogramas del decodificador.
#[derive(Clone, Copy, Debug, PartialEq)]
pub enum Packing {
    Nv12,
    /// Premultiplicado.
    Rgba,
    /// Y, U y V enteros, uno detrás de otro (yuv444p, y yuv444p16le con más de 8 bits).
    Planes { deep: bool },
}

/// Lo que un plano pide de su archivo.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Hash)]
pub struct Look {
    pub opaque: bool,
    pub raw: bool,
    pub smooth: bool,
    /// Si la salida es HDR.
    pub hdr: bool,
}

#[derive(Clone, Debug, PartialEq)]
pub struct Source {
    /// Índice de la pista en el archivo.
    pub track: usize,
    /// Códec y formato de píxel, para los avisos.
    pub format: String,
    pub full_range: bool,
    pub matrix: Matrix,
    pub light: Light,
    /// Si sus colores son los de BT.2020, más vivos que los de la salida.
    pub wide: bool,
    /// De la imagen que se ve a la guardada, desde el centro: u = a x + b y, v = c x + d y. Giros de 90° y espejos.
    pub turn: [i8; 4],
    /// Si se ve lo que tiene detrás.
    pub alpha: bool,
    /// Si no guarda YUV sino RGB.
    pub rgb: bool,
    /// Si guarda más color que un píxel de cada cuatro (4:2:2, 4:4:4...).
    pub rich: bool,
    /// Si en lo que guarda, cada dos píxeles seguidos de una fila comparten el color (4:2:2).
    pub pairs: bool,
    /// Si tiene más de 8 bits por canal.
    pub deep: bool,
    /// Si se conserva la luz y el color que no caben en SDR, para una salida HDR.
    pub vivid: bool,
    /// Si es un 4:2:0 que, por eso, se lee con sus 10 bits y un color para cada píxel.
    pub spread: bool,
    /// Ancho y alto guardados.
    pub size: (u32, u32),
    /// Lo que miden con píxeles cuadrados: los de algunos vídeos (DV, DVD, cine anamórfico) son más anchos o más altos.
    pub shape: (u32, u32),
    /// Decodificador de la CPU, si no vale el que elige ffmpeg.
    pub decoder: Option<&'static str>,
    /// Fotogramas por segundo: los que hacen falta para caer en todos los suyos, si no van a un ritmo fijo.
    pub fps: f64,
    /// Los que tiene de media.
    pub pace: f64,
    /// Si el archivo dice que van a un ritmo fijo, y se le puede creer: Matroska y WebM lo dicen siempre.
    pub steady: bool,
    /// El segundo de cada fotograma, si no van a un ritmo fijo (`timed`).
    pub beats: Option<Arc<[f64]>>,
    /// Segundo del archivo en el que empieza la pista.
    pub start: f64,
    /// Segundo del archivo en el que dice acabar la pista.
    pub end: Option<f64>,
    /// Unidad en la que cuenta el tiempo, en segundos (numerador y denominador).
    pub tick: (u64, u64),
    /// Segundos antes del instante buscado en los que hay que empezar a decodificar: los contenedores sin índice no saben dónde
    /// está el fotograma clave anterior. Infinito si no se puede buscar en él.
    pub back: f64,
    /// Segundos entre el principio del archivo y el de la pista, si ffmpeg los quita al leer solo esa pista (MPEG-TS y PS).
    pub late: f64,
    /// NVDEC y scale_cuda (ffmpeg 9.1) descolocan el color de los vídeos de alto impar.
    pub odd: bool,
    /// MPEG-4 (Xvid, DivX) con fotogramas B: NVDEC (driver de una RTX 5060) saca algunos mal, casi iguales al anterior.
    pub crossed: bool,
    /// Dolby Vision de perfil 5: sus colores no son YUV y sin sus metadatos salen verdes y morados.
    pub dolby: bool,
}

impl Default for Source {
    fn default() -> Self {
        Self {
            track: 0,
            format: String::new(),
            full_range: false,
            matrix: Matrix::default(),
            light: Light::default(),
            wide: false,
            turn: UPRIGHT,
            alpha: false,
            rgb: false,
            rich: false,
            pairs: false,
            deep: false,
            vivid: false,
            spread: false,
            size: (0, 0),
            shape: (0, 0),
            decoder: None,
            fps: 30.0,
            pace: 30.0,
            steady: true,
            beats: None,
            start: 0.0,
            end: None,
            tick: (1, 90_000),
            back: 0.0,
            late: 0.0,
            odd: false,
            crossed: false,
            dolby: false,
        }
    }
}

const UPRIGHT: [i8; 4] = [1, 0, 0, 1];

impl Source {
    /// El vídeo como lo pide un plano: sin su transparencia, con sus colores tal cual o, si va a ir suave, con los tiempos de sus
    /// fotogramas. Avisa si los colores van a salir mal.
    pub fn open(path: &str, look: Look) -> anyhow::Result<Self> {
        let mut found = Self::probe(path)?;
        if look.opaque {
            found = found.opaque();
        }
        if look.raw {
            found = found.raw();
        }
        if look.hdr {
            found = found.vivid();
        }
        if look.smooth {
            found = found.timed(path);
        }
        if let Some(why) = found.untrue() {
            warn(path, wrong_colors(path, why));
        }
        Ok(found)
    }

    pub fn probe(path: &str) -> anyhow::Result<Self> {
        let found = probe::probe(path).map_err(|why| anyhow::anyhow!("could not read the video {path}: {why}"))?;
        Self::parse(&found).with_context(|| format!("{path} has no video track"))
    }

    /// De lo que dice ffprobe. La pista es la primera que no sea una carátula, como en Remotion.
    fn parse(probed: &Value) -> Option<Self> {
        let number = |v: &Value| v.as_f64().or_else(|| v.as_str()?.parse().ok());
        let track = probed["streams"].as_array()?.iter().find(|s| s["codec_type"] == "video" && s["disposition"]["attached_pic"] != 1)?;
        let text = |key: &str| track[key].as_str().unwrap_or("");
        let (codec, pixels) = (text("codec_name"), text("pix_fmt"));
        let tag = |key: &str| track["tags"].as_object().and_then(|t| t.iter().find(|(k, _)| k.eq_ignore_ascii_case(key))).and_then(|(_, v)| v.as_str());
        let side = |key: &str| track["side_data_list"].as_array().into_iter().flatten().map(|d| &d[key]).find(|v| !v.is_null());

        let rgb = ["rgb", "bgr", "gbr", "pal8"].iter().any(|f| pixels.contains(f));
        let hidden = matches!(codec, "vp8" | "vp9") && tag("alpha_mode") == Some("1");
        let alpha = hidden || ["yuva", "rgba", "bgra", "argb", "abgr", "gbrap", "ya", "pal8", "ayuv", "vuya"].iter().any(|f| pixels.starts_with(f));
        let size: (u32, u32) = ["width", "height"].map(|k| track[k].as_u64().unwrap_or(0) as u32).into();
        let loose = matches!(probed["format"]["format_name"].as_str(), Some("mpegts" | "mpeg"));
        let start = number(&track["start_time"]).unwrap_or(0.0) - number(&probed["format"]["start_time"]).unwrap_or(0.0);
        // La etiqueta de Matroska dice en qué segundo de su reloj acaba, no cuánto dura.
        let last = clock(tag("duration").unwrap_or("")).map(|end| end - number(&probed["format"]["start_time"]).unwrap_or(0.0));
        // r_frame_rate es la base de tiempos en algunos archivos: entonces se mira cada poco, y basta.
        let fps = ratio(text("r_frame_rate")).filter(|fps| *fps <= 480.0).unwrap_or(240.0);
        let pace = ratio(text("avg_frame_rate")).filter(|avg| *avg > 0.0).unwrap_or(fps);
        let matroska = probed["format"]["format_name"].as_str().is_some_and(|f| f.starts_with("matroska"));
        Some(Self {
            track: track["index"].as_u64()? as usize,
            format: format!("{codec} {pixels}"),
            full_range: text("color_range") == "pc" || pixels.starts_with("yuvj"),
            matrix: match text("color_space") {
                _ if codec == "mjpeg" => Matrix::Bt601, // JFIF, diga lo que diga el contenedor
                "smpte170m" | "bt470bg" | "fcc" => Matrix::Bt601,
                "smpte240m" => Matrix::Smpte240,
                "bt2020nc" | "bt2020c" => Matrix::Bt2020,
                _ => Matrix::Bt709,
            },
            light: match text("color_transfer") {
                "smpte2084" => Light::Pq,
                "arib-std-b67" => Light::Hlg,
                _ => Light::Sdr,
            },
            wide: text("color_primaries") == "bt2020" || (text("color_primaries").is_empty() && text("color_space").starts_with("bt2020")),
            turn: side("displaymatrix").and_then(|m| turn(m.as_str()?)).unwrap_or(UPRIGHT),
            alpha,
            rgb,
            rich: ["422", "444", "440", "411", "nv16", "nv20", "nv24", "nv42", "p21", "p41", "y21", "v30", "xv", "vuy", "ayuv"].iter().any(|f| pixels.contains(f)),
            pairs: ["422", "nv16", "nv20", "p21", "y21"].iter().any(|f| pixels.contains(f)),
            deep: pixels.ends_with("le") || pixels.ends_with("be"),
            vivid: false,
            spread: false,
            size,
            shape: match text("sample_aspect_ratio").split_once(':').and_then(|(n, d)| ratio(&format!("{n}/{d}"))) {
                Some(wide) if wide > 1.0 => ((size.0 as f64 * wide).round() as u32, size.1),
                Some(wide) => (size.0, (size.1 as f64 / wide).round() as u32),
                None => size,
            },
            decoder: hidden.then_some(if codec == "vp8" { "libvpx" } else { "libvpx-vp9" }),
            fps,
            pace,
            steady: !matroska && (pace / fps - 1.0).abs() < 0.002,
            beats: None,
            start,
            end: number(&track["duration"]).map(|d| start + d).or(last),
            tick: text("time_base").split_once('/').and_then(|(n, d)| Some((n.parse().ok()?, d.parse().ok()?))).unwrap_or((1, 90_000)),
            back: match probed["format"]["format_name"].as_str() {
                Some("webp_anim") => f64::INFINITY,
                _ if loose => 10.0,
                _ => 0.0,
            },
            late: if loose { start } else { 0.0 },
            odd: track["height"].as_u64().is_some_and(|h| h % 2 == 1),
            crossed: codec == "mpeg4" && track["has_b_frames"].as_u64() > Some(0),
            dolby: side("dv_profile").and_then(number) == Some(5.0),
        })
    }

    /// Qué fotograma suyo se ve en el segundo `at`: el último que ya ha empezado, como en un reproductor.
    pub fn frame_at(&self, at: f64) -> usize {
        ((at - self.start).max(0.0) * self.fps + 1e-4) as usize
    }

    /// Con el segundo de cada fotograma, si no van a un ritmo fijo: los móviles los guardan según llegan.
    fn timed(self, path: &str) -> Self {
        if self.steady {
            return self;
        }
        let Some(beats) = probe::beats(path, self.track).filter(|b| b.len() > 1) else { return self };
        let pace = (beats.len() - 1) as f64 / (beats[beats.len() - 1] - beats[0]);
        let even = beats.iter().enumerate().all(|(i, t)| (t - beats[0] - i as f64 / self.fps).abs() <= self.tick());
        Self { pace, beats: (!even).then(|| beats.into()), ..self }
    }

    /// Sin su transparencia.
    pub fn opaque(self) -> Self {
        Self { alpha: false, decoder: None, ..self }
    }

    /// Con sus colores HDR o BT.2020 sin convertir.
    pub fn raw(self) -> Self {
        Self { light: Light::Sdr, wide: false, ..self }
    }

    /// Con toda su luz y su color, si no caben en SDR: con 8 bits se verían escalones.
    pub fn vivid(self) -> Self {
        if self.rgba() || (self.light == Light::Sdr && !self.wide) {
            return self;
        }
        let spread = self.deep && !self.rich;
        Self { vivid: true, spread, rich: self.rich || spread, ..self }
    }

    /// Por qué no se intenta con NVDEC, si es así.
    pub fn cpu_only(&self) -> Option<&'static str> {
        match self {
            Self { rgb: true, .. } => Some("it is stored as RGB"),
            Self { alpha: true, .. } => Some("it has transparency"),
            Self { odd: true, .. } => Some("the GPU gets the colors of an odd height wrong"),
            Self { crossed: true, .. } => Some("the GPU gets the B-frames of MPEG-4 wrong"),
            _ => None,
        }
    }

    /// Qué colores suyos no se saben convertir, si es así.
    pub fn untrue(&self) -> Option<&'static str> {
        match self {
            Self { dolby: true, .. } => Some("it is Dolby Vision profile 5, which is not supported: export it as HLG, HDR10 or SDR"),
            s if s.rgba() && (s.light != Light::Sdr || s.wide) => Some("HDR and BT.2020 are not converted in a video with transparency"),
            _ => None,
        }
    }

    /// Si sus fotogramas llegan en RGBA premultiplicado.
    pub fn rgba(&self) -> bool {
        self.alpha || self.rgb
    }

    pub fn packing(&self) -> Packing {
        match self {
            s if s.rgba() => Packing::Rgba,
            Self { rich: true, deep, .. } => Packing::Planes { deep: *deep },
            _ => Packing::Nv12,
        }
    }

    pub fn tick(&self) -> f64 {
        self.tick.0 as f64 / self.tick.1 as f64
    }

    /// Si está guardada tumbada: al decodificar se intercambian el ancho y el alto.
    pub fn sideways(&self) -> bool {
        self.turn[0] == 0
    }

    /// Si la composición la puede leer tal como sale del decodificador.
    pub fn plain(&self) -> bool {
        let known = match self.packing() {
            Packing::Nv12 => self.matrix == Matrix::Bt709 && self.light == Light::Sdr && !self.wide,
            Packing::Rgba => true,
            Packing::Planes { .. } => false,
        };
        self.turn == UPRIGHT && known
    }
}

fn wrong_colors(path: &str, why: &str) -> String {
    format!("{} will show wrong colors: {why}", ffmpeg::name(path))
}

/// Matriz de orientación que escribe ffprobe: tres filas "00000000:  0  65536  0". None si no es de cuartos de vuelta.
fn turn(matrix: &str) -> Option<[i8; 4]> {
    let mut rows = matrix.lines().filter_map(|l| l.split_once(':')).map(|(_, r)| r.split_whitespace().filter_map(|n| n.parse::<f64>().ok()).collect::<Vec<_>>());
    let (x, y) = (rows.next()?, rows.next()?);
    let size = x.first()?.hypot(*x.get(1)?);
    let t = [x[0], x[1], *y.first()?, *y.get(1)?].map(|v| (v / size).round() as i8);
    (t[0] * t[3] - t[1] * t[2] != 0 && t[0] * t[1] == 0).then_some(t)
}

/// "30000/1001" como número; None si no dice nada ("0/0").
fn ratio(t: &str) -> Option<f64> {
    let (n, d) = t.split_once('/')?;
    let v = n.parse::<f64>().ok()? / d.parse::<f64>().ok()?;
    (v.is_finite() && v > 0.0).then_some(v)
}

/// "00:01:02.500" en segundos.
fn clock(t: &str) -> Option<f64> {
    t.split(':').try_fold(0.0, |sum, part| Some(sum * 60.0 + part.trim().parse::<f64>().ok()?))
}

/// Las quejas de lo que escribe ffmpeg: sin sus avisos ni «Last message repeated 3 times».
pub fn complaints(said: &str) -> impl DoubleEndedIterator<Item = &str> {
    said.lines().map(str::trim).filter(|l| !(l.is_empty() || l.contains("warning: ") || l.starts_with("Last message repeated")))
}

/// Lo que importa de lo que escribe ffmpeg al fallar: la última queja, sin la ruta ni quién la dice.
pub fn reason(said: &str, path: &str) -> String {
    let line = complaints(said).next_back().unwrap_or("no reason given");
    let mut line = line.strip_prefix(path).map_or(line, |l| l.trim_start_matches(':')).trim();
    while let Some((who, what)) = line.strip_prefix('[').and_then(|l| l.split_once("] ")) {
        if !who.contains(" @ ") {
            break;
        }
        line = what.trim();
    }
    line.into()
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn parse(track: Value) -> Source {
        let mut full = json!({ "index": 0, "codec_type": "video", "codec_name": "h264", "pix_fmt": "yuv420p" });
        full.as_object_mut().unwrap().extend(track.as_object().unwrap().clone());
        Source::parse(&json!({ "streams": [full], "format": {} })).unwrap()
    }

    /// Los mismos casos que sdk/probe.test.mjs: `check` y el motor tienen que decir lo mismo.
    #[test]
    fn dice_lo_mismo_que_el_sdk() {
        let cases: Vec<Value> = serde_json::from_str(include_str!("../../sdk/probe.fixture.json")).unwrap();
        for c in cases {
            let file = c["file"].as_str().unwrap();
            let says: Vec<&str> = c["says"].as_array().unwrap().iter().map(|s| s.as_str().unwrap()).collect();
            let Some(mut s) = Source::parse(&c["probed"]) else {
                assert_eq!(says, [format!("{file} has no video track, so it shows nothing")]);
                continue;
            };
            if c["opaque"] == true {
                s = s.opaque();
            }
            if c["raw"] == true {
                s = s.raw();
            }
            // Que NVDEC no puede con un códec lo descubre al abrirlo.
            let runtime = says.iter().any(|m| m.ends_with("the GPU cannot decode it"));
            assert!(!(runtime && s.cpu_only().is_some()), "{file}");
            let slow = (runtime || s.cpu_only().is_some()).then(|| ffmpeg::slow(file, &s));
            assert_eq!(says, slow.into_iter().chain(s.untrue().map(|why| wrong_colors(file, why))).collect::<Vec<_>>(), "{file}");
        }
    }

    #[test]
    fn sin_etiquetas_es_bt709_de_rango_limitado() {
        let s = parse(json!({}));
        assert!(s.plain() && !s.full_range && !s.rgba());
        assert!(parse(json!({ "color_space": "bt709", "color_range": "pc" })).plain());
        assert!(parse(json!({ "pix_fmt": "yuvj420p" })).full_range);
    }

    #[test]
    fn lee_el_color_de_las_etiquetas() {
        for tag in ["smpte170m", "bt470bg"] {
            let s = parse(json!({ "color_space": tag }));
            assert_eq!((s.matrix, s.plain()), (Matrix::Bt601, false));
        }
        let hlg = parse(json!({ "color_space": "bt2020nc", "color_transfer": "arib-std-b67", "color_primaries": "bt2020" }));
        assert_eq!((hlg.matrix, hlg.light, hlg.wide), (Matrix::Bt2020, Light::Hlg, true));
        assert_eq!(parse(json!({ "color_transfer": "smpte2084" })).light, Light::Pq);
        assert_eq!(parse(json!({ "codec_name": "mjpeg", "color_space": "bt709" })).matrix, Matrix::Bt601);
    }

    #[test]
    fn lee_la_orientacion() {
        let of = |a: i32, b: i32, c: i32, d: i32| {
            let m = format!("\n00000000: {a:>12}{b:>12}           0\n00000001: {c:>12}{d:>12}           0\n00000002:            0           0  1073741824\n");
            parse(json!({ "side_data_list": [{ "side_data_type": "Display Matrix", "displaymatrix": m, "rotation": 0 }] }))
        };
        const ONE: i32 = 65536;
        assert_eq!(of(ONE, 0, 0, ONE).turn, UPRIGHT);
        let portrait = of(0, ONE, -ONE, 0);
        assert_eq!((portrait.turn, portrait.sideways(), portrait.plain()), ([0, 1, -1, 0], true, false));
        assert_eq!(of(-ONE, 0, 0, -ONE).turn, [-1, 0, 0, -1]);
        assert_eq!(of(-ONE, 0, 0, ONE).turn, [-1, 0, 0, 1], "espejo");
        assert_eq!(of(46341, 46341, -46341, 46341).turn, UPRIGHT, "a 45° no se gira, como en un navegador");
    }

    #[test]
    fn reconoce_la_transparencia_y_el_rgb() {
        let vp9 = parse(json!({ "codec_name": "vp9", "tags": { "ALPHA_MODE": "1" } }));
        assert_eq!((vp9.alpha, vp9.decoder), (true, Some("libvpx-vp9")));
        let flat = vp9.opaque();
        assert!(!flat.rgba() && flat.decoder.is_none());
        assert!(parse(json!({ "codec_name": "prores", "pix_fmt": "yuva444p12le" })).alpha);
        let gif = parse(json!({ "codec_name": "gif", "pix_fmt": "bgra" }));
        assert!(gif.alpha && gif.clone().opaque().rgba(), "sin transparencia sigue siendo RGB");
        assert!(!parse(json!({ "pix_fmt": "gbrp" })).alpha);
        assert!(!parse(json!({ "pix_fmt": "yuv444p" })).rgba());
    }

    #[test]
    fn conserva_el_color_de_los_que_guardan_mas_de_un_cuarto() {
        let of = |pixels: &str| parse(json!({ "pix_fmt": pixels })).packing();
        for usual in ["yuv420p", "yuvj420p", "yuv420p10le", "yuv420p12le", "p010le", "gray", "yuv410p"] {
            assert_eq!(of(usual), Packing::Nv12, "{usual}");
        }
        for eight in ["yuv422p", "yuvj422p", "yuv444p", "yuv411p", "yuv440p", "uyvy422", "nv16", "vuyx"] {
            assert_eq!(of(eight), Packing::Planes { deep: false }, "{eight}");
        }
        for ten in ["yuv422p10le", "yuv444p12le", "yuv444p10be", "p210le", "y210le", "xv30le"] {
            assert_eq!(of(ten), Packing::Planes { deep: true }, "{ten}");
        }
        for clear in ["yuva444p12le", "gbrp10le", "rgb444le", "bgra"] {
            assert_eq!(of(clear), Packing::Rgba, "{clear}");
        }
        assert_eq!(parse(json!({ "pix_fmt": "yuva444p12le" })).opaque().packing(), Packing::Planes { deep: true });
        assert_eq!(parse(json!({ "pix_fmt": "yuva420p" })).opaque().packing(), Packing::Nv12);
        let film = parse(json!({ "pix_fmt": "yuv422p10le" }));
        assert!(film.pairs && !film.plain() && film.cpu_only().is_none(), "NVDEC puede con algunos");
        assert!(!parse(json!({ "pix_fmt": "yuv444p10le" })).pairs);
    }

    #[test]
    fn elige_la_primera_pista_que_no_es_una_caratula() {
        let video = |index: usize, cover: usize| json!({ "index": index, "codec_type": "video", "codec_name": "h264", "pix_fmt": "yuv420p", "disposition": { "attached_pic": cover } });
        let of = |streams: Vec<Value>| Source::parse(&json!({ "streams": streams, "format": {} })).map(|s| s.track);
        assert_eq!(of(vec![video(0, 1), json!({ "index": 1, "codec_type": "audio" }), video(2, 0), video(3, 0)]), Some(2));
        assert_eq!(of(vec![video(0, 1)]), None, "una canción con carátula no tiene vídeo");
    }

    #[test]
    fn sabe_que_no_se_puede_hacer_con_nvdec() {
        assert_eq!(parse(json!({ "height": 360 })).cpu_only(), None);
        assert!(parse(json!({ "height": 361 })).cpu_only().unwrap().contains("odd height"));
        assert!(parse(json!({ "pix_fmt": "gbrp" })).cpu_only().unwrap().contains("RGB"));
    }

    #[test]
    fn sabe_la_forma_de_los_pixeles() {
        let of = |pixel: &str| parse(json!({ "width": 720, "height": 576, "sample_aspect_ratio": pixel })).shape;
        assert_eq!([of("1:1"), of("16:15"), of("64:45"), of("1:2")], [(720, 576), (768, 576), (1024, 576), (720, 1152)]);
        assert_eq!([of("0:1"), of("N/A")], [(720, 576); 2], "sin declarar");
    }

    #[test]
    fn sabe_que_colores_no_convierte() {
        assert_eq!(parse(json!({ "color_transfer": "smpte2084" })).untrue(), None);
        assert_eq!(parse(json!({ "side_data_list": [{ "dv_profile": 8 }] })).untrue(), None);
        assert!(parse(json!({ "side_data_list": [{ "dv_profile": 5 }] })).untrue().unwrap().contains("Dolby Vision"));
        let hlg = parse(json!({ "pix_fmt": "yuva444p12le", "color_transfer": "arib-std-b67" }));
        assert!(hlg.untrue().unwrap().contains("transparency"));
        assert_eq!(hlg.opaque().untrue(), None);
    }

    #[test]
    fn mide_donde_acaba_la_pista() {
        assert_eq!(parse(json!({ "start_time": "0.5", "duration": "4.0" })).end, Some(4.5));
        assert_eq!(parse(json!({ "tags": { "DURATION": "00:01:02.500000000" } })).end, Some(62.5));
        let late = json!({ "streams": [{ "index": 0, "codec_type": "video", "start_time": "5.5", "tags": { "DURATION": "00:00:09.000000000" } }], "format": { "start_time": "5.0" } });
        assert_eq!(Source::parse(&late).unwrap().end, Some(4.0), "un Matroska que no empieza en 0");
    }

    #[test]
    fn sabe_que_fotograma_se_ve_en_cada_momento() {
        let of = |rate: &str, start: &str, at: &[f64]| {
            let s = parse(json!({ "r_frame_rate": rate, "start_time": start }));
            at.iter().map(|&t| s.frame_at(t)).collect::<Vec<_>>()
        };
        assert_eq!(of("25/1", "0", &[1.0, 1.05, 1.07, 1.3, -1.0]), [25, 26, 26, 32, 0]);
        assert_eq!(of("30000/1001", "0", &[1.0, 1.001, 2.002]), [29, 30, 60]);
        assert_eq!(of("30/1", "0.5", &[0.2, 0.5, 1.0]), [0, 0, 15], "hasta que empieza se ve el primero");
        assert_eq!(of("90000/1", "0", &[1.0]), [240], "sin un ritmo que se sepa se mira 240 veces por segundo");
    }

    #[test]
    fn resume_lo_que_dice_ffmpeg() {
        assert_eq!(reason("[mov,mp4 @ 0x55] moov atom not found\n/a/b.mp4: Invalid data found when processing input\n", "/a/b.mp4"), "Invalid data found when processing input");
        assert_eq!(reason("[h264 @ 0x55] missing picture\n", "x"), "missing picture");
        assert_eq!(reason("[vist#0:0/h264 @ 0x5] [dec:h264 @ 0x6] Decoding error\n    Last message repeated 1 times\n", "x"), "Decoding error");
        assert_eq!(reason("", "x"), "no reason given");
        assert_eq!(complaints("[mpeg4 @ 0x55] warning: first frame is no keyframe\n").count(), 0);
    }
}
