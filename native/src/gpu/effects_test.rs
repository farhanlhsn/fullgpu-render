//! Pruebas en la GPU de las transformaciones de los grupos, comparadas con la cobertura calculada a fuerza bruta.

use super::*;

const N: usize = 128;

fn white() -> Compositor {
    Compositor::new(N as u32, N as u32, "#FFFFFF").unwrap()
}

/// Alfa de tinta negra sobre fondo blanco, por píxel, de una lista de dibujo en JSON.
fn ink(c: &mut Compositor, draws: &str) -> Vec<f32> {
    let draws: Vec<Draw> = serde_json::from_str(draws).unwrap();
    c.render(&draws, 0);
    let n = (c.w * c.h) as usize;
    c.read(0).unwrap()[..n].iter().map(|&y| 1.0 - (y as f32 - 16.0) / 219.0).collect()
}

fn black([x, y, w, h]: [f32; 4], more: &str) -> String {
    format!(r#"{{"kind":"shape","quad":[{x},{y},{w},{h}],"rect":[{x},{y},{w},{h}],"radius":0,"softness":1,"color":[0,0,0,1],"opacity":1{more}}}"#)
}

fn grouped(m: &[f32], inner: &str) -> String {
    format!(r#"[{{"kind":"group","matrix":{m:?},"draws":[{inner}]}}]"#)
}

/// Parte de cada píxel que cubre `inside` (en las coordenadas de dentro) vista a través de `m`.
fn covered(m: &[f32], inside: impl Fn(f32, f32) -> bool) -> Vec<f32> {
    let inv = Matrix::try_from(m.to_vec()).unwrap().inverse().unwrap();
    let hit = |x: f32, y: f32| {
        let [px, py] = inv.apply(x, y);
        // Con w < 0 está detrás de la cámara.
        inv.0[6] * x + inv.0[7] * y + inv.0[8] > 0.0 && inside(px, py)
    };
    (0..N * N).map(|i| (0..64).filter(|k| hit((i % N) as f32 + (k % 8) as f32 / 8.0 + 0.0625, (i / N) as f32 + (k / 8) as f32 / 8.0 + 0.0625)).count() as f32 / 64.0).collect()
}

/// Falla si la media o el 99,5 % de los píxeles se alejan demasiado (en la punta de una esquina el SDF se aleja más).
fn same(name: &str, got: &[f32], want: &[f32]) {
    let mut d: Vec<f32> = got.iter().zip(want).map(|(a, b)| (a - b).abs()).collect();
    let mean = d.iter().sum::<f32>() / d.len() as f32;
    d.sort_by(f32::total_cmp);
    let most = d[d.len() * 995 / 1000];
    assert!(mean < 0.004 && most < 0.17, "{name}: media {mean}, 99,5 % {most}, máximo {}", d[d.len() - 1]);
}

const AFFINE: [[f32; 6]; 5] = [
    [0.2, 0.0, 0.0, 1.0, 50.0, 0.0],   // scaleX(0.2)
    [-1.0, 0.0, 0.0, 1.0, 128.0, 0.0], // espejo
    [1.0, 0.0, 0.7, 1.0, -40.0, 0.0],  // skewX
    [1.0, 0.3, -0.5, 0.4, 40.0, 20.0],
    [0.01, 0.0, 0.0, 1.0, 64.3, 0.0], // casi de canto: menos de un píxel
];

/// Un plano girado 60° en torno a un eje vertical en x = 64, a `d` px de la cámara.
fn turned(d: f32) -> [f32; 9] {
    let (s, c) = (60f32).to_radians().sin_cos();
    // T(64, 64) P(d) Ry T(-64, -64)
    let m = Matrix::turn(1.0, 0.0, 64.0, 64.0).then(&Matrix([c, 0.0, 0.0, 0.0, 1.0, 0.0, s / d, 0.0, 1.0]));
    m.then(&Matrix::turn(1.0, 0.0, -64.0, -64.0)).0
}

#[test]
#[ignore = "necesita una GPU NVIDIA"]
fn matrix_dibuja_las_formas_con_el_borde_suavizado_a_un_pixel_de_pantalla() {
    let mut c = white();
    let r = [20.0, 30.0, 70.0, 50.0];
    let within = |r: [f32; 4]| move |x: f32, y: f32| x > r[0] && x < r[0] + r[2] && y > r[1] && y < r[1] + r[3];
    let round = |x: f32, y: f32| {
        let past = |p: f32, o: f32, l: f32| ((p - (o + l / 2.0)).abs() - l / 2.0 + 20.0).max(0.0);
        past(x, r[0], r[2]).hypot(past(y, r[1], r[3])) < 20.0
    };
    let flat = AFFINE.iter().map(|m| m.to_vec());
    for m in flat.chain([turned(150.0).to_vec(), turned(60.0).to_vec()]) {
        let got = ink(&mut c, &grouped(&m, &black(r, "")));
        same(&format!("{m:?}"), &got, &covered(&m, within(r)));
        let got = ink(&mut c, &grouped(&m, &black(r, "").replace(r#""radius":0"#, r#""radius":20"#)));
        same(&format!("redondo {m:?}"), &got, &covered(&m, round));
        let got = ink(&mut c, &grouped(&m, &black(r, r#","stroke":8"#)));
        let hole = within([28.0, 38.0, 54.0, 34.0]);
        same(&format!("borde {m:?}"), &got, &covered(&m, |x, y| within(r)(x, y) && !hole(x, y)));
    }
}

#[test]
#[ignore = "necesita una GPU NVIDIA"]
fn el_fondo_de_una_caja_redonda_no_asoma_por_fuera_de_su_borde_tampoco_deformada() {
    let mut c = white();
    let r = [20.0, 30.0, 70.0, 50.0];
    // Relleno negro con un borde blanco encima, sobre blanco: solo se puede ver el negro de dentro del borde.
    let edge = r#"{"widths":[6,6,6,6],"colors":[[1,1,1,1],[1,1,1,1],[1,1,1,1],[1,1,1,1]]}"#;
    let paint = |more: &str| format!(r#"{{"kind":"paint","rect":{r:?},"radii":[[20,20],[20,20],[20,20],[20,20]],{more}}}"#);
    let shape = |more: &str| black(r, more).replace(r#""radius":0"#, r#""radius":20"#);
    let ways = [
        format!("{},{}", shape(r#","under":[6,1]"#), shape(r#","stroke":6"#).replace("[0,0,0,1]", "[1,1,1,1]")),
        format!("{},{}", paint(&format!(r#""color":[0,0,0,1],"under":{edge}"#)), paint(&format!(r#""border":{edge}"#))),
    ];
    let hole = |x: f32, y: f32| {
        let past = |p: f32, o: f32, l: f32| ((p - (o + l / 2.0)).abs() - l / 2.0 + 14.0).max(0.0);
        past(x, 26.0, 58.0).hypot(past(y, 36.0, 38.0)) < 14.0
    };
    let twice = [2.0, 0.0, 0.0, 2.0, -40.0, -50.0];
    let spun = [0.9, 0.5, -0.5, 0.9, 35.0, -15.0];
    for m in AFFINE.iter().chain([&twice, &spun]).map(|m| m.to_vec()).chain([turned(150.0).to_vec(), turned(60.0).to_vec()]) {
        let inside = covered(&m, hole);
        let near = |i: usize| (0..9).any(|k| inside.get((i + k % 3 + k / 3 * N).wrapping_sub(N + 1)).is_some_and(|&v| v > 0.0));
        for (way, draws) in ["shape", "paint"].iter().zip(&ways) {
            let got = ink(&mut c, &grouped(&m, draws));
            let worst = got.iter().enumerate().filter(|(i, _)| !near(*i)).map(|(_, &v)| v).fold(0.0, f32::max);
            // De canto, el fondo y el borde caen en el mismo píxel.
            assert!(worst < 0.02 || m[0] == 0.01, "{way} {m:?}: asoma {worst}");
            same(&format!("{way} {m:?}"), &got, &inside);
        }
    }
}

#[test]
#[ignore = "necesita una GPU NVIDIA"]
fn matrix_lleva_imagenes_recortes_mascaras_y_capas() {
    let mut c = white();
    let r = [20.0, 30.0, 70.0, 50.0];
    // Cuadros negros y transparentes de 10 px, con 4 texels por px.
    let on = |x: f32, y: f32| (x / 10.0).floor() as i32 % 2 == (y / 10.0).floor() as i32 % 2;
    let rgba = (0..280 * 200).flat_map(|i| [0, 0, 0, if on((i % 280) as f32 / 4.0, (i / 280) as f32 / 4.0) { 255 } else { 0 }]).collect();
    c.add_image("i", &TextImage { w: 280, h: 200, rgba, bleed: [0, 0] });
    let image = format!(r#"{{"kind":"image","id":"i","quad":{r:?},"radius":0,"opacity":1}}"#);
    let within = |x: f32, y: f32| x > r[0] && x < r[0] + r[2] && y > r[1] && y < r[1] + r[3];
    let all = black([-500.0, -500.0, 1128.0, 1128.0], "");
    for m in AFFINE.iter().map(|m| m.to_vec()).chain([turned(150.0).to_vec()]) {
        same(&format!("imagen {m:?}"), &ink(&mut c, &grouped(&m, &image)), &covered(&m, |x, y| within(x, y) && on(x - r[0], y - r[1])));
        let mut group = |more: &str| ink(&mut c, &format!(r#"[{{"kind":"group","matrix":{m:?},{more},"draws":[{all}]}}]"#));
        same(&format!("clip {m:?}"), &group(r#""clip":{"rect":[20,30,70,50]}"#), &covered(&m, within));
        same(&format!("capa con clip {m:?}"), &group(r#""opacity":0.999,"clip":{"rect":[20,30,70,50]}"#), &covered(&m, within));
        if m[0] == 0.01 {
            continue; // las máscaras con forma no afinan por debajo del píxel
        }
        let triangle = |x: f32, y: f32| x > 20.0 && y > 20.0 && x + y < 120.0;
        same(&format!("máscara {m:?}"), &group(r#""mask":{"kind":"polygon","points":[[20,20],[100,20],[20,100]]}"#), &covered(&m, triangle));
        let ellipse = |x: f32, y: f32| ((x - 60.0) / 50.0).hypot((y - 60.0) / 30.0) < 1.0;
        same(&format!("elipse {m:?}"), &group(r#""mask":{"kind":"ellipse","center":[60,60],"radius":[50,30]}"#), &covered(&m, ellipse));
    }
}

#[test]
#[ignore = "necesita una GPU NVIDIA"]
fn las_matrices_se_componen_con_los_giros_y_entre_ellas() {
    let mut c = white();
    let r = [40.0, 40.0, 30.0, 20.0];
    let within = |x: f32, y: f32| x > r[0] && x < r[0] + r[2] && y > r[1] && y < r[1] + r[3];
    let (a, b) = ([1.0, 0.0, 0.5, 1.0, -20.0, 0.0], [0.5, 0.0, 0.0, 1.5, 20.0, -10.0]);
    let spin = Matrix::turn(0.6, 0.8, 64.0 - (0.6 * 64.0 - 0.8 * 64.0), 64.0 - (0.8 * 64.0 + 0.6 * 64.0));
    let got = ink(&mut c, &format!(r#"[{{"kind":"group","rotate":[0.92729522,64,64],"draws":[{{"kind":"group","matrix":{a:?},"rotate":[0.92729522,64,64],"draws":{}}}]}}]"#, grouped(&b, &black(r, ""))));
    let m = |v: [f32; 6]| Matrix::try_from(v.to_vec()).unwrap();
    let all = spin.then(&m(a)).then(&spin).then(&m(b));
    same("anidadas", &got, &covered(&all.0, within));
}

#[test]
#[ignore = "necesita una GPU NVIDIA"]
fn una_sombra_se_deforma_con_su_grupo_y_lo_que_pasa_por_detras_de_la_camara_no_se_ve() {
    let mut c = white();
    let shadow = r#"{"kind":"shape","quad":[-40,-40,208,208],"rect":[34,34,60,60],"radius":0,"softness":20,"color":[0,0,0,1],"opacity":1}"#;
    let flat = ink(&mut c, &format!("[{shadow}]"));
    let wide = ink(&mut c, &grouped(&[0.5, 0.0, 0.0, 1.0, 32.0, 0.0], shadow));
    for (x, y) in [(64, 64), (48, 64), (52, 40), (60, 100)] {
        // El píxel x + 0,5 cae entre dos de los de sin encoger.
        let u = (x - 32) * 2;
        let want = (flat[y * N + u] + flat[y * N + u + 1]) / 2.0;
        assert!((wide[y * N + x] - want).abs() < 0.012, "({x}, {y}): {} en vez de {want}", wide[y * N + x]);
    }
    // w = 1 - x / 64: el plano llega a la cámara en x = 64 y lo de más allá está detrás.
    let m = [1.0, 0.0, 0.0, 0.0, 1.0, 0.0, -1.0 / 64.0, 0.0, 1.0];
    let got = ink(&mut c, &grouped(&m, &black([-300.0, 10.0, 600.0, 4.0], "")));
    same("detrás", &got, &covered(&m, |x, y| x > -300.0 && x < 300.0 && y > 10.0 && y < 14.0));
}

#[test]
#[ignore = "necesita una GPU NVIDIA"]
fn un_fotograma_puede_llevar_miles_de_dibujos() {
    let mut c = white();
    let dots: Vec<String> = (0..64 * 64).map(|i| black([(i % 64 * 2) as f32, (i / 64 * 2) as f32, 1.0, 1.0], "")).collect();
    for _ in 0..2 {
        let got = ink(&mut c, &format!("[{}]", dots.join(",")));
        assert!((0..N * N).all(|i| (got[i] > 0.99) == (i % N % 2 == 0 && i / N % 2 == 0)));
    }
}

#[test]
#[ignore = "necesita una GPU NVIDIA"]
fn un_fotograma_con_capas_no_depende_de_los_que_se_pintaron_antes() {
    let frame = |k: usize, size: f32| {
        let cards: Vec<String> = (0..12)
            .map(|i| {
                let (x, y) = (7.3 + (i % 4) as f32 * size * 1.37, 9.1 + (i / 4) as f32 * size * 1.21);
                let tint = [0.13 + i as f32 * 0.07, 0.9 - i as f32 * 0.06, 0.37, 1.0];
                let card = black([x, y, size, size * 0.7], "").replace("[0,0,0,1]", &format!("{tint:?}"));
                let s = 0.9 + (i + k) as f32 * 0.61;
                format!(
                    r#"{{"kind":"group","blend":"{}","rotate":[{},{x},{y}],"filters":[{{"kind":"shadow","offset":[{},{}],"sigma":{s},"color":[0.2,0,0.4,0.7]}},{{"kind":"blur","sigma":{}}}],"draws":[{card}]}}"#,
                    ["normal", "multiply", "screen"][i % 3],
                    i as f32 * 0.12,
                    3.17 + i as f32,
                    2.71,
                    s * 0.43
                )
            })
            .collect();
        serde_json::from_str::<Vec<Draw>>(&format!("[{}]", cards.join(","))).unwrap()
    };
    let new = || {
        let mut c = Compositor::new(1280, 720, "#FFFFFF").unwrap();
        c.output(Pixels::Rgba, Color::default());
        c.resize(1280, 720, "#FFFFFF");
        c
    };
    let shot = |c: &mut Compositor, draws: &[Draw]| {
        c.render(draws, 0);
        c.read(0).unwrap().to_vec()
    };
    let mut busy = new();
    // La primera deja texturas de 768 px o más: entre potencias de dos, las cuentas salen exactas y no se nota.
    for (k, size) in [610.0, 230.0, 61.0, 330.0, 140.0].into_iter().enumerate() {
        let draws = frame(k, size);
        let (got, want) = (shot(&mut busy, &draws), shot(&mut new(), &draws));
        let off = got.iter().zip(&want).filter(|(a, b)| a != b).count();
        assert_eq!(off, 0, "fotograma {k}: valores distintos de los que da un motor recién abierto");
    }
}

#[test]
#[ignore = "necesita una GPU NVIDIA"]
fn un_video_encogido_por_una_matriz_hace_la_media_tambien_si_llega_en_rgba() {
    use crate::source::Source;
    // Rayas de un texel, blancas y negras: encogidas a la cuarta parte, gris. El centro de cada píxel cae en el de un texel, para
    // que una sola lectura dé blanco o negro.
    let (w, h) = (128, 64);
    let lines = |on: u8, off: u8| (0..w * h).map(|i| if i % 2 == 0 { on } else { off }).collect::<Vec<u8>>();
    let rgba: Vec<u8> = lines(255, 0).into_iter().flat_map(|v| [v, v, v, 255]).collect();
    let nv12 = [lines(235, 16), vec![128; w * h / 2]].concat();
    for (name, source, frame) in [("NV12", Source::default(), nv12), ("RGBA", Source { alpha: true, ..Default::default() }, rgba)] {
        let mut c = white();
        c.add_source("v", w as u32, h as u32, &source);
        c.upload("v", &frame);
        let video = r#"{"kind":"video","source":"v","quad":[0,32,128,64],"rect":[0,32,128,64],"radius":0,"softness":1,"opacity":1}"#;
        let got = ink(&mut c, &grouped(&[0.25, 0.0, 0.0, 1.0, 48.125, 0.0], video));
        for x in 50..78 {
            let v = got[64 * N + x];
            assert!((v - 0.5).abs() < 0.06, "{name}, x {x}: {v}");
        }
    }
}
