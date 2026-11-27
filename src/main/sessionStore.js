const fs = require('fs');
const path = require('path');

const DEFAULT_STATE = {
  activeStack: [],
  watchedAnime: [],
  unresolvedWatched: [],
  watchedEpisodes: {},
  checkedEpisodes: {},
  knownAnimeMeta: {},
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
      } catch (_) {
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
      watchedAnime: Array.isArray(data && data.watchedAnime) ? data.watchedAnime : [],
      unresolvedWatched: Array.isArray(data && data.unresolvedWatched) ? data.unresolvedWatched : [],
      watchedEpisodes: (data && typeof data.watchedEpisodes === 'object' && data.watchedEpisodes) || {},
      checkedEpisodes: (data && typeof data.checkedEpisodes === 'object' && data.checkedEpisodes) || {},
      knownAnimeMeta: (data && typeof data.knownAnimeMeta === 'object' && data.knownAnimeMeta) || {},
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

  _rememberAnimeMeta(animeId, payload = {}) {
    const key = String(animeId);
    const prev = this.state.knownAnimeMeta[key] || {};
    const epList = Array.isArray(payload.availableEpisodes)
      ? payload.availableEpisodes.map((x) => String(x))
      : prev.availableEpisodes || [];
    const totalEpisodes =
      Number(payload.totalEpisodes) ||
      epList.length ||
      Number(prev.totalEpisodes) ||
      0;

    const merged = {
      animeId: Number(animeId),
      animeUrl: payload.animeUrl || prev.animeUrl || '',
      title: payload.title || prev.title || `Аниме #${animeId}`,
      poster: payload.poster || prev.poster || '',
      year: payload.year || prev.year || null,
      type: payload.type || prev.type || '',
      rating: payload.rating || prev.rating || null,
      status: payload.status || prev.status || '',
      totalEpisodes,
      airedEpisodes: Number(payload.airedEpisodes) || Number(prev.airedEpisodes) || totalEpisodes,
      availableEpisodes: epList
    };
    this.state.knownAnimeMeta[key] = merged;
    return merged;
  }

  /**
   * Checks if all episodes of an anime have been watched OR checked at least once.
   * If so, automatically upserts the anime into watchedAnime.
   */
  _evaluateAutoWatched(animeId, extraMeta = {}) {
    const id = Number(animeId);
    if (!id) return false;
    const key = String(id);
    const meta = this._rememberAnimeMeta(id, extraMeta);

    const watchedList = this.state.watchedEpisodes[key] || [];
    const checkedList = this.state.checkedEpisodes[key] || [];
    const coveredSet = new Set([...watchedList.map(String), ...checkedList.map(String)]);
    if (coveredSet.size === 0) return false;

    const availEps = Array.isArray(meta.availableEpisodes) && meta.availableEpisodes.length > 0
      ? meta.availableEpisodes
      : [];

    // Ongoing guard: if ongoing has a known higher total count than currently aired/available, wait until all planned episodes exist
    if (
      meta.status === 'ongoing' &&
      meta.totalEpisodes > 0 &&
      availEps.length > 0 &&
      availEps.length < meta.totalEpisodes
    ) {
      return false;
    }

    let allCovered = false;
    if (availEps.length > 1) {
      allCovered = availEps.every((epNum) => coveredSet.has(String(epNum)));
    } else if (availEps.length === 1) {
      const singleEp = String(availEps[0]);
      // For a 1-episode movie/OVA, require it to be watched OR explicitly checked
      allCovered = watchedList.map(String).includes(singleEp) || Boolean(extraMeta.explicitCheck);
    } else if (meta.totalEpisodes > 0) {
      if (meta.totalEpisodes === 1) {
        allCovered = watchedList.length >= 1 || Boolean(extraMeta.explicitCheck);
      } else {
        allCovered = coveredSet.size >= meta.totalEpisodes;
      }
    }

    if (allCovered) {
      this.upsertWatchedAnime(
        {
          animeId: id,
          animeUrl: meta.animeUrl,
          title: meta.title,
          poster: meta.poster,
          year: meta.year,
          type: meta.type,
          rating: meta.rating,
          totalEpisodes: Math.max(meta.totalEpisodes || 0, availEps.length, coveredSet.size),
          source: 'auto'
        },
        false
      );
      return true;
    }
    return false;
  }

  /**
   * Upsert an anime into the Watched collection (`state.watchedAnime`).
   */
  upsertWatchedAnime(item, saveImmediately = true) {
    if (!item || !item.animeId) return this.state;
    const animeId = Number(item.animeId);
    const now = Date.now();
    const existingIdx = this.state.watchedAnime.findIndex((x) => Number(x.animeId) === animeId);
    const prev = existingIdx !== -1 ? this.state.watchedAnime[existingIdx] : {};

    const entry = {
      ...prev,
      animeId,
      animeUrl: item.animeUrl || prev.animeUrl || '',
      title: item.title || prev.title || `Аниме #${animeId}`,
      matchedQuery: item.matchedQuery || prev.matchedQuery || '',
      confidence: item.confidence ?? prev.confidence ?? 1,
      poster: item.poster || prev.poster || '',
      year: item.year || prev.year || null,
      type: item.type || prev.type || '',
      rating: item.rating || prev.rating || null,
      totalEpisodes: Number(item.totalEpisodes) || Number(prev.totalEpisodes) || 0,
      source: prev.source === 'auto' && item.source === 'import' ? 'auto' : (item.source || prev.source || 'manual'),
      addedAt: prev.addedAt || now,
      watchedAt: now
    };

    if (existingIdx !== -1) {
      this.state.watchedAnime.splice(existingIdx, 1);
    }
    this.state.watchedAnime.unshift(entry);

    if (saveImmediately) this.saveNow();
    else this.scheduleSave(500);
    return this.state;
  }

  removeWatchedAnime(animeId) {
    const id = Number(animeId);
    this.state.watchedAnime = this.state.watchedAnime.filter((x) => Number(x.animeId) !== id);
    this.saveNow();
    return this.state;
  }

  toggleWatchedAnime(animePayload) {
    if (!animePayload || !animePayload.animeId) return this.state;
    const id = Number(animePayload.animeId);
    const exists = this.state.watchedAnime.some((x) => Number(x.animeId) === id);
    if (exists) {
      return this.removeWatchedAnime(id);
    }
    return this.upsertWatchedAnime({ ...animePayload, source: animePayload.source || 'manual' }, true);
  }

  markAllEpisodesWatched(payload) {
    if (!payload || !payload.animeId) return this.state;
    const id = Number(payload.animeId);
    const key = String(id);
    const eps = Array.isArray(payload.episodes) ? payload.episodes.map(String) : [];
    const watched = new Set(this.state.watchedEpisodes[key] || []);
    const checked = new Set(this.state.checkedEpisodes[key] || []);
    for (const ep of eps) {
      watched.add(ep);
      checked.add(ep);
    }
    this.state.watchedEpisodes[key] = Array.from(watched);
    this.state.checkedEpisodes[key] = Array.from(checked);
    this.upsertWatchedAnime(
      {
        animeId: id,
        animeUrl: payload.animeUrl || '',
        title: payload.title || '',
        poster: payload.poster || '',
        year: payload.year || null,
        type: payload.type || '',
        rating: payload.rating || null,
        totalEpisodes: Math.max(Number(payload.totalEpisodes) || 0, eps.length),
        source: 'auto'
      },
      true
    );
    return this.state;
  }

  /**
   * Unresolved / pending background search queue helpers
   */
  addUnresolvedItems(rawQueries = []) {
    const now = Date.now();
    const existingRaw = new Set(
      this.state.unresolvedWatched.map((u) => String(u.rawQuery || '').toLowerCase().trim())
    );
    const added = [];
    for (const q of rawQueries) {
      const clean = String(q || '').trim();
      if (!clean) continue;
      const lower = clean.toLowerCase();
      if (existingRaw.has(lower)) {
        const prev = this.state.unresolvedWatched.find(
          (u) => String(u.rawQuery || '').toLowerCase().trim() === lower
        );
        if (prev && prev.status === 'not_found') {
          prev.status = 'pending';
          prev.reason = 'Повторный поиск в фоне...';
          added.push(prev);
        }
        continue;
      }
      existingRaw.add(lower);
      const item = {
        id: `unres_${now}_${Math.random().toString(36).slice(2, 8)}`,
        rawQuery: clean,
        status: 'pending',
        reason: 'Ожидает фонового поиска...',
        bestGuess: null,
        addedAt: now,
        checkedAt: null
      };
      this.state.unresolvedWatched.unshift(item);
      added.push(item);
    }
    this.scheduleSave(400);
    return added;
  }

  updateUnresolvedItem(id, patch, saveNowFlag = false) {
    const idx = this.state.unresolvedWatched.findIndex((u) => u.id === id);
    if (idx === -1) return;
    this.state.unresolvedWatched[idx] = {
      ...this.state.unresolvedWatched[idx],
      ...(patch || {}),
      checkedAt: Date.now()
    };
    if (saveNowFlag) this.saveNow();
    else this.scheduleSave(500);
  }

  removeUnresolvedItem(id, saveNowFlag = true) {
    this.state.unresolvedWatched = this.state.unresolvedWatched.filter((u) => u.id !== id);
    if (saveNowFlag) this.saveNow();
    else this.scheduleSave(500);
    return this.state;
  }

  clearUnresolvedWatched() {
    this.state.unresolvedWatched = this.state.unresolvedWatched.filter(
      (u) => u.status === 'pending' || u.status === 'searching'
    );
    this.saveNow();
    return this.state;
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

    this._rememberAnimeMeta(animeId, payload);

    // Record episode as checked/visited whenever opened or played in the app
    if (payload.recordCheck !== false) {
      const checked = new Set(this.state.checkedEpisodes[key] || []);
      checked.add(ep);
      this.state.checkedEpisodes[key] = Array.from(checked);
    }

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

    // Evaluate if all episodes of this anime have now been watched or checked at least once
    this._evaluateAutoWatched(animeId, payload);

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
      recordCheck: false,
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

  toggleEpisodeWatched(animeId, episode, animeMeta = {}) {
    const key = String(animeId);
    const ep = String(episode);
    const list = new Set(this.state.watchedEpisodes[key] || []);
    let added = false;
    if (list.has(ep)) {
      list.delete(ep);
    } else {
      list.add(ep);
      added = true;
      const checked = new Set(this.state.checkedEpisodes[key] || []);
      checked.add(ep);
      this.state.checkedEpisodes[key] = Array.from(checked);
    }
    this.state.watchedEpisodes[key] = Array.from(list);
    if (added) {
      this._evaluateAutoWatched(animeId, { ...animeMeta, explicitCheck: true });
    }
    this.saveNow();
    return this.state;
  }

  recordEpisodeChecked(animeId, episode, animeMeta = {}) {
    const key = String(animeId);
    const ep = String(episode);
    const checked = new Set(this.state.checkedEpisodes[key] || []);
    checked.add(ep);
    this.state.checkedEpisodes[key] = Array.from(checked);
    this._evaluateAutoWatched(animeId, { ...animeMeta, explicitCheck: Boolean(animeMeta.explicitCheck) });
    this.scheduleSave(600);
    return this.state;
  }
}

module.exports = { SessionStore };
