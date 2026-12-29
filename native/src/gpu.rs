//! Compositor wgpu: sube NV12 decodificado por NVDEC, compone con shaders/compose.wgsl (el mismo shader que
//! usa el navegador), convierte a NV12 en la GPU y lo lee de vuelta para NVENC con un anillo de buffers.

use crate::ffmpeg::{padded_row, strip_rows};
use crate::layout::{hex_color, Draw};
use crate::sharp::SOFT_FROM;
use crate::text::TextImage;
use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;

const COMPOSE: &str = include_str!("../../shaders/compose.wgsl");
const VIDEO_NV12: &str = include_str!("../../shaders/video_nv12.wgsl");
const RGB_TO_NV12: &str = include_str!("../../shaders/rgb_to_nv12.wgsl");
const SLOT: u64 = 256;
const MAX_DRAWS: u64 = 512;
pub const RING: usize = 3;

#[repr(C)]
#[derive(Clone, Copy, bytemuck::Pod, bytemuck::Zeroable)]
struct DrawUniform {
    quad: [f32; 4],
    rect: [f32; 4],
    color: [f32; 4],
    color2: [f32; 4],
    params: [f32; 4],
    extra: [f32; 4],
    canvas: [f32; 4],
    turn: [f32; 4],
}

impl DrawUniform {
    /// `canvas` y `turn` los pone `Compositor::push` según dónde se dibuje.
    fn new(quad: [f32; 4], rect: [f32; 4], color: [f32; 4], params: [f32; 4]) -> Self {
        Self { quad, rect, color, color2: [0.0; 4], params, extra: [0.0; 4], canvas: [0.0; 4], turn: [0.0; 4] }
    }
}

/// Giro y desplazamiento acumulados de los grupos: p' = R p + t.
#[derive(Clone, Copy)]
struct Turn {
    cos: f32,
    sin: f32,
    x: f32,
    y: f32,
}

impl Turn {
    const NONE: Self = Self { cos: 1.0, sin: 0.0, x: 0.0, y: 0.0 };

    fn apply(self, x: f32, y: f32) -> [f32; 2] {
        [self.cos * x - self.sin * y + self.x, self.sin * x + self.cos * y + self.y]
    }

    /// Un giro de `angle` en torno a (px, py) dentro de este.
    fn around(self, [angle, px, py]: [f32; 3]) -> Self {
        let (sin, cos) = angle.sin_cos();
        let [x, y] = self.apply(px - (cos * px - sin * py), py - (sin * px + cos * py));
        Self { cos: self.cos * cos - self.sin * sin, sin: self.sin * cos + self.cos * sin, x, y }
    }
}

/// Texturas de un texto: la de su tamaño y las ampliadas (con su ampliación, de menor a mayor), para cuando se dibuja
/// más grande.
struct Text {
    size: [u32; 2],
    view: wgpu::TextureView,
    /// Ver TextImage::bleed.
    bleed: [u32; 2],
    enlarged: Vec<(f32, [u32; 2], wgpu::TextureView)>,
}

impl Text {
    /// Textura ampliada con la que se dibuja a escala `scale` y su tamaño en pantalla: la menor que no haya que ampliar
    /// o, si no la hay, la más grande. None si basta la normal.
    fn enlarged(&self, scale: f32) -> Option<(&wgpu::TextureView, [f32; 2])> {
        if scale <= SOFT_FROM {
            return None;
        }
        let (k, [w, h], view) = self.enlarged.iter().find(|(k, ..)| *k >= scale).or(self.enlarged.last())?;
        Some((view, [*w as f32 / k * scale, *h as f32 / k * scale]))
    }
}

/// Destino de una lista de dibujo: el lienzo o la textura de una capa.
struct Target {
    view: wgpu::TextureView,
    /// Tamaño de la textura y punto del lienzo que cae en su esquina.
    canvas: [f32; 4],
    /// Parte del lienzo que hace falta pintar (x0, y0, x1, y1).
    area: [f32; 4],
}

/// Textura reutilizable de una capa; puede ser mayor que lo que se usa de ella.
#[derive(Clone)]
struct LayerTex {
    w: u32,
    h: u32,
    view: wgpu::TextureView,
}

/// Texturas de las capas por (profundidad, reducción, papel). Se conservan entre fotogramas y solo crecen.
type LayerPool = HashMap<(usize, u32, u8), LayerTex>;

struct Pass {
    view: wgpu::TextureView,
    clear: Option<wgpu::Color>,
    draws: Vec<(wgpu::RenderPipeline, wgpu::BindGroup)>,
}

/// Pasadas de un fotograma, en orden, y los uniformes de sus dibujos.
struct Recording<'a> {
    videos: HashMap<&'a str, (wgpu::TextureView, wgpu::TextureView)>,
    uniforms: Vec<DrawUniform>,
    passes: Vec<Pass>,
    layers: LayerPool,
}

/// Con más sigma que esto se difumina a la mitad de resolución (o a un cuarto...): cuesta mucho menos y no se nota.
const MAX_SIGMA: f32 = 6.0;
/// Por debajo de esto el desenfoque no mueve ni un nivel de color.
const MIN_SIGMA: f32 = 0.05;

struct SourceTex {
    w: u32,
    h: u32,
    full_range: bool,
    y: wgpu::Texture,
    uv: wgpu::Texture,
}

struct Readback {
    buf: wgpu::Buffer,
    ready: Arc<AtomicBool>,
    submission: Option<wgpu::SubmissionIndex>,
}

pub struct Compositor {
    pub adapter: wgpu::AdapterInfo,
    device: wgpu::Device,
    queue: wgpu::Queue,
    w: u32,
    h: u32,
    background: [f32; 4],
    shape: wgpu::RenderPipeline,
    image: wgpu::RenderPipeline,
    video: wgpu::RenderPipeline,
    layer: wgpu::RenderPipeline,
    halve: wgpu::RenderPipeline,
    blur: wgpu::RenderPipeline,
    to_y: wgpu::RenderPipeline,
    to_uv: wgpu::RenderPipeline,
    ubuf: wgpu::Buffer,
    sampler: wgpu::Sampler,
    canvas: wgpu::Texture,
    out_y: wgpu::Texture,
    out_uv: wgpu::Texture,
    sources: HashMap<String, SourceTex>,
    texts: HashMap<String, Text>,
    images: HashMap<String, (u32, u32, wgpu::TextureView)>,
    ring: Vec<Readback>,
    layers: LayerPool,
}

fn pipeline(device: &wgpu::Device, module: &wgpu::ShaderModule, vs: &str, fs: &str, format: wgpu::TextureFormat, blend: bool) -> wgpu::RenderPipeline {
    device.create_render_pipeline(&wgpu::RenderPipelineDescriptor {
        label: Some(fs),
        layout: None,
        vertex: wgpu::VertexState { module, entry_point: Some(vs), compilation_options: Default::default(), buffers: &[] },
        primitive: Default::default(),
        depth_stencil: None,
        multisample: Default::default(),
        fragment: Some(wgpu::FragmentState {
            module,
            entry_point: Some(fs),
            compilation_options: Default::default(),
            targets: &[Some(wgpu::ColorTargetState {
                format,
                blend: blend.then_some(wgpu::BlendState::PREMULTIPLIED_ALPHA_BLENDING),
                write_mask: wgpu::ColorWrites::ALL,
            })],
        }),
        multiview_mask: None,
        cache: None,
    })
}

fn texture(device: &wgpu::Device, w: u32, h: u32, format: wgpu::TextureFormat, usage: wgpu::TextureUsages) -> wgpu::Texture {
    device.create_texture(&wgpu::TextureDescriptor {
        label: None,
        size: wgpu::Extent3d { width: w, height: h, depth_or_array_layers: 1 },
        mip_level_count: 1,
        sample_count: 1,
        dimension: wgpu::TextureDimension::D2,
        format,
        usage,
        view_formats: &[],
    })
}

impl Compositor {
    pub fn new(w: u32, h: u32, background: &str) -> anyhow::Result<Self> {
        let instance = wgpu::Instance::new(wgpu::InstanceDescriptor::new_without_display_handle_from_env());
        let adapter = pollster::block_on(instance.request_adapter(&wgpu::RequestAdapterOptions {
            power_preference: wgpu::PowerPreference::HighPerformance,
            ..Default::default()
        }))?;
        let info = adapter.get_info();
        // Para compartir memoria con CUDA (zerocopy.rs); si el driver no lo tiene se queda en la ruta de tuberías.
        let wanted = if cfg!(feature = "zerocopy") { wgpu::Features::VULKAN_EXTERNAL_MEMORY_FD } else { wgpu::Features::empty() };
        let (device, queue) = pollster::block_on(adapter.request_device(&wgpu::DeviceDescriptor {
            required_features: adapter.features() & wanted,
            ..Default::default()
        }))?;
        let scope = device.push_error_scope(wgpu::ErrorFilter::Validation);
        let compose = device.create_shader_module(wgpu::ShaderModuleDescriptor {
            label: Some("compose"),
            source: wgpu::ShaderSource::Wgsl(format!("{COMPOSE}\n{VIDEO_NV12}").into()),
        });
        let convert = device.create_shader_module(wgpu::ShaderModuleDescriptor {
            label: Some("rgb_to_nv12"),
            source: wgpu::ShaderSource::Wgsl(RGB_TO_NV12.into()),
        });
        use wgpu::TextureFormat as F;
        use wgpu::TextureUsages as U;
        let s = Self {
            shape: pipeline(&device, &compose, "vs", "fs_shape", F::Rgba8Unorm, true),
            image: pipeline(&device, &compose, "vs", "fs_image", F::Rgba8Unorm, true),
            video: pipeline(&device, &compose, "vs", "fs_video", F::Rgba8Unorm, true),
            layer: pipeline(&device, &compose, "vs", "fs_layer", F::Rgba8Unorm, true),
            halve: pipeline(&device, &compose, "vs", "fs_layer", F::Rgba16Float, false),
            blur: pipeline(&device, &compose, "vs", "fs_blur", F::Rgba16Float, false),
            to_y: pipeline(&device, &convert, "vs_full", "fs_y", F::R8Unorm, false),
            to_uv: pipeline(&device, &convert, "vs_full", "fs_uv", F::Rg8Unorm, false),
            ubuf: device.create_buffer(&wgpu::BufferDescriptor {
                label: None,
                size: SLOT * MAX_DRAWS,
                usage: wgpu::BufferUsages::UNIFORM | wgpu::BufferUsages::COPY_DST,
                mapped_at_creation: false,
            }),
            sampler: device.create_sampler(&wgpu::SamplerDescriptor {
                mag_filter: wgpu::FilterMode::Linear,
                min_filter: wgpu::FilterMode::Linear,
                ..Default::default()
            }),
            canvas: texture(&device, w, h, F::Rgba8Unorm, U::RENDER_ATTACHMENT | U::TEXTURE_BINDING),
            out_y: texture(&device, w, h, F::R8Unorm, U::RENDER_ATTACHMENT | U::COPY_SRC),
            out_uv: texture(&device, w / 2, h / 2, F::Rg8Unorm, U::RENDER_ATTACHMENT | U::COPY_SRC),
            ring: (0..RING)
                .map(|_| Readback {
                    buf: device.create_buffer(&wgpu::BufferDescriptor {
                        label: None,
                        size: (padded_row(w) * h + padded_row(w) * h / 2) as u64,
                        usage: wgpu::BufferUsages::MAP_READ | wgpu::BufferUsages::COPY_DST,
                        mapped_at_creation: false,
                    }),
                    ready: Arc::new(AtomicBool::new(false)),
                    submission: None,
                })
                .collect(),
            sources: HashMap::new(),
            texts: HashMap::new(),
            images: HashMap::new(),
            layers: HashMap::new(),
            adapter: info,
            background: hex_color(background),
            device,
            queue,
            w,
            h,
        };
        if let Some(e) = pollster::block_on(scope.pop()) {
            anyhow::bail!("shaders inválidos: {e}");
        }
        Ok(s)
    }

    #[cfg(feature = "zerocopy")]
    pub fn device(&self) -> &wgpu::Device {
        &self.device
    }

    #[cfg(all(test, feature = "zerocopy"))]
    pub fn queue(&self) -> &wgpu::Queue {
        &self.queue
    }

    pub fn add_source(&mut self, name: &str, w: u32, h: u32, full_range: bool) {
        use wgpu::TextureFormat as F;
        let usage = wgpu::TextureUsages::TEXTURE_BINDING | wgpu::TextureUsages::COPY_DST;
        let y = texture(&self.device, w, h, F::R8Unorm, usage);
        let uv = texture(&self.device, w / 2, h / 2, F::Rg8Unorm, usage);
        self.sources.insert(name.into(), SourceTex { w, h, full_range, y, uv });
    }

    pub fn remove_source(&mut self, name: &str) {
        self.sources.remove(name);
    }

    fn rgba_texture(&self, img: &TextImage) -> (u32, u32, wgpu::TextureView) {
        let usage = wgpu::TextureUsages::TEXTURE_BINDING | wgpu::TextureUsages::COPY_DST;
        let tex = texture(&self.device, img.w, img.h, wgpu::TextureFormat::Rgba8Unorm, usage);
        self.write(&tex, &img.rgba, img.w * 4, img.w, img.h);
        (img.w, img.h, tex.create_view(&Default::default()))
    }

    /// Texto ya rasterizado (RGBA premultiplicado).
    pub fn add_text(&mut self, id: &str, img: &TextImage) {
        let (w, h, view) = self.rgba_texture(img);
        self.texts.insert(id.into(), Text { size: [w, h], view, bleed: img.bleed, enlarged: vec![] });
    }

    /// Imagen (RGBA premultiplicado), dibujada en el quad que indique cada fotograma.
    pub fn add_image(&mut self, id: &str, img: &TextImage) {
        let t = self.rgba_texture(img);
        self.images.insert(id.into(), t);
    }

    /// El mismo texto rasterizado `k` veces más grande, para los dibujos que lo amplían.
    pub fn add_enlarged(&mut self, id: &str, k: f32, img: &TextImage) {
        let (w, h, view) = self.rgba_texture(img);
        let all = &mut self.texts.get_mut(id).expect("texto sin raster normal").enlarged;
        all.push((k, [w, h], view));
        all.sort_by(|a, b| a.0.total_cmp(&b.0));
        // Los datos se copian ya: si no, se acumulan en RAM hasta el primer fotograma.
        self.queue.submit([]);
    }

    /// Tamaño del raster normal de un texto.
    pub fn text_size(&self, id: &str) -> [u32; 2] {
        self.texts.get(id).map_or([0, 0], |t| t.size)
    }

    /// Lado máximo de una textura.
    pub fn max_side(&self) -> u32 {
        self.device.limits().max_texture_dimension_2d
    }

    fn write(&self, tex: &wgpu::Texture, data: &[u8], bytes_per_row: u32, w: u32, h: u32) {
        self.queue.write_texture(
            tex.as_image_copy(),
            data,
            wgpu::TexelCopyBufferLayout { offset: 0, bytes_per_row: Some(bytes_per_row), rows_per_image: None },
            wgpu::Extent3d { width: w, height: h, depth_or_array_layers: 1 },
        );
    }

    /// Sube un fotograma NV12 (plano Y y plano UV entrelazado) de una fuente.
    pub fn upload(&self, name: &str, nv12: &[u8]) {
        let s = &self.sources[name];
        let y_len = (s.w * s.h) as usize;
        self.write(&s.y, &nv12[..y_len], s.w, s.w, s.h);
        self.write(&s.uv, &nv12[y_len..], s.w, s.w / 2, s.h / 2);
    }

    fn bind(&self, pipe: &wgpu::RenderPipeline, slot: u64, extra: &[(u32, wgpu::BindingResource)]) -> wgpu::BindGroup {
        let mut entries = vec![wgpu::BindGroupEntry {
            binding: 0,
            resource: wgpu::BindingResource::Buffer(wgpu::BufferBinding {
                buffer: &self.ubuf,
                offset: slot * SLOT,
                size: wgpu::BufferSize::new(std::mem::size_of::<DrawUniform>() as u64),
            }),
        }];
        entries.extend(extra.iter().map(|(binding, r)| wgpu::BindGroupEntry { binding: *binding, resource: r.clone() }));
        self.device.create_bind_group(&wgpu::BindGroupDescriptor { label: None, layout: &pipe.get_bind_group_layout(0), entries: &entries })
    }

    /// Compone un fotograma en el hueco `slot` del anillo y encola su lectura.
    pub fn render(&mut self, draws: &[Draw], slot: usize) {
        let buf = self.ring[slot].buf.clone();
        let submission = self.submit(draws, &[], &buf);
        let rb = &self.ring[slot];
        let ready = rb.ready.clone();
        ready.store(false, Ordering::Release);
        rb.buf.slice(..).map_async(wgpu::MapMode::Read, move |r| {
            r.expect("map_async");
            ready.store(true, Ordering::Release);
        });
        self.ring[slot].submission = Some(submission);
    }

    /// Rectángulos de un texto en el lienzo: el del raster y el de su píldora, si la tiene.
    fn text_quads(&self, d: &Draw) -> ([f32; 4], Option<[f32; 4]>) {
        let Draw::Text { id, cx, cy, bg, anchor_bottom, scale, align_left, .. } = d else { unreachable!("no es un texto") };
        let Text { size: [w, h], bleed, .. } = &self.texts[id];
        // La caja del texto, sin la tinta que sobresale: con ella se coloca y se mide la píldora.
        let (bx, by) = (bleed[0] as f32 * scale, bleed[1] as f32 * scale);
        let (w, h) = (*w as f32 * scale - 2.0 * bx, *h as f32 * scale - 2.0 * by);
        let pad_y = bg.as_ref().map_or(0.0, |b| b.pad_y);
        // anchor_bottom: `cy` es el borde inferior (de la píldora si la hay), no el centro.
        let ty = if *anchor_bottom { cy - pad_y - h / 2.0 } else { *cy };
        let x0 = if *align_left { *cx } else { cx - w / 2.0 };
        let y0 = ty - h / 2.0;
        let pill = bg.as_ref().map(|b| [x0 - b.pad_x, y0 - b.pad_y, w + 2.0 * b.pad_x, h + 2.0 * b.pad_y]);
        ([x0 - bx, y0 - by, w + 2.0 * bx, h + 2.0 * by], pill)
    }

    /// Caja del lienzo (x0, y0, x1, y1) que pueden tocar unos dibujos, o None si no hay ninguno.
    fn bounds(&self, draws: &[Draw], turn: Turn) -> Option<[f32; 4]> {
        let union = |a: [f32; 4], b: [f32; 4]| [a[0].min(b[0]), a[1].min(b[1]), a[2].max(b[2]), a[3].max(b[3])];
        let turned = |[x, y, w, h]: [f32; 4]| {
            let c = [turn.apply(x, y), turn.apply(x + w, y), turn.apply(x, y + h), turn.apply(x + w, y + h)];
            let edge = |k: usize, pick: fn(f32, f32) -> f32| c.iter().map(|p| p[k]).reduce(pick).unwrap();
            [edge(0, f32::min) - 1.0, edge(1, f32::min) - 1.0, edge(0, f32::max) + 1.0, edge(1, f32::max) + 1.0]
        };
        draws
            .iter()
            .filter_map(|d| match d {
                Draw::Shape { quad, .. } | Draw::Video { quad, .. } | Draw::Image { quad, .. } => Some(turned(*quad)),
                Draw::Text { .. } => {
                    let (quad, pill) = self.text_quads(d);
                    Some(pill.map_or(turned(quad), |p| union(turned(quad), turned(p))))
                }
                Draw::Group { draws, rotate, blur, .. } => {
                    let m = 3.0 * blur;
                    self.bounds(draws, rotate.map_or(turn, |r| turn.around(r))).map(|b| [b[0] - m, b[1] - m, b[2] + m, b[3] + m])
                }
            })
            .reduce(union)
    }

    /// Añade un dibujo a la pasada en curso.
    fn push(&self, rec: &mut Recording, pipe: &wgpu::RenderPipeline, mut u: DrawUniform, turn: Turn, canvas: [f32; 4], extra: &[(u32, wgpu::BindingResource)]) {
        u.canvas = canvas;
        u.turn = [turn.cos, turn.sin, turn.x, turn.y];
        let group = self.bind(pipe, rec.uniforms.len() as u64, extra);
        rec.uniforms.push(u);
        rec.passes.last_mut().expect("sin pasada").draws.push((pipe.clone(), group));
    }

    /// Traduce una lista de dibujo a dibujos sobre `to` (y a las pasadas de sus capas).
    fn record(&self, rec: &mut Recording, draws: &[Draw], turn: Turn, to: &Target, depth: usize) {
        let samp = wgpu::BindingResource::Sampler(&self.sampler);
        for d in draws {
            match d {
                Draw::Shape { quad, rect, radius, softness, color, opacity, gradient, stroke, cutout } => {
                    let mut u = DrawUniform::new(*quad, *rect, *color, [*radius, *softness, *opacity, 0.0]);
                    if let Some(g) = gradient {
                        u.color2 = g.to;
                        u.extra = [g.dir[0], g.dir[1], 1.0, 0.0];
                    }
                    u.extra[3] = *stroke;
                    if let Some(c) = cutout {
                        u.color2 = *c;
                        u.extra[2] = 2.0;
                    }
                    self.push(rec, &self.shape, u, turn, to.canvas, &[]);
                }
                Draw::Video { source, quad, rect, radius, softness, opacity, uv } => {
                    let (y_plane, uv_plane) = rec.videos[source.as_str()].clone();
                    let full = if self.sources[source].full_range { 1.0 } else { 0.0 };
                    let mut u = DrawUniform::new(*quad, *rect, [0.0; 4], [*radius, *softness, *opacity, full]);
                    u.color2 = *uv;
                    let extra = [(1, samp.clone()), (4, wgpu::BindingResource::TextureView(&y_plane)), (5, wgpu::BindingResource::TextureView(&uv_plane))];
                    self.push(rec, &self.video, u, turn, to.canvas, &extra);
                }
                Draw::Text { id, opacity, bg, scale, .. } => {
                    let (mut quad, pill) = self.text_quads(d);
                    if let (Some(b), Some(pill)) = (bg, pill) {
                        let u = DrawUniform::new(pill, pill, b.color, [b.radius, 1.0, *opacity, 0.0]);
                        self.push(rec, &self.shape, u, turn, to.canvas, &[]);
                    }
                    let text = &self.texts[id];
                    let mut view = &text.view;
                    if let Some((larger, size)) = text.enlarged(*scale) {
                        view = larger;
                        [quad[2], quad[3]] = size;
                    }
                    let u = DrawUniform::new(quad, quad, [0.0; 4], [0.0, 1.0, *opacity, 0.0]);
                    let extra = [(1, samp.clone()), (2, wgpu::BindingResource::TextureView(view))];
                    self.push(rec, &self.image, u, turn, to.canvas, &extra);
                }
                Draw::Image { id, quad, radius, opacity } => {
                    let u = DrawUniform::new(*quad, *quad, [0.0; 4], [*radius, 1.0, *opacity, 0.0]);
                    let extra = [(1, samp.clone()), (2, wgpu::BindingResource::TextureView(&self.images[id].2))];
                    self.push(rec, &self.image, u, turn, to.canvas, &extra);
                }
                Draw::Group { draws, rotate, blur, opacity } => {
                    let turn = rotate.map_or(turn, |r| turn.around(r));
                    if *blur > MIN_SIGMA || *opacity < 1.0 {
                        self.record_layer(rec, draws, turn, *blur, *opacity, to, depth);
                    } else {
                        self.record(rec, draws, turn, to, depth);
                    }
                }
            }
        }
    }

    /// Pinta `draws` en su propia textura, la difumina y la mezcla sobre `to`. Todo en px del lienzo: el giro ya está
    /// aplicado (una gaussiana es igual en todas las direcciones).
    #[allow(clippy::too_many_arguments)]
    fn record_layer(&self, rec: &mut Recording, draws: &[Draw], turn: Turn, sigma: f32, opacity: f32, to: &Target, depth: usize) {
        let Some(b) = self.bounds(draws, turn) else { return };
        let levels = if sigma > MAX_SIGMA { (sigma / MAX_SIGMA).log2().ceil() as u32 } else { 0 };
        let f = (1u32 << levels) as f32;
        // Hace falta lo que se ve más 3 sigmas alrededor: lo que queda fuera del lienzo también tiñe el borde. La esquina
        // va a múltiplos de `f` para que la reducción no tiemble cuando el contenido se mueve.
        let limit = self.device.limits().max_texture_dimension_2d as f32;
        let (reach, a) = (3.0 * sigma, to.area);
        let span = |k: usize| {
            let m = reach.min((limit - (a[k + 2] - a[k])) / 2.0 - f).max(0.0);
            let lo = (b[k] - reach).max(a[k] - m);
            let hi = (b[k + 2] + reach).min(a[k + 2] + m);
            ((lo / f).floor() * f, (hi / f).ceil() * f)
        };
        let ((x0, x1), (y0, y1)) = (span(0), span(1));
        if x1 <= x0 || y1 <= y0 {
            return;
        }
        let mut dims = [(x1 - x0) as u32, (y1 - y0) as u32];
        let mut src = self.layer_tex(rec, (depth, 0, 0), dims);
        let inner = Target { view: src.view.clone(), canvas: [src.w as f32, src.h as f32, x0, y0], area: [x0, y0, x1, y1] };
        rec.passes.push(Pass { view: src.view.clone(), clear: Some(wgpu::Color::TRANSPARENT), draws: Vec::new() });
        self.record(rec, draws, turn, &inner, depth + 1);

        for level in 1..=levels {
            let half = dims.map(|v| v / 2);
            let dst = self.layer_tex(rec, (depth, level, 0), half);
            self.filter(rec, &self.halve, (&src, dims), (&dst, half), [0.0, 0.0, 1.0, 0.0]);
            (src, dims) = (dst, half);
        }
        if sigma > MIN_SIGMA {
            // Reducir y volver a ampliar ya difumina un poco: una varianza de f² / 4.
            let s = ((sigma / f).powi(2) - if levels > 0 { 0.25 } else { 0.0 }).sqrt();
            for (role, step) in [(1, [1.0, 0.0]), (2, [0.0, 1.0])] {
                let dst = self.layer_tex(rec, (depth, levels, role), dims);
                let params = [step[0] / src.w as f32, step[1] / src.h as f32, 0.0, s];
                self.filter(rec, &self.blur, (&src, dims), (&dst, dims), params);
                src = dst;
            }
        }

        rec.passes.push(Pass { view: to.view.clone(), clear: None, draws: Vec::new() });
        let quad = [x0, y0, x1 - x0, y1 - y0];
        let mut u = DrawUniform::new(quad, quad, [0.0; 4], [0.0, 1.0, opacity, 0.0]);
        u.color2 = [0.0, 0.0, dims[0] as f32 / src.w as f32, dims[1] as f32 / src.h as f32];
        self.push(rec, &self.layer, u, Turn::NONE, to.canvas, &self.sampled(&src));
    }

    /// Una pasada que llena la parte `to.1` de una textura leyendo la parte `from.1` de otra.
    fn filter(&self, rec: &mut Recording, pipe: &wgpu::RenderPipeline, from: (&LayerTex, [u32; 2]), to: (&LayerTex, [u32; 2]), params: [f32; 4]) {
        let quad = [0.0, 0.0, to.1[0] as f32, to.1[1] as f32];
        let mut u = DrawUniform::new(quad, quad, [0.0; 4], params);
        u.color2 = [0.0, 0.0, from.1[0] as f32 / from.0.w as f32, from.1[1] as f32 / from.0.h as f32];
        rec.passes.push(Pass { view: to.0.view.clone(), clear: Some(wgpu::Color::TRANSPARENT), draws: Vec::new() });
        self.push(rec, pipe, u, Turn::NONE, [to.0.w as f32, to.0.h as f32, 0.0, 0.0], &self.sampled(from.0));
    }

    fn sampled<'a>(&'a self, tex: &'a LayerTex) -> [(u32, wgpu::BindingResource<'a>); 2] {
        [(1, wgpu::BindingResource::Sampler(&self.sampler)), (2, wgpu::BindingResource::TextureView(&tex.view))]
    }

    /// Textura de una capa con sitio para `dims`; el contenido va en 8 bits, como el lienzo, y lo difuminado en 16.
    fn layer_tex(&self, rec: &mut Recording, key: (usize, u32, u8), [w, h]: [u32; 2]) -> LayerTex {
        let old = rec.layers.get(&key).map_or((0, 0), |t| (t.w, t.h));
        if old.0 < w || old.1 < h {
            use wgpu::TextureFormat as F;
            let limit = self.device.limits().max_texture_dimension_2d;
            let (w, h) = (w.next_multiple_of(256).min(limit).max(old.0), h.next_multiple_of(256).min(limit).max(old.1));
            let format = if (key.1, key.2) == (0, 0) { F::Rgba8Unorm } else { F::Rgba16Float };
            let tex = texture(&self.device, w, h, format, wgpu::TextureUsages::RENDER_ATTACHMENT | wgpu::TextureUsages::TEXTURE_BINDING);
            rec.layers.insert(key, LayerTex { w, h, view: tex.create_view(&Default::default()) });
        }
        rec.layers[&key].clone()
    }

    /// Compone un fotograma y deja su NV12 en `dst`, con filas de `padded_row(w)` bytes. `uploads` son fotogramas NV12
    /// que ya están en la GPU (mismo formato) y se copian antes a la textura de su fuente.
    pub fn submit(&mut self, draws: &[Draw], uploads: &[(&str, &wgpu::Buffer)], dst: &wgpu::Buffer) -> wgpu::SubmissionIndex {
        let layers = std::mem::take(&mut self.layers);
        let canvas_view = self.canvas.create_view(&Default::default());
        let [r, g, b, a] = self.background.map(|v| v as f64);
        let videos = self
            .sources
            .iter()
            .map(|(k, s)| (k.as_str(), (s.y.create_view(&Default::default()), s.uv.create_view(&Default::default()))))
            .collect();
        let background = Pass { view: canvas_view.clone(), clear: Some(wgpu::Color { r, g, b, a }), draws: Vec::new() };
        let mut rec = Recording { videos, uniforms: Vec::new(), passes: vec![background], layers };
        let (w, h) = (self.w as f32, self.h as f32);
        let to = Target { view: canvas_view.clone(), canvas: [w, h, 0.0, 0.0], area: [0.0, 0.0, w, h] };
        self.record(&mut rec, draws, Turn::NONE, &to, 0);
        let Recording { uniforms, passes, layers, .. } = rec;
        assert!(uniforms.len() as u64 <= MAX_DRAWS, "demasiadas primitivas en un fotograma: {}", uniforms.len());
        let mut padded = vec![0u8; uniforms.len() * SLOT as usize];
        for (i, u) in uniforms.iter().enumerate() {
            let b = bytemuck::bytes_of(u);
            padded[i * SLOT as usize..i * SLOT as usize + b.len()].copy_from_slice(b);
        }
        self.queue.write_buffer(&self.ubuf, 0, &padded);

        let mut enc = self.device.create_command_encoder(&Default::default());
        for (name, buffer) in uploads {
            let s = &self.sources[*name];
            let row = padded_row(s.w);
            for (tex, offset) in [(&s.y, 0), (&s.uv, (row * s.h) as u64)] {
                enc.copy_buffer_to_texture(
                    wgpu::TexelCopyBufferInfo {
                        buffer,
                        layout: wgpu::TexelCopyBufferLayout { offset, bytes_per_row: Some(row), rows_per_image: None },
                    },
                    tex.as_image_copy(),
                    tex.size(),
                );
            }
        }
        for p in passes.iter().filter(|p| p.clear.is_some() || !p.draws.is_empty()) {
            let mut pass = enc.begin_render_pass(&wgpu::RenderPassDescriptor {
                label: Some("compose"),
                color_attachments: &[Some(wgpu::RenderPassColorAttachment {
                    view: &p.view,
                    depth_slice: None,
                    resolve_target: None,
                    ops: wgpu::Operations { load: p.clear.map_or(wgpu::LoadOp::Load, wgpu::LoadOp::Clear), store: wgpu::StoreOp::Store },
                })],
                ..Default::default()
            });
            for (pipe, group) in &p.draws {
                pass.set_pipeline(pipe);
                pass.set_bind_group(0, group, &[]);
                pass.draw(0..6, 0..1);
            }
        }
        let canvas_group = |pipe: &wgpu::RenderPipeline| {
            self.device.create_bind_group(&wgpu::BindGroupDescriptor {
                label: None,
                layout: &pipe.get_bind_group_layout(0),
                entries: &[wgpu::BindGroupEntry { binding: 0, resource: wgpu::BindingResource::TextureView(&canvas_view) }],
            })
        };
        for (pipe, target) in [(&self.to_y, &self.out_y), (&self.to_uv, &self.out_uv)] {
            let view = target.create_view(&Default::default());
            let mut pass = enc.begin_render_pass(&wgpu::RenderPassDescriptor {
                label: Some("nv12"),
                color_attachments: &[Some(wgpu::RenderPassColorAttachment {
                    view: &view,
                    depth_slice: None,
                    resolve_target: None,
                    ops: wgpu::Operations { load: wgpu::LoadOp::Clear(wgpu::Color::BLACK), store: wgpu::StoreOp::Store },
                })],
                ..Default::default()
            });
            pass.set_pipeline(pipe);
            pass.set_bind_group(0, &canvas_group(pipe), &[]);
            pass.draw(0..3, 0..1);
        }
        let row = padded_row(self.w);
        for (tex, offset, h) in [(&self.out_y, 0u64, self.h), (&self.out_uv, (row * self.h) as u64, self.h / 2)] {
            enc.copy_texture_to_buffer(
                tex.as_image_copy(),
                wgpu::TexelCopyBufferInfo {
                    buffer: dst,
                    layout: wgpu::TexelCopyBufferLayout { offset, bytes_per_row: Some(row), rows_per_image: None },
                },
                wgpu::Extent3d { width: tex.width(), height: h, depth_or_array_layers: 1 },
            );
        }
        let submission = self.queue.submit([enc.finish()]);
        self.layers = layers;
        submission
    }

    /// Espera la lectura del hueco `slot` y devuelve el NV12 compacto (sin relleno de fila).
    pub fn read(&mut self, slot: usize) -> anyhow::Result<Vec<u8>> {
        let rb = &mut self.ring[slot];
        let idx = rb.submission.take().expect("hueco sin render");
        while !rb.ready.load(Ordering::Acquire) {
            self.device.poll(wgpu::PollType::Wait { submission_index: Some(idx.clone()), timeout: None })?;
        }
        let row = padded_row(self.w) as usize;
        let (w, h) = (self.w as usize, self.h as usize);
        let mut out = Vec::with_capacity(w * h * 3 / 2);
        {
            let data = rb.buf.slice(..).get_mapped_range()?;
            strip_rows(&data, w, row, h, &mut out);
            strip_rows(&data[row * h..], w, row, h / 2, &mut out);
        }
        rb.buf.unmap();
        Ok(out)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    #[ignore = "necesita una GPU NVIDIA"]
    fn usa_la_nvidia_y_los_shaders_validan() {
        let c = Compositor::new(64, 32, "#F4F1EC").unwrap();
        assert_eq!(c.adapter.vendor, 0x10DE, "adaptador: {:?}", c.adapter);
    }

    #[test]
    #[ignore = "necesita una GPU NVIDIA"]
    fn compone_y_devuelve_nv12_con_la_luma_esperada() {
        let mut c = Compositor::new(64, 32, "#F4F1EC").unwrap();
        let black = Draw::Shape {
            quad: [0.0, 0.0, 16.0, 16.0],
            rect: [0.0, 0.0, 16.0, 16.0],
            radius: 0.0,
            softness: 1.0,
            color: [0.0, 0.0, 0.0, 1.0],
            opacity: 1.0,
            gradient: None,
            stroke: 0.0,
            cutout: None,
        };
        c.render(&[black], 0);
        let nv12 = c.read(0).unwrap();
        assert_eq!(nv12.len(), 64 * 32 * 3 / 2);
        let y = |x: usize, yy: usize| nv12[yy * 64 + x] as i32;
        assert!((y(40, 20) - 223).abs() <= 1, "fondo Y={}", y(40, 20));
        assert!((y(4, 4) - 16).abs() <= 1, "negro Y={}", y(4, 4));
        let uv = &nv12[64 * 32..];
        assert!((uv[2 * 2] as i32 - 128).abs() <= 1, "negro sin croma");
    }

    #[test]
    #[ignore = "necesita una GPU NVIDIA"]
    fn stroke_pinta_solo_el_borde_de_la_forma() {
        let mut c = Compositor::new(64, 32, "#F4F1EC").unwrap();
        let ring = Draw::Shape {
            quad: [8.0, 8.0, 16.0, 16.0],
            rect: [8.0, 8.0, 16.0, 16.0],
            radius: 4.0,
            softness: 1.0,
            color: [0.0, 0.0, 0.0, 1.0],
            opacity: 1.0,
            gradient: None,
            stroke: 3.0,
            cutout: None,
        };
        c.render(&[ring], 0);
        let nv12 = c.read(0).unwrap();
        let y = |x: usize, yy: usize| nv12[yy * 64 + x] as i32;
        assert!((y(9, 16) - 16).abs() <= 2, "borde izquierdo negro Y={}", y(9, 16));
        assert!((y(16, 16) - 223).abs() <= 1, "dentro se ve el fondo Y={}", y(16, 16));
        assert!((y(40, 16) - 223).abs() <= 1, "fuera, fondo Y={}", y(40, 16));
    }

    #[test]
    #[ignore = "necesita una GPU NVIDIA"]
    fn cutout_deja_ver_el_fondo_dentro_de_la_caja_de_la_sombra() {
        let mut c = Compositor::new(64, 32, "#F4F1EC").unwrap();
        let shadow = Draw::Shape {
            quad: [0.0, 0.0, 32.0, 32.0],
            rect: [4.0, 4.0, 24.0, 24.0],
            radius: 0.0,
            softness: 1.0,
            color: [0.0, 0.0, 0.0, 1.0],
            opacity: 1.0,
            gradient: None,
            stroke: 0.0,
            cutout: Some([12.0, 12.0, 8.0, 8.0]),
        };
        c.render(&[shadow], 0);
        let nv12 = c.read(0).unwrap();
        let y = |x: usize, yy: usize| nv12[yy * 64 + x] as i32;
        assert!((y(6, 6) - 16).abs() <= 2, "sombra Y={}", y(6, 6));
        assert!((y(16, 16) - 223).abs() <= 1, "recortada Y={}", y(16, 16));
    }

    #[test]
    #[ignore = "necesita una GPU NVIDIA"]
    fn dibuja_la_pildora_del_texto_anclada_abajo() {
        let mut c = Compositor::new(64, 32, "#F4F1EC").unwrap();
        c.add_text("t", &TextImage { w: 20, h: 8, rgba: vec![0; 20 * 8 * 4], bleed: [0, 0] });
        let pill = Draw::Text {
            id: "t".into(),
            cx: 32.0,
            cy: 32.0,
            opacity: 1.0,
            bg: Some(crate::layout::TextBg { color: [0.0, 0.0, 0.0, 1.0], pad_x: 4.0, pad_y: 4.0, radius: 0.0 }),
            anchor_bottom: true,
            scale: 1.0,
            align_left: false,
        };
        c.render(&[pill], 0);
        let nv12 = c.read(0).unwrap();
        let y = |x: usize, yy: usize| nv12[yy * 64 + x] as i32;
        assert!((y(32, 26) - 16).abs() <= 1, "dentro de la píldora Y={}", y(32, 26));
        assert!((y(32, 10) - 223).abs() <= 1, "encima de la píldora Y={}", y(32, 10));
    }

    #[test]
    #[ignore = "necesita una GPU NVIDIA"]
    fn la_tinta_que_se_sale_de_la_caja_no_mueve_el_texto_ni_agranda_la_pildora() {
        // Textura de 20x16 con 6 columnas y 4 filas de más por lado: la caja mide 8x8.
        let mut c = Compositor::new(64, 32, "#FFFFFF").unwrap();
        let ink = |x: usize| if x < 6 { [255u8; 4] } else { [0u8; 4] }; // blanca solo en el margen izquierdo
        c.add_text("t", &TextImage { w: 20, h: 16, rgba: (0..20 * 16).flat_map(|i| ink(i % 20)).collect(), bleed: [6, 4] });
        let bg = crate::layout::TextBg { color: [0.0, 0.0, 0.0, 1.0], pad_x: 10.0, pad_y: 0.0, radius: 0.0 };
        c.render(&[Draw::Text { id: "t".into(), cx: 20.0, cy: 32.0, opacity: 1.0, bg: Some(bg), anchor_bottom: true, scale: 1.0, align_left: true }], 0);
        let out = c.read(0).unwrap();
        // La caja va de x=20 a 28 y de y=24 a 32; la píldora, de x=10 a 38. La tinta sobresale de x=14 a 20.
        assert!(luma(&out, 64, 12, 28) < 40 && luma(&out, 64, 36, 28) < 40, "la píldora sale de la caja");
        assert!(luma(&out, 64, 24, 20) > 220, "la píldora no crece hacia arriba");
        assert!(luma(&out, 64, 17, 28) > 220, "la tinta se ve fuera de la caja");
        assert!(luma(&out, 64, 24, 28) < 40, "la caja empieza en cx");
    }

    fn luma(nv12: &[u8], w: usize, x: usize, y: usize) -> i32 {
        nv12[y * w + x] as i32
    }

    #[test]
    #[ignore = "necesita una GPU NVIDIA"]
    fn pinta_un_degradado_lineal_en_la_direccion_pedida() {
        let mut c = Compositor::new(64, 32, "#808080").unwrap();
        let g = Draw::Shape {
            quad: [0.0, 0.0, 64.0, 32.0],
            rect: [0.0, 0.0, 64.0, 32.0],
            radius: 0.0,
            softness: 1.0,
            color: [0.0, 0.0, 0.0, 1.0],
            opacity: 1.0,
            gradient: Some(crate::layout::Gradient { to: [1.0, 1.0, 1.0, 1.0], dir: [1.0, 0.0] }),
            stroke: 0.0,
            cutout: None,
        };
        c.render(&[g], 0);
        let nv12 = c.read(0).unwrap();
        assert!(luma(&nv12, 64, 2, 16) < 30, "izquierda casi negra: {}", luma(&nv12, 64, 2, 16));
        assert!(luma(&nv12, 64, 61, 16) > 220, "derecha casi blanca: {}", luma(&nv12, 64, 61, 16));
        assert!((luma(&nv12, 64, 32, 16) - 126).abs() < 12, "centro gris: {}", luma(&nv12, 64, 32, 16));
    }

    #[test]
    #[ignore = "necesita una GPU NVIDIA"]
    fn recorta_el_video_con_uv() {
        let mut c = Compositor::new(64, 32, "#808080").unwrap();
        // Fuente 16x8 NV12: mitad izquierda negra (Y=16), mitad derecha blanca (Y=235), croma neutro.
        let (w, h) = (16usize, 8usize);
        let mut nv12 = vec![0u8; w * h * 3 / 2];
        for y in 0..h {
            for x in 0..w {
                nv12[y * w + x] = if x < w / 2 { 16 } else { 235 };
            }
        }
        nv12[w * h..].fill(128);
        c.add_source("v", w as u32, h as u32, false);
        c.upload("v", &nv12);
        let right_half = Draw::Video {
            source: "v".into(),
            quad: [0.0, 0.0, 64.0, 32.0],
            rect: [0.0, 0.0, 64.0, 32.0],
            radius: 0.0,
            softness: 1.0,
            opacity: 1.0,
            uv: [0.5, 0.0, 1.0, 1.0],
        };
        c.render(&[right_half], 0);
        let out = c.read(0).unwrap();
        assert!(luma(&out, 64, 4, 16) > 220, "con uv solo se ve la mitad blanca: {}", luma(&out, 64, 4, 16));
    }

    #[test]
    #[ignore = "necesita una GPU NVIDIA"]
    fn escala_el_texto_y_redondea_las_imagenes() {
        let mut c = Compositor::new(64, 32, "#000000").unwrap();
        c.add_text("t", &TextImage { w: 8, h: 8, rgba: vec![255; 8 * 8 * 4], bleed: [0, 0] });
        c.add_image("img", &TextImage { w: 8, h: 8, rgba: vec![255; 8 * 8 * 4], bleed: [0, 0] });
        let text = Draw::Text { id: "t".into(), cx: 16.0, cy: 16.0, opacity: 1.0, bg: None, anchor_bottom: false, scale: 2.0, align_left: false };
        let img = Draw::Image { id: "img".into(), quad: [40.0, 4.0, 24.0, 24.0], radius: 12.0, opacity: 1.0 };
        c.render(&[text, img], 0);
        let out = c.read(0).unwrap();
        assert!(luma(&out, 64, 10, 16) > 220, "escala 2: el cuadrado de 8 px cubre 16 px");
        assert!(luma(&out, 64, 52, 16) > 220, "centro de la imagen visible");
        assert!(luma(&out, 64, 41, 5) < 40, "esquina recortada por el radio");
    }

    #[test]
    #[ignore = "necesita una GPU NVIDIA"]
    fn un_texto_ampliado_usa_su_raster_grande_en_el_mismo_sitio() {
        // El normal es gris y los grandes, blancos; los dos ocupan lo mismo en pantalla.
        let flat = |w: u32, h: u32, v: u8| TextImage { w, h, rgba: [v, v, v, 255].repeat((w * h) as usize), bleed: [0, 0] };
        let mut c = Compositor::new(64, 64, "#000000").unwrap();
        c.add_text("t", &flat(9, 9, 128));
        c.add_enlarged("t", 1.5, &flat(14, 14, 255)); // 9 x 1,5 = 13,5: el raster se redondea hacia arriba
        c.add_enlarged("t", 3.0, &flat(27, 27, 200));
        let mut at = |scale: f32| {
            c.render(&[Draw::Text { id: "t".into(), cx: 10.0, cy: 32.0, opacity: 1.0, bg: None, anchor_bottom: false, scale, align_left: true }], 0);
            let out = c.read(0).unwrap();
            let row: Vec<i32> = (0..64).map(|x| luma(&out, 64, x, 32)).collect();
            (row[12], row.iter().filter(|v| **v > 60).count())
        };
        let (gray, w) = at(1.0);
        assert!((100..160).contains(&gray) && w == 9, "a su tamaño, el normal: {gray}, {w} px");
        let (gray, w) = at(1.2);
        assert!((100..160).contains(&gray) && (10..=11).contains(&w), "a 1,2 aún basta el normal: {gray}, {w} px");
        let (white, w) = at(1.5);
        assert!(white > 225 && (13..=14).contains(&w), "a 1,5, el de 1,5: {white}, {w} px");
        let (light, w) = at(3.0);
        assert!((170..200).contains(&light) && w == 27, "a 3, el de 3: {light}, {w} px");
        let (light, w) = at(2.0);
        assert!((170..200).contains(&light) && w == 18, "a 2, el siguiente más grande: {light}, {w} px");
        let (light, w) = at(5.0);
        assert!((170..200).contains(&light) && w == 45, "más allá del último, el último: {light}, {w} px");
    }

    #[test]
    #[ignore = "necesita una GPU NVIDIA"]
    fn el_texto_alineado_a_la_izquierda_empieza_en_cx() {
        let mut c = Compositor::new(64, 32, "#000000").unwrap();
        c.add_text("t", &TextImage { w: 8, h: 8, rgba: vec![255; 8 * 8 * 4], bleed: [0, 0] });
        let left = Draw::Text { id: "t".into(), cx: 40.0, cy: 16.0, opacity: 1.0, bg: None, anchor_bottom: false, scale: 1.0, align_left: true };
        c.render(&[left], 0);
        let out = c.read(0).unwrap();
        assert!(luma(&out, 64, 44, 16) > 220, "cubre de x=40 a x=48");
        assert!(luma(&out, 64, 37, 16) < 40, "no se extiende a la izquierda de cx");
    }

    #[test]
    #[ignore = "necesita una GPU NVIDIA"]
    fn la_sombra_se_difumina_con_una_gaussiana_como_box_shadow() {
        // CSS: un blur de B px es una gaussiana de sigma B/2. Se compara con la convolución hecha a fuerza bruta.
        const N: usize = 256;
        for (rect, radius, blur) in [([64.0f32, 64.0, 128.0, 128.0], 24.0f32, 40.0f32), ([88.0, 104.0, 80.0, 48.0], 24.0, 60.0), ([64.0, 64.0, 128.0, 128.0], 0.0, 8.0)] {
            let mut c = Compositor::new(N as u32, N as u32, "#FFFFFF").unwrap();
            let shadow = Draw::Shape {
                quad: [0.0, 0.0, N as f32, N as f32],
                rect,
                radius,
                softness: blur,
                color: [0.0, 0.0, 0.0, 1.0],
                opacity: 1.0,
                gradient: None,
                stroke: 0.0,
                cutout: None,
            };
            c.render(&[shadow], 0);
            let nv12 = c.read(0).unwrap();
            let inside = |x: f32, y: f32| {
                let past = |p: f32, o: f32, l: f32| (p - (o + l / 2.0)).abs() - l / 2.0; // < 0 dentro
                let (dx, dy) = (past(x, rect[0], rect[2]), past(y, rect[1], rect[3]));
                dx < 0.0 && dy < 0.0 && (dx <= -radius || dy <= -radius || (dx + radius).hypot(dy + radius) <= radius)
            };
            let sigma = blur / 2.0;
            for (px, py) in [(128, 128), (128, 191), (128, 200), (128, 212), (128, 230), (196, 196), (188, 188), (210, 128), (60, 128), (70, 70)] {
                let (mut sum, mut total) = (0.0f32, 0.0f32);
                for y in -128i32..384 {
                    for x in -128i32..384 {
                        let (dx, dy) = ((x - px) as f32 / sigma, (y - py) as f32 / sigma);
                        let g = (-0.5 * (dx * dx + dy * dy)).exp();
                        total += g;
                        if inside(x as f32 + 0.5, y as f32 + 0.5) {
                            sum += g;
                        }
                    }
                }
                let want = sum / total;
                let got = 1.0 - (luma(&nv12, N, px as usize, py as usize) - 16) as f32 / 219.0;
                assert!((got - want).abs() < 0.012, "blur {blur}, radio {radius}, ({px}, {py}): alfa {got:.3} en vez de {want:.3}");
            }
        }
    }

    /// Alfa de tinta negra sobre fondo blanco, por píxel, de una lista de dibujo en JSON.
    fn ink(c: &mut Compositor, draws: &str) -> Vec<f32> {
        let draws: Vec<Draw> = serde_json::from_str(draws).unwrap();
        c.render(&draws, 0);
        let n = (c.w * c.h) as usize;
        c.read(0).unwrap()[..n].iter().map(|&y| 1.0 - (y as f32 - 16.0) / 219.0).collect()
    }

    fn black(x: f32, y: f32, w: f32, h: f32) -> String {
        format!(r#"{{"kind":"shape","quad":[{x},{y},{w},{h}],"rect":[{x},{y},{w},{h}],"radius":0,"softness":1,"color":[0,0,0,1],"opacity":1}}"#)
    }

    /// Rectángulo negro difuminado con una gaussiana (separable), en el centro del píxel (px, py).
    fn blurred(rect: [f32; 4], sigma: f32, px: usize, py: usize) -> f32 {
        let axis = |o: f32, l: f32, p: f32| {
            let (mut sum, mut total) = (0.0, 0.0);
            for i in -600..900 {
                let c = i as f32 + 0.5;
                let g = (-0.5 * ((c - p) / sigma).powi(2)).exp();
                total += g;
                if c > o && c < o + l {
                    sum += g;
                }
            }
            sum / total
        };
        axis(rect[0], rect[2], px as f32 + 0.5) * axis(rect[1], rect[3], py as f32 + 0.5)
    }

    #[test]
    #[ignore = "necesita una GPU NVIDIA"]
    fn group_gira_sus_dibujos_en_sentido_horario_con_el_borde_suavizado() {
        const N: usize = 64;
        let mut c = Compositor::new(N as u32, N as u32, "#FFFFFF").unwrap();
        for deg in [30.0f32, 90.0, 180.0, 200.0] {
            let a = deg.to_radians();
            let (sin, cos) = a.sin_cos();
            // Rectángulo descentrado respecto al pivote (32, 32): distingue el sentido del giro.
            let got = ink(&mut c, &format!(r#"[{{"kind":"group","rotate":[{a},32,32],"draws":[{}]}}]"#, black(30.0, 24.0, 28.0, 10.0)));
            let (mut worst, mut sum) = (0.0f32, 0.0f32);
            for y in 0..N {
                for x in 0..N {
                    let mut hits = 0;
                    for k in 0..64 {
                        let (dx, dy) = (x as f32 + (k % 8) as f32 / 8.0 + 0.0625 - 32.0, y as f32 + (k / 8) as f32 / 8.0 + 0.0625 - 32.0);
                        let (u, v) = (32.0 + cos * dx + sin * dy, 32.0 - sin * dx + cos * dy); // giro inverso
                        hits += (u > 30.0 && u < 58.0 && v > 24.0 && v < 34.0) as u32;
                    }
                    let d = (got[y * N + x] - hits as f32 / 64.0).abs();
                    sum += d;
                    // En la punta de una esquina el SDF da 0,5 y la cobertura real es 0,25: allí se permite más.
                    let (dx, dy) = (x as f32 + 0.5 - 32.0, y as f32 + 0.5 - 32.0);
                    let (u, v) = (32.0 + cos * dx + sin * dy, 32.0 - sin * dx + cos * dy);
                    let corner = (u - 30.0).abs().min((u - 58.0).abs()) < 1.0 && (v - 24.0).abs().min((v - 34.0).abs()) < 1.0;
                    worst = worst.max(if corner { d - 0.1 } else { d });
                }
            }
            assert!(worst < 0.16, "{deg}°: diferencia máxima {worst}");
            assert!(sum / ((N * N) as f32) < 0.004, "{deg}°: diferencia media {}", sum / ((N * N) as f32));
        }
    }

    #[test]
    #[ignore = "necesita una GPU NVIDIA"]
    fn los_giros_anidados_se_componen_y_las_imagenes_giran_con_ellos() {
        let mut c = Compositor::new(64, 64, "#FFFFFF").unwrap();
        // Imagen con la mitad izquierda negra. Girada 90° + 90°, lo negro queda a la derecha.
        let rgba: Vec<u8> = (0..16 * 16).flat_map(|i| if i % 16 < 8 { [0, 0, 0, 255] } else { [255; 4] }).collect();
        c.add_image("i", &TextImage { w: 16, h: 16, rgba, bleed: [0, 0] });
        let q = std::f32::consts::FRAC_PI_2;
        let img = r#"{"kind":"image","id":"i","quad":[16,16,32,32],"radius":0,"opacity":1}"#;
        let got = ink(&mut c, &format!(r#"[{{"kind":"group","rotate":[{q},32,32],"draws":[{{"kind":"group","rotate":[{q},32,32],"draws":[{img}]}}]}}]"#));
        assert!(got[32 * 64 + 22] < 0.05 && got[32 * 64 + 42] > 0.95, "izquierda {}, derecha {}", got[32 * 64 + 22], got[32 * 64 + 42]);
        // Con pivotes distintos: el pivote de dentro está en las coordenadas del grupo de fuera.
        let got = ink(&mut c, &format!(r#"[{{"kind":"group","rotate":[{q},32,32],"draws":[{{"kind":"group","rotate":[{q},32,16],"draws":[{}]}}]}}]"#, black(40.0, 12.0, 8.0, 8.0)));
        // (44, 16) gira 90° en torno a (32, 16) -> (32, 28); y 90° en torno a (32, 32) -> (36, 32).
        assert!(got[32 * 64 + 36] > 0.95, "centro girado {}", got[32 * 64 + 36]);
        assert!(got[16 * 64 + 44] < 0.05, "sin girar {}", got[16 * 64 + 44]);
    }

    #[test]
    #[ignore = "necesita una GPU NVIDIA"]
    fn group_difumina_como_filter_blur() {
        const N: usize = 256;
        let mut c = Compositor::new(N as u32, N as u32, "#FFFFFF").unwrap();
        // El último rectángulo empieza fuera del lienzo: lo que no se ve también tiñe el borde.
        for (rect, sigmas) in [([64.0f32, 80.0, 128.0, 96.0], [0.6f32, 3.0, 9.0, 14.0, 40.0]), ([-60.0, 40.0, 70.0, 300.0], [0.6, 3.0, 9.0, 14.0, 40.0])] {
            for sigma in sigmas {
                let got = ink(&mut c, &format!(r#"[{{"kind":"group","blur":{sigma},"draws":[{}]}}]"#, black(rect[0], rect[1], rect[2], rect[3])));
                for (x, y) in [(128, 128), (64, 128), (60, 128), (70, 70), (128, 180), (128, 200), (0, 128), (4, 128), (12, 60), (20, 250), (255, 255)] {
                    let want = blurred(rect, sigma, x, y);
                    let g = got[y * N + x];
                    assert!((g - want).abs() < 0.012, "sigma {sigma}, {rect:?}, ({x}, {y}): {g:.3} en vez de {want:.3}");
                }
            }
        }
    }

    #[test]
    #[ignore = "necesita una GPU NVIDIA"]
    fn un_group_difuminado_se_mezcla_como_una_sola_capa() {
        const N: usize = 128;
        let mut c = Compositor::new(N as u32, N as u32, "#FFFFFF").unwrap();
        let two = format!("{},{}", black(20.0, 20.0, 60.0, 60.0), black(40.0, 40.0, 60.0, 60.0));
        let got = ink(&mut c, &format!(r#"[{{"kind":"group","blur":1,"opacity":0.5,"draws":[{two}]}},{}]"#, black(110.0, 110.0, 10.0, 10.0)));
        assert!((got[60 * N + 60] - 0.5).abs() < 0.01, "donde se solapan {}", got[60 * N + 60]);
        assert!((got[30 * N + 30] - 0.5).abs() < 0.01, "solo uno {}", got[30 * N + 30]);
        assert!(got[115 * N + 115] > 0.99, "lo que va detrás de la capa se sigue pintando");
        // Capa dentro de capa: las varianzas se suman. Y dos capas hermanas no se pisan.
        let r = [40.0, 40.0, 40.0, 40.0];
        let inner = format!(r#"{{"kind":"group","blur":6,"draws":[{}]}}"#, black(r[0], r[1], r[2], r[3]));
        let got = ink(&mut c, &format!(r#"[{{"kind":"group","blur":8,"draws":[{inner}]}}]"#));
        for (x, y) in [(60, 60), (40, 60), (30, 60), (82, 82)] {
            let want = blurred(r, 10.0, x, y);
            assert!((got[y * N + x] - want).abs() < 0.015, "anidada ({x}, {y}): {} en vez de {want}", got[y * N + x]);
        }
        let side = |x: f32| format!(r#"{{"kind":"group","blur":2,"draws":[{}]}}"#, black(x, 40.0, 20.0, 20.0));
        let got = ink(&mut c, &format!("[{},{}]", side(10.0), side(90.0)));
        assert!(got[50 * N + 20] > 0.98 && got[50 * N + 100] > 0.98 && got[50 * N + 60] < 0.01);
    }
}
