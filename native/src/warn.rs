//! Avisos de lo que sale distinto de lo que cabría esperar. Van en el JSON de resultados, cada uno una sola vez.

use std::sync::Mutex;

static SAID: Mutex<Vec<String>> = Mutex::new(Vec::new());

pub fn warn(message: String) {
    let mut said = SAID.lock().unwrap();
    if !said.contains(&message) {
        said.push(message);
    }
}

/// Los avisos hasta ahora.
pub fn all() -> Vec<String> {
    SAID.lock().unwrap().clone()
}
