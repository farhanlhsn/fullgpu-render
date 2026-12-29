//! Pruebas en la GPU de los filtros, las mezclas y lo de detrás de un grupo, contra las fórmulas de la especificación.

use super::*;

const N: usize = 128;

type Rgba = [f32; 4];

/// Y, U y V (0..255) de cada bloque de 2 x 2, por filas.
fn draw(c: &mut Compositor, draws: &str) -> Vec<[f32; 3]> {
    let draws: Vec<Draw> = serde_json::from_str(draws).unwrap_or_else(|e| panic!("{e}: {draws}"));
    c.render(&draws, 0);
    let (w, n) = (c.w as usize, (c.w * c.h) as usize);
    let px = c.read(0).unwrap();
    (0..n / 4)
        .map(|i| {
            let (x, y) = (i % (w / 2), i / (w / 2));
            let luma: f32 = [0, 1, w, w + 1].iter().map(|k| px[2 * y * w + 2 * x + k] as f32).sum();
            [luma / 4.0, px[n + y * w + 2 * x] as f32, px[n + y * w + 2 * x + 1] as f32]
        })
        .collect()
}

/// El color opaco `c` en BT.709 de rango limitado.
fn yuv([r, g, b, _]: Rgba) -> [f32; 3] {
    let y = 0.2126 * r + 0.7152 * g + 0.0722 * b;
    [16.0 + 219.0 * y, 128.0 + 224.0 * (b - y) / 1.8556, 128.0 + 224.0 * (r - y) / 1.5748]
}

fn at(px: &[[f32; 3]], x: usize, y: usize) -> [f32; 3] {
    px[y / 2 * (N / 2) + x / 2]
}

fn near(name: &str, got: [f32; 3], want: Rgba, tol: f32) {
    let want = yuv(want);
    assert!(got.iter().zip(want).all(|(a, b)| (a - b).abs() <= tol), "{name}: {got:?}, no {want:?}");
}

fn rect([x, y, w, h]: [f32; 4], c: Rgba) -> String {
    format!(r#"{{"kind":"shape","quad":[{x},{y},{w},{h}],"rect":[{x},{y},{w},{h}],"radius":0,"softness":1,"color":{c:?},"opacity":1}}"#)
}

fn group(more: &str, draws: &[String]) -> String {
    format!(r#"{{"kind":"group",{more},"draws":[{}]}}"#, draws.join(","))
}

fn list(draws: &[String]) -> String {
    format!("[{}]", draws.join(","))
}

fn over(b: Rgba, s: Rgba) -> Rgba {
    let a = s[3] + b[3] * (1.0 - s[3]);
    std::array::from_fn(|i| if i == 3 { a } else { (s[i] * s[3] + b[i] * b[3] * (1.0 - s[3])) / a.max(1e-9) })
}

const ALL: [f32; 4] = [0.0, 0.0, N as f32, N as f32];
const BRIGHT: &str = r#"{"kind":"color","matrix":[[2,0,0,0],[0,2,0,0],[0,0,2,0]]}"#;
const DIM: &str = r#"{"kind":"color","matrix":[[0.5,0,0,0],[0,0.5,0,0],[0,0,0.5,0]]}"#;
const INVERT: &str = r#"{"kind":"color","matrix":[[-1,0,0,1],[0,-1,0,1],[0,0,-1,1]]}"#;

#[test]
#[ignore = "necesita una GPU NVIDIA"]
fn los_filtros_de_color_van_en_orden_sin_premultiplicar_y_limitan_cada_paso() {
    let mut c = Compositor::new(N as u32, N as u32, "#204060").unwrap();
    let back = [32.0 / 255.0, 64.0 / 255.0, 96.0 / 255.0, 1.0];
    let s = [0.7, 0.4, 0.2, 0.5];
    let mut check = |name: &str, filters: &[&str], want: Rgba| {
        let px = draw(&mut c, &list(&[group(&format!(r#""filters":[{}]"#, filters.join(",")), &[rect(ALL, s)])]));
        near(name, at(&px, 60, 60), over(back, want), 1.5);
    };
    check("aclara", &[BRIGHT], [1.0, 0.8, 0.4, 0.5]);
    check("aclara y oscurece", &[BRIGHT, DIM], [0.5, 0.4, 0.2, 0.5]);
    check("oscurece y aclara", &[DIM, BRIGHT], [0.7, 0.4, 0.2, 0.5]);
    check("invierte", &[INVERT], [0.3, 0.6, 0.8, 0.5]);
    check("seis seguidos, que son dos pasadas", &[INVERT, INVERT, INVERT, DIM, BRIGHT, INVERT], [0.7, 0.4, 0.2, 0.5]);
    check("opacity", &[r#"{"kind":"opacity","amount":0.5}"#, INVERT], [0.3, 0.6, 0.8, 0.25]);
    check("un desenfoque ancho no cambia un color liso, y sigue el color", &[r#"{"kind":"blur","sigma":2}"#, INVERT], [0.3, 0.6, 0.8, 0.5]);
}

/// Parte de una gaussiana a la izquierda de `x`.
fn cdf(x: f32) -> f32 {
    (0..4000).map(|i| -8.0 + (i as f32 + 0.5) * (x + 8.0) / 4000.0).map(|t| (-t * t / 2.0).exp()).sum::<f32>() * (x + 8.0) / 4000.0 / 2.506_628_3
}

/// Alfa de tinta negra sobre blanco en un bloque de 2 x 2.
fn dark(px: &[[f32; 3]], x: usize, y: usize) -> f32 {
    1.0 - (at(px, x, y)[0] - 16.0) / 219.0
}

#[test]
#[ignore = "necesita una GPU NVIDIA"]
fn drop_shadow_tine_la_silueta_debajo_y_gira_con_el_grupo() {
    let mut c = Compositor::new(N as u32, N as u32, "#FFFFFF").unwrap();
    let shadow = |more: &str, opacity: &str| {
        list(&[group(&format!(r#"{more}"filters":[{opacity}{{"kind":"shadow","offset":[30,0],"sigma":8,"color":[0,0,0,1]}}]"#), &[rect([24.0, 24.0, 40.0, 80.0], [1.0, 1.0, 1.0, 1.0])])])
    };
    let px = draw(&mut c, &shadow("", ""));
    assert!(dark(&px, 58, 64) < 0.01, "la caja tapa su sombra");
    for x in [70, 84, 94, 104, 116] {
        let want = cdf((94.0 - (x as f32 + 1.0)) / 8.0) - cdf((54.0 - (x as f32 + 1.0)) / 8.0);
        assert!((dark(&px, x, 64) - want).abs() < 0.02, "en {x}: {} y no {want}", dark(&px, x, 64));
    }
    // Girado 90° en torno al centro, la sombra cae hacia abajo.
    let turned = draw(&mut c, &shadow(r#""rotate":[1.5707964,64,64],"#, ""));
    assert!((dark(&turned, 64, 84) - dark(&px, 84, 64)).abs() < 0.03);
    // Con opacity antes, la mitad de la sombra asoma también por debajo de la caja.
    let faint = draw(&mut c, &shadow("", r#"{"kind":"opacity","amount":0.5},"#));
    assert!((dark(&faint, 80, 64) - dark(&px, 80, 64) / 2.0).abs() < 0.02);
    assert!((dark(&faint, 62, 64) - 0.25 * (cdf((94.0 - 63.0) / 8.0) - cdf((54.0 - 63.0) / 8.0))).abs() < 0.03, "{}", dark(&faint, 62, 64));
}

#[test]
#[ignore = "necesita una GPU NVIDIA"]
fn lo_deformado_se_difumina_antes_de_deformarlo() {
    let mut c = Compositor::new(N as u32, N as u32, "#FFFFFF").unwrap();
    let black = rect([8.0, 32.0, 16.0, 64.0], [0.0, 0.0, 0.0, 1.0]);
    for (kind, name) in [(r#""blur":3"#, "blur"), (r#""filters":[{"kind":"blur","sigma":3}]"#, "filters")] {
        // scaleX(4): 12 px de sigma a lo ancho y 3 a lo alto.
        let px = draw(&mut c, &list(&[group(&format!(r#""matrix":[4,0,0,1,0,0],{kind}"#), std::slice::from_ref(&black))]));
        for x in [10, 24, 40, 64, 96, 110] {
            let u = x as f32 + 1.0;
            let want = cdf((96.0 - u) / 12.0) - cdf((32.0 - u) / 12.0);
            assert!((dark(&px, x, 64) - want).abs() < 0.03, "{name} en x = {x}: {} y no {want}", dark(&px, x, 64));
        }
        for y in [26, 30, 34, 40] {
            let want = cdf((y as f32 + 1.0 - 32.0) / 3.0) * (cdf(32.0 / 12.0) - cdf(-32.0 / 12.0));
            assert!((dark(&px, 63, y) - want).abs() < 0.03, "{name} en y = {y}: {} y no {want}", dark(&px, 63, y));
        }
    }
}

fn lum(c: [f32; 3]) -> f32 {
    0.3 * c[0] + 0.59 * c[1] + 0.11 * c[2]
}

fn with_lum(c: [f32; 3], l: f32) -> [f32; 3] {
    let c = c.map(|v| v + l - lum(c));
    let (lo, hi) = (c.iter().copied().fold(f32::MAX, f32::min), c.iter().copied().fold(f32::MIN, f32::max));
    let c = if lo < 0.0 { c.map(|v| l + (v - l) * l / (l - lo)) } else { c };
    if hi > 1.0 { c.map(|v| l + (v - l) * (1.0 - l) / (hi - l)) } else { c }
}

fn sat(c: [f32; 3]) -> f32 {
    c.iter().copied().fold(f32::MIN, f32::max) - c.iter().copied().fold(f32::MAX, f32::min)
}

fn with_sat(c: [f32; 3], s: f32) -> [f32; 3] {
    let lo = c.iter().copied().fold(f32::MAX, f32::min);
    if sat(c) == 0.0 { [0.0; 3] } else { c.map(|v| (v - lo) * s / sat(c)) }
}

/// B(cb, cs) de la especificación.
fn blend(mode: &str, b: [f32; 3], s: [f32; 3]) -> [f32; 3] {
    let hard = |b: f32, s: f32| if s <= 0.5 { b * 2.0 * s } else { b + (2.0 * s - 1.0) - b * (2.0 * s - 1.0) };
    let each = |f: &dyn Fn(f32, f32) -> f32| std::array::from_fn(|i| f(b[i], s[i]));
    match mode {
        "multiply" => each(&|b, s| b * s),
        "screen" => each(&|b, s| b + s - b * s),
        "overlay" => each(&|b, s| hard(s, b)),
        "darken" => each(&f32::min),
        "lighten" => each(&f32::max),
        "color-dodge" => each(&|b, s| if b == 0.0 { 0.0 } else if s >= 1.0 { 1.0 } else { (b / (1.0 - s)).min(1.0) }),
        "color-burn" => each(&|b, s| if b >= 1.0 { 1.0 } else if s <= 0.0 { 0.0 } else { 1.0 - ((1.0 - b) / s).min(1.0) }),
        "hard-light" => each(&hard),
        "soft-light" => each(&|b, s| {
            let d = if b <= 0.25 { ((16.0 * b - 12.0) * b + 4.0) * b } else { b.sqrt() };
            if s <= 0.5 { b - (1.0 - 2.0 * s) * b * (1.0 - b) } else { b + (2.0 * s - 1.0) * (d - b) }
        }),
        "difference" => each(&|b, s| (b - s).abs()),
        "exclusion" => each(&|b, s| b + s - 2.0 * b * s),
        "hue" => with_lum(with_sat(s, sat(b)), lum(b)),
        "saturation" => with_lum(with_sat(b, sat(s)), lum(b)),
        "color" => with_lum(s, lum(b)),
        "luminosity" => with_lum(b, lum(s)),
        _ => unreachable!("{mode}"),
    }
}

const MODES: [&str; 15] = ["multiply", "screen", "overlay", "darken", "lighten", "color-dodge", "color-burn", "hard-light", "soft-light", "difference", "exclusion", "hue", "saturation", "color", "luminosity"];

/// La mezcla entera, también con fondo y capa translúcidos.
fn composed(mode: &str, b: Rgba, s: Rgba) -> Rgba {
    let rgb = |c: Rgba| [c[0], c[1], c[2]];
    let a = s[3] + b[3] * (1.0 - s[3]);
    if mode == "plus-lighter" {
        let a = (s[3] + b[3]).min(1.0);
        return std::array::from_fn(|i| if i == 3 { a } else { (s[i] * s[3] + b[i] * b[3]).min(1.0) / a });
    }
    let mixed = blend(mode, rgb(b), rgb(s));
    std::array::from_fn(|i| if i == 3 { a } else { ((1.0 - b[3]) * s[3] * s[i] + s[3] * b[3] * mixed[i] + (1.0 - s[3]) * b[3] * b[i]) / a })
}

#[test]
#[ignore = "necesita una GPU NVIDIA"]
fn cada_modo_de_mezcla_da_lo_de_su_formula() {
    let mut c = Compositor::new(N as u32, N as u32, "#000000").unwrap();
    let backs = [[0.8, 0.3, 0.1, 1.0], [0.1, 0.6, 0.9, 1.0], [0.2, 0.2, 0.2, 1.0], [0.9, 0.7, 0.2, 0.6]];
    let tops = [[0.3, 0.7, 0.6, 1.0], [0.9, 0.2, 0.4, 0.5]];
    let clip = r#""clip":{"rect":[0,0,128,128]},"#;
    for mode in MODES.into_iter().chain(["plus-lighter"]) {
        for (b, s) in backs.iter().flat_map(|b| tops.iter().map(move |s| (*b, *s))) {
            let want = over([0.0, 0.0, 0.0, 1.0], composed(mode, b, s));
            // Estos dos dividen por el color: el redondeo a 8 bits de lo que leen sale multiplicado por 3 o más.
            let tol = if ["color-dodge", "color-burn"].contains(&mode) { 5.0 } else { 2.0 };
            let top = group(&format!(r#""blend":"{mode}""#), &[rect([32.0, 32.0, 64.0, 64.0], s)]);
            // En una capa aparte: el fondo negro no cuenta.
            let px = draw(&mut c, &list(&[group(r#""isolate":true"#, &[rect(ALL, b), top.clone()])]));
            near(&format!("{mode} {b:?} {s:?}"), at(&px, 64, 64), want, tol);
            near(&format!("{mode} fuera"), at(&px, 10, 10), over([0.0, 0.0, 0.0, 1.0], b), 1.5);
            // Bajo dos recortes que no se pueden juntar, el grupo de en medio va en una capa que deja ver lo de detrás.
            if b[3] == 1.0 {
                let mid = group(&format!(r#"{clip}"rotate":[0.3,64,64]"#), &[top]);
                let px = draw(&mut c, &list(&[rect(ALL, b), group(r#""clip":{"rect":[8,8,112,112],"radius":30}"#, &[mid])]));
                near(&format!("{mode} {b:?} {s:?} con recortes"), at(&px, 64, 64), want, tol + 0.5);
            }
        }
    }
}

#[test]
#[ignore = "necesita una GPU NVIDIA"]
fn sumar_muchas_capas_tenues_no_arrastra_el_redondeo() {
    let mut c = Compositor::new(N as u32, N as u32, "#102030").unwrap();
    for n in [2, 10, 37] {
        for color in [[200.0 / 255.0, 100.0 / 255.0, 20.0 / 255.0, 1.0], [1.0; 4]] {
            let one = group(&format!(r#""blend":"plus-lighter","filters":[{{"kind":"opacity","amount":{}}}]"#, 1.0 / n as f32), &[rect(ALL, color)]);
            let px = draw(&mut c, &list(&[group(r#""isolate":true"#, &vec![one; n])]));
            near(&format!("{n} capas"), at(&px, 64, 64), color, 1.0);
        }
    }
    // Sobre lo que ya hay, se suma a ello.
    let add = |v: f32| group(r#""blend":"plus-lighter""#, &[rect(ALL, [v, 0.0, 0.0, 1.0])]);
    let px = draw(&mut c, &list(&[add(0.1), add(0.2)]));
    near("suma", at(&px, 64, 64), [16.0 / 255.0 + 0.3, 32.0 / 255.0, 48.0 / 255.0, 1.0], 1.5);
}

#[test]
#[ignore = "necesita una GPU NVIDIA"]
fn backdrop_filtra_lo_de_detras_dentro_de_su_caja_y_refleja_los_bordes() {
    let mut c = Compositor::new(N as u32, N as u32, "#FFFFFF").unwrap();
    // Negro hasta x = 40; la caja va de 32 a 96, con 8 de sigma.
    let ink = rect([0.0, 0.0, 40.0, 128.0], [0.0, 0.0, 0.0, 1.0]);
    let glass = |more: &str| group(&format!(r#"{more}"backdrop":{{"filters":[{{"kind":"blur","sigma":8}}],"rect":[32,32,64,64],"radius":0}}"#), &[]);
    let mirrored = |x: f32| {
        let (mut sum, mut total) = (0.0, 0.0);
        for k in -240..=240 {
            let t = k as f32 / 10.0;
            let q = (x + t - 32.0).rem_euclid(128.0);
            let g = (-t * t / 128.0).exp();
            total += g;
            sum += if q.min(128.0 - q) < 8.0 { g } else { 0.0 };
        }
        sum / total
    };
    for (more, name) in [("", "suelto"), (r#""opacity":0.999,"#, "en una capa"), (r#""matrix":[1,0,0,1,0,0],"#, "con matriz")] {
        let px = draw(&mut c, &list(&[ink.clone(), glass(more)]));
        for x in [32, 36, 40, 48, 60, 90] {
            let want = mirrored(x as f32 + 1.0);
            assert!((dark(&px, x, 64) - want).abs() < 0.03, "{name} en {x}: {} y no {want}", dark(&px, x, 64));
        }
        assert!(dark(&px, 28, 64) > 0.99 && dark(&px, 44, 20) < 0.01, "{name}: fuera de la caja no cambia nada");
    }
    // Su opacidad mezcla lo filtrado con lo de detrás, y lo de dentro se pinta encima.
    let half = draw(&mut c, &list(&[ink.clone(), group(r#""opacity":0.5,"backdrop":{"filters":[{"kind":"color","matrix":[[-1,0,0,1],[0,-1,0,1],[0,0,-1,1]]}],"rect":[0,0,128,128],"radius":0}"#, &[rect([80.0, 80.0, 40.0, 40.0], [1.0, 1.0, 1.0, 1.0])])]));
    assert!((dark(&half, 20, 64) - 0.5).abs() < 0.01 && (dark(&half, 70, 64) - 0.5).abs() < 0.01 && dark(&half, 100, 100) < 0.01);
    // Un recorte redondeado y girado por fuera de otro: también a través de la capa que hace falta.
    let nested = group(r#""rotate":[0.2,64,64],"clip":{"rect":[20,20,88,88],"radius":20}"#, &[group(r#""rotate":[-0.2,64,64],"clip":{"rect":[32,32,64,64]}"#, &[glass("")])]);
    let px = draw(&mut c, &list(&[ink, nested]));
    assert!((dark(&px, 48, 64) - mirrored(49.0)).abs() < 0.03, "{} y no {}", dark(&px, 48, 64), mirrored(49.0));
}

#[test]
#[ignore = "necesita una GPU NVIDIA"]
fn backdrop_con_un_radio_por_esquina() {
    let mut c = Compositor::new(N as u32, N as u32, "#FFFFFF").unwrap();
    let glass = format!(r#"[{{"kind":"group","backdrop":{{"filters":[{INVERT}],"rect":[0,0,128,128],"radii":[[64,64],[0,0],[0,0],[32,16]]}},"draws":[]}}]"#);
    let px = draw(&mut c, &glass);
    let (black, white) = ([0.0, 0.0, 0.0, 1.0], [1.0; 4]);
    for (x, y, want) in [(4, 4, white), (124, 4, black), (124, 124, black), (2, 124, white), (30, 110, black), (64, 64, black)] {
        near(&format!("{x},{y}"), at(&px, x, y), want, 3.0);
    }
}

/// Una de cada clase de capa: opacidad, desenfoque, color, sombra, cada camino de las mezclas, lo de detrás, máscara, recortes
/// que no se juntan, matriz con y sin perspectiva, y degradados.
fn every_layer() -> String {
    let c = |x: f32, y: f32| rect([x, y, 20.0, 20.0], [0.9, 0.4, 0.2, 0.7]);
    let shadow = r#"{"kind":"shadow","offset":[3,3],"sigma":2,"color":[0,0,1,0.8]}"#;
    let turned = |inner: &str| format!(r#""clip":{{"rect":[70,70,30,24],"radius":8}},"draws":[{{"kind":"group","rotate":[0.4,84,82],"clip":{{"rect":[72,70,24,24],"radius":6}},"draws":[{inner}]}}]"#);
    list(&[
        r#"{"kind":"paint","rect":[0,0,128,64],"gradient":{"kind":"linear","angle":1.2,"stops":[[0,1,0,0,0.5],[1,0,0.4,1,1]]}}"#.into(),
        group(r#""opacity":0.5"#, &[c(4.0, 4.0), c(12.0, 12.0)]),
        group(r#""blur":3"#, &[c(40.0, 4.0)]),
        group(&format!(r#""filters":[{BRIGHT},{shadow},{INVERT}]"#), &[c(70.0, 4.0)]),
        group(r#""blend":"multiply""#, &[c(100.0, 4.0)]),
        group(r#""blend":"screen""#, &[c(4.0, 40.0)]),
        group(r#""blend":"plus-lighter""#, &[c(30.0, 40.0)]),
        group(r#""blend":"plus-lighter","opacity":0.4"#, &[c(34.0, 44.0)]),
        group(r#""opacity":0.9"#, &[c(60.0, 40.0), group(r#""blend":"luminosity""#, &[c(66.0, 46.0)])]),
        group(&format!(r#""backdrop":{{"filters":[{{"kind":"blur","sigma":4}},{DIM}],"rect":[90,36,30,24],"radius":6}}"#), &[c(96.0, 40.0)]),
        group(r#""mask":{"kind":"linear","from":[4,0],"to":[24,0],"stops":[[0,1],[1,0]]}"#, &[c(4.0, 70.0)]),
        format!(r#"{{"kind":"group",{}}}"#, turned(&group(r#""blend":"difference""#, &[c(74.0, 72.0)]))),
        group(r#""matrix":[1,0.2,0,1,30,70],"blur":2"#, &[c(4.0, 0.0)]),
        group(r#""matrix":[1,0,4,0,1,100,0.004,0,1],"opacity":0.7"#, &[c(4.0, 0.0)]),
    ])
}

#[test]
#[ignore = "necesita una GPU NVIDIA"]
fn todas_las_capas_salen_igual_en_un_lienzo_de_mas_de_8_bits() {
    let draws: Vec<Draw> = serde_json::from_str(&every_layer()).unwrap();
    let mut c = Compositor::open().unwrap();
    let mut luma = |pixels: Pixels, background: &str| {
        c.output(pixels, Color::Bt709);
        c.resize(N as u32, N as u32, background);
        c.render(&draws, 0);
        let px = c.read(0).unwrap();
        let shift = pixels.bits() - 8 + pixels.lift();
        let y = |i: usize| if pixels.bits() > 8 { u16::from_le_bytes([px[2 * i], px[2 * i + 1]]) as f32 / (1u32 << shift) as f32 } else { px[i] as f32 };
        (0..N * N).map(y).collect::<Vec<_>>()
    };
    let eight = luma(Pixels::Nv12, "#304860");
    for p in [Pixels::P010le, Pixels::Yuv420p10le, Pixels::Yuv422p10le, Pixels::Yuv444p16le, Pixels::Yuva444p10le, Pixels::Nv12] {
        let got = luma(p, "#304860");
        let (at, worst) = got.iter().zip(&eight).map(|(a, b)| (a - b).abs()).enumerate().max_by(|a, b| a.1.total_cmp(&b.1)).unwrap();
        // Cada capa de 8 bits redondea por su cuenta: se pueden juntar un par de niveles.
        assert!(worst <= 3.0, "{p:?}: {worst} niveles en ({}, {})", at % N, at / N);
    }
}

#[test]
#[ignore = "necesita una GPU NVIDIA"]
fn sin_fondo_cada_mezcla_guarda_el_color_y_el_alfa_de_su_formula() {
    let mut c = Compositor::open().unwrap();
    c.output(Pixels::Rgba, Color::Bt709);
    c.resize(N as u32, N as u32, "#00000000");
    let mut paint = |draws: &str| {
        c.render(&serde_json::from_str::<Vec<Draw>>(draws).unwrap(), 0);
        let px = c.read(0).unwrap();
        move |x: usize, y: usize| -> Rgba { std::array::from_fn(|i| px[(y * N + x) * 4 + i] as f32 / 255.0) }
    };
    let same = |name: &str, got: Rgba, want: Rgba| assert!(got.iter().zip(want).all(|(a, b)| (a - b).abs() < 0.012), "{name}: {got:?}, no {want:?}");
    let (b, s) = ([0.8, 0.3, 0.1, 0.5], [0.4, 0.7, 0.9, 0.6]);
    let left = [0.0, 0.0, 64.0, 128.0];
    for mode in ["multiply", "screen", "overlay", "darken", "lighten", "color-dodge", "color-burn", "hard-light", "soft-light", "difference", "exclusion", "hue", "saturation", "color", "luminosity"] {
        let got = paint(&list(&[rect(left, b), group(&format!(r#""blend":"{mode}""#), &[rect(ALL, s)])]));
        same(mode, got(20, 64), composed(mode, b, s));
        same(&format!("{mode} sobre nada"), got(100, 64), s);
    }
    // Dos opacos que suman más de 1, y encima negro a medias: si el lienzo guardara el 1.3, saldría 0.65.
    let light = |c: Rgba| group(r#""blend":"plus-lighter""#, &[rect(ALL, c)]);
    let (r1, r2, dim) = ([0.6, 0.0, 0.0, 1.0], [0.7, 0.2, 0.0, 1.0], rect(ALL, [0.0, 0.0, 0.0, 0.5]));
    let sum = |list: &[String]| list.join(",");
    for (name, draws) in [
        ("sumados sobre algo", sum(&[rect(ALL, r1), light(r2), dim.clone()])),
        ("sumados en racha", sum(&[light(r1), light(r2), dim.clone()])),
        ("sumados en una capa", group(r#""isolate":true"#, &[rect(ALL, r1), light(r2), dim.clone()])),
    ] {
        same(name, paint(&format!("[{draws}]"))(64, 64), [0.5, 0.1, 0.0, 1.0]);
    }
    // El grupo de en medio va en una capa propia que deja ver lo de detrás, y no es donde se acumula una suma.
    for mode in ["screen", "plus-lighter", "multiply"] {
        let back = [0.5, 0.2, 0.1, 1.0];
        let mid = group(r#""clip":{"rect":[0,0,128,128]},"rotate":[0.3,64,64]"#, &[group(&format!(r#""blend":"{mode}""#), &[rect(ALL, s)])]);
        let got = paint(&list(&[rect(ALL, back), group(r#""clip":{"rect":[8,8,112,112],"radius":30}"#, &[mid])]));
        same(&format!("{mode} con recortes"), got(64, 64), composed(mode, back, s));
    }
    let got = paint(&list(&[rect(left, [1.0, 0.0, 0.0, 0.5]), light([0.0, 0.0, 1.0, 0.3])]));
    same("sumar también suma el alfa", got(20, 64), [0.5 / 0.8, 0.0, 0.3 / 0.8, 0.8]);
    same("sumar sobre nada", got(100, 64), [0.0, 0.0, 1.0, 0.3]);
}
