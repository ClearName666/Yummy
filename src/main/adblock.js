/**
 * Multi-layered AdBlock, CORS Media Unlocker & Request Header Normalizer for Chromium/Electron.
 */

const BLOCKED_HOST_KEYWORDS = [
  'googlesyndication.com',
  'doubleclick.net',
  'googleadservices.com',
  'google-analytics.com',
  'googletagmanager.com',
  'mc.yandex.ru',
  'an.yandex.ru',
  'yandexadexchange.net',
  'ads.yandex.',
  'adfox.ru',
  'adriver.ru',
  'acint.net',
  'mixadvert.com',
  'recreativ.ru',
  'mgid.com',
  'smi2.ru',
  'lentainform.com',
  'buzzoola.com',
  'viqeo.tv',
  'bidgear.com',
  'traforet.com',
  'adhigh.net',
  'adspyglass.com',
  'exoclick.com',
  'juicyads.com',
  'propellerads.',
  'hilltopads.',
  'adsterra.',
  'clickadu.',
  'popads.net',
  'popcash.net',
  'evadav.com',
  'galaksion.',
  'richads.com',
  'pushhouse.',
  '1xbet',
  'melbet',
  'mostbet',
  'fonbet',
  'parimatch',
  'betwinner',
  'winline',
  '1win',
  'olympbet',
  'betboom',
  'leonbets',
  'pin-up',
  'pinup',
  'vavada',
  'joycasino',
  'azino',
  'top-fwz1.mail.ru',
  'counter.yadro.ru',
  'tns-counter.ru',
  'mediascope.net',
  'rtb.com',
  'advmusic.',
  'videoroll.net',
  'videonow.ru',
  'moe.video',
  'nativeroll.tv',
  'pladform.ru',
  'adbetnet',
  'alohastream-ads',
  'franecki.net',
  'tsyndicate.com',
  'twinrdsyn.com',
  'realsrv.com',
  'trafficstars'
].map((s) => s.toLowerCase());

const SAFE_MEDIA_HOSTS = [
  'yummyani.me',
  'yani.tv',
  'kodikplayer.com',
  'kodik.info',
  'kodik.biz',
  'kodik-storage.com',
  'solodcdn.com',
  'serpens.nl',
  'allarknow.online',
  'aksor.tv',
  'sibnet.ru',
  'aniskip.com',
  '127.0.0.1',
  'localhost'
];

const BLOCKED_URL_PATTERNS = [
  /\/vast(\.xml|\/|\?|$)/i,
  /[?&](vast|preroll|midroll|ad_tag|vast_url)=/i,
  /\/(preroll|midroll|postroll|popunder|clickunder)(\/|\.js|\.xml|\?|$)/i,
  /\/ads?\/(vast|banner|pop|preroll|bet)/i,
  /banner[-_]?ad/i,
  /popunder\.js/i,
  /adblock[-_]?detect/i
];

function isSafeHost(hostname) {
  return SAFE_MEDIA_HOSTS.some((safe) => hostname === safe || hostname.endsWith(`.${safe}`));
}

function isMediaStreamPath(rawUrl) {
  if (!rawUrl) return false;
  const lower = rawUrl.toLowerCase();
  return (
    lower.includes('.m3u8') ||
    lower.includes('.ts') ||
    lower.includes('.m4s') ||
    lower.includes('.mp4') ||
    lower.includes('.webm') ||
    lower.includes('.aac') ||
    lower.includes('.vtt')
  );
}

function shouldBlockRequest(rawUrl, resourceType) {
  if (!rawUrl || rawUrl.startsWith('data:') || rawUrl.startsWith('blob:') || rawUrl.startsWith('chrome-extension:')) {
    return false;
  }

  let parsed;
  try {
    parsed = new URL(rawUrl);
  } catch (_) {
    return false;
  }

  const host = (parsed.hostname || '').toLowerCase();
  if (host === '127.0.0.1' || host === 'localhost') {
    return false;
  }

  const pathname = parsed.pathname.toLowerCase();
  if (
    pathname.endsWith('.m3u8') ||
    pathname.endsWith('.ts') ||
    pathname.endsWith('.m4s') ||
    pathname.endsWith('.mp4') ||
    pathname.endsWith('.webm') ||
    pathname.endsWith('.vtt') ||
    pathname.endsWith('.ass')
  ) {
    return false;
  }

  for (const kw of BLOCKED_HOST_KEYWORDS) {
    if (host.includes(kw)) {
      return true;
    }
  }

  for (const rx of BLOCKED_URL_PATTERNS) {
    if (rx.test(rawUrl)) {
      return true;
    }
  }

  if (resourceType === 'subFrame' && !isSafeHost(host)) {
    if (
      host.includes('ad') ||
      host.includes('banner') ||
      host.includes('bet') ||
      host.includes('promo') ||
      host.includes('casino') ||
      host.includes('click')
    ) {
      return true;
    }
  }

  return false;
}

function setupNetworkProtection(electronSession, sessionStore, { onAdBlocked, onStreamCaptured } = {}) {
  electronSession.webRequest.onBeforeRequest({ urls: ['*://*/*'] }, (details, callback) => {
    const settings = sessionStore.getState().settings;
    if (settings.adblockEnabled && shouldBlockRequest(details.url, details.resourceType)) {
      const total = sessionStore.incrementBlockedAds(1);
      if (typeof onAdBlocked === 'function') {
        onAdBlocked(total, details.url);
      }
      return callback({ cancel: true });
    }

    // Record live master HLS/MP4 stream URLs so any iframe player can seamlessly switch to Native GPU mode
    if (
      typeof onStreamCaptured === 'function' &&
      (details.url.includes('.m3u8') || details.url.includes('.mp4')) &&
      !details.url.includes('.ts') &&
      !details.url.includes('preview')
    ) {
      onStreamCaptured(details.url);
    }

    return callback({ cancel: false });
  });

  electronSession.webRequest.onBeforeSendHeaders({ urls: ['*://*/*'] }, (details, callback) => {
    const headers = { ...details.requestHeaders };
    try {
      const u = new URL(details.url);
      const host = u.hostname.toLowerCase();
      if (
        host.endsWith('yummyani.me') ||
        host.endsWith('yani.tv') ||
        host.includes('kodik') ||
        host.includes('solodcdn') ||
        host.includes('allarknow') ||
        host.includes('serpens') ||
        host.includes('aksor')
      ) {
        const defaultRef =
          host.includes('solodcdn') || host.includes('kodik-storage')
            ? 'https://kodikplayer.com/'
            : 'https://old.yummyani.me/';

        if (!headers.Referer && !headers.referer) {
          headers.Referer = defaultRef;
        } else if (String(headers.Referer || headers.referer).includes('127.0.0.1')) {
          delete headers.referer;
          headers.Referer = defaultRef;
        }
        if (String(headers.Origin || headers.origin || '').includes('127.0.0.1')) {
          delete headers.origin;
          headers.Origin = host.includes('solodcdn')
            ? 'https://kodikplayer.com'
            : 'https://old.yummyani.me';
        }
      }
      if (host.endsWith('yani.tv') || host.endsWith('yummyani.me')) {
        headers.Accept = headers.Accept || 'image/avif,image/webp,application/json,*/*';
      }
    } catch (_) {}
    callback({ requestHeaders: headers });
  });

  // Strip restrictive frame headers on embeds AND unlock CORS on media streams so WebGPU Canvas is never tainted!
  electronSession.webRequest.onHeadersReceived({ urls: ['*://*/*'] }, (details, callback) => {
    const responseHeaders = { ...(details.responseHeaders || {}) };

    if (details.resourceType === 'subFrame') {
      for (const k of Object.keys(responseHeaders)) {
        const lower = k.toLowerCase();
        if (lower === 'x-frame-options') {
          delete responseHeaders[k];
        } else if (lower === 'content-security-policy') {
          responseHeaders[k] = responseHeaders[k].map((v) =>
            v.replace(/frame-ancestors[^;]*;?/gi, '')
          );
        }
      }
    }

    if (
      isMediaStreamPath(details.url) ||
      details.resourceType === 'media' ||
      details.resourceType === 'xhr'
    ) {
      for (const k of Object.keys(responseHeaders)) {
        if (k.toLowerCase() === 'access-control-allow-origin') {
          delete responseHeaders[k];
        }
      }
      responseHeaders['Access-Control-Allow-Origin'] = ['*'];
      responseHeaders['Access-Control-Allow-Headers'] = ['*'];
      responseHeaders['Access-Control-Expose-Headers'] = ['Content-Length, Content-Range'];
    }

    callback({ responseHeaders });
  });
}

/**
 * Injected into third-party player child frames via Electron's webFrameMain:
 * Walks regular DOM + open ShadowRoots to track <video> currentTime/duration/ended
 * and accepts direct seek / deltaSeek / play commands.
 */
const CHILD_FRAME_BRIDGE_SCRIPT = `
(function() {
  if (window.__YUMMY_OLED_BRIDGE_V3__) return;
  window.__YUMMY_OLED_BRIDGE_V3__ = true;

  try { window.open = function() { return null; }; } catch (_) {}

  try {
    const style = document.createElement('style');
    style.textContent = \`
      .vast-blocker, .vast-container, .preroll-container, .adv-wrapper,
      .ad-container, .ads-box, [id^="ad_"], [class*="popunder"],
      .promo-float, .tg-banner, .bet-banner, a[href*="1xbet"], a[href*="mostbet"], a[href*="melbet"] {
        display: none !important;
        opacity: 0 !important;
        pointer-events: none !important;
      }
    \`;
    (document.head || document.documentElement).appendChild(style);
  } catch (_) {}

  let cachedVideo = null;
  let lastSentTime = -1;
  let sentEnded = false;
  let sentError = false;
  const bootedAt = Date.now();

  // Forward Escape & F11 from inside nested player iframes so focus never traps the user
  window.addEventListener('keydown', function(e) {
    if (e.key === 'Escape' || e.key === 'F11') {
      try {
        window.top.postMessage({ __yummyBridgeKey: e.key }, '*');
      } catch (_) {}
    }
  }, true);

  function detectVisibleBalancerError() {
    try {
      const bodyText = (document.body && document.body.innerText ? document.body.innerText : '').slice(0, 600);
      const m = bodyText.match(/(видео недоступно|файл не найден|видео удалено|ошибка загрузки|ошибка воспроизведения|заблокировано в вашем регионе|контент недоступен|video not found|file not found|error loading media)/i);
      return m ? m[1] : '';
    } catch (_) {
      return '';
    }
  }

  function findBestVideo() {
    if (cachedVideo && cachedVideo.isConnected && (Number(cachedVideo.duration) || 0) > 25) {
      return cachedVideo;
    }
    const vids = Array.from(document.querySelectorAll('video'));
    if (!vids.length) return null;
    vids.sort((a, b) => (Number(b.duration) || 0) - (Number(a.duration) || 0));
    cachedVideo = vids[0];
    return cachedVideo;
  }

  setInterval(function() {
    if (document.hidden) return;
    const v = findBestVideo();
    const hasLoadedMedia = Boolean(v && (v.readyState >= 1 || (Number(v.duration) || 0) > 5));

    if (!hasLoadedMedia) {
      if (!sentError && Date.now() - bootedAt > 2800) {
        const errTxt = detectVisibleBalancerError();
        if (errTxt) {
          sentError = true;
          try {
            window.top.postMessage({ __yummyBridgeError: true, reason: errTxt }, '*');
          } catch (_) {}
        }
      }
      if (!v) return;
    }

    if (v.error && !sentError) {
      sentError = true;
      try {
        window.top.postMessage({
          __yummyBridgeError: true,
          reason: 'Ошибка декодирования или загрузки видеопотока (код ' + (v.error.code || 0) + ')'
        }, '*');
      } catch (_) {}
      return;
    }

    if (window.__yummyPendingSeek !== undefined && window.__yummyPendingSeek !== null && v.readyState >= 1) {
      const target = Number(window.__yummyPendingSeek);
      if (target > 1 && (!v.duration || target < v.duration - 2)) {
        try {
          v.currentTime = target;
          window.__yummyPendingSeek = null;
        } catch (_) {}
      }
    }

    // Do nothing in background if video is paused and time hasn't changed
    const cur = Math.floor(Number(v.currentTime) || 0);
    const dur = Math.floor(Number(v.duration) || 0);
    if (v.paused && cur === lastSentTime) return;

    const isEnded = Boolean(v.ended) || (dur > 120 && cur >= dur - 2);
    if (isEnded && !sentEnded) {
      sentEnded = true;
      try {
        window.top.postMessage({
          __yummyBridge: true,
          currentTime: cur,
          duration: dur,
          paused: true,
          ended: true
        }, '*');
      } catch (_) {}
      return;
    }
    if (!isEnded) sentEnded = false;

    if (dur > 25 && cur !== lastSentTime) {
      lastSentTime = cur;
      try {
        window.top.postMessage({
          __yummyBridge: true,
          currentTime: cur,
          duration: dur,
          paused: Boolean(v.paused),
          ended: false
        }, '*');
      } catch (_) {}
    }
  }, 1500);
})();
`;

module.exports = {
  setupNetworkProtection,
  shouldBlockRequest,
  CHILD_FRAME_BRIDGE_SCRIPT
};
