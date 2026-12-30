//! Pruebas en la GPU de la corrección de color y del chroma key, contra las mismas cuentas hechas aquí.

use super::*;
use crate::cube;
use crate::rasters::{Key, Raster};
use crate::text::TextImage;

const N: usize = 64;

type Rgb = [f64; 3];

/// Un compositor de N x N con una imagen "i" de colores al azar (siempre los mismos), y esos colores.
fn open() -> (Compositor, Vec<Rgb>) {
    let mut seed = 7u32;
    let mut byte = || {
        seed = seed.wrapping_mul(1_664_525).wrapping_add(1_013_904_223);
        (seed >> 24) as u8
    };
    let mut colors: Vec<[u8; 3]> = (0..N * N).map(|_| [byte(), byte(), byte()]).collect();
    colors[..6].copy_from_slice(&[[0; 3], [255; 3], [128; 3], [255, 0, 0], [0, 255, 0], [0, 0, 255]]);
    let mut c = Compositor::open().unwrap();
    c.output(Pixels::Rgba, Color::Bt709);
    c.resize(N as u32, N as u32, "#000000");
    let rgba = colors.iter().flat_map(|&[r, g, b]| [r, g, b, 255]).collect();
    c.add(&Key::Image("i".into()), &Raster::from(TextImage { w: N as u32, h: N as u32, rgba, ..Default::default() }));
    (c, colors.iter().map(|c| c.map(|v| v as f64 / 255.0)).collect())
}

/// La imagen "i" con los `filters`, sobre negro.
fn run(c: &mut Compositor, filters: &str) -> Vec<Rgb> {
    let draws = format!(r#"[{{"kind":"group","filters":[{filters}],"draws":[{{"kind":"image","id":"i","quad":[0,0,{N},{N}],"radius":0,"opacity":1}}]}}]"#);
    c.render(&serde_json::from_str::<Vec<Draw>>(&draws).unwrap_or_else(|e| panic!("{e}: {draws}")), 0);
    c.read(0).unwrap().chunks(4).map(|p| [0, 1, 2].map(|i| p[i] as f64 / 255.0)).collect()
}

fn same(name: &str, from: &[Rgb], got: &[Rgb], tol: f64, want: impl Fn(Rgb) -> Rgb) {
    for (c, g) in from.iter().zip(got) {
        let w = want(*c).map(|v| v.clamp(0.0, 1.0));
        assert!((0..3).all(|i| (g[i] - w[i]).abs() <= tol / 255.0), "{name}: {:?} da {:?}, no {:?}", c.map(|v| v * 255.0), g.map(|v| v * 255.0), w.map(|v| v * 255.0));
    }
}

fn luma([r, g, b]: Rgb) -> f64 {
    0.2126 * r + 0.7152 * g + 0.0722 * b
}

fn linear(v: f64) -> f64 {
    if v <= 0.04045 { v / 12.92 } else { ((v + 0.055) / 1.055).powf(2.4) }
}

fn encoded(v: f64) -> f64 {
    if v <= 0.0031308 { v * 12.92 } else { 1.055 * v.powf(1.0 / 2.4) - 0.055 }
}

/// Un paso `balance` con las filas dadas en vez de las que no hacen nada.
fn balance(rows: &[(usize, [f64; 4])]) -> String {
    let mut all = vec![[1.0, 0.0, 0.0, 1.0], [0.0, 1.0, 0.0, 1.0], [0.0, 0.0, 1.0, 0.0], [0.0; 4], [1.0, 1.0, 1.0, 0.0], [1.0, 1.0, 1.0, 0.0]];
    if rows.iter().any(|(i, _)| *i > 5) {
        all.extend([[0.0, 1.0, 0.0, 0.0]; 8]);
        all[3][3] = 1.0;
    }
    for (i, r) in rows {
        all[*i] = *r;
    }
    format!(r#"{{"kind":"grade","effect":"balance","values":{all:?}}}"#)
}

#[test]
#[ignore = "necesita una GPU NVIDIA"]
fn sin_cambios_el_color_no_se_mueve() {
    let (mut c, from) = open();
    let got = run(&mut c, &balance(&[]));
    same("nada", &from, &got, 0.01, |c| c);
    let got = run(&mut c, &balance(&[(4, [1.0, 1.0, 1.0, 1.0]), (6, [0.0, 1.0, 0.0, 0.0])]));
    same("ida y vuelta a lineal, y colores sin tocar", &from, &got, 0.01, |c| c);
}

#[test]
#[ignore = "necesita una GPU NVIDIA"]
fn la_exposicion_y_el_balance_van_en_lineal() {
    let (mut c, from) = open();
    let got = run(&mut c, &balance(&[(0, [0.5, 0.0, 0.0, 1.0]), (1, [0.0, 0.5, 0.0, 1.0]), (2, [0.0, 0.0, 0.5, 0.0]), (4, [1.0, 1.0, 1.0, 1.0])]));
    same("un paso menos", &from, &got, 1.0, |c| c.map(|v| encoded(linear(v) / 2.0)));
    let got = run(&mut c, &balance(&[(0, [1.1, 0.1, 0.0, 1.0]), (1, [0.0, 0.9, 0.05, 1.0]), (2, [0.0, 0.2, 0.7, 0.0]), (4, [1.0, 1.0, 1.0, 1.0])]));
    same("una matriz cualquiera", &from, &got, 1.0, |c| {
        let [r, g, b] = c.map(linear);
        [1.1 * r + 0.1 * g, 0.9 * g + 0.05 * b, 0.2 * g + 0.7 * b].map(encoded)
    });
}

#[test]
#[ignore = "necesita una GPU NVIDIA"]
fn las_ruedas_el_contraste_y_la_saturacion_siguen_sus_formulas() {
    let (mut c, from) = open();
    let (lift, gamma, gain) = ([0.1, 0.0, -0.05], [1.2, 0.8, 1.0], [0.9, 1.1, 1.0]);
    let four = |v: Rgb| [v[0], v[1], v[2], 0.0];
    let got = run(&mut c, &balance(&[(3, four(lift)), (4, four(gamma)), (5, four(gain))]));
    same("ruedas", &from, &got, 1.0, |c| std::array::from_fn(|i| (gain[i] * (c[i] + lift[i] * (1.0 - c[i]))).max(0.0).powf(1.0 / gamma[i])));

    let got = run(&mut c, &balance(&[(0, [1.0, 0.0, 0.0, 1.4])]));
    same("contraste", &from, &got, 1.0, |c| c.map(|v| (v - 0.5) * 1.4 + 0.5));

    let colored = |c: Rgb, k: f64| {
        let y = luma(c);
        c.map(|v| y + (v - y) * k)
    };
    let got = run(&mut c, &balance(&[(1, [0.0, 1.0, 0.0, 0.0])]));
    same("sin color", &from, &got, 1.0, |c| colored(c, 0.0));
    let strong = |c: Rgb| c.iter().cloned().fold(0.0, f64::max) - c.iter().cloned().fold(1.0, f64::min);
    let got = run(&mut c, &balance(&[(1, [0.0, 1.0, 0.0, 0.9]), (2, [0.0, 0.0, 1.0, 0.6])]));
    same("la intensidad sube más lo apagado", &from, &got, 1.0, |c| colored(c, 0.9 * (1.0 + 0.6 * (1.0 - strong(c)))));
}

#[test]
#[ignore = "necesita una GPU NVIDIA"]
fn cada_color_se_ajusta_por_su_lado() {
    let (mut c, from) = open();
    // El rojo gira un tercio de vuelta; los verdes se quedan sin color y los azules, a oscuras.
    let got = run(&mut c, &balance(&[(6, [1.0 / 3.0, 1.0, 0.0, 0.0]), (9, [0.0, 0.0, 0.0, 0.0]), (11, [0.0, 1.0, -1.0, 0.0])]));
    let near = |i: usize, want: Rgb| assert!((0..3).all(|k| (got[i][k] - want[k]).abs() < 1.6 / 255.0), "{:?} da {:?}, no {want:?}", from[i], got[i]);
    near(0, [0.0; 3]);
    near(1, [1.0; 3]);
    near(2, from[2]);
    near(3, [0.0, 1.0, 0.0]);
    near(4, [0.7152; 3]);
    near(5, [0.0; 3]);
    // Los que caen lejos de los tocados (naranja a amarillo) no cambian.
    let mut seen = 0;
    for (c, g) in from.iter().zip(&got) {
        let [r, green, b] = *c;
        let hue = 60.0 * (green - b) / (r - b);
        if r > green && green > b && (30.0..59.9).contains(&hue) {
            assert!((0..3).all(|k| (g[k] - c[k]).abs() < 1.1 / 255.0), "{c:?} da {g:?}");
            seen += 1;
        }
    }
    assert!(seen > 100, "{seen}");
}

/// La curva de grade.wgsl: cúbica con las pendientes de Fritsch y Butland.
fn curve(p: &[[f64; 2]], x: f64) -> f64 {
    let n = p.len();
    let s: Vec<f64> = p.windows(2).map(|w| (w[1][1] - w[0][1]) / (w[1][0] - w[0][0])).collect();
    let m: Vec<f64> = (0..n)
        .map(|i| match i {
            0 => s[0],
            _ if i == n - 1 => s[n - 2],
            _ if s[i - 1] * s[i] <= 0.0 => 0.0,
            _ => {
                let (a, b) = (p[i][0] - p[i - 1][0], p[i + 1][0] - p[i][0]);
                3.0 * (a + b) / ((2.0 * b + a) / s[i - 1] + (b + 2.0 * a) / s[i])
            }
        })
        .collect();
    if x <= p[0][0] {
        return p[0][1];
    }
    let Some(i) = (0..n - 1).find(|&i| x < p[i + 1][0]) else { return p[n - 1][1] };
    let w = p[i + 1][0] - p[i][0];
    let t = (x - p[i][0]) / w;
    let (h01, h10, h11) = (t * t * (3.0 - 2.0 * t), t * (1.0 - t) * (1.0 - t), t * t * (t - 1.0));
    p[i][1] * (1.0 - h01) + p[i + 1][1] * h01 + w * (m[i] * h10 + m[i + 1] * h11)
}

#[test]
#[ignore = "necesita una GPU NVIDIA"]
fn las_curvas_pasan_por_sus_puntos_y_la_de_los_tres_va_al_final() {
    let (mut c, from) = open();
    let red = [[0.0, 0.1], [0.3, 0.2], [0.5, 0.65], [0.8, 0.6], [1.0, 0.9]];
    let all = [[0.1, 0.0], [0.5, 0.6], [0.9, 1.0]];
    let step = r#"{"kind":"grade","effect":"curves","values":[[5,0,0,3],[0,0.1,0.3,0.2],[0.5,0.65,0.8,0.6],[1,0.9,0.1,0],[0.5,0.6,0.9,1]]}"#;
    let got = run(&mut c, step);
    same("rojo y todos", &from, &got, 1.0, |[r, g, b]| [curve(&red, r), g, b].map(|v| curve(&all, v)));
    // Treinta puntos, que es lo que cabe.
    let many: Vec<[f64; 2]> = (0..30).map(|i| [i as f64 / 29.0, (i as f64 / 29.0).powi(2)]).collect();
    let pairs: Vec<[f64; 4]> = many.chunks(2).map(|p| [p[0][0], p[0][1], p[1][0], p[1][1]]).collect();
    let got = run(&mut c, &format!(r#"{{"kind":"grade","effect":"curves","values":[[0,0,0,30],{}]}}"#, pairs.iter().map(|p| format!("{p:?}")).collect::<Vec<_>>().join(",")));
    same("al cuadrado", &from, &got, 1.0, |c| c.map(|v| v * v));
}

#[test]
#[ignore = "necesita una GPU NVIDIA"]
fn lo_que_una_pasada_aclara_de_mas_lo_recupera_la_siguiente() {
    let (mut c, from) = open();
    let double = balance(&[(5, [2.0, 2.0, 2.0, 0.0])]);
    let half = balance(&[(5, [0.5, 0.5, 0.5, 0.0])]);
    let got = run(&mut c, &format!("{double},{half}"));
    same("doble y mitad", &from, &got, 1.0, |c| c);
    let got = run(&mut c, &format!(r#"{double},{{"kind":"color","matrix":[[0.5,0,0,0],[0,0.5,0,0],[0,0,0.5,0]]}}"#));
    same("un filtro de CSS ya no", &from, &got, 1.0, |c| c.map(|v| (v * 2.0).min(1.0) / 2.0));
}

fn table(c: &mut Compositor, text: &str) {
    c.add(&Key::Lut("t".into()), &Raster::from(cube::parse(text).unwrap()));
}

const LUT: &str = r#"{"kind":"grade","effect":"lut","values":[[1,0,0,0]],"image":"t"}"#;

#[test]
#[ignore = "necesita una GPU NVIDIA"]
fn un_lut_da_sus_colores_y_entre_ellos_el_tetraedro() {
    let (mut c, from) = open();
    let build = |n: usize, f: &dyn Fn(Rgb) -> Rgb| {
        let at = |i: usize| i as f64 / (n - 1) as f64;
        let rows: Vec<String> = (0..n * n * n).map(|i| f([at(i % n), at(i / n % n), at(i / n / n)])).map(|[r, g, b]| format!("{r} {g} {b}")).collect();
        format!("LUT_3D_SIZE {n}\n{}", rows.join("\n"))
    };
    table(&mut c, &build(33, &|c| c));
    let got = run(&mut c, LUT);
    same("no cambia nada", &from, &got, 1.0, |c| c);

    // Los ejes, cada uno por su sitio: g, b, 1 - r.
    table(&mut c, &build(2, &|[r, g, b]| [g, b, 1.0 - r]));
    let got = run(&mut c, LUT);
    same("cambia los canales", &from, &got, 1.0, |[r, g, b]| [g, b, 1.0 - r]);
    let got = run(&mut c, &LUT.replace("[1,0,0,0]", "[0.25,0,0,0]"));
    same("a un cuarto", &from, &got, 1.0, |[r, g, b]| [0.75 * r + 0.25 * g, 0.75 * g + 0.25 * b, 0.75 * b + 0.25 * (1.0 - r)]);

    // Con dos puntos por lado y solo el blanco encendido, el tetraedro da el menor de los tres canales (el cubo daría su producto).
    table(&mut c, &build(2, &|[r, g, b]| [r * g * b; 3]));
    let got = run(&mut c, LUT);
    same("el menor", &from, &got, 1.0, |[r, g, b]| [r.min(g).min(b); 3]);

    // Uno que no es recto, contra su función: 65 puntos por lado son varias filas de la textura.
    let look = |[r, g, b]: Rgb| [r.powf(0.8), (g * 0.9 + 0.1 * b).powi(2), b * 0.7 + 0.2 * r];
    table(&mut c, &build(65, &look));
    let got = run(&mut c, LUT);
    same("una película", &from, &got, 1.5, |c| if c.iter().all(|v| *v > 0.05) { look(c) } else { got[from.iter().position(|f| *f == c).unwrap()] });
}

#[test]
#[ignore = "necesita una GPU NVIDIA"]
fn un_lut_de_una_dimension_va_antes_que_el_de_tres_y_cada_uno_cubre_lo_suyo() {
    let (mut c, from) = open();
    let rows = |n: usize| (0..n).map(|i| i as f64 / (n - 1) as f64).map(|v| format!("{} {} {}\n", v * v, v, 1.0 - v)).collect::<String>();
    table(&mut c, &format!("LUT_1D_SIZE 1500\n{}", rows(1500)));
    let got = run(&mut c, LUT);
    same("una por canal", &from, &got, 1.0, |[r, g, b]| [r * r, g, 1.0 - b]);
    let swap = "0 0 0\n0 1 0\n1 0 0\n1 1 0\n0 0 1\n0 1 1\n1 0 1\n1 1 1\n";
    table(&mut c, &format!("LUT_1D_SIZE 1500\nLUT_3D_SIZE 2\n{}{swap}", rows(1500)));
    let got = run(&mut c, LUT);
    same("y luego cambia el rojo por el verde", &from, &got, 1.0, |[r, g, b]| [g, r * r, 1.0 - b]);
    table(&mut c, "LUT_3D_SIZE 2\nDOMAIN_MIN 0 0 0.5\nDOMAIN_MAX 2 1 1\n0 0 0\n1 0 0\n0 1 0\n1 1 0\n0 0 1\n1 0 1\n0 1 1\n1 1 1\n");
    let got = run(&mut c, LUT);
    same("lo que cubre", &from, &got, 1.0, |[r, g, b]| [r / 2.0, g, (b - 0.5) * 2.0]);
}

/// chromaKey: "#00b140" con lo que trae puesto (ver sdk/grade.mjs), salvo lo que encoge y la vista.
fn key(shrink: f64, view: u32) -> String {
    let k = [0.0, 177.0 / 255.0, 64.0 / 255.0];
    let q = [(k[2] - luma(k)) / 1.8556, (k[0] - luma(k)) / 1.5748];
    let size = q[0].hypot(q[1]);
    format!(r#"{{"kind":"grade","effect":"key","values":[[{},{},{size},1],[0.75,0.25,{shrink},{view}],[{},{},{},3]]}}"#, q[0] / size, q[1] / size, k[0], k[1], k[2])
}

/// Una imagen "k" de N x N con el color que dé cada punto.
fn picture(c: &mut Compositor, at: impl Fn(usize, usize) -> Rgb) {
    let rgba = (0..N * N).flat_map(|i| { let [r, g, b] = at(i % N, i / N).map(|v| (v * 255.0).round() as u8); [r, g, b, 255] }).collect();
    c.add(&Key::Image("i".into()), &Raster::from(TextImage { w: N as u32, h: N as u32, rgba, ..Default::default() }));
}

#[test]
#[ignore = "necesita una GPU NVIDIA"]
fn el_chroma_key_quita_la_pantalla_y_deja_lo_demas() {
    let (mut c, _) = open();
    c.resize(N as u32, N as u32, "#FFFFFF");
    let screen = [0.0, 177.0 / 255.0, 64.0 / 255.0];
    let front = [[0.85, 0.62, 0.5], [0.1, 0.1, 0.1], [0.95, 0.95, 0.93], [0.75, 0.12, 0.15]];
    // Por filas: cuatro colores; por columnas: pantalla (también con menos luz), y el color a partes con ella hasta quedarse solo.
    let part = |x: usize| ((x as f64 - 16.0) / 32.0).clamp(0.0, 1.0);
    let color = |y: usize| front[y / 16];
    picture(&mut c, |x, y| if x < 8 { screen.map(|v| v * 0.9) } else { std::array::from_fn(|i| color(y)[i] * part(x) + screen[i] * (1.0 - part(x))) });
    let got = run(&mut c, &key(0.0, 0));
    for y in [4, 20, 36, 52] {
        let px = |x: usize| got[y * N + x];
        assert!(px(2).iter().chain(&px(12)).all(|v| *v > 0.985), "la pantalla se ha ido: {:?} {:?}", px(2), px(12));
        assert!((0..3).all(|i| (px(60)[i] - color(y)[i]).abs() < 2.0 / 255.0), "lo demás sigue igual: {:?}, no {:?}", px(60), color(y));
        // En lo que se transparenta no queda verde: nunca más que en la mezcla del color con el blanco.
        for x in 16..56 {
            let [r, g, b] = px(x);
            let own = color(y)[1] - color(y)[0].max(color(y)[2]);
            assert!(g - r.max(b) < own.max(0.0) + 0.03, "verde en ({x}, {y}): {:?}", px(x));
        }
    }
}

#[test]
#[ignore = "necesita una GPU NVIDIA"]
fn en_el_borde_no_queda_un_filo_y_un_verde_apagado_de_dentro_sigue_ahi() {
    let (mut c, _) = open();
    c.resize(N as u32, N as u32, "#FFFFFF");
    let screen = [0.0, 177.0 / 255.0, 64.0 / 255.0];
    let front = [[0.75, 0.12, 0.15], [0.85, 0.62, 0.5], [0.93, 0.8, 0.15], [0.44, 0.45, 0.25]];
    // Un borde de cámara: dos píxeles que mezclan el color con la pantalla.
    let part = |x: usize| [0.0, 1.0 / 3.0, 2.0 / 3.0, 1.0][x.clamp(29, 32) - 29];
    picture(&mut c, |x, y| std::array::from_fn(|i| front[y / 16][i] * part(x) + screen[i] * (1.0 - part(x))));
    let got = run(&mut c, &key(0.0, 0));
    for y in [8, 24, 40, 56] {
        for x in 0..N {
            let want: Rgb = std::array::from_fn(|i| front[y / 16][i] * part(x) + 1.0 - part(x));
            assert!((0..3).all(|i| (got[y * N + x][i] - want[i]).abs() < 0.06), "({x}, {y}): {:?}, no {want:?}", got[y * N + x]);
        }
    }
}

#[test]
#[ignore = "necesita una GPU NVIDIA"]
fn shrink_se_come_el_borde_y_matte_ensena_el_recorte() {
    let (mut c, _) = open();
    let screen = [0.0, 177.0 / 255.0, 64.0 / 255.0];
    picture(&mut c, |x, _| if x < 32 { screen } else { [0.8, 0.5, 0.4] });
    let across = |got: &[Rgb]| (0..N).map(|x| got[30 * N + x]).collect::<Vec<_>>();
    let matte = across(&run(&mut c, &key(0.0, 1)));
    assert!(matte[..32].iter().all(|c| *c == [0.0; 3]) && matte[32..].iter().all(|c| *c == [1.0; 3]), "{matte:?}");
    let small = across(&run(&mut c, &key(3.0, 1)));
    let edge = small.iter().map(|c| 1.0 - c[0]).sum::<f64>();
    assert!((edge - 35.0).abs() < 0.6, "el borde se mueve 3 px: {edge}");
}

#[test]
#[ignore = "necesita una GPU NVIDIA"]
fn lo_translucido_se_corrige_sin_premultiplicar() {
    let (mut c, _) = open();
    let half = r##"[{"kind":"group","filters":[FILTERS],"draws":[{"kind":"shape","quad":[0,0,64,64],"rect":[0,0,64,64],"radius":0,"softness":1,"color":[0.8,0.4,0.2,0.5],"opacity":1}]}]"##;
    let draws = half.replace("FILTERS", &balance(&[(1, [0.0, 1.0, 0.0, 0.0])]));
    c.render(&serde_json::from_str::<Vec<Draw>>(&draws).unwrap(), 0);
    let px = c.read(0).unwrap();
    let want = 255.0 * 0.5 * luma([0.8, 0.4, 0.2]);
    assert!(px[4 * 2000..][..3].iter().all(|v| (f64::from(*v) - want).abs() < 1.6), "{:?}, no {want}", &px[4 * 2000..][..4]);
}
