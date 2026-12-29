//! Las fuentes que trae el proyecto (`fonts` del layout): archivos woff2, woff, ttf u otf con la familia, el peso, la inclinación
//! y los caracteres que declara, como un @font-face. Mandan sobre una instalada con el mismo nombre.
//!
//! Hay una sola lista por proceso, que solo crece, y cada `TextRasterizer` pone sus caras en su base de fuentes en el mismo
//! orden: así la posición de una cara es la misma en todos los hilos.

use std::collections::HashMap;
use std::ops::RangeInclusive;
use std::path::Path;
use std::sync::{Arc, Mutex, MutexGuard};

use cosmic_text::fontdb::{Database, FaceInfo, Source, Style, Weight, ID};
use serde::Deserialize;
use swash::FontRef;

/// Una cara de `fonts`.
#[derive(Deserialize, Clone, PartialEq, Debug, Default)]
#[serde(rename_all = "camelCase")]
pub struct FontSpec {
    pub family: String,
    /// Archivo, desde la carpeta de los medios o con ruta absoluta.
    #[serde(default)]
    pub file: String,
    /// En lugar de un archivo, una fuente instalada: su nombre completo o PostScript, como en local() de CSS.
    pub local: Option<String>,
    #[serde(default)]
    pub weight: Weights,
    /// "normal" (por defecto), "italic" u "oblique".
    pub style: Option<String>,
    /// Caracteres para los que vale, como en CSS: "U+0000-00FF, U+20AC". Por defecto, todos.
    pub unicode_range: Option<String>,
    /// Medidas que mandan sobre las de la fuente, en partes del tamaño de letra: las *-override y size-adjust de @font-face.
    pub ascent_override: Option<f32>,
    pub descent_override: Option<f32>,
    pub line_gap_override: Option<f32>,
    pub size_adjust: Option<f32>,
}

/// Peso de una cara: uno, o el primero y el último de una variable.
#[derive(Deserialize, Clone, Copy, PartialEq, Debug)]
#[serde(untagged)]
pub enum Weights {
    One(u16),
    Span([u16; 2]),
}

impl Default for Weights {
    fn default() -> Self {
        Self::One(400)
    }
}

impl Weights {
    fn ends(self) -> (u16, u16) {
        match self {
            Self::One(w) => (w, w),
            Self::Span([a, b]) => (a.min(b), a.max(b)),
        }
    }

    /// Cuánto se aleja del peso pedido, con las preferencias de CSS: entre 400 y 500 se busca primero hasta 500, por debajo
    /// de 400 los más finos y por encima de 500 los más gruesos.
    fn far(self, wanted: u16) -> (u8, u16) {
        let (lo, hi) = self.ends();
        if (lo..=hi).contains(&wanted) {
            return (0, 0);
        }
        let above = lo > wanted;
        let near = if above { lo - wanted } else { wanted - hi };
        let rank = match (wanted, above) {
            (400..=500, true) if lo <= 500 => 1,
            (0..=500, true) => 3,
            (0..=500, false) => 2,
            (_, true) => 1,
            (_, false) => 2,
        };
        (rank, near)
    }
}

/// Datos de una fuente ya descomprimidos.
pub type Data = Arc<Vec<u8>>;

struct Face {
    spec: FontSpec,
    italic: bool,
    ranges: Vec<RangeInclusive<u32>>,
    data: Data,
    info: FaceInfo,
}

#[derive(Default)]
struct Registry {
    faces: Vec<Arc<Face>>,
    files: HashMap<String, Data>,
    /// Lo que va a cada base de fuentes: una entrada por cara, peso y negrita fingida que se ha pedido.
    infos: Vec<(FaceInfo, bool)>,
}

static REGISTRY: Mutex<Option<Registry>> = Mutex::new(None);

fn registry() -> MutexGuard<'static, Option<Registry>> {
    let mut r = REGISTRY.lock().unwrap_or_else(|e| e.into_inner());
    r.get_or_insert_default();
    r
}

/// Pasa a sfnt (ttf, otf) lo que venga comprimido para la web.
fn unpack(raw: Vec<u8>) -> anyhow::Result<Vec<u8>> {
    match raw.get(..4) {
        Some(b"wOF2") => wuff::decompress_woff2(&raw).map_err(|e| anyhow::anyhow!("not a valid woff2 file: {e:?}")),
        Some(b"wOFF") => wuff::decompress_woff1(&raw).map_err(|e| anyhow::anyhow!("not a valid woff file: {e:?}")),
        _ => Ok(raw),
    }
}

/// Escribe en las tablas de una fuente las medidas que pide `spec`: así valen igual para medir, para pintar y para los SVG.
fn adjust(font: &mut [u8], index: u32, spec: &FontSpec) -> Option<()> {
    fn long(f: &[u8], at: usize) -> Option<usize> {
        Some(u32::from_be_bytes(f.get(at..at + 4)?.try_into().ok()?) as usize)
    }
    fn short(f: &[u8], at: usize) -> Option<usize> {
        Some(u16::from_be_bytes(f.get(at..at + 2)?.try_into().ok()?) as usize)
    }
    fn put(f: &mut [u8], at: usize, v: [u8; 2]) -> Option<()> {
        f.get_mut(at..at + 2)?.copy_from_slice(&v);
        Some(())
    }
    let start = if font.starts_with(b"ttcf") { long(font, 12 + 4 * index as usize)? } else { 0 };
    let table = |f: &[u8], tag: &[u8]| (0..short(f, start + 4)?).map(|i| start + 12 + 16 * i).find(|at| f.get(*at..at + 4) == Some(tag)).and_then(|at| long(f, at + 8));
    let head = table(font, b"head")?;
    let em = short(font, head + 18)? as f32;
    let (hhea, os2) = (table(font, b"hhea")?, table(font, b"OS/2"));
    // Unas fuentes dan sus medidas en hhea y otras en OS/2.
    for (v, sign, i) in [(spec.ascent_override, 1.0, 0), (spec.descent_override, -1.0, 2), (spec.line_gap_override, 1.0, 4)] {
        let Some(v) = v else { continue };
        let units = ((sign * v * em).round() as i16).to_be_bytes();
        put(font, hhea + 4 + i, units)?;
        if let Some(os2) = os2 {
            put(font, os2 + 68 + i, units)?;
        }
    }
    // Con menos unidades por cuadratín todo sale más grande, también las medidas de arriba, como en CSS.
    if let Some(k) = spec.size_adjust.filter(|k| *k > 0.0) {
        put(font, head + 18, ((em / k).round().clamp(16.0, 16384.0) as u16).to_be_bytes())?;
    }
    Some(())
}

/// "U+26, U+0-7F, U+4??" -> intervalos.
fn ranges(css: &str) -> Vec<RangeInclusive<u32>> {
    css.split(',')
        .filter_map(|part| {
            let part = part.trim().trim_start_matches(['U', 'u']).trim_start_matches('+');
            let (a, b) = part.split_once('-').unwrap_or((part, part));
            let hex = |s: &str| u32::from_str_radix(s.trim(), 16).ok();
            Some(hex(&a.replace('?', "0"))?..=hex(&b.replace('?', "F"))?)
        })
        .collect()
}

/// Añade caras a las que se pueden usar; las que ya están no se repiten.
pub fn register(specs: &[FontSpec], root: &str) -> anyhow::Result<()> {
    for spec in specs {
        let mut lock = registry();
        let r = lock.as_mut().unwrap();
        if r.faces.iter().any(|f| f.spec == *spec) {
            continue;
        }
        let (path, index, local) = match &spec.local {
            Some(name) => {
                let (data, index) = crate::text::installed(name).ok_or_else(|| anyhow::anyhow!("font {name}: it is not installed"))?;
                (name.clone(), index, Some(data))
            }
            None => (Path::new(root).join(&spec.file).to_string_lossy().into_owned(), 0, None),
        };
        let mut data = match (local, r.files.get(&path)) {
            (Some(d), _) => Arc::new(d),
            (None, Some(d)) => d.clone(),
            (None, None) => {
                let raw = std::fs::read(&path).map_err(|e| anyhow::anyhow!("font {path}: {e}"))?;
                let data = Arc::new(unpack(raw).map_err(|e| anyhow::anyhow!("font {path}: {e}"))?);
                r.files.insert(path.clone(), data.clone());
                data
            }
        };
        if [spec.ascent_override, spec.descent_override, spec.line_gap_override, spec.size_adjust].iter().any(Option::is_some) {
            adjust(Arc::<Vec<u8>>::make_mut(&mut data), index, spec);
        }
        let mut db = Database::new();
        db.load_font_source(Source::Binary(data.clone()));
        let mut info = db.faces().find(|f| f.index == index).cloned().ok_or_else(|| anyhow::anyhow!("font {path}: not a font this engine can read (ttf, otf, woff or woff2)"))?;
        let italic = spec.style.as_deref().is_some_and(|s| s.starts_with("italic") || s.starts_with("oblique"));
        info.id = ID::dummy();
        // Para elegir cuenta lo que declara el proyecto, no lo que dice el archivo; pero una que ya es cursiva o negrita no se finge.
        if italic {
            info.style = Style::Italic;
        }
        info.stretch = cosmic_text::Stretch::Normal;
        r.faces.push(Arc::new(Face { spec: spec.clone(), italic, ranges: spec.unicode_range.as_deref().map(ranges).unwrap_or_default(), data, info }));
    }
    Ok(())
}

/// Una cara elegida para una familia, un peso y una inclinación.
pub struct Pick {
    pub index: usize,
    /// Peso con que se pinta: el pedido, si la cara lo tiene.
    pub weight: u16,
    /// Se pide negrita y ni la cara ni su archivo la tienen: Chrome engorda sus letras.
    pub bold: bool,
    face: Arc<Face>,
}

impl Pick {
    /// Si sus letras llevan color propio.
    pub fn color(&self) -> bool {
        let font = FontRef::from_index(&self.face.data, self.face.info.index as usize);
        font.is_some_and(|f| [*b"COLR", *b"CBDT", *b"sbix", *b"SVG "].iter().any(|t| f.table(u32::from_be_bytes(*t)).is_some()))
    }

    pub fn covers(&self, c: char) -> bool {
        let inside = self.face.ranges.is_empty() || self.face.ranges.iter().any(|r| r.contains(&(c as u32)));
        inside && FontRef::from_index(&self.face.data, self.face.info.index as usize).is_some_and(|f| f.charmap().map(c) != 0)
    }
}

/// Caras de una familia del proyecto para un peso y una inclinación (varias, si cada una lleva unos caracteres), o None si no la
/// hay. Con la misma descripción manda la última.
pub fn pick(family: &str, wanted: u16, italic: bool) -> Option<Vec<Pick>> {
    let lock = registry();
    let own = || lock.as_ref().unwrap().faces.iter().enumerate().filter(|(_, f)| f.spec.family.eq_ignore_ascii_case(family));
    let slanted = own().any(|(_, f)| f.italic == italic) == italic; // la inclinación de las que cuentan
    let fits = |f: &Face| f.italic == slanted;
    let best = own().filter(|(_, f)| fits(f)).map(|(_, f)| f.spec.weight.far(wanted)).min()?;
    let picks = own().filter(|(_, f)| fits(f) && f.spec.weight.far(wanted) == best).map(|(index, f)| {
        let (lo, hi) = f.spec.weight.ends();
        Pick { index, weight: wanted.clamp(lo, hi), bold: wanted >= 600 && hi < 600 && f.info.weight.0 < 600, face: f.clone() }
    });
    Some(picks.collect::<Vec<_>>().into_iter().rev().collect())
}

/// Otro nombre de todas ellas en las bases de fuentes: sirve para que un texto que no las pide no acabe usándolas.
pub const OWN: &str = "\u{1}";

/// Si el proyecto trae alguna fuente.
pub fn any() -> bool {
    !registry().as_ref().unwrap().faces.is_empty()
}

/// Si alguna cara del proyecto es de esa familia.
pub fn has(family: &str) -> bool {
    registry().as_ref().unwrap().faces.iter().any(|f| f.spec.family.eq_ignore_ascii_case(family))
}

/// Archivo de una cara, ya descomprimido, y su posición dentro de él.
pub fn data(index: usize) -> Option<(Data, u32)> {
    registry().as_ref().unwrap().faces.get(index).map(|f| (f.data.clone(), f.info.index))
}

/// Nombre con el que una cara está en las bases de fuentes, que no coincide con el de ninguna instalada.
pub fn alias(p: &Pick) -> String {
    let name = format!("\u{1}{}{}", p.index, if p.bold { "b" } else { "" });
    let mut lock = registry();
    let r = lock.as_mut().unwrap();
    if !r.infos.iter().any(|(i, _)| i.weight.0 == p.weight && i.families[0].0 == name) {
        let mut info = p.face.info.clone();
        info.weight = Weight(p.weight);
        let english = cosmic_text::fontdb::Language::English_UnitedStates;
        info.families = vec![(name.clone(), english), (OWN.into(), english)];
        r.infos.push((info, p.bold));
    }
    name
}

/// Entradas que le faltan a una base de fuentes que ya tiene las `seen` primeras, y si van en negrita fingida.
pub fn missing(seen: usize) -> Vec<(FaceInfo, bool)> {
    registry().as_ref().unwrap().infos.get(seen..).unwrap_or_default().to_vec()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn el_peso_se_elige_como_en_css() {
        let best = |have: &[Weights], wanted: u16| have.iter().copied().min_by_key(|w| w.far(wanted)).unwrap().ends();
        let one = |w: &[u16]| w.iter().map(|w| Weights::One(*w)).collect::<Vec<_>>();
        assert_eq!(best(&one(&[300, 500, 700]), 400).0, 500);
        assert_eq!(best(&one(&[300, 600]), 400).0, 300);
        assert_eq!(best(&one(&[300, 400, 900]), 700).0, 900);
        assert_eq!(best(&one(&[300, 400]), 700).0, 400);
        assert_eq!(best(&one(&[200, 400]), 300).0, 200);
        assert_eq!(best(&one(&[600, 900]), 500).0, 600);
        assert_eq!(best(&[Weights::One(400), Weights::Span([500, 900])], 650), (500, 900));
    }

    #[test]
    fn los_rangos_de_unicode_se_leen() {
        assert_eq!(ranges("U+0000-00FF, U+131, u+4??"), vec![0..=0xff, 0x131..=0x131, 0x400..=0x4ff]);
    }

    #[test]
    fn un_archivo_que_no_es_una_fuente_da_un_error_claro() {
        let dir = std::env::temp_dir().join("fullgpu-fonts-test");
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(dir.join("no.ttf"), b"hola").unwrap();
        let spec = |file: &str| FontSpec { family: "No".into(), file: file.into(), ..Default::default() };
        let root = dir.to_str().unwrap();
        assert!(register(&[spec("no.ttf")], root).unwrap_err().to_string().contains("not a font"));
        assert!(register(&[spec("falta.ttf")], root).unwrap_err().to_string().contains("falta.ttf"));
        assert!(!has("No"));
    }
}
