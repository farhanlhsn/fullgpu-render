//! Quién sale en un vídeo y dónde (`--subjects`), para que un encuadre más estrecho lo siga; a quién se sigue y cómo lo decide
//! sdk/follow.mjs. Unas cuantas veces por segundo se busca en una versión pequeña con dos redes: una de caras (YuNet) y otra de personas,
//! animales y vehículos (YOLOX-Nano). Los archivos de las redes los trae quien llama.

use crate::net::{Net, Tensor};
use crate::scenes::{Finder, Thumb};
use crate::skim::{self, Beats};
use anyhow::{ensure, Context, Result};
use serde_json::{json, Value};
use std::io::Write;
use std::sync::Arc;
use std::time::Instant;

/// Cuántas veces más grande que las miniaturas de las escenas es lo que se mira: unos 416 x 224.
const BY: u32 = 4;
/// Las veces que se mira por segundo.
const LOOKS: f64 = 6.0;
/// Lo segura que tiene que estar cada red.
const FACE: f32 = 0.5;
const THING: f32 = 0.25;
/// Con una cara así de segura no se busca nada más, que es lo que más tarda: a quien se sigue es a ella.
const CLEAR: f32 = 0.6;
/// Lo que se pueden tapar dos caras, o dos cosas de la misma clase, sin ser la misma: lo común entre lo que ocupan las dos.
const SAME_FACE: f32 = 0.3;
const SAME_THING: f32 = 0.45;
/// Las redes ven la imagen en celdas de estos píxeles.
const STRIDES: [usize; 3] = [8, 16, 32];

/// Algo que se ha visto: la esquina de arriba a la izquierda y la de abajo a la derecha, en píxeles de lo que se mira.
#[derive(Clone, Copy, Debug)]
pub struct Seen {
    pub kind: &'static str,
    pub score: f32,
    pub area: [f32; 4],
}

/// Las 80 clases de COCO de las que puede tratar una escena.
fn kind(class: usize) -> Option<&'static str> {
    match class {
        0 => Some("person"),
        1..=8 => Some("vehicle"),
        14..=23 => Some("animal"),
        32 => Some("ball"),
        _ => None,
    }
}

/// Una imagen NV12 derecha (ver `Source::turn`), en BGR de 0 a 255 y con lo que le falta para medir múltiplos de 32 a `rest`.
pub fn picture(w: usize, h: usize, nv12: &[u8], turn: [i8; 4], rest: f32) -> Tensor {
    let (luma, color) = nv12.split_at(w * h);
    let (wide, tall) = if turn[0] == 0 { (h, w) } else { (w, h) };
    let (to_w, to_h) = (wide.next_multiple_of(32), tall.next_multiple_of(32));
    let mut data = vec![rest; 3 * to_w * to_h];
    let [a, b, c, d] = turn.map(isize::from);
    // Al doble, para que el centro caiga en un número entero.
    let from = |x: usize, y: usize| {
        let (x, y) = ((2 * x + 1) as isize - wide as isize, (2 * y + 1) as isize - tall as isize);
        (((a * x + b * y + w as isize - 1) / 2) as usize, ((c * x + d * y + h as isize - 1) / 2) as usize)
    };
    for (y, x) in (0..tall).flat_map(|y| (0..wide).map(move |x| (y, x))) {
        let (u, v) = from(x, y);
        let light = 1.164 * (luma[v * w + u] as f32 - 16.0);
        let [blue, red] = [0, 1].map(|k| color[v / 2 * w + u / 2 * 2 + k] as f32 - 128.0);
        for (k, value) in [light + 2.112 * blue, light - 0.213 * blue - 0.533 * red, light + 1.793 * red].into_iter().enumerate() {
            data[(k * to_h + y) * to_w + x] = value.clamp(0.0, 255.0);
        }
    }
    Tensor { shape: vec![1, 3, to_h, to_w], data }
}

/// Lo que ocupa algo cuyo centro está a `x` e `y` celdas de la esquina de la suya, y mide 2,718... elevado a `w` y a `h` celdas.
fn area(cell: usize, across: usize, stride: usize, [x, y, w, h]: [f32; 4]) -> [f32; 4] {
    let s = stride as f32;
    let (x, y) = (((cell % across) as f32 + x) * s, ((cell / across) as f32 + y) * s);
    let (w, h) = (w.min(8.0).exp() * s / 2.0, h.min(8.0).exp() * s / 2.0);
    [x - w, y - h, x + w, y + h]
}

/// Las más seguras, sin las que casi coinciden con otra mejor de su clase.
fn best(mut all: Vec<Seen>, same: f32) -> Vec<Seen> {
    all.sort_by(|a, b| b.score.total_cmp(&a.score));
    let size = |[a, b, c, d]: [f32; 4]| (c - a).max(0.0) * (d - b).max(0.0);
    let shared = |p: [f32; 4], q: [f32; 4]| {
        let both = size([p[0].max(q[0]), p[1].max(q[1]), p[2].min(q[2]), p[3].min(q[3])]);
        both / (size(p) + size(q) - both).max(1e-6)
    };
    let mut kept: Vec<Seen> = Vec::new();
    for one in all {
        if !kept.iter().any(|k| k.kind == one.kind && shared(k.area, one.area) > same) {
            kept.push(one);
        }
    }
    kept
}

/// Las caras que ve YuNet: para cada celda, si hay algo, si es una cara y dónde. `least`: lo segura que tiene que estar.
pub fn found_faces(names: &[String], out: &[Tensor], [w, h]: [usize; 2], least: f32) -> Result<Vec<Seen>> {
    let mut all = Vec::new();
    for stride in STRIDES {
        let (across, cells) = (w / stride, w / stride * (h / stride));
        let get = |what: &str, each: usize| {
            let name = format!("{what}_{stride}");
            let t = names.iter().position(|n| *n == name).map(|i| &out[i]).with_context(|| format!("the model of faces does not give {name}"))?;
            ensure!(t.data.len() == cells * each, "the model of faces gives {:?} as {name}", t.shape);
            Ok(&t.data)
        };
        let (sure, there, place) = (get("cls", 1)?, get("obj", 1)?, get("bbox", 4)?);
        for i in 0..cells {
            let score = (sure[i].clamp(0.0, 1.0) * there[i].clamp(0.0, 1.0)).sqrt();
            if score >= least {
                all.push(Seen { kind: "face", score, area: area(i, across, stride, [0, 1, 2, 3].map(|k| place[4 * i + k])) });
            }
        }
    }
    Ok(best(all, SAME_FACE))
}

/// Las personas y cosas que ve YOLOX: para cada celda de cada tamaño, dónde, si hay algo y qué.
fn found_things(out: &Tensor, [w, h]: [usize; 2]) -> Result<Vec<Seen>> {
    const EACH: usize = 85;
    let cells = STRIDES.map(|s| w / s * (h / s));
    ensure!(out.data.len() == cells.iter().sum::<usize>() * EACH, "the model of things gives {:?}", out.shape);
    let mut all = Vec::new();
    let mut rows = out.data.chunks_exact(EACH);
    for (stride, cells) in STRIDES.into_iter().zip(cells) {
        for (i, row) in rows.by_ref().take(cells).enumerate() {
            if row[4] < THING {
                continue;
            }
            let (class, sure) = row[5..].iter().enumerate().max_by(|a, b| a.1.total_cmp(b.1)).unwrap();
            let score = row[4] * sure;
            if let Some(kind) = kind(class).filter(|_| score >= THING) {
                all.push(Seen { kind, score, area: area(i, w / stride, stride, [row[0], row[1], row[2], row[3]]) });
            }
        }
    }
    Ok(best(all, SAME_THING))
}

/// Las dos redes.
struct Sight {
    faces: Net,
    things: Net,
}

impl Sight {
    /// Lo que sale en un fotograma, como está guardado: [clase, seguridad, x, y, x, y], de 0 a 1 en la imagen derecha.
    fn look(&self, w: usize, h: usize, nv12: &[u8], turn: [i8; 4]) -> Result<Vec<Value>> {
        let size = |t: &Tensor| [t.shape[3], t.shape[2]];
        let faces = picture(w, h, nv12, turn, 0.0);
        let at = size(&faces);
        let mut all = found_faces(&self.faces.outputs, &self.faces.run(faces)?, at, FACE)?;
        if all.iter().all(|f| f.score < CLEAR) {
            let given = self.things.run(picture(w, h, nv12, turn, 114.0))?; // el gris con el que aprendió
            all.extend(found_things(given.first().context("the model of things gives nothing")?, at)?);
        }
        let [wide, tall] = if turn[0] == 0 { [h, w] } else { [w, h] }.map(|v| v as f32);
        let part = |v: f32, size: f32| ((v / size).clamp(0.0, 1.0) as f64 * 1e4).round() / 1e4;
        Ok(all.iter().map(|Seen { kind, score, area: [a, b, c, d] }| json!([kind, (*score as f64 * 100.0).round() / 100.0, part(*a, wide), part(*b, tall), part(*c, wide), part(*d, tall)])).collect())
    }
}

/// Quién sale en un vídeo, y dónde cambia de escena. `told`: cuántos fotogramas se han mirado y, si se sabe, cuántos hay. `looks`: lo que
/// se ve en algunos de ellos, { at, seen }.
fn measure(path: &str, faces: &str, things: &str, mut told: impl FnMut(usize, Option<usize>)) -> Result<Value> {
    let sight = Sight { faces: Net::open(faces)?, things: Net::open(things)? };
    let source = Arc::new(skim::source(path)?);
    let beats = Beats::of(path, &source);
    let every = ((beats.pace / LOOKS).round() as usize).max(1);
    let mut finder = Finder::new(beats.pace);
    let mut looks = Vec::new();
    let mut seen = 0;
    let mut wrong = None;
    let work = |i: usize, w: usize, h: usize, nv12: &[u8]| (Thumb::shrunk(w, h, BY as usize, nv12), (i % every == 0).then(|| sight.look(w, h, nv12, source.turn)));
    skim::read(path, &source, BY, beats.uneven(), work, |part| {
        let (thumbs, more): (Vec<_>, Vec<_>) = part.into_iter().unzip();
        for (i, look) in more.into_iter().enumerate().filter_map(|(i, l)| Some((seen + i, l?))) {
            match look {
                Ok(all) => looks.push(json!({ "at": i, "seen": all })),
                Err(e) => wrong = wrong.take().or(Some(e)),
            }
        }
        seen += thumbs.len();
        finder.add(thumbs);
        told(seen, beats.expected);
    })?;
    if let Some(e) = wrong {
        return Err(e);
    }
    let mut found = beats.told(&source, seen, &finder.finish());
    found["looks"] = looks.into();
    Ok(found)
}

/// Escribe en `out`, según avanza, líneas { "progress": { "frames", "of" } }, y al final lo que ha visto.
pub fn serve(path: &str, faces: &str, things: &str, mut out: impl Write) -> Result<()> {
    let t = Instant::now();
    let mut found = measure(path, faces, things, |frames, of| {
        let _ = writeln!(out, "{}", json!({ "progress": { "frames": frames, "of": of } }));
    })?;
    found["ms"] = (t.elapsed().as_secs_f64() * 1000.0).into();
    found["warnings"] = crate::warn::all().into();
    writeln!(out, "{found}")?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::feed::Cancel;
    use crate::net::bake::{floats, ints, model, node};
    use crate::source::Source;

    /// Lo que dan las redes para una imagen de 64 x 64, con todo a cero menos lo que ponga `set` (salida, número, valor).
    fn faces(set: &[(&str, usize, f32)]) -> Vec<Seen> {
        let names: Vec<String> = [8, 16, 32].iter().flat_map(|s| ["cls", "obj", "bbox"].map(|n| format!("{n}_{s}"))).collect();
        let out = names.iter().map(|n| {
            let (what, stride) = n.split_once('_').unwrap();
            let cells = (64 / stride.parse::<usize>().unwrap()).pow(2);
            let each = if what == "bbox" { 4 } else { 1 };
            let mut data = vec![0.0; cells * each];
            set.iter().filter(|s| s.0 == n).for_each(|s| data[s.1] = s.2);
            Tensor { shape: vec![1, cells, each], data }
        });
        found_faces(&names, &out.collect::<Vec<_>>(), [64, 64], FACE).unwrap()
    }

    fn near(a: &Seen, kind: &str, score: f32, area: [f32; 4]) {
        assert!(a.kind == kind && (a.score - score).abs() < 1e-3 && a.area.iter().zip(area).all(|(a, b)| (a - b).abs() < 1e-3), "{a:?}");
    }

    #[test]
    fn una_cara_sale_de_su_celda() {
        // La celda (3, 2) de las de 16: el centro, a 0,5 y 0,25 de su esquina, y de 32 x 48.
        let at = 2 * 4 + 3;
        let set = [("cls_16", at, 0.81), ("obj_16", at, 1.0), ("bbox_16", 4 * at, 0.5), ("bbox_16", 4 * at + 1, 0.25), ("bbox_16", 4 * at + 2, 2f32.ln()), ("bbox_16", 4 * at + 3, 3f32.ln())];
        let found = faces(&set);
        assert_eq!(found.len(), 1);
        near(&found[0], "face", 0.9, [40.0, 12.0, 72.0, 60.0]);
        assert!(faces(&[("cls_16", at, 0.81)]).is_empty(), "hacen falta las dos cosas");
        assert!(faces(&[]).is_empty());
    }

    #[test]
    fn una_cosa_dice_cual_es() {
        // 64 x 32: 8 x 4 celdas de 8, 4 x 2 de 16 y 2 x 1 de 32.
        let look = |set: &[(usize, usize, f32)]| {
            let mut data = vec![0.0; 42 * 85];
            set.iter().for_each(|(cell, k, v)| data[cell * 85 + k] = *v);
            found_things(&Tensor { shape: vec![1, 42, 85], data }, [64, 32]).unwrap()
        };
        let cell = 32 + 4 + 1; // (1, 1) de las de 16
        let found = look(&[(cell, 0, 0.5), (cell, 1, 0.0), (cell, 2, 2f32.ln()), (cell, 4, 0.9), (cell, 5, 0.8), (cell, 5 + 16, 0.3)]);
        assert_eq!(found.len(), 1);
        near(&found[0], "person", 0.72, [8.0, 8.0, 40.0, 24.0]);
        near(&look(&[(41, 4, 1.0), (41, 5 + 16, 0.6)])[0], "animal", 0.6, [16.0, -16.0, 48.0, 16.0]);
        near(&look(&[(0, 4, 1.0), (0, 5 + 2, 0.6)])[0], "vehicle", 0.6, [-4.0, -4.0, 4.0, 4.0]);
        near(&look(&[(0, 4, 1.0), (0, 5 + 32, 0.6)])[0], "ball", 0.6, [-4.0, -4.0, 4.0, 4.0]);
        assert!(look(&[(0, 4, 1.0), (0, 5 + 56, 0.9)]).is_empty(), "una silla no es de quien trata una escena");
        assert!(look(&[(0, 4, 0.4), (0, 5, 0.5)]).is_empty(), "dudosa");
        assert!(found_things(&Tensor { shape: vec![1, 3, 85], data: vec![0.0; 255] }, [64, 32]).is_err());
    }

    #[test]
    fn de_varias_que_casi_coinciden_queda_la_mejor() {
        let seen = |kind: &'static str, score: f32, x: f32| Seen { kind, score, area: [x, 0.0, x + 10.0, 10.0] };
        let left = best(vec![seen("face", 0.7, 1.0), seen("face", 0.9, 0.0), seen("face", 0.6, 30.0), seen("face", 0.5, 7.0)], 0.3);
        assert_eq!(left.iter().map(|s| s.score).collect::<Vec<_>>(), [0.9, 0.6, 0.5]);
        assert_eq!(best(vec![seen("person", 0.7, 1.0), seen("animal", 0.9, 0.0)], 0.3).len(), 2, "un jinete y su caballo");
    }

    #[test]
    fn la_imagen_sale_derecha_y_con_sus_colores() {
        // 8 x 4 guardados: rojo arriba a la izquierda, y lo demás gris.
        let (w, h) = (8, 4);
        let mut nv12 = vec![126u8; w * h];
        nv12.extend(vec![128u8; w * h / 2]);
        for (x, y) in [(0, 0), (1, 0), (0, 1), (1, 1)] {
            nv12[y * w + x] = 63;
        }
        nv12[w * h..][..2].copy_from_slice(&[102, 240]);
        let at = |t: &Tensor, x: usize, y: usize| [0, 1, 2].map(|c| t.data[(c * t.shape[2] + y) * t.shape[3] + x].round() as i32);
        let flat = picture(w, h, &nv12, [1, 0, 0, 1], 114.0);
        assert_eq!(flat.shape, [1, 3, 32, 32], "en múltiplos de 32");
        for (c, (got, due)) in at(&flat, 1, 1).into_iter().zip([0, 0, 255]).enumerate() {
            assert!((got - due).abs() < 8, "canal {c}: {got}");
        }
        assert!(at(&flat, 3, 0).iter().all(|v| (v - 128).abs() < 3));
        assert_eq!([at(&flat, 8, 0), at(&flat, 0, 4)], [[114; 3]; 2], "lo que sobra");
        // Girada: u = a x + b y, v = c x + d y. Con u = y, v = -x, lo de arriba a la izquierda queda arriba a la derecha.
        let turned = picture(w, h, &nv12, [0, 1, -1, 0], 0.0);
        assert!(at(&turned, 0, 0)[2] < 140 && at(&turned, 3, 0)[2] > 200, "{:?} {:?}", at(&turned, 0, 0), at(&turned, 3, 0));
        assert_eq!(at(&turned, 4, 0), [0; 3]);
    }

    /// Dos redes de mentira: ven algo de 32 de lado en cada cuadro de 8, una cara si es blanco y una persona si es claro.
    fn models(dir: &std::path::Path) -> [String; 2] {
        let flat = |name: &str, side: usize, outputs: usize, weights: &dyn Fn(usize) -> f32, bias: &dyn Fn(usize) -> f32| {
            let w: Vec<f32> = (0..outputs).flat_map(|o| vec![weights(o); 3 * side * side]).collect();
            [
                node("Conv", &["x", &format!("{name}w"), &format!("{name}b")], &format!("{name}c"), &[("strides", &[side as i64; 2])]),
                floats(&format!("{name}w"), &[outputs, 3, side, side], &w),
                floats(&format!("{name}b"), &[outputs], &(0..outputs).map(bias).collect::<Vec<_>>()),
            ].concat()
        };
        let light = 0.5 / 192.0; // 127 si es todo blanco
        let mut all = Vec::new();
        let mut names = Vec::new();
        for (side, on) in [(8, true), (16, false), (32, false)] {
            for (what, each) in [("cls", 1), ("obj", 1), ("bbox", 4)] {
                let name = format!("{what}_{side}");
                let (w, b) = if each == 4 { (0.0, [0.5, 0.5, 4f32.ln(), 4f32.ln()]) } else if on { (light, [-120.0; 4]) } else { (0.0, [-30.0; 4]) };
                all.push(flat(&name, side, each, &|_| w, &|o| b[o]));
                let from = format!("{name}c");
                let last = format!("{name}t");
                all.push(node("Transpose", &[&from], &last, &[("perm", &[0, 2, 3, 1])]));
                let shape = format!("{name}s");
                all.push(ints(&shape, &[1, -1, each as i64]));
                let ready = if each == 4 { last } else { all.push(node("Sigmoid", &[&last], &format!("{name}g"), &[])); format!("{name}g") };
                all.push(node("Reshape", &[&ready, &shape], &name, &[]));
                names.push(name);
            }
        }
        let faces = model(&all, &names.iter().map(|n| &n[..]).collect::<Vec<_>>());
        let mut all = vec![ints("s", &[1, 85, -1])];
        for (side, on) in [(8, true), (16, false), (32, false)] {
            let name = format!("t{side}");
            let bias = |o: usize| match o { 0 | 1 => 0.5, 2 | 3 => 4f32.ln(), 4 if on => -60.0, 5 => 1.0, _ => 0.0 };
            all.push(flat(&name, side, 85, &|o| if on && o == 4 { light } else { 0.0 }, &bias));
            all.push(node("Reshape", &[&format!("{name}c"), "s"], &name, &[]));
        }
        all.push(node("Concat", &["t8", "t16", "t32"], "all", &[("axis", &[2])]));
        all.push(node("Transpose", &["all"], "output", &[("perm", &[0, 2, 1])]));
        let things = model(&all, &["output"]);
        [("faces.onnx", faces), ("things.onnx", things)].map(|(name, bytes)| {
            let path = dir.join(name);
            std::fs::write(&path, bytes).unwrap();
            path.to_str().unwrap().to_string()
        })
    }

    #[test]
    #[ignore = "necesita ffmpeg"]
    fn sigue_a_quien_sale_en_un_archivo() {
        let dir = std::env::temp_dir().join(format!("fullgpu-subjects-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let [faces, things] = models(&dir);
        let at = |name: &str| dir.join(name).to_str().unwrap().to_string();
        let ffmpeg = |args: &[&str]| crate::ffmpeg::run(&crate::ffmpeg::strings(&[&["-v", "error", "-y"], args].concat()), &Cancel::default()).unwrap();
        // Un cuadro de 100 que cruza, blanco y al segundo gris, y a los 2 s otra escena, sin él.
        let (film, turned) = (at("a.mp4"), at("b.mp4"));
        let filter = "[0][1]overlay=x='100+n*2':y=130:eval=frame:enable='lt(n,30)'[a];[a][3]overlay=x='100+n*2':y=130:eval=frame:enable='between(n,30,59)'[b];[b][2]overlay=enable='gte(n,60)'";
        ffmpeg(&["-f", "lavfi", "-i", "color=0x303030:s=640x360:r=30:d=4", "-f", "lavfi", "-i", "color=white:s=100x100:r=30:d=4", "-f", "lavfi", "-i", "testsrc2=s=640x360:r=30:d=4,hue=s=0,lutyuv=y=val/3", "-f", "lavfi", "-i", "color=0xb0b0b0:s=100x100:r=30:d=4", "-filter_complex", filter, "-c:v", "libx264", "-pix_fmt", "yuv420p", &film]);
        let mut told = 0;
        let found = measure(&film, &faces, &things, |n, of| { told = n; assert_eq!(of, Some(120)); }).unwrap();
        assert_eq!([&found["fps"], &found["width"], &found["height"], &found["frames"]], [&json!(30.0), &json!(640.0), &json!(360.0), &json!(120)]);
        assert_eq!((told, &found["cuts"]), (120, &json!([{ "from": 60, "to": 60, "kind": "cut" }])));
        let looks = found["looks"].as_array().unwrap();
        assert_eq!(looks.iter().map(|l| l["at"].as_u64().unwrap()).collect::<Vec<_>>(), (0..120).step_by(5).collect::<Vec<_>>(), "seis veces por segundo");
        for look in looks {
            let (i, seen) = (look["at"].as_f64().unwrap(), look["seen"].as_array().unwrap());
            if i >= 60.0 {
                assert!(seen.is_empty(), "{look}");
                continue;
            }
            let kind = if i < 30.0 { "face" } else { "person" }; // con una cara a la vista, lo demás ni se busca
            assert!(!seen.is_empty() && seen.iter().all(|s| s[0] == kind), "{look}");
            for s in seen {
                let [x, y] = [(2, 4), (3, 5)].map(|(a, b)| (s[a].as_f64().unwrap() + s[b].as_f64().unwrap()) / 2.0);
                assert!((x - (150.0 + 2.0 * i) / 640.0).abs() < 0.08 && (y - 0.5).abs() < 0.15, "{look}");
            }
        }
        // De un móvil: guardado tumbado, y lo que cruza se ve subir o bajar.
        ffmpeg(&["-display_rotation", "90", "-i", &film, "-c", "copy", &turned]);
        let turn = Source::probe(&turned).unwrap().turn.map(f64::from);
        let found = measure(&turned, &faces, &things, |_, _| {}).unwrap();
        assert_eq!([&found["width"], &found["height"]], [360.0, 640.0]);
        for (k, look) in found["looks"].as_array().unwrap().iter().take(12).enumerate() {
            // Lo guardado (u, 0) desde el centro se ve en (a u, b u).
            let u = (150.0 + 10.0 * k as f64 - 320.0) / 640.0;
            let s = &look["seen"][0];
            let y = (s[3].as_f64().unwrap() + s[5].as_f64().unwrap()) / 2.0;
            assert!((y - 0.5 - turn[1] * u).abs() < 0.08, "{look}");
        }
        assert!(measure(&film, &at("no.onnx"), &things, |_, _| {}).unwrap_err().to_string().contains("no.onnx"));
        std::fs::remove_dir_all(&dir).unwrap();
    }
}
