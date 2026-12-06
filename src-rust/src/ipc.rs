use crate::adblock::is_trusted_local_origin;
use crate::api::ApiService;
use crate::downloader::DownloadManager;
use crate::extractor::{wrap_resolution_with_proxy, StreamExtractor};
use crate::matcher::WatchedMatcherService;
use crate::server::constant_time_eq;
use crate::session::SessionStore;
use crate::updater::UpdaterService;
use crate::win_os;
use parking_lot::Mutex;
use serde::Deserialize;
use serde_json::{json, Value};
use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use tao::event_loop::EventLoopProxy;
use tokio::sync::{oneshot, Notify};

#[derive(Debug)]
pub enum WindowCmd {
    Minimize,
    MaximizeToggle,
    Close,
    ToggleAlwaysOnTop,
    SetAlwaysOnTop(bool),
    ToggleFullscreen,
    SetFullscreen(bool),
    StartDrag,
    StartResize(String),
    AcceleratorEscape,
    AcceleratorF11,
    ShowMainWindow,
    SyncWebViewBounds,
}

#[derive(Debug)]
pub enum UserEvent {
    IpcReply {
        id: u64,
        ok: bool,
        payload_json: String,
    },
    PushEvent {
        channel: &'static str,
        payload_json: String,
    },
    WindowOp {
        op: WindowCmd,
        reply: Option<oneshot::Sender<Value>>,
    },
    EvalJs(String),
    Quit(i32),
}

pub struct AppServices {
    pub version: String,
    pub is_installed: bool,
    pub is_packaged: bool,
    pub base_dir: PathBuf,
    pub data_root: PathBuf,
    pub models_root: PathBuf,
    pub exe_path: PathBuf,
    pub icon_path: PathBuf,
    pub local_port: u16,
    pub proxy_token: String,
    pub ipc_token: String,
    pub adblock_enabled: Arc<AtomicBool>,
    pub session: Arc<SessionStore>,
    pub api: Arc<ApiService>,
    pub extractor: Arc<StreamExtractor>,
    pub downloader: Arc<DownloadManager>,
    pub matcher: Arc<WatchedMatcherService>,
    pub updater: Arc<UpdaterService>,
    pub event_proxy: EventLoopProxy<UserEvent>,
    pub app_loaded_notify: Arc<Notify>,
    pub app_loaded_flag: AtomicBool,
    pub folder_dialog_open: AtomicBool,
    pub pending_evals: Mutex<HashMap<u64, oneshot::Sender<Result<Value, String>>>>,
}

#[derive(Debug, Deserialize)]
pub struct IpcEnvelope {
    #[serde(default)]
    pub id: u64,
    #[serde(default)]
    pub token: String,
    #[serde(default)]
    pub cmd: String,
    #[serde(default)]
    pub args: Vec<Value>,
}

/// Validates that an IPC message originated strictly from `http://127.0.0.1:<local_port>`
/// (no userinfo `@` or port-prefix mismatch) and carries the per-launch 128-bit `ipc_token`.
pub fn authorize_ipc_request(
    sender_uri: &str,
    envelope: &IpcEnvelope,
    local_port: u16,
    expected_token: &str,
) -> bool {
    if !is_trusted_local_origin(sender_uri, local_port) {
        return false;
    }
    if envelope.token.is_empty() || !constant_time_eq(&envelope.token, expected_token) {
        return false;
    }
    true
}

fn arg_str(args: &[Value], idx: usize) -> String {
    match args.get(idx) {
        Some(Value::String(s)) => s.clone(),
        Some(Value::Number(n)) => n.to_string(),
        Some(Value::Bool(b)) => b.to_string(),
        _ => String::new(),
    }
}

fn arg_i64(args: &[Value], idx: usize) -> i64 {
    match args.get(idx) {
        Some(Value::Number(n)) => n
            .as_i64()
            .or_else(|| n.as_f64().map(|f| f as i64))
            .unwrap_or(0),
        Some(Value::String(s)) => s.trim().parse::<i64>().unwrap_or(0),
        _ => 0,
    }
}

fn arg_usize(args: &[Value], idx: usize, default: usize) -> usize {
    let v = arg_i64(args, idx);
    if v <= 0 {
        default
    } else {
        v as usize
    }
}

async fn call_window_op(proxy: &EventLoopProxy<UserEvent>, op: WindowCmd) -> Result<Value, String> {
    let (tx, rx) = oneshot::channel();
    proxy
        .send_event(UserEvent::WindowOp {
            op,
            reply: Some(tx),
        })
        .map_err(|_| "Window loop closed".to_string())?;
    rx.await.map_err(|_| "Window operation cancelled".to_string())
}

pub async fn dispatch_command(svc: Arc<AppServices>, cmd: String, args: Vec<Value>) -> Result<Value, String> {
    let empty_obj = json!({});

    match cmd.as_str() {
        // Internal hooks (top-frame verified)
        "__internal:appLoaded" => {
            svc.app_loaded_flag.store(true, Ordering::SeqCst);
            svc.app_loaded_notify.notify_waiters();
            Ok(json!(true))
        }
        "__internal:evalResult" => {
            let eval_id = arg_i64(&args, 0) as u64;
            let ok = args.get(1).and_then(|v| v.as_bool()).unwrap_or(false);
            let val = args.get(2).cloned().unwrap_or(Value::Null);
            if let Some(tx) = svc.pending_evals.lock().remove(&eval_id) {
                if ok {
                    let _ = tx.send(Ok(val));
                } else {
                    let _ = tx.send(Err(val.as_str().unwrap_or("Eval error").to_string()));
                }
            }
            Ok(json!(true))
        }

        // Data & Catalog API (9)
        "api:getFeed" => svc.api.get_feed(args.first()).await,
        "api:getGenres" => svc.api.get_genres().await,
        "api:queryCatalog" => svc.api.query_catalog(args.first()).await,
        "api:searchQuick" => {
            let q = arg_str(&args, 0);
            let limit = arg_usize(&args, 1, 14);
            let offset = arg_i64(&args, 2).max(0) as usize;
            svc.api.search_quick(&q, limit, offset).await
        }
        "api:getAnimeDetails" => svc.api.get_anime_details(&arg_str(&args, 0)).await,
        "api:getAnimeVideos" => svc.api.get_anime_videos(&arg_str(&args, 0)).await,
        "api:getRecommendations" => {
            let id = arg_str(&args, 0);
            let limit = arg_usize(&args, 1, 18);
            let offset = arg_i64(&args, 2).max(0) as usize;
            svc.api.get_recommendations(&id, limit, offset).await
        }
        "api:getSmartRecommendations" => {
            let ids: Vec<i64> = args
                .first()
                .and_then(|v| v.as_array())
                .map(|arr| {
                    arr.iter()
                        .filter_map(|x| x.as_i64().or_else(|| x.as_str()?.parse().ok()))
                        .collect()
                })
                .unwrap_or_default();
            svc.api.get_smart_recommendations(&ids).await
        }
        "api:getSchedule" => svc.api.get_schedule().await,
        "api:getStackUpdates" => svc.api.get_stack_updates(&svc.session).await,

        // Direct Stream, Skips & GPU (3)
        "stream:resolve" => {
            let payload = args.first().unwrap_or(&empty_obj);
            let raw = svc.extractor.resolve_episode_stream(payload).await?;
            Ok(wrap_resolution_with_proxy(&raw, svc.local_port, &svc.proxy_token))
        }
        "stream:resolveSkips" => {
            let payload = args.first().unwrap_or(&empty_obj);
            let skips = svc.extractor.resolve_episode_skips(payload).await;
            serde_json::to_value(skips).map_err(|e| e.to_string())
        }
        "gpu:getInfo" => Ok(win_os::query_gpu_info(&svc.models_root)),

        // Batch Downloader & OS Explorer (6)
        "download:pickFolder" => {
            if svc
                .folder_dialog_open
                .compare_exchange(false, true, Ordering::SeqCst, Ordering::SeqCst)
                .is_err()
            {
                return Ok(json!({ "canceled": true, "folderPath": "" }));
            }
            let default_dir = {
                let s = svc.session.get_settings().last_download_dir;
                if s.trim().is_empty() {
                    svc.base_dir.clone()
                } else {
                    PathBuf::from(s)
                }
            };
            let (tx, rx) = oneshot::channel();
            std::thread::spawn(move || {
                let mut dlg = rfd::FileDialog::new()
                    .set_title("Выберите папку для скачивания аниме");
                if default_dir.exists() {
                    dlg = dlg.set_directory(&default_dir);
                }
                let picked = dlg.pick_folder();
                let _ = tx.send(picked);
            });
            let picked = rx.await.ok().flatten();
            svc.folder_dialog_open.store(false, Ordering::SeqCst);
            match picked {
                Some(folder) => {
                    let chosen = folder.to_string_lossy().to_string();
                    svc.session.update_settings(&json!({ "lastDownloadDir": chosen }));
                    Ok(json!({ "canceled": false, "folderPath": chosen }))
                }
                None => Ok(json!({ "canceled": true, "folderPath": "" })),
            }
        }
        "download:startAnime" => svc.downloader.start_anime_download(args.first().unwrap_or(&empty_obj)),
        "download:cancel" => Ok(json!(svc.downloader.cancel_job(&arg_str(&args, 0)))),
        "download:clearFinished" => Ok(svc.downloader.clear_finished()),
        "download:getJobs" => Ok(svc.downloader.get_jobs()),
        "os:openPath" => win_os::open_path_safely(&arg_str(&args, 0)).map(|b| json!(b)),

        // Session & Active Stack (10)
        "session:getState" => Ok(svc.session.get_state()),
        "session:updateProgress" => Ok(svc.session.update_progress(args.first().unwrap_or(&empty_obj))),
        "session:addToStack" => Ok(svc.session.add_to_stack(args.first().unwrap_or(&empty_obj))),
        "session:removeFromStack" => Ok(svc.session.remove_from_stack(arg_i64(&args, 0))),
        "session:togglePinStack" => Ok(svc.session.toggle_pin_stack(arg_i64(&args, 0))),
        "session:clearStack" => Ok(svc.session.clear_stack()),
        "session:toggleEpisodeWatched" => {
            let id = arg_i64(&args, 0);
            let ep = arg_str(&args, 1);
            let meta = args.get(2).unwrap_or(&empty_obj);
            Ok(svc.session.toggle_episode_watched(id, &ep, meta))
        }
        "session:recordEpisodeChecked" => {
            let id = arg_i64(&args, 0);
            let ep = arg_str(&args, 1);
            let meta = args.get(2).unwrap_or(&empty_obj);
            Ok(svc.session.record_episode_checked(id, &ep, meta))
        }
        "session:markAllEpisodesWatched" => {
            Ok(svc.session.mark_all_episodes_watched(args.first().unwrap_or(&empty_obj)))
        }
        "session:updateSettings" => {
            let patch = args.first().unwrap_or(&empty_obj);
            let updated = svc.session.update_settings(patch);
            let st = svc.session.get_settings();
            svc.adblock_enabled.store(st.adblock_enabled, Ordering::Relaxed);
            if patch.get("alwaysOnTop").is_some() {
                let _ = svc.event_proxy.send_event(UserEvent::WindowOp {
                    op: WindowCmd::SetAlwaysOnTop(st.always_on_top),
                    reply: None,
                });
            }
            Ok(updated)
        }

        // Watched Collection & Matcher (8)
        "watched:toggle" => Ok(svc.session.toggle_watched_anime(args.first().unwrap_or(&empty_obj))),
        "watched:remove" => Ok(svc.session.remove_watched_anime(arg_i64(&args, 0))),
        "watched:importBulk" => Ok(svc.matcher.enqueue_bulk_text(&arg_str(&args, 0))),
        "watched:retryUnresolved" => {
            let id = arg_str(&args, 0);
            let nq = args.get(1).and_then(|v| v.as_str());
            Ok(svc.matcher.retry_unresolved_item(&id, nq))
        }
        "watched:acceptGuess" => Ok(svc.matcher.accept_unresolved_guess(&arg_str(&args, 0))),
        "watched:removeUnresolved" => Ok(svc.session.remove_unresolved_item(&arg_str(&args, 0), true)),
        "watched:clearUnresolved" => Ok(svc.session.clear_unresolved_watched()),
        "watched:getStatus" => Ok(svc.matcher.get_status()),

        // Fallback no-op for player:command (handled directly in bridge_js.rs)
        "player:command" => Ok(json!({ "ok": false })),

        // Window & Desktop Controls (11)
        "win:minimize" => {
            let _ = svc.event_proxy.send_event(UserEvent::WindowOp {
                op: WindowCmd::Minimize,
                reply: None,
            });
            Ok(Value::Null)
        }
        "win:maximize" => call_window_op(&svc.event_proxy, WindowCmd::MaximizeToggle).await,
        "win:close" => {
            svc.downloader.shutdown_all();
            svc.session.save_now();
            let _ = svc.event_proxy.send_event(UserEvent::WindowOp {
                op: WindowCmd::Close,
                reply: None,
            });
            Ok(Value::Null)
        }
        "win:toggleAlwaysOnTop" => call_window_op(&svc.event_proxy, WindowCmd::ToggleAlwaysOnTop).await,
        "win:toggleFullscreen" => call_window_op(&svc.event_proxy, WindowCmd::ToggleFullscreen).await,
        "win:setFullscreen" => {
            let flag = args.first().and_then(|v| v.as_bool()).unwrap_or(false);
            call_window_op(&svc.event_proxy, WindowCmd::SetFullscreen(flag)).await
        }
        "win:startDrag" => {
            let _ = svc.event_proxy.send_event(UserEvent::WindowOp {
                op: WindowCmd::StartDrag,
                reply: None,
            });
            Ok(json!(true))
        }
        "win:startResize" => {
            let dir = arg_str(&args, 0);
            let _ = svc.event_proxy.send_event(UserEvent::WindowOp {
                op: WindowCmd::StartResize(dir),
                reply: None,
            });
            Ok(json!(true))
        }
        "os:createDesktopShortcut" => {
            let desktop = win_os::resolve_desktop_dir()
                .ok_or_else(|| "Не удалось определить папку Рабочего стола".to_string())?;
            let old_shortcut = desktop.join("YummyOLED.lnk");
            if old_shortcut.exists() {
                let _ = std::fs::remove_file(&old_shortcut);
            }
            let shortcut_path = desktop.join("Yummy.lnk");
            let candidate_root = svc.base_dir.join("YummyAnime.exe");
            let target_exe = if candidate_root.exists() {
                candidate_root
            } else {
                svc.exe_path.clone()
            };
            let work_dir = target_exe
                .parent()
                .map(PathBuf::from)
                .unwrap_or_else(|| svc.base_dir.clone());
            let ok = win_os::create_shortcut_lnk(
                &shortcut_path,
                &target_exe,
                &work_dir,
                &svc.icon_path,
                "Yummy — Anime Desktop Client (old.yummyani.me)",
            )
            .is_ok();
            Ok(json!({
                "ok": ok,
                "shortcutPath": shortcut_path.to_string_lossy(),
            }))
        }
        "os:openExternal" => Ok(json!(win_os::open_external_http_url(&arg_str(&args, 0)))),
        "app:getPortableInfo" => Ok(json!({
            "version": svc.version,
            "isInstalled": svc.is_installed,
            "dataRoot": svc.data_root.to_string_lossy(),
            "modelsRoot": svc.models_root.to_string_lossy(),
            "isPackaged": svc.is_packaged,
            "exePath": svc.exe_path.to_string_lossy(),
        })),

        // Auto-Updater (2)
        "updater:check" => Ok(svc.updater.check_for_updates().await),
        "updater:apply" => {
            let svc_quit = Arc::clone(&svc);
            svc.updater
                .download_and_apply_update(move || {
                    svc_quit.downloader.shutdown_all();
                    svc_quit.session.save_now();
                    let _ = svc_quit.event_proxy.send_event(UserEvent::Quit(0));
                })
                .await
        }

        unknown => Err(format!("Unknown IPC command: {unknown}")),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rejects_subframe_origin_or_wrong_ipc_token() {
        let env_ok = IpcEnvelope {
            id: 1,
            token: "secret123".to_string(),
            cmd: "session:getState".to_string(),
            args: vec![],
        };
        assert!(authorize_ipc_request(
            "http://127.0.0.1:51234/index.html",
            &env_ok,
            51234,
            "secret123"
        ));
        assert!(!authorize_ipc_request(
            "https://kodikplayer.com/serial/123",
            &env_ok,
            51234,
            "secret123"
        ));
        let env_bad_tok = IpcEnvelope {
            id: 1,
            token: "wrong".to_string(),
            cmd: "os:openPath".to_string(),
            args: vec![],
        };
        assert!(!authorize_ipc_request(
            "http://127.0.0.1:51234/index.html",
            &env_bad_tok,
            51234,
            "secret123"
        ));
    }
}
