//! La fuente de reserva de cada carácter en Linux, elegida como Chrome: la primera que lo tiene entre todas las instaladas, en el
//! orden en que fontconfig las da para un idioma. La biblioteca se abre la primera vez que hace falta, así que no se necesita para
//! compilar ni para arrancar: sin ella, o en otro sistema, `covering` no encuentra nada y queda la reserva de cosmic-text.

use std::path::Path;

use cosmic_text::fontdb::{FaceInfo, Source};

/// Una fuente instalada.
pub struct Face {
    /// Su posición en la lista de todas las que se han dado: la nombra en este proceso.
    pub id: usize,
    pub file: String,
    pub index: u32,
    pub bold: bool,
    pub color: bool,
    family: String,
    style: String,
    /// Los caracteres que tiene (un FcCharSet, que vive tanto como el proceso).
    chars: usize,
}

/// Idioma con el que se buscan los emojis (el de los signos que son emojis, en BCP 47).
pub const EMOJI: &str = "und-zsye";

/// Terminación del nombre de la cara de una fuente CJK que dibuja los ideogramas como en ese idioma. Chrome se lo pide a la fuente al
/// dar forma al texto (`locl`); sus caras son iguales salvo en eso.
fn region(lang: &str) -> Option<&'static str> {
    let lang = lang.to_ascii_lowercase();
    let parts: Vec<&str> = lang.split(['-', '_']).collect();
    match parts[0] {
        "ja" => Some("JP"),
        "ko" => Some("KR"),
        "zh" if parts.contains(&"hk") || parts.contains(&"mo") => Some("HK"),
        "zh" if parts.contains(&"hant") || parts.contains(&"tw") => Some("TC"),
        "zh" => Some("SC"),
        _ => None,
    }
}

/// La cara de una familia CJK que toca en ese idioma, o ella misma.
fn regional<'a>(face: &'a Face, all: &[&'a Face], lang: &str) -> &'a Face {
    let Some((base, now)) = face.family.rsplit_once(' ').filter(|(base, _)| base.ends_with(" CJK")) else { return face };
    let Some(want) = region(lang).filter(|r| *r != now) else { return face };
    let same = |f: &&&Face| f.file == face.file && f.style == face.style && f.family.strip_prefix(base).is_some_and(|r| r.trim_start() == want);
    all.iter().find(same).copied().unwrap_or(face)
}

impl Face {
    /// Si es esa de una base de fuentes.
    pub fn is(&self, info: &FaceInfo) -> bool {
        match &info.source {
            Source::File(p) | Source::SharedFile(p, _) => info.index == self.index && p == Path::new(&self.file),
            Source::Binary(_) => false,
        }
    }

    pub fn covers(&self, chars: &[char]) -> bool {
        chars.iter().all(|c| system::has(self, *c))
    }
}

/// La primera fuente que tiene todos esos caracteres para un idioma (`lang` de HTML).
pub fn covering(chars: &[char], lang: &str) -> Option<&'static Face> {
    let all = system::sorted(lang);
    let face = all.iter().find(|f| f.covers(chars))?;
    Some(regional(face, &all, lang))
}

/// Si se puede preguntar a fontconfig.
pub fn ready() -> bool {
    system::ready()
}

#[cfg(target_os = "linux")]
mod system {
    use super::Face;
    use std::collections::HashMap;
    use std::ffi::{c_char, c_int, c_void, CStr, CString};
    use std::sync::{Arc, Mutex, OnceLock};

    unsafe extern "C" {
        fn dlopen(name: *const c_char, flags: c_int) -> *mut c_void;
        fn dlsym(lib: *mut c_void, name: *const c_char) -> *mut c_void;
    }
    const RTLD_NOW: c_int = 2;

    type Ptr = *mut c_void;

    #[repr(C)]
    struct FontSet {
        len: c_int,
        room: c_int,
        fonts: *mut Ptr,
    }

    macro_rules! library {
        ($($name:ident: fn($($arg:ty),*) $(-> $ret:ty)?;)*) => {
            /// Las funciones de fontconfig que se usan.
            #[allow(non_snake_case)]
            struct Library { $($name: unsafe extern "C" fn($($arg),*) $(-> $ret)?),* }

            #[allow(non_snake_case)]
            impl Library {
                fn open(name: &CStr) -> Option<Self> {
                    // Las firmas son las de fontconfig/fontconfig.h, que no cambian dentro de libfontconfig.so.1.
                    unsafe {
                        let lib = dlopen(name.as_ptr(), RTLD_NOW);
                        if lib.is_null() {
                            return None;
                        }
                        $(
                            let $name = dlsym(lib, concat!(stringify!($name), "\0").as_ptr().cast());
                            if $name.is_null() {
                                return None;
                            }
                        )*
                        Some(Self { $($name: std::mem::transmute::<Ptr, unsafe extern "C" fn($($arg),*) $(-> $ret)?>($name)),* })
                    }
                }
            }
        };
    }

    library! {
        FcPatternCreate: fn() -> Ptr;
        FcPatternDestroy: fn(Ptr);
        FcPatternAddBool: fn(Ptr, *const c_char, c_int) -> c_int;
        FcPatternAddString: fn(Ptr, *const c_char, *const c_char) -> c_int;
        FcConfigSubstitute: fn(Ptr, Ptr, c_int) -> c_int;
        FcDefaultSubstitute: fn(Ptr);
        FcFontSort: fn(Ptr, Ptr, c_int, *mut Ptr, *mut c_int) -> *mut FontSet;
        FcPatternGetString: fn(Ptr, *const c_char, c_int, *mut *const c_char) -> c_int;
        FcPatternGetInteger: fn(Ptr, *const c_char, c_int, *mut c_int) -> c_int;
        FcPatternGetBool: fn(Ptr, *const c_char, c_int, *mut c_int) -> c_int;
        FcPatternGetCharSet: fn(Ptr, *const c_char, c_int, *mut Ptr) -> c_int;
        FcCharSetHasChar: fn(Ptr, u32) -> c_int;
    }

    fn library() -> Option<&'static Library> {
        static LIBRARY: OnceLock<Option<Library>> = OnceLock::new();
        LIBRARY.get_or_init(|| Library::open(c"libfontconfig.so.1")).as_ref()
    }

    pub fn ready() -> bool {
        library().is_some()
    }

    pub fn has(face: &Face, c: char) -> bool {
        library().is_some_and(|l| unsafe { (l.FcCharSetHasChar)(face.chars as Ptr, c as u32) != 0 })
    }

    type Faces = Arc<Vec<&'static Face>>;

    /// Todas las fuentes, la mejor para ese idioma delante. Ordenarlas cuesta unos milisegundos: se hace una vez por idioma.
    pub fn sorted(lang: &str) -> Faces {
        static SORTED: Mutex<Option<HashMap<String, Faces>>> = Mutex::new(None);
        static KNOWN: Mutex<Vec<&'static Face>> = Mutex::new(vec![]);
        let Some(l) = library() else { return Faces::default() };
        // fontconfig se usa siempre con este cerrojo echado.
        let mut done = SORTED.lock().unwrap_or_else(|e| e.into_inner());
        let done = done.get_or_insert_default();
        if let Some(faces) = done.get(lang) {
            return faces.clone();
        }
        let mut known = KNOWN.lock().unwrap_or_else(|e| e.into_inner());
        let faces: Vec<&'static Face> = sort(l, lang)
            .into_iter()
            .map(|f| {
                let old = known.iter().find(|k| k.file == f.file && k.index == f.index && k.style == f.style).copied();
                old.unwrap_or_else(|| {
                    let new: &'static Face = Box::leak(Box::new(Face { id: known.len(), ..f }));
                    known.push(new);
                    new
                })
            })
            .collect();
        done.entry(lang.into()).or_insert(Arc::new(faces)).clone()
    }

    fn sort(l: &Library, lang: &str) -> Vec<Face> {
        let Ok(lang) = CString::new(lang) else { return vec![] };
        // FcFontSort no copia los datos de las fuentes: la lista no se libera, y los conjuntos de caracteres siguen valiendo.
        unsafe {
            let pattern = (l.FcPatternCreate)();
            (l.FcPatternAddBool)(pattern, c"scalable".as_ptr(), 1);
            (l.FcPatternAddString)(pattern, c"lang".as_ptr(), lang.as_ptr());
            (l.FcConfigSubstitute)(std::ptr::null_mut(), pattern, 0);
            (l.FcDefaultSubstitute)(pattern);
            let mut result = 0;
            let set = (l.FcFontSort)(std::ptr::null_mut(), pattern, 0, std::ptr::null_mut(), &mut result);
            (l.FcPatternDestroy)(pattern);
            if set.is_null() || (*set).fonts.is_null() {
                return vec![];
            }
            std::slice::from_raw_parts((*set).fonts, (*set).len.max(0) as usize).iter().filter_map(|f| face(l, *f)).collect()
        }
    }

    unsafe fn face(l: &Library, font: Ptr) -> Option<Face> {
        unsafe {
            let text = |key: &CStr| {
                let mut v = std::ptr::null();
                ((l.FcPatternGetString)(font, key.as_ptr(), 0, &mut v) == 0 && !v.is_null()).then(|| CStr::from_ptr(v).to_string_lossy().into_owned())
            };
            let number = |key: &CStr| {
                let mut v = 0;
                ((l.FcPatternGetInteger)(font, key.as_ptr(), 0, &mut v) == 0).then_some(v)
            };
            let flag = |key: &CStr| {
                let mut v = 0;
                ((l.FcPatternGetBool)(font, key.as_ptr(), 0, &mut v) == 0).then_some(v != 0)
            };
            let mut chars = std::ptr::null_mut();
            if flag(c"scalable") == Some(false) || (l.FcPatternGetCharSet)(font, c"charset".as_ptr(), 0, &mut chars) != 0 || chars.is_null() {
                return None;
            }
            let file = text(c"file").filter(|f| std::path::Path::new(f).is_file())?;
            Some(Face {
                id: 0,
                file,
                index: number(c"index").unwrap_or(0) as u32 & 0xffff, // lo de arriba es la variante de una fuente variable
                bold: number(c"weight").unwrap_or(0) >= 200,          // FC_WEIGHT_BOLD
                color: flag(c"color") == Some(true),
                family: text(c"family").unwrap_or_default(),
                style: text(c"style").unwrap_or_default(),
                chars: chars as usize,
            })
        }
    }

    #[cfg(test)]
    #[test]
    fn sin_la_biblioteca_no_hay_fuentes_pero_tampoco_errores() {
        assert!(Library::open(c"libno-existe.so.1").is_none());
        assert!(Library::open(c"libc.so.6").is_none(), "una que no tiene sus funciones");
    }
}

#[cfg(not(target_os = "linux"))]
mod system {
    use super::Face;

    pub fn ready() -> bool {
        false
    }

    pub fn has(face: &Face, _: char) -> bool {
        face.chars != 0
    }

    pub fn sorted(_: &str) -> Vec<&'static Face> {
        vec![]
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn cada_idioma_tiene_su_forma_de_los_ideogramas() {
        let of = |lang| region(lang).unwrap_or("-");
        assert_eq!(["ja", "ja-JP", "ko", "zh", "zh-CN", "zh-Hans", "zh-Hant", "zh-TW", "zh-HK", "zh-Hant-HK", "en"].map(of), ["JP", "JP", "KR", "SC", "SC", "SC", "TC", "TC", "HK", "HK", "-"]);
        let face = |id, family: &str| Face { id, file: "a.ttc".into(), index: id as u32, bold: false, color: false, family: family.into(), style: "Regular".into(), chars: 0 };
        let all = [face(0, "Noto Sans CJK JP"), face(1, "Noto Sans CJK KR"), face(2, "Noto Sans Mono CJK SC"), face(3, "Noto Sans CJK SC"), face(4, "Otra")];
        let all: Vec<&Face> = all.iter().collect();
        let pick = |i: usize, lang| regional(all[i], &all, lang).id;
        assert_eq!([pick(1, "ja"), pick(1, "zh-Hans"), pick(1, "en"), pick(1, "zh-HK"), pick(4, "ja")], [0, 3, 1, 1, 4]);
    }

    #[test]
    #[cfg(target_os = "linux")]
    fn la_primera_que_tiene_el_caracter() {
        if !ready() {
            return;
        }
        for (text, lang) in [("a", "en"), ("\u{627}", "en"), ("\u{65e5}", "ja"), ("\u{1f600}", EMOJI)] {
            let chars: Vec<char> = text.chars().collect();
            let Some(face) = covering(&chars, lang) else { continue }; // no hay ninguna instalada
            let data = std::fs::read(&face.file).unwrap();
            let font = swash::FontRef::from_index(&data, face.index as usize).unwrap();
            assert!(chars.iter().all(|c| font.charmap().map(*c) != 0), "{text}: {}", face.file);
            assert!(std::ptr::eq(face, covering(&chars, lang).unwrap()));
        }
        assert!(covering(&['\u{10ffff}'], "en").is_none());
    }
}
