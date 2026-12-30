//! Qué fotograma de la fuente va en cada uno de la salida, y cómo se reparten según salen del decodificador. En un plano suave
//! (`Stream::smooth`) un fotograma de la salida puede caer entre dos de la fuente: el que se ve lo hace la GPU (smooth.rs).

use crate::ffmpeg::from_frame;
use crate::layout::Stream;
use crate::source::Source;
use std::collections::BTreeSet;

/// Lo que se ve en un fotograma de la salida: uno de la fuente o, si `toward` no es 0, algo a esa parte del camino hasta `next`.
#[derive(Clone, Copy, Debug, Default, PartialEq)]
pub struct Moment {
    pub frame: usize,
    pub next: usize,
    pub toward: f32,
}

impl Moment {
    /// Un fotograma tal cual.
    pub fn whole(frame: usize) -> Self {
        Self { frame, next: frame, toward: 0.0 }
    }
}

/// Lo que hace falta para un fotograma de la salida: los de la fuente que aún no se habían dado, cada uno para una de las dos
/// texturas de un plano suave, y qué enseñar. `lane` es la textura de `show.frame`; en la otra está `show.next`.
#[derive(Debug, PartialEq)]
pub struct Turn<T> {
    pub fresh: Vec<(usize, T)>,
    pub lane: usize,
    pub show: Moment,
}

impl<T> Turn<T> {
    #[cfg(feature = "zerocopy")]
    pub fn map<U>(self, mut f: impl FnMut(T) -> U) -> Turn<U> {
        Turn { fresh: self.fresh.into_iter().map(|(lane, v)| (lane, f(v))).collect(), lane: self.lane, show: self.show }
    }
}

pub type Shown<T> = anyhow::Result<Turn<T>>;

/// Más cerca que esto de un fotograma, en partes de lo que dura, se ve ese mismo, intacto.
const NEAR: f64 = 1.0 / 64.0;
/// Entre dos fotogramas más separados que esto, en segundos, no hay un movimiento que seguir: una grabación de pantalla quieta.
const PAUSE: f64 = 0.25;
/// Con esta parte de los fotogramas que pide la salida ya no se nota ninguno repetido: 29,97 en 30, o los de un móvil, que varían.
const ENOUGH: f64 = 0.97;

/// ¿Hay que hacer los fotogramas que le faltan? Si la fuente ya da uno nuevo para cada uno de la salida, no. Con `times` no se sabe
/// (de un fotograma suelto solo llega su momento), así que siempre.
pub fn is_smooth(s: &Stream, fps: f64) -> bool {
    s.smooth && (s.times.is_some() || s.source.pace * s.rate < fps * ENOUGH)
}

/// El plano que lo pedía y al que no le hace falta: como si no lo hubiera pedido.
pub fn steady(s: &Stream) -> Stream {
    Stream { src_start_sec: s.src_start_sec + s.slack, smooth: false, slack: 0.0, ..s.clone() }
}

/// Lo que se ve en el segundo `at` de la fuente de un plano suave.
pub fn between(src: &Source, at: f64) -> Moment {
    let Some(beats) = src.beats.as_deref().filter(|b| b.len() > 1) else {
        let x = (at - src.start).max(0.0) * src.fps;
        let frame = (x + NEAR) as usize;
        return part(frame, frame + 1, x - frame as f64);
    };
    let grid = |t: f64| ((t - src.start) * src.fps - 0.5).ceil().max(0.0) as usize;
    let i = beats.partition_point(|&t| t <= at).max(1) - 1;
    let Some(&next) = beats.get(i + 1) else { return Moment::whole(grid(beats[i])) };
    let gap = next - beats[i];
    match (at - beats[i]) / gap {
        x if x > 1.0 - NEAR => Moment::whole(grid(next)),
        _ if gap > PAUSE => Moment::whole(grid(beats[i])),
        x => part(grid(beats[i]), grid(next), x),
    }
}

fn part(frame: usize, next: usize, toward: f64) -> Moment {
    if toward < NEAR { Moment::whole(frame) } else { Moment { frame, next, toward: toward as f32 } }
}

/// Lo que hay que sacar de la fuente para un plano, y lo que se ve en cada fotograma de la salida.
pub fn plan(s: &Stream, fps: f64) -> (Stream, Vec<Moment>) {
    let smooth = is_smooth(s, fps);
    let see = |at: f64| if smooth { between(&s.source, at) } else { Moment::whole(s.source.frame_at(at)) };
    let mut moments: Vec<Moment> = match &s.times {
        Some(times) => times.iter().map(|&at| see(at)).collect(),
        None if smooth => (0..s.frames).map(|k| see(s.src_start_sec + (k * s.step) as f64 * s.rate / fps)).collect(),
        None => return (steady(s), (0..s.frames).map(Moment::whole).collect()),
    };
    let Some(first) = moments.iter().map(|m| m.frame).min() else { return (s.clone(), moments) };
    let last = moments.iter().map(|m| m.next).max().unwrap_or(first);
    for m in &mut moments {
        (m.frame, m.next) = (m.frame - first, m.next - first);
    }
    (from_frame(s, first, last - first + 1, fps), moments)
}

/// Reparte los fotogramas de la fuente, que llegan en orden, entre los de la salida.
pub struct Dealer<T> {
    /// Los que van a hacer falta y hay que guardar antes de enseñar el primero, si el plano va hacia atrás.
    wanted: Option<BTreeSet<usize>>,
    kept: Vec<(usize, T)>,
    /// Qué fotograma hay en cada textura.
    lanes: [Option<usize>; 2],
    /// El siguiente que va a llegar.
    next: usize,
    first: usize,
    ended: bool,
}

impl<T> Dealer<T> {
    /// `first`: el número del primero que va a llegar.
    pub fn new(first: usize) -> Self {
        Self { wanted: None, kept: Vec::new(), lanes: [None; 2], next: first, first, ended: false }
    }

    fn lane(&self, frame: usize) -> Option<usize> {
        self.lanes.iter().position(|f| *f == Some(frame))
    }

    /// Si puede dar ese momento sin volver atrás ni avanzar más de `reach` fotogramas.
    pub fn reaches(&self, m: &Moment, reach: usize) -> bool {
        [m.frame, m.next].iter().all(|&f| self.lane(f).is_some() || (f >= self.next && f - self.next < reach))
    }

    /// Lo que hace falta para ver `m`, pidiendo a `pull` los fotogramas que falten. Si la fuente se acaba antes, vale el último; None si
    /// no ha dado ni uno.
    pub fn turn(&mut self, m: &Moment, mut pull: impl FnMut() -> anyhow::Result<Option<T>>) -> anyhow::Result<Option<Turn<T>>> {
        let until = self.wanted.as_ref().and_then(|w| w.last().copied()).unwrap_or(m.next);
        while self.next <= until && !self.ended {
            let Some(frame) = pull()? else {
                self.ended = true;
                break;
            };
            // De los que no se ven solo hace falta el último, por si detrás no hay más.
            let wanted = &self.wanted;
            self.kept.retain(|(i, _)| wanted.as_ref().map_or(*i == m.frame || *i == m.next, |w| w.contains(i)));
            self.kept.push((self.next, frame));
            self.next += 1;
        }
        if self.next == self.first {
            return Ok(None);
        }
        let last = self.next - 1;
        let show = if m.next > last { Moment::whole(m.frame.min(last)) } else { *m };
        let mut fresh = Vec::new();
        for (frame, other) in [(show.frame, show.next), (show.next, show.frame)] {
            if self.lane(frame).is_some() {
                continue;
            }
            let Some(at) = self.kept.iter().position(|(i, _)| *i == frame) else { continue };
            // En la textura que no tenga el otro que hace falta.
            let lane = self.lane(other).map_or(0, |l| 1 - l);
            self.lanes[lane] = Some(frame);
            fresh.push((lane, self.kept.swap_remove(at).1));
        }
        Ok(Some(Turn { fresh, lane: self.lane(show.frame).unwrap_or(0), show }))
    }
}

/// Los fotogramas que hay que tener guardados a la vez para enseñar un plano que va hacia atrás; None si va hacia delante.
fn held(moments: &[Moment]) -> Option<BTreeSet<usize>> {
    let backward = moments.last()?.frame < moments.first()?.frame;
    backward.then(|| moments.iter().flat_map(|m| [m.frame, m.next]).collect())
}

/// Cuántos son, contando el que se está leyendo.
#[cfg(feature = "zerocopy")]
pub fn room(moments: &[Moment]) -> Option<usize> {
    held(moments).map(|all| all.len() + 1)
}

/// Reparte un plano entero. Acaba cuando `send` da false o no queda nada: desde ahí vale el último.
pub fn deal<T>(moments: &[Moment], mut frames: impl Iterator<Item = anyhow::Result<T>>, mut send: impl FnMut(Shown<T>) -> bool) {
    let mut dealer = Dealer { wanted: held(moments), ..Dealer::new(0) };
    let mut shown = None;
    for m in moments {
        let turn = match dealer.turn(m, || frames.next().transpose()) {
            Ok(Some(turn)) => turn,
            Ok(None) => return,
            Err(e) => {
                send(Err(e));
                return;
            }
        };
        let over = dealer.ended && dealer.wanted.is_none() && turn.fresh.is_empty() && shown == Some(turn.show);
        shown = Some(turn.show);
        if over || !send(Ok(turn)) {
            return;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::Arc;

    /// Lo que llega para cada fotograma: los de la fuente que se dan, el que se enseña y cuánto del camino al siguiente.
    type Seen = Vec<(Vec<u8>, usize, f32)>;

    fn dealt(moments: &[Moment], n: u8) -> Seen {
        let (mut out, mut textures) = (Vec::new(), [None; 2]);
        deal(moments, (0..n).map(Ok), |t| {
            let Turn { fresh, lane, show } = t.unwrap();
            for &(lane, v) in &fresh {
                textures[lane] = Some(v as usize);
            }
            assert_eq!(textures[lane], Some(show.frame));
            assert!(show.toward == 0.0 || textures[1 - lane] == Some(show.next), "{show:?} {textures:?}");
            out.push((fresh.into_iter().map(|(_, v)| v).collect(), show.frame, show.toward));
            true
        });
        out
    }

    fn whole(frames: &[usize]) -> Vec<Moment> {
        frames.iter().copied().map(Moment::whole).collect()
    }

    fn at(all: &[(usize, f32)]) -> Vec<Moment> {
        all.iter().map(|&(frame, toward)| Moment { frame, next: frame + (toward > 0.0) as usize, toward }).collect()
    }

    #[test]
    fn reparte_los_fotogramas_de_un_plano_que_cambia_de_velocidad() {
        let seen = |picks: &[usize], n: u8| dealt(&whole(picks), n).into_iter().map(|(f, show, _)| (f.first().copied(), show)).collect::<Vec<_>>();
        assert_eq!(seen(&[0, 1, 2], 9), [(Some(0), 0), (Some(1), 1), (Some(2), 2)]);
        assert_eq!(seen(&[0, 0, 3, 3, 4], 9), [(Some(0), 0), (None, 0), (Some(3), 3), (None, 3), (Some(4), 4)], "repite y salta");
        assert_eq!(seen(&[0, 3, 6, 9], 5), [(Some(0), 0), (Some(3), 3), (Some(4), 4)], "al acabarse la fuente queda el último");
        assert_eq!(seen(&[4, 4, 2, 0], 9), [(Some(4), 4), (None, 4), (Some(2), 2), (Some(0), 0)], "hacia atrás");
        assert_eq!(seen(&[6, 5, 1], 3), [(Some(2), 2), (None, 2), (Some(1), 1)], "hacia atrás desde después del final");
        assert_eq!(seen(&[2, 0], 0), []);
        assert_eq!(seen(&[], 3), []);
    }

    #[test]
    fn de_un_error_no_pasa_nada_mas() {
        for picks in [&[0, 1, 2][..], &[2, 1, 0]] {
            let mut errors = 0;
            deal(&whole(picks), [Ok(0), Err(anyhow::anyhow!("roto")), Ok(2)].into_iter(), |t| {
                errors += t.is_err() as usize;
                true
            });
            assert_eq!(errors, 1);
        }
    }

    #[test]
    fn entre_dos_fotogramas_hacen_falta_los_dos() {
        assert_eq!(dealt(&at(&[(0, 0.0), (0, 0.5), (1, 0.0), (1, 0.5), (2, 0.0)]), 9), [
            (vec![0], 0, 0.0),
            (vec![1], 0, 0.5),
            (vec![], 1, 0.0),
            (vec![2], 1, 0.5),
            (vec![], 2, 0.0),
        ]);
        assert_eq!(dealt(&at(&[(0, 0.25), (3, 0.5), (4, 0.75)]), 9), [(vec![0, 1], 0, 0.25), (vec![3, 4], 3, 0.5), (vec![5], 4, 0.75)], "acelerado, salta");
        assert_eq!(dealt(&at(&[(1, 0.5), (2, 0.0), (2, 0.5), (3, 0.0)]), 3), [(vec![1, 2], 1, 0.5), (vec![], 2, 0.0)], "tras el último no hay con qué mezclar");
        assert_eq!(dealt(&at(&[(1, 0.5), (2, 0.5), (3, 0.5)]), 3), [(vec![1, 2], 1, 0.5), (vec![], 2, 0.0)], "el último se ve entero");
        assert_eq!(dealt(&at(&[(5, 0.5), (6, 0.5)]), 3), [(vec![2], 2, 0.0)], "después del final");
        assert_eq!(dealt(&at(&[(2, 0.5), (1, 0.5), (1, 0.0), (0, 0.5)]), 9), [
            (vec![2, 3], 2, 0.5),
            (vec![1], 1, 0.5),
            (vec![], 1, 0.0),
            (vec![0], 0, 0.5),
        ], "hacia atrás");
        let uneven = [Moment { frame: 0, next: 4, toward: 0.5 }, Moment { frame: 4, next: 6, toward: 0.5 }, Moment::whole(6)];
        assert_eq!(dealt(&uneven, 9), [(vec![0, 4], 0, 0.5), (vec![6], 4, 0.5), (vec![], 6, 0.0)], "sin un ritmo fijo");
        assert_eq!(dealt(&at(&[(2, 0.5), (1, 0.5)]), 3), [(vec![2], 2, 0.0), (vec![1], 1, 0.5)], "hacia atrás desde el último");
    }

    fn slow(rate: f64, frames: usize) -> Stream {
        Stream { rate, frames, smooth: true, src_start_sec: 1.0, source: Arc::new(Source { fps: 25.0, pace: 25.0, ..Default::default() }), ..Default::default() }
    }

    #[test]
    fn a_un_plano_lento_se_le_ponen_los_momentos_entre_fotogramas() {
        let (all, moments) = plan(&slow(0.5, 5), 25.0);
        assert_eq!(moments, at(&[(0, 0.0), (0, 0.5), (1, 0.0), (1, 0.5), (2, 0.0)]));
        assert_eq!((all.frames, all.rate), (3, 1.0), "de la fuente salen todos, uno a uno");
        assert_eq!(all.source.frame_at(all.src_start_sec), 25);
        // Uno de cada tres fotogramas de la salida: los mismos momentos que en el vídeo entero.
        let third = plan(&Stream { step: 3, frames: 2, ..slow(0.5, 5) }, 25.0).1;
        assert_eq!(third, at(&[(0, 0.0), (1, 0.5)]));
        // Un vídeo de 25 fps a su velocidad en uno de 50.
        assert_eq!(plan(&slow(1.0, 2), 50.0).1, at(&[(0, 0.0), (0, 0.5)]));
    }

    #[test]
    fn casi_encima_de_un_fotograma_se_ve_ese_mismo() {
        let src = Source { fps: 30.0, start: 0.5, ..Default::default() };
        let see = |frame: f64| between(&src, 0.5 + frame / 30.0);
        assert_eq!([see(3.0), see(3.01), see(2.99)], [Moment::whole(3); 3]);
        assert!((see(3.25).toward - 0.25).abs() < 1e-4 && (see(3.25).frame, see(3.25).next) == (3, 4));
        assert_eq!(between(&src, 0.0), Moment::default(), "antes de empezar, el primero");
    }

    #[test]
    fn sin_un_ritmo_fijo_cuentan_los_tiempos_de_verdad() {
        // Un móvil: a 30 por segundo más o menos, en un archivo que dice 240. Y al final, quieto dos segundos.
        let beats = [0.0, 0.030, 0.070, 0.100, 2.100];
        let src = Source { fps: 240.0, pace: 30.0, beats: Some(beats.to_vec().into()), ..Default::default() };
        let see = |t: f64| between(&src, t);
        assert_eq!([see(0.0), see(0.030), see(0.0699)], [Moment::whole(0), Moment::whole(7), Moment::whole(17)]);
        let m = see(0.040);
        assert!((m.frame, m.next) == (7, 17) && (m.toward - 0.25).abs() < 1e-4, "{m:?}");
        // El que se saca de la fuente en esos puestos es ese: el último que ha llegado a la mitad de cada uno.
        for (i, &t) in beats.iter().enumerate() {
            let k = see(t).frame as f64;
            assert_eq!(beats.partition_point(|&b| b <= (k + 0.5) / 240.0), i + 1);
        }
        assert_eq!([see(1.0), see(2.1), see(9.0)], [Moment::whole(24), Moment::whole(504), Moment::whole(504)], "una pausa no es un movimiento");
        let s = |rate: f64, frames| Stream { rate, frames, smooth: true, source: Arc::new(src.clone()), ..Default::default() };
        assert!(is_smooth(&s(0.5, 1), 30.0) && !is_smooth(&s(1.0, 1), 30.0) && !is_smooth(&s(1.0, 1), 30.5));
    }

    #[test]
    fn solo_es_suave_lo_que_lo_pide_y_le_faltan_fotogramas() {
        assert!(is_smooth(&slow(0.5, 2), 25.0));
        assert!(!is_smooth(&Stream { smooth: false, ..slow(0.5, 2) }, 25.0));
        assert!(!is_smooth(&slow(1.0, 2), 25.0), "a su velocidad ya están todos");
        assert!(!is_smooth(&slow(2.0, 2), 25.0));
        assert!(!is_smooth(&Stream { source: Arc::new(Source { fps: 29.97, pace: 29.97, ..Default::default() }), ..slow(1.0, 2) }, 30.0), "29,97 en 30 no es ir lento");
        assert!(is_smooth(&Stream { times: Some(vec![1.0]), ..slow(1.0, 1) }, 25.0), "de un solo fotograma no se sabe la velocidad: siempre");
        // Si al final no lo es, se le suma el margen que habría llevado.
        let steady = plan(&Stream { slack: 0.001, ..slow(1.0, 3) }, 25.0);
        assert_eq!((steady.0.src_start_sec, steady.1), (1.001, whole(&[0, 1, 2])));
        // Sin pedirlo, los de siempre.
        let plain = Stream { smooth: false, ..slow(0.5, 3) };
        let (all, moments) = plan(&plain, 25.0);
        assert_eq!((all.src_start_sec, all.rate, all.frames), (1.0, 0.5, 3));
        assert_eq!(moments, whole(&[0, 1, 2]));
        let ramp = plan(&Stream { times: Some(vec![1.0, 1.02, 1.05, 1.2]), ..plain }, 25.0);
        assert_eq!((ramp.0.frames, ramp.1), (6, whole(&[0, 0, 1, 5])));
    }
}
