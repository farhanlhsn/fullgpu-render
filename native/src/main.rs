//! Motor nativo: NVDEC (ffmpeg, un proceso por plano) -> wgpu (shader compartido con el navegador) -> NVENC (ffmpeg),
//! con el audio mezclado aparte (audio.rs) y unido al final sin recodificar.
//! Uso: fullgpu-render <layout.json> <carpeta raíz de medios> <salida.mp4>
//!      fullgpu-render --stream    (el layout por stdin, línea a línea, mientras se calcula: ver feed.rs)
//!      fullgpu-render --serve <carpeta raíz de medios>   (fotogramas sueltos bajo demanda, para la vista previa: ver serve.rs)
//!      fullgpu-render --audio     (como --stream, pero solo saca el sonido y no abre la GPU)
//!      fullgpu-render --scenes <vídeo>   (dónde cambia de escena: ver scenes.rs)
//!      fullgpu-render --motion <vídeo>   (cómo se mueve su cámara: ver motion.rs)
//!      fullgpu-render --subjects <vídeo> <caras.onnx> <cosas.onnx>   (quién sale y dónde: ver subjects.rs)
//!      fullgpu-render --track <vídeo> <qué>   (por dónde va algo que se mueve: ver track.rs)
//!      fullgpu-render --measure   (mide textos para el layout: una línea JSON por texto)
//! Imprime en stdout un JSON con las métricas.

mod audio;
mod crash;
mod cube;
mod develop;
mod dsp;
mod emoji;
mod export;
mod feed;
mod ffmpeg;
mod fontconfig;
mod fonts;
mod gpu;
mod layout;
mod matrix;
mod moments;
mod motion;
mod net;
mod p3;
mod paint;
mod patch;
mod picture;
mod pixels;
mod probe;
mod rasters;
mod scenes;
mod serve;
mod sharp;
mod skim;
mod smooth;
mod source;
mod subjects;
mod svg;
mod text;
mod track;
mod warn;
#[cfg(feature = "zerocopy")]
mod zerocopy;

use std::io::BufRead;
use std::sync::mpsc::{sync_channel, Receiver};
use std::thread;
use std::time::{Duration, Instant};

use export::{Export, Temps};
use feed::{Cancel, Feed};
use layout::Stream;

/// Lo que entiende este motor, para que el SDK no use uno más viejo que él. Sube, aquí y en sdk/engine.mjs, cuando el SDK empieza a usar
/// algo nuevo de él: otro modo, otro campo del layout.
const SPEAKS: u32 = 1;

fn main() -> anyhow::Result<()> {
    crash::install();
    let args: Vec<String> = std::env::args().collect();
    match args.get(1).map(String::as_str) {
        Some("--measure") => Ok(text::serve_measure(&mut text::TextRasterizer::new(), std::io::stdin().lock(), std::io::stdout().lock())?),
        Some("--version") => Ok(println!("{}", serde_json::json!({ "version": env!("CARGO_PKG_VERSION"), "speaks": SPEAKS }))),
        Some("--stream") => cancellable(stream()),
        Some("--audio") => cancellable(audio_only()),
        Some("--serve") if args.len() == 3 => serve::serve(&args[2], std::io::BufReader::new(std::io::stdin()), std::io::stdout()),
        Some("--scenes") if args.len() == 3 => scenes::serve(&args[2], std::io::stdout()),
        Some("--motion") if args.len() == 3 => motion::serve(&args[2], std::io::stdout()),
        Some("--track") if args.len() == 4 => track::serve(&args[2], &args[3], std::io::stdout()),
        Some("--subjects") if args.len() == 5 => subjects::serve(&args[2], &args[3], &args[4], std::io::stdout()),
        _ => {
            anyhow::ensure!(args.len() == 4, "usage: fullgpu-render <layout.json> <media root> <out.mp4>
       fullgpu-render --stream   (layout as JSON lines on stdin)
       fullgpu-render --serve <media root>  (requests as JSON lines on stdin)
       fullgpu-render --scenes <video>
       fullgpu-render --motion <video>
       fullgpu-render --subjects <video> <faces.onnx> <things.onnx>
       fullgpu-render --measure  (TextSpec JSON lines on stdin)
       fullgpu-render --version");
            let t = Instant::now();
            let mut layout = layout::Layout::parse(&std::fs::read_to_string(&args[1])?)?;
            let export = std::mem::take(&mut layout.output);
            let mut comp = open_gpu()?;
            comp.output(export.pixels, export.color);
            layout.scene.hdr = export.color.hdr();
            comp.scale = layout.scene.scale;
            comp.resize(layout.scene.width, layout.scene.height, &layout.scene.background);
            let feed = Feed::whole(layout, &args[2], comp.max_side(), rasters::BUDGET);
            render(comp, feed, &export, &args[3], t)
        }
    }
}

/// Quien lo ha cancelado ya cuenta por qué.
fn cancellable(done: anyhow::Result<()>) -> anyhow::Result<()> {
    match done {
        Err(e) if e.is::<feed::Aborted>() => std::process::exit(1),
        other => other,
    }
}

/// Primera línea de stdin.
fn read_header(input: &mut impl BufRead) -> anyhow::Result<feed::Header> {
    let mut first = String::new();
    input.read_line(&mut first)?;
    match serde_json::from_str(&first) {
        Ok(h) => Ok(h),
        Err(_) if first.is_empty() || first.contains("\"abort\"") => Err(feed::Aborted.into()),
        Err(e) => anyhow::bail!("invalid layout header: {e}"),
    }
}

/// Mezcla el sonido de un layout que llega por stdin, sin pintar nada.
fn audio_only() -> anyhow::Result<()> {
    let t = Instant::now();
    let mut input = std::io::BufReader::new(std::io::stdin());
    let header = read_header(&mut input)?;
    let (export, cancel) = (&header.output, Cancel::default());
    let temps = Temps::new(&header.out, export)?;
    let audio = feed::read_audio(input, header.attended, &cancel)?;
    let mixed = audio::mix(&header.root, audio.as_ref(), &temps.part, &export.audio, &export.metadata_args(), &cancel)?;
    anyhow::ensure!(mixed.audible, "the composition has no sound");
    export.finish(&temps, &header.out, true, &cancel)?;
    println!("{}", serde_json::json!({ "audioClips": audio.map_or(0, |a| a.clips.len()), "loudness": mixed.loudness, "renderMs": t.elapsed().as_secs_f64() * 1000.0, "warnings": warn::all() }));
    Ok(())
}

/// El layout llega por stdin mientras se calcula. La GPU y las fuentes se preparan antes de saber nada de él.
fn stream() -> anyhow::Result<()> {
    let t = Instant::now();
    thread::spawn(text::TextRasterizer::new);
    let mut comp = open_gpu()?;
    let mut input = std::io::BufReader::new(std::io::stdin());
    let mut header = read_header(&mut input)?;
    let export = std::mem::take(&mut header.output);
    comp.output(export.pixels, export.color);
    header.scene.hdr = export.color.hdr();
    comp.scale = header.scene.scale;
    comp.resize(header.scene.width, header.scene.height, &header.scene.background);
    let out = header.out.clone();
    let feed = Feed::lines(input, header, comp.max_side(), rasters::BUDGET);
    render(comp, feed, &export, &out, t)
}

fn open_gpu() -> anyhow::Result<gpu::Compositor> {
    let comp = gpu::Compositor::open()?;
    eprintln!("wgpu adapter: {} ({:?}, vendor {:#06x})", comp.adapter.name, comp.adapter.backend, comp.adapter.vendor);
    Ok(comp)
}

/// Renderiza en archivos temporales junto a `out`, que solo aparece (o cambia) si todo sale bien.
fn render(mut comp: gpu::Compositor, mut feed: Feed, export: &Export, out: &str, started: Instant) -> anyhow::Result<()> {
    let temps = Temps::new(out, export)?;
    let init_ms = started.elapsed().as_secs_f64() * 1000.0;
    let t0 = Instant::now();
    let zero_copy = std::env::var("FULLGPU_ZEROCOPY").map_or(true, |v| v != "0");
    // El audio se mezcla en paralelo; el vídeo va a su codificador y al final se unen sin recodificar.
    let (root, audio, voice, sound, cancel) = (feed.root.clone(), feed.take_audio(), temps.voice.clone(), export.audio.clone(), feed.cancel.clone());
    let stop = cancel.clone();
    let mixer = thread::spawn(move || -> anyhow::Result<(audio::Mixed, usize)> {
        let a = audio();
        if stop.is_set() {
            return Ok(Default::default());
        }
        Ok((audio::mix(&root, a.as_ref(), &voice, &sound, &[], &stop)?, a.map_or(0, |a| a.clips.len())))
    });
    let painted = render_video(&mut comp, &mut feed, export, &temps, zero_copy);
    if painted.is_err() {
        cancel.set(); // nadie va a usar el sonido, pero hay que esperar a que suelte su archivo
    }
    let mixed = mixer.join().expect("hilo de audio");
    let (stats, (mixed, clips)) = (painted?, mixed?);
    export.finish(&temps, out, mixed.audible, &cancel)?;
    let render_s = t0.elapsed().as_secs_f64();

    println!(
        "{}",
        serde_json::json!({
            "variant": "b-native-rust-wgpu-nvdec-nvenc",
            "adapter": { "name": comp.adapter.name, "backend": format!("{:?}", comp.adapter.backend), "vendor": comp.adapter.vendor },
            "frames": feed.frames,
            "streams": feed.shots,
            "maxConcurrentStreams": stats.max_active,
            "texts": feed.texts(),
            "audioClips": clips,
            "loudness": mixed.loudness,
            "initMs": init_ms,
            "renderMs": render_s * 1000.0,
            "fps": feed.frames as f64 / render_s,
            "zeroCopy": stats.zero_copy,
            "layoutWaitMs": feed.wait.as_secs_f64() * 1000.0,
            "decodeWaitMs": stats.decode_wait.as_secs_f64() * 1000.0,
            "encodeWaitMs": stats.encode_wait.as_secs_f64() * 1000.0,
            "warnings": warn::all(),
        })
    );
    Ok(())
}

/// Lo que se mide de la fase de vídeo.
#[derive(Default)]
pub struct Stats {
    pub zero_copy: bool,
    pub max_active: usize,
    pub decode_wait: Duration,
    pub encode_wait: Duration,
}

/// Renderiza los fotogramas (sin sonido) en sus temporales: por la GPU de punta a punta si se puede y si no por tuberías de ffmpeg.
fn render_video(comp: &mut gpu::Compositor, feed: &mut Feed, export: &Export, temps: &Temps, zero_copy: bool) -> anyhow::Result<Stats> {
    #[cfg(feature = "zerocopy")]
    if zero_copy && zerocopy::Session::suits(export) {
        match zerocopy::Session::open(comp, &feed.scene, export, &temps.video) {
            Ok(session) => return session.render(comp, feed),
            Err(e) => eprintln!("zero-copy unavailable, using ffmpeg pipes: {e:#}"),
        }
    }
    let _ = zero_copy;
    render_pipes(comp, feed, export, temps)
}

fn render_pipes(comp: &mut gpu::Compositor, feed: &mut Feed, export: &Export, temps: &Temps) -> anyhow::Result<Stats> {
    let fps = feed.scene.fps;
    let eargs = export.encode_args(feed.scene.width, feed.scene.height, fps, temps);
    let cancel = feed.cancel.clone();
    let (to_enc, enc_rx) = sync_channel::<Vec<u8>>(4);
    let writer = thread::spawn(move || -> anyhow::Result<()> {
        let mut enc = ffmpeg::Encoder::spawn(&eargs)?;
        for frame in enc_rx {
            enc.write(&frame)?;
        }
        enc.finish(&cancel)
    });
    let mut active: Vec<(Stream, Receiver<moments::Shown<Vec<u8>>>)> = Vec::new();
    let mut max_active = 0;

    let (mut decode_wait, mut encode_wait) = (Duration::ZERO, Duration::ZERO);
    // En un cierre para que cualquier error pase también por el join de abajo: el ffmpeg que codifica tiene que acabar.
    let mut paint = || -> anyhow::Result<()> {
        let mut send = |frame: Vec<u8>| -> anyhow::Result<()> {
            let t = Instant::now();
            to_enc.send(frame)?;
            encode_wait += t.elapsed();
            Ok(())
        };
        while let Some(step) = feed.next()? {
            let f = feed.frames - 1;
            // Lanza los planos que empiezan pronto: un ffmpeg con NVDEC por plano, leído en su propio hilo.
            for s in feed.starting(f) {
                comp.add_stream(&s, fps);
                let (stream, path) = (s.clone(), ffmpeg::media_path(&feed.root, &s.file));
                let (tx, rx) = sync_channel(4);
                thread::spawn(move || ffmpeg::play(&path, &stream, fps, |frame| tx.send(frame).is_ok()));
                active.push((s, rx));
            }
            // Libera los planos terminados (cierra su ffmpeg al soltar el receptor).
            active.retain(|(s, _)| {
                let alive = f < s.from + s.frames;
                if !alive {
                    comp.remove_source(&s.id);
                }
                alive
            });
            max_active = max_active.max(active.len());
            feed.load(comp, &step)?;
            for (s, rx) in active.iter().filter(|(s, _)| f >= s.from) {
                let t = Instant::now();
                // Si un plano da menos fotogramas de los previstos, se queda en el último.
                if let Ok(turn) = rx.recv() {
                    let turn = turn?;
                    turn.fresh.iter().for_each(|(lane, frame)| comp.upload(&comp.lane(&s.id, *lane), frame));
                    comp.aim(&s.id, turn.lane, turn.show);
                }
                decode_wait += t.elapsed();
            }
            let slot = f % gpu::RING;
            if f >= gpu::RING {
                send(comp.read(slot)?)?;
            }
            comp.render(&step.frame.draws, slot);
        }
        for i in feed.frames.saturating_sub(gpu::RING)..feed.frames {
            send(comp.read(i % gpu::RING)?)?;
        }
        Ok(())
    };
    let painted = paint();
    drop(to_enc);
    let written = writer.join().expect("hilo NVENC");
    // Si falla NVENC, este es el error de origen; pero un layout a medias manda sobre lo que diga ffmpeg al cerrarse.
    if let Err(e) = painted {
        return Err(written.err().filter(|_| !e.is::<feed::Aborted>()).unwrap_or(e));
    }
    written?;
    Ok(Stats { zero_copy: false, max_active, decode_wait, encode_wait })
}
