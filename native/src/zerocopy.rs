//! Ruta sin copias por la CPU (feature `zerocopy`, Linux + NVIDIA): NVDEC y NVENC trabajan dentro de este proceso y
//! comparten memoria con Vulkan. Cada fotograma vive en un `SharedBuffer`: un buffer de Vulkan exportado a CUDA.
//!
//! Sincronización: siempre espera la CPU (la valla del submit antes de leer desde CUDA, cuStreamSynchronize antes de
//! leer desde Vulkan), con varios buffers en vuelo para que nadie se quede parado.

use crate::ffmpeg;
use crate::gpu::Compositor;
use crate::feed::{Aborted, Feed};
use crate::export::{Export, Kind, P3_D65};
use crate::layout::{rational, Scene, Stream};
use crate::moments::{deal, plan, room, Moment, Shown, Turn};
use crate::pixels::{Color, Pixels};
use crate::source::Packing;
use crate::Stats;
use anyhow::{anyhow, bail, ensure, Context};
use ash::vk;
use std::ffi::{c_char, c_int, c_void, CStr, CString};
use std::sync::mpsc::{channel, sync_channel, Receiver, Sender, SyncSender};
use std::sync::Arc;
use std::thread;
use std::time::{Duration, Instant};
use wgpu::hal::{api::Vulkan, vulkan};

extern "C" {
    fn fg_device_open(uuid: *const u8, err: *mut c_char, len: c_int) -> *mut c_void;
    fn fg_device_close(hw: *mut c_void);
    fn fg_import_fd(hw: *mut c_void, fd: c_int, size: u64, mem: *mut *mut c_void, ptr: *mut u64, err: *mut c_char, len: c_int) -> c_int;
    fn fg_free_mem(hw: *mut c_void, mem: *mut c_void, ptr: u64);
    #[cfg(test)]
    fn fg_read(hw: *mut c_void, src: u64, dst: *mut u8, len: u64) -> c_int;
    fn fg_enc_open(hw: *mut c_void, spec: *const EncSpec, err: *mut c_char, len: c_int) -> *mut c_void;
    fn fg_enc_frame(enc: *mut c_void, src: u64, offsets: *const u64, pitches: *const u64, err: *mut c_char, len: c_int) -> c_int;
    fn fg_enc_finish(enc: *mut c_void, err: *mut c_char, len: c_int) -> c_int;
    fn fg_enc_free(enc: *mut c_void);
    #[allow(clippy::too_many_arguments)]
    fn fg_dec_open(hw: *mut c_void, path: *const c_char, track: c_int, start: f64, filters: *const c_char, w: c_int, h: c_int, err: *mut c_char, len: c_int) -> *mut c_void;
    fn fg_dec_said(dec: *const c_void) -> *const c_char;
    fn fg_dec_next(dec: *mut c_void, dst: u64, pitch: u64, err: *mut c_char, len: c_int) -> c_int;
    fn fg_dec_free(dec: *mut c_void);
    fn close(fd: c_int) -> c_int;
}

/// Lo que hay que codificar y cómo (EncSpec en shim.c).
#[repr(C)]
struct EncSpec {
    path: *const c_char,
    encoder: *const c_char,
    /// Formato de píxel, con el nombre de ffmpeg.
    pixels: *const c_char,
    /// Líneas "opción=valor".
    options: *const c_char,
    /// Etiqueta del códec en el contenedor, o nulo.
    tag: *const c_char,
    w: c_int,
    h: c_int,
    fps_num: c_int,
    fps_den: c_int,
    /// Matriz, primarias y curva, con los números de la norma (H.273), que son los de ffmpeg.
    space: c_int,
    primaries: c_int,
    curve: c_int,
    peak: c_int,
    screen: [[u32; 2]; 4],
}

const ERR: usize = 512;

/// Llama a una función del puente dándole sitio para el mensaje de error.
fn call<T>(f: impl FnOnce(*mut c_char, c_int) -> T) -> (T, String) {
    let mut buf = [0u8; ERR];
    let r = f(buf.as_mut_ptr().cast(), ERR as c_int);
    (r, CStr::from_bytes_until_nul(&buf).unwrap_or_default().to_string_lossy().into_owned())
}

/// CUDA abierto en la misma GPU que el dispositivo de Vulkan.
pub struct Cuda(*mut c_void);
unsafe impl Send for Cuda {}
unsafe impl Sync for Cuda {}

impl Cuda {
    pub fn open(device: &wgpu::Device) -> anyhow::Result<Arc<Self>> {
        ensure!(device.features().contains(wgpu::Features::VULKAN_EXTERNAL_MEMORY_FD), "no VK_KHR_external_memory_fd");
        let mut id = vk::PhysicalDeviceIDProperties::default();
        {
            let hal = unsafe { device.as_hal::<Vulkan>() }.context("not a Vulkan device")?;
            let mut props = vk::PhysicalDeviceProperties2::default().push_next(&mut id);
            unsafe { hal.shared_instance().raw_instance().get_physical_device_properties2(hal.raw_physical_device(), &mut props) };
        }
        let (hw, err) = call(|e, n| unsafe { fg_device_open(id.device_uuid.as_ptr(), e, n) });
        ensure!(!hw.is_null(), "{err}");
        Ok(Arc::new(Self(hw)))
    }
}

impl Drop for Cuda {
    fn drop(&mut self) {
        unsafe { fg_device_close(self.0) }
    }
}

/// Buffer de Vulkan (y de wgpu) que CUDA ve en la dirección `ptr`.
pub struct SharedBuffer {
    pub buf: wgpu::Buffer,
    ptr: u64,
    mem: *mut c_void,
    cuda: Arc<Cuda>,
}
unsafe impl Send for SharedBuffer {}
unsafe impl Sync for SharedBuffer {}

impl SharedBuffer {
    pub fn new(device: &wgpu::Device, cuda: &Arc<Cuda>, size: u64) -> anyhow::Result<Self> {
        let handle = vk::ExternalMemoryHandleTypeFlags::OPAQUE_FD;
        let (raw, memory, alloc, fd) = unsafe {
            let hal = device.as_hal::<Vulkan>().context("not a Vulkan device")?;
            let (dev, inst) = (hal.raw_device(), hal.shared_instance().raw_instance());
            let mut ext = vk::ExternalMemoryBufferCreateInfo::default().handle_types(handle);
            let raw = dev.create_buffer(
                &vk::BufferCreateInfo::default()
                    .size(size)
                    .usage(vk::BufferUsageFlags::TRANSFER_SRC | vk::BufferUsageFlags::TRANSFER_DST)
                    .push_next(&mut ext),
                None,
            )?;
            let req = dev.get_buffer_memory_requirements(raw);
            let types = inst.get_physical_device_memory_properties(hal.raw_physical_device());
            let kind = types.memory_types_as_slice().iter().enumerate().position(|(i, t)| {
                req.memory_type_bits & (1 << i) != 0 && t.property_flags.contains(vk::MemoryPropertyFlags::DEVICE_LOCAL)
            });
            let export = || -> anyhow::Result<_> {
                let mut exp = vk::ExportMemoryAllocateInfo::default().handle_types(handle);
                let mut ded = vk::MemoryDedicatedAllocateInfo::default().buffer(raw);
                let info = vk::MemoryAllocateInfo::default()
                    .allocation_size(req.size)
                    .memory_type_index(kind.context("no device-local memory")? as u32)
                    .push_next(&mut exp)
                    .push_next(&mut ded);
                let memory = dev.allocate_memory(&info, None)?;
                let fd = dev.bind_buffer_memory(raw, memory, 0).and_then(|_| {
                    ash::khr::external_memory_fd::Device::new(inst, dev)
                        .get_memory_fd(&vk::MemoryGetFdInfoKHR::default().memory(memory).handle_type(handle))
                });
                fd.map(|fd| (memory, fd)).map_err(|e| {
                    dev.free_memory(memory, None);
                    e.into()
                })
            };
            match export() {
                Ok((memory, fd)) => (raw, memory, req.size, fd),
                Err(e) => {
                    dev.destroy_buffer(raw, None);
                    return Err(e);
                }
            }
        };
        // A partir de aquí el buffer y su memoria son de wgpu, que los libera cuando la GPU acaba con ellos.
        let buf = unsafe {
            device.create_buffer_from_hal::<Vulkan>(
                vulkan::Buffer::from_raw_managed(raw, memory, 0, alloc),
                &wgpu::BufferDescriptor {
                    label: Some("shared nv12"),
                    size,
                    usage: wgpu::BufferUsages::COPY_SRC | wgpu::BufferUsages::COPY_DST,
                    mapped_at_creation: false,
                },
            )
        };
        let (mut mem, mut ptr) = (std::ptr::null_mut(), 0);
        let (r, err) = call(|e, n| unsafe { fg_import_fd(cuda.0, fd, alloc, &mut mem, &mut ptr, e, n) });
        if r == -1 {
            unsafe { close(fd) };
        }
        ensure!(r == 0, "{err}");
        Ok(Self { buf, ptr, mem, cuda: cuda.clone() })
    }

    #[cfg(test)]
    fn read(&self, len: usize) -> Vec<u8> {
        let mut out = vec![0; len];
        assert_eq!(unsafe { fg_read(self.cuda.0, self.ptr, out.as_mut_ptr(), len as u64) }, 0);
        out
    }
}

impl Drop for SharedBuffer {
    fn drop(&mut self) {
        unsafe { fg_free_mem(self.cuda.0, self.mem, self.ptr) }
    }
}

/// NVENC y el contenedor dentro del proceso.
pub struct Encoder {
    raw: *mut c_void,
    /// Dónde empieza cada plano en su buffer y lo que ocupa cada fila.
    offsets: Vec<u64>,
    pitches: Vec<u64>,
}
unsafe impl Send for Encoder {}

impl Encoder {
    pub fn open(cuda: &Cuda, path: &str, sc: &Scene, export: &Export) -> anyhow::Result<Self> {
        let options: Vec<String> = export.video_options(sc.fps).iter().map(|(k, v)| format!("{k}={v}")).collect();
        let [path, encoder, pixels, options] = [path, &export.video.encoder, export.pixels.name(), &options.join("\n")].map(CString::new);
        let (path, encoder, pixels, options) = (path?, encoder?, pixels?, options?);
        let tag = export.video.tag.as_deref().map(CString::new).transpose()?;
        let (fps_num, fps_den) = rational(sc.fps);
        let [space, primaries, curve] = match export.color {
            Color::Bt709 => [1, 1, 1],
            Color::Bt2020 => [9, 9, 14],
            Color::Pq => [9, 9, 16],
            Color::Hlg => [9, 9, 18],
        };
        let spec = EncSpec {
            path: path.as_ptr(),
            encoder: encoder.as_ptr(),
            pixels: pixels.as_ptr(),
            options: options.as_ptr(),
            tag: tag.as_ref().map_or(std::ptr::null(), |t| t.as_ptr()),
            w: sc.width as c_int,
            h: sc.height as c_int,
            fps_num,
            fps_den,
            space,
            primaries,
            curve,
            peak: export.mastered().unwrap_or(0) as c_int,
            screen: P3_D65,
        };
        let (raw, err) = call(|e, n| unsafe { fg_enc_open(cuda.0, &spec, e, n) });
        ensure!(!raw.is_null(), "{err}");
        let planes = export.pixels.planes(sc.width, sc.height);
        Ok(Self { raw, offsets: planes.iter().map(|p| p.offset).collect(), pitches: planes.iter().map(|p| p.pitch as u64).collect() })
    }

    pub fn write(&mut self, src: &SharedBuffer) -> anyhow::Result<()> {
        let (r, err) = call(|e, n| unsafe { fg_enc_frame(self.raw, src.ptr, self.offsets.as_ptr(), self.pitches.as_ptr(), e, n) });
        if r == 0 { Ok(()) } else { Err(anyhow!(err)) }
    }

    pub fn finish(self) -> anyhow::Result<()> {
        let (r, err) = call(|e, n| unsafe { fg_enc_finish(self.raw, e, n) });
        if r == 0 { Ok(()) } else { Err(anyhow!(err)) }
    }
}

impl Drop for Encoder {
    fn drop(&mut self) {
        unsafe { fg_enc_free(self.raw) }
    }
}

/// En qué formato deja los fotogramas de un plano, y lo que ocupa cada fila.
pub fn stored_pixels(s: &Stream) -> Pixels {
    match s.source.packing() {
        Packing::Planes { deep: false } => Pixels::Yuv444p,
        Packing::Planes { deep: true } => Pixels::Yuv444p16le,
        _ => Pixels::Nv12,
    }
}

pub fn stored_row(s: &Stream) -> u32 {
    let (w, h) = ffmpeg::stored_size(s);
    stored_pixels(s).planes(w, h)[0].pitch
}

/// NVDEC + scale_cuda dentro del proceso; da los mismos fotogramas que `ffmpeg::decode_args`.
pub struct Decoder(*mut c_void);
unsafe impl Send for Decoder {}

impl Decoder {
    pub fn open(cuda: &Cuda, path: &str, s: &Stream, fps: f64) -> anyhow::Result<Self> {
        if let Some(why) = s.source.cpu_only() {
            bail!("{why}");
        }
        let (path, filters, (w, h)) = (CString::new(path)?, CString::new(ffmpeg::filters(s, fps, true))?, ffmpeg::stored_size(s));
        let (p, err) = call(|e, n| unsafe { fg_dec_open(cuda.0, path.as_ptr(), s.source.track as c_int, ffmpeg::seek(s).0, filters.as_ptr(), w as c_int, h as c_int, e, n) });
        ensure!(!p.is_null(), "{err}");
        Ok(Self(p))
    }

    /// De qué se ha quejado el decodificador, si lo ha hecho.
    pub fn said(&self) -> String {
        unsafe { CStr::from_ptr(fg_dec_said(self.0)) }.to_string_lossy().into_owned()
    }

    /// Escribe el siguiente fotograma en `dst`; false al final del plano.
    pub fn next(&mut self, dst: &SharedBuffer, pitch: u32) -> anyhow::Result<bool> {
        let (r, err) = call(|e, n| unsafe { fg_dec_next(self.0, dst.ptr, pitch as u64, e, n) });
        if r < 0 {
            bail!(err);
        }
        Ok(r == 1)
    }
}

impl Drop for Decoder {
    fn drop(&mut self) {
        unsafe { fg_dec_free(self.0) }
    }
}

/// Fotogramas compuestos que pueden estar en vuelo entre Vulkan y NVENC.
const OUT_SLOTS: usize = 4;
/// Fotogramas decodificados por plano: los que retiene la GPU más unos cuantos de adelanto.
const DEC_SLOTS: usize = OUT_SLOTS + 4;

fn buffers(device: &wgpu::Device, cuda: &Arc<Cuda>, pixels: Pixels, w: u32, h: u32, n: usize) -> anyhow::Result<Arc<Vec<SharedBuffer>>> {
    let size = pixels.size(w, h);
    Ok(Arc::new((0..n).map(|_| SharedBuffer::new(device, cuda, size)).collect::<Result<_, _>>()?))
}

/// Un fotograma decodificado: en un buffer compartido o, si NVDEC no pudo abrir el plano aquí, en bytes de la tubería.
enum Picture {
    Shared(Lent),
    Bytes(Vec<u8>),
}

/// Un buffer de decodificación en uso: al soltarlo queda libre.
struct Lent {
    slot: usize,
    free: Sender<usize>,
}

impl Drop for Lent {
    fn drop(&mut self) {
        let _ = self.free.send(self.slot); // el plano puede haber terminado ya
    }
}

struct Source {
    stream: Stream,
    frames: Receiver<Shown<Picture>>,
    bufs: Arc<Vec<SharedBuffer>>,
}

/// Fotograma ya enviado a la GPU, camino de NVENC. `release` son los buffers de decodificación que ha usado.
struct Job {
    submission: wgpu::SubmissionIndex,
    slot: usize,
    release: Vec<Lent>,
}

fn decode(cuda: Arc<Cuda>, s: Stream, (all, moments): (Stream, Vec<Moment>), path: String, fps: f64, bufs: Arc<Vec<SharedBuffer>>, tx: SyncSender<Shown<Picture>>) {
    let row = stored_row(&s);
    let mut dec = match Decoder::open(&cuda, &path, &all, fps) {
        Ok(d) => d,
        // Sin NVDEC para este archivo, o el plano empieza cuando ya ha terminado: lo resuelve la tubería.
        Err(_) => return ffmpeg::play(&path, &s, fps, |turn| tx.send(turn.map(|t| t.map(Picture::Bytes))).is_ok()),
    };
    let (free, frees) = channel();
    (0..bufs.len()).for_each(|i| free.send(i).unwrap());
    let mut got = 0;
    let frames = std::iter::from_fn(|| {
        // Los que ya ha usado la GPU vuelven solos, así que esto siempre acaba.
        let lent = Lent { slot: frees.recv().ok()?, free: free.clone() };
        match dec.next(&bufs[lent.slot], row) {
            Ok(true) => {
                got += 1;
                Some(Ok(Picture::Shared(lent)))
            }
            Ok(false) => {
                ffmpeg::cut_short(&path, &all, fps, got);
                None
            }
            Err(e) => Some(Err(e.context(format!("could not decode {path}")))),
        }
    });
    deal(&moments, frames, |turn| tx.send(turn).is_ok());
    ffmpeg::damaged(&path, &s, &dec.said());
}

/// Todo lo que puede fallar al preparar la ruta, para poder volver a las tuberías antes de pintar nada.
pub struct Session {
    cuda: Arc<Cuda>,
    enc: Encoder,
    out: Arc<Vec<SharedBuffer>>,
}

impl Session {
    /// Si `export` es un vídeo de los que hace NVENC con los fotogramas tal como salen de la GPU. Lo demás va por tuberías.
    pub fn suits(export: &Export) -> bool {
        let native = matches!(export.pixels, Pixels::Nv12 | Pixels::P010le | Pixels::Yuv444p | Pixels::Yuv444p16le);
        export.kind == Kind::Video && export.video.encoder.ends_with("_nvenc") && native
    }

    pub fn open(comp: &Compositor, sc: &Scene, export: &Export, path: &str) -> anyhow::Result<Self> {
        let cuda = Cuda::open(comp.device())?;
        let out = buffers(comp.device(), &cuda, export.pixels, sc.width, sc.height, OUT_SLOTS)?;
        let enc = Encoder::open(&cuda, path, sc, export)?;
        Ok(Self { cuda, enc, out })
    }

    pub fn render(self, comp: &mut Compositor, feed: &mut Feed) -> anyhow::Result<Stats> {
        let Self { cuda, mut enc, out } = self;
        let (jobs, job_rx) = channel::<Job>();
        let (free_tx, free_out) = channel();
        (0..OUT_SLOTS).for_each(|i| free_tx.send(i).unwrap());
        let (device, bufs) = (comp.device().clone(), out.clone());
        let writer = thread::spawn(move || -> anyhow::Result<()> {
            for job in job_rx {
                device.poll(wgpu::PollType::Wait { submission_index: Some(job.submission), timeout: None })?;
                drop(job.release);
                enc.write(&bufs[job.slot])?;
                let _ = free_tx.send(job.slot);
            }
            enc.finish()
        });

        let mut workers = Vec::new();
        // En un cierre para que cualquier error pase también por los join de abajo.
        let mut paint = || -> anyhow::Result<Stats> {
            let mut active: Vec<Source> = Vec::new();
            let mut stats = Stats { zero_copy: true, ..Default::default() };
            let (mut decode_wait, mut encode_wait) = (Duration::ZERO, Duration::ZERO);
            while let Some(step) = feed.next()? {
                let f = feed.frames - 1;
                for s in feed.starting(f) {
                    comp.add_stream(&s, feed.scene.fps);
                    let (w, h) = ffmpeg::stored_size(&s);
                    let planned = plan(&s, feed.scene.fps);
                    let slots = if s.source.cpu_only().is_some() { 0 } else { room(&planned.1).unwrap_or(DEC_SLOTS) };
                    let bufs = buffers(comp.device(), &cuda, stored_pixels(&s), w, h, slots)?;
                    let (tx, frames) = sync_channel(DEC_SLOTS);
                    let (cuda, stream, path, fps, b) = (cuda.clone(), s.clone(), crate::ffmpeg::media_path(&feed.root, &s.file), feed.scene.fps, bufs.clone());
                    workers.push(thread::spawn(move || decode(cuda, stream, planned, path, fps, b, tx)));
                    active.push(Source { stream: s, frames, bufs });
                }
                active.retain(|a| {
                    let s = &a.stream;
                    let alive = f < s.from + s.frames;
                    if !alive {
                        comp.remove_source(&s.id);
                    }
                    alive
                });
                stats.max_active = stats.max_active.max(active.len());
                feed.load(comp, &step)?;

                let (mut uploads, mut release) = (Vec::new(), Vec::new());
                let t = Instant::now();
                for a in active.iter().filter(|a| f >= a.stream.from) {
                    let id = a.stream.id.as_str();
                    // Si un plano da menos fotogramas de los previstos, se queda en el último.
                    let Ok(turn) = a.frames.recv() else { continue };
                    let Turn { fresh, lane, show } = turn?;
                    for (lane, picture) in fresh {
                        match picture {
                            Picture::Shared(lent) => {
                                uploads.push((comp.lane(id, lane), a.bufs[lent.slot].buf.clone()));
                                release.push(lent);
                            }
                            Picture::Bytes(frame) => comp.upload(&comp.lane(id, lane), &frame),
                        }
                    }
                    comp.aim(id, lane, show);
                }
                decode_wait += t.elapsed();

                let t = Instant::now();
                let Ok(slot) = free_out.recv() else { break }; // NVENC ha fallado: el error sale en el join
                encode_wait += t.elapsed();
                let submission = comp.submit(&step.frame.draws, &uploads, &out[slot].buf);
                if jobs.send(Job { submission, slot, release }).is_err() {
                    break;
                }
            }
            Ok(Stats { decode_wait, encode_wait, ..stats })
        };
        let painted = paint();
        // Hay que esperar a todos los hilos, también si algo falla: si el proceso se cierra mientras uno usa CUDA, revienta.
        // `paint` ya ha soltado los canales, así que ninguno se queda bloqueado.
        drop(jobs);
        let written = writer.join().expect("hilo NVENC");
        for w in workers {
            w.join().expect("hilo NVDEC");
        }
        // Si falla NVENC, ese es el error de origen; pero si se ha cancelado, da igual cómo haya acabado.
        match painted {
            Err(e) if e.is::<Aborted>() => Err(e),
            painted => written.and(painted),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::export::Temps;
    use crate::ffmpeg::{nv12_size, padded_row, strip_rows};
    use crate::layout::Layout;
    use crate::rasters::BUDGET;
    use crate::source::Source;

    fn media(name: &str) -> String {
        format!("{}/../media/{name}", env!("CARGO_MANIFEST_DIR"))
    }

    #[test]
    #[ignore = "necesita una GPU NVIDIA"]
    fn cuda_ve_lo_que_escribe_vulkan() {
        let c = Compositor::new(64, 32, "#000000").unwrap();
        let cuda = Cuda::open(c.device()).unwrap();
        let shared = SharedBuffer::new(c.device(), &cuda, 4096).unwrap();
        let data: Vec<u8> = (0..4096u32).map(|i| (i * 7 % 251) as u8).collect();
        c.queue().write_buffer(&shared.buf, 0, &data);
        c.queue().submit([]);
        c.device().poll(wgpu::PollType::wait_indefinitely()).unwrap();
        assert_eq!(shared.read(4096), data);
    }

    #[test]
    #[ignore = "necesita una GPU NVIDIA y media/ (tools/make-sample-media.sh)"]
    fn decodifica_los_mismos_fotogramas_que_ffmpeg() {
        let c = Compositor::new(64, 32, "#000000").unwrap();
        let cuda = Cuda::open(c.device()).unwrap();
        // (archivo, inicio, velocidad, fotogramas, tamaño): normal, inicio entre keyframes, acelerado, lento y final del archivo.
        for (file, start, rate, frames, w, h, fps, halve) in [
            ("phone.mp4", 60.0, 1.0, 40, 380u32, 824u32, 30.0f64, 0),
            ("tablet.mp4", 30.51, 1.0, 40, 1240, 862, 30.0, 0),
            ("phone.mp4", 7.03, 1.3888, 40, 360, 780, 30.0, 0),
            ("tablet.mp4", 0.0, 0.5, 40, 960, 668, 30.0, 0),
            ("tablet.mp4", 99.5, 1.0, 40, 960, 668, 30.0, 0),
            ("phone.mp4", 3.0, 1.0, 40, 360, 780, 60.0, 0),
            ("phone.mp4", 3.0, 1.0, 40, 180, 390, 30.0, 2),
        ] {
            let path = media(file);
            let s = Stream { source: Arc::new(Source::probe(&path).unwrap()), src_start_sec: start, rate, frames, w, h, halve, ..Default::default() };
            let mut cli = ffmpeg::Decoder::spawn(&ffmpeg::decode_args(&path, &s, fps, true), nv12_size(w, h)).unwrap();
            let mut dec = Decoder::open(&cuda, &path, &s, fps).unwrap();
            let row = padded_row(w);
            let shared = SharedBuffer::new(c.device(), &cuda, (row * h * 3 / 2) as u64).unwrap();
            for f in 0..frames {
                let want = cli.next_frame().unwrap();
                let got = dec.next(&shared, row).unwrap().then(|| {
                    let mut out = Vec::with_capacity(nv12_size(w, h));
                    strip_rows(&shared.read((row * h * 3 / 2) as usize), w as usize, row as usize, (h * 3 / 2) as usize, &mut out);
                    out
                });
                assert_eq!(got.is_some(), want.is_some(), "{file} {start}s x{rate}: longitud distinta en el fotograma {f}");
                if want.is_none() {
                    break;
                }
                assert!(got == want, "{file} {start}s x{rate}: el fotograma {f} es distinto");
            }
        }
    }

    #[test]
    #[ignore = "necesita una GPU NVIDIA que decodifique HEVC 4:4:4"]
    fn los_de_todo_el_color_tambien_van_sin_copias() {
        let c = Compositor::new(64, 32, "#000000").unwrap();
        let cuda = Cuda::open(c.device()).unwrap();
        // El 4:2:2 solo lo decodifican las GPU más nuevas.
        for (pixels, deep, needed) in [("yuv444p", 1, true), ("yuv444p10le", 2, true), ("yuv422p10le", 2, false)] {
            let path = format!("{}/target/test-todo-{pixels}.mp4", env!("CARGO_MANIFEST_DIR"));
            ffmpeg::run(&ffmpeg::strings(&["-v", "error", "-y", "-f", "lavfi", "-i", "testsrc2=s=320x240:r=30:d=1", "-c:v", "libx265", "-x265-params", "log-level=error", "-pix_fmt", pixels, &path]), &Default::default()).unwrap();
            for (w, h, halve) in [(320u32, 240u32, 0), (200, 150, 0), (100, 74, 1)] {
                let s = Stream { source: Arc::new(crate::source::Source::probe(&path).unwrap()), frames: 12, w, h, halve, ..Default::default() };
                let mut dec = match Decoder::open(&cuda, &path, &s, 30.0) {
                    Err(e) if !needed => return eprintln!("{pixels}: {e}"),
                    dec => dec.unwrap(),
                };
                let mut cli = ffmpeg::Decoder::spawn(&ffmpeg::decode_args(&path, &s, 30.0, true), ffmpeg::frame_bytes(&s, true)).unwrap();
                let (row, size) = (stored_row(&s), stored_pixels(&s).size(w, h));
                let shared = SharedBuffer::new(c.device(), &cuda, size).unwrap();
                for f in 0..12 {
                    assert!(dec.next(&shared, row).unwrap());
                    let mut got = Vec::new();
                    strip_rows(&shared.read(size as usize), w as usize * deep, row as usize, h as usize * 3, &mut got);
                    assert!(got == cli.next_frame().unwrap().unwrap(), "{pixels} a {w}x{h}: el fotograma {f} es distinto");
                }
            }
        }
    }


    fn temps(out: &str) -> std::mem::ManuallyDrop<Temps> {
        std::mem::ManuallyDrop::new(Temps::new(out, &Export::default()).unwrap())
    }

    /// Huella de cada fotograma decodificado de un mp4.
    fn frame_md5(path: &str) -> String {
        let out = std::process::Command::new("ffmpeg").args(["-v", "error", "-i", path, "-f", "framemd5", "-"]).output().unwrap();
        String::from_utf8(out.stdout).unwrap()
    }

    /// Los de todo el color cuyo brillo dice el fotograma (60 + 4 por cada uno, a 25 fps) y con cada columna de un azul: a la mitad de
    /// color saldrían todas iguales. Por la GPU y por la CPU.
    #[test]
    #[ignore = "necesita ffmpeg y una GPU NVIDIA que decodifique HEVC 4:4:4"]
    fn a_velocidad_variable_tambien_conservan_todo_el_color() {
        let (there, back) = (vec![0.0, 0.03, 0.05, 0.1, 0.2, 0.4, 0.41, 0.41, 0.6, 1.0], vec![0.9, 0.7, 0.5, 0.5, 0.3, 0.0]);
        let want: Vec<i32> = there.iter().chain(&back).map(|t| (t * 25.0 + 1e-4) as i32).collect();
        let lossless = &["-c:v", "libx265", "-x265-params", "lossless=1:log-level=error"][..];
        for (name, pixels, codec, wide) in [
            ("444-8.mp4", "yuv444p", lossless, 1),
            ("444-10.mp4", "yuv444p10le", lossless, 1),
            ("422-10.mp4", "yuv422p10le", lossless, 2),
            ("444.mkv", "yuv444p10le", &["-c:v", "ffv1"][..], 1),
            ("422.mkv", "yuv422p", &["-c:v", "ffv1"][..], 2),
        ] {
            let file = format!("test-rampa-{name}");
            let film = format!("nullsrc=s=256x160:r=25:d=1.2,format={pixels},geq=lum='(60+4*N)*{0}':cb='if(mod(X,2),108,148)*{0}':cr=128*{0}", if pixels.ends_with("10le") { 4 } else { 1 });
            let path = format!("{}/target/{file}", env!("CARGO_MANIFEST_DIR"));
            let made = [&["-v", "error", "-y", "-f", "lavfi", "-i", &film, "-pix_fmt", pixels][..], codec, &[path.as_str()]].concat();
            ffmpeg::run(&ffmpeg::strings(&made), &Default::default()).unwrap();
            // Cuatro veces más grande: así el color de cada columna se distingue en un vídeo de salida normal.
            let draw = |id: &str| format!(r#"{{"draws":[{{"kind":"video","source":"{id}","quad":[0,0,1024,640],"rect":[0,0,1024,640],"radius":0,"softness":0.001,"opacity":1}}]}}"#);
            let stream = |id: &str, from: usize, t: &[f64]| format!(r#"{{"id":"{id}","file":"{file}","srcStartSec":0,"rate":1,"from":{from},"frames":{},"w":256,"h":160,"times":{t:?}}}"#, t.len());
            let json = format!(
                r##"{{"scene":{{"width":1024,"height":640,"fps":30,"background":"#000000","texts":[]}},"audio":null,"streams":[{},{}],"frames":[{}]}}"##,
                stream("a", 0, &there),
                stream("b", there.len(), &back),
                [vec![draw("a"); there.len()], vec![draw("b"); back.len()]].concat().join(",")
            );
            for zero in [false, true] {
                let out = format!("{}/target/test-rampa-{zero}.mp4", env!("CARGO_MANIFEST_DIR"));
                let mut comp = Compositor::new(1024, 640, "#000000").unwrap();
                let mut feed = Feed::whole(Layout::parse(&json).unwrap(), concat!(env!("CARGO_MANIFEST_DIR"), "/target"), comp.max_side(), BUDGET);
                let stats = crate::render_video(&mut comp, &mut feed, &Export::default(), &temps(&out), zero).unwrap();
                assert_eq!(stats.zero_copy, zero);
                let raw = std::process::Command::new("ffmpeg").args(["-v", "error", "-i", &format!("{out}.video.mp4"), "-f", "rawvideo", "-pix_fmt", "yuv420p", "-"]).output().unwrap().stdout;
                let shown: Vec<&[u8]> = raw.chunks(1024 * 640 * 3 / 2).collect();
                let index: Vec<i32> = shown.iter().map(|f| (f[300 * 1024 + 402] as i32 - 60 + 2) / 4).collect();
                assert_eq!(index, want, "{name}, sin copias {zero}");
                for f in shown {
                    // Columnas 100 a 103 de la fuente, en el centro de cada una. A la mitad de color serían todas 128.
                    let blue = [100, 101, 102, 103].map(|x| f[1024 * 640 + 150 * 512 + x * 2 + 1] as i32);
                    assert!((0..4).all(|i| if i / wide % 2 == 0 { blue[i] > 134 } else { blue[i] < 122 }), "{name}, sin copias {zero}: {blue:?}");
                }
            }
        }
    }

    #[test]
    #[ignore = "necesita ffmpeg y una GPU NVIDIA"]
    fn la_camara_lenta_suave_sale_igual_por_las_dos_rutas() {
        let root = concat!(env!("CARGO_MANIFEST_DIR"), "/target");
        let film = format!("{root}/test-lento.mp4");
        ffmpeg::run(&ffmpeg::strings(&["-v", "error", "-y", "-f", "lavfi", "-i", "testsrc2=s=640x360:r=25:d=2", "-pix_fmt", "yuv420p", &film]), &Default::default()).unwrap();
        // A un cuarto de su velocidad; hacia atrás, cada vez más despacio; y hasta después del final.
        let back: Vec<f64> = (0..40).map(|k| 1.5 - 0.03 * k as f64 + 0.0003 * (k * k) as f64).collect();
        let draw = |id: &str| format!(r#"{{"draws":[{{"kind":"video","source":"{id}","quad":[0,0,640,360],"rect":[0,0,640,360],"radius":0,"softness":0.001,"opacity":1}}]}}"#);
        let stream = |id: &str, more: String| format!(r#"{{"id":"{id}","file":"test-lento.mp4","frames":40,"w":640,"h":360,"smooth":true,{more}}}"#);
        let json = format!(
            r##"{{"scene":{{"width":640,"height":360,"fps":30,"background":"#000000","texts":[]}},"audio":null,"streams":[{},{},{}],"frames":[{}]}}"##,
            stream("a", r#""srcStartSec":0.5,"rate":0.25,"from":0"#.into()),
            stream("b", format!(r#""srcStartSec":0,"rate":1,"from":40,"times":{back:?}"#)),
            stream("c", r#""srcStartSec":1.7,"rate":0.5,"from":80"#.into()),
            [vec![draw("a"); 40], vec![draw("b"); 40], vec![draw("c"); 40]].concat().join(",")
        );
        let md5 = [false, true].map(|zero| {
            let out = format!("{root}/test-lento-{zero}.mp4");
            let mut comp = Compositor::new(640, 360, "#000000").unwrap();
            let mut feed = Feed::whole(Layout::parse(&json).unwrap(), root, comp.max_side(), BUDGET);
            let stats = crate::render_video(&mut comp, &mut feed, &Export::default(), &temps(&out), zero).unwrap();
            assert_eq!(stats.zero_copy, zero);
            frame_md5(&format!("{out}.video.mp4"))
        });
        let frames: Vec<&str> = md5[0].lines().filter(|l| !l.starts_with('#')).map(|l| l.rsplit(',').next().unwrap()).collect();
        assert_eq!(frames.len(), 120);
        assert!(frames[..78].windows(2).all(|f| f[0] != f[1]), "no se repite ni un fotograma");
        assert!(md5[0] == md5[1], "las dos rutas dan vídeos distintos");
    }

    #[test]
    #[ignore = "necesita una GPU NVIDIA y media/ (tools/make-sample-media.sh)"]
    fn da_el_mismo_video_que_las_tuberias() {
        // Dos planos solapados, uno de ellos más corto que su hueco y acelerado, y fotogramas sin vídeo al final.
        let video = |id: &str, x: f32| format!(r#"{{"kind":"video","source":"{id}","quad":[{x},20,200,300],"rect":[{x},20,200,300],"radius":12,"softness":1,"opacity":1}}"#);
        let frames: Vec<String> = (0..150)
            .map(|f| {
                let mut d = Vec::new();
                if f < 100 {
                    d.push(video("a", 20.0 + f as f32));
                }
                if (30..120).contains(&f) {
                    d.push(video("b", 400.0));
                }
                format!(r#"{{"draws":[{}]}}"#, d.join(","))
            })
            .collect();
        let json = format!(
            r##"{{"scene":{{"width":642,"height":360,"fps":30,"background":"#F4F1EC","texts":[]}},"audio":null,"streams":[
                {{"id":"a","file":"phone.mp4","srcStartSec":3.3,"rate":1,"from":0,"frames":100,"w":202,"h":436}},
                {{"id":"b","file":"tablet.mp4","srcStartSec":98.5,"rate":1.5,"from":30,"frames":90,"w":432,"h":300}}],"frames":[{}]}}"##,
            frames.join(",")
        );
        let md5 = [false, true].map(|zero| {
            let out = format!("{}/target/test-zerocopy-{zero}.mp4", env!("CARGO_MANIFEST_DIR"));
            let mut comp = Compositor::new(642, 360, "#F4F1EC").unwrap();
            let mut feed = Feed::whole(Layout::parse(&json).unwrap(), &media(""), comp.max_side(), BUDGET);
            let stats = crate::render_video(&mut comp, &mut feed, &Export::default(), &temps(&out), zero).unwrap();
            assert_eq!((stats.zero_copy, stats.max_active), (zero, 2));
            frame_md5(&format!("{out}.video.mp4"))
        });
        assert_eq!(md5[0].lines().filter(|l| !l.starts_with('#')).count(), 150);
        assert!(md5[0] == md5[1], "las dos rutas dan vídeos distintos");
    }

    #[test]
    #[ignore = "necesita una GPU NVIDIA y media/ (tools/make-sample-media.sh)"]
    fn al_terminar_ningun_hilo_sigue_usando_cuda() {
        // El plano dura mucho más que el vídeo: su hilo sigue decodificando cuando acaba el render. Si no se le espera,
        // toca CUDA mientras el proceso se cierra (segfault).
        let frames = vec![r#"{"draws":[]}"#; 10].join(",");
        let layout = Layout::parse(&format!(
            r##"{{"scene":{{"width":320,"height":180,"fps":30,"background":"#000000","texts":[]}},"audio":null,"streams":[
                {{"id":"a","file":"phone.mp4","srcStartSec":0,"rate":1,"from":0,"frames":600,"w":1080,"h":2340}}],"frames":[{frames}]}}"##
        ))
        .unwrap();
        let mut comp = Compositor::new(320, 180, "#000000").unwrap();
        let out = concat!(env!("CARGO_MANIFEST_DIR"), "/target/test-hilos.mp4");
        let mut feed = Feed::whole(layout, &media(""), comp.max_side(), BUDGET);
        let session = Session::open(&comp, &feed.scene, &Export::default(), out).unwrap();
        let cuda = session.cuda.clone();
        session.render(&mut comp, &mut feed).unwrap();
        assert_eq!(Arc::strong_count(&cuda), 1);
    }

    #[test]
    #[ignore = "necesita una GPU NVIDIA"]
    fn un_archivo_que_no_existe_da_un_error_legible() {
        let c = Compositor::new(64, 32, "#000000").unwrap();
        let cuda = Cuda::open(c.device()).unwrap();
        let s = Stream { frames: 30, w: 64, h: 32, ..Default::default() };
        let e = Decoder::open(&cuda, "/no/existe.mp4", &s, 30.0).err().unwrap().to_string();
        assert!(e.contains("No such file"), "{e}");
    }
}
