use regex::RegexSet;
use std::sync::OnceLock;
use url::Url;

const AD_DOMAIN_KEYWORDS: &[&str] = &[
    "doubleclick.net",
    "googlesyndication.com",
    "googleadservices.com",
    "googletagmanager.com",
    "google-analytics.com",
    "mc.yandex.ru",
    "an.yandex.ru",
    "yandexadexchange.net",
    "ads.betweendigital.com",
    "adfox.ru",
    "adriver.ru",
    "adhigh.net",
    "admixer",
    "adnxs.com",
    "adsco.re",
    "adskeeper",
    "adspyglass",
    "adsterra",
    "adtng.com",
    "trafficstars",
    "exoclick",
    "juicyads",
    "popads",
    "popcash",
    "propellerads",
    "hilltopads",
    "clickadu",
    "onclkds",
    "pushhouse",
    "richpush",
    "evadav",
    "mgid.com",
    "lentainform",
    "smi2.ru",
    "rtb.com",
    "buzzoola",
    "videoroll",
    "pladform",
    "moevideo",
    "viqeo.tv",
    "videonow.ru",
    "utraff",
    "traforet",
    "octoclick",
    "kadam.net",
    "1xbet",
    "1win",
    "melbet",
    "mostbet",
    "fonbet",
    "parimatch",
    "pin-up",
    "pinup",
    "vavada",
    "joycasino",
    "vulkan",
    "azino",
    "betwinner",
    "linebet",
    "betboom",
    "winline",
    "olimpbet",
    "ligastavok",
    "leonbets",
    "stake.com",
    "jivo.ru",
    "jivosite.com",
    "top-fwz1.mail.ru",
    "counter.yadro.ru",
    "tns-counter.ru",
    "mediascope",
    "acint.net",
    "aidata.io",
    "amberdata",
    "hybrid.ai",
    "otm-r.com",
    "soloway.ru",
    "sape.ru",
    "begun.ru",
    "relap.io",
    "criteo.",
    "taboola.",
    "outbrain.",
    "pubmatic.",
    "rubiconproject.",
    "openx.net",
    "smartadserver.",
    "teads.tv",
    "spotxchange.",
    "springserve.",
    "imasdk.googleapis.com",
    "vast.",
    "vpaid.",
    "bidgear",
    "adsby",
    "advmaker",
    "adbetnet",
    "alfadart",
    "advertur",
    "adwise",
    "marketgid",
    "directadvert",
    "mediavenus",
    "payclick",
    "recreativ",
    "redtram",
    "visitweb",
    "wizard-banners",
    "trafmag",
    "franecki.net",
    "histats.com",
    "acscdn.com",
    "usrpubtrk.com",
];

const SAFE_PLAYER_HOSTS: &[&str] = &[
    "yummyani.me",
    "yani.tv",
    "kodik.info",
    "kodik.biz",
    "kodik.cc",
    "kodikplayer.com",
    "kodik-storage.com",
    "solodcdn.com",
    "aniqit.com",
    "alloha",
    "allarknow",
    "apollocdn",
    "aksor",
    "serpens",
    "sibnet.ru",
    "aniboom",
    "sovetromantica",
    "cdnlibs",
    "gstatic.com",
];

fn ad_url_regex_set() -> &'static RegexSet {
    static SET: OnceLock<RegexSet> = OnceLock::new();
    SET.get_or_init(|| {
        RegexSet::new([
            r"(?i)/vast(\.xml|/|\?|$)",
            r"(?i)/vpaid(\.js|\.xml|/|\?|$)",
            r"(?i)[?&](vast|preroll|ad_tag|adUrl|ad_url)=",
            r"(?i)/(preroll|midroll|postroll|adv_video|ad_video|vast_tag)(/|\.|\?|$)",
            r"(?i)/(popunder|popup|clickunder)(\.js|/|\?|$)",
            r"(?i)/ads?/(banner|vast|preroll|pop|loader)",
            r"(?i)/metrika/tag\.js",
            r"(?i)/gtm\.js",
            r"(?i)/fbevents\.js",
        ])
        .expect("valid adblock regex set")
    })
}

fn safe_media_regex() -> &'static regex::Regex {
    static RE: OnceLock<regex::Regex> = OnceLock::new();
    RE.get_or_init(|| {
        regex::Regex::new(
            r"(?i)\.(m3u8|ts|mp4|webm|m4s|mpd|vtt|srt|ass|woff2?|ttf|png|jpe?g|webp|svg)(\?|$)",
        )
        .expect("valid safe media regex")
    })
}

/// Strictly verifies that `raw_url` belongs to `http://127.0.0.1:<local_port>` with no `@` userinfo.
pub fn is_trusted_local_origin(raw_url: &str, local_port: u16) -> bool {
    let Ok(parsed) = Url::parse(raw_url) else {
        return false;
    };
    parsed.scheme() == "http"
        && parsed.username().is_empty()
        && parsed.password().is_none()
        && parsed.host_str() == Some("127.0.0.1")
        && parsed.port() == Some(local_port)
}

pub fn should_block_request(raw_url: &str, is_subframe: bool) -> bool {
    if raw_url.is_empty()
        || raw_url.starts_with("data:")
        || raw_url.starts_with("blob:")
        || raw_url.starts_with("about:")
    {
        return false;
    }

    let Ok(parsed) = Url::parse(raw_url) else {
        return false;
    };
    if parsed.scheme() == "http"
        && parsed.username().is_empty()
        && parsed.host_str() == Some("127.0.0.1")
    {
        return false;
    }

    let host = parsed.host_str().unwrap_or_default().to_ascii_lowercase();
    if host == "imasdk.googleapis.com" {
        return true;
    }

    let is_safe_host = SAFE_PLAYER_HOSTS.iter().any(|h| host.contains(h))
        || (host == "fonts.googleapis.com");

    // 1. Allow safe media/static assets on known player/catalog hosts first (prevents false positives on stream hashes)
    if is_safe_host && safe_media_regex().is_match(parsed.path()) && !ad_url_regex_set().is_match(raw_url) {
        return false;
    }

    // 2. Match known ad/gambling/tracker host keywords strictly against host
    if !is_safe_host && AD_DOMAIN_KEYWORDS.iter().any(|kw| host.contains(kw)) {
        return true;
    }

    // 3. Match VAST/VPAID/popunder/tracker URL patterns
    if ad_url_regex_set().is_match(raw_url) {
        return true;
    }

    if is_subframe && !is_safe_host {
        let path_lower = parsed.path().to_ascii_lowercase();
        if path_lower.contains("banner")
            || path_lower.contains("/ad")
            || path_lower.contains("rotator")
        {
            return true;
        }
    }

    false
}

/// Computes normalized `(Referer, Option<Origin>)` when WebView2 originates requests from
/// `http://127.0.0.1:<port>` toward hotlink-protected anime/balancer hosts.
pub fn compute_spoofed_headers(
    request_url: &str,
    existing_referer: Option<&str>,
    existing_origin: Option<&str>,
) -> Option<(String, Option<String>)> {
    let Ok(parsed) = Url::parse(request_url) else {
        return None;
    };
    let host = parsed.host_str().unwrap_or_default().to_ascii_lowercase();
    if host == "127.0.0.1" || host == "localhost" {
        return None;
    }

    let is_target = host.contains("yummyani.me")
        || host.contains("yani.tv")
        || host.contains("kodik")
        || host.contains("aniqit")
        || host.contains("solodcdn")
        || host.contains("allarknow")
        || host.contains("alloha")
        || host.contains("serpens")
        || host.contains("aksor");

    if !is_target {
        return None;
    }

    let ref_str = existing_referer.unwrap_or_default();
    let needs_referer =
        ref_str.is_empty() || ref_str.contains("127.0.0.1") || ref_str.starts_with("file:");

    let desired_referer = if host.contains("solodcdn") || host.contains("kodik-storage") {
        "https://kodikplayer.com/"
    } else {
        "https://old.yummyani.me/"
    };

    let desired_origin = if let Some(orig) = existing_origin {
        if orig.contains("127.0.0.1") || orig == "null" {
            Some(if host.contains("solodcdn") || host.contains("kodik-storage") {
                "https://kodikplayer.com".to_string()
            } else {
                "https://old.yummyani.me".to_string()
            })
        } else {
            None
        }
    } else {
        None
    };

    if needs_referer || desired_origin.is_some() {
        Some((desired_referer.to_string(), desired_origin))
    } else {
        None
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn blocks_known_ads_and_vast_while_allowing_streams_and_hashes_with_ad_substrings() {
        assert!(should_block_request("https://mc.yandex.ru/metrika/tag.js", false));
        assert!(should_block_request("https://doubleclick.net/gampad/ads", false));
        assert!(should_block_request("https://1xbet-promo.example/click", false));
        assert!(should_block_request("https://cdn.example.com/vast.xml?id=1", false));
        assert!(should_block_request("https://imasdk.googleapis.com/js/sdkloader/ima3.js", false));

        assert!(!should_block_request("https://kodikplayer.com/serial/12345/a1win9vulkan/720p", true));
        assert!(!should_block_request(
            "https://cloud.kodik-storage.com/useruploads/ep1/720.mp4:hls:manifest.m3u8",
            false
        ));
        assert!(!should_block_request("http://127.0.0.1:54321/proxy/stream.m3u8?t=abc", false));
        assert!(is_trusted_local_origin("http://127.0.0.1:54321/index.html", 54321));
        assert!(!is_trusted_local_origin("http://127.0.0.1:54321@evil.com/index.html", 54321));
        assert!(!is_trusted_local_origin("http://127.0.0.1:5432/index.html", 54321));
    }

    #[test]
    fn normalizes_local_loopback_referer_for_balancers() {
        let res = compute_spoofed_headers(
            "https://kodik.info/serial/555/hash/720p",
            Some("http://127.0.0.1:51234/"),
            Some("http://127.0.0.1:51234"),
        )
        .expect("should spoof");
        assert_eq!(res.0, "https://old.yummyani.me/");
        assert_eq!(res.1.as_deref(), Some("https://old.yummyani.me"));

        let cdn = compute_spoofed_headers(
            "https://s1.solodcdn.com/seg-1.ts",
            Some("http://127.0.0.1:51234/"),
            None,
        )
        .expect("should spoof cdn");
        assert_eq!(cdn.0, "https://kodikplayer.com/");
    }
}
