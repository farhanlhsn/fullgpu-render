//! Revelado: la pasada de GPU que deja derecho y en RGB un fotograma que la composición no sabe leer tal cual
//! (Source::plain). Los vídeos normales no pasan por aquí.

use crate::source::{Light, Packing, Source};

const SOURCE: &str = include_str!("../../shaders/source.wgsl");

/// `Source` de source.wgsl.
#[repr(C)]
#[derive(Clone, Copy, bytemuck::Pod, bytemuck::Zeroable)]
struct Uniform {
    rgb: [[f32; 4]; 3],
    narrow: [[f32; 4]; 3],
    turn: [f32; 4],
    kind: [f32; 4],
}

/// Colores de BT.2020 a los de BT.709, en luz lineal (BT.2087).
const NARROW: [[f32; 4]; 3] = [[1.660_491, -0.587_641_1, -0.072_849_9, 0.0], [-0.124_550_5, 1.132_899_9, -0.008_349_4, 0.0], [-0.018_150_8, -0.100_578_9, 1.118_729_7, 0.0]];
const SAME: [[f32; 4]; 3] = [[1.0, 0.0, 0.0, 0.0], [0.0, 1.0, 0.0, 0.0], [0.0, 0.0, 1.0, 0.0]];

/// Filas de YUV (0..1, tal como se lee la textura) a RGB.
fn to_rgb(s: &Source) -> [[f32; 4]; 3] {
    let (kr, kb) = s.matrix.luma();
    let kg = 1.0 - kr - kb;
    // Con 16 bits, 1 es 255 * 256: el blanco de un vídeo de rango completo llega un poco más arriba.
    let white = if s.packing() == (Packing::Planes { deep: true }) { 65280.0 / 65472.0 } else { 1.0 };
    let (black, y, c) = if s.full_range { (0.0, white, white) } else { (16.0, 255.0 / 219.0, 255.0 / 224.0) };
    let row = |cb: f32, cr: f32| [y, cb * c, cr * c, -(black * y + 128.0 * c * (cb + cr)) / 255.0];
    let (r, b) = (2.0 * (1.0 - kr), 2.0 * (1.0 - kb));
    [row(0.0, r), row(-b * kb / kg, -r * kr / kg), row(b, 0.0)]
}

impl Uniform {
    fn new(s: &Source) -> Self {
        let light = match s.light {
            Light::Sdr => 0.0,
            Light::Pq => 1.0,
            Light::Hlg => 2.0,
        };
        let flag = |on: bool| if on { 1.0 } else { 0.0 };
        let low = if s.packing() == (Packing::Planes { deep: true }) { 1.0 / 256.0 } else { 1.0 };
        Self {
            rgb: to_rgb(s),
            narrow: if s.wide { NARROW } else { SAME },
            turn: s.turn.map(f32::from),
            kind: [light, flag(s.rgba()), if s.vivid { 2.0 } else { flag(s.wide || light > 0.0) }, low],
        }
    }
}

/// La pasada de un vídeo, con su textura de salida.
pub struct Print {
    pub view: wgpu::TextureView,
    group: wgpu::BindGroup,
    planes: bool,
    uniform: wgpu::Buffer,
}

impl Print {
    /// Si el siguiente fotograma, en tres planos, trae U y V a la mitad de ancho.
    pub fn halves(&self, queue: &wgpu::Queue, on: bool) {
        let at = (std::mem::offset_of!(Uniform, kind) + 4) as u64;
        queue.write_buffer(&self.uniform, at, bytemuck::bytes_of(&if on { 1.0f32 } else { 0.0 }));
    }
}

pub struct Developer {
    pipe: wgpu::RenderPipeline,
    /// Para los que llegan en tres planos.
    planes: wgpu::RenderPipeline,
    sampler: wgpu::Sampler,
}

impl Developer {
    pub fn new(device: &wgpu::Device) -> Self {
        let module = device.create_shader_module(wgpu::ShaderModuleDescriptor { label: Some("source"), source: wgpu::ShaderSource::Wgsl(SOURCE.into()) });
        // Con decimales: lo que se redondee aquí se notaría al componer.
        let targets = [Some(wgpu::TextureFormat::Rgba16Float.into())];
        let pipe = |entry: &str| {
            device.create_render_pipeline(&wgpu::RenderPipelineDescriptor {
                label: Some("source"),
                layout: None,
                vertex: wgpu::VertexState { module: &module, entry_point: Some("vs_source"), compilation_options: Default::default(), buffers: &[] },
                primitive: Default::default(),
                depth_stencil: None,
                multisample: Default::default(),
                fragment: Some(wgpu::FragmentState { module: &module, entry_point: Some(entry), compilation_options: Default::default(), targets: &targets }),
                multiview_mask: None,
                cache: None,
            })
        };
        let sampler = device.create_sampler(&wgpu::SamplerDescriptor { mag_filter: wgpu::FilterMode::Linear, min_filter: wgpu::FilterMode::Linear, ..Default::default() });
        Self { pipe: pipe("fs_source"), planes: pipe("fs_planes"), sampler }
    }

    /// Para los fotogramas que se suban a `y` y `uv` (en tres planos, a las tres capas de `y`); `size`, el de la imagen ya derecha.
    pub fn print(&self, device: &wgpu::Device, s: &Source, (w, h): (u32, u32), y: &wgpu::Texture, uv: &wgpu::Texture) -> Print {
        use wgpu::util::DeviceExt;
        let uniform = device.create_buffer_init(&wgpu::util::BufferInitDescriptor { label: Some("source"), contents: bytemuck::bytes_of(&Uniform::new(s)), usage: wgpu::BufferUsages::UNIFORM | wgpu::BufferUsages::COPY_DST });
        let out = device.create_texture(&wgpu::TextureDescriptor {
            label: Some("source"),
            size: wgpu::Extent3d { width: w, height: h, depth_or_array_layers: 1 },
            mip_level_count: 1,
            sample_count: 1,
            dimension: wgpu::TextureDimension::D2,
            format: wgpu::TextureFormat::Rgba16Float,
            usage: wgpu::TextureUsages::RENDER_ATTACHMENT | wgpu::TextureUsages::TEXTURE_BINDING,
            view_formats: &[],
        });
        let [y, uv] = [y, uv].map(|t| t.create_view(&Default::default()));
        let planes = matches!(s.packing(), Packing::Planes { .. });
        let resources = if planes {
            vec![(0, uniform.as_entire_binding()), (4, wgpu::BindingResource::TextureView(&y))]
        } else {
            vec![(0, uniform.as_entire_binding()), (1, wgpu::BindingResource::Sampler(&self.sampler)), (2, wgpu::BindingResource::TextureView(&y)), (3, wgpu::BindingResource::TextureView(&uv))]
        };
        let entries: Vec<_> = resources.into_iter().map(|(binding, resource)| wgpu::BindGroupEntry { binding, resource }).collect();
        let pipe = if planes { &self.planes } else { &self.pipe };
        let group = device.create_bind_group(&wgpu::BindGroupDescriptor { label: Some("source"), layout: &pipe.get_bind_group_layout(0), entries: &entries });
        Print { view: out.create_view(&Default::default()), group, planes, uniform }
    }

    pub fn run(&self, enc: &mut wgpu::CommandEncoder, print: &Print) {
        let mut pass = enc.begin_render_pass(&wgpu::RenderPassDescriptor {
            label: Some("source"),
            color_attachments: &[Some(wgpu::RenderPassColorAttachment {
                view: &print.view,
                depth_slice: None,
                resolve_target: None,
                ops: wgpu::Operations { load: wgpu::LoadOp::Clear(wgpu::Color::TRANSPARENT), store: wgpu::StoreOp::Store },
            })],
            ..Default::default()
        });
        pass.set_pipeline(if print.planes { &self.planes } else { &self.pipe });
        pass.set_bind_group(0, &print.group, &[]);
        pass.draw(0..3, 0..1);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::source::Matrix;

    fn rgb(s: &Source, yuv: [f32; 3]) -> [i32; 3] {
        to_rgb(s).map(|r| (255.0 * (r[0] * yuv[0] / 255.0 + r[1] * yuv[1] / 255.0 + r[2] * yuv[2] / 255.0 + r[3])).round() as i32)
    }

    #[test]
    fn cada_matriz_devuelve_los_colores_puros() {
        // Verde puro codificado con cada matriz.
        let bt601 = Source { matrix: Matrix::Bt601, ..Default::default() };
        assert_eq!(rgb(&bt601, [144.55, 53.80, 34.21]), [0, 255, 0]);
        assert_eq!(rgb(&Source::default(), [144.55, 53.80, 34.21])[1], 215, "leído como BT.709");
        let full = Source { full_range: true, ..bt601 };
        assert_eq!(rgb(&full, [149.685, 43.53, 21.23]), [0, 255, 0]);
        for s in [Source::default(), full, Source { matrix: Matrix::Bt2020, ..Default::default() }] {
            let grey = if s.full_range { 128.0 } else { 16.0 + 219.0 * 128.0 / 255.0 };
            assert_eq!(rgb(&s, [grey, 128.0, 128.0]), [128; 3], "{:?}", s.matrix);
        }
    }

    #[test]
    fn el_blanco_no_cambia_al_estrechar_los_colores() {
        for row in NARROW {
            assert!((row.iter().sum::<f32>() - 1.0).abs() < 1e-3, "{row:?}");
        }
    }
}
