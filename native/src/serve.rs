//! Modo servidor (`--serve <carpeta de medios>`), para la vista previa: la GPU, las fuentes, las texturas y los vídeos siguen
//! abiertos entre peticiones y cualquier fotograma sale en unos milisegundos.
//!
//! Por stdin, una petición JSON por línea:
//! - { id, layout, divide, png, live, scrub, ahead }: un layout de un solo fotograma. Los ids de textos, imágenes, SVG y vídeos
//!   valen para toda la sesión: el mismo id es siempre el mismo contenido, y lo que ya está en la GPU no se rehace. El
//!   `srcStartSec` de cada vídeo es el segundo que se ve en este fotograma. `divide`: reduce la imagen 2, 3... veces. `live`:
//!   en reproducción, sigue decodificando hacia delante. `scrub`: vale una decodificación rápida, no exacta. `ahead`: vídeos
//!   que saldrán pronto, para abrirlos ya.
//! - { id, audio, start, samples }: tramo del sonido ya mezclado, en muestras de 48 kHz.
//! - { cancel: id }: lo pedido antes de `id` que no haya empezado ya no hace falta.
//! - { litter: carpeta }: la de los píxeles de los lienzos, que es de quien pide. Si stdin se cierra sin que antes haya dicho ""
//!   es que ha muerto de golpe, y se borra aquí.
//!
//! Por stdout, en el orden en que se acaban, una línea JSON { id, bytes, ... } seguida de esos bytes: RGBA sin premultiplicar (o
//! PNG), el mismo que guarda `still`, o f32 estéreo entrelazado. Un fallo es { id, bytes: 0, error }; lo cancelado, { id, bytes: 0, cancelled: true }.
//! Sin que nadie los pida, los avisos de cada archivo: { about: archivo, warning, bytes: 0 }, una vez mientras el archivo no cambie.

use std::collections::HashMap;
use std::io::{BufRead, Write};
use std::sync::atomic::{AtomicU64, AtomicUsize, Ordering};
use std::sync::mpsc::{channel, sync_channel, Receiver, RecvTimeoutError, Sender};
use std::sync::Arc;
use std::thread;
use std::time::{Duration, Instant, SystemTime};

use serde::Deserialize;
use serde_json::{json, Value};

use crate::audio;
use crate::crash;
use crate::feed::{Part, Planner, Step};
use crate::ffmpeg::{self, padded_row};
use crate::gpu::Compositor;
use crate::layout::{Audio, Layout, Scene, Stream};
use crate::moments::{between, is_smooth, steady, Dealer, Moment, Turn};
use crate::pixels::{Color, Pixels};
use crate::rasters::{Rasters, BUDGET};
use crate::source::Look;
use crate::{probe, warn};
#[cfg(feature = "zerocopy")]
use crate::zerocopy::{self, Cuda, SharedBuffer};

const PREVIEW: &str = include_str!("../../shaders/preview.wgsl");
/// Lecturas de la GPU en vuelo.
const SHOTS: usize = 3;
/// Hasta tantos fotogramas por delante, un vídeo ya abierto llega antes decodificando que saltando.
const REACH: f64 = 90.0;
/// Vídeos abiertos a la vez; cada uno ocupa memoria de la GPU.
const TAPES: usize = 8;
/// Sin peticiones durante este tiempo se cierran los vídeos.
const REST: Duration = Duration::from_secs(20);

#[derive(Deserialize, Default)]
#[serde(default)]
struct Ask {
    id: u64,
    layout: Option<Layout>,
    divide: Option<u32>,
    png: bool,
    live: bool,
    scrub: bool,
    ahead: Vec<Stream>,
    audio: Option<Audio>,
    start: usize,
    samples: usize,
    cancel: Option<u64>,
    litter: Option<String>,
}

/// Un fotograma pedido, con sus texturas ya en camino.
struct Shot {
    ask: Ask,
    scene: Scene,
    streams: Vec<Stream>,
    step: Step,
    /// Su número para `Rasters`.
    n: usize,
}

/// Lo que se escribe en stdout.
enum Reply {
    Bytes(Value, Vec<u8>),
    /// Un fotograma que la GPU está acabando de dejar en `buf`.
    Shot { head: Value, buf: wgpu::Buffer, done: wgpu::SubmissionIndex, w: u32, h: u32, png: bool, asked: Instant },
}

fn failure(id: u64, e: impl std::fmt::Display) -> Reply {
    Reply::Bytes(json!({ "id": id, "error": e.to_string() }), vec![])
}

pub fn serve(root: &str, input: impl BufRead + Send + 'static, out: impl Write + Send + 'static) -> anyhow::Result<()> {
    let mut comp = Compositor::open()?;
    comp.output(Pixels::Rgba, Color::default());
    let rasters = Rasters::new(comp.max_side(), BUDGET);
    let cancelled = Arc::new(AtomicU64::new(0));
    let (shot_tx, shots) = channel();
    let (replies, reply_rx) = channel();
    let (free_tx, free) = channel();
    let device = comp.device().clone();
    let writer = thread::spawn(move || write(out, &device, &reply_rx, &free_tx));
    {
        let (root, rasters, cancelled, replies) = (root.to_string(), rasters.clone(), cancelled.clone(), replies.clone());
        thread::spawn(move || read(input, &root, rasters, &cancelled, &shot_tx, &replies));
    }
    {
        let (folder, replies) = (format!("{root}/"), replies.clone());
        let tell = move |path: &str, message: &str| {
            let _ = replies.send(Reply::Bytes(json!({ "about": path.strip_prefix(&folder).unwrap_or(path), "warning": message }), vec![]));
        };
        warn::listen(Some(Box::new(tell)));
    }
    let mut painter = Painter { view: Preview::new(comp.device()), videos: Videos::new(&comp, root), size: None, free, made: 0 };
    loop {
        let shot: Shot = match shots.recv_timeout(REST) {
            Ok(s) => s,
            Err(RecvTimeoutError::Timeout) => {
                painter.videos.keep(&mut comp, 0);
                continue;
            }
            Err(RecvTimeoutError::Disconnected) => break,
        };
        let (id, n) = (shot.ask.id, shot.n);
        let reply = if id < cancelled.load(Ordering::Relaxed) {
            Reply::Bytes(json!({ "id": id, "cancelled": true }), vec![])
        } else {
            // Un layout imposible no puede dejar sin vista previa a los demás.
            crash::caught(|| painter.paint(&mut comp, &rasters, shot))
                .unwrap_or_else(|e| Err(anyhow::anyhow!("the engine failed on this frame: {e}")))
                .unwrap_or_else(|e| failure(id, format!("{e:#}")))
        };
        rasters.painted(n + 1);
        if replies.send(reply).is_err() {
            break;
        }
    }
    rasters.close();
    warn::listen(None);
    drop((painter, replies));
    let _ = writer.join();
    Ok(())
}

/// Carpeta que se borra al soltarla, si es de las que hace sdk/bitmap.mjs.
#[derive(Default)]
struct Litter(String);

impl Drop for Litter {
    fn drop(&mut self) {
        let dir = std::path::Path::new(&self.0);
        if dir.is_absolute() && dir.file_name().is_some_and(|n| n.to_string_lossy().starts_with("fullgpu-bitmaps-")) {
            let _ = std::fs::remove_dir_all(dir);
        }
    }
}

/// Lee peticiones hasta que se cierra stdin. Las texturas se piden aquí, así que varias peticiones seguidas se preparan a la vez.
fn read(input: impl BufRead, root: &str, rasters: Arc<Rasters>, cancelled: &AtomicU64, shots: &Sender<Shot>, replies: &Sender<Reply>) {
    let mut litter = Litter::default();
    let mut planner = Planner::new(root, 1.0, rasters, Arc::new(AtomicUsize::new(0)));
    let mut known: HashMap<(String, Option<SystemTime>, Look), Arc<crate::source::Source>> = HashMap::new();
    for line in input.lines() {
        let Ok(line) = line else { return };
        let mut ask: Ask = match serde_json::from_str(&line) {
            Ok(a) => a,
            Err(e) => {
                // El id se puede leer casi siempre, aunque el layout no valga.
                let id = serde_json::from_str::<Value>(&line).ok().and_then(|v| v["id"].as_u64()).unwrap_or(0);
                let _ = replies.send(failure(id, format!("invalid request: {e}")));
                continue;
            }
        };
        if let Some(id) = ask.cancel {
            cancelled.fetch_max(id, Ordering::Relaxed);
            continue;
        }
        if let Some(dir) = ask.litter {
            litter.0 = dir;
            continue;
        }
        if let Some(audio) = ask.audio.take() {
            let (root, replies) = (root.to_string(), replies.clone());
            thread::spawn(move || {
                let reply = match audio::window(&root, &audio, ask.start, ask.samples) {
                    Ok(pcm) => Reply::Bytes(json!({ "id": ask.id, "rate": 48000, "samples": ask.samples }), bytemuck::cast_slice(&pcm).to_vec()),
                    Err(e) => failure(ask.id, format!("{e:#}")),
                };
                let _ = replies.send(reply);
            });
            continue;
        }
        let id = ask.id;
        let mut prepare = || -> anyhow::Result<Shot> {
            let (scene, mut part) = Part::split(ask.layout.take().ok_or_else(|| anyhow::anyhow!("nothing to do: no layout, audio or cancel"))?);
            anyhow::ensure!(scene.width > 1 && scene.height > 1 && scene.width % 2 == 0 && scene.height % 2 == 0, "the size must be even, got {}x{}", scene.width, scene.height);
            let mut streams = part.take_streams();
            let key = |s: &Stream| {
                let path = ffmpeg::media_path(root, &s.file);
                let changed = std::fs::metadata(&path).and_then(|m| m.modified()).ok();
                (path, changed, s.look())
            };
            probe::ahead(streams.iter().chain(&ask.ahead).map(key).filter(|k| !known.contains_key(k)).map(|k| k.0).collect());
            for s in streams.iter_mut().chain(&mut ask.ahead) {
                let key = key(s);
                s.source = match known.get(&key) {
                    Some(found) => found.clone(),
                    None => {
                        let found = Arc::new(crate::source::Source::open(&key.0, s.look())?);
                        known.insert(key, found.clone());
                        found
                    }
                };
                // En una vista previa no se sabe qué viene después: la fuente pasa a su ritmo, y se avanza hasta el que toque.
                let at = s.times.as_ref().and_then(|t| t.first()).copied();
                if is_smooth(s, scene.fps) {
                    let at = at.unwrap_or(s.src_start_sec);
                    // Arrastrando el cursor basta con el fotograma que ya hay: el de en medio pide decodificar dos.
                    let m = if ask.scrub { Moment::whole(s.source.frame_at(at)) } else { between(&s.source, at) };
                    *s = Stream { moment: Some(m), ..ffmpeg::from_frame(s, m.frame, i32::MAX as usize, scene.fps) };
                } else if s.smooth {
                    *s = steady(s);
                } else if let Some(at) = at {
                    *s = ffmpeg::from_frame(s, s.source.frame_at(at), i32::MAX as usize, scene.fps);
                }
            }
            planner.forget();
            let mut step = None;
            planner.plan(part, |s| {
                step.get_or_insert(s);
                true
            })?;
            let step = step.ok_or_else(|| anyhow::anyhow!("the layout has no frame"))?;
            Ok(Shot { ask: std::mem::take(&mut ask), scene, streams, step, n: planner.planned() - 1 })
        };
        let sent = match prepare() {
            Ok(shot) => shots.send(shot).is_ok(),
            Err(e) => replies.send(failure(id, format!("{e:#}"))).is_ok(),
        };
        if !sent {
            return;
        }
    }
}

/// Escribe las respuestas; las de la GPU, según las acaba, directamente desde su memoria.
fn write(mut out: impl Write, device: &wgpu::Device, replies: &Receiver<Reply>, free: &Sender<wgpu::Buffer>) -> anyhow::Result<()> {
    for reply in replies {
        match reply {
            Reply::Bytes(mut head, data) => {
                head["bytes"] = data.len().into();
                writeln!(out, "{head}")?;
                out.write_all(&data)?;
            }
            Reply::Shot { mut head, buf, done, w, h, png, asked } => {
                buf.slice(..).map_async(wgpu::MapMode::Read, |r| r.expect("map_async"));
                device.poll(wgpu::PollType::Wait { submission_index: Some(done), timeout: None })?;
                {
                    let data = buf.slice(..).get_mapped_range()?;
                    let (row, padded) = (w as usize * 4, padded_row(w * 4) as usize);
                    let rows = || data.chunks(padded).take(h as usize).map(|r| &r[..row]);
                    head["ms"] = ((asked.elapsed().as_secs_f64() * 1e4).round() / 10.0).into();
                    if png {
                        let file = encode_png(&rows().collect::<Vec<_>>().concat(), w, h)?;
                        head["bytes"] = file.len().into();
                        writeln!(out, "{head}")?;
                        out.write_all(&file)?;
                    } else {
                        head["bytes"] = (row * h as usize).into();
                        writeln!(out, "{head}")?;
                        if row == padded {
                            out.write_all(&data[..row * h as usize])?;
                        } else {
                            rows().try_for_each(|r| out.write_all(r))?;
                        }
                    }
                }
                buf.unmap();
                let _ = free.send(buf);
            }
        }
        out.flush()?;
    }
    Ok(())
}

fn encode_png(rgba: &[u8], w: u32, h: u32) -> anyhow::Result<Vec<u8>> {
    let mut file = Vec::new();
    let mut enc = png::Encoder::new(&mut file, w, h);
    // Sin transparencia, como los PNG de `still`, no hace falta el cuarto canal.
    let opaque = rgba.chunks_exact(4).all(|p| p[3] == 255);
    enc.set_color(if opaque { png::ColorType::Rgb } else { png::ColorType::Rgba });
    enc.set_depth(png::BitDepth::Eight);
    enc.set_compression(png::Compression::Fast);
    let mut w = enc.write_header()?;
    if opaque {
        w.write_image_data(&rgba.chunks_exact(4).flat_map(|p| [p[0], p[1], p[2]]).collect::<Vec<_>>())?;
    } else {
        w.write_image_data(rgba)?;
    }
    w.finish()?;
    Ok(file)
}

/// Copia reducida del lienzo a un buffer que se puede leer.
struct Preview {
    shader: wgpu::ShaderModule,
    pipes: HashMap<u32, wgpu::RenderPipeline>,
    target: Option<wgpu::Texture>,
}

impl Preview {
    fn new(device: &wgpu::Device) -> Self {
        let shader = device.create_shader_module(wgpu::ShaderModuleDescriptor { label: Some("preview"), source: wgpu::ShaderSource::Wgsl(PREVIEW.into()) });
        Self { shader, pipes: HashMap::new(), target: None }
    }

    fn copy(&mut self, comp: &Compositor, divide: u32, w: u32, h: u32, dst: &wgpu::Buffer) -> wgpu::SubmissionIndex {
        let (device, format) = (comp.device(), wgpu::TextureFormat::Rgba8Unorm);
        let pipe = self.pipes.entry(divide).or_insert_with(|| {
            device.create_render_pipeline(&wgpu::RenderPipelineDescriptor {
                label: Some("preview"),
                layout: None,
                vertex: wgpu::VertexState { module: &self.shader, entry_point: Some("vs_full"), compilation_options: Default::default(), buffers: &[] },
                primitive: Default::default(),
                depth_stencil: None,
                multisample: Default::default(),
                fragment: Some(wgpu::FragmentState {
                    module: &self.shader,
                    entry_point: Some("fs_preview"),
                    compilation_options: wgpu::PipelineCompilationOptions { constants: &[("N", divide as f64)], ..Default::default() },
                    targets: &[Some(format.into())],
                }),
                multiview_mask: None,
                cache: None,
            })
        });
        let size = wgpu::Extent3d { width: w, height: h, depth_or_array_layers: 1 };
        if self.target.as_ref().is_none_or(|t| t.size() != size) {
            self.target = Some(device.create_texture(&wgpu::TextureDescriptor {
                label: Some("preview"),
                size,
                mip_level_count: 1,
                sample_count: 1,
                dimension: wgpu::TextureDimension::D2,
                format,
                usage: wgpu::TextureUsages::RENDER_ATTACHMENT | wgpu::TextureUsages::COPY_SRC,
                view_formats: &[],
            }));
        }
        let target = self.target.as_ref().expect("recién creada");
        let group = device.create_bind_group(&wgpu::BindGroupDescriptor {
            label: None,
            layout: &pipe.get_bind_group_layout(0),
            entries: &[wgpu::BindGroupEntry { binding: 0, resource: wgpu::BindingResource::TextureView(&comp.canvas_view()) }],
        });
        let mut enc = device.create_command_encoder(&Default::default());
        {
            let mut pass = enc.begin_render_pass(&wgpu::RenderPassDescriptor {
                label: Some("preview"),
                color_attachments: &[Some(wgpu::RenderPassColorAttachment {
                    view: &target.create_view(&Default::default()),
                    depth_slice: None,
                    resolve_target: None,
                    ops: wgpu::Operations { load: wgpu::LoadOp::Clear(wgpu::Color::TRANSPARENT), store: wgpu::StoreOp::Store },
                })],
                ..Default::default()
            });
            pass.set_pipeline(pipe);
            pass.set_bind_group(0, &group, &[]);
            pass.draw(0..3, 0..1);
        }
        let layout = wgpu::TexelCopyBufferLayout { offset: 0, bytes_per_row: Some(padded_row(w * 4)), rows_per_image: None };
        enc.copy_texture_to_buffer(target.as_image_copy(), wgpu::TexelCopyBufferInfo { buffer: dst, layout }, size);
        comp.queue().submit([enc.finish()])
    }
}

struct Painter {
    view: Preview,
    videos: Videos,
    /// Tamaño y fondo que tiene el compositor, y dónde deja el fotograma entero cuando se pide reducido.
    size: Option<(u32, u32, String, wgpu::Buffer)>,
    free: Receiver<wgpu::Buffer>,
    made: usize,
}

impl Painter {
    fn paint(&mut self, comp: &mut Compositor, rasters: &Rasters, shot: Shot) -> anyhow::Result<Reply> {
        let asked = Instant::now();
        let Shot { ask, scene, streams, step, n } = shot;
        let (w, h) = (scene.width, scene.height);
        if self.size.as_ref().is_none_or(|(a, b, bg, _)| (*a, *b, bg) != (w, h, &scene.background)) {
            self.size = None; // si no cabe, que el siguiente no crea que sigue como estaba
            comp.resize(w, h, &scene.background);
            let whole = comp.device().create_buffer(&wgpu::BufferDescriptor {
                label: None,
                size: Pixels::Rgba.size(w, h),
                usage: wgpu::BufferUsages::COPY_DST,
                mapped_at_creation: false,
            });
            self.size = Some((w, h, scene.background.clone(), whole));
        }
        let divide = ask.divide.unwrap_or(1).clamp(1, 16);
        let (pw, ph) = (w.div_ceil(divide), h.div_ceil(divide));
        // Antes que los vídeos: con esto en la mano, la GPU ya ha acabado con lo que se decodificó hace SHOTS fotogramas.
        let buf = self.readback(comp, (padded_row(pw * 4) * ph) as u64);
        let uploads = self.videos.show(comp, &streams, &ask, scene.fps, n)?;
        rasters.show(comp, n, &step.needs)?;
        let (_, _, _, whole) = self.size.as_ref().expect("recién puesto");
        // Entero sale por el camino de `still`: es el mismo fotograma, bit a bit.
        let done = if divide == 1 {
            comp.submit(&step.frame.draws, &uploads, &buf)
        } else {
            comp.submit(&step.frame.draws, &uploads, whole);
            self.view.copy(comp, divide, pw, ph, &buf)
        };
        let head = json!({ "id": ask.id, "width": pw, "height": ph, "format": if ask.png { "png" } else { "rgba" } });
        self.videos.prepare(comp, &ask.ahead, scene.fps, n);
        Ok(Reply::Shot { head, buf, done, w: pw, h: ph, png: ask.png, asked })
    }

    /// Un buffer de lectura libre; espera si están todos en vuelo.
    fn readback(&mut self, comp: &Compositor, size: u64) -> wgpu::Buffer {
        loop {
            let old = if self.made < SHOTS { self.free.try_recv().ok() } else { self.free.recv().ok() };
            match old {
                Some(b) if b.size() == size => return b,
                Some(_) => self.made -= 1,
                None => {
                    self.made += 1;
                    let usage = wgpu::BufferUsages::MAP_READ | wgpu::BufferUsages::COPY_DST;
                    return comp.device().create_buffer(&wgpu::BufferDescriptor { label: Some("preview"), size, usage, mapped_at_creation: false });
                }
            }
        }
    }
}

/// De dónde salen los fotogramas de un vídeo abierto.
enum Source {
    /// Un ffmpeg aparte, leído en su hilo.
    Pipe(Receiver<anyhow::Result<Vec<u8>>>),
    /// NVDEC en este proceso, a unos buffers que se turnan (los que retiene la GPU más uno).
    #[cfg(feature = "zerocopy")]
    Shared { dec: zerocopy::Decoder, bufs: Vec<SharedBuffer>, turn: usize, row: u32, health: Health },
}

/// Lo que hace falta para avisar de un vídeo cortado o estropeado, como al renderizar.
#[cfg(feature = "zerocopy")]
struct Health {
    path: String,
    stream: Stream,
    fps: f64,
    got: usize,
    hurt: bool,
}

/// Un fotograma decodificado.
enum Picture {
    Bytes(Vec<u8>),
    #[cfg(feature = "zerocopy")]
    Shared(wgpu::Buffer),
}

impl Source {
    fn next(&mut self) -> anyhow::Result<Option<Picture>> {
        match self {
            Self::Pipe(rx) => Ok(rx.recv().ok().transpose()?.map(Picture::Bytes)),
            #[cfg(feature = "zerocopy")]
            Self::Shared { dec, bufs, turn, row, health: h } => {
                *turn = (*turn + 1) % bufs.len();
                let more = dec.next(&bufs[*turn], *row)?;
                h.got += more as usize;
                if !more {
                    ffmpeg::cut_short(&h.path, &h.stream, h.fps, h.got);
                }
                let said = if h.hurt { String::new() } else { dec.said() };
                if !said.is_empty() {
                    h.hurt = true;
                    ffmpeg::damaged(&h.path, &h.stream, &said);
                }
                Ok(more.then(|| Picture::Shared(bufs[*turn].buf.clone())))
            }
        }
    }
}

/// Un vídeo abierto: por dónde va y qué segundo de la fuente se ve ahora en su textura.
struct Tape {
    w: u32,
    h: u32,
    halve: u32,
    /// Segundos de fuente entre fotogramas.
    step: f64,
    source: Source,
    next: f64,
    shown: Option<f64>,
    exact: bool,
    used: usize,
    /// De uno suave, por qué fotograma va y cuáles hay en sus dos texturas.
    dealer: Option<Dealer<Picture>>,
}

struct Videos {
    root: String,
    tapes: HashMap<String, Tape>,
    #[cfg(feature = "zerocopy")]
    cuda: Option<Arc<Cuda>>,
}

impl Videos {
    fn new(#[allow(unused)] comp: &Compositor, root: &str) -> Self {
        #[cfg(feature = "zerocopy")]
        let cuda = if std::env::var("FULLGPU_ZEROCOPY").is_ok_and(|v| v == "0") {
            None
        } else {
            Cuda::open(comp.device()).map_err(|e| eprintln!("zero-copy unavailable, using ffmpeg pipes: {e:#}")).ok()
        };
        Self {
            root: root.into(),
            tapes: HashMap::new(),
            #[cfg(feature = "zerocopy")]
            cuda,
        }
    }

    /// Deja en la textura de cada plano su fotograma. Devuelve los que ya están en la GPU, que se copian al pintar.
    fn show(&mut self, comp: &mut Compositor, streams: &[Stream], ask: &Ask, fps: f64, n: usize) -> anyhow::Result<Vec<(String, wgpu::Buffer)>> {
        // Primero se abren todos: si hay varios, sus ffmpeg arrancan a la vez.
        for s in streams {
            if !self.tapes.get(&s.id).is_some_and(|t| t.reaches(s, ask, fps)) {
                self.open(comp, s, ask.scrub, fps, n)?;
            }
        }
        #[allow(unused_mut)]
        let mut uploads = vec![];
        for s in streams {
            let tape = self.tapes.get_mut(&s.id).expect("recién abierto");
            tape.used = n;
            if let (Some(dealer), Some(m)) = (&mut tape.dealer, &s.moment) {
                let source = &mut tape.source;
                let mut turn = dealer.turn(m, || source.next())?;
                if turn.is_none() {
                    // Un vídeo que ya ha terminado: su último fotograma, que es lo que se ve en el render.
                    let mut last = ffmpeg::ending(&ffmpeg::media_path(&self.root, &s.file), s, fps, s.source.cpu_only().is_none()).map(Picture::Bytes);
                    *dealer = Dealer::new(m.frame);
                    turn = dealer.turn(m, || Ok(last.take()))?;
                }
                let Some(Turn { fresh, lane, show }) = turn else { continue };
                for (lane, picture) in fresh {
                    match picture {
                        Picture::Bytes(frame) => comp.upload(&comp.lane(&s.id, lane), &frame),
                        #[cfg(feature = "zerocopy")]
                        Picture::Shared(buf) => uploads.push((comp.lane(&s.id, lane), buf)),
                    }
                }
                comp.aim(&s.id, lane, show);
                continue;
            }
            let at = s.src_start_sec;
            if tape.shown.is_some_and(|t| (t - at).abs() < tape.step * 0.01) {
                continue;
            }
            let mut last = None;
            for _ in 0..=((at - tape.next) / tape.step).round().max(0.0) as usize {
                match tape.source.next()? {
                    Some(p) => last = Some(p),
                    None => break, // si da menos fotogramas de los previstos, se queda en el último
                }
            }
            if last.is_none() && tape.shown.is_none() {
                // Un vídeo que ya ha terminado: su último fotograma, que es lo que se ve en el render.
                last = ffmpeg::ending(&ffmpeg::media_path(&self.root, &s.file), s, fps, s.source.cpu_only().is_none()).map(Picture::Bytes);
            }
            let tape = self.tapes.get_mut(&s.id).expect("sigue abierto");
            (tape.next, tape.shown) = (at + tape.step, Some(at));
            match last {
                Some(Picture::Bytes(nv12)) => comp.upload(&s.id, &nv12),
                #[cfg(feature = "zerocopy")]
                Some(Picture::Shared(buf)) => uploads.push((s.id.clone(), buf)),
                None => {}
            }
        }
        // En reproducción se guardan un rato los que acaban de salir; buscando fotogramas sueltos, cada salto abre otros.
        let recent = if ask.live { 60 } else { 4 };
        self.tapes.retain(|id, t| {
            let keep = n - t.used < recent;
            if !keep {
                comp.remove_source(id);
            }
            keep
        });
        self.keep(comp, TAPES.max(streams.len()));
        Ok(uploads)
    }

    /// Abre ya los vídeos que saldrán pronto: así el corte no espera a su decodificador.
    fn prepare(&mut self, comp: &mut Compositor, ahead: &[Stream], fps: f64, n: usize) {
        for s in ahead {
            match self.tapes.get_mut(&s.id) {
                Some(t) => t.used = n,
                None => {
                    if let Err(e) = self.open(comp, s, false, fps, n) {
                        eprintln!("{}: {e:#}", s.file); // si sigue fallando, el error saldrá en su fotograma
                    }
                }
            }
        }
    }

    fn open(&mut self, comp: &mut Compositor, s: &Stream, scrub: bool, fps: f64, n: usize) -> anyhow::Result<()> {
        let at = s.src_start_sec;
        let source = self.source(comp, s, scrub, fps)?;
        let exact = !(scrub && matches!(source, Source::Pipe(_)));
        match s.moment {
            Some(_) => comp.add_smooth(&s.id, s.w, s.h, &s.source),
            None => comp.add_source(&s.id, s.w, s.h, &s.source),
        }
        let dealer = s.moment.map(|m| Dealer::new(m.frame));
        self.tapes.insert(s.id.clone(), Tape { w: s.w, h: s.h, halve: s.halve, step: s.rate / fps, source, next: at, shown: None, exact, used: n, dealer });
        Ok(())
    }

    fn source(&self, #[allow(unused)] comp: &Compositor, s: &Stream, scrub: bool, fps: f64) -> anyhow::Result<Source> {
        let path = ffmpeg::media_path(&self.root, &s.file);
        #[cfg(feature = "zerocopy")]
        if let Some(cuda) = self.cuda.as_ref().filter(|_| s.source.cpu_only().is_none()) {
            match zerocopy::Decoder::open(cuda, &path, s, fps) {
                Ok(dec) => {
                    let (w, h) = ffmpeg::stored_size(s);
                    let (row, size) = (zerocopy::stored_row(s), zerocopy::stored_pixels(s).size(w, h));
                    // De uno suave pueden hacer falta dos por fotograma.
                    let each = if s.moment.is_some() { 2 } else { 1 };
                    let bufs = (0..SHOTS * each + each).map(|_| SharedBuffer::new(comp.device(), cuda, size)).collect::<Result<_, _>>()?;
                    let health = Health { path, stream: s.clone(), fps, got: 0, hurt: false };
                    return Ok(Source::Shared { dec, bufs, turn: 0, row, health });
                }
                // Ya se ha acabado: lo que se ve lo pone `ending`. Tampoco da fotogramas un vídeo que NVDEC no admite (muy pequeño).
                Err(e) if e.to_string().contains("no frames") && s.source.end.is_some_and(|end| s.src_start_sec >= end) => return Ok(Source::Pipe(channel().1)),
                Err(e) => eprintln!("{path}: decoding through a pipe: {e:#}"),
            }
        }
        let dec = if scrub { ffmpeg::Frames::quick(&path, s, fps)? } else { ffmpeg::Frames::open(&path, s, fps)? };
        let (tx, rx) = sync_channel(4);
        thread::spawn(move || {
            for frame in dec {
                if tx.send(frame).is_err() {
                    break;
                }
            }
        });
        Ok(Source::Pipe(rx))
    }

    /// Cierra los que llevan más tiempo sin usarse hasta que queden `n`.
    fn keep(&mut self, comp: &mut Compositor, n: usize) {
        while self.tapes.len() > n {
            let Some(id) = self.tapes.iter().min_by_key(|(_, t)| t.used).map(|(id, _)| id.clone()) else { return };
            self.tapes.remove(&id);
            comp.remove_source(&id);
        }
    }
}

impl Tape {
    /// Si este vídeo puede dar el fotograma de `s` sin volver a abrirse.
    fn reaches(&self, s: &Stream, ask: &Ask, fps: f64) -> bool {
        // En reproducción vale otro tamaño parecido: un vídeo que crece poco a poco no se abre en cada fotograma.
        let size = (self.w, self.h, self.halve) == (s.w, s.h, s.halve) || (ask.live && self.w >= s.w && self.w <= s.w * 2);
        if !size || (self.step - s.rate / fps).abs() > 1e-9 || !(self.exact || ask.scrub) {
            return false;
        }
        if let (Some(dealer), Some(m)) = (&self.dealer, &s.moment) {
            return dealer.reaches(m, if self.exact { REACH as usize } else { 0 });
        }
        if self.dealer.is_some() || s.moment.is_some() {
            return false;
        }
        if self.shown.is_some_and(|t| (t - s.src_start_sec).abs() < self.step * 0.01) {
            return true;
        }
        let ahead = (s.src_start_sec - self.next) / self.step;
        self.exact && ahead > -0.01 && ahead < REACH && (ahead - ahead.round()).abs() < 0.01
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::Mutex;

    #[derive(Clone, Default)]
    struct Sink(Arc<Mutex<Vec<u8>>>);
    impl Write for Sink {
        fn write(&mut self, b: &[u8]) -> std::io::Result<usize> {
            self.0.lock().unwrap().extend_from_slice(b);
            Ok(b.len())
        }
        fn flush(&mut self) -> std::io::Result<()> {
            Ok(())
        }
    }

    /// Manda estas peticiones y devuelve las respuestas por id.
    fn ask(root: &str, lines: &[Value]) -> HashMap<u64, (Value, Vec<u8>)> {
        replies(root, lines, Duration::ZERO).into_iter().filter_map(|(head, data)| Some((head["id"].as_u64()?, (head, data)))).collect()
    }

    /// Cierra stdin un rato después de la última petición.
    struct Late(Duration);
    impl std::io::Read for Late {
        fn read(&mut self, _: &mut [u8]) -> std::io::Result<usize> {
            thread::sleep(std::mem::take(&mut self.0));
            Ok(0)
        }
    }

    /// Lo mismo, con todo lo que escribe y en su orden.
    fn replies(root: &str, lines: &[Value], linger: Duration) -> Vec<(Value, Vec<u8>)> {
        let sink = Sink::default();
        let input: String = lines.iter().map(|l| format!("{l}\n")).collect();
        let input = std::io::Read::chain(std::io::Cursor::new(input.into_bytes()), std::io::BufReader::new(Late(linger)));
        serve(root, input, sink.clone()).unwrap();
        let out = std::mem::take(&mut *sink.0.lock().unwrap());
        let (mut all, mut rest) = (Vec::new(), &out[..]);
        while !rest.is_empty() {
            let end = rest.iter().position(|b| *b == b'\n').unwrap();
            let head: Value = serde_json::from_slice(&rest[..end]).unwrap();
            let n = head["bytes"].as_u64().unwrap() as usize;
            all.push((head, rest[end + 1..end + 1 + n].to_vec()));
            rest = &rest[end + 1 + n..];
        }
        all
    }

    fn layout(draws: Value, streams: Value) -> Value {
        json!({ "scene": { "width": 64, "height": 32, "fps": 30, "background": "#102030", "texts": [] }, "streams": streams, "audio": null, "frames": [{ "draws": draws }] })
    }

    fn square(color: [f32; 4]) -> Value {
        json!({ "kind": "shape", "quad": [0, 0, 16, 16], "rect": [0, 0, 16, 16], "radius": 0, "softness": 0.001, "color": color, "opacity": 1 })
    }

    fn pixel(data: &[u8], w: usize, x: usize, y: usize) -> [u8; 4] {
        data[(y * w + x) * 4..][..4].try_into().unwrap()
    }

    #[test]
    #[ignore = "necesita una GPU NVIDIA"]
    fn da_el_lienzo_exacto_reducido_o_en_png_y_sigue_tras_un_error() {
        let red = square([1.0, 0.0, 0.0, 1.0]);
        let lost = json!({ "kind": "image", "id": "no", "quad": [0, 0, 8, 8], "radius": 0, "opacity": 1 });
        let mut broken = layout(json!([lost]), json!([]));
        broken["images"] = json!([{ "id": "no", "file": "no-existe.png" }]);
        // Un vídeo que no está entre los del fotograma, a medio pintar una capa; y un lienzo que no cabe en una textura.
        let stray = json!({ "kind": "video", "source": "no", "quad": [0, 0, 8, 8], "rect": [0, 0, 8, 8], "radius": 0, "softness": 1, "opacity": 1 });
        let half_way = json!({ "kind": "group", "opacity": 0.5, "draws": [red, stray] });
        let mut huge = layout(json!([red]), json!([]));
        huge["scene"]["width"] = json!(1 << 20);
        let r = ask("/tmp", &[
            json!({ "id": 1, "layout": layout(json!([red]), json!([])) }),
            json!({ "id": 2, "layout": layout(json!([red]), json!([])), "divide": 2 }),
            json!({ "id": 3, "layout": broken }),
            json!({ "id": 4, "layout": layout(json!([half_way]), json!([])) }),
            json!({ "id": 5, "nada": true }),
            json!({ "id": 6, "layout": 7 }),
            json!({ "id": 7, "layout": layout(json!([red]), json!([])), "png": true }),
            json!({ "id": 8, "layout": huge }),
            json!({ "id": 9, "layout": layout(json!([red]), json!([])) }),
        ]);
        let (head, data) = &r[&1];
        assert_eq!((head["width"].as_u64(), head["height"].as_u64(), data.len()), (Some(64), Some(32), 64 * 32 * 4));
        assert_eq!((pixel(data, 64, 4, 4), pixel(data, 64, 40, 20)), ([255, 0, 0, 255], [16, 32, 48, 255]));
        let (head, half) = &r[&2];
        assert_eq!((head["width"].as_u64(), half.len()), (Some(32), 32 * 16 * 4));
        assert_eq!((pixel(half, 32, 2, 2), pixel(half, 32, 20, 10)), ([255, 0, 0, 255], [16, 32, 48, 255]));
        let error = |id: u64| r[&id].0["error"].as_str().unwrap().to_string();
        assert!(error(3).contains("no-existe.png"), "{}", error(3));
        assert!([4, 8].iter().all(|&id| error(id).contains("the engine failed on this frame")), "{} {}", error(4), error(8));
        assert!(error(5).contains("nothing to do") && error(6).contains("invalid request"));
        let mut png = png::Decoder::new(std::io::Cursor::new(&r[&7].1)).read_info().unwrap();
        let mut rgb = vec![0; png.output_buffer_size().unwrap()];
        png.next_frame(&mut rgb).unwrap();
        assert!(rgb.chunks(3).zip(data.chunks(4)).all(|(a, b)| a == &b[..3]));
        assert!(&r[&9].1 == data, "tras un lienzo imposible");
    }

    #[test]
    #[ignore = "necesita una GPU NVIDIA"]
    fn los_pixeles_de_un_lienzo_se_quedan_en_su_archivo_y_valen_para_otra_vez() {
        let dir = std::env::temp_dir().join(format!("fullgpu-serve-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let shown = |id: &str, file: &str| {
            let mut l = layout(json!([{ "kind": "image", "id": id, "quad": [0, 0, 16, 16], "radius": 0, "opacity": 1 }]), json!([]));
            l["images"] = json!([{ "id": id, "file": dir.join(file), "raw": { "width": 1, "height": 1, "premultiplied": true } }]);
            l
        };
        std::fs::write(dir.join("a"), [0, 255, 0, 255]).unwrap();
        std::fs::write(dir.join("b"), [0, 0, 255, 255]).unwrap();
        let r = ask("/tmp", &[("a", "a"), ("b", "b"), ("a", "a"), ("c", "ya-no"), ("d", "a")].iter().enumerate().map(|(i, (id, f))| json!({ "id": i + 1, "layout": shown(id, f) })).collect::<Vec<_>>());
        let color = |id: u64| pixel(&r[&id].1, 64, 4, 4);
        assert_eq!([color(1), color(2), color(3), color(5)], [[0, 255, 0, 255], [0, 0, 255, 255], [0, 255, 0, 255], [0, 255, 0, 255]]);
        assert!(r[&4].0["error"].as_str().unwrap().contains("ya-no"));
        assert!(dir.join("a").exists() && dir.join("b").exists());
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn si_quien_pide_muere_de_golpe_se_borran_sus_pixeles() {
        let left = |name: &str, last: Option<&str>| {
            let dir = std::env::temp_dir().join(format!("{name}{}-x", std::process::id()));
            std::fs::create_dir_all(dir.join("0")).unwrap();
            std::fs::write(dir.join("0/bmp0"), [0]).unwrap();
            let lines = [Some(json!({ "litter": dir }).to_string()), last.map(String::from)];
            let input = lines.into_iter().flatten().map(|l| l + "\n").collect::<String>();
            read(std::io::Cursor::new(input), "/tmp", Rasters::new(8192, BUDGET), &AtomicU64::new(0), &channel().0, &channel().0);
            let there = dir.exists();
            let _ = std::fs::remove_dir_all(dir);
            there
        };
        assert!(!left("fullgpu-bitmaps-", None));
        assert!(left("fullgpu-bitmaps-", Some(r#"{"litter":""}"#)), "se ha despedido: la borra él");
        assert!(left("otra-cosa-", None), "solo las de los lienzos");
    }

    #[test]
    #[ignore = "necesita una GPU NVIDIA"]
    fn lo_transparente_sale_igual_que_en_still() {
        // Capas a medias sobre un fondo sin pintar: con un lienzo de 8 bits los colores cambiarían en uno o dos niveles.
        let faint = json!([square([0.9, 0.31, 0.17, 0.13]), square([0.2, 0.77, 0.53, 0.37])]);
        let mut l = layout(faint, json!([]));
        l["scene"]["background"] = json!("#00000000");
        let r = ask("/tmp", &[json!({ "id": 1, "layout": l }), json!({ "id": 2, "layout": l, "divide": 2 })]);
        let Layout { frames, .. } = serde_json::from_value(l).unwrap();
        let mut comp = Compositor::open().unwrap();
        comp.output(Pixels::Rgba, Color::default());
        comp.resize(64, 32, "#00000000");
        comp.render(&frames[0].draws, 0);
        let whole = &r[&1].1;
        assert!(whole == &comp.read(0).unwrap());
        assert_eq!(pixel(whole, 64, 40, 20), [0; 4]);
        assert_eq!(pixel(whole, 64, 4, 4), pixel(&r[&2].1, 32, 2, 2), "reducido, el mismo color");
    }

    #[test]
    #[ignore = "necesita una GPU NVIDIA"]
    fn una_fuente_del_proyecto_vale_desde_el_fotograma_que_la_trae() {
        let mut db = cosmic_text::fontdb::Database::new();
        db.load_system_fonts();
        let dir = std::env::temp_dir().join("fullgpu-serve-fonts");
        std::fs::create_dir_all(&dir).unwrap();
        // Una que no sea la que sustituye a las que faltan: la de ancho fijo.
        let mono = db.faces().find(|f| f.monospaced && f.weight.0 == 400).expect("una fuente monoespaciada").id;
        db.with_face_data(mono, |d, _| std::fs::write(dir.join("mono.ttf"), d).unwrap());
        std::fs::write(dir.join("mal.ttf"), "hola").unwrap();
        let with = |id: &str, fonts: Value| {
            let mut l = layout(json!([{ "kind": "text", "id": id, "cx": 32, "cy": 16, "opacity": 1 }]), json!([]));
            l["scene"]["texts"] = json!([{ "id": id, "text": "mil", "font": "De Este Proyecto", "fontSize": 20, "color": "#ffffff" }]);
            l["fonts"] = fonts;
            l
        };
        let font = |file: &str| json!([{ "family": "De Este Proyecto", "file": file, "weight": 400 }]);
        let root = dir.to_str().unwrap();
        // Aparte: los textos se pintan en otro hilo, y si no este podría encontrarse ya la fuente.
        let mut r = ask(root, &[json!({ "id": 1, "layout": with("a", json!([])) })]);
        r.extend(ask(root, &[json!({ "id": 2, "layout": with("b", font("mal.ttf")) }), json!({ "id": 3, "layout": with("c", font("mono.ttf")) })]));
        assert!(r[&2].0["error"].as_str().unwrap().contains("not a font"), "{}", r[&2].0);
        assert_eq!((r[&1].1.len(), r[&3].1.len()), (64 * 32 * 4, 64 * 32 * 4), "{} {}", r[&1].0, r[&3].0);
        assert!(r[&1].1 != r[&3].1, "con la fuente que falta y con la del proyecto sale lo mismo");
    }

    #[test]
    #[ignore = "necesita una GPU NVIDIA"]
    fn lo_cancelado_no_se_pinta() {
        let one = |id: u64| json!({ "id": id, "layout": layout(json!([]), json!([])) });
        let r = ask("/tmp", &[json!({ "cancel": 3 }), one(1), one(2), one(3)]);
        assert_eq!([1, 2, 3].map(|id| r[&id].0["cancelled"] == json!(true)), [true, true, false]);
    }

    #[test]
    #[ignore = "necesita una GPU NVIDIA y media/ (tools/make-sample-media.sh)"]
    fn un_video_da_lo_mismo_buscando_que_reproduciendo() {
        let root = concat!(env!("CARGO_MANIFEST_DIR"), "/../media");
        let video = json!({ "kind": "video", "source": "v", "quad": [0, 0, 64, 32], "rect": [0, 0, 64, 32], "radius": 0, "softness": 0.001, "opacity": 1 });
        let at = |id: u64, name: &str, sec: f64, live: bool| {
            let mut v = video.clone();
            v["source"] = json!(name);
            let stream = json!({ "id": name, "file": "phone.mp4", "srcStartSec": sec, "rate": 1, "from": 0, "frames": 60, "w": 64, "h": 138 });
            json!({ "id": id, "live": live, "layout": layout(json!([v]), json!([stream])) })
        };
        let f = |n: u32| 3.0 + n as f64 / 30.0;
        let r = ask(root, &[
            at(1, "a", f(0), true),
            at(2, "a", f(1), true),
            at(3, "a", f(20), true), // salta hacia delante sin volver a abrir
            at(4, "a", f(20), false),
            at(5, "b", f(1), false),
            at(6, "c", f(20), false),
            at(7, "a", f(1), false), // hacia atrás
            at(8, "d", 500.0, false), // más allá del final: se queda en el último
            at(9, "e", 130.0 - 1.0 / 30.0, false),
        ]);
        let same = |a: u64, b: u64| r[&a].1 == r[&b].1;
        assert!(r.values().all(|(h, _)| h["error"].is_null()), "{:?}", r.values().map(|(h, _)| h).collect::<Vec<_>>());
        assert!(!same(1, 2) && !same(2, 3), "el vídeo avanza");
        assert!(same(3, 4) && same(2, 5) && same(3, 6) && same(2, 7));
        assert!(same(8, 9), "tras el final se queda en el último fotograma");
    }

    #[test]
    #[ignore = "necesita una GPU NVIDIA y ffmpeg"]
    fn la_camara_lenta_suave_da_lo_mismo_buscando_que_reproduciendo() {
        let root = concat!(env!("CARGO_MANIFEST_DIR"), "/target");
        let line = format!("-v error -y -f lavfi -i testsrc2=s=128x64:r=30:d=2 -pix_fmt yuv420p {root}/test-vista-lenta.mp4");
        ffmpeg::run(&line.split(' ').map(String::from).collect::<Vec<_>>(), &Default::default()).unwrap();
        // El fotograma `n` de un plano a un cuarto de su velocidad que empieza en 1 s; `ramp`: dicho por momentos.
        let at = |id: u64, name: &str, n: usize, more: Value| {
            let video = json!({ "kind": "video", "source": name, "quad": [0, 0, 64, 32], "rect": [0, 0, 64, 32], "radius": 0, "softness": 0.001, "opacity": 1 });
            let sec = 1.0 + n as f64 / 120.0;
            let mut stream = json!({ "id": name, "file": "test-vista-lenta.mp4", "srcStartSec": sec, "rate": 0.25, "from": 0, "frames": 60, "w": 64, "h": 32, "smooth": more["smooth"] != json!(false) });
            if more["ramp"] == json!(true) {
                (stream["times"], stream["rate"]) = (json!([sec]), json!(1));
            }
            json!({ "id": id, "live": more["live"], "scrub": more["scrub"], "layout": layout(json!([video]), json!([stream])) })
        };
        let live = json!({ "live": true, "scrub": false });
        let mut lines: Vec<Value> = (0..12).map(|n| at(n as u64 + 1, "a", n, live.clone())).collect();
        let still = json!({ "live": false, "scrub": false });
        lines.extend([
            at(21, "b", 5, still.clone()),
            at(22, "a", 5, still.clone()), // hacia atrás
            at(23, "c", 5, json!({ "live": false, "scrub": false, "ramp": true })),
            at(24, "d", 5, json!({ "live": false, "scrub": true })),
            at(25, "e", 4, json!({ "live": false, "scrub": false, "smooth": false })),
            at(26, "a", 400, still.clone()), // después del final
            at(27, "f", 118, still),
        ]);
        let r = ask(root, &lines);
        assert!(r.values().all(|(h, _)| h["error"].is_null()), "{:?}", r.values().map(|(h, _)| h).collect::<Vec<_>>());
        let same = |a: u64, b: u64| r[&a].1 == r[&b].1;
        assert!((1..12).all(|id| !same(id, id + 1)), "no se repite ni un fotograma");
        assert!(same(6, 21) && same(6, 22) && same(6, 23));
        assert!(!same(24, 6), "arrastrando el cursor, el fotograma que ya hay");
        assert!(same(26, 27), "tras el final se queda en el último fotograma");
        let far = r[&5].1.iter().zip(&r[&25].1).map(|(a, b)| a.abs_diff(*b)).max().unwrap();
        assert!(far <= 2, "los de la fuente salen como siempre: {far}");
    }

    #[test]
    #[ignore = "necesita una GPU NVIDIA y ffmpeg"]
    fn cuenta_los_avisos_de_cada_archivo_una_vez_hasta_que_cambia() {
        let root = concat!(env!("CARGO_MANIFEST_DIR"), "/target");
        let make = |name: &str, args: &str| {
            let path = format!("{root}/{name}");
            let line = format!("-v error -y -f lavfi -i testsrc2=s=128x64:r=30:d=2 {args}");
            ffmpeg::run(&line.split(' ').map(String::from).chain([path.clone()]).collect::<Vec<_>>(), &Default::default()).unwrap();
            path
        };
        make("test-aviso.mov", "-c:v prores_ks");
        // Cortado: el índice va delante y faltan los últimos fotogramas.
        let cut = make("test-aviso-corto.mp4", "-pix_fmt yuv420p -g 5 -movflags +faststart");
        let bytes = std::fs::read(&cut).unwrap();
        std::fs::write(&cut, &bytes[..bytes.len() * 6 / 10]).unwrap();
        // Estropeado por el medio.
        let hurt = make("test-aviso-roto.ts", "-pix_fmt yuv420p");
        let mut bytes = std::fs::read(&hurt).unwrap();
        let half = bytes.len() / 2;
        bytes[half..half + 9000].iter_mut().step_by(7).for_each(|b| *b ^= 0x5a);
        std::fs::write(&hurt, bytes).unwrap();

        let play = |name: &str| -> Vec<Value> {
            (0..60)
                .map(|n| {
                    let video = json!({ "kind": "video", "source": name, "quad": [0, 0, 64, 32], "rect": [0, 0, 64, 32], "radius": 0, "softness": 0.001, "opacity": 1 });
                    let stream = json!({ "id": name, "file": name, "srcStartSec": n as f64 / 30.0, "rate": 1, "from": 0, "frames": 60 - n, "w": 64, "h": 32 });
                    json!({ "id": n + 1, "live": true, "layout": layout(json!([video]), json!([stream])) })
                })
                .collect()
        };
        let told = |lines: &[Value]| -> Vec<(String, String)> {
            let text = |v: &Value| v.as_str().unwrap().to_string();
            let all = replies(root, lines, Duration::from_millis(500)); // por una tubería, el final se sabe al acabar ffmpeg
            assert!(all.iter().all(|(h, _)| h["error"].is_null()), "{all:?}");
            all.iter().filter(|(h, _)| h["id"].is_null()).map(|(h, _)| (text(&h["about"]), text(&h["warning"]))).collect()
        };
        let slow = [("test-aviso.mov".to_string(), "test-aviso.mov (prores yuv422p10le) is decoded on the CPU, which is slower: the GPU cannot decode it".to_string())];
        assert_eq!(told(&play("test-aviso.mov")), slow);
        assert_eq!(told(&play("test-aviso.mov")), [], "ya se ha dicho");
        std::fs::File::options().write(true).open(format!("{root}/test-aviso.mov")).unwrap().set_modified(SystemTime::now() + Duration::from_secs(9)).unwrap();
        assert_eq!(told(&play("test-aviso.mov")), slow, "es otro archivo");
        for (name, what) in [("test-aviso-corto.mp4", "is cut short"), ("test-aviso-roto.ts", "is damaged")] {
            let said = told(&play(name));
            assert!(said.iter().any(|(about, m)| about == name && m.contains(what)), "{said:?}");
        }
    }

    #[test]
    #[ignore = "necesita una GPU NVIDIA y ffmpeg"]
    fn sigue_a_uno_de_todo_el_color_que_cambia_de_velocidad() {
        let root = concat!(env!("CARGO_MANIFEST_DIR"), "/target");
        // El brillo dice el fotograma, y las columnas son de dos azules.
        for (name, codec) in [("test-serve-444.mp4", "-c:v libx265 -x265-params lossless=1:log-level=error"), ("test-serve-444.mkv", "-c:v ffv1")] {
            let film = "nullsrc=s=256x160:r=25:d=1.2,format=yuv444p,geq=lum=60+4*N:cb='if(mod(X,2),108,148)':cr=128";
            let line = format!("-v error -y -f lavfi -i {film} -pix_fmt yuv444p {codec} {root}/{name}");
            ffmpeg::run(&line.split(' ').map(String::from).collect::<Vec<_>>(), &Default::default()).unwrap();
            let times = [0.0, 0.03, 0.05, 0.1, 0.2, 0.41, 0.41, 0.9, 0.5, 0.1];
            let lines: Vec<Value> = times
                .iter()
                .enumerate()
                .map(|(n, t)| {
                    let video = json!({ "kind": "video", "source": "r", "quad": [-60, 0, 256, 160], "rect": [-60, 0, 256, 160], "radius": 0, "softness": 0.001, "opacity": 1 });
                    let stream = json!({ "id": "r", "file": name, "srcStartSec": 0, "rate": 1, "from": 0, "frames": 1, "w": 256, "h": 160, "times": [t] });
                    json!({ "id": n + 1, "live": n % 2 == 0, "layout": layout(json!([video]), json!([stream])) })
                })
                .collect();
            let r = ask(root, &lines);
            for (n, t) in times.iter().enumerate() {
                let (head, data) = &r[&(n as u64 + 1)];
                assert!(head["error"].is_null(), "{head}");
                let two = [20, 21].map(|x| pixel(data, 64, x, 16).map(i32::from));
                // BT.709: el rojo y el verde dicen el brillo, y el azul sube o baja con la columna.
                let index = ((two[0][0] as f32 / 1.1644 + 16.0 - 60.0) / 4.0).round() as i32;
                assert_eq!(index, (t * 25.0 + 1e-4) as i32, "{name} en {t}: {two:?}");
                assert!(two[0][2] - two[1][2] > 60, "{name} en {t}: {two:?}");
            }
        }
    }

    #[test]
    #[ignore = "necesita una GPU NVIDIA y ffmpeg"]
    fn un_video_demasiado_pequeno_para_nvdec_no_se_queda_en_el_final() {
        let root = concat!(env!("CARGO_MANIFEST_DIR"), "/target");
        let gray = "color=c=black:s=16x16:r=30:d=2,format=yuv420p,geq=lum='30+N*3':cb=128:cr=128";
        ffmpeg::run(&ffmpeg::strings(&["-v", "error", "-y", "-f", "lavfi", "-i", gray, &format!("{root}/test-diminuto.mp4")]), &Default::default()).unwrap();
        let at = |id: u64, sec: f64| {
            let video = json!({ "kind": "video", "source": format!("v{id}"), "quad": [0, 0, 64, 32], "rect": [0, 0, 64, 32], "radius": 0, "softness": 0.001, "opacity": 1 });
            let stream = json!({ "id": format!("v{id}"), "file": "test-diminuto.mp4", "srcStartSec": sec, "rate": 1, "from": 0, "frames": 60, "w": 16, "h": 16 });
            json!({ "id": id, "layout": layout(json!([video]), json!([stream])) })
        };
        let r = ask(root, &[at(1, 0.0), at(2, 1.0), at(3, 1.96), at(4, 9.0)]);
        let level = |id: u64| pixel(&r[&id].1, 64, 32, 16)[0] as i32;
        assert!(level(1) + 60 < level(2) && level(2) + 60 < level(3), "{} {} {}", level(1), level(2), level(3));
        assert!((level(3) - level(4)).abs() < 5, "tras el final se queda en el último");
    }

    #[test]
    #[ignore = "necesita una GPU NVIDIA y ffmpeg"]
    fn mezcla_un_tramo_del_sonido() {
        let root = concat!(env!("CARGO_MANIFEST_DIR"), "/target");
        ffmpeg::run(&ffmpeg::strings(&["-v", "error", "-y", "-f", "lavfi", "-i", "aevalsrc=0.5:s=48000:d=3", "-ac", "1", &format!("{root}/test-serve.wav")]), &Default::default()).unwrap();
        let audio = json!({ "file": "test-serve.wav", "clips": [{ "fromSec": 1, "srcStartSec": 0, "durationSec": 1, "volume": 0.5 }] });
        let r = ask(root, &[json!({ "id": 1, "audio": audio, "start": 24000, "samples": 48000 })]);
        let pcm: Vec<f32> = r[&1].1.chunks_exact(4).map(bytemuck::pod_read_unaligned).collect();
        assert_eq!((pcm.len(), pcm[2 * 23990], pcm[2 * 24010 + 1]), (96000, 0.0, 0.25));
    }
}
