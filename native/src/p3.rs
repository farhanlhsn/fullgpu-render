//! Píxeles de un lienzo en Display P3 (el de Skia, por defecto) a sRGB, como los convierte el navegador al componer: lo que
//! no cabe en sRGB se recorta.
use std::sync::LazyLock;

/// De P3 lineal a sRGB lineal (las dos con blanco D65).
const MATRIX: [[f32; 3]; 3] = [[1.224_940_2, -0.224_940_18, 0.0], [-0.042_056_955, 1.042_057, 0.0], [-0.019_637_555, -0.078_636_05, 1.098_273_6]];
/// Pasos de las tablas: el de entrada es múltiplo de 255, así que un color opaco cae justo en uno.
const STEPS: usize = 255 * 16;
const FINE: usize = 1 << 14;

static LINEAR: LazyLock<Vec<f32>> = LazyLock::new(|| {
    (0..=STEPS).map(|i| i as f32 / STEPS as f32).map(|v| if v <= 0.04045 { v / 12.92 } else { ((v + 0.055) / 1.055).powf(2.4) }).collect()
});
static ENCODED: LazyLock<Vec<u8>> = LazyLock::new(|| {
    let encode = |v: f32| if v <= 0.003_130_8 { v * 12.92 } else { 1.055 * v.powf(1.0 / 2.4) - 0.055 };
    (0..=FINE).map(|i| (encode(i as f32 / FINE as f32) * 255.0).round() as u8).collect()
});

/// Un color premultiplicado.
fn convert([r, g, b, a]: [u8; 4], linear: &[f32], encoded: &[u8]) -> [u8; 4] {
    if a == 0 || (r == g && g == b) {
        return [r, g, b, a]; // los grises son los mismos
    }
    let alpha = a as usize;
    let [r, g, b] = [r, g, b].map(|c| linear[((c as usize * STEPS + alpha / 2) / alpha).min(STEPS)]);
    let [r, g, b] = MATRIX.map(|m| {
        let c = encoded[((m[0] * r + m[1] * g + m[2] * b).clamp(0.0, 1.0) * FINE as f32 + 0.5) as usize];
        ((c as usize * alpha + 127) / 255) as u8
    });
    [r, g, b, a]
}

/// Convierte píxeles RGBA premultiplicados, repartidos entre varios hilos si son muchos.
pub fn to_srgb(rgba: &mut [u8]) {
    let (linear, encoded): (&[f32], &[u8]) = (&LINEAR, &ENCODED);
    let part = (rgba.len() / 4).div_ceil(4).max(1 << 16) * 4;
    let run = |pixels: &mut [u8]| {
        let mut last = ([0; 4], [0; 4]); // casi siempre se repite el de al lado
        for px in pixels.as_chunks_mut::<4>().0 {
            if *px != last.0 {
                last = (*px, convert(*px, linear, encoded));
            }
            *px = last.1;
        }
    };
    std::thread::scope(|s| {
        let mut parts = rgba.chunks_mut(part);
        let first = parts.next();
        parts.for_each(|p| _ = s.spawn(move || run(p)));
        first.into_iter().for_each(run);
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn da_los_colores_de_chrome() {
        // Un <canvas> con drawingBufferColorSpace = "display-p3", capturado en sRGB.
        let mut px = [[0x22, 0xc5, 0x5e, 255], [0x1d, 0x4e, 0xd8, 255], [0x7d, 0xd3, 0xfc, 255], [255, 0, 0, 255], [90, 90, 90, 255], [0; 4]].concat();
        to_srgb(&mut px);
        assert_eq!(px, [[0, 201, 79, 255], [0, 79, 224, 255], [91, 214, 255, 255], [255, 0, 0, 255], [90, 90, 90, 255], [0; 4]].concat());
    }

    #[test]
    fn respeta_el_alfa_y_da_lo_mismo_repartido_entre_hilos() {
        let one: Vec<u8> = (0..200_000u32).flat_map(|i| [0x11, 0x62, 0x2f, 128].map(|c: u8| if i % 7 == 0 { c } else { c / 2 })).collect();
        let mut all = one.clone();
        to_srgb(&mut all);
        // La mitad de #22c55e ya convertido (0, 201, 79); la entrada premultiplicada está redondeada: a un nivel como mucho.
        assert!(all.iter().zip([0u8, 101, 40, 128]).all(|(a, b)| a.abs_diff(b) <= 1), "{:?}", &all[..4]);
        let mut alone = one[one.len() - 28..].to_vec();
        to_srgb(&mut alone);
        assert_eq!(all[all.len() - 28..], alone);
    }
}
