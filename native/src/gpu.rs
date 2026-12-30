//! Compositor wgpu: sube NV12 decodificado por NVDEC, compone con shaders/compose.wgsl (el mismo shader que
//! usa el navegador), convierte en la GPU a NV12 (o a otro formato: pixels.rs) y lo lee de vuelta con un anillo de buffers.

use crate::develop::{Developer, Print};
use crate::ffmpeg::{padded_row, strip_rows};
use crate::layout::{hex_color, Backdrop, Blend, ClipRect, Draw, Effect, Filter, Grading, Mask, Matte, Stream};
use crate::matrix::Matrix;
use crate::moments::{is_smooth, Moment};
use crate::paint::{self, Paint, PaintUniform};
use crate::pixels::{Color, Part, Pixels, Plane};
use crate::rasters::{Gpu, Key, Raster};
use crate::picture;
use crate::sharp;
use crate::smooth::{Smoother, Tween};
use crate::source::{Packing, Source};
use crate::svg;
use crate::text::TextImage;
use std::cell::{OnceCell, RefCell};
use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;

pub const COMPOSE: &str = include_str!("../../shaders/compose.wgsl");
const EFFECTS: &str = include_str!("../../shaders/effects.wgsl");
const GRADE: &str = include_str!("../../shaders/grade.wgsl");
const TRANSITIONS: &str = include_str!("../../shaders/transitions.wgsl");
const VIDEO_NV12: &str = include_str!("../../shaders/video_nv12.wgsl");
const RGB_TO_NV12: &str = include_str!("../../shaders/rgb_to_nv12.wgsl");
const RGB_TO_PLANES: &str = include_str!("../../shaders/rgb_to_planes.wgsl");
const SLOT: u64 = (std::mem::size_of::<DrawUniform>() as u64).next_multiple_of(256);
/// Dibujos que caben en cada buffer de uniformes; si un fotograma lleva más, se añaden buffers.
const CHUNK: u64 = 512;

/// Hueco `i`, de `slot` bytes, en unos buffers a los que se añaden los que falten: el recurso con sus primeros `size` bytes.
fn slot_in<'a>(device: &wgpu::Device, chunks: &'a mut Vec<wgpu::Buffer>, i: usize, slot: u64, size: usize) -> wgpu::BindingResource<'a> {
    let (chunk, at) = (i / CHUNK as usize, i as u64 % CHUNK);
    if chunk == chunks.len() {
        chunks.push(device.create_buffer(&wgpu::BufferDescriptor {
            label: None,
            size: slot * CHUNK,
            usage: wgpu::BufferUsages::UNIFORM | wgpu::BufferUsages::COPY_DST,
            mapped_at_creation: false,
        }));
    }
    wgpu::BindingResource::Buffer(wgpu::BufferBinding { buffer: &chunks[chunk], offset: at * slot, size: wgpu::BufferSize::new(size as u64) })
}

/// Sube los uniformes de un fotograma a los huecos de `slot_in`.
fn write_chunks<T: bytemuck::Pod>(queue: &wgpu::Queue, chunks: &[wgpu::Buffer], slot: u64, uniforms: &[T]) {
    for (uniforms, buffer) in uniforms.chunks(CHUNK as usize).zip(chunks) {
        let mut padded = vec![0u8; uniforms.len() * slot as usize];
        for (u, slot) in uniforms.iter().zip(padded.chunks_mut(slot as usize)) {
            let b = bytemuck::bytes_of(u);
            slot[..b.len()].copy_from_slice(b);
        }
        queue.write_buffer(buffer, 0, &padded);
    }
}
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
    clip: [f32; 4],
    clip_turn: [f32; 4],
    clip_extra: [f32; 4],
    points: [[f32; 2]; Mask::MAX_POINTS],
    mat: [[f32; 4]; 3],
    clip_mat: [[f32; 4]; 3],
}

impl DrawUniform {
    /// `canvas`, `turn` y el recorte los pone `Compositor::push` según dónde se dibuje.
    fn new(quad: [f32; 4], rect: [f32; 4], color: [f32; 4], params: [f32; 4]) -> Self {
        Self { quad, rect, color, params, ..bytemuck::Zeroable::zeroed() }
    }

    /// Máscara de una capa, en las coordenadas del grupo girado `turn` (ver mask_opacity en compose.wgsl).
    fn mask(&mut self, mask: &Mask, turn: Turn) {
        let two = |a: [f32; 2], b: [f32; 2]| [a[0], a[1], b[0], b[1]];
        let (kind, rect, points): (_, _, &[_]) = match mask {
            Mask::Linear { from, to, stops } => (1.0, two(*from, *to), stops),
            Mask::Radial { center, radius, stops } => (2.0, two(*center, *radius), stops),
            Mask::Ellipse { center, radius } => (3.0, two(*center, *radius), &[]),
            Mask::Polygon { points } => (4.0, [0.0; 4], points),
            Mask::Box { rect, radii } => (5.0, *rect, radii),
        };
        let n = points.len().min(Mask::MAX_POINTS);
        self.points[..n].copy_from_slice(&points[..n]);
        self.rect = rect;
        self.color = turn.uniform();
        self.extra = [kind, n as f32, 0.0, 0.0];
        if let Some(m) = turn.m {
            self.mat = m.inverse().map_or([[0.0; 4]; 3], |m| m.rows([2.0, 0.0, 0.0]));
        }
    }
}

/// Giro y desplazamiento acumulados de los grupos: p' = R p + t. Con `m`, algo más que un giro, y lo demás no cuenta.
#[derive(Clone, Copy, PartialEq)]
struct Turn {
    cos: f32,
    sin: f32,
    x: f32,
    y: f32,
    m: Option<Matrix>,
}

impl Turn {
    const NONE: Self = Self { cos: 1.0, sin: 0.0, x: 0.0, y: 0.0, m: None };

    fn apply(self, x: f32, y: f32) -> [f32; 2] {
        [self.cos * x - self.sin * y + self.x, self.sin * x + self.cos * y + self.y]
    }

    /// `m` dentro de este.
    fn then(self, m: &Matrix) -> Self {
        let outer = self.m.unwrap_or_else(|| Matrix::turn(self.cos, self.sin, self.x, self.y));
        Self { m: Some(outer.then(m)), ..Self::NONE }
    }

    fn uniform(self) -> [f32; 4] {
        [self.cos, self.sin, self.x, self.y]
    }

    /// Caja del lienzo (x0, y0, x1, y1) que ocupa girado un rectángulo (x, y, w, h).
    fn bounds(self, [x, y, w, h]: [f32; 4]) -> [f32; 4] {
        if let Some(m) = self.m {
            // Lo que no se ve no ocupa nada: una caja del revés no cambia una unión ni se cruza con nada.
            return m.bounds([x, y, w, h]).unwrap_or([f32::INFINITY, f32::INFINITY, f32::NEG_INFINITY, f32::NEG_INFINITY]);
        }
        let c = [self.apply(x, y), self.apply(x + w, y), self.apply(x, y + h), self.apply(x + w, y + h)];
        let edge = |k: usize, pick: fn(f32, f32) -> f32| c.iter().map(|p| p[k]).reduce(pick).unwrap();
        [edge(0, f32::min), edge(1, f32::min), edge(0, f32::max), edge(1, f32::max)]
    }

    /// Un giro de `angle` en torno a (px, py) dentro de este.
    fn around(self, [angle, px, py]: [f32; 3]) -> Self {
        let (sin, cos) = angle.sin_cos();
        if self.m.is_some() {
            return self.then(&Matrix::turn(cos, sin, px - (cos * px - sin * py), py - (sin * px + cos * py)));
        }
        let [x, y] = self.apply(px - (cos * px - sin * py), py - (sin * px + cos * py));
        Self { cos: self.cos * cos - self.sin * sin, sin: self.sin * cos + self.cos * sin, x, y, m: None }
    }
}

/// Dónde caen los dibujos de un grupo que está en `turn`.
fn place(turn: Turn, matrix: &Option<Matrix>, rotate: &Option<[f32; 3]>) -> Turn {
    let turn = matrix.as_ref().map_or(turn, |m| turn.then(m));
    rotate.map_or(turn, |r| turn.around(r))
}

/// Recorte en vigor: un rectángulo redondeado en las coordenadas de un grupo girado.
#[derive(Clone, Copy)]
struct Clip {
    rect: [f32; 4],
    radius: f32,
    turn: Turn,
}

/// Caja que contiene a otras dos.
fn union(a: [f32; 4], b: [f32; 4]) -> [f32; 4] {
    [a[0].min(b[0]), a[1].min(b[1]), a[2].max(b[2]), a[3].max(b[3])]
}

/// Lo que comparten dos cajas (x0, y0, x1, y1).
fn overlap(a: [f32; 4], b: [f32; 4]) -> [f32; 4] {
    [a[0].max(b[0]), a[1].max(b[1]), a[2].min(b[2]), a[3].min(b[3])]
}

impl Clip {
    fn new(c: &ClipRect, turn: Turn) -> Self {
        let r = c.rect;
        Self { rect: [r[0], r[1], r[2].max(0.0), r[3].max(0.0)], radius: c.radius.min(r[2] / 2.0).min(r[3] / 2.0).max(0.0), turn }
    }

    /// Caja (x0, y0, x1, y1) sin girar.
    fn sides(&self) -> [f32; 4] {
        let [x, y, w, h] = self.rect;
        [x, y, x + w, y + h]
    }

    /// Si `other` cabe entero aquí dentro, también en las esquinas.
    fn holds(&self, other: &Self) -> bool {
        let (a, b) = (self.sides(), other.sides());
        let fits = |m: f32| b[0] >= a[0] + m && b[1] >= a[1] + m && b[2] <= a[2] - m && b[3] <= a[3] - m;
        // El cuadrado que queda en la diagonal de cada esquina redondeada, o la misma caja con esquinas más redondas.
        fits(0.0) && (fits(self.radius * 0.2929) || (a == b && other.radius >= self.radius))
    }

    /// Un solo recorte que hace lo que estos dos, si lo hay.
    fn and(self, other: Self) -> Option<Self> {
        if self.turn != other.turn {
            return None;
        }
        if self.holds(&other) {
            return Some(other);
        }
        if other.holds(&self) {
            return Some(self);
        }
        let [x0, y0, x1, y1] = overlap(self.sides(), other.sides());
        (self.radius == 0.0 && other.radius == 0.0).then_some(Self { rect: [x0, y0, (x1 - x0).max(0.0), (y1 - y0).max(0.0)], ..self })
    }
}

/// Textura de un texto, quizá ampliada para cuando se dibuja más grande (ver sharp.rs).
struct Text {
    /// Tamaño que tendría sin ampliar.
    size: [u32; 2],
    /// Ver TextImage::bleed.
    bleed: [u32; 2],
    view: wgpu::TextureView,
    raster: [u32; 2],
    k: f32,
}

/// Parte pintada de un SVG: su textura y dónde cae dentro de su caja, a tamaño natural.
struct Svg {
    view: wgpu::TextureView,
    rect: [f32; 4],
}

/// Destino de una lista de dibujo: el lienzo o la textura de una capa.
struct Target {
    view: wgpu::TextureView,
    /// Tamaño de la textura y punto del lienzo que cae en su esquina.
    canvas: [f32; 4],
    /// Parte del lienzo que hace falta pintar (x0, y0, x1, y1).
    area: [f32; 4],
    clip: Option<Clip>,
    format: wgpu::TextureFormat,
    /// Si es donde se acumulan las capas que suman (record_sum), que puede pasar de 1.
    sums: bool,
    /// Lo que tendrá debajo cuando se mezcle, que un filtro o una mezcla de dentro también ven: texturas y sus `canvas`.
    behind: Vec<(wgpu::TextureView, [f32; 4])>,
}

impl Target {
    /// El mismo con otro recorte.
    fn clipped(&self, clip: Option<Clip>) -> Self {
        Self { clip, view: self.view.clone(), behind: self.behind.clone(), ..*self }
    }

    /// Lo pintado hasta ahora, de abajo arriba.
    fn stack(&self) -> Vec<(wgpu::TextureView, [f32; 4])> {
        self.behind.iter().cloned().chain([(self.view.clone(), self.canvas)]).collect()
    }

    /// Lo que se ve de él (x0, y0, x1, y1).
    fn seen(&self) -> [f32; 4] {
        self.clip.map_or(self.area, |c| overlap(self.area, c.turn.bounds(c.rect)))
    }
}

/// Las capas que suman no caben en 8 bits.
const SUM_FORMAT: wgpu::TextureFormat = wgpu::TextureFormat::Rgba16Float;
/// El modo de fs_blend que devuelve la suma entera, con lo de detrás.
const SUM_MODE: f32 = 17.0;
/// Papeles de las texturas de una capa (ver LayerPool): los filtros de su contenido usan del 0 al 9 y los de lo que tiene
/// detrás, los diez siguientes.
const BACKDROP: u8 = 10;
const COPY: u8 = 20;
const SUM: u8 = 21;
const BEFORE: u8 = 22;
const AFTER: u8 = 23;
const MATTE: u8 = 24;
const MATTED: u8 = 25;

/// Lo que lleva una capa: dibujos, o un grupo que se pinta en ella tal cual y se mezcla después.
#[derive(Clone, Copy)]
enum Content<'a> {
    Draws(&'a [Draw]),
    Alone(&'a Draw),
}

/// Cómo se mezcla una capa ya pintada.
struct Layer<'a> {
    sigma: f32,
    opacity: f32,
    mask: Option<&'a Mask>,
    matte: Option<&'a Matte>,
    filters: &'a [Filter],
    backdrop: Option<&'a Backdrop>,
    blend: Blend,
}

impl Default for Layer<'_> {
    fn default() -> Self {
        Self { sigma: 0.0, opacity: 1.0, mask: None, matte: None, filters: &[], backdrop: None, blend: Blend::Normal }
    }
}

/// Mezclas que hace la GPU al escribir. Las demás de CSS leen antes lo que hay detrás (fs_blend).
#[derive(Clone, Copy, PartialEq, Eq, Hash)]
pub enum Mix {
    Replace,
    Over,
    Screen,
    Add,
}

impl Mix {
    fn state(self) -> Option<wgpu::BlendState> {
        use wgpu::{BlendComponent as C, BlendFactor as F, BlendOperation::Add};
        let c = |src_factor, dst_factor| C { src_factor, dst_factor, operation: Add };
        match self {
            Self::Replace => None,
            Self::Over => Some(wgpu::BlendState::PREMULTIPLIED_ALPHA_BLENDING),
            Self::Screen => Some(wgpu::BlendState { color: c(F::One, F::OneMinusSrc), alpha: c(F::One, F::OneMinusSrcAlpha) }),
            Self::Add => Some(wgpu::BlendState { color: c(F::One, F::One), alpha: c(F::One, F::One) }),
        }
    }
}

/// Lo que hace falta alrededor de un punto para filtrarlo.
fn reach(filters: &[Filter]) -> f32 {
    filters
        .iter()
        .map(|f| match f {
            Filter::Blur { sigma } => 3.0 * sigma,
            Filter::Shadow { offset: [x, y], sigma, .. } => 3.0 * sigma + x.hypot(*y),
            _ => 0.0,
        })
        .sum()
}

/// Veces que se reduce a la mitad para difuminar con `sigma`.
fn halvings(sigma: f32) -> u32 {
    if sigma > MAX_SIGMA {
        (sigma / MAX_SIGMA).log2().ceil() as u32
    } else {
        0
    }
}

/// Las de todos los pasos: la región se alinea a esa reducción.
fn most_halvings(filters: &[Filter]) -> u32 {
    let sigma = |f: &Filter| if let Filter::Blur { sigma } | Filter::Shadow { sigma, .. } = f { *sigma } else { 0.0 };
    filters.iter().map(|f| halvings(sigma(f))).max().unwrap_or(0)
}

/// Textura reutilizable de una capa; puede ser mayor que lo que se usa de ella.
#[derive(Clone)]
struct LayerTex {
    w: u32,
    h: u32,
    view: wgpu::TextureView,
}

/// Texturas de las capas por (profundidad, reducción, papel). Dentro de un fotograma solo crecen; cada uno empieza de nuevo,
/// porque del tamaño depende cómo se redondea al leerlas y pintarlas, y tiene que salir igual venga detrás del que venga.
type LayerPool = HashMap<LayerKey, LayerTex>;
type LayerKey = (usize, u32, u8);
/// Las que usó un fotograma, con su tamaño, para que las aproveche el siguiente.
type SpareLayers = HashMap<(LayerKey, [u32; 2]), LayerTex>;

struct Pass {
    view: wgpu::TextureView,
    clear: Option<wgpu::Color>,
    draws: Vec<(wgpu::RenderPipeline, wgpu::BindGroup)>,
}

/// Pasadas de un fotograma, en orden, y los uniformes de sus dibujos.
struct Recording<'a> {
    videos: HashMap<&'a str, (wgpu::TextureView, wgpu::TextureView)>,
    uniforms: Vec<DrawUniform>,
    paints: Vec<PaintUniform>,
    passes: Vec<Pass>,
    layers: LayerPool,
    used: SpareLayers,
    /// Buffers para `uniforms` y para `paints`, de CHUNK en CHUNK.
    chunks: Vec<wgpu::Buffer>,
    paint_chunks: Vec<wgpu::Buffer>,
}

/// Con más sigma que esto se difumina a la mitad de resolución (o a un cuarto...): cuesta mucho menos y no se nota.
const MAX_SIGMA: f32 = 6.0;
/// Por debajo de esto el desenfoque no mueve ni un nivel de color.
const MIN_SIGMA: f32 = 0.05;

fn lane_name(name: &str, lane: usize) -> String {
    format!("{name}@{lane}")
}

struct SourceTex {
    /// Tamaño al que se decodifica.
    w: u32,
    h: u32,
    /// Qué lee fs_video: 0, NV12 de rango limitado; 1, de rango completo; 2, RGBA.
    kind: f32,
    y: wgpu::Texture,
    uv: wgpu::Texture,
    /// Si hay que revelarlo antes de componer.
    print: Option<Print>,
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
    compose: wgpu::ShaderModule,
    to_nv12: wgpu::ShaderModule,
    to_planes: wgpu::ShaderModule,
    pixels: Pixels,
    color: Color,
    /// Formato del lienzo y de sus capas: el de la salida pide más de 8 bits si tiene 10 o si guarda transparencia.
    canvas: wgpu::TextureFormat,
    /// Buffers de los uniformes de los dibujos y de los que llevan además los `Draw::Paint`.
    chunks: [Vec<wgpu::Buffer>; 2],
    /// Lo que hace falta para los `Draw::Paint`, desde el primero que aparece.
    paint: OnceCell<paint::Pipelines>,
    sampler: wgpu::Sampler,
    frame: Output,
    sources: HashMap<String, SourceTex>,
    /// De los vídeos suaves, cómo sale lo que se ve (smooth.rs).
    tweens: HashMap<String, Tween>,
    smoother: Option<Smoother>,
    /// Se prepara cuando hace falta.
    developer: Option<Developer>,
    /// Ampliación de toda la salida.
    pub scale: f32,
    /// Por id, con cada ampliación (sharp::step) que esté en uso.
    texts: HashMap<String, Vec<(u32, Text)>>,
    images: HashMap<String, (u32, u32, wgpu::TextureView)>,
    luts: HashMap<String, wgpu::TextureView>,
    svgs: HashMap<(String, i32), Svg>,
    layers: SpareLayers,
    /// Lo de effects.wgsl, que solo se compila si una escena lo usa.
    effects: OnceCell<wgpu::ShaderModule>,
    grade: OnceCell<wgpu::ShaderModule>,
    transitions: OnceCell<wgpu::ShaderModule>,
    composites: RefCell<HashMap<(&'static str, wgpu::TextureFormat, Mix), wgpu::RenderPipeline>>,
}

/// Lo que depende del tamaño y del formato del vídeo: el lienzo, su conversión y los huecos para leerla.
struct Output {
    canvas: wgpu::Texture,
    planes: Vec<(Plane, wgpu::Texture, wgpu::RenderPipeline)>,
    ring: Vec<Readback>,
}

impl Output {
    fn new(device: &wgpu::Device, w: u32, h: u32, format: wgpu::TextureFormat, pixels: Pixels, plane: impl Fn(&Plane) -> (wgpu::TextureFormat, wgpu::RenderPipeline)) -> Self {
        use wgpu::TextureUsages as U;
        let readback = || Readback {
            buf: device.create_buffer(&wgpu::BufferDescriptor {
                label: None,
                size: pixels.size(w, h),
                usage: wgpu::BufferUsages::MAP_READ | wgpu::BufferUsages::COPY_DST,
                mapped_at_creation: false,
            }),
            ready: Arc::new(AtomicBool::new(false)),
            submission: None,
        };
        let planes = pixels.planes(w, h).into_iter().map(|p| {
            let (format, pipe) = plane(&p);
            (p, texture(device, p.w, p.h, format, U::RENDER_ATTACHMENT | U::COPY_SRC), pipe)
        });
        Self {
            canvas: texture(device, w, h, format, U::RENDER_ATTACHMENT | U::TEXTURE_BINDING),
            planes: planes.collect(),
            ring: (0..RING).map(|_| readback()).collect(),
        }
    }
}

impl Gpu for Compositor {
    fn add(&mut self, key: &Key, r: &Raster) {
        match key {
            Key::Text(id, step) => self.add_text(id, *step, r),
            Key::Image(id) => self.add_image(id, &r.image),
            Key::Lut(id) => self.add_lut(id, &r.image),
            Key::Svg(id, step) => self.add_svg(id, *step, r),
        }
    }

    fn remove(&mut self, key: &Key) {
        match key {
            Key::Text(id, step) => {
                if let Some(all) = self.texts.get_mut(id) {
                    all.retain(|(s, _)| s != step);
                    if all.is_empty() {
                        self.texts.remove(id);
                    }
                }
            }
            Key::Image(id) => {
                self.images.remove(id);
            }
            Key::Lut(id) => {
                self.luts.remove(id);
            }
            Key::Svg(id, step) => {
                self.svgs.remove(&(id.clone(), *step));
            }
        }
    }
}

pub fn pipeline(device: &wgpu::Device, module: &wgpu::ShaderModule, vs: &str, fs: &str, format: wgpu::TextureFormat, mix: Mix) -> wgpu::RenderPipeline {
    pipeline_with(device, module, vs, fs, format, mix, &[])
}

/// `constants`: los `override` del shader.
fn pipeline_with(device: &wgpu::Device, module: &wgpu::ShaderModule, vs: &str, fs: &str, format: wgpu::TextureFormat, mix: Mix, constants: &[(&str, f64)]) -> wgpu::RenderPipeline {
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
            compilation_options: wgpu::PipelineCompilationOptions { constants, ..Default::default() },
            targets: &[Some(wgpu::ColorTargetState {
                format,
                blend: mix.state(),
                write_mask: wgpu::ColorWrites::ALL,
            })],
        }),
        multiview_mask: None,
        cache: None,
    })
}

fn texture(device: &wgpu::Device, w: u32, h: u32, format: wgpu::TextureFormat, usage: wgpu::TextureUsages) -> wgpu::Texture {
    layered(device, w, h, 1, format, usage)
}

/// Textura con `levels` niveles, cada uno la mitad del anterior.
fn layered(device: &wgpu::Device, w: u32, h: u32, levels: u32, format: wgpu::TextureFormat, usage: wgpu::TextureUsages) -> wgpu::Texture {
    stack(device, [w, h, 1], levels, format, usage)
}

/// Textura de varias capas: ancho, alto y cuántas.
fn stack(device: &wgpu::Device, [w, h, layers]: [u32; 3], levels: u32, format: wgpu::TextureFormat, usage: wgpu::TextureUsages) -> wgpu::Texture {
    device.create_texture(&wgpu::TextureDescriptor {
        label: None,
        size: wgpu::Extent3d { width: w, height: h, depth_or_array_layers: layers },
        mip_level_count: levels,
        sample_count: 1,
        dimension: wgpu::TextureDimension::D2,
        format,
        usage,
        view_formats: &[],
    })
}

impl Compositor {
    #[cfg(test)]
    pub fn new(w: u32, h: u32, background: &str) -> anyhow::Result<Self> {
        let mut c = Self::open()?;
        c.resize(w, h, background);
        Ok(c)
    }

    /// Prepara la GPU sin saber aún el tamaño del vídeo, que se pone con `resize`.
    pub fn open() -> anyhow::Result<Self> {
        // El motor abre uno. Las pruebas, varios a la vez, y la biblioteca de Vulkan se cae si dos cargan el driver al mismo tiempo.
        #[cfg(test)]
        static ONE: std::sync::Mutex<()> = std::sync::Mutex::new(());
        #[cfg(test)]
        let _one = ONE.lock().unwrap_or_else(|e| e.into_inner());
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
            // El normal (8192 px) no da para un rótulo muy largo ni para una foto muy grande.
            required_limits: wgpu::Limits { max_texture_dimension_2d: adapter.limits().max_texture_dimension_2d, ..Default::default() },
            ..Default::default()
        }))?;
        // Sin la GPU no hay nada que hacer, y lo que se le ha pedido no va a llegar.
        device.set_device_lost_callback(|reason, why| {
            if reason != wgpu::DeviceLostReason::Destroyed {
                crate::crash::die(&format!("the GPU was lost: {why}"));
            }
        });
        let scope = device.push_error_scope(wgpu::ErrorFilter::Validation);
        let compose = device.create_shader_module(wgpu::ShaderModuleDescriptor {
            label: Some("compose"),
            source: wgpu::ShaderSource::Wgsl(format!("{COMPOSE}\n{VIDEO_NV12}").into()),
        });
        let convert = device.create_shader_module(wgpu::ShaderModuleDescriptor {
            label: Some("rgb_to_nv12"),
            source: wgpu::ShaderSource::Wgsl(RGB_TO_NV12.into()),
        });
        let to_planes = device.create_shader_module(wgpu::ShaderModuleDescriptor {
            label: Some("rgb_to_planes"),
            source: wgpu::ShaderSource::Wgsl(RGB_TO_PLANES.into()),
        });
        use wgpu::TextureFormat as F;
        let s = Self {
            shape: pipeline(&device, &compose, "vs", "fs_shape", F::Rgba8Unorm, Mix::Over),
            image: pipeline(&device, &compose, "vs", "fs_image", F::Rgba8Unorm, Mix::Over),
            video: pipeline(&device, &compose, "vs", "fs_video", F::Rgba8Unorm, Mix::Over),
            layer: pipeline(&device, &compose, "vs", "fs_layer", F::Rgba8Unorm, Mix::Over),
            halve: pipeline(&device, &compose, "vs", "fs_layer", F::Rgba16Float, Mix::Replace),
            blur: pipeline(&device, &compose, "vs", "fs_blur", F::Rgba16Float, Mix::Replace),
            chunks: Default::default(),
            paint: OnceCell::new(),
            sampler: device.create_sampler(&wgpu::SamplerDescriptor {
                mag_filter: wgpu::FilterMode::Linear,
                min_filter: wgpu::FilterMode::Linear,
                ..Default::default()
            }),
            frame: Output { canvas: texture(&device, 2, 2, F::Rgba8Unorm, wgpu::TextureUsages::TEXTURE_BINDING), planes: vec![], ring: vec![] },
            sources: HashMap::new(),
            tweens: HashMap::new(),
            smoother: None,
            developer: None,
            scale: 1.0,
            texts: HashMap::new(),
            images: HashMap::new(),
            luts: HashMap::new(),
            svgs: HashMap::new(),
            layers: HashMap::new(),
            effects: OnceCell::new(),
            grade: OnceCell::new(),
            transitions: OnceCell::new(),
            composites: RefCell::default(),
            compose,
            to_nv12: convert,
            to_planes,
            pixels: Pixels::default(),
            color: Color::default(),
            canvas: F::Rgba8Unorm,
            adapter: info,
            background: [0.0; 4],
            device,
            queue,
            w: 2,
            h: 2,
        };
        if let Some(e) = pollster::block_on(scope.pop()) {
            anyhow::bail!("shaders inválidos: {e}");
        }
        Ok(s)
    }

    pub fn device(&self) -> &wgpu::Device {
        &self.device
    }

    pub fn queue(&self) -> &wgpu::Queue {
        &self.queue
    }

    /// El lienzo tal como lo deja el último `submit`, sin convertir.
    pub fn canvas_view(&self) -> wgpu::TextureView {
        self.frame.canvas.create_view(&Default::default())
    }

    /// Formato en el que salen los fotogramas; vale desde el siguiente `resize`.
    pub fn output(&mut self, pixels: Pixels, color: Color) {
        (self.pixels, self.color) = (pixels, color);
    }

    pub fn resize(&mut self, w: u32, h: u32, background: &str) {
        use wgpu::TextureFormat as F;
        (self.w, self.h, self.background) = (w, h, hex_color(background));
        let (pixels, clear) = (self.pixels, self.pixels.alpha() && self.background[3] < 1.0);
        // Con 8 bits, quitar el premultiplicado de algo casi transparente deja muy pocos niveles de color.
        let canvas = if clear || pixels.bits() > 8 || self.color.hdr() { F::Rgba16Float } else { F::Rgba8Unorm };
        if canvas != self.canvas {
            let onto = |fs| pipeline(&self.device, &self.compose, "vs", fs, canvas, Mix::Over);
            (self.shape, self.image, self.video, self.layer) = (onto("fs_shape"), onto("fs_image"), onto("fs_video"), onto("fs_layer"));
            self.paint = OnceCell::new();
            self.canvas = canvas;
            self.layers.clear();
        }
        let plane = |p: &Plane| {
            if (pixels, self.color) == (Pixels::Nv12, Color::Bt709) {
                let (fs, format) = if p.part == Part::Y { ("fs_y", F::R8Unorm) } else { ("fs_uv", F::Rg8Unorm) };
                return (format, pipeline(&self.device, &self.to_nv12, "vs_full", fs, format, Mix::Replace));
            }
            let format = match (p.part, pixels.bits() > 8) {
                (Part::Rgba, _) => F::Rgba8Uint,
                (Part::Uv, false) => F::Rg8Uint,
                (Part::Uv, true) => F::Rg16Uint,
                (_, false) => F::R8Uint,
                (_, true) => F::R16Uint,
            };
            let matrix = match self.color {
                _ if pixels.jpeg() => 2,
                Color::Bt709 => 0,
                Color::Bt2020 => 1,
                Color::Pq => 3,
                Color::Hlg => 4,
            };
            let set = [("part", p.part as u32), ("dx", p.div[0]), ("dy", p.div[1]), ("bits", pixels.bits()), ("lift", pixels.lift()), ("matrix", matrix), ("straight", clear as u32)];
            (format, pipeline_with(&self.device, &self.to_planes, "vs_full", "fs_plane", format, Mix::Replace, &set.map(|(k, v)| (k, v as f64))))
        };
        self.frame = Output::new(&self.device, w, h, canvas, pixels, plane);
    }

    /// `w` y `h`, el tamaño al que se ve; los fotogramas se suben como salen del decodificador (ffmpeg::stored_size).
    pub fn add_source(&mut self, name: &str, w: u32, h: u32, source: &Source) {
        self.add_frames(name, (w, h), source, source.plain());
    }

    /// `plain`: la composición lo lee tal como llega.
    fn add_frames(&mut self, name: &str, (w, h): (u32, u32), source: &Source, plain: bool) {
        use wgpu::TextureFormat as F;
        let usage = wgpu::TextureUsages::TEXTURE_BINDING | wgpu::TextureUsages::COPY_DST;
        let size = (w, h);
        let (w, h) = if source.sideways() { (h, w) } else { (w, h) };
        let rgba = source.rgba();
        let (y, uv) = match source.packing() {
            Packing::Nv12 => (texture(&self.device, w, h, F::R8Unorm, usage), [w / 2, h / 2]),
            Packing::Rgba => (texture(&self.device, w, h, F::Rgba8Unorm, usage), [1, 1]),
            Packing::Planes { deep } => (stack(&self.device, [w, h, 3], 1, if deep { F::Rg8Unorm } else { F::R8Unorm }, usage), [1, 1]),
        };
        let uv = texture(&self.device, uv[0], uv[1], F::Rg8Unorm, usage);
        let print = (!plain).then(|| {
            let developer = self.developer.get_or_insert_with(|| Developer::new(&self.device));
            developer.print(&self.device, source, size, &y, &uv)
        });
        let kind = if rgba || print.is_some() { 2.0 } else if source.full_range { 1.0 } else { 0.0 };
        self.sources.insert(name.into(), SourceTex { w, h, kind, y, uv, print });
    }

    /// Un vídeo suave: sus fotogramas se turnan en dos texturas (`lane`) y lo que se ve sale de las dos (`aim`).
    pub fn add_smooth(&mut self, name: &str, w: u32, h: u32, source: &Source) {
        use wgpu::TextureFormat as F;
        let lanes = [0, 1].map(|lane| {
            let own = lane_name(name, lane);
            self.add_frames(&own, (w, h), source, false);
            self.sources[&own].print.as_ref().expect("siempre se revela").view.clone()
        });
        let smoother = self.smoother.get_or_insert_with(|| Smoother::new(&self.device));
        let tween = smoother.tween(&self.device, (w, h), &lanes);
        let uv = texture(&self.device, 1, 1, F::Rg8Unorm, wgpu::TextureUsages::TEXTURE_BINDING);
        self.sources.insert(name.into(), SourceTex { w, h, kind: 2.0, y: tween.out.clone(), uv, print: None });
        self.tweens.insert(name.into(), tween);
    }

    pub fn add_stream(&mut self, s: &Stream, fps: f64) {
        if is_smooth(s, fps) {
            self.add_smooth(&s.id, s.w, s.h, &s.source);
        } else {
            self.add_source(&s.id, s.w, s.h, &s.source);
        }
    }

    pub fn remove_source(&mut self, name: &str) {
        self.sources.remove(name);
        if self.tweens.remove(name).is_some() {
            self.sources.remove(&lane_name(name, 0));
            self.sources.remove(&lane_name(name, 1));
        }
    }

    /// Con qué nombre se sube un fotograma de una fuente a su textura `lane` (Turn::fresh).
    pub fn lane(&self, name: &str, lane: usize) -> String {
        if self.tweens.contains_key(name) { lane_name(name, lane) } else { name.into() }
    }

    /// Lo que se verá de un vídeo suave en el próximo fotograma, con lo que haya en sus texturas. A los demás les da igual.
    pub fn aim(&mut self, name: &str, lane: usize, show: Moment) {
        if let Some(tween) = self.tweens.get_mut(name) {
            tween.aim(lane, show);
        }
    }

    fn rgba_texture(&self, img: &TextImage) -> (u32, u32, wgpu::TextureView) {
        let usage = wgpu::TextureUsages::TEXTURE_BINDING | wgpu::TextureUsages::COPY_DST;
        // Una imagen trae detrás sus versiones reducidas; un texto o un SVG, no.
        let sizes: Vec<_> = if img.rgba.len() > (img.w * img.h * 4) as usize { picture::levels(img.w, img.h).collect() } else { vec![[img.w, img.h]] };
        let tex = layered(&self.device, img.w, img.h, sizes.len() as u32, wgpu::TextureFormat::Rgba8Unorm, usage);
        let mut from = 0;
        for (level, [w, h]) in sizes.into_iter().enumerate() {
            let to = wgpu::TexelCopyTextureInfo { mip_level: level as u32, ..tex.as_image_copy() };
            let rows = wgpu::TexelCopyBufferLayout { offset: 0, bytes_per_row: Some(w * 4), rows_per_image: None };
            self.queue.write_texture(to, &img.rgba[from..], rows, wgpu::Extent3d { width: w, height: h, depth_or_array_layers: 1 });
            from += (w * h * 4) as usize;
        }
        (img.w, img.h, tex.create_view(&Default::default()))
    }

    /// Texto ya rasterizado (RGBA premultiplicado) para los dibujos que piden la ampliación `step`.
    pub fn add_text(&mut self, id: &str, step: u32, r: &Raster) {
        let (w, h, view) = self.rgba_texture(&r.image);
        let text = Text { size: r.size, bleed: r.image.bleed, view, raster: [w, h], k: r.k };
        self.texts.entry(id.into()).or_default().push((step, text));
    }

    /// Imagen (RGBA premultiplicado), dibujada en el quad que indique cada fotograma.
    pub fn add_image(&mut self, id: &str, img: &TextImage) {
        let t = self.rgba_texture(img);
        self.images.insert(id.into(), t);
    }

    /// Tabla de un .cube, ya como la lee grade.wgsl.
    pub fn add_lut(&mut self, id: &str, t: &TextImage) {
        let tex = texture(&self.device, t.w, t.h, wgpu::TextureFormat::Rgba16Float, wgpu::TextureUsages::TEXTURE_BINDING | wgpu::TextureUsages::COPY_DST);
        self.write(&tex, &t.rgba, t.w * 8, t.w, t.h);
        self.luts.insert(id.into(), tex.create_view(&Default::default()));
    }

    /// SVG rasterizado para los dibujos del escalón `step`.
    pub fn add_svg(&mut self, id: &str, step: i32, r: &Raster) {
        let (w, h, view) = self.rgba_texture(&r.image);
        self.svgs.insert((id.into(), step), Svg { view, rect: [r.at[0], r.at[1], w as f32 / r.k, h as f32 / r.k] });
    }

    /// Textura de un SVG y dónde va en el lienzo.
    fn svg(&self, d: &Draw) -> (&wgpu::TextureView, [f32; 4]) {
        let Draw::Svg { id, x, y, scale, .. } = d else { unreachable!("no es un SVG") };
        let Svg { view, rect } = self.svgs.get(&(id.clone(), svg::step(*scale))).expect("SVG sin raster");
        let [rx, ry, w, h] = rect.map(|v| v * scale);
        (view, [x + rx, y + ry, w, h])
    }

    fn text(&self, id: &str, scale: f32) -> &Text {
        let step = sharp::step(scale / self.scale);
        self.texts.get(id).and_then(|all| all.iter().find(|(s, _)| *s == step)).map(|(_, t)| t).expect("texto sin raster")
    }

    /// Lado máximo de una textura.
    pub fn max_side(&self) -> u32 {
        self.device.limits().max_texture_dimension_2d
    }

    /// Lado máximo de una capa: con más, una que se sale mucho del lienzo gastaría demasiado.
    fn layer_side(&self) -> u32 {
        self.max_side().min(8192.max(self.w).max(self.h))
    }

    fn write(&self, tex: &wgpu::Texture, data: &[u8], bytes_per_row: u32, w: u32, h: u32) {
        self.queue.write_texture(
            tex.as_image_copy(),
            data,
            wgpu::TexelCopyBufferLayout { offset: 0, bytes_per_row: Some(bytes_per_row), rows_per_image: None },
            wgpu::Extent3d { width: w, height: h, depth_or_array_layers: 1 },
        );
    }

    /// Sube un fotograma de una fuente, tal como sale del decodificador (Source::packing).
    pub fn upload(&self, name: &str, nv12: &[u8]) {
        let s = &self.sources[name];
        if s.y.depth_or_array_layers() == 3 {
            // U y V llegan enteros o, los de un 4:2:2, a la mitad de ancho.
            let size = s.y.format().block_copy_size(None).unwrap();
            let half = nv12.len() as u32 == s.w * s.h * size * 2;
            s.print.as_ref().expect("los planos se revelan").halves(&self.queue, half);
            let mut from = 0;
            for (z, w) in [s.w, s.w >> half as u32, s.w >> half as u32].into_iter().enumerate() {
                let to = wgpu::TexelCopyTextureInfo { origin: wgpu::Origin3d { x: 0, y: 0, z: z as u32 }, ..s.y.as_image_copy() };
                let rows = wgpu::TexelCopyBufferLayout { offset: 0, bytes_per_row: Some(w * size), rows_per_image: None };
                self.queue.write_texture(to, &nv12[from..], rows, wgpu::Extent3d { width: w, height: s.h, depth_or_array_layers: 1 });
                from += (w * s.h * size) as usize;
            }
            return;
        }
        if s.y.format() == wgpu::TextureFormat::Rgba8Unorm {
            return self.write(&s.y, nv12, s.w * 4, s.w, s.h);
        }
        let y_len = (s.w * s.h) as usize;
        self.write(&s.y, &nv12[..y_len], s.w, s.w, s.h);
        self.write(&s.uv, &nv12[y_len..], s.w, s.w / 2, s.h / 2);
    }

    fn copy_source(&self, enc: &mut wgpu::CommandEncoder, name: &str, buffer: &wgpu::Buffer) {
        let s = &self.sources[name];
        if s.y.depth_or_array_layers() == 3 {
            s.print.as_ref().expect("los planos se revelan").halves(&self.queue, false);
            let row = padded_row(s.w * s.y.format().block_copy_size(None).unwrap());
            let layout = wgpu::TexelCopyBufferLayout { offset: 0, bytes_per_row: Some(row), rows_per_image: Some(s.h) };
            return enc.copy_buffer_to_texture(wgpu::TexelCopyBufferInfo { buffer, layout }, s.y.as_image_copy(), s.y.size());
        }
        let row = padded_row(s.w);
        for (tex, offset) in [(&s.y, 0), (&s.uv, (row * s.h) as u64)] {
            let layout = wgpu::TexelCopyBufferLayout { offset, bytes_per_row: Some(row), rows_per_image: None };
            enc.copy_buffer_to_texture(wgpu::TexelCopyBufferInfo { buffer, layout }, tex.as_image_copy(), tex.size());
        }
    }

    /// Recursos del dibujo que va a ocupar el siguiente hueco de `rec.uniforms`.
    fn bind(&self, rec: &mut Recording, pipe: &wgpu::RenderPipeline, extra: &[(u32, wgpu::BindingResource)]) -> wgpu::BindGroup {
        let resource = slot_in(&self.device, &mut rec.chunks, rec.uniforms.len(), SLOT, std::mem::size_of::<DrawUniform>());
        let mut entries = vec![wgpu::BindGroupEntry { binding: 0, resource }];
        entries.extend(extra.iter().map(|(binding, r)| wgpu::BindGroupEntry { binding: *binding, resource: r.clone() }));
        self.device.create_bind_group(&wgpu::BindGroupDescriptor { label: None, layout: &pipe.get_bind_group_layout(0), entries: &entries })
    }

    /// Compone un fotograma en el hueco `slot` del anillo y encola su lectura.
    pub fn render(&mut self, draws: &[Draw], slot: usize) {
        let buf = self.frame.ring[slot].buf.clone();
        let submission = self.submit(draws, &[], &buf);
        let rb = &self.frame.ring[slot];
        let ready = rb.ready.clone();
        ready.store(false, Ordering::Release);
        rb.buf.slice(..).map_async(wgpu::MapMode::Read, move |r| {
            r.expect("map_async");
            ready.store(true, Ordering::Release);
        });
        self.frame.ring[slot].submission = Some(submission);
    }

    /// Rectángulos de un texto en el lienzo: el del raster y el de su píldora, si la tiene.
    fn text_quads(&self, d: &Draw) -> ([f32; 4], Option<[f32; 4]>) {
        let Draw::Text { id, cx, cy, bg, anchor_bottom, scale, align_left, .. } = d else { unreachable!("no es un texto") };
        let Text { size: [w, h], bleed, .. } = self.text(id, *scale);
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
        let turned_by = |turn: Turn, rect: [f32; 4]| {
            let [x0, y0, x1, y1] = turn.bounds(rect);
            [x0 - 1.0, y0 - 1.0, x1 + 1.0, y1 + 1.0]
        };
        let turned = |rect: [f32; 4]| turned_by(turn, rect);
        draws
            .iter()
            .filter_map(|d| match d {
                Draw::Shape { quad, .. } | Draw::Video { quad, .. } | Draw::Image { quad, .. } => Some(turned(*quad)),
                Draw::Svg { .. } => Some(turned(self.svg(d).1)),
                Draw::Paint(p) => Some(turned(self.paint_quad(p))),
                Draw::Transition { rect, .. } => Some(turned(*rect)),
                Draw::Text { .. } => {
                    let (quad, pill) = self.text_quads(d);
                    Some(pill.map_or(turned(quad), |p| union(turned(quad), turned(p))))
                }
                Draw::Group { draws, rotate, matrix, blur, clip, matte, filters, backdrop, .. } => {
                    let place = place(turn, matrix, rotate);
                    let spread = |b: [f32; 4], m: f32| [b[0] - m, b[1] - m, b[2] + m, b[3] + m];
                    let inner = match place.m {
                        // Lo que se difumina deformado crece en sus propias coordenadas.
                        Some(_) if *blur > 0.0 || reach(filters) > 0.0 => self
                            .bounds(draws, Turn::NONE)
                            .map(|b| spread(b, 3.0 * blur + reach(filters)))
                            .map(|[x0, y0, x1, y1]| place.bounds([x0, y0, x1 - x0, y1 - y0])),
                        _ => self.bounds(draws, place).map(|b| spread(b, 3.0 * blur + reach(filters))),
                    };
                    let turn = place;
                    let mut all = inner.into_iter().chain(backdrop.iter().map(|b| turned_by(turn, b.rect))).reduce(union)?;
                    if let Some(m) = matte.as_ref().filter(|m| !m.invert) {
                        all = overlap(all, self.bounds(&m.draws, turn)?);
                    }
                    let [x0, y0, x1, y1] = clip.map_or(all, |c| overlap(all, turn.bounds(c.rect)));
                    (x1 > x0 && y1 > y0).then_some([x0, y0, x1, y1])
                }
            })
            .reduce(union)
    }

    /// Añade un dibujo a la pasada en curso.
    fn push(&self, rec: &mut Recording, pipe: &wgpu::RenderPipeline, mut u: DrawUniform, turn: Turn, to: &Target, extra: &[(u32, wgpu::BindingResource)]) {
        u.canvas = to.canvas;
        u.turn = turn.uniform();
        if let Some(m) = turn.m {
            let Some([x, y]) = m.grow(u.quad) else { return };
            u.mat = m.rows([1.0, x, y]);
        }
        if let Some(c) = to.clip {
            (u.clip, u.clip_turn, u.clip_extra) = (c.rect, c.turn.uniform(), [c.radius, 1.0, 0.0, 0.0]);
            if let Some(m) = c.turn.m {
                let Some(m) = m.inverse() else { return };
                u.clip_mat = m.rows([1.0, 0.0, 0.0]);
            }
        }
        let group = self.bind(rec, pipe, extra);
        rec.uniforms.push(u);
        rec.passes.last_mut().expect("sin pasada").draws.push((pipe.clone(), group));
    }

    /// Traduce una lista de dibujo a dibujos sobre `to` (y a las pasadas de sus capas).
    fn record(&self, rec: &mut Recording, draws: &[Draw], turn: Turn, to: &Target, depth: usize) {
        let samp = wgpu::BindingResource::Sampler(&self.sampler);
        let mut done = 0;
        for (i, d) in draws.iter().enumerate() {
            if i < done {
                continue;
            }
            match d {
                Draw::Shape { quad, rect, radius, softness, color, opacity, gradient, stroke, cutout, under } => {
                    let mut u = DrawUniform::new(*quad, *rect, *color, [*radius, *softness, *opacity, 0.0]);
                    if let Some(g) = gradient {
                        u.color2 = g.to;
                        u.extra = [g.dir[0], g.dir[1], 1.0, 0.0];
                    }
                    u.extra[3] = *stroke;
                    u.points[0] = under.unwrap_or_default();
                    if let Some(c) = cutout {
                        u.color2 = *c;
                        u.extra[2] = 2.0;
                    }
                    self.push(rec, &self.shape, u, turn, to, &[]);
                }
                Draw::Video { source, quad, rect, radius, softness, opacity, uv } => {
                    let (y_plane, uv_plane) = rec.videos.get(source.as_str()).cloned().unwrap_or_else(|| panic!("no video {source} in the layout"));
                    let mut u = DrawUniform::new(*quad, *rect, [0.0; 4], [*radius, *softness, *opacity, self.sources[source].kind]);
                    u.color2 = *uv;
                    let extra = [(1, samp.clone()), (4, wgpu::BindingResource::TextureView(&y_plane)), (5, wgpu::BindingResource::TextureView(&uv_plane))];
                    self.push(rec, &self.video, u, turn, to, &extra);
                }
                Draw::Text { id, opacity, bg, scale, .. } => {
                    let (mut quad, pill) = self.text_quads(d);
                    if let (Some(b), Some(pill)) = (bg, pill) {
                        let u = DrawUniform::new(pill, pill, b.color, [b.radius, 1.0, *opacity, 0.0]);
                        self.push(rec, &self.shape, u, turn, to, &[]);
                    }
                    let text = self.text(id, *scale);
                    if text.k != 1.0 {
                        [quad[2], quad[3]] = text.raster.map(|v| v as f32 / text.k * scale);
                    }
                    let u = DrawUniform::new(quad, quad, [0.0; 4], [0.0, 1.0, *opacity, 0.0]);
                    let extra = [(1, samp.clone()), (2, wgpu::BindingResource::TextureView(&text.view))];
                    self.push(rec, &self.image, u, turn, to, &extra);
                }
                Draw::Image { id, quad, radius, opacity } => {
                    let u = DrawUniform::new(*quad, *quad, [0.0; 4], [*radius, 1.0, *opacity, 0.0]);
                    let extra = [(1, samp.clone()), (2, wgpu::BindingResource::TextureView(&self.images[id].2))];
                    self.push(rec, &self.image, u, turn, to, &extra);
                }
                Draw::Svg { opacity, .. } => {
                    let (view, quad) = self.svg(d);
                    let u = DrawUniform::new(quad, quad, [0.0; 4], [0.0, 1.0, *opacity, 0.0]);
                    self.push(rec, &self.image, u, turn, to, &[(1, samp.clone()), (2, wgpu::BindingResource::TextureView(view))]);
                }
                Draw::Paint(p) => self.record_paint(rec, p, turn, to),
                Draw::Transition { .. } => self.record_transition(rec, d, turn, to, depth),
                Draw::Group { blend, .. } => {
                    // Lo que se suma con `plus-lighter` en varias capas seguidas se acumula en coma flotante: sumar muchas
                    // muy tenues (un desenfoque de movimiento) en 8 bits arrastra el redondeo de cada una.
                    let adds = |d: &&Draw| matches!(d, Draw::Group { blend: Blend::PlusLighter, .. });
                    let run = if *blend == Blend::PlusLighter { draws[i..].iter().take_while(adds).count() } else { 0 };
                    if run > 1 {
                        self.record_sum(rec, &draws[i..i + run], turn, to, depth);
                        done = i + run;
                    } else {
                        self.record_group(rec, d, turn, to, depth, false);
                    }
                }
            }
        }
    }

    /// Área de un `Draw::Paint`: la de su texto, si solo se ve a través de él, o la suya.
    fn paint_quad(&self, p: &Paint) -> [f32; 4] {
        p.text.as_ref().map_or_else(|| p.quad(), |t| self.text_quads(t).0)
    }

    fn record_paint(&self, rec: &mut Recording, p: &Paint, turn: Turn, to: &Target) {
        let pipes = self.paint.get_or_init(|| paint::Pipelines::new(&self.device, self.canvas));
        // Sin caja propia, el fondo ocupa la del texto.
        let around = p.text.as_ref().and_then(|t| if let Draw::Text { id, scale, .. } = &**t { Some((self.text_quads(t).0, self.text(id, *scale), *scale)) } else { None });
        let rect = match (p.rect, &around) {
            (Some(r), _) => r,
            (None, Some(([x, y, w, h], text, scale))) => {
                let [bx, by] = text.bleed.map(|v| v as f32 * scale);
                [x + bx, y + by, w - 2.0 * bx, h - 2.0 * by]
            }
            (None, None) => return,
        };
        let mut quad = around.as_ref().map_or_else(|| p.quad(), |(q, ..)| *q);
        if let Some((_, text, scale)) = around.as_ref().filter(|(_, t, _)| t.k != 1.0) {
            [quad[2], quad[3]] = text.raster.map(|v| v as f32 / text.k * scale);
        }
        let tile = p.tile.unwrap_or(rect);
        let art = match (&p.image, &p.svg) {
            (Some(id), _) => Some((&self.images[id].2, [0.0, 0.0, tile[2], tile[3]])),
            (_, Some(s)) => {
                let Svg { view, rect } = self.svgs.get(&(s.id.clone(), svg::step(s.scale))).expect("SVG sin raster");
                Some((view, rect.map(|v| v * s.scale)))
            }
            _ => None,
        };
        let u = DrawUniform::new(quad, rect, p.color, [0.0, 1.0, p.opacity, 0.0]);
        let mut chunks = std::mem::take(&mut rec.paint_chunks);
        let mut extra = vec![(6, slot_in(&self.device, &mut chunks, rec.paints.len(), paint::SLOT, std::mem::size_of::<PaintUniform>()))];
        rec.paints.push(PaintUniform::new(p, rect, tile, art.as_ref().map_or([0.0; 4], |a| a.1)));
        if art.is_some() || around.is_some() {
            extra.push((1, wgpu::BindingResource::Sampler(&self.sampler)));
        }
        if let Some((view, _)) = &art {
            extra.push((2, wgpu::BindingResource::TextureView(view)));
        }
        if let Some((_, text, _)) = &around {
            extra.push((7, wgpu::BindingResource::TextureView(&text.view)));
        }
        self.push(rec, pipes.pick(art.is_some(), around.is_some()), u, turn, to, &extra);
        drop(extra);
        rec.paint_chunks = chunks;
    }

    /// Un grupo; `alone`: sin mezclarlo, que ya lo hará quien pinta la capa en que va.
    fn record_group(&self, rec: &mut Recording, d: &Draw, turn: Turn, to: &Target, depth: usize, alone: bool) {
        let Draw::Group { draws, rotate, matrix, blur, opacity, clip, mask, matte, filters, backdrop, blend, isolate } = d else { unreachable!("no es un grupo") };
        let blend = if alone { Blend::Normal } else { *blend };
        let inner = place(turn, matrix, rotate);
        let own = clip.as_ref().map(|c| Clip::new(c, inner));
        let clip = match (to.clip, own) {
            (Some(a), Some(b)) => match a.and(b) {
                None => {
                    // No hay un solo recorte que valga por los dos: el de fuera se aplica a una capa con este grupo.
                    return self.record_layer(rec, Content::Alone(d), turn, &Layer { blend, ..Default::default() }, to, depth);
                }
                both => both,
            },
            (a, b) => a.or(b),
        };
        let to = to.clipped(clip);
        let layer = Layer { sigma: *blur, opacity: *opacity, mask: mask.as_ref(), matte: matte.as_ref(), filters, backdrop: backdrop.as_ref(), blend };
        if *blur > MIN_SIGMA || *opacity < 1.0 || mask.is_some() || matte.is_some() || !filters.is_empty() || blend != Blend::Normal || *isolate {
            return self.record_layer(rec, Content::Draws(draws), inner, &layer, &to, depth);
        }
        if let Some(b) = backdrop {
            self.record_backdrop(rec, b, inner, &to, &to, depth);
        }
        self.record(rec, draws, inner, &to, depth);
    }

    /// Las dos escenas, cada una en su textura, y de ahí a `to` con el shader del efecto.
    fn record_transition(&self, rec: &mut Recording, d: &Draw, turn: Turn, to: &Target, depth: usize) {
        let Draw::Transition { effect, rect, progress, params, colors, opacity, before, after } = d else { unreachable!("no es una transición") };
        let [x, y, w, h] = *rect;
        let seen = overlap(turn.bounds(*rect), to.seen());
        if seen[2] <= seen[0] || seen[3] <= seen[1] {
            return;
        }
        let mut u = DrawUniform::new(*rect, *rect, [0.0; 4], [0.0, 1.0, *opacity, *progress]);
        [u.color2, u.extra] = *colors;
        bytemuck::cast_slice_mut(&mut u.points)[..4].copy_from_slice(params);
        let pipe = self.composite(effect.shader(), to.format, Mix::Over);
        if *effect == Effect::LightLeak {
            return self.push(rec, &pipe, u, turn, to, &[]);
        }
        let limit = self.layer_side() as f32;
        let (x0, y0) = (x.floor(), y.floor());
        let (x1, y1) = ((x + w).ceil().min(x0 + limit), (y + h).ceil().min(y0 + limit));
        let dims = [(x1 - x0) as u32, (y1 - y0) as u32];
        let [before, after] = [(BEFORE, before), (AFTER, after)].map(|(role, draws)| {
            let tex = self.layer_tex(rec, (depth, 0, role), dims);
            let scene = Target { view: tex.view.clone(), canvas: [tex.w as f32, tex.h as f32, x0, y0], area: [x0, y0, x1, y1], clip: None, format: self.canvas, sums: false, behind: vec![] };
            rec.passes.push(Pass { view: tex.view.clone(), clear: Some(wgpu::Color::TRANSPARENT), draws: Vec::new() });
            self.record(rec, draws, Turn::NONE, &scene, depth + 1);
            tex
        });
        u.color = [x - x0, y - y0, dims[0] as f32, dims[1] as f32];
        rec.passes.push(Pass { view: to.view.clone(), clear: None, draws: Vec::new() });
        let [samp, img] = self.sampled(&before);
        self.push(rec, &pipe, u, turn, to, &[samp, img, (3, wgpu::BindingResource::TextureView(&after.view))]);
    }

    /// Grupos que se suman: en una textura en coma flotante, y de ahí a `to`.
    fn record_sum(&self, rec: &mut Recording, groups: &[Draw], turn: Turn, to: &Target, depth: usize) {
        let Some(b) = self.bounds(groups, turn) else { return };
        let [x0, y0, x1, y1] = overlap(b, to.seen());
        let area = [x0.floor(), y0.floor(), x1.ceil(), y1.ceil()];
        if area[2] <= area[0] || area[3] <= area[1] {
            return;
        }
        let dims = [(area[2] - area[0]) as u32, (area[3] - area[1]) as u32];
        let sum = self.layer_tex(rec, (depth, 0, SUM), dims);
        let all = Target { view: sum.view.clone(), canvas: [sum.w as f32, sum.h as f32, area[0], area[1]], area, clip: to.clip, format: SUM_FORMAT, sums: true, behind: to.stack() };
        rec.passes.push(Pass { view: sum.view.clone(), clear: Some(wgpu::Color::TRANSPARENT), draws: Vec::new() });
        for d in groups {
            self.record_group(rec, d, turn, &all, depth, false);
        }
        let quad = [area[0], area[1], dims[0] as f32, dims[1] as f32];
        self.mix(rec, (&sum, dims), DrawUniform::new(quad, quad, [0.0; 4], [0.0, 1.0, 1.0, 0.0]), Turn::NONE, Blend::PlusLighter, &to.clipped(None), depth);
    }

    /// Pinta en `onto` lo que hay detrás en `from`, filtrado y dentro de su rectángulo.
    fn record_backdrop(&self, rec: &mut Recording, b: &Backdrop, turn: Turn, from: &Target, onto: &Target, depth: usize) {
        let whole = turn.bounds(b.rect);
        let seen = overlap(whole, onto.seen());
        let f = (1u32 << most_halvings(&b.filters)) as f32;
        let limit = self.layer_side() as f32;
        let span = |k: usize| {
            let m = reach(&b.filters).min((limit - (seen[k + 2] - seen[k])) / 2.0 - f).max(0.0);
            (((seen[k] - m) / f).floor() * f, ((seen[k + 2] + m) / f).ceil() * f)
        };
        if seen[2] <= seen[0] || seen[3] <= seen[1] {
            return;
        }
        let ((x0, x1), (y0, y1)) = (span(0), span(1));
        let edges = overlap(whole, from.area);
        let edges = [edges[0].floor(), edges[1].floor(), edges[2].ceil(), edges[3].ceil()];
        let dims = [(x1 - x0) as u32, (y1 - y0) as u32];
        let copy = self.grab(rec, from, [x0, y0, x1, y1], edges, (depth, 0, BACKDROP));
        let (tex, used, gain) = self.filtered(rec, &b.filters, (copy, dims), depth, BACKDROP);
        let [x, y, w, h] = b.rect;
        let radius = b.radius.min(w / 2.0).min(h / 2.0).max(0.0);
        let mut u = DrawUniform::new([x - 1.0, y - 1.0, w + 2.0, h + 2.0], b.rect, [x0, y0, x1 - x0, y1 - y0], [radius, 1.0, gain, 0.0]);
        u.color2 = [0.0, 0.0, used[0] as f32 / tex.w as f32, used[1] as f32 / tex.h as f32];
        if let Some(radii) = b.radii {
            u.extra[0] = 1.0;
            u.points[..4].copy_from_slice(&radii);
        }
        rec.passes.push(Pass { view: onto.view.clone(), clear: None, draws: Vec::new() });
        self.push(rec, &self.composite("fs_backdrop", onto.format, Mix::Over), u, turn, onto, &self.sampled(&tex));
    }

    /// Copia de la parte `area` del lienzo (en px enteros) de lo pintado en `from`. Fuera de `edges` sale reflejado lo de dentro.
    fn grab(&self, rec: &mut Recording, from: &Target, area: [f32; 4], edges: [f32; 4], key: LayerKey) -> LayerTex {
        let dims = [(area[2] - area[0]) as u32, (area[3] - area[1]) as u32];
        let copy = self.layer_tex(rec, key, dims);
        let quad = [0.0, 0.0, dims[0] as f32, dims[1] as f32];
        let to = Target { view: copy.view.clone(), canvas: [copy.w as f32, copy.h as f32, 0.0, 0.0], area: quad, clip: None, format: SUM_FORMAT, sums: false, behind: vec![] };
        rec.passes.push(Pass { view: copy.view.clone(), clear: Some(wgpu::Color::TRANSPARENT), draws: Vec::new() });
        for (view, canvas) in from.stack() {
            let u = DrawUniform::new(quad, edges, [area[0], area[1], canvas[2], canvas[3]], [0.0; 4]);
            self.push(rec, &self.composite("fs_grab", SUM_FORMAT, Mix::Over), u, Turn::NONE, &to, &[(2, wgpu::BindingResource::TextureView(&view))]);
        }
        copy
    }

    /// Mezcla sobre `to` la parte `dims` de una capa, que cubre el quad de `u`.
    fn mix(&self, rec: &mut Recording, (src, dims): (&LayerTex, [u32; 2]), mut u: DrawUniform, turn: Turn, blend: Blend, to: &Target, depth: usize) {
        u.color2 = [0.0, 0.0, dims[0] as f32 / src.w as f32, dims[1] as f32 / src.h as f32];
        // Con algo más debajo que `to`, la GPU no puede mezclar con ello al escribir.
        let direct = to.sums || to.behind.is_empty();
        // Un lienzo en coma flotante no se queda en 1 al sumar, como sí hace uno de 8 bits: la suma se escribe ya recortada.
        let capped = blend == Blend::PlusLighter && !to.sums && direct && to.format != wgpu::TextureFormat::Rgba8Unorm;
        let mix = match blend {
            Blend::Normal => Some(Mix::Over),
            // En HDR, 1 - s es negativo donde la capa pasa del blanco: lo hace el shader.
            Blend::Screen if direct && !self.color.hdr() => Some(Mix::Screen),
            Blend::PlusLighter if direct && !capped => Some(Mix::Add),
            _ => None,
        };
        let Some(mix) = mix else {
            // Una copia de lo que hay detrás, para leerla mientras se pinta encima.
            let [x, y, w, h] = u.quad;
            let [x0, y0, x1, y1] = overlap(turn.bounds([x - 1.0, y - 1.0, w + 2.0, h + 2.0]), to.seen());
            let at = [x0.floor(), y0.floor(), x1.ceil(), y1.ceil()];
            if at[2] <= at[0] || at[3] <= at[1] {
                return;
            }
            let copy = self.grab(rec, to, at, at, (depth, 0, COPY));
            (u.params[0], u.params[1], u.params[3]) = (at[0] - to.canvas[2], at[1] - to.canvas[3], if capped { SUM_MODE } else { blend as u32 as f32 });
            rec.passes.push(Pass { view: to.view.clone(), clear: None, draws: Vec::new() });
            let [samp, img] = self.sampled(src);
            return self.push(rec, &self.composite("fs_blend", to.format, if capped { Mix::Replace } else { Mix::Over }), u, turn, to, &[samp, img, (3, wgpu::BindingResource::TextureView(&copy.view))]);
        };
        let pipe = match (turn.m, mix, to.format) {
            (None, Mix::Over, format) if format == self.canvas => self.layer.clone(),
            (None, ..) => self.composite("fs_layer", to.format, mix),
            _ => self.composite("fs_warped", to.format, mix),
        };
        rec.passes.push(Pass { view: to.view.clone(), clear: None, draws: Vec::new() });
        self.push(rec, &pipe, u, turn, to, &self.sampled(src));
    }

    /// Una tubería de effects.wgsl o de transitions.wgsl (o de compose.wgsl, para otro formato o mezcla).
    fn composite(&self, fs: &'static str, format: wgpu::TextureFormat, mix: Mix) -> wgpu::RenderPipeline {
        let make = || {
            let (cell, source) = match &fs[..3] {
                "tr_" => (&self.transitions, TRANSITIONS),
                "gr_" => (&self.grade, GRADE),
                _ => (&self.effects, EFFECTS),
            };
            let module = cell.get_or_init(|| {
                self.device.create_shader_module(wgpu::ShaderModuleDescriptor {
                    label: Some("effects"),
                    source: wgpu::ShaderSource::Wgsl(format!("{COMPOSE}\n{source}").into()),
                })
            });
            let hdr = [("hdr", self.color.hdr() as u8 as f64)];
            pipeline_with(&self.device, module, "vs", fs, format, mix, &hdr)
        };
        self.composites.borrow_mut().entry((fs, format, mix)).or_insert_with(make).clone()
    }

    /// Aplica unos filtros a la parte `full` de una textura. Devuelve la que queda, cuánto se usa de ella (puede haberse
    /// reducido) y una opacidad por aplicar. `base`: el primero de los papeles que usa.
    fn filtered(&self, rec: &mut Recording, steps: &[Filter], (mut src, full): (LayerTex, [u32; 2]), depth: usize, base: u8) -> (LayerTex, [u32; 2], f32) {
        let (mut dims, mut gain, mut spare) = (full, 1.0, base + 3);
        let mut next = |rec: &mut Recording, dims| {
            spare = base + 3 + (spare - base - 2) % 2;
            self.layer_tex(rec, (depth, 0, spare), dims)
        };
        let mut i = 0;
        while i < steps.len() {
            let mut used = 1;
            // Tras reducirla, un filtro de color vale igual; los demás la quieren a su tamaño.
            if dims != full && matches!(steps[i], Filter::Blur { .. } | Filter::Shadow { .. }) {
                let dst = next(rec, full);
                self.filter(rec, &self.halve, (&src, dims), (&dst, full), [0.0, 0.0, 1.0, 0.0]);
                (src, dims) = (dst, full);
            }
            match &steps[i] {
                Filter::Blur { sigma } => (src, dims) = self.blurred(rec, (src, dims), *sigma, depth, base),
                Filter::Opacity { amount } => gain *= amount.clamp(0.0, 1.0),
                Filter::Color { .. } => {
                    let rows: Vec<[f32; 4]> = steps[i..].iter().map_while(|f| if let Filter::Color { matrix } = f { Some(*matrix) } else { None }).take(5).flatten().collect();
                    used = rows.len() / 3;
                    let dst = next(rec, dims);
                    self.effect(rec, "fs_color", (&src, dims), (&dst, dims), &[], |u| {
                        u.params = [used as f32, 0.0, 0.0, 0.0];
                        bytemuck::cast_slice_mut(&mut u.points)[..rows.len()].copy_from_slice(&rows);
                    });
                    src = dst;
                }
                Filter::Shadow { offset, sigma, color } => {
                    let (shadow, size) = self.blurred(rec, (src.clone(), dims), *sigma, depth, base + 5);
                    let dst = next(rec, dims);
                    self.effect(rec, "fs_shadow", (&src, dims), (&dst, dims), &[(3, wgpu::BindingResource::TextureView(&shadow.view))], |u| {
                        u.rect = [offset[0] / dims[0] as f32, offset[1] / dims[1] as f32, size[0] as f32 / shadow.w as f32, size[1] as f32 / shadow.h as f32];
                        (u.color, u.params) = (*color, [0.0, 0.0, gain, 0.0]);
                    });
                    (src, gain) = (dst, 1.0);
                }
                Filter::Grade { effect, values, image } => {
                    let dst = next(rec, dims);
                    let table = image.as_ref().map(|id| (3, wgpu::BindingResource::TextureView(self.luts.get(id).expect("LUT sin cargar"))));
                    self.effect(rec, effect.shader(), (&src, dims), (&dst, dims), table.as_slice(), |u| {
                        // Hasta la última, lo que se pasa de 1 se guarda para la siguiente.
                        u.params[0] = if matches!(steps.get(i + 1), Some(Filter::Grade { .. })) { 0.0 } else { 1.0 };
                        let n = values.len().min(Grading::MAX_VALUES);
                        bytemuck::cast_slice_mut(&mut u.points)[..n].copy_from_slice(&values[..n]);
                    });
                    src = dst;
                }
            }
            i += used;
        }
        (src, dims, gain)
    }

    /// Difumina la parte `dims` de una textura con una gaussiana, reduciéndola antes si es muy ancha.
    fn blurred(&self, rec: &mut Recording, (mut src, mut dims): (LayerTex, [u32; 2]), sigma: f32, depth: usize, base: u8) -> (LayerTex, [u32; 2]) {
        let levels = halvings(sigma);
        for level in 1..=levels {
            let half = dims.map(|v| v / 2);
            let dst = self.layer_tex(rec, (depth, level, base), half);
            self.filter(rec, &self.halve, (&src, dims), (&dst, half), [0.0, 0.0, 1.0, 0.0]);
            (src, dims) = (dst, half);
        }
        if sigma > MIN_SIGMA {
            // Reducir y volver a ampliar ya difumina un poco: una varianza de f² / 4.
            let s = ((sigma / (1u32 << levels) as f32).powi(2) - if levels > 0 { 0.25 } else { 0.0 }).sqrt();
            for (role, step) in [(1, [1.0, 0.0]), (2, [0.0, 1.0])] {
                let dst = self.layer_tex(rec, (depth, levels, base + role), dims);
                let params = [step[0] / src.w as f32, step[1] / src.h as f32, 0.0, s];
                self.filter(rec, &self.blur, (&src, dims), (&dst, dims), params);
                src = dst;
            }
        }
        (src, dims)
    }

    /// Una pasada de effects.wgsl de la parte `from.1` de una textura a la `to.1` de otra.
    fn effect(&self, rec: &mut Recording, fs: &'static str, from: (&LayerTex, [u32; 2]), to: (&LayerTex, [u32; 2]), extra: &[(u32, wgpu::BindingResource)], set: impl FnOnce(&mut DrawUniform)) {
        let quad = [0.0, 0.0, to.1[0] as f32, to.1[1] as f32];
        let mut u = DrawUniform::new(quad, quad, [0.0; 4], [0.0; 4]);
        u.color2 = [0.0, 0.0, from.1[0] as f32 / from.0.w as f32, from.1[1] as f32 / from.0.h as f32];
        set(&mut u);
        let target = Target { view: to.0.view.clone(), canvas: [to.0.w as f32, to.0.h as f32, 0.0, 0.0], area: quad, clip: None, format: SUM_FORMAT, sums: false, behind: vec![] };
        rec.passes.push(Pass { view: target.view.clone(), clear: Some(wgpu::Color::TRANSPARENT), draws: Vec::new() });
        let all: Vec<_> = self.sampled(from.0).into_iter().chain(extra.iter().cloned()).collect();
        self.push(rec, &self.composite(fs, SUM_FORMAT, Mix::Replace), u, Turn::NONE, &target, &all);
    }

    /// Pinta `content` en su propia textura, la filtra y la mezcla sobre `to` con su máscara y su recorte. Todo en px del
    /// lienzo, con el giro ya aplicado (una gaussiana es igual en todas las direcciones), salvo que haya que difuminar algo
    /// deformado: entonces la capa se pinta sin deformar y se deforma al mezclarla.
    fn record_layer(&self, rec: &mut Recording, content: Content, turn: Turn, layer: &Layer, to: &Target, depth: usize) {
        let Layer { sigma, opacity, mask, matte, filters, backdrop, blend } = *layer;
        let draws = match content {
            Content::Draws(d) => d,
            Content::Alone(d) => std::slice::from_ref(d),
        };
        let mut steps: Vec<Filter> = (sigma > 0.0).then_some(Filter::Blur { sigma }).into_iter().chain(filters.iter().cloned()).collect();
        let (levels, reach) = (most_halvings(&steps), reach(&steps));
        let flat = turn.m.filter(|_| reach > 0.0);
        let (turn, see) = if flat.is_some() { (Turn::NONE, turn) } else { (turn, Turn::NONE) };
        for f in &mut steps {
            // La sombra cae hacia donde diga el grupo ya girado.
            if let Filter::Shadow { offset: [x, y], .. } = f {
                (*x, *y) = (turn.cos * *x - turn.sin * *y, turn.sin * *x + turn.cos * *y);
            }
        }
        let b = [self.bounds(draws, turn), backdrop.map(|b| turn.bounds(b.rect)).map(|b| [b[0] - 1.0, b[1] - 1.0, b[2] + 1.0, b[3] + 1.0])];
        let Some(b) = b.into_iter().flatten().reduce(union) else { return };
        let f = (1u32 << levels) as f32;
        // Hace falta lo que se ve más 3 sigmas alrededor: lo que queda fuera del lienzo también tiñe el borde. La esquina
        // va a múltiplos de `f` para que la reducción no tiemble cuando el contenido se mueve.
        let limit = self.layer_side() as f32;
        let seen = to.seen();
        let a = match flat {
            None => seen,
            // Con perspectiva, lo visible puede llegar hasta el horizonte: se pinta entera, o lo que quepa en una textura.
            Some(m) => match m.inverse().filter(|m| m.is_affine()) {
                Some(back) => back.bounds([seen[0], seen[1], seen[2] - seen[0], seen[3] - seen[1]]).unwrap_or(b),
                None => overlap(b, [b[0], b[1], b[0] + limit - 2.0 * f, b[1] + limit - 2.0 * f]),
            },
        };
        // De lo que tapa un matte no hace falta nada.
        let a = match matte.filter(|m| !m.invert) {
            None => a,
            Some(m) => {
                let Some(open) = self.bounds(&m.draws, turn) else { return };
                let a = overlap(a, open);
                if a[2] <= a[0] || a[3] <= a[1] {
                    return;
                }
                a
            }
        };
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
        let dims = [(x1 - x0) as u32, (y1 - y0) as u32];
        let src = self.layer_tex(rec, (depth, 0, 0), dims);
        let alone = matches!(content, Content::Alone(_));
        let inner = Target {
            view: src.view.clone(),
            canvas: [src.w as f32, src.h as f32, x0, y0],
            area: [x0, y0, x1, y1],
            clip: None,
            format: self.canvas,
            sums: false,
            behind: if alone { to.stack() } else { vec![] },
        };
        rec.passes.push(Pass { view: src.view.clone(), clear: Some(wgpu::Color::TRANSPARENT), draws: Vec::new() });
        if let Some(b) = backdrop {
            self.record_backdrop(rec, b, turn, to, &inner, depth);
        }
        match content {
            Content::Draws(draws) => self.record(rec, draws, turn, &inner, depth + 1),
            Content::Alone(d) => self.record_group(rec, d, turn, &inner, depth + 1, true),
        }

        let full = dims;
        let (mut src, mut dims, gain) = self.filtered(rec, &steps, (src, dims), depth, 0);
        if let Some(m) = matte {
            (src, dims) = (self.matted(rec, m, turn, (&src, dims), (inner.area, full), depth), full);
        }
        let quad = [x0, y0, x1 - x0, y1 - y0];
        let mut u = DrawUniform::new(quad, quad, [0.0; 4], [0.0, 1.0, opacity * gain, 0.0]);
        if let Some(m) = mask {
            u.mask(m, turn);
        }
        self.mix(rec, (&src, dims), u, see, blend, to, depth);
    }

    /// Una capa, que cubre `area` del lienzo, por lo que deja ver un matte; sale a su tamaño (`full`).
    fn matted(&self, rec: &mut Recording, matte: &Matte, turn: Turn, src: (&LayerTex, [u32; 2]), (area, full): ([f32; 4], [u32; 2]), depth: usize) -> LayerTex {
        let shape = self.layer_tex(rec, (depth, 0, MATTE), full);
        let to = Target { view: shape.view.clone(), canvas: [shape.w as f32, shape.h as f32, area[0], area[1]], area, clip: None, format: self.canvas, sums: false, behind: vec![] };
        rec.passes.push(Pass { view: shape.view.clone(), clear: Some(wgpu::Color::TRANSPARENT), draws: Vec::new() });
        self.record(rec, &matte.draws, turn, &to, depth + 1);
        let dst = self.layer_tex(rec, (depth, 0, MATTED), full);
        self.effect(rec, "fs_matte", src, (&dst, full), &[(3, wgpu::BindingResource::TextureView(&shape.view))], |u| {
            u.rect = [0.0, 0.0, full[0] as f32 / shape.w as f32, full[1] as f32 / shape.h as f32];
            u.params = [f32::from(matte.luma), f32::from(matte.invert), 0.0, 0.0];
        });
        dst
    }

    /// Una pasada que llena la parte `to.1` de una textura leyendo la parte `from.1` de otra.
    fn filter(&self, rec: &mut Recording, pipe: &wgpu::RenderPipeline, from: (&LayerTex, [u32; 2]), to: (&LayerTex, [u32; 2]), params: [f32; 4]) {
        let quad = [0.0, 0.0, to.1[0] as f32, to.1[1] as f32];
        let mut u = DrawUniform::new(quad, quad, [0.0; 4], params);
        u.color2 = [0.0, 0.0, from.1[0] as f32 / from.0.w as f32, from.1[1] as f32 / from.0.h as f32];
        let target = Target { view: to.0.view.clone(), canvas: [to.0.w as f32, to.0.h as f32, 0.0, 0.0], area: quad, clip: None, format: SUM_FORMAT, sums: false, behind: vec![] };
        rec.passes.push(Pass { view: target.view.clone(), clear: Some(wgpu::Color::TRANSPARENT), draws: Vec::new() });
        self.push(rec, pipe, u, Turn::NONE, &target, &self.sampled(from.0));
    }

    fn sampled<'a>(&'a self, tex: &'a LayerTex) -> [(u32, wgpu::BindingResource<'a>); 2] {
        [(1, wgpu::BindingResource::Sampler(&self.sampler)), (2, wgpu::BindingResource::TextureView(&tex.view))]
    }

    /// Textura de una capa con sitio para `dims`; el contenido va como el lienzo (8 bits casi siempre) y lo difuminado en 16.
    fn layer_tex(&self, rec: &mut Recording, key: LayerKey, [w, h]: [u32; 2]) -> LayerTex {
        let old = rec.layers.get(&key).map_or((0, 0), |t| (t.w, t.h));
        if old.0 < w || old.1 < h {
            use wgpu::TextureFormat as F;
            let limit = self.layer_side();
            let (w, h) = (w.next_multiple_of(256).min(limit).max(old.0), h.next_multiple_of(256).min(limit).max(old.1));
            let format = if key.1 == 0 && [0, BEFORE, AFTER, MATTE].contains(&key.2) { self.canvas } else { F::Rgba16Float };
            let new = || {
                let tex = texture(&self.device, w, h, format, wgpu::TextureUsages::RENDER_ATTACHMENT | wgpu::TextureUsages::TEXTURE_BINDING);
                LayerTex { w, h, view: tex.create_view(&Default::default()) }
            };
            let tex = self.layers.get(&(key, [w, h])).cloned().unwrap_or_else(new);
            rec.used.insert((key, [w, h]), tex.clone());
            rec.layers.insert(key, tex);
        }
        rec.layers[&key].clone()
    }

    /// Compone un fotograma y deja sus planos en `dst` (ver Pixels::planes). `uploads` son fotogramas NV12
    /// que ya están en la GPU (mismo formato) y se copian antes a la textura de su fuente.
    pub fn submit(&mut self, draws: &[Draw], uploads: &[(String, wgpu::Buffer)], dst: &wgpu::Buffer) -> wgpu::SubmissionIndex {
        let [chunks, paint_chunks] = std::mem::take(&mut self.chunks);
        let canvas_view = self.frame.canvas.create_view(&Default::default());
        let [r, g, b, a] = self.background.map(|v| v as f64);
        let (r, g, b) = (r * a, g * a, b * a);
        let videos = self
            .sources
            .iter()
            .map(|(k, s)| {
                let y = s.print.as_ref().map_or_else(|| s.y.create_view(&Default::default()), |p| p.view.clone());
                (k.as_str(), (y, s.uv.create_view(&Default::default())))
            })
            .collect();
        let background = Pass { view: canvas_view.clone(), clear: Some(wgpu::Color { r, g, b, a }), draws: Vec::new() };
        let mut rec = Recording { videos, uniforms: Vec::new(), paints: Vec::new(), passes: vec![background], layers: HashMap::new(), used: HashMap::new(), chunks, paint_chunks };
        let (w, h) = (self.w as f32, self.h as f32);
        let to = Target { view: canvas_view.clone(), canvas: [w, h, 0.0, 0.0], area: [0.0, 0.0, w, h], clip: None, format: self.canvas, sums: false, behind: vec![] };
        self.record(&mut rec, draws, Turn::NONE, &to, 0);
        let Recording { uniforms, paints, passes, used, chunks, paint_chunks, .. } = rec;
        write_chunks(&self.queue, &chunks, SLOT, &uniforms);
        write_chunks(&self.queue, &paint_chunks, paint::SLOT, &paints);

        let mut enc = self.device.create_command_encoder(&Default::default());
        for (name, buffer) in uploads {
            self.copy_source(&mut enc, name, buffer);
        }
        if let Some(developer) = &self.developer {
            self.sources.values().filter_map(|s| s.print.as_ref()).for_each(|p| developer.run(&mut enc, p));
        }
        if let Some(smoother) = &self.smoother {
            self.tweens.values_mut().for_each(|b| smoother.run(&self.queue, &mut enc, b));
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
        for (plane, target, pipe) in &self.frame.planes {
            let view = target.create_view(&Default::default());
            let mut pass = enc.begin_render_pass(&wgpu::RenderPassDescriptor {
                label: Some("planes"),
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
            drop(pass);
            enc.copy_texture_to_buffer(
                target.as_image_copy(),
                wgpu::TexelCopyBufferInfo {
                    buffer: dst,
                    layout: wgpu::TexelCopyBufferLayout { offset: plane.offset, bytes_per_row: Some(plane.pitch), rows_per_image: None },
                },
                target.size(),
            );
        }
        let submission = self.queue.submit([enc.finish()]);
        (self.layers, self.chunks) = (used, [chunks, paint_chunks]);
        submission
    }

    /// Espera la lectura del hueco `slot` y devuelve sus planos compactos (sin relleno de fila), como los quiere ffmpeg.
    pub fn read(&mut self, slot: usize) -> anyhow::Result<Vec<u8>> {
        let rb = &mut self.frame.ring[slot];
        let idx = rb.submission.take().expect("hueco sin render");
        while !rb.ready.load(Ordering::Acquire) {
            self.device.poll(wgpu::PollType::Wait { submission_index: Some(idx.clone()), timeout: None })?;
        }
        let planes = self.frame.planes.iter().map(|(p, ..)| p);
        let mut out = Vec::with_capacity(planes.clone().map(|p| (p.row * p.h) as usize).sum());
        {
            let data = rb.buf.slice(..).get_mapped_range()?;
            for p in planes {
                strip_rows(&data[p.offset as usize..], p.row as usize, p.pitch as usize, p.h as usize, &mut out);
            }
        }
        rb.buf.unmap();
        Ok(out)
    }
}

#[cfg(test)]
mod effects_test;
#[cfg(test)]
mod filters_test;
#[cfg(test)]
mod grade_test;
#[cfg(test)]
mod transitions_test;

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
    fn un_texto_y_una_imagen_de_mas_de_8192_px_se_ven_enteros() {
        use crate::{rasters::{Key, Raster}, text::TextImage};
        let mut c = Compositor::open().unwrap();
        c.output(Pixels::Rgba, Color::Bt709);
        c.resize(20, 8, "#000000");
        let wide = |w: u32| TextImage { w, h: 8, rgba: (0..8 * w).flat_map(|i| if i % w >= w - 10 { [255, 0, 0, 255] } else { [0, 255, 0, 255] }).collect(), ..Default::default() };
        c.add(&Key::Image("i".into()), &Raster::from(wide(12000)));
        // El final: 10 px verdes y 10 rojos.
        let draws = r#"[{"kind":"image","id":"i","quad":[-11980,0,12000,8],"radius":0,"opacity":1}]"#;
        c.render(&serde_json::from_str::<Vec<Draw>>(draws).unwrap(), 0);
        let row = c.read(0).unwrap();
        assert!(row[4 * 5 + 1] > 200 && row[4 * 15] > 200, "{:?}", &row[..80]);
    }

    /// Un fotograma de `w` x `h` con `draws` en el formato pedido.
    fn frame_in(pixels: Pixels, color: Color, w: u32, h: u32, background: &str, draws: &str) -> Vec<u8> {
        let mut c = Compositor::open().unwrap();
        c.output(pixels, color);
        c.resize(w, h, background);
        c.render(&serde_json::from_str::<Vec<Draw>>(draws).unwrap(), 0);
        c.read(0).unwrap()
    }

    fn words(bytes: &[u8]) -> Vec<u16> {
        bytes.chunks(2).map(|b| u16::from_le_bytes([b[0], b[1]])).collect()
    }

    fn box_of(color: &str, x: u32, w: u32) -> String {
        format!(r#"{{"kind":"shape","quad":[{x},0,{w},8],"rect":[{x},-50,{w},100],"radius":0,"softness":1,"color":{color},"opacity":1}}"#)
    }

    #[test]
    #[ignore = "necesita una GPU NVIDIA"]
    fn los_formatos_opacos_dan_los_valores_de_la_norma() {
        // Naranja [1, 0.5, 0] por todo el lienzo: BT.709, Y = 0.5702, Cb = -0.30728, Cr = 0.27292.
        let orange = format!("[{}]", box_of("[1,0.5,0,1]", 0, 16));
        let of = |p| frame_in(p, Color::Bt709, 16, 8, "#000000", &orange);
        let near = |got: &[u16], want: f32, what: &str| assert!(got.iter().all(|v| (*v as f32 - want).abs() <= 1.0), "{what}: {:?} != {want}", &got[..4]);
        let (y, cb, cr) = (0.2126 + 0.7152 * 0.5, -(0.2126 + 0.7152 * 0.5) / 1.8556, (1.0 - (0.2126 + 0.7152 * 0.5)) / 1.5748);
        let ten = |v: f32, black: f32, span: f32| (black + span * v) * 4.0;
        for (p, chroma) in [(Pixels::Yuv420p10le, 32), (Pixels::Yuv422p10le, 64), (Pixels::Yuv444p10le, 128)] {
            let w = words(&of(p));
            assert_eq!(w.len(), 128 + 2 * chroma);
            near(&w[..128], ten(y, 16.0, 219.0), p.name());
            near(&w[128..128 + chroma], ten(cb, 128.0, 224.0), p.name());
            near(&w[128 + chroma..], ten(cr, 128.0, 224.0), p.name());
        }
        let p010 = words(&of(Pixels::P010le));
        assert!(p010.iter().all(|v| v & 63 == 0), "P010 lleva el valor arriba");
        near(&p010[..128].iter().map(|v| v >> 6).collect::<Vec<_>>(), ten(y, 16.0, 219.0), "p010 Y");
        near(&p010[128..].iter().step_by(2).map(|v| v >> 6).collect::<Vec<_>>(), ten(cb, 128.0, 224.0), "p010 U");
        let bytes = |v: &[u8]| v.iter().map(|b| *b as u16).collect::<Vec<_>>();
        let full = of(Pixels::Yuv444p);
        near(&bytes(&full[..128]), 16.0 + 219.0 * y, "444 Y");
        near(&bytes(&full[256..]), 128.0 + 224.0 * cr, "444 V");
        // JPEG: BT.601 de rango completo.
        let jpeg = of(Pixels::Yuvj420p);
        let y601 = 0.299 + 0.587 * 0.5;
        near(&bytes(&jpeg[..128]), 255.0 * y601, "jpeg Y");
        near(&bytes(&jpeg[160..]), 128.0 + 255.0 * (1.0 - y601) / 1.402, "jpeg V");
        assert_eq!(&frame_in(Pixels::Rgba, Color::Bt709, 16, 8, "#000000", &format!("[{}]", box_of("[1,0.2,0,1]", 0, 16)))[..4], [255, 51, 0, 255]);
    }

    #[test]
    #[ignore = "necesita una GPU NVIDIA"]
    fn bt2020_conserva_los_grises_y_mete_el_rojo_en_su_gama() {
        let of = |c: &str| words(&frame_in(Pixels::P010le, Color::Bt2020, 16, 8, "#000000", &format!("[{}]", box_of(c, 0, 16)))).iter().map(|v| (v >> 6) as f32).collect::<Vec<_>>();
        let gray = of("[0.5,0.5,0.5,1]");
        assert!((gray[0] - 4.0 * (16.0 + 219.0 * 0.5)).abs() <= 1.0 && (gray[128] - 512.0).abs() <= 1.0, "{gray:?}");
        // El rojo de BT.709 en BT.2020 lineal es (0.6274, 0.0691, 0.0164); con la curva, (0.7918, 0.2315, 0.0738).
        let (r, g, b) = (0.7918f32, 0.2315, 0.0738);
        let y = 0.2627 * r + 0.678 * g + 0.0593 * b;
        let red = of("[1,0,0,1]");
        assert!((red[0] - 4.0 * (16.0 + 219.0 * y)).abs() <= 2.0, "{} {y}", red[0]);
        assert!((red[129] - 4.0 * (128.0 + 224.0 * (r - y) / 1.4746)).abs() <= 2.0, "{}", red[129]);
    }

    /// Lo que PQ y HLG (BT.2100) guardan de una luz en nits; en HLG, la de una pantalla de 1000 y de un gris.
    fn pq(nits: f32) -> f32 {
        let l = (nits / 10000.0).powf(2610.0 / 16384.0);
        ((0.8359375 + 18.8515625 * l) / (1.0 + 18.6875 * l)).powf(2523.0 / 32.0)
    }

    fn hlg(nits: f32) -> f32 {
        let scene = (nits / 1000.0).powf(1.0 / 1.2);
        if scene <= 1.0 / 12.0 { (3.0 * scene).sqrt() } else { 0.17883277 * (12.0 * scene - 0.28466892).ln() + 0.55991073 }
    }

    fn ten(v: f32) -> f32 {
        64.0 + 876.0 * v
    }

    #[test]
    #[ignore = "necesita una GPU NVIDIA"]
    fn en_hdr_el_blanco_de_siempre_tiene_203_nits() {
        let of = |color: Color, c: &str| words(&frame_in(Pixels::P010le, color, 16, 8, "#000000", &format!("[{}]", box_of(c, 0, 16)))).iter().map(|v| (v >> 6) as f32).collect::<Vec<_>>();
        for (color, curve) in [(Color::Pq, pq as fn(f32) -> f32), (Color::Hlg, hlg)] {
            for (c, light) in [("[1,1,1,1]", 1.0), ("[0.5,0.5,0.5,1]", 0.21404), ("[0,0,0,1]", 0.0)] {
                let got = of(color, c);
                assert!((got[0] - ten(curve(203.0 * light))).abs() <= 1.0 && (got[128] - 512.0).abs() <= 1.0, "{color:?} {c}: {} y {}, y no {}", got[0], got[128], ten(curve(203.0 * light)));
            }
        }
        // El rojo de BT.709, dentro de la gama de BT.2020.
        let [r, g, b] = [0.627404, 0.069097, 0.016391].map(|l: f32| pq(203.0 * l));
        let y = 0.2627 * r + 0.678 * g + 0.0593 * b;
        let red = of(Color::Pq, "[1,0,0,1]");
        assert!((red[0] - ten(y)).abs() <= 1.5 && (red[129] - (512.0 + 896.0 * (r - y) / 1.4746)).abs() <= 1.5, "{} {}", red[0], red[129]);
    }

    /// Un vídeo de 16x8 de un solo color (Y, U y V de 10 bits), con `extra` en su dibujo, en una salida HDR: el color que sale.
    fn hdr_video(light: crate::source::Light, color: Color, yuv: [u16; 3], wrap: impl Fn(&str) -> String) -> [f32; 3] {
        let source = Source { light, wide: true, matrix: crate::source::Matrix::Bt2020, deep: true, ..Default::default() }.vivid();
        assert_eq!(source.packing(), Packing::Planes { deep: true });
        let mut c = Compositor::open().unwrap();
        c.output(Pixels::Yuv444p10le, color);
        c.resize(16, 8, "#000000");
        c.add_source("v", 16, 8, &source);
        c.upload("v", &yuv.iter().flat_map(|v| [(v << 6).to_le_bytes(); 128].concat()).collect::<Vec<_>>());
        let video = r#"{"kind":"video","source":"v","quad":[0,0,16,8],"rect":[-99,-99,299,299],"radius":0,"softness":1,"opacity":1}"#;
        c.render(&serde_json::from_str::<Vec<Draw>>(&wrap(video)).unwrap(), 0);
        let out = words(&c.read(0).unwrap());
        [0, 1, 2].map(|i| out[i * 128 + 60] as f32)
    }

    #[test]
    #[ignore = "necesita una GPU NVIDIA"]
    fn un_video_hdr_sale_igual_en_una_salida_hdr() {
        use crate::source::Light;
        let near = |got: [f32; 3], want: [f32; 3], what: &str| assert!(got.iter().zip(want).all(|(g, w)| (g - w).abs() <= 2.0), "{what}: {got:?} en vez de {want:?}");
        let plain = |v: &str| format!("[{v}]");
        // Gris oscuro, 1000 y 4000 nits, y un verde y un rojo que BT.709 no tiene.
        for yuv in [[200, 512, 512], [723, 512, 512], [ten(pq(4000.0)) as u16, 512, 512], [516, 409, 411], [450, 420, 760]] {
            near(hdr_video(Light::Pq, Color::Pq, yuv, plain), yuv.map(f32::from), "PQ");
        }
        for yuv in [[200, 512, 512], [721, 512, 512], [940, 512, 512], [600, 350, 380]] {
            near(hdr_video(Light::Hlg, Color::Hlg, yuv, plain), yuv.map(f32::from), "HLG");
        }
        // De uno a otro: los mismos nits.
        near(hdr_video(Light::Hlg, Color::Pq, [ten(hlg(600.0)) as u16, 512, 512], plain), [ten(pq(600.0)), 512.0, 512.0], "de HLG a PQ");
        near(hdr_video(Light::Pq, Color::Hlg, [ten(pq(600.0)) as u16, 512, 512], plain), [ten(hlg(600.0)), 512.0, 512.0], "de PQ a HLG");
        near(hdr_video(Light::Pq, Color::Hlg, [ten(pq(4000.0)) as u16, 512, 512], plain), [940.0, 512.0, 512.0], "HLG acaba en 1000 nits");
    }

    #[test]
    #[ignore = "necesita una GPU NVIDIA"]
    fn los_filtros_no_recortan_el_brillo_de_un_video_hdr() {
        use crate::source::Light;
        let bright = [ten(pq(800.0)).round() as u16, 512, 512];
        let through = |filters: &str| hdr_video(Light::Pq, Color::Pq, bright, |v| format!(r#"[{{"kind":"group","filters":[{filters}],"draws":[{v}]}}]"#))[0];
        let near = |got: f32, nits: f32, what: &str| assert!((got - ten(pq(nits))).abs() <= 3.0, "{what}: {got} en vez de {}", ten(pq(nits)));
        near(through(r#"{"kind":"blur","sigma":0.5}"#), 800.0, "difuminado");
        // Una matriz que no cambia nada, y el doble de luz (exposure: 1).
        near(through(r#"{"kind":"color","matrix":[[1,0,0,0],[0,1,0,0],[0,0,1,0]]}"#), 800.0, "matriz de color");
        near(through(r#"{"kind":"grade","effect":"balance","values":[[2,0,0,1],[0,2,0,1],[0,0,2,0],[0,0,0,0],[1,1,1,1],[1,1,1,0]]}"#), 1600.0, "exposición");
        // Lo que pasa del blanco se conserva por encima de lo que diga una curva, que acaba en él.
        near(through(r#"{"kind":"grade","effect":"curves","values":[[0,0,0,2],[0,0,1,1]]}"#), 800.0, "curvas");
        // Con `screen`, sobre otro igual de claro, sobre gris (como el vídeo solo) y con un gris encima, que tampoco lo oscurece.
        let screen = |over: &dyn Fn(&str) -> (String, String)| hdr_video(Light::Pq, Color::Pq, bright, |v| { let (b, s) = over(v); format!(r#"[{b},{{"kind":"group","blend":"screen","draws":[{s}]}}]"#) })[0];
        let gray = box_of("[0.5,0.5,0.5,1]", 0, 16);
        near(screen(&|v| (v.into(), v.into())), 800.0, "screen de dos vídeos");
        near(screen(&|v| (gray.clone(), v.into())), 800.0, "screen de un vídeo sobre gris");
        near(screen(&|v| (v.into(), gray.clone())), 800.0, "screen de gris sobre un vídeo");
        let cross = hdr_video(Light::Pq, Color::Pq, bright, |v| format!(r#"[{{"kind":"transition","effect":"linearBlur","rect":[0,0,16,8],"progress":0.5,"params":[0.1,0,0,0],"colors":[[0,0,0,1],[0,0,0,1]],"before":[{v}],"after":[{v}]}}]"#))[0];
        near(cross, 800.0, "transición");
    }

    #[test]
    #[ignore = "necesita una GPU NVIDIA"]
    fn el_fondo_transparente_guarda_el_color_sin_premultiplicar() {
        // Mitad izquierda, naranja al 20 %; la derecha se queda vacía.
        let draws = format!("[{}]", box_of("[1,0.6,0,0.2]", 0, 8));
        let rgba = frame_in(Pixels::Rgba, Color::Bt709, 16, 8, "#00000000", &draws);
        assert_eq!((&rgba[..4], &rgba[60..64]), (&[255u8, 153, 0, 51][..], &[0u8; 4][..]));
        let yuva = frame_in(Pixels::Yuva420p, Color::Bt709, 16, 8, "#00000000", &draws);
        let y = 16.0 + 219.0 * (0.2126 + 0.7152 * 0.6);
        assert!((yuva[0] as f32 - y).abs() <= 1.0, "la luma es la del color, no la del color oscurecido: {}", yuva[0]);
        assert_eq!((yuva[15], yuva[192], yuva[192 + 15]), (16, 51, 0));
        let deep = words(&frame_in(Pixels::Yuva444p10le, Color::Bt709, 16, 8, "#00000000", &draws));
        assert_eq!((deep[384], deep[384 + 15]), (205, 0));
        // Con un fondo opaco, todo es opaco; y a medias, el fondo también cuenta.
        assert_eq!(&frame_in(Pixels::Rgba, Color::Bt709, 16, 8, "#000000", &draws)[..4], [51, 31, 0, 255]);
        assert_eq!(&frame_in(Pixels::Rgba, Color::Bt709, 16, 8, "#FF000080", "[]")[..4], [255, 0, 0, 128]);
    }

    #[test]
    #[ignore = "necesita una GPU NVIDIA"]
    fn un_degradado_se_pinta_en_un_lienzo_de_mas_de_8_bits() {
        let draws = r#"[{ "kind": "paint", "rect": [0, 0, 16, 8], "gradient": { "kind": "linear", "angle": 1.5707964, "stops": [[0, 1, 0, 0, 0.5], [1, 1, 0, 0, 0.5]] } }]"#;
        assert_eq!(&frame_in(Pixels::Rgba, Color::Bt709, 16, 8, "#00000000", draws)[..4], [255, 0, 0, 128]);
        frame_in(Pixels::P010le, Color::Bt709, 16, 8, "#000000", draws);
    }

    #[test]
    #[ignore = "necesita una GPU NVIDIA"]
    fn las_capas_tambien_guardan_su_transparencia() {
        // Un grupo al 50 % con un rectángulo opaco, y otro difuminado: los dos pasan por su propia textura.
        let draws = format!(r#"[{{"kind":"group","opacity":0.5,"draws":[{}]}},{{"kind":"group","blur":1,"draws":[{}]}}]"#, box_of("[0,1,0,1]", 0, 8), box_of("[0,0,1,1]", 24, 8));
        let rgba = frame_in(Pixels::Rgba, Color::Bt709, 32, 8, "#00000000", &draws);
        assert_eq!(&rgba[4..8], [0, 255, 0, 128]);
        assert_eq!(&rgba[27 * 4..28 * 4 - 1], [0, 0, 255]);
        let edge = &rgba[24 * 4..25 * 4];
        assert!(edge[2] == 255 && edge[3] > 100 && edge[3] < 220, "el borde difuminado es azul puro a medias: {edge:?}");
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
            under: None,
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
            under: None,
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
    fn el_fondo_de_una_caja_redonda_no_asoma_por_fuera_de_su_borde() {
        let r = "[4,4,40,40]";
        let radii = "[[20,20],[20,20],[20,20],[20,20]]";
        let four = |v: &str| format!("[{v},{v},{v},{v}]");
        // Las dos formas de decir lo mismo: con dibujos "shape" y con "paint".
        let boxes = |fill: &str, line: &str, alpha: f32| {
            let shape = |more: &str| format!(r#"{{"kind":"shape","quad":{r},"rect":{r},"radius":20,"softness":1,"opacity":1,{more}}}"#);
            let paint = |more: &str| format!(r#"{{"kind":"paint","rect":{r},"radii":{radii},{more}}}"#);
            let edge = format!(r#"{{"widths":[3,3,3,3],"colors":{}}}"#, four(line));
            [
                format!("[{},{}]", shape(&format!(r#""color":{fill},"under":[3,{alpha}]"#)), shape(&format!(r#""color":{line},"stroke":3"#))),
                format!("[{},{}]", paint(&format!(r#""color":{fill},"under":{edge}"#)), paint(&format!(r#""border":{edge}"#))),
            ]
        };
        let far = |i: usize| ((i % 48) as f32 + 0.5 - 24.0).hypot((i / 48) as f32 + 0.5 - 24.0);
        for draws in boxes("[1,0,0,1]", "[1,1,1,1]", 1.0) {
            let rgba = frame_in(Pixels::Rgba, Color::Bt709, 48, 48, "#ffffff", &draws);
            let worst = rgba.chunks(4).enumerate().filter(|(i, _)| far(*i) > 18.6).map(|(_, p)| p[1]).min();
            assert_eq!(worst, Some(255), "un borde blanco sobre blanco no deja ver el rojo");
            assert_eq!(&rgba[(24 * 48 + 24) * 4..][..3], [255, 0, 0]);
        }
        // Con uno translúcido, la mezcla de los dos es la misma en el canto que dentro.
        for draws in boxes("[0,0,1,1]", "[1,1,1,0.5]", 0.5) {
            let rgba = frame_in(Pixels::Rgba, Color::Bt709, 48, 48, "#000000", &draws);
            for (i, p) in rgba.chunks(4).enumerate().filter(|(i, _)| far(*i) > 18.6) {
                assert!((p[0] as i32 * 2 - p[2] as i32).abs() <= 4, "{} {:?}", far(i), p);
            }
            assert!((rgba[(24 * 48 + 5) * 4] as i32 - 128).abs() <= 1);
        }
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
            under: None,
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
        c.add_text("t", 1, &TextImage { w: 20, h: 8, rgba: vec![0; 20 * 8 * 4], bleed: [0, 0] }.into());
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
        c.add_text("t", 1, &TextImage { w: 20, h: 16, rgba: (0..20 * 16).flat_map(|i| ink(i % 20)).collect(), bleed: [6, 4] }.into());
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
            under: None,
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
        c.add_source("v", w as u32, h as u32, &Source::default());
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

    /// Una fuente de 16x8 que llena el lienzo, en RGBA.
    fn developed(source: &Source, frame: &[u8]) -> impl Fn(usize) -> [u8; 3] {
        let mut c = Compositor::open().unwrap();
        c.output(Pixels::Rgba, Color::Bt709);
        c.resize(16, 8, "#ffffff");
        c.add_source("v", 16, 8, source);
        c.upload("v", frame);
        let all = [0.0, 0.0, 16.0, 8.0];
        c.render(&[Draw::Video { source: "v".into(), quad: all, rect: [0.0, -50.0, 16.0, 108.0], radius: 0.0, softness: 1.0, opacity: 1.0, uv: [0.0, 0.0, 1.0, 1.0] }], 0);
        let out = c.read(0).unwrap();
        move |x| out[(4 * 16 + x) * 4..][..3].try_into().unwrap()
    }

    #[test]
    #[ignore = "necesita una GPU NVIDIA"]
    fn revela_los_videos_tumbados_y_los_de_otros_colores() {
        use crate::source::{Light, Matrix};
        let near = |got: [u8; 3], want: [i32; 3], what: &str| assert!(got.iter().zip(want).all(|(g, w)| (*g as i32 - w).abs() <= 2), "{what}: {got:?}, se esperaba {want:?}");
        // Guardado en vertical (8x16), arriba verde puro de BT.601 y abajo negro; de lado, el verde queda a la derecha.
        let mut nv12 = [vec![145; 64], vec![16; 64]].concat();
        nv12.extend([[54, 34].repeat(16), vec![128; 32]].concat());
        let px = developed(&Source { turn: [0, 1, -1, 0], matrix: Matrix::Bt601, ..Default::default() }, &nv12);
        near(px(2), [0, 0, 0], "izquierda");
        near(px(13), [0, 255, 1], "derecha");
        // El blanco de referencia de PQ (203 nits) se queda donde lo pone Chrome.
        let gray = |y: u8| [vec![y; 128], vec![128; 64]].concat();
        near(developed(&Source { light: Light::Pq, wide: true, matrix: Matrix::Bt2020, ..Default::default() }, &gray(143))(8), [186, 186, 186], "PQ");
        // Con más color que 4:2:0, en tres planos, de 8 y de 16 bits: también girado, en HDR y de rango completo.
        let planes = |yuv: [u16; 3], deep: bool| yuv.iter().flat_map(|v| (0..128).flat_map(move |_| if deep { v.to_le_bytes().to_vec() } else { vec![*v as u8] })).collect::<Vec<_>>();
        let film = Source { rich: true, deep: true, ..Default::default() };
        near(developed(&film, &planes([63 << 8, 102 << 8, 240 << 8], true))(8), [255, 0, 0], "rojo de 16 bits");
        near(developed(&Source { deep: false, ..film.clone() }, &planes([63, 102, 240], false))(8), [255, 0, 0], "rojo de 8 bits");
        near(developed(&Source { light: Light::Pq, wide: true, matrix: Matrix::Bt2020, ..film.clone() }, &planes([143 << 8, 128 << 8, 128 << 8], true))(8), [186, 186, 186], "PQ de 16 bits");
        let mut pairs = planes([63 << 8, 102 << 8, 240 << 8], true);
        pairs.truncate(16 * 8 * 2 * 2);
        for (i, v) in pairs[256..].chunks_mut(2).enumerate() {
            v[1] = if i < 64 { 102 } else if i % 8 < 4 { 240 } else { 128 }; // V, a la mitad de ancho: rojo solo a la izquierda
        }
        let px = developed(&film, &pairs);
        near(px(7), [255, 0, 0], "4:2:2, izquierda");
        assert!(px(8)[0] < 70, "4:2:2, derecha: {:?}", px(8));
        let full = Source { full_range: true, ..film.clone() };
        near(developed(&full, &planes([1023 << 6, 512 << 6, 512 << 6], true))(8), [255, 255, 255], "blanco de rango completo");
        near(developed(&full, &planes([512 << 6, 512 << 6, 512 << 6], true))(8), [128, 128, 128], "gris de rango completo");
        let mut upright = planes([16, 128, 128], false);
        upright[..64].fill(235);
        let px = developed(&Source { turn: [0, 1, -1, 0], deep: false, ..film }, &upright);
        near(px(2), [0, 0, 0], "izquierda, en planos");
        near(px(13), [255, 255, 255], "derecha, en planos");
        // Con transparencia llega en RGBA premultiplicado.
        near(developed(&Source { alpha: true, ..Default::default() }, &[128, 0, 0, 128].repeat(128))(8), [255, 127, 127], "rojo a la mitad sobre blanco");
    }

    #[test]
    #[ignore = "necesita una GPU NVIDIA"]
    fn un_video_por_debajo_de_la_mitad_no_se_salta_pixeles() {
        // Una raya blanca de cada cuatro columnas: encogido, tiene que quedar la media y no la columna en la que caiga.
        let (w, h) = (256usize, 128usize);
        let mut nv12: Vec<u8> = (0..w * h).map(|i| if i % 4 == 0 { 235 } else { 16 }).collect();
        nv12.resize(w * h * 3 / 2, 128);
        let rgba: Vec<u8> = (0..w * h).flat_map(|i| [if i % 4 == 0 { 255 } else { 0 }; 3].into_iter().chain([255])).collect();
        let clear = Source { alpha: true, ..Default::default() };
        let mean = (235 + 3 * 16) / 4;
        for (source, frame) in [(Source::default(), &nv12), (clear, &rgba)] {
            for width in [64.0f32, 32.0, 50.0] {
                let mut c = Compositor::new(64, 32, "#000000").unwrap();
                c.add_source("v", w as u32, h as u32, &source);
                c.upload("v", frame);
                let quad = [0.0, 0.0, width, width / 2.0];
                c.render(&[Draw::Video { source: "v".into(), quad, rect: quad, radius: 0.0, softness: 1.0, opacity: 1.0, uv: [0.0, 0.0, 1.0, 1.0] }], 0);
                let out = c.read(0).unwrap();
                let row: Vec<_> = (4..width as usize - 4).map(|x| luma(&out, 64, x, 8)).collect();
                assert!(row.iter().all(|v| (v - mean).abs() < 12), "a {width} px de ancho: {row:?} en vez de {mean}");
            }
        }
    }

    #[test]
    #[ignore = "necesita una GPU NVIDIA"]
    fn escala_el_texto_y_redondea_las_imagenes() {
        let mut c = Compositor::new(64, 32, "#000000").unwrap();
        c.add_text("t", 2, &TextImage { w: 8, h: 8, rgba: vec![255; 8 * 8 * 4], bleed: [0, 0] }.into());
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
        // El normal es gris y los grandes, claros; todos ocupan lo mismo en pantalla.
        let flat = |w: u32, h: u32, v: u8, k: f32| Raster { image: TextImage { w, h, rgba: [v, v, v, 255].repeat((w * h) as usize), bleed: [0, 0] }, size: [9, 9], k, at: [0.0; 2] };
        let mut c = Compositor::new(64, 64, "#000000").unwrap();
        c.add_text("t", 1, &flat(9, 9, 128, 1.0));
        c.add_text("t", 2, &flat(18, 18, 255, 2.0));
        c.add_text("t", 4, &flat(32, 32, 200, 3.5)); // no cabía a x4; 9 x 3,5 = 31,5: el raster se redondea hacia arriba
        c.add_text("t", 8, &flat(32, 32, 200, 3.5));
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
        assert!(white > 225 && (13..=14).contains(&w), "a 1,5, el doble: {white}, {w} px");
        let (light, w) = at(3.0);
        assert!((170..200).contains(&light) && (27..=28).contains(&w), "a 3, el siguiente más grande: {light}, {w} px");
        let (light, w) = at(5.0);
        assert!((170..200).contains(&light) && (45..=46).contains(&w), "también si hay que ampliarlo: {light}, {w} px");
        c.remove(&Key::Text("t".into(), 1));
        assert_eq!(c.texts["t"].len(), 3);
    }

    #[test]
    #[ignore = "necesita una GPU NVIDIA"]
    fn un_svg_se_pinta_donde_cae_su_tinta_dentro_de_la_caja() {
        let mut c = Compositor::new(64, 64, "#000000").unwrap();
        // Al doble, 16 px de raster son 8 de la caja, desde (4, 2).
        let r = Raster { at: [4.0, 2.0], k: 2.0, ..TextImage { w: 16, h: 16, rgba: vec![255; 16 * 16 * 4], bleed: [0, 0] }.into() };
        c.add(&Key::Svg("s".into(), 4), &r);
        c.render(&[Draw::Svg { id: "s".into(), x: 10.0, y: 20.0, scale: 2.0, opacity: 1.0 }], 0);
        let out = c.read(0).unwrap();
        let at = |x, y| luma(&out, 64, x, y) > 128;
        assert_eq!([at(18, 24), at(33, 39), at(17, 30), at(34, 30), at(25, 23), at(25, 40)], [true, true, false, false, false, false]);
        c.remove(&Key::Svg("s".into(), 4));
        assert!(c.svgs.is_empty());
    }

    #[test]
    #[ignore = "necesita una GPU NVIDIA"]
    fn el_texto_alineado_a_la_izquierda_empieza_en_cx() {
        let mut c = Compositor::new(64, 32, "#000000").unwrap();
        c.add_text("t", 1, &TextImage { w: 8, h: 8, rgba: vec![255; 8 * 8 * 4], bleed: [0, 0] }.into());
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
                under: None,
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
    fn una_imagen_a_menos_de_la_mitad_usa_su_version_reducida() {
        let mut c = Compositor::new(64, 64, "#FFFFFF").unwrap();
        // Una raya negra de un píxel de cada cuatro: reducida a la cuarta parte es un 25 % en todas partes.
        let rgba: Vec<u8> = (0..128 * 128).flat_map(|i| if i % 4 == 0 { [0, 0, 0, 255] } else { [255; 4] }).collect();
        let stripes = TextImage { w: 128, h: 128, rgba, ..Default::default() };
        c.add_image("plain", &stripes);
        c.add_image("i", &picture::with_levels(stripes));
        let image = |id: &str, [x, y, w, h]: [f32; 4]| format!(r#"[{{"kind":"image","id":"{id}","quad":[{x},{y},{w},{h}],"radius":0,"opacity":1}}]"#);
        let paint = |id: &str, [x, y, w, h]: [f32; 4]| format!(r#"[{{"kind":"paint","rect":[{x},{y},{w},{h}],"image":"{id}","tile":[0,0,{w},{h}]}}]"#);
        for draw in [&image as &dyn Fn(&str, [f32; 4]) -> String, &paint] {
            for x in [0.0, 0.25, 0.5] {
                let got = ink(&mut c, &draw("i", [x, 0.0, 32.0, 32.0]));
                for px in 2..30 {
                    assert!((got[16 * 64 + px] - 0.25).abs() < 0.02, "en {px} con x = {x}: {}", got[16 * 64 + px]);
                }
            }
            // Desde la mitad de su tamaño, lo de siempre.
            for side in [64.0, 90.0, 200.0] {
                assert_eq!(ink(&mut c, &draw("i", [0.3, 0.0, side, side])), ink(&mut c, &draw("plain", [0.3, 0.0, side, side])), "{side}");
            }
        }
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

    // ---------- Recortes y máscaras de un group ----------

    /// Área de `outer` (x, y, w, h) que cubre el píxel (x, y), para bordes a medias.
    fn covered([ax, ay, aw, ah]: [f32; 4], x: usize, y: usize) -> f32 {
        let axis = |o: f32, l: f32, p: usize| ((o + l).min(p as f32 + 1.0) - o.max(p as f32)).clamp(0.0, 1.0);
        axis(ax, aw, x) * axis(ay, ah, y)
    }

    #[test]
    #[ignore = "necesita una GPU NVIDIA"]
    fn clip_recorta_los_dibujos_de_un_group_con_su_radio_y_medio_pixel() {
        const N: usize = 128;
        let mut c = Compositor::new(N as u32, N as u32, "#FFFFFF").unwrap();
        let got = ink(&mut c, &format!(r#"[{{"kind":"group","clip":{{"rect":[20,30.5,40,50]}},"draws":[{}]}}]"#, black(0.0, 0.0, 128.0, 128.0)));
        for (x, y) in [(19, 50), (20, 50), (59, 50), (60, 50), (40, 29), (40, 30), (40, 31), (40, 79), (40, 80), (40, 81), (0, 0), (127, 127)] {
            let want = covered([20.0, 30.5, 40.0, 50.0], x, y);
            assert!((got[y * N + x] - want).abs() < 0.01, "({x}, {y}): {} en vez de {want}", got[y * N + x]);
        }
        let got = ink(&mut c, &format!(r#"[{{"kind":"group","clip":{{"rect":[20,20,80,80],"radius":40}},"draws":[{}]}}]"#, black(0.0, 0.0, 128.0, 128.0)));
        let area: f32 = got.iter().sum();
        assert!((area - std::f32::consts::PI * 1600.0).abs() < 12.0, "un círculo de radio 40 mide {area}");
        assert!(got[24 * N + 24] < 0.01 && got[60 * N + 21] > 0.99);
    }

    #[test]
    #[ignore = "necesita una GPU NVIDIA"]
    fn clip_gira_con_su_group_y_recorta_tambien_capas_textos_e_imagenes() {
        const N: usize = 128;
        let mut c = Compositor::new(N as u32, N as u32, "#FFFFFF").unwrap();
        // 45 grados en torno a (64, 64): el cuadrado de 40 pasa a ser un rombo de semidiagonal 28,3.
        let turned = |inner: &str| format!(r#"[{{"kind":"group","rotate":[0.7853982,64,64],"clip":{{"rect":[44,44,40,40]}},"draws":[{inner}]}}]"#);
        let full = black(-50.0, -50.0, 228.0, 228.0);
        c.add_image("i", &TextImage { w: 1, h: 1, rgba: vec![0, 0, 0, 255], ..Default::default() });
        let image = r#"{"kind":"image","id":"i","quad":[-50,-50,228,228],"radius":0,"opacity":1}"#.to_string();
        for (name, inner) in [("forma", full.clone()), ("imagen", image), ("capa", format!(r#"{{"kind":"group","opacity":0.999,"draws":[{full}]}}"#))] {
            let got = ink(&mut c, &turned(&inner));
            let area: f32 = got.iter().sum();
            assert!((area - 1600.0).abs() < 12.0, "{name}: el área se conserva al girar, {area}");
            assert!(got[64 * N + 37] > 0.98 && got[64 * N + 34] < 0.02 && got[46 * N + 46] < 0.02, "{name}: es un rombo");
        }
    }

    #[test]
    #[ignore = "necesita una GPU NVIDIA"]
    fn un_clip_dentro_de_otro_deja_lo_que_cabe_en_los_dos() {
        const N: usize = 128;
        let mut c = Compositor::new(N as u32, N as u32, "#FFFFFF").unwrap();
        let clip = |rect: &str, rotate: &str, inner: &str| format!(r#"{{"kind":"group",{rotate}"clip":{{"rect":{rect}}},"draws":[{inner}]}}"#);
        let full = black(-50.0, -50.0, 228.0, 228.0);
        let got = ink(&mut c, &format!("[{}]", clip("[10,10,60,60]", "", &clip("[40,40,60,60]", "", &full))));
        assert!((got.iter().sum::<f32>() - 900.0).abs() < 1.0, "rectos: su intersección");
        let got = ink(&mut c, &format!("[{}]", clip("[0,0,64,128]", "", &clip("[44,44,40,40]", r#""rotate":[0.7853982,64,64],"#, &full))));
        assert!((got.iter().sum::<f32>() - 800.0).abs() < 8.0, "uno girado: media rombo, {}", got.iter().sum::<f32>());
        assert!(got[64 * N + 40] > 0.98 && got[64 * N + 66] < 0.02);
        let round = format!(r#"[{{"kind":"group","clip":{{"rect":[20,20,80,80],"radius":40}},"draws":[{{"kind":"group","clip":{{"rect":[20,20,80,80],"radius":10}},"draws":[{full}]}}]}}]"#);
        assert!((ink(&mut c, &round).iter().sum::<f32>() - 5026.5).abs() < 14.0, "redondos: el círculo cabe en el otro");
        let got = ink(&mut c, &format!("[{},{}]", clip("[10,10,20,20]", "", &full), black(100.0, 100.0, 10.0, 10.0)));
        assert!(got[105 * N + 105] > 0.99, "después del group ya no se recorta");
    }

    #[test]
    #[ignore = "necesita una GPU NVIDIA"]
    fn el_blur_se_difumina_antes_de_recortar() {
        const N: usize = 128;
        let mut c = Compositor::new(N as u32, N as u32, "#FFFFFF").unwrap();
        let r = [30.0, 30.0, 60.0, 60.0];
        let got = ink(&mut c, &format!(r#"[{{"kind":"group","blur":5,"clip":{{"rect":[0,0,64,128]}},"draws":[{}]}}]"#, black(r[0], r[1], r[2], r[3])));
        assert!((got[60 * N + 30] - blurred(r, 5.0, 30, 60)).abs() < 0.015);
        assert!(got[60 * N + 63] > 0.98 && got[60 * N + 64] < 0.01, "el corte es limpio");
    }

    #[test]
    #[ignore = "necesita una GPU NVIDIA"]
    fn mask_multiplica_la_capa_por_un_degradado_lineal_o_radial() {
        const N: usize = 128;
        let mut c = Compositor::new(N as u32, N as u32, "#FFFFFF").unwrap();
        let masked = |mask: &str| format!(r#"[{{"kind":"group","mask":{mask},"draws":[{}]}}]"#, black(0.0, 0.0, 128.0, 128.0));
        let got = ink(&mut c, &masked(r#"{"kind":"linear","from":[20,0],"to":[120,0],"stops":[[0,0],[0.5,1],[0.8,0.25]]}"#));
        for (x, want) in [(5, 0.0), (44, 0.49), (69, 0.99), (84, 0.6375), (99, 0.2625), (120, 0.25)] {
            assert!((got[64 * N + x] - want).abs() < 0.015, "x = {x}: {} en vez de {want}", got[64 * N + x]);
        }
        let got = ink(&mut c, &masked(r#"{"kind":"radial","center":[64,64],"radius":[50,25],"stops":[[0.4,1],[1,0]]}"#));
        for (x, y, want) in [(64, 64, 1.0), (80, 64, 1.0), (98, 64, 0.516), (64, 81, 0.5), (118, 64, 0.0), (64, 92, 0.0)] {
            assert!((got[y * N + x] - want).abs() < 0.02, "({x}, {y}): {} en vez de {want}", got[y * N + x]);
        }
        // Dos paradas en el mismo sitio: un corte.
        let got = ink(&mut c, &masked(r#"{"kind":"linear","from":[0,0],"to":[128,0],"stops":[[0.5,1],[0.5,0]]}"#));
        assert!(got[64 * N + 62] > 0.99 && got[64 * N + 65] < 0.01);
    }

    #[test]
    #[ignore = "necesita una GPU NVIDIA"]
    fn mask_recorta_con_un_poligono_o_una_elipse() {
        const N: usize = 128;
        let mut c = Compositor::new(N as u32, N as u32, "#FFFFFF").unwrap();
        let mut area = |mask: &str| -> (f32, Vec<f32>) {
            let got = ink(&mut c, &format!(r#"[{{"kind":"group","mask":{mask},"draws":[{}]}}]"#, black(0.0, 0.0, 128.0, 128.0)));
            (got.iter().sum(), got)
        };
        let (a, got) = area(r#"{"kind":"polygon","points":[[10,10],[110,10],[10,110]]}"#);
        assert!((a - 5000.0).abs() < 10.0, "triángulo {a}");
        assert!(got[20 * N + 20] > 0.99 && got[100 * N + 100] < 0.01);
        // Una estrella con 10 vértices, dada la vuelta: el sentido no importa.
        let star: Vec<String> = (0..10).map(|i| { let (r, a) = (if i % 2 == 0 { 50.0 } else { 20.0 }, -(i as f32) * std::f32::consts::PI / 5.0); format!("[{},{}]", 64.0 + r * a.sin(), 64.0 - r * a.cos()) }).collect();
        let (a, _) = area(&format!(r#"{{"kind":"polygon","points":[{}]}}"#, star.join(",")));
        assert!((a - 10.0 * 0.5 * 50.0 * 20.0 * (std::f32::consts::PI / 5.0).sin()).abs() < 12.0, "estrella {a}");
        let (a, got) = area(r#"{"kind":"ellipse","center":[64,64],"radius":[50,20]}"#);
        assert!((a - std::f32::consts::PI * 1000.0).abs() < 10.0, "elipse {a}");
        assert!(got[64 * N + 16] > 0.98 && got[64 * N + 12] < 0.02);
    }

    #[test]
    #[ignore = "necesita una GPU NVIDIA"]
    fn mask_gira_con_su_group_y_respeta_su_opacidad() {
        const N: usize = 128;
        let mut c = Compositor::new(N as u32, N as u32, "#FFFFFF").unwrap();
        // Un cuarto de vuelta horario: lo que se desvanece hacia la derecha pasa a desvanecerse hacia abajo.
        let got = ink(&mut c, &format!(r#"[{{"kind":"group","rotate":[1.5707964,64,64],"opacity":0.5,"mask":{{"kind":"linear","from":[0,0],"to":[128,0],"stops":[[0,1],[1,0]]}},"draws":[{}]}}]"#, black(0.0, 0.0, 128.0, 128.0)));
        for (x, y) in [(64, 10), (20, 64), (100, 64), (64, 120)] {
            let want = 0.5 * (1.0 - (y as f32 + 0.5) / 128.0);
            assert!((got[y * N + x] - want).abs() < 0.015, "({x}, {y}): {} en vez de {want}", got[y * N + x]);
        }
    }

    /// Un cuadro de un color [r, g, b, a].
    fn tinted(x: f32, y: f32, w: f32, h: f32, color: [f32; 4]) -> String {
        black(x, y, w, h).replace("[0,0,0,1]", &format!("{color:?}"))
    }

    #[test]
    #[ignore = "necesita una GPU NVIDIA"]
    fn matte_deja_ver_un_grupo_donde_otros_dibujos_tienen_alfa() {
        const N: usize = 128;
        let mut c = Compositor::new(N as u32, N as u32, "#FFFFFF").unwrap();
        let full = black(0.0, 0.0, 128.0, 128.0);
        let half = tinted(70.0, 30.0, 20.0, 60.0, [1.0, 0.0, 0.0, 0.5]);
        let shapes = format!("{},{half}", black(20.0, 30.0, 40.0, 60.0));
        let mut show = |more: &str| ink(&mut c, &format!(r#"[{{"kind":"group","matte":{{"draws":[{shapes}]{more}}},"draws":[{full}]}}]"#));
        let got = show("");
        for (x, y, want) in [(40, 60, 1.0), (21, 31, 1.0), (18, 60, 0.0), (62, 60, 0.0), (80, 60, 0.5), (40, 28, 0.0), (120, 120, 0.0)] {
            assert!((got[y * N + x] - want).abs() < 0.01, "({x}, {y}): {} en vez de {want}", got[y * N + x]);
        }
        assert!((got.iter().sum::<f32>() - 3000.0).abs() < 8.0);
        let back = show(r#","invert":true"#);
        for (a, b) in got.iter().zip(&back) {
            assert!((a + b - 1.0).abs() < 0.01, "al revés: lo que faltaba");
        }
    }

    #[test]
    #[ignore = "necesita una GPU NVIDIA"]
    fn matte_con_luma_deja_ver_segun_lo_claro_que_es() {
        const N: usize = 128;
        let mut c = Compositor::new(N as u32, N as u32, "#FFFFFF").unwrap();
        let colors = [([1.0, 1.0, 1.0, 1.0], 1.0), ([0.5, 0.5, 0.5, 1.0], 0.5), ([1.0, 0.0, 0.0, 1.0], 0.2126), ([0.0, 1.0, 0.0, 1.0], 0.7152), ([1.0, 1.0, 1.0, 0.5], 0.5), ([0.0, 0.0, 0.0, 1.0], 0.0)];
        let strips: Vec<String> = colors.iter().enumerate().map(|(i, (color, _))| tinted(20.0 * i as f32, 0.0, 20.0, 128.0, *color)).collect();
        for (invert, more) in [(false, ""), (true, r#","invert":true"#)] {
            let got = ink(&mut c, &format!(r#"[{{"kind":"group","matte":{{"draws":[{}],"luma":true{more}}},"draws":[{}]}}]"#, strips.join(","), black(0.0, 0.0, 128.0, 128.0)));
            for (i, want) in colors.iter().map(|c| c.1).chain([0.0]).enumerate() {
                let (seen, want) = (got[64 * N + 20 * i + 4], if invert { 1.0 - want } else { want });
                assert!((seen - want).abs() < 0.01, "franja {i}, invert {invert}: {seen} en vez de {want}");
            }
        }
    }

    #[test]
    #[ignore = "necesita una GPU NVIDIA"]
    fn matte_corta_lo_ya_difuminado_y_se_junta_con_la_mascara_el_recorte_y_la_opacidad() {
        const N: usize = 128;
        let mut c = Compositor::new(N as u32, N as u32, "#FFFFFF").unwrap();
        let r = [30.0, 30.0, 60.0, 60.0];
        let matte = |x: f32, w: f32| format!(r#""matte":{{"draws":[{}]}}"#, black(x, 0.0, w, 128.0));
        for sigma in [5.0, 14.0] {
            let got = ink(&mut c, &format!(r#"[{{"kind":"group","blur":{sigma},{},"draws":[{}]}}]"#, matte(0.0, 64.0), black(r[0], r[1], r[2], r[3])));
            for (x, y) in [(30, 60), (20, 60), (50, 30), (62, 60)] {
                let want = blurred(r, sigma, x, y);
                assert!((got[y * N + x] - want).abs() < 0.015, "sigma {sigma}, ({x}, {y}): {} en vez de {want}", got[y * N + x]);
            }
            assert!(got[60 * N + 65] < 0.01, "el corte es limpio");
        }
        let all = r#""opacity":0.5,"clip":{"rect":[0,0,128,64]},"mask":{"kind":"linear","from":[0,0],"to":[128,0],"stops":[[0,1],[1,0]]}"#;
        let got = ink(&mut c, &format!(r#"[{{"kind":"group",{all},{},"draws":[{}]}}]"#, matte(40.0, 60.0), black(0.0, 0.0, 128.0, 128.0)));
        for (x, y) in [(30, 30), (50, 30), (90, 30), (102, 30), (50, 70)] {
            let want = if (40..100).contains(&x) && y < 64 { 0.5 * (1.0 - (x as f32 + 0.5) / 128.0) } else { 0.0 };
            assert!((got[y * N + x] - want).abs() < 0.015, "({x}, {y}): {} en vez de {want}", got[y * N + x]);
        }
    }

    #[test]
    #[ignore = "necesita una GPU NVIDIA"]
    fn matte_se_mueve_con_su_group_tambien_deformado_y_difuminado() {
        const N: usize = 128;
        let mut c = Compositor::new(N as u32, N as u32, "#FFFFFF").unwrap();
        let full = black(0.0, 0.0, 128.0, 128.0);
        // Un cuarto de vuelta horario en torno al centro: lo de la izquierda pasa a estar arriba.
        let got = ink(&mut c, &format!(r#"[{{"kind":"group","rotate":[1.5707964,64,64],"matte":{{"draws":[{}]}},"draws":[{full}]}}]"#, black(10.0, 40.0, 20.0, 48.0)));
        assert!((got.iter().sum::<f32>() - 960.0).abs() < 8.0);
        assert!(got[20 * N + 64] > 0.99 && got[64 * N + 20] < 0.01);
        // Con una matriz, y con algo que difuminar, que entonces se pinta sin deformar.
        for more in ["", r#""blur":3,"#] {
            let got = ink(&mut c, &format!(r#"[{{"kind":"group",{more}"matrix":[2,0,0,1,10,0],"matte":{{"draws":[{}]}},"draws":[{}]}}]"#, black(10.0, 40.0, 20.0, 48.0), black(-60.0, -60.0, 240.0, 240.0)));
            for (x, y, want) in [(50, 64, 1.0), (32, 64, 1.0), (28, 64, 0.0), (68, 64, 1.0), (72, 64, 0.0), (50, 38, 0.0), (50, 90, 0.0)] {
                assert!((got[y * N + x] - want).abs() < 0.02, "{more} ({x}, {y}): {} en vez de {want}", got[y * N + x]);
            }
        }
    }

    #[test]
    #[ignore = "necesita una GPU NVIDIA"]
    fn matte_vacio_lo_tapa_todo_o_nada_y_vale_dentro_de_otro() {
        const N: usize = 128;
        let mut c = Compositor::new(N as u32, N as u32, "#FFFFFF").unwrap();
        let full = black(0.0, 0.0, 128.0, 128.0);
        let mut area = |matte: &str| ink(&mut c, &format!(r#"[{{"kind":"group","matte":{matte},"draws":[{full}]}}]"#)).iter().sum::<f32>();
        assert!(area(r#"{"draws":[]}"#) < 1.0);
        assert!((area(r#"{"draws":[],"invert":true}"#) - 16384.0).abs() < 1.0);
        // Lo que tapa puede llevar a su vez una capa y otro matte: aquí, la parte común de dos cuadros.
        let inner = format!(r#"{{"draws":[{{"kind":"group","opacity":0.5,"matte":{{"draws":[{}]}},"draws":[{}]}}]}}"#, black(40.0, 40.0, 60.0, 60.0), black(10.0, 10.0, 60.0, 60.0));
        assert!((area(&inner) - 450.0).abs() < 4.0);
        // Y mezclarse: lo de debajo se ve a través de lo que no deja ver.
        let blend = format!(r#"[{},{{"kind":"group","blend":"multiply","matte":{{"draws":[{}]}},"draws":[{}]}}]"#, tinted(0.0, 0.0, 128.0, 128.0, [0.5, 0.5, 0.5, 1.0]), black(0.0, 0.0, 64.0, 128.0), tinted(0.0, 0.0, 128.0, 128.0, [0.5, 0.5, 0.5, 1.0]));
        let got = ink(&mut c, &blend);
        assert!((got[64 * N + 30] - 0.75).abs() < 0.01 && (got[64 * N + 100] - 0.5).abs() < 0.01, "{} {}", got[64 * N + 30], got[64 * N + 100]);
    }
}
