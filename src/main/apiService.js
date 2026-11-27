/**
 * Resilient API Service for old.yummyani.me/api with automatic failover to api.yani.tv
 */

const PRIMARY_BASE = 'https://old.yummyani.me/api';
const FALLBACK_BASE = 'https://api.yani.tv';
const PUBLIC_APP_TOKEN = 'wawegr8j13it4rdw';

const USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/134.0.0.0 Safari/537.36';

function normalizeUrl(u) {
  if (!u || typeof u !== 'string') return '';
  const trimmed = u.trim();
  if (trimmed.startsWith('//')) return `https:${trimmed}`;
  if (trimmed.startsWith('/')) return `https://old.yummyani.me${trimmed}`;
  return trimmed;
}

function normalizePoster(poster) {
  if (!poster || typeof poster !== 'object') {
    return {
      small: '',
      medium: '',
      big: '',
      huge: '',
      fullsize: '',
      best: ''
    };
  }
  const out = {};
  for (const k of ['small', 'medium', 'big', 'huge', 'mega', 'fullsize']) {
    if (poster[k]) out[k] = normalizeUrl(poster[k]);
  }
  out.best = out.huge || out.big || out.fullsize || out.medium || out.small || '';
  out.card = out.big || out.medium || out.huge || out.fullsize || out.small || '';
  return out;
}

function normalizeAnime(item) {
  if (!item || typeof item !== 'object') return item;
  const copy = { ...item };
  copy.poster = normalizePoster(item.poster);
  if (Array.isArray(item.videos)) {
    copy.videos = item.videos.map(normalizeVideo);
  }
  if (Array.isArray(item.viewing_order)) {
    copy.viewing_order = item.viewing_order.map((vo) => ({
      ...vo,
      poster: normalizePoster(vo.poster)
    }));
  }
  if (Array.isArray(item.random_screenshots)) {
    copy.random_screenshots = item.random_screenshots.map((sc) => ({
      ...sc,
      sizes: sc.sizes
        ? Object.fromEntries(Object.entries(sc.sizes).map(([k, v]) => [k, normalizeUrl(v)]))
        : {}
    }));
  }
  return copy;
}

function normalizeVideo(v) {
  if (!v || typeof v !== 'object') return v;
  return {
    ...v,
    iframe_url: normalizeUrl(v.iframe_url)
  };
}

class ApiService {
  constructor() {
    this.cache = new Map();
  }

  _getCached(key) {
    const entry = this.cache.get(key);
    if (!entry) return null;
    if (Date.now() > entry.expiresAt) {
      this.cache.delete(key);
      return null;
    }
    return entry.value;
  }

  _setCached(key, value, ttlMs) {
    this.cache.set(key, {
      value,
      expiresAt: Date.now() + ttlMs
    });
  }

  async _fetchJson(endpointPath, queryParams = {}, ttlMs = 60000) {
    const qs = new URLSearchParams();
    for (const [k, val] of Object.entries(queryParams || {})) {
      if (val === undefined || val === null || val === '') continue;
      if (Array.isArray(val)) {
        for (const item of val) {
          if (item !== undefined && item !== null && item !== '') {
            qs.append(k, String(item));
          }
        }
      } else {
        qs.append(k, String(val));
      }
    }

    const queryString = qs.toString();
    const relUrl = `${endpointPath}${queryString ? `?${queryString}` : ''}`;
    const cacheKey = relUrl;

    if (ttlMs > 0) {
      const hit = this._getCached(cacheKey);
      if (hit) return hit;
    }

    const attempts = [
      {
        url: `${PRIMARY_BASE}${relUrl}`,
        headers: {
          Accept: 'application/json, image/avif, image/webp',
          'Accept-Language': 'ru-RU,ru;q=0.9,en;q=0.8',
          Referer: 'https://old.yummyani.me/',
          'User-Agent': USER_AGENT
        }
      },
      {
        url: `${FALLBACK_BASE}${relUrl}`,
        headers: {
          Accept: 'application/json, image/avif, image/webp',
          'Accept-Language': 'ru-RU,ru;q=0.9,en;q=0.8',
          'X-Application': PUBLIC_APP_TOKEN,
          Lang: 'ru',
          Referer: 'https://old.yummyani.me/',
          Origin: 'https://old.yummyani.me',
          'User-Agent': USER_AGENT
        }
      }
    ];

    let lastError = null;
    for (const attempt of attempts) {
      try {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), 14000);
        const res = await fetch(attempt.url, {
          method: 'GET',
          headers: attempt.headers,
          signal: controller.signal
        });
        clearTimeout(timer);

        if (!res.ok) {
          throw new Error(`HTTP ${res.status} from ${attempt.url}`);
        }
        const data = await res.json();
        const payload = data && 'response' in data ? data.response : data;
        if (ttlMs > 0) {
          this._setCached(cacheKey, payload, ttlMs);
        }
        return payload;
      } catch (err) {
        lastError = err;
      }
    }

    throw lastError || new Error(`Failed to fetch ${relUrl}`);
  }

  async getGenres() {
    const raw = await this._fetchJson('/anime/genres', {}, 30 * 60 * 1000);
    const genres = Array.isArray(raw) ? raw : (raw && raw.genres) || [];
    const groups = (raw && raw.groups) || [];
    return { genres, groups };
  }

  async getFeed(watches = []) {
    const params = {};
    if (Array.isArray(watches) && watches.length > 0) {
      params.watches = watches.slice(0, 8);
    }
    const raw = await this._fetchJson('/feed', params, 90 * 1000);
    if (!raw || typeof raw !== 'object') return {};

    const normalizeList = (arr) => (Array.isArray(arr) ? arr.map(normalizeAnime) : []);

    return {
      topCarousel: {
        season: raw.top_carousel?.season ?? null,
        year: raw.top_carousel?.year ?? null,
        items: normalizeList(raw.top_carousel?.items)
      },
      recommends: normalizeList(raw.recommends),
      newAnime: normalizeList(raw.new),
      announcements: normalizeList(raw.announcements),
      schedule: normalizeList(raw.schedule),
      newVideos: Array.isArray(raw.new_videos)
        ? raw.new_videos.map((nv) => ({
            ...nv,
            anime: nv.anime ? normalizeAnime(nv.anime) : null,
            poster: nv.poster ? normalizePoster(nv.poster) : null
          }))
        : []
    };
  }

  async queryCatalog(filters = {}) {
    const params = {
      limit: Number(filters.limit) || 24,
      offset: Number(filters.offset) || 0
    };

    if (filters.q && String(filters.q).trim()) params.q = String(filters.q).trim();
    if (Array.isArray(filters.genres) && filters.genres.length) params.genres = filters.genres;
    if (Array.isArray(filters.exclude_genres) && filters.exclude_genres.length) {
      params.exclude_genres = filters.exclude_genres;
    }
    if (Array.isArray(filters.types) && filters.types.length) params.types = filters.types;
    if (Array.isArray(filters.status) && filters.status.length) params.status = filters.status;
    if (Array.isArray(filters.season) && filters.season.length) params.season = filters.season;
    if (Array.isArray(filters.min_age) && filters.min_age.length) params.min_age = filters.min_age;
    if (Array.isArray(filters.translates) && filters.translates.length) {
      params.translates = filters.translates;
    }

    if (filters.from_year) params.from_year = Number(filters.from_year);
    if (filters.to_year) params.to_year = Number(filters.to_year);
    if (filters.ep_from) params.ep_from = Number(filters.ep_from);
    if (filters.ep_to) params.ep_to = Number(filters.ep_to);
    if (filters.min_rating) params.min_rating = Number(filters.min_rating);
    if (filters.max_rating) params.max_rating = Number(filters.max_rating);

    if (filters.sort) params.sort = filters.sort;
    if (typeof filters.sort_forward === 'boolean') {
      params.sort_forward = filters.sort_forward;
    }

    const ttl = filters.sort === 'random' ? 0 : 45 * 1000;
    const raw = await this._fetchJson('/anime', params, ttl);
    const items = Array.isArray(raw) ? raw.map(normalizeAnime) : [];
    return items;
  }

  async searchQuick(query, limit = 14, offset = 0) {
    if (!query || !String(query).trim()) return [];
    const raw = await this._fetchJson(
      '/search',
      { q: String(query).trim(), limit: Number(limit) || 14, offset: Number(offset) || 0 },
      30 * 1000
    );
    return Array.isArray(raw) ? raw.map(normalizeAnime) : [];
  }

  async getAnimeDetails(idOrSlug) {
    const clean = encodeURIComponent(String(idOrSlug).trim());
    const raw = await this._fetchJson(`/anime/${clean}`, { need_videos: true }, 60 * 1000);
    return normalizeAnime(raw);
  }

  async getAnimeVideos(animeId) {
    const raw = await this._fetchJson(`/anime/${encodeURIComponent(animeId)}/videos`, {}, 45 * 1000);
    return Array.isArray(raw) ? raw.map(normalizeVideo) : [];
  }

  async getRecommendations(animeId, limit = 18, offset = 0) {
    const cleanOffset = Number(offset) || 0;
    try {
      const aiRecs = await this._fetchJson(
        `/anime/${encodeURIComponent(animeId)}/recommendations`,
        { limit, offset: cleanOffset, from_ai: true },
        5 * 60 * 1000
      );
      if (Array.isArray(aiRecs) && aiRecs.length > 0) {
        return aiRecs.map(normalizeAnime);
      }
    } catch (_) {}

    const fallbackRecs = await this._fetchJson(
      `/anime/${encodeURIComponent(animeId)}/recommendations`,
      { limit, offset: cleanOffset, from_ai: false },
      5 * 60 * 1000
    );
    return Array.isArray(fallbackRecs) ? fallbackRecs.map(normalizeAnime) : [];
  }

  async getSchedule() {
    const raw = await this._fetchJson('/anime/schedule', {}, 3 * 60 * 1000);
    return Array.isArray(raw) ? raw.map(normalizeAnime) : [];
  }

  /**
   * Builds personalized recommendations based on active watching stack + site feed.
   */
  async getSmartRecommendations(activeStackIds = []) {
    const seen = new Set(activeStackIds.map((x) => Number(x)));
    const combined = [];

    const seedIds = activeStackIds.slice(0, 3);
    if (seedIds.length > 0) {
      const results = await Promise.allSettled(
        seedIds.map((id) => this.getRecommendations(id, 10))
      );
      for (const r of results) {
        if (r.status === 'fulfilled' && Array.isArray(r.value)) {
          for (const item of r.value) {
            const id = Number(item.anime_id);
            if (id && !seen.has(id)) {
              seen.add(id);
              combined.push(item);
            }
          }
        }
      }
    }

    if (combined.length < 16) {
      try {
        const feed = await this.getFeed();
        const pool = [...(feed.recommends || []), ...(feed.topCarousel?.items || [])];
        for (const item of pool) {
          const id = Number(item.anime_id);
          if (id && !seen.has(id)) {
            seen.add(id);
            combined.push(item);
          }
          if (combined.length >= 24) break;
        }
      } catch (_) {}
    }

    return combined.slice(0, 24);
  }
}

module.exports = { ApiService };
