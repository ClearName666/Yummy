use crate::server::{build_safe_external_http_client, validate_upstream_url};
use base64::Engine;
use parking_lot::Mutex;
use regex::Regex;
use reqwest::Client;
use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};
use std::collections::{BTreeMap, HashMap, HashSet};
use std::sync::OnceLock;
use std::time::Duration;
use url::Url;

pub fn normalize_embed_url(raw: &str) -> String {
    let s = raw.trim();
    if s.is_empty() {
        return String::new();
    }
    if s.starts_with("//") {
        return format!("https:{s}");
    }
    s.to_string()
}

pub fn normalize_dub_name(dub: Option<&str>) -> String {
    let raw = dub.unwrap_or_default().to_lowercase();
    static RE_PREFIX: OnceLock<Regex> = OnceLock::new();
    static RE_WS: OnceLock<Regex> = OnceLock::new();
    let p = RE_PREFIX.get_or_init(|| Regex::new(r"(?i)^озвучка\s+").unwrap());
    let ws = RE_WS.get_or_init(|| Regex::new(r"\s+").unwrap());
    let without = p.replace(&raw, "");
    ws.replace_all(without.trim(), " ").to_string()
}

fn is_valid_player_hostname(host: &str) -> bool {
    !host.is_empty()
        && host.len() <= 128
        && host.contains('.')
        && host
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '.' || c == '-')
}

/// Decodes Kodik's shifted-alphabet Base64 stream URLs across all 26 Caesar rotations.
pub fn decode_kodik_src(encoded: &str) -> String {
    let trimmed = encoded.trim();
    if trimmed.is_empty() {
        return String::new();
    }
    if trimmed.starts_with("http://") || trimmed.starts_with("https://") {
        return trimmed.to_string();
    }
    if trimmed.starts_with("//") {
        return format!("https:{trimmed}");
    }

    for rot in 0u8..26 {
        let mut shifted: String = trimmed
            .chars()
            .map(|ch| {
                if ch.is_ascii_uppercase() {
                    (((ch as u8 - b'A' + rot) % 26) + b'A') as char
                } else if ch.is_ascii_lowercase() {
                    (((ch as u8 - b'a' + rot) % 26) + b'a') as char
                } else {
                    ch
                }
            })
            .collect();

        let rem = shifted.len() % 4;
        if rem != 0 {
            for _ in 0..(4 - rem) {
                shifted.push('=');
            }
        }

        if let Ok(bytes) = base64::engine::general_purpose::STANDARD.decode(shifted.as_bytes()) {
            if let Ok(decoded) = String::from_utf8(bytes) {
                let d = decoded.trim();
                if (d.contains(".m3u8") || d.contains(".mp4") || d.contains("kodik"))
                    && (d.starts_with("http") || d.starts_with("//"))
                {
                    let norm = normalize_embed_url(d);
                    if validate_upstream_url(&norm).is_ok() {
                        return norm;
                    }
                }
            }
        }
    }

    String::new()
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SkipRange {
    pub start: i64,
    pub end: i64,
    pub length: i64,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct EpisodeSkips {
    pub opening: Option<SkipRange>,
    pub ending: Option<SkipRange>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub source: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct StreamResolution {
    pub provider: String,
    #[serde(rename = "type")]
    pub stream_type: String,
    #[serde(rename = "bestQuality")]
    pub best_quality: String,
    #[serde(rename = "bestUrl")]
    pub best_url: String,
    #[serde(rename = "chosenUrl")]
    pub chosen_url: String,
    pub qualities: BTreeMap<String, String>,
    pub referer: String,
    pub skips: Option<EpisodeSkips>,
    #[serde(rename = "sourceIframeUrl")]
    pub source_iframe_url: String,
    #[serde(rename = "usedFallbackBalancer", skip_serializing_if = "Option::is_none")]
    pub used_fallback_balancer: Option<bool>,
    #[serde(rename = "fallbackDubbing", skip_serializing_if = "Option::is_none")]
    pub fallback_dubbing: Option<String>,
}

pub struct StreamExtractor {
    client: Client,
    skip_cache: Mutex<HashMap<String, EpisodeSkips>>,
    kodik_endpoint_cache: Mutex<String>,
}

impl StreamExtractor {
    pub fn new() -> Self {
        let client = build_safe_external_http_client(
            Duration::from_secs(5),
            Some(Duration::from_millis(6500)),
            false,
        )
        .expect("extractor reqwest client");
        Self {
            client,
            skip_cache: Mutex::new(HashMap::new()),
            kodik_endpoint_cache: Mutex::new("/ftor".to_string()),
        }
    }

    pub async fn extract_from_kodik(&self, raw_embed_url: &str) -> Result<StreamResolution, String> {
        let embed_url = normalize_embed_url(raw_embed_url);
        if embed_url.is_empty() || !embed_url.to_ascii_lowercase().contains("kodik") {
            return Err("Not a Kodik embed URL".to_string());
        }
        validate_upstream_url(&embed_url).map_err(|e| e.to_string())?;

        let r1 = self
            .client
            .get(&embed_url)
            .header("Referer", "https://old.yummyani.me/")
            .header("Accept", "text/html,application/xhtml+xml,*/*")
            .send()
            .await
            .map_err(|e| format!("Kodik embed network error: {e}"))?;

        if !r1.status().is_success() {
            return Err(format!("Kodik embed HTTP {}", r1.status()));
        }

        let cookies: String = r1
            .headers()
            .get_all(reqwest::header::SET_COOKIE)
            .iter()
            .filter_map(|v| v.to_str().ok())
            .filter_map(|c| c.split(';').next())
            .collect::<Vec<_>>()
            .join("; ");

        let mut page_html = r1.text().await.map_err(|e| e.to_string())?;
        let mut active_embed_url = embed_url.clone();

        if !page_html.contains("vInfo.id") {
            static RE_INNER_JS: OnceLock<Regex> = OnceLock::new();
            static RE_INNER_TAG: OnceLock<Regex> = OnceLock::new();
            let re1 =
                RE_INNER_JS.get_or_init(|| Regex::new(r#"iframe\.src\s*=\s*"([^"]+)""#).unwrap());
            let re2 =
                RE_INNER_TAG.get_or_init(|| Regex::new(r#"<iframe[^>]+src="([^"]+)""#).unwrap());

            let inner = re1
                .captures(&page_html)
                .and_then(|c| c.get(1).map(|m| m.as_str().to_string()))
                .or_else(|| {
                    re2.captures(&page_html)
                        .and_then(|c| c.get(1).map(|m| m.as_str().to_string()))
                });

            if let Some(inner_src) = inner {
                let norm_inner = normalize_embed_url(&inner_src);
                if validate_upstream_url(&norm_inner).is_ok() {
                    active_embed_url = norm_inner;
                    let mut req = self
                        .client
                        .get(&active_embed_url)
                        .header("Referer", &embed_url);
                    if !cookies.is_empty() {
                        req = req.header("Cookie", &cookies);
                    }
                    if let Ok(r_inner) = req.send().await {
                        if let Ok(t) = r_inner.text().await {
                            page_html = t;
                        }
                    }
                }
            }
        }

        static RE_URL_PARAMS: OnceLock<Regex> = OnceLock::new();
        static RE_VTYPE: OnceLock<Regex> = OnceLock::new();
        static RE_VID: OnceLock<Regex> = OnceLock::new();
        static RE_VHASH: OnceLock<Regex> = OnceLock::new();
        static RE_SKIP: OnceLock<Regex> = OnceLock::new();
        static RE_SCRIPT: OnceLock<Regex> = OnceLock::new();

        let url_params_str = RE_URL_PARAMS
            .get_or_init(|| Regex::new(r"urlParams\s*=\s*'([^']+)'").unwrap())
            .captures(&page_html)
            .and_then(|c| c.get(1).map(|m| m.as_str()))
            .ok_or_else(|| "Could not parse Kodik urlParams".to_string())?;
        let v_type = RE_VTYPE
            .get_or_init(|| Regex::new(r"vInfo\.type\s*=\s*'([^']+)'").unwrap())
            .captures(&page_html)
            .and_then(|c| c.get(1).map(|m| m.as_str()))
            .unwrap_or("seria");
        let v_id = RE_VID
            .get_or_init(|| Regex::new(r"vInfo\.id\s*=\s*'([^']+)'").unwrap())
            .captures(&page_html)
            .and_then(|c| c.get(1).map(|m| m.as_str()))
            .ok_or_else(|| "Could not parse Kodik vInfo.id".to_string())?;
        let v_hash = RE_VHASH
            .get_or_init(|| Regex::new(r"vInfo\.hash\s*=\s*'([^']+)'").unwrap())
            .captures(&page_html)
            .and_then(|c| c.get(1).map(|m| m.as_str()))
            .ok_or_else(|| "Could not parse Kodik vInfo.hash".to_string())?;

        let up: Value = serde_json::from_str(url_params_str)
            .map_err(|e| format!("Invalid Kodik urlParams JSON: {e}"))?;
        let player_domain = up
            .get("pd")
            .and_then(|v| v.as_str())
            .filter(|s| is_valid_player_hostname(s))
            .unwrap_or("kodikplayer.com")
            .to_string();

        let inline_skips = RE_SKIP
            .get_or_init(|| Regex::new(r#"parseSkipButtons?\(\s*"([^"]+)""#).unwrap())
            .captures(&page_html)
            .and_then(|c| c.get(1).map(|m| m.as_str()))
            .map(parse_kodik_inline_skips);

        let script_path = RE_SCRIPT
            .get_or_init(|| {
                Regex::new(r#"src="(/assets/js/app\.player_single\.[^"]+\.js)""#).unwrap()
            })
            .captures(&page_html)
            .and_then(|c| c.get(1).map(|m| m.as_str().to_string()));

        let cached_ep = self.kodik_endpoint_cache.lock().clone();
        let mut post_json = self
            .attempt_kodik_post(
                &player_domain,
                &cached_ep,
                &up,
                v_type,
                v_id,
                v_hash,
                &active_embed_url,
                &cookies,
            )
            .await;

        if post_json.is_none() {
            if let Some(sp) = script_path {
                if let Some(discovered) =
                    self.discover_kodik_endpoint(&player_domain, &sp, &cookies).await
                {
                    if discovered != cached_ep {
                        *self.kodik_endpoint_cache.lock() = discovered.clone();
                        post_json = self
                            .attempt_kodik_post(
                                &player_domain,
                                &discovered,
                                &up,
                                v_type,
                                v_id,
                                v_hash,
                                &active_embed_url,
                                &cookies,
                            )
                            .await;
                    }
                }
            }
        }

        let links = post_json
            .as_ref()
            .and_then(|j| j.get("links"))
            .and_then(|l| l.as_object())
            .ok_or_else(|| "Kodik stream links payload unavailable".to_string())?;

        let mut qualities: BTreeMap<String, String> = BTreeMap::new();
        let mut numeric_list: Vec<i32> = Vec::new();
        for (q_key, arr_val) in links {
            let Some(src_encoded) = arr_val
                .as_array()
                .and_then(|a| a.first())
                .and_then(|o| o.get("src"))
                .and_then(|s| s.as_str())
            else {
                continue;
            };
            let decoded = decode_kodik_src(src_encoded);
            if !decoded.is_empty() {
                let numeric_q = q_key
                    .chars()
                    .take_while(|c| c.is_ascii_digit())
                    .collect::<String>()
                    .parse::<i32>()
                    .unwrap_or(720);
                qualities.insert(numeric_q.to_string(), decoded);
                if !numeric_list.contains(&numeric_q) {
                    numeric_list.push(numeric_q);
                }
            }
        }

        numeric_list.sort_by(|a, b| b.cmp(a));
        let best_num = *numeric_list
            .first()
            .ok_or_else(|| "No decodable stream URLs found in Kodik response".to_string())?;
        let best_q = best_num.to_string();
        let best_url = qualities.get(&best_q).cloned().unwrap_or_default();
        let stream_type = if best_url.contains(".m3u8") {
            "hls"
        } else {
            "mp4"
        }
        .to_string();

        Ok(StreamResolution {
            provider: "kodik".to_string(),
            stream_type,
            best_quality: best_q,
            best_url: best_url.clone(),
            chosen_url: best_url,
            qualities,
            referer: format!("https://{player_domain}/"),
            skips: inline_skips,
            source_iframe_url: embed_url,
            used_fallback_balancer: None,
            fallback_dubbing: None,
        })
    }

    #[allow(clippy::too_many_arguments)]
    async fn attempt_kodik_post(
        &self,
        player_domain: &str,
        ep_path: &str,
        up: &Value,
        v_type: &str,
        v_id: &str,
        v_hash: &str,
        active_embed_url: &str,
        cookies: &str,
    ) -> Option<Value> {
        let post_url = format!("https://{player_domain}{ep_path}");
        validate_upstream_url(&post_url).ok()?;

        let mut form: Vec<(String, String)> = Vec::new();
        if let Some(obj) = up.as_object() {
            for (k, v) in obj {
                if k == "ref" {
                    let raw_ref = v.as_str().unwrap_or("https://old.yummyani.me/");
                    let decoded_ref = percent_encoding::percent_decode_str(raw_ref)
                        .decode_utf8_lossy()
                        .to_string();
                    form.push(("ref".to_string(), decoded_ref));
                } else {
                    let sv = match v {
                        Value::String(s) => s.clone(),
                        Value::Number(n) => n.to_string(),
                        Value::Bool(b) => b.to_string(),
                        _ => continue,
                    };
                    form.push((k.clone(), sv));
                }
            }
        }
        if !form.iter().any(|(k, _)| k == "ref") {
            form.push(("ref".to_string(), "https://old.yummyani.me/".to_string()));
        }
        form.push(("type".to_string(), v_type.to_string()));
        form.push(("id".to_string(), v_id.to_string()));
        form.push(("hash".to_string(), v_hash.to_string()));
        form.push(("bad_user".to_string(), "false".to_string()));
        form.push(("cdn_is_working".to_string(), "true".to_string()));
        form.push(("info".to_string(), "{}".to_string()));

        let body = {
            url::form_urlencoded::Serializer::new(String::new())
                .extend_pairs(form.iter().map(|(k, v)| (k.as_str(), v.as_str())))
                .finish()
        };

        let mut req = self
            .client
            .post(&post_url)
            .header(
                "Content-Type",
                "application/x-www-form-urlencoded; charset=UTF-8",
            )
            .header("X-Requested-With", "XMLHttpRequest")
            .header("Referer", active_embed_url)
            .header("Origin", format!("https://{player_domain}"));
        if !cookies.is_empty() {
            req = req.header("Cookie", cookies);
        }

        let resp = req.body(body).send().await.ok()?;
        if !resp.status().is_success() {
            return None;
        }
        let text = resp.text().await.ok()?;
        if !text.trim_start().starts_with('{') {
            return None;
        }
        serde_json::from_str::<Value>(&text).ok()
    }

    async fn discover_kodik_endpoint(
        &self,
        player_domain: &str,
        script_path: &str,
        cookies: &str,
    ) -> Option<String> {
        let url_str = format!("https://{player_domain}{script_path}");
        validate_upstream_url(&url_str).ok()?;
        let mut req = self.client.get(&url_str);
        if !cookies.is_empty() {
            req = req.header("Cookie", cookies);
        }
        let js = req.send().await.ok()?.text().await.ok()?;
        static RE_ATOB: OnceLock<Regex> = OnceLock::new();
        let b64 = RE_ATOB
            .get_or_init(|| {
                Regex::new(r#"type:\s*"POST"\s*,\s*url:\s*atob\("([^"]+)"\)"#).unwrap()
            })
            .captures(&js)?
            .get(1)?
            .as_str();
        let bytes = base64::engine::general_purpose::STANDARD
            .decode(b64.as_bytes())
            .ok()?;
        String::from_utf8(bytes)
            .ok()
            .filter(|s| s.starts_with('/') && !s.contains("//"))
    }

    async fn extract_from_generic_embed(&self, raw_embed_url: &str) -> Option<StreamResolution> {
        let embed_url = normalize_embed_url(raw_embed_url);
        validate_upstream_url(&embed_url).ok()?;

        let resp = self
            .client
            .get(&embed_url)
            .header("Referer", "https://old.yummyani.me/")
            .send()
            .await
            .ok()?;

        if !resp.status().is_success() {
            return None;
        }
        let html = resp.text().await.ok()?;
        static RE_MEDIA: OnceLock<Regex> = OnceLock::new();
        let re = RE_MEDIA.get_or_init(|| {
            Regex::new(r#"https?:\\?/\\?/[^\s"'<>\\]+?\.(?:m3u8|mp4)(?:\?[^\s"'<>\\]*)?"#).unwrap()
        });
        for m in re.find_iter(&html) {
            let candidate = m.as_str().replace("\\/", "/");
            if validate_upstream_url(&candidate).is_err() {
                continue;
            }
            let lower = candidate.to_ascii_lowercase();
            if lower.contains("vast") || lower.contains("preroll") || lower.contains("preview") {
                continue;
            }
            let stype = if lower.contains(".m3u8") { "hls" } else { "mp4" }.to_string();
            let mut qualities = BTreeMap::new();
            qualities.insert("auto".to_string(), candidate.clone());
            return Some(StreamResolution {
                provider: "embed".to_string(),
                stream_type: stype,
                best_quality: "auto".to_string(),
                best_url: candidate.clone(),
                chosen_url: candidate,
                qualities,
                referer: embed_url.clone(),
                skips: None,
                source_iframe_url: embed_url,
                used_fallback_balancer: None,
                fallback_dubbing: None,
            });
        }
        None
    }

    pub async fn resolve_episode_stream(&self, payload: &Value) -> Result<StreamResolution, String> {
        let video_obj = payload.get("videoObj");
        let all_videos = payload
            .get("allVideos")
            .and_then(|v| v.as_array())
            .cloned()
            .unwrap_or_default();
        let preferred_quality = payload
            .get("preferredQuality")
            .and_then(|v| v.as_str())
            .unwrap_or("best");
        let excluded: HashSet<String> = payload
            .get("excludeUrls")
            .and_then(|v| v.as_array())
            .map(|arr| {
                arr.iter()
                    .filter_map(|x| x.as_str())
                    .map(normalize_embed_url)
                    .filter(|s| !s.is_empty())
                    .collect()
            })
            .unwrap_or_default();
        let allow_cross_dub_fallback = payload
            .get("allowAnyDubbingFallback")
            .and_then(|v| v.as_bool())
            .unwrap_or(false);

        let target_ep = video_obj
            .and_then(|v| v.get("number"))
            .map(val_to_ep_str)
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| "1".to_string());
        let target_dub_norm = normalize_dub_name(
            video_obj
                .and_then(|v| v.get("data"))
                .and_then(|d| d.get("dubbing"))
                .and_then(|s| s.as_str()),
        );

        let mut same_dub_kodik: Vec<Value> = Vec::new();
        if let Some(vo) = video_obj {
            let u =
                normalize_embed_url(vo.get("iframe_url").and_then(|x| x.as_str()).unwrap_or(""));
            if u.contains("kodik") && !excluded.contains(&u) {
                same_dub_kodik.push(vo.clone());
            }
        }
        for v in &all_videos {
            if val_to_ep_str(v.get("number").unwrap_or(&Value::Null)) != target_ep {
                continue;
            }
            let u = normalize_embed_url(v.get("iframe_url").and_then(|x| x.as_str()).unwrap_or(""));
            if !u.contains("kodik") || excluded.contains(&u) {
                continue;
            }
            let dub = normalize_dub_name(
                v.get("data")
                    .and_then(|d| d.get("dubbing"))
                    .and_then(|s| s.as_str()),
            );
            if dub == target_dub_norm
                && !same_dub_kodik.iter().any(|existing| {
                    normalize_embed_url(
                        existing
                            .get("iframe_url")
                            .and_then(|x| x.as_str())
                            .unwrap_or(""),
                    ) == u
                })
            {
                same_dub_kodik.push(v.clone());
            }
        }

        for cand in &same_dub_kodik {
            let iframe = cand.get("iframe_url").and_then(|x| x.as_str()).unwrap_or("");
            for attempt in 0..2 {
                if let Ok(mut res) = self.extract_from_kodik(iframe).await {
                    res.chosen_url = pick_quality_url(&res.qualities, preferred_quality)
                        .unwrap_or_else(|| res.best_url.clone());
                    res.source_iframe_url = normalize_embed_url(iframe);
                    return Ok(res);
                }
                if attempt == 0 {
                    tokio::time::sleep(Duration::from_millis(350)).await;
                }
            }
        }

        if let Some(vo) = video_obj {
            let iframe =
                normalize_embed_url(vo.get("iframe_url").and_then(|x| x.as_str()).unwrap_or(""));
            if !iframe.is_empty() && !iframe.contains("kodik") && !excluded.contains(&iframe) {
                if let Some(res) = self.extract_from_generic_embed(&iframe).await {
                    return Ok(res);
                }
            }
        }

        for same_dub_other in all_videos
            .iter()
            .filter(|v| {
                val_to_ep_str(v.get("number").unwrap_or(&Value::Null)) == target_ep && {
                    let u = normalize_embed_url(
                        v.get("iframe_url").and_then(|x| x.as_str()).unwrap_or(""),
                    );
                    let dub = normalize_dub_name(
                        v.get("data")
                            .and_then(|d| d.get("dubbing"))
                            .and_then(|s| s.as_str()),
                    );
                    !u.is_empty()
                        && !u.contains("kodik")
                        && !excluded.contains(&u)
                        && dub == target_dub_norm
                }
            })
            .take(2)
        {
            let iframe = same_dub_other
                .get("iframe_url")
                .and_then(|x| x.as_str())
                .unwrap_or("");
            if let Some(res) = self.extract_from_generic_embed(iframe).await {
                return Ok(res);
            }
        }

        if allow_cross_dub_fallback {
            for backup in all_videos
                .iter()
                .filter(|v| {
                    val_to_ep_str(v.get("number").unwrap_or(&Value::Null)) == target_ep && {
                        let u = normalize_embed_url(
                            v.get("iframe_url").and_then(|x| x.as_str()).unwrap_or(""),
                        );
                        u.contains("kodik")
                            && !excluded.contains(&u)
                            && !same_dub_kodik.iter().any(|ex| {
                                normalize_embed_url(
                                    ex.get("iframe_url").and_then(|x| x.as_str()).unwrap_or(""),
                                ) == u
                            })
                    }
                })
                .take(3)
            {
                let iframe = backup.get("iframe_url").and_then(|x| x.as_str()).unwrap_or("");
                if let Ok(mut res) = self.extract_from_kodik(iframe).await {
                    res.chosen_url = pick_quality_url(&res.qualities, preferred_quality)
                        .unwrap_or_else(|| res.best_url.clone());
                    res.used_fallback_balancer = Some(true);
                    res.fallback_dubbing = Some(
                        backup
                            .get("data")
                            .and_then(|d| d.get("dubbing"))
                            .and_then(|s| s.as_str())
                            .unwrap_or("")
                            .to_string(),
                    );
                    res.source_iframe_url = normalize_embed_url(iframe);
                    return Ok(res);
                }
            }

            for backup in all_videos
                .iter()
                .filter(|v| {
                    val_to_ep_str(v.get("number").unwrap_or(&Value::Null)) == target_ep && {
                        let u = normalize_embed_url(
                            v.get("iframe_url").and_then(|x| x.as_str()).unwrap_or(""),
                        );
                        !u.is_empty() && !u.contains("kodik") && !excluded.contains(&u)
                    }
                })
                .take(2)
            {
                let iframe = backup.get("iframe_url").and_then(|x| x.as_str()).unwrap_or("");
                if let Some(mut res) = self.extract_from_generic_embed(iframe).await {
                    res.used_fallback_balancer = Some(true);
                    res.fallback_dubbing = Some(
                        backup
                            .get("data")
                            .and_then(|d| d.get("dubbing"))
                            .and_then(|s| s.as_str())
                            .unwrap_or("")
                            .to_string(),
                    );
                    return Ok(res);
                }
            }
        }

        Err("Не удалось извлечь прямой видеопоток для выбранной озвучки (используем встроенный веб-плеер)".to_string())
    }

    async fn fetch_kodik_inline_skips(&self, raw_embed_url: &str) -> Option<EpisodeSkips> {
        let embed_url = normalize_embed_url(raw_embed_url);
        if embed_url.is_empty() || !embed_url.to_ascii_lowercase().contains("kodik") {
            return None;
        }
        validate_upstream_url(&embed_url).ok()?;
        let r1 = self
            .client
            .get(&embed_url)
            .header("Referer", "https://old.yummyani.me/")
            .timeout(Duration::from_millis(3200))
            .send()
            .await
            .ok()?;
        if !r1.status().is_success() {
            return None;
        }
        let cookies: String = r1
            .headers()
            .get_all(reqwest::header::SET_COOKIE)
            .iter()
            .filter_map(|v| v.to_str().ok())
            .filter_map(|c| c.split(';').next())
            .collect::<Vec<_>>()
            .join("; ");
        let mut page_html = r1.text().await.ok()?;
        if !page_html.contains("vInfo.id") {
            static RE_INNER_JS: OnceLock<Regex> = OnceLock::new();
            static RE_INNER_TAG: OnceLock<Regex> = OnceLock::new();
            let re1 =
                RE_INNER_JS.get_or_init(|| Regex::new(r#"iframe\.src\s*=\s*"([^"]+)""#).unwrap());
            let re2 =
                RE_INNER_TAG.get_or_init(|| Regex::new(r#"<iframe[^>]+src="([^"]+)""#).unwrap());
            let inner = re1
                .captures(&page_html)
                .and_then(|c| c.get(1).map(|m| m.as_str().to_string()))
                .or_else(|| {
                    re2.captures(&page_html)
                        .and_then(|c| c.get(1).map(|m| m.as_str().to_string()))
                });
            if let Some(inner_src) = inner {
                let norm_inner = normalize_embed_url(&inner_src);
                if validate_upstream_url(&norm_inner).is_ok() {
                    let mut req = self
                        .client
                        .get(&norm_inner)
                        .header("Referer", &embed_url)
                        .timeout(Duration::from_millis(3200));
                    if !cookies.is_empty() {
                        req = req.header("Cookie", &cookies);
                    }
                    if let Ok(r_inner) = req.send().await {
                        if let Ok(t) = r_inner.text().await {
                            page_html = t;
                        }
                    }
                }
            }
        }
        static RE_SKIP: OnceLock<Regex> = OnceLock::new();
        RE_SKIP
            .get_or_init(|| Regex::new(r#"parseSkipButtons?\(\s*"([^"]+)""#).unwrap())
            .captures(&page_html)
            .and_then(|c| c.get(1).map(|m| m.as_str()))
            .map(parse_kodik_inline_skips)
    }

    pub async fn resolve_episode_skips(&self, payload: &Value) -> EpisodeSkips {
        let anime_id = payload
            .get("animeId")
            .map(val_to_ep_str)
            .unwrap_or_default();
        let mal_id = payload
            .get("malId")
            .and_then(|v| v.as_i64().or_else(|| v.as_str()?.parse().ok()))
            .unwrap_or(0);
        let episode = payload
            .get("episode")
            .map(val_to_ep_str)
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| "1".to_string());
        let cache_key = format!(
            "{}:{episode}",
            if !anime_id.is_empty() {
                anime_id
            } else {
                mal_id.to_string()
            }
        );

        let video_obj = payload.get("videoObj");
        let mut opening = video_obj
            .and_then(|v| v.get("skips"))
            .and_then(|s| s.get("opening"))
            .and_then(normalize_skip_range);
        let mut ending = video_obj
            .and_then(|v| v.get("skips"))
            .and_then(|s| s.get("ending"))
            .and_then(normalize_skip_range);

        // Also check skip_button= directly on videoObj.iframe_url
        if (opening.is_none() || ending.is_none())
            && video_obj
                .and_then(|v| v.get("iframe_url"))
                .and_then(|u| u.as_str())
                .map(|u| u.contains("skip_button="))
                .unwrap_or(false)
        {
            if let Some(iframe_str) = video_obj
                .and_then(|v| v.get("iframe_url"))
                .and_then(|u| u.as_str())
            {
                let (op_sb, ed_sb) = parse_cvh_skip_button_param(iframe_str);
                if opening.is_none() {
                    opening = op_sb;
                }
                if ending.is_none() {
                    ending = ed_sb;
                }
            }
        }

        if (opening.is_none() || ending.is_none())
            && payload.get("allVideos").and_then(|v| v.as_array()).is_some()
        {
            if let Some(arr) = payload.get("allVideos").and_then(|v| v.as_array()) {
                for v in arr {
                    if val_to_ep_str(v.get("number").unwrap_or(&Value::Null)) != episode {
                        continue;
                    }
                    if opening.is_none() {
                        opening = v
                            .get("skips")
                            .and_then(|s| s.get("opening"))
                            .and_then(normalize_skip_range);
                    }
                    if ending.is_none() {
                        ending = v
                            .get("skips")
                            .and_then(|s| s.get("ending"))
                            .and_then(normalize_skip_range);
                    }
                    if (opening.is_none() || ending.is_none())
                        && v.get("iframe_url")
                            .and_then(|u| u.as_str())
                            .map(|u| u.contains("skip_button="))
                            .unwrap_or(false)
                    {
                        if let Some(iframe_str) = v.get("iframe_url").and_then(|u| u.as_str()) {
                            let (op_sb, ed_sb) = parse_cvh_skip_button_param(iframe_str);
                            if opening.is_none() {
                                opening = op_sb;
                            }
                            if ending.is_none() {
                                ending = ed_sb;
                            }
                        }
                    }
                    if opening.is_some() && ending.is_some() {
                        break;
                    }
                }
            }
        }

        if opening.is_some() && ending.is_some() {
            return EpisodeSkips {
                opening,
                ending,
                source: Some("yummy".to_string()),
            };
        }

        if let Some(cached) = self.skip_cache.lock().get(&cache_key).cloned() {
            let merged_op = opening.or(cached.opening);
            let merged_ed = ending.or(cached.ending);
            return EpisodeSkips {
                source: if merged_op.is_some() {
                    cached.source.or_else(|| Some("yummy".to_string()))
                } else {
                    cached.source
                },
                opening: merged_op,
                ending: merged_ed,
            };
        }

        let mut source_tag = if opening.is_some() || ending.is_some() {
            "yummy"
        } else {
            "fallback"
        };

        if opening.is_none() {
            let kodik_url = video_obj
                .and_then(|v| v.get("iframe_url").and_then(|u| u.as_str()))
                .filter(|u| u.to_ascii_lowercase().contains("kodik"))
                .map(str::to_string)
                .or_else(|| {
                    payload
                        .get("allVideos")
                        .and_then(|v| v.as_array())
                        .and_then(|arr| {
                            arr.iter().find_map(|v| {
                                if val_to_ep_str(v.get("number").unwrap_or(&Value::Null)) != episode
                                {
                                    return None;
                                }
                                v.get("iframe_url")
                                    .and_then(|u| u.as_str())
                                    .filter(|u| u.to_ascii_lowercase().contains("kodik"))
                                    .map(str::to_string)
                            })
                        })
                });
            if let Some(k_url) = kodik_url {
                if let Some(k_skips) = self.fetch_kodik_inline_skips(&k_url).await {
                    if opening.is_none() && k_skips.opening.is_some() {
                        opening = k_skips.opening;
                        source_tag = "kodik";
                    }
                    if ending.is_none() && k_skips.ending.is_some() {
                        ending = k_skips.ending;
                    }
                }
            }
        }

        let numeric_ep = episode.parse::<i64>().unwrap_or(0);
        if (opening.is_none() || ending.is_none()) && mal_id > 0 && numeric_ep > 0 {
            let aniskip_url = format!(
                "https://api.aniskip.com/v2/skip-times/{mal_id}/{numeric_ep}?types[]=op&types[]=ed&episodeLength=0"
            );
            if let Ok(resp) = self
                .client
                .get(&aniskip_url)
                .timeout(Duration::from_millis(4500))
                .send()
                .await
            {
                if resp.status().is_success() {
                    if let Ok(data) = resp.json::<Value>().await {
                        if data.get("found").and_then(|b| b.as_bool()).unwrap_or(false) {
                            if let Some(results) = data.get("results").and_then(|r| r.as_array()) {
                                for item in results {
                                    let st = item
                                        .get("interval")
                                        .and_then(|i| i.get("startTime"))
                                        .and_then(|n| n.as_f64());
                                    let et = item
                                        .get("interval")
                                        .and_then(|i| i.get("endTime"))
                                        .and_then(|n| n.as_f64());
                                    if let (Some(s), Some(e)) = (st, et) {
                                        if e > s + 5.0 {
                                            let range = SkipRange {
                                                start: s.floor() as i64,
                                                end: e.floor() as i64,
                                                length: (e - s).floor() as i64,
                                            };
                                            match item.get("skipType").and_then(|t| t.as_str()) {
                                                Some("op") if opening.is_none() => {
                                                    opening = Some(range);
                                                    source_tag = "aniskip";
                                                }
                                                Some("ed") if ending.is_none() => {
                                                    ending = Some(range);
                                                    if source_tag == "fallback" {
                                                        source_tag = "aniskip";
                                                    }
                                                }
                                                _ => {}
                                            }
                                        }
                                    }
                                }
                            }
                        }
                    }
                }
            }
        }

        let result = EpisodeSkips {
            source: Some(source_tag.to_string()),
            opening,
            ending,
        };
        if result.opening.is_some() || result.ending.is_some() {
            let mut cache = self.skip_cache.lock();
            if cache.len() >= 256 {
                cache.clear();
            }
            cache.insert(cache_key, result.clone());
        }
        result
    }
}

fn val_to_ep_str(v: &Value) -> String {
    match v {
        Value::String(s) => s.clone(),
        Value::Number(n) => n.to_string(),
        _ => String::new(),
    }
}

pub fn pick_quality_url(qualities: &BTreeMap<String, String>, preferred: &str) -> Option<String> {
    if qualities.is_empty() {
        return None;
    }
    let mut nums: Vec<i32> = qualities
        .keys()
        .filter_map(|k| k.parse::<i32>().ok())
        .collect();
    nums.sort_by(|a, b| b.cmp(a));
    if nums.is_empty() {
        return qualities.values().next().cloned();
    }
    if preferred.is_empty() || preferred == "best" {
        return qualities.get(&nums[0].to_string()).cloned();
    }
    if let Ok(target) = preferred.parse::<i32>() {
        let chosen = nums
            .iter()
            .copied()
            .find(|&k| k <= target)
            .unwrap_or(*nums.last().unwrap());
        return qualities.get(&chosen.to_string()).cloned();
    }
    qualities.get(&nums[0].to_string()).cloned()
}

pub fn wrap_resolution_with_proxy(
    res: &StreamResolution,
    local_port: u16,
    proxy_token: &str,
) -> Value {
    let make_proxy = |raw_url: &str| -> String {
        let lower = raw_url.to_ascii_lowercase();
        let is_hls = lower.contains(".m3u8")
            || (res.stream_type == "hls" && !lower.ends_with(".mp4") && !lower.contains(".mp4?"));
        let route = if is_hls { "stream.m3u8" } else { "stream.mp4" };
        let enc_u =
            percent_encoding::utf8_percent_encode(raw_url, percent_encoding::NON_ALPHANUMERIC);
        let enc_r =
            percent_encoding::utf8_percent_encode(&res.referer, percent_encoding::NON_ALPHANUMERIC);
        format!("http://127.0.0.1:{local_port}/proxy/{route}?t={proxy_token}&u={enc_u}&r={enc_r}")
    };

    let mut proxied_qualities = Map::new();
    for (q, u) in &res.qualities {
        proxied_qualities.insert(q.clone(), Value::String(make_proxy(u)));
    }

    let mut out = serde_json::to_value(res).unwrap_or_else(|_| json!({}));
    if let Some(obj) = out.as_object_mut() {
        obj.insert("bestUrl".to_string(), Value::String(make_proxy(&res.best_url)));
        obj.insert(
            "chosenUrl".to_string(),
            Value::String(make_proxy(&res.chosen_url)),
        );
        obj.insert("qualities".to_string(), Value::Object(proxied_qualities));
    }
    out
}

fn parse_kodik_inline_skips(spec: &str) -> EpisodeSkips {
    let mut parts = spec.split(',');
    let parse_pair = |p: Option<&str>| -> Option<SkipRange> {
        let mut nums = p?.split('-').filter_map(|x| x.trim().parse::<i64>().ok());
        let s = nums.next()?;
        let e = nums.next()?;
        if e > s {
            Some(SkipRange {
                start: s,
                end: e,
                length: e - s,
            })
        } else {
            None
        }
    };
    EpisodeSkips {
        opening: parse_pair(parts.next()),
        ending: parse_pair(parts.next()),
        source: Some("kodik".to_string()),
    }
}

pub fn normalize_skip_range(obj: &Value) -> Option<SkipRange> {
    let start = obj
        .get("time")
        .or_else(|| obj.get("start"))
        .and_then(|v| v.as_f64().or_else(|| v.as_str()?.parse().ok()))?;
    let len = obj
        .get("length")
        .and_then(|v| v.as_f64().or_else(|| v.as_str()?.parse().ok()))
        .or_else(|| {
            obj.get("end")
                .and_then(|v| v.as_f64().or_else(|| v.as_str()?.parse().ok()))
                .map(|e| e - start)
        })?;
    if len <= 3.0 {
        return None;
    }
    let s = (start.floor() as i64).max(0);
    let l = len.floor() as i64;
    Some(SkipRange {
        start: s,
        end: s + l,
        length: l,
    })
}

pub fn parse_cvh_skip_button_param(iframe_url: &str) -> (Option<SkipRange>, Option<SkipRange>) {
    let normalized = normalize_embed_url(iframe_url);
    let Ok(parsed) = Url::parse(&normalized) else {
        return (None, None);
    };
    let Some((_, sb_val)) = parsed.query_pairs().find(|(k, _)| k == "skip_button") else {
        return (None, None);
    };
    let sb = percent_encoding::percent_decode_str(&sb_val)
        .decode_utf8_lossy()
        .to_string();
    static RE_OP: OnceLock<Regex> = OnceLock::new();
    static RE_ED: OnceLock<Regex> = OnceLock::new();
    let op = RE_OP
        .get_or_init(|| Regex::new(r"(?i)\[opening\](\d+)-(\d+)").unwrap())
        .captures(&sb)
        .and_then(|c| {
            let s = c.get(1)?.as_str().parse::<i64>().ok()?;
            let e = c.get(2)?.as_str().parse::<i64>().ok()?;
            (e > s + 3).then_some(SkipRange {
                start: s,
                end: e,
                length: e - s,
            })
        });
    let ed = RE_ED
        .get_or_init(|| Regex::new(r"(?i)\[ending\](\d+)-(\d+)").unwrap())
        .captures(&sb)
        .and_then(|c| {
            let s = c.get(1)?.as_str().parse::<i64>().ok()?;
            let e = c.get(2)?.as_str().parse::<i64>().ok()?;
            (e > s + 3).then_some(SkipRange {
                start: s,
                end: e,
                length: e - s,
            })
        });
    (op, ed)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn decodes_rot18_and_rot13_kodik_base64_urls() {
        let raw = "//cloud.kodik-storage.com/useruploads/test/720.mp4:hls:manifest.m3u8";
        let b64 = base64::engine::general_purpose::STANDARD.encode(raw.as_bytes());
        let encoded: String = b64
            .chars()
            .map(|ch| {
                if ch.is_ascii_uppercase() {
                    (((ch as u8 - b'A' + 8) % 26) + b'A') as char
                } else if ch.is_ascii_lowercase() {
                    (((ch as u8 - b'a' + 8) % 26) + b'a') as char
                } else {
                    ch
                }
            })
            .collect();
        let trimmed = encoded.trim_end_matches('=');
        assert_eq!(
            decode_kodik_src(trimmed),
            "https://cloud.kodik-storage.com/useruploads/test/720.mp4:hls:manifest.m3u8"
        );
    }

    #[test]
    fn parses_yummy_time_length_and_cvh_skip_buttons_and_wraps_mixed_proxy_routes() {
        let r = normalize_skip_range(&json!({ "time": 85, "length": 90 })).unwrap();
        assert_eq!((r.start, r.end, r.length), (85, 175, 90));

        let (op, ed) = parse_cvh_skip_button_param(
            "//player.example.com/embed/1?skip_button=%5Bopening%5D22-111,%5Bending%5D1329-1418",
        );
        assert_eq!(op.unwrap().start, 22);
        assert_eq!(ed.unwrap().end, 1418);

        let mut q = BTreeMap::new();
        q.insert(
            "1080".to_string(),
            "https://cdn.example.com/live/playlist".to_string(),
        );
        q.insert(
            "480".to_string(),
            "https://cdn.example.com/live/480.mp4".to_string(),
        );
        let res = StreamResolution {
            provider: "kodik".to_string(),
            stream_type: "hls".to_string(),
            best_quality: "1080".to_string(),
            best_url: "https://cdn.example.com/live/playlist".to_string(),
            chosen_url: pick_quality_url(&q, "480").unwrap(),
            qualities: q,
            referer: "https://kodikplayer.com/".to_string(),
            skips: None,
            source_iframe_url: "https://kodik.info/seria/1".to_string(),
            used_fallback_balancer: None,
            fallback_dubbing: None,
        };
        let wrapped = wrap_resolution_with_proxy(&res, 55111, "tok123");
        assert!(wrapped["bestUrl"]
            .as_str()
            .unwrap()
            .contains("/proxy/stream.m3u8?t=tok123"));
        assert!(wrapped["chosenUrl"]
            .as_str()
            .unwrap()
            .contains("/proxy/stream.mp4?t=tok123"));
    }
}
