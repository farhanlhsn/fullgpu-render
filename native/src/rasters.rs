//! Texturas de textos e imágenes hechas cuando hacen falta. Varios hilos rasterizan lo que van a pedir los próximos
//! fotogramas y, al pasar de `budget` bytes, se sueltan las texturas que llevan más tiempo sin usarse. Así un texto que
//! cambia en cada fotograma no guarda una textura por fotograma. El raster es trabajo de CPU: solo sube a la GPU el resultado.

use std::collections::{HashMap, VecDeque};
use std::sync::{Arc, Condvar, Mutex, MutexGuard};

use crate::crash::caught;
use crate::cube;
use crate::ffmpeg;
use crate::layout::{Draw, Filter, RawSpec, SvgSpec, TextSpec};
use crate::p3;
use crate::picture;
use crate::sharp;
use crate::svg;
use crate::text::{TextImage, TextRasterizer};

/// Bytes de GPU para textos e imágenes. Un fotograma que necesita más los tiene igualmente.
pub const BUDGET: u64 = 512 << 20;

/// Lo que se dibuja con una textura propia; los textos, con su ampliación (`sharp::step`).
#[derive(Clone, PartialEq, Eq, Hash, Debug)]
pub enum Key {
    Text(String, u32),
    Image(String),
    /// La tabla de un .cube, que también va en `images`.
    Lut(String),
    /// Con su escalón (`svg::step`).
    Svg(String, i32),
}

/// Texturas que usa una lista de dibujo, sin repetir, en una salida ampliada `base` veces.
pub fn needs(draws: &[Draw], base: f32) -> Vec<Key> {
    fn walk(draws: &[Draw], base: f32, out: &mut Vec<Key>) {
        for d in draws {
            if let Draw::Paint(p) = d {
                walk(p.text.as_deref().map_or(&[], std::slice::from_ref), base, out);
            }
            let key = match d {
                Draw::Text { id, scale, .. } => Key::Text(id.clone(), sharp::step(*scale / base)),
                Draw::Image { id, .. } => Key::Image(id.clone()),
                Draw::Svg { id, scale, .. } => Key::Svg(id.clone(), svg::step(*scale)),
                Draw::Group { draws, matte, filters, backdrop, .. } => {
                    walk(draws, base, out);
                    walk(matte.as_ref().map_or(&[], |m| &m.draws), base, out);
                    for f in filters.iter().chain(backdrop.iter().flat_map(|b| &b.filters)) {
                        if let Filter::Grade { image: Some(id), .. } = f {
                            add(Key::Lut(id.clone()), out);
                        }
                    }
                    continue;
                }
                Draw::Transition { before, after, .. } => {
                    walk(before, base, out);
                    walk(after, base, out);
                    continue;
                }
                Draw::Paint(p) => match (&p.image, &p.svg) {
                    (Some(id), _) => Key::Image(id.clone()),
                    (_, Some(s)) => Key::Svg(s.id.clone(), svg::step(s.scale)),
                    _ => continue,
                },
                Draw::Shape { .. } | Draw::Video { .. } => continue,
            };
            add(key, out);
        }
    }
    fn add(key: Key, out: &mut Vec<Key>) {
        if !out.contains(&key) {
            out.push(key);
        }
    }
    let mut out = vec![];
    walk(draws, base, &mut out);
    out
}

/// Un raster listo para subir.
pub struct Raster {
    pub image: TextImage,
    /// Tamaño que tendría sin ampliar.
    pub size: [u32; 2],
    /// Cuánto está ampliado.
    pub k: f32,
    /// Dónde cae su esquina dentro de lo que dibuja, sin ampliar (un SVG solo guarda la parte pintada).
    pub at: [f32; 2],
}

impl From<TextImage> for Raster {
    fn from(image: TextImage) -> Self {
        Self { size: [image.w, image.h], image, k: 1.0, at: [0.0; 2] }
    }
}

/// De qué sale un raster.
pub enum Job {
    /// Con su ampliación y la de toda la salida.
    Text(Arc<TextSpec>, u32, f32),
    Image(String),
    Lut(String),
    /// Píxeles de un archivo sin cabecera; con `true`, se borra al leerlo (ver ImageSpec::temp).
    Raw(String, RawSpec, bool),
    /// Con su escalón y la carpeta de los medios.
    Svg(Arc<SvgSpec>, i32, String),
}

/// Lee un archivo de píxeles RGBA y lo deja premultiplicado y sin relleno entre filas.
fn read_raw(path: &str, raw: RawSpec, temp: bool) -> anyhow::Result<TextImage> {
    let mut rgba = std::fs::read(path).map_err(|e| anyhow::anyhow!("could not read the bitmap {path}: {e}"))?;
    if temp {
        let _ = std::fs::remove_file(path);
    }
    let (row, rows) = (raw.width as usize * 4, raw.height as usize);
    let stride = raw.stride.map_or(row, |s| s as usize);
    anyhow::ensure!(row > 0 && rows > 0 && stride >= row && rgba.len() >= stride * (rows - 1) + row, "the bitmap {path} has {} bytes, too few for {}x{}", rgba.len(), raw.width, raw.height);
    if stride > row {
        for y in 1..rows {
            rgba.copy_within(y * stride..y * stride + row, y * row);
        }
    }
    rgba.truncate(row * rows);
    if !raw.premultiplied {
        ffmpeg::premultiply(&mut rgba);
    }
    if raw.p3 {
        p3::to_srgb(&mut rgba);
    }
    Ok(TextImage { w: raw.width, h: raw.height, rgba, bleed: [0, 0] })
}

impl Job {
    /// Si lo que hace no se puede volver a hacer.
    fn once(&self) -> bool {
        matches!(self, Self::Raw(.., true))
    }

    fn run(self, fonts: &mut Option<TextRasterizer>, max_side: u32) -> anyhow::Result<Raster> {
        match self {
            Self::Text(spec, step, base) => {
                let fonts = fonts.get_or_insert_with(TextRasterizer::new);
                let (image, size, k) = fonts.raster_by(&spec, &|size| sharp::enlarge(step, base, size, max_side));
                Ok(Raster { image, size, k, at: [0.0; 2] })
            }
            Self::Svg(spec, step, root) => svg::raster(&spec, step, &root, fonts.get_or_insert_with(TextRasterizer::new), max_side.min(sharp::MAX_SIDE)),
            Self::Image(path) => Ok(picture::fitting(ffmpeg::load_image(&path)?, max_side).into()),
            Self::Lut(path) => Ok(cube::load(&path)?.into()),
            Self::Raw(path, raw, temp) => {
                anyhow::ensure!(raw.width.max(raw.height) <= max_side, "a bitmap of {}x{} px is larger than the GPU allows ({max_side} px)", raw.width, raw.height);
                Ok(read_raw(&path, raw, temp)?.into())
            }
        }
    }
}

/// Donde acaban los rasters (el compositor).
pub trait Gpu {
    fn add(&mut self, key: &Key, raster: &Raster);
    fn remove(&mut self, key: &Key);
}

enum What {
    Pending,
    Ready(anyhow::Result<Raster>),
    OnGpu,
}

struct Entry {
    /// Último fotograma previsto que la usa.
    last: usize,
    bytes: u64,
    /// No se puede rehacer, y no va a volver: se suelta en cuanto un fotograma no la usa.
    once: bool,
    what: What,
}

#[derive(Default)]
struct State {
    entries: HashMap<Key, Entry>,
    queue: VecDeque<(Key, Job)>,
    pending: usize,
    /// Bytes de lo ya rasterizado, esté o no en la GPU.
    bytes: u64,
    /// Fotogramas ya pintados.
    painted: usize,
    closed: bool,
}

impl State {
    /// Bytes que hacen falta para los fotogramas previstos y aún sin pintar.
    fn ahead(&self) -> u64 {
        self.entries.values().filter(|e| e.last >= self.painted).map(|e| e.bytes).sum()
    }
}

pub struct Rasters {
    state: Mutex<State>,
    changed: Condvar,
    budget: u64,
    max_side: u32,
    threads: usize,
}

impl Rasters {
    pub fn new(max_side: u32, budget: u64) -> Arc<Self> {
        let threads = std::thread::available_parallelism().map_or(2, |n| n.get() / 2).clamp(1, 6);
        let all = Arc::new(Self { state: Mutex::default(), changed: Condvar::new(), budget, max_side, threads });
        for _ in 0..threads {
            let all = all.clone();
            std::thread::spawn(move || all.work());
        }
        all
    }

    fn lock(&self) -> MutexGuard<'_, State> {
        self.state.lock().expect("estado de los rasters")
    }

    fn wait<'a>(&self, s: MutexGuard<'a, State>) -> MutexGuard<'a, State> {
        self.changed.wait(s).expect("estado de los rasters")
    }

    fn work(&self) {
        let mut fonts = None;
        loop {
            let (key, job) = {
                let mut s = self.lock();
                loop {
                    if s.closed {
                        return;
                    }
                    if let Some(next) = s.queue.pop_front() {
                        break next;
                    }
                    s = self.wait(s);
                }
            };
            // Un fallo del hilo dejaría al pintor esperando para siempre: sale como error de su fotograma.
            let done = caught(|| job.run(&mut fonts, self.max_side)).unwrap_or_else(|e| Err(anyhow::anyhow!("could not rasterize {key:?}: {e}")));
            let mut s = self.lock();
            let bytes = done.as_ref().map_or(0, |r| r.image.rgba.len() as u64);
            s.pending -= 1;
            s.bytes += bytes;
            let e = s.entries.get_mut(&key).expect("lo pendiente no se suelta");
            (e.bytes, e.what) = (bytes, What::Ready(done));
            self.changed.notify_all();
        }
    }

    /// Prevé lo que usa el fotograma `f` (van en orden) y pide lo que falte. Se adelanta al pintor mientras quepa en
    /// `budget`; si no, espera. false si ya no hace falta seguir.
    pub fn plan(&self, f: usize, needs: &[Key], mut job: impl FnMut(&Key) -> anyhow::Result<Job>) -> anyhow::Result<bool> {
        let mut s = self.lock();
        while !s.closed && f > s.painted && (s.pending > 2 * self.threads || s.ahead() > self.budget) {
            s = self.wait(s);
        }
        for key in needs {
            if let Some(e) = s.entries.get_mut(key) {
                e.last = f;
                continue;
            }
            let job = job(key)?;
            s.entries.insert(key.clone(), Entry { last: f, bytes: 0, once: job.once(), what: What::Pending });
            s.queue.push_back((key.clone(), job));
            s.pending += 1;
        }
        self.changed.notify_all();
        Ok(!s.closed)
    }

    /// Deja en la GPU lo que usa el fotograma `f`, ya previsto, y suelta lo que sobre.
    pub fn show(&self, gpu: &mut impl Gpu, f: usize, needs: &[Key]) -> anyhow::Result<()> {
        let mut s = self.lock();
        loop {
            let full = s.bytes > self.budget;
            // Lo rasterizado para un fotograma que al final no se pintó (serve.rs) tampoco se queda.
            let old = s.entries.iter().filter(|(_, e)| (full || e.once) && e.last < f && !matches!(e.what, What::Pending)).min_by_key(|(_, e)| e.last);
            let Some(key) = old.map(|(k, _)| k.clone()) else { break };
            let Some(e) = s.entries.remove(&key) else { break };
            s.bytes -= e.bytes;
            if matches!(e.what, What::OnGpu) {
                gpu.remove(&key);
            }
        }
        for key in needs {
            let raster = loop {
                let e = s.entries.get_mut(key).expect("fotograma sin prever");
                match std::mem::replace(&mut e.what, What::OnGpu) {
                    What::OnGpu => break None,
                    What::Ready(Ok(r)) => break Some(r),
                    What::Ready(Err(e)) => {
                        s.entries.remove(key); // no está en la GPU: quien vuelva a pedirlo lo intenta otra vez
                        return Err(e);
                    }
                    What::Pending => e.what = What::Pending,
                }
                s = self.wait(s);
            };
            if let Some(r) = raster {
                drop(s);
                gpu.add(key, &r);
                s = self.lock();
            }
        }
        Ok(())
    }

    /// Ya están pintados los primeros `n` fotogramas.
    pub fn painted(&self, n: usize) {
        self.lock().painted = n;
        self.changed.notify_all();
    }

    /// Nadie va a pedir nada más.
    pub fn close(&self) {
        self.lock().closed = true;
        self.changed.notify_all();
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Una GPU de mentira que comprueba que nada se sube dos veces ni se suelta sin estar.
    #[derive(Default)]
    struct Fake {
        now: HashMap<Key, u64>,
        peak: u64,
        added: Vec<Key>,
    }

    impl Gpu for Fake {
        fn add(&mut self, key: &Key, r: &Raster) {
            assert!(self.now.insert(key.clone(), r.image.rgba.len() as u64).is_none(), "{key:?} ya estaba");
            self.added.push(key.clone());
            self.peak = self.peak.max(self.now.values().sum());
        }
        fn remove(&mut self, key: &Key) {
            assert!(self.now.remove(key).is_some(), "{key:?} no estaba");
        }
    }

    fn job(key: &Key) -> anyhow::Result<Job> {
        match key {
            Key::Text(id, step) => Ok(Job::Text(Arc::new(TextSpec { text: id.clone(), font_size: 40.0, ..Default::default() }), *step, 1.0)),
            Key::Image(path) => Ok(Job::Image(path.clone())),
            Key::Svg(..) | Key::Lut(_) => unreachable!(),
        }
    }

    /// Pinta `frames` (lo que usa cada uno) con un hilo que prevé por delante.
    fn run(frames: Vec<Vec<Key>>, budget: u64) -> (Fake, anyhow::Result<()>) {
        let rasters = Rasters::new(8192, budget);
        let (tx, rx) = std::sync::mpsc::sync_channel(48);
        let (plan, all) = (rasters.clone(), frames.clone());
        let planner = std::thread::spawn(move || {
            for (f, needs) in all.into_iter().enumerate() {
                if !plan.plan(f, &needs, job).unwrap() || tx.send(needs).is_err() {
                    break;
                }
            }
        });
        let mut gpu = Fake::default();
        let mut paint = || -> anyhow::Result<()> {
            for (f, needs) in rx.iter().enumerate() {
                rasters.show(&mut gpu, f, &needs)?;
                assert!(needs.iter().all(|k| gpu.now.contains_key(k)), "el fotograma {f} tiene lo suyo");
                rasters.painted(f + 1);
            }
            Ok(())
        };
        let painted = paint();
        rasters.close();
        drop(rx);
        planner.join().unwrap();
        (gpu, painted)
    }

    fn text(id: &str) -> Key {
        Key::Text(id.into(), 1)
    }

    #[test]
    fn busca_los_textos_y_las_imagenes_tambien_dentro_de_grupos() {
        let draws: Vec<Draw> = serde_json::from_str(
            r#"[ { "kind": "text", "id": "a", "cx": 0, "cy": 0, "opacity": 1, "scale": 1.25 },
                 { "kind": "text", "id": "a", "cx": 9, "cy": 0, "opacity": 1 },
                 { "kind": "image", "id": "i", "quad": [0,0,8,8], "radius": 2, "opacity": 1 },
                 { "kind": "svg", "id": "s", "x": 0, "y": 0, "scale": 2, "opacity": 1 },
                 { "kind": "group", "rotate": [1, 0, 0], "draws": [ { "kind": "group", "blur": 2, "draws": [ { "kind": "text", "id": "a", "cx": 0, "cy": 0, "opacity": 1, "scale": 3 } ] } ] } ]"#,
        )
        .unwrap();
        assert_eq!(needs(&draws, 1.0), [text("a"), Key::Image("i".into()), Key::Svg("s".into(), 4), Key::Text("a".into(), 4)]);
    }

    #[test]
    fn busca_tambien_en_lo_que_hace_de_matte() {
        let draws: Vec<Draw> = serde_json::from_str(
            r#"[ { "kind": "group", "draws": [ { "kind": "image", "id": "a", "quad": [0,0,1,1], "radius": 0, "opacity": 1 } ],
                   "matte": { "draws": [ { "kind": "text", "id": "t", "cx": 0, "cy": 0, "opacity": 1 } ] } } ]"#,
        )
        .unwrap();
        assert_eq!(needs(&draws, 1.0), vec![Key::Image("a".into()), Key::Text("t".into(), 1)]);
    }

    #[test]
    fn un_texto_distinto_en_cada_fotograma_no_acumula_texturas() {
        let title = text("Título");
        let one = Job::Text(Arc::new(TextSpec { text: "100".into(), font_size: 40.0, ..Default::default() }), 1, 1.0).run(&mut None, 8192).unwrap().image.rgba.len() as u64;
        let budget = 20 * one;
        let (gpu, painted) = run((0..300).map(|f| vec![title.clone(), text(&format!("{}", 100 + f))]).collect(), budget);
        painted.unwrap();
        assert_eq!(gpu.added.len(), 301, "cada texto se hace una vez");
        assert!(gpu.peak < budget + 4 * one, "{} bytes con un límite de {budget}", gpu.peak);
        assert!(gpu.now.contains_key(&title), "lo que se usa siempre se queda");
    }

    #[test]
    fn con_sitio_no_se_suelta_nada_y_lo_que_se_solto_se_rehace_cuando_vuelve() {
        let loops = |budget| run((0..60).map(|f| vec![text(&format!("n{}", f % 20))]).collect(), budget).0.added.len();
        assert_eq!(loops(BUDGET), 20);
        assert!(loops(1) > 20);
    }

    #[test]
    fn un_fotograma_que_necesita_mas_que_el_limite_se_pinta_igual() {
        let (gpu, painted) = run((0..5).map(|f| (0..40).map(|i| text(&format!("{f}-{i}"))).collect()).collect(), 1);
        painted.unwrap();
        assert_eq!(gpu.added.len(), 200);
        assert_eq!(gpu.now.len(), 40, "solo queda lo del último");
    }

    #[test]
    fn lo_previsto_que_no_se_pinta_tambien_se_suelta() {
        let rasters = Rasters::new(8192, 1);
        let mut gpu = Fake::default();
        for (f, id) in ["a", "b", "c"].into_iter().enumerate() {
            rasters.plan(f, &[text(id)], job).unwrap();
            if id != "a" {
                rasters.show(&mut gpu, f, &[text(id)]).unwrap(); // el de "a" se ha cancelado
            }
            rasters.painted(f + 1);
        }
        while rasters.lock().pending > 0 {
            std::thread::yield_now();
        }
        rasters.plan(3, &[text("c")], job).unwrap();
        rasters.show(&mut gpu, 3, &[text("c")]).unwrap();
        assert_eq!(rasters.lock().entries.keys().collect::<Vec<_>>(), [&text("c")]);
        assert_eq!(gpu.added, [text("b"), text("c")]);
        rasters.close();
    }

    #[test]
    fn lo_que_no_se_pudo_leer_se_vuelve_a_intentar() {
        let rasters = Rasters::new(8192, BUDGET);
        let mut gpu = Fake::default();
        let key = Key::Image("/no/existe.png".into());
        for f in 0..2 {
            rasters.plan(f, std::slice::from_ref(&key), job).unwrap();
            assert!(rasters.show(&mut gpu, f, std::slice::from_ref(&key)).is_err());
            rasters.painted(f + 1);
        }
        rasters.close();
    }

    #[test]
    fn una_ampliacion_guarda_el_tamano_normal() {
        let [one, four] = [1, 4].map(|step| job(&Key::Text("Ab".into(), step)).unwrap().run(&mut None, 8192).unwrap());
        assert_eq!((one.k, four.k, one.size), (1.0, 4.0, four.size));
        assert_eq!([four.image.w, four.image.h], [one.image.w * 4, one.image.h * 4]);
    }

    fn raw(width: u32, height: u32) -> RawSpec {
        RawSpec { width, height, stride: None, premultiplied: false, p3: false }
    }

    fn scratch(name: &str, bytes: &[u8]) -> String {
        let path = std::env::temp_dir().join(format!("fullgpu-raw-{}-{name}", std::process::id()));
        std::fs::write(&path, bytes).unwrap();
        path.to_str().unwrap().into()
    }

    #[test]
    fn los_pixeles_sin_cabecera_se_premultiplican_se_les_quita_el_relleno_y_se_borran_si_son_temporales() {
        let path = scratch("a", &[200, 100, 0, 128, 9, 9, 9, 9, 10, 20, 30, 255]);
        let padded = RawSpec { stride: Some(8), ..raw(1, 2) };
        assert_eq!(read_raw(&path, padded, false).unwrap().rgba, [100, 50, 0, 128, 10, 20, 30, 255]);
        assert_eq!(read_raw(&path, RawSpec { premultiplied: true, ..raw(3, 1) }, true).unwrap().rgba[..4], [200, 100, 0, 128]);
        assert!(!std::path::Path::new(&path).exists(), "temporal: se borra al leerlo");
        assert!(read_raw(&path, raw(1, 1), true).err().unwrap().to_string().contains("could not read the bitmap"));
        let short = scratch("b", &[0; 8]);
        assert!(read_raw(&short, raw(2, 2), true).err().unwrap().to_string().contains("too few for 2x2"));
    }

    #[test]
    fn los_pixeles_en_display_p3_pasan_a_srgb() {
        let path = scratch("p3", &[0x22, 0xc5, 0x5e, 255]);
        assert_eq!(read_raw(&path, RawSpec { p3: true, ..raw(1, 1) }, true).unwrap().rgba, [0, 201, 79, 255]);
    }

    #[test]
    fn un_mapa_de_bits_por_fotograma_no_se_acumula_en_la_gpu() {
        let files: Vec<String> = (0..60).map(|i| scratch(&format!("f{i}"), &[i as u8; 64 * 64 * 4])).collect();
        let rasters = Rasters::new(8192, BUDGET);
        let mut gpu = Fake::default();
        for f in 0..60 {
            // Cada uno se usa en dos fotogramas seguidos.
            let needs = [Key::Image(files[f / 2].clone())];
            rasters.plan(f, &needs, |k| if let Key::Image(p) = k { Ok(Job::Raw(p.clone(), raw(64, 64), true)) } else { unreachable!() }).unwrap();
            rasters.show(&mut gpu, f, &needs).unwrap();
            rasters.painted(f + 1);
            assert_eq!(gpu.now.len(), 1);
        }
        assert_eq!(gpu.added.len(), 30, "el mismo en fotogramas seguidos no se sube otra vez");
        rasters.close();
        files.iter().for_each(|p| drop(std::fs::remove_file(p)));
    }

    #[test]
    #[ignore = "necesita ffmpeg"]
    fn una_imagen_que_no_se_puede_leer_es_un_error_de_su_fotograma() {
        let (gpu, painted) = run(vec![vec![text("a")], vec![Key::Image("/no/existe.png".into())], vec![text("b")]], BUDGET);
        assert!(painted.unwrap_err().to_string().contains("/no/existe.png"));
        assert_eq!(gpu.added, [text("a")]);
    }
}
