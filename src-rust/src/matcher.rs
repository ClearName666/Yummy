use crate::api::ApiService;
use crate::session::SessionStore;
use parking_lot::Mutex;
use regex::Regex;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, OnceLock};
use std::time::Duration;
use tokio::sync::Mutex as AsyncMutex;

pub fn convert_en_layout_to_ru(s: &str) -> String {
    let has_ascii_alpha = s.chars().any(|c| c.is_ascii_alphabetic());
    let has_cyrillic = s.chars().any(|c| ('\u{0400}'..='\u{04FF}').contains(&c));
    if !has_ascii_alpha || has_cyrillic {
        return String::new();
    }

    let map_lower = |c: char| -> Option<char> {
        match c {
            'q' => Some('й'),
            'w' => Some('ц'),
            'e' => Some('у'),
            'r' => Some('к'),
            't' => Some('е'),
            'y' => Some('н'),
            'u' => Some('г'),
            'i' => Some('ш'),
            'o' => Some('щ'),
            'p' => Some('з'),
            '[' => Some('х'),
            ']' => Some('ъ'),
            'a' => Some('ф'),
            's' => Some('ы'),
            'd' => Some('в'),
            'f' => Some('а'),
            'g' => Some('п'),
            'h' => Some('р'),
            'j' => Some('о'),
            'k' => Some('л'),
            'l' => Some('д'),
            ';' => Some('ж'),
            '\'' => Some('э'),
            'z' => Some('я'),
            'x' => Some('ч'),
            'c' => Some('с'),
            'v' => Some('м'),
            'b' => Some('и'),
            'n' => Some('т'),
            'm' => Some('ь'),
            ',' => Some('б'),
            '.' => Some('ю'),
            _ => None,
        }
    };

    let mut out = String::with_capacity(s.len() * 2);
    for ch in s.chars() {
        let lower = ch.to_ascii_lowercase();
        if let Some(mapped) = map_lower(lower) {
            if ch.is_ascii_uppercase() {
                for up in mapped.to_uppercase() {
                    out.push(up);
                }
            } else {
                out.push(mapped);
            }
        } else {
            out.push(ch);
        }
    }
    out
}

pub fn clean_single_raw_entry(raw: &str) -> String {
    let mut s = raw.trim().to_string();
    if s.is_empty() {
        return String::new();
    }

    static RE_YUMMY_URL: OnceLock<Regex> = OnceLock::new();
    static RE_SHIKI_URL: OnceLock<Regex> = OnceLock::new();
    static RE_LEAD_BULLET: OnceLock<Regex> = OnceLock::new();
    static RE_TRAIL_RATING: OnceLock<Regex> = OnceLock::new();
    static RE_TRAIL_STATUS: OnceLock<Regex> = OnceLock::new();
    static RE_QUOTES: OnceLock<Regex> = OnceLock::new();
    static RE_SPACES: OnceLock<Regex> = OnceLock::new();

    if let Some(caps) = RE_YUMMY_URL
        .get_or_init(|| Regex::new(r"(?i)yummyani\.[a-z]+/catalog/item/([a-z0-9_-]+)").unwrap())
        .captures(&s)
    {
        if let Some(m) = caps.get(1) {
            return m.as_str().replace(['-', '_'], " ").trim().to_string();
        }
    }
    if let Some(caps) = RE_SHIKI_URL
        .get_or_init(|| Regex::new(r"(?i)shikimori\.[a-z]+/animes/[a-z]?\d+-([a-z0-9_-]+)").unwrap())
        .captures(&s)
    {
        if let Some(m) = caps.get(1) {
            return m.as_str().replace(['-', '_'], " ").trim().to_string();
        }
    }

    s = RE_LEAD_BULLET
        .get_or_init(|| {
            Regex::new(r"^\s*(?:\[[xX✓vV\s]\]\s*)?(?:[#№]?\s*\d{1,4}\s*[.):\-–—]+\s*|[-*•·▪►✓✔+]+\s*)")
                .unwrap()
        })
        .replace(&s, "")
        .trim()
        .to_string();

    s = RE_TRAIL_RATING
        .get_or_init(|| {
            Regex::new(r"(?i)\s*(?:[-–—:]\s*)?(?:\(\s*\d+(?:[.,]\d+)?\s*(?:/\s*10|из\s*10|★|\*)\s*\)|\b\d+(?:[.,]\d+)?\s*/\s*10\b)")
                .unwrap()
        })
        .replace_all(&s, "")
        .to_string();

    s = RE_TRAIL_STATUS
        .get_or_init(|| {
            Regex::new(r"(?i)\s*(?:[-–—]\s*)?(?:\(|\[)?\s*(?:просмотрено|просмотрен|посмотрел[аи]?|watched|completed|done|✓|✔)\s*(?:\)|\])?\s*$")
                .unwrap()
        })
        .replace(&s, "")
        .to_string();

    s = RE_QUOTES
        .get_or_init(|| Regex::new(r#"^["«„']+|["»“']+$"#).unwrap())
        .replace_all(&s, "")
        .to_string();

    RE_SPACES
        .get_or_init(|| Regex::new(r"\s{2,}").unwrap())
        .replace_all(s.trim(), " ")
        .trim()
        .to_string()
}

pub fn parse_arbitrary_anime_input(raw_text: &str) -> Vec<String> {
    if raw_text.trim().is_empty() {
        return Vec::new();
    }

    // Split inline numbered items like "1. Наруто 2. Блич 3) Ван Пис" without regex lookahead
    static RE_INLINE_NUM: OnceLock<Regex> = OnceLock::new();
    let pre_split = RE_INLINE_NUM
        .get_or_init(|| Regex::new(r"\s+([#№]?\d{1,3}[.)]\s+[А-ЯЁA-Z])").unwrap())
        .replace_all(raw_text, "\n$1")
        .to_string();

    let mut chunks = Vec::new();
    let mut buf = String::new();
    let mut quote_depth = 0u8;

    for ch in pre_split.chars() {
        if ch == '«' || ch == '"' {
            quote_depth = if quote_depth != 0 { 0 } else { 1 };
        } else if ch == '»' {
            quote_depth = 0;
        }
        let is_hard_sep = matches!(ch, '\n' | '\r' | ';' | '|' | '\t' | '•');
        let is_comma_sep = ch == ',' && quote_depth == 0;
        if is_hard_sep || is_comma_sep {
            if !buf.trim().is_empty() {
                chunks.push(std::mem::take(&mut buf));
            } else {
                buf.clear();
            }
        } else {
            buf.push(ch);
        }
    }
    if !buf.trim().is_empty() {
        chunks.push(buf);
    }

    let mut seen = HashSet::new();
    let mut result = Vec::new();
    for raw_chunk in chunks {
        let cleaned = clean_single_raw_entry(&raw_chunk);
        if cleaned.chars().count() < 2 {
            continue;
        }
        if !cleaned.chars().any(|c| c.is_alphanumeric()) {
            continue;
        }
        let key = normalize_basic(&cleaned);
        if key.is_empty() || !seen.insert(key) {
            continue;
        }
        result.push(cleaned);
    }
    result
}

pub fn normalize_basic(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    let mut prev_space = true;
    for ch in s.chars() {
        for lower in ch.to_lowercase() {
            let mapped = if lower == 'ё' { 'е' } else { lower };
            if mapped.is_alphanumeric() {
                out.push(mapped);
                prev_space = false;
            } else if !prev_space {
                out.push(' ');
                prev_space = true;
            }
        }
    }
    out.trim().to_string()
}

pub fn collapse_double_letters(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    let mut prev: Option<char> = None;
    for ch in s.chars() {
        if prev != Some(ch) {
            out.push(ch);
            prev = Some(ch);
        }
    }
    out
}

pub fn to_phonetic_skeleton(s: &str) -> String {
    let norm = normalize_basic(s);
    let mut mapped = String::with_capacity(norm.len());
    for ch in norm.chars() {
        if ch.is_whitespace() || ch == 'ь' || ch == 'ъ' {
            continue;
        }
        let m = match ch {
            'й' | 'е' | 'ы' | 'я' => 'и',
            'о' | 'э' => 'а',
            'ю' => 'у',
            'д' => 'т',
            'б' => 'п',
            'з' => 'с',
            'г' => 'к',
            'в' => 'ф',
            'ж' | 'щ' => 'ш',
            other => other,
        };
        mapped.push(m);
    }
    collapse_double_letters(&mapped)
}

pub fn damerau_similarity(a: &str, b: &str) -> f64 {
    if a == b {
        return 1.0;
    }
    let ca: Vec<char> = a.chars().collect();
    let cb: Vec<char> = b.chars().collect();
    let la = ca.len();
    let lb = cb.len();
    if la == 0 || lb == 0 {
        return 0.0;
    }
    let max_len = la.max(lb);
    if la.abs_diff(lb) as f64 > (max_len as f64) * 0.65 {
        return 0.0;
    }

    let cols = lb + 1;
    let mut dp = vec![0u16; (la + 1) * cols];
    for i in 0..=la {
        dp[i * cols] = i as u16;
    }
    for j in 0..=lb {
        dp[j] = j as u16;
    }

    for i in 1..=la {
        for j in 1..=lb {
            let cost = if ca[i - 1] == cb[j - 1] { 0 } else { 1 };
            let mut val = (dp[(i - 1) * cols + j] + 1)
                .min(dp[i * cols + (j - 1)] + 1)
                .min(dp[(i - 1) * cols + (j - 1)] + cost);
            if i > 1 && j > 1 && ca[i - 1] == cb[j - 2] && ca[i - 2] == cb[j - 1] {
                val = val.min(dp[(i - 2) * cols + (j - 2)] + 1);
            }
            dp[i * cols + j] = val;
        }
    }

    (1.0 - (dp[la * cols + lb] as f64) / (max_len as f64)).max(0.0)
}

pub fn ngram_dice(a: &str, b: &str) -> f64 {
    if a == b {
        return 1.0;
    }
    let mut s1 = Vec::with_capacity(a.chars().count() + 2);
    s1.push(' ');
    s1.extend(a.chars());
    s1.push(' ');

    let mut s2 = Vec::with_capacity(b.chars().count() + 2);
    s2.push(' ');
    s2.extend(b.chars());
    s2.push(' ');

    if s1.len() < 3 || s2.len() < 3 {
        return damerau_similarity(a, b);
    }
    let n = if s1.len() >= 5 && s2.len() >= 5 { 3 } else { 2 };
    let mut counts: HashMap<&[char], usize> = HashMap::new();
    let count1 = s1.len() - n + 1;
    for i in 0..count1 {
        *counts.entry(&s1[i..i + n]).or_insert(0) += 1;
    }
    let mut intersection = 0usize;
    let count2 = s2.len() - n + 1;
    for i in 0..count2 {
        if let Some(c) = counts.get_mut(&s2[i..i + n]) {
            if *c > 0 {
                intersection += 1;
                *c -= 1;
            }
        }
    }
    (2.0 * intersection as f64) / ((count1 + count2) as f64)
}

fn extract_numbers(s: &str) -> Vec<String> {
    static RE_NUM: OnceLock<Regex> = OnceLock::new();
    RE_NUM
        .get_or_init(|| Regex::new(r"\d+").unwrap())
        .find_iter(s)
        .map(|m| m.as_str().to_string())
        .collect()
}

pub fn score_pair(query_norm: &str, cand_norm: &str) -> f64 {
    if query_norm.is_empty() || cand_norm.is_empty() {
        return 0.0;
    }
    if query_norm == cand_norm {
        return 1.0;
    }

    let q_no_space = collapse_double_letters(&query_norm.replace(' ', ""));
    let c_no_space = collapse_double_letters(&cand_norm.replace(' ', ""));
    if q_no_space == c_no_space && q_no_space.chars().count() >= 3 {
        return 0.98;
    }

    let q_skel = to_phonetic_skeleton(query_norm);
    let c_skel = to_phonetic_skeleton(cand_norm);
    if !q_skel.is_empty() && q_skel == c_skel && q_skel.chars().count() >= 4 {
        return 0.95;
    }

    let dl_raw = damerau_similarity(&q_no_space, &c_no_space);
    let dl_skel = if !q_skel.is_empty() && !c_skel.is_empty() {
        damerau_similarity(&q_skel, &c_skel)
    } else {
        0.0
    };
    let dice = ngram_dice(query_norm, cand_norm);

    let q_words: Vec<&str> = query_norm
        .split(' ')
        .filter(|w| w.chars().count() >= 2)
        .collect();
    let c_words: Vec<&str> = cand_norm
        .split(' ')
        .filter(|w| w.chars().count() >= 2)
        .collect();
    let mut word_score = 0.0;
    if !q_words.is_empty() && !c_words.is_empty() {
        let mut sum_best = 0.0;
        for qw in &q_words {
            let mut best_w = 0.0f64;
            let qw_skel = to_phonetic_skeleton(qw);
            let qw_skel_len = qw_skel.chars().count();
            let qw_col = collapse_double_letters(qw);
            for cw in &c_words {
                let s1 = damerau_similarity(&qw_col, &collapse_double_letters(cw));
                let s2 = if qw_skel_len >= 3 {
                    damerau_similarity(&qw_skel, &to_phonetic_skeleton(cw)) * 0.97
                } else {
                    0.0
                };
                best_w = best_w.max(s1).max(s2);
            }
            sum_best += best_w;
        }
        let recall = sum_best / (q_words.len() as f64);
        let len_penalty = if c_words.len() > q_words.len() + 2 {
            (1.0 - ((c_words.len() - q_words.len()) as f64) * 0.045).max(0.78)
        } else {
            1.0
        };
        word_score = recall * len_penalty;
    }

    let mut combined = (dl_raw * 0.62 + dice * 0.38)
        .max(dl_skel * 0.65 + dice * 0.35)
        .max(word_score * 0.88 + dice * 0.12);

    let q_nums = extract_numbers(query_norm);
    let c_nums = extract_numbers(cand_norm);
    if !q_nums.is_empty() {
        let all_present = q_nums.iter().all(|n| c_nums.contains(n));
        combined += if all_present { 0.04 } else { -0.10 };
    } else if !c_nums.is_empty() {
        combined -= 0.045;
    }

    combined.clamp(0.0, 1.0)
}

pub fn score_candidate_anime(query_variants: &[String], anime: &Value) -> f64 {
    let Some(main_title) = anime.get("title").and_then(|v| v.as_str()).filter(|s| !s.is_empty()) else {
        return 0.0;
    };
    let mut titles: Vec<String> = vec![main_title.to_string()];
    if let Some(Value::Array(others)) = anime.get("other_titles") {
        for t in others {
            if let Some(s) = t.as_str() {
                if !s.is_empty() {
                    titles.push(s.to_string());
                }
            }
        }
    }
    if let Some(slug) = anime.get("anime_url").and_then(|v| v.as_str()) {
        if !slug.is_empty() {
            titles.push(slug.replace(['-', '_'], " "));
        }
    }

    let mut best = 0.0f64;
    'outer: for qv in query_variants {
        for title in &titles {
            let s = score_pair(qv, &normalize_basic(title));
            if s > best {
                best = s;
            }
            if best >= 0.99 {
                break 'outer;
            }
        }
    }

    let short_type = anime
        .get("type")
        .and_then(|t| t.get("shortname").or_else(|| t.get("alias")))
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_lowercase();
    if best > 0.6
        && (short_type.contains("спешл")
            || short_type.contains("special")
            || short_type.contains("ova")
            || short_type.contains("ona"))
        && !query_variants
            .iter()
            .any(|q| q.contains("ova") || q.contains("спешл") || q.contains("ова"))
    {
        best -= 0.015;
    }

    best.clamp(0.0, 1.0)
}

fn get_poster_url(anime: &Value) -> String {
    if let Some(s) = anime.get("poster").and_then(|v| v.as_str()) {
        return s.to_string();
    }
    if let Some(obj) = anime.get("poster").and_then(|v| v.as_object()) {
        for k in ["card", "big", "huge", "medium", "fullsize"] {
            if let Some(s) = obj.get(k).and_then(|v| v.as_str()) {
                if !s.is_empty() {
                    return s.to_string();
                }
            }
        }
    }
    String::new()
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct MatcherStats {
    pub running: bool,
    pub processed: usize,
    pub total: usize,
    #[serde(rename = "matchedCount")]
    pub matched_count: usize,
    #[serde(rename = "notFoundCount")]
    pub not_found_count: usize,
    #[serde(rename = "currentQuery")]
    pub current_query: String,
}

#[derive(Debug, Clone)]
pub struct SingleMatchResult {
    pub matched: bool,
    pub score: f64,
    pub best_candidate: Option<Value>,
}

pub struct WatchedMatcherService {
    api: Arc<ApiService>,
    store: Arc<SessionStore>,
    on_status: Arc<dyn Fn(Value) + Send + Sync>,
    popular_index: AsyncMutex<Option<Vec<Value>>>,
    is_processing: AtomicBool,
    stats: Mutex<MatcherStats>,
}

impl WatchedMatcherService {
    pub fn new(
        api: Arc<ApiService>,
        store: Arc<SessionStore>,
        on_status: impl Fn(Value) + Send + Sync + 'static,
    ) -> Arc<Self> {
        Arc::new(Self {
            api,
            store,
            on_status: Arc::new(on_status),
            popular_index: AsyncMutex::new(None),
            is_processing: AtomicBool::new(false),
            stats: Mutex::new(MatcherStats::default()),
        })
    }

    pub fn get_status(&self) -> Value {
        let guard = self.stats.lock();
        serde_json::to_value(&*guard).unwrap_or_else(|_| json!({}))
    }

    fn emit(&self, include_session: bool) {
        let mut val = self.get_status();
        if include_session {
            if let Some(obj) = val.as_object_mut() {
                obj.insert("sessionState".to_string(), self.store.get_state());
            }
        }
        (self.on_status)(val);
    }

    async fn ensure_popular_index(&self) -> Vec<Value> {
        let mut guard = self.popular_index.lock().await;
        if let Some(cached) = &*guard {
            return cached.clone();
        }

        let f1 = json!({ "sort": "top", "limit": 100, "offset": 0 });
        let f2 = json!({ "sort": "top", "limit": 100, "offset": 100 });
        let f3 = json!({ "sort": "views", "limit": 100, "offset": 0 });
        let (p1, p2, p3) = tokio::join!(
            self.api.query_catalog(Some(&f1)),
            self.api.query_catalog(Some(&f2)),
            self.api.query_catalog(Some(&f3)),
        );

        let mut map: HashMap<i64, Value> = HashMap::new();
        for res in [p1, p2, p3] {
            if let Ok(Value::Array(arr)) = res {
                for a in arr {
                    let id = a.get("anime_id").and_then(|v| v.as_i64()).unwrap_or(0);
                    if id > 0 {
                        map.entry(id).or_insert(a);
                    }
                }
            }
        }
        let list: Vec<Value> = map.into_values().collect();
        *guard = Some(list.clone());
        list
    }

    async fn query_shikimori_fallback(&self, query: &str) -> Vec<Value> {
        let encoded =
            percent_encoding::utf8_percent_encode(query, percent_encoding::NON_ALPHANUMERIC);
        let url = format!("https://shikimori.one/api/animes?search={encoded}&limit=5");
        let Ok(resp) = self
            .api
            .client()
            .get(&url)
            .header("Accept", "application/json")
            .header("User-Agent", "YummyOLED-Desktop/2.0")
            .timeout(Duration::from_millis(5500))
            .send()
            .await
        else {
            return Vec::new();
        };
        if !resp.status().is_success() {
            return Vec::new();
        }
        resp.json::<Value>()
            .await
            .ok()
            .and_then(|v| v.as_array().cloned())
            .unwrap_or_default()
    }

    pub async fn resolve_single_title(&self, raw_query: &str) -> SingleMatchResult {
        let cleaned_opt = clean_single_raw_entry(raw_query);
        let cleaned = if cleaned_opt.is_empty() {
            raw_query.trim().to_string()
        } else {
            cleaned_opt
        };
        let norm_primary = normalize_basic(&cleaned);
        if norm_primary.chars().count() < 2 {
            return SingleMatchResult {
                matched: false,
                score: 0.0,
                best_candidate: None,
            };
        }

        static RE_PARENS: OnceLock<Regex> = OnceLock::new();
        let without_parens = normalize_basic(
            &RE_PARENS
                .get_or_init(|| Regex::new(r"\([^)]*\)|\[[^\]]*\]").unwrap())
                .replace_all(&cleaned, " "),
        );
        let ru_layout_fixed = normalize_basic(&convert_en_layout_to_ru(&cleaned));

        let mut query_variants: Vec<String> = Vec::new();
        for v in [&norm_primary, &without_parens, &ru_layout_fixed] {
            if v.chars().count() >= 2 && !query_variants.contains(v) {
                query_variants.push(v.clone());
            }
        }

        let mut candidate_map: HashMap<i64, Value> = HashMap::new();
        let add_candidates = |map: &mut HashMap<i64, Value>, list: Vec<Value>| {
            for a in list {
                let id = a.get("anime_id").and_then(|v| v.as_i64()).unwrap_or(0);
                if id > 0 {
                    map.entry(id).or_insert(a);
                }
            }
        };
        let best_so_far = |map: &HashMap<i64, Value>, variants: &[String]| -> (Option<Value>, f64) {
            let mut best_anime = None;
            let mut best_score = 0.0f64;
            for cand in map.values() {
                let s = score_candidate_anime(variants, cand);
                if s > best_score {
                    best_score = s;
                    best_anime = Some(cand.clone());
                }
            }
            (best_anime, best_score)
        };

        // Stage 1: Instant in-memory scan over cached Top-300 popular anime
        let pop_list = self.ensure_popular_index().await;
        add_candidates(&mut candidate_map, pop_list);

        // Stage 2: Direct API search on primary & keyboard-layout-fixed query
        let mut primary_searches = vec![cleaned.clone()];
        if !ru_layout_fixed.is_empty() && ru_layout_fixed != norm_primary {
            primary_searches.push(ru_layout_fixed.clone());
        }
        if without_parens.chars().count() >= 3 && without_parens != norm_primary {
            primary_searches.push(without_parens.clone());
        }

        for sq in primary_searches.iter().take(2) {
            if let Ok(Value::Array(arr)) = self.api.search_quick(sq, 16, 0).await {
                add_candidates(&mut candidate_map, arr);
            }
            let (best_a, best_s) = best_so_far(&candidate_map, &query_variants);
            if best_s >= 0.90 {
                return SingleMatchResult {
                    matched: true,
                    score: best_s,
                    best_candidate: best_a,
                };
            }
        }

        // Stage 3: Token & prefix-stem probes
        let (_, mut cur_score) = best_so_far(&candidate_map, &query_variants);
        if cur_score < 0.84 {
            let has_cyr = norm_primary.chars().any(|c| ('\u{0400}'..='\u{04FF}').contains(&c));
            let base = if !ru_layout_fixed.is_empty() && !has_cyr {
                &ru_layout_fixed
            } else {
                &norm_primary
            };
            let mut words: Vec<String> = base
                .split(' ')
                .filter(|w| w.chars().count() >= 3)
                .map(str::to_string)
                .collect();
            words.sort_by_key(|w| std::cmp::Reverse(w.chars().count()));

            let mut probes: Vec<String> = Vec::new();
            for w in words.iter().take(3) {
                if !probes.contains(w) {
                    probes.push(w.clone());
                }
                let char_len = w.chars().count();
                if char_len >= 5 {
                    let p: String = w.chars().take(4).collect();
                    if !probes.contains(&p) {
                        probes.push(p);
                    }
                } else if char_len == 4 {
                    let p: String = w.chars().take(3).collect();
                    if !probes.contains(&p) {
                        probes.push(p);
                    }
                }
            }

            for probe in probes.iter().take(4) {
                if let Ok(Value::Array(arr)) = self.api.search_quick(probe, 18, 0).await {
                    add_candidates(&mut candidate_map, arr);
                }
                let (_, bs) = best_so_far(&candidate_map, &query_variants);
                cur_score = bs;
                if cur_score >= 0.88 {
                    break;
                }
            }
        }

        // Stage 4: Shikimori elastic search fallback
        if cur_score < 0.72 {
            let shiki_items = self.query_shikimori_fallback(&cleaned).await;
            for sh in shiki_items.iter().take(2) {
                let ru = sh.get("russian").and_then(|v| v.as_str()).unwrap_or("");
                let en = sh.get("name").and_then(|v| v.as_str()).unwrap_or("");
                let mut sh_score = 0.0f64;
                for t in [ru, en] {
                    if !t.is_empty() {
                        let tn = normalize_basic(t);
                        for qv in &query_variants {
                            sh_score = sh_score.max(score_pair(qv, &tn));
                        }
                    }
                }
                if sh_score >= 0.64 && !ru.is_empty() {
                    if let Ok(Value::Array(arr)) = self.api.search_quick(ru, 10, 0).await {
                        add_candidates(&mut candidate_map, arr);
                        let rn = normalize_basic(ru);
                        if !rn.is_empty() && !query_variants.contains(&rn) {
                            query_variants.push(rn);
                        }
                    }
                }
            }
        }

        let (best_anime, best_score) = best_so_far(&candidate_map, &query_variants);
        SingleMatchResult {
            matched: best_anime.is_some() && best_score >= 0.65,
            score: best_score,
            best_candidate: best_anime,
        }
    }

    pub fn enqueue_bulk_text(self: &Arc<Self>, raw_text: &str) -> Value {
        let parsed_queries = parse_arbitrary_anime_input(raw_text);
        if parsed_queries.is_empty() {
            return json!({
                "enqueuedCount": 0,
                "alreadyWatchedCount": 0,
                "parsedCount": 0,
                "sessionState": self.store.get_state(),
            });
        }

        let st = self.store.get_state();
        let mut existing_norm = HashSet::new();
        if let Some(Value::Array(watched)) = st.get("watchedAnime") {
            for w in watched {
                if let Some(t) = w.get("title").and_then(|v| v.as_str()) {
                    let n = normalize_basic(t);
                    if !n.is_empty() {
                        existing_norm.insert(n);
                    }
                }
                if let Some(mq) = w.get("matchedQuery").and_then(|v| v.as_str()) {
                    let n = normalize_basic(mq);
                    if !n.is_empty() {
                        existing_norm.insert(n);
                    }
                }
            }
        }

        let mut to_queue = Vec::new();
        let mut already_watched_count = 0usize;
        for q in &parsed_queries {
            if existing_norm.contains(&normalize_basic(q)) {
                already_watched_count += 1;
            } else {
                to_queue.push(q.clone());
            }
        }

        let added = self.store.add_unresolved_items(&to_queue);
        if !added.is_empty() {
            self.kick_background_worker();
        }

        json!({
            "enqueuedCount": added.len(),
            "alreadyWatchedCount": already_watched_count,
            "parsedCount": parsed_queries.len(),
            "sessionState": self.store.get_state(),
        })
    }

    pub fn retry_unresolved_item(self: &Arc<Self>, id: &str, new_query: Option<&str>) -> Value {
        let Some(target) = self.store.get_unresolved_by_id(id) else {
            return self.store.get_state();
        };
        let next_q = new_query
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string)
            .unwrap_or_else(|| {
                target
                    .get("rawQuery")
                    .and_then(|v| v.as_str())
                    .unwrap_or("")
                    .to_string()
            });

        self.store.update_unresolved_item(
            id,
            &json!({
                "rawQuery": next_q,
                "status": "pending",
                "reason": "Повторный поиск в фоне...",
            }),
            true,
        );
        self.kick_background_worker();
        self.store.get_state()
    }

    pub fn accept_unresolved_guess(self: &Arc<Self>, id: &str) -> Value {
        if let Some(target) = self.store.get_unresolved_by_id(id) {
            if let Some(bg) = target.get("bestGuess").filter(|v| v.is_object()) {
                let raw_q = target
                    .get("rawQuery")
                    .and_then(|v| v.as_str())
                    .unwrap_or("")
                    .to_string();
                self.store.remove_unresolved_item(id, false);
                let mut entry = bg.clone();
                if let Some(obj) = entry.as_object_mut() {
                    obj.insert("matchedQuery".to_string(), Value::String(raw_q));
                    obj.insert("source".to_string(), json!("import"));
                }
                return self.store.upsert_watched_anime(&entry, true);
            }
        }
        self.store.get_state()
    }

    pub fn resume_pending_on_startup(self: &Arc<Self>) {
        let pending = self.store.get_pending_unresolved();
        if !pending.is_empty() {
            for p in pending {
                if let Some(id) = p.get("id").and_then(|v| v.as_str()) {
                    self.store
                        .update_unresolved_item(id, &json!({ "status": "pending" }), false);
                }
            }
            self.kick_background_worker();
        }
    }

    fn kick_background_worker(self: &Arc<Self>) {
        let pending_count = self.store.get_pending_unresolved().len();
        if self
            .is_processing
            .compare_exchange(false, true, Ordering::SeqCst, Ordering::SeqCst)
            .is_err()
        {
            {
                let mut guard = self.stats.lock();
                guard.total = guard.processed + pending_count;
            }
            self.emit(false);
            return;
        }

        {
            let mut guard = self.stats.lock();
            *guard = MatcherStats {
                running: true,
                processed: 0,
                total: pending_count,
                matched_count: 0,
                not_found_count: 0,
                current_query: String::new(),
            };
        }
        self.emit(true);

        let svc = Arc::clone(self);
        tokio::spawn(async move {
            svc.run_loop().await;
        });
    }

    async fn run_loop(self: &Arc<Self>) {
        let mut workers = Vec::new();

        for _ in 0..2 {
            let svc = Arc::clone(self);
            workers.push(tokio::spawn(async move {
                loop {
                    let Some((item_id, raw_query)) = svc.store.claim_next_pending_unresolved()
                    else {
                        break;
                    };
                    svc.stats.lock().current_query = raw_query.clone();
                    svc.emit(false);

                    let res = svc.resolve_single_title(&raw_query).await;
                    if res.matched {
                        if let Some(a) = res.best_candidate {
                            let avg_rating = a
                                .get("rating")
                                .and_then(|r| r.get("average").or(Some(r)))
                                .and_then(|v| v.as_f64())
                                .unwrap_or(0.0);
                            let title_str = a.get("title").and_then(|v| v.as_str()).unwrap_or("");
                            let was_typo = normalize_basic(title_str) != normalize_basic(&raw_query);
                            let total_eps = a
                                .get("episodes")
                                .and_then(|e| e.get("count").or_else(|| e.get("aired")))
                                .and_then(|v| v.as_i64())
                                .unwrap_or(0);
                            let type_str = a
                                .get("type")
                                .and_then(|t| t.get("shortname").or_else(|| t.get("name")))
                                .and_then(|v| v.as_str())
                                .unwrap_or("");

                            let entry = json!({
                                "animeId": a.get("anime_id").cloned().unwrap_or(Value::Null),
                                "animeUrl": a.get("anime_url").and_then(|v| v.as_str()).unwrap_or(""),
                                "title": title_str,
                                "matchedQuery": if was_typo { raw_query.as_str() } else { "" },
                                "confidence": (res.score * 100.0).round() / 100.0,
                                "poster": get_poster_url(&a),
                                "year": a.get("year").cloned().unwrap_or(Value::Null),
                                "type": type_str,
                                "rating": if avg_rating > 0.0 { json!(format!("{avg_rating:.1}")) } else { Value::Null },
                                "totalEpisodes": total_eps,
                                "source": "import",
                            });
                            if svc.store.finish_unresolved_search_if_active(
                                &item_id,
                                &raw_query,
                                Some(&entry),
                                None,
                            ) {
                                svc.stats.lock().matched_count += 1;
                            }
                        }
                    } else {
                        let best_guess = res.best_candidate.filter(|_| res.score >= 0.43).map(|g| {
                            let gr = g
                                .get("rating")
                                .and_then(|r| r.get("average").or(Some(r)))
                                .and_then(|v| v.as_f64())
                                .unwrap_or(0.0);
                            let total_eps = g
                                .get("episodes")
                                .and_then(|e| e.get("count").or_else(|| e.get("aired")))
                                .and_then(|v| v.as_i64())
                                .unwrap_or(0);
                            let type_str = g
                                .get("type")
                                .and_then(|t| t.get("shortname").or_else(|| t.get("name")))
                                .and_then(|v| v.as_str())
                                .unwrap_or("");
                            json!({
                                "animeId": g.get("anime_id").cloned().unwrap_or(Value::Null),
                                "animeUrl": g.get("anime_url").and_then(|v| v.as_str()).unwrap_or(""),
                                "title": g.get("title").and_then(|v| v.as_str()).unwrap_or(""),
                                "poster": get_poster_url(&g),
                                "year": g.get("year").cloned().unwrap_or(Value::Null),
                                "type": type_str,
                                "rating": if gr > 0.0 { json!(format!("{gr:.1}")) } else { Value::Null },
                                "totalEpisodes": total_eps,
                            })
                        });
                        let patch = json!({
                            "status": "not_found",
                            "reason": "Не удалось однозначно найти в каталоге — проверьте название",
                            "bestGuess": best_guess.unwrap_or(Value::Null),
                        });
                        if svc.store.finish_unresolved_search_if_active(
                            &item_id,
                            &raw_query,
                            None,
                            Some(&patch),
                        ) {
                            svc.stats.lock().not_found_count += 1;
                        }
                    }

                    let remaining = svc.store.count_pending_or_searching();
                    {
                        let mut guard = svc.stats.lock();
                        guard.processed += 1;
                        guard.total = guard.processed + remaining;
                    }
                    svc.emit(true);
                }
            }));
        }

        for w in workers {
            let _ = w.await;
        }

        self.store.save_now();
        {
            let mut guard = self.stats.lock();
            guard.running = false;
            guard.current_query.clear();
        }
        self.is_processing.store(false, Ordering::SeqCst);
        self.emit(true);

        if self.store.count_pending_or_searching() > 0 {
            self.kick_background_worker();
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_mixed_delimiters_inline_numbers_ratings_and_keyboard_layout() {
        let raw = "1. Вайлет Эвергарден (10/10), Тетрать смерти - просмотрено;\n2) Fnfrf nbnfyjd | 3. Магичекая битва - 9.5/10";
        let items = parse_arbitrary_anime_input(raw);
        assert_eq!(
            items,
            vec![
                "Вайлет Эвергарден",
                "Тетрать смерти",
                "Fnfrf nbnfyjd",
                "Магичекая битва"
            ]
        );
        assert_eq!(convert_en_layout_to_ru("Fnfrf nbnfyjd"), "Атака титанов");
    }

    #[test]
    fn phonetic_skeleton_and_fuzzy_scorer_match_russian_typos() {
        assert_eq!(
            to_phonetic_skeleton("Тетрать смерти"),
            to_phonetic_skeleton("Тетрадь смерти")
        );
        assert_eq!(
            to_phonetic_skeleton("Атака тетанов"),
            to_phonetic_skeleton("Атака титанов")
        );
        assert!(score_pair("вайлет эвергарден", "вайолет эвергарден") > 0.82);
        assert!(score_pair("клинок расекающий демонов", "клинок рассекающий демонов") > 0.90);
        assert!(score_pair("несуществующееанимеххх999", "вайолет эвергарден") < 0.30);
    }
}
