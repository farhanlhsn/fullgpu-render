//! Formatos en los que un fotograma sale de la GPU: qué planos tiene cada uno y cómo quedan en el buffer que se lee (o que
//! comparte con CUDA). El de por defecto, NV12, es el de siempre; los demás los convierte shaders/rgb_to_planes.wgsl.

use serde::Deserialize;

use crate::ffmpeg::padded_row;

#[derive(Deserialize, Clone, Copy, PartialEq, Eq, Debug, Default)]
#[serde(rename_all = "lowercase")]
pub enum Pixels {
    #[default]
    Nv12,
    P010le,
    Yuv444p,
    /// 4:4:4 de 10 bits puestos arriba en 16, como los quiere NVENC.
    Yuv444p16le,
    Yuv420p10le,
    Yuv422p,
    Yuv422p10le,
    Yuv444p10le,
    Yuva420p,
    Yuva444p10le,
    /// Los de JPEG: BT.601 de rango completo.
    Yuvj420p,
    Yuvj444p,
    Rgba,
}

/// Matriz, primarias y curva del YUV.
#[derive(Deserialize, Clone, Copy, PartialEq, Eq, Debug, Default)]
pub enum Color {
    #[default]
    #[serde(rename = "bt709")]
    Bt709,
    #[serde(rename = "bt2020-ncl")]
    Bt2020,
    /// HDR (BT.2100): los colores de BT.2020 con la curva PQ, que dice los nits de cada uno, o con la HLG, de la televisión.
    #[serde(rename = "bt2020-pq")]
    Pq,
    #[serde(rename = "bt2020-hlg")]
    Hlg,
}

impl Color {
    pub fn hdr(self) -> bool {
        matches!(self, Color::Pq | Color::Hlg)
    }
}

/// Qué lleva un plano; el número es el `part` del shader.
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum Part {
    Y = 0,
    U = 1,
    V = 2,
    Uv = 3,
    A = 4,
    Rgba = 5,
}

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub struct Plane {
    pub part: Part,
    /// Píxeles por muestra, a lo ancho y a lo alto.
    pub div: [u32; 2],
    pub w: u32,
    pub h: u32,
    /// Dónde empieza en el buffer, bytes útiles de cada fila y lo que ocupa con su relleno.
    pub offset: u64,
    pub row: u32,
    pub pitch: u32,
}

impl Pixels {
    /// Nombre en ffmpeg.
    pub fn name(self) -> &'static str {
        use Pixels::*;
        match self {
            Nv12 => "nv12",
            P010le => "p010le",
            Yuv444p => "yuv444p",
            Yuv444p16le => "yuv444p16le",
            Yuv420p10le => "yuv420p10le",
            Yuv422p => "yuv422p",
            Yuv422p10le => "yuv422p10le",
            Yuv444p10le => "yuv444p10le",
            Yuva420p => "yuva420p",
            Yuva444p10le => "yuva444p10le",
            Yuvj420p => "yuvj420p",
            Yuvj444p => "yuvj444p",
            Rgba => "rgba",
        }
    }

    pub fn bits(self) -> u32 {
        use Pixels::*;
        match self {
            P010le | Yuv444p16le | Yuv420p10le | Yuv422p10le | Yuv444p10le | Yuva444p10le => 10,
            _ => 8,
        }
    }

    /// Bits que sobran por debajo del valor.
    pub fn lift(self) -> u32 {
        if matches!(self, Pixels::P010le | Pixels::Yuv444p16le) { 6 } else { 0 }
    }

    pub fn alpha(self) -> bool {
        matches!(self, Pixels::Yuva420p | Pixels::Yuva444p10le | Pixels::Rgba)
    }

    pub fn jpeg(self) -> bool {
        matches!(self, Pixels::Yuvj420p | Pixels::Yuvj444p)
    }

    /// Los planos de un fotograma de `w` x `h`, uno detrás de otro y con las filas como las pide wgpu.
    pub fn planes(self, w: u32, h: u32) -> Vec<Plane> {
        use Part::*;
        let chroma = match self {
            Pixels::Nv12 | Pixels::P010le | Pixels::Yuv420p10le | Pixels::Yuva420p | Pixels::Yuvj420p => [2, 2],
            Pixels::Yuv422p | Pixels::Yuv422p10le => [2, 1],
            _ => [1, 1],
        };
        let parts: &[Part] = match self {
            Pixels::Nv12 | Pixels::P010le => &[Y, Uv],
            Pixels::Yuva420p | Pixels::Yuva444p10le => &[Y, U, V, A],
            Pixels::Rgba => &[Rgba],
            _ => &[Y, U, V],
        };
        let sample = if self.bits() > 8 { 2 } else { 1 };
        let mut offset = 0;
        parts
            .iter()
            .map(|&part| {
                let div = if matches!(part, U | V | Uv) { chroma } else { [1, 1] };
                let (w, h) = (w.div_ceil(div[0]), h.div_ceil(div[1]));
                let row = w * sample * match part { Uv => 2, Rgba => 4, _ => 1 };
                let plane = Plane { part, div, w, h, offset, row, pitch: padded_row(row) };
                offset += plane.pitch as u64 * h as u64;
                plane
            })
            .collect()
    }

    /// Bytes del buffer en el que caben los planos.
    pub fn size(self, w: u32, h: u32) -> u64 {
        self.planes(w, h).last().map_or(0, |p| p.offset + p.pitch as u64 * p.h as u64)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn el_nv12_queda_en_el_buffer_como_siempre() {
        let [y, uv] = Pixels::Nv12.planes(642, 360)[..] else { panic!() };
        assert_eq!((y.w, y.h, y.offset, y.row, y.pitch), (642, 360, 0, 642, 768));
        assert_eq!((uv.w, uv.h, uv.offset, uv.row, uv.pitch), (321, 180, 768 * 360, 642, 768));
        assert_eq!(Pixels::Nv12.size(642, 360), 768 * 540);
    }

    #[test]
    fn los_planos_de_cada_formato_suman_lo_que_espera_ffmpeg() {
        // Bytes por píxel de un fotograma compacto, como `-f rawvideo`.
        use Pixels::*;
        for (p, bytes) in [(Nv12, 1.5), (P010le, 3.0), (Yuv444p, 3.0), (Yuv444p16le, 6.0), (Yuv420p10le, 3.0), (Yuv422p, 2.0), (Yuv422p10le, 4.0), (Yuv444p10le, 6.0), (Yuva420p, 2.5), (Yuva444p10le, 8.0), (Yuvj420p, 1.5), (Yuvj444p, 3.0), (Rgba, 4.0)] {
            let total: u32 = p.planes(640, 360).iter().map(|p| p.row * p.h).sum();
            assert_eq!(total as f32, 640.0 * 360.0 * bytes, "{}", p.name());
            assert_eq!(serde_json::from_str::<Pixels>(&format!("\"{}\"", p.name())).unwrap(), p);
        }
    }

    #[test]
    fn un_tamano_impar_no_pierde_la_ultima_fila_de_color() {
        let p = Pixels::Yuvj420p.planes(5, 3);
        assert_eq!((p[1].w, p[1].h), (3, 2));
    }
}
