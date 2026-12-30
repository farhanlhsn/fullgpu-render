//! El layout según llega: de un archivo entero o, por stdin, línea a línea mientras aún se está calculando. Un hilo lee y
//! otro prevé qué texturas pide cada fotograma; el que pinta recibe los fotogramas en orden con todo listo.
//!
//! Por stdin (`--stream`), cada línea es un objeto JSON: primero { scene, root, out }; luego partes con fuentes, textos, imágenes,
//! SVG, planos y fotogramas (todo opcional; lo que usa un fotograma va en su parte o en una anterior), y la última, con
//! { audio, end: true }. { abort: true } lo deja sin terminar.

use std::collections::HashMap;
use std::io::BufRead;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::mpsc::{channel, sync_channel, Receiver, RecvTimeoutError, Sender};
use std::sync::Arc;
use std::thread;
use std::time::{Duration, Instant};

use serde::Deserialize;

use crate::export::Export;
use crate::ffmpeg;
use crate::fonts::{self, FontSpec};
use crate::layout::{Audio, Frame, ImageSpec, Layout, Scene, Stream, SvgSpec, TextSpec};
use crate::probe;
use crate::rasters::{needs, Gpu, Job, Key, Rasters};
use crate::source::{Look, Source};

/// Fotogramas de antelación con que se lanza el ffmpeg de un plano (oculta su arranque, ~0,3 s).
const LOOKAHEAD: usize = 150;
/// Los planos hacia atrás son cortos y guardan todos sus fotogramas: con menos antelación hay menos a la vez.
const LOOKAHEAD_BACKWARD: usize = 40;
/// Fotogramas de antelación con que se prevén las texturas.
const WINDOW: usize = 48;

/// Primera línea de stdin.
#[derive(Deserialize)]
pub struct Header {
    pub scene: Scene,
    /// Carpeta de los medios.
    pub root: String,
    pub out: String,
    #[serde(default)]
    pub output: Export,
    /// Quien lo lanza no cierra stdin hasta que acaba el render: si se cierra antes, es que ya no está. Mientras tanto
    /// puede cancelarlo con { abort: true }, también después de la última parte.
    #[serde(default)]
    pub attended: bool,
    /// Escribe en stdout, mientras pinta, líneas { "progress": { "frames": n } }.
    #[serde(default)]
    pub progress: bool,
}

/// Un trozo del layout.
#[derive(Deserialize, Default)]
#[serde(default)]
pub struct Part {
    fonts: Vec<FontSpec>,
    texts: Vec<TextSpec>,
    images: Vec<ImageSpec>,
    svgs: Vec<SvgSpec>,
    streams: Vec<Stream>,
    frames: Vec<Frame>,
    audio: Option<Audio>,
    end: bool,
    abort: bool,
}

impl Part {
    /// Un layout entero, aparte de su escena.
    pub fn split(mut layout: Layout) -> (Scene, Self) {
        let texts = std::mem::take(&mut layout.scene.texts);
        (layout.scene, Self { fonts: layout.fonts, texts, images: layout.images, svgs: layout.svgs, streams: layout.streams, frames: layout.frames, audio: layout.audio, end: true, abort: false })
    }

    pub fn take_streams(&mut self) -> Vec<Stream> {
        std::mem::take(&mut self.streams)
    }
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

/// Aviso de que el render se ha cancelado, para todos los hilos.
#[derive(Clone, Default)]
pub struct Cancel(Arc<AtomicBool>);

impl Cancel {
    pub fn set(&self) {
        self.0.store(true, Ordering::Release);
    }

    pub fn is_set(&self) -> bool {
        self.0.load(Ordering::Acquire)
    }

    /// Tras la última parte: cancela si llega un { abort: true } o, con `attended`, si se cierra stdin.
    fn watch(self, mut input: impl BufRead + Send + 'static, attended: bool) {
        thread::spawn(move || loop {
            let mut line = String::new();
            match input.read_line(&mut line) {
                Ok(n) if n > 0 && !line.contains("\"abort\"") => {}
                Ok(n) if n > 0 || attended => return self.set(),
                _ => return,
            }
        });
    }
}

/// Las líneas de stdin hasta la última parte, y después `watch`.
fn read_parts(mut input: impl BufRead + Send + 'static, attended: bool, cancel: &Cancel, mut deal: impl FnMut(Part) -> anyhow::Result<()>) -> anyhow::Result<()> {
    loop {
        let mut line = String::new();
        anyhow::ensure!(input.read_line(&mut line)? > 0, "the layout ended before its last part");
        let part: Part = serde_json::from_str(&line).map_err(|e| anyhow::anyhow!("invalid layout line: {e}"))?;
        let (end, abort) = (part.end, part.abort);
        if abort {
            cancel.set();
        }
        deal(part)?;
        if end {
            cancel.clone().watch(input, attended);
            return Ok(());
        }
    }
}

/// Lo único que hace falta de un layout para sacar solo su sonido.
pub fn read_audio(input: impl BufRead + Send + 'static, attended: bool, cancel: &Cancel) -> anyhow::Result<Option<Audio>> {
    let mut audio = None;
    read_parts(input, attended, cancel, |part| {
        if part.abort {
            return Err(Aborted.into());
        }
        audio = part.audio.or(audio.take());
        Ok(())
    })?;
    Ok(audio)
}

/// Un fotograma y las texturas que usa, ya pedidas.
pub struct Step {
    pub frame: Frame,
    pub needs: Vec<Key>,
}

/// Adónde va cada cosa que se lee.
struct Outlets {
    root: String,
    parts: Sender<anyhow::Result<Part>>,
    streams: Sender<Stream>,
    audio: Sender<Option<Audio>>,
    sources: HashMap<(String, Look), Arc<Source>>,
    hdr: bool,
}

impl Outlets {
    /// Reparte una parte. Los planos y el sonido van directos: no esperan a que se prevean los fotogramas de antes.
    fn deal(&mut self, mut part: Part) -> anyhow::Result<()> {
        if part.abort {
            return Err(Aborted.into());
        }
        let at = |file: &str| ffmpeg::media_path(&self.root, file);
        probe::ahead(part.streams.iter().map(|s| at(&s.file)).collect());
        for mut s in std::mem::take(&mut part.streams) {
            let look = Look { hdr: self.hdr, ..s.look() };
            let key = (s.file.clone(), look);
            s.source = match self.sources.get(&key) {
                Some(known) => known.clone(),
                None => {
                    let found = Arc::new(Source::open(&at(&s.file), look)?);
                    self.sources.insert(key, found.clone());
                    found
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
    pub cancel: Cancel,
    /// Cuándo se contó por última vez cómo va (Header::progress).
    told: Option<Instant>,
}

impl Feed {
    /// Un layout entero.
    pub fn whole(layout: Layout, root: &str, max_side: u32, budget: u64) -> Self {
        let (scene, part) = Part::split(layout);
        Self::start(scene, root, max_side, budget, Cancel::default(), move |to| to.deal(part))
    }

    /// Lo que queda de stdin detrás de la primera línea.
    pub fn lines(input: impl BufRead + Send + 'static, header: Header, max_side: u32, budget: u64) -> Self {
        let cancel = Cancel::default();
        let (seen, attended) = (cancel.clone(), header.attended);
        let mut feed = Self::start(header.scene, &header.root, max_side, budget, cancel, move |to| read_parts(input, attended, &seen, |part| to.deal(part)));
        feed.told = header.progress.then(Instant::now);
        feed
    }

    fn start(scene: Scene, root: &str, max_side: u32, budget: u64, cancel: Cancel, read: impl FnOnce(&mut Outlets) -> anyhow::Result<()> + Send + 'static) -> Self {
        let (parts, part_rx) = channel();
        let (stream_tx, streams) = channel();
        let (audio_tx, audio) = channel();
        let mut to = Outlets { root: root.into(), parts, streams: stream_tx, audio: audio_tx, sources: HashMap::new(), hdr: scene.hdr };
        thread::spawn(move || {
            if let Err(e) = read(&mut to) {
                let _ = to.parts.send(Err(e));
            }
        });
        let (step_tx, steps) = sync_channel(WINDOW);
        let rasters = Rasters::new(max_side, budget);
        let texts = Arc::new(AtomicUsize::new(0));
        let mut planner = Planner::new(root, scene.scale, rasters.clone(), texts.clone());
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
        Self { root: root.into(), scene, steps, streams, waiting: vec![], audio: Some(audio), rasters, texts, frames: 0, shots: 0, wait: Duration::ZERO, cancel, told: None }
    }

    /// El siguiente fotograma. El anterior tiene que estar ya enviado a pintar.
    pub fn next(&mut self) -> anyhow::Result<Option<Step>> {
        let t = Instant::now();
        if self.cancel.is_set() {
            return Err(Aborted.into());
        }
        if self.told.is_some_and(|last| last.elapsed() > Duration::from_millis(100)) {
            println!("{}", serde_json::json!({ "progress": { "frames": self.frames } }));
            self.told = Some(t);
        }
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
        let (mut now, later): (Vec<_>, _) = std::mem::take(&mut self.waiting).into_iter().partition(|s| s.from <= f + if s.is_backward() { LOOKAHEAD_BACKWARD } else { LOOKAHEAD });
        self.waiting = later;
        now.sort_by_key(|s| s.from);
        self.shots += now.len();
        now
    }

    /// El sonido, que se sabe al final: da None si no hay, si el layout no llega a terminar o si se cancela.
    pub fn take_audio(&mut self) -> impl FnOnce() -> Option<Audio> + Send + 'static {
        let (rx, cancel) = (self.audio.take(), self.cancel.clone());
        move || loop {
            match rx.as_ref()?.recv_timeout(Duration::from_millis(20)) {
                Ok(audio) => return audio,
                Err(RecvTimeoutError::Timeout) if !cancel.is_set() => {}
                Err(_) => return None,
            }
        }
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
pub struct Planner {
    root: String,
    /// Ampliación de la salida.
    scale: f32,
    rasters: Arc<Rasters>,
    count: Arc<AtomicUsize>,
    texts: HashMap<String, Arc<TextSpec>>,
    images: HashMap<String, ImageSpec>,
    svgs: HashMap<String, Arc<SvgSpec>>,
    next: usize,
}

impl Planner {
    /// Los píxeles que escribe el SDK para el motor vienen con la ruta entera.
    fn path(&self, file: &str) -> String {
        if std::path::Path::new(file).is_absolute() { file.into() } else { ffmpeg::media_path(&self.root, file) }
    }

    pub fn new(root: &str, scale: f32, rasters: Arc<Rasters>, count: Arc<AtomicUsize>) -> Self {
        Self { root: root.into(), scale, rasters, count, texts: HashMap::new(), images: HashMap::new(), svgs: HashMap::new(), next: 0 }
    }

    /// Olvida lo que traían las partes anteriores (no las texturas ya hechas).
    pub fn forget(&mut self) {
        (self.texts, self.images, self.svgs) = Default::default();
    }

    /// Fotogramas previstos hasta ahora.
    pub fn planned(&self) -> usize {
        self.next
    }

    /// false si quien pinta ya no está.
    pub fn plan(&mut self, part: Part, mut send: impl FnMut(Step) -> bool) -> anyhow::Result<bool> {
        // Antes que nada: los textos de esta parte ya las usan.
        fonts::register(&part.fonts, &self.root)?;
        self.count.fetch_add(part.texts.len(), Ordering::Relaxed);
        self.texts.extend(part.texts.into_iter().map(|t| (t.id.clone(), Arc::new(t))));
        self.images.extend(part.images.into_iter().map(|i| (i.id.clone(), i)));
        self.svgs.extend(part.svgs.into_iter().map(|s| (s.id.clone(), Arc::new(s))));
        for frame in part.frames {
            let needs = needs(&frame.draws, self.scale);
            let job = |key: &Key| {
                let found = match key {
                    Key::Text(id, step) => self.texts.get(id).map(|t| Job::Text(t.clone(), *step, self.scale)),
                    Key::Image(id) => self.images.get(id).map(|i| match i.raw {
                        Some(raw) => Job::Raw(self.path(&i.file), raw, i.temp),
                        None => Job::Image(ffmpeg::media_path(&self.root, &i.file)),
                    }),
                    Key::Lut(id) => self.images.get(id).map(|i| Job::Lut(self.path(&i.file))),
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
    fn se_puede_cancelar_despues_de_la_ultima_parte() {
        let wait = |cancel: &Cancel, want: bool| {
            let t = Instant::now();
            while cancel.is_set() != want && t.elapsed() < Duration::from_secs(2) {
                thread::sleep(Duration::from_millis(2));
            }
            cancel.is_set()
        };
        let header = |attended: bool| serde_json::from_str::<Header>(&HEADER.replace("\"out\"", &format!("\"attended\":{attended},\"out\""))).unwrap();
        let open = |text: &'static str, attended| Feed::lines(std::io::Cursor::new(text), header(attended), 8192, BUDGET);
        let mut feed = open("{\"frames\":[{\"draws\":[]}],\"end\":true}\n{\"abort\":true}\n", false);
        assert!(wait(&feed.cancel, true));
        assert!(feed.next().err().unwrap().is::<Aborted>());
        let end = "{\"frames\":[{\"draws\":[]}],\"end\":true}\n";
        assert!(wait(&open(end, true).cancel, true), "quien lo lanzó ya no está");
        let mut old = open(end, false);
        thread::sleep(Duration::from_millis(30));
        assert!(old.next().unwrap().is_some(), "sin attended, cerrar stdin al final es lo normal");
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
