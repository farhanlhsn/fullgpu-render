//! El layout según llega: de un archivo entero o, por stdin, línea a línea mientras aún se está calculando. Un hilo lee y
//! otro prevé qué texturas pide cada fotograma; el que pinta recibe los fotogramas en orden con todo listo.
//!
//! Por stdin (`--stream`), cada línea es un objeto JSON: primero { scene, root, out }; luego partes con textos, imágenes, SVG,
//! planos y fotogramas (todo opcional; lo que usa un fotograma va en su parte o en una anterior), y la última, con
//! { audio, end: true }. { abort: true } lo deja sin terminar.

use std::collections::HashMap;
use std::io::BufRead;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::mpsc::{channel, sync_channel, Receiver, Sender};
use std::sync::Arc;
use std::thread;
use std::time::{Duration, Instant};

use serde::Deserialize;

use crate::ffmpeg;
use crate::layout::{Audio, Frame, ImageSpec, Layout, Scene, Stream, SvgSpec, TextSpec};
use crate::rasters::{needs, Gpu, Job, Key, Rasters};

/// Fotogramas de antelación con que se lanza el ffmpeg de un plano (oculta su arranque, ~0,3 s).
const LOOKAHEAD: usize = 150;
/// Fotogramas de antelación con que se prevén las texturas.
const WINDOW: usize = 48;

/// Primera línea de stdin.
#[derive(Deserialize)]
pub struct Header {
    pub scene: Scene,
    /// Carpeta de los medios.
    pub root: String,
    pub out: String,
}

/// Un trozo del layout.
#[derive(Deserialize, Default)]
#[serde(default)]
struct Part {
    texts: Vec<TextSpec>,
    images: Vec<ImageSpec>,
    svgs: Vec<SvgSpec>,
    streams: Vec<Stream>,
    frames: Vec<Frame>,
    audio: Option<Audio>,
    end: bool,
    abort: bool,
}

/// Quien calculaba el layout lo ha dejado: no es un error del motor.
#[derive(Debug)]
pub struct Aborted;

impl std::fmt::Display for Aborted {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("the layout was cancelled")
    }
}

impl std::error::Error for Aborted {}

/// Un fotograma y las texturas que usa, ya pedidas.
pub struct Step {
    pub frame: Frame,
    needs: Vec<Key>,
}

/// Adónde va cada cosa que se lee.
struct Outlets {
    root: String,
    parts: Sender<anyhow::Result<Part>>,
    streams: Sender<Stream>,
    audio: Sender<Option<Audio>>,
    full_range: HashMap<String, bool>,
}

impl Outlets {
    /// Reparte una parte. Los planos y el sonido van directos: no esperan a que se prevean los fotogramas de antes.
    fn deal(&mut self, mut part: Part) -> anyhow::Result<()> {
        if part.abort {
            return Err(Aborted.into());
        }
        for mut s in std::mem::take(&mut part.streams) {
            s.full_range = match self.full_range.get(&s.file) {
                Some(known) => *known,
                None => {
                    let full = ffmpeg::probe_full_range(&ffmpeg::media_path(&self.root, &s.file))?;
                    self.full_range.insert(s.file.clone(), full);
                    full
                }
            };
            let _ = self.streams.send(s);
        }
        if part.end {
            let _ = self.audio.send(part.audio.take());
        }
        let _ = self.parts.send(Ok(part));
        Ok(())
    }
}

pub struct Feed {
    pub root: String,
    pub scene: Scene,
    steps: Receiver<anyhow::Result<Step>>,
    streams: Receiver<Stream>,
    waiting: Vec<Stream>,
    audio: Option<Receiver<Option<Audio>>>,
    rasters: Arc<Rasters>,
    texts: Arc<AtomicUsize>,
    /// Fotogramas entregados.
    pub frames: usize,
    pub shots: usize,
    /// Tiempo esperando a que lleguen fotogramas con sus texturas.
    pub wait: Duration,
}

impl Feed {
    /// Un layout entero.
    pub fn whole(mut layout: Layout, root: &str, max_side: u32, budget: u64) -> Self {
        let texts = std::mem::take(&mut layout.scene.texts);
        let part = Part { texts, images: layout.images, svgs: layout.svgs, streams: layout.streams, frames: layout.frames, audio: layout.audio, end: true, abort: false };
        Self::start(layout.scene, root, max_side, budget, move |to| to.deal(part))
    }

    /// Lo que queda de stdin detrás de la primera línea.
    pub fn lines(input: impl BufRead + Send + 'static, header: Header, max_side: u32, budget: u64) -> Self {
        Self::start(header.scene, &header.root, max_side, budget, move |to| {
            for line in input.lines() {
                let line = line?;
                let part: Part = serde_json::from_str(&line).map_err(|e| anyhow::anyhow!("invalid layout line: {e}"))?;
                let end = part.end;
                to.deal(part)?;
                if end {
                    return Ok(());
                }
            }
            anyhow::bail!("the layout ended before its last part")
        })
    }

    fn start(scene: Scene, root: &str, max_side: u32, budget: u64, read: impl FnOnce(&mut Outlets) -> anyhow::Result<()> + Send + 'static) -> Self {
        let (parts, part_rx) = channel();
        let (stream_tx, streams) = channel();
        let (audio_tx, audio) = channel();
        let mut to = Outlets { root: root.into(), parts, streams: stream_tx, audio: audio_tx, full_range: HashMap::new() };
        thread::spawn(move || {
            if let Err(e) = read(&mut to) {
                let _ = to.parts.send(Err(e));
            }
        });
        let (step_tx, steps) = sync_channel(WINDOW);
        let rasters = Rasters::new(max_side, budget);
        let texts = Arc::new(AtomicUsize::new(0));
        let mut planner = Planner { root: root.into(), rasters: rasters.clone(), count: texts.clone(), texts: HashMap::new(), images: HashMap::new(), svgs: HashMap::new(), next: 0 };
        thread::spawn(move || {
            for part in part_rx {
                let sent = part.and_then(|p| planner.plan(p, |step| step_tx.send(Ok(step)).is_ok()));
                match sent {
                    Ok(true) => {}
                    Ok(false) => return,
                    Err(e) => {
                        let _ = step_tx.send(Err(e));
                        return;
                    }
                }
            }
        });
        Self { root: root.into(), scene, steps, streams, waiting: vec![], audio: Some(audio), rasters, texts, frames: 0, shots: 0, wait: Duration::ZERO }
    }

    /// El siguiente fotograma. El anterior tiene que estar ya enviado a pintar.
    pub fn next(&mut self) -> anyhow::Result<Option<Step>> {
        let t = Instant::now();
        self.rasters.painted(self.frames);
        let Ok(step) = self.steps.recv() else { return Ok(None) };
        self.wait += t.elapsed();
        self.frames += 1;
        step.map(Some)
    }

    /// Espera a tener en la GPU las texturas del fotograma que ha dado `next`.
    pub fn load(&mut self, gpu: &mut impl Gpu, step: &Step) -> anyhow::Result<()> {
        let t = Instant::now();
        self.rasters.show(gpu, self.frames - 1, &step.needs)?;
        self.wait += t.elapsed();
        Ok(())
    }

    /// Planos que hay que lanzar ya en el fotograma `f`, por orden de entrada: los que empiezan pronto.
    pub fn starting(&mut self, f: usize) -> Vec<Stream> {
        self.waiting.extend(self.streams.try_iter());
        let (mut now, later): (Vec<_>, _) = std::mem::take(&mut self.waiting).into_iter().partition(|s| s.from <= f + LOOKAHEAD);
        self.waiting = later;
        now.sort_by_key(|s| s.from);
        self.shots += now.len();
        now
    }

    /// El sonido, que se sabe al final: da None si no hay o si el layout no llega a terminar.
    pub fn take_audio(&mut self) -> impl FnOnce() -> Option<Audio> + Send + 'static {
        let rx = self.audio.take();
        move || rx.and_then(|rx| rx.recv().ok()).flatten()
    }

    pub fn texts(&self) -> usize {
        self.texts.load(Ordering::Relaxed)
    }
}

impl Drop for Feed {
    fn drop(&mut self) {
        self.rasters.close();
    }
}

/// Convierte partes en fotogramas con las texturas ya pedidas.
struct Planner {
    root: String,
    rasters: Arc<Rasters>,
    count: Arc<AtomicUsize>,
    texts: HashMap<String, Arc<TextSpec>>,
    images: HashMap<String, ImageSpec>,
    svgs: HashMap<String, Arc<SvgSpec>>,
    next: usize,
}

impl Planner {
    /// Un archivo del layout: los que escribe el SDK para el motor vienen con la ruta entera.
    fn path(&self, file: &str) -> String {
        if std::path::Path::new(file).is_absolute() { file.into() } else { format!("{}/{file}", self.root) }
    }

    /// false si quien pinta ya no está.
    fn plan(&mut self, part: Part, mut send: impl FnMut(Step) -> bool) -> anyhow::Result<bool> {
        self.count.fetch_add(part.texts.len(), Ordering::Relaxed);
        self.texts.extend(part.texts.into_iter().map(|t| (t.id.clone(), Arc::new(t))));
<<<<<<< HEAD
        self.images.extend(part.images.into_iter().map(|i| (i.id.clone(), i)));
=======
        self.images.extend(part.images.into_iter().map(|i| (i.id, ffmpeg::media_path(&self.root, &i.file))));
>>>>>>> wt/packages
        self.svgs.extend(part.svgs.into_iter().map(|s| (s.id.clone(), Arc::new(s))));
        for frame in part.frames {
            let needs = needs(&frame.draws);
            let job = |key: &Key| {
                let found = match key {
                    Key::Text(id, step) => self.texts.get(id).map(|t| Job::Text(t.clone(), *step)),
                    Key::Image(id) => self.images.get(id).map(|i| match i.raw {
                        Some(raw) => Job::Raw(self.path(&i.file), raw, i.temp),
                        None => Job::Image(self.path(&i.file)),
                    }),
                    Key::Svg(id, step) => self.svgs.get(id).map(|s| Job::Svg(s.clone(), *step, self.root.clone())),
                };
                found.ok_or_else(|| anyhow::anyhow!("frame {} uses {key:?}, which the layout does not have", self.next))
            };
            if !self.rasters.plan(self.next, &needs, job)? || !send(Step { frame, needs }) {
                return Ok(false);
            }
            self.next += 1;
        }
        Ok(true)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::rasters::{Raster, BUDGET};

    #[derive(Default)]
    struct Seen(Vec<Key>);
    impl Gpu for Seen {
        fn add(&mut self, key: &Key, _: &Raster) {
            self.0.push(key.clone());
        }
        fn remove(&mut self, _: &Key) {}
    }

    const HEADER: &str = r##"{ "scene": { "width": 64, "height": 32, "fps": 30, "background": "#000000" }, "root": "/m", "out": "a.mp4" }"##;

    fn open(lines: &[&str]) -> Feed {
        let input = std::io::Cursor::new(lines.join("\n").into_bytes());
        Feed::lines(input, serde_json::from_str(HEADER).unwrap(), 8192, BUDGET)
    }

    fn text(id: &str) -> String {
        format!(r#"{{"draws":[{{"kind":"text","id":"{id}","cx":0,"cy":0,"opacity":1}}]}}"#)
    }

    /// Pinta todo lo que llega; devuelve lo que subió a la GPU y cómo acabó.
    fn drain(feed: &mut Feed) -> (Vec<Key>, anyhow::Result<usize>) {
        let mut gpu = Seen::default();
        loop {
            match feed.next().and_then(|s| s.map(|s| feed.load(&mut gpu, &s)).transpose()) {
                Ok(Some(())) => {}
                Ok(None) => return (gpu.0, Ok(feed.frames)),
                Err(e) => return (gpu.0, Err(e)),
            }
        }
    }

    #[test]
    fn lee_el_layout_por_partes_y_el_sonido_al_final() {
        let mut feed = open(&[
            &format!(r#"{{"texts":[{{"id":"a","text":"A","fontSize":20}}],"frames":[{}]}}"#, text("a")),
            &format!(r#"{{"texts":[{{"id":"b","text":"B","fontSize":20}}],"frames":[{},{}]}}"#, text("a"), text("b")),
            r#"{"audio":{"file":"v.mp3","clips":[]},"end":true}"#,
        ]);
        let audio = feed.take_audio();
        let (keys, end) = drain(&mut feed);
        assert_eq!((keys, end.unwrap(), feed.texts()), (vec![Key::Text("a".into(), 1), Key::Text("b".into(), 1)], 3, 2));
        assert_eq!(audio().unwrap().file, "v.mp3");
    }

    #[test]
    fn los_mapas_de_bits_llegan_por_archivos_que_se_borran_al_leerlos() {
        let dir = std::env::temp_dir();
        let paths = [0, 1].map(|i| dir.join(format!("fullgpu-feed-{}-{i}", std::process::id())));
        paths.iter().for_each(|p| std::fs::write(p, [255u8; 16]).unwrap());
        let part = |i: usize| {
            format!(
                r#"{{"images":[{{"id":"b{i}","file":{:?},"temp":true,"raw":{{"width":2,"height":2,"premultiplied":true}}}}],"frames":[{{"draws":[{{"kind":"image","id":"b{i}","quad":[0,0,2,2],"radius":0,"opacity":1}}]}}]}}"#,
                paths[i]
            )
        };
        let mut feed = open(&[&part(0), &part(1), r#"{"audio":null,"end":true}"#]);
        let (keys, end) = drain(&mut feed);
        assert_eq!((keys, end.unwrap()), (vec![Key::Image("b0".into()), Key::Image("b1".into())], 2));
        assert!(paths.iter().all(|p| !p.exists()));
    }

    #[test]
    fn un_layout_a_medias_cancelado_o_roto_es_un_error() {
        let frame = format!(r#"{{"texts":[{{"id":"a","text":"A","fontSize":20}}],"frames":[{}]}}"#, text("a"));
        for (last, want) in [("", "ended before"), (r#"{"abort":true}"#, "cancelled"), ("{nope", "invalid layout line"), (&format!(r#"{{"frames":[{}]}}"#, text("zz")), "does not have")] {
            let lines = if last.is_empty() { vec![frame.as_str()] } else { vec![frame.as_str(), last] };
            let mut feed = open(&lines);
            let audio = feed.take_audio();
            let e = drain(&mut feed).1.unwrap_err();
            assert!(e.to_string().contains(want), "{last}: {e}");
            assert_eq!(e.is::<Aborted>(), last.contains("abort"));
            drop(feed);
            assert!(audio().is_none());
        }
    }

    #[test]
    fn un_layout_entero_da_lo_mismo_que_por_partes() {
        let json = format!(
            r##"{{"scene":{{"width":64,"height":32,"fps":30,"background":"#000000","texts":[{{"id":"a","text":"A","fontSize":20}}]}},"streams":[],"audio":null,"frames":[{},{{"draws":[]}}]}}"##,
            text("a")
        );
        let mut feed = Feed::whole(Layout::parse(&json).unwrap(), "/m", 8192, BUDGET);
        let audio = feed.take_audio();
        assert_eq!(drain(&mut feed).1.unwrap(), 2);
        assert!(audio().is_none());
    }

    #[test]
    fn soltarlo_a_medias_no_deja_a_nadie_esperando() {
        let frames: Vec<String> = (0..200).map(|i| format!(r#"{{"texts":[{{"id":"t{i}","text":"{i}","fontSize":20}}],"frames":[{}]}}"#, text(&format!("t{i}")))).collect();
        let mut feed = open(&frames.iter().map(String::as_str).collect::<Vec<_>>());
        feed.next().unwrap();
        let rasters = Arc::downgrade(&feed.rasters);
        drop(feed);
        let t = Instant::now();
        while rasters.strong_count() > 0 {
            assert!(t.elapsed() < Duration::from_secs(10), "sus hilos siguen vivos");
            thread::sleep(Duration::from_millis(5));
        }
    }
}
