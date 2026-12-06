#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use parking_lot::Mutex;
use serde_json::{json, Value};
use std::collections::HashMap;
use std::env;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::Arc;
use std::time::Duration;
use tao::dpi::LogicalSize;
use tao::event::{Event, StartCause, WindowEvent};
use tao::event_loop::{ControlFlow, EventLoopBuilder};
use tao::platform::windows::WindowExtWindows;
use tao::window::{Fullscreen, ResizeDirection, WindowBuilder};
use tokio::sync::{oneshot, Notify};
use webview2_com::Microsoft::Web::WebView2::Win32::{
    ICoreWebView2Settings9, ICoreWebView2_2, COREWEBVIEW2_KEY_EVENT_KIND_KEY_DOWN,
    COREWEBVIEW2_KEY_EVENT_KIND_SYSTEM_KEY_DOWN, COREWEBVIEW2_WEB_RESOURCE_CONTEXT_ALL,
    COREWEBVIEW2_WEB_RESOURCE_CONTEXT_DOCUMENT,
};
use webview2_com::{
    take_pwstr, AcceleratorKeyPressedEventHandler, ContainsFullScreenElementChangedEventHandler,
    WebResourceRequestedEventHandler,
};
use windows::core::{w, Interface, HSTRING, PCWSTR, PWSTR};
use windows::Win32::Foundation::{CloseHandle, ERROR_ALREADY_EXISTS, GetLastError, HWND};
use windows::Win32::System::Console::{AttachConsole, ATTACH_PARENT_PROCESS};
use windows::Win32::System::Threading::CreateMutexW;
use windows::Win32::UI::WindowsAndMessaging::{
    FindWindowW, IsIconic, MessageBoxW, SetForegroundWindow, ShowWindow, MB_ICONERROR, MB_OK,
    SW_RESTORE,
};
use wry::{
    MemoryUsageLevel, WebContext, WebViewBuilder, WebViewBuilderExtWindows, WebViewExtWindows,
};

use yummy_oled::adblock::{
    compute_spoofed_headers, is_trusted_local_origin, should_block_request,
};
use yummy_oled::api::ApiService;
use yummy_oled::bridge_js::{build_dual_context_init_script, to_js_safe_json};
use yummy_oled::downloader::DownloadManager;
use yummy_oled::extractor::{
    normalize_skip_range, parse_cvh_skip_button_param, wrap_resolution_with_proxy, StreamExtractor,
};
use yummy_oled::ipc::{
    authorize_ipc_request, dispatch_command, AppServices, IpcEnvelope, UserEvent, WindowCmd,
};
use yummy_oled::matcher::{parse_arbitrary_anime_input, WatchedMatcherService};
use yummy_oled::server::start_loopback_server;
use yummy_oled::session::SessionStore;
use yummy_oled::updater::{compare_semver, select_setup_asset, UpdaterService};
use yummy_oled::win_os;

const APP_VERSION: &str = env!("CARGO_PKG_VERSION");

struct ResolvedPaths {
    exe_path: PathBuf,
    exe_dir: PathBuf,
    base_dir: PathBuf,
    data_root: PathBuf,
    models_root: PathBuf,
    renderer_dir: PathBuf,
    icon_path: PathBuf,
    is_installed: bool,
    is_packaged: bool,
}

fn random_hex_128() -> String {
    let mut buf = [0u8; 16];
    getrandom::getrandom(&mut buf).expect("CSPRNG failure");
    let mut out = String::with_capacity(32);
    for b in buf {
        out.push_str(&format!("{b:02x}"));
    }
    out
}

fn fnv1a_64(text: &str) -> u64 {
    let mut hash: u64 = 0xcbf2_9ce4_8422_2325;
    for b in text.to_lowercase().as_bytes() {
        hash ^= *b as u64;
        hash = hash.wrapping_mul(0x0100_0000_01b3);
    }
    hash
}

fn resolve_paths(is_selftest: bool) -> ResolvedPaths {
    let exe_path = env::current_exe().unwrap_or_else(|_| PathBuf::from("YummyOLED.exe"));
    let exe_dir = exe_path
        .parent()
        .map(PathBuf::from)
        .unwrap_or_else(|| PathBuf::from("."));

    let is_installed = exe_dir.join("installed-manifest.json").exists();
    let mut repo_root: Option<PathBuf> = None;

    if !is_installed {
        for anc in exe_dir.ancestors().skip(1).take(4) {
            let pkg = anc.join("package.json");
            if pkg.exists() {
                if let Ok(raw) = fs::read_to_string(&pkg) {
                    if raw.contains("\"yummy-oled-desktop\"") {
                        repo_root = Some(anc.to_path_buf());
                        break;
                    }
                }
            }
        }
    }

    let base_dir = if is_installed {
        exe_dir.clone()
    } else if let Some(ref repo) = repo_root {
        repo.clone()
    } else {
        exe_dir.clone()
    };

    let data_root = if is_selftest {
        base_dir.join(".cache").join("selftest_profile")
    } else if is_installed {
        let local_app = env::var_os("LOCALAPPDATA")
            .map(PathBuf::from)
            .or_else(|| env::var_os("APPDATA").map(PathBuf::from))
            .unwrap_or_else(|| exe_dir.clone());
        local_app.join("YummyOLED")
    } else {
        base_dir.join("user_data")
    };

    let models_root = if exe_dir.join("models").join("bin").join("ffmpeg.exe").exists() {
        exe_dir.join("models")
    } else {
        base_dir.join("models")
    };

    let renderer_dir = if exe_dir.join("src").join("renderer").join("index.html").exists() {
        exe_dir.join("src").join("renderer")
    } else {
        base_dir.join("src").join("renderer")
    };

    let icon_path = [
        exe_dir.join("icon.ico"),
        base_dir.join("assets").join("icon.ico"),
    ]
    .into_iter()
    .find(|p| p.exists())
    .unwrap_or_else(|| exe_dir.join("icon.ico"));

    let exe_dir_lower = exe_dir.to_string_lossy().to_ascii_lowercase();
    let is_packaged = is_installed || !(exe_dir_lower.contains("\\target\\debug") || exe_dir_lower.contains("\\target\\release"));

    ResolvedPaths {
        exe_path,
        exe_dir,
        base_dir,
        data_root,
        models_root,
        renderer_dir,
        icon_path,
        is_installed,
        is_packaged,
    }
}

fn acquire_single_instance_mutex(data_root: &Path) -> Option<windows::Win32::Foundation::HANDLE> {
    let mutex_name = format!(
        "Local\\YummyOLED_SingleInstance_{:016x}",
        fnv1a_64(&data_root.to_string_lossy())
    );
    let h_name = HSTRING::from(&mutex_name);
    unsafe {
        let handle = CreateMutexW(None, false, PCWSTR(h_name.as_ptr())).ok()?;
        if GetLastError() == ERROR_ALREADY_EXISTS {
            let _ = CloseHandle(handle);
            let existing = FindWindowW(PCWSTR::null(), w!("Yummy — Anime Desktop"))
                .ok()
                .filter(|h| !h.0.is_null())
                .or_else(|| {
                    FindWindowW(PCWSTR::null(), w!("YummyOLED — Anime Desktop"))
                        .ok()
                        .filter(|h| !h.0.is_null())
                });
            if let Some(existing_hwnd) = existing {
                if IsIconic(existing_hwnd).as_bool() {
                    let _ = ShowWindow(existing_hwnd, SW_RESTORE);
                }
                let _ = SetForegroundWindow(existing_hwnd);
            }
            return None;
        }
        Some(handle)
    }
}

fn show_error_dialog(title: &str, body: &str) {
    let t = HSTRING::from(title);
    let b = HSTRING::from(body);
    unsafe {
        let _ = MessageBoxW(
            HWND::default(),
            PCWSTR(b.as_ptr()),
            PCWSTR(t.as_ptr()),
            MB_OK | MB_ICONERROR,
        );
    }
}

fn parse_resize_direction(dir: &str) -> Option<ResizeDirection> {
    match dir {
        "n" => Some(ResizeDirection::North),
        "s" => Some(ResizeDirection::South),
        "e" => Some(ResizeDirection::East),
        "w" => Some(ResizeDirection::West),
        "ne" => Some(ResizeDirection::NorthEast),
        "nw" => Some(ResizeDirection::NorthWest),
        "se" => Some(ResizeDirection::SouthEast),
        "sw" => Some(ResizeDirection::SouthWest),
        _ => None,
    }
}

fn main() {
    let raw_args: Vec<String> = env::args().collect();
    let is_selftest = raw_args.iter().any(|a| a == "--selftest");

    if is_selftest {
        unsafe {
            let _ = AttachConsole(ATTACH_PARENT_PROCESS);
        }
    }

    let paths = resolve_paths(is_selftest);
    let _instance_mutex = if !is_selftest {
        match acquire_single_instance_mutex(&paths.data_root) {
            Some(h) => Some(h),
            None => return,
        }
    } else {
        // Ensure clean SessionStore state for repeatable --selftest runs while preserving WebView2 cache
        let _ = fs::create_dir_all(&paths.data_root);
        let _ = fs::remove_file(paths.data_root.join("session-state.json"));
        let _ = fs::remove_file(paths.data_root.join("session-state.json.bak"));
        None
    };

    let rt = tokio::runtime::Builder::new_multi_thread()
        .enable_all()
        .build()
        .expect("Failed to initialize Tokio runtime");
    let _rt_guard = rt.enter();

    let proxy_token = random_hex_128();
    let ipc_token = random_hex_128();

    let server_handle = match rt.block_on(start_loopback_server(
        paths.renderer_dir.clone(),
        paths.models_root.clone(),
        proxy_token.clone(),
    )) {
        Ok(h) => h,
        Err(err) => {
            if is_selftest {
                eprintln!("SELFTEST_ERROR: {err}");
                std::process::exit(2);
            }
            show_error_dialog("Yummy — Ошибка запуска", &err);
            std::process::exit(1);
        }
    };

    let event_loop = EventLoopBuilder::<UserEvent>::with_user_event().build();
    let event_proxy = event_loop.create_proxy();

    let session = SessionStore::new(&paths.data_root);
    let saved_settings = session.get_settings();
    let adblock_enabled = Arc::new(AtomicBool::new(saved_settings.adblock_enabled));

    let api = Arc::new(ApiService::new());
    let extractor = Arc::new(StreamExtractor::new());

    let proxy_dl = event_proxy.clone();
    let downloader = DownloadManager::new(
        paths.models_root.join("bin").join("ffmpeg.exe"),
        Arc::clone(&extractor),
        move |jobs_val| {
            let _ = proxy_dl.send_event(UserEvent::PushEvent {
                channel: "download:update",
                payload_json: to_js_safe_json(&jobs_val),
            });
        },
    );

    let proxy_wm = event_proxy.clone();
    let matcher = WatchedMatcherService::new(
        Arc::clone(&api),
        Arc::clone(&session),
        move |status_val| {
            let _ = proxy_wm.send_event(UserEvent::PushEvent {
                channel: "watched:status",
                payload_json: to_js_safe_json(&status_val),
            });
        },
    );

    let proxy_up = event_proxy.clone();
    let updater = UpdaterService::new(
        APP_VERSION.to_string(),
        paths.data_root.join("temp"),
        paths.exe_dir.clone(),
        paths.is_installed,
        paths.is_packaged,
        move |up_val| {
            let _ = proxy_up.send_event(UserEvent::PushEvent {
                channel: "updater:status",
                payload_json: to_js_safe_json(&up_val),
            });
        },
    );

    let services = Arc::new(AppServices {
        version: APP_VERSION.to_string(),
        is_installed: paths.is_installed,
        is_packaged: paths.is_packaged,
        base_dir: paths.base_dir.clone(),
        data_root: paths.data_root.clone(),
        models_root: paths.models_root.clone(),
        exe_path: paths.exe_path.clone(),
        icon_path: paths.icon_path.clone(),
        local_port: server_handle.port,
        proxy_token,
        ipc_token: ipc_token.clone(),
        adblock_enabled: Arc::clone(&adblock_enabled),
        session: Arc::clone(&session),
        api: Arc::clone(&api),
        extractor: Arc::clone(&extractor),
        downloader: Arc::clone(&downloader),
        matcher: Arc::clone(&matcher),
        updater: Arc::clone(&updater),
        event_proxy: event_proxy.clone(),
        app_loaded_notify: Arc::new(Notify::new()),
        app_loaded_flag: AtomicBool::new(false),
        folder_dialog_open: AtomicBool::new(false),
        pending_evals: Mutex::new(HashMap::new()),
    });

    let mut always_on_top_state = saved_settings.always_on_top;

    let window = WindowBuilder::new()
        .with_title("Yummy — Anime Desktop")
        .with_inner_size(LogicalSize::new(1480.0, 930.0))
        .with_min_inner_size(LogicalSize::new(1024.0, 680.0))
        .with_decorations(false)
        .with_visible(false)
        .with_always_on_top(always_on_top_state)
        .with_window_icon(win_os::load_tao_window_icon(&paths.icon_path))
        .build(&event_loop)
        .expect("Failed to create Win32 window");
    win_os::init_pure_black_window_chrome(window.hwnd());

    let mut web_context = WebContext::new(Some(paths.data_root.join("webview2_profile")));
    let init_script = build_dual_context_init_script(&ipc_token, server_handle.port);

    let svc_popup = Arc::clone(&services);
    let local_port = server_handle.port;
    let svc_ipc = Arc::clone(&services);
    let rt_handle = rt.handle().clone();

    let webview_res = WebViewBuilder::with_web_context(&mut web_context)
        .with_background_color((0, 0, 0, 255))
        .with_autoplay(true)
        .with_clipboard(true)
        .with_browser_extensions_enabled(false)
        .with_additional_browser_args(
            "--disable-features=msWebOOUI,msPdfOOUI,msSmartScreenProtection,TranslateUI \
             --autoplay-policy=no-user-gesture-required \
             --disable-background-networking \
             --disable-component-update \
             --disable-extensions \
             --renderer-process-limit=2",
        )
        .with_initialization_script_for_main_only(&init_script, false)
        .with_new_window_req_handler(move |popup_url| {
            let count = svc_popup.session.increment_blocked_ads(1);
            let _ = svc_popup.event_proxy.send_event(UserEvent::PushEvent {
                channel: "adblock:blocked",
                payload_json: to_js_safe_json(&json!({ "total": count, "url": popup_url })),
            });
            false
        })
        .with_navigation_handler(move |nav_url| {
            is_trusted_local_origin(&nav_url, local_port)
        })
        .with_ipc_handler(move |req| {
            let sender_uri = req.uri().to_string();
            let Ok(env_msg) = serde_json::from_str::<IpcEnvelope>(req.body()) else {
                return;
            };
            if !authorize_ipc_request(&sender_uri, &env_msg, svc_ipc.local_port, &svc_ipc.ipc_token)
            {
                return;
            }
            let req_id = env_msg.id;
            let cmd = env_msg.cmd;
            let args = env_msg.args;
            let svc_call = Arc::clone(&svc_ipc);
            rt_handle.spawn(async move {
                let outcome = dispatch_command(Arc::clone(&svc_call), cmd, args).await;
                if req_id != 0 {
                    match outcome {
                        Ok(val) => {
                            let _ = svc_call.event_proxy.send_event(UserEvent::IpcReply {
                                id: req_id,
                                ok: true,
                                payload_json: to_js_safe_json(&val),
                            });
                        }
                        Err(err) => {
                            let _ = svc_call.event_proxy.send_event(UserEvent::IpcReply {
                                id: req_id,
                                ok: false,
                                payload_json: to_js_safe_json(&Value::String(err)),
                            });
                        }
                    }
                }
            });
        })
        .build(&window);

    let webview = match webview_res {
        Ok(wv) => wv,
        Err(err) => {
            if is_selftest {
                eprintln!("SELFTEST_ERROR: WebView2 initialization failed: {err}");
                std::process::exit(2);
            }
            show_error_dialog(
                "Yummy — Требуется Microsoft Edge WebView2",
                &format!(
                    "Не удалось инициализировать системный движок Chromium WebView2 ({err}).\n\n\
                     Установите или обновите Microsoft Edge WebView2 Runtime с официального сайта Microsoft:\n\
                     https://go.microsoft.com/fwlink/p/?LinkId=2124703"
                ),
            );
            std::process::exit(1);
        }
    };

    let _ = webview.set_theme(wry::Theme::Dark);
    install_webview2_com_hooks(&webview, &services, is_selftest);
    win_os::sync_fullscreen_chrome_and_webview_bounds(
        window.hwnd(),
        false,
        window.is_maximized(),
        &webview.controller(),
        false,
    );

    let app_url = format!("http://127.0.0.1:{}/index.html", server_handle.port);
    let _ = webview.load_url(&app_url);

    if is_selftest {
        let svc_test = Arc::clone(&services);
        let cli_args_clone = raw_args.clone();
        rt.spawn(async move {
            run_automated_selftest(svc_test, cli_args_clone).await;
        });
    } else {
        let svc_boot = Arc::clone(&services);
        rt.spawn(async move {
            let _ = tokio::time::timeout(
                Duration::from_millis(1600),
                svc_boot.app_loaded_notify.notified(),
            )
            .await;
            let _ = svc_boot.event_proxy.send_event(UserEvent::WindowOp {
                op: WindowCmd::ShowMainWindow,
                reply: None,
            });
            svc_boot.matcher.resume_pending_on_startup();
        });
    }

    let emit_win_state = |wv: &wry::WebView, win: &tao::window::Window, aot: bool| {
        let payload = to_js_safe_json(&json!({
            "maximized": win.is_maximized(),
            "fullscreen": win.fullscreen().is_some(),
            "alwaysOnTop": aot,
        }));
        let _ = wv.evaluate_script(&format!("window.__yummyEmit && window.__yummyEmit('win:state', {payload});"));
    };

    let mut was_maximized_before_fs = false;
    let mut transitioning_fullscreen = false;
    let mut last_known_maximized = window.is_maximized();
    let rt_for_bounds = rt.handle().clone();
    let schedule_delayed_bounds_sync = move |proxy: &tao::event_loop::EventLoopProxy<UserEvent>| {
        for delay_ms in [50u64, 180u64] {
            let p = proxy.clone();
            rt_for_bounds.spawn(async move {
                tokio::time::sleep(Duration::from_millis(delay_ms)).await;
                let _ = p.send_event(UserEvent::WindowOp {
                    op: WindowCmd::SyncWebViewBounds,
                    reply: None,
                });
            });
        }
    };

    event_loop.run(move |event, _, control_flow| {
        *control_flow = ControlFlow::Wait;

        match event {
            Event::NewEvents(StartCause::Init) => {}
            Event::WindowEvent { event, .. } => match event {
                WindowEvent::CloseRequested => {
                    services.downloader.shutdown_all();
                    services.session.save_now();
                    unsafe {
                        let _ = webview.controller().Close();
                    }
                    *control_flow = ControlFlow::Exit;
                }
                WindowEvent::Resized(_)
                | WindowEvent::Moved(_)
                | WindowEvent::ScaleFactorChanged { .. } => {
                    let cur_max = window.is_maximized();
                    if window.is_minimized() {
                        let _ = webview.set_memory_usage_level(MemoryUsageLevel::Low);
                    } else {
                        let _ = webview.set_memory_usage_level(MemoryUsageLevel::Normal);
                        win_os::sync_fullscreen_chrome_and_webview_bounds(
                            window.hwnd(),
                            window.fullscreen().is_some(),
                            cur_max,
                            &webview.controller(),
                            false,
                        );
                        if cur_max != last_known_maximized && !transitioning_fullscreen {
                            last_known_maximized = cur_max;
                            schedule_delayed_bounds_sync(&services.event_proxy);
                        }
                    }
                    last_known_maximized = cur_max;
                    if !transitioning_fullscreen {
                        emit_win_state(&webview, &window, always_on_top_state);
                    }
                }
                WindowEvent::Focused(focused) => {
                    let level = if focused && !window.is_minimized() {
                        MemoryUsageLevel::Normal
                    } else if window.is_minimized() {
                        MemoryUsageLevel::Low
                    } else {
                        MemoryUsageLevel::Normal
                    };
                    let _ = webview.set_memory_usage_level(level);
                }
                _ => {}
            },
            Event::UserEvent(ue) => match ue {
                UserEvent::IpcReply {
                    id,
                    ok,
                    payload_json,
                } => {
                    let ok_lit = if ok { "true" } else { "false" };
                    let _ = webview.evaluate_script(&format!(
                        "window.__yummyIpcResolve && window.__yummyIpcResolve({id}, {ok_lit}, {payload_json});"
                    ));
                }
                UserEvent::PushEvent {
                    channel,
                    payload_json,
                } => {
                    let _ = webview.evaluate_script(&format!(
                        "window.__yummyEmit && window.__yummyEmit('{channel}', {payload_json});"
                    ));
                }
                UserEvent::EvalJs(script) => {
                    let _ = webview.evaluate_script(&script);
                }
                UserEvent::WindowOp { op, reply } => {
                    let mut resp = Value::Null;
                    match op {
                        WindowCmd::Minimize => {
                            window.set_minimized(true);
                            let _ = webview.set_memory_usage_level(MemoryUsageLevel::Low);
                        }
                        WindowCmd::MaximizeToggle => {
                            if window.fullscreen().is_some() {
                                window.set_fullscreen(None);
                            }
                            was_maximized_before_fs = false;
                            let next = !window.is_maximized();
                            window.set_maximized(next);
                            win_os::sync_fullscreen_chrome_and_webview_bounds(
                                window.hwnd(),
                                false,
                                next,
                                &webview.controller(),
                                true,
                            );
                            schedule_delayed_bounds_sync(&services.event_proxy);
                            emit_win_state(&webview, &window, always_on_top_state);
                            resp = json!(next);
                        }
                        WindowCmd::Close => {
                            services.downloader.shutdown_all();
                            services.session.save_now();
                            unsafe {
                                let _ = webview.controller().Close();
                            }
                            *control_flow = ControlFlow::Exit;
                        }
                        WindowCmd::ToggleAlwaysOnTop => {
                            always_on_top_state = !always_on_top_state;
                            window.set_always_on_top(always_on_top_state);
                            services
                                .session
                                .update_settings(&json!({ "alwaysOnTop": always_on_top_state }));
                            emit_win_state(&webview, &window, always_on_top_state);
                            resp = json!(always_on_top_state);
                        }
                        WindowCmd::SetAlwaysOnTop(flag) => {
                            always_on_top_state = flag;
                            window.set_always_on_top(always_on_top_state);
                            emit_win_state(&webview, &window, always_on_top_state);
                            resp = json!(always_on_top_state);
                        }
                        WindowCmd::ToggleFullscreen => {
                            let next = window.fullscreen().is_none();
                            transitioning_fullscreen = true;
                            if next {
                                was_maximized_before_fs = window.is_maximized();
                                if was_maximized_before_fs {
                                    window.set_maximized(false);
                                }
                                window.set_fullscreen(Some(Fullscreen::Borderless(None)));
                            } else {
                                window.set_fullscreen(None);
                                if was_maximized_before_fs {
                                    was_maximized_before_fs = false;
                                    window.set_maximized(true);
                                }
                            }
                            transitioning_fullscreen = false;
                            win_os::sync_fullscreen_chrome_and_webview_bounds(
                                window.hwnd(),
                                next,
                                window.is_maximized(),
                                &webview.controller(),
                                true,
                            );
                            schedule_delayed_bounds_sync(&services.event_proxy);
                            emit_win_state(&webview, &window, always_on_top_state);
                            resp = json!(next);
                        }
                        WindowCmd::SetFullscreen(flag) => {
                            transitioning_fullscreen = true;
                            if flag && window.fullscreen().is_none() {
                                was_maximized_before_fs = window.is_maximized();
                                if was_maximized_before_fs {
                                    window.set_maximized(false);
                                }
                                window.set_fullscreen(Some(Fullscreen::Borderless(None)));
                            } else if !flag && window.fullscreen().is_some() {
                                window.set_fullscreen(None);
                                if was_maximized_before_fs {
                                    was_maximized_before_fs = false;
                                    window.set_maximized(true);
                                }
                            }
                            transitioning_fullscreen = false;
                            win_os::sync_fullscreen_chrome_and_webview_bounds(
                                window.hwnd(),
                                window.fullscreen().is_some(),
                                window.is_maximized(),
                                &webview.controller(),
                                true,
                            );
                            schedule_delayed_bounds_sync(&services.event_proxy);
                            emit_win_state(&webview, &window, always_on_top_state);
                            resp = json!(window.fullscreen().is_some());
                        }
                        WindowCmd::SyncWebViewBounds => {
                            if !window.is_minimized() {
                                win_os::sync_fullscreen_chrome_and_webview_bounds(
                                    window.hwnd(),
                                    window.fullscreen().is_some(),
                                    window.is_maximized(),
                                    &webview.controller(),
                                    false,
                                );
                            }
                            emit_win_state(&webview, &window, always_on_top_state);
                        }
                        WindowCmd::StartDrag => {
                            let _ = window.drag_window();
                        }
                        WindowCmd::StartResize(dir) => {
                            if let Some(rd) = parse_resize_direction(&dir) {
                                let _ = window.drag_resize_window(rd);
                            }
                        }
                        WindowCmd::AcceleratorEscape => {
                            if !services.app_loaded_flag.load(Ordering::Relaxed)
                                && window.fullscreen().is_some()
                            {
                                window.set_fullscreen(None);
                                if was_maximized_before_fs {
                                    was_maximized_before_fs = false;
                                    window.set_maximized(true);
                                }
                                win_os::sync_fullscreen_chrome_and_webview_bounds(
                                    window.hwnd(),
                                    false,
                                    window.is_maximized(),
                                    &webview.controller(),
                                    true,
                                );
                                emit_win_state(&webview, &window, always_on_top_state);
                            }
                            let _ = webview.evaluate_script(
                                "window.__yummyEmit && window.__yummyEmit('win:escape', null);",
                            );
                        }
                        WindowCmd::AcceleratorF11 => {
                            let _ = webview.evaluate_script(
                                "window.__yummyEmit && window.__yummyEmit('win:f11', null);",
                            );
                        }
                        WindowCmd::ShowMainWindow => {
                            if !is_selftest {
                                window.set_visible(true);
                                window.set_focus();
                            }
                            win_os::sync_fullscreen_chrome_and_webview_bounds(
                                window.hwnd(),
                                window.fullscreen().is_some(),
                                window.is_maximized(),
                                &webview.controller(),
                                true,
                            );
                            emit_win_state(&webview, &window, always_on_top_state);
                        }
                    }
                    if let Some(tx) = reply {
                        let _ = tx.send(resp);
                    }
                }
                UserEvent::Quit(code) => {
                    services.downloader.shutdown_all();
                    services.session.save_now();
                    unsafe {
                        let _ = webview.controller().Close();
                    }
                    *control_flow = ControlFlow::ExitWithCode(code);
                }
            },
            Event::LoopDestroyed => {
                services.downloader.shutdown_all();
                services.session.save_now();
            }
            _ => {}
        }
    });
}

fn install_webview2_com_hooks(wv: &wry::WebView, services: &Arc<AppServices>, is_selftest: bool) {
    let controller = wv.controller();
    unsafe {
        if is_selftest {
            let _ = controller.SetIsVisible(true);
        }

        let Ok(core) = controller.CoreWebView2() else {
            return;
        };

        // Enable native CSS `-webkit-app-region: drag` support when WebView2 Settings9 is available
        if let Ok(settings) = core.Settings() {
            if let Ok(settings9) = settings.cast::<ICoreWebView2Settings9>() {
                let _ = settings9.SetIsNonClientRegionSupportEnabled(true);
            }
        }

        // Synchronize HTML5 `<iframe allowfullscreen>` / `<video>` fullscreen transitions with host window
        let proxy_fs = services.event_proxy.clone();
        let fs_handler = ContainsFullScreenElementChangedEventHandler::create(Box::new(
            move |sender, _| {
                if let Some(wv2) = sender {
                    let mut contains = windows::Win32::Foundation::BOOL::default();
                    if wv2.ContainsFullScreenElement(&mut contains).is_ok() {
                        let _ = proxy_fs.send_event(UserEvent::WindowOp {
                            op: WindowCmd::SetFullscreen(contains.as_bool()),
                            reply: None,
                        });
                    }
                }
                Ok(())
            },
        ));
        let mut fs_token = Default::default();
        let _ = core.add_ContainsFullScreenElementChanged(&fs_handler, &mut fs_token);

        // Host-level Escape & F11 accelerator interception (works even inside broken cross-origin iframes)
        let proxy_key = services.event_proxy.clone();
        let key_handler = AcceleratorKeyPressedEventHandler::create(Box::new(move |_, args| {
            let Some(args) = args else {
                return Ok(());
            };
            let mut kind = Default::default();
            if args.KeyEventKind(&mut kind).is_err() {
                return Ok(());
            }
            if kind != COREWEBVIEW2_KEY_EVENT_KIND_KEY_DOWN
                && kind != COREWEBVIEW2_KEY_EVENT_KIND_SYSTEM_KEY_DOWN
            {
                return Ok(());
            }
            let mut phys = Default::default();
            if args.PhysicalKeyStatus(&mut phys).is_ok() && phys.WasKeyDown.as_bool() {
                return Ok(());
            }

            let mut vk = 0u32;
            if args.VirtualKey(&mut vk).is_err() {
                return Ok(());
            }
            if vk == 0x1B {
                // VK_ESCAPE: leave Handled = FALSE so HTML5 iframe fullscreen exits natively too
                let _ = proxy_key.send_event(UserEvent::WindowOp {
                    op: WindowCmd::AcceleratorEscape,
                    reply: None,
                });
            } else if vk == 0x7A {
                // VK_F11
                let _ = args.SetHandled(true);
                let _ = proxy_key.send_event(UserEvent::WindowOp {
                    op: WindowCmd::AcceleratorF11,
                    reply: None,
                });
            }
            Ok(())
        }));
        let mut key_token = Default::default();
        let _ = controller.add_AcceleratorKeyPressed(&key_handler, &mut key_token);

        // Network-level 3-tier AdBlock + Outbound Referer/Origin Normalization + Stream Capture
        let env_opt = core
            .cast::<ICoreWebView2_2>()
            .ok()
            .and_then(|c2| c2.Environment().ok());
        let _ = core.AddWebResourceRequestedFilter(w!("*"), COREWEBVIEW2_WEB_RESOURCE_CONTEXT_ALL);

        let svc_net = Arc::clone(services);
        let net_handler = WebResourceRequestedEventHandler::create(Box::new(move |_, args| {
            let Some(args) = args else {
                return Ok(());
            };
            let Ok(req) = args.Request() else {
                return Ok(());
            };
            let mut uri_pwstr = PWSTR::null();
            if req.Uri(&mut uri_pwstr).is_err() {
                return Ok(());
            }
            let uri = take_pwstr(uri_pwstr);
            if uri.is_empty() || is_trusted_local_origin(&uri, svc_net.local_port) {
                return Ok(());
            }

            let mut ctx = Default::default();
            let _ = args.ResourceContext(&mut ctx);
            let is_subframe = ctx == COREWEBVIEW2_WEB_RESOURCE_CONTEXT_DOCUMENT;

            if svc_net.adblock_enabled.load(Ordering::Relaxed)
                && should_block_request(&uri, is_subframe)
            {
                if let Some(ref env) = env_opt {
                    if let Ok(resp) = env.CreateWebResourceResponse(None, 403, w!("Blocked"), w!(""))
                    {
                        let _ = args.SetResponse(&resp);
                    }
                }
                let total = svc_net.session.increment_blocked_ads(1);
                let _ = svc_net.event_proxy.send_event(UserEvent::PushEvent {
                    channel: "adblock:blocked",
                    payload_json: to_js_safe_json(&json!({ "total": total, "url": uri })),
                });
                return Ok(());
            }

            if let Ok(headers) = req.Headers() {
                let get_hdr = |name: PCWSTR| -> Option<String> {
                    let mut val = PWSTR::null();
                    if headers.GetHeader(name, &mut val).is_ok() && !val.is_null() {
                        let s = take_pwstr(val);
                        if !s.is_empty() {
                            return Some(s);
                        }
                    }
                    None
                };

                let existing_ref = get_hdr(w!("Referer"));
                let existing_orig = get_hdr(w!("Origin"));

                if let Some((new_ref, new_orig)) = compute_spoofed_headers(
                    &uri,
                    existing_ref.as_deref(),
                    existing_orig.as_deref(),
                ) {
                    let h_ref = HSTRING::from(&new_ref);
                    let _ = headers.SetHeader(w!("Referer"), PCWSTR(h_ref.as_ptr()));
                    if let Some(orig) = new_orig {
                        let h_orig = HSTRING::from(&orig);
                        let _ = headers.SetHeader(w!("Origin"), PCWSTR(h_orig.as_ptr()));
                    }
                }
            }

            Ok(())
        }));
        let mut net_token = Default::default();
        let _ = core.add_WebResourceRequested(&net_handler, &mut net_token);
    }
}

async fn eval_in_webview(svc: &Arc<AppServices>, js_expr: &str, timeout_ms: u64) -> Result<Value, String> {
    static NEXT_EVAL_ID: AtomicU64 = AtomicU64::new(1);
    let eval_id = NEXT_EVAL_ID.fetch_add(1, Ordering::SeqCst);
    let (tx, rx) = oneshot::channel();
    svc.pending_evals.lock().insert(eval_id, tx);

    let wrapped = format!(
        "(async () => {{ try {{ const __r = await ({js_expr}); window.__yummyPostInternalEval({eval_id}, true, __r); }} catch (__e) {{ window.__yummyPostInternalEval({eval_id}, false, String(__e && __e.message || __e)); }} }})();"
    );
    svc.event_proxy
        .send_event(UserEvent::EvalJs(wrapped))
        .map_err(|_| "EventLoop closed".to_string())?;

    match tokio::time::timeout(Duration::from_millis(timeout_ms), rx).await {
        Ok(Ok(res)) => res,
        Ok(Err(_)) => Err("Eval channel dropped".to_string()),
        Err(_) => {
            svc.pending_evals.lock().remove(&eval_id);
            Err(format!("Eval timed out after {timeout_ms}ms"))
        }
    }
}

async fn run_automated_selftest(svc: Arc<AppServices>, cli_args: Vec<String>) {
    let outcome = run_automated_selftest_inner(&svc, &cli_args).await;
    svc.downloader.shutdown_all();
    svc.session.save_now();
    match outcome {
        Ok(results) => {
            let ok = results.get("ok").and_then(|b| b.as_bool()).unwrap_or(false);
            println!("SELFTEST_RESULT:{}", serde_json::to_string(&results).unwrap_or_default());
            let _ = svc.event_proxy.send_event(UserEvent::Quit(if ok { 0 } else { 1 }));
        }
        Err(err) => {
            eprintln!("SELFTEST_ERROR: {err}");
            let _ = svc.event_proxy.send_event(UserEvent::Quit(2));
        }
    }
}

async fn run_automated_selftest_inner(
    svc: &Arc<AppServices>,
    cli_args: &[String],
) -> Result<Value, String> {
    // Wait for renderer index.html + app.js load
    if !svc.app_loaded_flag.load(Ordering::SeqCst) {
        let _ = tokio::time::timeout(Duration::from_secs(15), svc.app_loaded_notify.notified()).await;
    }
    tokio::time::sleep(Duration::from_millis(900)).await;

    // Scenario 1: Legacy Electron session-state.json migration
    let legacy_dir = svc.data_root.join("scenario1_legacy");
    let _ = fs::remove_dir_all(&legacy_dir);
    let _ = fs::create_dir_all(&legacy_dir);
    fs::write(
        legacy_dir.join("session-state.json"),
        serde_json::to_string(&json!({
            "activeStack": [{ "animeId": 1506, "title": "Вайолет Эвергарден", "episode": 5, "rating": 8.91, "year": "2018", "pinned": true }],
            "watchedEpisodes": { "1506": [1, "2", 3] },
            "settings": { "adblockEnabled": false, "catalogView": "list" },
            "stats": { "adsBlocked": "19" }
        }))
        .unwrap(),
    )
    .map_err(|e| e.to_string())?;
    let leg_store = SessionStore::new(&legacy_dir);
    let leg_st = leg_store.get_state();
    leg_store.update_settings(&json!({ "alwaysOnTop": false }));
    let scenario1_legacy_ok = leg_st["activeStack"].as_array().map(|a| a.len() == 1).unwrap_or(false)
        && leg_st["watchedEpisodes"]["1506"] == json!(["1", "2", "3"])
        && leg_st["settings"]["catalogView"] == json!("list")
        && leg_st["stats"]["adsBlocked"] == json!(19)
        && legacy_dir.join("session-state.json.bak").exists();

    // Scenario 2: Episode completion reset + ongoing guard + auto-watched rule
    let fake_id = 999_001;
    svc.session.record_episode_checked(
        fake_id,
        "1",
        &json!({
            "title": "Тест Авто-Просмотра",
            "availableEpisodes": ["1", "2", "3"],
            "totalEpisodes": 3,
            "status": "released"
        }),
    );
    let not_yet_watched = !svc.session.get_state()["watchedAnime"]
        .as_array()
        .map(|a| a.iter().any(|w| w["animeId"] == json!(fake_id)))
        .unwrap_or(false);
    svc.session
        .record_episode_checked(fake_id, "2", &json!({ "availableEpisodes": ["1", "2", "3"] }));
    svc.session
        .record_episode_checked(fake_id, "3", &json!({ "availableEpisodes": ["1", "2", "3"] }));
    let auto_marked_watched = svc.session.get_state()["watchedAnime"]
        .as_array()
        .map(|a| a.iter().any(|w| w["animeId"] == json!(fake_id) && w["source"] == json!("auto")))
        .unwrap_or(false);
    svc.session.remove_watched_anime(fake_id);

    // Scenario 3: User Settings Permutations (autoAddWatchingToStack false vs true, adblock AtomicBool, reload)
    svc.session.update_settings(&json!({
        "autoAddWatchingToStack": false,
        "adblockEnabled": false,
        "preferredPlayer": "CVH",
        "catalogView": "list"
    }));
    svc.adblock_enabled.store(false, Ordering::Relaxed);
    svc.session.update_progress(&json!({
        "animeId": 999_002,
        "title": "Не добавлять в стек",
        "episode": "1",
        "currentTime": 45,
        "duration": 1400,
        "fromPlayback": true
    }));
    let not_polluted_stack = !svc.session.get_state()["activeStack"]
        .as_array()
        .map(|a| a.iter().any(|x| x["animeId"] == json!(999_002)))
        .unwrap_or(true);
    svc.session.update_settings(&json!({
        "autoAddWatchingToStack": true,
        "adblockEnabled": true,
        "preferredPlayer": "",
        "catalogView": "grid"
    }));
    svc.adblock_enabled.store(true, Ordering::Relaxed);
    let scenario3_settings_ok = not_polluted_stack && svc.adblock_enabled.load(Ordering::Relaxed);

    // Scenario 9 & 10: AdBlock + GPU + Skips + Direct Stream + Scenario 5 Loopback HLS Proxy CORS & SSRF
    let gpu = win_os::query_gpu_info(&svc.models_root);
    let adblock_blocks_ads = should_block_request("https://mc.yandex.ru/watch/123", false)
        && should_block_request("https://player.example.com/vast.xml?id=1", false)
        && should_block_request("https://1xbet.example/promo", true);
    let adblock_allows_media =
        !should_block_request("https://p12.solodcdn.com/hls/manifest.m3u8", false)
            && !should_block_request("https://kodikplayer.com/serial/123/abc/720p", true);
    let ipc_guard_ok = !authorize_ipc_request(
        "https://kodikplayer.com/embed",
        &IpcEnvelope {
            id: 1,
            token: svc.ipc_token.clone(),
            cmd: "os:openPath".to_string(),
            args: vec![],
        },
        svc.local_port,
        &svc.ipc_token,
    );

    let violet = svc.api.get_anime_details("1506").await?;
    let videos = violet
        .get("videos")
        .and_then(|v| v.as_array())
        .cloned()
        .unwrap_or_default();
    let ep1_video = videos
        .iter()
        .find(|v| {
            v.get("number")
                .map(|n| n.as_str() == Some("1") || n.as_i64() == Some(1))
                .unwrap_or(false)
        })
        .cloned()
        .ok_or_else(|| "Violet Evergarden Ep 1 video missing".to_string())?;

    let skips_ep1 = svc
        .extractor
        .resolve_episode_skips(&json!({
            "animeId": violet.get("anime_id").cloned().unwrap_or(Value::Null),
            "malId": violet.get("remote_ids").and_then(|r| r.get("myanimelist_id")).cloned().unwrap_or(Value::Null),
            "episode": "1",
            "videoObj": ep1_video,
            "allVideos": videos,
        }))
        .await;
    let (cvh_op, _) = parse_cvh_skip_button_param(
        "//player.example/embed?skip_button=%5Bopening%5D15-105,%5Bending%5D1300-1390",
    );
    let scenario10_skips_ok = normalize_skip_range(&json!({ "time": 10, "length": 85 })).is_some()
        && cvh_op.is_some();

    let raw_stream_ep1 = svc
        .extractor
        .resolve_episode_stream(&json!({
            "videoObj": ep1_video,
            "allVideos": videos,
            "preferredQuality": "720",
        }))
        .await?;
    let proxied_ep1 = wrap_resolution_with_proxy(&raw_stream_ep1, svc.local_port, &svc.proxy_token);
    let proxied_best_url = proxied_ep1["bestUrl"].as_str().unwrap_or("").to_string();
    let stream_resolved = proxied_best_url.contains("/proxy/stream.m3u8");

    // Verify HTTP OPTIONS preflight + GET manifest rewriting + 403 SSRF/token protection on live loopback server
    let local_http = reqwest::Client::builder()
        .timeout(Duration::from_secs(10))
        .build()
        .map_err(|e| e.to_string())?;
    let opt_resp = local_http
        .request(reqwest::Method::OPTIONS, &proxied_best_url)
        .send()
        .await
        .map_err(|e| e.to_string())?;
    let cors_options_ok = opt_resp.status().as_u16() == 204
        && opt_resp
            .headers()
            .get("access-control-allow-origin")
            .and_then(|v| v.to_str().ok())
            == Some("*");

    let m3u8_resp = local_http
        .get(&proxied_best_url)
        .send()
        .await
        .map_err(|e| e.to_string())?;
    let cors_get_ok = m3u8_resp.status().is_success()
        && m3u8_resp
            .headers()
            .get("access-control-allow-origin")
            .and_then(|v| v.to_str().ok())
            == Some("*");
    let m3u8_body = m3u8_resp.text().await.unwrap_or_default();
    let m3u8_rewritten_ok = m3u8_body.starts_with("#EXTM3U")
        && m3u8_body.contains(&format!("http://127.0.0.1:{}/proxy/", svc.local_port));

    let bad_tok_status = local_http
        .get(format!(
            "http://127.0.0.1:{}/proxy/stream.m3u8?t=wrong&u=https%3A%2F%2Fexample.com%2Fa.m3u8",
            svc.local_port
        ))
        .send()
        .await
        .map(|r| r.status().as_u16())
        .unwrap_or(0);
    let ssrf_status = local_http
        .get(format!(
            "http://127.0.0.1:{}/proxy/stream.m3u8?t={}&u=http%3A%2F%2F127.0.0.1%3A80%2F",
            svc.local_port, svc.proxy_token
        ))
        .send()
        .await
        .map(|r| r.status().as_u16())
        .unwrap_or(0);
    let scenario5_proxy_ok =
        stream_resolved && cors_options_ok && cors_get_ok && m3u8_rewritten_ok && bad_tok_status == 403 && ssrf_status == 403;

    // Scenario 4: Arbitrary Multi-Format Parser + Typo-Tolerant + EN->RU Layout Background Matcher
    let sample_mixed_list = [
        "Вайлет Эвергарден, Тетрать смерти (10/10); Атака тетанов",
        "1. Магичекая битва 2) Клинок расекающий демонов",
        "• Fnfrf nbnfyjd; НесуществующееАнимеХХХ999888",
    ]
    .join("\n");
    let parsed_check = parse_arbitrary_anime_input(&sample_mixed_list);
    let parsed_count_ok = parsed_check.len() == 7;

    svc.matcher.enqueue_bulk_text(&sample_mixed_list);
    let wait_start = std::time::Instant::now();
    while svc.matcher.get_status()["running"].as_bool().unwrap_or(false)
        && wait_start.elapsed() < Duration::from_secs(28)
    {
        tokio::time::sleep(Duration::from_millis(200)).await;
    }
    let st_after_import = svc.session.get_state();
    let empty_vec = Vec::new();
    let watched_arr = st_after_import["watchedAnime"].as_array().unwrap_or(&empty_vec);
    let matched_titles: Vec<String> = watched_arr
        .iter()
        .filter_map(|w| w["title"].as_str().map(str::to_lowercase))
        .collect();
    let unresolved_queries: Vec<String> = st_after_import["unresolvedWatched"]
        .as_array()
        .unwrap_or(&empty_vec)
        .iter()
        .filter(|u| u["status"] == json!("not_found"))
        .filter_map(|u| u["rawQuery"].as_str().map(str::to_string))
        .collect();

    let found_death_note = matched_titles.iter().any(|t| t.contains("тетрадь смерти"));
    let found_violet = matched_titles.iter().any(|t| t.contains("вайолет эвергарден"));
    let found_titan = matched_titles.iter().any(|t| t.contains("атака титанов"));
    let flagged_unknown = unresolved_queries
        .iter()
        .any(|q| q.contains("НесуществующееАнимеХХХ999888"));

    // Scenario 13: Batch FFmpeg Download Start + Mid-Flight Cancel + .part.mp4 Cleanup
    let dl_target_dir = svc.data_root.join("scenario13_downloads");
    let _ = fs::remove_dir_all(&dl_target_dir);
    let _ = fs::create_dir_all(&dl_target_dir);
    let dl_job = svc.downloader.start_anime_download(&json!({
        "animeId": 1506,
        "title": "Вайолет Эвергарден",
        "dubbing": "AniLibria",
        "quality": "720",
        "targetDir": dl_target_dir.to_string_lossy(),
        "episodes": [{ "number": "1", "duration": 1420, "videoObj": ep1_video }],
        "allVideos": videos,
    }))?;
    let dl_job_id = dl_job["id"].as_str().unwrap_or("").to_string();
    tokio::time::sleep(Duration::from_millis(900)).await;
    let cancel_ok = svc.downloader.cancel_job(&dl_job_id);
    tokio::time::sleep(Duration::from_millis(450)).await;
    let dl_out_dir = PathBuf::from(dl_job["outputDir"].as_str().unwrap_or(""));
    let leftover_parts = fs::read_dir(&dl_out_dir)
        .ok()
        .map(|entries| {
            entries
                .flatten()
                .any(|e| e.file_name().to_string_lossy().ends_with(".part.mp4"))
        })
        .unwrap_or(false);
    svc.downloader.clear_finished();
    let scenario13_ffmpeg_cancel_ok = cancel_ok && !leftover_parts;

    // Scenario 12: GitHub Auto-Updater Semver & Setup Asset Filter
    let sample_assets = vec![
        json!({ "name": "Uninstall-YummyOLED.exe", "browser_download_url": "https://example.com/u.exe" }),
        json!({ "name": "Yummy-Setup-2.1.0-beta.1.exe", "browser_download_url": "https://example.com/s.exe" }),
    ];
    let picked_setup = select_setup_asset(&sample_assets)
        .and_then(|a| a["name"].as_str())
        == Some("Yummy-Setup-2.1.0-beta.1.exe");
    let up_live = svc.updater.check_for_updates().await;
    let scenario12_updater_ok = compare_semver("2.1.0-beta.2", "2.1.0-beta.1") == std::cmp::Ordering::Greater
        && compare_semver("2.1.0", "2.1.0-beta.1") == std::cmp::Ordering::Greater
        && picked_setup
        && up_live.get("repoUrl").and_then(|v| v.as_str()).is_some();

    // Scenario 14: Stack new/unwatched episode resolver (70% rule: 1..3 >=70%, ep 4 at 25% -> targets Ep 4 @ 350s)
    svc.session.remove_watched_anime(1506);
    svc.session.add_to_stack(&json!({
        "animeId": 1506,
        "title": "Вайолет Эвергарден",
        "episode": "4",
        "airedEpisodes": 4,
    }));
    for ep in ["1", "2", "3"] {
        svc.session.update_progress(&json!({
            "animeId": 1506,
            "title": "Вайолет Эвергарден",
            "episode": ep,
            "currentTime": 1050,
            "duration": 1420,
            "fromPlayback": false,
        }));
    }
    svc.session.update_progress(&json!({
        "animeId": 1506,
        "title": "Вайолет Эвергарден",
        "episode": "4",
        "currentTime": 350,
        "duration": 1420,
        "fromPlayback": false,
    }));
    let stack_updates_val = svc.api.get_stack_updates(&svc.session).await?;
    let stack_target_ep4_ok = stack_updates_val
        .as_array()
        .and_then(|arr| arr.iter().find(|x| x["animeId"] == json!(1506)))
        .map(|item| item["targetEpisode"] == json!("4") && item["targetResumeTime"] == json!(350))
        .unwrap_or(false);
    svc.session.remove_from_stack(1506);

    // Scenarios 6, 7, 8 & v2.1.0-beta.1 Player/AI/HUD checks:
    let ui_check = eval_in_webview(
        svc,
        r#"(async () => {
          const eng = window.__yummyGpuEngine;
          const idleStartup = {
            anime4kNotLoadedYet: typeof window.Anime4KWebGPU === 'undefined',
            hlsNotLoadedYet: typeof window.Hls === 'undefined',
            gpuDeviceNullOnBoot: eng.device === null,
            loopInactiveOnBoot: eng.isLoopActive === false
          };

          const stage = document.getElementById('playerStage');
          const aiPanel = document.getElementById('aiUnderPlayerPanel');
          const toggle = document.getElementById('aiMasterToggle');
          const pills = document.getElementById('aiPresetPillsWrap');
          const customDrawer = document.getElementById('aiCustomDrawer');
          const recBtn = document.getElementById('aiPresetRecommendedBtn');
          const custBtn = document.getElementById('aiPresetCustomBtn');

          const isUnderPlayer = Boolean(stage.compareDocumentPosition(aiPanel) & Node.DOCUMENT_POSITION_FOLLOWING);
          const defaultOffClean =
            toggle.checked === false &&
            pills.classList.contains('hidden') &&
            customDrawer.classList.contains('hidden');

          toggle.checked = true;
          await toggle.onchange({ target: toggle });
          const recommendedClean =
            !pills.classList.contains('hidden') &&
            recBtn.classList.contains('active') &&
            customDrawer.classList.contains('hidden');

          await custBtn.onclick();
          const customRevealed =
            custBtn.classList.contains('active') &&
            !customDrawer.classList.contains('hidden');

          toggle.checked = false;
          await toggle.onchange({ target: toggle });
          const turnedOffClean =
            pills.classList.contains('hidden') &&
            customDrawer.classList.contains('hidden') &&
            eng.isLoopActive === false;

          await eng.ensureAnime4kLoaded();
          await eng.ensureHlsLoaded();
          const device = await eng.ensureDevice();
          await eng.ensureShadersLoaded();
          device.pushErrorScope('validation');
          const mUp = device.createShaderModule({ code: eng.upscaleShaderCode });
          device.createRenderPipeline({
            layout: 'auto',
            vertex: { module: mUp, entryPoint: 'vsMain' },
            fragment: { module: mUp, entryPoint: 'fsMain', targets: [{ format: 'rgba8unorm' }] }
          });
          const err = await device.popErrorScope();
          eng.stop();

          const noFrameGenUi = document.getElementById('aiCustomFrameGenCheck') === null;

          // 70% completion rule (1000/1422 = 70.3%) + completed anime removal check
          await window.yummyAPI.updateProgress({
            animeId: 1506,
            title: 'Вайолет Эвергарден',
            episode: '1',
            currentTime: 1415,
            duration: 1422,
            fromPlayback: false
          });
          const stAfterFinish = await window.yummyAPI.getState();
          const finishedEpResetToZero = (stAfterFinish.animePreferences['1506']?.times?.['1'] || 0) === 0;
          await window.yummyAPI.removeFromStack(1506);

          const playBtnStyle = getComputedStyle(document.getElementById('hudPlayBtn'));
          const hasSvgHud =
            Boolean(document.querySelector('#hudPlayBtn svg')) &&
            (playBtnStyle.display === 'flex' || playBtnStyle.display === 'inline-flex') &&
            playBtnStyle.alignItems === 'center' &&
            playBtnStyle.justifyContent === 'center';
          const hasSmoothSkipOverlay = Boolean(document.getElementById('skipAnimOverlay'));
          const infiniteScrollReady =
            document.getElementById('catalogLoadMoreBtn') === null &&
            Boolean(document.getElementById('catalogInfiniteSentinel')) &&
            Boolean(document.getElementById('homeInfiniteSentinel')) &&
            Boolean(document.getElementById('similarInfiniteSentinel')) &&
            Boolean(document.getElementById('scheduleInfiniteSentinel')) &&
            Boolean(document.getElementById('homeStackUpdatesSection'));

          const hdrStyle = getComputedStyle(document.querySelector('.settings-header-centered'));
          const updaterUiReady =
            Boolean(document.getElementById('navUpdateBtn')) &&
            Boolean(document.getElementById('updateModal')) &&
            Boolean(document.getElementById('view-watched')) &&
            Boolean(document.getElementById('watchedBulkInput')) &&
            Boolean(document.getElementById('stageEscapeToolbar')) &&
            Boolean(document.getElementById('stageErrorOverlay')) &&
            Boolean(document.getElementById('hudEpisodeSelect')) &&
            Boolean(document.getElementById('toggleClassicPlayerBtn')) &&
            Boolean(document.getElementById('__yummyResizeZones')) &&
            typeof window.yummyAPI.checkForUpdates === 'function' &&
            typeof window.yummyAPI.getStackUpdates === 'function' &&
            typeof window.yummyAPI.onWindowEscape === 'function' &&
            typeof window.yummyAPI.importWatchedBulk === 'function';

          // Open anime 1506 with AI OFF -> must default to Custom Direct Player!
          await window.__yummyOpenAnime(1506);
          for (let i = 0; i < 35 && document.getElementById('nativePlayerWrap').classList.contains('hidden'); i++) {
            await new Promise((r) => setTimeout(r, 200));
          }
          const customPlayerDefaultWithoutAi =
            !document.getElementById('nativePlayerWrap').classList.contains('hidden') &&
            toggle.checked === false;

          // Turn AI ON and switch to another anime (5312 / Ep 1 or reload 1506) -> AI must stay ON!
          toggle.checked = true;
          await toggle.onchange({ target: toggle });
          await window.__yummyOpenAnime(1506, { episode: '2' });
          for (let i = 0; i < 20 && document.getElementById('nativePlayerWrap').classList.contains('hidden'); i++) {
            await new Promise((r) => setTimeout(r, 200));
          }
          const aiPersistedAcrossSwitch = toggle.checked === true;
          toggle.checked = false;
          await toggle.onchange({ target: toggle });

          // HUD auto-hide timer check
          const vid = document.getElementById('nativeVideoEl');
          let hudAutoHideOk = false;
          try {
            if (window.__yummyTestHudAutoHide) {
              hudAutoHideOk = await window.__yummyTestHudAutoHide();
            }
          } catch (_) {}

          // Skip merge preservation check
          const skipMergePreserved = typeof window.__yummyMergeSkips === 'function'
            ? (window.__yummyMergeSkips(
                { opening: { start: 80, end: 170, length: 90 }, ending: null, source: 'kodik' },
                { opening: null, ending: { start: 1320, end: 1410, length: 90 }, source: 'aniskip' }
              )?.opening?.end === 170)
            : false;

          // Scenario 7: Auto-Marathon across Esc & manual episode switches
          document.getElementById('marathonFullscreenBtn').click();
          for (let i = 0; i < 30 && document.getElementById('nativePlayerWrap').classList.contains('hidden'); i++) {
            await new Promise((r) => setTimeout(r, 200));
          }
          const ep1CustomActive =
            document.body.classList.contains('stage-fullscreen') &&
            !document.getElementById('nativePlayerWrap').classList.contains('hidden') &&
            !document.getElementById('hudMarathonBadge').classList.contains('hidden');

          document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
          await new Promise((r) => setTimeout(r, 300));
          const escMinimizedOk = !document.body.classList.contains('stage-fullscreen');
          const marathonSurvivedEsc =
            !document.getElementById('stopMarathonBtn').classList.contains('hidden') &&
            !document.getElementById('nativePlayerWrap').classList.contains('hidden');

          const ep2Btn = Array.from(document.querySelectorAll('#episodesGrid .ep-btn')).find(
            (b) => b.dataset.ep === '2'
          );
          if (ep2Btn) ep2Btn.click();
          await new Promise((r) => setTimeout(r, 350));
          for (let i = 0; i < 30 && document.getElementById('nativePlayerWrap').classList.contains('hidden'); i++) {
            await new Promise((r) => setTimeout(r, 200));
          }
          const ep2StayedCustom =
            !document.getElementById('nativePlayerWrap').classList.contains('hidden') &&
            !document.getElementById('hudMarathonBadge').classList.contains('hidden') &&
            document.getElementById('hudEpisodeSelect').value === '2';

          const hudSel = document.getElementById('hudEpisodeSelect');
          hudSel.value = '3';
          hudSel.onchange();
          await new Promise((r) => setTimeout(r, 350));
          for (let i = 0; i < 30 && document.getElementById('nativePlayerWrap').classList.contains('hidden'); i++) {
            await new Promise((r) => setTimeout(r, 200));
          }
          const ep3StayedCustom =
            !document.getElementById('nativePlayerWrap').classList.contains('hidden') &&
            document.getElementById('hudEpisodeSelect').value === '3';

          // Scenario 8: Switch to classic iframe mode & verify broken stream error overlay + iframe Escape collapse
          document.getElementById('stopMarathonBtn').click();
          await new Promise((r) => setTimeout(r, 200));
          document.getElementById('toggleClassicPlayerBtn').click();
          await new Promise((r) => setTimeout(r, 350));
          window.postMessage({ __yummyBridgeKey: 'F11' }, '*');
          await new Promise((r) => setTimeout(r, 250));
          const enteredIframeFull = document.body.classList.contains('stage-fullscreen');
          window.postMessage({ __yummyBridgeError: true, reason: 'Видео недоступно (тест сбоя)' }, '*');
          await new Promise((r) => setTimeout(r, 250));
          const errorOverlayShown = !document.getElementById('stageErrorOverlay').classList.contains('hidden');
          window.postMessage({ __yummyBridgeKey: 'Escape' }, '*');
          await new Promise((r) => setTimeout(r, 250));
          const iframeEscForwardedOk = enteredIframeFull && !document.body.classList.contains('stage-fullscreen');

          document.getElementById('animeBackBtn').click();
          await new Promise((r) => setTimeout(r, 150));

          return {
            bodyBg: getComputedStyle(document.body).backgroundColor,
            idleStartup,
            isUnderPlayer,
            defaultOffClean,
            recommendedClean,
            customRevealed,
            turnedOffClean,
            noFrameGenUi,
            finishedEpResetToZero,
            wgslCompiledOk: err === null,
            wgslError: err ? err.message : null,
            hasSvgHud,
            hasSmoothSkipOverlay,
            infiniteScrollReady,
            updaterUiReady,
            customPlayerDefaultWithoutAi,
            aiPersistedAcrossSwitch,
            hudAutoHideOk,
            skipMergePreserved,
            marathonFixesOk: ep1CustomActive && escMinimizedOk && marathonSurvivedEsc && ep2StayedCustom && ep3StayedCustom,
            brokenStreamRecoveryOk: errorOverlayShown && iframeEscForwardedOk,
            settingsHeaderAlign: hdrStyle.textAlign
          };
        })()"#,
        55_000,
    )
    .await?;

    let all_ok = scenario1_legacy_ok
        && not_yet_watched
        && auto_marked_watched
        && scenario3_settings_ok
        && parsed_count_ok
        && found_death_note
        && found_violet
        && found_titan
        && flagged_unknown
        && scenario5_proxy_ok
        && adblock_blocks_ads
        && adblock_allows_media
        && ipc_guard_ok
        && scenario10_skips_ok
        && scenario12_updater_ok
        && scenario13_ffmpeg_cancel_ok
        && stack_target_ep4_ok
        && gpu["hasAnime4KModels"] == json!(true)
        && gpu["hasUpscaleShader"] == json!(true)
        && gpu["hasFfmpeg"] == json!(true)
        && !svc.models_root.join("framegen").exists()
        && ui_check["bodyBg"] == json!("rgb(0, 0, 0)")
        && ui_check["idleStartup"]["anime4kNotLoadedYet"] == json!(true)
        && ui_check["idleStartup"]["gpuDeviceNullOnBoot"] == json!(true)
        && ui_check["idleStartup"]["loopInactiveOnBoot"] == json!(true)
        && ui_check["isUnderPlayer"] == json!(true)
        && ui_check["defaultOffClean"] == json!(true)
        && ui_check["recommendedClean"] == json!(true)
        && ui_check["customRevealed"] == json!(true)
        && ui_check["turnedOffClean"] == json!(true)
        && ui_check["noFrameGenUi"] == json!(true)
        && ui_check["finishedEpResetToZero"] == json!(true)
        && ui_check["wgslCompiledOk"] == json!(true)
        && ui_check["hasSvgHud"] == json!(true)
        && ui_check["hasSmoothSkipOverlay"] == json!(true)
        && ui_check["infiniteScrollReady"] == json!(true)
        && ui_check["updaterUiReady"] == json!(true)
        && ui_check["customPlayerDefaultWithoutAi"] == json!(true)
        && ui_check["aiPersistedAcrossSwitch"] == json!(true)
        && ui_check["hudAutoHideOk"] == json!(true)
        && ui_check["skipMergePreserved"] == json!(true)
        && ui_check["marathonFixesOk"] == json!(true)
        && ui_check["brokenStreamRecoveryOk"] == json!(true)
        && ui_check["settingsHeaderAlign"] == json!("center");

    Ok(json!({
        "ok": all_ok,
        "engine": "rust-webview2",
        "version": APP_VERSION,
        "cliArgs": cli_args,
        "gpu": gpu,
        "scenarios": {
            "s1_legacyMigration": scenario1_legacy_ok,
            "s2_autoWatchedAndReset": not_yet_watched && auto_marked_watched && ui_check["finishedEpResetToZero"] == json!(true),
            "s3_settingsPermutations": scenario3_settings_ok,
            "s4_typoBulkImport": {
                "parsedCountOk": parsed_count_ok,
                "foundDeathNote": found_death_note,
                "foundViolet": found_violet,
                "foundTitan": found_titan,
                "flaggedUnknown": flagged_unknown,
                "matchedCount": watched_arr.len(),
            },
            "s5_hlsProxyCorsAndSsrf": scenario5_proxy_ok,
            "s6_webgpuAnime4k": ui_check["wgslCompiledOk"] == json!(true) && ui_check["recommendedClean"] == json!(true) && ui_check["customRevealed"] == json!(true) && ui_check["turnedOffClean"] == json!(true),
            "s7_autoMarathonPersistence": ui_check["marathonFixesOk"] == json!(true),
            "s8_brokenStreamEscRecovery": ui_check["brokenStreamRecoveryOk"] == json!(true),
            "s9_adblockRefererIpcGuard": adblock_blocks_ads && adblock_allows_media && ipc_guard_ok,
            "s10_skipTimecodes": {
                "ok": scenario10_skips_ok,
                "liveVioletEp1": skips_ep1,
            },
            "s12_updaterSemverAndFilter": scenario12_updater_ok,
            "s13_ffmpegCancelAndCleanup": scenario13_ffmpeg_cancel_ok,
            "s14_stackUpdatesTargetEp4": stack_target_ep4_ok,
        },
        "ui": ui_check,
    }))
}
