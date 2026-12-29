//! Trozos de un texto que van enteros en una misma fuente: una letra con sus marcas o un emoji con lo que lo cambia.

use std::ops::Range;

use unicode_script::{Script, UnicodeScript};

/// Caracteres que salen como emoji si no se dice otra cosa (`Emoji_Presentation` de Unicode 17).
const PRESENTATION: [(u32, u32); 81] = [
    (0x231a, 0x231b), (0x23e9, 0x23ec), (0x23f0, 0x23f0), (0x23f3, 0x23f3), (0x25fd, 0x25fe), (0x2614, 0x2615),
    (0x2648, 0x2653), (0x267f, 0x267f), (0x2693, 0x2693), (0x26a1, 0x26a1), (0x26aa, 0x26ab), (0x26bd, 0x26be),
    (0x26c4, 0x26c5), (0x26ce, 0x26ce), (0x26d4, 0x26d4), (0x26ea, 0x26ea), (0x26f2, 0x26f3), (0x26f5, 0x26f5),
    (0x26fa, 0x26fa), (0x26fd, 0x26fd), (0x2705, 0x2705), (0x270a, 0x270b), (0x2728, 0x2728), (0x274c, 0x274c),
    (0x274e, 0x274e), (0x2753, 0x2755), (0x2757, 0x2757), (0x2795, 0x2797), (0x27b0, 0x27b0), (0x27bf, 0x27bf),
    (0x2b1b, 0x2b1c), (0x2b50, 0x2b50), (0x2b55, 0x2b55), (0x1f004, 0x1f004), (0x1f0cf, 0x1f0cf), (0x1f18e, 0x1f18e),
    (0x1f191, 0x1f19a), (0x1f1e6, 0x1f1ff), (0x1f201, 0x1f201), (0x1f21a, 0x1f21a), (0x1f22f, 0x1f22f), (0x1f232, 0x1f236),
    (0x1f238, 0x1f23a), (0x1f250, 0x1f251), (0x1f300, 0x1f320), (0x1f32d, 0x1f335), (0x1f337, 0x1f37c), (0x1f37e, 0x1f393),
    (0x1f3a0, 0x1f3ca), (0x1f3cf, 0x1f3d3), (0x1f3e0, 0x1f3f0), (0x1f3f4, 0x1f3f4), (0x1f3f8, 0x1f43e), (0x1f440, 0x1f440),
    (0x1f442, 0x1f4fc), (0x1f4ff, 0x1f53d), (0x1f54b, 0x1f54e), (0x1f550, 0x1f567), (0x1f57a, 0x1f57a), (0x1f595, 0x1f596),
    (0x1f5a4, 0x1f5a4), (0x1f5fb, 0x1f64f), (0x1f680, 0x1f6c5), (0x1f6cc, 0x1f6cc), (0x1f6d0, 0x1f6d2), (0x1f6d5, 0x1f6d8),
    (0x1f6dc, 0x1f6df), (0x1f6eb, 0x1f6ec), (0x1f6f4, 0x1f6fc), (0x1f7e0, 0x1f7eb), (0x1f7f0, 0x1f7f0), (0x1f90c, 0x1f93a),
    (0x1f93c, 0x1f945), (0x1f947, 0x1f9ff), (0x1fa70, 0x1fa7c), (0x1fa80, 0x1fa8a), (0x1fa8e, 0x1fac6), (0x1fac8, 0x1fac8),
    (0x1facd, 0x1fadc), (0x1fadf, 0x1faea), (0x1faef, 0x1faf8),
];

fn is_emoji(c: char) -> bool {
    let at = PRESENTATION.partition_point(|(_, last)| *last < c as u32);
    PRESENTATION.get(at).is_some_and(|(first, _)| *first <= c as u32)
}

const ZWJ: char = '\u{200d}';

/// Lo que no se ve y no hace falta que tenga la fuente: uniones, selectores de variante, marcas de dirección y etiquetas.
pub fn is_hidden(c: char) -> bool {
    matches!(c as u32, 0x200b..=0x200f | 0x202a..=0x202e | 0x2060..=0x2064 | 0x2066..=0x2069 | 0xfe00..=0xfe0f | 0xfeff | 0xe0000..=0xe01ef) || c.is_control()
}

/// Un trozo, y si es un emoji.
#[derive(Debug, PartialEq)]
pub struct Cluster {
    pub range: Range<usize>,
    pub emoji: bool,
}

pub fn clusters(text: &str) -> Vec<Cluster> {
    let mut out = vec![];
    let mut chars = text.char_indices().peekable();
    while let Some((start, c)) = chars.next() {
        let flag = |c: char| matches!(c as u32, 0x1f1e6..=0x1f1ff);
        let mut end = start + c.len_utf8();
        let mut emoji = is_emoji(c);
        let mut last = c;
        while let Some(&(at, n)) = chars.peek() {
            match n {
                '\u{fe0f}' | '\u{1f3fb}'..='\u{1f3ff}' => emoji = true,
                '\u{fe0e}' => emoji = false,
                _ if last == ZWJ && emoji => {} // el siguiente de una secuencia
                _ if flag(n) && last == c && flag(c) && at == start + c.len_utf8() => {}
                _ if is_hidden(n) && !n.is_control() || n.script() == Script::Inherited => {}
                _ => break,
            }
            last = n;
            end = at + n.len_utf8();
            chars.next();
        }
        out.push(Cluster { range: start..end, emoji });
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn cada_letra_va_con_sus_marcas_y_cada_emoji_entero() {
        let of = |text: &str| clusters(text).into_iter().map(|c| (text[c.range.clone()].chars().count(), c.emoji)).collect::<Vec<_>>();
        assert_eq!(of("ab"), [(1, false), (1, false)]);
        assert_eq!(of("e\u{301}\u{302}x"), [(3, false), (1, false)]);
        assert_eq!(of("\u{628}\u{64e}\u{200d}\u{628}"), [(3, false), (1, false)], "una unión entre letras no las junta");
        assert_eq!(of("\u{1f600}\u{2764}"), [(1, true), (1, false)]);
        assert_eq!(of("\u{2764}\u{fe0f}\u{1f600}\u{fe0e}"), [(2, true), (2, false)]);
        assert_eq!(of("\u{1f44d}\u{1f3fd}\u{1f468}\u{200d}\u{1f469}\u{200d}\u{1f467}"), [(2, true), (5, true)]);
        assert_eq!(of("\u{1f1ea}\u{1f1f8}\u{1f1eb}\u{1f1f7}"), [(2, true), (2, true)]);
        assert_eq!(of("1\u{fe0f}\u{20e3}1"), [(3, true), (1, false)]);
        assert_eq!(of("a\n\u{1f600}"), [(1, false), (1, false), (1, true)]);
    }
}
