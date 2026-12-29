//! A qué tamaño conviene rasterizar lo que se dibuja ampliado para que no se vea borroso.

/// Hasta esta ampliación el raster normal se ve igual de nítido que uno a medida (comparado con Chrome).
pub const SOFT_FROM: f32 = 1.25;

/// Bytes de un solo raster.
pub const MAX_RASTER: f32 = (64 << 20) as f32;

/// Ampliación con la que se rasteriza un texto que se dibuja a escala `scale` (sobre la de la salida): 1 si basta el normal; si no, x2, x4, x8...
/// (la siguiente a la del dibujo). Son fijas para que un fotograma suelto (`still`) salga igual que en el vídeo.
pub fn step(scale: f32) -> u32 {
    if scale <= SOFT_FROM {
        1
    } else {
        (scale.min(1024.0).ceil() as u32).next_power_of_two()
    }
}

/// Lo que de verdad se amplía un raster normal de `size` px en una salida ampliada `base` veces: `base * step`, si cabe en una
/// textura y no gasta demasiado.
pub fn enlarge(step: u32, base: f32, size: [u32; 2], max_side: u32) -> f32 {
    let wanted = base * step as f32;
    if wanted <= 1.0 {
        return wanted;
    }
    let [w, h] = size.map(|v| v.max(1) as f32);
    let side = (max_side - 1) as f32;
    let k = wanted.min(side / w).min(side / h).min((MAX_RASTER / (w * h * 4.0)).sqrt());
    if k < wanted && k <= SOFT_FROM {
        1.0
    } else {
        k
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_su_tamano_o_casi_basta_el_raster_normal_y_si_no_el_doble_el_cuadruple() {
        assert_eq!([0.5, 1.0, 1.25, 1.3, 2.0, 2.1, 5.0, 9000.0].map(step), [1, 1, 1, 2, 2, 4, 8, 1024]);
    }

    #[test]
    fn un_raster_ampliado_cabe_en_una_textura_y_no_pasa_de_64_mb() {
        assert_eq!(enlarge(4, 1.0, [500, 100], 8192), 4.0);
        assert_eq!(enlarge(1, 1.0, [500, 100], 8192), 1.0);
        assert_eq!(enlarge(16, 1.0, [1000, 50], 8192), 8.191);
        let k = enlarge(4, 1.0, [1600, 1200], 8192);
        assert!((1600.0 * k * 1200.0 * k * 4.0 - MAX_RASTER).abs() < 100.0, "{k}");
        assert_eq!(enlarge(2, 1.0, [7000, 50], 8192), 1.0, "ampliarlo tan poco no merece la pena");
    }

    #[test]
    fn con_la_salida_ampliada_el_raster_normal_es_el_de_ese_tamano() {
        assert_eq!([1.5, 0.25, 1.1].map(|base| enlarge(1, base, [500, 100], 8192)), [1.5, 0.25, 1.1]);
        assert_eq!(enlarge(2, 1.5, [500, 100], 8192), 3.0);
        assert_eq!(enlarge(2, 1.5, [4000, 50], 8192), 8191.0 / 4000.0);
    }
}
