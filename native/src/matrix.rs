//! Transformaciones del plano para los grupos: una homografía 3x3 vale por cualquier `transform` de CSS visto de frente,
//! también en 3D con perspectiva (el SDK ya ha quitado la z).

use serde::Deserialize;

/// Matriz por filas que lleva (x, y, 1) a (x', y', w); el punto es (x' / w, y' / w) y solo se ve con w > 0 (delante de la
/// cámara). En el JSON, [a, b, c, d, e, f] como `matrix()` de CSS o los 9 números por filas.
#[derive(Deserialize, Clone, Copy, PartialEq, Debug)]
#[serde(try_from = "Vec<f32>")]
pub struct Matrix(pub [f32; 9]);

impl TryFrom<Vec<f32>> for Matrix {
    type Error = String;

    fn try_from(v: Vec<f32>) -> Result<Self, String> {
        match v[..] {
            [a, b, c, d, e, f] => Ok(Self([a, c, e, b, d, f, 0.0, 0.0, 1.0])),
            _ => v[..].try_into().map(Self).map_err(|_| format!("a matrix has 6 or 9 numbers, not {}", v.len())),
        }
    }
}

/// Más cerca de la cámara que esto no se dibuja.
const NEAR: f32 = 1e-3;

impl Matrix {
    /// Un giro (coseno, seno) y un desplazamiento.
    pub fn turn(cos: f32, sin: f32, x: f32, y: f32) -> Self {
        Self([cos, -sin, x, sin, cos, y, 0.0, 0.0, 1.0])
    }

    /// Primero `other` y luego esta.
    pub fn then(&self, other: &Self) -> Self {
        let (a, b) = (&self.0, &other.0);
        Self(std::array::from_fn(|i| (0..3).map(|k| a[i / 3 * 3 + k] * b[k * 3 + i % 3]).sum()))
    }

    /// (x', y', w) de un punto.
    fn project(&self, x: f32, y: f32) -> [f32; 3] {
        let m = &self.0;
        std::array::from_fn(|i| m[i * 3] * x + m[i * 3 + 1] * y + m[i * 3 + 2])
    }

    #[cfg(test)]
    pub fn apply(&self, x: f32, y: f32) -> [f32; 2] {
        let [x, y, w] = self.project(x, y);
        [x / w, y / w]
    }

    /// Conserva el signo de w: un punto de pantalla que sale con w < 0 está detrás de la cámara. None si no tiene.
    pub fn inverse(&self) -> Option<Self> {
        let m = self.0.map(f64::from);
        let minor = |r: usize, c: usize| {
            let at = |i: usize, j: usize| m[(r + i) % 3 * 3 + (c + j) % 3];
            at(1, 1) * at(2, 2) - at(1, 2) * at(2, 1)
        };
        let det: f64 = (0..3).map(|c| m[c] * minor(0, c)).sum();
        let inv = Self(std::array::from_fn(|i| (minor(i % 3, i / 3) / det) as f32));
        (det.abs() > 1e-12 && inv.0.iter().all(|v| v.is_finite())).then_some(inv)
    }

    /// Sin perspectiva: las rectas paralelas lo siguen siendo.
    pub fn is_affine(&self) -> bool {
        self.0[6] == 0.0 && self.0[7] == 0.0
    }

    /// Caja (x0, y0, x1, y1) de lo que se ve de un rectángulo (x, y, w, h) ya transformado; None si está entero detrás.
    pub fn bounds(&self, [x, y, w, h]: [f32; 4]) -> Option<[f32; 4]> {
        let corners = [[x, y], [x + w, y], [x + w, y + h], [x, y + h]].map(|[x, y]| self.project(x, y));
        let mut out: Option<[f32; 4]> = None;
        let mut add = |[x, y, w]: [f32; 3]| {
            let (x, y) = (x / w, y / w);
            out = Some(out.map_or([x, y, x, y], |b| [b[0].min(x), b[1].min(y), b[2].max(x), b[3].max(y)]));
        };
        for (i, a) in corners.iter().enumerate() {
            let b = &corners[(i + 1) % 4];
            if a[2] >= NEAR {
                add(*a);
            }
            // El lado que cruza el plano de la cámara se corta en él.
            if (a[2] >= NEAR) != (b[2] >= NEAR) {
                let t = (NEAR - a[2]) / (b[2] - a[2]);
                add([a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t, NEAR]);
            }
        }
        out
    }

    /// Cuánto hay que agrandar un rectángulo por cada lado, en sus coordenadas, para que en pantalla crezca un píxel en
    /// todas direcciones. None si se ve de canto (o no se ve).
    pub fn grow(&self, [x, y, w, h]: [f32; 4]) -> Option<[f32; 2]> {
        const FLAT: f32 = 1e4;
        let mut out: Option<[f32; 2]> = None;
        for [x, y] in [[x, y], [x + w, y], [x + w, y + h], [x, y + h], [x + w / 2.0, y + h / 2.0]] {
            let [sx, sy, w] = self.project(x, y);
            if w < NEAR {
                continue;
            }
            // Derivadas de la posición en pantalla respecto a x e y.
            let m = &self.0;
            let d = |k: usize| [(m[k] - sx / w * m[6 + k]) / w, (m[3 + k] - sy / w * m[6 + k]) / w];
            let (dx, dy) = (d(0), d(1));
            let area = (dx[0] * dy[1] - dx[1] * dy[0]).abs();
            let g = [dy[0].hypot(dy[1]) / area, dx[0].hypot(dx[1]) / area];
            if g[0] < FLAT && g[1] < FLAT {
                out = Some(out.map_or(g, |o| [o[0].max(g[0]), o[1].max(g[1])]));
            }
        }
        out
    }

    /// Filas para compose.wgsl; en la cuarta componente, `extra`.
    pub fn rows(&self, extra: [f32; 3]) -> [[f32; 4]; 3] {
        let m = &self.0;
        std::array::from_fn(|i| [m[i * 3], m[i * 3 + 1], m[i * 3 + 2], extra[i]])
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn close(a: &[f32], b: &[f32]) -> bool {
        a.iter().zip(b).all(|(a, b)| (a - b).abs() < 1e-3)
    }

    /// Gira en torno al eje y con perspectiva `d`, visto desde el origen.
    fn flip(deg: f32, d: f32) -> Matrix {
        let (s, c) = deg.to_radians().sin_cos();
        Matrix([c, 0.0, 0.0, 0.0, 1.0, 0.0, s / d, 0.0, 1.0])
    }

    #[test]
    fn se_lee_como_la_de_css_o_entera() {
        let m: Matrix = serde_json::from_str("[1, 2, 3, 4, 5, 6]").unwrap();
        assert_eq!(m.apply(10.0, 100.0), [1.0 * 10.0 + 3.0 * 100.0 + 5.0, 2.0 * 10.0 + 4.0 * 100.0 + 6.0]);
        assert!(m.is_affine());
        assert_eq!(serde_json::from_str::<Matrix>("[1,0,5,0,1,6,0,0,1]").unwrap().apply(1.0, 1.0), [6.0, 7.0]);
        assert!(serde_json::from_str::<Matrix>("[1,0]").unwrap_err().to_string().contains("6 or 9"));
    }

    #[test]
    fn se_componen_y_se_invierten() {
        let a = Matrix([2.0, 0.5, 10.0, 0.0, 1.0, -4.0, 0.0, 0.001, 1.0]);
        let b = Matrix::turn(0.6, 0.8, 3.0, 7.0);
        let [x, y] = b.apply(5.0, 9.0);
        assert!(close(&a.then(&b).apply(5.0, 9.0), &a.apply(x, y)));
        let [x, y] = a.apply(5.0, 9.0);
        assert!(close(&a.inverse().unwrap().apply(x, y), &[5.0, 9.0]));
        assert_eq!(Matrix([1.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0, 1.0]).inverse(), None);
    }

    #[test]
    fn la_caja_de_lo_que_pasa_por_detras_de_la_camara_se_corta() {
        assert!(close(&Matrix::turn(0.0, 1.0, 0.0, 0.0).bounds([10.0, 0.0, 20.0, 5.0]).unwrap(), &[-5.0, 10.0, 0.0, 30.0]));
        // Con w = 1 + x / 100, todo lo que tiene x < -100 queda detrás.
        let m = flip(90.0, 100.0);
        assert_eq!(m.bounds([-300.0, 0.0, 150.0, 10.0]), None);
        let b = Matrix([1.0, 0.0, 0.0, 0.0, 1.0, 0.0, 0.01, 0.0, 1.0]).bounds([-200.0, 10.0, 200.0, 10.0]).unwrap();
        assert!(b[0] < -9e4 && b[2] == 0.0 && b[3] > 1e4, "{b:?}");
    }

    #[test]
    fn grow_agranda_un_pixel_de_pantalla() {
        let g = Matrix([0.1, 0.0, 0.0, 0.0, 2.0, 0.0, 0.0, 0.0, 1.0]).grow([0.0, 0.0, 10.0, 10.0]).unwrap();
        assert!(close(&g, &[10.0, 0.5]));
        assert_eq!(flip(90.0, 1e6).grow([0.0, 0.0, 10.0, 10.0]), None, "de canto");
    }
}
