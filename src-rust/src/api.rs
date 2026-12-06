use crate::session::SessionStore;
use futures_util::stream::{self, StreamExt};
use parking_lot::Mutex;
use reqwest::Client;
use serde_json::{json, Map, Value};
use std::collections::{HashMap, HashSet};
use std::sync::Arc;
use std::time::{Duration, Instant};

const PRIMARY_BASE: &str = "https://old.yummyani.me/api";
const FALLBACK_BASE: &str = "https://api.yani.tv";
const PUBLIC_APP_TOKEN: &str = "wawegr8j13it4rdw";
pub const DESKTOP_USER_AGENT: &str =
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/134.0.0.0 Safari/537.36";

pub fn normalize_url(raw: Option<&Value>) -> String {
    let Some(s) = raw.and_then(|v| v.as_str()) else {
        return String::new();
    };
    let trimmed = s.trim();
    if trimmed.is_empty() {
        return String::new();
    }
    if trimmed.starts_with("//") {
        return format!("https:{trimmed}");
    }
    if trimmed.starts_with('/') {
        return format!("https://old.yummyani.me{trimmed}");
    }
    trimmed.to_string()
}

pub fn normalize_poster(poster: Option<&Value>) -> Value {
    let Some(obj) = poster.and_then(|v| v.as_object()) else {
        return json!({
            "small": "",
            "medium": "",
            "big": "",
            "huge": "",
            "fullsize": "",
            "best": "",
            "card": ""
        });
    };
    let mut out = Map::new();
    for k in ["small", "medium", "big", "huge", "mega", "fullsize"] {
        let u = normalize_url(obj.get(k));
        if !u.is_empty() {
            out.insert(k.to_string(), Value::String(u));
        }
    }
    let pick = |keys: &[&str]| -> String {
        for k in keys {
            if let Some(s) = out.get(*k).and_then(|v| v.as_str()) {
                if !s.is_empty() {
                    return s.to_string();
                }
            }
        }
        String::new()
    };
    let best = pick(&["huge", "big", "fullsize", "medium", "small"]);
    let card = pick(&["big", "medium", "huge", "fullsize", "small"]);
    out.insert("best".to_string(), Value::String(best));
    out.insert("card".to_string(), Value::String(card));
    Value::Object(out)
}

pub fn normalize_video(v: &Value) -> Value {
    let Some(obj) = v.as_object() else {
        return v.clone();
    };
    let mut copy = obj.clone();
    let iframe = normalize_url(obj.get("iframe_url"));
    copy.insert("iframe_url".to_string(), Value::String(iframe));
    Value::Object(copy)
}

pub fn normalize_anime(item: &Value) -> Value {
    let Some(obj) = item.as_object() else {
        return item.clone();
    };
    let mut copy = obj.clone();
    copy.insert("poster".to_string(), normalize_poster(obj.get("poster")));

    if let Some(Value::Array(videos)) = obj.get("videos") {
        copy.insert(
            "videos".to_string(),
            Value::Array(videos.iter().map(normalize_video).collect()),
        );
    }
    if let Some(Value::Array(vo_list)) = obj.get("viewing_order") {
        let mapped = vo_list
            .iter()
            .map(|vo| {
                if let Some(vo_obj) = vo.as_object() {
                    let mut c = vo_obj.clone();
                    c.insert("poster".to_string(), normalize_poster(vo_obj.get("poster")));
                    Value::Object(c)
                } else {
                    vo.clone()
                }
            })
            .collect();
        copy.insert("viewing_order".to_string(), Value::Array(mapped));
    }
    if let Some(Value::Array(shots)) = obj.get("random_screenshots") {
        let mapped = shots
            .iter()
            .map(|sc| {
                if let Some(sc_obj) = sc.as_object() {
                    let mut c = sc_obj.clone();
                    let mut sizes_out = Map::new();
                    if let Some(Value::Object(sz)) = sc_obj.get("sizes") {
                        for (k, val) in sz {
                            sizes_out.insert(k.clone(), Value::String(normalize_url(Some(val))));
                        }
                    }
                    c.insert("sizes".to_string(), Value::Object(sizes_out));
                    Value::Object(c)
                } else {
                    sc.clone()
                }
            })
            .collect();
        copy.insert("random_screenshots".to_string(), Value::Array(mapped));
    }
    Value::Object(copy)
}

struct CacheEntry {
    value: Value,
    expires_at: Instant,
}

pub struct ApiService {
    client: Client,
    cache: Mutex<HashMap<String, CacheEntry>>,
}

impl ApiService {
    pub fn new() -> Self {
        let client = Client::builder()
            .user_agent(DESKTOP_USER_AGENT)
            .connect_timeout(Duration::from_secs(7))
            .timeout(Duration::from_secs(14))
            .build()
            .expect("reqwest client");
        Self {
            client,
            cache: Mutex::new(HashMap::new()),
        }
    }

    pub fn client(&self) -> &Client {
        &self.client
    }

    fn get_cached(&self, key: &str) -> Option<Value> {
        let mut guard = self.cache.lock();
        if let Some(entry) = guard.get(key) {
            if Instant::now() <= entry.expires_at {
                return Some(entry.value.clone());
            }
            guard.remove(key);
        }
        None
    }

    fn set_cached(&self, key: String, value: Value, ttl_ms: u64) {
        if ttl_ms == 0 {
            return;
        }
        let now = Instant::now();
        let mut guard = self.cache.lock();
        if guard.len() >= 96 {
            guard.retain(|_, v| now <= v.expires_at);
            if guard.len() >= 96 {
                guard.clear();
            }
        }
        guard.insert(
            key,
            CacheEntry {
                value,
                expires_at: now + Duration::from_millis(ttl_ms),
            },
        );
    }

    pub async fn fetch_json(
        &self,
        endpoint_path: &str,
        params: &[(String, String)],
        ttl_ms: u64,
    ) -> Result<Value, String> {
        let qs = {
            let mut ser = url::form_urlencoded::Serializer::new(String::new());
            for (k, v) in params {
                if !v.is_empty() {
                    ser.append_pair(k, v);
                }
            }
            ser.finish()
        };
        let rel_url = if qs.is_empty() {
            endpoint_path.to_string()
        } else {
            format!("{endpoint_path}?{qs}")
        };

        if ttl_ms > 0 {
            if let Some(hit) = self.get_cached(&rel_url) {
                return Ok(hit);
            }
        }

        let primary_url = format!("{PRIMARY_BASE}{rel_url}");
        let fallback_url = format!("{FALLBACK_BASE}{rel_url}");

        let mut last_err = String::new();
        for (idx, target_url) in [&primary_url, &fallback_url].iter().enumerate() {
            let mut req = self
                .client
                .get(*target_url)
                .header("Accept", "application/json, image/avif, image/webp")
                .header("Accept-Language", "ru-RU,ru;q=0.9,en;q=0.8")
                .header("Referer", "https://old.yummyani.me/");

            if idx == 1 {
                req = req
                    .header("X-Application", PUBLIC_APP_TOKEN)
                    .header("Lang", "ru")
                    .header("Origin", "https://old.yummyani.me");
            }

            match req.send().await {
                Ok(resp) if resp.status().is_success() => match resp.json::<Value>().await {
                    Ok(data) => {
                        let payload = if let Some(inner) = data.get("response") {
                            inner.clone()
                        } else {
                            data
                        };
                        self.set_cached(rel_url, payload.clone(), ttl_ms);
                        return Ok(payload);
                    }
                    Err(e) => last_err = format!("JSON error from {target_url}: {e}"),
                },
                Ok(resp) => {
                    last_err = format!("HTTP {} from {target_url}", resp.status());
                }
                Err(e) => {
                    last_err = format!("Network error from {target_url}: {e}");
                }
            }
        }

        Err(if last_err.is_empty() {
            format!("Failed to fetch {rel_url}")
        } else {
            last_err
        })
    }

    pub async fn get_genres(&self) -> Result<Value, String> {
        let raw = self.fetch_json("/anime/genres", &[], 30 * 60 * 1000).await?;
        let genres = if raw.is_array() {
            raw.clone()
        } else {
            raw.get("genres").cloned().unwrap_or_else(|| json!([]))
        };
        let groups = raw.get("groups").cloned().unwrap_or_else(|| json!([]));
        Ok(json!({ "genres": genres, "groups": groups }))
    }

    pub async fn get_feed(&self, watches: Option<&Value>) -> Result<Value, String> {
        let mut params = Vec::new();
        if let Some(Value::Array(arr)) = watches {
            for item in arr.iter().take(8) {
                let s = match item {
                    Value::Number(n) => n.to_string(),
                    Value::String(st) => st.clone(),
                    _ => String::new(),
                };
                if !s.is_empty() {
                    params.push(("watches".to_string(), s));
                }
            }
        }
        let raw = self.fetch_json("/feed", &params, 90 * 1000).await?;
        let Some(obj) = raw.as_object() else {
            return Ok(json!({}));
        };
        let norm_list = |v: Option<&Value>| -> Vec<Value> {
            v.and_then(|x| x.as_array())
                .map(|arr| arr.iter().map(normalize_anime).collect())
                .unwrap_or_default()
        };
        let tc = obj.get("top_carousel");
        let new_videos: Vec<Value> = obj
            .get("new_videos")
            .and_then(|v| v.as_array())
            .map(|arr| {
                arr.iter()
                    .map(|nv| {
                        if let Some(nv_obj) = nv.as_object() {
                            let mut c = nv_obj.clone();
                            let anime = nv_obj.get("anime").filter(|x| !x.is_null()).map(normalize_anime).unwrap_or(Value::Null);
                            let poster = nv_obj.get("poster").filter(|x| !x.is_null()).map(|p| normalize_poster(Some(p))).unwrap_or(Value::Null);
                            c.insert("anime".to_string(), anime);
                            c.insert("poster".to_string(), poster);
                            Value::Object(c)
                        } else {
                            nv.clone()
                        }
                    })
                    .collect()
            })
            .unwrap_or_default();

        Ok(json!({
            "topCarousel": {
                "season": tc.and_then(|x| x.get("season")).cloned().unwrap_or(Value::Null),
                "year": tc.and_then(|x| x.get("year")).cloned().unwrap_or(Value::Null),
                "items": norm_list(tc.and_then(|x| x.get("items"))),
            },
            "recommends": norm_list(obj.get("recommends")),
            "newAnime": norm_list(obj.get("new")),
            "announcements": norm_list(obj.get("announcements")),
            "schedule": norm_list(obj.get("schedule")),
            "newVideos": new_videos,
        }))
    }

    pub async fn query_catalog(&self, filters: Option<&Value>) -> Result<Value, String> {
        let empty = json!({});
        let f = filters.unwrap_or(&empty);
        let limit = f
            .get("limit")
            .and_then(|v| v.as_i64().or_else(|| v.as_str()?.parse().ok()))
            .filter(|&n| n > 0)
            .unwrap_or(24);
        let offset = f
            .get("offset")
            .and_then(|v| v.as_i64().or_else(|| v.as_str()?.parse().ok()))
            .filter(|&n| n >= 0)
            .unwrap_or(0);

        let mut params = vec![
            ("limit".to_string(), limit.to_string()),
            ("offset".to_string(), offset.to_string()),
        ];

        if let Some(q) = f.get("q").and_then(|v| v.as_str()).map(str::trim).filter(|s| !s.is_empty()) {
            params.push(("q".to_string(), q.to_string()));
        }

        for arr_key in ["genres", "exclude_genres", "types", "status", "season", "min_age", "translates"] {
            if let Some(Value::Array(arr)) = f.get(arr_key) {
                for item in arr {
                    let s = match item {
                        Value::String(st) => st.clone(),
                        Value::Number(n) => n.to_string(),
                        _ => String::new(),
                    };
                    if !s.is_empty() {
                        params.push((arr_key.to_string(), s));
                    }
                }
            }
        }

        for num_key in ["from_year", "to_year", "ep_from", "ep_to", "min_rating", "max_rating"] {
            if let Some(val) = f.get(num_key) {
                let s = match val {
                    Value::Number(n) if n.as_f64().unwrap_or(0.0) != 0.0 => n.to_string(),
                    Value::String(st) if !st.trim().is_empty() && st.trim() != "0" => st.trim().to_string(),
                    _ => String::new(),
                };
                if !s.is_empty() {
                    params.push((num_key.to_string(), s));
                }
            }
        }

        let sort_str = f.get("sort").and_then(|v| v.as_str()).unwrap_or("");
        if !sort_str.is_empty() {
            params.push(("sort".to_string(), sort_str.to_string()));
        }
        if let Some(sf) = f.get("sort_forward").and_then(|v| v.as_bool()) {
            params.push(("sort_forward".to_string(), sf.to_string()));
        }

        let ttl = if sort_str == "random" { 0 } else { 45 * 1000 };
        let raw = self.fetch_json("/anime", &params, ttl).await?;
        let items: Vec<Value> = raw
            .as_array()
            .map(|arr| arr.iter().map(normalize_anime).collect())
            .unwrap_or_default();
        Ok(Value::Array(items))
    }

    pub async fn search_quick(&self, query: &str, limit: usize, offset: usize) -> Result<Value, String> {
        let trimmed = query.trim();
        if trimmed.is_empty() {
            return Ok(json!([]));
        }
        let lim = if limit == 0 { 14 } else { limit };
        let params = vec![
            ("q".to_string(), trimmed.to_string()),
            ("limit".to_string(), lim.to_string()),
            ("offset".to_string(), offset.to_string()),
        ];
        let raw = self.fetch_json("/search", &params, 30 * 1000).await?;
        let items: Vec<Value> = raw
            .as_array()
            .map(|arr| arr.iter().map(normalize_anime).collect())
            .unwrap_or_default();
        Ok(Value::Array(items))
    }

    pub async fn get_anime_details(&self, id_or_slug: &str) -> Result<Value, String> {
        let encoded: String =
            percent_encoding::utf8_percent_encode(id_or_slug.trim(), percent_encoding::NON_ALPHANUMERIC).to_string();
        let raw = self
            .fetch_json(
                &format!("/anime/{encoded}"),
                &[("need_videos".to_string(), "true".to_string())],
                60 * 1000,
            )
            .await?;
        Ok(normalize_anime(&raw))
    }

    pub async fn get_anime_videos(&self, anime_id: &str) -> Result<Value, String> {
        let encoded: String =
            percent_encoding::utf8_percent_encode(anime_id.trim(), percent_encoding::NON_ALPHANUMERIC).to_string();
        let raw = self
            .fetch_json(&format!("/anime/{encoded}/videos"), &[], 45 * 1000)
            .await?;
        let list: Vec<Value> = raw
            .as_array()
            .map(|arr| arr.iter().map(normalize_video).collect())
            .unwrap_or_default();
        Ok(Value::Array(list))
    }

    pub async fn get_recommendations(
        &self,
        anime_id: &str,
        limit: usize,
        offset: usize,
    ) -> Result<Value, String> {
        let encoded: String =
            percent_encoding::utf8_percent_encode(anime_id.trim(), percent_encoding::NON_ALPHANUMERIC).to_string();
        let lim = if limit == 0 { 18 } else { limit };
        let path = format!("/anime/{encoded}/recommendations");

        if let Ok(ai_recs) = self
            .fetch_json(
                &path,
                &[
                    ("limit".to_string(), lim.to_string()),
                    ("offset".to_string(), offset.to_string()),
                    ("from_ai".to_string(), "true".to_string()),
                ],
                5 * 60 * 1000,
            )
            .await
        {
            if let Some(arr) = ai_recs.as_array() {
                if !arr.is_empty() {
                    return Ok(Value::Array(arr.iter().map(normalize_anime).collect()));
                }
            }
        }

        let fallback = self
            .fetch_json(
                &path,
                &[
                    ("limit".to_string(), lim.to_string()),
                    ("offset".to_string(), offset.to_string()),
                    ("from_ai".to_string(), "false".to_string()),
                ],
                5 * 60 * 1000,
            )
            .await?;
        let list: Vec<Value> = fallback
            .as_array()
            .map(|arr| arr.iter().map(normalize_anime).collect())
            .unwrap_or_default();
        Ok(Value::Array(list))
    }

    pub async fn get_schedule(&self) -> Result<Value, String> {
        let raw = self.fetch_json("/anime/schedule", &[], 3 * 60 * 1000).await?;
        let list: Vec<Value> = raw
            .as_array()
            .map(|arr| arr.iter().map(normalize_anime).collect())
            .unwrap_or_default();
        Ok(Value::Array(list))
    }

    pub async fn get_smart_recommendations(&self, stack_ids: &[i64]) -> Result<Value, String> {
        let mut seen: HashSet<i64> = stack_ids.iter().copied().collect();
        let mut combined: Vec<Value> = Vec::new();

        for &id in stack_ids.iter().take(3) {
            if let Ok(Value::Array(recs)) = self.get_recommendations(&id.to_string(), 10, 0).await {
                for item in recs {
                    let aid = item.get("anime_id").and_then(|v| v.as_i64()).unwrap_or(0);
                    if aid > 0 && seen.insert(aid) {
                        combined.push(item);
                    }
                }
            }
        }

        if combined.len() < 16 {
            if let Ok(feed) = self.get_feed(None).await {
                let mut pool = Vec::new();
                if let Some(Value::Array(r)) = feed.get("recommends") {
                    pool.extend(r.iter().cloned());
                }
                if let Some(Value::Array(tc)) = feed.get("topCarousel").and_then(|t| t.get("items")) {
                    pool.extend(tc.iter().cloned());
                }
                for item in pool {
                    let aid = item.get("anime_id").and_then(|v| v.as_i64()).unwrap_or(0);
                    if aid > 0 && seen.insert(aid) {
                        combined.push(item);
                    }
                    if combined.len() >= 24 {
                        break;
                    }
                }
            }
        }

        combined.truncate(24);
        Ok(Value::Array(combined))
    }

    /// Computes new & unwatched episodes across the user's active stack in parallel on Rust,
    /// applying the 70% completion rule and returning the earliest incomplete episode for each title.
    pub async fn get_stack_updates(&self, session: &Arc<SessionStore>) -> Result<Value, String> {
        let snapshot = session.get_state_typed_snapshot();
        if snapshot.active_stack.is_empty() {
            return Ok(json!([]));
        }

        let watched_ids: HashSet<i64> = snapshot
            .watched_anime
            .iter()
            .filter_map(|w| w.get("animeId").and_then(|v| v.as_i64()))
            .collect();

        let stack_targets: Vec<Value> = snapshot
            .active_stack
            .iter()
            .filter(|item| {
                let id = item.get("animeId").and_then(|v| v.as_i64()).unwrap_or(0);
                id > 0 && !watched_ids.contains(&id)
            })
            .take(12)
            .cloned()
            .collect();

        if stack_targets.is_empty() {
            return Ok(json!([]));
        }

        let fetched: Vec<(Value, Result<Value, String>)> = stream::iter(stack_targets)
            .map(|item| async move {
                let id = item.get("animeId").and_then(|v| v.as_i64()).unwrap_or(0);
                let res = self.get_anime_details(&id.to_string()).await;
                (item, res)
            })
            .buffer_unordered(4)
            .collect()
            .await;

        let mut results: Vec<Value> = Vec::new();
        for (stack_item, details_res) in fetched {
            let Ok(details) = details_res else {
                continue;
            };
            let anime_id = stack_item.get("animeId").and_then(|v| v.as_i64()).unwrap_or(0);
            let key = anime_id.to_string();
            let title = details
                .get("title")
                .and_then(|v| v.as_str())
                .filter(|s| !s.is_empty())
                .or_else(|| stack_item.get("title").and_then(|v| v.as_str()))
                .unwrap_or("Аниме")
                .to_string();
            let poster = details
                .get("poster")
                .and_then(|p| p.get("card").or_else(|| p.get("big")).or_else(|| p.get("medium")))
                .and_then(|v| v.as_str())
                .filter(|s| !s.is_empty())
                .or_else(|| stack_item.get("poster").and_then(|v| v.as_str()))
                .unwrap_or("")
                .to_string();
            let status_alias = details
                .get("anime_status")
                .and_then(|s| s.get("alias"))
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .to_string();
            let status_title = details
                .get("anime_status")
                .and_then(|s| s.get("title"))
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .to_string();
            let total_episodes = details
                .get("episodes")
                .and_then(|e| e.get("count"))
                .and_then(|v| v.as_i64())
                .unwrap_or(0);

            let mut ep_set: HashSet<String> = HashSet::new();
            if let Some(Value::Array(videos)) = details.get("videos") {
                for v in videos {
                    let s = match v.get("number") {
                        Some(Value::String(st)) => st.trim().to_string(),
                        Some(Value::Number(n)) => n.to_string(),
                        _ => String::new(),
                    };
                    if !s.is_empty() {
                        ep_set.insert(s);
                    }
                }
            }
            if ep_set.is_empty() {
                let aired_fallback = details
                    .get("episodes")
                    .and_then(|e| e.get("aired"))
                    .and_then(|v| v.as_i64())
                    .unwrap_or(0);
                for n in 1..=aired_fallback {
                    ep_set.insert(n.to_string());
                }
            }
            if ep_set.is_empty() {
                continue;
            }

            let mut sorted_eps: Vec<String> = ep_set.into_iter().collect();
            sorted_eps.sort_by(|a, b| {
                let na = a.parse::<f64>().unwrap_or(0.0);
                let nb = b.parse::<f64>().unwrap_or(0.0);
                na.partial_cmp(&nb).unwrap_or(std::cmp::Ordering::Equal)
            });

            let aired_count = sorted_eps.len() as i64;
            let mut watched_count = 0i64;
            let mut first_unwatched: Option<String> = None;

            for ep in &sorted_eps {
                if SessionStore::is_episode_completed_in_state(&snapshot, anime_id, ep) {
                    watched_count += 1;
                } else if first_unwatched.is_none() {
                    first_unwatched = Some(ep.clone());
                }
            }

            let Some(target_ep) = first_unwatched else {
                // Every available episode is watched (>= 70%) -> if released, promote & clear from activeStack
                if status_alias == "released" || (total_episodes > 0 && aired_count >= total_episodes) {
                    session.mark_all_episodes_watched(&json!({
                        "animeId": anime_id,
                        "animeUrl": details.get("anime_url").cloned().unwrap_or(Value::Null),
                        "title": title,
                        "poster": poster,
                        "year": details.get("year").cloned().unwrap_or(Value::Null),
                        "type": details.get("type").and_then(|t| t.get("shortname")).cloned().unwrap_or(Value::Null),
                        "rating": details.get("rating").and_then(|r| r.get("average")).cloned().unwrap_or(Value::Null),
                        "totalEpisodes": total_episodes.max(aired_count),
                        "episodes": sorted_eps,
                    }));
                }
                continue;
            };

            let target_resume_time = snapshot
                .anime_preferences
                .get(&key)
                .and_then(|p| p.get("times"))
                .and_then(|t| t.get(&target_ep))
                .and_then(|v| v.as_f64())
                .map(|x| x.floor() as i64)
                .filter(|&x| x > 3)
                .unwrap_or(0);

            let latest_ep = sorted_eps.last().cloned().unwrap_or_default();
            let saved_aired = stack_item
                .get("airedEpisodes")
                .and_then(|v| v.as_i64())
                .unwrap_or(0);
            let saved_ep_num = stack_item
                .get("episode")
                .and_then(|v| v.as_str().and_then(|s| s.parse::<f64>().ok()).or_else(|| v.as_f64()))
                .unwrap_or(1.0);
            let latest_ep_num = latest_ep.parse::<f64>().unwrap_or(0.0);

            let has_new_release = (saved_aired > 0 && aired_count > saved_aired)
                || (latest_ep_num > saved_ep_num && status_alias == "ongoing");
            let updated_at = stack_item.get("updatedAt").and_then(|v| v.as_u64()).unwrap_or(0);

            results.push(json!({
                "animeId": anime_id,
                "title": title,
                "poster": poster,
                "status": status_alias,
                "statusTitle": status_title,
                "watchedCount": watched_count,
                "airedCount": aired_count,
                "totalEpisodes": total_episodes.max(aired_count),
                "latestEpisode": latest_ep,
                "targetEpisode": target_ep,
                "targetResumeTime": target_resume_time,
                "dubbing": stack_item.get("dubbing").cloned().unwrap_or_else(|| json!("")),
                "player": stack_item.get("player").cloned().unwrap_or_else(|| json!("")),
                "hasNewRelease": has_new_release,
                "updatedAt": updated_at,
            }));
        }

        results.sort_by(|a, b| {
            let na = a.get("hasNewRelease").and_then(|v| v.as_bool()).unwrap_or(false);
            let nb = b.get("hasNewRelease").and_then(|v| v.as_bool()).unwrap_or(false);
            if na != nb {
                return nb.cmp(&na);
            }
            let oa = a.get("status").and_then(|v| v.as_str()) == Some("ongoing");
            let ob = b.get("status").and_then(|v| v.as_str()) == Some("ongoing");
            if oa != ob {
                return ob.cmp(&oa);
            }
            let ua = a.get("updatedAt").and_then(|v| v.as_u64()).unwrap_or(0);
            let ub = b.get("updatedAt").and_then(|v| v.as_u64()).unwrap_or(0);
            ub.cmp(&ua)
        });

        Ok(Value::Array(results))
    }
}
