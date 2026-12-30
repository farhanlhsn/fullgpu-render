//! Por dónde va lo que se mueve en un vídeo (`--track`), para taparlo o para pegarle algo: un recuadro marcado en un momento, que se sigue
//! hacia delante y hacia atrás hasta que cambia la escena, o todas las caras. Lo que se hace con ello lo decide sdk/track.mjs.

use crate::motion::Motion;
use crate::net::{Net, Tensor};
use crate::patch::{Picture, Tracker, Trail};
use crate::scenes::{Change, Finder, Thumb};
use crate::skim::{self, Beats};
use crate::source::Source;
use crate::subjects::{found_faces, picture};
use anyhow::{ensure, Context, Result};
use serde::Deserialize;
use serde_json::{json, Value};
use std::collections::VecDeque;
use std::io::Write;
use std::ops::Range;
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::Instant;

/// Lo que se quiere que mida, en píxeles, el lado corto de un recuadro al seguirlo, y los que tiene como mucho el fotograma.
const SIDE: f64 = 128.0;
const PIXELS: f64 = 2.4e6;
/// Los bytes de fotogramas que se tienen a la vez.
const HELD: f64 = 2.5e8;
/// Segundos que algo puede dejar de verse sin que haya un hueco, y los que se le espera antes de dejarlo.
const GAP: f64 = 0.5;
const GIVE_UP: f64 = 10.0;
/// Cuántas veces más grande que las miniaturas de las escenas es, como mucho, donde se buscan caras: unos 1040 x 560.
const BY: u32 = 10;
/// Las veces que se buscan por segundo.
const LOOKS: f64 = 10.0;
/// Lo segura que tiene que estar la red para que empiece una cara nueva, y para que siga una que ya se veía.
const NEW: f32 = 0.6;
const SAME: f32 = 0.3;
/// Los segundos que se sigue una cara, por lo que se veía, donde la red no la encuentra: de perfil, borrosa, o antes de girarse.
const BLIND: f64 = 1.0;
/// Fotogramas que se sigue sin reconocerla.
const UNSURE: usize = 5;
/// Lo que tiene que coincidir una cara con donde se esperaba la que se sigue.
const SHARED: f64 = 0.25;

/// Qué se quiere seguir.
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Wanted {
    #[serde(default)]
    marks: Vec<Mark>,
    /// El archivo de la red que busca caras, si se quieren.
    #[serde(default)]
    faces: Option<String>,
}

/// Un recuadro en el segundo `at` del archivo: sus esquinas, de 0 a 1 en la imagen derecha.
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Mark {
    at: f64,
    area: [f64; 4],
}

/// Los fotogramas de la escena en la que está `at`.
fn scene_of(at: usize, frames: usize, cuts: &[Change]) -> Range<usize> {
    let from = cuts.iter().filter(|c| c.to <= at).map(|c| c.to).max().unwrap_or(0);
    let to = cuts.iter().filter(|c| c.from > at).map(|c| c.from).min().unwrap_or(frames);
    from..to
}

/// Por dónde va un recuadro: en cada fotograma desde `from`, dónde está su centro (de 0 a 1), cuánto ha crecido y cuánto ha girado (en
/// radianes); null donde no se ve. `size`: lo que medía al marcarlo, en píxeles del vídeo.
fn follow(path: &str, source: &Arc<Source>, beats: &Beats, mark: &Mark, at: usize, scene: Range<usize>, told: impl FnMut(usize) + Send) -> Result<Value> {
    let standing = |[w, h]: [f64; 2]| if source.sideways() { [h, w] } else { [w, h] };
    let full = standing([source.shape.0 as f64, source.shape.1 as f64]);
    let [left, top, right, bottom] = mark.area;
    let side = [(right - left) * full[0], (bottom - top) * full[1]];
    // Al tamaño que hace falta: ni tan pequeño que no se distinga, ni tan grande que se tarde.
    let least = (64.0 / full[0].min(full[1])).min(1.0);
    let small = (SIDE / side[0].min(side[1])).min((PIXELS / (full[0] * full[1])).sqrt()).clamp(least, 1.0);
    let even = |v: u32| ((v as f64 * small / 2.0).round() as u32 * 2).max(2);
    let size = (even(source.shape.0), even(source.shape.1));
    let seen = standing([size.0 as f64, size.1 as f64]);
    let centre = [(left + right) / 2.0 * seen[0], (top + bottom) / 2.0 * seen[1]];
    let own = [(right - left) * seen[0], (bottom - top) * seen[1]];

    let held = ((HELD / (seen[0] * seen[1])) as usize).clamp(24, 240);
    let [gap, give_up] = [GAP, GIVE_UP].map(|s| (s * beats.pace).round() as usize);
    let first = skim::some(path, source, beats, size, at..at + 1)?.pop().context("there is no picture at that time")?;
    let told = Mutex::new(told);
    let run = |back: bool| -> Result<Vec<Option<Motion>>> {
        let tracker = Tracker::new(first.clone(), centre, own).context("there is nothing to follow in that box: it is plain, or it is outside the picture")?;
        let mut trail = Trail::new(tracker);
        let mut rest = if back { scene.start..at } else { at + 1..scene.end };
        while !rest.is_empty() && trail.lost() < give_up {
            let part = if back { rest.end.saturating_sub(held).max(rest.start)..rest.end } else { rest.start..(rest.start + held).min(rest.end) };
            rest = if back { rest.start..part.start } else { part.end..rest.end };
            let mut film = skim::some(path, source, beats, size, part.clone())?;
            if back {
                film.reverse();
            }
            film.into_iter().for_each(|p| trail.add(p));
            told.lock().unwrap()(part.len());
        }
        Ok(trail.finish(gap))
    };
    let (before, after) = thread::scope(|both| {
        let before = both.spawn(|| run(true));
        let after = run(false);
        (before.join().unwrap(), after)
    });
    let (mut before, after) = (before?, after?);
    before.reverse();
    before.pop();
    let from = at + 1 - before.len().min(at) - 1;
    before.extend(after);
    // Sin lo que falta por delante y por detrás.
    let (skip, last) = (before.iter().position(Option::is_some).unwrap(), before.iter().rposition(Option::is_some).unwrap());
    let round = |v: f64| (v * 1e6).round() / 1e6;
    let frames: Vec<Value> = before[skip..=last].iter().map(|m| m.map_or(Value::Null, |m| json!([round(m.shift[0] / seen[0]), round(m.shift[1] / seen[1]), round(m.a.hypot(m.b)), round(m.b.atan2(m.a))]))).collect();
    Ok(json!({ "from": from + skip, "size": side, "frames": frames }))
}

/// Dónde está una cara: su centro, su ancho y su alto.
type Spot = [f64; 4];

/// Cómo se sabe.
#[derive(Clone, Copy, Debug, PartialEq, PartialOrd)]
enum How {
    /// Por donde iba.
    Guessed,
    /// A medias entre las dos veces que la ha visto la red.
    Between,
    /// Por lo que se veía antes o después.
    Followed,
    /// La ha visto la red.
    Seen,
}

/// Una cara de un fotograma al siguiente, desde el `from`.
struct Face {
    from: usize,
    spots: Vec<(Spot, How)>,
    /// Lo más segura que ha estado la red.
    sure: f32,
    /// Quien la sigue mientras la red no la ve.
    blind: Option<Tracker>,
}

impl Face {
    fn end(&self) -> usize {
        self.from + self.spots.len()
    }

    fn at(&self, i: usize) -> Option<Spot> {
        self.spots.get(i.checked_sub(self.from)?).map(|s| s.0)
    }

    fn last(&self) -> Spot {
        self.spots[self.spots.len() - 1].0
    }

    /// Dónde se la espera `ahead` fotogramas después.
    fn next(&self, ahead: usize) -> Spot {
        let last = self.last();
        let Some((before, _)) = self.spots.len().checked_sub(ahead + 1).map(|i| self.spots[i]) else { return last };
        [2.0 * last[0] - before[0], 2.0 * last[1] - before[1], last[2], last[3]]
    }

    /// Los fotogramas seguidos, los últimos, en los que la red no la ha visto.
    fn unseen(&self) -> usize {
        self.spots.iter().rev().take_while(|s| s.1 != How::Seen).count()
    }

    /// La sigue por lo que se veía, desde `last` y por los de `film`. Da si sigue ahí.
    fn follow(&mut self, last: Option<&Arc<Picture>>, film: &[Arc<Picture>], most: usize) -> bool {
        let [x, y, w, h] = self.last();
        let Some(mut tracker) = self.blind.take().or_else(|| Tracker::new(last?.clone(), [x, y], [w, h])) else { return false };
        for p in film {
            let Some(found) = tracker.step(p.clone()).filter(|_| self.unseen() < most) else { return false };
            let ([x, y], [w, h]) = (found.pose.shift, tracker.grown());
            self.spots.push(([x, y, w, h], if found.sure { How::Followed } else { How::Guessed }));
            if self.spots.iter().rev().take_while(|s| s.1 == How::Guessed).count() > UNSURE {
                return false;
            }
        }
        self.blind = Some(tracker);
        true
    }
}

/// La parte que comparten dos cajas de lo que ocupan entre las dos.
fn shared(a: Spot, b: Spot) -> f64 {
    let along = |k: usize| ((a[k] + a[k + 2] / 2.0).min(b[k] + b[k + 2] / 2.0) - (a[k] - a[k + 2] / 2.0).max(b[k] - b[k + 2] / 2.0)).max(0.0);
    let both = along(0) * along(1);
    both / (a[2] * a[3] + b[2] * b[3] - both).max(1e-9)
}

/// Todas las caras de un vídeo.
struct Crowd {
    /// Los fotogramas que se la sigue sin que la red la vea.
    blind: usize,
    /// Los últimos fotogramas, para seguir hacia atrás a quien aparece.
    film: VecDeque<Arc<Picture>>,
    now: usize,
    open: Vec<Face>,
    done: Vec<Face>,
}

impl Crowd {
    fn new(pace: f64) -> Self {
        Self { blind: (BLIND * pace).round() as usize, film: VecDeque::new(), now: 0, open: Vec::new(), done: Vec::new() }
    }

    /// Los fotogramas siguientes, y lo que ve la red en el último: las caras, con lo segura que está.
    fn add(&mut self, film: &[Arc<Picture>], seen: &[(Spot, f32)]) {
        let mut pairs: Vec<(f64, usize, usize)> = Vec::new();
        for (i, face) in self.open.iter().enumerate() {
            let due = face.next(film.len());
            pairs.extend(seen.iter().enumerate().map(|(j, s)| (shared(due, s.0).max(shared(face.last(), s.0)), i, j)).filter(|p| p.0 >= SHARED));
        }
        pairs.sort_by(|a, b| b.0.total_cmp(&a.0));
        let (mut whose, mut taken) = (vec![None; self.open.len()], vec![false; seen.len()]);
        for (_, i, j) in pairs {
            if whose[i].is_none() && !taken[j] {
                (whose[i], taken[j]) = (Some(j), true);
            }
        }
        let last = self.film.back().cloned();
        let mut open = Vec::new();
        for (mut face, j) in std::mem::take(&mut self.open).into_iter().zip(whose) {
            if let Some((spot, score)) = j.map(|j| seen[j]) {
                let last = face.last();
                face.spots.extend((1..film.len()).map(|i| {
                    let t = i as f64 / film.len() as f64;
                    ([0, 1, 2, 3].map(|k| last[k] + (spot[k] - last[k]) * t), How::Between)
                }));
                face.spots.push((spot, How::Seen));
                face.sure = face.sure.max(score);
                face.blind = None;
                open.push(face);
                continue;
            }
            if face.follow(last.as_ref(), film, self.blind) { open.push(face) } else { self.done.push(face) }
        }
        self.open = open;
        self.now += film.len();
        self.film.extend(film.iter().cloned());
        for (spot, score) in seen.iter().zip(&taken).filter(|(s, taken)| !**taken && s.1 >= NEW).map(|(s, _)| *s) {
            let mut face = Face { from: self.now - 1, spots: vec![(spot, How::Seen)], sure: score, blind: None };
            self.before(&mut face);
            self.open.push(face);
        }
        self.film.drain(..self.film.len().saturating_sub(self.blind + 1));
    }

    /// Sigue hacia atrás a quien acaba de aparecer, hasta que no se la reconoce o es otra que ya se seguía.
    fn before(&self, face: &mut Face) {
        let [x, y, w, h] = face.spots[0].0;
        let mut film = self.film.iter().rev();
        let Some(mut tracker) = film.next().and_then(|p| Tracker::new(p.clone(), [x, y], [w, h])) else { return };
        let mut back = Vec::new();
        for (i, p) in film.enumerate() {
            let at = self.now - 2 - i;
            let Some(found) = tracker.step(p.clone()).filter(|f| f.sure) else { break };
            let [w, h] = tracker.grown();
            let spot = [found.pose.shift[0], found.pose.shift[1], w, h];
            if self.open.iter().chain(&self.done).filter_map(|f| f.at(at)).any(|other| shared(other, spot) > SHARED) {
                break;
            }
            back.push((spot, How::Followed));
        }
        face.from -= back.len();
        back.reverse();
        back.append(&mut face.spots);
        face.spots = back;
    }

    /// Los últimos fotogramas, en los que ya no mira la red.
    fn last(&mut self, film: &[Arc<Picture>]) {
        let last = self.film.back().cloned();
        for face in &mut self.open {
            face.follow(last.as_ref(), film, self.blind);
        }
        self.now += film.len();
    }

    /// Las que son de verdad, cada una dentro de una sola escena.
    fn finish(mut self, cuts: &[Change]) -> Vec<Face> {
        self.done.append(&mut self.open);
        let mut out = Vec::new();
        for face in self.done {
            let edges = std::iter::once(0).chain(cuts.iter().map(|c| c.to)).zip(cuts.iter().map(|c| c.from).chain([usize::MAX]));
            for (from, to) in edges {
                let (from, to) = (from.max(face.from), to.min(face.end()));
                if from >= to {
                    continue;
                }
                let mut spots = face.spots[from - face.from..to - face.from].to_vec();
                // Lo que está a medias con otra escena es como la vez más cercana de esta.
                let known = |s: &(Spot, How)| s.1 != How::Between;
                if let (Some(first), Some(last)) = (spots.iter().position(known), spots.iter().rposition(known)) {
                    let (a, b) = ((spots[first].0, How::Followed), (spots[last].0, How::Followed));
                    spots[..first].fill(a);
                    spots[last + 1..].fill(b);
                }
                // Por los lados, lo que no se ha reconocido no vale.
                let Some(first) = spots.iter().position(|s| s.1 > How::Guessed) else { continue };
                let last = spots.iter().rposition(|s| s.1 > How::Guessed).unwrap();
                let times = spots.iter().filter(|s| s.1 == How::Seen).count();
                if times > 1 && face.sure >= NEW {
                    out.push(Face { from: from + first, spots: spots[first..=last].to_vec(), sure: face.sure, blind: None });
                }
            }
        }
        out.sort_by_key(|f| f.from);
        out
    }
}

/// Lo que ve la red en un fotograma: el centro y el tamaño de cada cara, en píxeles, y lo segura que está.
fn faces_in(net: &Net, w: usize, h: usize, nv12: &[u8], turn: [i8; 4]) -> Result<Vec<(Spot, f32)>> {
    let shown: Tensor = picture(w, h, nv12, turn, 0.0);
    let size = [shown.shape[3], shown.shape[2]];
    let found = found_faces(&net.outputs, &net.run(shown)?, size, SAME)?;
    Ok(found.iter().map(|f| {
        let [a, b, c, d] = f.area.map(f64::from);
        ([(a + c) / 2.0, (b + d) / 2.0, c - a, d - b], f.score)
    }).collect())
}

/// Por dónde va cada cosa de `wanted`. `told`: la parte hecha, de 0 a 1.
fn measure(path: &str, wanted: &Wanted, mut told: impl FnMut(f64) + Send) -> Result<Value> {
    ensure!(wanted.faces.is_some() || !wanted.marks.is_empty(), "nothing to track");
    let net = wanted.faces.as_deref().map(Net::open).transpose()?;
    let source = Arc::new(skim::source(path)?);
    let beats = Beats::of(path, &source);
    let part = if wanted.marks.is_empty() { 1.0 } else { 0.4 };

    // Una vuelta por todo el vídeo: dónde cambia de escena y, si hacen falta, las caras.
    let by = if net.is_some() { (source.shape.0.div_ceil(skim::small(source.shape, 1).0)).clamp(3, BY) } else { 1 };
    let every = ((beats.pace / LOOKS).round() as usize).max(1);
    let mut finder = Finder::new(beats.pace);
    let mut crowd = Crowd::new(beats.pace);
    let (mut seen, mut size, mut wrong) = (0, [1.0; 2], None);
    let mut film = Vec::new();
    let work = |i: usize, w: usize, h: usize, nv12: &[u8]| {
        let faces = net.as_ref().map(|net| (Arc::new(skim::upright(nv12, w, h, source.turn)), (i % every == 0).then(|| faces_in(net, w, h, nv12, source.turn))));
        (Thumb::shrunk(w, h, by as usize, nv12), faces)
    };
    skim::read(path, &source, by, beats.uneven(), work, |some| {
        seen += some.len();
        let mut thumbs = Vec::new();
        for (thumb, faces) in some {
            thumbs.push(thumb);
            let Some((picture, faces)) = faces else { continue };
            size = [picture.w as f64, picture.h as f64];
            film.push(picture);
            match faces {
                Some(Ok(faces)) => crowd.add(&std::mem::take(&mut film), &faces),
                Some(Err(e)) => wrong = wrong.take().or(Some(e)),
                None => {}
            }
        }
        finder.add(thumbs);
        told(part * beats.expected.map_or(0.0, |n| (seen as f64 / n.max(1) as f64).min(1.0)));
    })?;
    if let Some(e) = wrong {
        return Err(e);
    }
    if !film.is_empty() {
        crowd.last(&film);
    }
    let cuts = finder.finish();
    let round = |v: f64| (v * 1e5).round() / 1e5;
    let faces: Vec<Value> = crowd.finish(&cuts).into_iter().map(|f| {
        let frames: Vec<_> = f.spots.iter().map(|([x, y, w, h], _)| [round(x / size[0]), round(y / size[1]), round(w / size[0]), round(h / size[1])]).collect();
        json!({ "from": f.from, "sure": round(f.sure as f64), "frames": frames })
    }).collect();

    let mut marks = Vec::new();
    let scenes: Vec<_> = wanted.marks.iter().map(|m| { let at = beats.frame_at(&source, m.at).min(seen.max(1) - 1); (at, scene_of(at, seen, &cuts)) }).collect();
    let (all, mut done) = (scenes.iter().map(|s| s.1.len()).sum::<usize>().max(1) as f64, 0);
    for (i, (mark, (at, scene))) in wanted.marks.iter().zip(scenes).enumerate() {
        let found = follow(path, &source, &beats, mark, at, scene, |n| { done += n; told(part + (1.0 - part) * (done as f64 / all).min(1.0)) });
        marks.push(found.with_context(|| format!("box {}", i + 1))?);
    }
    let mut found = beats.told(&source, seen, &cuts);
    (found["faces"], found["marks"]) = (faces.into(), marks.into());
    Ok(found)
}

/// Escribe en `out`, según avanza, líneas { "progress": { "frames", "of" } }, y al final lo que ha seguido. `wanted`: ver `Wanted`, en JSON.
pub fn serve(path: &str, wanted: &str, mut out: impl Write + Send) -> Result<()> {
    let t = Instant::now();
    let wanted: Wanted = serde_json::from_str(wanted).context("--track takes what to follow in JSON")?;
    let mut found = measure(path, &wanted, |part| {
        let _ = writeln!(out, "{}", json!({ "progress": { "frames": (part * 1000.0).round(), "of": 1000 } }));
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
    use crate::ffmpeg;
    use crate::motion::spots;
    use crate::scenes::Kind;

    const W: usize = 480;
    const H: usize = 270;

    /// Una cara (un dibujo de 60 x 80) en (x, y), delante de un fondo quieto.
    fn shot(place: &[f64], drawing: u32) -> Arc<Picture> {
        let see = |n: usize| {
            let (x, y) = ((n % W) as f64 + 0.5, (n / W) as f64 + 0.5);
            match place {
                [u, v] if (x - u).abs() < 30.0 && (y - v).abs() < 40.0 => spots(drawing, x - u, y - v),
                _ => spots(9, x, y),
            }
        };
        Arc::new(Picture { w: W, h: H, px: (0..W * H).map(|n| see(n) as u8).collect() })
    }

    #[test]
    fn una_cara_se_sigue_aunque_la_red_no_la_vea_un_rato() {
        // La red la ve del 10 al 19 y del 30 al 39; antes, en medio y después, se la sigue por lo que se veía.
        let at = |i: usize| [100.0 + 3.0 * i as f64, 130.0];
        let mut crowd = Crowd::new(12.0);
        for i in 0..60 {
            let seen = if (10..20).contains(&i) || (30..40).contains(&i) { vec![([at(i)[0], at(i)[1], 60.0, 80.0], 0.8)] } else { vec![] };
            crowd.add(&[shot(&at(i), 5)], &seen);
        }
        let faces = crowd.finish(&[]);
        assert_eq!(faces.len(), 1, "es la misma");
        let face = &faces[0];
        assert_eq!((face.from, face.end()), (0, 52), "un segundo más, a 12 fps");
        for (i, (spot, _)) in face.spots.iter().enumerate() {
            let [x, y, w, h] = *spot;
            assert!((x - at(i)[0]).abs() < 1.0 && (y - at(i)[1]).abs() < 1.0 && (w - 60.0).abs() < 1.5 && (h - 80.0).abs() < 1.5, "{i}: {spot:?}");
        }
    }

    #[test]
    fn dos_caras_que_se_cruzan_no_se_mezclan_y_un_corte_las_parte() {
        let mut crowd = Crowd::new(30.0);
        let film = shot(&[], 0);
        for i in 0..40 {
            let x = 5.0 * i as f64;
            crowd.add(&[film.clone()], &[([100.0 + x, 60.0, 40.0, 50.0], 0.9), ([300.0 - x, 120.0, 40.0, 50.0], 0.7)]);
        }
        let cut = Change { from: 25, to: 25, kind: Kind::Cut };
        let faces = crowd.finish(&[cut]);
        let told: Vec<_> = faces.iter().map(|f| (f.from, f.end(), f.spots[0].0[1])).collect();
        assert_eq!(told, [(0, 25, 60.0), (0, 25, 120.0), (25, 40, 60.0), (25, 40, 120.0)]);
    }

    #[test]
    fn entre_dos_miradas_va_a_medias_menos_si_cambia_la_escena() {
        // La red mira uno de cada tres; en el fotograma 14 hay otra escena, con otra cara casi en el mismo sitio.
        let mut crowd = Crowd::new(30.0);
        let film = shot(&[], 0);
        crowd.add(&[film.clone()], &[([100.0, 60.0, 40.0, 50.0], 0.9)]);
        for i in 1..10 {
            let x = if i < 5 { 100.0 + 6.0 * i as f64 } else { 130.0 };
            crowd.add(&[film.clone(), film.clone(), film.clone()], &[([x, 60.0, 40.0, 50.0], 0.9)]);
        }
        let faces = crowd.finish(&[Change { from: 14, to: 14, kind: Kind::Cut }]);
        let x: Vec<Vec<i64>> = faces.iter().map(|f| f.spots.iter().map(|s| s.0[0].round() as i64).collect()).collect();
        assert_eq!(x[0], [100, 102, 104, 106, 108, 110, 112, 114, 116, 118, 120, 122, 124, 124]);
        assert_eq!((faces[1].from, &x[1]), (14, &vec![130; 14]));
    }

    #[test]
    fn lo_dudoso_o_visto_una_sola_vez_no_es_una_cara() {
        let mut crowd = Crowd::new(30.0);
        let film = shot(&[], 0);
        for i in 0..20 {
            let mut seen = vec![([100.0, 60.0, 40.0, 50.0], 0.5)];
            if i == 8 {
                seen.push(([300.0, 60.0, 40.0, 50.0], 0.7));
            }
            crowd.add(&[film.clone()], &seen);
        }
        assert_eq!(crowd.finish(&[]).len(), 0);
    }

    #[test]
    fn la_escena_de_un_fotograma() {
        let cuts = [Change { from: 10, to: 10, kind: Kind::Cut }, Change { from: 20, to: 26, kind: Kind::Dissolve }];
        assert_eq!([5, 10, 19, 26, 90].map(|i| scene_of(i, 100, &cuts)), [0..10, 10..20, 10..20, 26..100, 26..100]);
    }

    /// Una película de 480 x 270 a 30 fps en la que algo va de un lado a otro, y a los 60 fotogramas es otra escena.
    fn film(name: &str, args: &[&str]) -> String {
        let path = std::env::temp_dir().join(format!("sigue-{}-{name}", std::process::id())).to_string_lossy().into_owned();
        let raw = format!("{path}.raw");
        let shots: Vec<u8> = (0..80).flat_map(|i| if i < 60 { shot(&[80.0 + 4.0 * i as f64, 130.0], 5).px.clone() } else { shot(&[], 0).px.iter().map(|v| 255 - v).collect() }).collect();
        std::fs::write(&raw, shots).unwrap();
        let mut all = ffmpeg::strings(&["-v", "error", "-y", "-f", "rawvideo", "-pix_fmt", "gray", "-s", "480x270", "-r", "30", "-i", &raw]);
        all.extend(ffmpeg::strings(args));
        all.push(path.clone());
        ffmpeg::run(&all, &Cancel::default()).unwrap();
        std::fs::remove_file(raw).unwrap();
        path
    }

    const X264: [&str; 6] = ["-c:v", "libx264", "-crf", "12", "-pix_fmt", "yuv420p"];

    fn marked(path: &str, at: f64, area: [f64; 4]) -> Value {
        let mut parts = Vec::new();
        let found = measure(path, &Wanted { marks: vec![Mark { at, area }], faces: None }, |p| parts.push(p)).unwrap();
        assert!(parts.windows(2).all(|p| p[0] <= p[1]) && *parts.last().unwrap() > 0.9, "{parts:?}");
        found
    }

    #[test]
    #[ignore = "necesita ffmpeg"]
    fn sigue_un_recuadro_de_un_archivo_hacia_los_dos_lados() {
        let path = film("a.mp4", &X264);
        // Marcado en el segundo 1: el fotograma 30, con el centro en x = 200.
        let found = marked(&path, 1.0, [170.0 / 480.0, 90.0 / 270.0, 230.0 / 480.0, 170.0 / 270.0]);
        std::fs::remove_file(&path).unwrap();
        assert_eq!([&found["fps"], &found["width"], &found["height"], &found["frames"]], [&json!(30.0), &json!(480.0), &json!(270.0), &json!(80)]);
        let mark = &found["marks"][0];
        assert_eq!(mark["from"], 0);
        let frames = mark["frames"].as_array().unwrap();
        assert_eq!(frames.len(), 60, "hasta el corte");
        for (i, f) in frames.iter().enumerate() {
            let [x, y, scale, angle] = [0, 1, 2, 3].map(|k| f[k].as_f64().unwrap());
            assert!((x * 480.0 - 80.0 - 4.0 * i as f64).abs() < 0.5 && (y * 270.0 - 130.0).abs() < 0.5, "{i}: {f}");
            assert!((scale - 1.0).abs() < 0.01 && angle.abs() < 0.01, "{i}: {f}");
        }
    }

    #[test]
    #[ignore = "necesita ffmpeg"]
    fn sigue_un_recuadro_de_un_movil() {
        // A un ritmo desigual y guardado tumbado.
        let late = "settb=1/90000,setpts='(N/30+if(mod(N,3),0,0.007))/TB'";
        let flat = film("b.mp4", &[&X264[..], &["-vf", late, "-fps_mode", "vfr", "-enc_time_base", "1/90000", "-video_track_timescale", "90000"]].concat());
        let path = flat.replace("-b.mp4", "-c.mp4");
        ffmpeg::run(&ffmpeg::strings(&["-v", "error", "-y", "-display_rotation", "90", "-i", &flat, "-c", "copy", &path]), &Cancel::default()).unwrap();
        let turn = Source::probe(&path).unwrap().turn.map(f64::from);
        // Lo guardado (u, v) desde el centro se ve en (a u + c v, b u + d v).
        let shown = |i: usize| { let (u, v) = (80.0 + 4.0 * i as f64 - 240.0, 130.0 - 135.0); [0.5 + (turn[0] * u + turn[2] * v) / 270.0, 0.5 + (turn[1] * u + turn[3] * v) / 480.0] };
        let [x, y] = shown(30);
        let found = marked(&path, 1.0 + 0.012, [x - 40.0 / 270.0, y - 30.0 / 480.0, x + 40.0 / 270.0, y + 30.0 / 480.0]);
        [flat, path].iter().for_each(|p| std::fs::remove_file(p).unwrap());
        assert_eq!([&found["width"], &found["height"]], [270.0, 480.0]);
        let mark = &found["marks"][0];
        assert_eq!((&mark["from"], mark["frames"].as_array().unwrap().len()), (&json!(0), 60));
        for (i, f) in mark["frames"].as_array().unwrap().iter().enumerate() {
            let due = shown(i);
            assert!((f[0].as_f64().unwrap() - due[0]).abs() * 270.0 < 0.6 && (f[1].as_f64().unwrap() - due[1]).abs() * 480.0 < 0.6, "{i}: {f} y no {due:?}");
        }
    }

    #[test]
    #[ignore = "necesita ffmpeg"]
    fn donde_no_hay_nada_lo_dice() {
        let path = std::env::temp_dir().join(format!("sigue-{}-liso.mp4", std::process::id())).to_string_lossy().into_owned();
        ffmpeg::run(&ffmpeg::strings(&["-v", "error", "-y", "-f", "lavfi", "-i", "color=gray:s=320x180:r=30:d=1", "-c:v", "libx264", "-pix_fmt", "yuv420p", &path]), &Cancel::default()).unwrap();
        let mark = Mark { at: 0.5, area: [0.2, 0.2, 0.4, 0.4] };
        let e = format!("{:#}", measure(&path, &Wanted { marks: vec![mark], faces: None }, |_| {}).unwrap_err());
        std::fs::remove_file(&path).unwrap();
        assert!(e.contains("box 1: there is nothing to follow"), "{e}");
    }
}
