//! Solo con la feature `zerocopy`: compila el puente C contra las cabeceras de FFmpeg instaladas y enlaza sus librerías.

use std::env;
use std::process::Command;

fn run(cmd: &mut Command) -> String {
    let out = cmd.output().unwrap_or_else(|e| panic!("{cmd:?}: {e}"));
    assert!(out.status.success(), "{cmd:?} failed:\n{}", String::from_utf8_lossy(&out.stderr));
    String::from_utf8(out.stdout).unwrap()
}

fn main() {
    println!("cargo:rerun-if-changed=build.rs");
    println!("cargo:rerun-if-changed=src/zerocopy/shim.c");
    if env::var_os("CARGO_FEATURE_ZEROCOPY").is_none() {
        return;
    }
    assert_eq!(env::var("CARGO_CFG_TARGET_OS").unwrap(), "linux", "the zerocopy feature only supports Linux");
    let libs = ["libavformat", "libavfilter", "libavcodec", "libavutil"];
    let cflags = run(Command::new("pkg-config").arg("--cflags").args(libs));
    let out = env::var("OUT_DIR").unwrap();
    let (obj, lib) = (format!("{out}/shim.o"), format!("{out}/libfgshim.a"));
    let cc = env::var("CC").unwrap_or_else(|_| "cc".into());
    run(Command::new(cc)
        .args(["-std=gnu11", "-O2", "-fPIC", "-Wall", "-c", "src/zerocopy/shim.c", "-o", &obj])
        .args(cflags.split_whitespace()));
    run(Command::new("ar").args(["crs", &lib, &obj]));
    println!("cargo:rustc-link-search=native={out}");
    println!("cargo:rustc-link-lib=static=fgshim");
    for flag in run(Command::new("pkg-config").arg("--libs").args(libs)).split_whitespace() {
        if let Some(l) = flag.strip_prefix("-l") {
            println!("cargo:rustc-link-lib={l}");
        } else if let Some(dir) = flag.strip_prefix("-L") {
            println!("cargo:rustc-link-search=native={dir}");
        }
    }
    println!("cargo:rustc-link-lib=m");
    println!("cargo:rustc-link-lib=dl");
}
