const fs = require('fs');
const path = require('path');

const DEFAULT_STATE = {
  activeStack: [],
  watchedEpisodes: {},
  animePreferences: {},
  savedFilters: null,
  lastSession: null,
  settings: {
    adblockEnabled: true,
    preferredPlayer: '',
    preferredDubbing: '',
    autoAddWatchingToStack: true,
    autoSkipOpening: false,
    autoNextEpisode: true,
    autoSkipEnding: false,
    aiPresetMode: 'recommended', // 'recommended' | 'custom'
    gpuUpscaleMode: 'anime4k-mode-a',
    lastDownloadDir: '',
    catalogView: 'grid',
    alwaysOnTop: false
  },
  stats: {
    adsBlocked: 0
  }
};

class SessionStore {
  constructor(dataDir) {
    this.dataDir = dataDir;
    this.filePath = path.join(dataDir, 'session-state.json');
    this.backupPath = path.join(dataDir, 'session-state.json.bak');
    this.state = this._load();
    this._saveTimer = null;
  }

  _ensureDir() {
    if (!fs.existsSync(this.dataDir)) {
      fs.mkdirSync(this.dataDir, { recursive: true });
    }
  }

  _load() {
    this._ensureDir();
    for (const candidate of [this.filePath, this.backupPath]) {
      try {
        if (fs.existsSync(candidate)) {
          const raw = fs.readFileSync(candidate, 'utf-8');
          const parsed = JSON.parse(raw);
          return this._mergeDefaults(parsed);
        }
      } catch (err) {
        // Fallback to backup or default
      }
    }
    return JSON.parse(JSON.stringify(DEFAULT_STATE));
  }

  _mergeDefaults(data) {
    return {
      ...JSON.parse(JSON.stringify(DEFAULT_STATE)),
      ...(data || {}),
      settings: {
        ...DEFAULT_STATE.settings,
        ...((data && data.settings) || {})
      },
      stats: {
        ...DEFAULT_STATE.stats,
        ...((data && data.stats) || {})
      },
      activeStack: Array.isArray(data && data.activeStack) ? data.activeStack : [],
      watchedEpisodes: (data && typeof data.watchedEpisodes === 'object' && data.watchedEpisodes) || {},
      animePreferences: (data && typeof data.animePreferences === 'object' && data.animePreferences) || {}
    };
  }

  saveNow() {
    if (this._saveTimer) {
      clearTimeout(this._saveTimer);
      this._saveTimer = null;
    }
    try {
      this._ensureDir();
      const json = JSON.stringify(this.state, null, 2);
      const tmpPath = `${this.filePath}.tmp`;
      fs.writeFileSync(tmpPath, json, 'utf-8');
      if (fs.existsSync(this.filePath)) {
        try {
          fs.copyFileSync(this.filePath, this.backupPath);
        } catch (_) {}
      }
      fs.renameSync(tmpPath, this.filePath);
    } catch (err) {
      console.error('[SessionStore] Save error:', err.message);
    }
  }

  scheduleSave(delayMs = 600) {
    if (this._saveTimer) return;
    this._saveTimer = setTimeout(() => {
      this._saveTimer = null;
      this.saveNow();
    }, delayMs);
  }

  getState() {
    return this.state;
  }

  incrementBlockedAds(count = 1) {
    this.state.stats.adsBlocked = (this.state.stats.adsBlocked || 0) + count;
    this.scheduleSave(4000);
    return this.state.stats.adsBlocked;
  }

  updateSettings(patch) {
    this.state.settings = {
      ...this.state.settings,
      ...(patch || {})
    };
    this.saveNow();
    return this.state.settings;
  }

  /**
   * Upsert an anime in the active watching stack and update playback progress.
   */
  updateProgress(payload) {
    if (!payload || !payload.animeId) return this.state;

    const animeId = Number(payload.animeId);
    const key = String(animeId);
    const now = Date.now();
    const ep = String(payload.episode || '1');
    const currentTime = Math.max(0, Math.floor(Number(payload.currentTime) || 0));
    const duration = Math.max(0, Math.floor(Number(payload.duration) || 0));

    // Update per-anime preferences & episode timestamps
    const prevPref = this.state.animePreferences[key] || { times: {}, durations: {} };
    const nextPref = {
      ...prevPref,
      episode: ep,
      dubbing: payload.dubbing || prevPref.dubbing || '',
      player: payload.player || prevPref.player || '',
      videoId: payload.videoId || prevPref.videoId || null,
      times: { ...(prevPref.times || {}) },
      durations: { ...(prevPref.durations || {}) },
      updatedAt: now
    };

    if (currentTime > 0 || !(ep in nextPref.times)) {
      nextPref.times[ep] = currentTime;
    }
    if (duration > 0) {
      nextPref.durations[ep] = duration;
    }
    this.state.animePreferences[key] = nextPref;

    // Auto-mark episode watched if >= 86% completed (and duration >= 120s)
    // Also reset saved resume position to 0 once finished (>= 92% or last 25s) so re-opening doesn't jump to credits!
    if (duration >= 120 && currentTime / duration >= 0.86) {
      const watched = new Set(this.state.watchedEpisodes[key] || []);
      watched.add(ep);
      this.state.watchedEpisodes[key] = Array.from(watched);
    }
    if (duration >= 120 && (currentTime / duration >= 0.92 || duration - currentTime <= 25)) {
      nextPref.times[ep] = 0;
    }

    // Update lastSession for instant resume
    this.state.lastSession = {
      animeId,
      animeUrl: payload.animeUrl || '',
      title: payload.title || '',
      poster: payload.poster || '',
      year: payload.year || null,
      type: payload.type || '',
      totalEpisodes: payload.totalEpisodes || 0,
      airedEpisodes: payload.airedEpisodes || 0,
      episode: ep,
      videoId: payload.videoId || null,
      dubbing: nextPref.dubbing,
      player: nextPref.player,
      iframeUrl: payload.iframeUrl || '',
      currentTime: nextPref.times[ep] || 0,
      duration: nextPref.durations[ep] || duration || 0,
      updatedAt: now
    };

    // Upsert into activeStack if already in stack, explicitly requested, or autoAddWatchingToStack is enabled
    const existingIdx = this.state.activeStack.findIndex((item) => Number(item.animeId) === animeId);
    const shouldBeInStack =
      existingIdx !== -1 ||
      payload.forceStack === true ||
      (this.state.settings.autoAddWatchingToStack && payload.fromPlayback === true);

    if (shouldBeInStack) {
      const prevItem = existingIdx !== -1 ? this.state.activeStack[existingIdx] : {};
      const updatedItem = {
        ...prevItem,
        animeId,
        animeUrl: payload.animeUrl || prevItem.animeUrl || '',
        title: payload.title || prevItem.title || `Аниме #${animeId}`,
        poster: payload.poster || prevItem.poster || '',
        year: payload.year || prevItem.year || null,
        type: payload.type || prevItem.type || '',
        rating: payload.rating || prevItem.rating || null,
        totalEpisodes: payload.totalEpisodes || prevItem.totalEpisodes || 0,
        airedEpisodes: payload.airedEpisodes || prevItem.airedEpisodes || 0,
        episode: ep,
        videoId: payload.videoId || prevItem.videoId || null,
        dubbing: nextPref.dubbing || prevItem.dubbing || '',
        player: nextPref.player || prevItem.player || '',
        iframeUrl: payload.iframeUrl || prevItem.iframeUrl || '',
        currentTime: nextPref.times[ep] || 0,
        duration: nextPref.durations[ep] || duration || prevItem.duration || 0,
        pinned: typeof payload.pinned === 'boolean' ? payload.pinned : Boolean(prevItem.pinned),
        addedAt: prevItem.addedAt || now,
        updatedAt: now
      };

      if (existingIdx !== -1) {
        this.state.activeStack.splice(existingIdx, 1);
      }
      this.state.activeStack.unshift(updatedItem);
      this._sortStack();
    }

    this.scheduleSave(800);
    return this.state;
  }

  _sortStack() {
    this.state.activeStack.sort((a, b) => {
      if (Boolean(a.pinned) !== Boolean(b.pinned)) {
        return a.pinned ? -1 : 1;
      }
      return (b.updatedAt || 0) - (a.updatedAt || 0);
    });
  }

  addToStack(animeItem) {
    const key = String(animeItem.animeId);
    const pref = this.state.animePreferences[key] || {};
    const ep = String(animeItem.episode || pref.episode || '1');
    return this.updateProgress({
      ...animeItem,
      episode: ep,
      dubbing: animeItem.dubbing || pref.dubbing || '',
      player: animeItem.player || pref.player || '',
      currentTime: animeItem.currentTime ?? (pref.times && pref.times[ep]) ?? 0,
      duration: animeItem.duration ?? (pref.durations && pref.durations[ep]) ?? 0,
      forceStack: true
    });
  }

  removeFromStack(animeId) {
    const id = Number(animeId);
    this.state.activeStack = this.state.activeStack.filter((item) => Number(item.animeId) !== id);
    if (this.state.lastSession && Number(this.state.lastSession.animeId) === id) {
      this.state.lastSession = this.state.activeStack[0] || null;
    }
    this.saveNow();
    return this.state;
  }

  togglePinStack(animeId) {
    const id = Number(animeId);
    const item = this.state.activeStack.find((x) => Number(x.animeId) === id);
    if (item) {
      item.pinned = !item.pinned;
      item.updatedAt = Date.now();
      this._sortStack();
      this.saveNow();
    }
    return this.state;
  }

  clearStack() {
    this.state.activeStack = [];
    this.saveNow();
    return this.state;
  }

  toggleEpisodeWatched(animeId, episode) {
    const key = String(animeId);
    const ep = String(episode);
    const list = new Set(this.state.watchedEpisodes[key] || []);
    if (list.has(ep)) {
      list.delete(ep);
    } else {
      list.add(ep);
    }
    this.state.watchedEpisodes[key] = Array.from(list);
    this.saveNow();
    return this.state;
  }
}

module.exports = { SessionStore };
