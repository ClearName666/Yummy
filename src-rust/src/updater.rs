use crate::session::now_ms;
use futures_util::StreamExt;
use parking_lot::Mutex;
use reqwest::Client;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::cmp::Ordering as CmpOrdering;
use std::fs;
use std::io::{Read, Write};
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::Duration;
use windows::core::{HSTRING, PCWSTR};
use windows::Win32::Foundation::HWND;
use windows::Win32::UI::Shell::ShellExecuteW;
use windows::Win32::UI::WindowsAndMessaging::SW_SHOWNORMAL;

const GITHUB_OWNER: &str = "ClearName666";
const GITHUB_REPO: &str = "Yummy";
const RELEASES_LIST_API: &str = "https://api.github.com/repos/ClearName666/Yummy/releases?per_page=8";
const RELEASES_LATEST_API: &str = "https://api.github.com/repos/ClearName666/Yummy/releases/latest";
pub const REPO_URL: &str = "https://github.com/ClearName666/Yummy";

pub fn parse_semver_parts(ver_str: &str) -> (Vec<u32>, Option<String>) {
    let trimmed = ver_str
        .trim()
        .trim_start_matches(['v', 'V'])
        .split('+')
        .next()
        .unwrap_or("0.0.0");
    let (core_raw, pre_raw) = match trimmed.split_once('-') {
        Some((c, p)) if !p.trim().is_empty() => (c, Some(p.trim().to_string())),
        _ => (trimmed, None),
    };
    let core = core_raw
        .split('.')
        .map(|x| x.parse::<u32>().unwrap_or(0))
        .collect();
    (core, pre_raw)
}

pub fn parse_version_parts(ver_str: &str) -> Vec<u32> {
    parse_semver_parts(ver_str).0
}

pub fn compare_semver(a: &str, b: &str) -> CmpOrdering {
    let (pa, pre_a) = parse_semver_parts(a);
    let (pb, pre_b) = parse_semver_parts(b);
    let len = pa.len().max(pb.len()).max(3);
    for i in 0..len {
        let va = pa.get(i).copied().unwrap_or(0);
        let vb = pb.get(i).copied().unwrap_or(0);
        match va.cmp(&vb) {
            CmpOrdering::Equal => continue,
            non_eq => return non_eq,
        }
    }
    match (pre_a.as_deref(), pre_b.as_deref()) {
        (None, None) => CmpOrdering::Equal,
        (None, Some(_)) => CmpOrdering::Greater,
        (Some(_), None) => CmpOrdering::Less,
        (Some(sa), Some(sb)) => {
            let ta: Vec<&str> = sa.split(['.', '-']).filter(|s| !s.is_empty()).collect();
            let tb: Vec<&str> = sb.split(['.', '-']).filter(|s| !s.is_empty()).collect();
            let max_t = ta.len().max(tb.len());
            for i in 0..max_t {
                match (ta.get(i), tb.get(i)) {
                    (None, None) => return CmpOrdering::Equal,
                    (None, Some(_)) => return CmpOrdering::Less,
                    (Some(_), None) => return CmpOrdering::Greater,
                    (Some(xa), Some(xb)) => {
                        let ord = match (xa.parse::<u64>(), xb.parse::<u64>()) {
                            (Ok(na), Ok(nb)) => na.cmp(&nb),
                            _ => xa.to_ascii_lowercase().cmp(&xb.to_ascii_lowercase()),
                        };
                        if ord != CmpOrdering::Equal {
                            return ord;
                        }
                    }
                }
            }
            CmpOrdering::Equal
        }
    }
}

pub fn select_setup_asset(assets: &[Value]) -> Option<&Value> {
    let is_exe_not_uninstall = |name: &str| {
        let lower = name.to_ascii_lowercase();
        lower.ends_with(".exe") && !lower.contains("uninstall")
    };
    assets
        .iter()
        .find(|a| {
            a.get("name")
                .and_then(|v| v.as_str())
                .map(|n| is_exe_not_uninstall(n) && n.to_ascii_lowercase().contains("setup"))
                .unwrap_or(false)
        })
        .or_else(|| {
            assets.iter().find(|a| {
                a.get("name")
                    .and_then(|v| v.as_str())
                    .map(is_exe_not_uninstall)
                    .unwrap_or(false)
            })
        })
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct UpdateCheckResult {
    pub checked: bool,
    #[serde(rename = "updateAvailable")]
    pub update_available: bool,
    #[serde(rename = "currentVersion")]
    pub current_version: String,
    #[serde(rename = "latestVersion")]
    pub latest_version: String,
    #[serde(rename = "releaseName", skip_serializing_if = "Option::is_none")]
    pub release_name: Option<String>,
    #[serde(rename = "releaseNotes", skip_serializing_if = "Option::is_none")]
    pub release_notes: Option<String>,
    #[serde(rename = "releaseUrl", skip_serializing_if = "Option::is_none")]
    pub release_url: Option<String>,
    #[serde(rename = "repoUrl")]
    pub repo_url: String,
    #[serde(rename = "downloadUrl", skip_serializing_if = "Option::is_none")]
    pub download_url: Option<String>,
    #[serde(rename = "assetName", skip_serializing_if = "Option::is_none")]
    pub asset_name: Option<String>,
    #[serde(rename = "assetSize", skip_serializing_if = "Option::is_none")]
    pub asset_size: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

pub struct UpdaterService {
    current_version: String,
    temp_dir: PathBuf,
    install_dir: PathBuf,
    is_installed: bool,
    is_packaged: bool,
    client: Client,
    on_status: Arc<dyn Fn(Value) + Send + Sync>,
    latest_info: Mutex<Option<UpdateCheckResult>>,
    downloading: AtomicBool,
}

impl UpdaterService {
    pub fn new(
        current_version: String,
        temp_dir: PathBuf,
        install_dir: PathBuf,
        is_installed: bool,
        is_packaged: bool,
        on_status: impl Fn(Value) + Send + Sync + 'static,
    ) -> Arc<Self> {
        let client = Client::builder()
            .connect_timeout(Duration::from_secs(7))
            .timeout(Duration::from_secs(12))
            .build()
            .expect("updater reqwest client");
        Arc::new(Self {
            current_version,
            temp_dir,
            install_dir,
            is_installed,
            is_packaged,
            client,
            on_status: Arc::new(on_status),
            latest_info: Mutex::new(None),
            downloading: AtomicBool::new(false),
        })
    }

    fn emit(&self, payload: Value) {
        (self.on_status)(payload);
    }

    pub async fn check_for_updates(&self) -> Value {
        let ua = format!("Yummy-Updater/{}", self.current_version);
        let mut chosen_release: Option<Value> = None;

        if let Ok(list_resp) = self
            .client
            .get(RELEASES_LIST_API)
            .header("Accept", "application/vnd.github+json")
            .header("User-Agent", &ua)
            .send()
            .await
        {
            if list_resp.status().is_success() {
                if let Ok(Value::Array(items)) = list_resp.json::<Value>().await {
                    let mut best: Option<(String, Value)> = None;
                    for rel in items {
                        if rel.get("draft").and_then(|v| v.as_bool()).unwrap_or(false) {
                            continue;
                        }
                        let Some(assets) = rel.get("assets").and_then(|v| v.as_array()) else {
                            continue;
                        };
                        if select_setup_asset(assets).is_none() {
                            continue;
                        }
                        let tag = rel
                            .get("tag_name")
                            .and_then(|v| v.as_str())
                            .unwrap_or("")
                            .trim_start_matches(['v', 'V'])
                            .to_string();
                        if tag.is_empty() {
                            continue;
                        }
                        let replace = match &best {
                            None => true,
                            Some((cur_tag, _)) => {
                                compare_semver(&tag, cur_tag) == CmpOrdering::Greater
                            }
                        };
                        if replace {
                            best = Some((tag, rel));
                        }
                    }
                    chosen_release = best.map(|(_, r)| r);
                }
            }
        }

        let release = if let Some(rel) = chosen_release {
            rel
        } else {
            let resp = match self
                .client
                .get(RELEASES_LATEST_API)
                .header("Accept", "application/vnd.github+json")
                .header("User-Agent", &ua)
                .send()
                .await
            {
                Ok(r) => r,
                Err(err) => {
                    return json!({
                        "checked": false,
                        "updateAvailable": false,
                        "currentVersion": self.current_version,
                        "latestVersion": self.current_version,
                        "repoUrl": REPO_URL,
                        "error": err.to_string(),
                    });
                }
            };

            if !resp.status().is_success() {
                return json!({
                    "checked": true,
                    "updateAvailable": false,
                    "currentVersion": self.current_version,
                    "latestVersion": self.current_version,
                    "repoUrl": REPO_URL,
                });
            }

            let Ok(rel) = resp.json::<Value>().await else {
                return json!({
                    "checked": false,
                    "updateAvailable": false,
                    "currentVersion": self.current_version,
                    "latestVersion": self.current_version,
                    "repoUrl": REPO_URL,
                    "error": "Invalid GitHub release JSON",
                });
            };
            rel
        };

        let latest_version = release
            .get("tag_name")
            .and_then(|v| v.as_str())
            .unwrap_or(&self.current_version)
            .trim_start_matches(['v', 'V'])
            .to_string();
        let empty_assets = Vec::new();
        let assets = release
            .get("assets")
            .and_then(|v| v.as_array())
            .unwrap_or(&empty_assets);
        let setup_asset = select_setup_asset(assets);
        let download_url = setup_asset
            .and_then(|a| a.get("browser_download_url"))
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_string();
        let asset_name = setup_asset
            .and_then(|a| a.get("name"))
            .and_then(|v| v.as_str())
            .map(str::to_string)
            .unwrap_or_else(|| format!("Yummy-Setup-{latest_version}.exe"));
        let asset_size = setup_asset
            .and_then(|a| a.get("size"))
            .and_then(|v| v.as_u64())
            .unwrap_or(0);

        let is_newer = compare_semver(&latest_version, &self.current_version) == CmpOrdering::Greater;
        let info = UpdateCheckResult {
            checked: true,
            update_available: is_newer && !download_url.is_empty(),
            current_version: self.current_version.clone(),
            latest_version: latest_version.clone(),
            release_name: Some(
                release
                    .get("name")
                    .and_then(|v| v.as_str())
                    .filter(|s| !s.is_empty())
                    .map(str::to_string)
                    .unwrap_or_else(|| format!("v{latest_version}")),
            ),
            release_notes: Some(
                release
                    .get("body")
                    .and_then(|v| v.as_str())
                    .unwrap_or("")
                    .to_string(),
            ),
            release_url: Some(
                release
                    .get("html_url")
                    .and_then(|v| v.as_str())
                    .unwrap_or(REPO_URL)
                    .to_string(),
            ),
            repo_url: format!("https://github.com/{GITHUB_OWNER}/{GITHUB_REPO}"),
            download_url: Some(download_url),
            asset_name: Some(asset_name),
            asset_size: Some(asset_size),
            error: None,
        };

        *self.latest_info.lock() = Some(info.clone());
        let mut status_ev = serde_json::to_value(&info).unwrap_or_else(|_| json!({}));
        if let Some(obj) = status_ev.as_object_mut() {
            obj.insert("stage".to_string(), json!("checked"));
        }
        self.emit(status_ev);
        serde_json::to_value(&info).unwrap_or_else(|_| json!({}))
    }

    pub async fn download_and_apply_update<F>(&self, on_ready_to_quit: F) -> Result<Value, String>
    where
        F: FnOnce() + Send + 'static,
    {
        if self
            .downloading
            .compare_exchange(false, true, Ordering::SeqCst, Ordering::SeqCst)
            .is_err()
        {
            return Ok(json!({ "ok": false, "message": "Загрузка обновления уже выполняется" }));
        }

        let result = self.download_and_apply_inner(on_ready_to_quit).await;
        self.downloading.store(false, Ordering::SeqCst);
        if let Err(ref e) = result {
            self.emit(json!({ "stage": "error", "error": e }));
        }
        result
    }

    async fn download_and_apply_inner<F>(&self, on_ready_to_quit: F) -> Result<Value, String>
    where
        F: FnOnce() + Send + 'static,
    {
        let has_url = self
            .latest_info
            .lock()
            .as_ref()
            .and_then(|i| i.download_url.as_ref())
            .map(|u| !u.is_empty())
            .unwrap_or(false);
        if !has_url {
            let _ = self.check_for_updates().await;
        }

        let info = self
            .latest_info
            .lock()
            .clone()
            .ok_or_else(|| "Установочный файл обновления в релизе GitHub не найден".to_string())?;
        let dl_url = info
            .download_url
            .filter(|u| !u.is_empty())
            .ok_or_else(|| "Установочный файл обновления в релизе GitHub не найден".to_string())?;

        fs::create_dir_all(&self.temp_dir)
            .map_err(|e| format!("Не удалось создать временную папку обновления: {e}"))?;

        let raw_asset = info
            .asset_name
            .unwrap_or_else(|| "Yummy-Setup.exe".to_string());
        let safe_name: String = raw_asset
            .chars()
            .map(|c| {
                if c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '-') {
                    c
                } else {
                    '_'
                }
            })
            .collect();
        let dest_exe = self.temp_dir.join(&safe_name);
        let part_exe = self.temp_dir.join(format!("{safe_name}.part"));

        self.emit(json!({
            "stage": "downloading",
            "percent": 0,
            "latestVersion": info.latest_version,
        }));

        let dl_client = Client::builder()
            .connect_timeout(Duration::from_secs(10))
            .read_timeout(Duration::from_secs(30))
            .build()
            .map_err(|e| e.to_string())?;
        let resp = dl_client
            .get(&dl_url)
            .header("User-Agent", format!("Yummy-Updater/{}", self.current_version))
            .send()
            .await
            .map_err(|e| format!("Ошибка скачивания обновления: {e}"))?;

        if !resp.status().is_success() {
            return Err(format!("Ошибка скачивания обновления: HTTP {}", resp.status()));
        }

        let total_bytes = resp
            .content_length()
            .or(info.asset_size)
            .unwrap_or(0);
        let mut downloaded = 0u64;
        let mut last_emit_ts = 0u64;

        {
            let mut file = fs::File::create(&part_exe)
                .map_err(|e| format!("Не удалось создать файл обновления: {e}"))?;
            let mut stream = resp.bytes_stream();
            while let Some(chunk_res) = stream.next().await {
                let chunk = chunk_res.map_err(|e| format!("Обрыв загрузки обновления: {e}"))?;
                file.write_all(&chunk)
                    .map_err(|e| format!("Ошибка записи обновления: {e}"))?;
                downloaded += chunk.len() as u64;
                let now = now_ms();
                if now.saturating_sub(last_emit_ts) > 180 {
                    last_emit_ts = now;
                    let pct = if total_bytes > 0 {
                        (((downloaded as f64 / total_bytes as f64) * 100.0).round() as u32).min(99)
                    } else {
                        50
                    };
                    self.emit(json!({
                        "stage": "downloading",
                        "percent": pct,
                        "downloadedBytes": downloaded,
                        "totalBytes": total_bytes,
                        "latestVersion": info.latest_version,
                    }));
                }
            }
            file.flush().map_err(|e| e.to_string())?;
        }

        if let Some(expected_size) = info.asset_size.filter(|&s| s > 0) {
            if downloaded != expected_size {
                let _ = fs::remove_file(&part_exe);
                return Err(format!(
                    "Размер скачанного обновления ({downloaded} байт) не совпадает с релизом ({expected_size} байт)"
                ));
            }
        }

        // Verify Windows MZ PE header
        {
            let mut f = fs::File::open(&part_exe).map_err(|e| e.to_string())?;
            let mut hdr = [0u8; 2];
            f.read_exact(&mut hdr).map_err(|_| {
                "Скачанный файл повреждён или пуст".to_string()
            })?;
            if hdr != [0x4D, 0x5A] {
                let _ = fs::remove_file(&part_exe);
                return Err(
                    "Скачанный файл не является корректным исполняемым файлом Windows (.exe)"
                        .to_string(),
                );
            }
        }

        let _ = fs::remove_file(&dest_exe);
        fs::rename(&part_exe, &dest_exe)
            .map_err(|e| format!("Не удалось подготовить установщик: {e}"))?;

        self.emit(json!({
            "stage": "installing",
            "percent": 100,
            "latestVersion": info.latest_version,
        }));

        let pid = std::process::id();
        let mut arg_parts = vec![
            "/S".to_string(),
            "/UPDATE".to_string(),
            "/RELAUNCH".to_string(),
            format!("/PID={pid}"),
        ];
        if !self.is_installed {
            arg_parts.push("/PORTABLE".to_string());
        }
        if self.is_packaged && !self.install_dir.as_os_str().is_empty() {
            let dir_s = self.install_dir.display().to_string();
            if dir_s.contains(' ') {
                arg_parts.push(format!("\"/D={dir_s}\""));
            } else {
                arg_parts.push(format!("/D={dir_s}"));
            }
        }
        let args_str = arg_parts.join(" ");
        let work_dir = dest_exe
            .parent()
            .map(|p| p.as_os_str().to_os_string())
            .unwrap_or_default();

        let h_verb = HSTRING::from("open");
        let h_file = HSTRING::from(dest_exe.as_os_str());
        let h_args = HSTRING::from(args_str);
        let h_dir = HSTRING::from(work_dir);

        let res = unsafe {
            ShellExecuteW(
                HWND::default(),
                PCWSTR(h_verb.as_ptr()),
                PCWSTR(h_file.as_ptr()),
                PCWSTR(h_args.as_ptr()),
                PCWSTR(h_dir.as_ptr()),
                SW_SHOWNORMAL,
            )
        };
        if (res.0 as isize) <= 32 {
            return Err(format!(
                "Не удалось запустить установщик обновления (ShellExecuteW: {})",
                res.0 as isize
            ));
        }

        tokio::spawn(async move {
            tokio::time::sleep(Duration::from_millis(350)).await;
            on_ready_to_quit();
        });

        Ok(json!({ "ok": true }))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn compares_semver_and_strictly_selects_setup_exe_over_uninstall_exe() {
        assert_eq!(compare_semver("2.0.0", "1.1.1"), CmpOrdering::Greater);
        assert_eq!(compare_semver("v1.1.1", "1.1.1"), CmpOrdering::Equal);
        assert_eq!(compare_semver("1.0.9", "1.1.0"), CmpOrdering::Less);
        assert_eq!(compare_semver("2.1.0-beta.1", "2.0.0"), CmpOrdering::Greater);
        assert_eq!(compare_semver("2.1.0-beta.2", "2.1.0-beta.1"), CmpOrdering::Greater);
        assert_eq!(compare_semver("2.1.0-beta.10", "2.1.0-beta.2"), CmpOrdering::Greater);
        assert_eq!(compare_semver("2.1.0", "2.1.0-beta.9"), CmpOrdering::Greater);

        let assets = vec![
            json!({ "name": "Uninstall-YummyOLED.exe", "browser_download_url": "https://example.com/uninst.exe" }),
            json!({ "name": "Yummy-Setup-2.1.0-beta.1.exe", "browser_download_url": "https://example.com/setup.exe" }),
        ];
        let picked = select_setup_asset(&assets).unwrap();
        assert_eq!(picked["name"], "Yummy-Setup-2.1.0-beta.1.exe");

        let only_uninst = vec![json!({ "name": "Uninstall-YummyOLED.exe" })];
        assert!(select_setup_asset(&only_uninst).is_none());
    }
}
