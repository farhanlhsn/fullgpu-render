//! LUT en formato .cube (el de Adobe y el de DaVinci Resolve, que puede llevar las dos tablas): de texto a la textura que lee
//! `gr_lut` en grade.wgsl. El reproductor web hace lo mismo en browser/player/cube.mjs.

use crate::text::TextImage;

/// Téxeles de una fila.
const ROW: usize = 1024;
/// Los de antes de los colores: ver `table` en grade.wgsl.
const HEAD: usize = 8;
/// Puntos por lado de una tabla de 3 dimensiones. Con más no cabría en todas las GPU, y nadie las hace.
const MAX_SIDE: usize = 128;
const MAX_LINE: usize = 65536;

/// Coma flotante de 16 bits, la de la textura. Lo que no cabe se queda en el mayor.
fn half(v: f32) -> u16 {
    let bits = v.clamp(-65504.0, 65504.0).to_bits();
    let sign = (bits >> 16 & 0x8000) as u16;
    let m = f32::from_bits(bits & 0x7fff_ffff);
    if m < 6.103_515_6e-5 {
        return sign | (m * 16_777_216.0).round_ties_even() as u16; // subnormales: pasos de 2^-24
    }
    // Se suma medio paso (al par más cercano) antes de quitar los 13 bits que sobran.
    let b = m.to_bits() - (112 << 23);
    let up = b & 0x1fff > 0x1000 || b & 0x3fff == 0x3000;
    sign | ((b >> 13) + u32::from(up)) as u16
}

struct Table {
    size: usize,
    range: [[f32; 3]; 2],
}

/// La textura de un .cube: `rgba` son téxeles de cuatro números de 16 bits.
pub fn parse(text: &str) -> anyhow::Result<TextImage> {
    let new = || Table { size: 0, range: [[0.0; 3], [1.0; 3]] };
    let (mut line, mut side) = (new(), new());
    let mut colors: Vec<[f32; 3]> = vec![];
    for (i, row) in text.trim_start_matches('\u{feff}').lines().enumerate() {
        let row = row.split('#').next().unwrap_or("").trim();
        let Some(first) = row.split_whitespace().next() else { continue };
        let bad = || anyhow::anyhow!("line {} is not understood", i + 1);
        let numbers = |skip: usize| row.split_whitespace().skip(skip).map(|v| v.parse::<f32>().ok().filter(|v| v.is_finite()).ok_or_else(bad)).collect::<anyhow::Result<Vec<f32>>>();
        let size = |max: usize| match numbers(1)?.as_slice() {
            [n] if n.fract() == 0.0 && *n >= 2.0 && *n <= max as f32 => Ok(*n as usize),
            [n] if n.fract() == 0.0 && *n > max as f32 => anyhow::bail!("it has {n} points per side, and {max} is the most"),
            _ => Err(bad()),
        };
        match first {
            "TITLE" => {}
            "LUT_1D_SIZE" => line.size = size(MAX_LINE)?,
            "LUT_3D_SIZE" => side.size = size(MAX_SIDE)?,
            "DOMAIN_MIN" | "DOMAIN_MAX" => {
                let v: [f32; 3] = numbers(1)?.try_into().map_err(|_| bad())?;
                for t in [&mut line, &mut side] {
                    t.range[usize::from(first == "DOMAIN_MAX")] = v;
                }
            }
            "LUT_1D_INPUT_RANGE" | "LUT_3D_INPUT_RANGE" => {
                let [lo, hi]: [f32; 2] = numbers(1)?.try_into().map_err(|_| bad())?;
                (if first.contains("1D") { &mut line } else { &mut side }).range = [[lo; 3], [hi; 3]];
            }
            _ if first.starts_with(|c: char| c.is_ascii_digit() || "+-.".contains(c)) => colors.push(numbers(0)?.try_into().map_err(|_| bad())?),
            _ => return Err(bad()),
        }
    }
    let want = line.size + side.size.pow(3);
    anyhow::ensure!(want > 0, "it has neither LUT_1D_SIZE nor LUT_3D_SIZE");
    anyhow::ensure!(colors.len() == want, "it has {} colors, and its size needs {want}", colors.len());
    anyhow::ensure!([&line, &side].iter().all(|t| (0..3).all(|i| t.range[1][i] > t.range[0][i])), "its input range is empty");

    let mut head = [[0.0; 3]; HEAD];
    head[0] = [side.size as f32, (line.size / 256) as f32, (line.size % 256) as f32];
    [head[1], head[2]] = line.range;
    [head[3], head[4]] = side.range;
    let rows = (HEAD + want).div_ceil(ROW);
    let mut rgba = Vec::with_capacity(rows * ROW * 8);
    for c in head.iter().chain(&colors) {
        [c[0], c[1], c[2], 1.0].iter().for_each(|v| rgba.extend(half(*v).to_le_bytes()));
    }
    rgba.resize(rows * ROW * 8, 0);
    Ok(TextImage { w: ROW as u32, h: rows as u32, rgba, bleed: [0, 0] })
}

pub fn load(path: &str) -> anyhow::Result<TextImage> {
    let bytes = std::fs::read(path).map_err(|e| anyhow::anyhow!("could not read the LUT {path}: {e}"))?;
    parse(&String::from_utf8_lossy(&bytes)).map_err(|e| anyhow::anyhow!("could not read the LUT {path}: {e}"))
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Los números que hay en un téxel.
    fn texel(t: &TextImage, i: usize) -> [f32; 3] {
        let value = |k: usize| {
            let b = u16::from_le_bytes([t.rgba[i * 8 + k * 2], t.rgba[i * 8 + k * 2 + 1]]);
            let (e, m) = (i32::from(b >> 10 & 31), f32::from(b & 1023));
            let v = if e == 0 { m / 1024.0 * 2f32.powi(-14) } else { (1.0 + m / 1024.0) * 2f32.powi(e - 15) };
            if b & 0x8000 > 0 { -v } else { v }
        };
        [value(0), value(1), value(2)]
    }

    #[test]
    fn half_redondea_al_mas_cercano() {
        for (v, want) in [(0.0, 0), (1.0, 0x3c00), (-2.0, 0xc000), (0.5, 0x3800), (65504.0, 0x7bff), (1e9, 0x7bff), (6.103_515_6e-5, 0x0400), (5.960_464_5e-8, 1), (0.333_333_34, 0x3555), (1.0 + 1.5 / 1024.0, 0x3c02), (1.0 + 0.5 / 1024.0, 0x3c00)] {
            assert_eq!(half(v), want, "{v}");
        }
    }

    #[test]
    fn lee_las_dos_tablas_con_lo_que_cubren() {
        let cube = parse("\u{feff}TITLE \"Un # raro\"\r\n# nota\r\nLUT_3D_SIZE 2\r\nDOMAIN_MIN 0 0 0\r\nDOMAIN_MAX 1 1 2\r\n\r\n0 0 0\r\n1 0 0 # rojo\r\n0 1 0\r\n1 1 0\r\n0 0 1\r\n1 0 1\r\n0 1 1\r\n1 1 -.5\r\n").unwrap();
        assert_eq!((cube.w, cube.h, cube.rgba.len()), (1024, 1, 8192));
        assert_eq!([0, 3, 4, 8, 9, 15].map(|i| texel(&cube, i)), [[2.0, 0.0, 0.0], [0.0; 3], [1.0, 1.0, 2.0], [0.0; 3], [1.0, 0.0, 0.0], [1.0, 1.0, -0.5]]);

        let both = parse(&format!("LUT_1D_SIZE 300\nLUT_1D_INPUT_RANGE -0.5 1.5\nLUT_3D_SIZE 2\nLUT_3D_INPUT_RANGE 0 1\n{}{}", "0.5 0.5 0.5\n".repeat(300), "1 1 1\n".repeat(8))).unwrap();
        assert_eq!([0, 1, 2, 3, 4, 307, 308].map(|i| texel(&both, i)), [[2.0, 1.0, 44.0], [-0.5; 3], [1.5; 3], [0.0; 3], [1.0; 3], [0.5; 3], [1.0; 3]]);

        assert_eq!(parse(&format!("LUT_3D_SIZE 33\n{}", "0 0 0\n".repeat(33 * 33 * 33))).unwrap().h, 36);
    }

    #[test]
    fn dice_que_tiene_de_malo_sin_ensenar_lo_que_pone() {
        for (text, want) in [
            ("", "it has neither LUT_1D_SIZE nor LUT_3D_SIZE"),
            ("LUT_3D_SIZE 2\n0 0 0\n", "it has 1 colors, and its size needs 8"),
            ("LUT_3D_SIZE 2\nsecreto\n", "line 2 is not understood"),
            ("LUT_3D_SIZE 2\n0 0\n", "line 2 is not understood"),
            ("LUT_3D_SIZE 2\n0 0 nan\n", "line 2 is not understood"),
            ("LUT_3D_SIZE 200\n", "it has 200 points per side, and 128 is the most"),
            ("LUT_1D_SIZE 1\n", "line 1 is not understood"),
            ("LUT_1D_SIZE 2\nDOMAIN_MAX 0 0 0\n0 0 0\n1 1 1\n", "its input range is empty"),
        ] {
            let got = parse(text).err().map(|e| e.to_string());
            assert_eq!(got.as_deref(), Some(want), "{text:?}");
        }
    }
}
