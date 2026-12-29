//! Avisos de lo que sale distinto de lo que cabría esperar. Van en el JSON de resultados, cada uno una sola vez; la vista previa los
//! recibe según salen.

use std::sync::Mutex;

/// De qué archivo es cada uno y qué dice.
static SAID: Mutex<Vec<(String, String)>> = Mutex::new(Vec::new());

type Listener = Box<dyn Fn(&str, &str) + Send>;
static HEARD: Mutex<Option<Listener>> = Mutex::new(None);

pub fn warn(path: &str, message: String) {
    let mut said = SAID.lock().unwrap();
    if said.iter().any(|(p, m)| p == path && *m == message) {
        return;
    }
    if let Some(tell) = &*HEARD.lock().unwrap() {
        tell(path, &message);
    }
    said.push((path.into(), message));
}

/// Quién recibe desde ahora los avisos nuevos: el archivo y el texto.
pub fn listen(to: Option<Listener>) {
    *HEARD.lock().unwrap() = to;
}

/// El archivo ha cambiado: lo que se dijo de él ya no vale.
pub fn forget(path: &str) {
    SAID.lock().unwrap().retain(|(p, _)| p != path);
}

/// Los avisos hasta ahora.
pub fn all() -> Vec<String> {
    let mut all: Vec<String> = Vec::new();
    for (_, m) in &*SAID.lock().unwrap() {
        if !all.contains(m) {
            all.push(m.clone());
        }
    }
    all
}
