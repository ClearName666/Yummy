# Technical Design: Native Rust + WebView2 Host Migration for YummyOLED

- **Author:** ClearName666
- **Date:** 2026-11-30
- **Status:** Approved after EGM Goldfish Review ([rust_webview2_goldfish_review.md](file:///c:/Users/user/Documents/project/project/anime/docs/designs/rust_webview2_goldfish_review.md))
- **Baseline Commit:** `7dcaf8c`

---

## The Problem

YummyOLED currently runs on Electron 35 (`src/main/*.js`) paired with a C# launcher (`scripts/Launcher.cs` compiled via `.NET Framework 4.0` `csc.exe` into `YummyAnime.exe`). Shipping Electron duplicates an entire Chromium + Node.js runtime (~205 MB uncompressed in `dist/YummyOLED-win32-x64` excluding `models/`), increases cold-start latency and baseline RAM consumption, and splits the desktop host across JavaScript and legacy C# tooling. In addition, `scripts/Launcher.cs` concatenates command-line arguments via `string.Join(" ", args)`, which breaks arguments containing spaces.

## Overview

This design replaces the Electron/Node.js main process (`src/main/*.js`) and the C# root launcher (`scripts/Launcher.cs`) with a single native Rust crate (`src-rust/`) built on `tao` (Win32 windowing and event loop), `wry` + `webview2-com` (system Microsoft Edge WebView2 Chromium engine), `hyper` (streaming HTTP/1.1 loopback server), and `tokio` (async runtime for APIs, stream proxy, batch downloads, background fuzzy matching, and self-updates). The frontend in `src/renderer/` (`index.html`, `styles.css`, `app.js`, `gpuEngine.js`) remains unmodified by exposing a 1-to-1 compatible `window.yummyAPI` bridge.

## Goals

1. **Eliminate Electron and C# Launcher Runtimes:** Replace `src/main/*.js` (9 files) and `scripts/Launcher.cs` with compiled Rust binaries (`YummyOLED.exe` and `YummyAnime.exe`), shrinking installed disk usage from ~315 MB to ~120 MB (consisting primarily of `models/bin/ffmpeg.exe` + `Anime4K` shaders).
2. **Preserve 100% `window.yummyAPI` Contract Parity:** Support all **48** baseline asynchronous `invoke` commands (plus `win:startDrag` and `win:startResize` for frameless window UX) and all **7** host-to-renderer event channels (with unsubscribe closures) defined in `src/main/preload.js`, preserving exact positional arguments and JSON schemas expected by `src/renderer/app.js`.
3. **Preserve Backward-Compatible Session Storage & Single-Instance Safety:** Read and write existing `session-state.json` and `session-state.json.bak` files without data loss across portable/repo mode (`<base_dir>/user_data`) and installed mode (`%LOCALAPPDATA%\YummyOLED`), protected by a named Win32 single-instance mutex per `data_root`.
4. **Unlock CORS-Clean Direct Streams for WebGPU `Anime4K`:** Serve direct streams through `http://127.0.0.1:<port>/proxy/stream.m3u8` and `/proxy/stream.mp4` using `hyper` HTTP/1.1 with upstream `Referer`/`Range` forwarding, full `#EXT-X-*` `URI="..."` playlist rewriting, `OPTIONS` CORS preflight + `Access-Control-Expose-Headers`, and DNS/redirect SSRF protection.
5. **Maintain AdBlock, Referer Normalization, Subframe Control, and Unbreakable `Escape`:** Hook `ICoreWebView2::add_WebResourceRequested` for 3-tier AdBlock + outbound `Referer`/`Origin` normalization on player iframes, inject dual-context initialization scripts (`with_initialization_script_for_main_only(..., false)`), enforce top-frame origin + token auth on IPC, and handle `Escape` / `F11` via `add_AcceleratorKeyPressed`.
6. **Multi-Scenario Automated Verification:** Verify behavior across unit tests (`cargo test`) and 13 end-to-end WebView2 scenarios (`--selftest`) including legacy JSON migration, user settings permutations, episode completion reset, auto-watched promotion, bulk watched typo import, HLS proxy CORS, WebGPU `Anime4K`, Auto-Marathon manual switching, broken stream `Esc` recovery, FFmpeg batch download cancellation/cleanup, and GitHub release checks.

## Non-Goals

- Modifying `src/renderer/index.html`, `src/renderer/styles.css`, `src/renderer/app.js`, or `src/renderer/gpuEngine.js`.
- Replacing `installer/Installer.cs` or `installer/Uninstaller.cs` with Rust (though `Installer.cs` is updated to `2.0.0` and cleans up stale v1.1.1 Electron DLL/`.pak` files during in-place upgrades).
- Porting the one-off developer CLI flag `--capture-screenshots` from `src/main/main.js` (screenshots in `assets/screenshots/` are already committed).
- macOS or Linux support (target platform is Windows 10/11 x64).

---

## Proposed Architecture

```text
+---------------------------------------------------------------------------------------+
| YummyOLED.exe (Win32 STA Main Thread: tao EventLoop + wry/webview2-com + JobObject)   |
|                                                                                       |
|  +----------------------------------+   window.ipc.postMessage({id,token,cmd,args})   |
|  | WebView2 Child HWND              | ----------------------------------------------> |
|  | - Top Frame (127.0.0.1:<port>):  |   Origin + 128-bit IPC_TOKEN verified           |
|  |   window.yummyAPI (50 cmds +     |                                                 |
|  |   7 events), Drag & 8-Edge       |   EventLoopProxy<UserEvent> -> evaluate_script  |
|  |   Resize Zones, JS Player Relay  | <---------------------------------------------+ |
|  | - Child Iframes (Kodik/CVH/...): |                                               | |
|  |   CSS AdHide, Esc/F11 Capture,   |   +-----------------------------------------+ | |
|  |   <video> Seek/Telemetry Relay   |   | Rust Async IPC Router (ipc.rs on tokio) | | |
|  +----------------+-----------------+   +---------------------+-------------------+ | |
|                   | HTTP/1.1 GET/HEAD/OPTIONS                 |                     | |
|                   v                                           v                     | |
|  +----------------------------------+   +-----------------------------------------+ | |
|  | hyper Loopback Server (server.rs)|   | Shared AppServices (Arc)                | | |
|  | 127.0.0.1:<ephemeral_port>       |   | - SessionStore (session.rs)             | | |
|  | - /* -> renderer (disk/embedded) |   | - ApiService (api.rs)                   | | |
|  | - /models/* -> models/           |   | - StreamExtractor (extractor.rs)        | | |
|  | - /proxy/stream.m3u8?t=..&u=..   |   | - DownloadManager (downloader.rs + Job) | | |
|  | - /proxy/stream.mp4?t=..&u=..    |   | - WatchedMatcher (matcher.rs)           | | |
|  +----------------------------------+   | - UpdaterService (updater.rs)           | | |
|                                         | - AdBlock & OS Helpers (adblock/win_os) | | |
|                                         +-----------------------------------------+ | |
+---------------------------------------------------------------------------------------+
```

### Threading, IPC Wire Protocol & Security Boundary

1. **STA Main Thread vs. `tokio` Multi-Thread Runtime:**
   - `tao::window::Window` and `wry::WebView` are `!Send + !Sync` on the main Win32 STA thread. A background `tokio::runtime::Runtime` executes all network, disk, matcher, and FFmpeg tasks.
   - Cross-thread UI operations travel strictly via `tao::event_loop::EventLoopProxy<UserEvent>`:
     ```rust
     pub enum UserEvent {
         IpcReply { id: u64, ok: bool, payload_json: String },
         PushEvent { channel: &'static str, payload_json: String },
         WindowOp { op: WindowCmd, reply: Option<tokio::sync::oneshot::Sender<serde_json::Value>> },
         EvalJs(String),
         Quit(i32),
     }
     ```
   - Synchronous WebView2 COM callbacks (`add_WebResourceRequested`, `add_AcceleratorKeyPressed`, `add_ContainsFullScreenElementChanged`) never call `evaluate_script` re-entrantly; they post `UserEvent` via `EventLoopProxy`.

2. **IPC Wire Schema & Subframe Privilege Isolation:**
   - `wry` exposes `window.ipc.postMessage` in all frames. To block cross-origin `<iframe>` privilege escalation:
     - `bridge_js.rs` embeds a random 128-bit hex `IPC_TOKEN` inside a top-frame-only guard (`if (window !== window.top) { initChildFrameBridge(); return; }`). Child frames never receive `IPC_TOKEN` or `window.yummyAPI`.
     - Request JSON: `{ "id": 1, "token": "<128bit_hex>", "cmd": "api:searchQuick", "args": ["наруто", 12, 0] }`.
     - `with_ipc_handler(|req: http::Request<String>| ...)` verifies `req.uri()` starts with `http://127.0.0.1:<port>` AND constant-time matches `msg.token == ipc_token` before dispatching `ipc::dispatch(...)`.
     - Reply JS call: `window.__yummyIpcResolve(id, ok, payload)` where `payload` is serialized via a JS-safe JSON encoder escaping `U+2028`/`U+2029`.
     - Event push JS call: `window.__yummyEmit(channel, payload)`.
     - `os:openPath` validates the target path exists and opens directories via `explorer.exe <dir>` or reveals files via `explorer.exe /select,<file>`, never invoking `ShellExecuteW` on executable files.

3. **Complete `window.yummyAPI` Surface (50 Invoke + 7 Event Channels):**
   - **Data & Catalog (`9`):** `api:getFeed(watches)`, `api:getGenres()`, `api:queryCatalog(filters)`, `api:searchQuick(query, limit, offset)`, `api:getAnimeDetails(idOrSlug)`, `api:getAnimeVideos(animeId)`, `api:getRecommendations(animeId, limit, offset)`, `api:getSmartRecommendations(stackIds)`, `api:getSchedule()`.
   - **Streams, Skips & GPU (`3`):** `stream:resolve(payload)` (`ipc.rs` wraps raw `qualities`/`bestUrl`/`chosenUrl` into `/proxy/stream.{m3u8,mp4}` URLs), `stream:resolveSkips(payload)`, `gpu:getInfo()`.
   - **Batch Downloader & Explorer (`6`):** `download:pickFolder()`, `download:startAnime(payload)`, `download:cancel(jobId)`, `download:clearFinished()`, `download:getJobs()`, `os:openPath(targetPath)`.
   - **Session & Stack (`10`):** `session:getState()`, `session:updateProgress(payload)`, `session:addToStack(animeItem)`, `session:removeFromStack(animeId)`, `session:togglePinStack(animeId)`, `session:clearStack()`, `session:toggleEpisodeWatched(animeId, ep, meta)`, `session:recordEpisodeChecked(animeId, ep, meta)`, `session:markAllEpisodesWatched(payload)`, `session:updateSettings(patch)`.
   - **Watched Collection & Matcher (`8`):** `watched:toggle(animePayload)`, `watched:remove(animeId)`, `watched:importBulk(rawText)`, `watched:retryUnresolved(id, newQuery)`, `watched:acceptGuess(id)`, `watched:removeUnresolved(id)`, `watched:clearUnresolved()`, `watched:getStatus()`.
   - **Subframe Player Relay (`1`):** `playerCommand(cmdPayload)` — handled in `bridge_js.rs` via `postMessage` (`{ __yummyPlayerCmd: cmdPayload, reqId }`) to `#animePlayerIframe` with recursive nested-iframe forwarding, `{ cmd: 'seek', seconds?, deltaSeconds? }` + `__yummyPendingSeek` support, and a `350ms` timeout resolving `{ ok: false }` (`ipc.rs` keeps a `{ ok: false }` no-op fallback).
   - **Window & OS (`11` = 9 legacy + 2 frameless helpers):** `win:minimize()`, `win:maximize()` (returns `bool`), `win:close()`, `win:toggleAlwaysOnTop()` (returns `bool`), `win:toggleFullscreen()` (returns `bool`), `win:setFullscreen(flag)` (returns `bool`), `win:startDrag()`, `win:startResize(direction)`, `os:createDesktopShortcut()`, `os:openExternal(url)`, `app:getPortableInfo()`.
   - **Auto-Updater (`2`):** `updater:check()`, `updater:apply()`.
   - **Host -> Renderer Events (`7`, each returning `() => void` unsubscribe):** `watched:status` (includes `sessionState` on item/run completion), `updater:status`, `adblock:blocked` (`{ total, url }`), `win:state` (`{ maximized, fullscreen, alwaysOnTop }`), `win:escape`, `win:f11`, `download:update`.

### WebView2 Hooks, Windowing & Loopback Proxy Details

1. **Path Resolution & Single-Instance Lock (`main.rs`):**
   - Path discovery:
     - If `<exe_dir>/installed-manifest.json` exists -> **Installed Mode**: `is_installed = true`, `is_packaged = true`, `app_root = <exe_dir>`, `data_root = %LOCALAPPDATA%\YummyOLED`.
     - Else walk `exe_dir.ancestors().take(4)` looking for `package.json` with `"name": "yummy-oled-desktop"` -> **Repo/Dev Mode**: `is_installed = false`, `is_packaged = !exe_dir_in_cargo_target`, `base_dir = <repo_root>`, `data_root = <repo_root>/user_data` (or `<repo_root>/.cache/selftest_profile` when `--selftest` is passed).
     - Else -> **Standalone Portable Mode**: `base_dir = <exe_dir>`, `data_root = <exe_dir>/user_data`.
   - Acquires Win32 named mutex `Local\YummyOLED_<fnv1a64(data_root)>` (skipped in `--selftest`); if `ERROR_ALREADY_EXISTS`, brings existing `YummyOLED` window to foreground and exits `0`.
   - `#![windows_subsystem = "windows"]` prevents console flash in normal launches; in `--selftest`, `Stdio::inherit()` / file output preserves `SELFTEST_RESULT:...`.
   - Window starts hidden (`with_visible(false)`) with `#000000` background and saved `always_on_top`. In normal mode, `window.set_visible(true)` runs once the initial page loads; in `--selftest`, the `tao` window stays hidden while `ICoreWebView2Controller::put_IsVisible(TRUE)` keeps `document.hidden === false` so WebGPU `requestAnimationFrame` executes unthrottled.

2. **`ICoreWebView2` COM Hooks (`main.rs` via `webview2-com`):**
   - Before `webview.load_url(...)`:
     - Enables `ICoreWebView2Settings8::put_IsNonClientRegionSupportEnabled(TRUE)` (if available on installed WebView2 Runtime) so CSS `-webkit-app-region: drag` / `no-drag` works natively, backed up by JS `#titlebar` drag delegation (left-button + 4px move threshold, excluding `.titlebar-left, .titlebar-right, .global-search, .window-controls, button, input, select, a`) and 5px 8-edge resize zones (`win:startResize` -> `Window::drag_resize_window`).
     - Calls `AddWebResourceRequestedFilter("*", COREWEBVIEW2_WEB_RESOURCE_CONTEXT_ALL)` and attaches `add_WebResourceRequested`:
       - Fast-returns on `http://127.0.0.1:<port>/`.
       - Checks `adblock_enabled` (`AtomicBool`) + precompiled `adblock::should_block_request(uri, is_subframe)`. If blocked, sets `CreateWebResourceResponse(None, 403, w!("Blocked"), w!(""))` and posts `PushEvent("adblock:blocked", ...)`.
       - Records observed `.m3u8`/`.mp4` media URLs into `last_captured_stream_url` for non-Kodik iframe fallback.
       - Rewrites `127.0.0.1` `Referer`/`Origin` headers on requests to `yummyani.me`, `yani.tv`, `kodik*`, `solodcdn*`, `allarknow*`, `serpens*`, and `aksor*` to `https://old.yummyani.me/` (or `https://kodikplayer.com/` for `solodcdn`/`kodik-storage`).
     - Attaches `add_AcceleratorKeyPressed` on `ICoreWebView2Controller`: ignores key-up/repeat; on `VK_ESCAPE` leaves `Handled = FALSE` (allowing native HTML5 iframe fullscreen exit) and dispatches `UserEvent::WindowOp(Escape)`; on `VK_F11` sets `Handled = TRUE` and dispatches `UserEvent::WindowOp(ToggleFullscreenByF11)`.
     - Attaches `add_ContainsFullScreenElementChanged` to synchronize `win:state`.

3. **Streaming `hyper` Loopback Server & HLS Rewriter (`server.rs`):**
   - Uses `hyper 1.x` (`http1`) over `tokio::net::TcpListener` (`127.0.0.1:0`) with random 128-bit `proxy_token`.
   - Static routes: serves `src/renderer/*` from `<base_dir>/src/renderer` when present on disk or fallback `include_bytes!` embedded assets, plus `/models/*` from `<models_root>` with canonical path guards.
   - Proxy routes: `/proxy/stream.m3u8?t=<token>&u=<url>&r=<ref>` and `/proxy/stream.mp4?t=<token>&u=<url>&r=<ref>`:
     - Handles `OPTIONS` (`204 No Content`), `HEAD`, and `GET` with `Access-Control-Allow-Origin: *`, `Access-Control-Allow-Headers: *`, and `Access-Control-Expose-Headers: Content-Length, Content-Range, Accept-Ranges`.
     - Validates `t == proxy_token` in constant time; uses a dedicated `reqwest::Client` configured with a custom `reqwest::dns::Resolve` + `reqwest::redirect::Policy` (max 5 hops) rejecting loopback, RFC1918, link-local, CGNAT (`100.64.0.0/10`), ULA (`fc00::/7`), IPv4-mapped IPv6, multicast, and unspecified IPs on every lookup and redirect.
     - For HLS playlists (`.m3u8` / `mpegurl`, capped at 8 MB): resolves every non-comment segment/variant line AND every `URI="([^"]+)"` attribute on `#EXT-X-*` tags (`#EXT-X-MAP`, `#EXT-X-KEY`, `#EXT-X-MEDIA`, `#EXT-X-I-FRAME-STREAM-INF`) against the final upstream URL, rewriting variant `.m3u8` URLs to `/proxy/stream.m3u8?...` and media/init/key URLs to `/proxy/stream.mp4?...`.
     - For binary segments/MP4s: streams `reqwest::Response::bytes_stream()` directly through `hyper` (`200` or `206`), automatically cancelling the upstream download if the client disconnects during seeking.

4. **Win32 Process Lifecycle, OS Helpers & `WebView2Loader.dll`:**
   - `DownloadManager` creates a Win32 Job Object (`JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE`) and assigns every spawned `models/bin/ffmpeg.exe` process (`CREATE_NO_WINDOW`) to it, guaranteeing OS-level termination on crash/kill, and explicitly runs `shutdown_all()` on `win:close`, `updater:apply`, `--selftest` exit, and `LoopDestroyed`.
   - `download:pickFolder` runs `rfd::FileDialog` on a dedicated `std::thread::spawn` (fresh STA COM thread) and persists `lastDownloadDir` in `SessionStore`.
   - `win_os.rs` implements DXGI GPU enumeration (`CreateDXGIFactory1` -> `EnumAdapters1`, preferring discrete `0x10DE`/`0x1002` or max VRAM) and native COM `.lnk` creation (`IShellLinkW` + `IPersistFile` + `SHGetKnownFolderPath(&FOLDERID_Desktop)` -> `YummyOLED Anime.lnk`).
   - On `gnullvm`/`gnu` targets, `build.rs` / `scripts/build-exe.js` copies `WebView2Loader.dll` (`out/x64/WebView2Loader.dll`) next to `YummyOLED.exe`.

---

## Alternatives Considered

1. **Full Tauri v2 Framework vs. Direct `tao` + `wry` + `webview2-com` + `hyper`:**
   - *Rejected by author:* Tauri v2 imposes its own `window.__TAURI__` capability schema and project layout, whereas `tao` + `wry` + `webview2-com` let us preserve `window.yummyAPI`, inject dual-context subframe bridges, and attach `ICoreWebView2::add_WebResourceRequested` directly.
2. **`wry::with_asynchronous_custom_protocol` (`http://yummy.localhost`) vs. Streaming `hyper` TCP Loopback (`http://127.0.0.1:<port>`):**
   - *Rejected by author:* `wry`'s custom protocol responder requires materializing full `Vec<u8>` response bodies in memory rather than chunk-streaming multi-hundred-MB `.mp4` byte ranges, and breaks `Hls.js` `blob:` Worker relative/CORS semantics on some WebView2 versions. `hyper` over `127.0.0.1:0` streams chunks with O(1) memory.
3. **Direct Cross-Origin CDN Playback in `<video>` vs. Local Loopback `/proxy/stream.{m3u8,mp4}`:**
   - *Rejected by author:* WebView2 cannot append `Access-Control-Allow-Origin: *` onto cross-origin CDN responses without host proxying, which would taint `<video crossorigin="anonymous">` and break WebGPU `Anime4K`.

---

## Risks & Mitigations

| Risk | Impact | Mitigation |
| :--- | :--- | :--- |
| Legacy `session-state.json` mixed types (`"episode": 5` vs `"5"`, `null`s, extra keys). | Loss of watch stack or watched list. | Forgiving `serde` deserializers (`string_or_num`, `opt_string_or_num`), `#[serde(default)]`, `.bak` recovery, and legacy fixture unit tests. |
| Cross-origin `<iframe>` calling `window.ipc.postMessage` or `/proxy/stream` SSRF. | Privilege escalation or LAN probing. | Verify `req.uri()` == `http://127.0.0.1:<port>` + 128-bit top-frame `ipc_token`; DNS-level private IP blocker + redirect re-validation + 128-bit `proxy_token`. |
| Non-Kodik balancers (`Alloha`/`CVH`) lacking a Kodik mirror (~5% of episodes) use obfuscated dynamic XHR rather than static HTML. | Direct stream extraction may fail for batch `ffmpeg` downloads on those rare titles. | Resolve Kodik mirrors first, try direct embed parsing + live `WebResourceRequested` URL capture (`last_captured_stream_url`) for playback, fall back cleanly to `<iframe>` in UI, and surface a clear Russian message in `DownloadManager`. |
| Upgrading `v1.1.1 -> v2.0.0` via `Setup.exe` over existing Electron install. | Leftover ~205 MB Electron DLLs/`.pak` or locked `ffmpeg.exe`. | Kill `ffmpeg` via Job Object + `shutdown_all()` in `updater:apply`, and purge legacy Electron files (`resources/`, `locales/`, `*.pak`, `icudtl.dat`, `ffmpeg.dll`, `libEGL.dll`, `libGLESv2.dll`, `vulkan-1.dll`, `d3dcompiler_47.dll`) in `Installer.cs`. |
| `gnullvm` dynamic import of `WebView2Loader.dll` or missing WebView2 Runtime. | Startup failure. | Stage `WebView2Loader.dll` next to `YummyOLED.exe`; show UTF-16 `MessageBoxW` with Microsoft WebView2 link if `WebViewBuilder::build` returns an error. |

---

## Detailed Implementation Plan

### Target Scope & File Boundary

| Action | File Path | Rationale |
| :--- | :--- | :--- |
| **Create** | `src-rust/Cargo.toml` | Package manifest (`yummy-oled` `2.0.0`) with `[lib]` + `[[bin]] YummyOLED` + `[[bin]] YummyAnime`, pinned dependencies (`tao = "0.30"`, `wry = "0.47"`, `webview2-com = "0.33"`, `windows = "0.58"`, `windows-core = "0.58"`, `windows-sys = "0.59"`, `tokio = "1"`, `hyper = "1"`, `hyper-util = "0.1"`, `http-body-util = "0.1"`, `http = "1"`, `reqwest = "0.12"`, `serde = "1"`, `serde_json = "1"`, `regex = "1"`, `url = "2"`, `percent-encoding = "2"`, `base64 = "0.22"`, `parking_lot = "0.12"`, `rfd = "0.15"`, `futures-util = "0.3"`, `bytes = "1"`), `[build-dependencies]` (`embed-resource = "2.5"`), and release profile (`opt-level = 3`, `lto = "thin"`, `strip = true`). |
| **Create** | `src-rust/Cargo.lock` | Deterministic dependency lockfile for reproducible local and CI builds. |
| **Create** | `src-rust/build.rs` | Compiles Windows icon (`../assets/icon.ico`) into PE resources via `embed-resource` (`llvm-rc` / `windres` / `rc.exe`) and copies `WebView2Loader.dll` next to output binaries on non-MSVC targets. |
| **Create** | `src-rust/src/lib.rs` | Crate library root re-exporting domain modules (`session`, `adblock`, `win_os`, `api`, `extractor`, `downloader`, `matcher`, `updater`, `server`, `bridge_js`, `ipc`) for `cargo test` and `main.rs`. |
| **Create** | `src-rust/src/main.rs` | `YummyOLED.exe` entry point (`#![windows_subsystem = "windows"]`): path discovery, single-instance Win32 mutex, `tokio` runtime, `hyper` loopback server, `tao` frameless window, `wry` + `ICoreWebView2` hooks (`WebResourceRequested`, `AcceleratorKeyPressed`, `ContainsFullScreenElementChanged`), `UserEvent` dispatch, and 13-scenario `--selftest` runner. |
| **Create** | `src-rust/src/bin/launcher.rs` | `YummyAnime.exe` root launcher (`#![windows_subsystem = "windows"]`): resolves sibling `YummyOLED.exe` or `dist\YummyOLED-win32-x64\YummyOLED.exe`, forwards `args_os()` verbatim with `Stdio::inherit()` in `--selftest`/`--wait` mode, and displays `MessageBoxW` on error. |
| **Create** | `src-rust/src/bridge_js.rs` | Dual-context WebView2 initialization script: top-frame `window.yummyAPI` (50 invoke + 7 events + `IPC_TOKEN`), `#titlebar` drag & 8-edge resize zones, JS `playerCommand` subframe relay (`350ms` timeout), and child-frame CSS ad-hiding + `Escape`/`F11` + `<video>` seek/telemetry bridge. |
| **Create** | `src-rust/src/ipc.rs` | Origin- and token-verified async IPC router dispatching all commands to `AppServices` and wrapping `stream:resolve` URLs into `/proxy/stream.{m3u8,mp4}`. |
| **Create** | `src-rust/src/server.rs` | `hyper` HTTP/1.1 loopback server serving `src/renderer/*` (disk + embedded fallback), `/models/*`, and `/proxy/stream.{m3u8,mp4}` with full `#EXT-X-*` `URI="..."` rewriting, byte-range streaming, CORS `OPTIONS`/expose headers, and DNS/redirect SSRF blocking. |
| **Create** | `src-rust/src/session.rs` | `SessionStore` with forgiving `serde` deserializers, atomic `.tmp`/`.bak` writes, `duration >= 120` completion reset (`>=92%`/`<=25s`), ongoing guard, `removeFromStack` `lastSession` promotion, and auto-watched rules. |
| **Create** | `src-rust/src/api.rs` | `ApiService` with `old.yummyani.me/api` -> `api.yani.tv` failover, TTL cache, `poster.best`/`poster.card` synthesis, `//` iframe normalization, `/feed` camelCase remapping, and `from_ai` recommendation fallback. |
| **Create** | `src-rust/src/extractor.rs` | `StreamExtractor` returning raw CDN `qualities`/`bestUrl`/`chosenUrl`: Kodik HTML/iframe/`/ftor` + 26-rotation Base64 decoder + `parseSkipButtons`, Aksor/Alloha/CVH fallback, cross-balancer `excludeUrls`, and 3-tier `{ time, length }` / `skip_button=` / AniSkip resolver. |
| **Create** | `src-rust/src/downloader.rs` | `DownloadManager` with Win32 `JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE`, sequential `ffmpeg.exe` spawning (`CREATE_NO_WINDOW`), `>1 MB` existing-file skip, live `out_time_us` progress, job cancellation (`.part.mp4` cleanup), and `shutdown_all()`. |
| **Create** | `src-rust/src/matcher.rs` | `WatchedMatcherService`: multi-format list parser, EN->RU layout fixer, Russian phonetic skeleton, Damerau-Levenshtein + n-gram Dice scorer, top-300 cache, Shikimori fallback, `CONCURRENCY = 2` worker, `resume_pending_on_startup()`, and `sessionState` embedding on `watched:status`. |
| **Create** | `src-rust/src/updater.rs` | `UpdaterService`: semver comparator, `ClearName666/Yummy` `Setup` asset selector (excluding `Uninstall`), `<data_root>/temp` streaming download with `MZ` check, and detached `/S /UPDATE /RELAUNCH /PID=<pid> /D=<dir>` spawn. |
| **Create** | `src-rust/src/adblock.rs` | Precompiled `RegexSet` + domain/keyword filter matching `src/main/adblock.js` and outbound `Referer`/`Origin` normalization rules. |
| **Create** | `src-rust/src/win_os.rs` | Windows DXGI discrete GPU adapter detection (`gpu:getInfo`), COM `IShellLinkW` + `SHGetKnownFolderPath` `.lnk` shortcut creator (`YummyOLED Anime.lnk`), and safe Explorer folder/file reveal (`os:openPath`). |
| **Modify** | `scripts/build-exe.js` | Wipes `dist/YummyOLED-win32-x64/`, runs `cargo build --release --manifest-path src-rust/Cargo.toml`, stages `YummyOLED.exe`, `WebView2Loader.dll` (if present), `src/renderer/`, `models/`, and `icon.ico` into `dist/YummyOLED-win32-x64/`, and copies `YummyAnime.exe` to repo root. |
| **Modify** | `package.json` | Bump version to `2.0.0`, remove `"main"`, `"electron"`, `"@electron/packager"`, and `"kodikwrapper"`, and update `"start"` / `"selftest"` scripts to run the Rust host. |
| **Modify** | `package-lock.json` | Sync lockfile with `package.json` so `npm ci` in GitHub Actions succeeds cleanly. |
| **Modify** | `installer/Installer.cs` | Bump version to `2.0.0`, update all 3 disk-space labels from `~315 МБ` to `~120 МБ`, and delete stale v1.1.1 Electron files/folders (`resources`, `locales`, `*.pak`, `icudtl.dat`, `v8_context_snapshot.bin`, `ffmpeg.dll`, `libEGL.dll`, `libGLESv2.dll`, `vulkan-1.dll`, `d3dcompiler_47.dll`) during extraction. |
| **Modify** | `installer/Uninstaller.cs` | Bump version to `2.0.0` and also remove `WebView2Loader.dll` / `webview2_profile` when cleaning up. |
| **Modify** | `.github/workflows/build.yml` | Install `dtolnay/rust-toolchain@stable` (`x86_64-pc-windows-msvc`) + `Swatinem/rust-cache@v2` before `npm run dist`. |
| **Modify** | `README.md` | Document the Rust + WebView2 native engine architecture, `v2.0.0` Setup link, ~120 MB footprint, and build prerequisites. |
| **Delete** | `scripts/Launcher.cs` | Superseded by `src-rust/src/bin/launcher.rs`. |
| **Delete** | `src/main/main.js` | Superseded by `src-rust/src/main.rs` and `src-rust/src/ipc.rs`. |
| **Delete** | `src/main/preload.js` | Superseded by `src-rust/src/bridge_js.rs`. |
| **Delete** | `src/main/apiService.js` | Superseded by `src-rust/src/api.rs`. |
| **Delete** | `src/main/sessionStore.js` | Superseded by `src-rust/src/session.rs`. |
| **Delete** | `src/main/streamExtractor.js` | Superseded by `src-rust/src/extractor.rs`. |
| **Delete** | `src/main/downloadManager.js` | Superseded by `src-rust/src/downloader.rs`. |
| **Delete** | `src/main/watchedMatcher.js` | Superseded by `src-rust/src/matcher.rs`. |
| **Delete** | `src/main/updaterService.js` | Superseded by `src-rust/src/updater.rs`. |
| **Delete** | `src/main/adblock.js` | Superseded by `src-rust/src/adblock.rs`, `src-rust/src/win_os.rs`, and `src-rust/src/bridge_js.rs`. |

---

### Phasing & Checkpoints

1. **Phase 1 — Core Rust Library, Domain Modules & Unit Tests (`cargo test --lib`):**
   - Create `src-rust/Cargo.toml`, `build.rs`, `src/lib.rs`, `session.rs`, `adblock.rs`, `win_os.rs`, `matcher.rs`, `updater.rs`, `api.rs`, `extractor.rs`, `downloader.rs`, and `server.rs` (with minimal `main.rs` and `bin/launcher.rs` entry stubs so Cargo targets resolve).
   - Checkpoint: `cargo test --manifest-path src-rust/Cargo.toml` passes 100% of unit tests.
2. **Phase 2 — WebView2 Host, Dual-Frame Bridge, IPC Router & Root Launcher:**
   - Complete `bridge_js.rs`, `ipc.rs`, `main.rs`, and `bin/launcher.rs`; build `--release`.
   - Checkpoint: `src-rust\target\release\YummyAnime.exe --selftest` (preferring sibling `YummyOLED.exe`) passes end-to-end.
3. **Phase 3 — Packaging Pipeline, Legacy Cleanup & Windows Setup (`v2.0.0`):**
   - Update `scripts/build-exe.js`, `package.json`, `package-lock.json`, `installer/Installer.cs`, `installer/Uninstaller.cs`, `.github/workflows/build.yml`, and `README.md`; delete `src/main/*.js` and `scripts/Launcher.cs`.
   - Checkpoint: `npm run dist` produces `dist/YummyOLED-win32-x64/YummyOLED.exe`, root `YummyAnime.exe`, and `release/YummyOLED-Setup-2.0.0.exe`.
4. **Phase 4 — 13-Scenario Behavioral Verification, Goldfish Diff Review & Graphify `--update`:**
   - Execute `npm run selftest` + root `YummyAnime.exe` argument forwarding check, run fresh-context Goldfish diff review on the Rust implementation, and incrementally update `graphify-out/` (`--update`).

---

### Multi-Scenario Verification & Test Plan

1. **Scenario 1 — Legacy Electron `session-state.json` Migration:** Load mixed numeric/string `episode`, float/string `rating`, `null` optional fields, `activeStack`, `watchedAnime`, and `unresolvedWatched`; verify lossless load and `.bak` creation.
2. **Scenario 2 — Episode Completion Reset & Auto-Watched Promotion:** Watch Episode 1 (`duration >= 120`) to `1415 / 1422` sec (`>=92%`) -> verify resume resets to `0` while `watchedEpisodes` records `"1"`; check all episodes `1..3` of a finished 3-episode anime -> verify `source: "auto"` promotion; verify ongoing guard and 1-episode movie guard.
3. **Scenario 3 — User Settings Permutations:** Toggle `adblockEnabled`, `autoAddWatchingToStack` (`false` vs `true`), `preferredPlayer` (`Kodik`/`CVH`/`Alloha`), `catalogView`, `aiPresetMode` (`recommended`/`custom`), and `alwaysOnTop`; verify persistence across reload.
4. **Scenario 4 — Arbitrary Bulk Watched Import & Typo/Layout Recovery:** Test commas, newlines, semicolons, ratings `(10/10)`, inline numbered lists `1. ... 2) ...`, Russian typos (`"Вайлет Эвергарден"`, `"Тетрать смерти"`, `"Атака тетанов"`, `"Магичекая битва"`, `"Клинок расекающий демонов"`), EN->RU layout (`"Fnfrf nbnfyjd"`), and unknown gibberish -> verify matches + `sessionState` in `watched:status` + `not_found` isolation.
5. **Scenario 5 — Direct Stream Extraction & Loopback HLS Proxy CORS/SSRF:** Resolve Episode 1 of *Violet Evergarden* (`1506`), verify `bestUrl` uses `/proxy/stream.m3u8`, `OPTIONS` + `GET` return `Access-Control-Allow-Origin: *` + `Access-Control-Expose-Headers`, `#EXT-X-*` / segment URLs are rewritten, and invalid `t` token or `127.0.0.1` / `192.168.1.1` target returns `403`.
6. **Scenario 6 — WebGPU `Anime4K` Progressive Disclosure & Idle 0% GPU:** Verify lazy loading (`Anime4KWebGPU`/`Hls` absent at boot, `gpuEngine.device === null`), toggle ON (`Recommended` hides custom drawer), switch `Custom` (drawer visible), compile `lineart-cas-upscale.wgsl` pipeline cleanly, toggle OFF (`isLoopActive === false`).
7. **Scenario 7 — Auto-Marathon Persistence Across `Esc` & Manual Episode Switches:** Enable Auto-Marathon -> verify Fullscreen + Custom Direct Player + `#hudMarathonBadge`; press `Esc` -> fullscreen exits while `marathonActive` and Custom Player persist; switch manually to Ep `2` tile and Ep `3` `#hudEpisodeSelect` -> Custom Player persists.
8. **Scenario 8 — Broken Episode Stream Error Recovery & Unbreakable `Escape`:** Trigger broken stream/iframe error in `stage-fullscreen`; verify `#stageErrorOverlay` + `#stageEscapeToolbar` appear and `Escape` immediately collapses fullscreen without hanging.
9. **Scenario 9 — Three-Tier AdBlock, Referer Normalization & IPC Origin Guard:** Verify `should_block_request` blocks `mc.yandex.ru`, `doubleclick.net`, `1xbet`, `/vast.xml` while allowing `.m3u8`/`.ts`/`.mp4` and `kodikplayer.com`, and verify IPC drops missing/invalid `ipc_token`.
10. **Scenario 10 — Opening/Ending Skip Timecode Resolution:** Verify `{ time, length }`, `skip_button=` URL parameter parsing, Kodik inline skip buttons, and live AniSkip API fallback.
11. **Scenario 11 — Root `YummyAnime.exe` Argument Forwarding:** Run `YummyAnime.exe --selftest` from CLI with extra quoted/Cyrillic diagnostic args (non-recursively) and verify lossless argument forwarding + exit code `0`.
12. **Scenario 12 — GitHub Auto-Updater Semver & Setup Asset Filter:** Verify `UpdaterService` comparing `1.1.1` vs `2.0.0` and selecting `YummyOLED-Setup-*.exe` while rejecting `Uninstall-YummyOLED.exe`.
13. **Scenario 13 — Batch `ffmpeg.exe` Download Start, Cancellation & `.part.mp4` Cleanup:** Start a multi-episode download into `.cache/selftest_dl`, verify `download:update` emits active status, invoke `download:cancel`, and verify `ffmpeg.exe` terminates cleanly and temporary `.part.mp4` files are removed.
