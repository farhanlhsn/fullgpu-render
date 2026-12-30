//! Los fotogramas que le faltan a un vídeo que va despacio (`Stream::smooth`): de cada dos seguidos de la fuente se calcula una vez
//! hacia dónde se mueve todo, y de ahí sale la imagen de cualquier momento entre los dos. Las pasadas están en smooth.wgsl.

use crate::moments::Moment;

const SMOOTH: &str = include_str!("../../shaders/smooth.wgsl");
const FLOW: wgpu::TextureFormat = wgpu::TextureFormat::Rg16Float;
const COLOR: wgpu::TextureFormat = wgpu::TextureFormat::Rgba16Float;

/// Con el lado mayor más largo que esto, el movimiento se busca otra vez a la mitad de tamaño: en 4K tardaría el cuádruple para lo mismo.
const SIDE: u32 = 1300;
/// El último nivel es el primero con el lado menor por debajo de esto.
const SMALLEST: u32 = 24;
/// Vueltas de fs_solve, un número par.
const TURNS: usize = 4;

/// Cada pasada: su shader, lo que escribe y si lee con el muestreador y la fase.
const STAGES: [(&str, &[wgpu::TextureFormat], bool, bool); 13] = [
    ("fs_copy", &[COLOR], false, false),
    ("fs_half", &[COLOR], true, false),
    ("fs_first", &[FLOW], true, false),
    ("fs_next", &[FLOW], true, false),
    ("fs_median", &[FLOW], false, false),
    ("fs_tensor", &[COLOR, FLOW], true, false),
    ("fs_edges", &[FLOW], false, false),
    ("fs_solve", &[FLOW], false, false),
    ("fs_add", &[FLOW], false, false),
    ("fs_cut", &[FLOW], true, false),
    ("fs_meet", &[COLOR], true, true),
    ("fs_calm", &[COLOR], false, false),
    ("fs_paint", &[COLOR], true, true),
];

/// Los tamaños a los que se busca el movimiento, del más grande al más pequeño.
fn levels(w: u32, h: u32) -> Vec<(u32, u32)> {
    let half = |(w, h): (u32, u32)| (w.div_ceil(2), h.div_ceil(2));
    // A la mitad sale igual de bien que entero, o mejor, y en la cuarta parte de tiempo.
    let mut size = half((w, h));
    while size.0.max(size.1) > SIDE {
        size = half(size);
    }
    let mut all = vec![size];
    while size.0.min(size.1) >= SMALLEST {
        size = half(size);
        all.push(size);
    }
    all
}

/// Una pasada con todo ya puesto. Sin `group`, solo borra.
struct Pass {
    stage: usize,
    group: Option<wgpu::BindGroup>,
    to: Vec<wgpu::TextureView>,
}

pub struct Smoother {
    pipes: Vec<wgpu::RenderPipeline>,
    sampler: wgpu::Sampler,
}

/// Lo de un vídeo: las pasadas para cuando el primero de los dos fotogramas está en una textura y para cuando está en la otra.
pub struct Tween {
    /// La imagen que se ve.
    pub out: wgpu::Texture,
    phase: wgpu::Buffer,
    copy: [Pass; 2],
    shrink: [Vec<Pass>; 2],
    flow: [Vec<Pass>; 2],
    paint: [Vec<Pass>; 2],
    /// Qué enseñar en el próximo fotograma, y en qué textura está el primero de los dos.
    aim: Option<(usize, Moment)>,
    /// De qué fotogramas es el movimiento ya calculado, y lo que hay en `out`.
    known: Option<(usize, usize)>,
    shown: Option<Moment>,
}

fn texture(device: &wgpu::Device, (w, h): (u32, u32), format: wgpu::TextureFormat) -> wgpu::Texture {
    device.create_texture(&wgpu::TextureDescriptor {
        label: Some("smooth"),
        size: wgpu::Extent3d { width: w, height: h, depth_or_array_layers: 1 },
        mip_level_count: 1,
        sample_count: 1,
        dimension: wgpu::TextureDimension::D2,
        format,
        usage: wgpu::TextureUsages::RENDER_ATTACHMENT | wgpu::TextureUsages::TEXTURE_BINDING,
        view_formats: &[],
    })
}

impl Smoother {
    pub fn new(device: &wgpu::Device) -> Self {
        let module = device.create_shader_module(wgpu::ShaderModuleDescriptor { label: Some("smooth"), source: wgpu::ShaderSource::Wgsl(SMOOTH.into()) });
        let pipe = |(entry, targets, ..): &(&str, &[wgpu::TextureFormat], bool, bool)| {
            let targets: Vec<_> = targets.iter().map(|f| Some((*f).into())).collect();
            device.create_render_pipeline(&wgpu::RenderPipelineDescriptor {
                label: Some(entry),
                layout: None,
                vertex: wgpu::VertexState { module: &module, entry_point: Some("vs_all"), compilation_options: Default::default(), buffers: &[] },
                primitive: Default::default(),
                depth_stencil: None,
                multisample: Default::default(),
                fragment: Some(wgpu::FragmentState { module: &module, entry_point: Some(entry), compilation_options: Default::default(), targets: &targets }),
                multiview_mask: None,
                cache: None,
            })
        };
        let sampler = device.create_sampler(&wgpu::SamplerDescriptor { mag_filter: wgpu::FilterMode::Linear, min_filter: wgpu::FilterMode::Linear, ..Default::default() });
        Self { pipes: STAGES.iter().map(pipe).collect(), sampler }
    }

    /// Para un vídeo de `size` cuyos fotogramas, ya derechos y en RGB, se turnan en las texturas `lanes`.
    pub fn tween(&self, device: &wgpu::Device, size: (u32, u32), lanes: &[wgpu::TextureView; 2]) -> Tween {
        let phase = device.create_buffer(&wgpu::BufferDescriptor { label: Some("smooth"), size: 16, usage: wgpu::BufferUsages::UNIFORM | wgpu::BufferUsages::COPY_DST, mapped_at_creation: false });
        let view = |size, format| texture(device, size, format).create_view(&Default::default());
        let out = texture(device, size, COLOR);
        let shown = out.create_view(&Default::default());
        let pass = |name: &str, from: &[(u32, &wgpu::TextureView)], to: &[&wgpu::TextureView]| {
            let stage = STAGES.iter().position(|s| s.0 == name).expect("una pasada");
            let mut entries: Vec<_> = from.iter().map(|&(binding, v)| wgpu::BindGroupEntry { binding, resource: wgpu::BindingResource::TextureView(v) }).collect();
            if STAGES[stage].2 {
                entries.push(wgpu::BindGroupEntry { binding: 0, resource: wgpu::BindingResource::Sampler(&self.sampler) });
            }
            if STAGES[stage].3 {
                entries.push(wgpu::BindGroupEntry { binding: 9, resource: phase.as_entire_binding() });
            }
            let group = device.create_bind_group(&wgpu::BindGroupDescriptor { label: Some("smooth"), layout: &self.pipes[stage].get_bind_group_layout(0), entries: &entries });
            Pass { stage, group: Some(group), to: to.iter().map(|&v| v.clone()).collect() }
        };

        // Las copias pequeñas de cada textura, y lo que se va calculando, que vale para los dos órdenes.
        let sizes = levels(size.0, size.1);
        let small: [Vec<wgpu::TextureView>; 2] = [0, 1].map(|_| sizes.iter().map(|&s| view(s, COLOR)).collect());
        let mut shrink = Vec::new();
        for lane in 0..2 {
            let (mut from, mut at) = (lanes[lane].clone(), size);
            let mut steps = Vec::new();
            loop {
                at = (at.0.div_ceil(2), at.1.div_ceil(2));
                if at == sizes[0] {
                    break;
                }
                let to = view(at, COLOR);
                steps.push(pass("fs_half", &[(1, &from)], &[&to]));
                from = to;
            }
            for to in &small[lane] {
                steps.push(pass("fs_half", &[(1, &from)], &[to]));
                from = to.clone();
            }
            shrink.push(steps);
        }
        let mut shrink = shrink.into_iter();
        let shrink = [shrink.next().expect("dos"), shrink.next().expect("dos")];
        struct Level {
            draft: [wgpu::TextureView; 2],
            step: [wgpu::TextureView; 2],
            tensor: wgpu::TextureView,
            rest: wgpu::TextureView,
            edges: wgpu::TextureView,
            flow: [wgpu::TextureView; 2],
        }
        let work: Vec<Level> = sizes
            .iter()
            .map(|&s| {
                let two = || [view(s, FLOW), view(s, FLOW)];
                Level { draft: two(), step: two(), tensor: view(s, COLOR), rest: view(s, FLOW), edges: view(s, FLOW), flow: two() }
            })
            .collect();
        let cut = view((1, 1), FLOW);
        let meet = [view(sizes[0], COLOR), view(sizes[0], COLOR)];

        let flow = |first: usize| {
            let mut all = Vec::new();
            for way in 0..2 {
                let (from, to) = (&small[(first + way) % 2], &small[(first + way + 1) % 2]);
                for (i, l) in work.iter().enumerate().rev() {
                    let (a, b) = (&from[i], &to[i]);
                    all.push(match work.get(i + 1) {
                        None => pass("fs_first", &[(1, a), (2, b)], &[&l.draft[0]]),
                        Some(before) => pass("fs_next", &[(1, a), (2, b), (3, &before.flow[way])], &[&l.draft[0]]),
                    });
                    let v = &l.draft[1];
                    all.push(pass("fs_median", &[(1, a), (3, &l.draft[0])], &[v]));
                    all.push(pass("fs_tensor", &[(1, a), (2, b), (3, v)], &[&l.tensor, &l.rest]));
                    all.push(pass("fs_edges", &[(1, a), (3, v)], &[&l.edges]));
                    all.push(Pass { stage: 0, group: None, to: vec![l.step[0].clone()] });
                    for t in 0..TURNS {
                        all.push(pass("fs_solve", &[(3, v), (4, &l.step[t % 2]), (5, &l.tensor), (6, &l.rest), (7, &l.edges)], &[&l.step[1 - t % 2]]));
                    }
                    all.push(pass("fs_add", &[(3, v), (4, &l.step[TURNS % 2])], &[&l.draft[0]]));
                    all.push(pass("fs_median", &[(1, a), (3, &l.draft[0])], &[&l.flow[way]]));
                    if way == 0 && i + 1 == work.len() {
                        all.push(pass("fs_cut", &[(1, a), (2, b), (3, &l.flow[way])], &[&cut]));
                    }
                }
            }
            all
        };
        let paint = |first: usize| {
            let (a, b) = (&lanes[first], &lanes[1 - first]);
            vec![
                pass("fs_meet", &[(1, a), (2, b), (3, &work[0].flow[0]), (4, &work[0].flow[1]), (8, &cut)], &[&meet[0]]),
                pass("fs_calm", &[(3, &meet[0])], &[&meet[1]]),
                pass("fs_paint", &[(1, a), (2, b), (3, &meet[1])], &[&shown]),
            ]
        };
        let copy = [0, 1].map(|lane| pass("fs_copy", &[(1, &lanes[lane])], &[&shown]));
        let (paint, flow) = ([0, 1].map(paint), [0, 1].map(flow));
        Tween { out, phase, copy, shrink, flow, paint, aim: None, known: None, shown: None }
    }

    /// Deja en `out` lo que se haya pedido con `aim`, si no está ya.
    pub fn run(&self, queue: &wgpu::Queue, enc: &mut wgpu::CommandEncoder, tween: &mut Tween) {
        let Some((lane, m)) = tween.aim.take().filter(|(_, m)| tween.shown != Some(*m)) else { return };
        tween.shown = Some(m);
        if m.toward == 0.0 {
            return self.pass(enc, &tween.copy[lane]);
        }
        if tween.known.replace((m.frame, m.next)) != Some((m.frame, m.next)) {
            tween.shrink.iter().flatten().chain(&tween.flow[lane]).for_each(|p| self.pass(enc, p));
        }
        queue.write_buffer(&tween.phase, 0, bytemuck::cast_slice(&[m.toward, 0.0, 0.0, 0.0]));
        tween.paint[lane].iter().for_each(|p| self.pass(enc, p));
    }

    fn pass(&self, enc: &mut wgpu::CommandEncoder, p: &Pass) {
        let to: Vec<_> = p
            .to
            .iter()
            .map(|view| {
                let ops = wgpu::Operations { load: wgpu::LoadOp::Clear(wgpu::Color::TRANSPARENT), store: wgpu::StoreOp::Store };
                Some(wgpu::RenderPassColorAttachment { view, depth_slice: None, resolve_target: None, ops })
            })
            .collect();
        let mut pass = enc.begin_render_pass(&wgpu::RenderPassDescriptor { label: Some("smooth"), color_attachments: &to, ..Default::default() });
        if let Some(group) = &p.group {
            pass.set_pipeline(&self.pipes[p.stage]);
            pass.set_bind_group(0, group, &[]);
            pass.draw(0..3, 0..1);
        }
    }
}

impl Tween {
    pub fn aim(&mut self, lane: usize, show: Moment) {
        self.aim = Some((lane, show));
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::gpu::Compositor;
    use crate::layout::Draw;
    use crate::pixels::{Color, Pixels};
    use crate::source::Source;

    const W: usize = 320;
    const H: usize = 180;

    /// Un dibujo con detalle por todas partes, distinto para cada `seed`: 0..1 en cada canal.
    fn pattern(x: f32, y: f32, seed: f32) -> [f32; 3] {
        [0.0, 1.0, 2.0].map(|c| {
            let (u, v) = (x * 0.21 + seed * 1.7 + c, y * 0.17 + seed * 2.3 - c);
            0.5 + 0.17 * u.sin() * v.cos() + 0.17 * (u * 0.37 + v * 0.61).sin() + 0.12 * (u * 1.3 - v * 0.9).cos()
        })
    }

    /// Un fondo que se corre 3 px por fotograma y, delante, un cuadro con lo suyo que va hacia el otro lado a 14.
    fn scene(t: f32, seed: f32) -> Vec<u8> {
        let (left, top) = (190.0 - 14.0 * t, 60.0);
        let mut out = Vec::with_capacity(W * H * 4);
        for i in 0..W * H {
            let (x, y) = ((i % W) as f32, (i / W) as f32);
            let inside = x >= left && x < left + 60.0 && y >= top && y < top + 60.0;
            let c = if inside { pattern((x - left) * 1.5, y * 1.5, seed + 9.0) } else { pattern(x - 3.0 * t, y, seed) };
            out.extend(c.map(|v| (v * 255.0).round() as u8));
            out.push(255);
        }
        out
    }

    fn compositor() -> Compositor {
        let mut c = Compositor::open().unwrap();
        c.output(Pixels::Rgba, Color::default());
        c.resize(W as u32, H as u32, "#00000000");
        c
    }

    fn painted(c: &mut Compositor) -> Vec<u8> {
        let draw = format!(r#"[{{"kind":"video","source":"v","quad":[0,0,{W},{H}],"rect":[-9,-9,999,999],"radius":0,"softness":0.001,"opacity":1}}]"#);
        c.render(&serde_json::from_str::<Vec<Draw>>(&draw).unwrap(), 0);
        c.read(0).unwrap()
    }

    /// Lo que sale en ese momento entre dos imágenes RGBA.
    fn between(a: &[u8], b: &[u8], toward: f32) -> Vec<u8> {
        let mut c = compositor();
        c.add_smooth("v", W as u32, H as u32, &Source { rgb: true, alpha: true, ..Default::default() });
        c.upload(&c.lane("v", 1), a);
        c.upload(&c.lane("v", 0), b);
        c.aim("v", 1, Moment { frame: 0, next: (toward > 0.0) as usize, toward });
        painted(&mut c)
    }

    /// Decibelios de parecido.
    fn psnr(a: &[u8], b: &[u8]) -> f64 {
        let sum: f64 = a.iter().zip(b).map(|(a, b)| (*a as f64 - *b as f64).powi(2)).sum();
        10.0 * (255.0f64.powi(2) / (sum / a.len() as f64).max(1e-6)).log10()
    }

    #[test]
    #[ignore = "necesita una GPU NVIDIA"]
    fn hace_el_fotograma_que_falta_siguiendo_el_movimiento() {
        let (a, b) = (scene(0.0, 1.0), scene(1.0, 1.0));
        for t in [0.25, 0.5, 0.75] {
            let want = scene(t, 1.0);
            let mixed: Vec<u8> = a.iter().zip(&b).map(|(a, b)| (*a as f32 * (1.0 - t) + *b as f32 * t).round() as u8).collect();
            let (ours, mixed) = (psnr(&between(&a, &b, t), &want), psnr(&mixed, &want));
            assert!(ours > 32.0 && ours > mixed + 6.0, "en {t}: {ours:.1} dB, y mezclando {mixed:.1}");
        }
    }

    #[test]
    #[ignore = "necesita una GPU NVIDIA"]
    fn un_fotograma_de_la_fuente_se_ve_intacto() {
        let (a, b) = (scene(0.0, 1.0), scene(1.0, 1.0));
        assert!(between(&a, &b, 0.0) == a);
    }

    #[test]
    #[ignore = "necesita una GPU NVIDIA"]
    fn de_una_escena_a_otra_no_se_deforma_nada() {
        let (a, b) = (scene(0.0, 1.0), scene(0.0, 40.0));
        for t in [0.25, 0.75] {
            let got = between(&a, &b, t);
            assert!(psnr(&got, &a) > 45.0, "en {t}: {:.1} dB", psnr(&got, &a));
        }
    }

    #[test]
    #[ignore = "necesita una GPU NVIDIA"]
    fn lo_transparente_tambien_se_mueve() {
        // Un disco suelto, sin fondo, que avanza 24 px.
        let disc = |t: f32| -> Vec<u8> {
            (0..W * H)
                .flat_map(|i| {
                    let (x, y) = ((i % W) as f32 - 100.0 - 24.0 * t, (i / W) as f32 - 90.0);
                    let alpha = (30.5 - (x * x + y * y).sqrt()).clamp(0.0, 1.0);
                    let c = pattern(x * 2.0, y * 2.0, 3.0).map(|v| (v * alpha * 255.0).round() as u8);
                    [c[0], c[1], c[2], (alpha * 255.0).round() as u8]
                })
                .collect()
        };
        let got = between(&disc(0.0), &disc(1.0), 0.5);
        let alpha = |x: usize| got[(90 * W + x) * 4 + 3];
        assert_eq!([alpha(75), alpha(112), alpha(149)], [0, 255, 0], "el disco está en el medio y solo ahí");
    }

    #[test]
    #[ignore = "necesita una GPU NVIDIA"]
    fn da_igual_en_que_textura_este_cada_uno() {
        let (a, b, d) = (scene(0.0, 1.0), scene(1.0, 1.0), scene(2.0, 1.0));
        let mut c = compositor();
        c.add_smooth("v", W as u32, H as u32, &Source { rgb: true, ..Default::default() });
        let mut see = |fresh: &[(usize, &Vec<u8>)], lane: usize, frame: usize| {
            fresh.iter().for_each(|(lane, f)| c.upload(&c.lane("v", *lane), f));
            c.aim("v", lane, Moment { frame, next: frame + 1, toward: 0.5 });
            painted(&mut c)
        };
        let first = see(&[(0, &a), (1, &b)], 0, 0);
        let second = see(&[(0, &d)], 1, 1);
        assert!(first == between(&a, &b, 0.5) && second == between(&b, &d, 0.5));
        c.remove_source("v");
        c.add_source("v", W as u32, H as u32, &Source { rgb: true, ..Default::default() });
        c.upload("v", &a);
        assert!(painted(&mut c) == a, "y se puede quitar");
    }

    #[test]
    fn el_movimiento_se_busca_a_la_mitad_y_en_4k_a_la_cuarta_parte() {
        assert_eq!(levels(1920, 1080), [(960, 540), (480, 270), (240, 135), (120, 68), (60, 34), (30, 17)]);
        assert_eq!(levels(3840, 2160)[0], (960, 540));
        assert_eq!(levels(1080, 1920)[0], (540, 960));
        assert_eq!(levels(2, 2), [(1, 1)]);
    }
}
