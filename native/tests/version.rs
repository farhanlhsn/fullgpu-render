//! Quien lanza el motor le pregunta antes si es de los que le entienden (ver `findBinary` en sdk/api.mjs).

use std::process::Command;

#[test]
fn dice_su_version_y_lo_que_entiende() {
    let out = Command::new(env!("CARGO_BIN_EXE_fullgpu-render")).arg("--version").output().unwrap();
    assert!(out.status.success(), "{}", String::from_utf8_lossy(&out.stderr));
    let said: serde_json::Value = serde_json::from_slice(&out.stdout).unwrap();
    assert_eq!(said["version"], env!("CARGO_PKG_VERSION"));
    assert!(said["speaks"].as_u64().unwrap() >= 1);
}
