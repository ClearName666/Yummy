use serde_json::{json, Value};
use std::env;
use std::os::windows::process::CommandExt;
use std::path::{Path, PathBuf};
use std::process::Command;
use windows::core::{Interface, HSTRING, PCWSTR};
use windows::Win32::Foundation::{HWND, RECT};
use windows::Win32::Graphics::Dwm::{DwmSetWindowAttribute, DWMWINDOWATTRIBUTE};
use windows::Win32::Graphics::Dxgi::{
    CreateDXGIFactory1, IDXGIFactory1, DXGI_ADAPTER_FLAG_SOFTWARE,
};
use windows::Win32::Graphics::Gdi::{GetStockObject, BLACK_BRUSH};
use windows::Win32::System::Com::{
    CoCreateInstance, CoInitializeEx, CoTaskMemFree, CoUninitialize, IPersistFile,
    CLSCTX_INPROC_SERVER, COINIT_APARTMENTTHREADED,
};
use windows::Win32::UI::Shell::{
    FOLDERID_Desktop, IShellLinkW, SHGetKnownFolderPath, KF_FLAG_DEFAULT,
};
use windows::Win32::UI::WindowsAndMessaging::{
    GetClientRect, SetClassLongPtrW, SetWindowPos, GCLP_HBRBACKGROUND, SWP_FRAMECHANGED,
    SWP_NOACTIVATE, SWP_NOMOVE, SWP_NOSIZE, SWP_NOZORDER,
};

/// Enumerates DXGI hardware adapters (preferring dedicated VRAM >= 2 GB discrete GPUs)
/// and verifies local Anime4K WebGPU + FFmpeg assets under `models_root`.
pub fn query_gpu_info(models_root: &Path) -> Value {
    let mut best_name = String::new();
    let mut best_vendor = String::new();
    let mut best_score: u64 = 0;
    let mut has_hardware_gpu = false;

    unsafe {
        if let Ok(factory) = CreateDXGIFactory1::<IDXGIFactory1>() {
            let mut idx = 0u32;
            while let Ok(adapter) = factory.EnumAdapters1(idx) {
                idx += 1;
                let Ok(desc) = adapter.GetDesc1() else {
                    continue;
                };
                let is_software = (desc.Flags & (DXGI_ADAPTER_FLAG_SOFTWARE.0 as u32)) != 0
                    || desc.VendorId == 0x1414;
                if is_software {
                    continue;
                }
                has_hardware_gpu = true;

                let end = desc
                    .Description
                    .iter()
                    .position(|&c| c == 0)
                    .unwrap_or(desc.Description.len());
                let name = String::from_utf16_lossy(&desc.Description[..end])
                    .trim()
                    .to_string();
                let vendor = match desc.VendorId {
                    0x10DE => "nvidia".to_string(),
                    0x1002 | 0x1022 => "amd".to_string(),
                    0x8086 => "intel".to_string(),
                    other => format!("0x{other:04x}"),
                };

                let vram = desc.DedicatedVideoMemory as u64;
                let lower = name.to_ascii_lowercase();
                let is_likely_discrete = vram >= 2 * 1024 * 1024 * 1024
                    && (desc.VendorId == 0x10DE
                        || lower.contains("radeon rx")
                        || lower.contains("arc "));
                let tier_bonus: u64 = if is_likely_discrete {
                    100_000_000_000
                } else {
                    10_000_000_000
                };
                let score = tier_bonus.saturating_add(vram);
                if score > best_score {
                    best_score = score;
                    best_name = name;
                    best_vendor = vendor;
                }
            }
        }
    }

    if best_name.is_empty() {
        best_name = "GPU Адаптер".to_string();
    }

    let lower_name = best_name.to_ascii_lowercase();
    let is_nvidia = best_vendor == "nvidia"
        || lower_name.contains("nvidia")
        || lower_name.contains("geforce")
        || lower_name.contains("rtx")
        || lower_name.contains("gtx");
    let is_rtx = lower_name.contains("rtx 20")
        || lower_name.contains("rtx 30")
        || lower_name.contains("rtx 40")
        || lower_name.contains("rtx 50")
        || lower_name.contains("rtx20")
        || lower_name.contains("rtx30")
        || lower_name.contains("rtx40")
        || lower_name.contains("rtx50");

    let has_anime4k_models = models_root.join("anime4k").join("anime4k-bundle.js").exists();
    let has_upscale_shader = models_root
        .join("anime4k")
        .join("lineart-cas-upscale.wgsl")
        .exists();
    let has_ffmpeg = models_root.join("bin").join("ffmpeg.exe").exists();

    json!({
        "gpuName": best_name,
        "renderer": best_name,
        "vendor": best_vendor,
        "isNvidia": is_nvidia,
        "isRtxVsrSupported": is_rtx,
        "hasHardwareGpu": has_hardware_gpu,
        "modelsDir": models_root.to_string_lossy(),
        "hasAnime4KModels": has_anime4k_models,
        "hasUpscaleShader": has_upscale_shader,
        "hasFfmpeg": has_ffmpeg,
    })
}

pub fn resolve_desktop_dir() -> Option<PathBuf> {
    unsafe {
        if let Ok(pwstr) = SHGetKnownFolderPath(&FOLDERID_Desktop, KF_FLAG_DEFAULT, None) {
            let s = pwstr.to_string().ok();
            CoTaskMemFree(Some(pwstr.0 as *const _));
            if let Some(valid) = s {
                if !valid.is_empty() {
                    return Some(PathBuf::from(valid));
                }
            }
        }
    }
    env::var_os("USERPROFILE").map(|p| PathBuf::from(p).join("Desktop"))
}

/// Creates a native Windows `.lnk` shortcut via COM `IShellLinkW` + `IPersistFile`
/// on a dedicated STA thread so it never collides with MTA worker threads.
pub fn create_shortcut_lnk(
    shortcut_path: &Path,
    target_exe: &Path,
    working_dir: &Path,
    icon_path: &Path,
    description: &str,
) -> Result<(), String> {
    let sp = shortcut_path.to_path_buf();
    let te = target_exe.to_path_buf();
    let wd = working_dir.to_path_buf();
    let ip = icon_path.to_path_buf();
    let desc = description.to_string();

    std::thread::spawn(move || create_shortcut_lnk_sta(&sp, &te, &wd, &ip, &desc))
        .join()
        .map_err(|_| "Shortcut thread panicked".to_string())?
}

fn create_shortcut_lnk_sta(
    shortcut_path: &Path,
    target_exe: &Path,
    working_dir: &Path,
    icon_path: &Path,
    description: &str,
) -> Result<(), String> {
    if let Some(parent) = shortcut_path.parent() {
        let _ = std::fs::create_dir_all(parent);
    }

    unsafe {
        let hr = CoInitializeEx(None, COINIT_APARTMENTTHREADED);
        let need_uninit = hr.is_ok();

        let result = (|| -> Result<(), String> {
            let clsid_shell_link =
                windows::core::GUID::from_u128(0x00021401_0000_0000_c000_000000000046);
            let link: IShellLinkW = CoCreateInstance(&clsid_shell_link, None, CLSCTX_INPROC_SERVER)
                .map_err(|e| format!("CoCreateInstance(IShellLinkW): {e}"))?;

            let target_h = HSTRING::from(target_exe.as_os_str());
            let work_h = HSTRING::from(working_dir.as_os_str());
            let icon_h = HSTRING::from(icon_path.as_os_str());
            let desc_h = HSTRING::from(description);

            link.SetPath(PCWSTR(target_h.as_ptr()))
                .map_err(|e| format!("IShellLinkW::SetPath: {e}"))?;
            link.SetWorkingDirectory(PCWSTR(work_h.as_ptr()))
                .map_err(|e| format!("IShellLinkW::SetWorkingDirectory: {e}"))?;
            if icon_path.exists() {
                let _ = link.SetIconLocation(PCWSTR(icon_h.as_ptr()), 0);
            }
            let _ = link.SetDescription(PCWSTR(desc_h.as_ptr()));

            let persist: IPersistFile = link
                .cast()
                .map_err(|e| format!("QueryInterface(IPersistFile): {e}"))?;
            let lnk_h = HSTRING::from(shortcut_path.as_os_str());
            persist
                .Save(PCWSTR(lnk_h.as_ptr()), true)
                .map_err(|e| format!("IPersistFile::Save: {e}"))?;
            Ok(())
        })();

        if need_uninit {
            CoUninitialize();
        }
        result
    }
}

/// Safely opens a directory in Windows Explorer (or highlights a file via `/select,"<path>"`)
/// without ever executing arbitrary binaries.
pub fn open_path_safely(raw_path: &str) -> Result<bool, String> {
    let trimmed = raw_path.trim();
    if trimmed.is_empty() {
        return Ok(false);
    }
    let path = PathBuf::from(trimmed);
    if !path.exists() {
        return Ok(false);
    }
    let canon = std::fs::canonicalize(&path)
        .map(|p| PathBuf::from(p.to_string_lossy().trim_start_matches("\\\\?\\")))
        .unwrap_or(path);

    if canon.is_dir() {
        Command::new("explorer.exe")
            .arg(&canon)
            .spawn()
            .map_err(|e| format!("Не удалось открыть папку: {e}"))?;
        Ok(true)
    } else {
        let escaped = canon.to_string_lossy().replace('"', "");
        Command::new("explorer.exe")
            .raw_arg(format!("/select,\"{escaped}\""))
            .spawn()
            .map_err(|e| format!("Не удалось показать файл: {e}"))?;
        Ok(true)
    }
}

pub fn open_external_http_url(raw_url: &str) -> bool {
    let Ok(parsed) = url::Url::parse(raw_url.trim()) else {
        return false;
    };
    if parsed.scheme() != "http" && parsed.scheme() != "https" {
        return false;
    }
    Command::new("rundll32.exe")
        .arg("url.dll,FileProtocolHandler")
        .arg(parsed.as_str())
        .spawn()
        .is_ok()
}

pub fn load_tao_window_icon(ico_path: &Path) -> Option<tao::window::Icon> {
    if let Ok(bytes) = std::fs::read(ico_path) {
        if let Some((rgba, w, h)) = decode_bmp_ico_best_entry(&bytes) {
            if let Ok(icon) = tao::window::Icon::from_rgba(rgba, w, h) {
                return Some(icon);
            }
        }
    }
    let mut rgba = vec![0u8; 32 * 32 * 4];
    for y in 0..32u32 {
        for x in 0..32u32 {
            let idx = ((y * 32 + x) * 4) as usize;
            let dx = (x as i32) - 16;
            let dy = (y as i32) - 16;
            if dx * dx + dy * dy <= 14 * 14 {
                if (-4..=6).contains(&dx) && dy.abs() <= (7 - (dx + 4) / 2) {
                    rgba[idx..idx + 4].copy_from_slice(&[255, 255, 255, 255]);
                } else {
                    rgba[idx..idx + 4].copy_from_slice(&[139, 92, 246, 255]);
                }
            } else {
                rgba[idx..idx + 4].copy_from_slice(&[0, 0, 0, 0]);
            }
        }
    }
    tao::window::Icon::from_rgba(rgba, 32, 32).ok()
}

fn decode_bmp_ico_best_entry(bytes: &[u8]) -> Option<(Vec<u8>, u32, u32)> {
    if bytes.len() < 6
        || u16::from_le_bytes([bytes[0], bytes[1]]) != 0
        || u16::from_le_bytes([bytes[2], bytes[3]]) != 1
    {
        return None;
    }
    let count = u16::from_le_bytes([bytes[4], bytes[5]]) as usize;
    let mut best: Option<(usize, usize, u32)> = None;
    for i in 0..count {
        let base = 6usize.checked_add(i.checked_mul(16)?)?;
        if base + 16 > bytes.len() {
            break;
        }
        let w = if bytes[base] == 0 {
            256u32
        } else {
            bytes[base] as u32
        };
        let size =
            u32::from_le_bytes([bytes[base + 8], bytes[base + 9], bytes[base + 10], bytes[base + 11]])
                as usize;
        let offset = u32::from_le_bytes([
            bytes[base + 12],
            bytes[base + 13],
            bytes[base + 14],
            bytes[base + 15],
        ]) as usize;
        if offset.checked_add(size)? <= bytes.len() && size >= 40 {
            if bytes[offset..].starts_with(b"\x89PNG") {
                continue;
            }
            if best.map(|b| w > b.2).unwrap_or(true) {
                best = Some((offset, size, w));
            }
        }
    }
    let (offset, size, _) = best?;
    let dib = &bytes[offset..offset + size];
    let header_size = u32::from_le_bytes([dib[0], dib[1], dib[2], dib[3]]) as usize;
    if header_size < 40 || dib.len() < header_size {
        return None;
    }
    let width = i32::from_le_bytes([dib[4], dib[5], dib[6], dib[7]]).unsigned_abs();
    let height_total = i32::from_le_bytes([dib[8], dib[9], dib[10], dib[11]]);
    let height = (height_total.unsigned_abs()) / 2;
    let bpp = u16::from_le_bytes([dib[14], dib[15]]);
    if bpp != 32 || width == 0 || height == 0 || width > 512 || height > 512 {
        return None;
    }
    let pixel_bytes = (width as usize)
        .checked_mul(height as usize)?
        .checked_mul(4)?;
    if dib.len() < header_size.checked_add(pixel_bytes)? {
        return None;
    }
    let src = &dib[header_size..header_size + pixel_bytes];
    let mut rgba = vec![0u8; pixel_bytes];
    for y in 0..height as usize {
        let src_row = (height as usize - 1 - y) * (width as usize) * 4;
        let dst_row = y * (width as usize) * 4;
        for x in 0..width as usize {
            let s = src_row + x * 4;
            let d = dst_row + x * 4;
            rgba[d] = src[s + 2];
            rgba[d + 1] = src[s + 1];
            rgba[d + 2] = src[s];
            rgba[d + 3] = src[s + 3];
        }
    }
    Some((rgba, width, height))
}

/// Configures pure-black Win32 class background and dark DWM chrome so uncovered areas never flash white.
pub fn init_pure_black_window_chrome(hwnd_raw: isize) {
    if hwnd_raw == 0 {
        return;
    }
    let hwnd = HWND(hwnd_raw as *mut core::ffi::c_void);
    unsafe {
        let black_brush = GetStockObject(BLACK_BRUSH);
        if !black_brush.0.is_null() {
            SetClassLongPtrW(hwnd, GCLP_HBRBACKGROUND, black_brush.0 as isize);
        }
        let dark_mode: u32 = 1;
        let _ = DwmSetWindowAttribute(
            hwnd,
            DWMWINDOWATTRIBUTE(20), // DWMWA_USE_IMMERSIVE_DARK_MODE
            &dark_mode as *const u32 as *const core::ffi::c_void,
            std::mem::size_of::<u32>() as u32,
        );
        let black_caption: u32 = 0x0000_0000;
        let _ = DwmSetWindowAttribute(
            hwnd,
            DWMWINDOWATTRIBUTE(35), // DWMWA_CAPTION_COLOR
            &black_caption as *const u32 as *const core::ffi::c_void,
            std::mem::size_of::<u32>() as u32,
        );
    }
}

/// Removes DWM window borders/rounded corners in fullscreen/maximized modes and syncs WebView2
/// controller bounds directly to `GetClientRect` so bottom white strips or stale borders never appear.
pub fn sync_fullscreen_chrome_and_webview_bounds(
    hwnd_raw: isize,
    is_fullscreen: bool,
    is_maximized: bool,
    controller: &webview2_com::Microsoft::Web::WebView2::Win32::ICoreWebView2Controller,
    flush_frame: bool,
) {
    if hwnd_raw == 0 {
        return;
    }
    let hwnd = HWND(hwnd_raw as *mut core::ffi::c_void);
    unsafe {
        let flat_surface = is_fullscreen || is_maximized;
        // DWMWA_WINDOW_CORNER_PREFERENCE (33): 1 = DWMWCP_DONOTROUND, 2 = DWMWCP_ROUND
        let corner_pref: u32 = if flat_surface { 1 } else { 2 };
        let _ = DwmSetWindowAttribute(
            hwnd,
            DWMWINDOWATTRIBUTE(33),
            &corner_pref as *const u32 as *const core::ffi::c_void,
            std::mem::size_of::<u32>() as u32,
        );
        // DWMWA_BORDER_COLOR (34): 0xFFFFFFFE = DWMWA_COLOR_NONE
        let border_color: u32 = if flat_surface { 0xFFFF_FFFE } else { 0x0018_1212 };
        let _ = DwmSetWindowAttribute(
            hwnd,
            DWMWINDOWATTRIBUTE(34),
            &border_color as *const u32 as *const core::ffi::c_void,
            std::mem::size_of::<u32>() as u32,
        );

        if flush_frame {
            let _ = SetWindowPos(
                hwnd,
                HWND::default(),
                0,
                0,
                0,
                0,
                SWP_NOMOVE | SWP_NOSIZE | SWP_NOZORDER | SWP_NOACTIVATE | SWP_FRAMECHANGED,
            );
        }

        let mut rc = RECT::default();
        if GetClientRect(hwnd, &mut rc).is_ok() {
            let w = (rc.right - rc.left).max(1);
            let h = (rc.bottom - rc.top).max(1);
            let _ = controller.SetBounds(RECT {
                left: 0,
                top: 0,
                right: w,
                bottom: h,
            });
            let mut wv_hwnd = HWND::default();
            if controller.ParentWindow(&mut wv_hwnd).is_ok()
                && !wv_hwnd.0.is_null()
                && wv_hwnd != hwnd
            {
                let _ = SetWindowPos(
                    wv_hwnd,
                    HWND::default(),
                    0,
                    0,
                    w,
                    h,
                    SWP_NOACTIVATE | SWP_NOZORDER,
                );
            }
        }
    }
}
