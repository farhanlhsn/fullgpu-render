//! SVG con resvg (en CPU, como el texto): la parte pintada, al tamaño con que se dibuja, como textura RGBA premultiplicada.
//! Los textos salen con las mismas fuentes que los demás (ver text.rs).

use std::ops::Range;
use std::path::{Path, PathBuf};

use resvg::tiny_skia::{Pixmap, Transform};
use resvg::usvg::{self, roxmltree, Tree};

use crate::layout::SvgSpec;
use crate::rasters::Raster;
use crate::sharp::MAX_RASTER;
use crate::text::{TextImage, TextRasterizer};

/// `transform-origin` relativo a la caja del propio elemento (`transform-box: fill-box`), que usvg no conoce. Lleva dos
/// valores en px o %, y el elemento, un id.
const BOX_ORIGIN: &str = "data-box-origin";

/// Escalón de ampliación para dibujar a escala `scale`: cada uno es 2^(1/4) veces el anterior, así que una animación de
/// escala rehace pocas texturas y nunca se reduce una más de un 19 %.
pub fn step(scale: f32) -> i32 {
    ((scale.max(1e-6).log2() * 4.0 - 0.01).ceil() as i32).clamp(-20, 40)
}

pub fn raster(spec: &SvgSpec, step: i32, root: &str, fonts: &TextRasterizer, max_side: u32) -> anyhow::Result<Raster> {
    let tree = tree(spec, root, fonts)?;
    // Lo pintado, con un px de margen para el suavizado de los bordes.
    let ink = tree.root().abs_layer_bounding_box().map_or([0.0; 4], |b| [b.left() - 1.0, b.top() - 1.0, b.right() + 1.0, b.bottom() + 1.0]);
    let [x0, y0, x1, y1] = if spec.overflow { ink } else { [ink[0].max(0.0), ink[1].max(0.0), ink[2].min(spec.width), ink[3].min(spec.height)] };
    let (w, h) = (x1 - x0, y1 - y0);
    if w <= 0.0 || h <= 0.0 {
        return Ok(TextImage { w: 1, h: 1, rgba: vec![0; 4], bleed: [0, 0] }.into());
    }
    let side = max_side as f32 - 2.0;
    let k = 2f32.powf(step as f32 / 4.0).min(side / w).min(side / h).min((MAX_RASTER / (w * h * 4.0)).sqrt());
    let [left, top] = [x0, y0].map(|v| (v * k).floor());
    let [w, h] = [(x1 * k).ceil() - left, (y1 * k).ceil() - top].map(|v| v.max(1.0) as u32);
    let mut pixels = Pixmap::new(w, h).ok_or_else(|| anyhow::anyhow!("SVG too large: {w}x{h}"))?;
    resvg::render(&tree, Transform::from_row(k, 0.0, 0.0, k, -left, -top), &mut pixels.as_mut());
    Ok(Raster { size: [w, h], image: TextImage { w, h, rgba: pixels.take(), bleed: [0, 0] }, k, at: [left / k, top / k] })
}

fn tree(spec: &SvgSpec, root: &str, fonts: &TextRasterizer) -> anyhow::Result<Tree> {
    let options = usvg::Options { resources_dir: Some(PathBuf::from(root)), ..Default::default() };
    let resolvers = usvg::Resolvers { font: fonts, ..Default::default() };
    let markup = match (&spec.svg, &spec.file) {
        (Some(svg), _) => svg.clone(),
        (None, Some(file)) => {
            let path = Path::new(root).join(file);
            std::fs::read_to_string(&path).map_err(|e| anyhow::anyhow!("could not read {}: {e}", path.display()))?
        }
        (None, None) => anyhow::bail!("invalid SVG: it has no markup and no file"),
    };
    let parse = |xml: &str| -> anyhow::Result<Tree> {
        // Un archivo es una imagen: no carga nada de fuera, como en el navegador.
        let tree = if spec.svg.is_some() { Tree::from_str(xml, &options, &resolvers) } else { Tree::from_data_nested(xml.as_bytes(), &options, &resolvers) };
        tree.map_err(invalid)
    };
    let markup = fit(&markup, spec.width, spec.height)?;
    let tree = parse(&markup)?;
    if !markup.contains(BOX_ORIGIN) {
        return Ok(tree);
    }
    let doc = document(&markup)?;
    let edits = doc.descendants().filter_map(|n| {
        let origin = n.attribute_node(BOX_ORIGIN)?;
        let b = tree.node_by_id(n.attribute("id")?)?.bounding_box()?;
        let mut sides = [(b.x(), b.width()), (b.y(), b.height())].into_iter();
        let at: Vec<String> = origin.value().split_whitespace().zip(&mut sides).map(|(v, (from, size))| {
            let v = match v.strip_suffix('%') {
                Some(p) => size * p.parse().unwrap_or(0.0) / 100.0,
                None => v.trim_end_matches("px").parse().unwrap_or(0.0),
            };
            format!("{}px", from + v)
        }).collect();
        Some((origin.range(), format!(r#"transform-origin="{}""#, at.join(" "))))
    });
    parse(&edit(&markup, edits.collect()))
}

fn invalid(e: impl std::fmt::Display) -> anyhow::Error {
    anyhow::anyhow!("invalid SVG: {e}")
}

fn document(xml: &str) -> anyhow::Result<roxmltree::Document<'_>> {
    roxmltree::Document::parse_with_options(xml, roxmltree::ParsingOptions { allow_dtd: true, ..Default::default() }).map_err(invalid)
}

/// Cambia trozos de `text`, que no se solapan.
fn edit(text: &str, mut edits: Vec<(Range<usize>, String)>) -> String {
    edits.sort_by_key(|(at, _)| at.start);
    let (mut out, mut from) = (String::with_capacity(text.len() + 64), 0);
    for (at, new) in edits {
        out.push_str(&text[from..at.start]);
        out.push_str(&new);
        from = at.end;
    }
    out + &text[from..]
}

/// El marcado con la raíz de `w` x `h` px. Sin viewBox, lo de dentro se estira desde el tamaño que tenía, como hace el
/// navegador con un SVG usado de imagen.
fn fit(xml: &str, w: f32, h: f32) -> anyhow::Result<String> {
    let doc = document(xml)?;
    let root = doc.root_element();
    if root.tag_name().name() != "svg" {
        return Err(invalid(format!("the root is <{}>", root.tag_name().name())));
    }
    let px = |name| root.attribute(name).and_then(|v: &str| v.trim().trim_end_matches("px").parse::<f32>().ok()).filter(|v| *v > 0.0);
    let mut extra = format!(r#" width="{w}" height="{h}""#);
    if let (None, Some(w), Some(h)) = (root.attribute("viewBox"), px("width"), px("height")) {
        extra += &format!(r#" viewBox="0 0 {w} {h}" preserveAspectRatio="none""#);
    }
    let own = |name: &str| matches!(name, "width" | "height") || (name == "preserveAspectRatio" && extra.contains(name));
    let mut edits: Vec<_> = root.attributes().filter(|a| a.namespace().is_none() && own(a.name())).map(|a| (a.range(), String::new())).collect();
    if root.tag_name().namespace().is_none() {
        extra += r#" xmlns="http://www.w3.org/2000/svg""#;
    }
    let start = root.range().start + 1;
    let name = xml[start..].find(|c: char| c.is_whitespace() || c == '>' || c == '/').map_or(xml.len(), |n| start + n);
    edits.push((name..name, extra));
    Ok(edit(xml, edits))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn spec(svg: &str, width: f32, height: f32) -> SvgSpec {
        SvgSpec { svg: Some(svg.into()), width, height, ..Default::default() }
    }

    fn draw(svg: &str, width: f32, height: f32) -> Raster {
        raster(&spec(svg, width, height), 0, ".", &TextRasterizer::new(), 8192).unwrap()
    }

    /// Color en el punto (x, y) del SVG, en px.
    fn at(r: &Raster, x: f32, y: f32) -> [u8; 4] {
        let [px, py] = [((x - r.at[0]) * r.k).floor(), ((y - r.at[1]) * r.k).floor()];
        if px < 0.0 || py < 0.0 || px >= r.image.w as f32 || py >= r.image.h as f32 {
            return [0; 4];
        }
        let i = (py as usize * r.image.w as usize + px as usize) * 4;
        r.image.rgba[i..i + 4].try_into().unwrap()
    }

    fn ink(r: &Raster) -> usize {
        r.image.rgba.chunks(4).filter(|p| p[3] > 128).count()
    }

    const RED: [u8; 4] = [255, 0, 0, 255];

    #[test]
    fn los_escalones_van_de_raiz_cuarta_de_dos_en_raiz_cuarta_de_dos() {
        assert_eq!([1.0, 1.0001, 1.1, 1.19, 1.3, 2.0, 4.0, 0.5, 0.45].map(step), [0, 0, 1, 1, 2, 4, 8, -4, -4]);
        assert_eq!([0.0, 1e9].map(step), [-20, 40], "ni tan pequeño ni tan grande que no tenga sentido");
    }

    #[test]
    fn se_ajusta_al_tamano_pedido_y_solo_guarda_lo_pintado() {
        let svg = r##"<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 20 10"><rect x="10" width="5" height="10" fill="#f00"/></svg>"##;
        let r = draw(svg, 200.0, 100.0);
        assert_eq!([at(&r, 101.0, 1.0), at(&r, 149.0, 99.0), at(&r, 99.0, 50.0), at(&r, 151.0, 50.0)], [RED, RED, [0; 4], [0; 4]]);
        assert!(r.image.w <= 53 && r.at[0] >= 98.0, "{} px desde {:?}", r.image.w, r.at);
    }

    #[test]
    fn un_escalon_mas_alto_pinta_lo_mismo_con_mas_pixeles() {
        let s = spec(r##"<svg viewBox="0 0 20 10"><circle cx="10" cy="5" r="4" fill="#f00"/></svg>"##, 20.0, 10.0);
        let fonts = TextRasterizer::new();
        let [a, b] = [0, 8].map(|step| raster(&s, step, ".", &fonts, 8192).unwrap());
        assert_eq!((a.k, b.k), (1.0, 4.0));
        assert_eq!([at(&b, 10.0, 5.0), at(&b, 10.0, 1.3), at(&b, 6.5, 1.5)], [RED, RED, [0; 4]]);
        assert!(raster(&s, 40, ".", &fonts, 256).unwrap().image.w <= 256, "siempre cabe en una textura");
    }

    #[test]
    fn lo_que_se_sale_solo_se_ve_con_overflow() {
        let mut s = spec(r##"<svg><rect x="-10" y="-10" width="30" height="30" fill="#f00"/></svg>"##, 10.0, 10.0);
        let fonts = TextRasterizer::new();
        let hidden = raster(&s, 0, ".", &fonts, 8192).unwrap();
        assert_eq!((hidden.at, [hidden.image.w, hidden.image.h]), ([0.0, 0.0], [10, 10]));
        s.overflow = true;
        let shown = raster(&s, 0, ".", &fonts, 8192).unwrap();
        assert_eq!([at(&shown, -9.0, -9.0), at(&shown, 19.0, 19.0), at(&shown, 20.5, 5.0)], [RED, RED, [0; 4]]);
    }

    #[test]
    fn sin_viewbox_se_estira_desde_su_tamano_como_una_imagen() {
        let svg = r##"<svg width="10px" height="10" xmlns="http://www.w3.org/2000/svg"><rect width="5" height="10" fill="#f00"/></svg>"##;
        let r = draw(svg, 40.0, 20.0);
        assert_eq!([at(&r, 19.0, 19.0), at(&r, 21.0, 10.0)], [RED, [0; 4]]);
        // Con viewBox manda su preserveAspectRatio: cabe entero y centrado.
        let r = draw(&svg.replace("width=\"10px\"", "viewBox='0 0 10 10' width='10'"), 40.0, 20.0);
        assert_eq!([at(&r, 9.0, 10.0), at(&r, 11.0, 10.0), at(&r, 21.0, 10.0)], [[0; 4], RED, [0; 4]]);
    }

    #[test]
    fn el_texto_usa_las_fuentes_del_motor_y_las_de_reserva() {
        for text in ["Hola", "你好"] {
            let r = draw(&format!(r##"<svg><text x="10" y="50" font-size="40" font-family="No Existe, Arial" fill="#f00">{text}</text></svg>"##), 200.0, 80.0);
            assert!(ink(&r) > 200, "{text}: {}", ink(&r));
        }
        let width = |family: &str| draw(&format!(r##"<svg><text y="50" font-size="40" font-family="{family}">iiiiiiii</text></svg>"##), 400.0, 80.0).image.w;
        assert!(width("Courier New") > width("Arial") * 3 / 2, "cada familia es la suya");
    }

    #[test]
    fn transform_origin_puede_ser_de_la_caja_del_elemento() {
        // Media vuelta en torno al centro del rectángulo: se queda donde está.
        let svg = |origin: &str| format!(r##"<svg><g transform="translate(5 0)"><rect id="r" x="20" y="20" width="20" height="10" fill="#f00" transform="rotate(180)" {origin}/></g></svg>"##);
        let r = draw(&svg(r#"data-box-origin="50% 50%""#), 100.0, 100.0);
        assert_eq!([at(&r, 26.0, 21.0), at(&r, 44.0, 29.0), at(&r, 24.0, 25.0)], [RED, RED, [0; 4]]);
        let r = draw(&svg(r#"data-box-origin="100% 0px""#), 100.0, 100.0);
        assert_eq!([at(&r, 46.0, 19.0), at(&r, 64.0, 11.0)], [RED, RED]);
    }

    #[test]
    fn las_imagenes_de_dentro_se_buscan_en_la_carpeta_de_los_medios() {
        let dir = std::env::temp_dir().join(format!("fullgpu-svg-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(dir.join("in.svg"), r##"<svg xmlns="http://www.w3.org/2000/svg" width="4" height="4"><rect width="4" height="4" fill="#f00"/></svg>"##).unwrap();
        let root = dir.to_str().unwrap();
        let fonts = TextRasterizer::new();
        let r = raster(&spec(r#"<svg><image href="in.svg" x="4" width="8" height="8"/></svg>"#, 20.0, 20.0), 0, root, &fonts, 8192).unwrap();
        assert_eq!(at(&r, 8.0, 4.0), RED);
        let file = SvgSpec { file: Some("in.svg".into()), width: 8.0, height: 8.0, ..Default::default() };
        assert_eq!(at(&raster(&file, 0, root, &fonts, 8192).unwrap(), 7.0, 7.0), RED);
        std::fs::remove_dir_all(&dir).unwrap();
        let e = raster(&file, 0, root, &fonts, 8192).err().unwrap();
        assert!(e.to_string().contains("could not read"), "{e}");
    }

    #[test]
    fn uno_vacio_no_pinta_nada_y_uno_mal_escrito_es_un_error() {
        assert_eq!(ink(&draw("<svg/>", 100.0, 100.0)), 0);
        assert_eq!(ink(&draw(r#"<svg><rect x="200" width="10" height="10"/></svg>"#, 100.0, 100.0)), 0, "todo fuera");
        for bad in ["<svg><rect></svg>", "<div/>", "hola"] {
            let e = raster(&spec(bad, 10.0, 10.0), 0, ".", &TextRasterizer::new(), 8192).err().unwrap();
            assert!(e.to_string().starts_with("invalid SVG"), "{bad}: {e}");
        }
    }
}
