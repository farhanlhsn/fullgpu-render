//! Rasterizado de texto con cosmic-text (shaping con rustybuzz, bidi y fallback de fuentes del sistema).
//! Devuelve RGBA premultiplicado del tamaño justo, como el canvas 2D de la variante navegador.

use cosmic_text::{
    fontdb, Align, Attrs, AttrsList, Buffer, CacheKey, CacheKeyFlags, Color, Fallback, Family, FeatureTag, FontFeatures, FontSystem, Hinting, LayoutGlyph, LayoutLine, Metrics, PlatformFallback, ShapeLine, Shaping, Style, SwashCache, SwashImage,
    Weight, Wrap,
};

use std::collections::{HashMap, HashSet};
use std::rc::Rc;
use std::sync::{Arc, Mutex, OnceLock};

use resvg::tiny_skia;
use resvg::usvg::{self, FontData, FontKey, FontResolver};
use swash::scale::{Render, ScaleContext, Source};
use swash::zeno::{Angle, Format, Transform, Vector};
use unicode_script::{Script, UnicodeScript};

use crate::{emoji, fontconfig, fonts};
use crate::layout::{hex_color, Breaks, Decoration, Line, TextSpan, TextSpec};

#[derive(Default)]
pub struct TextImage {
    pub w: u32,
    pub h: u32,
    pub rgba: Vec<u8>,
    /// Columnas y filas de más a cada lado de la caja del texto, para la tinta que se sale (cursiva, tramos grandes).
    pub bleed: [u32; 2],
}

impl TextImage {
    /// Mezcla un píxel de tinta (premultiplicando) encima de lo que haya.
    fn blend(&mut self, x: i32, y: i32, col: Color, opacity: f32) {
        let a = col.a() as f32 / 255.0 * opacity;
        if a == 0.0 || x < 0 || y < 0 || x >= self.w as i32 || y >= self.h as i32 {
            return;
        }
        let i = ((y as u32 * self.w + x as u32) * 4) as usize;
        let px = &mut self.rgba[i..i + 4];
        for (p, v) in px.iter_mut().zip([col.r() as f32 * a, col.g() as f32 * a, col.b() as f32 * a, a * 255.0]) {
            *p = (v + *p as f32 * (1.0 - a)).round() as u8;
        }
    }

    /// Mezcla un rectángulo (x0, y0, x1, y1) con el borde suavizado.
    fn fill(&mut self, [x0, y0, x1, y1]: [f32; 4], color: [f32; 4]) {
        let cover = |lo: f32, hi: f32, p: i32| (hi.min(p as f32 + 1.0) - lo.max(p as f32)).max(0.0);
        for y in y0.floor() as i32..y1.ceil() as i32 {
            for x in x0.floor() as i32..x1.ceil() as i32 {
                self.blend(x, y, rgb(color), color[3] * cover(x0, x1, x) * cover(y0, y1, y));
            }
        }
    }
}

fn rgb(color: [f32; 4]) -> Color {
    let [r, g, b, _] = color.map(|v| (v * 255.0).round() as u8);
    Color::rgb(r, g, b)
}

/// Tamaño de un texto para el layout: ancho de la línea más ancha, número de líneas y la altura de línea `normal` de
/// CSS para su fuente (ascendente + descendente + interlineado, como Chrome).
pub struct Measure {
    pub width: f32,
    pub lines: u32,
    pub normal_line_height: f32,
    /// Alto de todas las líneas.
    pub height: f32,
    /// Línea base de la última línea, desde arriba, y esquina superior izquierda de cada hueco (TextSpan::hole), en
    /// orden (None: cae en lo que recortan los puntos suspensivos). Solo en textos con estilos.
    pub baseline: Option<f32>,
    pub holes: Vec<Option<[f32; 2]>>,
    /// Lo que ocupa en cada línea cada tramo con `pad`: [tramo, x inicial, x final (con sus huecos), línea base,
    /// ascendente y descendente de su fuente].
    pub parts: Vec<[f32; 6]>,
}

/// Margen horizontal del raster (los glifos pueden salirse un poco de su avance).
pub const PAD: i32 = 8;

/// Margen vertical cuando la altura de línea es explícita: con line-height pequeño los glifos sobresalen de la línea
/// (en CSS no se recortan). Es simétrico, así que el centro de la caja no cambia.
pub fn vpad(size: f32) -> u32 {
    (size / 2.0).ceil() as u32
}

pub struct TextRasterizer {
    fonts: FontSystem,
    cache: SwashCache,
    /// Cuántas entradas de `fonts::missing` hay ya en la base de fuentes, y cuáles van en negrita fingida.
    web: usize,
    bold: HashSet<fontdb::ID>,
    /// Nombres con los que ya están en la base las fuentes de reserva de fontconfig, y su peso.
    spare: HashMap<String, Weight>,
    /// Las fuentes instaladas de cada lista CSS que se ha pedido, con su peso e inclinación (ver `chain`).
    chains: HashMap<(String, u16, bool), Arc<[Link]>>,
    /// Glifos en negrita fingida, que cosmic-text no sabe hacer.
    thick: HashMap<CacheKey, Option<SwashImage>>,
    scaler: ScaleContext,
}

/// Las fuentes del sistema, que se buscan una vez por proceso.
fn found() -> &'static (String, fontdb::Database) {
    static FOUND: OnceLock<(String, fontdb::Database)> = OnceLock::new();
    FOUND.get_or_init(|| FontSystem::new().into_locale_and_db())
}

/// La fuente instalada con ese nombre completo o PostScript, que es lo que busca local() en CSS: sus datos y su posición en ellos.
pub fn installed(name: &str) -> Option<(Vec<u8>, u32)> {
    let db = &found().1;
    let same = |s: &str| s.eq_ignore_ascii_case(name);
    let full = |data: &[u8], i: u32| {
        let font = swash::FontRef::from_index(data, i as usize)?;
        Some(font.localized_strings().any(|s| s.id() == swash::StringId::Full && same(&s.to_string())))
    };
    // El nombre completo hay que leerlo del archivo: solo se miran las familias por las que empieza.
    let starts = |family: &str| name.to_lowercase().starts_with(&family.to_lowercase());
    let hit = |f: &&fontdb::FaceInfo| same(&f.post_script_name) || (f.families.iter().any(|(n, _)| starts(n)) && db.with_face_data(f.id, full).flatten() == Some(true));
    db.with_face_data(db.faces().find(hit)?.id, |data, i| (data.to_vec(), i))
}

/// Las fuentes de reserva de cosmic-text sin las del proyecto, que solo están en las bases de los hilos que ya las han usado:
/// una letra rara saldría distinta según el hilo.
struct Spare {
    never: Vec<&'static str>,
}

impl Spare {
    fn new() -> Self {
        Self { never: PlatformFallback.forbidden_fallback().iter().copied().chain([fonts::OWN]).collect() }
    }
}

impl Fallback for Spare {
    fn common_fallback(&self) -> &[&'static str] {
        PlatformFallback.common_fallback()
    }

    fn forbidden_fallback(&self) -> &[&'static str] {
        &self.never
    }

    fn script_fallback(&self, script: unicode_script::Script, locale: &str) -> &[&'static str] {
        PlatformFallback.script_fallback(script, locale)
    }
}

/// Una fuente instalada de una lista CSS.
struct Link {
    fam: Fam,
    weight: Weight,
    id: Option<fontdb::ID>,
}

/// Un trozo de texto con la fuente que le toca.
type FaceSpan = (std::ops::Range<usize>, Fam, Weight);

#[derive(Clone, PartialEq)]
enum Fam {
    Name(String),
    Serif,
    SansSerif,
    Monospace,
}

impl Fam {
    fn family(&self) -> Family<'_> {
        match self {
            Fam::Name(n) => Family::Name(n),
            Fam::Serif => Family::Serif,
            Fam::SansSerif => Family::SansSerif,
            Fam::Monospace => Family::Monospace,
        }
    }
}

/// Estilo resuelto de un tramo (o del texto base, que da la altura mínima de cada línea).
struct Run {
    fam: Fam,
    weight: Weight,
    italic: bool,
    size: f32,
    letter_spacing: f32,
    color: [f32; 4],
    /// None: la de la fuente (`line-height: normal`).
    line_height: Option<f32>,
    /// Ascendente, descendente e interlineado de su fuente a su tamaño.
    metrics: [f32; 3],
    /// Ver TextSpan::hole.
    hole: Option<[f32; 3]>,
    /// Ver TextSpan::pad.
    pad: Option<[f32; 2]>,
    rules: Vec<Rule>,
    /// Trazo por el contorno: grosor, color y si va debajo del relleno.
    stroke: Option<(f32, [f32; 4], bool)>,
    features: Vec<([u8; 4], u32)>,
    word_spacing: f32,
    /// Ver TextSpan::rise.
    rise: f32,
}

/// Una línea de `text-decoration` con las medidas de Chrome, desde la línea base hacia abajo.
#[derive(Clone, Copy, PartialEq)]
struct Rule {
    line: Line,
    color: [f32; 4],
    top: f32,
    height: f32,
    /// Cuánto se aparta de los trazos de las letras que la cruzan.
    gap: f32,
}

/// Cómo se pasa del texto colocado a la imagen: márgenes a la izquierda y arriba, ampliación y si los emojis van en silueta.
#[derive(Clone, Copy)]
struct Pen {
    pad: [i32; 2],
    k: f32,
    grid: Grid,
    flat: bool,
}

impl Pen {
    /// Fila de la imagen en la que cae una línea base. Ampliada, es una fila entera de la textura, como la pone Chrome.
    fn row(&self, base: f32) -> f32 {
        ((self.grid.cut(base) + self.pad[1] as f32) * self.k).round()
    }
}

/// Una línea de texto colocada: su línea base desde arriba y el párrafo del que sale.
struct Row {
    line: LayoutLine,
    base: f32,
    text: Rc<str>,
}

impl Row {
    /// Letras de la línea sin los espacios de los extremos.
    fn visible(&self) -> &[LayoutGlyph] {
        let ink = |g: &LayoutGlyph| !self.text[g.start..g.end].trim().is_empty();
        let g = &self.line.glyphs;
        match (g.iter().position(ink), g.iter().rposition(ink)) {
            (Some(a), Some(b)) => &g[a..=b],
            _ => &[],
        }
    }

    /// Las líneas que se dibujan aquí, cada una con su principio y su final: seguidas de un tramo a otro, salvo en los huecos.
    fn strokes(&self, runs: &[Run]) -> Vec<(Rule, [f32; 2])> {
        let mut out: Vec<(Rule, [f32; 2])> = vec![];
        for g in self.visible().iter().filter(|g| runs[g.metadata].hole.is_none()) {
            for rule in &runs[g.metadata].rules {
                match out.iter_mut().find(|(r, x)| r == rule && (x[1] - g.x).abs() < 0.01) {
                    Some((_, x)) => x[1] = g.x + g.w,
                    None => out.push((*rule, [g.x, g.x + g.w])),
                }
            }
        }
        out
    }
}

/// Trozo de bytes de una línea, el tramo del que sale, y si ese tramo empieza y acaba ahí.
type Part = (std::ops::Range<usize>, usize, [bool; 2]);

/// Un párrafo con su forma, y los tramos de los que sale.
struct Paragraph {
    shape: ShapeLine,
    text: Rc<str>,
    parts: Vec<Part>,
    /// Trozos que van con otra fuente que la de su tramo.
    faces: Vec<(FaceSpan, usize)>,
}

/// Texto con estilos ya partido en líneas.
struct Styled {
    runs: Vec<Run>,
    lines: Vec<Row>,
    /// Ancho de la línea más ancha, y el de la caja en la que se alinean.
    width: f32,
    box_w: f32,
    height: f32,
}

/// Lo que hay que mover una línea que no cabe en `box_w`, y cuánto se sale: como en CSS, empieza en su borde y se sale por el final.
fn spill(glyphs: &[LayoutGlyph], w: f32, box_w: f32, align: Align) -> Option<(f32, f32)> {
    let over = w - box_w;
    let first = glyphs.first().filter(|_| over > 0.5)?;
    if first.level.is_rtl() {
        return Some((box_w - glyphs.iter().map(|g| g.x + g.w).fold(f32::MIN, f32::max), over));
    }
    let shift = match align {
        Align::Center => over / 2.0,
        Align::Right | Align::End => over,
        _ => 0.0,
    };
    Some((shift, over))
}

/// Las mismas líneas repartidas en el ancho más pequeño en el que no hacen falta más, colocadas en su caja de `width`.
fn balanced(place: &dyn Fn(Option<f32>, Option<Align>) -> Vec<(LayoutLine, usize)>, count: usize, width: f32, align: Align) -> Vec<(LayoutLine, usize)> {
    let (mut lo, mut hi) = (0.0, width);
    for _ in 0..12 {
        let mid = (lo + hi) / 2.0;
        if place(Some(mid), None).len() <= count {
            hi = mid;
        } else {
            lo = mid;
        }
    }
    let shift = match align {
        Align::Center => (width - hi) / 2.0,
        Align::Right | Align::End => width - hi,
        _ => 0.0,
    };
    let mut lines = place(Some(hi), Some(align));
    lines.iter_mut().flat_map(|(l, _)| &mut l.glyphs).for_each(|g| g.x += shift);
    lines
}

/// Píxeles de la salida, `0` por cada px: a ellos se redondea lo que Chrome pone en un píxel entero.
#[derive(Clone, Copy)]
struct Grid(f32);

impl Grid {
    fn of(spec: &TextSpec) -> Self {
        Self(spec.density.filter(|d| *d > 0.0).unwrap_or(1.0))
    }

    fn fit(self, v: f32, round: impl Fn(f32) -> f32) -> f32 {
        round(v * self.0) / self.0
    }

    /// El primer margen desde `v` px que ocupa píxeles enteros, para que lo que hay detrás no caiga entre dos.
    fn margin(self, v: u32) -> u32 {
        let whole = |v: &u32| (*v as f32 * self.0).fract().min(1.0 - (*v as f32 * self.0).fract()) < 1e-3;
        (v..v + 8).find(whole).unwrap_or(v)
    }

    /// Una línea base sin su fracción de píxel. Con la salida ampliada, un entero de sus píxeles puede quedarse a un pelo.
    fn cut(self, v: f32) -> f32 {
        if self.0 == 1.0 { v.trunc() } else { self.fit(v, |v| (v + 0.01).trunc()) }
    }
}

/// Caja de una línea para una fuente: cuánto ocupa por encima y por debajo de la línea base, redondeado como Chrome.
fn line_box([ascent, descent, gap]: [f32; 3], line_height: Option<f32>, grid: Grid) -> (f32, f32) {
    let l = line_height.unwrap_or(ascent + descent + gap);
    // Las medidas ya no son enteras si la salida está ampliada: que un error de redondeo no baje un píxel.
    let above = ascent + grid.fit((l - ascent - descent) / 2.0, |v| (v + 1e-3).floor());
    (above, l - above)
}

/// Cuánto engorda la negrita fingida, en partes del tamaño de letra: 1/24 hasta 9 px, 1/32 desde 36 y entre medias, a proporción.
fn bold_extra(size: f32) -> f32 {
    let t = ((size - 9.0) / 27.0).clamp(0.0, 1.0);
    1.0 / 24.0 + (1.0 / 32.0 - 1.0 / 24.0) * t
}

/// Escrituras cuyas letras van unidas: CSS no las separa con `letter-spacing`.
fn is_cursive_script(c: char) -> bool {
    matches!(c as u32,
        0x0600..=0x077F | 0x07C0..=0x07FF | 0x0840..=0x08FF | 0x1800..=0x18AF | 0xA840..=0xA87F | 0xFB50..=0xFDFF | 0xFE70..=0xFEFF
        | 0x10D00..=0x10D3F | 0x11660..=0x1167F | 0x1E900..=0x1E95F)
}

/// Escrituras a cuyas letras no deja sitio el subrayado (`text-decoration-skip-ink: auto`): bajan todas de la línea base.
fn is_cjk(c: char) -> bool {
    matches!(c as u32, 0x1100..=0x11FF | 0x2E80..=0x9FFF | 0xAC00..=0xD7FF | 0xF900..=0xFAFF | 0xFF00..=0xFFEF | 0x20000..=0x3FFFF)
}

fn alignment(spec: &TextSpec) -> Align {
    match spec.text_align.as_deref() {
        Some("left") | Some("start") => Align::Left,
        Some("right") | Some("end") => Align::Right,
        Some("justify") => Align::Justified,
        _ => Align::Center,
    }
}

/// Nombres de una lista CSS de familias.
fn family_names(list: &str) -> Vec<&str> {
    list.split(',').map(|n| n.trim().trim_matches(|c| c == '"' || c == '\'')).filter(|n| !n.is_empty()).collect()
}

fn generic(name: &str) -> Option<Fam> {
    match name.to_ascii_lowercase().as_str() {
        "serif" => Some(Fam::Serif),
        "sans-serif" | "system-ui" => Some(Fam::SansSerif),
        "monospace" => Some(Fam::Monospace),
        _ => None,
    }
}

fn wrapping(breaks: Breaks) -> Wrap {
    match breaks {
        Breaks::WordOrGlyph => Wrap::WordOrGlyph,
        Breaks::Word => Wrap::Word,
        Breaks::Glyph => Wrap::Glyph,
    }
}

/// Funciones OpenType de una lista de etiquetas; las que no tienen cuatro letras no existen.
fn feature_list(tags: &std::collections::BTreeMap<String, u32>) -> Vec<([u8; 4], u32)> {
    tags.iter().filter_map(|(k, v)| Some((k.as_bytes().try_into().ok()?, *v))).collect()
}

/// Sustitutas de una familia en Linux, por orden de preferencia: las mismas que elige Chrome (Liberation tiene las medidas
/// de Arial, Times New Roman y Courier New) y luego las habituales de las distribuciones. En Windows no hace falta.
fn stand_ins(family: &str) -> &'static [&'static str] {
    if cfg!(windows) {
        return &[];
    }
    match family.to_ascii_lowercase().as_str() {
        "sans-serif" | "arial" | "helvetica" => {
            &["Arial", "Liberation Sans", "Arimo", "Noto Sans", "DejaVu Sans", "Open Sans", "Roboto", "Ubuntu", "Cantarell", "Adwaita Sans", "FreeSans"]
        }
        "serif" | "times new roman" | "times" => &["Times New Roman", "Liberation Serif", "Tinos", "Noto Serif", "DejaVu Serif", "FreeSerif"],
        "monospace" | "courier new" | "courier" => {
            &["Courier New", "Liberation Mono", "Cousine", "Noto Sans Mono", "DejaVu Sans Mono", "Ubuntu Mono", "Adwaita Mono", "FreeMono"]
        }
        "system-ui" => &["Noto Sans", "DejaVu Sans", "Ubuntu", "Cantarell", "Adwaita Sans", "Liberation Sans"],
        _ => &[],
    }
}

impl TextRasterizer {
    /// Las fuentes del sistema se buscan una vez por proceso.
    pub fn new() -> Self {
        let (locale, db) = found().clone();
        Self { fonts: FontSystem::new_with_locale_and_db_and_fallback(locale, db, Spare::new()), cache: SwashCache::new(), web: 0, bold: HashSet::new(), spare: HashMap::new(), chains: HashMap::new(), thick: HashMap::new(), scaler: ScaleContext::new() }
    }

    /// Fuentes del proyecto entre las que se elige para una lista CSS, y la lista de las que quedan detrás de ellas; None si la
    /// primera que vale de la lista es una instalada.
    fn web_faces(&mut self, list: Option<&str>, weight: Option<u16>, italic: bool) -> Option<(Vec<(fonts::Pick, Fam)>, String)> {
        let list = list.filter(|_| fonts::any())?;
        let mut picks = vec![];
        let names = family_names(list);
        let mut rest = None;
        for (i, name) in names.iter().enumerate() {
            match fonts::pick(name, weight.unwrap_or(600), italic) {
                Some(faces) => picks.extend(faces),
                None if picks.is_empty() && self.usable(name) => return None,
                None if self.usable(name) => {
                    rest = Some(names[i..].join(","));
                    break;
                }
                None => {}
            }
        }
        if picks.is_empty() {
            return None;
        }
        let picks: Vec<_> = picks.into_iter().map(|p| { let name = fonts::alias(&p); (p, Fam::Name(name)) }).collect();
        for (info, bold) in fonts::missing(self.web) {
            let id = self.fonts.db_mut().push_face_info(info);
            self.web += 1;
            if bold {
                self.bold.insert(id);
            }
        }
        Some((picks, rest.unwrap_or("sans-serif".into())))
    }

    /// Las fuentes instaladas de una lista CSS, en orden: la primera es la de `face`.
    fn chain(&mut self, list: &str, weight: u16, italic: bool) -> Arc<[Link]> {
        let key = (list.to_string(), weight, italic);
        if let Some(chain) = self.chains.get(&key) {
            return chain.clone();
        }
        let mut faces = vec![self.face(Some(list), Some(weight), italic)];
        for name in family_names(list).into_iter().filter(|n| self.usable(n)) {
            let face = self.face(Some(name), Some(weight), italic);
            if !faces.contains(&face) {
                faces.push(face);
            }
        }
        let link = |(fam, weight): (Fam, Weight)| Link { id: self.id_of(&fam, weight, italic), fam, weight };
        let chain: Arc<[Link]> = faces.into_iter().map(link).collect();
        self.chains.insert(key, chain.clone());
        chain
    }

    /// Si una fuente instalada tiene esos caracteres.
    fn covers(&mut self, link: &Link, chars: &[char]) -> bool {
        let font = link.id.and_then(|id| self.fonts.get_font(id, link.weight));
        font.is_some_and(|f| chars.iter().all(|c| f.as_swash().charmap().map(*c) != 0))
    }

    /// La fuente de reserva de Chrome para esos caracteres, ya en la base de fuentes con un nombre solo suyo. None sin fontconfig.
    /// `used`: las que ya han salido en este trozo de texto, que van antes que otra nueva.
    fn spare(&mut self, chars: &[char], lang: &str, weight: u16, used: &mut Vec<&'static fontconfig::Face>) -> Option<(Fam, Weight)> {
        let face = match used.iter().find(|f| f.covers(chars)) {
            Some(face) => *face,
            None => {
                used.push(fontconfig::covering(chars, lang)?);
                used[used.len() - 1]
            }
        };
        let bold = weight >= 600 && !face.bold && !face.color;
        let name = format!("{}s{}{}", fonts::OWN, face.id, if bold { "b" } else { "" });
        if let Some(weight) = self.spare.get(&name) {
            return Some((Fam::Name(name), *weight));
        }
        let db = self.fonts.db_mut();
        let same = |f: &&fontdb::FaceInfo| face.is(f) && !f.families[0].0.starts_with(fonts::OWN);
        let mut info = db.faces().find(same).cloned();
        if info.is_none() {
            // Está fuera de las carpetas que mira fontdb.
            db.load_font_source(fontdb::Source::File(face.file.clone().into()));
            info = db.faces().find(same).cloned();
        }
        let mut info = info?;
        let english = fontdb::Language::English_UnitedStates;
        info.families = vec![(name.clone(), english), (fonts::OWN.into(), english)];
        let weight = info.weight;
        let id = db.push_face_info(info);
        if bold {
            self.bold.insert(id);
        }
        self.spare.insert(name.clone(), weight);
        Some((Fam::Name(name), weight))
    }

    /// Reparte un texto entre las fuentes de su lista, letra a letra: cada una va con la primera del proyecto que la tiene. Con `lang`
    /// (los textos con medidas de CSS), como Chrome: cuentan también las instaladas y, si no la tiene ninguna, la que elige fontconfig
    /// para ese idioma; sin él, de eso se encarga cosmic-text, que en negrita prefiere una negrita de verdad. Un emoji sale siempre en
    /// color. Vacío si todo sale en la de `face`.
    fn split_faces(&mut self, text: &str, font: Option<&str>, weight: Option<u16>, italic: bool, lang: Option<&str>) -> Vec<FaceSpan> {
        let lang = lang.filter(|_| fontconfig::ready());
        let web = self.web_faces(font, weight, italic);
        let own = web.is_some();
        let (picks, rest) = web.unwrap_or_else(|| (vec![], font.unwrap_or("Segoe UI").into()));
        let wanted = weight.unwrap_or(600);
        let chain = self.chain(&rest, wanted, italic);
        let mut out: Vec<FaceSpan> = vec![];
        let mut now: Option<(Fam, Weight)> = None; // la del trozo anterior
        let (mut script, mut used) = (Script::Common, vec![]);
        for emoji::Cluster { range, emoji } in emoji::clusters(text) {
            let chars: Vec<char> = text[range.clone()].chars().filter(|c| !emoji::is_hidden(*c)).collect();
            // Las de reserva se comparten mientras no cambie la escritura.
            let own_script = chars.first().map_or(Script::Common, |c| c.script());
            if !matches!(own_script, Script::Common | Script::Inherited) && own_script != script {
                script = own_script;
                used.clear();
            }
            // Los saltos y lo que no se ve siguen con la fuente de lo anterior. Los espacios, si no manda Chrome, también.
            let blank = chars.is_empty() || (lang.is_none() && chars[0].is_whitespace());
            let face = match now.clone().filter(|_| blank) {
                Some(face) => face,
                None => self.face_for(&chars, emoji && fontconfig::ready(), &picks, &chain, wanted, (lang, &mut used)),
            };
            match out.last_mut() {
                Some(span) if now.as_ref() == Some(&face) => span.0.end = range.end,
                _ => out.push((range, face.0.clone(), face.1)),
            }
            now = Some(face);
        }
        // Un texto normal no se trocea: toma el camino de siempre.
        if !own && out.iter().all(|(_, fam, w)| *fam == chain[0].fam && *w == chain[0].weight) {
            out.clear();
        }
        out
    }

    /// La fuente de un trozo que no se puede partir. `picks`: las del proyecto; `chain`: las instaladas.
    fn face_for(&mut self, chars: &[char], emoji: bool, picks: &[(fonts::Pick, Fam)], chain: &[Link], weight: u16, (lang, used): (Option<&str>, &mut Vec<&'static fontconfig::Face>)) -> (Fam, Weight) {
        let base = &chars[..chars.len().min(1)];
        let web = |chars: &[char]| picks.iter().find(|(p, _)| chars.iter().all(|c| p.covers(*c)) && (!emoji || p.color())).map(|(p, f)| (f.clone(), Weight(p.weight)));
        if let Some(face) = web(chars) {
            return face;
        }
        // Un emoji sale en color aunque otra fuente de la lista tenga su dibujo en blanco y negro.
        if let Some(face) = emoji.then(|| self.spare(base, fontconfig::EMOJI, weight, &mut vec![])).flatten() {
            return face;
        }
        let of = |l: &Link| (l.fam.clone(), l.weight);
        if chars.is_empty() || self.covers(&chain[0], chars) {
            return of(&chain[0]);
        }
        let Some(lang) = lang else { return web(base).unwrap_or_else(|| of(&chain[0])) };
        // Si ninguna tiene la letra con todas sus marcas, la que tenga la letra.
        for part in [chars, base] {
            if let Some(face) = web(part) {
                return face;
            }
            if let Some(link) = chain.iter().find(|l| self.covers(l, part)) {
                return of(link);
            }
            if let Some(face) = self.spare(part, lang, weight, used) {
                return face;
            }
        }
        of(&chain[0])
    }

    /// Peso que hay que pedir a cosmic-text para no salir de `family`: el exacto si existe; si no, el más cercano de esa
    /// familia (una fuente variable como Bahnschrift solo registra su cara por defecto). Sin esto, un peso inexistente
    /// hace que cosmic-text cambie de familia (Bahnschrift 600 -> Segoe UI Semibold). Como en CSS, manda la inclinación:
    /// solo cuentan las caras cursivas (o las rectas) si la familia tiene alguna.
    fn nearest_weight(&self, family: &str, wanted: u16, italic: bool) -> u16 {
        let faces: Vec<_> = self.fonts.db().faces().filter(|f| f.families.iter().any(|(n, _)| n.eq_ignore_ascii_case(family))).collect();
        let slanted = |f: &&&fontdb::FaceInfo| (f.style != Style::Normal) == italic;
        let any = !faces.iter().any(|f| slanted(&f));
        let weights: Vec<u16> = faces.iter().filter(|f| any || slanted(f)).map(|f| f.weight.0).collect();
        match weights.as_slice() {
            [] => wanted,
            w if w.contains(&wanted) => wanted,
            w => *w.iter().min_by_key(|x| (**x as i32 - wanted as i32).abs()).unwrap(),
        }
    }

    /// Si una familia da una fuente por sí misma: genérica, instalada o con sustituta.
    fn usable(&self, name: &str) -> bool {
        generic(name).is_some() || self.installed(name) || self.stand_in(name).is_some()
    }

    fn installed(&self, family: &str) -> bool {
        self.fonts.db().faces().any(|f| f.families.iter().any(|(n, _)| n.eq_ignore_ascii_case(family)))
    }

    /// Fuente de Linux que ocupa el lugar de una familia genérica o de Windows que no está (ver `stand_ins`).
    fn stand_in(&self, family: &str) -> Option<Fam> {
        stand_ins(family).iter().find(|n| self.installed(n)).map(|n| Fam::Name(n.to_string()))
    }

    /// Primera familia instalada de una lista CSS, o la que la sustituye; si no hay ninguna, la sans-serif del sistema.
    fn resolve_family(&self, list: &str) -> Fam {
        let names = family_names(list);
        for n in &names {
            let generic = generic(n);
            if generic.is_none() && self.installed(n) {
                return Fam::Name(n.to_string());
            }
            if let Some(f) = self.stand_in(n).or(generic) {
                return f;
            }
        }
        // Una familia que no existe no puede llegar a cosmic-text: buscaría cada carácter por su cuenta y en Linux saca
        // los espacios de la fuente de emojis.
        self.stand_in("sans-serif").unwrap_or_else(|| Fam::Name(names.first().unwrap_or(&"Segoe UI").to_string()))
    }

    /// La fuente con que sale una lista CSS si no es ninguna de las que pide por su nombre; null si sale una de ellas, la que la
    /// sustituye en este sistema, o si no pide ninguna concreta.
    fn stand_for(&self, list: &str) -> Option<String> {
        let mut asked = false;
        for n in family_names(list) {
            let lower = n.to_ascii_lowercase();
            if generic(n).is_some() || lower.starts_with("ui-") {
                break;
            }
            if fonts::has(n) || self.installed(n) || self.stand_in(n).is_some() {
                return None;
            }
            asked |= !matches!(lower.as_str(), "-apple-system" | "blinkmacsystemfont" | "segoe ui");
        }
        let used = match self.resolve_family(list) {
            Fam::Name(n) => n,
            Fam::Serif => "serif".into(),
            Fam::SansSerif => "sans-serif".into(),
            Fam::Monospace => "monospace".into(),
        };
        asked.then_some(used)
    }

    /// Familia y peso con los que se pide un texto a cosmic-text.
    fn face(&self, font: Option<&str>, weight: Option<u16>, italic: bool) -> (Fam, Weight) {
        let fam = self.resolve_family(font.unwrap_or("Segoe UI"));
        let wanted = weight.unwrap_or(600);
        let weight = match &fam {
            Fam::Name(n) => self.nearest_weight(n, wanted, italic),
            _ => wanted,
        };
        (fam, Weight(weight))
    }

    /// Buffer con el texto colocado (ancho natural o partido en `max_width`, con la alineación pedida) y el ancho de su caja.
    fn layout(&mut self, spec: &TextSpec, line_h: f32) -> (Buffer, f32) {
        let faces = self.split_faces(&spec.text, spec.font.as_deref(), spec.weight, false, None);
        let (fam, weight) = self.face(spec.font.as_deref(), spec.weight, false);
        let attrs = Attrs::new().family(fam.family()).weight(weight);
        let align = alignment(spec);
        let mut buf = Buffer::new(&mut self.fonts, Metrics::new(spec.font_size, line_h));
        buf.set_wrap(&mut self.fonts, wrapping(spec.wrap));
        let put = |buf: &mut Buffer, fonts: &mut FontSystem, align: Option<Align>| match faces.as_slice() {
            [] => buf.set_text(fonts, &spec.text, &attrs, Shaping::Advanced, align),
            _ => {
                let spans = faces.iter().map(|(r, fam, weight)| (&spec.text[r.clone()], Attrs::new().family(fam.family()).weight(*weight)));
                // cosmic-text no apunta los trozos iguales a los atributos por defecto y les da la fuente del vecino: que no haya.
                buf.set_rich_text(fonts, spans, &attrs.clone().metadata(1), Shaping::Advanced, align);
            }
        };
        buf.set_size(&mut self.fonts, None, None);
        put(&mut buf, &mut self.fonts, None);
        buf.shape_until_scroll(&mut self.fonts, false);
        let natural = buf.layout_runs().map(|r| r.line_w).fold(0.0f32, f32::max);
        match spec.max_width {
            Some(m) if natural > m => {
                buf.set_size(&mut self.fonts, Some(m), None);
                put(&mut buf, &mut self.fonts, Some(align));
                buf.shape_until_scroll(&mut self.fonts, false);
                (buf, m)
            }
            // Varias líneas por saltos explícitos y textAlign pedido: se alinean entre sí en el ancho de la más larga
            // (sin textAlign se quedan a la izquierda, como antes).
            _ if spec.text_align.is_some() && align != Align::Left && buf.layout_runs().count() > 1 => {
                buf.set_size(&mut self.fonts, Some(natural + 0.01), None);
                put(&mut buf, &mut self.fonts, Some(align));
                buf.shape_until_scroll(&mut self.fonts, false);
                (buf, natural)
            }
            _ => (buf, natural),
        }
    }

    fn line_height(spec: &TextSpec) -> f32 {
        spec.line_height.unwrap_or_else(|| (spec.font_size * if spec.max_width.is_some() { 1.3 } else { 1.6 }).ceil())
    }

    /// Lo que no sabe pintar el camino de siempre (`layout`), que se conserva tal cual para no mover los textos existentes.
    fn is_styled(spec: &TextSpec) -> bool {
        spec.italic
            || spec.letter_spacing != 0.0
            || spec.normal_line_height
            || !spec.spans.is_empty()
            || !spec.decorations.is_empty()
            || spec.stroke.is_some()
            || !spec.features.is_empty()
            || spec.word_spacing != 0.0
            || spec.indent != 0.0
            || spec.max_lines.is_some()
            || spec.ellipsis
            || spec.balance
            || spec.text_align.as_deref() == Some("justify")
    }

    /// Ascendente, descendente e interlineado de una fuente en px, redondeados uno a uno como Chrome.
    fn font_metrics(&mut self, id: Option<fontdb::ID>, weight: Weight, size: f32, grid: Grid) -> [f32; 3] {
        match id.and_then(|id| self.fonts.get_font(id, weight)) {
            Some(f) => {
                let m = f.metrics();
                let exact = [m.ascent, -m.descent, m.leading].map(|v| v / f32::from(m.units_per_em) * size * grid.0);
                let [mut ascent, mut descent, gap] = exact.map(f32::round);
                // Con la salida ampliada, Chrome no deja que redondear recorte por abajo: sube un píxel la línea base.
                if grid.0 > 1.0 && descent < exact[1] && ascent >= 1.0 {
                    (ascent, descent) = (ascent - 1.0, descent + 1.0);
                }
                [ascent, descent, gap].map(|v| v / grid.0)
            }
            None => [size, (size * 0.2).round(), 0.0],
        }
    }

    /// Fuente de la que salen las medidas de una lista CSS: la que tiene el espacio, como en Chrome.
    fn own_font(&mut self, font: Option<&str>, weight: Option<u16>, italic: bool) -> (Fam, Weight, Option<fontdb::ID>) {
        let (fam, weight) = match self.split_faces(" ", font, weight, italic, None).pop() {
            Some((_, fam, weight)) => (fam, weight),
            None => self.face(font, weight, italic),
        };
        let id = self.id_of(&fam, weight, italic);
        (fam, weight, id)
    }

    fn id_of(&self, fam: &Fam, weight: Weight, italic: bool) -> Option<fontdb::ID> {
        let style = if italic { Style::Italic } else { Style::Normal };
        self.fonts.db().query(&fontdb::Query { families: &[fam.family()], weight, stretch: fontdb::Stretch::Normal, style })
    }

    /// Estilo de un tramo; sin tramo, el del texto base.
    fn run(&mut self, spec: &TextSpec, span: Option<&TextSpan>, color: [f32; 4]) -> Run {
        let pick = |v: Option<f32>, base: f32| v.unwrap_or(base);
        let size = pick(span.and_then(|s| s.font_size), spec.font_size);
        let italic = span.and_then(|s| s.italic).unwrap_or(spec.italic);
        let font = span.and_then(|s| s.font.as_deref()).or(spec.font.as_deref());
        let wanted = span.and_then(|s| s.weight).or(spec.weight);
        let (fam, weight, id) = self.own_font(font, wanted, italic);
        let grid = Grid::of(spec);
        let metrics = self.font_metrics(id, weight, size, grid);
        // Las líneas del texto siguen a su letra y a su color, también debajo de un tramo distinto.
        let own = span.map_or(&[][..], |s| &s.decorations);
        let from_text = spec.decorations.iter().map(|d| (d, spec.font_size, color));
        let mut color = span.and_then(|s| s.color.as_deref()).map_or(color, hex_color);
        color[3] *= pick(span.and_then(|s| s.opacity), 1.0);
        let rules = from_text.chain(own.iter().map(|d| (d, size, color))).map(|(d, size, color)| self.rule(d, id, weight, size, color, grid)).collect();
        let line_height = match span.map_or(spec.line_height, |s| s.line_height) {
            Some(l) => Some(l),
            None if spec.normal_line_height => None,
            // Sin altura propia se hereda la del texto; la de por defecto es un factor, así que va con el tamaño del tramo.
            None => Some(spec.line_height.unwrap_or_else(|| Self::line_height(&TextSpec { font_size: size, ..spec.clone() }))),
        };
        let stroke = span.and_then(|s| s.stroke.as_ref()).or(spec.stroke.as_ref()).filter(|s| s.width > 0.0).map(|s| (s.width, hex_color(&s.color), s.under));
        Run {
            fam,
            weight,
            italic,
            size,
            letter_spacing: pick(span.and_then(|s| s.letter_spacing), spec.letter_spacing),
            color,
            line_height,
            metrics,
            hole: span.and_then(|s| s.hole),
            pad: span.and_then(|s| s.pad),
            rules,
            stroke,
            features: feature_list(span.and_then(|s| s.features.as_ref()).unwrap_or(&spec.features)),
            word_spacing: pick(span.and_then(|s| s.word_spacing), spec.word_spacing),
            rise: span.map_or(0.0, |s| s.rise),
        }
    }

    /// Medidas de una línea de `text-decoration` como las de Chrome: el grosor por defecto es un décimo del tamaño de letra.
    fn rule(&mut self, d: &Decoration, font: Option<fontdb::ID>, weight: Weight, size: f32, color: [f32; 4], grid: Grid) -> Rule {
        let size = d.font_size.unwrap_or(size);
        // En píxeles de la salida, y al final en px.
        let ascent = self.font_metrics(font, weight, size, grid)[0] * grid.0;
        let wide = d.thickness.unwrap_or(size / 10.0) * grid.0;
        let height = if d.thickness.is_some() { wide.round() } else { wide.floor() }.max(1.0);
        let top = match d.line {
            Line::Underline => d.offset.map_or((wide / 2.0).ceil().max(1.0), |v| (v * grid.0).round()),
            Line::Overline => -ascent - height,
            Line::LineThrough => (-ascent / 3.0 - wide / 2.0 + 0.5).floor(),
        };
        Rule { line: d.line, color: d.color.as_deref().map_or(color, hex_color), top: top / grid.0, height: height / grid.0, gap: wide.min(13.0) / grid.0 }
    }

    /// Da forma a una línea (sin saltos) cuyos trozos de bytes llevan el estilo `runs[i]`. `ends`: si el tramo empieza y si
    /// acaba en este trozo. `faces`: los trozos que van con otra fuente que la de su tramo. `indent`: sangría delante de su primera
    /// letra.
    fn shape(&mut self, line: &str, parts: &[Part], faces: &[(FaceSpan, usize)], runs: &[Run], indent: f32) -> ShapeLine {
        let attrs = |i: usize| {
            let r = &runs[i];
            let mut features = FontFeatures::new();
            if r.letter_spacing != 0.0 {
                // Como en CSS: letras separadas no forman ligaduras.
                for tag in [b"liga", b"clig", b"dlig", b"hlig", b"calt"] {
                    features.disable(FeatureTag::new(tag));
                }
            }
            for (tag, value) in &r.features {
                features.set(FeatureTag::new(tag), *value);
            }
            let style = if r.italic { Style::Italic } else { Style::Normal };
            Attrs::new().family(r.fam.family()).weight(r.weight).style(style).metrics(Metrics::new(r.size, r.size)).metadata(i).font_features(features)
        };
        let mut list = AttrsList::new(&attrs(0));
        for (range, i, _) in parts {
            list.add_span(range.clone(), &attrs(*i));
        }
        for ((range, fam, weight), i) in faces {
            list.add_span(range.clone(), &attrs(*i).family(fam.family()).weight(*weight));
        }
        let mut shape = ShapeLine::new(&mut self.fonts, line, &list, Shaping::Advanced, 8);
        // El espacio se suma aquí y no con Attrs::letter_spacing, que lo repetiría en cada acento de una misma letra.
        for word in shape.spans.iter_mut().flat_map(|s| &mut s.words) {
            for k in 0..word.glyphs.len() {
                let start = word.glyphs[k].start;
                let last_of_cluster = word.glyphs.get(k + 1).is_none_or(|n| n.start != start);
                let r = &runs[word.glyphs[k].metadata];
                if let Some([w, ..]) = r.hole {
                    // El carácter que hace de hueco mide lo que la caja, sea cual sea la fuente que lo tenga.
                    word.glyphs[k].x_advance = if last_of_cluster { w / r.size } else { 0.0 };
                } else if last_of_cluster && !line[start..].starts_with(is_cursive_script) {
                    word.glyphs[k].x_advance += r.letter_spacing / r.size;
                }
                if r.word_spacing != 0.0 && line[start..].starts_with([' ', '\u{a0}']) {
                    word.glyphs[k].x_advance += r.word_spacing / r.size;
                }
                if indent != 0.0 && start == 0 && (k == 0 || word.glyphs[k - 1].start != start) {
                    word.glyphs[k].x_offset += indent / r.size;
                    word.glyphs[k].x_advance += indent / r.size;
                }
                let Some([left, right]) = r.pad else { continue };
                let (end, i) = (word.glyphs[k].end, word.glyphs[k].metadata);
                let Some((range, _, [first, last])) = parts.iter().find(|(r, j, _)| *j == i && r.contains(&start)) else { continue };
                if *first && start == range.start && (k == 0 || word.glyphs[k - 1].start != start) {
                    word.glyphs[k].x_offset += left / r.size;
                    word.glyphs[k].x_advance += left / r.size;
                }
                if *last && end == range.end && last_of_cluster {
                    word.glyphs[k].x_advance += right / r.size;
                }
            }
        }
        shape
    }

    /// Coloca un texto con cursiva, espaciado o tramos. Cada línea mide lo que su contenido más alto, como en CSS.
    fn layout_styled(&mut self, spec: &TextSpec, color: [f32; 4]) -> Styled {
        let grid = Grid::of(spec);
        let mut runs = vec![self.run(spec, None, color)];
        let mut text = String::new();
        let mut parts = vec![];
        let mut add = |s: &str, i: usize| {
            let start = text.len();
            text.push_str(&s.replace("\r\n", "\n"));
            parts.push((start..text.len(), i));
        };
        if spec.spans.is_empty() {
            add(&spec.text, 0);
        }
        for (i, s) in spec.spans.iter().enumerate() {
            add(&s.text, i + 1);
            runs.push(self.run(spec, Some(s), color));
        }

        let lang = |own: Option<&str>| spec.normal_line_height.then(|| own.or(spec.lang.as_deref()).unwrap_or("en").to_string());
        let mut faces: Vec<(FaceSpan, usize)> = vec![];
        for (range, i) in &parts {
            let span = i.checked_sub(1).map(|i| &spec.spans[i]);
            let font = span.and_then(|s| s.font.as_deref()).or(spec.font.as_deref());
            let wanted = span.and_then(|s| s.weight).or(spec.weight);
            let split = self.split_faces(&text[range.clone()], font, wanted, runs[*i].italic, lang(span.and_then(|s| s.lang.as_deref())).as_deref());
            faces.extend(split.into_iter().map(|(r, fam, w)| ((r.start + range.start..r.end + range.start, fam, w), *i)));
        }

        let mut paragraphs = vec![];
        let mut at = 0;
        // Todos los separadores de párrafo de Unicode: ShapeLine solo admite un párrafo.
        for line in text.split(['\n', '\r', '\u{1c}', '\u{1d}', '\u{1e}', '\u{85}', '\u{2029}']) {
            let end = at + line.len();
            let clip = |r: &std::ops::Range<usize>| r.start.clamp(at, end) - at..r.end.clamp(at, end) - at;
            let inside: Vec<Part> = parts.iter().map(|(r, i)| (clip(r), *i, [r.start >= at, r.end <= end])).filter(|(r, ..)| !r.is_empty()).collect();
            let faces: Vec<_> = faces.iter().map(|((r, fam, w), i)| ((clip(r), fam.clone(), *w), *i)).filter(|((r, ..), _)| !r.is_empty()).collect();
            let shape = self.shape(line, &inside, &faces, &runs, if at == 0 { spec.indent } else { 0.0 });
            paragraphs.push(Paragraph { shape, text: line.into(), parts: inside, faces });
            at = end + text[end..].chars().next().map_or(0, char::len_utf8);
        }

        let wrap = if spec.ellipsis && spec.max_lines.is_none() { Wrap::None } else { wrapping(spec.wrap) };
        let place = |width: Option<f32>, align: Option<Align>| -> Vec<(LayoutLine, usize)> {
            let lines = |p: &Paragraph| p.shape.layout(spec.font_size, width, wrap, align, None, Hinting::default());
            paragraphs.iter().enumerate().flat_map(|(i, p)| lines(p).into_iter().map(move |l| (l, i))).collect()
        };
        let widest = |lines: &[(LayoutLine, usize)]| lines.iter().map(|(l, _)| l.w).fold(0.0f32, f32::max);
        let align = alignment(spec);
        let mut lines = place(None, None);
        let mut box_w = widest(&lines);
        match spec.max_width {
            Some(m) if box_w > m => {
                lines = place(Some(m), Some(align));
                box_w = m;
                if spec.balance && (2..=6).contains(&lines.len()) {
                    lines = balanced(&place, lines.len(), m, align);
                }
            }
            _ if spec.text_align.is_some() && align != Align::Left && lines.len() > 1 => lines = place(Some(box_w + 0.01), Some(align)),
            _ => {}
        }
        // Lo que no cabe: las líneas de más y, sin partir, las que se salen.
        let total = lines.len();
        let dots = if spec.ellipsis || spec.max_lines.is_some() { self.split_faces("\u{2026}", spec.font.as_deref(), spec.weight, spec.italic, lang(None).as_deref()) } else { vec![] };
        let limit = spec.max_lines.map_or(total, |m| m.max(1));
        let mut lines: Vec<(LayoutLine, Rc<str>)> = lines
            .into_iter()
            .take(limit)
            .enumerate()
            .map(|(n, (line, i))| {
                let more = n + 1 == limit && total > limit;
                if more || (spec.ellipsis && spec.max_width.is_some_and(|m| line.w > m + 0.01)) {
                    let indent = if i == 0 { spec.indent } else { 0.0 };
                    return self.ellipsis(&paragraphs[i], &line, &runs, (spec.font_size, indent, &dots), (box_w, if more { align } else { Align::Left }), more);
                }
                (line, paragraphs[i].text.clone())
            })
            .collect();
        let width = lines.iter().map(|(l, _)| l.w).fold(0.0f32, f32::max);
        for (line, _) in &mut lines {
            if let Some((shift, _)) = spill(&line.glyphs, line.w, box_w, align) {
                line.glyphs.iter_mut().for_each(|g| g.x += shift);
            }
        }

        let mut y = 0.0;
        let lines = lines
            .into_iter()
            .map(|(line, text)| {
                let mut boxes = vec![line_box(runs[0].metrics, runs[0].line_height, grid)];
                let mut seen = vec![];
                for g in &line.glyphs {
                    if seen.contains(&(g.metadata, g.font_id)) {
                        continue;
                    }
                    seen.push((g.metadata, g.font_id));
                    let r = &runs[g.metadata];
                    if let Some([_, h, baseline]) = r.hole {
                        boxes.push((baseline, h - baseline));
                        continue;
                    }
                    let raised = |(above, below): (f32, f32)| (above + r.rise, below - r.rise);
                    boxes.push(raised(line_box(r.metrics, r.line_height, grid)));
                    if r.line_height.is_none() {
                        // `normal` cuenta también las fuentes de reserva que se usan de verdad.
                        boxes.push(raised(line_box(self.font_metrics(Some(g.font_id), r.weight, r.size, grid), None, grid)));
                    }
                }
                let above = boxes.iter().map(|b| b.0).fold(f32::MIN, f32::max);
                let below = boxes.iter().map(|b| b.1).fold(f32::MIN, f32::max);
                let base = y + above;
                y = base + below;
                let base = spec.snap.map_or(base, |from| {
                    y = grid.fit(y, |y| (y * 64.0 + 0.01).floor() / 64.0); // Chrome cuenta en 1/64 de píxel
                    grid.fit(base + from, f32::round)
                });
                Row { line, base, text }
            })
            .collect();
        Styled { runs, lines, width, box_w, height: y }
    }

    /// Una línea que no cabe, o tras la que hay más texto (`more`), recortada para que quepan en ella unos puntos suspensivos con la
    /// letra del texto. `font`: tamaño, sangría y la fuente del proyecto que tiene los puntos; `fit`: ancho de la caja y alineación.
    fn ellipsis(&mut self, p: &Paragraph, line: &LayoutLine, runs: &[Run], font: (f32, f32, &[FaceSpan]), fit: (f32, Align), more: bool) -> (LayoutLine, Rc<str>) {
        let start = line.glyphs.iter().map(|g| g.start).min().unwrap_or(0);
        let end = line.glyphs.iter().map(|g| g.end).max().unwrap_or(start);
        let end = if more { start + p.text[start..end].trim_end().len() } else { end };
        let mut cuts: Vec<usize> = line.glyphs.iter().map(|g| g.end).filter(|e| *e < end).chain([start, end]).collect();
        cuts.sort_unstable();
        cuts.dedup();
        let mut cut = |e: usize| {
            let text = format!("{}\u{2026}", &p.text[start..e]);
            let inside = p.parts.iter().filter(|(r, ..)| r.start < e && r.end > start);
            let mut parts: Vec<Part> = inside.map(|(r, i, [first, last])| (r.start.max(start) - start..r.end.min(e) - start, *i, [*first && r.start >= start, *last && r.end <= e])).collect();
            let end = e - start;
            parts.push((end..text.len(), 0, [true, true]));
            let inside = p.faces.iter().filter(|((r, ..), _)| r.start < e && r.end > start);
            let mut faces: Vec<_> = inside.map(|((r, fam, w), i)| ((r.start.max(start) - start..r.end.min(e) - start, fam.clone(), *w), *i)).collect();
            faces.extend(font.2.iter().map(|(r, fam, w)| ((r.start + end..r.end + end, fam.clone(), *w), 0)));
            let shape = self.shape(&text, &parts, &faces, runs, if start == 0 { font.1 } else { 0.0 });
            let line = shape.layout(font.0, Some(fit.0), Wrap::None, Some(fit.1), None, Hinting::default()).swap_remove(0);
            (line, Rc::<str>::from(text))
        };
        // El corte más largo que cabe.
        let (mut lo, mut hi) = (0, cuts.len());
        while hi - lo > 1 {
            let mid = (lo + hi) / 2;
            if cut(cuts[mid]).0.w <= fit.0 + 0.01 {
                lo = mid;
            } else {
                hi = mid;
            }
        }
        cut(cuts[lo])
    }

    pub fn measure(&mut self, spec: &TextSpec) -> Measure {
        if Self::is_styled(spec) {
            let s = self.layout_styled(spec, [1.0; 4]);
            let normal_line_height = s.runs[0].metrics.iter().sum();
            let place = |i: usize, baseline: f32| s.lines.iter().find_map(|r| r.line.glyphs.iter().find(|g| g.metadata == i).map(|g| [g.x, r.base - baseline]));
            let holes = s.runs.iter().enumerate().filter_map(|(i, r)| r.hole.map(|[_, _, b]| place(i, b))).collect();
            let mut parts = vec![];
            for row in &s.lines {
                for (i, r) in s.runs.iter().enumerate().filter(|(_, r)| r.pad.is_some()) {
                    let own = || row.visible().iter().filter(|g| g.metadata == i);
                    if let (Some(x0), Some(x1)) = (own().map(|g| g.x).reduce(f32::min), own().map(|g| g.x + g.w).reduce(f32::max)) {
                        parts.push([i as f32 - 1.0, x0, x1, row.base - r.rise, r.metrics[0], r.metrics[1]]);
                    }
                }
            }
            return Measure { width: s.width, lines: s.lines.len() as u32, normal_line_height, height: s.height, baseline: s.lines.last().map(|r| r.base), holes, parts };
        }
        let (buf, _) = self.layout(spec, Self::line_height(spec));
        let width = buf.layout_runs().map(|r| r.line_w).fold(0.0f32, f32::max);
        let lines = buf.layout_runs().count().max(1) as u32;
        let weight = Weight(spec.weight.unwrap_or(600));
        let first = buf.layout_runs().find_map(|r| r.glyphs.first().map(|g| g.font_id));
        let normal_line_height = first
            .and_then(|id| self.fonts.get_font(id, weight))
            .map(|f| {
                let m = f.metrics();
                (m.ascent - m.descent + m.leading) / f32::from(m.units_per_em) * spec.font_size
            })
            .unwrap_or(spec.font_size * 1.2);
        Measure { width, lines, normal_line_height, height: lines as f32 * Self::line_height(spec), baseline: None, holes: vec![], parts: vec![] }
    }

    #[cfg(test)]
    pub fn raster(&mut self, text: &str, size: f32, color: [f32; 4], weight: u16, max_width: Option<f32>) -> TextImage {
        self.raster_with(text, size, color, weight, max_width, None)
    }

    /// Como `raster`, con otra familia tipográfica (si no existe, cosmic-text usa una de reserva).
    #[cfg(test)]
    pub fn raster_with(&mut self, text: &str, size: f32, color: [f32; 4], weight: u16, max_width: Option<f32>, family: Option<&str>) -> TextImage {
        let spec = TextSpec { text: text.into(), font_size: size, weight: Some(weight), max_width, font: family.map(Into::into), ..Default::default() };
        self.paint(&spec, color, &|_| 1.0).0
    }

    /// Rasteriza un texto del layout con su color.
    #[cfg(test)]
    pub fn raster_spec(&mut self, spec: &TextSpec) -> TextImage {
        self.raster_at(spec, 1.0)
    }

    /// El mismo raster `k` veces más grande: cada glifo se dibuja a ese tamaño donde ya estaba (no se vuelve a repartir el
    /// texto en líneas), así que ocupa lo mismo que el normal ampliado y se ve nítido. `bleed` sigue en px sin ampliar.
    #[cfg(test)]
    pub fn raster_at(&mut self, spec: &TextSpec, k: f32) -> TextImage {
        self.raster_by(spec, &|_| k).0
    }

    /// El mismo, ampliado lo que diga `scale` del tamaño normal: también devuelve ese tamaño y la ampliación.
    pub fn raster_by(&mut self, spec: &TextSpec, scale: &dyn Fn([u32; 2]) -> f32) -> (TextImage, [u32; 2], f32) {
        self.paint(spec, hex_color(&spec.color), scale)
    }

    /// Lienzo vacío para una caja de `w` x `h` px con sus márgenes, ampliado `k` veces.
    fn blank(size: [u32; 2], bleed: [u32; 2], k: f32) -> TextImage {
        let [w, h] = size.map(|v| (v as f32 * k).ceil() as u32);
        TextImage { w, h, rgba: vec![0u8; w as usize * h as usize * 4], bleed }
    }

    /// Un glifo de una línea con línea base `base`: con qué clave se pinta y a qué píxel de la imagen va su origen.
    fn place(g: &LayoutGlyph, base: f32, pen: Pen) -> (CacheKey, i32, i32) {
        let (x, y, dx, dy) = if pen.k == 1.0 { (0.0, base, pen.pad[0], pen.pad[1]) } else { (pen.pad[0] as f32 * pen.k, pen.row(base), 0, 0) };
        let at = g.physical((x, y), pen.k);
        (at.cache_key, at.x + dx, at.y + dy)
    }

    /// Dibuja un glifo.
    fn stamp(&mut self, img: &mut TextImage, g: &LayoutGlyph, base: f32, pen: Pen, color: [f32; 4]) {
        let (key, x, y) = Self::place(g, base, pen);
        let ink = rgb(color);
        let silhouette = |c: Color| if pen.flat { Color::rgba(ink.r(), ink.g(), ink.b(), c.a()) } else { c };
        self.pixels(key, ink, |px, py, c| img.blend(x + px, y + py, silhouette(c), color[3]));
    }

    /// Los píxeles de un glifo, desde su origen.
    fn pixels(&mut self, key: CacheKey, ink: Color, mut paint: impl FnMut(i32, i32, Color)) {
        if !self.bold.contains(&key.font_id) {
            return self.cache.with_pixels(&mut self.fonts, key, ink, paint);
        }
        if !self.thick.contains_key(&key) {
            let image = self.thicken(key);
            self.thick.insert(key, image);
        }
        let Some(image) = &self.thick[&key] else { return };
        let p = image.placement;
        for (i, a) in image.data.iter().enumerate().filter(|(_, a)| **a > 0) {
            let (col, row) = (i as i32 % p.width as i32, i as i32 / p.width as i32);
            paint(p.left + col, row - p.top, Color::rgba(ink.r(), ink.g(), ink.b(), *a));
        }
    }

    /// Un glifo con el trazo más gordo, como finge Chrome la negrita de una fuente que no la tiene.
    fn thicken(&mut self, key: CacheKey) -> Option<SwashImage> {
        let font = self.fonts.get_font(key.font_id, key.font_weight)?;
        let size = f32::from_bits(key.font_size_bits);
        let mut scaler = self.scaler.builder(font.as_swash()).size(size).build();
        // swash lo hace crecer hacia arriba y a la derecha; aquí, hacia los cuatro lados por igual.
        let extra = size * bold_extra(size) / 2.0;
        let centered = Transform::translation(-extra, -extra);
        let slant = key.flags.contains(CacheKeyFlags::FAKE_ITALIC);
        let place = if slant { centered.then(&Transform::skew(Angle::from_degrees(14.0), Angle::from_degrees(0.0))) } else { centered };
        Render::new(&[Source::Outline])
            .format(Format::Alpha)
            .offset(Vector::new(key.x_bin.as_float(), key.y_bin.as_float()))
            .embolden(extra)
            .transform(Some(place))
            .render(&mut scaler, key.glyph_id)
    }

    /// Dibuja el trazo del contorno de un glifo (los emojis no tienen). Como en Chrome, las esquinas acaban en punta.
    fn outline(&mut self, img: &mut TextImage, g: &LayoutGlyph, base: f32, pen: Pen, width: f32, color: [f32; 4]) {
        use swash::zeno::Command;
        let (key, x, y) = Self::place(g, base, pen);
        let Some(commands) = self.cache.get_outline_commands(&mut self.fonts, key) else { return };
        // La fracción de píxel de la posición del glifo va en su clave.
        let at = |p: &swash::zeno::Vector| (p.x + key.x_bin.as_float(), -p.y - key.y_bin.as_float());
        let mut path = tiny_skia::PathBuilder::new();
        for c in commands {
            match c {
                Command::MoveTo(p) => path.move_to(at(p).0, at(p).1),
                Command::LineTo(p) => path.line_to(at(p).0, at(p).1),
                Command::QuadTo(c, p) => path.quad_to(at(c).0, at(c).1, at(p).0, at(p).1),
                Command::CurveTo(a, b, p) => path.cubic_to(at(a).0, at(a).1, at(b).0, at(b).1, at(p).0, at(p).1),
                Command::Close => path.close(),
            }
        }
        let Some(path) = path.finish() else { return };
        // Con la negrita fingida el trazo crece lo mismo que la letra.
        let width = width + if self.bold.contains(&g.font_id) { g.font_size * bold_extra(g.font_size) } else { 0.0 };
        let stroke = tiny_skia::Stroke { width: width * pen.k, miter_limit: 4.0, ..Default::default() };
        let (b, m) = (path.bounds(), (2.0 * stroke.width).ceil() + 1.0);
        let (left, top) = ((b.left() - m).floor(), (b.top() - m).floor());
        let Some(mut ink) = tiny_skia::Pixmap::new((b.right() + m - left).ceil() as u32, (b.bottom() + m - top).ceil() as u32) else { return };
        let paint = tiny_skia::Paint { anti_alias: true, ..Default::default() };
        ink.stroke_path(&path, &paint, &stroke, tiny_skia::Transform::from_translate(-left, -top), None);
        let c = rgb(color);
        for (i, px) in ink.pixels().iter().enumerate().filter(|(_, px)| px.alpha() > 0) {
            let (px_x, px_y) = (i as u32 % ink.width(), i as u32 / ink.width());
            img.blend(x + left as i32 + px_x as i32, y + top as i32 + px_y as i32, Color::rgba(c.r(), c.g(), c.b(), px.alpha()), color[3]);
        }
    }

    /// Dibuja las letras de una línea: tramo a tramo, su relleno y su trazo.
    fn letters(&mut self, img: &mut TextImage, row: &Row, runs: &[Run], pen: Pen) {
        for glyphs in row.line.glyphs.chunk_by(|a, b| a.metadata == b.metadata) {
            let r = &runs[glyphs[0].metadata];
            if r.hole.is_some() {
                continue;
            }
            let base = pen.grid.fit(row.base - r.rise, f32::round);
            let draw = |t: &mut Self, img: &mut TextImage, under: bool| {
                if let Some((width, color, _)) = r.stroke.filter(|s| s.2 == under) {
                    glyphs.iter().for_each(|g| t.outline(img, g, base, pen, width, color));
                }
            };
            draw(self, img, true);
            glyphs.iter().for_each(|g| self.stamp(img, g, base, pen, r.color));
            draw(self, img, false);
        }
    }

    /// Principio y final de la tinta de un glifo entre dos filas de la imagen, si la hay.
    fn ink_between(&mut self, g: &LayoutGlyph, base: f32, pen: Pen, rows: std::ops::Range<i32>) -> Option<[f32; 2]> {
        let (key, x, y) = Self::place(g, base, pen);
        let mut span: Option<[f32; 2]> = None;
        self.pixels(key, Color::rgb(0, 0, 0), |px, py, c| {
            if c.a() > 0 && rows.contains(&(y + py)) {
                let (at, a) = ((x + px) as f32, c.a() as f32 / 255.0);
                let [lo, hi] = span.unwrap_or([f32::MAX, f32::MIN]);
                span = Some([lo.min(at + 1.0 - a), hi.max(at + a)]);
            }
        });
        span
    }

    /// Dibuja una línea de `text-decoration` de `x[0]` a `x[1]`. La de debajo y la de encima saltan los trazos que las cruzan.
    fn draw_rule(&mut self, img: &mut TextImage, row: &Row, runs: &[Run], pen: Pen, (rule, x): (Rule, [f32; 2])) {
        let top = pen.row(pen.grid.fit(row.base, f32::round)) + rule.top * pen.k;
        let bottom = top + rule.height * pen.k;
        let [mut from, to] = x.map(|x| (x + pen.pad[0] as f32) * pen.k);
        let mut cuts = vec![];
        if rule.line != Line::LineThrough {
            let skips = |g: &&LayoutGlyph| runs[g.metadata].hole.is_none() && !row.text[g.start..].starts_with(is_cjk);
            for g in row.line.glyphs.iter().filter(skips) {
                cuts.extend(self.ink_between(g, pen.grid.fit(row.base, f32::round), pen, top.floor() as i32..bottom.ceil() as i32));
            }
        }
        cuts.sort_by(|a, b| a[0].total_cmp(&b[0]));
        for [lo, hi] in cuts.into_iter().map(|[lo, hi]| [lo - rule.gap * pen.k, hi + rule.gap * pen.k]) {
            if lo > from {
                img.fill([from, top, lo.min(to), bottom], rule.color);
            }
            from = from.max(hi);
        }
        if to > from {
            img.fill([from, top, to, bottom], rule.color);
        }
    }

    fn paint_styled(&mut self, spec: &TextSpec, color: [f32; 4], scale: &dyn Fn([u32; 2]) -> f32) -> (TextImage, [u32; 2], f32) {
        let s = self.layout_styled(spec, color);
        let most = |f: &dyn Fn(&Run) -> f32| s.runs.iter().map(f).fold(0.0f32, f32::max).ceil() as u32;
        // Tinta fuera de la caja: la inclinación, lo que recorta un espaciado negativo, las letras más altas que su línea y
        // un subrayado muy separado.
        let below = most(&|r| r.rules.iter().map(|d| d.top + d.height).fold(0.0, f32::max));
        let over = (s.width - s.box_w).max(0.0).ceil() as u32; // una palabra que no cabe
        let stroke = most(&|r| r.stroke.map_or(0.0, |s| 2.0 * s.0)); // las puntas llegan a cuatro medios grosores
        let bleed = [most(&|r| if r.italic { r.size * 0.35 } else { 0.0 }) + most(&|r| -r.letter_spacing) + stroke + over, vpad(most(&|r| r.size) as f32).max(below) + stroke];
        let grid = Grid::of(spec);
        let bleed = [grid.margin(PAD as u32 + bleed[0]) - PAD as u32, grid.margin(bleed[1])];
        let size = [s.box_w.ceil() as u32 + 2 * (PAD as u32 + bleed[0]), s.height.ceil() as u32 + 2 * bleed[1]];
        let k = scale(size);
        let mut img = Self::blank(size, bleed, k);
        let pen = Pen { pad: [PAD + bleed[0] as i32, bleed[1] as i32], k, grid, flat: spec.flat };
        for row in &s.lines {
            let (over, under): (Vec<_>, Vec<_>) = row.strokes(&s.runs).into_iter().partition(|(r, _)| r.line == Line::LineThrough);
            for stroke in under {
                self.draw_rule(&mut img, row, &s.runs, pen, stroke);
            }
            self.letters(&mut img, row, &s.runs, pen);
            for stroke in over {
                self.draw_rule(&mut img, row, &s.runs, pen, stroke);
            }
        }
        (img, size, k)
    }

    fn paint(&mut self, spec: &TextSpec, color: [f32; 4], scale: &dyn Fn([u32; 2]) -> f32) -> (TextImage, [u32; 2], f32) {
        if Self::is_styled(spec) {
            return self.paint_styled(spec, color, scale);
        }
        let line_h = Self::line_height(spec);
        let top = if spec.line_height.is_some() { vpad(spec.font_size) } else { 0 };
        let (buf, box_w) = self.layout(spec, line_h);
        let lines = buf.layout_runs().count().max(1) as u32;
        let align = alignment(spec);
        let out = |r: &cosmic_text::LayoutRun| spill(r.glyphs, r.line_w, box_w, align).unwrap_or_default();
        let over = buf.layout_runs().map(|r| out(&r).1).fold(0.0f32, f32::max).ceil() as u32;
        let size = [box_w.ceil() as u32 + 2 * (PAD as u32 + over), (lines as f32 * line_h).ceil() as u32 + 2 * top];
        let k = scale(size);
        let mut img = Self::blank(size, [over, 0], k);
        let pen = Pen { pad: [PAD + over as i32, top as i32], k, grid: Grid(1.0), flat: spec.flat };
        for run in buf.layout_runs() {
            let (shift, _) = out(&run);
            for g in run.glyphs {
                if shift == 0.0 {
                    self.stamp(&mut img, g, run.line_y, pen, color);
                } else {
                    self.stamp(&mut img, &LayoutGlyph { x: g.x + shift, ..g.clone() }, run.line_y, pen, color);
                }
            }
        }
        (img, size, k)
    }
}

/// Una línea de `--measure` que no es un texto.
#[derive(serde::Deserialize)]
#[serde(untagged)]
enum Ask {
    /// Fuentes del proyecto para los textos de detrás.
    Fonts {
        fonts: Vec<fonts::FontSpec>,
        #[serde(default)]
        root: String,
    },
    /// Listas CSS de familias: con qué fuente salen y si es la que se pide (o la sustituta que le corresponde).
    Families { families: Vec<String> },
    /// Nombres de local(): si cada uno está instalado.
    Locals { locals: Vec<String> },
}

/// Modo medición (`fullgpu-render --measure`): un TextSpec JSON por línea de entrada y una respuesta JSON por línea
/// de salida, en orden. El SDK lo mantiene abierto mientras calcula el layout de los componentes React. Una línea también
/// puede ser { fonts, root }, { families } o { locals } (ver `Ask`).
pub fn serve_measure(t: &mut TextRasterizer, input: impl std::io::BufRead, mut out: impl std::io::Write) -> std::io::Result<()> {
    for line in input.lines() {
        let line = line?;
        if line.trim().is_empty() {
            continue;
        }
        if let Ok(ask) = serde_json::from_str::<Ask>(&line) {
            let reply = match ask {
                Ask::Fonts { fonts, root } => match fonts::register(&fonts, &root) {
                    Ok(()) => serde_json::json!({}),
                    Err(e) => serde_json::json!({ "error": e.to_string() }),
                },
                Ask::Families { families } => serde_json::json!({ "families": families.iter().map(|f| t.stand_for(f)).collect::<Vec<_>>() }),
                Ask::Locals { locals } => serde_json::json!({ "locals": locals.iter().map(|n| installed(n).is_some()).collect::<Vec<_>>() }),
            };
            writeln!(out, "{reply}")?;
            out.flush()?;
            continue;
        }
        let reply = match serde_json::from_str::<TextSpec>(&line) {
            Ok(spec) => {
                let m = t.measure(&spec);
                serde_json::json!({ "width": m.width, "lines": m.lines, "normalLineHeight": m.normal_line_height, "height": m.height, "baseline": m.baseline, "boxes": m.holes, "parts": m.parts })
            }
            Err(e) => serde_json::json!({ "error": e.to_string() }),
        };
        writeln!(out, "{reply}")?;
        out.flush()?;
    }
    Ok(())
}

/// Las del proyecto se nombran en un SVG por su posición entre ellas, a partir de aquí.
const WEB: u64 = 1 << 32;

impl TextRasterizer {
    /// Cara del proyecto para la letra de un SVG, si la que le toca lo es.
    fn web_key(&self, font: &usvg::Font, fits: impl Fn(&fonts::Pick) -> bool) -> Option<FontKey> {
        for f in font.families() {
            let usvg::FontFamily::Named(name) = f else { return None };
            match fonts::pick(name, font.weight(), font.style() != usvg::FontStyle::Normal) {
                Some(picks) => {
                    if let Some(p) = picks.iter().find(|p| fits(p)) {
                        return Some(FontKey(WEB + p.index as u64));
                    }
                }
                None if self.usable(name) => return None,
                None => {}
            }
        }
        None
    }
}

/// Las fuentes de los textos de un SVG, elegidas como las de los demás textos. Una cara se nombra por su posición en la
/// base de fuentes, que es la misma en todo el proceso.
impl FontResolver for TextRasterizer {
    fn select_font(&self, font: &usvg::Font) -> Option<FontKey> {
        let names: Vec<&str> = font
            .families()
            .iter()
            .map(|f| match f {
                usvg::FontFamily::Serif => "serif",
                usvg::FontFamily::Monospace => "monospace",
                usvg::FontFamily::Named(n) => n,
                _ => "sans-serif",
            })
            .collect();
        let style = if font.style() == usvg::FontStyle::Normal { Style::Normal } else { Style::Italic };
        if let Some(key) = self.web_key(font, |p| p.covers(' ')) {
            return Some(key);
        }
        let (fam, weight) = self.face(Some(&names.join(",")), Some(font.weight()), style != Style::Normal);
        let db = self.fonts.db();
        let id = db.query(&fontdb::Query { families: &[fam.family(), Family::SansSerif], weight, style, ..Default::default() })?;
        db.faces().position(|f| f.id == id).map(|i| FontKey(i as u64))
    }

    /// La cara con ese carácter que más se parece a la primera.
    fn select_fallback(&self, c: char, font: &usvg::Font, used: &[FontKey]) -> Option<FontKey> {
        if let Some(key) = self.web_key(font, |p| p.covers(c)).filter(|k| !used.contains(k)) {
            return Some(key);
        }
        let db = self.fonts.db();
        // La misma que en los demás textos, si se puede preguntar a fontconfig.
        let lang = if emoji::clusters(c.encode_utf8(&mut [0; 4]))[0].emoji { fontconfig::EMOJI } else { "en" };
        if let Some(i) = fontconfig::covering(&[c], lang).and_then(|face| db.faces().position(|f| face.is(f))) {
            return Some(FontKey(i as u64)).filter(|k| !used.contains(k));
        }
        type Found = HashMap<(char, FontKey), Option<FontKey>>;
        static FOUND: Mutex<Option<Found>> = Mutex::new(None);
        let first = *used.first()?;
        let search = || {
            // Detrás de una del proyecto, una recta y normal.
            let base = if first.0 >= WEB { (Style::Normal, false, 400) } else { db.faces().nth(first.0 as usize).map(|f| (f.style, f.monospaced, f.weight.0))? };
            let far = |f: &fontdb::FaceInfo| (f.style != base.0, f.monospaced != base.1, f.weight.0.abs_diff(base.2));
            let has = |f: &fontdb::FaceInfo| db.with_face_data(f.id, |data, i| swash::FontRef::from_index(data, i as usize).is_some_and(|f| f.charmap().map(c) != 0)) == Some(true);
            db.faces().enumerate().filter(|(_, f)| !f.families[0].0.starts_with('\u{1}') && has(f)).min_by_key(|(_, f)| far(f)).map(|(i, _)| FontKey(i as u64))
        };
        let found = *FOUND.lock().ok()?.get_or_insert_default().entry((c, first)).or_insert_with(search);
        found.filter(|k| !used.contains(k))
    }

    fn load(&self, key: FontKey) -> Option<FontData> {
        static LOADED: Mutex<Option<HashMap<FontKey, FontData>>> = Mutex::new(None);
        let mut loaded = LOADED.lock().ok()?;
        if let Some(font) = loaded.get_or_insert_default().get(&key) {
            return Some(font.clone());
        }
        let db = self.fonts.db();
        let font = match key.0.checked_sub(WEB) {
            Some(i) => fonts::data(i as usize).map(|(data, i)| FontData::new(data.to_vec(), i))?,
            None => db.with_face_data(db.faces().nth(key.0 as usize)?.id, |data, i| FontData::new(data.to_vec(), i))?,
        };
        loaded.get_or_insert_default().insert(key, font.clone());
        Some(font)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn opaque_pixels(img: &TextImage) -> usize {
        img.rgba.chunks(4).filter(|p| p[3] > 200).count()
    }

    #[test]
    fn rasteriza_arabe_y_chino_con_glifos_reales() {
        let mut t = TextRasterizer::new();
        for s in ["الرقابة الأبوية", "家长控制"] {
            let img = t.raster(s, 64.0, [0.12, 0.12, 0.12, 1.0], 600, None);
            assert_eq!(img.rgba.len(), (img.w * img.h * 4) as usize);
            assert!(img.w > 4 * 64 - 64, "{s}: ancho {} demasiado pequeño", img.w);
            assert!(opaque_pixels(&img) > 2000, "{s}: casi sin tinta");
        }
    }

    #[test]
    fn la_salida_esta_premultiplicada() {
        let mut t = TextRasterizer::new();
        let img = t.raster("FullGPU Render", 64.0, [1.0, 0.5, 0.0, 1.0], 600, None);
        assert!(img.rgba.chunks(4).all(|p| p[0] <= p[3] && p[1] <= p[3] && p[2] <= p[3]));
        assert!(opaque_pixels(&img) > 1000);
    }

    #[test]
    fn parte_en_lineas_centradas_lo_que_no_cabe_en_el_ancho_maximo() {
        let mut t = TextRasterizer::new();
        let long = "Escribe el dominio, el usuario y la contraseña que has recibido y pulsa Iniciar sesión para continuar con la configuración";
        let one = t.raster(long, 36.0, [1.0; 4], 700, None);
        let wrapped = t.raster(long, 36.0, [1.0; 4], 700, Some(600.0));
        assert!(one.w > 1200, "sin límite va en una línea ({})", one.w);
        assert!(wrapped.w <= 600 + 16, "ancho {}", wrapped.w);
        assert!(wrapped.h >= 3 * (36.0f32 * 1.25) as u32, "alto {}", wrapped.h);
        let short = t.raster("Hola", 36.0, [1.0; 4], 700, Some(600.0));
        assert!(short.w < 200, "un texto corto no ocupa el ancho máximo ({})", short.w);
    }

    #[test]
    fn con_fuente_monoespaciada_todas_las_letras_ocupan_lo_mismo() {
        let mut t = TextRasterizer::new();
        let narrow = t.raster_with("iiiiiiii", 32.0, [1.0; 4], 400, None, Some("Consolas"));
        let wide = t.raster_with("MMMMMMMM", 32.0, [1.0; 4], 400, None, Some("Consolas"));
        assert!((narrow.w as i32 - wide.w as i32).abs() <= 2, "{} vs {}", narrow.w, wide.w);
        let prop_narrow = t.raster("iiiiiiii", 32.0, [1.0; 4], 400, None);
        let prop_wide = t.raster("MMMMMMMM", 32.0, [1.0; 4], 400, None);
        assert!(prop_wide.w > prop_narrow.w * 2, "Segoe UI es proporcional");
    }

    fn spec(text: &str, size: f32) -> TextSpec {
        TextSpec { text: text.into(), font_size: size, weight: Some(400), ..Default::default() }
    }

    fn ink_columns(img: &TextImage, rows: std::ops::Range<u32>) -> (u32, u32) {
        let mut cols = (u32::MAX, 0);
        for y in rows {
            for x in 0..img.w {
                if img.rgba[((y * img.w + x) * 4 + 3) as usize] > 128 {
                    cols = (cols.0.min(x), cols.1.max(x));
                }
            }
        }
        cols
    }

    #[test]
    fn serve_measure_responde_una_linea_json_por_texto() {
        let mut t = TextRasterizer::new();
        let input = "{\"text\":\"Hola\",\"fontSize\":40}
no es json
{\"text\":\"uno dos tres cuatro\",\"fontSize\":40,\"maxWidth\":120}
";
        let mut out = Vec::new();
        serve_measure(&mut t, input.as_bytes(), &mut out).unwrap();
        let lines: Vec<serde_json::Value> = String::from_utf8(out).unwrap().lines().map(|l| serde_json::from_str(l).unwrap()).collect();
        assert_eq!(lines.len(), 3);
        assert!(lines[0]["width"].as_f64().unwrap() > 40.0);
        assert_eq!(lines[0]["lines"], 1);
        assert!(lines[0]["normalLineHeight"].as_f64().unwrap() > 40.0);
        assert!(lines[1]["error"].is_string());
        assert!(lines[2]["lines"].as_u64().unwrap() >= 2);
    }

    #[test]
    fn measure_da_el_ancho_del_texto_sin_el_margen_del_raster() {
        let mut t = TextRasterizer::new();
        let s = TextSpec { line_height: Some(80.0), ..spec("FullGPU Render", 64.0) };
        let m = t.measure(&s);
        let img = t.raster_spec(&s);
        assert_eq!(m.lines, 1);
        assert!((m.width - (img.w - 2 * PAD as u32) as f32).abs() <= 1.0, "{} vs {}", m.width, img.w);
    }

    #[test]
    fn measure_parte_en_lineas_y_devuelve_la_linea_mas_ancha() {
        let mut t = TextRasterizer::new();
        let long = "Escribe el dominio, el usuario y la contraseña que has recibido y pulsa Iniciar sesión para continuar";
        let m = t.measure(&TextSpec { max_width: Some(600.0), ..spec(long, 36.0) });
        assert!(m.lines >= 3, "líneas {}", m.lines);
        assert!(m.width <= 600.0 && m.width > 400.0, "ancho {}", m.width);
    }

    #[test]
    fn la_altura_de_linea_normal_sale_de_las_metricas_de_la_fuente() {
        // Segoe UI: (ascender 2210 + descender 514) / 2048 = 1,33 (lo que usa Chrome con line-height: normal).
        let mut t = TextRasterizer::new();
        let m = t.measure(&spec("Hola", 100.0));
        assert!((m.normal_line_height - 133.0).abs() < 3.0, "{}", m.normal_line_height);
    }

    #[test]
    fn con_altura_de_linea_explicita_el_raster_mide_lineas_por_altura_mas_un_margen_vertical() {
        let mut t = TextRasterizer::new();
        let s = TextSpec { max_width: Some(120.0), line_height: Some(50.0), ..spec("una dos tres cuatro", 36.0) };
        let lines = t.measure(&s).lines;
        assert!(lines >= 2);
        assert_eq!(t.raster_spec(&s).h, lines * 50 + 2 * vpad(36.0));
    }

    #[test]
    fn text_align_alinea_las_lineas_partidas() {
        let mut t = TextRasterizer::new();
        // Ancho justo para la primera palabra: "ii" baja a una segunda línea, corta.
        let wide = t.measure(&spec("MMMMMMMM", 32.0)).width;
        let base = TextSpec { max_width: Some(wide + 10.0), line_height: Some(40.0), ..spec("MMMMMMMM ii", 32.0) };
        assert_eq!(t.measure(&base).lines, 2);
        let left = t.raster_spec(&TextSpec { text_align: Some("left".into()), ..base.clone() });
        let center = t.raster_spec(&base);
        let right = t.raster_spec(&TextSpec { text_align: Some("right".into()), ..base.clone() });
        let last = |img: &TextImage| ink_columns(img, img.h - vpad(32.0) - 40..img.h - vpad(32.0));
        assert!(last(&left).0 < PAD as u32 + 4, "izquierda {:?}", last(&left));
        assert!(last(&center).0 > (wide / 2.0) as u32 - 20, "centro {:?}", last(&center));
        assert!(last(&right).1 > left.w - PAD as u32 - 6, "derecha {:?}", last(&right));
    }

    #[test]
    fn text_align_alinea_las_lineas_con_salto_explicito() {
        let mut t = TextRasterizer::new();
        let base = TextSpec { line_height: Some(40.0), ..spec("MMMMMMMM
ii", 32.0) };
        assert_eq!(t.measure(&base).lines, 2);
        let wide = t.measure(&spec("MMMMMMMM", 32.0)).width;
        let center = t.raster_spec(&TextSpec { text_align: Some("center".into()), ..base.clone() });
        let left = t.raster_spec(&TextSpec { text_align: Some("left".into()), ..base.clone() });
        let last = |img: &TextImage| ink_columns(img, img.h - vpad(32.0) - 40..img.h - vpad(32.0));
        assert!(last(&center).0 > (wide / 2.0) as u32 - 20, "centro {:?}", last(&center));
        assert!(last(&left).0 < PAD as u32 + 4, "izquierda {:?}", last(&left));
    }

    #[test]
    fn la_familia_es_una_lista_css_y_usa_la_primera_instalada_o_un_generico() {
        let mut t = TextRasterizer::new();
        for family in ["\"No Such Font\", Consolas, monospace", "monospace"] {
            let w = |t: &mut TextRasterizer, s: &str| t.measure(&TextSpec { font: Some(family.into()), ..spec(s, 32.0) }).width;
            let (narrow, wide) = (w(&mut t, "iiiiiiii"), w(&mut t, "MMMMMMMM"));
            assert!((narrow - wide).abs() <= 2.0, "{family}: {narrow} vs {wide}");
        }
    }

    #[test]
    fn un_peso_que_la_familia_no_tiene_usa_el_mas_cercano_de_esa_familia() {
        // Consolas no tiene peso 600: debe usar Consolas (monoespaciada), no saltar a Segoe UI Semibold.
        let mut t = TextRasterizer::new();
        let narrow = t.raster_with("iiiiiiii", 32.0, [1.0; 4], 600, None, Some("Consolas"));
        let wide = t.raster_with("MMMMMMMM", 32.0, [1.0; 4], 600, None, Some("Consolas"));
        assert!((narrow.w as i32 - wide.w as i32).abs() <= 2, "{} vs {}", narrow.w, wide.w);
    }

    /// Fuentes distintas que usa un texto, y su ancho.
    #[cfg(target_os = "linux")]
    fn faces_and_width(t: &mut TextRasterizer, font: Option<&str>, weight: u16) -> (Vec<String>, f32) {
        let s = TextSpec { font: font.map(Into::into), weight: Some(weight), ..spec("Rendered on the GPU", 64.0) };
        let (buf, w) = t.layout(&s, 80.0);
        let mut faces: Vec<String> = buf.layout_runs().flat_map(|r| r.glyphs.iter().map(|g| g.font_id)).map(|id| t.fonts.db().face(id).unwrap().families[0].0.clone()).collect();
        faces.sort();
        faces.dedup();
        (faces, w)
    }

    #[test]
    #[cfg(target_os = "linux")]
    fn los_espacios_salen_de_la_misma_fuente_que_las_letras() {
        // Sin Segoe UI, el espacio salía de Noto Color Emoji: 80 px en vez de 18 en un texto de 64 px.
        let mut t = TextRasterizer::new();
        for font in [None, Some("No Such Font"), Some("'No Such Font', sans-serif"), Some("sans-serif"), Some("serif"), Some("monospace"), Some("system-ui")] {
            let (faces, _) = faces_and_width(&mut t, font, 600);
            assert_eq!(faces.len(), 1, "{font:?}: {faces:?}");
        }
    }

    #[test]
    #[cfg(target_os = "linux")]
    fn en_linux_usa_las_mismas_fuentes_que_chrome() {
        let mut t = TextRasterizer::new();
        let installed = |f: &str| t.fonts.db().faces().any(|x| x.families.iter().any(|(n, _)| n == f));
        if !["Liberation Sans", "Liberation Serif", "Liberation Mono"].into_iter().all(installed) {
            return;
        }
        // Anchos de measureText() en Chrome para "Rendered on the GPU" a 64 px, con pesos 400 y 600.
        for (fonts, w400, w600) in [
            (&["sans-serif", "Arial", "Helvetica", "'Segoe UI', sans-serif"][..], 633.3, 661.4),
            (&["serif", "Times New Roman", "Times"][..], 563.4, 601.5),
            (&["monospace", "Courier New", "Courier"][..], 729.7, 729.7),
        ] {
            for f in fonts.iter().copied().filter(|f| !t.fonts.db().faces().any(|x| x.families.iter().any(|(n, _)| n == f))).collect::<Vec<_>>() {
                for (weight, want) in [(400, w400), (600, w600)] {
                    let (_, w) = faces_and_width(&mut t, Some(f), weight);
                    assert!((w - want).abs() < 0.5, "{f} {weight}: {w} en vez de {want}");
                }
            }
        }
    }

    // ---------- Cursiva, espacio entre letras y tramos ----------

    fn styled(text: &str, font: &str, size: f32) -> TextSpec {
        TextSpec { font: Some(font.into()), normal_line_height: true, ..spec(text, size) }
    }

    fn span(text: &str) -> crate::layout::TextSpan {
        crate::layout::TextSpan { text: text.into(), ..Default::default() }
    }

    fn has(t: &TextRasterizer, families: &[&str]) -> bool {
        families.iter().all(|f| t.installed(f))
    }

    /// Filas del raster con tinta (primera y última).
    fn ink_rows(img: &TextImage) -> (u32, u32) {
        let rows: Vec<u32> = (0..img.h).filter(|y| (0..img.w).any(|x| img.rgba[((y * img.w + x) * 4 + 3) as usize] > 128)).collect();
        (rows[0], *rows.last().unwrap())
    }

    #[test]
    #[cfg(target_os = "linux")]
    fn medidas_de_chrome_con_cursiva_espaciado_y_tramos() {
        let mut t = TextRasterizer::new();
        if !has(&t, &["Liberation Sans", "Liberation Serif", "Liberation Mono"]) {
            return;
        }
        // Ancho y alto de getBoundingClientRect() en Chrome, con line-height: normal salvo que se diga otra cosa.
        let sans = |s: &str| styled(s, "Liberation Sans", 40.0);
        let with = |spans: Vec<crate::layout::TextSpan>| TextSpec { spans, ..sans("") };
        let big = || crate::layout::TextSpan { font_size: Some(80.0), ..span("Big") };
        let mono = crate::layout::TextSpan { font: Some("Liberation Mono".into()), ..span("mono") };
        let serif = crate::layout::TextSpan { font: Some("Liberation Serif".into()), ..span("serif") };
        let bold = |s: &str| crate::layout::TextSpan { weight: Some(700), ..span(s) };
        for (name, spec, w, h) in [
            ("cursiva", TextSpec { italic: true, ..sans("Rendered on the GPU") }, 395.81, 45.0),
            ("espacio 4 px", TextSpec { letter_spacing: 4.0, ..sans("Rendered on the GPU") }, 471.81, 45.0),
            ("espacio negativo", TextSpec { letter_spacing: -0.8, ..sans("Rendered on the GPU") }, 380.61, 45.0),
            ("negrita al final", with(vec![span("Rendered on "), bold("the GPU")]), 400.20, 45.0),
            ("otro color no corta el kerning", with(vec![span("A"), crate::layout::TextSpan { color: Some("#ff0000".into()), ..span("V") }]), 50.41, 45.0),
            ("palabra grande", with(vec![span("small "), big(), span(" small")]), 324.53, 92.0),
            (
                "palabra grande, line-height 1.5",
                TextSpec { line_height: Some(60.0), ..with(vec![span("small "), crate::layout::TextSpan { line_height: Some(120.0), ..big() }, span(" small")]) },
                324.53,
                120.0,
            ),
            (
                "palabra grande, line-height 60px",
                TextSpec { line_height: Some(60.0), ..with(vec![span("small "), crate::layout::TextSpan { line_height: Some(60.0), ..big() }, span(" small")]) },
                324.53,
                73.0,
            ),
            ("la caja no baja de la altura del padre", TextSpec { font_size: 80.0, ..with(vec![crate::layout::TextSpan { font_size: Some(30.0), ..span("tiny") }]) }, 46.69, 92.0),
            ("tres familias", with(vec![span("Sans "), mono, span(" "), serif]), 280.52, 49.0),
            ("espaciado solo en un tramo", with(vec![span("ab"), crate::layout::TextSpan { letter_spacing: Some(10.0), ..span("cd") }, span("ef")]), 140.11, 45.0),
            ("un acento combinado no suma otro espacio", TextSpec { letter_spacing: 4.0, ..sans("q\u{301}x\u{301}abcd") }, 152.98, 45.0),
        ] {
            let m = t.measure(&spec);
            assert!((m.width - w).abs() < 0.3, "{name}: ancho {} en vez de {w}", m.width);
            assert!((m.height - h).abs() < 0.3, "{name}: alto {} en vez de {h}", m.height);
        }
    }

    #[test]
    #[cfg(target_os = "linux")]
    fn la_linea_base_queda_donde_la_pone_chrome() {
        let mut t = TextRasterizer::new();
        if !has(&t, &["Liberation Sans"]) {
            return;
        }
        // Línea base (fila de la caja) medida en Chrome: 73 con un tramo de 80 px y line-height: normal; 57 con 60px.
        for (lh, base) in [(None, 73), (Some(60.0), 57)] {
            let big = crate::layout::TextSpan { font_size: Some(80.0), line_height: lh, ..span("H") };
            let s = TextSpec { line_height: lh, spans: vec![span("H"), big], ..styled("", "Liberation Sans", 40.0) };
            let img = t.raster_spec(&s);
            assert_eq!(ink_rows(&img).1 + 1, base + img.bleed[1], "line-height {lh:?}");
        }
    }

    #[test]
    #[cfg(target_os = "linux")]
    fn el_espacio_entre_letras_no_separa_letras_cursivas_ni_deja_ligaduras() {
        let mut t = TextRasterizer::new();
        let w = |t: &mut TextRasterizer, s: &str, font: &str, ls: f32| t.measure(&TextSpec { letter_spacing: ls, ..styled(s, font, 40.0) }).width;
        // Árabe: Chrome no separa las letras (se unen entre sí), solo el espacio entre palabras.
        let grows = w(&mut t, "العربية", "Liberation Sans", 4.0) - w(&mut t, "العربية", "Liberation Sans", 0.0);
        assert!(grows.abs() < 2.0, "el árabe crece {grows}");
        if has(&t, &["Inter"]) {
            // Con espaciado Chrome desactiva ligaduras y alternativas: "->" deja de ser una flecha.
            assert!((w(&mut t, "Office -> 3x4", "Inter", 0.0) - 247.55).abs() < 0.3);
            assert!((w(&mut t, "Office -> 3x4", "Inter", 0.01) - 254.38).abs() < 0.3);
        }
    }

    #[test]
    #[cfg(target_os = "linux")]
    fn la_cursiva_usa_la_cara_cursiva_o_inclina_la_normal() {
        let mut t = TextRasterizer::new();
        if !has(&t, &["Liberation Sans", "Noto Sans Mono"]) {
            return;
        }
        // La "I" recta empieza en la misma columna arriba y abajo; en cursiva (real en Liberation Sans, sintética en Noto Sans Mono) se inclina.
        for font in ["Liberation Sans", "Noto Sans Mono"] {
            let lean = |t: &mut TextRasterizer, italic: bool| {
                let img = t.raster_spec(&TextSpec { italic, ..styled("I", font, 100.0) });
                let (top, bottom) = ink_rows(&img);
                ink_columns(&img, top..top + 3).0 as i32 - ink_columns(&img, bottom - 2..bottom + 1).0 as i32
            };
            assert_eq!(lean(&mut t, false), 0, "{font} recta");
            assert!(lean(&mut t, true) > 10, "{font} cursiva: {}", lean(&mut t, true));
        }
        // Un peso que solo tiene la cara recta no debe quitar la cursiva: 600 no existe en Liberation Sans.
        let w = |t: &mut TextRasterizer, weight| t.measure(&TextSpec { italic: true, weight: Some(weight), ..styled("Rendered", "Liberation Sans", 40.0) }).width;
        assert_eq!(w(&mut t, 600), w(&mut t, 700));
    }

    #[test]
    fn la_cursiva_no_se_corta_en_los_bordes_del_raster() {
        let mut t = TextRasterizer::new();
        for (ls, text) in [(0.0, "fffT"), (-12.0, "MMMM")] {
            let img = t.raster_spec(&TextSpec { italic: true, letter_spacing: ls, line_height: Some(200.0), ..spec(text, 200.0) });
            let edge = |x: u32| (0..img.h).any(|y| img.rgba[((y * img.w + x) * 4 + 3) as usize] > 0);
            assert!(!edge(0) && !edge(img.w - 1), "{text} con espaciado {ls} toca el borde");
        }
    }

    #[test]
    fn cada_tramo_se_pinta_con_su_color_y_su_opacidad() {
        let mut t = TextRasterizer::new();
        let part = |text: &str, color: &str, opacity| crate::layout::TextSpan { color: Some(color.into()), opacity, ..span(text) };
        let s = TextSpec { spans: vec![part("MM ", "#ff0000", None), part("MM", "#0000ff", Some(0.5))], ..spec("", 80.0) };
        let img = t.raster_spec(&s);
        let brightest = |k: usize| img.rgba.chunks(4).max_by_key(|p| p[k]).unwrap().to_vec();
        assert_eq!(brightest(0), [255, 0, 0, 255]);
        assert_eq!(brightest(2), [0, 0, 128, 128]);
    }

    #[test]
    fn los_tramos_se_parten_en_lineas_como_un_solo_texto() {
        let mut t = TextRasterizer::new();
        let bold = crate::layout::TextSpan { weight: Some(700), ..span("dos tres") };
        let s = TextSpec { spans: vec![span("uno "), bold, span("\ncuatro")], line_height: Some(50.0), ..spec("", 40.0) };
        let m = t.measure(&s);
        assert_eq!((m.lines, m.height), (2, 100.0), "el salto explícito parte la línea");
        let narrow = t.measure(&TextSpec { max_width: Some(m.width * 0.75), ..s });
        assert_eq!((narrow.lines, narrow.height), (3, 150.0));
        assert!(narrow.width <= m.width * 0.75);
        // Un cambio de estilo dentro de una palabra no permite partirla ahí.
        let word = TextSpec { spans: vec![span("aaa bbb"), crate::layout::TextSpan { color: Some("#ff0000".into()), ..span("ccc") }], ..spec("", 40.0) };
        let first = t.measure(&spec("aaa bbb", 40.0)).width;
        assert!(t.measure(&TextSpec { max_width: Some(first + 5.0), ..word }).width < first);
    }

    #[test]
    fn el_estilo_no_cambia_la_caja_por_defecto_del_texto() {
        // Sin normal_line_height, un texto con cursiva ocupa lo mismo que sin ella (1,6 x tamaño): la píldora no salta.
        let mut t = TextRasterizer::new();
        let plain = t.raster_spec(&spec("Hola", 50.0));
        let italic = t.raster_spec(&TextSpec { italic: true, ..spec("Hola", 50.0) });
        assert_eq!(plain.bleed, [0, 0]);
        assert_eq!(italic.h - 2 * italic.bleed[1], plain.h);
        assert!((italic.w - 2 * italic.bleed[0]).abs_diff(plain.w) <= 6);
    }

    fn hole(w: f32, h: f32, baseline: f32) -> TextSpan {
        TextSpan { hole: Some([w, h, baseline]), ..span("\u{FFFC}") }
    }

    #[test]
    #[cfg(target_os = "linux")]
    fn los_huecos_quedan_donde_chrome_pone_los_inline_block() {
        let mut t = TextRasterizer::new();
        if !has(&t, &["Liberation Sans"]) {
            return;
        }
        // Medidas de getBoundingClientRect() en Chrome para `ab <inline-block> ef` y variantes; el tamaño de cada caja es el
        // suyo con márgenes, y su línea base la de su texto (o su borde inferior si no tiene).
        let sans = |spans: Vec<TextSpan>| TextSpec { spans, ..styled("", "Liberation Sans", 40.0) };
        let around = |b: TextSpan| sans(vec![span("ab "), b, span(" ef")]);
        for (name, spec, size, boxes) in [
            ("igual que el texto", around(hole(42.25, 45.0, 36.0)), (142.34, 45.0), vec![[55.61, 0.0]]),
            ("padding 8px 16px", around(hole(74.25, 61.0, 44.0)), (174.34, 61.0), vec![[55.61, 0.0]]),
            ("letra de 80 px", around(hole(84.5, 92.0, 73.0)), (184.59, 92.0), vec![[55.61, 0.0]]),
            ("sin texto: apoyada en la línea base", around(hole(30.0, 30.0, 30.0)), (130.09, 45.0), vec![[55.61, 6.0]]),
            ("overflow hidden", around(hole(42.25, 45.0, 45.0)), (142.34, 54.0), vec![[55.61, 0.0]]),
            ("no lleva letter-spacing", TextSpec { letter_spacing: 5.0, ..around(hole(52.25, 45.0, 36.0)) }, (182.34, 45.0), vec![[70.61, 0.0]]),
            ("dos seguidas", sans(vec![hole(64.5, 45.0, 36.0), hole(62.25, 45.0, 36.0)]), (126.75, 45.0), vec![[0.0, 0.0], [64.5, 0.0]]),
            (
                "partidas y centradas",
                TextSpec {
                    max_width: Some(200.0),
                    ..sans(vec![span("one "), hole(62.25, 45.0, 36.0), span(" three "), hole(68.94, 45.0, 36.0), span(" five "), hole(48.89, 45.0, 36.0)])
                },
                (171.24, 135.0),
                vec![[107.8, 0.0], [116.68, 45.0], [112.23, 90.0]],
            ),
            ("se puede partir entre dos cajas", TextSpec { max_width: Some(100.0), text_align: Some("left".into()), ..sans(vec![hole(62.25, 45.0, 36.0), hole(48.89, 45.0, 36.0)]) }, (62.25, 90.0), vec![[0.0, 0.0], [0.0, 45.0]]),
        ] {
            let m = t.measure(&spec);
            assert!((m.width - size.0).abs() < 0.3 && (m.height - size.1).abs() < 0.3, "{name}: {}x{} en vez de {size:?}", m.width, m.height);
            assert_eq!(m.holes.len(), boxes.len(), "{name}");
            for (got, want) in m.holes.iter().flatten().zip(&boxes) {
                assert!((got[0] - want[0]).abs() < 0.3 && (got[1] - want[1]).abs() < 0.3, "{name}: {:?} en vez de {boxes:?}", m.holes);
            }
        }
    }

    #[test]
    fn un_hueco_no_se_pinta_ni_corta_el_texto_que_lo_rodea() {
        let mut t = TextRasterizer::new();
        let s = TextSpec { line_height: Some(60.0), spans: vec![hole(50.0, 40.0, 30.0), span("M")], ..spec("", 40.0) };
        let img = t.raster_spec(&s);
        let x0 = PAD as u32 + img.bleed[0];
        assert!(ink_columns(&img, 0..img.h).0 >= x0 + 50, "el hueco está vacío y la M va detrás");
        assert!(ink_columns(&img, 0..img.h).0 < x0 + 60);
        let only = t.raster_spec(&TextSpec { spans: vec![hole(50.0, 40.0, 30.0)], ..s });
        assert!(only.rgba.iter().all(|v| *v == 0));
    }

    #[test]
    fn measure_da_la_linea_base_de_la_ultima_linea() {
        let mut t = TextRasterizer::new();
        let one = TextSpec { italic: true, line_height: Some(60.0), ..spec("uno", 40.0) };
        let two = TextSpec { text: "uno\ndos".into(), ..one.clone() };
        let (a, b) = (t.measure(&one).baseline.unwrap(), t.measure(&two).baseline.unwrap());
        assert!(a > 30.0 && a < 60.0, "{a}");
        assert_eq!(b - a, 60.0);
        assert_eq!(t.measure(&spec("uno", 40.0)).baseline, None);
        let mut out = Vec::new();
        serve_measure(&mut t, "{\"text\":\"\",\"fontSize\":40,\"spans\":[{\"text\":\"\u{FFFC}\",\"box\":[30,20,20]}]}".as_bytes(), &mut out).unwrap();
        let reply: serde_json::Value = serde_json::from_slice(&out).unwrap();
        assert_eq!(reply["boxes"].as_array().unwrap().len(), 1, "{reply}");
        assert!(reply["baseline"].is_number());
    }

    /// Un texto de cada camino de pintado: el de siempre, el partido en líneas y el de estilos.
    fn samples() -> Vec<(&'static str, TextSpec)> {
        let plain = TextSpec { line_height: Some(60.0), ..styled("Hñg Tj", "Liberation Sans", 48.0) };
        vec![
            ("sin estilos", plain.clone()),
            ("altura por defecto", TextSpec { line_height: None, ..plain.clone() }),
            ("partido", TextSpec { text: "uno dos tres cuatro".into(), max_width: Some(220.0), text_align: Some("right".into()), ..plain.clone() }),
            ("con estilos", TextSpec { italic: true, letter_spacing: 3.0, spans: vec![span("Hg "), TextSpan { font_size: Some(70.0), ..span("Tj") }], ..plain }),
        ]
    }

    #[test]
    fn ampliado_el_texto_queda_colocado_igual() {
        let mut t = TextRasterizer::new();
        for (name, spec) in samples() {
            let base = t.raster_spec(&spec);
            for k in [1.5f32, 2.0, 2.8, 4.0] {
                let big = t.raster_at(&spec, k);
                let size = |v: u32| (v as f32 * k).ceil() as u32;
                assert_eq!((big.w, big.h, big.bleed), (size(base.w), size(base.h), base.bleed), "{name} x{k}");
                let (bx, by) = (ink_columns(&base, 0..base.h), ink_rows(&base));
                let (gx, gy) = (ink_columns(&big, 0..big.h), ink_rows(&big));
                for (b, g) in [(bx.0, gx.0), (bx.1 + 1, gx.1 + 1), (by.0, gy.0), (by.1 + 1, gy.1 + 1)] {
                    // Medio píxel de colocarlo y medio de su borde, en cada uno de los dos tamaños.
                    assert!((b as f32 - g as f32 / k).abs() <= 1.0 + 1.0 / k, "{name} x{k}: tinta en {:?} {:?}, ampliada en {:?} {:?}", bx, by, gx, gy);
                }
            }
        }
    }

    #[test]
    fn ampliado_el_texto_tiene_los_bordes_de_un_texto_grande() {
        let mut t = TextRasterizer::new();
        // Parte de la tinta que es borde a medias: al ampliar la textura no cambia; al dibujar más grande, baja.
        let soft = |img: &TextImage| {
            let a = |min: u8, max: u8| img.rgba.chunks(4).filter(|p| p[3] >= min && p[3] <= max).count() as f32;
            a(20, 235) / a(20, 255)
        };
        for (name, spec) in samples() {
            let (base, big) = (soft(&t.raster_spec(&spec)), soft(&t.raster_at(&spec, 4.0)));
            assert!(big < base * 0.45, "{name}: {big} frente a {base}");
        }
    }

    // ---------- text-decoration: posiciones medidas en Chrome ----------

    fn alpha(img: &TextImage, x: u32, y: u32) -> u8 {
        img.rgba[((y * img.w + x) * 4 + 3) as usize]
    }

    fn line(line: Line) -> Decoration {
        Decoration { line, ..Default::default() }
    }

    /// Filas con tinta (desde la línea base, hacia abajo) a la izquierda de la "l" de "l": ahí solo hay línea.
    fn line_rows(t: &mut TextRasterizer, size: f32, d: Decoration) -> (i32, i32) {
        let spec = TextSpec { decorations: vec![d], color: "#000000".into(), ..styled("l", "Liberation Sans", size) };
        let base = t.measure(&spec).baseline.unwrap().round() as i32;
        let img = t.raster_spec(&spec);
        let x = PAD as u32 + img.bleed[0];
        let rows: Vec<i32> = (0..img.h).filter(|&y| alpha(&img, x, y) == 255).map(|y| y as i32 - img.bleed[1] as i32 - base).collect();
        assert_eq!(rows.len() as i32, rows[rows.len() - 1] - rows[0] + 1, "la línea no tiene cortes ni bordes a medias");
        (rows[0], rows[rows.len() - 1])
    }

    #[test]
    fn con_snap_cada_linea_base_se_redondea_contando_desde_la_pagina() {
        let mut t = TextRasterizer::new();
        let mut bases = |line_height: f32, snap: Option<f32>| {
            let spec = TextSpec { text: "a\na\na\na\na\na".into(), font_size: 17.0, line_height: Some(line_height), normal_line_height: true, snap, ..Default::default() };
            let rows = t.layout_styled(&spec, [1.0; 4]).lines;
            rows.iter().map(|r| r.base - rows[0].base).collect::<Vec<_>>()
        };
        // Las distancias de Chrome para líneas de 22,95 y 25,5 px en top: 0 y top: 0,6px.
        assert_eq!(bases(22.95, Some(0.0)), [0.0, 23.0, 46.0, 69.0, 92.0, 115.0]);
        assert_eq!(bases(22.95, Some(0.59375)), [0.0, 23.0, 45.0, 68.0, 91.0, 114.0]);
        assert_eq!(bases(25.5, Some(0.0))[..4], [0.0, 26.0, 51.0, 77.0]);
        assert_eq!(bases(25.5, Some(0.59375))[..4], [0.0, 25.0, 51.0, 76.0]);
        // 5 líneas de 20,3 son 101,48 en sus unidades de 1/64, y no 101,5.
        assert_eq!(bases(20.3, Some(0.0))[5], 101.0);
        assert_eq!(bases(24.0, Some(0.0)), bases(24.0, None));
    }

    #[test]
    #[cfg(target_os = "linux")]
    fn con_la_salida_ampliada_las_medidas_se_redondean_en_sus_pixeles() {
        let mut t = TextRasterizer::new();
        if !has(&t, &["Liberation Sans"]) {
            return;
        }
        // Alto y línea base en px de la salida, leídos de Chrome con cada devicePixelRatio.
        for (size, density, height, base) in [
            (16.0, 1.0, 18.0, 14.0), (16.0, 1.25, 23.0, 17.0), (16.0, 1.5, 28.0, 21.0), (16.0, 2.0, 37.0, 29.0), (16.0, 3.0, 55.0, 43.0),
            (20.0, 1.0, 23.0, 18.0), (20.0, 1.25, 29.0, 22.0), (20.0, 1.5, 34.0, 26.0), (20.0, 2.0, 45.0, 35.0), (20.0, 3.0, 69.0, 55.0),
            (13.0, 1.0, 15.0, 12.0), (13.0, 1.25, 19.0, 14.0), (13.0, 1.5, 23.0, 17.0), (13.0, 2.0, 31.0, 24.0), (13.0, 3.0, 44.0, 34.0),
        ] {
            let spec = TextSpec { font_size: size, normal_line_height: true, density: Some(density), ..with_font("Hxg", "Liberation Sans", 400) };
            let m = t.measure(&spec);
            assert_eq!([m.height, m.baseline.unwrap()].map(|v| (v * density * 100.0).round() / 100.0), [height, base], "{size} px a x{density}");
            // Las letras se apoyan en esa fila.
            let img = t.raster_at(&TextSpec { spans: vec![], text: "H".into(), ..spec }, density);
            assert_eq!(ink_box(&(img.w, img.h, img.rgba.clone()))[3] as f32 + 1.0, base + (img.bleed[1] as f32 * density).round(), "{size} px a x{density}");
        }
        let one = TextSpec { normal_line_height: true, ..with_font("Hxg", "Liberation Sans", 400) };
        assert_eq!(t.raster_spec(&one).rgba, t.raster_spec(&TextSpec { density: Some(1.0), ..one.clone() }).rgba);
    }

    #[test]
    #[cfg(target_os = "linux")]
    fn las_lineas_del_texto_caen_donde_las_pone_chrome() {
        let mut t = TextRasterizer::new();
        if !has(&t, &["Liberation Sans"]) {
            return;
        }
        for (size, under, through, over) in [
            (20.0, (1, 2), (-7, -6), (-20, -19)),
            (24.0, (2, 3), (-9, -8), (-24, -23)),
            (30.0, (2, 4), (-10, -8), (-30, -28)),
            (48.0, (3, 6), (-17, -14), (-47, -44)),
            (55.0, (3, 7), (-19, -15), (-55, -51)),
            (64.0, (4, 9), (-23, -18), (-64, -59)),
            (96.0, (5, 13), (-34, -26), (-96, -88)),
        ] {
            assert_eq!(line_rows(&mut t, size, line(Line::Underline)), under, "subrayado a {size}");
            assert_eq!(line_rows(&mut t, size, line(Line::LineThrough)), through, "tachado a {size}");
            assert_eq!(line_rows(&mut t, size, line(Line::Overline)), over, "línea superior a {size}");
        }
        let own = |thickness, offset| Decoration { thickness: Some(thickness), offset, ..Default::default() };
        assert_eq!(line_rows(&mut t, 48.0, own(12.0, None)), (6, 17));
        assert_eq!(line_rows(&mut t, 48.0, own(5.0, Some(0.0))), (0, 4));
        assert_eq!(line_rows(&mut t, 48.0, own(12.5, Some(7.4))), (7, 19));
        // La línea sigue a la letra de quien la lleva, no a la del tramo.
        let small = Decoration { font_size: Some(24.0), ..Default::default() };
        assert_eq!(line_rows(&mut t, 96.0, small), (2, 3));
    }

    #[test]
    #[cfg(target_os = "linux")]
    fn el_subrayado_salta_lo_que_baja_de_la_linea_base() {
        let mut t = TextRasterizer::new();
        if !has(&t, &["Liberation Sans"]) {
            return;
        }
        // Tramos de línea de "gypqj,;Q" a 48 px en la fila 4 bajo la línea base, sin contar las letras (de una captura de Chrome).
        let spec = |d: Decoration| TextSpec { decorations: vec![d], color: "#000000".into(), ..styled("gypqj,;Q", "Liberation Sans", 48.0) };
        let gaps = |t: &mut TextRasterizer, d: Decoration, row: u32| -> Vec<(u32, u32)> {
            let (with, bare) = (t.raster_spec(&spec(d.clone())), t.raster_spec(&TextSpec { decorations: vec![], ..spec(d) }));
            let y = t.measure(&spec(line(Line::Underline))).baseline.unwrap().round() as u32 + with.bleed[1] + row;
            let ink: Vec<bool> = (PAD as u32 + with.bleed[0]..with.w).map(|x| alpha(&with, x, y) > 128 && alpha(&bare, x, y) < 128).collect();
            let mut out: Vec<(u32, u32)> = vec![];
            for (x, on) in ink.iter().enumerate() {
                match out.last_mut() {
                    Some(l) if *on && l.1 == x as u32 => l.1 += 1,
                    _ if *on => out.push((x as u32, x as u32 + 1)),
                    _ => {}
                }
            }
            out
        };
        let close = |got: Vec<(u32, u32)>, want: &[(u32, u32)]| {
            assert!(got.len() == want.len() && got.iter().zip(want).all(|(a, b)| a.0.abs_diff(b.0) <= 1 && a.1.abs_diff(b.1) <= 1), "{got:?} en vez de {want:?}");
        };
        close(gaps(&mut t, line(Line::Underline), 4), &[(44, 49), (63, 92), (141, 155), (177, 179)]);
        close(gaps(&mut t, Decoration { thickness: Some(12.0), ..line(Line::Underline) }, 12), &[(70, 85), (124, 150)]);
        close(gaps(&mut t, Decoration { thickness: Some(2.0), ..line(Line::Underline) }, 1), &[(0, 17), (25, 34), (42, 52), (60, 95), (103, 105), (114, 119), (126, 132), (139, 157), (166, 179)]);
    }

    #[test]
    fn cada_linea_lleva_el_color_de_quien_la_pone_y_las_de_un_tramo_se_suman_a_las_del_texto() {
        let mut t = TextRasterizer::new();
        let red = TextSpan { color: Some("#ff0000".into()), ..span("MM") };
        let green = Decoration { color: Some("#00ff00".into()), ..line(Line::LineThrough) };
        let s = TextSpec { decorations: vec![line(Line::Underline)], color: "#0000ff".into(), spans: vec![span("MM"), TextSpan { decorations: vec![green], ..red }], ..styled("", "Arial", 80.0) };
        let base = t.measure(&s).baseline.unwrap().round() as u32;
        let img = t.raster_spec(&s);
        let px = |x: u32, y: u32| img.rgba[((y * img.w + x) * 4) as usize..][..4].to_vec();
        let (left, right) = (PAD as u32 + img.bleed[0] + 20, img.w - PAD as u32 - img.bleed[0] - 20);
        let under = img.bleed[1] + base + 6;
        assert_eq!([px(left, under), px(right, under)], [[0, 0, 255, 255], [0, 0, 255, 255]], "el subrayado es del texto, también bajo el tramo rojo");
        let through = (img.bleed[1]..img.bleed[1] + base).any(|y| px(right, y) == [0, 255, 0, 255]);
        assert!(through && !(0..img.h).any(|y| px(left, y) == [0, 255, 0, 255]), "el tachado solo en su tramo");
    }

    #[test]
    fn los_espacios_del_final_de_una_linea_no_se_subrayan() {
        let mut t = TextRasterizer::new();
        let mut wide = |text: &str| {
            let spec = TextSpec { decorations: vec![line(Line::Underline)], ..styled(text, "Arial", 60.0) };
            let row = t.measure(&spec).baseline.unwrap().round() as u32 + 5;
            let img = t.raster_spec(&spec);
            let y = row + img.bleed[1];
            (0..img.w).filter(|&x| alpha(&img, x, y) > 128).count()
        };
        let one = wide("HH");
        assert!(wide("HH   ").abs_diff(one) <= 1);
        assert!(wide("H   H") > one, "los de en medio sí");
    }

    #[test]
    fn ampliado_el_subrayado_sigue_en_su_sitio() {
        let mut t = TextRasterizer::new();
        let spec = TextSpec { decorations: vec![line(Line::Underline)], ..styled("HH", "Arial", 50.0) };
        let (base, big) = (t.raster_spec(&spec), t.raster_at(&spec, 4.0));
        let ((_, y0), (_, y1)) = (ink_rows(&base), ink_rows(&big));
        assert!(((y1 + 1) as f32 / 4.0 - (y0 + 1) as f32).abs() <= 0.5, "acaba en {} y ampliado en {}", y0 + 1, (y1 + 1) as f32 / 4.0);
    }

    #[test]
    fn el_color_del_texto_puede_llevar_alfa_y_flat_pinta_la_silueta_de_un_emoji() {
        let mut t = TextRasterizer::new();
        let img = t.raster_spec(&TextSpec { color: "#ff000080".into(), ..spec("MM", 80.0) });
        assert_eq!(img.rgba.chunks(4).max_by_key(|p| p[3]).unwrap(), [128, 0, 0, 128]);
        let emoji = TextSpec { color: "#000000".into(), ..spec("🔥", 80.0) };
        let has_color = |img: &TextImage| img.rgba.chunks(4).any(|p| p[0].max(p[1]).max(p[2]) > 8);
        if has_color(&t.raster_spec(&emoji)) {
            let flat = t.raster_spec(&TextSpec { flat: true, ..emoji });
            let most = |c: usize| flat.rgba.chunks(4).map(|p| p[c]).max().unwrap();
            assert!([0, 1, 2].map(most) == [0; 3] && most(3) > 250, "{:?}", [0, 1, 2, 3].map(most)); // el de Windows se queda en 253
        }
    }

    // ---------- Elementos en línea con caja: hueco a los lados y qué ocupan en cada línea ----------

    #[test]
    #[cfg(target_os = "linux")]
    fn el_hueco_de_un_tramo_va_pegado_a_sus_letras_y_measure_dice_donde_queda() {
        let mut t = TextRasterizer::new();
        if !has(&t, &["Liberation Sans"]) {
            return;
        }
        let width = |t: &mut TextRasterizer, s: &str| t.measure(&styled(s, "Liberation Sans", 48.0)).width;
        let (a, b) = (width(&mut t, "With "), width(&mut t, "padding"));
        let s = TextSpec { spans: vec![span("With "), TextSpan { pad: Some([14.0, 10.0]), ..span("padding") }, span(" and")], ..styled("", "Liberation Sans", 48.0) };
        let m = t.measure(&s);
        let plain = width(&mut t, "With padding and");
        assert!((m.width - plain - 24.0).abs() < 0.1, "{} en vez de {}", m.width, plain + 24.0);
        assert_eq!(m.parts.len(), 1);
        let [i, x0, x1, base, up, down] = m.parts[0];
        assert_eq!((i, base, up, down), (1.0, m.baseline.unwrap(), 43.0, 10.0));
        assert!((x0 - a).abs() < 0.1 && (x1 - a - b - 24.0).abs() < 0.1, "de {x0} a {x1}");
        // Partido: el hueco de la izquierda va con la primera letra y el de la derecha, con la última.
        let long = TextSpan { pad: Some([14.0, 10.0]), ..span("uno dos tres cuatro cinco") };
        let m = t.measure(&TextSpec { spans: vec![span("a "), long], max_width: Some(260.0), text_align: Some("left".into()), ..styled("", "Liberation Sans", 48.0) });
        assert_eq!(m.parts.len(), m.lines as usize);
        assert!(m.parts.iter().skip(1).all(|p| p[1] == 0.0) && m.parts[0][1] > 0.0);
        let img = t.raster_spec(&s);
        let gap = (a.ceil() as u32 + 2..a as u32 + 13).all(|x| (0..img.h).all(|y| alpha(&img, x + PAD as u32 + img.bleed[0], y) == 0));
        assert!(gap, "en el hueco no hay tinta");
    }

    /// Registra como del proyecto una fuente instalada, con otros nombres, y devuelve su familia de verdad.
    fn borrowed(faces: &[(&str, u16, Option<&str>)], family: &str) -> String {
        borrowed_face(faces, family, Weight::NORMAL, Style::Normal)
    }

    fn borrowed_face(faces: &[(&str, u16, Option<&str>)], family: &str, weight: Weight, style: Style) -> String {
        let t = TextRasterizer::new();
        let family = t.stand_in(family).map_or(family.to_string(), |f| match f { Fam::Name(n) => n, _ => unreachable!() });
        let query = fontdb::Query { families: &[Family::Name(&family)], weight, style, ..Default::default() };
        let id = t.fonts.db().query(&query).expect("falta la fuente de la prueba");
        let bytes = t.fonts.db().with_face_data(id, |d, _| d.to_vec()).unwrap();
        let dir = std::env::temp_dir().join("fullgpu-fonts-test");
        std::fs::create_dir_all(&dir).unwrap();
        let name = format!("{}-{}.ttf", faces[0].0.replace(' ', ""), std::process::id());
        std::fs::write(dir.join(&name), bytes).unwrap();
        let specs: Vec<_> = faces.iter().map(|(f, w, range)| fonts::FontSpec { family: f.to_string(), file: name.clone(), weight: fonts::Weights::One(*w), unicode_range: range.map(str::to_string), ..Default::default() }).collect();
        fonts::register(&specs, dir.to_str().unwrap()).unwrap();
        let _ = std::fs::remove_file(dir.join(&name));
        family
    }

    fn with_font(text: &str, font: &str, weight: u16) -> TextSpec {
        TextSpec { font: Some(font.into()), weight: Some(weight), ..spec(text, 40.0) }
    }

    fn picture(t: &mut TextRasterizer, s: &TextSpec) -> (u32, u32, Vec<u8>) {
        let img = t.raster_spec(s);
        (img.w, img.h, img.rgba)
    }

    #[test]
    fn una_fuente_del_proyecto_sale_como_la_misma_instalada() {
        let real = borrowed(&[("Prestada", 400, None)], "Courier New");
        let mut t = TextRasterizer::new();
        for text in ["Hola iii MMM", "dos\nlíneas"] {
            assert!(picture(&mut t, &with_font(text, "Prestada", 400)) == picture(&mut t, &with_font(text, &real, 400)), "{text}");
            let italic = |font: &str| TextSpec { italic: true, ..with_font(text, font, 400) };
            assert_eq!(t.measure(&italic("prestada, serif")).width, t.measure(&with_font(text, &real, 400)).width);
        }
        assert!(picture(&mut t, &with_font("Hola", "Prestada", 400)) != picture(&mut t, &with_font("Hola", "Arial", 400)));
    }

    #[test]
    fn cada_letra_va_con_la_fuente_que_la_declara() {
        let real = borrowed(&[("Rangos", 400, Some("U+61-7A"))], "Courier New");
        let mut t = TextRasterizer::new();
        let width = |t: &mut TextRasterizer, s: &str, f: &str| t.measure(&with_font(s, f, 400)).width;
        let mixed = width(&mut t, "iiiiWWWW", "Rangos, Arial");
        let parts = width(&mut t, "iiii", &real) + width(&mut t, "WWWW", "Arial");
        assert!((mixed - parts).abs() < 1.0, "{mixed} {parts}");
    }

    #[test]
    fn sin_negrita_en_la_fuente_se_engorda_la_que_hay() {
        borrowed(&[("Una Sola", 400, None)], "Arial");
        let mut t = TextRasterizer::new();
        let ink = |t: &mut TextRasterizer, w: u16| picture(t, &with_font("HHHH", "Una Sola", w)).2.chunks(4).map(|p| p[3] as u64).sum::<u64>() as f32;
        let (thin, thick) = (ink(&mut t, 400), ink(&mut t, 700));
        assert!(thick > thin * 1.1 && thick < thin * 1.6, "{thin} {thick}");
        assert_eq!(ink(&mut t, 500), thin);
    }

    #[test]
    fn una_fuente_que_ya_es_negrita_o_cursiva_no_se_finge_otra_vez() {
        // Declaradas sin decir lo que son: Chrome mira también el archivo.
        borrowed_face(&[("Ya Negrita", 400, None)], "Arial", Weight::BOLD, Style::Normal);
        borrowed_face(&[("Ya Cursiva", 400, None)], "Arial", Weight::NORMAL, Style::Italic);
        let mut t = TextRasterizer::new();
        // Con espaciado todos van por el mismo camino; la imagen de una cursiva lleva más margen a los lados.
        let mut ink = |font: &str, weight, italic| {
            let img = t.raster_spec(&TextSpec { italic, letter_spacing: 1.0, ..with_font("HHII", font, weight) });
            img.rgba.chunks(4 * img.w as usize).map(|row| row.chunks(4).map(|p| p[3]).skip_while(|a| *a == 0).collect::<Vec<_>>()).map(|mut row| {
                row.truncate(row.iter().rposition(|a| *a > 0).map_or(0, |last| last + 1));
                row
            }).collect::<Vec<_>>()
        };
        assert!(ink("Ya Negrita", 700, false) == ink("Ya Negrita", 400, false), "negrita");
        assert!(ink("Ya Cursiva", 400, true) == ink("Ya Cursiva", 400, false), "cursiva");
        assert!(ink("Ya Negrita", 400, true) != ink("Ya Negrita", 400, false), "la que no es cursiva sí se inclina");
    }

    #[test]
    fn un_texto_que_no_pide_las_del_proyecto_no_las_usa() {
        let mut before = TextRasterizer::new();
        let odd = with_font("a\u{2603}\u{16a0}\u{1d400}", "Arial", 400);
        let expected = picture(&mut before, &odd);
        borrowed(&[("Ajena", 400, None)], "Courier New");
        let mut after = TextRasterizer::new();
        picture(&mut after, &with_font("x", "Ajena", 400));
        assert!(picture(&mut after, &odd) == expected);
    }

    #[test]
    fn el_modo_medicion_admite_fuentes_y_dice_las_que_faltan() {
        let real = borrowed(&[("Ya Esta", 400, None)], "Courier New");
        let input = format!(
            "{}\n{}\n{}\n",
            r#"{"fonts":[{"family":"Rota","file":"no-existe.woff2"}],"root":"/tmp"}"#,
            serde_json::json!({ "families": ["Ya Esta, serif", real, "No Existe, sans-serif", "system-ui, No Existe", "-apple-system, Segoe UI, sans-serif"] }),
            r#"{"text":"Hola","fontSize":20,"font":"Ya Esta"}"#
        );
        let mut out = vec![];
        serve_measure(&mut TextRasterizer::new(), input.as_bytes(), &mut out).unwrap();
        let lines: Vec<serde_json::Value> = String::from_utf8(out).unwrap().lines().map(|l| serde_json::from_str(l).unwrap()).collect();
        assert!(lines[0]["error"].as_str().unwrap().contains("no-existe.woff2"));
        let missing: Vec<bool> = lines[1]["families"].as_array().unwrap().iter().map(|f| !f.is_null()).collect();
        assert_eq!(missing, [false, false, true, false, false]);
        assert!(lines[2]["width"].as_f64().unwrap() > 0.0);
    }

    /// Caja de la tinta: [izquierda, arriba, derecha, abajo].
    fn ink_box((w, _, rgba): &(u32, u32, Vec<u8>)) -> [u32; 4] {
        let seen = || rgba.chunks(4).enumerate().filter(|(_, p)| p[3] > 128).map(|(i, _)| (i as u32 % w, i as u32 / w));
        [seen().map(|p| p.0).min().unwrap(), seen().map(|p| p.1).min().unwrap(), seen().map(|p| p.0).max().unwrap(), seen().map(|p| p.1).max().unwrap()]
    }

    #[test]
    fn local_da_la_instalada_con_ese_nombre_completo_y_ninguna_parecida() {
        let real = borrowed(&[("Para Nombre", 400, None)], "Arial");
        fonts::register(&[fonts::FontSpec { family: "Con Local".into(), local: Some(real.clone()), ..Default::default() }], "").unwrap();
        let mut t = TextRasterizer::new();
        assert!(picture(&mut t, &with_font("Hola", "Con Local", 400)) == picture(&mut t, &with_font("Hola", &real, 400)));
        assert!(installed(&format!("{} bold", real.to_lowercase())).is_some());
        assert!(installed(&format!("{real} No Existe")).is_none());
        let none = fonts::FontSpec { family: "Sin Local".into(), local: Some("No Existe".into()), ..Default::default() };
        assert!(fonts::register(&[none], "").unwrap_err().to_string().contains("not installed"));
        let mut out = vec![];
        let ask = serde_json::json!({ "locals": [real, "No Existe"] }).to_string();
        serve_measure(&mut t, ask.as_bytes(), &mut out).unwrap();
        assert_eq!(String::from_utf8(out).unwrap().trim(), r#"{"locals":[true,false]}"#);
    }

    #[test]
    fn las_medidas_de_font_face_mandan_sobre_las_de_la_fuente() {
        let real = borrowed(&[("Sin Tocar", 400, None)], "Arial");
        let own = |family: &str| fonts::FontSpec { family: family.into(), local: Some(real.clone()), ..Default::default() };
        fonts::register(&[
            fonts::FontSpec { ascent_override: Some(1.5), descent_override: Some(0.5), line_gap_override: Some(0.25), ..own("Alta") },
            fonts::FontSpec { size_adjust: Some(1.5), ..own("Grande") },
            fonts::FontSpec { size_adjust: Some(1.5), ascent_override: Some(1.0), descent_override: Some(0.2), line_gap_override: Some(0.0), ..own("Las Dos") },
        ], "").unwrap();
        let mut t = TextRasterizer::new();
        let normal = |font: &str| TextSpec { normal_line_height: true, ..with_font("Hxg", font, 400) };
        let m = t.measure(&normal("Alta"));
        assert_eq!((m.height, m.baseline), (90.0, Some(65.0))); // 40 px: 60 + 20, y 10 de interlineado repartidos
        assert_eq!(m.width, t.measure(&normal("Sin Tocar")).width);
        let m = t.measure(&normal("Las Dos"));
        assert_eq!((m.height, m.baseline), (72.0, Some(60.0))); // size-adjust también cuenta para ellas
        // Con size-adjust sale como la misma fuente a otro tamaño, en ancho y en tinta.
        let big = TextSpec { font_size: 60.0, ..normal("Sin Tocar") };
        assert!((t.measure(&normal("Grande")).width - t.measure(&big).width).abs() < 0.5);
        let (a, b) = (ink_box(&picture(&mut t, &normal("Grande"))), ink_box(&picture(&mut t, &big)));
        assert!((0..2).all(|i| (a[i + 2] - a[i]).abs_diff(b[i + 2] - b[i]) <= 1), "{a:?} {b:?}");
    }

    #[test]
    fn una_linea_con_letras_de_dos_fuentes_mide_lo_que_las_dos() {
        let mono = borrowed(&[("Mezcla", 400, Some("U+20, U+61-7A"))], "Courier New");
        let mut t = TextRasterizer::new();
        let high = |t: &mut TextRasterizer, text: &str, font: &str| t.measure(&TextSpec { normal_line_height: true, ..with_font(text, font, 400) }).height;
        let (one, two, both) = (high(&mut t, "abc", &mono), high(&mut t, "DEF", "Arial"), high(&mut t, "abc DEF", "Mezcla, Arial"));
        assert!(both >= one.max(two), "{one} {two} {both}");
    }

    // ---------- Fuentes de reserva de Linux ----------

    /// La fuente instalada de cada trozo de un texto: el nombre de su familia, si no es la primera de la lista.
    #[cfg(target_os = "linux")]
    fn spares(t: &mut TextRasterizer, text: &str, font: &str, weight: u16) -> Vec<(String, String)> {
        let first = t.face(Some(font), Some(weight), false);
        let split = t.split_faces(text, Some(font), Some(weight), false, Some("en"));
        let name = |fam: &Fam, w: Weight| {
            let id = t.id_of(fam, w, false).unwrap();
            let source = t.fonts.db().face(id).unwrap();
            let real = t.fonts.db().faces().find(|f| f.post_script_name == source.post_script_name && !f.families[0].0.starts_with('\u{1}'));
            real.unwrap().families[0].0.clone()
        };
        split.iter().map(|(r, fam, w)| (text[r.clone()].to_string(), if (fam, *w) == (&first.0, first.1) { String::new() } else { name(fam, *w) })).collect()
    }

    #[test]
    #[cfg(target_os = "linux")]
    fn lo_que_no_tiene_ninguna_fuente_de_la_lista_sale_con_la_de_fontconfig() {
        let mut t = TextRasterizer::new();
        let wanted = |chars: &str, lang: &str| fontconfig::covering(&chars.chars().collect::<Vec<_>>(), lang).map(|f| f.file.clone());
        if !t.installed("Liberation Sans") || wanted("\u{627}", "en").is_none_or(|f| !f.ends_with("/DejaVuSans.ttf")) {
            return; // este sistema elige otras
        }
        let of = |t: &mut TextRasterizer, text: &str| spares(t, text, "Liberation Sans", 400);
        let part = |a: &str, b: &str| (a.to_string(), b.to_string());
        assert_eq!(of(&mut t, "Hola, qué tal"), [], "un texto normal no se trocea");
        assert_eq!(of(&mut t, "Hi \u{645}\u{631}"), [part("Hi ", ""), part("\u{645}\u{631}", "DejaVu Sans")]);
        // La lista se recorre letra a letra, antes que la reserva.
        let list = spares(&mut t, "a\u{2708}", "Liberation Sans, DejaVu Sans Mono", 400);
        assert_eq!(list, [part("a", ""), part("\u{2708}", "DejaVu Sans Mono")]);
        // La caja de Chrome; con la Noto que elige cosmic-text eran 135.
        let tall = t.measure(&TextSpec { font_size: 64.0, normal_line_height: true, ..with_font("\u{645}\u{631}\u{62d}\u{628}\u{627}", "Liberation Sans", 400) });
        assert_eq!(tall.height, 74.0);
        // Un texto del SDK sigue con la reserva de siempre.
        assert_eq!(t.split_faces("Hi \u{645}\u{631}", Some("Liberation Sans"), Some(400), false, None).len(), 0);
    }

    #[test]
    #[cfg(target_os = "linux")]
    fn un_emoji_sale_en_color_y_un_signo_que_no_lo_es_no() {
        let mut t = TextRasterizer::new();
        if fontconfig::covering(&['\u{1f600}'], fontconfig::EMOJI).is_none_or(|f| !f.color) {
            return; // sin una fuente de emojis
        }
        let mut colored = |text: &str, weight: u16| picture(&mut t, &with_font(text, "DejaVu Sans, sans-serif", weight)).2.chunks(4).any(|p| p[3] > 200 && p[0].abs_diff(p[2]) > 60);
        for (text, color) in [("\u{1f600}", true), ("\u{2764}\u{fe0f}", true), ("\u{2764}", false), ("\u{1f600}\u{fe0e}", false), ("1\u{fe0f}\u{20e3}", true), ("1", false)] {
            assert_eq!(colored(text, 400), color, "{text:?}");
        }
        assert!(colored("\u{1f600}", 700), "la negrita fingida no lo borra");
    }

    // ---------- Las del proyecto en trazos, funciones, versalitas y puntos suspensivos ----------

    #[test]
    fn los_puntos_suspensivos_van_con_la_fuente_del_proyecto_que_los_tiene() {
        let real = borrowed(&[("Con Puntos", 400, None), ("Sin Puntos", 400, Some("U+0-7F"))], "Courier New");
        let mut t = TextRasterizer::new();
        let cut = |font: &str| TextSpec { ellipsis: true, max_width: Some(200.0), ..with_font("iiii MMMM iiii MMMM", font, 400) };
        let same = picture(&mut t, &cut(&real));
        assert!(picture(&mut t, &cut("Con Puntos")) == same);
        assert!(picture(&mut t, &cut("Sin Puntos, Arial")) != same);
        // La fuente de lo que se recorta no se mueve de sitio: aquí solo las mayúsculas son de Arial.
        borrowed(&[("Solo Bajas", 400, Some("U+20, U+61-7A, U+2026"))], "Courier New");
        let s = t.layout_styled(&cut("Solo Bajas, Arial"), [1.0; 4]);
        let line = &s.lines[0];
        let faces: Vec<_> = line.line.glyphs.iter().map(|g| (&line.text[g.start..g.end], g.font_id)).collect();
        let of = |c: &str| faces.iter().find(|f| f.0 == c).unwrap().1;
        assert!(of("i") == of("\u{2026}") && of("i") != of("M"), "{faces:?}");
    }

    #[test]
    fn el_trazo_y_las_funciones_llegan_a_las_fuentes_del_proyecto() {
        use crate::layout::Stroke;
        let real = borrowed(&[("Con Trazo", 400, None)], "Arial");
        let mut t = TextRasterizer::new();
        let with = |font: &str, weight| TextSpec { stroke: Some(Stroke { width: 4.0, color: "#FF0000".into(), under: false }), features: [("kern".to_string(), 0)].into(), ..with_font("AVAV", font, weight) };
        assert!(picture(&mut t, &with("Con Trazo", 400)) == picture(&mut t, &with(&real, 400)));
        // Con la negrita fingida, el trazo rodea la letra ya engordada: la caja de la tinta crece lo mismo que sin trazo.
        let wide = |b: [u32; 4]| b[2] - b[0];
        let grown = |t: &mut TextRasterizer, stroke: bool| {
            let of = |t: &mut TextRasterizer, w| { let s = with("Con Trazo", w); wide(ink_box(&picture(t, &if stroke { s } else { TextSpec { stroke: None, ..s } }))) };
            of(t, 700) as i32 - of(t, 400) as i32
        };
        let (plain, stroked) = (grown(&mut t, false), grown(&mut t, true));
        assert!(plain >= 1 && (plain - stroked).abs() <= 1, "{plain} {stroked}");
    }

    // ---------- Trazo, funciones de la fuente, espacios y recorte ----------

    #[test]
    #[cfg(target_os = "linux")]
    fn el_trazo_sigue_el_contorno_por_fuera_y_por_dentro_y_debajo_solo_se_ve_fuera() {
        use crate::layout::Stroke;
        let mut t = TextRasterizer::new();
        if !has(&t, &["Liberation Sans"]) {
            return;
        }
        let base = TextSpec { color: "#0000FF".into(), ..styled("I", "Liberation Sans", 100.0) };
        let plain = t.raster_spec(&base);
        let with = |t: &mut TextRasterizer, under| t.raster_spec(&TextSpec { stroke: Some(Stroke { width: 6.0, color: "#FF0000".into(), under }), ..base.clone() });
        let (over, under) = (with(&mut t, false), with(&mut t, true));
        let count = |img: &TextImage, c: usize| img.rgba.chunks(4).filter(|p| p[c] > 200 && p[3] > 200 && p[2 - c] < 50).count() as f32;
        let (blue, blue_over) = (count(&plain, 2), count(&over, 2));
        assert_eq!(count(&under, 2), blue, "el relleno queda entero encima del trazo");
        assert!(blue_over < blue * 0.5, "medio trazo cae dentro de la letra: {blue_over} de {blue}");
        // Alrededor de una I de unos 9 x 69 px, 3 px por fuera (sin contar los del borde, a medias).
        assert!((300.0..530.0).contains(&count(&under, 0)), "{}", count(&under, 0));
        assert_eq!(t.measure(&base).width, t.measure(&TextSpec { stroke: Some(Stroke { width: 6.0, color: "#FF0000".into(), under: true }), ..base.clone() }).width);
    }

    #[test]
    #[cfg(target_os = "linux")]
    fn cifras_del_mismo_ancho_espacio_entre_palabras_y_sangria() {
        let mut t = TextRasterizer::new();
        if !has(&t, &["Inter", "Liberation Sans"]) {
            return;
        }
        let tab = |text: &str| TextSpec { features: [("tnum".to_string(), 1)].into(), ..styled(text, "Inter", 50.0) };
        assert!((t.measure(&tab("1111")).width - t.measure(&tab("8080")).width).abs() < 0.1);
        assert!(t.measure(&styled("1111", "Inter", 50.0)).width < t.measure(&styled("8080", "Inter", 50.0)).width - 5.0);
        let base = styled("uno dos tres", "Liberation Sans", 40.0);
        let m = t.measure(&base).width;
        assert!((t.measure(&TextSpec { word_spacing: 10.0, ..base.clone() }).width - m - 20.0).abs() < 0.1);
        assert!((t.measure(&TextSpec { indent: 30.0, ..base.clone() }).width - m - 30.0).abs() < 0.1);
        let img = t.raster_spec(&TextSpec { indent: 30.0, ..base });
        assert!(ink_columns(&img, 0..img.h).0 >= 30 + PAD as u32);
    }

    #[test]
    #[cfg(target_os = "linux")]
    fn lo_que_no_cabe_acaba_en_puntos_suspensivos() {
        let mut t = TextRasterizer::new();
        if !has(&t, &["Liberation Sans"]) {
            return;
        }
        let base = TextSpec { max_width: Some(300.0), text_align: Some("left".into()), ..styled("uno dos tres cuatro cinco seis siete ocho nueve diez", "Liberation Sans", 40.0) };
        let one = t.layout_styled(&TextSpec { ellipsis: true, ..base.clone() }, [1.0; 4]);
        assert_eq!(one.lines.len(), 1);
        assert!(one.lines[0].text.ends_with('…') && one.lines[0].text.starts_with("uno dos"), "{}", one.lines[0].text);
        assert!(one.width <= 300.0 && one.width > 260.0, "{}", one.width);
        assert_eq!(&*t.layout_styled(&TextSpec { ellipsis: true, max_width: Some(3000.0), ..base.clone() }, [1.0; 4]).lines[0].text, "uno dos tres cuatro cinco seis siete ocho nueve diez");
        let free = t.layout_styled(&base, [1.0; 4]);
        let two = t.layout_styled(&TextSpec { max_lines: Some(2), ..base.clone() }, [1.0; 4]);
        assert_eq!(two.lines.len(), 2);
        assert_eq!(two.height, free.height / free.lines.len() as f32 * 2.0);
        assert!(two.lines[1].text.ends_with('…') && !two.lines[1].text.ends_with(" …"), "{}", two.lines[1].text);
        assert!(!t.layout_styled(&TextSpec { max_lines: Some(9), ..base.clone() }, [1.0; 4]).lines.last().unwrap().text.ends_with('…'));
        // Un hueco que cae en lo recortado no está en ninguna parte.
        let hole = TextSpan { hole: Some([50.0, 20.0, 20.0]), ..span("\u{fffc}") };
        let m = t.measure(&TextSpec { spans: vec![span("a "), hole.clone(), span(" uno dos tres cuatro cinco seis "), hole], ellipsis: true, ..base });
        assert!(m.holes[0].is_some() && m.holes[1].is_none());
    }

    #[test]
    #[cfg(target_os = "linux")]
    fn donde_se_parte_una_linea() {
        use crate::layout::Breaks;
        let mut t = TextRasterizer::new();
        if !has(&t, &["Liberation Sans"]) {
            return;
        }
        let long = |wrap| TextSpec { max_width: Some(100.0), wrap, ..spec("a extraordinariamente b", 40.0) };
        for styled in [false, true] {
            let mut m = |wrap| t.measure(&TextSpec { normal_line_height: styled, font: Some("Liberation Sans".into()), ..long(wrap) });
            assert_eq!(m(Breaks::Word).lines, 3, "una palabra larga se sale entera");
            assert!(m(Breaks::Word).width > 300.0);
            assert!(m(Breaks::WordOrGlyph).lines > 4 && m(Breaks::WordOrGlyph).width <= 100.0);
            assert!(m(Breaks::Glyph).lines <= m(Breaks::WordOrGlyph).lines);
            // La que se sale empieza en el borde de su caja, aunque esté centrada, y no se corta en el de la imagen.
            for align in ["left", "center", "right"] {
                let img = t.raster_spec(&TextSpec { normal_line_height: styled, font: Some("Liberation Sans".into()), text_align: Some(align.into()), ..long(Breaks::Word) });
                let (x0, x1) = ink_columns(&img, 0..img.h);
                let left = PAD as u32 + img.bleed[0];
                assert!(x0.abs_diff(left) <= 4 && x1 > left + 300 && x1 < img.w - 1, "{align}: {x0}..{x1} de {}, borde en {left}", img.w);
            }
        }
        // Equilibrado: las mismas líneas, más cortas, y centradas en su caja.
        let base = TextSpec { max_width: Some(500.0), text_align: Some("center".into()), ..styled("uno dos tres cuatro cinco", "Liberation Sans", 50.0) };
        let (free, even) = (t.layout_styled(&base, [1.0; 4]), t.layout_styled(&TextSpec { balance: true, ..base.clone() }, [1.0; 4]));
        assert_eq!(free.lines.len(), even.lines.len());
        assert!(even.width < free.width - 20.0, "{} {}", even.width, free.width);
        let first = &even.lines[0].line;
        assert!((first.glyphs[0].x - (500.0 - first.w) / 2.0).abs() < 1.0, "centrada");
    }

    #[test]
    #[cfg(target_os = "linux")]
    fn un_tramo_elevado_sube_sus_letras_y_agranda_la_linea() {
        let mut t = TextRasterizer::new();
        if !has(&t, &["Liberation Sans"]) {
            return;
        }
        let with = |rise| TextSpec { spans: vec![span("x"), TextSpan { rise, font_size: Some(30.0), ..span("2") }], ..styled("", "Liberation Sans", 40.0) };
        let (flat, up) = (t.measure(&with(0.0)), t.measure(&with(20.0)));
        assert!(up.height > flat.height && up.baseline.unwrap() > flat.baseline.unwrap());
        assert_eq!(t.measure(&with(-2.0)).baseline, flat.baseline);
    }
}
