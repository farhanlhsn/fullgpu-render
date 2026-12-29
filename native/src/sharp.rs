//! Qué textos se dibujan ampliados y a qué tamaño conviene rasterizarlos para que no se vean borrosos.

use std::collections::BTreeMap;

use crate::layout::{Draw, Frame};

/// Hasta esta ampliación el raster normal se ve igual de nítido que uno a medida (comparado con Chrome).
pub const SOFT_FROM: f32 = 1.25;

/// Bytes de GPU para todos los rasters ampliados de un vídeo, y para uno solo.
pub const BUDGET: u64 = 512 << 20;
const MAX_RASTER: f32 = (64 << 20) as f32;

/// Cuántas veces se dibuja cada texto a cada tamaño ampliado (x2, x4, x8...: el siguiente a la escala del dibujo). Los
/// tamaños son fijos para que un fotograma suelto (`still`) salga igual que en el vídeo.
pub fn needs(frames: &[Frame]) -> BTreeMap<(&str, u32), usize> {
    fn walk<'a>(draws: &'a [Draw], out: &mut BTreeMap<(&'a str, u32), usize>) {
        for d in draws {
            match d {
                Draw::Text { id, scale, .. } if *scale > SOFT_FROM => {
                    let step = (scale.min(1024.0).ceil() as u32).next_power_of_two();
                    *out.entry((id, step)).or_default() += 1;
                }
                Draw::Group { draws, .. } => walk(draws, out),
                _ => {}
            }
        }
    }
    let mut out = BTreeMap::new();
    frames.iter().for_each(|f| walk(&f.draws, &mut out));
    out
}

/// Rasters ampliados que hay que hacer (texto y ampliación) y cuántos se quedan fuera por memoria. `size` da el tamaño del
/// raster normal. Entran antes los que más se ven, y los que se ven lo mismo entran todos o ninguno: si un título cambia
/// en cada fotograma (un texto distinto cada vez), no se vuelve borroso a la mitad.
pub fn plan<'a>(needs: &BTreeMap<(&'a str, u32), usize>, size: impl Fn(&str) -> [u32; 2], max_side: u32, budget: u64) -> (Vec<(&'a str, f32)>, usize) {
    let mut tiers: BTreeMap<usize, (Vec<(&str, f32)>, u64)> = BTreeMap::new();
    let mut last = ("", 0.0);
    for (&(id, step), &uses) in needs {
        let [w, h] = size(id).map(|v| v.max(1) as f32);
        let side = (max_side - 1) as f32;
        let k = (step as f32).min(side / w).min(side / h).min((MAX_RASTER / (w * h * 4.0)).sqrt());
        if k <= SOFT_FROM || last == (id, k) {
            continue;
        }
        last = (id, k);
        let (all, bytes) = tiers.entry(uses).or_default();
        all.push((id, k));
        *bytes += (w * k * h * k * 4.0) as u64;
    }
    let (mut out, mut left, mut skipped) = (vec![], Some(budget), 0);
    for (all, bytes) in tiers.into_values().rev() {
        left = left.and_then(|l| l.checked_sub(bytes));
        match left {
            Some(_) => out.extend(all),
            None => skipped += all.len(),
        }
    }
    (out, skipped)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn frames(json: &str) -> Vec<Frame> {
        serde_json::from_str(json).unwrap()
    }

    #[test]
    fn busca_los_textos_ampliados_tambien_dentro_de_grupos() {
        let f = frames(
            r#"[
              { "draws": [
                { "kind": "text", "id": "a", "cx": 0, "cy": 0, "opacity": 1, "scale": 1.25 },
                { "kind": "text", "id": "b", "cx": 0, "cy": 0, "opacity": 1, "scale": 1.3 },
                { "kind": "group", "rotate": [1, 0, 0], "draws": [ { "kind": "group", "blur": 2, "draws": [ { "kind": "text", "id": "c", "cx": 0, "cy": 0, "opacity": 1, "scale": 5 } ] } ] } ] },
              { "draws": [
                { "kind": "text", "id": "a", "cx": 0, "cy": 0, "opacity": 1 },
                { "kind": "text", "id": "b", "cx": 0, "cy": 0, "opacity": 1, "scale": 2 },
                { "kind": "text", "id": "b", "cx": 0, "cy": 0, "opacity": 1, "scale": 2.1 } ] } ]"#,
        );
        assert_eq!(needs(&f), BTreeMap::from([(("b", 2), 2), (("b", 4), 1), (("c", 8), 1)]), "a su tamaño o casi no hace falta; si no, x2, x4, x8...");
    }

    const MB: u64 = 1 << 20;

    #[test]
    fn cada_texto_se_rasteriza_a_los_tamanos_que_usa() {
        let n = BTreeMap::from([(("a", 2), 10), (("a", 4), 5), (("b", 2), 1)]);
        let (mut got, skipped) = plan(&n, |_| [500, 100], 8192, 512 * MB);
        got.sort_by(|x, y| x.partial_cmp(y).unwrap());
        assert_eq!((got, skipped), (vec![("a", 2.0), ("a", 4.0), ("b", 2.0)], 0));
    }

    #[test]
    fn un_raster_no_pasa_del_lado_maximo_ni_de_su_parte_de_memoria() {
        let n = BTreeMap::from([(("a", 4), 1), (("a", 64), 1)]);
        let (got, skipped) = plan(&n, |_| [1000, 50], 8192, 512 * MB);
        assert_eq!((got.len(), skipped), (2, 0), "aunque no llegue a x64, uno más grande que el normal ayuda");
        let k = got.iter().map(|g| g.1).fold(0.0, f32::max);
        assert!(k > 8.1 && (1000.0 * k).ceil() <= 8192.0, "{k}");
        // Un párrafo de 1600 x 1200 a x4 serían 117 MB.
        let (got, _) = plan(&BTreeMap::from([(("p", 4), 1)]), |_| [1600, 1200], 8192, 512 * MB);
        let k = got[0].1;
        assert!(k > 2.8 && 1600.0 * 1200.0 * k * k * 4.0 <= 64.5 * MB as f32, "{k}");
        // Dos tamaños que acaban en el mismo se guardan una vez, y uno que apenas agranda no se guarda.
        assert_eq!(plan(&BTreeMap::from([(("a", 16), 1), (("a", 32), 1)]), |_| [1000, 50], 8192, 512 * MB).0.len(), 1);
        assert_eq!(plan(&BTreeMap::from([(("a", 2), 1)]), |_| [7000, 50], 8192, 512 * MB), (vec![], 0));
    }

    #[test]
    fn sin_memoria_para_todos_van_antes_los_que_mas_se_ven_y_los_iguales_van_juntos() {
        // Un título fijo y otro que cambia en cada fotograma (un texto distinto por fotograma, de 8 MB ampliado).
        let ids: Vec<String> = (0..100).map(|i| format!("n{i}")).collect();
        let mut n = BTreeMap::from([(("title", 2), 300)]);
        n.extend(ids.iter().map(|id| ((id.as_str(), 2), 1)));
        let size = |_: &str| [1024, 512];
        assert_eq!(plan(&n, size, 8192, 900 * MB).0.len(), 101);
        let (got, skipped) = plan(&n, size, 8192, 400 * MB);
        assert_eq!((got, skipped), (vec![("title", 2.0)], 100), "nítidos hasta la mitad y luego borrosos se vería peor que todos iguales");
    }
}
