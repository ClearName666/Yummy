use parking_lot::Mutex;
use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};
use std::collections::{HashMap, HashSet};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;
use std::time::{SystemTime, UNIX_EPOCH};

pub const EPISODE_WATCHED_THRESHOLD: f64 = 0.70;

pub fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

fn val_i64(v: Option<&Value>) -> i64 {
    match v {
        Some(Value::Number(n)) => n
            .as_i64()
            .or_else(|| n.as_f64().map(|f| f as i64))
            .unwrap_or(0),
        Some(Value::String(s)) => s
            .trim()
            .parse::<i64>()
            .or_else(|_| s.trim().parse::<f64>().map(|f| f as i64))
            .unwrap_or(0),
        _ => 0,
    }
}

fn val_f64(v: Option<&Value>) -> f64 {
    match v {
        Some(Value::Number(n)) => n.as_f64().unwrap_or(0.0),
        Some(Value::String(s)) => s.trim().parse::<f64>().unwrap_or(0.0),
        _ => 0.0,
    }
}

fn val_str(v: Option<&Value>) -> String {
    match v {
        Some(Value::String(s)) => s.clone(),
        Some(Value::Number(n)) => n.to_string(),
        Some(Value::Bool(b)) => b.to_string(),
        _ => String::new(),
    }
}

fn val_non_empty_str(a: Option<&Value>, b: Option<&Value>, default: &str) -> String {
    let sa = val_str(a);
    if !sa.is_empty() {
        return sa;
    }
    let sb = val_str(b);
    if !sb.is_empty() {
        return sb;
    }
    default.to_string()
}

fn val_truthy_keep(a: Option<&Value>, b: Option<&Value>) -> Value {
    let is_present = |x: Option<&Value>| match x {
        None | Some(Value::Null) => false,
        Some(Value::String(s)) => !s.is_empty(),
        Some(Value::Number(n)) => n.as_f64().map(|f| f != 0.0).unwrap_or(false),
        Some(Value::Bool(bl)) => *bl,
        _ => true,
    };
    if is_present(a) {
        a.cloned().unwrap_or(Value::Null)
    } else if is_present(b) {
        b.cloned().unwrap_or(Value::Null)
    } else {
        Value::Null
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(default)]
pub struct AppSettings {
    #[serde(rename = "adblockEnabled")]
    pub adblock_enabled: bool,
    #[serde(rename = "preferredPlayer")]
    pub preferred_player: String,
    #[serde(rename = "preferredDubbing")]
    pub preferred_dubbing: String,
    #[serde(rename = "autoAddWatchingToStack")]
    pub auto_add_watching_to_stack: bool,
    #[serde(rename = "autoSkipOpening")]
    pub auto_skip_opening: bool,
    #[serde(rename = "autoNextEpisode")]
    pub auto_next_episode: bool,
    #[serde(rename = "autoSkipEnding")]
    pub auto_skip_ending: bool,
    #[serde(rename = "aiPresetMode")]
    pub ai_preset_mode: String,
    #[serde(rename = "gpuUpscaleMode")]
    pub gpu_upscale_mode: String,
    #[serde(rename = "aiEnabled")]
    pub ai_enabled: bool,
    #[serde(rename = "lastDownloadDir")]
    pub last_download_dir: String,
    #[serde(rename = "catalogView")]
    pub catalog_view: String,
    #[serde(rename = "alwaysOnTop")]
    pub always_on_top: bool,
    #[serde(flatten)]
    pub extra: Map<String, Value>,
}

impl Default for AppSettings {
    fn default() -> Self {
        Self {
            adblock_enabled: true,
            preferred_player: String::new(),
            preferred_dubbing: String::new(),
            auto_add_watching_to_stack: true,
            auto_skip_opening: false,
            auto_next_episode: true,
            auto_skip_ending: false,
            ai_preset_mode: "recommended".to_string(),
            gpu_upscale_mode: "anime4k-mode-a".to_string(),
            ai_enabled: false,
            last_download_dir: String::new(),
            catalog_view: "grid".to_string(),
            always_on_top: false,
            extra: Map::new(),
        }
    }
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(default)]
pub struct AppStats {
    #[serde(rename = "adsBlocked")]
    pub ads_blocked: u64,
    #[serde(flatten)]
    pub extra: Map<String, Value>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(default)]
pub struct SessionState {
    #[serde(rename = "activeStack")]
    pub active_stack: Vec<Value>,
    #[serde(rename = "watchedAnime")]
    pub watched_anime: Vec<Value>,
    #[serde(rename = "unresolvedWatched")]
    pub unresolved_watched: Vec<Value>,
    #[serde(rename = "watchedEpisodes")]
    pub watched_episodes: HashMap<String, Vec<String>>,
    #[serde(rename = "checkedEpisodes")]
    pub checked_episodes: HashMap<String, Vec<String>>,
    #[serde(rename = "knownAnimeMeta")]
    pub known_anime_meta: HashMap<String, Value>,
    #[serde(rename = "animePreferences")]
    pub anime_preferences: HashMap<String, Value>,
    #[serde(rename = "savedFilters")]
    pub saved_filters: Value,
    #[serde(rename = "lastSession")]
    pub last_session: Value,
    pub settings: AppSettings,
    pub stats: AppStats,
    #[serde(flatten)]
    pub extra: Map<String, Value>,
}

impl Default for SessionState {
    fn default() -> Self {
        Self {
            active_stack: Vec::new(),
            watched_anime: Vec::new(),
            unresolved_watched: Vec::new(),
            watched_episodes: HashMap::new(),
            checked_episodes: HashMap::new(),
            known_anime_meta: HashMap::new(),
            anime_preferences: HashMap::new(),
            saved_filters: Value::Null,
            last_session: Value::Null,
            settings: AppSettings::default(),
            stats: AppStats::default(),
            extra: Map::new(),
        }
    }
}

fn parse_string_list_map(raw: Option<&Value>) -> HashMap<String, Vec<String>> {
    let mut out = HashMap::new();
    if let Some(Value::Object(map)) = raw {
        for (k, v) in map {
            if let Value::Array(arr) = v {
                let list: Vec<String> = arr
                    .iter()
                    .map(|item| val_str(Some(item)))
                    .filter(|s| !s.is_empty())
                    .collect();
                out.insert(k.clone(), list);
            }
        }
    }
    out
}

fn parse_obj_map(raw: Option<&Value>) -> HashMap<String, Value> {
    let mut out = HashMap::new();
    if let Some(Value::Object(map)) = raw {
        for (k, v) in map {
            if v.is_object() {
                out.insert(k.clone(), v.clone());
            }
        }
    }
    out
}

fn merge_with_defaults(raw: Value) -> SessionState {
    // Forgiving manual merge so mixed numeric/string episodes or corrupted sub-fields never fail startup
    let mut state = SessionState::default();
    let Some(obj) = raw.as_object() else {
        return state;
    };

    if let Some(Value::Array(arr)) = obj.get("activeStack") {
        state.active_stack = arr.iter().filter(|x| x.is_object()).cloned().collect();
    }
    if let Some(Value::Array(arr)) = obj.get("watchedAnime") {
        state.watched_anime = arr.iter().filter(|x| x.is_object()).cloned().collect();
    }
    if let Some(Value::Array(arr)) = obj.get("unresolvedWatched") {
        state.unresolved_watched = arr.iter().filter(|x| x.is_object()).cloned().collect();
    }
    state.watched_episodes = parse_string_list_map(obj.get("watchedEpisodes"));
    state.checked_episodes = parse_string_list_map(obj.get("checkedEpisodes"));
    state.known_anime_meta = parse_obj_map(obj.get("knownAnimeMeta"));
    state.anime_preferences = parse_obj_map(obj.get("animePreferences"));
    if let Some(sf) = obj.get("savedFilters") {
        state.saved_filters = sf.clone();
    }
    if let Some(ls) = obj.get("lastSession") {
        state.last_session = ls.clone();
    }
    if let Some(s_val) = obj.get("settings") {
        if let Ok(parsed) = serde_json::from_value::<AppSettings>(s_val.clone()) {
            state.settings = parsed;
        } else if let Some(s_obj) = s_val.as_object() {
            let mut merged = serde_json::to_value(AppSettings::default()).unwrap_or_else(|_| json!({}));
            if let Some(m_obj) = merged.as_object_mut() {
                for (k, v) in s_obj {
                    m_obj.insert(k.clone(), v.clone());
                }
            }
            if let Ok(parsed) = serde_json::from_value::<AppSettings>(merged) {
                state.settings = parsed;
            }
        }
    }
    if let Some(st_val) = obj.get("stats") {
        state.stats.ads_blocked = val_i64(st_val.get("adsBlocked")).max(0) as u64;
    }

    for (k, v) in obj {
        if !matches!(
            k.as_str(),
            "activeStack"
                | "watchedAnime"
                | "unresolvedWatched"
                | "watchedEpisodes"
                | "checkedEpisodes"
                | "knownAnimeMeta"
                | "animePreferences"
                | "savedFilters"
                | "lastSession"
                | "settings"
                | "stats"
        ) {
            state.extra.insert(k.clone(), v.clone());
        }
    }
    state
}

pub struct SessionStore {
    data_dir: PathBuf,
    file_path: PathBuf,
    backup_path: PathBuf,
    state: Mutex<SessionState>,
    write_lock: Mutex<()>,
    save_seq: AtomicU64,
}

impl SessionStore {
    pub fn new(data_dir: impl Into<PathBuf>) -> Arc<Self> {
        let data_dir = data_dir.into();
        let _ = fs::create_dir_all(&data_dir);
        let file_path = data_dir.join("session-state.json");
        let backup_path = data_dir.join("session-state.json.bak");
        let loaded = Self::load_from_disk(&file_path, &backup_path);
        Arc::new(Self {
            data_dir,
            file_path,
            backup_path,
            state: Mutex::new(loaded),
            write_lock: Mutex::new(()),
            save_seq: AtomicU64::new(0),
        })
    }

    pub fn data_dir(&self) -> &Path {
        &self.data_dir
    }

    fn load_from_disk(file_path: &Path, backup_path: &Path) -> SessionState {
        for candidate in [file_path, backup_path] {
            if candidate.exists() {
                if let Ok(raw) = fs::read_to_string(candidate) {
                    if let Ok(parsed) = serde_json::from_str::<Value>(&raw) {
                        return merge_with_defaults(parsed);
                    }
                }
            }
        }
        SessionState::default()
    }

    pub fn save_now(&self) {
        self.save_seq.fetch_add(1, Ordering::SeqCst);
        let _io_guard = self.write_lock.lock();
        let json_str = {
            let guard = self.state.lock();
            serde_json::to_string_pretty(&*guard).unwrap_or_default()
        };
        if json_str.is_empty() {
            return;
        }
        let _ = fs::create_dir_all(&self.data_dir);
        let tmp_path = self.data_dir.join("session-state.json.tmp");
        if fs::write(&tmp_path, json_str.as_bytes()).is_ok() {
            if self.file_path.exists() {
                let _ = fs::copy(&self.file_path, &self.backup_path);
            }
            if fs::rename(&tmp_path, &self.file_path).is_err() {
                let _ = fs::copy(&tmp_path, &self.file_path);
                let _ = fs::remove_file(&tmp_path);
            }
        }
    }

    pub fn schedule_save(self: &Arc<Self>, delay_ms: u64) {
        let ticket = self.save_seq.fetch_add(1, Ordering::SeqCst) + 1;
        if let Ok(handle) = tokio::runtime::Handle::try_current() {
            let store = Arc::clone(self);
            handle.spawn(async move {
                tokio::time::sleep(std::time::Duration::from_millis(delay_ms)).await;
                if store.save_seq.load(Ordering::SeqCst) == ticket {
                    store.save_now();
                }
            });
        } else {
            self.save_now();
        }
    }

    pub fn get_state(&self) -> Value {
        let guard = self.state.lock();
        serde_json::to_value(&*guard).unwrap_or_else(|_| json!({}))
    }

    pub fn get_settings(&self) -> AppSettings {
        self.state.lock().settings.clone()
    }

    pub fn increment_blocked_ads(self: &Arc<Self>, count: u64) -> u64 {
        let total = {
            let mut guard = self.state.lock();
            guard.stats.ads_blocked = guard.stats.ads_blocked.saturating_add(count);
            guard.stats.ads_blocked
        };
        self.schedule_save(4000);
        total
    }

    pub fn update_settings(&self, patch: &Value) -> Value {
        {
            let mut guard = self.state.lock();
            let mut cur = serde_json::to_value(&guard.settings).unwrap_or_else(|_| json!({}));
            if let (Some(cur_obj), Some(patch_obj)) = (cur.as_object_mut(), patch.as_object()) {
                for (k, v) in patch_obj {
                    cur_obj.insert(k.clone(), v.clone());
                }
            }
            if let Ok(next) = serde_json::from_value::<AppSettings>(cur) {
                guard.settings = next;
            }
        }
        self.save_now();
        serde_json::to_value(self.get_settings()).unwrap_or_else(|_| json!({}))
    }

    fn remember_anime_meta_inner(state: &mut SessionState, anime_id: i64, payload: &Value) -> Value {
        let key = anime_id.to_string();
        let prev = state.known_anime_meta.get(&key).cloned().unwrap_or_else(|| json!({}));

        let ep_list: Vec<String> = if let Some(Value::Array(arr)) = payload.get("availableEpisodes") {
            arr.iter().map(|x| val_str(Some(x))).filter(|s| !s.is_empty()).collect()
        } else if let Some(Value::Array(arr)) = prev.get("availableEpisodes") {
            arr.iter().map(|x| val_str(Some(x))).filter(|s| !s.is_empty()).collect()
        } else {
            Vec::new()
        };

        let mut total_episodes = val_i64(payload.get("totalEpisodes"));
        if total_episodes <= 0 {
            total_episodes = ep_list.len() as i64;
        }
        if total_episodes <= 0 {
            total_episodes = val_i64(prev.get("totalEpisodes")).max(0);
        }

        let mut aired_episodes = val_i64(payload.get("airedEpisodes"));
        if aired_episodes <= 0 {
            aired_episodes = val_i64(prev.get("airedEpisodes"));
        }
        if aired_episodes <= 0 {
            aired_episodes = total_episodes;
        }

        let default_title = format!("Аниме #{anime_id}");
        let merged = json!({
            "animeId": anime_id,
            "animeUrl": val_non_empty_str(payload.get("animeUrl"), prev.get("animeUrl"), ""),
            "title": val_non_empty_str(payload.get("title"), prev.get("title"), &default_title),
            "poster": val_non_empty_str(payload.get("poster"), prev.get("poster"), ""),
            "year": val_truthy_keep(payload.get("year"), prev.get("year")),
            "type": val_non_empty_str(payload.get("type"), prev.get("type"), ""),
            "rating": val_truthy_keep(payload.get("rating"), prev.get("rating")),
            "status": val_non_empty_str(payload.get("status"), prev.get("status"), ""),
            "totalEpisodes": total_episodes,
            "airedEpisodes": aired_episodes,
            "availableEpisodes": ep_list,
        });
        state.known_anime_meta.insert(key, merged.clone());
        merged
    }

    fn remove_from_stack_inner(state: &mut SessionState, anime_id: i64) {
        state
            .active_stack
            .retain(|item| val_i64(item.get("animeId")) != anime_id);
        if val_i64(state.last_session.get("animeId")) == anime_id {
            state.last_session = state.active_stack.first().cloned().unwrap_or(Value::Null);
        }
    }

    pub fn is_episode_completed_in_state(state: &SessionState, anime_id: i64, ep: &str) -> bool {
        let key = anime_id.to_string();
        if state
            .watched_episodes
            .get(&key)
            .map(|list| list.iter().any(|x| x == ep))
            .unwrap_or(false)
        {
            return true;
        }
        if let Some(pref) = state.anime_preferences.get(&key) {
            let t = val_f64(pref.get("times").and_then(|m| m.get(ep)));
            let d = val_f64(pref.get("durations").and_then(|m| m.get(ep)));
            if d >= 120.0 && (t / d) >= EPISODE_WATCHED_THRESHOLD {
                return true;
            }
        }
        false
    }

    pub fn get_state_typed_snapshot(&self) -> SessionState {
        self.state.lock().clone()
    }

    fn upsert_watched_inner(state: &mut SessionState, item: &Value) {
        let anime_id = val_i64(item.get("animeId"));
        if anime_id <= 0 {
            return;
        }
        let now = now_ms();
        let existing_idx = state
            .watched_anime
            .iter()
            .position(|x| val_i64(x.get("animeId")) == anime_id);
        let prev = existing_idx
            .map(|i| state.watched_anime[i].clone())
            .unwrap_or_else(|| json!({}));

        let prev_source = val_str(prev.get("source"));
        let item_source = val_str(item.get("source"));
        let final_source = if prev_source == "auto" && item_source == "import" {
            "auto".to_string()
        } else if !item_source.is_empty() {
            item_source
        } else if !prev_source.is_empty() {
            prev_source
        } else {
            "manual".to_string()
        };

        let confidence = item
            .get("confidence")
            .filter(|v| !v.is_null())
            .cloned()
            .or_else(|| prev.get("confidence").filter(|v| !v.is_null()).cloned())
            .unwrap_or_else(|| json!(1));

        let mut total_eps = val_i64(item.get("totalEpisodes"));
        if total_eps <= 0 {
            total_eps = val_i64(prev.get("totalEpisodes")).max(0);
        }
        let added_at = {
            let p = val_i64(prev.get("addedAt"));
            if p > 0 { p as u64 } else { now }
        };

        let default_title = format!("Аниме #{anime_id}");
        let mut merged_obj = prev.as_object().cloned().unwrap_or_default();
        let patch = json!({
            "animeId": anime_id,
            "animeUrl": val_non_empty_str(item.get("animeUrl"), prev.get("animeUrl"), ""),
            "title": val_non_empty_str(item.get("title"), prev.get("title"), &default_title),
            "matchedQuery": val_non_empty_str(item.get("matchedQuery"), prev.get("matchedQuery"), ""),
            "confidence": confidence,
            "poster": val_non_empty_str(item.get("poster"), prev.get("poster"), ""),
            "year": val_truthy_keep(item.get("year"), prev.get("year")),
            "type": val_non_empty_str(item.get("type"), prev.get("type"), ""),
            "rating": val_truthy_keep(item.get("rating"), prev.get("rating")),
            "totalEpisodes": total_eps,
            "source": final_source,
            "addedAt": added_at,
            "watchedAt": now,
        });
        if let Some(po) = patch.as_object() {
            for (k, v) in po {
                merged_obj.insert(k.clone(), v.clone());
            }
        }
        if let Some(idx) = existing_idx {
            state.watched_anime.remove(idx);
        }
        state.watched_anime.insert(0, Value::Object(merged_obj));
        Self::remove_from_stack_inner(state, anime_id);
    }

    fn evaluate_auto_watched_inner(state: &mut SessionState, anime_id: i64, extra_meta: &Value) -> bool {
        if anime_id <= 0 {
            return false;
        }
        let key = anime_id.to_string();
        let meta = Self::remember_anime_meta_inner(state, anime_id, extra_meta);

        let watched_list = state.watched_episodes.get(&key).cloned().unwrap_or_default();
        let checked_list = state.checked_episodes.get(&key).cloned().unwrap_or_default();
        let mut covered_set: HashSet<String> = HashSet::new();
        for x in &watched_list {
            covered_set.insert(x.clone());
        }
        for x in &checked_list {
            covered_set.insert(x.clone());
        }
        if covered_set.is_empty() {
            return false;
        }

        let avail_eps: Vec<String> = meta
            .get("availableEpisodes")
            .and_then(|v| v.as_array())
            .map(|arr| arr.iter().map(|x| val_str(Some(x))).filter(|s| !s.is_empty()).collect())
            .unwrap_or_default();

        let status = val_str(meta.get("status"));
        let total_episodes = val_i64(meta.get("totalEpisodes"));
        let explicit_check = extra_meta.get("explicitCheck").and_then(|b| b.as_bool()).unwrap_or(false);

        if status == "ongoing"
            && total_episodes > 0
            && !avail_eps.is_empty()
            && (avail_eps.len() as i64) < total_episodes
        {
            return false;
        }

        let all_covered = if avail_eps.len() > 1 {
            avail_eps.iter().all(|ep_num| covered_set.contains(ep_num))
        } else if avail_eps.len() == 1 {
            let single_ep = &avail_eps[0];
            watched_list.iter().any(|x| x == single_ep) || explicit_check
        } else if total_episodes > 0 {
            if total_episodes == 1 {
                !watched_list.is_empty() || explicit_check
            } else {
                (covered_set.len() as i64) >= total_episodes
            }
        } else {
            false
        };

        if all_covered {
            let final_total = total_episodes
                .max(avail_eps.len() as i64)
                .max(covered_set.len() as i64);
            Self::upsert_watched_inner(
                state,
                &json!({
                    "animeId": anime_id,
                    "animeUrl": meta.get("animeUrl").cloned().unwrap_or(Value::Null),
                    "title": meta.get("title").cloned().unwrap_or(Value::Null),
                    "poster": meta.get("poster").cloned().unwrap_or(Value::Null),
                    "year": meta.get("year").cloned().unwrap_or(Value::Null),
                    "type": meta.get("type").cloned().unwrap_or(Value::Null),
                    "rating": meta.get("rating").cloned().unwrap_or(Value::Null),
                    "totalEpisodes": final_total,
                    "source": "auto",
                }),
            );
            return true;
        }
        false
    }

    fn sort_stack_inner(stack: &mut [Value]) {
        stack.sort_by(|a, b| {
            let ap = a.get("pinned").and_then(|v| v.as_bool()).unwrap_or(false);
            let bp = b.get("pinned").and_then(|v| v.as_bool()).unwrap_or(false);
            if ap != bp {
                return if ap {
                    std::cmp::Ordering::Less
                } else {
                    std::cmp::Ordering::Greater
                };
            }
            let au = val_i64(a.get("updatedAt"));
            let bu = val_i64(b.get("updatedAt"));
            bu.cmp(&au)
        });
    }

    pub fn upsert_watched_anime(self: &Arc<Self>, item: &Value, save_immediately: bool) -> Value {
        {
            let mut guard = self.state.lock();
            Self::upsert_watched_inner(&mut guard, item);
        }
        if save_immediately {
            self.save_now();
        } else {
            self.schedule_save(500);
        }
        self.get_state()
    }

    pub fn remove_watched_anime(&self, anime_id: i64) -> Value {
        {
            let mut guard = self.state.lock();
            guard
                .watched_anime
                .retain(|x| val_i64(x.get("animeId")) != anime_id);
        }
        self.save_now();
        self.get_state()
    }

    pub fn toggle_watched_anime(self: &Arc<Self>, payload: &Value) -> Value {
        let id = val_i64(payload.get("animeId"));
        if id <= 0 {
            return self.get_state();
        }
        let exists = {
            let guard = self.state.lock();
            guard.watched_anime.iter().any(|x| val_i64(x.get("animeId")) == id)
        };
        if exists {
            self.remove_watched_anime(id)
        } else {
            let mut copy = payload.clone();
            if let Some(obj) = copy.as_object_mut() {
                if val_str(obj.get("source")).is_empty() {
                    obj.insert("source".to_string(), json!("manual"));
                }
            }
            self.upsert_watched_anime(&copy, true)
        }
    }

    pub fn mark_all_episodes_watched(&self, payload: &Value) -> Value {
        let id = val_i64(payload.get("animeId"));
        if id <= 0 {
            return self.get_state();
        }
        let key = id.to_string();
        let eps: Vec<String> = payload
            .get("episodes")
            .and_then(|v| v.as_array())
            .map(|arr| arr.iter().map(|x| val_str(Some(x))).filter(|s| !s.is_empty()).collect())
            .unwrap_or_default();

        {
            let mut guard = self.state.lock();
            let mut w_list = guard.watched_episodes.get(&key).cloned().unwrap_or_default();
            let mut c_list = guard.checked_episodes.get(&key).cloned().unwrap_or_default();
            for ep in &eps {
                if !w_list.contains(ep) {
                    w_list.push(ep.clone());
                }
                if !c_list.contains(ep) {
                    c_list.push(ep.clone());
                }
            }
            guard.watched_episodes.insert(key.clone(), w_list);
            guard.checked_episodes.insert(key, c_list);

            let total_eps = val_i64(payload.get("totalEpisodes")).max(eps.len() as i64);
            Self::upsert_watched_inner(
                &mut guard,
                &json!({
                    "animeId": id,
                    "animeUrl": val_str(payload.get("animeUrl")),
                    "title": val_str(payload.get("title")),
                    "poster": val_str(payload.get("poster")),
                    "year": payload.get("year").cloned().unwrap_or(Value::Null),
                    "type": val_str(payload.get("type")),
                    "rating": payload.get("rating").cloned().unwrap_or(Value::Null),
                    "totalEpisodes": total_eps,
                    "source": "auto",
                }),
            );
        }
        self.save_now();
        self.get_state()
    }

    pub fn add_unresolved_items(self: &Arc<Self>, raw_queries: &[String]) -> Vec<Value> {
        let now = now_ms();
        let mut added = Vec::new();
        {
            let mut guard = self.state.lock();
            let mut existing_raw: HashSet<String> = guard
                .unresolved_watched
                .iter()
                .map(|u| val_str(u.get("rawQuery")).trim().to_lowercase())
                .filter(|s| !s.is_empty())
                .collect();

            for (idx, q) in raw_queries.iter().enumerate() {
                let clean = q.trim();
                if clean.is_empty() {
                    continue;
                }
                let lower = clean.to_lowercase();
                if existing_raw.contains(&lower) {
                    if let Some(prev) = guard.unresolved_watched.iter_mut().find(|u| {
                        val_str(u.get("rawQuery")).trim().to_lowercase() == lower
                    }) {
                        if val_str(prev.get("status")) == "not_found" {
                            if let Some(obj) = prev.as_object_mut() {
                                obj.insert("status".to_string(), json!("pending"));
                                obj.insert("reason".to_string(), json!("Повторный поиск в фоне..."));
                            }
                            added.push(prev.clone());
                        }
                    }
                    continue;
                }
                existing_raw.insert(lower);
                let mut rand_buf = [0u8; 4];
                let _ = getrandom::getrandom(&mut rand_buf);
                let suffix = u32::from_le_bytes(rand_buf);
                let item = json!({
                    "id": format!("unres_{now}_{idx}_{suffix:08x}"),
                    "rawQuery": clean,
                    "status": "pending",
                    "reason": "Ожидает фонового поиска...",
                    "bestGuess": Value::Null,
                    "addedAt": now,
                    "checkedAt": Value::Null,
                });
                guard.unresolved_watched.insert(0, item.clone());
                added.push(item);
            }
        }
        self.schedule_save(400);
        added
    }

    pub fn get_unresolved_by_id(&self, id: &str) -> Option<Value> {
        let guard = self.state.lock();
        guard
            .unresolved_watched
            .iter()
            .find(|u| val_str(u.get("id")) == id)
            .cloned()
    }

    pub fn get_pending_unresolved(&self) -> Vec<Value> {
        let guard = self.state.lock();
        guard
            .unresolved_watched
            .iter()
            .filter(|u| matches!(val_str(u.get("status")).as_str(), "pending" | "searching"))
            .cloned()
            .collect()
    }

    /// Atomically claims the next `"pending"` item, transitions it to `"searching"`,
    /// and returns `(id, raw_query)` without cloning the full `SessionState`.
    pub fn claim_next_pending_unresolved(&self) -> Option<(String, String)> {
        let mut guard = self.state.lock();
        for u in &mut guard.unresolved_watched {
            if val_str(u.get("status")) == "pending" {
                let id = val_str(u.get("id"));
                let raw_query = val_str(u.get("rawQuery"));
                if let Some(obj) = u.as_object_mut() {
                    obj.insert("status".to_string(), json!("searching"));
                    obj.insert("checkedAt".to_string(), json!(now_ms()));
                }
                if !id.is_empty() && !raw_query.is_empty() {
                    return Some((id, raw_query));
                }
            }
        }
        None
    }

    pub fn count_pending_or_searching(&self) -> usize {
        let guard = self.state.lock();
        guard
            .unresolved_watched
            .iter()
            .filter(|u| matches!(val_str(u.get("status")).as_str(), "pending" | "searching"))
            .count()
    }

    /// Atomically completes a background search ONLY if the item was NOT deleted or edited/retried
    /// by the user while network I/O was in flight.
    pub fn finish_unresolved_search_if_active(
        self: &Arc<Self>,
        id: &str,
        expected_raw_query: &str,
        matched_entry: Option<&Value>,
        not_found_patch: Option<&Value>,
    ) -> bool {
        let applied = {
            let mut guard = self.state.lock();
            let pos = guard.unresolved_watched.iter().position(|u| {
                val_str(u.get("id")) == id
                    && val_str(u.get("status")) == "searching"
                    && val_str(u.get("rawQuery")) == expected_raw_query
            });
            let Some(idx) = pos else {
                return false;
            };

            if let Some(entry) = matched_entry {
                guard.unresolved_watched.remove(idx);
                Self::upsert_watched_inner(&mut guard, entry);
                true
            } else if let Some(patch) = not_found_patch {
                if let (Some(obj), Some(p_obj)) =
                    (guard.unresolved_watched[idx].as_object_mut(), patch.as_object())
                {
                    for (k, v) in p_obj {
                        obj.insert(k.clone(), v.clone());
                    }
                    obj.insert("checkedAt".to_string(), json!(now_ms()));
                }
                true
            } else {
                false
            }
        };
        if applied {
            self.schedule_save(500);
        }
        applied
    }

    pub fn update_unresolved_item(self: &Arc<Self>, id: &str, patch: &Value, save_now_flag: bool) {
        {
            let mut guard = self.state.lock();
            if let Some(item) = guard
                .unresolved_watched
                .iter_mut()
                .find(|u| val_str(u.get("id")) == id)
            {
                if let (Some(obj), Some(p_obj)) = (item.as_object_mut(), patch.as_object()) {
                    for (k, v) in p_obj {
                        obj.insert(k.clone(), v.clone());
                    }
                    obj.insert("checkedAt".to_string(), json!(now_ms()));
                }
            }
        }
        if save_now_flag {
            self.save_now();
        } else {
            self.schedule_save(500);
        }
    }

    pub fn remove_unresolved_item(self: &Arc<Self>, id: &str, save_now_flag: bool) -> Value {
        {
            let mut guard = self.state.lock();
            guard
                .unresolved_watched
                .retain(|u| val_str(u.get("id")) != id);
        }
        if save_now_flag {
            self.save_now();
        } else {
            self.schedule_save(500);
        }
        self.get_state()
    }

    pub fn clear_unresolved_watched(&self) -> Value {
        {
            let mut guard = self.state.lock();
            guard.unresolved_watched.retain(|u| {
                matches!(val_str(u.get("status")).as_str(), "pending" | "searching")
            });
        }
        self.save_now();
        self.get_state()
    }

    pub fn update_progress(self: &Arc<Self>, payload: &Value) -> Value {
        let anime_id = val_i64(payload.get("animeId"));
        if anime_id <= 0 {
            return self.get_state();
        }
        let key = anime_id.to_string();
        let now = now_ms();
        let ep_raw = val_str(payload.get("episode"));
        let ep = if ep_raw.is_empty() { "1".to_string() } else { ep_raw };
        let current_time = (val_f64(payload.get("currentTime")).floor() as i64).max(0);
        let duration = (val_f64(payload.get("duration")).floor() as i64).max(0);

        {
            let mut guard = self.state.lock();
            Self::remember_anime_meta_inner(&mut guard, anime_id, payload);

            let record_check = payload.get("recordCheck").and_then(|v| v.as_bool()).unwrap_or(true);
            if record_check {
                let list = guard.checked_episodes.entry(key.clone()).or_default();
                if !list.contains(&ep) {
                    list.push(ep.clone());
                }
            }

            let prev_pref = guard
                .anime_preferences
                .get(&key)
                .cloned()
                .unwrap_or_else(|| json!({ "times": {}, "durations": {} }));
            let mut times = prev_pref
                .get("times")
                .and_then(|v| v.as_object())
                .cloned()
                .unwrap_or_default();
            let mut durations = prev_pref
                .get("durations")
                .and_then(|v| v.as_object())
                .cloned()
                .unwrap_or_default();

            if current_time > 0 || !times.contains_key(&ep) {
                times.insert(ep.clone(), json!(current_time));
            }
            if duration > 0 {
                durations.insert(ep.clone(), json!(duration));
            }

            if duration >= 120 && (current_time as f64) / (duration as f64) >= EPISODE_WATCHED_THRESHOLD {
                let w_list = guard.watched_episodes.entry(key.clone()).or_default();
                if !w_list.contains(&ep) {
                    w_list.push(ep.clone());
                }
            }
            if duration >= 120
                && ((current_time as f64) / (duration as f64) >= 0.92 || duration - current_time <= 25)
            {
                times.insert(ep.clone(), json!(0));
            }

            let dubbing = val_non_empty_str(payload.get("dubbing"), prev_pref.get("dubbing"), "");
            let player = val_non_empty_str(payload.get("player"), prev_pref.get("player"), "");
            let video_id = val_truthy_keep(payload.get("videoId"), prev_pref.get("videoId"));
            let saved_ep_time = val_i64(times.get(&ep)).max(0);
            let saved_ep_dur = {
                let d = val_i64(durations.get(&ep));
                if d > 0 { d } else { duration.max(0) }
            };

            let mut next_pref_obj = prev_pref.as_object().cloned().unwrap_or_default();
            next_pref_obj.insert("episode".to_string(), json!(ep));
            next_pref_obj.insert("dubbing".to_string(), json!(dubbing));
            next_pref_obj.insert("player".to_string(), json!(player));
            next_pref_obj.insert("videoId".to_string(), video_id.clone());
            next_pref_obj.insert("times".to_string(), Value::Object(times));
            next_pref_obj.insert("durations".to_string(), Value::Object(durations));
            next_pref_obj.insert("updatedAt".to_string(), json!(now));
            guard
                .anime_preferences
                .insert(key.clone(), Value::Object(next_pref_obj));

            let auto_completed = Self::evaluate_auto_watched_inner(&mut guard, anime_id, payload);
            let force_stack = payload.get("forceStack").and_then(|v| v.as_bool()).unwrap_or(false);

            if auto_completed && !force_stack {
                Self::remove_from_stack_inner(&mut guard, anime_id);
            } else {
                guard.last_session = json!({
                    "animeId": anime_id,
                    "animeUrl": val_str(payload.get("animeUrl")),
                    "title": val_str(payload.get("title")),
                    "poster": val_str(payload.get("poster")),
                    "year": val_truthy_keep(payload.get("year"), None),
                    "type": val_str(payload.get("type")),
                    "totalEpisodes": val_i64(payload.get("totalEpisodes")).max(0),
                    "airedEpisodes": val_i64(payload.get("airedEpisodes")).max(0),
                    "episode": ep,
                    "videoId": val_truthy_keep(payload.get("videoId"), None),
                    "dubbing": dubbing,
                    "player": player,
                    "iframeUrl": val_str(payload.get("iframeUrl")),
                    "currentTime": saved_ep_time,
                    "duration": saved_ep_dur,
                    "updatedAt": now,
                });

                let existing_idx = guard
                    .active_stack
                    .iter()
                    .position(|item| val_i64(item.get("animeId")) == anime_id);
                let from_playback = payload.get("fromPlayback").and_then(|v| v.as_bool()).unwrap_or(false);
                let should_be_in_stack = existing_idx.is_some()
                    || force_stack
                    || (guard.settings.auto_add_watching_to_stack && from_playback);

                if should_be_in_stack {
                    let prev_item = existing_idx
                        .map(|idx| guard.active_stack[idx].clone())
                        .unwrap_or_else(|| json!({}));
                    let pinned = payload
                        .get("pinned")
                        .and_then(|v| v.as_bool())
                        .unwrap_or_else(|| prev_item.get("pinned").and_then(|v| v.as_bool()).unwrap_or(false));
                    let added_at = {
                        let p = val_i64(prev_item.get("addedAt"));
                        if p > 0 { p as u64 } else { now }
                    };
                    let total_eps = {
                        let t = val_i64(payload.get("totalEpisodes"));
                        if t > 0 { t } else { val_i64(prev_item.get("totalEpisodes")).max(0) }
                    };
                    let aired_eps = {
                        let a = val_i64(payload.get("airedEpisodes"));
                        if a > 0 { a } else { val_i64(prev_item.get("airedEpisodes")).max(0) }
                    };
                    let dur_final = if saved_ep_dur > 0 {
                        saved_ep_dur
                    } else {
                        val_i64(prev_item.get("duration")).max(0)
                    };
                    let default_title = format!("Аниме #{anime_id}");
                    let mut item_obj = prev_item.as_object().cloned().unwrap_or_default();
                    let patch_item = json!({
                        "animeId": anime_id,
                        "animeUrl": val_non_empty_str(payload.get("animeUrl"), prev_item.get("animeUrl"), ""),
                        "title": val_non_empty_str(payload.get("title"), prev_item.get("title"), &default_title),
                        "poster": val_non_empty_str(payload.get("poster"), prev_item.get("poster"), ""),
                        "year": val_truthy_keep(payload.get("year"), prev_item.get("year")),
                        "type": val_non_empty_str(payload.get("type"), prev_item.get("type"), ""),
                        "rating": val_truthy_keep(payload.get("rating"), prev_item.get("rating")),
                        "totalEpisodes": total_eps,
                        "airedEpisodes": aired_eps,
                        "episode": ep,
                        "videoId": val_truthy_keep(payload.get("videoId"), prev_item.get("videoId")),
                        "dubbing": if !dubbing.is_empty() { dubbing } else { val_str(prev_item.get("dubbing")) },
                        "player": if !player.is_empty() { player } else { val_str(prev_item.get("player")) },
                        "iframeUrl": val_non_empty_str(payload.get("iframeUrl"), prev_item.get("iframeUrl"), ""),
                        "currentTime": saved_ep_time,
                        "duration": dur_final,
                        "pinned": pinned,
                        "addedAt": added_at,
                        "updatedAt": now,
                    });
                    if let Some(po) = patch_item.as_object() {
                        for (k, v) in po {
                            item_obj.insert(k.clone(), v.clone());
                        }
                    }
                    if let Some(idx) = existing_idx {
                        guard.active_stack.remove(idx);
                    }
                    guard.active_stack.insert(0, Value::Object(item_obj));
                    Self::sort_stack_inner(&mut guard.active_stack);
                }
            }
        }

        self.schedule_save(800);
        self.get_state()
    }

    pub fn add_to_stack(self: &Arc<Self>, anime_item: &Value) -> Value {
        let anime_id = val_i64(anime_item.get("animeId"));
        if anime_id <= 0 {
            return self.get_state();
        }
        let key = anime_id.to_string();
        let pref = {
            let guard = self.state.lock();
            guard.anime_preferences.get(&key).cloned().unwrap_or_else(|| json!({}))
        };
        let ep = val_non_empty_str(anime_item.get("episode"), pref.get("episode"), "1");
        let cur_time = anime_item
            .get("currentTime")
            .filter(|v| !v.is_null())
            .cloned()
            .or_else(|| pref.get("times").and_then(|t| t.get(&ep)).cloned())
            .unwrap_or_else(|| json!(0));
        let dur = anime_item
            .get("duration")
            .filter(|v| !v.is_null())
            .cloned()
            .or_else(|| pref.get("durations").and_then(|d| d.get(&ep)).cloned())
            .unwrap_or_else(|| json!(0));

        let mut merged = anime_item.as_object().cloned().unwrap_or_default();
        merged.insert("episode".to_string(), json!(ep));
        merged.insert(
            "dubbing".to_string(),
            json!(val_non_empty_str(anime_item.get("dubbing"), pref.get("dubbing"), "")),
        );
        merged.insert(
            "player".to_string(),
            json!(val_non_empty_str(anime_item.get("player"), pref.get("player"), "")),
        );
        merged.insert("currentTime".to_string(), cur_time);
        merged.insert("duration".to_string(), dur);
        merged.insert("recordCheck".to_string(), json!(false));
        merged.insert("forceStack".to_string(), json!(true));

        self.update_progress(&Value::Object(merged))
    }

    pub fn remove_from_stack(&self, anime_id: i64) -> Value {
        {
            let mut guard = self.state.lock();
            guard
                .active_stack
                .retain(|item| val_i64(item.get("animeId")) != anime_id);
            if val_i64(guard.last_session.get("animeId")) == anime_id {
                guard.last_session = guard.active_stack.first().cloned().unwrap_or(Value::Null);
            }
        }
        self.save_now();
        self.get_state()
    }

    pub fn toggle_pin_stack(&self, anime_id: i64) -> Value {
        let mut changed = false;
        {
            let mut guard = self.state.lock();
            if let Some(item) = guard
                .active_stack
                .iter_mut()
                .find(|x| val_i64(x.get("animeId")) == anime_id)
            {
                let cur = item.get("pinned").and_then(|v| v.as_bool()).unwrap_or(false);
                if let Some(obj) = item.as_object_mut() {
                    obj.insert("pinned".to_string(), json!(!cur));
                    obj.insert("updatedAt".to_string(), json!(now_ms()));
                }
                changed = true;
            }
            if changed {
                Self::sort_stack_inner(&mut guard.active_stack);
            }
        }
        if changed {
            self.save_now();
        }
        self.get_state()
    }

    pub fn clear_stack(&self) -> Value {
        {
            let mut guard = self.state.lock();
            guard.active_stack.clear();
            guard.last_session = Value::Null;
        }
        self.save_now();
        self.get_state()
    }

    pub fn toggle_episode_watched(&self, anime_id: i64, episode: &str, anime_meta: &Value) -> Value {
        let key = anime_id.to_string();
        let ep = episode.to_string();
        {
            let mut guard = self.state.lock();
            let mut added = false;
            {
                let list = guard.watched_episodes.entry(key.clone()).or_default();
                if let Some(pos) = list.iter().position(|x| x == &ep) {
                    list.remove(pos);
                } else {
                    list.push(ep.clone());
                    added = true;
                }
            }
            if added {
                let checked = guard.checked_episodes.entry(key).or_default();
                if !checked.contains(&ep) {
                    checked.push(ep);
                }
                let mut meta = anime_meta.as_object().cloned().unwrap_or_default();
                meta.insert("explicitCheck".to_string(), json!(true));
                Self::evaluate_auto_watched_inner(&mut guard, anime_id, &Value::Object(meta));
            }
        }
        self.save_now();
        self.get_state()
    }

    pub fn record_episode_checked(self: &Arc<Self>, anime_id: i64, episode: &str, anime_meta: &Value) -> Value {
        let key = anime_id.to_string();
        let ep = episode.to_string();
        {
            let mut guard = self.state.lock();
            {
                let checked = guard.checked_episodes.entry(key).or_default();
                if !checked.contains(&ep) {
                    checked.push(ep);
                }
            }
            let mut meta = anime_meta.as_object().cloned().unwrap_or_default();
            let exp = anime_meta
                .get("explicitCheck")
                .and_then(|v| v.as_bool())
                .unwrap_or(false);
            meta.insert("explicitCheck".to_string(), json!(exp));
            Self::evaluate_auto_watched_inner(&mut guard, anime_id, &Value::Object(meta));
        }
        self.schedule_save(600);
        self.get_state()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_dir(name: &str) -> PathBuf {
        let mut p = std::env::temp_dir();
        let mut rnd = [0u8; 4];
        let _ = getrandom::getrandom(&mut rnd);
        p.push(format!("yummy_test_{name}_{:08x}", u32::from_le_bytes(rnd)));
        let _ = fs::create_dir_all(&p);
        p
    }

    #[test]
    fn migrates_legacy_electron_json_with_mixed_types_and_creates_bak() {
        let dir = temp_dir("legacy");
        let legacy = json!({
            "activeStack": [
                { "animeId": 1506, "title": "Вайолет Эвергарден", "episode": 5, "rating": 8.92, "year": "2018", "pinned": true }
            ],
            "watchedEpisodes": {
                "1506": [1, "2", 3]
            },
            "settings": {
                "adblockEnabled": false,
                "catalogView": "list",
                "customExtraFlag": 123
            },
            "stats": { "adsBlocked": "42" },
            "legacyField": "preserved"
        });
        fs::write(dir.join("session-state.json"), serde_json::to_string(&legacy).unwrap()).unwrap();

        let store = SessionStore::new(&dir);
        let st = store.get_state();
        assert_eq!(st["activeStack"].as_array().unwrap().len(), 1);
        assert_eq!(st["watchedEpisodes"]["1506"], json!(["1", "2", "3"]));
        assert_eq!(st["settings"]["adblockEnabled"], json!(false));
        assert_eq!(st["settings"]["catalogView"], json!("list"));
        assert_eq!(st["settings"]["aiPresetMode"], json!("recommended"));
        assert_eq!(st["stats"]["adsBlocked"], json!(42));
        assert_eq!(st["legacyField"], json!("preserved"));

        store.update_settings(&json!({ "alwaysOnTop": true }));
        assert!(dir.join("session-state.json.bak").exists());
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn resets_completed_episode_timestamp_and_promotes_auto_watched_with_guards() {
        let dir = temp_dir("autowatch");
        let store = SessionStore::new(&dir);

        // 1. Episode >= 92% resets saved resume timestamp to 0 while recording watchedEpisodes
        let st = store.update_progress(&json!({
            "animeId": 777,
            "title": "Тестовое аниме",
            "episode": "1",
            "currentTime": 1415,
            "duration": 1422,
            "totalEpisodes": 3,
            "availableEpisodes": ["1", "2", "3"],
            "status": "released",
            "fromPlayback": true
        }));
        assert_eq!(st["animePreferences"]["777"]["times"]["1"], json!(0));
        assert_eq!(st["lastSession"]["currentTime"], json!(0));
        assert_eq!(st["watchedEpisodes"]["777"], json!(["1"]));
        assert_eq!(st["watchedAnime"].as_array().unwrap().len(), 0);

        // 2. Ongoing guard: checking episodes 1..2 when totalEpisodes is 12 does NOT auto-watch
        store.record_episode_checked(888, "1", &json!({
            "title": "Онгоинг",
            "status": "ongoing",
            "totalEpisodes": 12,
            "availableEpisodes": ["1", "2"]
        }));
        let st_ongoing = store.record_episode_checked(888, "2", &json!({
            "title": "Онгоинг",
            "status": "ongoing",
            "totalEpisodes": 12,
            "availableEpisodes": ["1", "2"]
        }));
        assert_eq!(st_ongoing["watchedAnime"].as_array().unwrap().len(), 0);

        // 3. Checking remaining episodes 2 & 3 of released 777 promotes it AND removes from activeStack!
        store.record_episode_checked(777, "2", &json!({ "availableEpisodes": ["1", "2", "3"] }));
        let st_done = store.record_episode_checked(777, "3", &json!({ "availableEpisodes": ["1", "2", "3"] }));
        assert_eq!(st_done["watchedAnime"].as_array().unwrap().len(), 1);
        assert_eq!(st_done["watchedAnime"][0]["animeId"], json!(777));
        assert_eq!(st_done["watchedAnime"][0]["source"], json!("auto"));
        assert!(!st_done["activeStack"].as_array().unwrap().iter().any(|x| x["animeId"] == json!(777)));

        // 4. 70% episode threshold & aiEnabled persistence
        let st_64 = store.update_progress(&json!({
            "animeId": 779,
            "title": "Порог 70%",
            "episode": "1",
            "currentTime": 900,
            "duration": 1400,
            "totalEpisodes": 2,
            "availableEpisodes": ["1", "2"],
            "status": "released",
            "fromPlayback": true
        }));
        assert!(!st_64["watchedEpisodes"]["779"].as_array().map(|a| a.contains(&json!("1"))).unwrap_or(false));
        let st_71 = store.update_progress(&json!({
            "animeId": 779,
            "episode": "1",
            "currentTime": 1000,
            "duration": 1400,
            "fromPlayback": true
        }));
        assert!(st_71["watchedEpisodes"]["779"].as_array().unwrap().contains(&json!("1")));

        store.update_settings(&json!({ "aiEnabled": true }));
        let reloaded = SessionStore::new(&dir);
        assert_eq!(reloaded.get_settings().ai_enabled, true);

        let _ = fs::remove_dir_all(&dir);
    }
}
