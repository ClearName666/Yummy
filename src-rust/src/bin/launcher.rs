#![windows_subsystem = "windows"]

use std::env;
use std::ffi::OsString;
use std::path::PathBuf;
use std::process::{Command, Stdio};
use windows::core::{HSTRING, PCWSTR};
use windows::Win32::Foundation::HWND;
use windows::Win32::System::Console::{AttachConsole, ATTACH_PARENT_PROCESS};
use windows::Win32::UI::WindowsAndMessaging::{MessageBoxW, MB_ICONERROR, MB_OK};

fn show_error(title: &str, text: &str) {
    let t = HSTRING::from(title);
    let b = HSTRING::from(text);
    unsafe {
        let _ = MessageBoxW(
            HWND::default(),
            PCWSTR(b.as_ptr()),
            PCWSTR(t.as_ptr()),
            MB_OK | MB_ICONERROR,
        );
    }
}

fn main() {
    let exe_path = env::current_exe().unwrap_or_else(|_| PathBuf::from("YummyAnime.exe"));
    let base_dir = exe_path
        .parent()
        .map(PathBuf::from)
        .unwrap_or_else(|| PathBuf::from("."));

    // Priority:
    // 1) sibling YummyOLED.exe (cargo target/release or flat portable layout)
    // 2) dist\YummyOLED-win32-x64\YummyOLED.exe (root launcher layout)
    let candidates = [
        base_dir.join("YummyOLED.exe"),
        base_dir
            .join("dist")
            .join("YummyOLED-win32-x64")
            .join("YummyOLED.exe"),
    ];

    let Some(target_exe) = candidates.iter().find(|p| p.exists()).cloned() else {
        show_error(
            "YummyOLED — Ошибка запуска",
            &format!(
                "Не найден исполняемый файл приложения:\n{}\n\nВыполните сборку: npm run build:exe",
                candidates[0].display()
            ),
        );
        std::process::exit(1);
    };

    let raw_args: Vec<OsString> = env::args_os().skip(1).collect();
    let wait_mode = raw_args.iter().any(|a| {
        let s = a.to_string_lossy();
        s == "--selftest" || s == "--wait"
    });

    let work_dir = target_exe
        .parent()
        .map(PathBuf::from)
        .unwrap_or_else(|| base_dir.clone());

    if wait_mode {
        unsafe {
            let _ = AttachConsole(ATTACH_PARENT_PROCESS);
        }
        match Command::new(&target_exe)
            .args(&raw_args)
            .current_dir(&work_dir)
            .stdin(Stdio::inherit())
            .stdout(Stdio::inherit())
            .stderr(Stdio::inherit())
            .status()
        {
            Ok(status) => std::process::exit(status.code().unwrap_or(1)),
            Err(err) => {
                eprintln!("LAUNCHER_SPAWN_ERROR: {err}");
                std::process::exit(2);
            }
        }
    } else if let Err(err) = Command::new(&target_exe)
        .args(&raw_args)
        .current_dir(&work_dir)
        .spawn()
    {
        show_error(
            "YummyOLED — Ошибка запуска",
            &format!("Не удалось запустить YummyOLED:\n{err}"),
        );
        std::process::exit(1);
    }
}
