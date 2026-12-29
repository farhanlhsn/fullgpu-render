//! Un motor que falla sin esperarlo tiene que acabarse y decir por qué: quien lo ha lanzado espera a que se cierre.

use std::io::{Read, Write};
use std::process::{Command, Stdio};
use std::time::{Duration, Instant};

/// Un fotograma con un cuadrado, y otro con un vídeo que no se ha mandado: el motor no lo encuentra al pintar.
const FINE: &str = r#"{"draws":[{"kind":"shape","quad":[0,0,9,9],"rect":[0,0,9,9],"radius":0,"softness":0.001,"color":[1,0,0,1],"opacity":1}]}"#;
const BROKEN: &str = r#"{"draws":[{"kind":"video","source":"nope","rect":[0,0,9,9],"quad":[0,0,9,9],"radius":0,"softness":1,"opacity":1,"uv":[0,0,1,1]}]}"#;
const SCENE: &str = r##"{"width":320,"height":180,"fps":30,"background":"#000000","texts":[]}"##;

fn dir() -> String {
    format!("{}/target/test-crash", env!("CARGO_MANIFEST_DIR"))
}

/// Lanza el motor, le escribe `input` sin cerrarle stdin, y devuelve cómo acaba y lo que dice. Falla si no acaba.
fn run(args: &[&str], zerocopy: &str, input: &str) -> (Option<i32>, String) {
    let mut child = Command::new(env!("CARGO_BIN_EXE_fullgpu-render"))
        .args(args)
        .env("FULLGPU_ZEROCOPY", zerocopy)
        .stdin(Stdio::piped())
        .stdout(Stdio::null())
        .stderr(Stdio::piped())
        .spawn()
        .unwrap();
    let mut stdin = child.stdin.take().unwrap();
    stdin.write_all(input.as_bytes()).unwrap();
    let until = Instant::now() + Duration::from_secs(20);
    let status = loop {
        if let Some(status) = child.try_wait().unwrap() {
            break status;
        }
        if Instant::now() > until {
            let _ = child.kill();
            panic!("el motor no se acaba: {args:?}, FULLGPU_ZEROCOPY={zerocopy}");
        }
        std::thread::sleep(Duration::from_millis(20));
    };
    let mut said = String::new();
    child.stderr.take().unwrap().read_to_string(&mut said).unwrap();
    (status.code(), said)
}

#[test]
#[ignore = "necesita una GPU NVIDIA"]
fn un_fallo_a_medias_acaba_el_render_con_su_motivo_y_sin_dejar_restos() {
    let _ = std::fs::remove_dir_all(dir());
    std::fs::create_dir_all(dir()).unwrap();
    for zerocopy in ["1", "0"] {
        for before in [0, 40] {
            let frames = vec![FINE; before].into_iter().chain([BROKEN]).collect::<Vec<_>>().join(",");
            let input = format!("{{\"scene\":{SCENE},\"root\":\"/\",\"out\":\"{}/out.mp4\"}}\n{{\"frames\":[{frames}]}}\n", dir());
            let (code, said) = run(&["--stream"], zerocopy, &input);
            assert_eq!(code, Some(1), "{said}");
            let last = said.lines().last().unwrap();
            assert!(last.starts_with("Error: the engine crashed: ") && last.contains("nope"), "{said}");
            std::thread::sleep(Duration::from_millis(300)); // un ffmpeg que siguiera vivo aún crearía el suyo
            let left: Vec<_> = std::fs::read_dir(dir()).unwrap().map(|f| f.unwrap().file_name()).collect();
            assert!(left.is_empty(), "{left:?}");
        }
    }
}
