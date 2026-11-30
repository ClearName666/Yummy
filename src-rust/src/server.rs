use crate::api::DESKTOP_USER_AGENT;
use bytes::Bytes;
use futures_util::StreamExt;
use http::{Method, Request, Response, StatusCode};
use http_body_util::{combinators::BoxBody, BodyExt, Empty, Full, StreamBody};
use hyper::body::{Frame, Incoming};
use hyper::server::conn::http1;
use hyper::service::service_fn;
use hyper_util::rt::TokioIo;
use regex::Regex;
use reqwest::dns::{Addrs, Name, Resolve, Resolving};
use reqwest::Client;
use std::convert::Infallible;
use std::net::{IpAddr, Ipv4Addr, SocketAddr};
use std::path::{Path, PathBuf};
use std::sync::{Arc, OnceLock};
use std::time::Duration;
use tokio::net::TcpListener;
use url::Url;

const EMBEDDED_INDEX_HTML: &[u8] = include_bytes!("../../src/renderer/index.html");
const EMBEDDED_STYLES_CSS: &[u8] = include_bytes!("../../src/renderer/styles.css");
const EMBEDDED_APP_JS: &[u8] = include_bytes!("../../src/renderer/app.js");
const EMBEDDED_GPU_ENGINE_JS: &[u8] = include_bytes!("../../src/renderer/gpuEngine.js");

const MAX_HLS_PLAYLIST_BYTES: usize = 8 * 1024 * 1024;

type ServerBody = BoxBody<Bytes, std::io::Error>;

fn full_body(bytes: impl Into<Bytes>) -> ServerBody {
    BodyExt::boxed(Full::new(bytes.into()).map_err(|never: Infallible| match never {}))
}

fn empty_body() -> ServerBody {
    BodyExt::boxed(Empty::<Bytes>::new().map_err(|never: Infallible| match never {}))
}

pub fn constant_time_eq(a: &str, b: &str) -> bool {
    let ab = a.as_bytes();
    let bb = b.as_bytes();
    if ab.len() != bb.len() {
        return false;
    }
    let mut diff = 0u8;
    for (&x, &y) in ab.iter().zip(bb.iter()) {
        diff |= x ^ y;
    }
    diff == 0
}

pub fn is_forbidden_ip(ip: IpAddr) -> bool {
    match ip {
        IpAddr::V4(v4) => is_forbidden_ipv4(v4),
        IpAddr::V6(v6) => {
            if let Some(mapped) = v6.to_ipv4_mapped() {
                return is_forbidden_ipv4(mapped);
            }
            v6.is_loopback()
                || v6.is_unspecified()
                || v6.is_multicast()
                || (v6.segments()[0] & 0xfe00) == 0xfc00
                || (v6.segments()[0] & 0xffc0) == 0xfe80
        }
    }
}

fn is_forbidden_ipv4(v4: Ipv4Addr) -> bool {
    let oct = v4.octets();
    v4.is_loopback()
        || v4.is_private()
        || v4.is_link_local()
        || v4.is_broadcast()
        || v4.is_documentation()
        || v4.is_unspecified()
        || v4.is_multicast()
        || (oct[0] == 100 && (oct[1] & 0b1100_0000) == 64)
        || oct[0] == 0
}

pub fn validate_upstream_url(raw: &str) -> Result<Url, &'static str> {
    let parsed = Url::parse(raw).map_err(|_| "Invalid target URL")?;
    if parsed.scheme() != "http" && parsed.scheme() != "https" {
        return Err("Unsupported URL scheme");
    }
    if !parsed.username().is_empty() || parsed.password().is_some() {
        return Err("Credentials in upstream URL forbidden");
    }
    let host = parsed.host_str().ok_or("Missing host")?;
    if host.eq_ignore_ascii_case("localhost")
        || host.ends_with(".localhost")
        || host.ends_with(".local")
    {
        return Err("Localhost target forbidden");
    }
    match parsed.host() {
        Some(url::Host::Ipv4(v4)) if is_forbidden_ip(IpAddr::V4(v4)) => {
            return Err("Private IPv4 target forbidden");
        }
        Some(url::Host::Ipv6(v6)) if is_forbidden_ip(IpAddr::V6(v6)) => {
            return Err("Private IPv6 target forbidden");
        }
        _ => {}
    }
    Ok(parsed)
}

pub struct SafePublicDnsResolver;

impl Resolve for SafePublicDnsResolver {
    fn resolve(&self, name: Name) -> Resolving {
        Box::pin(async move {
            let host = name.as_str().to_string();
            let addrs: Vec<SocketAddr> = tokio::net::lookup_host((host.as_str(), 0))
                .await
                .map_err(|e| Box::new(e) as Box<dyn std::error::Error + Send + Sync>)?
                .filter(|sa| !is_forbidden_ip(sa.ip()))
                .collect();
            if addrs.is_empty() {
                return Err(Box::new(std::io::Error::new(
                    std::io::ErrorKind::PermissionDenied,
                    "Upstream DNS resolved exclusively to forbidden private/loopback IPs",
                )) as Box<dyn std::error::Error + Send + Sync>);
            }
            let iter: Addrs = Box::new(addrs.into_iter());
            Ok(iter)
        })
    }
}

pub fn build_safe_external_http_client(
    connect_timeout: Duration,
    read_timeout: Option<Duration>,
    no_gzip: bool,
) -> Result<Client, String> {
    let mut b = Client::builder()
        .user_agent(DESKTOP_USER_AGENT)
        .dns_resolver(Arc::new(SafePublicDnsResolver))
        .redirect(reqwest::redirect::Policy::custom(|attempt| {
            if attempt.previous().len() >= 5 {
                return attempt.error("Too many upstream redirects");
            }
            if let Err(msg) = validate_upstream_url(attempt.url().as_str()) {
                return attempt.error(msg);
            }
            attempt.follow()
        }))
        .connect_timeout(connect_timeout);

    if let Some(rt) = read_timeout {
        b = b.read_timeout(rt);
    }
    if no_gzip {
        b = b.no_gzip();
    }
    b.build().map_err(|e| format!("Failed to build HTTP client: {e}"))
}

pub struct LoopbackServerHandle {
    pub port: u16,
    pub proxy_token: String,
}

struct ServerState {
    port: u16,
    proxy_token: String,
    renderer_dir: PathBuf,
    models_dir: PathBuf,
    proxy_client: Client,
}

pub async fn start_loopback_server(
    renderer_dir: PathBuf,
    models_dir: PathBuf,
    proxy_token: String,
) -> Result<LoopbackServerHandle, String> {
    let listener = TcpListener::bind("127.0.0.1:0")
        .await
        .map_err(|e| format!("Failed to bind loopback server: {e}"))?;
    let port = listener
        .local_addr()
        .map_err(|e| format!("Failed to inspect loopback port: {e}"))?
        .port();

    let proxy_client = build_safe_external_http_client(
        Duration::from_secs(7),
        Some(Duration::from_secs(30)),
        true,
    )?;

    let state = Arc::new(ServerState {
        port,
        proxy_token: proxy_token.clone(),
        renderer_dir,
        models_dir,
        proxy_client,
    });

    tokio::spawn(async move {
        loop {
            let Ok((stream, _)) = listener.accept().await else {
                continue;
            };
            let _ = stream.set_nodelay(true);
            let st = Arc::clone(&state);
            tokio::spawn(async move {
                let io = TokioIo::new(stream);
                let svc = service_fn(move |req| handle_http(Arc::clone(&st), req));
                let _ = http1::Builder::new()
                    .keep_alive(true)
                    .serve_connection(io, svc)
                    .await;
            });
        }
    });

    Ok(LoopbackServerHandle { port, proxy_token })
}

fn with_cors(mut builder: http::response::Builder) -> http::response::Builder {
    builder = builder
        .header("Access-Control-Allow-Origin", "*")
        .header("Access-Control-Allow-Methods", "GET, HEAD, OPTIONS")
        .header("Access-Control-Allow-Headers", "*")
        .header(
            "Access-Control-Expose-Headers",
            "Content-Length, Content-Range, Accept-Ranges, Content-Type",
        );
    builder
}

async fn handle_http(
    state: Arc<ServerState>,
    req: Request<Incoming>,
) -> Result<Response<ServerBody>, Infallible> {
    if req.method() == Method::OPTIONS {
        return Ok(with_cors(Response::builder().status(StatusCode::NO_CONTENT))
            .body(empty_body())
            .unwrap());
    }

    let path = req.uri().path().to_string();
    if path.starts_with("/proxy/") {
        return Ok(handle_stream_proxy(&state, req).await);
    }
    if let Some(rel) = path.strip_prefix("/models/") {
        return Ok(serve_disk_file(&state.models_dir, rel, req.method() == Method::HEAD).await);
    }

    Ok(serve_renderer_asset(&state.renderer_dir, &path, req.method() == Method::HEAD).await)
}

async fn handle_stream_proxy(state: &ServerState, req: Request<Incoming>) -> Response<ServerBody> {
    let req_path = req.uri().path().to_string();
    let query = req.uri().query().unwrap_or_default();
    let mut token = String::new();
    let mut target_url = String::new();
    let mut referer = String::new();

    for (k, v) in url::form_urlencoded::parse(query.as_bytes()) {
        match k.as_ref() {
            "t" => token = v.into_owned(),
            "u" => target_url = v.into_owned(),
            "r" => referer = v.into_owned(),
            _ => {}
        }
    }

    if token.is_empty() || !constant_time_eq(&token, &state.proxy_token) {
        return with_cors(Response::builder().status(StatusCode::FORBIDDEN))
            .body(full_body("Forbidden: invalid proxy token"))
            .unwrap();
    }

    let Ok(validated_url) = validate_upstream_url(&target_url) else {
        return with_cors(Response::builder().status(StatusCode::FORBIDDEN))
            .body(full_body("Forbidden: blocked upstream target"))
            .unwrap();
    };

    let is_head = req.method() == Method::HEAD;
    let mut upstream_req = if is_head {
        state.proxy_client.head(validated_url.clone())
    } else {
        state.proxy_client.get(validated_url.clone())
    };

    let clean_ref: String = referer.chars().filter(|c| *c != '\r' && *c != '\n').collect();
    let eff_ref = if clean_ref.is_empty() {
        "https://kodikplayer.com/"
    } else {
        clean_ref.as_str()
    };
    upstream_req = upstream_req.header("Referer", eff_ref);
    if let Ok(ref_parsed) = Url::parse(eff_ref) {
        if let Some(host) = ref_parsed.host_str() {
            upstream_req =
                upstream_req.header("Origin", format!("{}://{host}", ref_parsed.scheme()));
        }
    }
    if let Some(range_hdr) = req.headers().get(http::header::RANGE) {
        upstream_req = upstream_req.header(http::header::RANGE, range_hdr);
    }

    let resp = match upstream_req.send().await {
        Ok(r) => r,
        Err(e) => {
            let code =
                if e.to_string().contains("forbidden") || e.to_string().contains("Forbidden") {
                    StatusCode::FORBIDDEN
                } else {
                    StatusCode::BAD_GATEWAY
                };
            return with_cors(Response::builder().status(code))
                .body(full_body(format!("Proxy upstream error: {e}")))
                .unwrap();
        }
    };

    let status = StatusCode::from_u16(resp.status().as_u16()).unwrap_or(StatusCode::OK);
    let final_url = resp.url().clone();
    let content_type = resp
        .headers()
        .get(reqwest::header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .unwrap_or("")
        .to_string();
    let content_len = resp
        .headers()
        .get(reqwest::header::CONTENT_LENGTH)
        .and_then(|v| v.to_str().ok())
        .map(str::to_string);
    let content_range = resp
        .headers()
        .get(reqwest::header::CONTENT_RANGE)
        .and_then(|v| v.to_str().ok())
        .map(str::to_string);
    let accept_ranges = resp
        .headers()
        .get(reqwest::header::ACCEPT_RANGES)
        .and_then(|v| v.to_str().ok())
        .map(str::to_string);

    if is_head || !status.is_success() {
        let mut b = with_cors(Response::builder().status(status));
        if !content_type.is_empty() {
            b = b.header("Content-Type", &content_type);
        }
        // Omit raw Content-Length on HEAD for .m3u8 because rewritten playlist length differs
        if !req_path.ends_with(".m3u8") {
            if let Some(cl) = content_len {
                b = b.header("Content-Length", cl);
            }
        }
        if let Some(cr) = content_range {
            b = b.header("Content-Range", cr);
        }
        b = b.header(
            "Accept-Ranges",
            accept_ranges.as_deref().unwrap_or("bytes"),
        );
        return b.body(empty_body()).unwrap();
    }

    // Accumulate up to 64 initial bytes so TLS/chunk splits or 3-byte UTF-8 BOM never misclassify `#EXTM3U`
    let mut byte_stream = resp.bytes_stream();
    let mut prefix_buf: Vec<u8> = Vec::with_capacity(128);
    while prefix_buf.len() < 64 {
        match byte_stream.next().await {
            Some(Ok(c)) => {
                prefix_buf.extend_from_slice(&c);
            }
            Some(Err(e)) => {
                return with_cors(Response::builder().status(StatusCode::BAD_GATEWAY))
                    .body(full_body(format!("Upstream read error: {e}")))
                    .unwrap();
            }
            None => break,
        }
    }

    let trimmed_prefix = {
        let slice = prefix_buf.strip_prefix(&[0xEF, 0xBB, 0xBF]).unwrap_or(&prefix_buf);
        let idx = slice
            .iter()
            .position(|b| !b.is_ascii_whitespace())
            .unwrap_or(slice.len());
        &slice[idx..]
    };
    let is_hls_manifest = trimmed_prefix.starts_with(b"#EXTM3U");

    if is_hls_manifest {
        let mut buf = prefix_buf;
        while let Some(chunk_res) = byte_stream.next().await {
            match chunk_res {
                Ok(c) => {
                    if buf.len() + c.len() > MAX_HLS_PLAYLIST_BYTES {
                        return with_cors(
                            Response::builder().status(StatusCode::PAYLOAD_TOO_LARGE),
                        )
                        .body(full_body("HLS manifest exceeds 8 MB safety limit"))
                        .unwrap();
                    }
                    buf.extend_from_slice(&c);
                }
                Err(e) => {
                    return with_cors(Response::builder().status(StatusCode::BAD_GATEWAY))
                        .body(full_body(format!("Truncated HLS manifest from upstream: {e}")))
                        .unwrap();
                }
            }
        }
        let playlist_text = String::from_utf8_lossy(&buf);
        let rewritten = rewrite_hls_playlist(
            &playlist_text,
            &final_url,
            state.port,
            &state.proxy_token,
            eff_ref,
        );
        let out_bytes = Bytes::from(rewritten);
        return with_cors(
            Response::builder()
                .status(StatusCode::OK)
                .header("Content-Type", "application/vnd.apple.mpegurl; charset=utf-8")
                .header("Cache-Control", "no-store")
                .header("Content-Length", out_bytes.len().to_string()),
        )
        .body(full_body(out_bytes))
        .unwrap();
    }

    // Binary streaming (.ts, .m4s, .mp4, AES-128 keys) propagating mid-stream network errors so hyper aborts broken chunks
    let mut builder = with_cors(Response::builder().status(status));
    builder = builder.header(
        "Content-Type",
        if content_type.is_empty() {
            "video/mp4"
        } else {
            content_type.as_str()
        },
    );
    if let Some(cl) = content_len {
        builder = builder.header("Content-Length", cl);
    }
    if let Some(cr) = content_range {
        builder = builder.header("Content-Range", cr);
    }
    builder = builder.header(
        "Accept-Ranges",
        accept_ranges.as_deref().unwrap_or("bytes"),
    );

    let first_bytes = Bytes::from(prefix_buf);
    let combined =
        futures_util::stream::once(async move { Ok::<Bytes, reqwest::Error>(first_bytes) })
            .chain(byte_stream)
            .map(|item| match item {
                Ok(b) => Ok::<Frame<Bytes>, std::io::Error>(Frame::data(b)),
                Err(e) => Err(std::io::Error::new(std::io::ErrorKind::BrokenPipe, e)),
            });

    builder
        .body(BodyExt::boxed(StreamBody::new(combined)))
        .unwrap()
}

/// Resolves relative HLS segment/playlist references safely against `base_url`,
/// handling RFC 3986 §4.2 colon-bearing relative names such as Kodik's `ep1.mp4:hls:seg-1.ts`.
fn join_hls_uri(base_url: &Url, raw_ref: &str) -> String {
    let trimmed = raw_ref.trim();
    if trimmed.starts_with("http://") || trimmed.starts_with("https://") {
        return trimmed.to_string();
    }
    if trimmed.starts_with("//") {
        return format!("https:{trimmed}");
    }
    let adjusted = if !trimmed.starts_with(['/', '.', '?', '#']) {
        let first_slash = trimmed.find('/').unwrap_or(trimmed.len());
        if trimmed[..first_slash].contains(':') {
            format!("./{trimmed}")
        } else {
            trimmed.to_string()
        }
    } else {
        trimmed.to_string()
    };

    base_url
        .join(&adjusted)
        .map(|u| u.to_string())
        .unwrap_or(trimmed.to_string())
}

pub fn rewrite_hls_playlist(
    playlist: &str,
    base_url: &Url,
    port: u16,
    proxy_token: &str,
    referer: &str,
) -> String {
    let playlist = playlist.strip_prefix('\u{FEFF}').unwrap_or(playlist);
    static RE_URI_ATTR: OnceLock<Regex> = OnceLock::new();
    let re_attr = RE_URI_ATTR.get_or_init(|| Regex::new(r#"URI="([^"]+)""#).unwrap());
    let enc_ref =
        percent_encoding::utf8_percent_encode(referer, percent_encoding::NON_ALPHANUMERIC)
            .to_string();

    let to_proxy_url = |raw_ref: &str, force_m3u8_hint: bool| -> String {
        let resolved = join_hls_uri(base_url, raw_ref);
        let lower = resolved.to_ascii_lowercase();
        let is_playlist = force_m3u8_hint || lower.contains(".m3u8");
        let route = if is_playlist { "stream.m3u8" } else { "stream.mp4" };
        let enc_u =
            percent_encoding::utf8_percent_encode(&resolved, percent_encoding::NON_ALPHANUMERIC);
        format!("http://127.0.0.1:{port}/proxy/{route}?t={proxy_token}&u={enc_u}&r={enc_ref}")
    };

    let mut out = String::with_capacity(playlist.len() + 1024);
    let mut expect_variant_playlist = false;

    for line in playlist.lines() {
        let trimmed = line.trim();
        if trimmed.is_empty() {
            out.push('\n');
            continue;
        }
        if trimmed.starts_with('#') {
            if trimmed.starts_with("#EXT-X-STREAM-INF") {
                expect_variant_playlist = true;
            }
            if trimmed.contains("URI=\"") {
                let is_media_playlist_tag = trimmed.starts_with("#EXT-X-MEDIA")
                    || trimmed.starts_with("#EXT-X-I-FRAME-STREAM-INF");
                let replaced = re_attr.replace_all(trimmed, |caps: &regex::Captures| {
                    let inner = caps.get(1).map(|m| m.as_str()).unwrap_or("");
                    let hint = is_media_playlist_tag && !inner.to_ascii_lowercase().ends_with(".mp4");
                    format!("URI=\"{}\"", to_proxy_url(inner, hint))
                });
                out.push_str(&replaced);
            } else {
                out.push_str(trimmed);
            }
            out.push('\n');
        } else {
            let proxied = to_proxy_url(trimmed, expect_variant_playlist);
            expect_variant_playlist = false;
            out.push_str(&proxied);
            out.push('\n');
        }
    }
    out
}

async fn serve_renderer_asset(
    renderer_dir: &Path,
    req_path: &str,
    head_only: bool,
) -> Response<ServerBody> {
    let rel = req_path.trim_start_matches('/');
    let rel = if rel.is_empty() { "index.html" } else { rel };

    if renderer_dir.exists() {
        let disk_resp = serve_disk_file(renderer_dir, rel, head_only).await;
        if disk_resp.status() != StatusCode::NOT_FOUND {
            return disk_resp;
        }
    }

    let embedded: Option<(&[u8], &str)> = match rel {
        "index.html" => Some((EMBEDDED_INDEX_HTML, "text/html; charset=utf-8")),
        "styles.css" => Some((EMBEDDED_STYLES_CSS, "text/css; charset=utf-8")),
        "app.js" => Some((EMBEDDED_APP_JS, "text/javascript; charset=utf-8")),
        "gpuEngine.js" => Some((EMBEDDED_GPU_ENGINE_JS, "text/javascript; charset=utf-8")),
        _ => None,
    };

    if let Some((bytes, mime)) = embedded {
        let builder = with_cors(
            Response::builder()
                .status(StatusCode::OK)
                .header("Content-Type", mime)
                .header("Cache-Control", "no-cache")
                .header("Content-Length", bytes.len().to_string()),
        );
        return if head_only {
            builder.body(empty_body()).unwrap()
        } else {
            builder.body(full_body(Bytes::from_static(bytes))).unwrap()
        };
    }

    with_cors(Response::builder().status(StatusCode::NOT_FOUND))
        .body(full_body("Not Found"))
        .unwrap()
}

async fn serve_disk_file(base_dir: &Path, rel_raw: &str, head_only: bool) -> Response<ServerBody> {
    let decoded = percent_encoding::percent_decode_str(rel_raw)
        .decode_utf8_lossy()
        .to_string();
    let clean_rel = decoded.trim_start_matches(['/', '\\']);
    if clean_rel.contains("..") {
        return with_cors(Response::builder().status(StatusCode::FORBIDDEN))
            .body(full_body("Forbidden"))
            .unwrap();
    }

    let Ok(canon_base) = std::fs::canonicalize(base_dir) else {
        return with_cors(Response::builder().status(StatusCode::NOT_FOUND))
            .body(full_body("Not Found"))
            .unwrap();
    };
    let candidate = canon_base.join(clean_rel);
    let Ok(canon_file) = std::fs::canonicalize(&candidate) else {
        return with_cors(Response::builder().status(StatusCode::NOT_FOUND))
            .body(full_body("Not Found"))
            .unwrap();
    };
    if !canon_file.starts_with(&canon_base) || !canon_file.is_file() {
        return with_cors(Response::builder().status(StatusCode::FORBIDDEN))
            .body(full_body("Forbidden"))
            .unwrap();
    }

    let mime = guess_mime(&canon_file);
    let Ok(bytes) = tokio::fs::read(&canon_file).await else {
        return with_cors(Response::builder().status(StatusCode::INTERNAL_SERVER_ERROR))
            .body(full_body("Read error"))
            .unwrap();
    };

    let builder = with_cors(
        Response::builder()
            .status(StatusCode::OK)
            .header("Content-Type", mime)
            .header("Cache-Control", "no-cache")
            .header("Content-Length", bytes.len().to_string()),
    );
    if head_only {
        builder.body(empty_body()).unwrap()
    } else {
        builder.body(full_body(bytes)).unwrap()
    }
}

fn guess_mime(path: &Path) -> &'static str {
    match path
        .extension()
        .and_then(|e| e.to_str())
        .unwrap_or("")
        .to_ascii_lowercase()
        .as_str()
    {
        "html" => "text/html; charset=utf-8",
        "css" => "text/css; charset=utf-8",
        "js" | "mjs" => "text/javascript; charset=utf-8",
        "json" | "map" => "application/json; charset=utf-8",
        "wgsl" => "text/plain; charset=utf-8",
        "wasm" => "application/wasm",
        "svg" => "image/svg+xml",
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "webp" => "image/webp",
        "ico" => "image/x-icon",
        "woff2" => "font/woff2",
        "ttf" => "font/ttf",
        _ => "application/octet-stream",
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rewrites_bom_playlists_colon_segments_ext_x_map_and_ext_x_key_uris() {
        let base = Url::parse("https://s2.solodcdn.com/hls/ep1/720.mp4:hls:manifest.m3u8").unwrap();
        let src = "\u{FEFF}#EXTM3U\n\
#EXT-X-KEY:METHOD=AES-128,URI=\"keys/enc.key\",IV=0x1234\n\
#EXT-X-MAP:URI=\"init-v1.mp4\"\n\
#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID=\"aac\",URI=\"audio/ru.m3u8\"\n\
#EXT-X-STREAM-INF:BANDWIDTH=2800000,RESOLUTION=1920x1080\n\
1080/index.m3u8\n\
#EXTINF:4.004,\n\
720.mp4:hls:seg-1-v1-a1.ts\n";
        let out = rewrite_hls_playlist(src, &base, 54321, "tok999", "https://kodikplayer.com/");
        assert!(out.starts_with("#EXTM3U\n"));
        assert!(out.contains("URI=\"http://127.0.0.1:54321/proxy/stream.mp4?t=tok999&u=https%3A%2F%2Fs2%2Esolodcdn%2Ecom%2Fhls%2Fep1%2Fkeys%2Fenc%2Ekey"));
        assert!(out.contains("URI=\"http://127.0.0.1:54321/proxy/stream.mp4?t=tok999&u=https%3A%2F%2Fs2%2Esolodcdn%2Ecom%2Fhls%2Fep1%2Finit%2Dv1%2Emp4"));
        assert!(out.contains("720%2Emp4%3Ahls%3Aseg%2D1%2Dv1%2Da1%2Ets"));
    }

    #[test]
    fn blocks_ssrf_loopback_private_cgnat_userinfo_and_ipv6_mapped_targets() {
        assert!(validate_upstream_url("http://127.0.0.1:8080/secret").is_err());
        assert!(validate_upstream_url("http://localhost/admin").is_err());
        assert!(validate_upstream_url("http://192.168.1.1/status").is_err());
        assert!(validate_upstream_url("http://100.64.1.2/meta").is_err());
        assert!(validate_upstream_url("http://[::ffff:127.0.0.1]/test").is_err());
        assert!(validate_upstream_url("https://user:pass@cloud.kodik-storage.com/ep1.m3u8").is_err());
        assert!(validate_upstream_url("file:///C:/Windows/win.ini").is_err());
        assert!(validate_upstream_url("https://cloud.kodik-storage.com/ep1.m3u8").is_ok());
    }
}
