use crate::extractor::StreamExtractor;
use crate::server::validate_upstream_url;
use crate::session::now_ms;
use parking_lot::Mutex;
use regex::Regex;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::HashMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, OnceLock};
use tokio::io::{AsyncBufReadExt, AsyncReadExt, BufReader};
use tokio::process::Command;
use tokio::sync::Notify;
use windows::Win32::Foundation::{CloseHandle, HANDLE};
use windows::Win32::System::JobObjects::{
    AssignProcessToJobObject, CreateJobObjectW, JobObjectExtendedLimitInformation,
    SetInformationJobObject, JOBOBJECT_EXTENDED_LIMIT_INFORMATION,
    JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
};
use windows::Win32::System::Threading::{
    OpenProcess, TerminateProcess, WaitForSingleObject, PROCESS_SYNCHRONIZE, PROCESS_TERMINATE,
};

const CREATE_NO_WINDOW: u32 = 0x0800_0000;

pub fn sanitize_file_name(name: &str) -> String {
    static RE_BAD: OnceLock<Regex> = OnceLock::new();
    static RE_WS: OnceLock<Regex> = OnceLock::new();
    let bad = RE_BAD.get_or_init(|| Regex::new(r#"[<>:"/\\|?*\x00-\x1F]"#).unwrap());
    let ws = RE_WS.get_or_init(|| Regex::new(r"\s+").unwrap());
    let base = if name.trim().is_empty() { "Anime" } else { name };
    let cleaned = bad.replace_all(base, " ");
    let collapsed = ws.replace_all(cleaned.trim(), " ");
    let truncated: String = collapsed.chars().take(110).collect();
    let trimmed = truncated.trim_matches(|c: char| c.is_whitespace() || c == '.');
    if trimmed.is_empty() {
        "Anime".to_string()
    } else {
        trimmed.to_string()
    }
}

struct WinJobObject(HANDLE);
unsafe impl Send for WinJobObject {}
unsafe impl Sync for WinJobObject {}

impl WinJobObject {
    fn create_kill_on_close() -> Option<Self> {
        unsafe {
            let job = CreateJobObjectW(None, None).ok()?;
            let mut info = JOBOBJECT_EXTENDED_LIMIT_INFORMATION::default();
            info.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
            let ok = SetInformationJobObject(
                job,
                JobObjectExtendedLimitInformation,
                &info as *const _ as *const _,
                std::mem::size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>() as u32,
            );
            if ok.is_err() {
                let _ = CloseHandle(job);
                return None;
            }
            Some(Self(job))
        }
    }

    fn assign(&self, proc_raw_handle: *mut std::ffi::c_void) {
        if !proc_raw_handle.is_null() {
            unsafe {
                let _ = AssignProcessToJobObject(self.0, HANDLE(proc_raw_handle));
            }
        }
    }
}

impl Drop for WinJobObject {
    fn drop(&mut self) {
        unsafe {
            let _ = CloseHandle(self.0);
        }
    }
}

fn force_kill_pid_and_remove_part(pid: Option<u32>, part_file: Option<PathBuf>) {
    if let Some(pid) = pid {
        unsafe {
            if let Ok(h) = OpenProcess(PROCESS_TERMINATE | PROCESS_SYNCHRONIZE, false, pid) {
                let _ = TerminateProcess(h, 1);
                let _ = WaitForSingleObject(h, 2500);
                let _ = CloseHandle(h);
            }
        }
    }
    if let Some(part) = part_file {
        let _ = fs::remove_file(part);
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct DownloadJob {
    pub id: String,
    #[serde(rename = "animeId")]
    pub anime_id: Value,
    pub title: String,
    pub poster: String,
    pub dubbing: String,
    pub quality: String,
    #[serde(rename = "outputDir")]
    pub output_dir: String,
    pub status: String,
    #[serde(rename = "totalEpisodes")]
    pub total_episodes: usize,
    #[serde(rename = "completedEpisodes")]
    pub completed_episodes: usize,
    #[serde(rename = "currentEpisode")]
    pub current_episode: String,
    #[serde(rename = "currentEpisodePercent")]
    pub current_episode_percent: u32,
    #[serde(rename = "overallPercent")]
    pub overall_percent: u32,
    pub error: Option<String>,
    #[serde(rename = "createdAt")]
    pub created_at: u64,
}

struct ActiveJobControl {
    cancelled: AtomicBool,
    cancel_notify: Notify,
    active_state: Mutex<(Option<u32>, Option<PathBuf>)>, // (ffmpeg_pid, part_file)
}

impl ActiveJobControl {
    fn trigger_cancel(&self) {
        self.cancelled.store(true, Ordering::SeqCst);
        self.cancel_notify.notify_one();
    }

    fn is_cancelled(&self) -> bool {
        self.cancelled.load(Ordering::Acquire)
    }
}

pub struct DownloadManager {
    ffmpeg_path: PathBuf,
    extractor: Arc<StreamExtractor>,
    on_update: Arc<dyn Fn(Value) + Send + Sync>,
    jobs: Mutex<Vec<DownloadJob>>,
    controls: Mutex<HashMap<String, Arc<ActiveJobControl>>>,
    job_object: Option<WinJobObject>,
}

impl DownloadManager {
    pub fn new(
        ffmpeg_path: PathBuf,
        extractor: Arc<StreamExtractor>,
        on_update: impl Fn(Value) + Send + Sync + 'static,
    ) -> Arc<Self> {
        Arc::new(Self {
            ffmpeg_path,
            extractor,
            on_update: Arc::new(on_update),
            jobs: Mutex::new(Vec::new()),
            controls: Mutex::new(HashMap::new()),
            job_object: WinJobObject::create_kill_on_close(),
        })
    }

    pub fn get_jobs(&self) -> Value {
        let guard = self.jobs.lock();
        serde_json::to_value(&*guard).unwrap_or_else(|_| json!([]))
    }

    fn emit(&self) {
        (self.on_update)(self.get_jobs());
    }

    pub fn start_anime_download(self: &Arc<Self>, payload: &Value) -> Result<Value, String> {
        let target_dir = payload
            .get("targetDir")
            .and_then(|v| v.as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .ok_or_else(|| "Не выбрана папка для сохранения".to_string())?;
        let episodes = payload
            .get("episodes")
            .and_then(|v| v.as_array())
            .filter(|a| !a.is_empty())
            .cloned()
            .ok_or_else(|| "Нет доступных серий для скачивания".to_string())?;
        let all_videos = payload
            .get("allVideos")
            .and_then(|v| v.as_array())
            .cloned()
            .unwrap_or_default();

        let title = payload
            .get("title")
            .and_then(|v| v.as_str())
            .unwrap_or("Anime")
            .to_string();
        let dubbing = payload
            .get("dubbing")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_string();
        let quality = payload
            .get("quality")
            .and_then(|v| v.as_str())
            .filter(|s| !s.is_empty())
            .unwrap_or("best")
            .to_string();

        static RE_DUB_PREFIX: OnceLock<Regex> = OnceLock::new();
        let clean_dub = RE_DUB_PREFIX
            .get_or_init(|| Regex::new(r"(?i)^озвучка\s+").unwrap())
            .replace(&dubbing, "")
            .to_string();
        let folder_raw = if clean_dub.trim().is_empty() {
            title.clone()
        } else {
            format!("{title} [{}]", clean_dub.trim())
        };
        let output_dir = Path::new(target_dir).join(sanitize_file_name(&folder_raw));
        fs::create_dir_all(&output_dir)
            .map_err(|e| format!("Не удалось создать папку сохранения: {e}"))?;

        let now = now_ms();
        let mut rnd = [0u8; 4];
        getrandom::getrandom(&mut rnd).expect("CSPRNG failure");
        let job_id = format!("dl_{now}_{:08x}", u32::from_le_bytes(rnd));
        let first_ep = episodes
            .first()
            .and_then(|e| e.get("number"))
            .map(ep_val_to_str)
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| "1".to_string());

        let job = DownloadJob {
            id: job_id.clone(),
            anime_id: payload.get("animeId").cloned().unwrap_or(Value::Null),
            title,
            poster: payload
                .get("poster")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .to_string(),
            dubbing,
            quality,
            output_dir: output_dir.to_string_lossy().to_string(),
            status: "running".to_string(),
            total_episodes: episodes.len(),
            completed_episodes: 0,
            current_episode: first_ep,
            current_episode_percent: 0,
            overall_percent: 0,
            error: None,
            created_at: now,
        };

        let ctrl = Arc::new(ActiveJobControl {
            cancelled: AtomicBool::new(false),
            cancel_notify: Notify::new(),
            active_state: Mutex::new((None, None)),
        });
        self.controls
            .lock()
            .insert(job_id.clone(), Arc::clone(&ctrl));
        self.jobs.lock().insert(0, job.clone());
        self.emit();

        let mgr = Arc::clone(self);
        tokio::spawn(async move {
            if let Err(err) = mgr.run_job(&job_id, &episodes, &all_videos, &ctrl).await {
                let mut should_emit = false;
                {
                    let mut guard = mgr.jobs.lock();
                    if let Some(j) = guard.iter_mut().find(|x| x.id == job_id) {
                        if j.status != "cancelled" && !ctrl.is_cancelled() {
                            j.status = "error".to_string();
                            j.error = Some(err);
                            should_emit = true;
                        }
                    }
                }
                if should_emit {
                    mgr.emit();
                }
            }
            mgr.controls.lock().remove(&job_id);
        });

        Ok(serde_json::to_value(&job).unwrap_or_else(|_| json!({})))
    }

    pub fn cancel_job(&self, job_id: &str) -> bool {
        let found = {
            let mut guard = self.jobs.lock();
            if let Some(j) = guard.iter_mut().find(|x| x.id == job_id) {
                j.status = "cancelled".to_string();
                true
            } else {
                false
            }
        };
        if !found {
            return false;
        }
        if let Some(ctrl) = self.controls.lock().get(job_id).cloned() {
            ctrl.trigger_cancel();
        }
        self.emit();
        true
    }

    pub fn clear_finished(&self) -> Value {
        {
            let mut guard = self.jobs.lock();
            guard.retain(|j| j.status == "running");
        }
        self.emit();
        self.get_jobs()
    }

    /// Terminates all active `ffmpeg.exe` processes synchronously, waits for handles to release,
    /// and deletes partial `.part.mp4` files so app shutdown or auto-update never leaves locked files.
    pub fn shutdown_all(&self) {
        {
            let mut guard = self.jobs.lock();
            for j in guard.iter_mut() {
                if j.status == "running" {
                    j.status = "cancelled".to_string();
                }
            }
        }
        let active_ctrls: Vec<Arc<ActiveJobControl>> =
            self.controls.lock().drain().map(|(_, c)| c).collect();
        for ctrl in active_ctrls {
            ctrl.trigger_cancel();
            let (pid, part) = {
                let mut g = ctrl.active_state.lock();
                (g.0.take(), g.1.take())
            };
            force_kill_pid_and_remove_part(pid, part);
        }
    }

    async fn run_job(
        &self,
        job_id: &str,
        episodes: &[Value],
        all_videos: &[Value],
        ctrl: &Arc<ActiveJobControl>,
    ) -> Result<(), String> {
        let total = episodes.len();
        let pad_len = total.to_string().len().max(2);
        let (safe_title, out_dir, quality) = {
            let guard = self.jobs.lock();
            let j = guard
                .iter()
                .find(|x| x.id == job_id)
                .ok_or_else(|| "Job disappeared".to_string())?;
            (
                sanitize_file_name(&j.title),
                PathBuf::from(&j.output_dir),
                j.quality.clone(),
            )
        };

        for (i, ep_item) in episodes.iter().enumerate() {
            if ctrl.is_cancelled() {
                return Ok(());
            }

            let ep_str = ep_item
                .get("number")
                .map(ep_val_to_str)
                .filter(|s| !s.is_empty())
                .unwrap_or_else(|| (i + 1).to_string());
            let padded_ep = if ep_str.chars().all(|c| c.is_ascii_digit()) {
                format!("{:0>width$}", ep_str, width = pad_len)
            } else {
                sanitize_file_name(&ep_str)
            };

            let final_file = out_dir.join(format!("{padded_ep} - {safe_title} (Серия {ep_str}).mp4"));
            let part_file = PathBuf::from(format!("{}.part.mp4", final_file.display()));

            {
                let mut guard = self.jobs.lock();
                if let Some(j) = guard.iter_mut().find(|x| x.id == job_id) {
                    j.current_episode = ep_str.clone();
                    j.current_episode_percent = 0;
                    j.overall_percent = ((i as f64 / total as f64) * 100.0).round() as u32;
                }
            }
            self.emit();

            if let Ok(meta) = fs::metadata(&final_file) {
                if meta.len() > 1024 * 1024 {
                    {
                        let mut guard = self.jobs.lock();
                        if let Some(j) = guard.iter_mut().find(|x| x.id == job_id) {
                            j.completed_episodes = i + 1;
                            j.current_episode_percent = 100;
                            j.overall_percent =
                                (((i + 1) as f64 / total as f64) * 100.0).round() as u32;
                        }
                    }
                    self.emit();
                    continue;
                }
            }

            let resolve_payload = json!({
                "videoObj": ep_item.get("videoObj").cloned().unwrap_or(Value::Null),
                "allVideos": all_videos,
                "preferredQuality": quality,
            });
            let resolve_fut = self.extractor.resolve_episode_stream(&resolve_payload);

            let stream_info = tokio::select! {
                _ = ctrl.cancel_notify.notified() => return Ok(()),
                r = resolve_fut => r?,
            };

            if ctrl.is_cancelled() {
                return Ok(());
            }

            let duration_sec = ep_item
                .get("duration")
                .or_else(|| ep_item.get("videoObj").and_then(|v| v.get("duration")))
                .and_then(|v| v.as_f64().or_else(|| v.as_str()?.parse().ok()))
                .filter(|&d| d >= 1.0)
                .unwrap_or(1420.0);

            let raw_stream_url = if !stream_info.chosen_url.is_empty() {
                stream_info.chosen_url
            } else {
                stream_info.best_url
            };

            validate_upstream_url(&raw_stream_url)
                .map_err(|e| format!("Заблокирован небезопасный URL видеопотока: {e}"))?;

            self.download_with_ffmpeg(
                job_id,
                i,
                total,
                &raw_stream_url,
                &stream_info.referer,
                duration_sec,
                &part_file,
                &final_file,
                ctrl,
            )
            .await?;

            if ctrl.is_cancelled() {
                let _ = fs::remove_file(&part_file);
                return Ok(());
            }

            {
                let mut guard = self.jobs.lock();
                if let Some(j) = guard.iter_mut().find(|x| x.id == job_id) {
                    j.completed_episodes = i + 1;
                    j.current_episode_percent = 100;
                    j.overall_percent = (((i + 1) as f64 / total as f64) * 100.0).round() as u32;
                }
            }
            self.emit();
        }

        let mut finished = false;
        {
            let mut guard = self.jobs.lock();
            if let Some(j) = guard.iter_mut().find(|x| x.id == job_id) {
                if j.status == "running" && !ctrl.is_cancelled() {
                    j.status = "completed".to_string();
                    j.overall_percent = 100;
                    j.current_episode_percent = 100;
                    finished = true;
                }
            }
        }
        if finished {
            self.emit();
        }
        Ok(())
    }

    #[allow(clippy::too_many_arguments)]
    async fn download_with_ffmpeg(
        &self,
        job_id: &str,
        ep_index: usize,
        total_episodes: usize,
        stream_url: &str,
        referer: &str,
        duration_sec: f64,
        part_file: &Path,
        final_file: &Path,
        ctrl: &Arc<ActiveJobControl>,
    ) -> Result<(), String> {
        if !self.ffmpeg_path.exists() {
            return Err("Локальный модуль models/bin/ffmpeg.exe не найден".to_string());
        }
        if ctrl.is_cancelled() {
            return Ok(());
        }
        let _ = fs::remove_file(part_file);

        let clean_ref: String = referer.chars().filter(|c| *c != '\r' && *c != '\n').collect();
        let eff_ref = if clean_ref.is_empty() {
            "https://kodikplayer.com/"
        } else {
            clean_ref.as_str()
        };
        let headers_arg = format!(
            "Referer: {eff_ref}\r\nUser-Agent: Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/134.0.0.0\r\n"
        );

        let mut child = Command::new(&self.ffmpeg_path)
            .args([
                "-y",
                "-loglevel",
                "error",
                "-rw_timeout",
                "15000000",
                "-protocol_whitelist",
                "file,http,https,tcp,tls,crypto",
                "-headers",
                &headers_arg,
                "-i",
                stream_url,
                "-c",
                "copy",
                "-bsf:a",
                "aac_adtstoasc",
                "-movflags",
                "+faststart",
                "-progress",
                "pipe:1",
            ])
            .arg(part_file)
            .creation_flags(CREATE_NO_WINDOW)
            .stdout(std::process::Stdio::piped())
            .stderr(std::process::Stdio::piped())
            .kill_on_drop(true)
            .spawn()
            .map_err(|e| format!("Не удалось запустить ffmpeg.exe: {e}"))?;

        if let (Some(job_obj), Some(raw_h)) = (&self.job_object, child.raw_handle()) {
            job_obj.assign(raw_h);
        }
        *ctrl.active_state.lock() = (child.id(), Some(part_file.to_path_buf()));

        // Re-check cancellation right after spawning so no cancel signal is ever missed
        if ctrl.is_cancelled() {
            let _ = child.kill().await;
            let _ = child.wait().await;
            *ctrl.active_state.lock() = (None, None);
            let _ = fs::remove_file(part_file);
            return Ok(());
        }

        let mut stdout_lines = child.stdout.take().map(|s| BufReader::new(s).lines());
        let mut stderr_pipe = child.stderr.take();
        let stderr_task = tokio::spawn(async move {
            let mut buf = Vec::new();
            if let Some(mut s) = stderr_pipe.take() {
                let _ = s.read_to_end(&mut buf).await;
            }
            let text = String::from_utf8_lossy(&buf);
            text.chars()
                .rev()
                .take(600)
                .collect::<String>()
                .chars()
                .rev()
                .collect::<String>()
        });

        let mut last_emit = 0u64;
        loop {
            if ctrl.is_cancelled() {
                let _ = child.kill().await;
                let _ = child.wait().await;
                *ctrl.active_state.lock() = (None, None);
                let _ = fs::remove_file(part_file);
                return Ok(());
            }

            tokio::select! {
                _ = ctrl.cancel_notify.notified() => {
                    let _ = child.kill().await;
                    let _ = child.wait().await;
                    *ctrl.active_state.lock() = (None, None);
                    let _ = fs::remove_file(part_file);
                    return Ok(());
                }
                line_opt = async {
                    match &mut stdout_lines {
                        Some(lines) => lines.next_line().await.ok().flatten(),
                        None => None,
                    }
                }, if stdout_lines.is_some() => {
                    match line_opt {
                        Some(line) => {
                            if let Some(us_str) = line.strip_prefix("out_time_us=").or_else(|| line.strip_prefix("out_time_ms=")) {
                                if let Ok(us) = us_str.trim().parse::<f64>() {
                                    let out_sec = us / 1_000_000.0;
                                    let pct = ((out_sec / duration_sec) * 100.0).round().clamp(0.0, 99.0) as u32;
                                    let overall = (((ep_index as f64 + pct as f64 / 100.0) / total_episodes as f64) * 100.0)
                                        .round()
                                        .clamp(0.0, 99.0) as u32;
                                    {
                                        let mut guard = self.jobs.lock();
                                        if let Some(j) = guard.iter_mut().find(|x| x.id == job_id) {
                                            j.current_episode_percent = pct;
                                            j.overall_percent = overall;
                                        }
                                    }
                                    let now = now_ms();
                                    if now.saturating_sub(last_emit) > 350 {
                                        last_emit = now;
                                        self.emit();
                                    }
                                }
                            }
                        }
                        None => {
                            stdout_lines = None;
                        }
                    }
                }
                status_res = child.wait(), if stdout_lines.is_none() => {
                    *ctrl.active_state.lock() = (None, None);
                    if ctrl.is_cancelled() {
                        let _ = fs::remove_file(part_file);
                        return Ok(());
                    }
                    let status = status_res.map_err(|e| format!("FFmpeg wait error: {e}"))?;
                    let stderr_tail = stderr_task.await.unwrap_or_default();
                    if status.success() && part_file.exists() {
                        let _ = fs::remove_file(final_file);
                        fs::rename(part_file, final_file)
                            .map_err(|e| format!("Не удалось сохранить MP4 файл: {e}"))?;
                        return Ok(());
                    }
                    let _ = fs::remove_file(part_file);
                    return Err(format!(
                        "FFmpeg завершился с кодом {:?}: {}",
                        status.code(),
                        if stderr_tail.trim().is_empty() { "ошибка видеопотока" } else { stderr_tail.trim() }
                    ));
                }
            }
        }
    }
}

fn ep_val_to_str(v: &Value) -> String {
    match v {
        Value::String(s) => s.clone(),
        Value::Number(n) => n.to_string(),
        _ => String::new(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sanitizes_trailing_dots_and_punctuation_only_names() {
        assert_eq!(sanitize_file_name("Твоё имя."), "Твоё имя");
        assert_eq!(sanitize_file_name("Аниме..."), "Аниме");
        assert_eq!(sanitize_file_name("???"), "Anime");
    }
}
