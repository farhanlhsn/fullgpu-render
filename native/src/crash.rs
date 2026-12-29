//! Un fallo imprevisto, en cualquier hilo, acaba el proceso desde donde ha pasado y con su motivo. Deshacer la pila no sirve: se
//! quedaría esperando a la GPU o a otro hilo que ya no va a contestar, y quien ha lanzado el motor, a él.

use std::cell::Cell;
use std::io::Write;
use std::panic::{catch_unwind, set_hook, take_hook, AssertUnwindSafe};
use std::path::PathBuf;
use std::process::{Child, Command};
use std::sync::Mutex;

thread_local!(static SAFE: Cell<bool> = const { Cell::new(false) });

/// Lo que hay que borrar si el proceso acaba así.
static LEFT: Mutex<Vec<PathBuf>> = Mutex::new(Vec::new());
/// Los ffmpeg que están escribiendo ahí: al quedarse sin quien les mande fotogramas aún crearían su archivo.
static WRITERS: Mutex<Vec<u32>> = Mutex::new(Vec::new());

/// Desde ahora, un panic fuera de `caught` acaba el proceso.
pub fn install() {
    let print = take_hook();
    set_hook(Box::new(move |info| {
        if SAFE.get() {
            return print(info);
        }
        let place = info.location().map_or(String::new(), |l| format!(" ({}:{})", l.file().rsplit('/').next().unwrap_or(""), l.line()));
        die(&format!("the engine crashed: {}{place}", text(info.payload())))
    }));
}

/// Lo que devuelve `f`, o por qué ha fallado: aquí un panic no acaba el proceso.
pub fn caught<T>(f: impl FnOnce() -> T) -> Result<T, String> {
    let before = SAFE.replace(true);
    let done = catch_unwind(AssertUnwindSafe(f));
    SAFE.set(before);
    done.map_err(|e| text(&*e))
}

/// Los archivos y carpetas a medias; sustituyen a los de antes.
pub fn leaves(files: Vec<PathBuf>) {
    *LEFT.lock().unwrap_or_else(|e| e.into_inner()) = files;
}

/// Lanza un ffmpeg que escribe uno de esos archivos; `wrote` dice que ya ha acabado.
pub fn writer(ffmpeg: &mut Command) -> std::io::Result<Child> {
    let mut writers = WRITERS.lock().unwrap_or_else(|e| e.into_inner()); // también mientras se lanza
    let child = ffmpeg.spawn()?;
    writers.push(child.id());
    Ok(child)
}
pub fn wrote(child: &Child) {
    WRITERS.lock().unwrap_or_else(|e| e.into_inner()).retain(|pid| *pid != child.id());
}

/// Acaba ya el proceso, sin esperar a nadie.
pub fn die(why: &str) -> ! {
    let _ = writeln!(std::io::stderr(), "Error: {why}");
    let _writers = WRITERS.lock().unwrap_or_else(|e| e.into_inner());
    #[cfg(unix)]
    _writers.iter().for_each(|&pid| unsafe { _ = kill(pid as i32, 9) });
    // Si otro hilo la tiene es que está acabando también.
    if let Ok(left) = LEFT.try_lock() {
        for path in left.iter() {
            let _ = std::fs::remove_file(path).or_else(|_| std::fs::remove_dir_all(path));
        }
    }
    // Ni destructores ni atexit: los del driver de la GPU son de los que esperan.
    unsafe { _exit(1) }
}

extern "C" {
    fn _exit(code: i32) -> !;
    #[cfg(unix)]
    fn kill(pid: i32, signal: i32) -> i32;
}

/// El mensaje de un panic en una línea: los de wgpu traen varias.
fn text(e: &(dyn std::any::Any + Send)) -> String {
    let said = e.downcast_ref::<String>().map(String::as_str).or_else(|| e.downcast_ref::<&str>().copied()).unwrap_or("unknown error");
    said.lines().map(str::trim).filter(|l| !l.is_empty()).collect::<Vec<_>>().join(" ")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn caught_da_el_motivo_en_una_linea_y_sigue() {
        assert_eq!(caught(|| 3), Ok(3));
        let e = caught(|| panic!("wgpu error: Validation Error\n\nCaused by:\n  In Device::create_texture\n    Dimension X is {}\n", 0)).map(|()| 0);
        assert_eq!(e, Err("wgpu error: Validation Error Caused by: In Device::create_texture Dimension X is 0".into()));
        assert!(!SAFE.get() && caught(|| caught(|| ()).is_ok() && SAFE.get()) == Ok(true), "también uno dentro de otro");
    }
}
