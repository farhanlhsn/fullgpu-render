//! Qué sale del motor: códec, formato de píxel, contenedor, sonido, GIF, fotogramas sueltos y metadatos. Lo decide la CLI
//! (sdk/output.mjs) y llega en el campo `output` de la cabecera; sin él, el MP4 de siempre (H.264 con NVENC a 8 Mbit/s).
//!
//! Todo se escribe en archivos temporales junto a la salida, que solo aparece (o cambia) si el render acaba bien.

use std::path::{Path, PathBuf};

use serde::Deserialize;

use crate::feed::Cancel;
use crate::ffmpeg::{self, strings};
use crate::layout::rational;
use crate::pixels::{Color, Pixels};

/// Opciones de un codificador con sus nombres de ffmpeg y sin guion, en orden: [["preset", "p4"], ...].
pub type Options = Vec<(String, String)>;

fn options(v: &[(&str, &str)]) -> Options {
    v.iter().map(|(k, v)| (k.to_string(), v.to_string())).collect()
}

#[derive(Deserialize, Clone, Copy, PartialEq, Debug, Default)]
#[serde(rename_all = "lowercase")]
pub enum Kind {
    #[default]
    Video,
    Gif,
    /// Un archivo por fotograma, en `files`.
    Frames,
    /// Solo el sonido (`--audio`): no hace falta la GPU.
    Audio,
}

#[derive(Deserialize, Clone)]
#[serde(default, rename_all = "camelCase")]
pub struct Export {
    pub kind: Kind,
    pub pixels: Pixels,
    pub color: Color,
    /// En PQ, los nits de lo más claro de la pantalla para la que se ha hecho: lo miran los televisores que no llegan.
    pub peak: u32,
    pub video: Video,
    pub audio: Sound,
    /// Vueltas de un GIF como las cuenta ffmpeg: 0 sin fin, -1 una sola vez.
    pub loops: i32,
    /// Rutas de los fotogramas de `Frames`, en orden.
    pub files: Vec<String>,
    pub metadata: Options,
}

impl Default for Export {
    fn default() -> Self {
        Self { kind: Kind::default(), pixels: Pixels::default(), color: Color::default(), peak: 1000, video: Video::default(), audio: Sound::default(), loops: 0, files: vec![], metadata: vec![] }
    }
}

#[derive(Deserialize, Clone)]
#[serde(default, rename_all = "camelCase")]
pub struct Video {
    pub encoder: String,
    pub options: Options,
    /// Etiqueta del códec en el contenedor (hvc1: sin ella los reproductores de Apple no abren un HEVC).
    pub tag: Option<String>,
    /// Extensión del archivo, de la que ffmpeg saca el formato.
    pub container: String,
}

impl Default for Video {
    fn default() -> Self {
        Self { encoder: "h264_nvenc".into(), options: vec![], tag: None, container: "mp4".into() }
    }
}

#[derive(Deserialize, Clone)]
#[serde(default, rename_all = "camelCase")]
pub struct Sound {
    pub encoder: String,
    pub options: Options,
    pub rate: u32,
    /// Extensión del archivo en el que se mezcla.
    pub container: String,
    /// Segundos exactos que tiene que durar; sin ellos, hasta donde llega el último tramo.
    pub seconds: Option<f64>,
    /// Con `seconds`: también se escribe si no suena nada.
    pub silence: bool,
    /// Archivo aparte en vez de ir dentro del vídeo.
    pub file: Option<String>,
    /// LUFS que tiene que tener la mezcla, con picos reales de -1 dBTP como mucho.
    pub loudness: Option<f64>,
}

impl Default for Sound {
    fn default() -> Self {
        Self { encoder: "aac".into(), options: options(&[("b", "192k")]), rate: 48000, container: "m4a".into(), seconds: None, silence: false, file: None, loudness: None }
    }
}

/// `-b:v 8M` o `-preset p4`: la tasa es la única opción que ffmpeg pide con su flujo.
fn flags(options: &Options, stream: &str) -> Vec<String> {
    options.iter().flat_map(|(k, v)| [if k == "b" { format!("-b:{stream}") } else { format!("-{k}") }, v.clone()]).collect()
}

impl Sound {
    pub fn args(&self) -> Vec<String> {
        let mut args = strings(&["-c:a", &self.encoder]);
        args.extend(flags(&self.options, "a"));
        if self.rate != 48000 {
            args.extend(["-ar".into(), self.rate.to_string()]);
        }
        args
    }
}

impl Color {
    /// Espacio, primarias y curva, con los nombres de ffmpeg.
    fn names(self) -> [&'static str; 3] {
        match self {
            Color::Bt709 => ["bt709"; 3],
            Color::Bt2020 => ["bt2020nc", "bt2020", "bt2020-10"],
            Color::Pq => ["bt2020nc", "bt2020", "smpte2084"],
            Color::Hlg => ["bt2020nc", "bt2020", "arib-std-b67"],
        }
    }
}

/// Los colores de una pantalla P3-D65 en unidades de 0,00002, como los pide SMPTE ST 2086: verde, azul, rojo y blanco. Es la habitual de
/// quien gradúa en HDR.
pub const P3_D65: [[u32; 2]; 4] = [[13250, 34500], [7500, 3000], [34000, 16000], [15635, 16450]];

impl Export {
    /// Los nits de la pantalla para la que se ha hecho (HDR10), si hay que decirlo: HLG no lo lleva.
    pub fn mastered(&self) -> Option<u32> {
        (self.color == Color::Pq).then_some(self.peak)
    }

    pub fn video_options(&self, fps: f64) -> Options {
        if !self.video.options.is_empty() {
            return self.video.options.clone();
        }
        options(&[("preset", "p4"), ("tune", "hq"), ("b", "8M"), ("g", &(2.0 * fps).round().to_string())])
    }

    /// Lee fotogramas crudos de stdin (Pixels::planes) y los codifica, sin sonido: ese lo mezcla audio.rs y se une al final.
    pub fn encode_args(&self, w: u32, h: u32, fps: f64, temps: &Temps) -> Vec<String> {
        let (n, d) = rational(fps);
        let mut args = strings(&["-v", "error", "-y", "-f", "rawvideo"]);
        let [space, primaries, curve] = self.color.names();
        let color = strings(&["-colorspace", space, "-color_primaries", primaries, "-color_trc", curve, "-color_range", "tv"]);
        let yuv = self.pixels != Pixels::Rgba && !self.pixels.jpeg();
        // El shader ya entrega limitado y en su matriz: sin decirlo en la entrada, ffmpeg lo reconvierte por CPU (auto_scale).
        if yuv {
            args.extend(color.clone());
        }
        if let Some(peak) = self.mastered() {
            if ffmpeg::knows("mastering_display") {
                let [g, b, r, w] = P3_D65.map(|[x, y]| format!("({x},{y})"));
                args.extend(["-mastering_display".into(), format!("G{g}B{b}R{r}WP{w}L({}0000,1)", peak)]);
            } else {
                crate::warn::warn("hdr", "this ffmpeg is too old to store the mastering display of an HDR10 video, so it is left out (update ffmpeg to have it)".into());
            }
        }
        let rate = if d == 1 { n.to_string() } else { format!("{n}/{d}") };
        args.extend(strings(&["-pix_fmt", self.pixels.name(), "-s", &format!("{w}x{h}"), "-r", &rate, "-i", "-"]));
        let encoder = strings(&["-c:v", &self.video.encoder]);
        match self.kind {
            Kind::Gif => {
                // La paleta se sabe al final: mientras tanto los fotogramas esperan sin pérdida en disco, no en memoria.
                args.extend(strings(&["-filter_complex", "[0:v]split[a][b];[b]palettegen[p]", "-map", "[a]", "-c:v", "ffv1", "-level", "3", "-g", "1", "-slices", "16", "-pix_fmt", "bgra"]));
                args.push(temps.video.clone());
                args.extend(strings(&["-map", "[p]", "-frames:v", "1", "-update", "1"]));
                args.push(temps.palette.clone());
            }
            Kind::Frames => {
                args.extend(encoder);
                args.extend(flags(&self.video.options, "v"));
                args.extend(strings(&["-f", "image2", "-start_number", "0"]));
                args.push(temps.frame_pattern(&self.video.container));
            }
            Kind::Video | Kind::Audio => {
                args.extend(encoder);
                args.extend(flags(&self.video_options(fps), "v"));
                args.extend(color);
                if let Some(tag) = &self.video.tag {
                    args.extend(strings(&["-tag:v", tag]));
                }
                args.push(temps.video.clone());
            }
        }
        args
    }

    /// Une vídeo y sonido (si lo hay) sin recodificar, y pone los metadatos.
    fn mux_args(&self, video: &str, audio: Option<&str>, out: &str) -> Vec<String> {
        let mut args = strings(&["-v", "error", "-y", "-i", video]);
        if let Some(a) = audio {
            args.extend(strings(&["-i", a, "-map", "0:v", "-map", "1:a"]));
        }
        args.extend(strings(&["-c", "copy"]));
        if let Some(tag) = &self.video.tag {
            args.extend(strings(&["-tag:v", tag]));
        }
        args.extend(self.metadata_args());
        if ["mp4", "mov"].contains(&self.video.container.as_str()) {
            // Sin use_metadata_tags, un MP4 solo guarda las claves que conoce (title, artist, comment...).
            args.extend(strings(&["-movflags", if self.metadata.is_empty() { "+faststart" } else { "+faststart+use_metadata_tags" }]));
        }
        args.push(out.into());
        args
    }

    pub fn metadata_args(&self) -> Vec<String> {
        self.metadata.iter().flat_map(|(k, v)| ["-metadata".into(), format!("{k}={v}")]).collect()
    }

    /// Deja la salida en su sitio a partir de los temporales. `audible`: hay sonido en `temps.voice`.
    pub fn finish(&self, temps: &Temps, out: &str, audible: bool, cancel: &Cancel) -> anyhow::Result<()> {
        match self.kind {
            Kind::Video => {
                let apart = self.audio.file.as_deref().filter(|_| audible);
                let voice = (audible && apart.is_none()).then_some(temps.voice.as_str());
                if voice.is_some() || !self.metadata.is_empty() {
                    ffmpeg::run(&self.mux_args(&temps.video, voice, &temps.part), cancel)?;
                    std::fs::rename(&temps.part, out)?;
                } else {
                    std::fs::rename(&temps.video, out)?;
                }
                if let Some(file) = apart {
                    replace(&temps.voice, file)?;
                }
            }
            Kind::Gif => {
                let mut args = strings(&["-v", "error", "-y", "-i", &temps.video, "-i", &temps.palette, "-lavfi", "paletteuse=diff_mode=rectangle", "-loop", &self.loops.to_string()]);
                args.extend(self.metadata_args());
                args.push(temps.part.clone());
                ffmpeg::run(&args, cancel)?;
                std::fs::rename(&temps.part, out)?;
            }
            Kind::Frames => {
                let made: Vec<String> = (0..self.files.len()).map(|i| temps.frame(i, &self.video.container)).collect();
                if let Some(lost) = made.iter().position(|p| !Path::new(p).exists()) {
                    anyhow::bail!("ffmpeg wrote no image for {}", self.files[lost]);
                }
                for (from, to) in made.iter().zip(&self.files) {
                    replace(from, to)?;
                }
            }
            Kind::Audio => std::fs::rename(&temps.part, out)?,
        }
        Ok(())
    }
}

/// Mueve un temporal a un sitio que puede no existir aún o estar en otro disco.
fn replace(from: &str, to: &str) -> anyhow::Result<()> {
    if let Some(dir) = Path::new(to).parent() {
        std::fs::create_dir_all(dir)?;
    }
    if std::fs::rename(from, to).is_err() {
        std::fs::copy(from, to)?;
    }
    Ok(())
}

/// Los archivos a medias de un render, junto a `out`. Se borran al soltarlo.
pub struct Temps {
    pub video: String,
    pub voice: String,
    pub palette: String,
    pub part: String,
    frames: PathBuf,
}

impl Temps {
    pub fn new(out: &str, export: &Export) -> anyhow::Result<Self> {
        let ext = if export.kind == Kind::Gif { "mkv" } else { &export.video.container };
        let last = match export.kind {
            Kind::Audio => &export.audio.container,
            Kind::Gif => "gif",
            _ => &export.video.container,
        };
        let temps = Self {
            video: format!("{out}.video.{ext}"),
            voice: format!("{out}.voice.{}", export.audio.container),
            palette: format!("{out}.palette.png"),
            part: format!("{out}.part.{last}"),
            frames: format!("{out}.frames").into(),
        };
        if let Some(dir) = Path::new(out).parent() {
            std::fs::create_dir_all(dir)?;
        }
        if export.kind == Kind::Frames {
            let _ = std::fs::remove_dir_all(&temps.frames); // de un render que se cortó
            std::fs::create_dir_all(&temps.frames)?;
        }
        crate::crash::leaves(temps.files().into_iter().map(PathBuf::from).chain([temps.frames.clone()]).collect());
        Ok(temps)
    }

    fn files(&self) -> Vec<String> {
        let sound = [&self.voice, &self.part].map(|out| crate::audio::unmixed(out));
        [&self.video, &self.voice, &self.palette, &self.part].into_iter().cloned().chain(sound).collect()
    }

    fn frame_pattern(&self, ext: &str) -> String {
        // ffmpeg lee los % de la carpeta como parte del patrón.
        format!("{}/%09d.{ext}", self.frames.display().to_string().replace('%', "%%"))
    }

    fn frame(&self, i: usize, ext: &str) -> String {
        format!("{}/{i:09}.{ext}", self.frames.display())
    }
}

impl Drop for Temps {
    fn drop(&mut self) {
        for file in self.files() {
            let _ = std::fs::remove_file(file); // lo normal es que ya no esté
        }
        let _ = std::fs::remove_dir_all(&self.frames);
        crate::crash::leaves(vec![]);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn export(json: &str) -> Export {
        serde_json::from_str(json).unwrap()
    }

    fn args(e: &Export, out: &str) -> String {
        let temps = Temps { video: format!("{out}.video.{}", e.video.container), voice: "v".into(), palette: "p.png".into(), part: "part".into(), frames: "f%1".into() };
        e.encode_args(1920, 1080, 30.0, &temps).join(" ")
    }

    #[test]
    fn sin_nada_que_decir_codifica_como_siempre() {
        assert_eq!(
            args(&Export::default(), "out"),
            "-v error -y -f rawvideo -colorspace bt709 -color_primaries bt709 -color_trc bt709 -color_range tv -pix_fmt nv12 -s 1920x1080 -r 30 -i - \
             -c:v h264_nvenc -preset p4 -tune hq -b:v 8M -g 60 -colorspace bt709 -color_primaries bt709 -color_trc bt709 -color_range tv out.video.mp4"
        );
        assert_eq!(Export::default().audio.args().join(" "), "-c:a aac -b:a 192k");
        assert_eq!(Export::default().mux_args("v.mp4", Some("voz.m4a"), "out.mp4").join(" "), "-v error -y -i v.mp4 -i voz.m4a -map 0:v -map 1:a -c copy -movflags +faststart out.mp4");
    }

    #[test]
    fn etiqueta_el_color_de_la_entrada_cruda() {
        // Sin etiquetas en la entrada, ffmpeg inserta un auto_scale por CPU (csp unknown -> bt709) que desvía el color.
        let a = args(&Export::default(), "out");
        let (input, _) = a.split_once(" -i - ").unwrap();
        assert!(input.contains("-colorspace bt709") && input.contains("-color_range tv"), "{input}");
    }

    #[test]
    fn cada_salida_con_su_codificador() {
        let e = export(r#"{ "pixels": "p010le", "color": "bt2020-ncl", "video": { "encoder": "hevc_nvenc", "options": [["preset","p6"],["cq","24"],["b","0"]], "tag": "hvc1", "container": "mkv" } }"#);
        let a = args(&e, "o");
        assert!(a.contains("-colorspace bt2020nc -color_primaries bt2020 -color_trc bt2020-10 -color_range tv -pix_fmt p010le"), "{a}");
        assert!(a.contains("-c:v hevc_nvenc -preset p6 -cq 24 -b:v 0 ") && a.ends_with("-tag:v hvc1 o.video.mkv"), "{a}");
        assert!(!e.mux_args("v", None, "o.mkv").contains(&"-movflags".into()));

        let png = args(&export(r#"{ "kind": "frames", "pixels": "rgba", "video": { "encoder": "png", "options": [["pred","mixed"]], "container": "png" } }"#), "o");
        assert!(png.contains("-f rawvideo -pix_fmt rgba") && png.ends_with("-c:v png -pred mixed -f image2 -start_number 0 f%%1/%09d.png"), "{png}");
        assert!(args(&export(r#"{ "kind": "gif", "pixels": "rgba" }"#), "o").contains("palettegen"));
    }

    #[test]
    #[ignore = "necesita ffmpeg"]
    fn el_hdr_dice_su_curva_y_pq_tambien_para_que_pantalla_se_hizo() {
        let hdr = |color: &str| args(&export(&format!(r#"{{ "pixels": "p010le", "color": "{color}", "peak": 4000, "video": {{ "encoder": "hevc_nvenc", "container": "mp4" }} }}"#)), "o");
        let pq = hdr("bt2020-pq");
        assert_eq!(pq.matches("-colorspace bt2020nc -color_primaries bt2020 -color_trc smpte2084 -color_range tv").count(), 2, "{pq}");
        // P3-D65, en unidades de 0,00002, y las luces en décimas de milésima de nit: es una opción de la entrada.
        let (input, _) = pq.split_once(" -i - ").unwrap();
        assert!(input.contains("-mastering_display G(13250,34500)B(7500,3000)R(34000,16000)WP(15635,16450)L(40000000,1)"), "{pq}");
        let hlg = hdr("bt2020-hlg");
        assert!(hlg.contains("-color_trc arib-std-b67") && !hlg.contains("mastering"), "{hlg}");
        assert_eq!(Export::default().peak, 1000);
    }

    #[test]
    fn los_metadatos_van_al_unir_y_el_sonido_puede_no_estar() {
        let e = export(r#"{ "metadata": [["title","a=b c"],["mio","1"]] }"#);
        assert_eq!(e.mux_args("v.mp4", None, "o.mp4").join("|"), "-v|error|-y|-i|v.mp4|-c|copy|-metadata|title=a=b c|-metadata|mio=1|-movflags|+faststart+use_metadata_tags|o.mp4");
    }

    #[test]
    fn los_temporales_desaparecen_al_soltarlos_y_la_salida_no_se_toca() {
        let dir = format!("{}/target/test-temps", env!("CARGO_MANIFEST_DIR"));
        let _ = std::fs::remove_dir_all(&dir);
        let e = Export { kind: Kind::Frames, ..Default::default() };
        let temps = Temps::new(&format!("{dir}/a"), &e).unwrap();
        for f in [&temps.video, &temps.voice, &temps.part, &temps.frame(0, "png")] {
            std::fs::write(f, "x").unwrap();
        }
        std::fs::write(format!("{dir}/a"), "antes").unwrap();
        drop(temps);
        let left: Vec<_> = std::fs::read_dir(&dir).unwrap().map(|e| e.unwrap().file_name()).collect();
        assert_eq!(left, ["a"]);
    }
}
