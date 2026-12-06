/* Yummy Desktop Client — Smooth Renderer Controller v3.1
 * - Default Custom Direct Player (0% idle GPU when AI Upscale is OFF)
 * - WebGPU Anime4K Upscale persistence across anime switches
 * - Crisp SVG Video Controls HUD with reliable idle auto-hide
 * - Smooth Skip Opening Transition & Active Stack Episode Tracker
 */
(() => {
  const api = window.yummyAPI;
  const gpuEngine = new window.GpuVideoEngine();
  window.__yummyGpuEngine = gpuEngine;

  const state = {
    currentView: 'home',
    previousView: 'home',
    gpuName: '',
    webgpuSupported: null,
    aiEnabled: false, // Strictly OFF by default
    aiPresetMode: 'recommended',
    session: {
      activeStack: [],
      watchedAnime: [],
      unresolvedWatched: [],
      watchedEpisodes: {},
      checkedEpisodes: {},
      animePreferences: {},
      lastSession: null,
      settings: {
        adblockEnabled: true,
        preferredPlayer: '',
        autoAddWatchingToStack: true,
        autoSkipOpening: false,
        autoNextEpisode: true,
        autoSkipEnding: false,
        aiPresetMode: 'recommended',
        gpuUpscaleMode: 'anime4k-mode-a',
        aiEnabled: false,
        lastDownloadDir: '',
        catalogView: 'grid',
        alwaysOnTop: false
      },
      stats: { adsBlocked: 0 }
    },
    downloadJobs: [],
    genres: [],
    genreModalMode: 'include',

    // Catalog Infinite Scroll State
    filters: {
      q: '',
      genres: [],
      exclude_genres: [],
      types: [],
      status: [],
      season: [],
      min_age: [],
      translates: [],
      from_year: '',
      to_year: '',
      ep_from: '',
      ep_to: '',
      min_rating: '',
      max_rating: '',
      sort: 'top',
      sort_forward: false,
      limit: 24,
      offset: 0
    },
    catalogItems: [],
    catalogLoading: false,
    catalogHasMore: true,

    // Home Feed Infinite Scroll State
    homeNewIds: new Set(),
    homeNewOffset: 0,
    homeNewLoading: false,
    homeNewHasMore: true,

    // Similar Anime Infinite Scroll State
    similarIds: new Set(),
    similarOffset: 0,
    similarLoading: false,
    similarHasMore: true,

    // Schedule Progressive Infinite Scroll State
    scheduleAllItems: [],
    scheduleRenderedCount: 0,
    scheduleLoading: false,

    // Quick Search Dropdown Infinite Scroll State
    searchQueryActive: '',
    searchOffset: 0,
    searchLoading: false,
    searchHasMore: false,

    // Watched Collection & Smart Matcher State
    watchedFilterSource: 'all',
    watchedSearchQuery: '',
    watchedFilteredList: [],
    watchedRenderedCount: 0,
    watchedMatcherStatus: {
      running: false,
      processed: 0,
      total: 0,
      matchedCount: 0,
      notFoundCount: 0,
      currentQuery: ''
    },

    // Player & Episode State
    currentAnime: null,
    currentVideos: [],
    currentEpVideos: [],
    epRenderedCount: 0,
    selectedDubbing: '',
    selectedPlayer: '',
    selectedEpisode: '1',
    currentVideoObj: null,
    currentSkips: { opening: null, ending: null, source: 'fallback' },
    useDirectStream: false,
    forceClassicIframe: false,
    stageFullscreen: false,
    marathonActive: false,
    hlsInstance: null,
    currentStreamInfo: null,
    liveTime: 0,
    liveDuration: 0,
    pendingResumeTime: 0,
    pendingNativeSeek: null,
    _hudIdleTimer: null,
    _lastEpBarSyncTs: 0,
    stageLoadedAt: 0,
    stageLoadId: 0,
    stageErrorVisible: false,
    stageErrorTimer: null,
    streamBootTimer: null,
    triedStreamUrls: new Set(),
    triedBalancerPlayers: new Set(),
    autoSkippedThisEp: false,
    autoAdvancingLock: false,
    stackDirty: true
  };

  const $ = (id) => document.getElementById(id);

  function escapeHtml(str) {
    return String(str ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  function formatTime(sec) {
    const s = Math.max(0, Math.floor(Number(sec) || 0));
    const h = Math.floor(s / 3600);
    const m = Math.floor((s % 3600) / 60);
    const r = s % 60;
    if (h > 0) {
      return `${h}:${String(m).padStart(2, '0')}:${String(r).padStart(2, '0')}`;
    }
    return `${String(m).padStart(2, '0')}:${String(r).padStart(2, '0')}`;
  }

  function showToast(msg) {
    const wrap = $('toastContainer');
    const el = document.createElement('div');
    el.className = 'toast';
    el.textContent = msg;
    wrap.appendChild(el);
    setTimeout(() => el.remove(), 3000);
  }

  function askConfirmation(title, bodyText) {
    return new Promise((resolve) => {
      const modal = $('confirmModal');
      $('confirmModalTitle').textContent = title;
      $('confirmModalBody').textContent = bodyText;
      modal.classList.remove('hidden');

      const cleanup = (result) => {
        modal.classList.add('hidden');
        $('acceptConfirmBtn').onclick = null;
        $('cancelConfirmBtn').onclick = null;
        $('closeConfirmModalBtn').onclick = null;
        resolve(result);
      };

      $('acceptConfirmBtn').onclick = () => cleanup(true);
      $('cancelConfirmBtn').onclick = () => cleanup(false);
      $('closeConfirmModalBtn').onclick = () => cleanup(false);
    });
  }

  function isInStack(animeId) {
    return state.session.activeStack.some((x) => Number(x.animeId) === Number(animeId));
  }

  function isWatched(animeId) {
    return (state.session.watchedAnime || []).some((x) => Number(x.animeId) === Number(animeId));
  }

  function buildCurrentAnimeMeta(explicitCheck = false) {
    if (!state.currentAnime) return { explicitCheck };
    return {
      animeId: state.currentAnime.anime_id,
      animeUrl: state.currentAnime.anime_url || '',
      title: state.currentAnime.title,
      poster: getPoster(state.currentAnime),
      year: state.currentAnime.year || null,
      type: state.currentAnime.type?.shortname || state.currentAnime.type?.name || '',
      rating: getRating(state.currentAnime) || null,
      status: state.currentAnime.anime_status?.alias || '',
      totalEpisodes: state.currentAnime.episodes?.count || 0,
      airedEpisodes: state.currentAnime.episodes?.aired || 0,
      availableEpisodes: (state.currentEpVideos || []).map((v) => String(v.number)),
      explicitCheck
    };
  }

  function getPoster(anime) {
    if (!anime) return '';
    if (typeof anime.poster === 'string') return anime.poster;
    return (
      anime.poster?.card ||
      anime.poster?.big ||
      anime.poster?.huge ||
      anime.poster?.medium ||
      anime.poster?.fullsize ||
      ''
    );
  }

  function getRating(anime) {
    const avg = Number(anime?.rating?.average || anime?.rating || 0);
    return avg > 0 ? avg.toFixed(1) : '';
  }

  function mergeEpisodeSkips(prev, next) {
    const p = prev || {};
    const n = next || {};
    const opening = n.opening || p.opening || null;
    const ending = n.ending || p.ending || null;
    let source = n.source || p.source || 'fallback';
    if (p.opening && !n.opening) source = p.source || 'kodik';
    return { opening, ending, source };
  }
  window.__yummyMergeSkips = mergeEpisodeSkips;

  function isEpisodeDone70(epNum, savedPref, watchedSet) {
    if (watchedSet && watchedSet.has(String(epNum))) return true;
    const t = Number(savedPref?.times?.[epNum] || 0);
    const d = Number(savedPref?.durations?.[epNum] || 0);
    return d >= 120 && t / d >= 0.70;
  }

  function scheduleHudAutoHide(delayMs = 2400, forceTimerForTest = false) {
    clearTimeout(state._hudIdleTimer);
    state._hudIdleTimer = setTimeout(() => {
      const wrap = $('nativePlayerWrap');
      const v = $('nativeVideoEl');
      if (!wrap || !v || wrap.classList.contains('hidden')) return;
      if (!state.useDirectStream || state.stageErrorVisible) return;
      if (!forceTimerForTest && (v.paused || v.ended)) return;
      const activeTag = document.activeElement?.tagName;
      if (!forceTimerForTest && activeTag === 'SELECT') {
        scheduleHudAutoHide(1800, false);
        return;
      }
      wrap.classList.add('hud-idle');
    }, delayMs);
  }

  function revealNativeHud(autoHideDelayMs = 2400) {
    const wrap = $('nativePlayerWrap');
    if (wrap) wrap.classList.remove('hud-idle');
    scheduleHudAutoHide(autoHideDelayMs, false);
  }

  window.__yummyTestHudAutoHide = async () => {
    const wrap = $('nativePlayerWrap');
    if (!wrap) return false;
    wrap.classList.remove('hud-idle');
    scheduleHudAutoHide(60, true);
    await new Promise((r) => setTimeout(r, 140));
    const hidOk = wrap.classList.contains('hud-idle');
    wrap.classList.remove('hud-idle');
    return hidOk;
  };

  function syncClassicPlayerToggleBtn() {
    const btn = $('toggleClassicPlayerBtn');
    if (!btn) return;
    btn.classList.toggle('active', Boolean(state.forceClassicIframe));
    btn.textContent = state.forceClassicIframe ? '🎬 Кастомный плеер' : '🌐 Веб-плеер';
  }

  /* ==================== STAGE FULLSCREEN, MARATHON & ESCAPE CONTROLLER ==================== */
  function syncMarathonUI() {
    const on = Boolean(state.marathonActive);
    const btn = $('marathonFullscreenBtn');
    if (btn) {
      btn.classList.toggle('marathon-on', on);
      btn.textContent = on
        ? state.stageFullscreen
          ? '🍿 Авто-марафон: ВКЛ ✓'
          : '🍿 Развернуть марафон ⛶'
        : '🍿 Авто-марафон ⛶';
    }
    $('stopMarathonBtn')?.classList.toggle('hidden', !on);
    const badge = $('hudMarathonBadge');
    if (badge) {
      badge.classList.toggle('hidden', !on);
      badge.textContent = '🍿 Авто-марафон ВКЛ ✕';
    }
  }

  function syncStageEscapeToolbarVisibility(forceRevealBrief = false) {
    const bar = $('stageEscapeToolbar');
    if (!bar) return;
    const isCinema = document.body.classList.contains('cinema-mode');
    const isFsOrCinema = state.stageFullscreen || isCinema || Boolean(document.fullscreenElement);
    const isPlaceholderVisible = !$('playerPlaceholder').classList.contains('hidden');

    $('hudMinimizeStageBtn')?.classList.toggle('hidden', !isFsOrCinema);

    if (state.stageErrorVisible) {
      bar.classList.remove('hidden', 'auto-fade', 'visible-now');
      return;
    }

    if (!isFsOrCinema) {
      bar.classList.add('hidden');
      bar.classList.remove('auto-fade', 'visible-now');
      return;
    }

    // In fullscreen/cinema mode: always keep bar visible during loading placeholder; auto-fade on top hover when iframe/video plays
    if (isPlaceholderVisible) {
      bar.classList.remove('hidden', 'auto-fade');
      bar.classList.add('visible-now');
      return;
    }

    // When native HUD is active, native HUD already has its own top/bottom controls unless hovered at very top
    bar.classList.remove('hidden');
    bar.classList.add('auto-fade');
    if (forceRevealBrief) {
      bar.classList.add('visible-now');
      clearTimeout(state._escBarFadeTimer);
      state._escBarFadeTimer = setTimeout(() => {
        if (!state.stageErrorVisible && $('playerPlaceholder').classList.contains('hidden')) {
          bar.classList.remove('visible-now');
        }
      }, 2400);
    }
  }

  async function setStageFullscreen(flag) {
    state.stageFullscreen = Boolean(flag);
    document.body.classList.toggle('stage-fullscreen', state.stageFullscreen);
    if (!state.stageFullscreen && document.fullscreenElement) {
      try {
        await document.exitFullscreen();
      } catch (_) {}
    }
    await api.windowSetFullscreen(state.stageFullscreen);
    $('hudFsEnterSvg').classList.toggle('hidden', state.stageFullscreen);
    $('hudFsExitSvg').classList.toggle('hidden', !state.stageFullscreen);
    // Keep marathonActive intact when minimizing fullscreen so manual episode picks keep Custom Player & Marathon!
    syncMarathonUI();
    syncStageEscapeToolbarVisibility(state.stageFullscreen);
  }

  let lastEscHandledAt = 0;
  async function handleGlobalEscapeKey() {
    const now = performance.now();
    if (now - lastEscHandledAt < 350) return;
    lastEscHandledAt = now;

    // 1. Close any open modal or dropdown first
    for (const modalId of ['confirmModal', 'updateModal', 'downloadAnimeModal', 'genreModal']) {
      const m = $(modalId);
      if (m && !m.classList.contains('hidden')) {
        m.classList.add('hidden');
        return;
      }
    }
    if (!$('searchDropdown').classList.contains('hidden')) {
      $('searchDropdown').classList.add('hidden');
      return;
    }
    if (!$('stackDrawer').classList.contains('hidden')) {
      $('stackDrawer').classList.add('hidden');
      return;
    }

    // 2. Exit Fullscreen (works even if video/iframe errored or hung!)
    if (
      state.stageFullscreen ||
      document.fullscreenElement ||
      document.body.classList.contains('stage-fullscreen')
    ) {
      if (document.activeElement?.tagName === 'SELECT') {
        document.activeElement.blur();
      }
      await setStageFullscreen(false);
      showToast('↙ Полноэкранный режим свернут');
      return;
    }

    // 3. Exit Cinema Mode
    if (document.body.classList.contains('cinema-mode')) {
      document.body.classList.remove('cinema-mode');
      syncStageEscapeToolbarVisibility();
      showToast('↙ Кинорежим свернут');
      return;
    }

    // 4. If already in windowed player view (especially when an episode error occurred), return back cleanly
    if (state.currentView === 'anime') {
      if (document.activeElement && ['INPUT', 'TEXTAREA', 'SELECT'].includes(document.activeElement.tagName)) {
        document.activeElement.blur();
        return;
      }
      hideStageErrorOverlay();
      switchView(state.previousView || 'home');
    }
  }

  let lastF11HandledAt = 0;
  function handleGlobalF11Key() {
    const now = performance.now();
    if (now - lastF11HandledAt < 150) return;
    lastF11HandledAt = now;
    if (state.currentView === 'anime') setStageFullscreen(!state.stageFullscreen);
    else api.windowToggleFullscreen();
  }

  function clearStageErrorTimers() {
    if (state.stageErrorTimer) {
      clearInterval(state.stageErrorTimer);
      state.stageErrorTimer = null;
    }
    if (state.streamBootTimer) {
      clearTimeout(state.streamBootTimer);
      state.streamBootTimer = null;
    }
  }

  function hideStageErrorOverlay() {
    clearStageErrorTimers();
    state.stageErrorVisible = false;
    $('stageErrorOverlay')?.classList.add('hidden');
    $('stageErrorAutoBox')?.classList.add('hidden');
    syncStageEscapeToolbarVisibility();
  }

  function showStageErrorOverlay(reasonText) {
    clearStageErrorTimers();
    state.stageErrorVisible = true;
    $('nativePlayerWrap')?.classList.remove('hud-idle');
    $('playerPlaceholder')?.classList.add('hidden');

    const epLabel = `Серия ${state.selectedEpisode}`;
    $('stageErrorTitle').textContent = `Не удалось загрузить ${epLabel}`;
    $('stageErrorReasonText').textContent =
      reasonText || 'Поток выбранного плеера недоступен, удален или вернул ошибку на этой серии.';

    const epVideos = state.currentEpVideos || [];
    const curIdx = epVideos.findIndex((x) => String(x.number) === String(state.selectedEpisode));
    const hasNextEp = curIdx !== -1 && curIdx < epVideos.length - 1;
    $('stageErrNextEpBtn').classList.toggle('hidden', !hasNextEp);

    const autoBox = $('stageErrorAutoBox');
    if (state.marathonActive && hasNextEp) {
      let leftSec = 6;
      autoBox.classList.remove('hidden');
      $('stageErrorAutoText').textContent = `Авто-марафон: переход к следующей серии через ${leftSec} сек...`;
      state.stageErrorTimer = setInterval(() => {
        leftSec--;
        if (leftSec <= 0) {
          clearStageErrorTimers();
          autoBox.classList.add('hidden');
          goAdjacentEpisode(1, true);
        } else {
          $('stageErrorAutoText').textContent = `Авто-марафон: переход к следующей серии через ${leftSec} сек...`;
        }
      }, 1000);
    } else {
      autoBox.classList.add('hidden');
    }

    $('stageErrorOverlay').classList.remove('hidden');
    syncStageEscapeToolbarVisibility();
  }

  function switchToNextAvailableBalancer() {
    if (!state.currentAnime || !state.currentVideos.length) return false;
    const epStr = String(state.selectedEpisode);

    // 1. Try another player within current dubbing that has this episode
    const sameDubEps = state.currentVideos.filter(
      (v) =>
        String(v.number) === epStr &&
        (v.data?.dubbing || 'Оригинал / Не указано') === state.selectedDubbing &&
        (v.data?.player || 'Плеер') !== state.selectedPlayer
    );
    if (sameDubEps.length > 0) {
      const nextP =
        sameDubEps.find((v) => !state.triedBalancerPlayers.has(`${state.selectedDubbing}::${v.data?.player}`)) ||
        sameDubEps[0];
      state.selectedPlayer = nextP.data?.player || 'Плеер';
      state.triedBalancerPlayers.add(`${state.selectedDubbing}::${state.selectedPlayer}`);
      hideStageErrorOverlay();
      showToast(`🔀 Переключено на ${state.selectedPlayer}`);
      refreshPlayersAndEpisodes(true, state.liveTime);
      return true;
    }

    // 2. Otherwise try any other dubbing that has a working entry for this episode
    const otherDubEp = state.currentVideos.find(
      (v) =>
        String(v.number) === epStr &&
        (v.data?.dubbing || 'Оригинал / Не указано') !== state.selectedDubbing &&
        !state.triedBalancerPlayers.has(`${v.data?.dubbing}::${v.data?.player}`)
    );
    if (otherDubEp) {
      state.selectedDubbing = otherDubEp.data?.dubbing || 'Оригинал / Не указано';
      state.selectedPlayer = otherDubEp.data?.player || 'Плеер';
      state.triedBalancerPlayers.add(`${state.selectedDubbing}::${state.selectedPlayer}`);
      if ($('dubbingSelect')) $('dubbingSelect').value = state.selectedDubbing;
      hideStageErrorOverlay();
      showToast(`🔀 Резервная озвучка/плеер: ${state.selectedDubbing} (${state.selectedPlayer})`);
      refreshPlayersAndEpisodes(true, state.liveTime);
      return true;
    }

    showToast('Для этой серии нет других доступных балансеров');
    return false;
  }

  /* ==================== PLAYER & GPU LIFECYCLE ==================== */
  function teardownPlayers() {
    state.stageLoadId++;
    state.useDirectStream = false;
    state.pendingNativeSeek = null;
    clearTimeout(state._hudIdleTimer);
    clearStageErrorTimers();
    gpuEngine.stop();
    $('gpuLiveFpsBadge').classList.add('hidden');
    $('hudGpuBadge').classList.add('hidden');
    $('hudCenterPauseBtn')?.classList.add('hidden');

    if (state.hlsInstance) {
      try {
        state.hlsInstance.destroy();
      } catch (_) {}
      state.hlsInstance = null;
    }

    const v = $('nativeVideoEl');
    if (v) {
      v.pause();
      v.removeAttribute('src');
      v.load();
      v.classList.remove('gpu-hidden');
    }

    const canvas = $('gpuRenderCanvas');
    if (canvas) canvas.classList.add('hidden');

    // Replace iframe node completely so unloading previous episode can NEVER emit late end-of-episode postMessages!
    const iframe = $('animePlayerIframe');
    if (iframe && iframe.src && iframe.src !== 'about:blank') {
      const cleanIframe = iframe.cloneNode(false);
      cleanIframe.src = 'about:blank';
      cleanIframe.classList.add('hidden');
      iframe.replaceWith(cleanIframe);
    }
  }

  function switchView(viewName) {
    if (state.currentView !== viewName && state.currentView !== 'anime') {
      state.previousView = state.currentView;
    }
    state.currentView = viewName;

    if (viewName !== 'anime') {
      document.body.classList.remove('cinema-mode');
      state.marathonActive = false;
      syncMarathonUI();
      hideStageErrorOverlay();
      if (state.stageFullscreen) setStageFullscreen(false);
      teardownPlayers();
    }

    document.querySelectorAll('.view-page').forEach((el) => {
      el.classList.toggle('active', el.id === `view-${viewName}`);
    });
    document.querySelectorAll('.nav-btn[data-view]').forEach((btn) => {
      btn.classList.toggle('active', btn.dataset.view === viewName);
    });

    $('mainViewport').scrollTop = 0;

    if (viewName === 'home') {
      if (state.stackDirty) renderStackViews();
      loadStackUpdatesBanner();
    } else if (viewName === 'catalog' && state.catalogItems.length === 0) {
      loadCatalog(true);
    } else if (viewName === 'schedule' && state.scheduleAllItems.length === 0) {
      loadScheduleView();
    } else if (viewName === 'stack') {
      renderStackViews();
    } else if (viewName === 'watched') {
      renderWatchedView(true);
    } else if (viewName === 'downloads') {
      renderDownloadsView();
    } else if (viewName === 'settings') {
      syncSettingsUI();
    }
  }

  /* ==================== SMART UNDER-PLAYER UPSCALE TOGGLE ==================== */
  function getEffectiveUpscaleMode() {
    if (!state.aiEnabled) {
      return 'off';
    }
    if (state.aiPresetMode === 'recommended') {
      return 'anime4k-mode-a';
    }
    return state.session.settings.gpuUpscaleMode || 'anime4k-mode-a';
  }

  function syncAiUnderPlayerUI() {
    $('aiMasterToggle').checked = Boolean(state.aiEnabled);
    const pillsWrap = $('aiPresetPillsWrap');
    const customDrawer = $('aiCustomDrawer');
    const statusText = $('aiUnderStatusText');

    if (!state.aiEnabled) {
      pillsWrap.classList.add('hidden');
      customDrawer.classList.add('hidden');
      $('gpuLiveFpsBadge').classList.add('hidden');
      statusText.textContent = 'Отключено • Нагрузка на видеокарту 0%';
      return;
    }

    pillsWrap.classList.remove('hidden');
    const isCustom = state.aiPresetMode === 'custom';
    $('aiPresetRecommendedBtn').classList.toggle('active', !isCustom);
    $('aiPresetCustomBtn').classList.toggle('active', isCustom);
    customDrawer.classList.toggle('hidden', !isCustom);

    $('aiCustomUpscaleSelect').value = state.session.settings.gpuUpscaleMode || 'anime4k-mode-a';

    const gpuLabel = state.gpuName ? ` • ${state.gpuName}` : '';
    statusText.textContent = !isCustom
      ? `Включено (Рекомендуемые: Anime4K HQ 2x)${gpuLabel}`
      : `Включено (Кастомный апскейл)${gpuLabel}`;
  }

  async function ensureGpuHardwareProbed() {
    if (state.webgpuSupported !== null) return state.webgpuSupported;
    try {
      if (navigator.gpu) {
        const adapter = await navigator.gpu.requestAdapter({ powerPreference: 'high-performance' });
        state.webgpuSupported = Boolean(adapter);
        if (adapter?.info?.description) state.gpuName = adapter.info.description;
      } else {
        state.webgpuSupported = false;
      }
      if (!state.gpuName) {
        const c = document.createElement('canvas');
        const gl = c.getContext('webgl2') || c.getContext('webgl');
        const dbg = gl && gl.getExtension('WEBGL_debug_renderer_info');
        if (dbg) {
          const raw = gl.getParameter(dbg.UNMASKED_RENDERER_WEBGL) || '';
          const m = raw.match(/(NVIDIA GeForce[^,(/]+|AMD Radeon[^,(/]+|Intel\(R\)[^,(/]+)/i);
          state.gpuName = m ? m[1].trim() : '';
        }
      }
    } catch (_) {
      state.webgpuSupported = false;
    }
    return state.webgpuSupported;
  }

  /* ==================== ANIME CARDS (WITH SMOOTH APPEND ANIMATION) ==================== */
  function createAnimeCard(anime, animateEnter = false) {
    const id = anime.anime_id;
    const poster = getPoster(anime);
    const rating = getRating(anime);
    const typeName = anime.type?.shortname || anime.type?.name || '';
    const year = anime.year || '';
    const statusTitle = anime.anime_status?.title || '';
    const inStack = isInStack(id);
    const watchedDone = isWatched(id);

    const card = document.createElement('div');
    card.className = animateEnter ? 'anime-card card-enter' : 'anime-card';
    card.innerHTML = `
      <div class="card-poster-wrap">
        ${poster ? `<img src="${escapeHtml(poster)}" loading="lazy" decoding="async" alt="${escapeHtml(anime.title)}" />` : ''}
        ${rating ? `<div class="card-rating-badge">★ ${rating}</div>` : ''}
        ${typeName ? `<div class="card-type-pill">${escapeHtml(typeName)}</div>` : ''}
        ${watchedDone ? `<div class="card-watched-pill">✓ Просмотрено</div>` : ''}
        <button class="card-stack-quick ${inStack ? 'in-stack' : ''}" title="${inStack ? 'В активной стопке (убрать)' : 'В стопку активных'}">
          ${inStack ? '✓' : '+'}
        </button>
      </div>
      <div class="card-body">
        <div class="card-title">${escapeHtml(anime.title)}</div>
        <div class="card-sub">${[year, statusTitle].filter(Boolean).join(' • ')}</div>
        <div class="card-desc-list">${escapeHtml(anime.description || '')}</div>
      </div>
    `;

    const quickBtn = card.querySelector('.card-stack-quick');
    quickBtn.addEventListener('click', async (e) => {
      e.stopPropagation();
      if (isInStack(id)) {
        state.session = await api.removeFromStack(id);
        showToast(`Убрано из стопки: ${anime.title}`);
      } else {
        state.session = await api.addToStack({
          animeId: id,
          animeUrl: anime.anime_url || '',
          title: anime.title,
          poster,
          year: anime.year,
          type: typeName,
          rating: rating || null,
          totalEpisodes: anime.episodes?.count || 0,
          airedEpisodes: anime.episodes?.aired || 0
        });
        showToast(`Добавлено в активную стопку: ${anime.title}`);
      }
      refreshSessionHeaderOnly();
      renderStackViews();
      quickBtn.classList.toggle('in-stack', isInStack(id));
      quickBtn.textContent = isInStack(id) ? '✓' : '+';
    });

    card.addEventListener('click', () => openAnime(id));
    return card;
  }

  function renderAnimeList(container, items) {
    container.innerHTML = '';
    if (!items || !items.length) {
      container.innerHTML = `<div class="empty-box">По вашему запросу ничего не найдено. Попробуйте изменить фильтры.</div>`;
      return;
    }
    const frag = document.createDocumentFragment();
    for (const item of items) frag.appendChild(createAnimeCard(item, false));
    container.appendChild(frag);
  }

  /**
   * Append-only batch renderer for 240Hz-smooth infinite scrolling (never touches existing DOM nodes!)
   */
  function appendAnimeBatch(container, items) {
    if (!items || !items.length) return;
    const frag = document.createDocumentFragment();
    items.forEach((item, idx) => {
      const card = createAnimeCard(item, true);
      if (idx < 12) {
        card.style.animationDelay = `${idx * 18}ms`;
      }
      frag.appendChild(card);
    });
    container.appendChild(frag);
  }

  /* ==================== ACTIVE STACK & SESSION ==================== */
  function createStackCardElement(item) {
    const pct =
      item.duration > 0 ? Math.min(100, Math.round((item.currentTime / item.duration) * 100)) : 0;
    const timeStr =
      item.currentTime > 0
        ? `${formatTime(item.currentTime)}${item.duration > 0 ? ` / ${formatTime(item.duration)}` : ''}`
        : 'Начало серии';

    const metaParts = [`Серия ${item.episode || 1}`];
    if (item.player) metaParts.push(item.player.replace('Плеер ', ''));
    if (item.dubbing) metaParts.push(item.dubbing.replace('Озвучка ', ''));

    const el = document.createElement('div');
    el.className = `stack-card ${item.pinned ? 'pinned' : ''}`;
    el.innerHTML = `
      <img class="stack-card-poster" src="${escapeHtml(item.poster)}" loading="lazy" decoding="async" alt="" />
      <div class="stack-card-body">
        <div>
          <div class="stack-card-top">
            <div class="stack-card-title">${escapeHtml(item.title)}</div>
            <div class="stack-card-tools">
              <button class="stack-mini-btn pin-btn ${item.pinned ? 'active' : ''}" title="Закрепить наверху">📌</button>
              <button class="stack-mini-btn del-btn" title="Убрать из стопки">✕</button>
            </div>
          </div>
          <div class="stack-card-meta">${escapeHtml(metaParts.join(' • '))}</div>
        </div>

        <div>
          <div class="stack-progress-track">
            <div class="stack-progress-fill" style="width: ${pct}%"></div>
          </div>
          <div class="stack-card-bottom">
            <span class="stack-time-label">⏱ ${timeStr}</span>
            <button class="btn-stack-play">▶ Продолжить</button>
          </div>
        </div>
      </div>
    `;

    const resumeAction = () => {
      openAnime(item.animeId, {
        episode: item.episode,
        dubbing: item.dubbing,
        player: item.player,
        resumeTime: item.currentTime || 0
      });
    };

    el.querySelector('.stack-card-poster').onclick = resumeAction;
    el.querySelector('.stack-card-title').onclick = resumeAction;
    el.querySelector('.btn-stack-play').onclick = resumeAction;

    el.querySelector('.pin-btn').onclick = async (e) => {
      e.stopPropagation();
      state.session = await api.togglePinStack(item.animeId);
      refreshSessionHeaderOnly();
      renderStackViews();
    };
    el.querySelector('.del-btn').onclick = async (e) => {
      e.stopPropagation();
      state.session = await api.removeFromStack(item.animeId);
      refreshSessionHeaderOnly();
      renderStackViews();
      showToast(`Убрано из стопки: ${item.title}`);
    };

    return el;
  }

  function refreshSessionHeaderOnly() {
    const stack = state.session.activeStack || [];
    const count = stack.length;

    $('stackTopCounter').textContent = String(count);
    const navBadge = $('navStackBadge');
    navBadge.textContent = String(count);
    navBadge.classList.toggle('hidden', count === 0);

    const watchedCount = (state.session.watchedAnime || []).length;
    const wBadge = $('navWatchedBadge');
    if (wBadge) {
      wBadge.textContent = String(watchedCount);
      wBadge.classList.toggle('hidden', watchedCount === 0);
    }

    const last = state.session.lastSession || stack[0] || null;
    const resumeBtn = $('quickResumeTopBtn');
    if (last && last.animeId) {
      resumeBtn.classList.remove('hidden');
      const t = last.currentTime > 0 ? ` • ${formatTime(last.currentTime)}` : '';
      $('quickResumeTopText').textContent = `${last.title} (С.${last.episode || 1}${t})`;
      resumeBtn.onclick = () => {
        openAnime(last.animeId, {
          episode: last.episode,
          dubbing: last.dubbing,
          player: last.player,
          resumeTime: last.currentTime || 0
        });
      };
    } else {
      resumeBtn.classList.add('hidden');
    }

    const adBtn = $('adblockToggleBtn');
    adBtn.classList.toggle('active', Boolean(state.session.settings.adblockEnabled));
    $('adblockCountText').textContent = String(state.session.stats?.adsBlocked || 0);

    state.stackDirty = true;
    if (!$('stackDrawer').classList.contains('hidden')) {
      renderDrawerStackOnly();
    }
  }

  function renderDrawerStackOnly() {
    const stack = state.session.activeStack || [];
    const drawerList = $('drawerStackList');
    drawerList.innerHTML = '';
    if (!stack.length) {
      drawerList.innerHTML = `<div class="empty-box">Стопка пока пуста.<br/>Запустите любое аниме или нажмите «+» на карточке!</div>`;
    } else {
      stack.forEach((item) => drawerList.appendChild(createStackCardElement(item)));
    }
  }

  function renderStackViews() {
    state.stackDirty = false;
    const stack = state.session.activeStack || [];

    const homeSec = $('homeStackSection');
    const homeGrid = $('homeStackGrid');
    if (stack.length > 0) {
      homeSec.classList.remove('hidden');
      homeGrid.innerHTML = '';
      stack.slice(0, 6).forEach((item) => homeGrid.appendChild(createStackCardElement(item)));
    } else {
      homeSec.classList.add('hidden');
    }

    renderDrawerStackOnly();

    const fullDeck = $('fullStackVisualDeck');
    const fullList = $('fullStackList');
    fullDeck.innerHTML = '';
    fullList.innerHTML = '';

    if (!stack.length) {
      fullList.innerHTML = `<div class="empty-box">В вашей активной стопке пока нет аниме. Добавляйте сюда все тайтлы, которые смотрите параллельно!</div>`;
      return;
    }

    const banner = document.createElement('div');
    banner.className = 'visual-deck-banner';
    banner.innerHTML = `
      <div>
        <div class="hero-kicker">АКТИВНАЯ СЕССИЯ • ${stack.length} ТАЙТЛОВ В СТОПКЕ</div>
        <h3 style="font-size:19px;margin-bottom:6px;">Продолжить верхнее аниме: ${escapeHtml(stack[0].title)}</h3>
        <p class="section-sub">Остановились на серии ${escapeHtml(stack[0].episode || 1)} (${formatTime(stack[0].currentTime || 0)}) • ${escapeHtml(stack[0].player || 'Авто-плеер')}</p>
      </div>
      <div class="deck-fan"></div>
    `;
    const fan = banner.querySelector('.deck-fan');
    stack.slice(0, 7).forEach((item) => {
      if (!item.poster) return;
      const img = document.createElement('img');
      img.src = item.poster;
      img.loading = 'lazy';
      img.title = `${item.title} — Серия ${item.episode} (${formatTime(item.currentTime)})`;
      img.onclick = () =>
        openAnime(item.animeId, {
          episode: item.episode,
          dubbing: item.dubbing,
          player: item.player,
          resumeTime: item.currentTime || 0
        });
      fan.appendChild(img);
    });
    fullDeck.appendChild(banner);
    stack.forEach((item) => fullList.appendChild(createStackCardElement(item)));
  }

  /* ==================== HOME & INFINITE FEED ==================== */
  async function loadHomeData() {
    try {
      const feed = await api.getFeed();
      const seasonItems = feed.topCarousel?.items || [];
      if (seasonItems.length > 0) renderHeroSpotlight(seasonItems[0]);

      renderAnimeList($('homeSeasonGrid'), seasonItems.slice(0, 12));

      const initialNew = (feed.newAnime || []).slice(0, 18);
      state.homeNewIds = new Set(initialNew.map((a) => Number(a.anime_id)));
      state.homeNewOffset = initialNew.length;
      state.homeNewHasMore = true;
      renderAnimeList($('homeNewGrid'), initialNew);

      renderFreshUpdates((feed.newVideos || []).slice(0, 12));
      loadStackUpdatesBanner();
      await loadPersonalizedRecs(feed.recommends || []);
    } catch (_) {
      showToast('Ошибка загрузки ленты old.yummyani.me');
    }
  }

  async function loadStackUpdatesBanner() {
    const sec = $('homeStackUpdatesSection');
    const grid = $('homeStackUpdatesGrid');
    if (!sec || !grid) return;

    const stack = state.session.activeStack || [];
    if (!stack.length) {
      sec.classList.add('hidden');
      grid.innerHTML = '';
      return;
    }

    try {
      const items = await api.getStackUpdates();
      // Rust may auto-archive completed released anime out of activeStack
      state.session = await api.getState();
      refreshSessionHeaderOnly();
      renderStackViews();

      if (!items || !items.length) {
        sec.classList.add('hidden');
        grid.innerHTML = '';
        return;
      }

      sec.classList.remove('hidden');
      grid.innerHTML = '';
      const frag = document.createDocumentFragment();
      for (const u of items.slice(0, 8)) {
        const card = document.createElement('div');
        card.className = `stack-update-pill-card ${u.hasNewRelease ? 'has-new' : ''}`;
        const resumeHint =
          Number(u.targetResumeTime || 0) > 5
            ? ` (с ${formatTime(u.targetResumeTime)})`
            : '';
        const newBadge = u.hasNewRelease
          ? `<span class="stack-update-badge-new">Вышла ${escapeHtml(u.latestEpisode)} серия</span>`
          : '';
        card.innerHTML = `
          ${u.poster ? `<img class="stack-update-thumb" src="${escapeHtml(u.poster)}" loading="lazy" decoding="async" alt="" />` : '<div class="stack-update-thumb"></div>'}
          <div class="stack-update-info">
            <div class="stack-update-title" title="${escapeHtml(u.title)}">${escapeHtml(u.title)}</div>
            <div class="stack-update-meta">
              ${newBadge}
              <span>Просмотрено ${u.watchedCount} из ${u.airedCount}</span>
            </div>
            <button class="stack-update-cta">▶ Серия ${escapeHtml(u.targetEpisode)}${resumeHint}</button>
          </div>
        `;
        card.onclick = () =>
          openAnime(u.animeId, {
            episode: u.targetEpisode,
            dubbing: u.dubbing || undefined,
            player: u.player || undefined,
            resumeTime: Number(u.targetResumeTime || 0),
            autoScrollPlayer: true
          });
        frag.appendChild(card);
      }
      grid.appendChild(frag);
    } catch (_) {
      sec.classList.add('hidden');
    }
  }

  async function loadMoreHomeNew() {
    if (state.homeNewLoading || !state.homeNewHasMore || state.currentView !== 'home') return;
    state.homeNewLoading = true;
    $('homeScrollLoader').classList.remove('hidden');
    try {
      const batch = await api.queryCatalog({
        sort: 'id',
        sort_forward: false,
        limit: 24,
        offset: state.homeNewOffset
      });
      state.homeNewOffset += batch.length;
      if (batch.length < 24) state.homeNewHasMore = false;

      const fresh = batch.filter((a) => {
        const id = Number(a.anime_id);
        if (!id || state.homeNewIds.has(id)) return false;
        state.homeNewIds.add(id);
        return true;
      });
      appendAnimeBatch($('homeNewGrid'), fresh);
    } catch (_) {
      state.homeNewHasMore = false;
    } finally {
      state.homeNewLoading = false;
      $('homeScrollLoader').classList.add('hidden');
    }
  }

  async function loadPersonalizedRecs(fallbackRecs = []) {
    const stackIds = (state.session.activeStack || []).map((x) => x.animeId);
    $('homeRecsSubtitle').textContent =
      stackIds.length > 0
        ? `Персональные ИИ-рекомендации на основе ${stackIds.length} аниме в вашей активной стопке`
        : 'Рекомендации редакции и ИИ YummyAnime';

    try {
      const smart = await api.getSmartRecommendations(stackIds);
      if (smart && smart.length > 0) {
        renderAnimeList($('homeRecsGrid'), smart.slice(0, 12));
        return;
      }
    } catch (_) {}
    if (fallbackRecs.length > 0) renderAnimeList($('homeRecsGrid'), fallbackRecs.slice(0, 12));
  }

  function renderHeroSpotlight(anime) {
    const poster = getPoster(anime);
    const rating = getRating(anime);
    const inStack = isInStack(anime.anime_id);
    $('homeHeroContainer').innerHTML = `
      <div class="hero-banner">
        <div class="hero-backdrop" style="background-image: url('${escapeHtml(poster)}')"></div>
        <div class="hero-vignette"></div>
        <div class="hero-content">
          <img class="hero-poster" src="${escapeHtml(poster)}" alt="" />
          <div class="hero-info">
            <span class="hero-kicker">🔥 В ЦЕНТРЕ ВНИМАНИЯ СЕЗОНА</span>
            <h1 class="hero-title">${escapeHtml(anime.title)}</h1>
            <div class="hero-meta">
              ${rating ? `<span style="color:#fbbf24;font-weight:700;">★ ${rating}</span>` : ''}
              ${anime.year ? `<span>${anime.year} г.</span>` : ''}
              ${anime.type?.name ? `<span>• ${escapeHtml(anime.type.name)}</span>` : ''}
              ${anime.anime_status?.title ? `<span>• ${escapeHtml(anime.anime_status.title)}</span>` : ''}
            </div>
            <p class="hero-desc">${escapeHtml(anime.description || '')}</p>
            <div class="hero-btns">
              <button class="btn-primary" id="heroWatchBtn">▶ Смотреть сейчас</button>
              <button class="btn-obsidian" id="heroStackBtn">${inStack ? '✓ В активной стопке' : '+ В стопку активных'}</button>
            </div>
          </div>
        </div>
      </div>
    `;
    $('heroWatchBtn').onclick = () => openAnime(anime.anime_id);
    $('heroStackBtn').onclick = async () => {
      if (isInStack(anime.anime_id)) {
        state.session = await api.removeFromStack(anime.anime_id);
      } else {
        state.session = await api.addToStack({
          animeId: anime.anime_id,
          animeUrl: anime.anime_url || '',
          title: anime.title,
          poster,
          year: anime.year,
          type: anime.type?.shortname || ''
        });
      }
      refreshSessionHeaderOnly();
      renderStackViews();
      renderHeroSpotlight(anime);
    };
  }

  function renderFreshUpdates(updates) {
    const wrap = $('homeUpdatesGrid');
    wrap.innerHTML = '';
    for (const u of updates) {
      const animeId = u.anime_id || u.anime?.anime_id;
      if (!animeId) continue;
      const title = u.title || u.anime?.title || 'Обновление серии';
      const poster = u.poster?.card || getPoster(u.anime) || '';
      const ep = u.number || u.ep || '';
      const dub = u.data?.dubbing || u.dubbing || '';
      const player = u.data?.player || '';

      const card = document.createElement('div');
      card.className = 'update-card';
      card.innerHTML = `
        ${poster ? `<img src="${escapeHtml(poster)}" loading="lazy" decoding="async" alt="" />` : ''}
        <div class="update-info">
          <div class="update-title">${escapeHtml(title)}</div>
          <div class="update-ep">${ep ? `Серия ${escapeHtml(ep)}` : 'Новая серия'}</div>
          <div class="update-dub">${escapeHtml([dub, player].filter(Boolean).join(' • '))}</div>
        </div>
      `;
      card.onclick = () =>
        openAnime(animeId, { episode: ep || undefined, dubbing: dub || undefined, player: player || undefined });
      wrap.appendChild(card);
    }
  }

  /* ==================== CATALOG & INFINITE AUTO-SCROLL ==================== */
  async function initGenres() {
    try {
      const res = await api.getGenres();
      state.genres = (res.genres || []).sort((a, b) =>
        String(a.title || '').localeCompare(String(b.title || ''), 'ru')
      );
    } catch (_) {}
  }

  function collectFilterStateFromInputs() {
    state.filters.q = $('fltQuery').value.trim();
    state.filters.sort = $('fltSort').value;
    state.filters.from_year = $('fltYearFrom').value.trim();
    state.filters.to_year = $('fltYearTo').value.trim();
    state.filters.ep_from = $('fltEpFrom').value.trim();
    state.filters.ep_to = $('fltEpTo').value.trim();
    state.filters.min_rating = $('fltRatingFrom').value.trim();
    state.filters.max_rating = $('fltRatingTo').value.trim();

    const activeCount =
      (state.filters.q ? 1 : 0) +
      state.filters.genres.length +
      state.filters.exclude_genres.length +
      state.filters.types.length +
      state.filters.status.length +
      state.filters.season.length +
      state.filters.min_age.length +
      state.filters.translates.length +
      (state.filters.from_year || state.filters.to_year ? 1 : 0) +
      (state.filters.ep_from || state.filters.ep_to ? 1 : 0) +
      (state.filters.min_rating || state.filters.max_rating ? 1 : 0);

    const badge = $('activeFilterCountBadge');
    badge.textContent = String(activeCount);
    badge.classList.toggle('hidden', activeCount === 0);
  }

  async function loadCatalog(reset = true) {
    if (state.catalogLoading) return;
    if (!reset && !state.catalogHasMore) return;

    collectFilterStateFromInputs();
    const grid = $('catalogResultsGrid');
    grid.classList.toggle('list-mode', state.session.settings.catalogView === 'list');

    if (reset) {
      state.filters.offset = 0;
      state.catalogItems = [];
      state.catalogHasMore = true;
      grid.innerHTML = '';
      $('catalogMetaText').textContent = 'Загрузка каталога...';
    }

    state.catalogLoading = true;
    $('catalogScrollLoader').classList.remove('hidden');

    try {
      const batch = await api.queryCatalog(state.filters);
      if (batch.length < state.filters.limit || state.filters.sort === 'random') {
        state.catalogHasMore = false;
      }

      if (reset) {
        state.catalogItems = batch;
        renderAnimeList(grid, batch);
      } else {
        const existingIds = new Set(state.catalogItems.map((x) => Number(x.anime_id)));
        const uniqueBatch = batch.filter((x) => !existingIds.has(Number(x.anime_id)));
        state.catalogItems.push(...uniqueBatch);
        appendAnimeBatch(grid, uniqueBatch);
      }

      state.filters.offset += batch.length;
      $('catalogMetaText').textContent = `Загружено тайтлов: ${state.catalogItems.length}${state.catalogHasMore ? ' • автоподгрузка при прокрутке' : ' • показаны все результаты'}`;
    } catch (_) {
      state.catalogHasMore = false;
      $('catalogMetaText').textContent = 'Ошибка обращения к каталогу.';
    } finally {
      state.catalogLoading = false;
      $('catalogScrollLoader').classList.add('hidden');
    }
  }

  function resetAllFilters() {
    state.filters = {
      q: '',
      genres: [],
      exclude_genres: [],
      types: [],
      status: [],
      season: [],
      min_age: [],
      translates: [],
      from_year: '',
      to_year: '',
      ep_from: '',
      ep_to: '',
      min_rating: '',
      max_rating: '',
      sort: 'top',
      sort_forward: false,
      limit: 24,
      offset: 0
    };
    $('fltQuery').value = '';
    $('fltSort').value = 'top';
    $('fltSortDirBtn').textContent = '↓';
    $('fltYearFrom').value = '';
    $('fltYearTo').value = '';
    $('fltEpFrom').value = '';
    $('fltEpTo').value = '';
    $('fltRatingFrom').value = '';
    $('fltRatingTo').value = '';
    document.querySelectorAll('.flt-chip').forEach((c) => c.classList.remove('active'));
    updateGenreSummaryUI();
  }

  function openGenreModal(mode) {
    state.genreModalMode = mode;
    $('genreModalTitle').textContent =
      mode === 'include' ? 'Выбрать жанры (включить в поиск)' : 'Исключить нежелательные жанры';
    $('genreSearchInput').value = '';
    renderGenreModalItems('');
    $('genreModal').classList.remove('hidden');
  }

  function renderGenreModalItems(searchTerm) {
    const grid = $('genreModalGrid');
    grid.innerHTML = '';
    const targetArr =
      state.genreModalMode === 'include' ? state.filters.genres : state.filters.exclude_genres;
    const q = (searchTerm || '').toLowerCase().trim();
    const frag = document.createDocumentFragment();
    for (const g of state.genres) {
      const val = String(g.id || g.alias);
      const title = g.title || g.alias;
      if (q && !title.toLowerCase().includes(q)) continue;
      const btn = document.createElement('button');
      btn.className = `genre-check-btn ${targetArr.includes(val) ? 'selected' : ''}`;
      btn.textContent = title;
      btn.onclick = () => {
        const idx = targetArr.indexOf(val);
        if (idx === -1) targetArr.push(val);
        else targetArr.splice(idx, 1);
        btn.classList.toggle('selected', targetArr.includes(val));
        updateGenreSummaryUI();
      };
      frag.appendChild(btn);
    }
    grid.appendChild(frag);
  }

  function updateGenreSummaryUI() {
    const incCount = state.filters.genres.length;
    const excCount = state.filters.exclude_genres.length;
    $('includeGenresBtnLabel').textContent =
      incCount > 0 ? `+ Выбрано жанров: ${incCount}` : '+ Выбрать жанры (все)';
    $('excludeGenresBtnLabel').textContent =
      excCount > 0 ? `− Исключено жанров: ${excCount}` : '− Исключить жанры (нет)';

    const wrap = $('selectedGenresSummary');
    wrap.innerHTML = '';
    if (!incCount && !excCount) {
      wrap.classList.add('hidden');
      return;
    }
    wrap.classList.remove('hidden');
    const findTitle = (idOrAlias) => {
      const g = state.genres.find(
        (x) => String(x.id) === String(idOrAlias) || String(x.alias) === String(idOrAlias)
      );
      return g ? g.title : idOrAlias;
    };
    for (const id of state.filters.genres) {
      const span = document.createElement('span');
      span.className = 'genre-summary-tag';
      span.textContent = `+ ${findTitle(id)}`;
      wrap.appendChild(span);
    }
    for (const id of state.filters.exclude_genres) {
      const span = document.createElement('span');
      span.className = 'genre-summary-tag excluded';
      span.textContent = `− ${findTitle(id)}`;
      wrap.appendChild(span);
    }
  }

  /* ==================== PROGRESSIVE SCHEDULE INFINITE SCROLL ==================== */
  async function loadScheduleView() {
    const container = $('scheduleContainer');
    container.innerHTML = '';
    $('scheduleScrollLoader').classList.remove('hidden');
    state.scheduleLoading = true;
    try {
      const items = await api.getSchedule();
      state.scheduleAllItems = items || [];
      state.scheduleRenderedCount = 0;
      appendNextScheduleChunk();
    } catch (_) {
      container.innerHTML = `<div class="empty-box">Не удалось загрузить расписание.</div>`;
    } finally {
      state.scheduleLoading = false;
      $('scheduleScrollLoader').classList.add('hidden');
    }
  }

  function appendNextScheduleChunk() {
    if (state.scheduleRenderedCount >= state.scheduleAllItems.length) return;
    const slice = state.scheduleAllItems.slice(
      state.scheduleRenderedCount,
      state.scheduleRenderedCount + 48
    );
    state.scheduleRenderedCount += slice.length;

    const days = [
      'Понедельник',
      'Вторник',
      'Среда',
      'Четверг',
      'Пятница',
      'Суббота',
      'Воскресенье',
      'Дата уточняется'
    ];
    const container = $('scheduleContainer');

    for (const item of slice) {
      const nextTs = Number(item.episodes?.next_date || 0);
      let dayName = 'Дата уточняется';
      if (nextTs > 0) {
        const jsDay = new Date(nextTs * 1000).getDay();
        dayName = days[jsDay === 0 ? 6 : jsDay - 1];
      }

      let daySec = container.querySelector(`[data-day="${dayName}"]`);
      if (!daySec) {
        daySec = document.createElement('div');
        daySec.className = 'schedule-day-block';
        daySec.dataset.day = dayName;
        daySec.innerHTML = `<div class="schedule-day-title">${dayName}</div><div class="anime-grid"></div>`;
        container.appendChild(daySec);
      }
      daySec.querySelector('.anime-grid').appendChild(createAnimeCard(item, true));
    }
  }

  /* ==================== ANIME DETAILS, SIMILAR INFINITE SCROLL & MULTI-PLAYER ==================== */
  function shouldUseDirectStream() {
    return !state.forceClassicIframe;
  }

  async function openAnime(animeIdOrSlug, resumeOpts = null) {
    switchView('anime');
    teardownPlayers();

    state.forceClassicIframe = false;
    state.marathonActive = false;
    hideStageErrorOverlay();
    syncMarathonUI();
    syncClassicPlayerToggleBtn();
    syncAiUnderPlayerUI();

    $('animeDetailsContainer').innerHTML = `<div class="empty-box">Загрузка тайтла и плееров...</div>`;
    $('episodesGrid').innerHTML = '';
    $('similarAnimeGrid').innerHTML = '';
    $('viewingOrderSection').classList.add('hidden');
    $('nativePlayerWrap').classList.add('hidden');
    $('playerPlaceholder').classList.remove('hidden');
    $('playerPlaceholder').textContent = 'Подготовка видеоплеера...';

    try {
      const anime = await api.getAnimeDetails(animeIdOrSlug);
      state.currentAnime = anime;

      let videos = Array.isArray(anime.videos) && anime.videos.length ? anime.videos : [];
      if (!videos.length && anime.anime_id) {
        videos = await api.getAnimeVideos(anime.anime_id);
      }
      state.currentVideos = videos;

      renderAnimeDetailHeader(anime);
      setupMultiPlayer(anime, videos, resumeOpts);

      if (resumeOpts?.autoScrollPlayer) {
        setTimeout(() => {
          $('playerWorkbench')?.scrollIntoView({ behavior: 'smooth', block: 'start' });
        }, 120);
      }

      if (Array.isArray(anime.viewing_order) && anime.viewing_order.length > 1) {
        renderViewingOrder(anime.viewing_order, anime.anime_id);
      }

      // Reset & load first batch of Similar Anime (auto-loads more on scroll!)
      state.similarIds = new Set();
      state.similarOffset = 0;
      state.similarHasMore = true;
      state.similarLoading = false;
      loadMoreSimilarAnime(true);
    } catch (_) {
      $('animeDetailsContainer').innerHTML = `<div class="empty-box">Ошибка загрузки аниме. Проверьте соединение с old.yummyani.me.</div>`;
    }
  }

  async function loadMoreSimilarAnime(reset = false) {
    if (!state.currentAnime || state.similarLoading || (!reset && !state.similarHasMore)) return;
    const targetId = state.currentAnime.anime_id;
    state.similarLoading = true;
    $('similarScrollLoader').classList.remove('hidden');

    try {
      const recs = await api.getRecommendations(targetId, 12, state.similarOffset);
      if (state.currentAnime?.anime_id !== targetId) return;

      if (!recs || recs.length < 12) {
        state.similarHasMore = false;
      }
      state.similarOffset += (recs || []).length;

      const unique = (recs || []).filter((a) => {
        const id = Number(a.anime_id);
        if (!id || state.similarIds.has(id)) return false;
        state.similarIds.add(id);
        return true;
      });

      const grid = $('similarAnimeGrid');
      if (reset) {
        renderAnimeList(grid, unique);
      } else {
        appendAnimeBatch(grid, unique);
      }
    } catch (_) {
      state.similarHasMore = false;
    } finally {
      state.similarLoading = false;
      $('similarScrollLoader').classList.add('hidden');
    }
  }

  function renderAnimeDetailHeader(anime) {
    const poster = anime.poster?.best || getPoster(anime);
    const rating = getRating(anime);
    const inStack = isInStack(anime.anime_id);
    const watchedDone = isWatched(anime.anime_id);

    $('animeTopActions').innerHTML = `
      <button class="${watchedDone ? 'btn-emerald' : 'btn-obsidian'}" id="detailWatchedBtn">
        ${watchedDone ? '✓ Просмотрено' : '✓ В просмотренные'}
      </button>
      <button class="btn-obsidian" id="topDownloadAnimeBtn">⬇ Скачать всё аниме</button>
      <button class="${inStack ? 'btn-primary' : 'btn-obsidian'}" id="detailStackBtn">
        ${inStack ? '✓ В активной стопке' : '+ Добавить в стопку смотрю'}
      </button>
    `;

    $('detailWatchedBtn').onclick = async () => {
      const wasW = isWatched(anime.anime_id);
      state.session = await api.toggleWatchedAnime(buildCurrentAnimeMeta(true));
      refreshSessionHeaderOnly();
      renderAnimeDetailHeader(anime);
      showToast(wasW ? 'Убрано из раздела «Просмотренные»' : `✓ Добавлено в «Просмотренные»: ${anime.title}`);
    };
    $('topDownloadAnimeBtn').onclick = () => openDownloadModal();
    $('detailStackBtn').onclick = async () => {
      if (isInStack(anime.anime_id)) {
        state.session = await api.removeFromStack(anime.anime_id);
        showToast('Убрано из активной стопки');
      } else {
        state.session = await api.addToStack({
          animeId: anime.anime_id,
          animeUrl: anime.anime_url || '',
          title: anime.title,
          poster: getPoster(anime),
          year: anime.year,
          type: anime.type?.shortname || '',
          totalEpisodes: anime.episodes?.count || 0,
          airedEpisodes: anime.episodes?.aired || 0,
          episode: state.selectedEpisode || '1',
          dubbing: state.selectedDubbing,
          player: state.selectedPlayer,
          currentTime: state.liveTime || 0,
          duration: state.liveDuration || 0
        });
        showToast('Добавлено в активную стопку');
      }
      refreshSessionHeaderOnly();
      renderAnimeDetailHeader(anime);
    };

    const altTitles = Array.isArray(anime.other_titles) ? anime.other_titles.slice(0, 3).join(' / ') : '';
    const studios = Array.isArray(anime.studios) ? anime.studios.map((s) => s.title).join(', ') : '';
    const epInfo = anime.episodes ? `${anime.episodes.aired || 0} / ${anime.episodes.count || '?'} эп.` : '';

    $('animeDetailsContainer').innerHTML = `
      <div class="anime-detail-card">
        <img class="detail-poster" src="${escapeHtml(poster)}" alt="${escapeHtml(anime.title)}" />
        <div class="detail-info">
          <h1 class="detail-title">${escapeHtml(anime.title)}</h1>
          ${altTitles ? `<div class="detail-alt">${escapeHtml(altTitles)}</div>` : ''}
          <div class="detail-badges">
            ${rating ? `<span class="meta-pill gold">★ Yummy: ${rating}</span>` : ''}
            ${anime.rating?.shikimori_rating ? `<span class="meta-pill">Shikimori: ${Number(anime.rating.shikimori_rating).toFixed(1)}</span>` : ''}
            ${anime.year ? `<span class="meta-pill">${anime.year} г.</span>` : ''}
            ${anime.type?.name ? `<span class="meta-pill">${escapeHtml(anime.type.name)}</span>` : ''}
            ${anime.anime_status?.title ? `<span class="meta-pill">${escapeHtml(anime.anime_status.title)}</span>` : ''}
            ${epInfo ? `<span class="meta-pill">Серии: ${escapeHtml(epInfo)}</span>` : ''}
            ${anime.min_age?.title ? `<span class="meta-pill">${escapeHtml(anime.min_age.title)}</span>` : ''}
            ${studios ? `<span class="meta-pill">Студия: ${escapeHtml(studios)}</span>` : ''}
          </div>
          <div class="detail-genres" id="detailGenresWrap"></div>
          <p class="detail-synopsis">${escapeHtml(anime.description || 'Описание отсутствует.')}</p>
        </div>
      </div>
    `;

    const gWrap = $('detailGenresWrap');
    for (const g of anime.genres || []) {
      const btn = document.createElement('button');
      btn.className = 'genre-pill';
      btn.textContent = g.title;
      btn.onclick = () => {
        resetAllFilters();
        state.filters.genres = [String(g.id || g.alias)];
        updateGenreSummaryUI();
        switchView('catalog');
        loadCatalog(true);
      };
      gWrap.appendChild(btn);
    }
  }

  function renderViewingOrder(orderList, currentId) {
    const sec = $('viewingOrderSection');
    const list = $('viewingOrderList');
    sec.classList.remove('hidden');
    list.innerHTML = '';
    for (const vo of orderList) {
      const active = Number(vo.anime_id) === Number(currentId);
      const card = document.createElement('div');
      card.className = 'update-card';
      if (active) card.style.borderColor = 'var(--accent)';
      card.innerHTML = `
        ${vo.poster?.card ? `<img src="${escapeHtml(vo.poster.card)}" loading="lazy" alt="" />` : ''}
        <div class="update-info">
          <div class="update-title">${escapeHtml(vo.title)}</div>
          <div class="update-ep">${escapeHtml(vo.data?.text || vo.type?.shortname || '')}</div>
          <div class="update-dub">${vo.year || ''} ${active ? '• Открыто сейчас' : ''}</div>
        </div>
      `;
      if (!active && vo.anime_id) card.onclick = () => openAnime(vo.anime_id);
      list.appendChild(card);
    }
  }

  function setupMultiPlayer(anime, videos, resumeOpts) {
    if (!videos || !videos.length) {
      $('dubbingSelect').innerHTML = `<option value="">Нет доступных видео</option>`;
      $('playerPillsContainer').innerHTML = '';
      $('episodesGrid').innerHTML = '';
      $('playerPlaceholder').textContent = 'Для этого аниме пока не добавлены видеоплееры.';
      return;
    }

    const animeKey = String(anime.anime_id);
    const savedPref = state.session.animePreferences[animeKey] || {};
    const globalPrefPlayer = state.session.settings.preferredPlayer || '';

    const dubMap = new Map();
    for (const v of videos) {
      const dub = v.data?.dubbing || 'Оригинал / Не указано';
      if (!dubMap.has(dub)) dubMap.set(dub, new Set());
      dubMap.get(dub).add(String(v.number || '1'));
    }

    const dubList = Array.from(dubMap.entries())
      .map(([dub, epSet]) => ({
        dub,
        epCount: epSet.size,
        isSub: dub.toLowerCase().includes('субтит')
      }))
      .sort((a, b) => (a.isSub !== b.isSub ? (a.isSub ? 1 : -1) : b.epCount - a.epCount));

    const dubSelect = $('dubbingSelect');
    dubSelect.innerHTML = '';
    const dubGroup = document.createElement('optgroup');
    dubGroup.label = '🎙 Озвучки';
    const subGroup = document.createElement('optgroup');
    subGroup.label = '💬 Субтитры';

    for (const item of dubList) {
      const opt = document.createElement('option');
      opt.value = item.dub;
      opt.textContent = `${item.dub} (${item.epCount} эп.)`;
      if (item.isSub) subGroup.appendChild(opt);
      else dubGroup.appendChild(opt);
    }
    if (dubGroup.children.length) dubSelect.appendChild(dubGroup);
    if (subGroup.children.length) dubSelect.appendChild(subGroup);

    const desiredDub = resumeOpts?.dubbing || savedPref.dubbing || '';
    state.selectedDubbing = dubList.find((d) => d.dub === desiredDub)?.dub || dubList[0]?.dub || '';
    dubSelect.value = state.selectedDubbing;

    state.selectedPlayer = resumeOpts?.player || savedPref.player || globalPrefPlayer || '';
    state.selectedEpisode = String(resumeOpts?.episode || savedPref.episode || '1');

    const explicitResume =
      resumeOpts?.resumeTime ?? (savedPref.times && savedPref.times[state.selectedEpisode]) ?? 0;

    dubSelect.onchange = () => {
      state.selectedDubbing = dubSelect.value;
      refreshPlayersAndEpisodes(true, null, 'dubChange');
    };

    refreshPlayersAndEpisodes(false, explicitResume);
  }

  function getSafeEpisodeResumeSec(animeId, epNum, videoDuration = 0) {
    const key = String(animeId);
    const pref = state.session.animePreferences[key] || {};
    const watched = new Set(state.session.watchedEpisodes[key] || []);
    const savedT = Math.max(0, Math.floor(Number(pref.times?.[epNum] || 0)));
    const savedD = Math.max(0, Math.floor(Number(pref.durations?.[epNum] || videoDuration || 0)));

    if (savedT <= 3) return 0;
    // Never resume at the end / credits of a finished episode!
    if (savedD >= 120 && (savedT / savedD >= 0.70 || savedD - savedT <= 30)) {
      return 0;
    }
    if (!savedD && watched.has(String(epNum)) && savedT > 1100) {
      return 0;
    }
    return savedT;
  }

  function refreshPlayersAndEpisodes(keepLiveTime = false, overrideResumeSec = null, reason = '') {
    if (!state.currentAnime) return;
    const prevPlayer = state.selectedPlayer;
    const videos = state.currentVideos.filter(
      (v) => (v.data?.dubbing || 'Оригинал / Не указано') === state.selectedDubbing
    );

    const playerMap = new Map();
    for (const v of videos) {
      const p = v.data?.player || 'Плеер';
      if (!playerMap.has(p)) playerMap.set(p, new Set());
      playerMap.get(p).add(String(v.number || '1'));
    }

    const allPlayerMap = new Map();
    for (const v of state.currentVideos) {
      const p = v.data?.player || 'Плеер';
      if (!allPlayerMap.has(p)) allPlayerMap.set(p, new Map());
      const dub = v.data?.dubbing || 'Оригинал / Не указано';
      if (!allPlayerMap.get(p).has(dub)) allPlayerMap.get(p).set(dub, new Set());
      allPlayerMap.get(p).get(dub).add(String(v.number || '1'));
    }

    const players = Array.from(playerMap.entries()).map(([name, set]) => ({
      name,
      count: set.size
    }));

    if (!players.some((p) => p.name === state.selectedPlayer)) {
      const pref = state.session.settings.preferredPlayer;
      const kodikMatch = players.find((p) => p.name.toLowerCase().includes('kodik'));
      state.selectedPlayer =
        players.find((p) => p.name === pref)?.name ||
        kodikMatch?.name ||
        players[0]?.name ||
        '';
      if (reason === 'dubChange' && prevPlayer && state.selectedPlayer && state.selectedPlayer !== prevPlayer) {
        showToast(
          `Озвучка «${state.selectedDubbing}» доступна в «${state.selectedPlayer}» — плеер переключён`
        );
      }
    }

    const pillsWrap = $('playerPillsContainer');
    pillsWrap.innerHTML = '';
    for (const p of players) {
      const btn = document.createElement('button');
      btn.className = `btn-obsidian ${p.name === state.selectedPlayer ? 'active' : ''}`;
      btn.textContent = `${p.name} (${p.count})`;
      btn.onclick = () => {
        if (state.selectedPlayer === p.name) return;
        const carryTime = state.liveTime || 0;
        state.selectedPlayer = p.name;
        refreshPlayersAndEpisodes(true, carryTime, 'playerClick');
      };
      pillsWrap.appendChild(btn);
    }

    for (const [otherName, dubMapForPlayer] of allPlayerMap.entries()) {
      if (playerMap.has(otherName)) continue;
      let bestDub = '';
      let bestEpCount = -1;
      for (const [dubName, epSet] of dubMapForPlayer.entries()) {
        if (epSet.size > bestEpCount) {
          bestEpCount = epSet.size;
          bestDub = dubName;
        }
      }
      if (!bestDub) continue;
      const btn = document.createElement('button');
      btn.className = 'btn-obsidian other-dub-pill';
      btn.textContent = `${otherName} (${bestEpCount})`;
      btn.title = `В этом плеере доступна озвучка «${bestDub}» — нажмите для переключения`;
      btn.onclick = () => {
        const carryTime = state.liveTime || 0;
        state.selectedPlayer = otherName;
        state.selectedDubbing = bestDub;
        const dubSelect = $('dubbingSelect');
        if (dubSelect) dubSelect.value = bestDub;
        showToast(`Плеер «${otherName}»: переключено на озвучку «${bestDub}»`);
        refreshPlayersAndEpisodes(true, carryTime, 'playerSwitchDub');
      };
      pillsWrap.appendChild(btn);
    }

    const epVideos = videos
      .filter((v) => (v.data?.player || 'Плеер') === state.selectedPlayer)
      .sort((a, b) => Number(a.number) - Number(b.number));
    state.currentEpVideos = epVideos;

    let episodeWasForcedReset = false;
    if (!epVideos.some((v) => String(v.number) === String(state.selectedEpisode))) {
      state.selectedEpisode = epVideos[0] ? String(epVideos[0].number) : '1';
      episodeWasForcedReset = true;
    }

    const animeKey = String(state.currentAnime.anime_id);
    const savedPref = state.session.animePreferences[animeKey] || { times: {}, durations: {} };
    const watchedSet = new Set(state.session.watchedEpisodes[animeKey] || []);
    const checkedSet = new Set(state.session.checkedEpisodes?.[animeKey] || []);

    $('episodesTotalLabel').textContent = `(${epVideos.length})`;
    renderEpisodeButtons(epVideos, watchedSet, savedPref, checkedSet);
    syncHudEpisodeSelect(epVideos);

    const activeVideo =
      epVideos.find((v) => String(v.number) === String(state.selectedEpisode)) || epVideos[0];

    let targetResume = 0;
    if (episodeWasForcedReset) {
      targetResume = 0;
    } else if (overrideResumeSec !== null) {
      targetResume = overrideResumeSec;
    } else if (keepLiveTime) {
      targetResume = state.liveTime;
    } else {
      targetResume = getSafeEpisodeResumeSec(
        state.currentAnime.anime_id,
        state.selectedEpisode,
        activeVideo?.duration || 0
      );
    }

    loadVideoIntoStage(activeVideo, targetResume);
  }

  function renderEpisodeButtons(epVideos, watchedSet, savedPref, checkedSet = new Set()) {
    const grid = $('episodesGrid');
    const filterVal = $('episodeSearchInput').value.trim();
    grid.innerHTML = '';

    const filtered = filterVal
      ? epVideos.filter((v) => String(v.number).includes(filterVal))
      : epVideos;

    state.epRenderedCount = 0;

    const appendEpSlice = () => {
      if (state.epRenderedCount >= filtered.length) return;
      const chunk = filtered.slice(state.epRenderedCount, state.epRenderedCount + 120);
      state.epRenderedCount += chunk.length;

      const frag = document.createDocumentFragment();
      for (const v of chunk) {
        const epNum = String(v.number);
        const isCurrent = epNum === String(state.selectedEpisode);
        const isWatchedEp = isEpisodeDone70(epNum, savedPref, watchedSet);
        const isCheckedEp = checkedSet.has(epNum);
        const savedT = Number(savedPref.times?.[epNum] || 0);
        const savedD = Number(savedPref.durations?.[epNum] || v.duration || 0);
        const pct = isWatchedEp
          ? 100
          : savedT >= 3
            ? Math.max(6, Math.min(99, Math.round((savedT / (savedD > 0 ? savedD : 1440)) * 100)))
            : 0;

        const btn = document.createElement('button');
        btn.dataset.ep = epNum;
        btn.className = `ep-btn ${isCurrent ? 'active' : ''} ${isWatchedEp ? 'watched' : isCheckedEp ? 'ep-checked' : ''}`;
        btn.title = isWatchedEp
          ? `Серия ${epNum} — просмотрена`
          : savedT > 0
            ? `Серия ${epNum} — остановлено на ${formatTime(savedT)}`
            : `Серия ${epNum}`;
        btn.innerHTML = `
          ${escapeHtml(epNum)}
          ${pct > 0 ? `<div class="ep-progress-bar ${isWatchedEp ? 'ep-bar-done' : ''}"><span style="width:${pct}%"></span></div>` : ''}
        `;
        btn.onclick = () => switchToEpisodeNumber(epNum, false, true);
        frag.appendChild(btn);
      }
      grid.appendChild(frag);
    };

    appendEpSlice();

    // Auto-load remaining episodes when scrolling inside #episodesGrid (for 200-1100+ ep anime)
    grid.onscroll = () => {
      if (grid.scrollTop + grid.clientHeight >= grid.scrollHeight - 80) {
        appendEpSlice();
      }
    };

    $('episodeSearchInput').oninput = () => renderEpisodeButtons(epVideos, watchedSet, savedPref, checkedSet);

    const curIdx = epVideos.findIndex((x) => String(x.number) === String(state.selectedEpisode));
    $('prevEpBtn').disabled = curIdx <= 0;
    $('nextEpBtn').disabled = curIdx === -1 || curIdx >= epVideos.length - 1;
    $('prevEpBtn').onclick = () => goAdjacentEpisode(-1);
    $('nextEpBtn').onclick = () => goAdjacentEpisode(1);
    $('hudPrevEpBtn').onclick = () => goAdjacentEpisode(-1);
    $('hudNextEpBtn').onclick = () => goAdjacentEpisode(1);

    const markBtn = $('markEpWatchedBtn');
    const curWatched = watchedSet.has(String(state.selectedEpisode));
    markBtn.classList.toggle('watched-on', curWatched);
    markBtn.textContent = curWatched ? '✓ Просмотрено' : 'Отметить просмотренной';
    markBtn.onclick = async () => {
      const wasWatchedAnime = isWatched(state.currentAnime.anime_id);
      state.session = await api.toggleEpisodeWatched(
        state.currentAnime.anime_id,
        state.selectedEpisode,
        buildCurrentAnimeMeta(true)
      );
      refreshSessionHeaderOnly();
      if (!wasWatchedAnime && isWatched(state.currentAnime.anime_id)) {
        renderAnimeDetailHeader(state.currentAnime);
        showToast(`🎉 Все серии пройдены — «${state.currentAnime.title}» добавлено в «Просмотренные»!`);
      }
      refreshPlayersAndEpisodes(true, state.liveTime);
    };

    const markAllBtn = $('markAllEpsWatchedBtn');
    if (markAllBtn) {
      markAllBtn.onclick = async () => {
        state.session = await api.markAllEpisodesWatched({
          ...buildCurrentAnimeMeta(true),
          episodes: epVideos.map((v) => String(v.number))
        });
        refreshSessionHeaderOnly();
        renderAnimeDetailHeader(state.currentAnime);
        refreshPlayersAndEpisodes(true, state.liveTime);
        showToast(`✓ Все ${epVideos.length} серий отмечены — добавлено в «Просмотренные»!`);
      };
    }
  }

  function syncHudEpisodeSelect(epVideos) {
    const sel = $('hudEpisodeSelect');
    if (!sel) return;
    sel.innerHTML = '';
    const frag = document.createDocumentFragment();
    for (const v of epVideos || []) {
      const epStr = String(v.number);
      const opt = document.createElement('option');
      opt.value = epStr;
      opt.textContent = `Серия ${epStr}`;
      if (epStr === String(state.selectedEpisode)) opt.selected = true;
      frag.appendChild(opt);
    }
    sel.appendChild(frag);
    sel.onchange = () => {
      const chosenEp = sel.value;
      sel.blur();
      if (chosenEp && String(chosenEp) !== String(state.selectedEpisode)) {
        switchToEpisodeNumber(chosenEp, false, true);
      }
    };
  }

  async function switchToEpisodeNumber(epNum, startAtZero = false, explicitUserClick = false) {
    if (!state.currentAnime) return;
    // Immediately detach old player BEFORE changing selectedEpisode so old episode ticks never overwrite new episode!
    teardownPlayers();
    hideStageErrorOverlay();
    state.triedBalancerPlayers = new Set();
    state.liveTime = 0;
    state.liveDuration = 0;
    state.pendingResumeTime = 0;
    lastPersistedSec = -1;

    state.selectedEpisode = String(epNum);
    const switchToken = state.stageLoadId;

    const epObj = (state.currentEpVideos || []).find((v) => String(v.number) === String(epNum));
    const epSaved = startAtZero
      ? 0
      : getSafeEpisodeResumeSec(state.currentAnime.anime_id, epNum, epObj?.duration || 0);

    // Start loading the new episode immediately (preserving marathonActive & Custom Player!)
    refreshPlayersAndEpisodes(false, epSaved);

    if (explicitUserClick) {
      const wasW = isWatched(state.currentAnime.anime_id);
      api
        .recordEpisodeChecked(
          state.currentAnime.anime_id,
          state.selectedEpisode,
          buildCurrentAnimeMeta(true)
        )
        .then((updatedSession) => {
          state.session = updatedSession;
          refreshSessionHeaderOnly();
          if (!wasW && isWatched(state.currentAnime?.anime_id) && state.stageLoadId >= switchToken) {
            renderAnimeDetailHeader(state.currentAnime);
            showToast(`🎉 Все серии чекнуты — «${state.currentAnime.title}» в разделе «Просмотренные»!`);
          }
        })
        .catch(() => {});
    }
  }

  async function goAdjacentEpisode(delta, autoTriggered = false) {
    const epVideos = state.currentEpVideos || [];
    const curIdx = epVideos.findIndex((x) => String(x.number) === String(state.selectedEpisode));
    const nextIdx = curIdx + delta;
    if (curIdx === -1 || nextIdx < 0 || nextIdx >= epVideos.length) {
      if (autoTriggered) showToast('Это была последняя доступная серия!');
      return false;
    }

    const wasFs = state.stageFullscreen || document.fullscreenElement !== null;
    const nextEpNum = String(epVideos[nextIdx].number);
    showToast(`⏭ Переключение на Серию ${nextEpNum}...`);
    await switchToEpisodeNumber(nextEpNum, autoTriggered, !autoTriggered);
    if (wasFs && !state.stageFullscreen) {
      await setStageFullscreen(true);
    }
    return true;
  }

  /* ==================== SMOOTH SKIP OPENING ANIMATION & SEEK CONTROLLER ==================== */
  let skipAnimTimer = null;

  function playSmoothSkipOpeningAnimation(targetTimeLabel) {
    const overlay = $('skipAnimOverlay');
    const subLabel = $('skipAnimTargetLabel');
    if (!overlay) return;

    subLabel.textContent = targetTimeLabel;
    clearTimeout(skipAnimTimer);
    overlay.classList.add('active');

    skipAnimTimer = setTimeout(() => {
      overlay.classList.remove('active');
    }, 640);
  }

  function updateSkipButtonsUI() {
    const op = state.currentSkips?.opening;
    const mainBtn = $('skipOpeningBtn');
    const hudText = $('hudSkipOpText');
    const opBar = $('hudTimelineOp');

    if (op && op.end > op.start) {
      mainBtn.textContent = `⏭ Пропустить опенинг (${formatTime(op.start)} → ${formatTime(op.end)})`;
      hudText.textContent = `Опенинг (${formatTime(op.end)})`;

      if (state.liveDuration > 0) {
        const leftPct = Math.min(100, (op.start / state.liveDuration) * 100);
        const widthPct = Math.min(100 - leftPct, ((op.end - op.start) / state.liveDuration) * 100);
        opBar.style.left = `${leftPct}%`;
        opBar.style.width = `${widthPct}%`;
        opBar.classList.remove('hidden');
      }
    } else {
      mainBtn.textContent = `⏭ Пропустить опенинг (+1:25)`;
      hudText.textContent = `Опенинг +1:25`;
      opBar.classList.add('hidden');
    }
  }

  function syncLiveEpisodeButtonBar() {
    const grid = $('episodesGrid');
    if (!grid || !state.currentAnime) return;
    const ep = String(state.selectedEpisode);
    const btn = Array.from(grid.querySelectorAll('.ep-btn')).find((b) => b.dataset.ep === ep);
    if (!btn) return;
    const denom = state.liveDuration > 0 ? state.liveDuration : 1440;
    const isDone =
      (state.session.watchedEpisodes?.[String(state.currentAnime.anime_id)] || []).includes(ep) ||
      (denom >= 120 && state.liveTime / denom >= 0.70);
    const pct = isDone
      ? 100
      : state.liveTime >= 3
        ? Math.max(6, Math.min(99, Math.round((state.liveTime / denom) * 100)))
        : 0;
    if (pct <= 0) return;

    let bar = btn.querySelector('.ep-progress-bar');
    if (!bar) {
      bar = document.createElement('div');
      bar.className = 'ep-progress-bar';
      bar.innerHTML = '<span style="width:0%"></span>';
      btn.appendChild(bar);
    }
    bar.classList.toggle('ep-bar-done', isDone);
    const fill = bar.querySelector('span');
    if (fill) fill.style.width = `${pct}%`;
    if (isDone) btn.classList.add('watched');
  }

  async function triggerSkipOpening(isAuto = false) {
    state.expectedZeroStart = false;
    const op = state.currentSkips?.opening;
    const v = $('nativeVideoEl');
    const curNow = state.useDirectStream
      ? Number(v?.currentTime || state.liveTime || 0)
      : Number(state.liveTime || 0);

    if (op && op.end > Math.max(op.start + 3, curNow + 2)) {
      playSmoothSkipOpeningAnimation(
        `${isAuto ? 'Автопропуск' : 'Переход'} • ${formatTime(op.start)} → ${formatTime(op.end)}`
      );
      await new Promise((r) => setTimeout(r, 80));
      await seekPlayerTo(op.end);
      return;
    }

    if (!isAuto) {
      if (state.useDirectStream) {
        const dur = Number(v?.duration || state.liveDuration || 0);
        const target = dur > 10 ? Math.min(curNow + 85, Math.max(0, dur - 2)) : curNow + 85;
        playSmoothSkipOpeningAnimation(`${formatTime(curNow)} → ${formatTime(target)} (+1:25)`);
        await new Promise((r) => setTimeout(r, 80));
        await seekPlayerTo(target);
      } else {
        const targetAbs = curNow > 2 ? curNow + 85 : null;
        playSmoothSkipOpeningAnimation('Перемотка заставки +1:25');
        await new Promise((r) => setTimeout(r, 80));
        const res = await api.playerCommand(
          targetAbs ? { cmd: 'seek', seconds: Math.floor(targetAbs) } : { cmd: 'seek', deltaSeconds: 85 }
        );
        const nextSec = Math.floor(res?.currentTime ?? (curNow + 85));
        if (!res?.ok) {
          const iframe = $('animePlayerIframe');
          if (iframe && iframe.contentWindow) {
            try {
              iframe.contentWindow.postMessage(
                JSON.stringify({ key: 'kodik_player_api', value: { method: 'seek', seconds: nextSec } }),
                '*'
              );
              iframe.contentWindow.postMessage(JSON.stringify({ api: 'seek', set: nextSec }), '*');
            } catch (_) {}
          }
        }
        state.liveTime = nextSec;
        updateSessionBarText();
      }
    }
  }

  async function seekPlayerTo(seconds) {
    state.expectedZeroStart = false;
    let sec = Math.max(0, Math.floor(Number(seconds) || 0));

    if (state.useDirectStream) {
      const v = $('nativeVideoEl');
      if (v) {
        if (v.duration && Number.isFinite(v.duration) && v.duration > 4) {
          sec = Math.min(sec, Math.max(0, Math.floor(v.duration) - 2));
        }
        state.liveTime = sec;
        updateSessionBarText();
        updateNativeHudProgress();
        if (v.readyState >= 1) {
          state.pendingNativeSeek = null;
          try {
            v.currentTime = sec;
            if (state.hlsInstance && typeof state.hlsInstance.startLoad === 'function') {
              state.hlsInstance.startLoad(sec);
            }
            v.play().catch(() => {});
          } catch (_) {}
        } else {
          state.pendingNativeSeek = sec;
        }
      }
      return;
    }

    state.liveTime = sec;
    updateSessionBarText();
    const ack = await api.playerCommand({ cmd: 'seek', seconds: sec });
    if (!ack?.ok) {
      const iframe = $('animePlayerIframe');
      if (iframe && iframe.contentWindow) {
        try {
          iframe.contentWindow.postMessage(
            JSON.stringify({ key: 'kodik_player_api', value: { method: 'seek', seconds: sec } }),
            '*'
          );
          iframe.contentWindow.postMessage(JSON.stringify({ api: 'seek', set: sec }), '*');
        } catch (_) {}
      }
    }
  }

  function handlePlaybackTick(curSec, durSec, isEnded = false) {
    if (durSec > 25) state.liveDuration = Math.floor(durSec);
    state.liveTime = Math.floor(curSec);

    updateSessionBarText();
    updateNativeHudProgress();
    const nowTs = performance.now();
    if (nowTs - (state._lastEpBarSyncTs || 0) > 2000) {
      state._lastEpBarSyncTs = nowTs;
      syncLiveEpisodeButtonBar();
    }
    persistCurrentPlayback(true);

    const op = state.currentSkips?.opening;
    const ed = state.currentSkips?.ending;
    const inOpeningWindow =
      op && state.liveTime >= op.start && state.liveTime < Math.max(op.start + 4, op.end - 3);

    $('stageFloatingSkipBtn').classList.toggle('hidden', !inOpeningWindow);

    if (
      (state.session.settings.autoSkipOpening || state.marathonActive) &&
      !state.autoSkippedThisEp &&
      inOpeningWindow
    ) {
      state.autoSkippedThisEp = true;
      triggerSkipOpening(true);
      return;
    }

    if (
      state.session.settings.autoSkipEnding &&
      state.session.settings.autoNextEpisode &&
      !state.autoAdvancingLock &&
      ed &&
      ed.start > 300 &&
      state.liveTime >= ed.start &&
      state.liveTime < ed.end
    ) {
      state.autoAdvancingLock = true;
      goAdjacentEpisode(1, true);
      return;
    }

    const nearEnd = state.liveDuration > 180 && state.liveTime >= state.liveDuration - 2;
    if (
      (isEnded || nearEnd) &&
      (state.session.settings.autoNextEpisode || state.marathonActive) &&
      !state.autoAdvancingLock
    ) {
      state.autoAdvancingLock = true;
      goAdjacentEpisode(1, true);
    }
  }

  /* ==================== STAGE LOADER ==================== */
  async function loadVideoIntoStage(videoObj, resumeSec = 0) {
    teardownPlayers();
    hideStageErrorOverlay();
    const myLoadId = state.stageLoadId;
    state.stageLoadedAt = performance.now();
    state.triedStreamUrls = new Set();

    const rawDur = Number(videoObj?.duration || 0);
    let safeStart = Math.max(0, Math.floor(Number(resumeSec) || 0));
    if (rawDur >= 120 && (safeStart / rawDur >= 0.70 || rawDur - safeStart <= 30)) {
      safeStart = 0;
    }

    state.currentVideoObj = videoObj;
    state.liveTime = safeStart;
    state.liveDuration = rawDur;
    state.pendingResumeTime = safeStart > 3 ? safeStart : 0;
    state.pendingNativeSeek = null;
    state.expectedZeroStart = safeStart <= 3;
    state.autoSkippedThisEp = false;
    state.autoAdvancingLock = false;
    state.currentSkips = { opening: null, ending: null, source: 'fallback' };
    lastPersistedSec = -1;

    $('currentEpPill').textContent = `Серия ${state.selectedEpisode}`;
    $('stageEscEpLabel').textContent = `${state.currentAnime?.title || ''} • Серия ${state.selectedEpisode}`;
    $('hudEpTitle').textContent = `${state.currentAnime?.title || ''} — Серия ${state.selectedEpisode}`;
    if ($('hudEpisodeSelect')) $('hudEpisodeSelect').value = String(state.selectedEpisode);
    $('hudTimelineFill').style.width = '0%';
    $('hudTimeText').textContent = `${formatTime(safeStart)} / ${rawDur > 0 ? formatTime(rawDur) : '00:00'}`;
    $('stageFloatingSkipBtn').classList.add('hidden');

    // Wake HUD so custom pause/play controls are immediately visible after any manual or auto episode switch
    $('nativePlayerWrap')?.classList.remove('hud-idle');
    syncMarathonUI();
    updateSkipButtonsUI();
    syncAiUnderPlayerUI();
    syncStageEscapeToolbarVisibility(true);

    if (state.currentAnime && videoObj) {
      api
        .resolveSkips({
          animeId: state.currentAnime.anime_id,
          malId:
            state.currentAnime.remote_ids?.myanimelist_id ||
            state.currentAnime.remote_ids?.shikimori_id ||
            0,
          episode: state.selectedEpisode,
          videoObj,
          allVideos: state.currentVideos
        })
        .then((skips) => {
          if (state.stageLoadId === myLoadId && state.currentVideoObj === videoObj && skips) {
            state.currentSkips = mergeEpisodeSkips(state.currentSkips, skips);
            updateSkipButtonsUI();
          }
        })
        .catch(() => {});
    }

    if (!videoObj || !videoObj.iframe_url) {
      $('nativePlayerWrap').classList.add('hidden');
      $('animePlayerIframe').classList.add('hidden');
      showStageErrorOverlay('Для этой серии не найден источник видеопотока в выбранной озвучке.');
      return;
    }

    if (shouldUseDirectStream()) {
      const ok = await tryLoadDirectStreamStage(videoObj, state.pendingResumeTime, myLoadId);
      if (state.stageLoadId !== myLoadId) return;
      if (ok) {
        syncStageEscapeToolbarVisibility();
        await persistCurrentPlayback(false);
        return;
      }
      // Keep state.aiEnabled and state.marathonActive intact so subsequent episodes keep user preference!
      gpuEngine.stop();
      const playerLabel = videoObj.data?.player || 'выбранный плеер';
      showToast(`Для «${playerLabel}» открыт встроенный веб-плеер`);
    }

    if (state.stageLoadId !== myLoadId) return;
    state.useDirectStream = false;
    $('nativePlayerWrap').classList.add('hidden');
    $('playerPlaceholder').classList.add('hidden');

    const iframe = $('animePlayerIframe');
    iframe.classList.remove('hidden');
    syncStageEscapeToolbarVisibility(true);

    // Explicitly pass start_from=0 when starting a new episode so Kodik's internal localStorage never jumps to the end!
    let src = videoObj.iframe_url;
    try {
      const u = new URL(src);
      if (u.hostname.includes('kodik')) {
        u.searchParams.set('start_from', String(state.pendingResumeTime));
      }
      src = u.toString();
    } catch (_) {}

    iframe.src = src;
    updateSessionBarText();
    await persistCurrentPlayback(false);

    const target = state.pendingResumeTime;
    iframe.onload = () => {
      if (state.stageLoadId !== myLoadId) return;
      if (target > 3) {
        setTimeout(() => {
          if (state.stageLoadId === myLoadId) {
            state.pendingResumeTime = 0;
            seekPlayerTo(target);
          }
        }, 1200);
      }
    };
  }

  function populateHudQualitySelect(streamInfo) {
    const qSelect = $('hudQualitySelect');
    if (!qSelect) return;
    qSelect.innerHTML = '';
    const qEntries = Object.entries(streamInfo?.qualities || {}).sort(
      (a, b) => (parseInt(b[0], 10) || 0) - (parseInt(a[0], 10) || 0)
    );
    for (const [qLabel, qUrl] of qEntries) {
      const opt = document.createElement('option');
      opt.value = qUrl;
      opt.textContent = qLabel === 'auto' ? 'Авто HD' : `${qLabel}p`;
      if (qUrl === (streamInfo?.chosenUrl || streamInfo?.bestUrl)) opt.selected = true;
      qSelect.appendChild(opt);
    }
    qSelect.onchange = () => {
      const carry = $('nativeVideoEl').currentTime || state.liveTime || 0;
      qSelect.blur();
      attachStreamUrlToNativeVideo(qSelect.value, carry, state.stageLoadId);
    };
  }

  async function tryLoadDirectStreamStage(videoObj, resumeSec, expectedLoadId) {
    $('animePlayerIframe').classList.add('hidden');
    $('nativePlayerWrap').classList.add('hidden');
    $('playerPlaceholder').classList.remove('hidden');
    $('playerPlaceholder').textContent = 'Подключение прямого потока...';
    syncStageEscapeToolbarVisibility(true);

    try {
      const streamInfo = await api.resolveStream({
        videoObj,
        allVideos: state.currentVideos,
        preferredQuality: 'best'
      });
      if (expectedLoadId !== undefined && state.stageLoadId !== expectedLoadId) return false;
      if (!streamInfo || !streamInfo.bestUrl) return false;

      state.currentStreamInfo = streamInfo;
      state.useDirectStream = true;

      if (streamInfo.usedFallbackBalancer) {
        showToast(
          `⚡ Основной поток серии был недоступен — подключен резервный поток${streamInfo.fallbackDubbing ? ` (${streamInfo.fallbackDubbing})` : ''}`
        );
      }

      if (streamInfo.skips) {
        state.currentSkips = mergeEpisodeSkips(state.currentSkips, streamInfo.skips);
        updateSkipButtonsUI();
      }

      populateHudQualitySelect(streamInfo);

      $('playerPlaceholder').classList.add('hidden');
      $('nativePlayerWrap').classList.remove('hidden');
      revealNativeHud(2400);
      syncMarathonUI();
      syncStageEscapeToolbarVisibility();

      await attachStreamUrlToNativeVideo(
        streamInfo.chosenUrl || streamInfo.bestUrl,
        resumeSec,
        expectedLoadId ?? state.stageLoadId
      );
      return true;
    } catch (_) {
      return false;
    }
  }

  async function handleDirectStreamFatalFailure(failedUrl, startSec, activeLoadId, errDetail) {
    if (state.stageLoadId !== activeLoadId) return;
    state.triedStreamUrls.add(failedUrl);

    // 1. Try alternate quality URL from current streamInfo if available
    const allQ = Object.values(state.currentStreamInfo?.qualities || {});
    const altQualityUrl = allQ.find((u) => u && !state.triedStreamUrls.has(u));
    if (altQualityUrl) {
      const qSel = $('hudQualitySelect');
      if (qSel) qSel.value = altQualityUrl;
      showToast('⚡ Переключение на резервное качество потока...');
      await attachStreamUrlToNativeVideo(altQualityUrl, startSec, activeLoadId);
      return;
    }

    // 2. Try resolving stream from an alternate balancer for the same episode (excluding broken sourceIframeUrl)
    const brokenIframe = state.currentStreamInfo?.sourceIframeUrl;
    if (brokenIframe && !state.triedStreamUrls.has(`iframe::${brokenIframe}`)) {
      state.triedStreamUrls.add(`iframe::${brokenIframe}`);
      try {
        const backupStream = await api.resolveStream({
          videoObj: state.currentVideoObj,
          allVideos: state.currentVideos,
          preferredQuality: '720',
          excludeUrls: [brokenIframe]
        });
        if (state.stageLoadId !== activeLoadId) return;
        if (backupStream && backupStream.bestUrl && !state.triedStreamUrls.has(backupStream.bestUrl)) {
          state.currentStreamInfo = backupStream;
          if (backupStream.skips) {
            state.currentSkips = mergeEpisodeSkips(state.currentSkips, backupStream.skips);
            updateSkipButtonsUI();
          }
          populateHudQualitySelect(backupStream);
          showToast('⚡ Переключено на резервный сервер видеопотока');
          await attachStreamUrlToNativeVideo(backupStream.chosenUrl || backupStream.bestUrl, startSec, activeLoadId);
          return;
        }
      } catch (_) {}
    }

    // 3. All streams for this episode failed -> show non-blocking recovery overlay (Esc & controls active!)
    if (state.stageLoadId !== activeLoadId) return;
    showStageErrorOverlay(
      errDetail || 'Сервер балансера вернул ошибку при загрузке видеопотока этой серии.'
    );
  }

  async function attachStreamUrlToNativeVideo(streamUrl, startSec = 0, expectedLoadId = state.stageLoadId) {
    clearTimeout(state.streamBootTimer);
    gpuEngine.stop();
    if (state.hlsInstance) {
      try {
        state.hlsInstance.destroy();
      } catch (_) {}
      state.hlsInstance = null;
    }

    const video = $('nativeVideoEl');
    $('hudCenterPauseBtn')?.classList.add('hidden');
    const cleanStart = Math.max(0, Math.floor(Number(startSec) || 0));
    let streamBooted = false;

    const markBooted = () => {
      streamBooted = true;
      clearTimeout(state.streamBootTimer);
      if (state.stageErrorVisible) hideStageErrorOverlay();
    };

    // Startup watchdog: never allow a dead stream manifest to hang the player forever
    state.streamBootTimer = setTimeout(() => {
      if (!streamBooted && state.stageLoadId === expectedLoadId && state.useDirectStream) {
        handleDirectStreamFatalFailure(
          streamUrl,
          cleanStart,
          expectedLoadId,
          'Превышено время ожидания ответа от видеосервера на этой серии.'
        );
      }
    }, 9500);

    const applyStartAndPlay = () => {
      if (state.stageLoadId !== expectedLoadId) return;
      markBooted();
      try {
        if (state.pendingNativeSeek !== null) {
          if (video.readyState >= 1) {
            const ps = state.pendingNativeSeek;
            state.pendingNativeSeek = null;
            video.currentTime = ps;
            if (state.hlsInstance && typeof state.hlsInstance.startLoad === 'function') {
              state.hlsInstance.startLoad(ps);
            }
          }
        } else if (cleanStart > 3 && (!video.duration || cleanStart < video.duration - 15)) {
          video.currentTime = cleanStart;
        } else {
          video.currentTime = 0;
        }
      } catch (_) {}
      video.play().catch(() => {});
      updateNativeHudProgress();
      revealNativeHud(2400);
      refreshActiveGpuPipeline();
    };

    if (streamUrl.includes('.m3u8')) {
      await gpuEngine.ensureHlsLoaded();
      if (state.stageLoadId !== expectedLoadId) return;
    }

    if (streamUrl.includes('.m3u8') && window.Hls && window.Hls.isSupported()) {
      const hls = new window.Hls({
        maxBufferLength: 18,
        maxMaxBufferLength: 36,
        maxBufferSize: 24 * 1024 * 1024,
        backBufferLength: 12,
        enableWorker: true,
        startPosition: cleanStart > 3 ? cleanStart : 0
      });
      state.hlsInstance = hls;
      hls.loadSource(streamUrl);
      hls.attachMedia(video);
      hls.once(window.Hls.Events.MANIFEST_PARSED, applyStartAndPlay);
      hls.on(window.Hls.Events.ERROR, (_ev, data) => {
        if (state.hlsInstance !== hls || state.stageLoadId !== expectedLoadId) return;
        if (!data || !data.fatal) return;
        if (data.type === window.Hls.ErrorTypes.MEDIA_ERROR && !hls._triedMediaRecover) {
          hls._triedMediaRecover = true;
          try {
            hls.recoverMediaError();
            return;
          } catch (_) {}
        }
        const carry = Number(video.currentTime) || state.liveTime || cleanStart;
        handleDirectStreamFatalFailure(
          streamUrl,
          carry,
          expectedLoadId,
          `Ошибка потока HLS (${data.details || 'источник недоступен'}).`
        );
      });
    } else {
      video.src = streamUrl;
      video.onloadedmetadata = () => {
        video.onloadedmetadata = null;
        applyStartAndPlay();
      };
      video.onerror = () => {
        if (state.stageLoadId !== expectedLoadId || state.hlsInstance || !video.getAttribute('src')) return;
        const carry = Number(video.currentTime) || state.liveTime || cleanStart;
        handleDirectStreamFatalFailure(
          streamUrl,
          carry,
          expectedLoadId,
          'Не удалось загрузить прямой MP4 видеофайл этой серии.'
        );
      };
    }
  }

  async function refreshActiveGpuPipeline() {
    gpuEngine.stop();

    const upscaleMode = getEffectiveUpscaleMode();
    const video = $('nativeVideoEl');
    let canvas = $('gpuRenderCanvas');

    if (!state.useDirectStream || !state.aiEnabled || upscaleMode === 'off') {
      canvas.classList.add('hidden');
      video.classList.remove('gpu-hidden');
      $('gpuLiveFpsBadge').classList.add('hidden');
      $('hudGpuBadge').classList.add('hidden');
      return;
    }

    const supported = await ensureGpuHardwareProbed();
    syncAiUnderPlayerUI();
    if (!supported) {
      showToast('WebGPU недоступен на этой видеокарте');
      state.aiEnabled = false;
      api.updateSettings({ aiEnabled: false }).catch(() => {});
      syncAiUnderPlayerUI();
      return;
    }

    const freshCanvas = canvas.cloneNode(false);
    canvas.replaceWith(freshCanvas);
    canvas = freshCanvas;

    try {
      const res = await gpuEngine.start({
        video,
        canvas,
        upscaleMode,
        onStats: ({ outH, modeLabel, paused }) => {
          const badge = $('gpuLiveFpsBadge');
          const hudBadge = $('hudGpuBadge');
          if (paused) {
            badge.classList.remove('hidden');
            badge.textContent = 'Пауза • 0% GPU';
            hudBadge.classList.add('hidden');
          } else {
            badge.classList.remove('hidden');
            badge.textContent = `⚡ ${outH}p • ${modeLabel}`;
            hudBadge.classList.remove('hidden');
            hudBadge.textContent = `⚡ ${modeLabel} (${outH}p)`;
          }
        }
      });

      if (res && res.active) {
        canvas.classList.remove('hidden');
        video.classList.add('gpu-hidden');
      }
    } catch (err) {
      canvas.classList.add('hidden');
      video.classList.remove('gpu-hidden');
      showToast(`ИИ-апскейл: ${err.message}`);
    }
  }

  function updateNativeHudProgress() {
    if (!state.useDirectStream) return;
    const v = $('nativeVideoEl');
    const cur = Number(v.currentTime) || state.liveTime || 0;
    const dur = Number(v.duration) || state.liveDuration || 0;
    const pct = dur > 0 ? Math.min(100, (cur / dur) * 100) : 0;
    $('hudTimelineFill').style.width = `${pct}%`;
    $('hudTimeText').textContent = `${formatTime(cur)} / ${formatTime(dur)}`;
    $('hudPlaySvg').classList.toggle('hidden', !v.paused);
    $('hudPauseSvg').classList.toggle('hidden', v.paused);

    const centerPause = $('hudCenterPauseBtn');
    if (centerPause) {
      const showPausePill = v.paused && v.readyState >= 1 && !state.stageErrorVisible;
      centerPause.classList.toggle('hidden', !showPausePill);
    }
    if (v.paused) {
      $('nativePlayerWrap')?.classList.remove('hud-idle');
    }
  }

  function syncMuteIcons() {
    const v = $('nativeVideoEl');
    const isMuted = v.muted || v.volume === 0;
    $('hudVolOnSvg').classList.toggle('hidden', isMuted);
    $('hudVolOffSvg').classList.toggle('hidden', !isMuted);
  }

  function updateSessionBarText() {
    const t = formatTime(state.liveTime);
    const d = state.liveDuration > 0 ? ` / ${formatTime(state.liveDuration)}` : '';
    const modeTag = state.useDirectStream ? 'Прямой поток' : state.selectedPlayer || 'Плеер';
    $('sessionStatusLabel').textContent = `Сессия сохранена: Серия ${state.selectedEpisode} • ${t}${d} (${modeTag})`;
  }

  let lastPersistedSec = -1;
  async function persistCurrentPlayback(fromPlaybackTick = true) {
    if (!state.currentAnime) return;
    if (fromPlaybackTick && Math.abs(state.liveTime - lastPersistedSec) < 4) return;

    const snapshotLoadId = state.stageLoadId;
    const snapshotEpisode = state.selectedEpisode;
    const snapshotVideoId = state.currentVideoObj?.video_id || null;
    const snapshotIframeUrl = state.currentVideoObj?.iframe_url || '';
    const snapshotTime = state.liveTime;
    const snapshotDuration = state.liveDuration;
    lastPersistedSec = snapshotTime;

    const wasWatchedBefore = isWatched(state.currentAnime.anime_id);
    const updated = await api.updateProgress({
      animeId: state.currentAnime.anime_id,
      animeUrl: state.currentAnime.anime_url || '',
      title: state.currentAnime.title,
      poster: getPoster(state.currentAnime),
      year: state.currentAnime.year,
      type: state.currentAnime.type?.shortname || '',
      rating: getRating(state.currentAnime) || null,
      status: state.currentAnime.anime_status?.alias || '',
      totalEpisodes: state.currentAnime.episodes?.count || 0,
      airedEpisodes: state.currentAnime.episodes?.aired || 0,
      availableEpisodes: (state.currentEpVideos || []).map((v) => String(v.number)),
      episode: snapshotEpisode,
      videoId: snapshotVideoId,
      dubbing: state.selectedDubbing,
      player: state.selectedPlayer,
      iframeUrl: snapshotIframeUrl,
      currentTime: snapshotTime,
      duration: snapshotDuration,
      fromPlayback: true
    });

    if (snapshotLoadId !== state.stageLoadId) return;
    state.session = updated;
    refreshSessionHeaderOnly();
    if (!wasWatchedBefore && isWatched(state.currentAnime.anime_id)) {
      renderAnimeDetailHeader(state.currentAnime);
      renderStackViews();
      showToast(`🎉 Все серии просмотрены — «${state.currentAnime.title}» убрано из стопки в «Просмотренные»!`);
    }
  }

  /* ==================== WHOLE-ANIME BATCH DOWNLOADER UI ==================== */
  function openDownloadModal() {
    if (!state.currentAnime || !state.currentVideos.length) {
      showToast('Дождитесь загрузки списка серий для скачивания');
      return;
    }

    $('dlModalTitle').textContent = `⬇ Скачать аниме: ${state.currentAnime.title}`;
    $('dlFolderInput').value = state.session.settings.lastDownloadDir || '';

    const dubMap = new Map();
    for (const v of state.currentVideos) {
      const dub = v.data?.dubbing || 'Оригинал';
      if (!dubMap.has(dub)) dubMap.set(dub, []);
      dubMap.get(dub).push(v);
    }

    const sel = $('dlDubbingSelect');
    sel.innerHTML = '';
    for (const [dub, list] of dubMap.entries()) {
      const uniqueEps = new Set(list.map((x) => String(x.number)));
      const opt = document.createElement('option');
      opt.value = dub;
      opt.textContent = `${dub} (${uniqueEps.size} серий)`;
      if (dub === state.selectedDubbing) opt.selected = true;
      sel.appendChild(opt);
    }

    const syncEpRange = () => {
      const chosenDub = sel.value;
      const matching = state.currentVideos.filter(
        (v) => (v.data?.dubbing || 'Оригинал') === chosenDub
      );
      const nums = Array.from(
        new Set(matching.map((v) => Number(v.number)).filter((n) => !Number.isNaN(n)))
      ).sort((a, b) => a - b);
      $('dlEpFrom').value = nums[0] || 1;
      $('dlEpTo').value = nums[nums.length - 1] || 1;
    };

    sel.onchange = syncEpRange;
    syncEpRange();
    $('downloadAnimeModal').classList.remove('hidden');
  }

  function renderDownloadsView() {
    const jobs = state.downloadJobs || [];
    const activeCount = jobs.filter((j) => j.status === 'running').length;
    const badge = $('navDownloadsBadge');
    badge.textContent = String(activeCount);
    badge.classList.toggle('hidden', activeCount === 0);

    const container = $('downloadsListContainer');
    if (!container) return;
    container.innerHTML = '';

    if (!jobs.length) {
      container.innerHTML = `<div class="empty-box">Активных загрузок пока нет.<br/>Откройте любое аниме и нажмите <b>«⬇ Скачать всё аниме»</b>, чтобы сохранить сезон целиком в выбранную вами папку!</div>`;
      return;
    }

    for (const j of jobs) {
      const statusLabels = {
        running: `Скачивается Серия ${j.currentEpisode} (${j.currentEpisodePercent}%) • Готово серий: ${j.completedEpisodes}/${j.totalEpisodes}`,
        completed: `✓ Все серии успешно скачаны (${j.totalEpisodes} эп.)`,
        cancelled: '✕ Загрузка отменена',
        error: `Ошибка: ${j.error || 'не удалось скачать поток'}`
      };

      const card = document.createElement('div');
      card.className = 'dl-job-card';
      card.innerHTML = `
        ${j.poster ? `<img src="${escapeHtml(j.poster)}" loading="lazy" alt="" />` : ''}
        <div class="dl-job-body">
          <div class="dl-job-top">
            <div class="dl-job-title">${escapeHtml(j.title)}</div>
            <span class="current-ep-pill">${j.overallPercent}%</span>
          </div>
          <div class="dl-job-meta">${escapeHtml(j.dubbing)} • ${escapeHtml(statusLabels[j.status] || j.status)}</div>
          <div class="stack-progress-track">
            <div class="stack-progress-fill" style="width:${j.overallPercent}%"></div>
          </div>
          <div class="dl-job-actions">
            <button class="btn-obsidian open-dir-btn">📂 Открыть папку с сериями</button>
            ${j.status === 'running' ? `<button class="btn-obsidian btn-danger-subtle cancel-dl-btn">✕ Отменить</button>` : ''}
          </div>
        </div>
      `;
      card.querySelector('.open-dir-btn').onclick = () => api.openPathInExplorer(j.outputDir);
      const cancelBtn = card.querySelector('.cancel-dl-btn');
      if (cancelBtn) cancelBtn.onclick = () => api.cancelDownload(j.id);
      container.appendChild(card);
    }
  }

  /* ==================== IFRAME POSTMESSAGE LISTENER ==================== */
  window.addEventListener('message', (event) => {
    let data = event.data;
    if (typeof data === 'string') {
      try {
        data = JSON.parse(data);
      } catch (_) {
        return;
      }
    }
    if (!data || typeof data !== 'object') return;

    if (data.__yummyBridgeKey === 'Escape') {
      handleGlobalEscapeKey();
      return;
    }
    if (data.__yummyBridgeKey === 'F11') {
      handleGlobalF11Key();
      return;
    }

    if (state.currentView !== 'anime' || !state.currentAnime || state.useDirectStream) return;

    if (data.__yummyBridgeError) {
      showStageErrorOverlay(`Плеер сообщил об ошибке: ${data.reason || 'видео недоступно'}.`);
      return;
    }

    let newTime = null;
    let newDur = null;
    let ended = false;

    if (data.__yummyBridge) {
      newTime = Number(data.currentTime);
      newDur = Number(data.duration);
      ended = Boolean(data.ended);
    } else if (data.key === 'kodik_player_time_update') {
      newTime = Number(data.value);
    } else if (data.key === 'kodik_player_duration_update') {
      newDur = Number(data.value);
    } else if (data.event === 'time' && typeof data.time === 'number') {
      newTime = Number(data.time);
      if (data.duration) newDur = Number(data.duration);
    }

    if (newDur !== null && !Number.isNaN(newDur) && newDur > 25) {
      state.liveDuration = Math.floor(newDur);
    }
    if (newTime !== null && !Number.isNaN(newTime) && newTime >= 0) {
      const sinceLoadMs = performance.now() - (state.stageLoadedAt || 0);
      // Guard: if a freshly switched episode expected to start at 0:00 emits a late/internal jump to >45s in first 4.5s, force back to 0:00!
      if (state.expectedZeroStart && sinceLoadMs < 4500 && newTime > 45) {
        state.expectedZeroStart = false;
        seekPlayerTo(0);
        return;
      }
      if (sinceLoadMs > 4500 || (newTime >= 1 && newTime <= 30)) {
        state.expectedZeroStart = false;
      }

      if (state.pendingResumeTime > 5 && newTime < 4) {
        const target = state.pendingResumeTime;
        state.pendingResumeTime = 0;
        seekPlayerTo(target);
        return;
      }
      if (newTime > 5) state.pendingResumeTime = 0;
      handlePlaybackTick(newTime, state.liveDuration, ended);
    }
  });

  /* ==================== WATCHED ANIME COLLECTION & SMART BACKGROUND IMPORTER ==================== */
  function estimateParsedTitlesCount(raw) {
    if (!raw || !raw.trim()) return 0;
    const pre = raw.replace(/\s+(?=(?:[#№]?\d{1,3}[.)]\s+[А-ЯЁA-Z]))/gu, '\n');
    const parts = pre
      .split(/[\n\r;|•,\t]+/)
      .map((s) => s.trim())
      .filter((s) => s.length >= 2 && /[\p{L}\p{N}]/u.test(s));
    return parts.length;
  }

  function createWatchedCardElement(item) {
    const card = document.createElement('div');
    card.className = 'anime-card card-enter';
    const subParts = [
      item.year ? `${item.year} г.` : '',
      item.type || '',
      item.totalEpisodes ? `${item.totalEpisodes} эп.` : ''
    ].filter(Boolean);

    const sourceNote = item.matchedQuery
      ? `<div class="watched-typo-note" title="Найдено с исправлением опечатки по запросу: ${escapeHtml(item.matchedQuery)}">🪄 по запросу: «${escapeHtml(item.matchedQuery)}»</div>`
      : item.source === 'auto'
        ? `<div class="watched-source-note">✓ Все серии пройдены в приложении</div>`
        : item.source === 'import'
          ? `<div class="watched-source-note">📥 Добавлено фоновым поиском</div>`
          : `<div class="watched-source-note">✓ Отмечено просмотренным</div>`;

    card.innerHTML = `
      <div class="card-poster-wrap">
        ${item.poster ? `<img src="${escapeHtml(item.poster)}" loading="lazy" decoding="async" alt="${escapeHtml(item.title)}" />` : ''}
        ${item.rating ? `<div class="card-rating-badge">★ ${escapeHtml(item.rating)}</div>` : ''}
        <div class="card-watched-pill">✓ Просмотрено</div>
        <button class="card-stack-quick remove-watched-btn" title="Убрать из просмотренных">✕</button>
      </div>
      <div class="card-body">
        <div class="card-title">${escapeHtml(item.title)}</div>
        <div class="card-sub">${escapeHtml(subParts.join(' • '))}</div>
        ${sourceNote}
      </div>
    `;

    card.querySelector('.remove-watched-btn').addEventListener('click', async (e) => {
      e.stopPropagation();
      state.session = await api.removeWatchedAnime(item.animeId);
      refreshSessionHeaderOnly();
      renderWatchedView(true);
      showToast(`Удалено из просмотренных: ${item.title}`);
    });

    card.addEventListener('click', () => openAnime(item.animeId));
    return card;
  }

  function syncWatchedMatcherBanner(st) {
    if (st) state.watchedMatcherStatus = st;
    const cur = state.watchedMatcherStatus || {};
    const banner = $('watchedBgStatusBanner');
    if (!banner) return;

    if (!cur.running) {
      banner.classList.add('hidden');
      return;
    }

    banner.classList.remove('hidden');
    const pct = cur.total > 0 ? Math.min(100, Math.round((cur.processed / cur.total) * 100)) : 15;
    $('watchedBgProgressFill').style.width = `${pct}%`;
    $('watchedBgCounterPill').textContent = `${cur.processed} / ${cur.total}`;
    $('watchedBgStatusTitle').textContent = cur.currentQuery
      ? `Фоновый поиск: «${cur.currentQuery}»`
      : 'Фоновый поиск и сопоставление аниме...';
    $('watchedBgStatusSub').textContent = `Найдено: ${cur.matchedCount} • Не удалось найти: ${cur.notFoundCount} • Вы можете свободно пользоваться приложением`;
  }

  function renderUnresolvedWatchedBox() {
    const unresolved = state.session.unresolvedWatched || [];
    const box = $('watchedUnresolvedBox');
    const listEl = $('watchedUnresolvedList');
    if (!box || !listEl) return;

    const notFoundOrPending = unresolved.filter(
      (u) => u.status === 'not_found' || u.status === 'pending' || u.status === 'searching'
    );
    if (!notFoundOrPending.length) {
      box.classList.add('hidden');
      listEl.innerHTML = '';
      return;
    }

    box.classList.remove('hidden');
    $('watchedUnresolvedCount').textContent = String(notFoundOrPending.length);
    listEl.innerHTML = '';

    const frag = document.createDocumentFragment();
    for (const u of notFoundOrPending) {
      const isBusy = u.status === 'pending' || u.status === 'searching';
      const row = document.createElement('div');
      row.className = 'unresolved-row';
      row.innerHTML = `
        <div class="unresolved-left">
          <span class="unresolved-badge ${isBusy ? 'searching' : 'not-found'}">
            ${isBusy ? '⏳ Ищем в фоне...' : '⚠ Не найдено'}
          </span>
          <input type="text" class="unresolved-edit-input" value="${escapeHtml(u.rawQuery)}" ${isBusy ? 'disabled' : ''} title="Исправьте название и нажмите «Повторить»" />
        </div>
        <div class="unresolved-actions">
          ${
            !isBusy && u.bestGuess
              ? `<button class="btn-guess-accept" title="Принять похожее совпадение">Возможно: «${escapeHtml(u.bestGuess.title)}» ✓</button>`
              : ''
          }
          ${!isBusy ? `<button class="btn-mini retry-unres-btn">↻ Повторить</button>` : ''}
          <button class="btn-mini del-unres-btn" title="Удалить запись">✕</button>
        </div>
      `;

      const inputEl = row.querySelector('.unresolved-edit-input');
      const retryBtn = row.querySelector('.retry-unres-btn');
      if (retryBtn) {
        retryBtn.onclick = async () => {
          const nextQ = inputEl.value.trim();
          if (!nextQ) return;
          state.session = await api.retryUnresolvedWatched(u.id, nextQ);
          renderWatchedView(false);
        };
      }
      if (inputEl) {
        inputEl.addEventListener('keydown', async (e) => {
          if (e.key === 'Enter' && inputEl.value.trim()) {
            state.session = await api.retryUnresolvedWatched(u.id, inputEl.value.trim());
            renderWatchedView(false);
          }
        });
      }

      const guessBtn = row.querySelector('.btn-guess-accept');
      if (guessBtn) {
        guessBtn.onclick = async () => {
          state.session = await api.acceptUnresolvedGuess(u.id);
          refreshSessionHeaderOnly();
          renderWatchedView(true);
          showToast(`✓ Добавлено в просмотренные: ${u.bestGuess.title}`);
        };
      }

      row.querySelector('.del-unres-btn').onclick = async () => {
        state.session = await api.removeUnresolvedWatched(u.id);
        renderUnresolvedWatchedBox();
      };

      frag.appendChild(row);
    }
    listEl.appendChild(frag);
  }

  function renderWatchedView(resetGrid = true) {
    const allWatched = state.session.watchedAnime || [];
    const appCount = allWatched.filter((x) => x.source !== 'import').length;
    const importCount = allWatched.filter((x) => x.source === 'import').length;

    $('wFilterAllBtn').textContent = `Все (${allWatched.length})`;
    $('wFilterAppBtn').textContent = `Просмотрено в приложении (${appCount})`;
    $('wFilterImportBtn').textContent = `Импортировано списком (${importCount})`;

    syncWatchedMatcherBanner();
    renderUnresolvedWatchedBox();

    const q = (state.watchedSearchQuery || '').toLowerCase().trim();
    const filtered = allWatched.filter((item) => {
      if (state.watchedFilterSource === 'app' && item.source === 'import') return false;
      if (state.watchedFilterSource === 'import' && item.source !== 'import') return false;
      if (q) {
        const hay = `${item.title || ''} ${item.matchedQuery || ''} ${item.year || ''}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });

    state.watchedFilteredList = filtered;

    if (!resetGrid) return;
    const grid = $('watchedAnimeGrid');
    grid.innerHTML = '';
    state.watchedRenderedCount = 0;

    if (!filtered.length) {
      grid.innerHTML = `<div class="empty-box">В этом разделе пока нет аниме.<br/>Смотрите серии до конца, отмечайте их галочкой или нажмите <b>«✨ + Добавить списком»</b> выше, чтобы загрузить свои просмотренные аниме в произвольном формате!</div>`;
      return;
    }

    appendNextWatchedChunk();
  }

  function appendNextWatchedChunk() {
    const list = state.watchedFilteredList || [];
    if (state.watchedRenderedCount >= list.length) return;
    const slice = list.slice(state.watchedRenderedCount, state.watchedRenderedCount + 48);
    state.watchedRenderedCount += slice.length;
    const grid = $('watchedAnimeGrid');
    const frag = document.createDocumentFragment();
    for (const item of slice) {
      frag.appendChild(createWatchedCardElement(item));
    }
    grid.appendChild(frag);
  }

  /* ==================== UNIVERSAL INTERSECTION OBSERVER INFINITE SCROLL ==================== */
  function setupInfiniteScrollObservers() {
    const viewport = $('mainViewport');
    const io = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          if (!entry.isIntersecting) continue;
          const id = entry.target.id;
          if (id === 'catalogInfiniteSentinel' && state.currentView === 'catalog') {
            loadCatalog(false);
          } else if (id === 'homeInfiniteSentinel' && state.currentView === 'home') {
            loadMoreHomeNew();
          } else if (id === 'similarInfiniteSentinel' && state.currentView === 'anime') {
            loadMoreSimilarAnime(false);
          } else if (id === 'scheduleInfiniteSentinel' && state.currentView === 'schedule') {
            appendNextScheduleChunk();
          } else if (id === 'watchedInfiniteSentinel' && state.currentView === 'watched') {
            appendNextWatchedChunk();
          }
        }
      },
      {
        root: viewport,
        rootMargin: '520px 0px'
      }
    );

    [
      'catalogInfiniteSentinel',
      'homeInfiniteSentinel',
      'similarInfiniteSentinel',
      'scheduleInfiniteSentinel',
      'watchedInfiniteSentinel'
    ].forEach((id) => {
        const el = $(id);
        if (el) io.observe(el);
      }
    );
  }

  /* ==================== SETTINGS ==================== */
  async function syncSettingsUI() {
    const s = state.session.settings;
    $('setAutoSkipCheck').checked = Boolean(s.autoSkipOpening);
    $('setAutoNextEpCheck').checked = Boolean(s.autoNextEpisode);
    $('setAutoSkipEdCheck').checked = Boolean(s.autoSkipEnding);
    $('setAdblockCheck').checked = Boolean(s.adblockEnabled);
    $('setAutoStackCheck').checked = Boolean(s.autoAddWatchingToStack);
    $('setPreferredPlayer').value = s.preferredPlayer || '';

    const info = await api.getPortableInfo();
    $('portablePathInfo').textContent = `Сессия: ${info.dataRoot} | Модели ИИ: ${info.modelsRoot}`;
  }

  async function requestDesktopShortcut() {
    const allowed = await askConfirmation(
      'Создать ярлык на Рабочем столе?',
      'Вывод ярлыка «Yummy.lnk» выполняется на Рабочий стол Windows (вне папки проекта). Разрешить создание ярлыка?'
    );
    if (!allowed) return;
    const res = await api.createDesktopShortcut();
    showToast(res?.ok ? 'Ярлык успешно создан на Рабочем столе!' : 'Не удалось создать ярлык');
  }

  /* ==================== WIRE EVENTS ==================== */
  function wireEvents() {
    $('winMinBtn').onclick = () => api.windowMinimize();
    $('winMaxBtn').onclick = () => api.windowMaximize();
    $('winCloseBtn').onclick = () => api.windowClose();
    $('pinWindowBtn').onclick = async () => {
      const pinned = await api.windowToggleAlwaysOnTop();
      $('pinWindowBtn').classList.toggle('pinned', pinned);
      showToast(pinned ? 'Окно закреплено поверх всех окон' : 'Закрепление отключено');
    };

    $('desktopShortcutBtn').onclick = requestDesktopShortcut;
    $('settingsCreateShortcutBtn').onclick = requestDesktopShortcut;

    $('adblockToggleBtn').onclick = async () => {
      const next = !state.session.settings.adblockEnabled;
      state.session.settings = await api.updateSettings({ adblockEnabled: next });
      refreshSessionHeaderOnly();
      showToast(next ? '🛡 Блокировка рекламы включена' : 'Блокировка рекламы приостановлена');
    };

    $('stackDrawerToggleBtn').onclick = () => {
      const drawer = $('stackDrawer');
      drawer.classList.toggle('hidden');
      if (!drawer.classList.contains('hidden')) renderDrawerStackOnly();
    };
    $('closeStackDrawerBtn').onclick = () => $('stackDrawer').classList.add('hidden');

    $('brandHomeBtn').onclick = () => switchView('home');
    document.querySelectorAll('.nav-btn[data-view]').forEach((btn) => {
      btn.onclick = () => switchView(btn.dataset.view);
    });
    document.querySelectorAll('[data-goto]').forEach((btn) => {
      btn.onclick = () => switchView(btn.dataset.goto);
    });

    $('homeSeeOngoingBtn').onclick = () => {
      resetAllFilters();
      state.filters.status = ['ongoing'];
      document.querySelector('#fltStatusRow .flt-chip[data-val="ongoing"]')?.classList.add('active');
      switchView('catalog');
      loadCatalog(true);
    };

    $('refreshRecsBtn').onclick = () => {
      loadPersonalizedRecs();
      showToast('Подборка рекомендаций обновлена');
    };
    $('refreshStackUpdatesBtn').onclick = () => {
      loadStackUpdatesBanner();
      showToast('Проверка новых серий в стопке...');
    };
    $('toggleClassicPlayerBtn').onclick = async () => {
      state.forceClassicIframe = !state.forceClassicIframe;
      syncClassicPlayerToggleBtn();
      if (state.currentVideoObj) {
        await loadVideoIntoStage(state.currentVideoObj, state.liveTime);
      }
      showToast(
        state.forceClassicIframe
          ? 'Включён классический веб-плеер (iframe)'
          : 'Включён встроенный кастомный плеер'
      );
    };

    $('navRandomBtn').onclick = async () => {
      try {
        const rnd = await api.queryCatalog({ sort: 'random', limit: 1 });
        if (rnd && rnd[0]) openAnime(rnd[0].anime_id);
      } catch (_) {}
    };

    $('animeBackBtn').onclick = () => switchView(state.previousView || 'home');
    $('cinemaModeBtn').onclick = () => {
      document.body.classList.toggle('cinema-mode');
      syncStageEscapeToolbarVisibility(true);
    };

    // Stage Escape Bar & Error Recovery Overlay buttons
    const collapsePlayerStageAction = async () => {
      if (state.stageFullscreen || document.fullscreenElement) {
        await setStageFullscreen(false);
      } else if (document.body.classList.contains('cinema-mode')) {
        document.body.classList.remove('cinema-mode');
        syncStageEscapeToolbarVisibility();
      } else {
        hideStageErrorOverlay();
        switchView(state.previousView || 'home');
      }
    };
    $('stageCollapseBtn').onclick = collapsePlayerStageAction;
    $('stageErrCollapseBtn').onclick = collapsePlayerStageAction;
    $('hudMinimizeStageBtn').onclick = collapsePlayerStageAction;

    $('stageTopPrevEpBtn').onclick = () => goAdjacentEpisode(-1);
    $('stageTopNextEpBtn').onclick = () => goAdjacentEpisode(1);
    $('stageSwitchBalancerBtn').onclick = () => switchToNextAvailableBalancer();

    $('stageErrSwitchPlayerBtn').onclick = () => switchToNextAvailableBalancer();
    $('stageErrRetryBtn').onclick = () => {
      hideStageErrorOverlay();
      if (state.currentVideoObj) {
        loadVideoIntoStage(state.currentVideoObj, state.liveTime);
      }
    };
    $('stageErrNextEpBtn').onclick = () => {
      hideStageErrorOverlay();
      goAdjacentEpisode(1, false);
    };
    $('stageErrCancelAutoBtn').onclick = () => {
      clearStageErrorTimers();
      $('stageErrorAutoBox').classList.add('hidden');
    };

    $('playerStage').addEventListener(
      'mousemove',
      (e) => {
        const rect = $('playerStage').getBoundingClientRect();
        if (e.clientY - rect.top <= 88) {
          syncStageEscapeToolbarVisibility(true);
        }
      },
      { passive: true }
    );

    $('skipOpeningBtn').onclick = () => triggerSkipOpening(false);
    $('hudSkipOpBtn').onclick = () => triggerSkipOpening(false);
    $('stageFloatingSkipBtn').onclick = () => triggerSkipOpening(false);

    $('seekSavedBtn').onclick = () => {
      const animeKey = String(state.currentAnime?.anime_id || '');
      const saved =
        state.pendingResumeTime ||
        Number(state.session.animePreferences[animeKey]?.times?.[state.selectedEpisode] || 0) ||
        state.liveTime;
      if (saved > 0) {
        seekPlayerTo(saved);
        showToast(`Перемотка на ${formatTime(saved)}`);
      } else {
        showToast('Для этой серии пока нет сохраненного таймкода');
      }
    };

    const turnOffMarathon = async () => {
      state.marathonActive = false;
      syncMarathonUI();
      if (!state.useDirectStream && !state.forceClassicIframe && state.currentVideoObj) {
        await loadVideoIntoStage(state.currentVideoObj, state.liveTime);
      }
      showToast('Режим Авто-марафона отключен');
    };

    $('marathonFullscreenBtn').onclick = async () => {
      // If Marathon is already ON and player was minimized via Esc, clicking expands right back into Fullscreen Marathon!
      if (state.marathonActive && !state.stageFullscreen) {
        await setStageFullscreen(true);
        if (!state.useDirectStream && state.currentVideoObj) {
          await loadVideoIntoStage(state.currentVideoObj, state.liveTime);
        }
        return;
      }
      if (state.marathonActive) {
        await turnOffMarathon();
        return;
      }

      state.marathonActive = true;
      state.forceClassicIframe = false;
      syncClassicPlayerToggleBtn();
      syncMarathonUI();
      await setStageFullscreen(true);
      if (!state.useDirectStream && state.currentVideoObj) {
        await loadVideoIntoStage(state.currentVideoObj, state.liveTime);
      }
      showToast('🍿 Авто-марафон включен: кастомный плеер, автопропуск опенинга и автопереход серий!');
    };

    $('stopMarathonBtn').onclick = turnOffMarathon;
    $('hudMarathonBadge').onclick = async (e) => {
      e.stopPropagation();
      await turnOffMarathon();
    };

    // Smart Under-Player AI Toggle (persisted across anime switches!)
    $('aiMasterToggle').onchange = async (e) => {
      const turnOn = e.target.checked;
      if (turnOn) {
        const supported = await ensureGpuHardwareProbed();
        if (!supported) {
          e.target.checked = false;
          showToast('Ваша видеокарта не поддерживает WebGPU');
          return;
        }
        state.aiEnabled = true;
        state.aiPresetMode = state.session?.settings?.aiPresetMode || 'recommended';
        state.session.settings = await api.updateSettings({ aiEnabled: true });
        syncAiUnderPlayerUI();
        if (!state.useDirectStream && !state.forceClassicIframe && state.currentVideoObj) {
          await loadVideoIntoStage(state.currentVideoObj, state.liveTime);
        } else {
          await refreshActiveGpuPipeline();
        }
      } else {
        state.aiEnabled = false;
        gpuEngine.stop();
        state.session.settings = await api.updateSettings({ aiEnabled: false });
        syncAiUnderPlayerUI();
        await refreshActiveGpuPipeline();
      }
    };

    $('aiPresetRecommendedBtn').onclick = async () => {
      if (state.aiPresetMode === 'recommended') return;
      state.aiPresetMode = 'recommended';
      state.session.settings = await api.updateSettings({ aiPresetMode: 'recommended' });
      syncAiUnderPlayerUI();
      await refreshActiveGpuPipeline();
    };

    $('aiPresetCustomBtn').onclick = async () => {
      if (state.aiPresetMode === 'custom') return;
      state.aiPresetMode = 'custom';
      state.session.settings = await api.updateSettings({ aiPresetMode: 'custom' });
      syncAiUnderPlayerUI();
      await refreshActiveGpuPipeline();
    };

    $('aiCustomUpscaleSelect').onchange = async (e) => {
      state.session.settings = await api.updateSettings({ gpuUpscaleMode: e.target.value });
      await refreshActiveGpuPipeline();
    };

    // Native Video Element Events & Crisp SVG HUD Controls
    const v = $('nativeVideoEl');
    v.addEventListener('timeupdate', () => {
      if (!state.useDirectStream) return;
      handlePlaybackTick(v.currentTime || 0, v.duration || 0, false);
    });
    v.addEventListener('ended', () => {
      if (!state.useDirectStream) return;
      handlePlaybackTick(v.duration || state.liveTime, v.duration || state.liveDuration, true);
    });
    v.addEventListener('play', () => {
      updateNativeHudProgress();
      revealNativeHud(2400);
    });
    v.addEventListener('playing', () => {
      updateNativeHudProgress();
      revealNativeHud(2400);
    });
    v.addEventListener('pause', () => {
      clearTimeout(state._hudIdleTimer);
      $('nativePlayerWrap')?.classList.remove('hud-idle');
      updateNativeHudProgress();
    });
    v.addEventListener('canplay', () => {
      if (state.pendingNativeSeek !== null && state.useDirectStream) {
        const target = state.pendingNativeSeek;
        state.pendingNativeSeek = null;
        try {
          v.currentTime = target;
          if (state.hlsInstance && typeof state.hlsInstance.startLoad === 'function') {
            state.hlsInstance.startLoad(target);
          }
        } catch (_) {}
      }
    });

    const toggleNativePlay = () => {
      if (!state.useDirectStream) return;
      if (v.paused) {
        v.play().catch(() => {});
        revealNativeHud(2400);
      } else {
        v.pause();
        clearTimeout(state._hudIdleTimer);
        $('nativePlayerWrap')?.classList.remove('hud-idle');
      }
    };
    $('hudPlayBtn').onclick = toggleNativePlay;
    $('hudCenterPauseBtn').onclick = (e) => {
      e.stopPropagation();
      toggleNativePlay();
    };
    $('nativePlayerWrap').addEventListener('click', (e) => {
      if (
        e.target.closest(
          '.hud-top-row, .hud-bottom-dock, .stage-floating-skip, .hud-center-pause, .stage-error-overlay, .stage-escape-bar'
        )
      ) {
        return;
      }
      toggleNativePlay();
    });
    $('nativePlayerWrap').addEventListener('dblclick', (e) => {
      if (
        e.target.closest(
          '.hud-top-row, .hud-bottom-dock, .stage-floating-skip, .hud-center-pause, .stage-error-overlay, .stage-escape-bar'
        )
      ) {
        return;
      }
      setStageFullscreen(!state.stageFullscreen);
    });

    $('hudMuteBtn').onclick = () => {
      v.muted = !v.muted;
      syncMuteIcons();
    };
    $('hudVolumeRange').oninput = (e) => {
      v.volume = Number(e.target.value);
      if (v.volume > 0 && v.muted) v.muted = false;
      syncMuteIcons();
    };
    $('hudFullscreenBtn').onclick = () => setStageFullscreen(!state.stageFullscreen);

    $('hudTimeline').addEventListener('click', (e) => {
      const rect = $('hudTimeline').getBoundingClientRect();
      const ratio = Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width));
      const dur = Number(v.duration) || state.liveDuration || 0;
      if (dur > 0) seekPlayerTo(ratio * dur);
    });

    let lastMouseMoveTs = 0;
    const playerWrap = $('nativePlayerWrap');
    playerWrap.addEventListener(
      'mousemove',
      () => {
        const now = performance.now();
        if (now - lastMouseMoveTs < 180) return;
        lastMouseMoveTs = now;
        revealNativeHud(2400);
      },
      { passive: true }
    );
    playerWrap.addEventListener('mousedown', () => revealNativeHud(2400), { passive: true });
    playerWrap.addEventListener(
      'mouseleave',
      () => {
        scheduleHudAutoHide(650, false);
      },
      { passive: true }
    );

    api.onWindowEscape(() => {
      handleGlobalEscapeKey();
    });
    api.onWindowF11(() => {
      handleGlobalF11Key();
    });

    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        handleGlobalEscapeKey();
        return;
      }
      if (e.key === 'F11') {
        e.preventDefault();
        handleGlobalF11Key();
        return;
      }
      if (['INPUT', 'SELECT', 'TEXTAREA'].includes(document.activeElement?.tagName)) return;
      if (state.currentView === 'anime' && state.useDirectStream) {
        if (e.code === 'Space' || e.key === 'k' || e.key === 'K') {
          e.preventDefault();
          toggleNativePlay();
        } else if (e.key === 'f' || e.key === 'F' || e.key === 'а' || e.key === 'А') {
          e.preventDefault();
          setStageFullscreen(!state.stageFullscreen);
        } else if (e.key === 'ArrowRight') {
          seekPlayerTo((v.currentTime || 0) + 5);
        } else if (e.key === 'ArrowLeft') {
          seekPlayerTo((v.currentTime || 0) - 5);
        }
      }
    });

    // Whole-Anime Download Modal
    $('downloadWholeAnimeBtn').onclick = () => openDownloadModal();
    $('closeDlModalBtn').onclick = () => $('downloadAnimeModal').classList.add('hidden');
    $('cancelDlModalBtn').onclick = () => $('downloadAnimeModal').classList.add('hidden');
    $('dlBrowseFolderBtn').onclick = async () => {
      const res = await api.pickDownloadFolder();
      if (!res.canceled && res.folderPath) $('dlFolderInput').value = res.folderPath;
    };
    $('startDlBatchBtn').onclick = async () => {
      const targetDir = $('dlFolderInput').value.trim();
      if (!targetDir) {
        showToast('Пожалуйста, выберите папку для сохранения серий');
        return;
      }
      const chosenDub = $('dlDubbingSelect').value;
      const quality = $('dlQualitySelect').value;
      const fromEp = Number($('dlEpFrom').value) || 1;
      const toEp = Number($('dlEpTo').value) || 9999;

      const byEp = new Map();
      for (const vid of state.currentVideos) {
        if ((vid.data?.dubbing || 'Оригинал') !== chosenDub) continue;
        const n = Number(vid.number);
        if (!Number.isNaN(n) && (n < fromEp || n > toEp)) continue;
        const key = String(vid.number);
        const existing = byEp.get(key);
        if (!existing || String(vid.iframe_url || '').includes('kodik')) {
          byEp.set(key, vid);
        }
      }

      const epList = Array.from(byEp.values())
        .sort((a, b) => Number(a.number) - Number(b.number))
        .map((vObj) => ({
          number: vObj.number,
          duration: vObj.duration,
          videoObj: vObj
        }));

      if (!epList.length) {
        showToast('В указанном диапазоне не найдено серий');
        return;
      }

      try {
        await api.startAnimeDownload({
          animeId: state.currentAnime.anime_id,
          title: state.currentAnime.title,
          poster: getPoster(state.currentAnime),
          dubbing: chosenDub,
          quality,
          targetDir,
          episodes: epList,
          allVideos: state.currentVideos
        });
        $('downloadAnimeModal').classList.add('hidden');
        showToast(`⬇ Запущено скачивание ${epList.length} серий!`);
        switchView('downloads');
      } catch (err) {
        showToast(`Ошибка запуска загрузки: ${err.message}`);
      }
    };

    $('clearFinishedDownloadsBtn').onclick = async () => {
      state.downloadJobs = await api.clearFinishedDownloads();
      renderDownloadsView();
    };

    // Global Live Search with Infinite Auto-Scroll inside Dropdown!
    let searchTimer = null;
    const searchInput = $('globalSearchInput');
    const searchDrop = $('searchDropdown');
    const clearBtn = $('globalSearchClear');

    const appendSearchItems = (items) => {
      const frag = document.createDocumentFragment();
      for (const a of items) {
        const row = document.createElement('div');
        row.className = 'search-item';
        const r = getRating(a);
        row.innerHTML = `
          <img src="${escapeHtml(getPoster(a))}" loading="lazy" alt="" />
          <div class="search-item-info">
            <div class="search-item-title">${escapeHtml(a.title)}</div>
            <div class="search-item-meta">${[a.year, a.type?.shortname, r ? `★ ${r}` : ''].filter(Boolean).join(' • ')}</div>
          </div>
        `;
        row.onclick = () => {
          searchDrop.classList.add('hidden');
          openAnime(a.anime_id);
        };
        frag.appendChild(row);
      }
      searchDrop.appendChild(frag);
    };

    searchInput.addEventListener('input', () => {
      const q = searchInput.value.trim();
      clearBtn.classList.toggle('hidden', !q);
      clearTimeout(searchTimer);
      if (q.length < 2) {
        searchDrop.classList.add('hidden');
        return;
      }
      searchTimer = setTimeout(async () => {
        state.searchQueryActive = q;
        state.searchOffset = 0;
        state.searchHasMore = true;
        state.searchLoading = true;
        try {
          const items = await api.searchQuick(q, 14, 0);
          if (state.searchQueryActive !== q) return;
          searchDrop.innerHTML = '';
          if (!items.length) {
            state.searchHasMore = false;
            searchDrop.innerHTML = `<div style="padding:12px;color:var(--text-secondary);font-size:12.5px;">Ничего не найдено</div>`;
          } else {
            state.searchOffset = items.length;
            state.searchHasMore = items.length >= 14;
            appendSearchItems(items);
          }
          searchDrop.classList.remove('hidden');
        } catch (_) {
          state.searchHasMore = false;
        } finally {
          state.searchLoading = false;
        }
      }, 240);
    });

    searchDrop.addEventListener(
      'scroll',
      async () => {
        if (
          state.searchLoading ||
          !state.searchHasMore ||
          searchDrop.scrollTop + searchDrop.clientHeight < searchDrop.scrollHeight - 70
        ) {
          return;
        }
        const q = state.searchQueryActive;
        state.searchLoading = true;
        try {
          const more = await api.searchQuick(q, 14, state.searchOffset);
          if (state.searchQueryActive !== q) return;
          state.searchOffset += more.length;
          if (more.length < 14) state.searchHasMore = false;
          appendSearchItems(more);
        } catch (_) {
          state.searchHasMore = false;
        } finally {
          state.searchLoading = false;
        }
      },
      { passive: true }
    );

    searchInput.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && searchInput.value.trim()) {
        searchDrop.classList.add('hidden');
        resetAllFilters();
        $('fltQuery').value = searchInput.value.trim();
        switchView('catalog');
        loadCatalog(true);
      }
    });
    clearBtn.onclick = () => {
      searchInput.value = '';
      clearBtn.classList.add('hidden');
      searchDrop.classList.add('hidden');
    };
    document.addEventListener('click', (e) => {
      if (!$('globalSearchWrap').contains(e.target)) searchDrop.classList.add('hidden');
    });

    // Catalog Filter Controls
    $('toggleFilterPanelBtn').onclick = () => $('catalogFilterPanel').classList.toggle('hidden');
    const bindChipGroup = (rowId, filterKey) => {
      document.querySelectorAll(`#${rowId} .flt-chip`).forEach((chip) => {
        chip.onclick = () => {
          const val = chip.dataset.val;
          const arr = state.filters[filterKey];
          const idx = arr.indexOf(val);
          if (idx === -1) arr.push(val);
          else arr.splice(idx, 1);
          chip.classList.toggle('active', arr.includes(val));
        };
      });
    };
    bindChipGroup('fltTypesRow', 'types');
    bindChipGroup('fltStatusRow', 'status');
    bindChipGroup('fltSeasonRow', 'season');
    bindChipGroup('fltAgeRow', 'min_age');
    bindChipGroup('fltTranslatesRow', 'translates');

    $('fltSortDirBtn').onclick = () => {
      state.filters.sort_forward = !state.filters.sort_forward;
      $('fltSortDirBtn').textContent = state.filters.sort_forward ? '↑' : '↓';
    };
    $('openIncludeGenresBtn').onclick = () => openGenreModal('include');
    $('openExcludeGenresBtn').onclick = () => openGenreModal('exclude');
    $('closeGenreModalBtn').onclick = () => $('genreModal').classList.add('hidden');
    $('saveGenreModalBtn').onclick = () => $('genreModal').classList.add('hidden');
    $('genreSearchInput').oninput = (e) => renderGenreModalItems(e.target.value);
    $('clearModalGenresBtn').onclick = () => {
      if (state.genreModalMode === 'include') state.filters.genres = [];
      else state.filters.exclude_genres = [];
      updateGenreSummaryUI();
      renderGenreModalItems($('genreSearchInput').value);
    };

    $('applyFiltersBtn').onclick = () => loadCatalog(true);
    $('fltQuery').addEventListener('keydown', (e) => {
      if (e.key === 'Enter') loadCatalog(true);
    });
    $('resetFiltersBtn').onclick = () => {
      resetAllFilters();
      loadCatalog(true);
    };

    document.querySelectorAll('#catalogPresetPills .btn-pill').forEach((pill) => {
      pill.onclick = () => {
        document
          .querySelectorAll('#catalogPresetPills .btn-pill')
          .forEach((p) => p.classList.remove('active'));
        pill.classList.add('active');
        resetAllFilters();
        const preset = pill.dataset.preset;
        if (preset === 'ongoing') {
          state.filters.status = ['ongoing'];
          document.querySelector('#fltStatusRow [data-val="ongoing"]')?.classList.add('active');
        } else if (preset === 'top') state.filters.sort = 'top';
        else if (preset === 'released') {
          state.filters.status = ['released'];
          document.querySelector('#fltStatusRow [data-val="released"]')?.classList.add('active');
        } else if (preset === 'movies') {
          state.filters.types = ['movie'];
          document.querySelector('#fltTypesRow [data-val="movie"]')?.classList.add('active');
        } else if (preset === 'announce') {
          state.filters.status = ['announcement'];
          document
            .querySelector('#fltStatusRow [data-val="announcement"]')
            ?.classList.add('active');
        }
        loadCatalog(true);
      };
    });

    document.querySelectorAll('.btn-icon-toggle[data-viewmode]').forEach((btn) => {
      btn.onclick = async () => {
        const mode = btn.dataset.viewmode;
        document
          .querySelectorAll('.btn-icon-toggle[data-viewmode]')
          .forEach((b) => b.classList.toggle('active', b === btn));
        state.session.settings = await api.updateSettings({ catalogView: mode });
        $('catalogResultsGrid').classList.toggle('list-mode', mode === 'list');
      };
    });

    // Settings Controls
    $('setAutoSkipCheck').onchange = async (e) => {
      state.session.settings = await api.updateSettings({ autoSkipOpening: e.target.checked });
    };
    $('setAutoNextEpCheck').onchange = async (e) => {
      state.session.settings = await api.updateSettings({ autoNextEpisode: e.target.checked });
    };
    $('setAutoSkipEdCheck').onchange = async (e) => {
      state.session.settings = await api.updateSettings({ autoSkipEnding: e.target.checked });
    };
    $('setAdblockCheck').onchange = async (e) => {
      state.session.settings = await api.updateSettings({ adblockEnabled: e.target.checked });
      refreshSessionHeaderOnly();
    };
    $('setAutoStackCheck').onchange = async (e) => {
      state.session.settings = await api.updateSettings({
        autoAddWatchingToStack: e.target.checked
      });
    };
    $('setPreferredPlayer').onchange = async (e) => {
      state.session.settings = await api.updateSettings({ preferredPlayer: e.target.value });
      showToast('Предпочитаемый плеер сохранен');
    };

    let adBadgeTimer = null;
    api.onAdBlocked(({ total }) => {
      state.session.stats.adsBlocked = total;
      if (!adBadgeTimer) {
        adBadgeTimer = setTimeout(() => {
          adBadgeTimer = null;
          $('adblockCountText').textContent = String(state.session.stats.adsBlocked);
        }, 400);
      }
    });
    api.onWindowState((winState) => {
      $('pinWindowBtn').classList.toggle('pinned', Boolean(winState.alwaysOnTop));
      $('winMaxBtn').textContent = winState.maximized ? '❐' : '□';
      if (!winState.fullscreen && state.stageFullscreen) {
        state.stageFullscreen = false;
        document.body.classList.remove('stage-fullscreen');
        $('hudFsEnterSvg')?.classList.remove('hidden');
        $('hudFsExitSvg')?.classList.add('hidden');
        syncMarathonUI();
        syncStageEscapeToolbarVisibility(false);
      }
    });
    api.onDownloadUpdate((jobs) => {
      state.downloadJobs = jobs;
      renderDownloadsView();
    });

    // Watched Collection & Smart Arbitrary-Format Importer Controls
    $('toggleWatchedImportBtn').onclick = () => {
      const card = $('watchedImportCard');
      card.classList.toggle('hidden');
      if (!card.classList.contains('hidden')) {
        $('watchedBulkInput').focus();
      }
    };

    $('watchedBulkInput').addEventListener('input', () => {
      const cnt = estimateParsedTitlesCount($('watchedBulkInput').value);
      $('watchedParsedPreviewText').textContent =
        cnt > 0
          ? `Распознано позиций для фонового поиска: ${cnt}`
          : 'Введите одно или несколько названий для фонового распознавания';
    });

    $('clearWatchedTextareaBtn').onclick = () => {
      $('watchedBulkInput').value = '';
      $('watchedParsedPreviewText').textContent =
        'Введите одно или несколько названий для фонового распознавания';
    };

    $('runWatchedImportBtn').onclick = async () => {
      const raw = $('watchedBulkInput').value.trim();
      if (!raw) {
        showToast('Введите названия аниме в текстовое поле');
        return;
      }
      const res = await api.importWatchedBulk(raw);
      if (res && res.sessionState) {
        state.session = res.sessionState;
      }
      $('watchedBulkInput').value = '';
      $('watchedParsedPreviewText').textContent =
        'Список отправлен в фоновую очередь — можно продолжать пользоваться приложением!';
      refreshSessionHeaderOnly();
      renderWatchedView(true);
      if (res.enqueuedCount > 0) {
        showToast(`🚀 Запущен фоновый поиск ${res.enqueuedCount} аниме!`);
      } else if (res.alreadyWatchedCount > 0) {
        showToast(`Все указанные тайтлы (${res.alreadyWatchedCount}) уже есть в просмотренных`);
      }
    };

    $('clearUnresolvedBtn').onclick = async () => {
      state.session = await api.clearUnresolvedWatched();
      renderUnresolvedWatchedBox();
      showToast('Список ненайденных записей очищен');
    };

    document.querySelectorAll('#watchedSourcePills .btn-pill').forEach((pill) => {
      pill.onclick = () => {
        document
          .querySelectorAll('#watchedSourcePills .btn-pill')
          .forEach((p) => p.classList.remove('active'));
        pill.classList.add('active');
        state.watchedFilterSource = pill.dataset.wfilter || 'all';
        renderWatchedView(true);
      };
    });

    $('watchedLocalSearchInput').addEventListener('input', (e) => {
      state.watchedSearchQuery = e.target.value;
      renderWatchedView(true);
    });

    api.onWatchedMatcherStatus((st) => {
      const wasRunning = state.watchedMatcherStatus?.running;
      if (st.sessionState) {
        state.session = st.sessionState;
        refreshSessionHeaderOnly();
      }
      syncWatchedMatcherBanner(st);
      if (state.currentView === 'watched') {
        renderWatchedView(true);
      }
      if (wasRunning && !st.running && st.total > 0) {
        showToast(
          `✓ Фоновый поиск завершен: добавлено ${st.matchedCount}${st.notFoundCount > 0 ? `, не найдено: ${st.notFoundCount}` : ''}`
        );
      }
    });

    // Sidebar Update Button & GitHub Auto-Update Modal
    const syncUpdateUI = (info) => {
      if (!info) return;
      state.updateInfo = info;
      $('updateCurrentVerBadge').textContent = `Текущая: v${info.currentVersion || '1.0.0'}`;
      $('updateLatestVerBadge').textContent = info.updateAvailable
        ? `Доступна: v${info.latestVersion}`
        : `Актуальна: v${info.latestVersion || info.currentVersion || '1.0.0'}`;

      const navBtn = $('navUpdateBtn');
      const badge = $('navUpdateBadge');
      const applyBtn = $('applyUpdateNowBtn');

      if (info.updateAvailable) {
        navBtn.classList.add('update-available');
        badge.classList.remove('hidden');
        $('navUpdateLabel').textContent = `v${info.latestVersion}`;
        $('updateNotesText').textContent =
          info.releaseNotes ||
          `Доступна новая версия Yummy v${info.latestVersion}. Нажмите «Обновить и перезапустить», чтобы программа автоматически скачала обновление и перезапустилась.`;
        applyBtn.classList.remove('hidden');
      } else {
        navBtn.classList.remove('update-available');
        badge.classList.add('hidden');
        $('navUpdateLabel').textContent = 'Обновить';
        $('updateNotesText').textContent = info.error
          ? `Не удалось связаться с GitHub (${info.error}).`
          : 'У вас установлена самая свежая версия программы из репозитория ClearName666/Yummy.';
        applyBtn.classList.add('hidden');
      }
    };

    $('navUpdateBtn').onclick = async () => {
      $('updateModal').classList.remove('hidden');
      if (!state.updateInfo) {
        const res = await api.checkForUpdates();
        syncUpdateUI(res);
      } else {
        syncUpdateUI(state.updateInfo);
      }
    };

    $('closeUpdateModalBtn').onclick = () => $('updateModal').classList.add('hidden');

    $('recheckUpdateBtn').onclick = async () => {
      $('updateNotesText').textContent = 'Проверка обновлений на GitHub...';
      const res = await api.checkForUpdates();
      syncUpdateUI(res);
      showToast(
        res.updateAvailable
          ? `Найдена новая версия v${res.latestVersion}!`
          : 'Установлена актуальная версия'
      );
    };

    $('openRepoBtn').onclick = () => {
      api.openExternalUrl(state.updateInfo?.releaseUrl || 'https://github.com/ClearName666/Yummy');
    };

    $('applyUpdateNowBtn').onclick = async () => {
      $('applyUpdateNowBtn').disabled = true;
      $('updateProgressBox').classList.remove('hidden');
      try {
        await api.applyUpdate();
      } catch (err) {
        $('applyUpdateNowBtn').disabled = false;
        showToast(`Ошибка автообновления: ${err.message}`);
      }
    };

    api.onUpdaterStatus((st) => {
      if (st.stage === 'downloading') {
        $('updateProgressBox').classList.remove('hidden');
        $('updateProgressFill').style.width = `${st.percent || 0}%`;
        $('updateProgressText').textContent = `Скачивание обновления v${st.latestVersion}: ${st.percent || 0}%`;
        $('navUpdateLabel').textContent = `${st.percent || 0}%`;
      } else if (st.stage === 'installing') {
        $('updateProgressFill').style.width = '100%';
        $('updateProgressText').textContent = 'Установка и автоматический перезапуск...';
      } else if (st.stage === 'checked') {
        syncUpdateUI(st);
      }
    });

    state._runStartupUpdateCheck = async () => {
      try {
        const info = await api.checkForUpdates();
        syncUpdateUI(info);
        if (info && info.updateAvailable) {
          showToast(
            `🚀 Доступно обновление Yummy v${info.latestVersion}! Нажмите кнопку сбоку для установки.`
          );
        }
      } catch (_) {}
    };
  }

  /* ==================== BOOTSTRAP ==================== */
  async function init() {
    wireEvents();
    setupInfiniteScrollObservers();

    state.session = await api.getState();
    state.downloadJobs = await api.getDownloadJobs();
    state.aiPresetMode = state.session?.settings?.aiPresetMode || 'recommended';
    state.aiEnabled = Boolean(state.session?.settings?.aiEnabled);
    $('pinWindowBtn').classList.toggle('pinned', Boolean(state.session?.settings?.alwaysOnTop));

    document.querySelectorAll('.btn-icon-toggle[data-viewmode]').forEach((b) => {
      b.classList.toggle('active', b.dataset.viewmode === state.session.settings.catalogView);
    });

    syncAiUnderPlayerUI();
    refreshSessionHeaderOnly();
    renderStackViews();
    renderDownloadsView();
    initGenres();
    await loadHomeData();

    // Check GitHub repository for updates automatically on startup
    if (typeof state._runStartupUpdateCheck === 'function') {
      state._runStartupUpdateCheck();
    }
  }

  window.__yummyOpenAnime = openAnime;
  init();
})();
