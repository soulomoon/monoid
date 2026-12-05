//! Links libghostty-vt (src/ghostty.rs) where the runner keeps terminals, on macOS, Linux and Windows: the static
//! library scripts/native.ts prebuilds (`ghostty-vt`; Windows on ARM64's DLL, by its import library), from
//! GHOSTTY_VT_DIR (its part's directory, which native.ts gives
//! the runner's build), else asked of native.ts here (a `cargo test` in the checkout).

use std::path::PathBuf;
use std::process::Command;

fn main() {
    println!("cargo:rerun-if-env-changed=GHOSTTY_VT_DIR");
    let target = std::env::var("TARGET").unwrap();
    let part = match target.as_str() {
        "aarch64-apple-darwin" => "darwin-arm64",
        "x86_64-unknown-linux-gnu" => "linux-x64",
        "aarch64-unknown-linux-gnu" => "linux-arm64",
        "x86_64-pc-windows-gnu" | "x86_64-pc-windows-msvc" => "win32-x64",
        "aarch64-pc-windows-gnullvm" | "aarch64-pc-windows-msvc" => "win32-arm64",
        _ => return,
    };
    let dir = match std::env::var_os("GHOSTTY_VT_DIR") {
        Some(dir) => PathBuf::from(dir),
        None => {
            let root = PathBuf::from(std::env::var("CARGO_MANIFEST_DIR").unwrap()).join("../../..");
            let out = Command::new("node").current_dir(&root).args(["scripts/native.ts", "path", "ghostty-vt", part]).output().expect("node scripts/native.ts path ghostty-vt");
            assert!(out.status.success(), "native.ts path ghostty-vt {part}: {}", String::from_utf8_lossy(&out.stderr));
            PathBuf::from(String::from_utf8(out.stdout).unwrap().trim())
        }
    };
    // Copied under the name the linker looks for whatever the target (`-l static=ghostty_vt`).
    let out = PathBuf::from(std::env::var("OUT_DIR").unwrap());
    if part == "win32-x64" {
        let dst = if target.ends_with("-msvc") { "ghostty_vt.lib" } else { "libghostty_vt.a" };
        std::fs::copy(dir.join("lib/ghostty-vt-static.lib"), out.join(dst)).expect("ghostty-vt-static.lib");
        println!("cargo:rustc-link-search=native={}", out.display());
        println!("cargo:rustc-link-lib=static=ghostty_vt");
        println!("cargo:rustc-link-lib=ntdll");
        println!("cargo:rustc-link-lib=kernel32");
        println!("cargo:rustc-link-lib=synchronization");
    } else if part == "win32-arm64" {
        // Windows on ARM64's is the DLL the app carries, linked by its import library: the runner's release has
        // ghostty-vt.dll beside it (scripts/native.ts withGhosttyVt, scripts/station-bundle.sh).
        std::fs::copy(dir.join("lib/ghostty-vt.lib"), out.join("ghostty_vt.lib")).expect("ghostty-vt.lib");
        println!("cargo:rustc-link-search=native={}", out.display());
        println!("cargo:rustc-link-lib=dylib=ghostty_vt");
        // And the DLL found where cargo runs the runner from: beside its executable in the profile's directory
        // (OUT_DIR's third parent, the one holding deps/), and for tests/windows.rs on the PATH it gives the runner.
        let bin = dir.join("bin");
        println!("cargo:rustc-env=GHOSTTY_VT_BIN_DIR={}", bin.display());
        if let Some(profile) = out.ancestors().nth(3).filter(|p| p.join("deps").is_dir()) {
            let _ = std::fs::copy(bin.join("ghostty-vt.dll"), profile.join("ghostty-vt.dll"));
        }
    } else {
        std::fs::copy(dir.join("lib/libghostty-vt.a"), out.join("libghostty_vt.a")).expect("libghostty-vt.a");
        println!("cargo:rustc-link-search=native={}", out.display());
        println!("cargo:rustc-link-lib=static=ghostty_vt");
    }
}
