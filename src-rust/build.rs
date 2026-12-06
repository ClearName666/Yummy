use std::env;
use std::fs;
use std::path::{Path, PathBuf};
use std::process::Command;

fn main() {
    println!("cargo:rerun-if-changed=../assets/icon.ico");
    println!("cargo:rerun-if-changed=build.rs");

    let out_dir = PathBuf::from(env::var("OUT_DIR").unwrap_or_default());
    let target_env = env::var("CARGO_CFG_TARGET_ENV").unwrap_or_default();

    // 1. Stage WebView2Loader.dll next to compiled binaries on gnu / gnullvm targets
    // (supports both Cargo <=1.8x `build/webview2-com-sys-<hash>/out` and Cargo 1.100+ `build/webview2-com-sys/<hash>/out`).
    if target_env != "msvc" {
        stage_webview2_loader_dll(&out_dir);
    }

    // 2. Embed ../assets/icon.ico + version info into PE binaries when windres/llvm-rc/rc is available.
    let manifest_dir = PathBuf::from(env::var("CARGO_MANIFEST_DIR").unwrap_or_default());
    let icon_path = manifest_dir.join("..").join("assets").join("icon.ico");
    if icon_path.exists() {
        embed_windows_icon(&out_dir, &icon_path, &target_env);
    }
}

fn find_webview2_loader_in_build(build_dir: &Path) -> Option<PathBuf> {
    // Layout A (Cargo 1.100+): build/webview2-com-sys/<hash>/out/x64/WebView2Loader.dll
    let nested_pkg = build_dir.join("webview2-com-sys");
    if nested_pkg.is_dir() {
        if let Ok(entries) = fs::read_dir(&nested_pkg) {
            for e in entries.flatten() {
                let cand = e.path().join("out").join("x64").join("WebView2Loader.dll");
                if cand.exists() {
                    return Some(cand);
                }
            }
        }
    }
    // Layout B (Cargo <=1.8x): build/webview2-com-sys-<hash>/out/x64/WebView2Loader.dll
    if let Ok(entries) = fs::read_dir(build_dir) {
        for e in entries.flatten() {
            if e.file_name().to_string_lossy().starts_with("webview2-com-sys-") {
                let cand = e.path().join("out").join("x64").join("WebView2Loader.dll");
                if cand.exists() {
                    return Some(cand);
                }
            }
        }
    }
    None
}

fn stage_webview2_loader_dll(out_dir: &Path) {
    let Some(build_dir) = out_dir
        .ancestors()
        .find(|p| p.file_name().and_then(|n| n.to_str()) == Some("build"))
    else {
        return;
    };
    let Some(profile_dir) = build_dir.parent() else {
        return;
    };
    let Some(loader) = find_webview2_loader_in_build(build_dir) else {
        return;
    };
    let _ = fs::copy(&loader, profile_dir.join("WebView2Loader.dll"));
    let deps_dir = profile_dir.join("deps");
    if deps_dir.exists() {
        let _ = fs::copy(&loader, deps_dir.join("WebView2Loader.dll"));
    }
}

fn embed_windows_icon(out_dir: &Path, icon_path: &Path, target_env: &str) {
    let icon_escaped = icon_path
        .canonicalize()
        .unwrap_or_else(|_| icon_path.to_path_buf())
        .to_string_lossy()
        .replace("\\\\?\\", "")
        .replace('\\', "/");

    let pkg_ver = env::var("CARGO_PKG_VERSION").unwrap_or_else(|_| "2.1.0-beta.1".to_string());
    let core_nums: Vec<u16> = pkg_ver
        .split('-')
        .next()
        .unwrap_or("2.1.0")
        .split('.')
        .filter_map(|p| p.parse::<u16>().ok())
        .collect();
    let maj = core_nums.first().copied().unwrap_or(2);
    let min = core_nums.get(1).copied().unwrap_or(1);
    let pat = core_nums.get(2).copied().unwrap_or(0);
    let win_ver_comma = format!("{maj},{min},{pat},0");
    let win_ver_dot = format!("{maj}.{min}.{pat}.0");

    let rc_content = format!(
        "1 ICON \"{icon_escaped}\"\n\
         1 VERSIONINFO\n\
         FILEVERSION {win_ver_comma}\n\
         PRODUCTVERSION {win_ver_comma}\n\
         BEGIN\n\
           BLOCK \"StringFileInfo\"\n\
           BEGIN\n\
             BLOCK \"040904b0\"\n\
             BEGIN\n\
               VALUE \"CompanyName\", \"ClearName666\\0\"\n\
               VALUE \"FileDescription\", \"Yummy Native Anime Client\\0\"\n\
               VALUE \"FileVersion\", \"{win_ver_dot}\\0\"\n\
               VALUE \"ProductName\", \"Yummy\\0\"\n\
               VALUE \"ProductVersion\", \"{pkg_ver}\\0\"\n\
             END\n\
           END\n\
           BLOCK \"VarFileInfo\"\n\
           BEGIN\n\
             VALUE \"Translation\", 0x409, 1200\n\
           END\n\
         END\n"
    );

    let rc_file = out_dir.join("yummy_app.rc");
    if fs::write(&rc_file, rc_content).is_err() {
        return;
    }

    if target_env == "msvc" {
        let res_file = out_dir.join("yummy_app.res");
        let ok = Command::new("rc.exe")
            .args(["/nologo", "/fo"])
            .arg(&res_file)
            .arg(&rc_file)
            .status()
            .map(|s| s.success())
            .unwrap_or(false)
            || Command::new("llvm-rc")
                .arg("/FO")
                .arg(&res_file)
                .arg(&rc_file)
                .status()
                .map(|s| s.success())
                .unwrap_or(false);
        if ok && res_file.exists() {
            println!("cargo:rustc-link-arg-bins={}", res_file.display());
        }
    } else {
        let obj_file = out_dir.join("yummy_app_res.o");
        let windres_ok = Command::new("windres")
            .args(["-i"])
            .arg(&rc_file)
            .args(["-O", "coff", "-o"])
            .arg(&obj_file)
            .status()
            .map(|s| s.success())
            .unwrap_or(false);
        if windres_ok && obj_file.exists() {
            println!("cargo:rustc-link-arg-bins={}", obj_file.display());
            return;
        }
        let res_file = out_dir.join("yummy_app.res");
        let llvm_rc_ok = Command::new("llvm-rc")
            .arg("/FO")
            .arg(&res_file)
            .arg(&rc_file)
            .status()
            .map(|s| s.success())
            .unwrap_or(false);
        if llvm_rc_ok && res_file.exists() {
            println!("cargo:rustc-link-arg-bins={}", res_file.display());
        }
    }
}
