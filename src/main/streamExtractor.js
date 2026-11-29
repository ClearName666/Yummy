const { BrowserWindow } = require('electron');

const USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/134.0.0.0 Safari/537.36';

function normalizeUrl(u) {
  if (!u || typeof u !== 'string') return '';
  const s = u.trim();
  if (s.startsWith('//')) return `https:${s}`;
  return s;
}

async function fetchWithTimeout(url, options = {}, timeoutMs = 6500) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { ...options, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

function normalizeDubName(dub) {
  return String(dub || '')
    .toLowerCase()
    .replace(/^озвучка\s+/i, '')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Decode Kodik's shifted-alphabet Base64 stream URLs automatically across any rotation offset.
 */
function decodeKodikSrc(encoded) {
  if (!encoded || typeof encoded !== 'string') return '';
  if (encoded.startsWith('http://') || encoded.startsWith('https://')) return encoded;
  if (encoded.startsWith('//')) return `https:${encoded}`;

  for (let rot = 0; rot < 26; rot++) {
    try {
      const shifted = encoded.replace(/[a-zA-Z]/g, (ch) => {
        const c = ch.charCodeAt(0);
        const base = c <= 90 ? 65 : 97;
        return String.fromCharCode(((c - base + rot) % 26) + base);
      });
      const pad = shifted.length % 4 ? shifted + '='.repeat(4 - (shifted.length % 4)) : shifted;
      const decoded = Buffer.from(pad, 'base64').toString('utf8').trim();
      if (
        (decoded.includes('.m3u8') || decoded.includes('.mp4') || decoded.includes('kodik')) &&
        (decoded.startsWith('http') || decoded.startsWith('//'))
      ) {
        return normalizeUrl(decoded);
      }
    } catch (_) {}
  }
  return '';
}

class StreamExtractor {
  constructor() {
    this.skipCache = new Map();
    this.kodikEndpointCache = '/ftor';
  }

  /**
   * Extract direct HLS (.m3u8) or MP4 links from a Kodik embed URL in ~250ms over HTTP.
   */
  async extractFromKodik(rawEmbedUrl) {
    const embedUrl = normalizeUrl(rawEmbedUrl);
    if (!embedUrl || !embedUrl.includes('kodik')) {
      return null;
    }

    const r1 = await fetchWithTimeout(
      embedUrl,
      {
        headers: {
          Referer: 'https://old.yummyani.me/',
          'User-Agent': USER_AGENT,
          Accept: 'text/html,application/xhtml+xml,*/*'
        }
      },
      6500
    );
    if (!r1.ok) {
      throw new Error(`Kodik embed HTTP ${r1.status}`);
    }

    const cookies = (typeof r1.headers.getSetCookie === 'function' ? r1.headers.getSetCookie() : [])
      .map((c) => c.split(';')[0])
      .join('; ');

    let pageHtml = await r1.text();
    let activeEmbedUrl = embedUrl;

    // Follow inner iframe if season wrapper delegates to seria iframe without inline vInfo
    if (!pageHtml.includes('vInfo.id')) {
      const inner =
        pageHtml.match(/iframe\.src\s*=\s*"([^"]+)"/)?.[1] ||
        pageHtml.match(/<iframe[^>]+src="([^"]+)"/)?.[1];
      if (inner) {
        activeEmbedUrl = normalizeUrl(inner);
        const rInner = await fetchWithTimeout(
          activeEmbedUrl,
          {
            headers: {
              Referer: embedUrl,
              Cookie: cookies,
              'User-Agent': USER_AGENT
            }
          },
          6500
        );
        pageHtml = await rInner.text();
      }
    }

    const urlParamsStr = pageHtml.match(/urlParams\s*=\s*'([^']+)'/)?.[1];
    const vInfoType = pageHtml.match(/vInfo\.type\s*=\s*'([^']+)'/)?.[1];
    const vInfoId = pageHtml.match(/vInfo\.id\s*=\s*'([^']+)'/)?.[1];
    const vInfoHash = pageHtml.match(/vInfo\.hash\s*=\s*'([^']+)'/)?.[1];

    if (!urlParamsStr || !vInfoId || !vInfoHash) {
      throw new Error('Could not parse Kodik vInfo parameters');
    }

    const up = JSON.parse(urlParamsStr);
    const playerDomain = up.pd || 'kodikplayer.com';

    // Parse inline skip timings if present in Kodik HTML
    let inlineSkips = null;
    const skipMatch = pageHtml.match(/parseSkipButtons?\(\s*"([^"]+)"/);
    if (skipMatch && skipMatch[1]) {
      const parts = skipMatch[1].split(',');
      const opRange = parts[0]?.split('-').map(Number);
      const edRange = parts[1]?.split('-').map(Number);
      inlineSkips = {
        opening:
          opRange && opRange.length === 2 && opRange[1] > opRange[0]
            ? { start: opRange[0], end: opRange[1], length: opRange[1] - opRange[0] }
            : null,
        ending:
          edRange && edRange.length === 2 && edRange[1] > edRange[0]
            ? { start: edRange[0], end: edRange[1], length: edRange[1] - edRange[0] }
            : null
      };
    }

    // Discover current POST endpoint if needed
    let endpoint = this.kodikEndpointCache || '/ftor';
    const scriptPath = pageHtml.match(/src="(\/assets\/js\/app\.player_single\.[^"]+\.js)"/)?.[1];

    const attemptPost = async (epPath) => {
      const body = new URLSearchParams({
        ...up,
        ref: decodeURIComponent(up.ref || 'https://old.yummyani.me/'),
        type: vInfoType || 'seria',
        id: vInfoId,
        hash: vInfoHash,
        bad_user: 'false',
        cdn_is_working: 'true',
        info: '{}'
      });

      const resp = await fetchWithTimeout(
        `https://${playerDomain}${epPath}`,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8',
            'X-Requested-With': 'XMLHttpRequest',
            Referer: activeEmbedUrl,
            Origin: `https://${playerDomain}`,
            Cookie: cookies,
            'User-Agent': USER_AGENT
          },
          body
        },
        6500
      );
      if (!resp.ok) return null;
      const text = await resp.text();
      if (!text.trim().startsWith('{')) return null;
      return JSON.parse(text);
    };

    let json = await attemptPost(endpoint);
    if (!json && scriptPath) {
      try {
        const js = await fetch(`https://${playerDomain}${scriptPath}`, {
          headers: { Cookie: cookies, 'User-Agent': USER_AGENT }
        }).then((r) => r.text());
        const b64 = js.match(/type:\s*"POST"\s*,\s*url:\s*atob\("([^"]+)"\)/)?.[1];
        if (b64) {
          const discovered = Buffer.from(b64, 'base64').toString('utf8');
          if (discovered && discovered !== endpoint) {
            this.kodikEndpointCache = discovered;
            json = await attemptPost(discovered);
          }
        }
      } catch (_) {}
    }

    if (!json || !json.links) {
      throw new Error('Kodik stream links payload unavailable');
    }

    const qualities = {};
    for (const [qKey, arr] of Object.entries(json.links)) {
      if (!Array.isArray(arr) || !arr[0]?.src) continue;
      const url = decodeKodikSrc(arr[0].src);
      if (url) {
        const numericQ = parseInt(qKey, 10) || 720;
        qualities[String(numericQ)] = url;
      }
    }

    const sortedQualities = Object.keys(qualities)
      .map(Number)
      .sort((a, b) => b - a);

    if (!sortedQualities.length) {
      throw new Error('No decodable stream URLs found in Kodik response');
    }

    const bestQ = String(sortedQualities[0]);
    return {
      provider: 'kodik',
      type: qualities[bestQ].includes('.m3u8') ? 'hls' : 'mp4',
      bestQuality: bestQ,
      bestUrl: qualities[bestQ],
      qualities,
      referer: `https://${playerDomain}/`,
      skips: inlineSkips
    };
  }

  /**
   * Fallback stream sniffer using an invisible muted BrowserWindow for non-Kodik embeds (Alloha, CVH, etc.)
   */
  async sniffViaHiddenWindow(rawEmbedUrl, timeoutMs = 12000) {
    const embedUrl = normalizeUrl(rawEmbedUrl);
    if (!embedUrl) throw new Error('Empty embed URL');

    return new Promise((resolve, reject) => {
      let settled = false;
      let win = new BrowserWindow({
        width: 800,
        height: 450,
        show: false,
        webPreferences: {
          offscreen: true,
          contextIsolation: true,
          sandbox: true
        }
      });
      win.webContents.setAudioMuted(true);

      const finish = (err, result) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        try {
          if (win && !win.isDestroyed()) win.destroy();
        } catch (_) {}
        if (err) reject(err);
        else resolve(result);
      };

      const timer = setTimeout(() => {
        finish(new Error('Timed out waiting for media stream from embed'));
      }, timeoutMs);

      const filter = { urls: ['*://*/*.m3u8*', '*://*/*.mp4*'] };
      const listener = (details, callback) => {
        callback({ cancel: false });
        if (settled) return;
        const u = details.url || '';
        if (
          (u.includes('.m3u8') || u.includes('.mp4')) &&
          !u.includes('vast') &&
          !u.includes('preroll')
        ) {
          finish(null, {
            provider: 'sniffed',
            type: u.includes('.m3u8') ? 'hls' : 'mp4',
            bestQuality: 'auto',
            bestUrl: u,
            qualities: { auto: u },
            referer: embedUrl,
            skips: null
          });
        }
      };

      // Attach temporary listener via webContents debugger network events so we don't overwrite defaultSession webRequest
      try {
        win.webContents.debugger.attach('1.3');
        win.webContents.debugger.sendCommand('Network.enable');
        win.webContents.debugger.on('message', (_event, method, params) => {
          if (method === 'Network.requestWillBeSent' && params?.request?.url) {
            const u = params.request.url;
            if (
              (u.includes('.m3u8') || u.includes('.mp4')) &&
              !u.includes('vast') &&
              !u.includes('preroll') &&
              !u.includes('preview')
            ) {
              finish(null, {
                provider: 'sniffed',
                type: u.includes('.m3u8') ? 'hls' : 'mp4',
                bestQuality: 'auto',
                bestUrl: u,
                qualities: { auto: u },
                referer: embedUrl,
                skips: null
              });
            }
          }
        });
      } catch (_) {}

      win.webContents.on('did-finish-load', () => {
        if (settled || !win || win.isDestroyed()) return;
        // Trigger play click if player waits for user interaction
        win.webContents
          .executeJavaScript(
            `
          setTimeout(() => {
            const btn = document.querySelector('.play_button, .vjs-big-play-button, [class*="play"], button');
            if (btn) btn.click();
            const v = document.querySelector('video');
            if (v) v.play().catch(()=>{});
          }, 400);
        `,
            true
          )
          .catch(() => {});
      });

      win.loadURL(embedUrl, { httpReferrer: 'https://old.yummyani.me/' }).catch((err) => {
        finish(err);
      });
    });
  }

  /**
   * Resolve best direct stream for a given episode:
   * 1) Selected videoObj (if Kodik) or same-episode + same-dubbing Kodik mirror (instant ~250ms multi-quality HLS)
   * 2) Hidden-window stream sniffer on selected videoObj (Alloha, CVH, etc.)
   * 3) Automatic failover to any working alternate balancer of the exact same episode if primary source is broken
   */
  async resolveEpisodeStream({ videoObj, allVideos = [], preferredQuality = 'best', excludeUrls = [] }) {
    const excluded = new Set((Array.isArray(excludeUrls) ? excludeUrls : []).map(normalizeUrl));
    const targetEp = String(videoObj?.number || '1');
    const targetDubNorm = normalizeDubName(videoObj?.data?.dubbing);

    const sameDubKodikCandidates = [];
    if (videoObj?.iframe_url?.includes('kodik') && !excluded.has(normalizeUrl(videoObj.iframe_url))) {
      sameDubKodikCandidates.push(videoObj);
    }

    if (videoObj && Array.isArray(allVideos)) {
      for (const v of allVideos) {
        if (String(v.number) !== targetEp) continue;
        if (!String(v.iframe_url || '').includes('kodik')) continue;
        if (excluded.has(normalizeUrl(v.iframe_url))) continue;
        if (normalizeDubName(v.data?.dubbing) === targetDubNorm && !sameDubKodikCandidates.includes(v)) {
          sameDubKodikCandidates.push(v);
        }
      }
    }

    // Step 1: Fast Kodik extraction for matching dubbing
    for (const cand of sameDubKodikCandidates) {
      for (let attempt = 0; attempt < 2; attempt++) {
        try {
          const res = await this.extractFromKodik(cand.iframe_url);
          if (res && res.bestUrl) {
            const chosenUrl = this._pickQualityUrl(res.qualities, preferredQuality) || res.bestUrl;
            return { ...res, chosenUrl, sourceIframeUrl: normalizeUrl(cand.iframe_url) };
          }
        } catch (_) {
          if (attempt === 0) await new Promise((r) => setTimeout(r, 350));
        }
      }
    }

    // Step 2: If selected player is non-Kodik (Alloha/CVH/etc.), sniff its direct stream with fast 5.5s timeout
    if (
      videoObj?.iframe_url &&
      !videoObj.iframe_url.includes('kodik') &&
      !excluded.has(normalizeUrl(videoObj.iframe_url))
    ) {
      try {
        const sniffed = await this.sniffViaHiddenWindow(videoObj.iframe_url, 5500);
        if (sniffed && sniffed.bestUrl) {
          return {
            ...sniffed,
            chosenUrl: sniffed.bestUrl,
            sourceIframeUrl: normalizeUrl(videoObj.iframe_url)
          };
        }
      } catch (_) {}
    }

    // Step 3: Failover — if this episode's primary source is broken, try alternate Kodik/other balancers for the same episode
    if (Array.isArray(allVideos) && allVideos.length > 0) {
      const backupKodiks = allVideos.filter(
        (v) =>
          String(v.number) === targetEp &&
          String(v.iframe_url || '').includes('kodik') &&
          !sameDubKodikCandidates.includes(v) &&
          !excluded.has(normalizeUrl(v.iframe_url))
      );
      for (const backup of backupKodiks.slice(0, 3)) {
        try {
          const res = await this.extractFromKodik(backup.iframe_url);
          if (res && res.bestUrl) {
            const chosenUrl = this._pickQualityUrl(res.qualities, preferredQuality) || res.bestUrl;
            return {
              ...res,
              chosenUrl,
              usedFallbackBalancer: true,
              fallbackDubbing: backup.data?.dubbing || '',
              sourceIframeUrl: normalizeUrl(backup.iframe_url)
            };
          }
        } catch (_) {}
      }

      const backupOthers = allVideos.filter(
        (v) =>
          String(v.number) === targetEp &&
          v !== videoObj &&
          !String(v.iframe_url || '').includes('kodik') &&
          v.iframe_url &&
          !excluded.has(normalizeUrl(v.iframe_url))
      );
      for (const backup of backupOthers.slice(0, 2)) {
        try {
          const sniffed = await this.sniffViaHiddenWindow(backup.iframe_url, 5000);
          if (sniffed && sniffed.bestUrl) {
            return {
              ...sniffed,
              chosenUrl: sniffed.bestUrl,
              usedFallbackBalancer: true,
              fallbackDubbing: backup.data?.dubbing || '',
              sourceIframeUrl: normalizeUrl(backup.iframe_url)
            };
          }
        } catch (_) {}
      }
    }

    throw new Error('Не удалось извлечь прямой видеопоток для этой серии');
  }

  _pickQualityUrl(qualitiesMap, preferredQuality) {
    if (!qualitiesMap || typeof qualitiesMap !== 'object') return '';
    const keys = Object.keys(qualitiesMap)
      .map(Number)
      .filter((n) => !Number.isNaN(n))
      .sort((a, b) => b - a);
    if (!keys.length) return Object.values(qualitiesMap)[0] || '';
    if (!preferredQuality || preferredQuality === 'best') {
      return qualitiesMap[String(keys[0])];
    }
    const target = parseInt(preferredQuality, 10);
    if (!Number.isNaN(target)) {
      const exactOrLower = keys.find((k) => k <= target) || keys[keys.length - 1];
      return qualitiesMap[String(exactOrLower)];
    }
    return qualitiesMap[String(keys[0])];
  }

  /**
   * 3-Tier Opening & Ending Skip Resolver:
   * 1) Selected videoObj.skips
   * 2) Cross-player merge across all anime.videos of the same episode + URL skip_button params
   * 3) AniSkip public API using MyAnimeList / Shikimori ID
   */
  async resolveEpisodeSkips({ animeId, malId, episode, videoObj, allVideos = [] }) {
    const cacheKey = `${animeId || malId}:${episode}`;

    const normalizeRange = (obj) => {
      if (!obj) return null;
      const start = Number(obj.time ?? obj.start);
      const len = Number(obj.length ?? (obj.end !== undefined ? Number(obj.end) - start : 0));
      if (Number.isNaN(start) || Number.isNaN(len) || len <= 3) return null;
      return {
        start: Math.max(0, Math.floor(start)),
        end: Math.floor(start + len),
        length: Math.floor(len)
      };
    };

    let opening = normalizeRange(videoObj?.skips?.opening);
    let ending = normalizeRange(videoObj?.skips?.ending);

    // Tier 2: Scan all videos of the same episode across all players/dubbings
    if ((!opening || !ending) && Array.isArray(allVideos)) {
      for (const v of allVideos) {
        if (String(v.number) !== String(episode)) continue;
        if (!opening && v.skips?.opening) opening = normalizeRange(v.skips.opening);
        if (!ending && v.skips?.ending) ending = normalizeRange(v.skips.ending);

        // Also parse skip_button=[opening]22-111,[ending]1329-1418 from CVH iframe URLs
        if ((!opening || !ending) && typeof v.iframe_url === 'string' && v.iframe_url.includes('skip_button=')) {
          try {
            const u = new URL(normalizeUrl(v.iframe_url));
            const sb = decodeURIComponent(u.searchParams.get('skip_button') || '');
            const opM = sb.match(/\[opening\](\d+)-(\d+)/i);
            const edM = sb.match(/\[ending\](\d+)-(\d+)/i);
            if (!opening && opM) {
              const s = Number(opM[1]);
              const e = Number(opM[2]);
              if (e > s + 3) opening = { start: s, end: e, length: e - s };
            }
            if (!ending && edM) {
              const s = Number(edM[1]);
              const e = Number(edM[2]);
              if (e > s + 3) ending = { start: s, end: e, length: e - s };
            }
          } catch (_) {}
        }
        if (opening && ending) break;
      }
    }

    if (opening && ending) {
      return { opening, ending, source: 'yummy' };
    }

    if (this.skipCache.has(cacheKey)) {
      const cached = this.skipCache.get(cacheKey);
      return {
        opening: opening || cached.opening,
        ending: ending || cached.ending,
        source: opening ? 'yummy' : cached.source
      };
    }

    // Tier 3: Query AniSkip API if MyAnimeList / Shikimori ID is known
    const numericMal = Number(malId || 0);
    const numericEp = Number(episode);
    if (numericMal > 0 && !Number.isNaN(numericEp) && numericEp > 0) {
      try {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), 4500);
        const res = await fetch(
          `https://api.aniskip.com/v2/skip-times/${numericMal}/${numericEp}?types[]=op&types[]=ed&episodeLength=0`,
          { signal: controller.signal }
        );
        clearTimeout(timer);
        if (res.ok) {
          const data = await res.json();
          if (data?.found && Array.isArray(data.results)) {
            for (const item of data.results) {
              const s = Number(item.interval?.startTime);
              const e = Number(item.interval?.endTime);
              if (!Number.isNaN(s) && !Number.isNaN(e) && e > s + 5) {
                if (item.skipType === 'op' && !opening) {
                  opening = { start: Math.floor(s), end: Math.floor(e), length: Math.floor(e - s) };
                } else if (item.skipType === 'ed' && !ending) {
                  ending = { start: Math.floor(s), end: Math.floor(e), length: Math.floor(e - s) };
                }
              }
            }
          }
        }
      } catch (_) {}
    }

    const result = {
      opening: opening || null,
      ending: ending || null,
      source: opening || ending ? 'aniskip' : 'fallback'
    };
    this.skipCache.set(cacheKey, result);
    return result;
  }
}

module.exports = { StreamExtractor };
