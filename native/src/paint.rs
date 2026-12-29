//! Cajas de CSS que no caben en `Draw::Shape`: un radio por esquina, degradados con paradas, fondos en mosaico, bordes por
//! lado, sombras interiores y fondos vistos a través de un texto. Se pintan con shaders/paint.wgsl, que solo se compila
//! cuando aparece la primera.

use crate::gpu::{pipeline, Mix, COMPOSE};
use crate::layout::Draw;
use serde::Deserialize;

const PAINT: &str = include_str!("../../shaders/paint.wgsl");
/// Con más paradas de color, sobran las últimas.
const MAX_STOPS: usize = 32;
pub const SLOT: u64 = 1024;

fn one() -> f32 {
    1.0
}

/// Radios [x, y] desde la esquina de arriba a la izquierda, en sentido horario.
pub type Radii = [[f32; 2]; 4];

/// Un relleno en una caja, su borde o una de sus sombras. Todo en px del lienzo.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Paint {
    /// La caja (x, y, w, h). Solo puede faltar con `text`: entonces es la suya.
    #[serde(default)]
    pub rect: Option<[f32; 4]>,
    #[serde(default)]
    pub radii: Radii,
    #[serde(default = "one")]
    pub opacity: f32,
    #[serde(default)]
    pub color: [f32; 4],
    #[serde(default)]
    pub gradient: Option<Gradient>,
    /// Imagen que rellena la baldosa.
    #[serde(default)]
    pub image: Option<String>,
    #[serde(default)]
    pub svg: Option<SvgArt>,
    /// Baldosa del fondo (x, y, w, h), por defecto la caja, y cada cuánto se repite en x y en y (0: no se repite).
    #[serde(default)]
    pub tile: Option<[f32; 4]>,
    #[serde(default)]
    pub step: [f32; 2],
    /// Solo se pinta el borde.
    #[serde(default)]
    pub border: Option<Border>,
    /// El borde que irá encima de este relleno: los dos se recortan a la vez y el relleno no asoma por fuera.
    #[serde(default)]
    pub under: Option<Border>,
    /// Solo se pinta la sombra que da la caja.
    #[serde(default)]
    pub shadow: Option<Shadow>,
    /// `Draw::Text` a través de cuyas letras se ve el relleno (`background-clip: text`); su color no cuenta.
    #[serde(default)]
    pub text: Option<Box<Draw>>,
}

/// Un SVG a `scale` veces su tamaño, con su esquina en la de la baldosa.
#[derive(Deserialize)]
pub struct SvgArt {
    pub id: String,
    #[serde(default = "one")]
    pub scale: f32,
}

#[derive(Deserialize)]
pub struct Gradient {
    pub kind: Kind,
    /// En px desde la esquina de la baldosa. Lineal: sus dos extremos (o `angle`, en radianes, y ocupa la baldosa entera
    /// como en CSS). Radial: centro y radios. Cónico: centro y ángulo en el que empieza, en vueltas.
    #[serde(default)]
    pub geo: Option<[f32; 4]>,
    #[serde(default)]
    pub angle: f32,
    /// [posición, r, g, b, a] en orden.
    pub stops: Vec<[f32; 5]>,
    #[serde(default)]
    pub repeat: bool,
}

#[derive(Deserialize, Clone, Copy, PartialEq, Debug)]
#[serde(rename_all = "lowercase")]
pub enum Kind {
    Linear = 1,
    Radial,
    Conic,
}

/// Borde: ancho, color y estilo de cada lado, desde arriba y en sentido horario.
#[derive(Deserialize)]
pub struct Border {
    pub widths: [f32; 4],
    pub colors: [[f32; 4]; 4],
    #[serde(default)]
    pub styles: [Style; 4],
}

#[derive(Deserialize, Clone, Copy, PartialEq, Default, Debug)]
#[serde(rename_all = "lowercase")]
pub enum Style {
    #[default]
    Solid,
    Dashed,
    Dotted,
    Double,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Shadow {
    #[serde(default)]
    pub sigma: f32,
    /// Fuera: la caja que la tapa. Con `inset`, `rect` es el hueco que deja ver la sombra, y esta, la caja en la que se ve.
    pub hole: [f32; 4],
    #[serde(default)]
    pub hole_radii: Radii,
    #[serde(default)]
    pub inset: bool,
}

impl Paint {
    /// Área que hay que pintar.
    pub fn quad(&self) -> [f32; 4] {
        let r = self.rect.unwrap_or_default();
        match &self.shadow {
            Some(s) if s.inset => s.hole,
            Some(s) => {
                let m = 3.0 * s.sigma + 1.0;
                [r[0] - m, r[1] - m, r[2] + 2.0 * m, r[3] + 2.0 * m]
            }
            None => r,
        }
    }
}

/// Raya y periodo con los que un trazo de ancho `w` llena `len` px como en Chrome: el hueco se ajusta para que quepa un
/// número entero de rayas. `closed`: da la vuelta entera; si no, empieza y acaba con una raya.
fn dashes(style: Style, w: f32, len: f32, closed: bool) -> [f32; 2] {
    let (dash, gap) = match style {
        Style::Dotted => (w, w),
        _ if w >= 3.0 => (2.0 * w, w),
        _ => (3.0 * w, 2.0 * w),
    };
    if w <= 0.0 || len <= dash {
        return [len.max(1.0), 2.0 * len.max(1.0)];
    }
    let free = if closed { len } else { len + gap };
    let few = (free / (dash + gap)).floor().max(1.0);
    let gap_for = |n: f32| {
        let gaps = if closed { n } else { n - 1.0 };
        if gaps > 0.0 { (len - n * dash) / gaps } else { f32::INFINITY }
    };
    let (wide, tight) = (gap_for(few), gap_for(few + 1.0));
    let best = if tight <= 0.0 || (wide - gap).abs() < (tight - gap).abs() { wide } else { tight };
    [dash, if best.is_finite() { dash + best } else { 2.0 * len }]
}

/// Lo que mide el contorno de una caja con esquinas redondas.
fn perimeter([_, _, w, h]: [f32; 4], radii: Radii) -> f32 {
    let arcs: f32 = radii
        .iter()
        .map(|[x, y]| {
            let k = if x + y > 0.0 { ((x - y) / (x + y)).powi(2) } else { 0.0 };
            std::f32::consts::FRAC_PI_4 * (x + y) * (1.0 + 3.0 * k / (10.0 + (4.0 - 3.0 * k).sqrt()))
        })
        .sum();
    2.0 * (w + h) - radii.iter().map(|[x, y]| x + y).sum::<f32>() + arcs
}

#[repr(C)]
#[derive(Clone, Copy, bytemuck::Pod, bytemuck::Zeroable)]
pub struct PaintUniform {
    radii: [[f32; 4]; 2],
    hole: [f32; 4],
    hole_radii: [[f32; 4]; 2],
    mode: [f32; 4],
    geo: [f32; 4],
    tile: [f32; 4],
    step: [f32; 4],
    art: [f32; 4],
    widths: [f32; 4],
    styles: [f32; 4],
    ring: [f32; 4],
    sides: [[f32; 4]; 4],
    dashes: [[f32; 4]; 4],
    at: [f32; MAX_STOPS],
    stops: [[f32; 4]; MAX_STOPS],
}

fn premultiplied([r, g, b, a]: [f32; 4]) -> [f32; 4] {
    [r * a, g * a, b * a, a]
}

/// Radios en el orden del shader: los x de las cuatro esquinas y los y.
fn split(r: Radii) -> [[f32; 4]; 2] {
    [r.map(|c| c[0]), r.map(|c| c[1])]
}

impl PaintUniform {
    /// `art`: parte de la baldosa que cubre la textura del relleno.
    pub fn new(p: &Paint, rect: [f32; 4], tile: [f32; 4], art: [f32; 4]) -> Self {
        let mut u: Self = bytemuck::Zeroable::zeroed();
        u.radii = split(p.radii);
        (u.tile, u.art, u.step) = (tile, art, [p.step[0], p.step[1], 0.0, 0.0]);
        if let Some(g) = &p.gradient {
            let n = g.stops.len().min(MAX_STOPS);
            for (i, [at, color @ ..]) in g.stops.iter().take(n).enumerate() {
                (u.at[i], u.stops[i]) = (*at, premultiplied(*color));
            }
            let [w, h] = [tile[2], tile[3]];
            u.geo = g.geo.unwrap_or_else(|| match g.kind {
                Kind::Linear => {
                    let (sin, cos) = g.angle.sin_cos();
                    let half = (w * sin.abs() + h * cos.abs()) / 2.0;
                    [w / 2.0 - sin * half, h / 2.0 + cos * half, w / 2.0 + sin * half, h / 2.0 - cos * half]
                }
                Kind::Radial => [w / 2.0, h / 2.0, w * std::f32::consts::FRAC_1_SQRT_2, h * std::f32::consts::FRAC_1_SQRT_2],
                Kind::Conic => [w / 2.0, h / 2.0, g.angle / std::f32::consts::TAU, 0.0],
            });
            u.mode[1..].copy_from_slice(&[g.kind as u32 as f32, n as f32, g.repeat as u32 as f32]);
        }
        if let Some(b) = &p.border {
            u.border(b, rect, p.radii);
            u.mode[0] = 1.0;
        }
        if let Some(b) = &p.under {
            u.border(b, rect, p.radii);
            u.mode[0] = 4.0;
        }
        if let Some(s) = &p.shadow {
            u.mode[0] = if s.inset { 3.0 } else { 2.0 };
            (u.hole, u.hole_radii, u.step[2]) = (s.hole, split(s.hole_radii), s.sigma);
        }
        u
    }

    fn border(&mut self, b: &Border, rect: [f32; 4], radii: Radii) {
        let [x, y, w, h] = rect;
        let [top, right, bottom, left] = b.widths;
        self.hole = [x + left, y + top, w - left - right, h - top - bottom];
        // Cada esquina de dentro pierde el ancho de los dos lados que junta.
        let cut = [[left, top], [right, top], [right, bottom], [left, bottom]];
        self.hole_radii = split(std::array::from_fn(|i| {
            let r = [radii[i][0] - cut[i][0], radii[i][1] - cut[i][1]];
            if r[0] > 0.0 && r[1] > 0.0 { r } else { [0.0; 2] }
        }));
        self.widths = b.widths;
        self.styles = b.styles.map(|s| s as u32 as f32);
        self.sides = b.colors.map(premultiplied);
        for i in 0..4 {
            // Los puntos van de centro a centro; las rayas, de borde a borde.
            let (len, w) = (if i % 2 == 0 { w } else { h }, b.widths[i]);
            let [dash, period] = dashes(b.styles[i], w, len, false);
            self.dashes[i] = [dash, period, 0.0, 0.0];
        }
        let same = |i: usize| b.widths[i] == b.widths[0] && b.styles[i] == b.styles[0];
        let round = radii.iter().any(|r| r[0] > 0.0 && r[1] > 0.0);
        if round && matches!(b.styles[0], Style::Dashed | Style::Dotted) && (1..4).all(same) {
            let mid = radii.map(|r| r.map(|v| (v - top / 2.0).max(0.0)));
            let len = perimeter([x, y, w - top, h - top], mid);
            let [dash, period] = dashes(b.styles[0], top, len, true);
            self.ring = [dash, period, 0.0, 0.0];
        }
    }
}

/// Un pipeline por clase de relleno, con y sin texto.
pub struct Pipelines([wgpu::RenderPipeline; 4]);

impl Pipelines {
    /// `canvas`: el formato de la textura en la que se pinta.
    pub fn new(device: &wgpu::Device, canvas: wgpu::TextureFormat) -> Self {
        let module = device.create_shader_module(wgpu::ShaderModuleDescriptor { label: Some("paint"), source: wgpu::ShaderSource::Wgsl(format!("{COMPOSE}\n{PAINT}").into()) });
        let pipe = |fs: &str| pipeline(device, &module, "vs", fs, canvas, Mix::Over);
        Self(["fs_paint", "fs_paint_image", "fs_paint_text", "fs_paint_image_text"].map(pipe))
    }

    pub fn pick(&self, image: bool, text: bool) -> &wgpu::RenderPipeline {
        &self.0[image as usize + 2 * text as usize]
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::gpu::Compositor;
    use crate::text::TextImage;

    #[test]
    fn las_rayas_llenan_el_lado_con_un_numero_entero() {
        assert_eq!(dashes(Style::Dashed, 10.0, 130.0, false), [20.0, 27.5]); // tres rayas de 20 y dos huecos: 35; con cuatro, 16,7
        let [dash, period] = dashes(Style::Dotted, 10.0, 100.0, false);
        assert_eq!((dash, (100.0f32 - dash) / period), (10.0, 5.0));
        let [_, period] = dashes(Style::Dashed, 4.0, 100.0, true);
        assert!((100.0 / period).fract() < 1e-4 || (100.0 / period).fract() > 0.9999, "vuelta entera: {period}");
        assert_eq!(dashes(Style::Dashed, 10.0, 15.0, false)[0], 15.0);
        assert!((perimeter([0.0, 0.0, 20.0, 20.0], [[10.0, 10.0]; 4]) - 20.0 * std::f32::consts::PI).abs() < 1e-3);
    }

    /// Pinta unos dibujos (JSON) en un lienzo blanco de 64 x 32 y devuelve su luma: 235 es blanco y 16, negro.
    fn paint(draws: serde_json::Value) -> impl Fn(usize, usize) -> i32 {
        let draws: Vec<Draw> = serde_json::from_value(draws).unwrap();
        let mut c = Compositor::new(64, 32, "#FFFFFF").unwrap();
        let ink = |x: u32| if x < 8 { [0u8, 0, 0, 255] } else { [0; 4] }; // media textura opaca
        let half = TextImage { w: 16, h: 16, rgba: (0..256).flat_map(|i| ink(i % 16)).collect(), bleed: [0, 0] };
        c.add_image("i", &half);
        c.add_text("t", 1, &half.into());
        c.render(&draws, 0);
        let nv12 = c.read(0).unwrap();
        move |x, y| nv12[y * 64 + x] as i32
    }

    const BLACK: [f32; 4] = [0.0, 0.0, 0.0, 1.0];

    #[test]
    #[ignore = "necesita una GPU NVIDIA"]
    fn cada_esquina_lleva_su_radio() {
        let y = paint(serde_json::json!([{ "kind": "paint", "rect": [0, 0, 32, 32], "radii": [[16, 16], [0, 0], [32, 8], [0, 0]], "color": BLACK }]));
        assert!(y(1, 1) > 230 && y(30, 1) < 20 && y(1, 30) < 20 && y(30, 30) > 230);
        assert!(y(28, 23) < 20, "la elipse de abajo a la derecha solo sube 8 px: {}", y(28, 23));
        assert!(y(14, 30) < 40 && y(24, 31) > 150, "y entra 32 px: {} {}", y(14, 30), y(24, 31));
    }

    #[test]
    #[ignore = "necesita una GPU NVIDIA"]
    fn degradado_con_paradas_intermedias_y_cortes_en_seco() {
        let stops = [[0.0, 1.0, 1.0, 1.0, 1.0], [0.5, 1.0, 1.0, 1.0, 1.0], [0.5, 0.0, 0.0, 0.0, 1.0], [0.75, 0.0, 0.0, 0.0, 1.0], [1.0, 1.0, 1.0, 1.0, 1.0]];
        let y = paint(serde_json::json!([{ "kind": "paint", "rect": [0, 0, 64, 32], "gradient": { "kind": "linear", "angle": std::f32::consts::FRAC_PI_2, "stops": stops } }]));
        assert!(y(31, 9) > 230 && y(32, 9) < 20 && y(47, 9) < 20 && y(63, 9) > 220, "{} {} {} {}", y(31, 9), y(32, 9), y(47, 9), y(63, 9));
        assert!((y(56, 9) - 126).abs() < 12, "a medias: {}", y(56, 9));
    }

    #[test]
    #[ignore = "necesita una GPU NVIDIA"]
    fn degradado_radial_en_baldosas_y_conico() {
        let dot = serde_json::json!({ "kind": "radial", "geo": [4, 4, 4, 4], "stops": [[0.5, 0, 0, 0, 1], [0.5, 0, 0, 0, 0]] });
        let y = paint(serde_json::json!([{ "kind": "paint", "rect": [0, 0, 64, 32], "tile": [0, 0, 8, 8], "step": [8, 8], "gradient": dot }]));
        assert!([(4, 4), (12, 4), (60, 28)].iter().all(|&(x, r)| y(x, r) < 20) && y(0, 0) > 230 && y(8, 8) > 230);
        let pie = serde_json::json!({ "kind": "conic", "stops": [[0, 0, 0, 0, 1], [0.25, 0, 0, 0, 1], [0.25, 1, 1, 1, 1]] });
        let y = paint(serde_json::json!([{ "kind": "paint", "rect": [0, 0, 32, 32], "gradient": pie }]));
        assert!(y(24, 8) < 20 && y(24, 24) > 230 && y(8, 8) > 230, "solo el primer cuarto");
    }

    #[test]
    #[ignore = "necesita una GPU NVIDIA"]
    fn borde_con_un_ancho_por_lado_a_rayas_y_en_triangulo() {
        let sides = |widths: [f32; 4], styles: [&str; 4]| serde_json::json!({ "widths": widths, "colors": [BLACK, BLACK, BLACK, BLACK], "styles": styles });
        let y = paint(serde_json::json!([{ "kind": "paint", "rect": [0, 0, 32, 32], "border": sides([0.0, 0.0, 6.0, 2.0], ["solid"; 4]) }]));
        assert!(y(16, 0) > 230 && y(31, 10) > 230 && y(16, 27) < 20 && y(16, 24) > 230 && y(1, 10) < 20 && y(3, 10) > 230);
        let y = paint(serde_json::json!([{ "kind": "paint", "rect": [0, 0, 60, 32], "border": sides([4.0, 0.0, 0.0, 0.0], ["dashed"; 4]) }]));
        let row: Vec<bool> = (0..60).map(|x| y(x, 2) < 125).collect();
        assert_eq!(row.windows(2).filter(|w| !w[0] && w[1]).count() + row[0] as usize, 5, "cinco rayas: {row:?}");
        assert!(row[0] && row[59], "empieza y acaba con una raya");
        // Un div de 0 x 0 con dos lados transparentes: el triángulo de siempre.
        let clear = [0.0; 4];
        let tri = serde_json::json!({ "widths": [0, 16, 32, 16], "colors": [clear, clear, BLACK, clear] });
        let y = paint(serde_json::json!([{ "kind": "paint", "rect": [0, 0, 32, 32], "border": tri }]));
        assert!(y(16, 4) < 40 && y(4, 4) > 230 && y(28, 4) > 230 && y(4, 30) < 20 && y(16, 30) < 20);
    }

    #[test]
    #[ignore = "necesita una GPU NVIDIA"]
    fn borde_doble_que_sigue_la_curva_de_las_esquinas() {
        let border = |radius: f32| paint(serde_json::json!([{ "kind": "paint", "rect": [0, 0, 32, 32], "radii": vec![[radius; 2]; 4], "border": { "widths": [9, 9, 9, 9], "colors": [BLACK, BLACK, BLACK, BLACK], "styles": vec!["double"; 4] } }]));
        let y = border(16.0);
        assert!(y(16, 1) < 20 && y(16, 4) > 230 && y(16, 7) < 20 && y(16, 11) > 230, "recto por arriba");
        assert!(y(5, 5) < 40 && y(7, 7) > 200 && y(9, 9) < 40 && y(12, 12) > 230, "y en la diagonal: {} {} {} {}", y(5, 5), y(7, 7), y(9, 9), y(12, 12));
        let y = border(0.0);
        assert!(y(1, 1) < 20 && y(4, 4) > 230 && y(7, 7) < 20 && y(4, 16) > 230 && y(1, 4) < 20, "en ángulo recto, como siempre");
    }

    #[test]
    #[ignore = "necesita una GPU NVIDIA"]
    fn sombra_interior_y_sombra_con_su_propio_hueco() {
        let y = paint(serde_json::json!([{ "kind": "paint", "rect": [8, 8, 16, 16], "color": BLACK, "shadow": { "inset": true, "hole": [0, 0, 32, 32] } }]));
        assert!(y(2, 16) < 20 && y(16, 16) > 230 && y(40, 16) > 230);
        let y = paint(serde_json::json!([{ "kind": "paint", "rect": [0, 0, 32, 32], "color": BLACK, "shadow": { "hole": [8, 8, 16, 16], "holeRadii": [[8, 8], [8, 8], [8, 8], [8, 8]] } }]));
        assert!(y(2, 16) < 20 && y(16, 16) > 230 && y(9, 9) < 20, "el hueco es redondo");
    }

    #[test]
    #[ignore = "necesita una GPU NVIDIA"]
    fn imagen_en_baldosas_y_fondo_a_traves_de_un_texto() {
        let y = paint(serde_json::json!([{ "kind": "paint", "rect": [0, 0, 64, 32], "image": "i", "tile": [0, 0, 32, 32], "step": [32, 0] }]));
        assert!(y(8, 8) < 20 && y(24, 8) > 230 && y(40, 24) < 20 && y(56, 8) > 230);
        let y = paint(serde_json::json!([{ "kind": "paint", "rect": [4, 0, 28, 32], "image": "i", "tile": [0, 0, 32, 32] }]));
        assert!(y(2, 8) > 230 && y(8, 8) < 20 && y(40, 8) > 230, "sin repetir y recortada a su caja");
        let text = serde_json::json!({ "kind": "text", "id": "t", "cx": 32, "cy": 16, "opacity": 1 });
        let half = serde_json::json!({ "kind": "linear", "angle": std::f32::consts::PI, "stops": [[0.5, 0, 0, 0, 1], [0.5, 1, 1, 1, 0]] });
        let y = paint(serde_json::json!([{ "kind": "paint", "text": text, "gradient": half }]));
        assert!(y(28, 10) < 20 && y(28, 22) > 230 && y(36, 10) > 230 && y(20, 10) > 230, "solo la tinta de la mitad de arriba");
    }

    #[test]
    #[ignore = "necesita una GPU NVIDIA"]
    fn mascara_con_un_radio_por_esquina() {
        let fill = serde_json::json!({ "kind": "shape", "quad": [0, 0, 64, 32], "rect": [0, 0, 64, 32], "radius": 0, "softness": 1, "color": BLACK, "opacity": 1 });
        let y = paint(serde_json::json!([{ "kind": "group", "mask": { "kind": "box", "rect": [0, 0, 32, 32], "radii": [[16, 16], [0, 0], [0, 0], [0, 0]] }, "draws": [fill] }]));
        assert!(y(1, 1) > 230 && y(30, 1) < 20 && y(1, 30) < 20 && y(40, 16) > 230);
    }

    /// Cuántos píxeles de una fila no son ni blancos ni negros.
    fn soft(y: &impl Fn(usize, usize) -> i32, row: usize) -> usize {
        (0..64).filter(|&x| (30..225).contains(&y(x, row))).count()
    }

    #[test]
    #[ignore = "necesita una GPU NVIDIA"]
    fn deformada_por_un_grupo_los_bordes_siguen_siendo_de_un_pixel() {
        // Ocho veces más ancha: sin contar con la deformación, el borde se difuminaría 8 px.
        let wide = |paint: serde_json::Value| paint_in(serde_json::json!([8, 0, 0, 1, 0, 0]), paint);
        let stops = [[0.0, 0.0, 0.0, 0.0, 1.0], [1.0, 0.0, 0.0, 0.0, 1.0]];
        let y = wide(serde_json::json!({ "rect": [1, 0, 5, 32], "radii": [[0, 0], [1, 2], [0, 0], [0, 0]], "gradient": { "kind": "linear", "stops": stops } }));
        assert!(y(6, 16) > 230 && y(10, 16) < 20 && y(46, 16) < 20 && y(50, 16) > 230 && soft(&y, 16) <= 2, "{} borrosos", soft(&y, 16));
        let line = serde_json::json!({ "widths": [0, 1, 0, 1], "colors": [BLACK, BLACK, BLACK, BLACK] });
        let y = wide(serde_json::json!({ "rect": [1, 0, 6, 32], "border": line }));
        assert!(y(12, 16) < 20 && y(30, 16) > 230 && y(52, 16) < 20 && soft(&y, 16) <= 4, "{} borrosos", soft(&y, 16));
        let y = wide(serde_json::json!({ "rect": [0, 0, 8, 32], "tile": [0, 0, 2, 32], "step": [4, 0], "gradient": { "kind": "linear", "stops": stops } }));
        assert!(y(8, 16) < 20 && y(24, 16) > 230 && y(40, 16) < 20 && soft(&y, 16) <= 4, "{} borrosos", soft(&y, 16));
    }

    fn paint_in(matrix: serde_json::Value, mut one: serde_json::Value) -> impl Fn(usize, usize) -> i32 {
        one["kind"] = "paint".into();
        paint(serde_json::json!([{ "kind": "group", "matrix": matrix, "draws": [one] }]))
    }

    #[test]
    #[ignore = "necesita una GPU NVIDIA"]
    fn dentro_de_una_capa_con_filtro_y_mezcla() {
        let red = serde_json::json!({ "kind": "paint", "rect": [0, 0, 32, 32], "radii": [[8, 8], [0, 0], [0, 0], [0, 0]], "color": [1, 0, 0, 1] });
        let gray = serde_json::json!({ "kind": "color", "matrix": [[0, 0, 0, 0], [0, 0, 0, 0], [0, 0, 0, 0]] });
        let y = paint(serde_json::json!([{ "kind": "group", "filters": [gray], "blend": "multiply", "draws": [red] }]));
        assert!(y(16, 16) < 20 && y(0, 0) > 230 && y(40, 16) > 230);
    }

    #[test]
    #[ignore = "necesita una GPU NVIDIA"]
    fn no_hay_limite_de_dibujos_por_fotograma() {
        let mut draws: Vec<_> = (0..1100).map(|_| serde_json::json!({ "kind": "paint", "rect": [0, 0, 8, 8], "color": [1, 1, 1, 1] })).collect();
        draws.push(serde_json::json!({ "kind": "paint", "rect": [32, 0, 32, 32], "color": BLACK }));
        let y = paint(draws.into());
        assert!(y(48, 16) < 20 && y(4, 4) > 230);
    }
}
