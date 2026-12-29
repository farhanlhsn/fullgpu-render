//! Motor nativo: NVDEC (ffmpeg, un proceso por plano) -> wgpu (shader compartido con el navegador) -> NVENC (ffmpeg),
//! con el audio mezclado aparte (audio.rs) y unido al final sin recodificar.
//! Uso: fullgpu-render <layout.json> <carpeta raíz de medios> <salida.mp4>
//!      fullgpu-render --stream    (el layout por stdin, línea a línea, mientras se calcula: ver feed.rs)
//!      fullgpu-render --serve <carpeta raíz de medios>   (fotogramas sueltos bajo demanda, para la vista previa: ver serve.rs)
//!      fullgpu-render --measure   (mide textos para el layout: una línea JSON por texto)
//! Imprime en stdout un JSON con las métricas.

mod audio;
mod feed;
mod ffmpeg;
mod gpu;
mod layout;
mod rasters;
mod serve;
mod sharp;
mod svg;
mod text;
#[cfg(feature = "zerocopy")]
mod zerocopy;

use std::io::BufRead;
use std::sync::mpsc::{sync_channel, Receiver};
use std::thread;
use std::time::{Duration, Instant};

use feed::Feed;
use layout::Stream;

fn main() -> anyhow::Result<()> {
    let args: Vec<String> = std::env::args().collect();
    match args.get(1).map(String::as_str) {
        Some("--measure") => Ok(text::serve_measure(&mut text::TextRasterizer::new(), std::io::stdin().lock(), std::io::stdout().lock())?),
        Some("--stream") => match stream() {
            // Quien lo ha cancelado ya cuenta por qué.
            Err(e) if e.is::<feed::Aborted>() => std::process::exit(1),
            other => other,
        },
        Some("--serve") if args.len() == 3 => serve::serve(&args[2], std::io::BufReader::new(std::io::stdin()), std::io::stdout()),
        _ => {
            anyhow::ensure!(args.len() == 4, "usage: fullgpu-render <layout.json> <media root> <out.mp4>
       fullgpu-render --stream   (layout as JSON lines on stdin)
       fullgpu-render --serve <media root>  (requests as JSON lines on stdin)
       fullgpu-render --measure  (TextSpec JSON lines on stdin)");
            let t = Instant::now();
            let layout = layout::Layout::parse(&std::fs::read_to_string(&args[1])?)?;
            let mut comp = open_gpu()?;
            comp.resize(layout.scene.width, layout.scene.height, &layout.scene.background);
            let feed = Feed::whole(layout, &args[2], comp.max_side(), rasters::BUDGET);
            render(comp, feed, &args[3], t)
        }
    }
}

/// El layout llega por stdin mientras se calcula. La GPU y las fuentes se preparan antes de saber nada de él.
fn stream() -> anyhow::Result<()> {
    let t = Instant::now();
    thread::spawn(text::TextRasterizer::new);
    let mut comp = open_gpu()?;
    let mut input = std::io::BufReader::new(std::io::stdin());
    let mut first = String::new();
    input.read_line(&mut first)?;
    let header: feed::Header = match serde_json::from_str(&first) {
        Ok(h) => h,
        Err(_) if first.is_empty() || first.contains("\"abort\"") => return Err(feed::Aborted.into()),
        Err(e) => anyhow::bail!("invalid layout header: {e}"),
    };
    comp.resize(header.scene.width, header.scene.height, &header.scene.background);
    let out = header.out.clone();
    let feed = Feed::lines(input, header, comp.max_side(), rasters::BUDGET);
    render(comp, feed, &out, t)
}

fn open_gpu() -> anyhow::Result<gpu::Compositor> {
    let comp = gpu::Compositor::open()?;
    eprintln!("wgpu adapter: {} ({:?}, vendor {:#06x})", comp.adapter.name, comp.adapter.backend, comp.adapter.vendor);
    Ok(comp)
}

/// Renderiza en archivos temporales junto a `out`, que solo aparece (o cambia) si todo sale bien.
fn render(mut comp: gpu::Compositor, mut feed: Feed, out: &str, started: Instant) -> anyhow::Result<()> {
    let (video_out, voice_out) = (format!("{out}.video.mp4"), format!("{out}.voice.m4a"));
    let init_ms = started.elapsed().as_secs_f64() * 1000.0;
    let t0 = Instant::now();
    let zero_copy = std::env::var("FULLGPU_ZEROCOPY").map_or(true, |v| v != "0");
    // El audio se mezcla en paralelo; el vídeo va a NVENC y al final se unen sin recodificar.
    let (root, audio, voice) = (feed.root.clone(), feed.take_audio(), voice_out.clone());
    let mixer = thread::spawn(move || -> anyhow::Result<(bool, usize)> {
        let Some(a) = audio() else { return Ok((false, 0)) };
        Ok((audio::mix(&root, &a, &voice)?, a.clips.len()))
    });
    let work = || -> anyhow::Result<_> {
        let stats = render_video(&mut comp, &mut feed, &video_out, zero_copy)?;
        let (audible, clips) = mixer.join().expect("hilo de audio")?;
        if audible {
            ffmpeg::run(&ffmpeg::mux_args(&video_out, &voice_out, out))?;
        } else {
            std::fs::rename(&video_out, out)?;
        }
        Ok((stats, clips))
    };
    let done = work();
    for temp in [&video_out, &voice_out] {
        let _ = std::fs::remove_file(temp); // lo normal es que ya no esté
    }
    let (stats, clips) = done?;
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
            "initMs": init_ms,
            "renderMs": render_s * 1000.0,
            "fps": feed.frames as f64 / render_s,
            "zeroCopy": stats.zero_copy,
            "layoutWaitMs": feed.wait.as_secs_f64() * 1000.0,
            "decodeWaitMs": stats.decode_wait.as_secs_f64() * 1000.0,
            "encodeWaitMs": stats.encode_wait.as_secs_f64() * 1000.0,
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

/// Renderiza el vídeo (sin voz) en `out`: por la GPU de punta a punta si se puede y si no por tuberías de ffmpeg.
fn render_video(comp: &mut gpu::Compositor, feed: &mut Feed, out: &str, zero_copy: bool) -> anyhow::Result<Stats> {
    #[cfg(feature = "zerocopy")]
    if zero_copy {
        match zerocopy::Session::open(comp, &feed.scene, out) {
            Ok(session) => return session.render(comp, feed),
            Err(e) => eprintln!("zero-copy unavailable, using ffmpeg pipes: {e:#}"),
        }
    }
    let _ = zero_copy;
    render_pipes(comp, feed, out)
}

fn render_pipes(comp: &mut gpu::Compositor, feed: &mut Feed, out: &str) -> anyhow::Result<Stats> {
    let fps = feed.scene.fps;
    let eargs = ffmpeg::encode_args(feed.scene.width, feed.scene.height, fps, out);
    let (to_enc, enc_rx) = sync_channel::<Vec<u8>>(4);
    let writer = thread::spawn(move || -> anyhow::Result<()> {
        let mut enc = ffmpeg::Encoder::spawn(&eargs)?;
        for frame in enc_rx {
            enc.write(&frame)?;
        }
        enc.finish()
    });
    let mut active: Vec<(Stream, Receiver<Vec<u8>>)> = Vec::new();
    let mut max_active = 0;

    let (mut decode_wait, mut encode_wait) = (Duration::ZERO, Duration::ZERO);
    // En un cierre para que cualquier error pase también por el join de abajo: el ffmpeg que escribe `out` tiene que acabar.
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
                comp.add_source(&s.id, s.w, s.h, s.full_range);
                let dargs = ffmpeg::decode_args(&format!("{}/{}", feed.root, s.file), s.src_start_sec, s.src_duration(fps), s.rate, s.frames, s.w, s.h, fps);
                let (w, h) = (s.w, s.h);
                let (tx, rx) = sync_channel(4);
                thread::spawn(move || {
                    let mut dec = ffmpeg::Decoder::spawn(&dargs, w, h).expect("lanzar ffmpeg (NVDEC)");
                    while let Ok(Some(frame)) = dec.next_frame() {
                        if tx.send(frame).is_err() {
                            break;
                        }
                    }
                });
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
                if let Ok(frame) = rx.recv() {
                    comp.upload(&s.id, &frame);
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
