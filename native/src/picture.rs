//! Lo que le falta a una imagen recién decodificada para dibujarla como un navegador: girarla como diga su EXIF y llevar
//! versiones reducidas para cuando se vea a menos de la mitad de su tamaño.
use crate::text::TextImage;

/// Orientación EXIF (1 a 8) de los bytes de un JPEG o un PNG; 1 si no la dice. Los demás formatos no la llevan en cuenta.
pub fn orientation(file: &[u8]) -> u8 {
    let be16 = |at: usize| Some(usize::from(u16::from_be_bytes(file.get(at..at + 2)?.try_into().ok()?)));
    let be32 = |at: usize| Some(u32::from_be_bytes(file.get(at..at + 4)?.try_into().ok()?) as usize);
    let found = if file.starts_with(&[0xff, 0xd8]) {
        let mut at = 2;
        loop {
            // Segmentos hasta los datos de la imagen (SOS).
            let (Some(&[0xff, marker]), Some(len)) = (file.get(at..at + 2), be16(at + 2)) else { break None };
            if marker == 0xda {
                break None;
            }
            let body = file.get(at + 4..at + 2 + len);
            if let (0xe1, Some(tiff)) = (marker, body.and_then(|b| b.strip_prefix(b"Exif\0\0"))) {
                break tagged(tiff);
            }
            at += 2 + len;
        }
    } else if file.starts_with(b"\x89PNG") {
        let mut at = 8;
        loop {
            let (Some(len), Some(kind)) = (be32(at), file.get(at + 4..at + 8)) else { break None };
            if kind == b"eXIf" {
                break file.get(at + 8..at + 8 + len).and_then(tagged);
            }
            at += 12 + len;
        }
    } else {
        None
    };
    found.filter(|o| (1..=8).contains(o)).unwrap_or(1)
}

/// La etiqueta de orientación (0x0112) del primer directorio de un TIFF.
fn tagged(tiff: &[u8]) -> Option<u8> {
    let little = tiff.starts_with(b"II");
    let u16_at = |at: usize| {
        let b = tiff.get(at..at + 2)?.try_into().ok()?;
        Some(if little { u16::from_le_bytes(b) } else { u16::from_be_bytes(b) })
    };
    let b = tiff.get(4..8)?.try_into().ok()?;
    let dir = (if little { u32::from_le_bytes(b) } else { u32::from_be_bytes(b) }) as usize;
    let entry = (0..usize::from(u16_at(dir)?)).map(|k| dir + 2 + 12 * k).find(|&at| u16_at(at) == Some(0x0112))?;
    u8::try_from(u16_at(entry + 8)?).ok()
}

/// Gira (y refleja) una imagen guardada con esa orientación para verla derecha.
pub fn upright(img: TextImage, orientation: u8) -> TextImage {
    if orientation <= 1 {
        return img;
    }
    let (sw, sh) = (img.w, img.h);
    let (w, h) = if orientation >= 5 { (sh, sw) } else { (sw, sh) };
    let mut rgba = Vec::with_capacity(img.rgba.len());
    for y in 0..h {
        for x in 0..w {
            let (sx, sy) = match orientation {
                2 => (sw - 1 - x, y),
                3 => (sw - 1 - x, sh - 1 - y),
                4 => (x, sh - 1 - y),
                5 => (y, x),
                6 => (y, sh - 1 - x),
                7 => (sw - 1 - y, sh - 1 - x),
                _ => (sw - 1 - y, x),
            };
            let at = ((sy * sw + sx) * 4) as usize;
            rgba.extend_from_slice(&img.rgba[at..at + 4]);
        }
    }
    TextImage { w, h, rgba, ..img }
}

/// Tamaño de los niveles de una imagen: cada uno, la mitad del anterior, hasta que un lado mide un píxel.
pub fn levels(w: u32, h: u32) -> impl Iterator<Item = [u32; 2]> {
    std::iter::successors(Some([w, h]), |&[w, h]| (w > 1 && h > 1).then_some([w / 2, h / 2]))
}

/// Pone detrás de los píxeles de una imagen los de sus versiones reducidas (ver `levels`).
pub fn with_levels(mut img: TextImage) -> TextImage {
    let mut from = 0;
    let mut size = [img.w, img.h];
    for next in levels(img.w, img.h).skip(1) {
        let small = halve(&img.rgba[from..], size, next);
        from = img.rgba.len();
        img.rgba.extend_from_slice(&small);
        size = next;
    }
    img
}

/// Una imagen con sus versiones reducidas, sin las que no quepan en una textura de `max_side` px de lado.
pub fn fitting(mut img: TextImage, max_side: u32) -> TextImage {
    let mut skipped = 0;
    for [w, h] in levels(img.w, img.h) {
        (img.w, img.h) = (w, h);
        if w.max(h) <= max_side {
            break;
        }
        skipped += w as usize * h as usize * 4;
    }
    img.rgba.drain(..skipped);
    img
}

/// Media de cada bloque de 2 x 2; por el lado impar, de tres con el del medio contado dos veces.
fn halve(src: &[u8], [w, h]: [u32; 2], [nw, nh]: [u32; 2]) -> Vec<u8> {
    let taps = |odd: bool| -> &'static [(usize, u32)] { if odd { &[(0, 1), (1, 2), (2, 1)] } else { &[(0, 1), (1, 1)] } };
    let (across, down) = (taps(w % 2 == 1), taps(h % 2 == 1));
    let total: u32 = across.iter().map(|t| t.1).sum::<u32>() * down.iter().map(|t| t.1).sum::<u32>();
    let row = w as usize * 4;
    let mut out = Vec::with_capacity((nw * nh * 4) as usize);
    for y in 0..nh as usize {
        for x in 0..nw as usize {
            let mut sum = [total / 2; 4];
            for &(dy, wy) in down {
                for &(dx, wx) in across {
                    let at = (y * 2 + dy) * row + (x * 2 + dx) * 4;
                    for (s, &v) in sum.iter_mut().zip(&src[at..at + 4]) {
                        *s += u32::from(v) * wx * wy;
                    }
                }
            }
            out.extend(sum.map(|s| (s / total) as u8));
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    fn gray(w: u32, h: u32, v: &[u8]) -> TextImage {
        TextImage { w, h, rgba: v.iter().flat_map(|&v| [v, v, v, 255]).collect(), ..Default::default() }
    }
    fn reds(rgba: &[u8]) -> Vec<u8> {
        rgba.chunks(4).map(|p| p[0]).collect()
    }

    #[test]
    fn gira_una_foto_como_dice_su_exif() {
        // Guardada como 1 2 3 / 4 5 6.
        let shown = |o| {
            let img = upright(gray(3, 2, &[1, 2, 3, 4, 5, 6]), o);
            ([img.w, img.h], reds(&img.rgba))
        };
        assert_eq!(shown(1), ([3, 2], vec![1, 2, 3, 4, 5, 6]));
        assert_eq!(shown(2), ([3, 2], vec![3, 2, 1, 6, 5, 4]));
        assert_eq!(shown(3), ([3, 2], vec![6, 5, 4, 3, 2, 1]));
        assert_eq!(shown(4), ([3, 2], vec![4, 5, 6, 1, 2, 3]));
        assert_eq!(shown(5), ([2, 3], vec![1, 4, 2, 5, 3, 6]));
        assert_eq!(shown(6), ([2, 3], vec![4, 1, 5, 2, 6, 3]));
        assert_eq!(shown(7), ([2, 3], vec![6, 3, 5, 2, 4, 1]));
        assert_eq!(shown(8), ([2, 3], vec![3, 6, 2, 5, 1, 4]));
    }

    #[test]
    fn una_imagen_mayor_que_una_textura_se_queda_en_la_primera_mitad_que_quepa() {
        let of = |side| {
            let img = fitting(with_levels(gray(8, 2, &[9; 16])), side);
            ([img.w, img.h], img.rgba.len() / 4)
        };
        assert_eq!(of(8), ([8, 2], 16 + 4));
        assert_eq!(of(7), ([4, 1], 4));
    }

    #[test]
    fn lee_la_orientacion_de_un_jpeg_y_de_un_png() {
        let tiff = |little: bool, o: u8| -> Vec<u8> {
            if little { [b"II*\0\x08\0\0\0\x01\0\x12\x01\x03\0\x01\0\0\0".as_slice(), &[o, 0, 0, 0]].concat() } else { [b"MM\0*\0\0\0\x08\0\x01\x01\x12\0\x03\0\0\0\x01\0".as_slice(), &[o, 0, 0]].concat() }
        };
        let jpeg = |t: &[u8]| [b"\xff\xd8\xff\xe0\0\x04ab\xff\xe1".as_slice(), &(t.len() as u16 + 8).to_be_bytes(), b"Exif\0\0", t, b"\xff\xda\0\x02"].concat();
        assert_eq!(orientation(&jpeg(&tiff(true, 6))), 6);
        assert_eq!(orientation(&jpeg(&tiff(false, 8))), 8);
        assert_eq!(orientation(&jpeg(&tiff(false, 9))), 1, "fuera de rango");
        assert_eq!(orientation(&jpeg(b"II")), 1, "cortado");
        assert_eq!(orientation(b"\xff\xd8\xff\xda\0\x02"), 1);
        let t = tiff(true, 3);
        assert_eq!(orientation(&[b"\x89PNG\r\n\x1a\n\0\0\0\x01IHDRxcrc.".as_slice(), &(t.len() as u32).to_be_bytes(), b"eXIf", &t].concat()), 3);
        assert_eq!(orientation(b"RIFF"), 1);
        assert_eq!(orientation(b""), 1);
    }

    #[test]
    fn cada_nivel_es_la_media_del_anterior() {
        assert_eq!(levels(9, 4).collect::<Vec<_>>(), [[9, 4], [4, 2], [2, 1]]);
        let img = with_levels(gray(4, 2, &[0, 10, 20, 30, 40, 50, 60, 70]));
        assert_eq!(reds(&img.rgba), [0, 10, 20, 30, 40, 50, 60, 70, 25, 45]);
        // Con un lado impar no se pierde ninguna columna.
        let img = with_levels(gray(3, 2, &[0, 100, 200, 0, 100, 200]));
        assert_eq!(reds(&img.rgba)[6..], [100]);
    }
}
