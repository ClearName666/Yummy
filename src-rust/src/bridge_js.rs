/// Generates the dual-context WebView2 initialization script injected via
/// `WebViewBuilder::with_initialization_script_for_main_only(..., false)`.
///
/// - In `window !== window.top` (all nested player iframes): runs `initChildFrameBridge()`
///   and returns immediately BEFORE `IPC_TOKEN` is ever defined, preventing cross-origin
///   subframes from reading `IPC_TOKEN` or `window.yummyAPI`.
/// - In `window === window.top` (our `http://127.0.0.1:<port>` app UI): exposes the full
///   `window.yummyAPI` surface (50 invoke methods + 7 event channels), frameless titlebar
///   drag/dblclick fallback, 8-edge resize handles, and cross-origin `playerCommand` relay.
pub fn build_dual_context_init_script(ipc_token: &str, local_port: u16) -> String {
    format!(
        r#"(function() {{
  'use strict';

  function initChildFrameBridge() {{
    if (window.__YUMMY_OLED_BRIDGE_V3__) return;
    window.__YUMMY_OLED_BRIDGE_V3__ = true;

    try {{ window.open = function() {{ return null; }}; }} catch (_) {{}}

    function injectAdCosmeticCss() {{
      try {{
        const root = document.head || document.documentElement;
        if (!root) return false;
        const style = document.createElement('style');
        style.textContent = `
          .vast-blocker, .vast-container, .preroll-container, .adv-wrapper,
          .ad-container, .ads-box, [id^="ad_"], [class*="popunder"],
          .promo-float, .tg-banner, .bet-banner, a[href*="1xbet"], a[href*="mostbet"], a[href*="melbet"] {{
            display: none !important;
            opacity: 0 !important;
            pointer-events: none !important;
          }}
        `;
        root.appendChild(style);
        return true;
      }} catch (_) {{
        return false;
      }}
    }}

    if (!injectAdCosmeticCss()) {{
      window.addEventListener('DOMContentLoaded', injectAdCosmeticCss, {{ once: true }});
    }}

    window.addEventListener('keydown', function(e) {{
      if (e.key === 'Escape' || e.key === 'F11') {{
        try {{
          window.top.postMessage({{ __yummyBridgeKey: e.key }}, '*');
        }} catch (_) {{}}
      }}
    }}, true);

    function findVideosDeep(root) {{
      const out = [];
      try {{
        out.push(...root.querySelectorAll('video'));
        const els = root.querySelectorAll('*');
        for (let i = 0; i < els.length; i++) {{
          if (els[i].shadowRoot) out.push(...findVideosDeep(els[i].shadowRoot));
        }}
      }} catch (_) {{}}
      return out;
    }}

    window.addEventListener('message', function(e) {{
      const data = e && e.data;
      if (!data || typeof data !== 'object' || !data.__yummyPlayerCmd) return;
      const payload = data.__yummyPlayerCmd;
      const reqId = data.reqId;

      // Forward recursively to nested iframes (e.g., Kodik season wrapper -> seria iframe)
      try {{
        const frames = document.querySelectorAll('iframe');
        for (let i = 0; i < frames.length; i++) {{
          try {{
            if (frames[i].contentWindow) {{
              frames[i].contentWindow.postMessage(data, '*');
            }}
          }} catch (_) {{}}
        }}
      }} catch (_) {{}}

      const vids = findVideosDeep(document);
      if (!vids.length) {{
        if (payload.cmd === 'seek') {{
          if (typeof payload.seconds === 'number') {{
            window.__yummyPendingSeek = Math.max(0, payload.seconds);
            window.__yummyPendingSeekDelta = null;
          }} else if (typeof payload.deltaSeconds === 'number') {{
            window.__yummyPendingSeekDelta = payload.deltaSeconds;
          }}
        }}
        if (reqId) {{
          try {{
            window.top.postMessage({{ __yummyCmdAck: reqId, result: {{ ok: false, queued: true }} }}, '*');
          }} catch (_) {{}}
        }}
        return;
      }}
      vids.sort((a, b) => (Number(b.duration) || 0) - (Number(a.duration) || 0));
      const v = vids[0];
      let result = null;

      if (payload.cmd === 'seek') {{
        let target = typeof payload.deltaSeconds === 'number'
          ? (Number(v.currentTime) || 0) + payload.deltaSeconds
          : Number(payload.seconds) || 0;
        if (v.duration && target > v.duration - 2) target = Math.max(0, v.duration - 2);
        if (v.readyState >= 1) {{
          try {{ v.currentTime = Math.max(0, target); }} catch (_) {{}}
          try {{ v.play().catch(function(){{}}); }} catch (_) {{}}
        }} else {{
          window.__yummyPendingSeek = Math.max(0, target);
        }}
        result = {{
          ok: true,
          sought: true,
          currentTime: Math.floor(v.currentTime || target),
          duration: Math.floor(v.duration || 0)
        }};
      }} else if (payload.cmd === 'play') {{
        try {{ v.play().catch(function(){{}}); }} catch (_) {{}}
        result = {{ ok: true, playing: true }};
      }} else if (payload.cmd === 'togglePlay') {{
        try {{
          if (v.paused) v.play().catch(function(){{}});
          else v.pause();
        }} catch (_) {{}}
        result = {{ ok: true, paused: Boolean(v.paused) }};
      }}

      if (result && reqId) {{
        try {{
          window.top.postMessage({{ __yummyCmdAck: reqId, result: result }}, '*');
        }} catch (_) {{}}
      }}
    }});

    let cachedVideo = null;
    let lastSentTime = -1;
    let sentEnded = false;
    let sentError = false;
    const bootedAt = Date.now();

    function detectVisibleBalancerError() {{
      try {{
        const bodyText = (document.body && document.body.innerText ? document.body.innerText : '').slice(0, 600);
        const m = bodyText.match(/(видео недоступно|файл не найден|видео удалено|ошибка загрузки|ошибка воспроизведения|заблокировано в вашем регионе|контент недоступен|video not found|file not found|error loading media)/i);
        return m ? m[1] : '';
      }} catch (_) {{
        return '';
      }}
    }}

    function findBestVideo() {{
      if (cachedVideo && cachedVideo.isConnected && (Number(cachedVideo.duration) || 0) > 25) {{
        return cachedVideo;
      }}
      const vids = findVideosDeep(document);
      if (!vids.length) return null;
      vids.sort((a, b) => (Number(b.duration) || 0) - (Number(a.duration) || 0));
      cachedVideo = vids[0];
      return cachedVideo;
    }}

    setInterval(function() {{
      if (document.hidden) return;
      const v = findBestVideo();
      const hasLoadedMedia = Boolean(v && (v.readyState >= 1 || (Number(v.duration) || 0) > 5));

      if (!hasLoadedMedia) {{
        if (!sentError && Date.now() - bootedAt > 2800) {{
          const errTxt = detectVisibleBalancerError();
          if (errTxt) {{
            sentError = true;
            try {{
              window.top.postMessage({{ __yummyBridgeError: true, reason: errTxt }}, '*');
            }} catch (_) {{}}
          }}
        }}
        if (!v) return;
      }}

      if (v.error && !sentError) {{
        sentError = true;
        try {{
          window.top.postMessage({{
            __yummyBridgeError: true,
            reason: 'Ошибка декодирования или загрузки видеопотока (код ' + (v.error.code || 0) + ')'
          }}, '*');
        }} catch (_) {{}}
        return;
      }}

      if (window.__yummyPendingSeekDelta !== undefined && window.__yummyPendingSeekDelta !== null && v.readyState >= 1) {{
        const d = Number(window.__yummyPendingSeekDelta);
        window.__yummyPendingSeekDelta = null;
        const t = Math.max(0, (Number(v.currentTime) || 0) + d);
        if (!v.duration || t < v.duration - 2) {{
          try {{
            v.currentTime = t;
          }} catch (_) {{}}
        }}
      }}

      if (window.__yummyPendingSeek !== undefined && window.__yummyPendingSeek !== null && v.readyState >= 1) {{
        const target = Number(window.__yummyPendingSeek);
        window.__yummyPendingSeek = null;
        if (target >= 0 && (!v.duration || target < v.duration - 2)) {{
          try {{
            v.currentTime = target;
          }} catch (_) {{}}
        }}
      }}

      const cur = Math.floor(Number(v.currentTime) || 0);
      const dur = Math.floor(Number(v.duration) || 0);
      if (v.paused && cur === lastSentTime) return;

      const isEnded = Boolean(v.ended) || (dur > 120 && cur >= dur - 2);
      if (isEnded && !sentEnded) {{
        sentEnded = true;
        try {{
          window.top.postMessage({{
            __yummyBridge: true,
            currentTime: cur,
            duration: dur,
            paused: true,
            ended: true
          }}, '*');
        }} catch (_) {{}}
        return;
      }}
      if (!isEnded) sentEnded = false;

      if (dur > 25 && cur !== lastSentTime) {{
        lastSentTime = cur;
        try {{
          window.top.postMessage({{
            __yummyBridge: true,
            currentTime: cur,
            duration: dur,
            paused: Boolean(v.paused),
            ended: false
          }}, '*');
        }} catch (_) {{}}
      }}
    }}, 1500);
  }}

  if (window !== window.top) {{
    initChildFrameBridge();
    return;
  }}

  // Strictly restrict privileged API initialization to our local loopback origin
  if (window.location.origin !== 'http://127.0.0.1:{local_port}') {{
    return;
  }}
  if (window.__YUMMY_TOP_INIT__) return;
  window.__YUMMY_TOP_INIT__ = true;

  const IPC_TOKEN = '{ipc_token}';
  let nextReqId = 1;
  const pendingCalls = new Map();
  const pendingPlayerCmds = new Map();
  const listeners = new Map();

  function postRawIpc(id, cmd, args) {{
    if (window.ipc && typeof window.ipc.postMessage === 'function') {{
      window.ipc.postMessage(JSON.stringify({{
        id: id,
        token: IPC_TOKEN,
        cmd: cmd,
        args: Array.isArray(args) ? args : []
      }}));
    }}
  }}

  function invoke(cmd, args) {{
    return new Promise((resolve, reject) => {{
      const id = nextReqId++;
      pendingCalls.set(id, {{ resolve, reject }});
      try {{
        postRawIpc(id, cmd, args);
      }} catch (err) {{
        pendingCalls.delete(id);
        reject(err);
      }}
    }});
  }}

  function subscribe(channel, cb) {{
    if (typeof cb !== 'function') return function() {{}};
    let set = listeners.get(channel);
    if (!set) {{
      set = new Set();
      listeners.set(channel, set);
    }}
    set.add(cb);
    return function() {{
      set.delete(cb);
    }};
  }}

  Object.defineProperty(window, '__yummyIpcResolve', {{
    configurable: false,
    enumerable: false,
    writable: false,
    value: function(id, ok, payload) {{
      const entry = pendingCalls.get(id);
      if (!entry) return;
      pendingCalls.delete(id);
      if (ok) {{
        entry.resolve(payload);
      }} else {{
        const msg = typeof payload === 'string' ? payload : (payload && payload.message) || 'IPC error';
        entry.reject(new Error(msg));
      }}
    }}
  }});

  Object.defineProperty(window, '__yummyEmit', {{
    configurable: false,
    enumerable: false,
    writable: false,
    value: function(channel, payload) {{
      if (channel === 'win:state' && payload) {{
        updateResizeZonesVisibility(Boolean(payload.maximized || payload.fullscreen));
      }}
      const set = listeners.get(channel);
      if (!set) return;
      for (const fn of Array.from(set)) {{
        try {{ fn(payload); }} catch (_) {{}}
      }}
    }}
  }});

  Object.defineProperty(window, '__yummyPostInternalEval', {{
    configurable: false,
    enumerable: false,
    writable: false,
    value: function(evalId, ok, val) {{
      postRawIpc(0, '__internal:evalResult', [evalId, Boolean(ok), val === undefined ? null : val]);
    }}
  }});

  function relayPlayerCommand(cmdPayload) {{
    return new Promise((resolve) => {{
      const iframe = document.getElementById('animePlayerIframe');
      if (!iframe || !iframe.contentWindow) {{
        resolve({{ ok: false }});
        return;
      }}
      const reqId = 'pcmd_' + (nextReqId++) + '_' + Date.now();
      const timer = setTimeout(() => {{
        if (pendingPlayerCmds.has(reqId)) {{
          pendingPlayerCmds.delete(reqId);
          resolve({{ ok: false }});
        }}
      }}, 900);

      pendingPlayerCmds.set(reqId, (res) => {{
        clearTimeout(timer);
        resolve(res || {{ ok: false }});
      }});

      try {{
        iframe.contentWindow.postMessage({{ __yummyPlayerCmd: cmdPayload || {{}}, reqId: reqId }}, '*');
      }} catch (_) {{
        clearTimeout(timer);
        pendingPlayerCmds.delete(reqId);
        resolve({{ ok: false }});
      }}
    }});
  }}

  window.addEventListener('message', function(e) {{
    const d = e && e.data;
    if (!d || typeof d !== 'object') return;
    if (d.__yummyCmdAck && pendingPlayerCmds.has(d.__yummyCmdAck)) {{
      const done = pendingPlayerCmds.get(d.__yummyCmdAck);
      pendingPlayerCmds.delete(d.__yummyCmdAck);
      done(d.result);
    }}
  }});

  // Frameless window drag fallback + 8-edge resize zones
  let resizeHostEl = null;
  let winMaximizedOrFull = false;

  function updateResizeZonesVisibility(isMaxOrFull) {{
    winMaximizedOrFull = Boolean(isMaxOrFull);
    if (resizeHostEl) {{
      const stageFull = document.body && document.body.classList.contains('stage-fullscreen');
      resizeHostEl.style.display = (winMaximizedOrFull || stageFull) ? 'none' : 'block';
    }}
  }}

  function setupFramelessWindowChrome() {{
    const INTERACTIVE_EXCLUDE =
      '.titlebar-left, .titlebar-right, .global-search, .window-controls, button, input, select, textarea, a, [role="button"]';

    let dragState = null;
    document.addEventListener('mousedown', function(e) {{
      if (e.button !== 0) return;
      const tb = document.getElementById('titlebar');
      if (!tb || !tb.contains(e.target)) return;
      if (e.target.closest && e.target.closest(INTERACTIVE_EXCLUDE)) return;
      dragState = {{ x: e.screenX, y: e.screenY, started: false }};
    }}, true);

    window.addEventListener('mousemove', function(e) {{
      if (!dragState || dragState.started) return;
      if ((e.buttons & 1) === 0) {{
        dragState = null;
        return;
      }}
      const dx = Math.abs(e.screenX - dragState.x);
      const dy = Math.abs(e.screenY - dragState.y);
      if (dx >= 4 || dy >= 4) {{
        dragState.started = true;
        invoke('win:startDrag', []).catch(function(){{}});
      }}
    }}, true);

    window.addEventListener('mouseup', function() {{
      dragState = null;
    }}, true);

    document.addEventListener('dblclick', function(e) {{
      if (e.button !== 0) return;
      const tb = document.getElementById('titlebar');
      if (!tb || !tb.contains(e.target)) return;
      if (e.target.closest && e.target.closest(INTERACTIVE_EXCLUDE)) return;
      invoke('win:maximize', []).catch(function(){{}});
    }}, true);

    // 5px invisible 8-direction resize zones for frameless WebView2 window
    if (!resizeHostEl && document.body) {{
      resizeHostEl = document.createElement('div');
      resizeHostEl.id = '__yummyResizeZones';
      resizeHostEl.style.cssText = 'position:fixed;inset:0;pointer-events:none;z-index:2147483646;';
      const zones = [
        ['n',  'top:0;left:6px;right:6px;height:5px;cursor:ns-resize;'],
        ['s',  'bottom:0;left:6px;right:6px;height:5px;cursor:ns-resize;'],
        ['w',  'top:6px;bottom:6px;left:0;width:5px;cursor:ew-resize;'],
        ['e',  'top:6px;bottom:6px;right:0;width:5px;cursor:ew-resize;'],
        ['nw', 'top:0;left:0;width:8px;height:8px;cursor:nwse-resize;'],
        ['ne', 'top:0;right:0;width:8px;height:8px;cursor:nesw-resize;'],
        ['sw', 'bottom:0;left:0;width:8px;height:8px;cursor:nesw-resize;'],
        ['se', 'bottom:0;right:0;width:8px;height:8px;cursor:nwse-resize;']
      ];
      for (const [dir, css] of zones) {{
        const z = document.createElement('div');
        z.style.cssText = 'position:fixed;pointer-events:auto;-webkit-app-region:no-drag;' + css;
        z.addEventListener('mousedown', function(ev) {{
          if (ev.button === 0) {{
            ev.preventDefault();
            ev.stopPropagation();
            invoke('win:startResize', [dir]).catch(function(){{}});
          }}
        }});
        resizeHostEl.appendChild(z);
      }}
      document.body.appendChild(resizeHostEl);
      updateResizeZonesVisibility(winMaximizedOrFull);
    }}
  }}

  if (document.readyState === 'loading') {{
    window.addEventListener('DOMContentLoaded', setupFramelessWindowChrome, {{ once: true }});
  }} else {{
    setupFramelessWindowChrome();
  }}

  window.addEventListener('load', function() {{
    postRawIpc(0, '__internal:appLoaded', []);
  }}, {{ once: true }});

  Object.defineProperty(window, 'yummyAPI', {{
    configurable: false,
    writable: false,
    value: Object.freeze({{
      // Data & Catalog API (9)
      getFeed: (watches) => invoke('api:getFeed', [watches]),
      getGenres: () => invoke('api:getGenres', []),
      queryCatalog: (filters) => invoke('api:queryCatalog', [filters]),
      searchQuick: (query, limit, offset) => invoke('api:searchQuick', [query, limit, offset]),
      getAnimeDetails: (idOrSlug) => invoke('api:getAnimeDetails', [idOrSlug]),
      getAnimeVideos: (animeId) => invoke('api:getAnimeVideos', [animeId]),
      getRecommendations: (animeId, limit, offset) => invoke('api:getRecommendations', [animeId, limit, offset]),
      getSmartRecommendations: (stackIds) => invoke('api:getSmartRecommendations', [stackIds]),
      getSchedule: () => invoke('api:getSchedule', []),
      getStackUpdates: () => invoke('api:getStackUpdates', []),

      // Direct Stream, Skip Timings & GPU Capabilities (3)
      resolveStream: (payload) => invoke('stream:resolve', [payload]),
      resolveSkips: (payload) => invoke('stream:resolveSkips', [payload]),
      getGpuInfo: () => invoke('gpu:getInfo', []),

      // Whole-Anime Batch Downloader (6)
      pickDownloadFolder: () => invoke('download:pickFolder', []),
      startAnimeDownload: (payload) => invoke('download:startAnime', [payload]),
      cancelDownload: (jobId) => invoke('download:cancel', [jobId]),
      clearFinishedDownloads: () => invoke('download:clearFinished', []),
      getDownloadJobs: () => invoke('download:getJobs', []),
      openPathInExplorer: (targetPath) => invoke('os:openPath', [targetPath]),

      // Session & Active Stack (10)
      getState: () => invoke('session:getState', []),
      updateProgress: (payload) => invoke('session:updateProgress', [payload]),
      addToStack: (animeItem) => invoke('session:addToStack', [animeItem]),
      removeFromStack: (animeId) => invoke('session:removeFromStack', [animeId]),
      togglePinStack: (animeId) => invoke('session:togglePinStack', [animeId]),
      clearStack: () => invoke('session:clearStack', []),
      toggleEpisodeWatched: (animeId, ep, meta) => invoke('session:toggleEpisodeWatched', [animeId, ep, meta]),
      recordEpisodeChecked: (animeId, ep, meta) => invoke('session:recordEpisodeChecked', [animeId, ep, meta]),
      markAllEpisodesWatched: (payload) => invoke('session:markAllEpisodesWatched', [payload]),
      updateSettings: (patch) => invoke('session:updateSettings', [patch]),

      // Watched Anime Collection & Smart Background Import (8 + 1 event)
      toggleWatchedAnime: (animePayload) => invoke('watched:toggle', [animePayload]),
      removeWatchedAnime: (animeId) => invoke('watched:remove', [animeId]),
      importWatchedBulk: (rawText) => invoke('watched:importBulk', [rawText]),
      retryUnresolvedWatched: (id, newQuery) => invoke('watched:retryUnresolved', [id, newQuery]),
      acceptUnresolvedGuess: (id) => invoke('watched:acceptGuess', [id]),
      removeUnresolvedWatched: (id) => invoke('watched:removeUnresolved', [id]),
      clearUnresolvedWatched: () => invoke('watched:clearUnresolved', []),
      getWatchedMatcherStatus: () => invoke('watched:getStatus', []),
      onWatchedMatcherStatus: (cb) => subscribe('watched:status', cb),

      // Player iframe bridge commands (1)
      playerCommand: (cmdPayload) => relayPlayerCommand(cmdPayload),

      // Window & Desktop controls (11)
      windowMinimize: () => invoke('win:minimize', []),
      windowMaximize: () => invoke('win:maximize', []),
      windowClose: () => invoke('win:close', []),
      windowToggleAlwaysOnTop: () => invoke('win:toggleAlwaysOnTop', []),
      windowToggleFullscreen: () => invoke('win:toggleFullscreen', []),
      windowSetFullscreen: (flag) => invoke('win:setFullscreen', [flag]),
      windowStartDrag: () => invoke('win:startDrag', []),
      windowStartResize: (dir) => invoke('win:startResize', [dir]),
      createDesktopShortcut: () => invoke('os:createDesktopShortcut', []),
      openExternalUrl: (url) => invoke('os:openExternal', [url]),
      getPortableInfo: () => invoke('app:getPortableInfo', []),

      // Auto-Updater (2 + 1 event)
      checkForUpdates: () => invoke('updater:check', []),
      applyUpdate: () => invoke('updater:apply', []),
      onUpdaterStatus: (cb) => subscribe('updater:status', cb),

      // Real-time Host -> Renderer events (5)
      onAdBlocked: (cb) => subscribe('adblock:blocked', cb),
      onWindowState: (cb) => subscribe('win:state', cb),
      onWindowEscape: (cb) => subscribe('win:escape', cb),
      onWindowF11: (cb) => subscribe('win:f11', cb),
      onDownloadUpdate: (cb) => subscribe('download:update', cb)
    }})
  }});
}})();"#
    )
}

/// Encodes a `serde_json::Value` into a JS literal safe for injection inside `evaluate_script`,
/// escaping U+2028 / U+2029 line separators.
pub fn to_js_safe_json(val: &serde_json::Value) -> String {
    serde_json::to_string(val)
        .unwrap_or_else(|_| "null".to_string())
        .replace('\u{2028}', "\\u2028")
        .replace('\u{2029}', "\\u2029")
}
