//! Pruebas en la GPU de las transiciones entre dos escenas (transitions.wgsl).

use super::*;

const N: usize = 128;
const SCENES: [&str; 10] = ["bookFlip", "crosswarp", "crossZoom", "dissolve", "dreamyZoom", "filmBurn", "linearBlur", "ripple", "swap", "zoomBlur"];

/// Luma (0 a 1) de cada píxel de una lista de dibujo en JSON.
fn luma(c: &mut Compositor, draws: &str) -> Vec<f32> {
    let draws: Vec<Draw> = serde_json::from_str(draws).unwrap();
    c.render(&draws, 0);
    c.read(0).unwrap()[..N * N].iter().map(|&y| (y as f32 - 16.0) / 219.0).collect()
}

fn rect([x, y, w, h]: [f32; 4], v: f32) -> String {
    format!(r#"{{"kind":"shape","quad":[{x},{y},{w},{h}],"rect":[{x},{y},{w},{h}],"radius":0,"softness":1,"color":[{v},{v},{v},1],"opacity":1}}"#)
}

/// Los parámetros por defecto de cada efecto (sdk/transitions.mjs).
fn transition(effect: &str, t: f32, [x, y, w, h]: [f32; 4], before: &str, after: &str) -> String {
    let params = match effect {
        "bookFlip" => "[1,0,0,1]",
        "crossZoom" => "[0.4,0,0,0]",
        "dissolve" => "[0.1,5,1,0]",
        "dreamyZoom" => "[6,1.2,0,0]",
        "filmBurn" => "[2.31,0,0,0]",
        "linearBlur" => "[0.1,0,0,0]",
        "ripple" => "[100,50,0,0]",
        "swap" => "[0.4,0.2,3,0]",
        "zoomBlur" => "[0.5235988,0,0,0]",
        _ => "[0,0,0,0]",
    };
    format!(r#"{{"kind":"transition","effect":"{effect}","rect":[{x},{y},{w},{h}],"progress":{t},"params":{params},"colors":[[1,0,0,1],[0.9,0.9,0.2,1]],"before":[{before}],"after":[{after}]}}"#)
}

/// Media de la diferencia entre dos imágenes, y la mayor.
fn apart(a: &[f32], b: &[f32]) -> (f32, f32) {
    let d: Vec<f32> = a.iter().zip(b).map(|(a, b)| (a - b).abs()).collect();
    (d.iter().sum::<f32>() / d.len() as f32, d.iter().fold(0.0, |m, v| v.max(m)))
}

#[test]
#[ignore = "necesita una GPU NVIDIA"]
fn una_transicion_empieza_en_una_escena_y_acaba_en_la_otra() {
    let mut c = Compositor::new(N as u32, N as u32, "#000000").unwrap();
    let all = [0.0, 0.0, 128.0, 128.0];
    // Con una parte oscura grande: dissolve quita primero lo oscuro, y entre dos lisos cambiaría de golpe.
    let before = [rect(all, 0.8), rect([20.0, 30.0, 90.0, 60.0], 0.1)].join(",");
    let after = [rect(all, 0.4), rect([60.0, 70.0, 30.0, 40.0], 1.0)].join(",");
    let (first, last) = (luma(&mut c, &format!("[{before}]")), luma(&mut c, &format!("[{after}]")));
    for effect in SCENES {
        for (t, want) in [(0.0, &first), (1.0, &last)] {
            // El destello de dreamyZoom y el de filmBurn son nulos en los extremos.
            let got = luma(&mut c, &format!("[{}]", transition(effect, t, all, &before, &after)));
            let (mean, _) = apart(&got, want);
            assert!(mean < 0.004, "{effect} en {t}: {mean}");
        }
        let half = luma(&mut c, &format!("[{}]", transition(effect, 0.7, all, &before, &after)));
        assert!(apart(&half, &first).0 > 0.01 && apart(&half, &last).0 > 0.01, "{effect} a medias");
    }
}

#[test]
#[ignore = "necesita una GPU NVIDIA"]
fn una_transicion_vive_en_su_caja_y_admite_grupos_y_otras_dentro() {
    let mut c = Compositor::new(N as u32, N as u32, "#000000").unwrap();
    // Las escenas se salen de la caja: se ve solo lo de dentro. La mitad de linearBlur entre dos lisos es su media.
    let own = [32.0, 16.0, 64.0, 80.0];
    let plain = transition("linearBlur", 0.5, own, &rect([0.0, 0.0, 128.0, 128.0], 1.0), &rect([0.0, 0.0, 128.0, 128.0], 0.5));
    let px = luma(&mut c, &format!("[{plain}]"));
    let at = |px: &[f32], x: usize, y: usize| px[y * N + x];
    assert!((at(&px, 64, 50) - 0.75).abs() < 0.01 && at(&px, 30, 50) < 0.01 && at(&px, 64, 98) < 0.01, "{}", at(&px, 64, 50));
    // En un grupo con opacidad, girado un cuarto de vuelta en torno al centro.
    let turned = luma(&mut c, &format!(r#"[{{"kind":"group","rotate":[1.5707963,64,64],"opacity":0.5,"draws":[{plain}]}}]"#));
    assert!((at(&turned, 80, 40) - 0.375).abs() < 0.01 && at(&turned, 20, 64) < 0.01, "{}", at(&turned, 80, 40));
    let warped = luma(&mut c, &format!(r#"[{{"kind":"group","matrix":[0.5,0,0,0.5,0,0],"draws":[{plain}]}}]"#));
    assert!((at(&warped, 32, 25) - 0.75).abs() < 0.01 && at(&warped, 50, 25) < 0.01);
    // Una dentro de otra: ripple a 0,2 aún enseña solo la primera.
    let nested = transition("ripple", 0.2, [0.0, 0.0, 128.0, 128.0], &plain, &rect([0.0, 0.0, 128.0, 128.0], 1.0));
    assert!((at(&luma(&mut c, &format!("[{nested}]")), 64, 50) - 0.75).abs() < 0.01);
}

#[test]
#[ignore = "necesita una GPU NVIDIA"]
fn el_destello_entra_y_se_retira_sobre_lo_de_debajo() {
    let mut c = Compositor::new(N as u32, N as u32, "#000000").unwrap();
    let mut lit = |t: f32| {
        let px = luma(&mut c, &format!(r#"[{{"kind":"transition","effect":"lightLeak","rect":[0,0,128,128],"progress":{t},"params":[3,0,0,0]}}]"#));
        px.iter().filter(|v| **v > 0.1).count() as f32 / px.len() as f32
    };
    assert_eq!((lit(0.0), lit(1.0)), (0.0, 0.0));
    assert!(lit(0.5) > 0.8 && lit(0.5) > lit(0.35) && lit(0.5) > lit(0.65), "{} {} {}", lit(0.35), lit(0.5), lit(0.65));
}
