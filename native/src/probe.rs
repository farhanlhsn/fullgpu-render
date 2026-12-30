//! Lo que dice ffprobe de un archivo de medios. Se le pregunta una vez, mientras el archivo no cambie, y por varios a la vez: casi
//! todo lo que tarda es arrancar.

use crate::source::reason;
use crate::{ffmpeg, warn};
use serde_json::Value;
use std::collections::HashMap;
use std::process::Command;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::thread;
use std::time::SystemTime;

type Answer = Arc<OnceLock<Result<Arc<Value>, String>>>;

static KNOWN: Mutex<Option<HashMap<String, (Option<SystemTime>, Answer)>>> = Mutex::new(None);

/// { streams, format } de un archivo, o por qué no se puede leer.
pub fn probe(path: &str) -> Result<Arc<Value>, String> {
    let changed = std::fs::metadata(path).and_then(|m| m.modified()).ok();
    let answer = {
        let mut known = KNOWN.lock().unwrap();
        let all = known.get_or_insert_default();
        match all.get(path) {
            Some((t, a)) if *t == changed && t.is_some() => a.clone(),
            old => {
                if old.is_some() {
                    // Es otro archivo con el mismo nombre: nada de lo que se sabía vale.
                    warn::forget(path);
                    ffmpeg::forget(path);
                }
                let a = Answer::default();
                all.insert(path.into(), (changed, a.clone()));
                a
            }
        }
    };
    answer.get_or_init(|| run(path).map(Arc::new)).clone()
}

fn run(path: &str) -> Result<Value, String> {
    let out = Command::new("ffprobe").args(["-v", "error", "-show_streams", "-show_format", "-of", "json", path]).output().map_err(|e| format!("could not run ffprobe: {e}"))?;
    if !out.status.success() {
        return Err(reason(&String::from_utf8_lossy(&out.stderr), path));
    }
    serde_json::from_slice(&out.stdout).map_err(|e| e.to_string())
}

/// El segundo en el que se ve cada fotograma de una pista, en orden; None si a alguno le falta.
pub fn beats(path: &str, track: usize) -> Option<Vec<f64>> {
    let start: f64 = probe(path).ok()?["format"]["start_time"].as_str().and_then(|t| t.parse().ok()).unwrap_or(0.0);
    let out = Command::new("ffprobe")
        .args(["-v", "error", "-select_streams", &track.to_string(), "-show_entries", "packet=pts_time,flags", "-of", "csv=p=0", path])
        .output()
        .ok()?;
    let text = String::from_utf8(out.stdout).ok()?;
    // Los marcados con D no se ven: están antes del corte de una edición.
    let shown = text.lines().filter_map(|l| l.split_once(',')).filter(|(_, flags)| !flags.contains('D'));
    let mut all: Vec<f64> = shown.map(|(t, _)| t.parse::<f64>().ok().map(|t| t - start)).collect::<Option<_>>()?;
    all.sort_by(f64::total_cmp);
    all.dedup();
    Some(all)
}

/// Mira a la vez los archivos por los que se va a preguntar uno a uno.
pub fn ahead(mut paths: Vec<String>) {
    paths.sort();
    paths.dedup();
    let next = AtomicUsize::new(0);
    let workers = thread::available_parallelism().map_or(4, |n| n.get()).min(16).min(paths.len());
    thread::scope(|s| {
        for _ in 0..workers {
            s.spawn(|| {
                while let Some(path) = paths.get(next.fetch_add(1, Ordering::Relaxed)) {
                    let _ = probe(path);
                }
            });
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::Duration;

    #[test]
    #[ignore = "necesita ffmpeg"]
    fn pregunta_una_vez_por_archivo_hasta_que_cambia() {
        let make = |name: &str, seconds: &str| {
            let path = format!("{}/target/{name}", env!("CARGO_MANIFEST_DIR"));
            let made = Command::new("ffmpeg").args(["-v", "error", "-y", "-f", "lavfi", "-i", "sine", "-t", seconds, &path]).status().unwrap();
            assert!(made.success());
            path
        };
        let files: Vec<String> = (0..5).map(|i| make(&format!("test-sonda-{i}.wav"), "1")).collect();
        ahead(files.iter().chain(&files).cloned().collect());
        let first = probe(&files[0]).unwrap();
        assert!(Arc::ptr_eq(&first, &probe(&files[0]).unwrap()));
        assert_eq!(first["format"]["duration"], "1.000000");

        warn::warn(&files[0], "test-sonda-0.wav: algo".into());
        make("test-sonda-0.wav", "2");
        std::fs::File::options().write(true).open(&files[0]).unwrap().set_modified(SystemTime::now() + Duration::from_secs(9)).unwrap();
        assert_eq!(probe(&files[0]).unwrap()["format"]["duration"], "2.000000");
        assert!(!warn::all().iter().any(|w| w.contains("sonda-0")), "lo que se dijo de la versión anterior se olvida");

        let gone = format!("{}/target/test-sonda-que-no-esta.wav", env!("CARGO_MANIFEST_DIR"));
        assert_eq!(probe(&gone).unwrap_err(), "No such file or directory");
        std::fs::copy(&files[1], &gone).unwrap();
        assert!(probe(&gone).is_ok(), "puede aparecer");
        std::fs::remove_file(&gone).unwrap();
    }
}
