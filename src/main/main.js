const { app, BrowserWindow, ipcMain, session, shell, dialog } = require('electron');
const http = require('http');
const fs = require('fs');
const path = require('path');
const { SessionStore } = require('./sessionStore');
const { ApiService } = require('./apiService');
const { StreamExtractor } = require('./streamExtractor');
const { DownloadManager } = require('./downloadManager');
const { UpdaterService } = require('./updaterService');
const { WatchedMatcherService, parseArbitraryAnimeInput } = require('./watchedMatcher');
const { setupNetworkProtection, shouldBlockRequest, CHILD_FRAME_BRIDGE_SCRIPT } = require('./adblock');

const IS_SELFTEST = process.argv.includes('--selftest');
const IS_SCREENSHOT_MODE = process.argv.includes('--capture-screenshots');

/**
 * Resolve project/install root and distinguish standard Windows installation vs portable/dev mode.
 */
function resolveProjectBaseDir() {
  if (!app.isPackaged) {
    return app.getAppPath();
  }
  const exeDir = path.dirname(process.execPath);
  const parentProjectDir = path.resolve(exeDir, '..', '..');
  const parentPkg = path.join(parentProjectDir, 'package.json');
  if (fs.existsSync(parentPkg)) {
    try {
      const pkg = JSON.parse(fs.readFileSync(parentPkg, 'utf-8'));
      if (pkg && pkg.name === 'yummy-oled-desktop') {
        return parentProjectDir;
      }
    } catch (_) {}
  }
  return exeDir;
}

const PROJECT_BASE_DIR = resolveProjectBaseDir();
const EXE_DIR = path.dirname(process.execPath);
const IS_INSTALLED_APP =
  app.isPackaged && fs.existsSync(path.join(EXE_DIR, 'installed-manifest.json'));

// Standard Windows LocalAppData storage when installed via Setup; project-local user_data/ when portable/dev; isolated cache for selftest/screenshots
const PORTABLE_DATA_ROOT = IS_SELFTEST
  ? path.join(PROJECT_BASE_DIR, '.cache', 'selftest_profile')
  : IS_SCREENSHOT_MODE
    ? path.join(PROJECT_BASE_DIR, '.cache', 'screenshot_profile')
    : IS_INSTALLED_APP
      ? path.join(process.env.LOCALAPPDATA || EXE_DIR, 'YummyOLED')
      : path.join(PROJECT_BASE_DIR, 'user_data');

const MODELS_ROOT = fs.existsSync(path.join(EXE_DIR, 'models'))
  ? path.join(EXE_DIR, 'models')
  : path.join(PROJECT_BASE_DIR, 'models');

const CHROMIUM_PROFILE_DIR = path.join(PORTABLE_DATA_ROOT, 'chromium_profile');
const TEMP_DIR = path.join(PORTABLE_DATA_ROOT, 'temp');

fs.mkdirSync(CHROMIUM_PROFILE_DIR, { recursive: true });
fs.mkdirSync(TEMP_DIR, { recursive: true });

app.setPath('userData', CHROMIUM_PROFILE_DIR);
app.setPath('sessionData', path.join(CHROMIUM_PROFILE_DIR, 'session'));
app.setPath('temp', TEMP_DIR);
app.setAppLogsPath(path.join(PORTABLE_DATA_ROOT, 'logs'));

// Keep standard stable Windows D3D11/D3D12 Chromium GPU pipeline (avoid Vulkan/ZeroCopy flags that cause black-screen resets)
app.commandLine.appendSwitch('autoplay-policy', 'no-user-gesture-required');

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.wgsl': 'text/plain; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.webp': 'image/webp',
  '.woff2': 'font/woff2'
};

let mainWindow = null;
let localServer = null;
let localServerPort = 0;
let sessionStore = null;
let apiService = null;
let streamExtractor = null;
let downloadManager = null;
let updaterService = null;
let watchedMatcher = null;
let bridgeInterval = null;
let lastCapturedStreamUrl = '';

function startLocalRendererServer() {
  const rendererDir = path.join(__dirname, '..', 'renderer');
  return new Promise((resolve, reject) => {
    const server = http.createServer((req, res) => {
      try {
        const parsedUrl = new URL(req.url, 'http://127.0.0.1');
        let reqPath = decodeURIComponent(parsedUrl.pathname);
        if (reqPath === '/' || reqPath === '') reqPath = '/index.html';

        let baseDir = rendererDir;
        let subPath = reqPath;
        if (reqPath === '/models' || reqPath.startsWith('/models/')) {
          baseDir = MODELS_ROOT;
          subPath = reqPath.slice('/models'.length) || '/';
        }

        const safePath = path.normalize(path.join(baseDir, subPath));
        if (!safePath.startsWith(baseDir)) {
          res.writeHead(403);
          res.end('Forbidden');
          return;
        }

        if (!fs.existsSync(safePath) || fs.statSync(safePath).isDirectory()) {
          res.writeHead(404);
          res.end('Not found');
          return;
        }

        const ext = path.extname(safePath).toLowerCase();
        const mime = MIME_TYPES[ext] || 'application/octet-stream';
        res.writeHead(200, {
          'Content-Type': mime,
          'Access-Control-Allow-Origin': '*',
          'Cache-Control': 'no-cache'
        });
        fs.createReadStream(safePath).pipe(res);
      } catch (_) {
        res.writeHead(500);
        res.end('Internal error');
      }
    });

    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      localServerPort = addr.port;
      localServer = server;
      resolve(localServerPort);
    });
    server.on('error', reject);
  });
}

function injectBridgeIntoSubframes() {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  try {
    const mainFrame = mainWindow.webContents.mainFrame;
    if (!mainFrame || !Array.isArray(mainFrame.framesInSubtree)) return;

    for (const frame of mainFrame.framesInSubtree) {
      if (frame === mainFrame) continue;
      const url = frame.url || '';
      if (!url || url === 'about:blank' || url.startsWith('http://127.0.0.1')) continue;
      frame.executeJavaScript(CHILD_FRAME_BRIDGE_SCRIPT, true).catch(() => {});
    }
  } catch (_) {}
}

/**
 * Directly execute video seek / deltaSeek / play across all child frames synchronously
 * so Skip Opening and Auto-Play work reliably even in nested cross-origin iframes.
 */
async function executeCommandInSubframes(cmdPayload) {
  if (!mainWindow || mainWindow.isDestroyed()) return { ok: false };
  const mainFrame = mainWindow.webContents.mainFrame;
  if (!mainFrame || !Array.isArray(mainFrame.framesInSubtree)) return { ok: false };

  const script = `
    (function() {
      const payload = ${JSON.stringify(cmdPayload || {})};
      function findVideos(root) {
        const out = [];
        try {
          out.push(...root.querySelectorAll('video'));
          const els = root.querySelectorAll('*');
          for (let i = 0; i < els.length; i++) {
            if (els[i].shadowRoot) out.push(...findVideos(els[i].shadowRoot));
          }
        } catch (_) {}
        return out;
      }
      const vids = findVideos(document);
      if (!vids.length) {
        if (payload.cmd === 'seek' && typeof payload.seconds === 'number') {
          window.__yummyPendingSeek = payload.seconds;
        }
        return null;
      }
      vids.sort((a, b) => (Number(b.duration) || 0) - (Number(a.duration) || 0));
      const v = vids[0];
      if (payload.cmd === 'seek') {
        let target = typeof payload.deltaSeconds === 'number'
          ? (Number(v.currentTime) || 0) + payload.deltaSeconds
          : Number(payload.seconds) || 0;
        if (v.duration && target > v.duration - 2) target = Math.max(0, v.duration - 2);
        if (v.readyState >= 1) {
          v.currentTime = Math.max(0, target);
          v.play().catch(()=>{});
        } else {
          window.__yummyPendingSeek = Math.max(0, target);
        }
        return { sought: true, currentTime: Math.floor(v.currentTime || target), duration: Math.floor(v.duration || 0) };
      }
      if (payload.cmd === 'play') {
        v.play().catch(()=>{});
        return { playing: true };
      }
      if (payload.cmd === 'togglePlay') {
        if (v.paused) v.play().catch(()=>{}); else v.pause();
        return { paused: v.paused };
      }
      return null;
    })();
  `;

  let hitResult = null;
  for (const frame of mainFrame.framesInSubtree) {
    if (frame === mainFrame) continue;
    const url = frame.url || '';
    if (!url || url === 'about:blank') continue;
    try {
      const res = await frame.executeJavaScript(script, true);
      if (res && !hitResult) hitResult = res;
    } catch (_) {}
  }
  return { ok: Boolean(hitResult), ...(hitResult || {}) };
}

async function detectGpuCapabilities() {
  let gpuName = 'GPU Адаптер';
  let vendorId = 0;
  try {
    const info = await app.getGPUInfo('basic');
    const devices = info?.gpuDevice || [];
    const discrete =
      devices.find((d) => /nvidia|radeon|arc|geforce|rtx|gtx/i.test(d.deviceString || '')) ||
      devices[0];
    if (discrete) {
      gpuName = discrete.deviceString || gpuName;
      vendorId = discrete.vendorId || 0;
    }
  } catch (_) {}

  const isNvidia = /nvidia|geforce|rtx|gtx/i.test(gpuName) || vendorId === 0x10de;
  const isRtx = /rtx\s*(20|30|40|50)/i.test(gpuName);
  return {
    gpuName,
    isNvidia,
    isRtxVsrSupported: isRtx,
    modelsDir: MODELS_ROOT,
    hasAnime4KModels: fs.existsSync(path.join(MODELS_ROOT, 'anime4k', 'anime4k-bundle.js')),
    hasUpscaleShader: fs.existsSync(path.join(MODELS_ROOT, 'anime4k', 'lineart-cas-upscale.wgsl')),
    hasFfmpeg: fs.existsSync(path.join(MODELS_ROOT, 'bin', 'ffmpeg.exe'))
  };
}

async function createMainWindow() {
  const port = await startLocalRendererServer();
  const savedSettings = sessionStore.getState().settings;

  const iconCandidates = [
    path.join(EXE_DIR, 'icon.ico'),
    path.join(PROJECT_BASE_DIR, 'assets', 'icon.ico'),
    path.join(__dirname, '..', 'renderer', 'icon.png')
  ];
  const winIcon = iconCandidates.find((p) => fs.existsSync(p));

  mainWindow = new BrowserWindow({
    width: 1480,
    height: 930,
    minWidth: 1024,
    minHeight: 680,
    frame: false,
    icon: winIcon,
    backgroundColor: '#000000',
    show: false,
    alwaysOnTop: Boolean(savedSettings.alwaysOnTop),
    title: 'YummyOLED — Anime Desktop',
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
      webSecurity: true,
      allowRunningInsecureContent: false,
      paintWhenInitiallyHidden: true
    }
  });

  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    const count = sessionStore.incrementBlockedAds(1);
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send('adblock:blocked', { total: count, url });
    }
    return { action: 'deny' };
  });

  mainWindow.webContents.on('will-navigate', (event, navigationUrl) => {
    if (!navigationUrl.startsWith(`http://127.0.0.1:${port}`)) {
      event.preventDefault();
    }
  });

  // Inject bridge ONLY when a subframe finishes loading (no background polling timer!)
  mainWindow.webContents.on('did-frame-finish-load', (_event, _isMainFrame) => {
    if (!_isMainFrame) {
      injectBridgeIntoSubframes();
    }
  });

  // Host-level key interceptor: guarantees Escape & F11 ALWAYS work even if focus is inside a broken cross-origin iframe!
  mainWindow.webContents.on('before-input-event', (_event, input) => {
    if (!mainWindow || mainWindow.isDestroyed() || input.type !== 'keyDown') return;
    if (input.key === 'Escape') {
      if (mainWindow.isFullScreen()) {
        mainWindow.setFullScreen(false);
      }
      mainWindow.webContents.send('win:escape');
    } else if (input.key === 'F11') {
      mainWindow.webContents.send('win:f11');
    }
  });

  const emitWinState = () => {
    if (!mainWindow || mainWindow.isDestroyed()) return;
    mainWindow.webContents.send('win:state', {
      maximized: mainWindow.isMaximized(),
      fullscreen: mainWindow.isFullScreen(),
      alwaysOnTop: mainWindow.isAlwaysOnTop()
    });
  };

  mainWindow.on('maximize', emitWinState);
  mainWindow.on('unmaximize', emitWinState);
  mainWindow.on('enter-full-screen', emitWinState);
  mainWindow.on('leave-full-screen', emitWinState);
  mainWindow.webContents.on('enter-html-fullscreen', emitWinState);
  mainWindow.webContents.on('leave-html-fullscreen', emitWinState);

  mainWindow.once('ready-to-show', () => {
    if (!IS_SELFTEST && !IS_SCREENSHOT_MODE) {
      mainWindow.show();
    }
    emitWinState();
  });

  mainWindow.on('close', () => {
    sessionStore.saveNow();
  });

  await mainWindow.loadURL(`http://127.0.0.1:${port}/index.html`);

  if (IS_SELFTEST) {
    await runAutomatedSelfTest();
  } else if (IS_SCREENSHOT_MODE) {
    await runCaptureScreenshotsMode();
  }
}

function registerIpcHandlers() {
  // API Handlers
  ipcMain.handle('api:getFeed', (_e, watches) => apiService.getFeed(watches));
  ipcMain.handle('api:getGenres', () => apiService.getGenres());
  ipcMain.handle('api:queryCatalog', (_e, filters) => apiService.queryCatalog(filters));
  ipcMain.handle('api:searchQuick', (_e, q, limit, offset) =>
    apiService.searchQuick(q, limit, offset)
  );
  ipcMain.handle('api:getAnimeDetails', (_e, idOrSlug) => apiService.getAnimeDetails(idOrSlug));
  ipcMain.handle('api:getAnimeVideos', (_e, id) => apiService.getAnimeVideos(id));
  ipcMain.handle('api:getRecommendations', (_e, id, limit, offset) =>
    apiService.getRecommendations(id, limit, offset)
  );
  ipcMain.handle('api:getSmartRecommendations', (_e, stackIds) =>
    apiService.getSmartRecommendations(stackIds)
  );
  ipcMain.handle('api:getSchedule', () => apiService.getSchedule());

  // Direct Stream, Opening/Ending Skips & GPU Info
  ipcMain.handle('stream:resolve', (_e, payload) =>
    streamExtractor.resolveEpisodeStream(payload || {})
  );
  ipcMain.handle('stream:resolveSkips', (_e, payload) =>
    streamExtractor.resolveEpisodeSkips(payload)
  );
  ipcMain.handle('gpu:getInfo', () => detectGpuCapabilities());

  // Whole-Anime Batch Downloader
  ipcMain.handle('download:pickFolder', async () => {
    const defaultPath = sessionStore.getState().settings.lastDownloadDir || PROJECT_BASE_DIR;
    const res = await dialog.showOpenDialog(mainWindow, {
      title: 'Выберите папку для скачивания аниме',
      defaultPath,
      properties: ['openDirectory', 'createDirectory']
    });
    if (res.canceled || !res.filePaths?.length) {
      return { canceled: true, folderPath: '' };
    }
    const chosen = res.filePaths[0];
    sessionStore.updateSettings({ lastDownloadDir: chosen });
    return { canceled: false, folderPath: chosen };
  });

  ipcMain.handle('download:startAnime', (_e, payload) => downloadManager.startAnimeDownload(payload));
  ipcMain.handle('download:cancel', (_e, jobId) => downloadManager.cancelJob(jobId));
  ipcMain.handle('download:clearFinished', () => downloadManager.clearFinished());
  ipcMain.handle('download:getJobs', () => downloadManager.getJobs());
  ipcMain.handle('os:openPath', (_e, targetPath) => {
    if (targetPath && fs.existsSync(targetPath)) {
      shell.openPath(targetPath);
      return true;
    }
    return false;
  });

  // Session & Active Stack Handlers
  ipcMain.handle('session:getState', () => sessionStore.getState());
  ipcMain.handle('session:updateProgress', (_e, payload) => sessionStore.updateProgress(payload));
  ipcMain.handle('session:addToStack', (_e, item) => sessionStore.addToStack(item));
  ipcMain.handle('session:removeFromStack', (_e, animeId) => sessionStore.removeFromStack(animeId));
  ipcMain.handle('session:togglePinStack', (_e, animeId) => sessionStore.togglePinStack(animeId));
  ipcMain.handle('session:clearStack', () => sessionStore.clearStack());
  ipcMain.handle('session:toggleEpisodeWatched', (_e, animeId, ep, meta) =>
    sessionStore.toggleEpisodeWatched(animeId, ep, meta)
  );
  ipcMain.handle('session:recordEpisodeChecked', (_e, animeId, ep, meta) =>
    sessionStore.recordEpisodeChecked(animeId, ep, meta)
  );
  ipcMain.handle('session:markAllEpisodesWatched', (_e, payload) =>
    sessionStore.markAllEpisodesWatched(payload)
  );
  ipcMain.handle('session:updateSettings', (_e, patch) => sessionStore.updateSettings(patch));

  // Watched Collection & Background Typo-Tolerant Matcher Handlers
  ipcMain.handle('watched:toggle', (_e, animePayload) => sessionStore.toggleWatchedAnime(animePayload));
  ipcMain.handle('watched:remove', (_e, animeId) => sessionStore.removeWatchedAnime(animeId));
  ipcMain.handle('watched:importBulk', (_e, rawText) => watchedMatcher.enqueueBulkText(rawText));
  ipcMain.handle('watched:retryUnresolved', (_e, id, newQuery) =>
    watchedMatcher.retryUnresolvedItem(id, newQuery)
  );
  ipcMain.handle('watched:acceptGuess', (_e, id) => {
    const st = sessionStore.getState();
    const item = (st.unresolvedWatched || []).find((u) => u.id === id);
    if (item && item.bestGuess) {
      sessionStore.removeUnresolvedItem(id, false);
      return sessionStore.upsertWatchedAnime(
        {
          ...item.bestGuess,
          matchedQuery: item.rawQuery,
          source: 'import'
        },
        true
      );
    }
    return st;
  });
  ipcMain.handle('watched:removeUnresolved', (_e, id) => sessionStore.removeUnresolvedItem(id, true));
  ipcMain.handle('watched:clearUnresolved', () => sessionStore.clearUnresolvedWatched());
  ipcMain.handle('watched:getStatus', () => watchedMatcher.getStatus());

  // Direct synchronous subframe player control
  ipcMain.handle('player:command', async (_e, cmdPayload) => {
    injectBridgeIntoSubframes();
    return executeCommandInSubframes(cmdPayload);
  });

  // Window controls
  ipcMain.handle('win:minimize', () => {
    if (mainWindow) mainWindow.minimize();
  });
  ipcMain.handle('win:maximize', () => {
    if (!mainWindow) return false;
    if (mainWindow.isMaximized()) mainWindow.unmaximize();
    else mainWindow.maximize();
    return mainWindow.isMaximized();
  });
  ipcMain.handle('win:close', () => {
    sessionStore.saveNow();
    if (mainWindow) mainWindow.close();
  });
  ipcMain.handle('win:toggleAlwaysOnTop', () => {
    if (!mainWindow) return false;
    const next = !mainWindow.isAlwaysOnTop();
    mainWindow.setAlwaysOnTop(next);
    sessionStore.updateSettings({ alwaysOnTop: next });
    mainWindow.webContents.send('win:state', {
      maximized: mainWindow.isMaximized(),
      fullscreen: mainWindow.isFullScreen(),
      alwaysOnTop: next
    });
    return next;
  });
  ipcMain.handle('win:toggleFullscreen', () => {
    if (!mainWindow) return false;
    const next = !mainWindow.isFullScreen();
    mainWindow.setFullScreen(next);
    return next;
  });
  ipcMain.handle('win:setFullscreen', (_e, flag) => {
    if (!mainWindow) return false;
    mainWindow.setFullScreen(Boolean(flag));
    return mainWindow.isFullScreen();
  });

  ipcMain.handle('os:createDesktopShortcut', () => {
    const desktopDir = app.getPath('desktop');
    const shortcutPath = path.join(desktopDir, 'YummyOLED Anime.lnk');
    let targetExe = process.execPath;
    const candidateRootExe = path.join(PROJECT_BASE_DIR, 'YummyAnime.exe');
    if (fs.existsSync(candidateRootExe)) {
      targetExe = candidateRootExe;
    }
    const ok = shell.writeShortcutLink(shortcutPath, 'create', {
      target: targetExe,
      cwd: path.dirname(targetExe),
      description: 'YummyOLED — Anime Desktop Client (old.yummyani.me)'
    });
    return { ok, shortcutPath };
  });

  ipcMain.handle('app:getPortableInfo', () => ({
    version: app.getVersion(),
    isInstalled: IS_INSTALLED_APP,
    dataRoot: PORTABLE_DATA_ROOT,
    modelsRoot: MODELS_ROOT,
    isPackaged: app.isPackaged,
    exePath: process.execPath
  }));

  // GitHub Repository Auto-Update Handlers
  ipcMain.handle('updater:check', () => updaterService.checkForUpdates());
  ipcMain.handle('updater:apply', () =>
    updaterService.downloadAndApplyUpdate(() => {
      sessionStore.saveNow();
      app.quit();
    })
  );
  ipcMain.handle('os:openExternal', (_e, url) => {
    if (url && /^https?:\/\//i.test(url)) {
      shell.openExternal(url);
      return true;
    }
    return false;
  });
}

async function runAutomatedSelfTest() {
  const results = {};
  try {
    const gpu = await detectGpuCapabilities();
    results.gpu = gpu;

    results.adblockBlocksAds =
      shouldBlockRequest('https://mc.yandex.ru/watch/123', 'script') === true &&
      shouldBlockRequest('https://player.example.com/vast.xml?id=1', 'xhr') === true;
    results.adblockAllowsMedia =
      shouldBlockRequest('https://p12.solodcdn.com/hls/manifest.m3u8', 'media') === false;

    const violet = await apiService.getAnimeDetails(1506);
    const ep1Video = violet.videos.find((v) => String(v.number) === '1');
    const skipsEp1 = await streamExtractor.resolveEpisodeSkips({
      animeId: violet.anime_id,
      malId: violet.remote_ids?.myanimelist_id,
      episode: '1',
      videoObj: ep1Video,
      allVideos: violet.videos
    });
    results.skipsResolved = skipsEp1;

    const streamEp1 = await streamExtractor.resolveEpisodeStream({
      videoObj: ep1Video,
      allVideos: violet.videos,
      preferredQuality: '720'
    });
    results.streamResolved = Boolean(streamEp1 && streamEp1.bestUrl && streamEp1.bestUrl.includes('.m3u8'));

    // Verify Arbitrary Multi-Format Parser + Typo-Tolerant Background Matcher + Auto-Watched Episode Rule
    const sampleMixedList = [
      'Вайлет Эвергарден, Тетрать смерти (10/10); Атака тетанов',
      '1. Магичекая битва 2) Клинок расекающий демонов',
      '• НесуществующееАнимеХХХ999888'
    ].join('\n');
    const parsedCheck = parseArbitraryAnimeInput(sampleMixedList);
    results.parsedCountOk = parsedCheck.length === 6;

    watchedMatcher.enqueueBulkText(sampleMixedList);
    const waitStart = Date.now();
    while (watchedMatcher.getStatus().running && Date.now() - waitStart < 25000) {
      await new Promise((r) => setTimeout(r, 200));
    }
    const stAfterImport = sessionStore.getState();
    const matchedTitles = (stAfterImport.watchedAnime || []).map((w) => w.title.toLowerCase());
    const unresolvedQueries = (stAfterImport.unresolvedWatched || [])
      .filter((u) => u.status === 'not_found')
      .map((u) => u.rawQuery);

    results.typoMatcherVerify = {
      matchedCount: stAfterImport.watchedAnime.length,
      matchedSample: stAfterImport.watchedAnime.map((w) => ({ title: w.title, from: w.matchedQuery })),
      unresolvedQueries,
      foundDeathNote: matchedTitles.some((t) => t.includes('тетрадь смерти')),
      foundViolet: matchedTitles.some((t) => t.includes('вайолет эвергарден')),
      foundTitan: matchedTitles.some((t) => t.includes('атака титанов')),
      flaggedUnknown: unresolvedQueries.some((q) => q.includes('НесуществующееАнимеХХХ999888'))
    };

    // Verify Auto-Watched rule when all episodes of an anime are checked at least once
    const fakeId = 999001;
    sessionStore.recordEpisodeChecked(fakeId, '1', {
      title: 'Тест Авто-Просмотра',
      availableEpisodes: ['1', '2', '3'],
      totalEpisodes: 3
    });
    const notYetWatched = !sessionStore.getState().watchedAnime.some((w) => w.animeId === fakeId);
    sessionStore.recordEpisodeChecked(fakeId, '2', { availableEpisodes: ['1', '2', '3'] });
    sessionStore.recordEpisodeChecked(fakeId, '3', { availableEpisodes: ['1', '2', '3'] });
    const autoMarkedWatchedAfterAllChecked = sessionStore
      .getState()
      .watchedAnime.some((w) => w.animeId === fakeId && w.source === 'auto');
    sessionStore.removeWatchedAnime(fakeId);
    results.autoWatchedVerify = { notYetWatched, autoMarkedWatchedAfterAllChecked };

    await new Promise((r) => setTimeout(r, 1500));
    const uiCheck = await mainWindow.webContents.executeJavaScript(`
      (async () => {
        const eng = window.__yummyGpuEngine;
        // 1. Verify ZERO background GPU / script load on startup
        const idleStartup = {
          anime4kNotLoadedYet: typeof window.Anime4KWebGPU === 'undefined',
          hlsNotLoadedYet: typeof window.Hls === 'undefined',
          gpuDeviceNullOnBoot: eng.device === null,
          loopInactiveOnBoot: eng.isLoopActive === false
        };

        // 2. Verify AI panel is positioned UNDER #playerStage & follows progressive disclosure UX
        const stage = document.getElementById('playerStage');
        const aiPanel = document.getElementById('aiUnderPlayerPanel');
        const toggle = document.getElementById('aiMasterToggle');
        const pills = document.getElementById('aiPresetPillsWrap');
        const customDrawer = document.getElementById('aiCustomDrawer');
        const recBtn = document.getElementById('aiPresetRecommendedBtn');
        const custBtn = document.getElementById('aiPresetCustomBtn');

        const isUnderPlayer = Boolean(stage.compareDocumentPosition(aiPanel) & Node.DOCUMENT_POSITION_FOLLOWING);
        const defaultOffClean =
          toggle.checked === false &&
          pills.classList.contains('hidden') &&
          customDrawer.classList.contains('hidden');

        // Simulate turning toggle ON -> Recommended mode active, Custom drawer STILL hidden!
        toggle.checked = true;
        await toggle.onchange({ target: toggle });
        const recommendedClean =
          !pills.classList.contains('hidden') &&
          recBtn.classList.contains('active') &&
          customDrawer.classList.contains('hidden');

        // Simulate clicking Custom -> Custom drawer appears!
        await custBtn.onclick();
        const customRevealed =
          custBtn.classList.contains('active') &&
          !customDrawer.classList.contains('hidden');

        // Turn back OFF -> Everything hidden & engine stopped (isLoopActive === false)!
        toggle.checked = false;
        await toggle.onchange({ target: toggle });
        const turnedOffClean =
          pills.classList.contains('hidden') &&
          customDrawer.classList.contains('hidden') &&
          eng.isLoopActive === false;

        // 3. Verify pure Anime4K + Line-Art Upscaler WGSL compilation & NO FrameGen controls in DOM
        await eng.ensureAnime4kLoaded();
        await eng.ensureHlsLoaded();
        const device = await eng.ensureDevice();
        await eng.ensureShadersLoaded();
        device.pushErrorScope('validation');
        const mUp = device.createShaderModule({ code: eng.upscaleShaderCode });
        device.createRenderPipeline({
          layout: 'auto',
          vertex: { module: mUp, entryPoint: 'vsMain' },
          fragment: { module: mUp, entryPoint: 'fsMain', targets: [{ format: 'rgba8unorm' }] }
        });
        const err = await device.popErrorScope();
        eng.stop();

        const noFrameGenUi = document.getElementById('aiCustomFrameGenCheck') === null;

        // 4. Verify Episode-Completion Reset in SessionStore (watching Ep 1 to 1415/1422 resets saved resume time to 0 so re-opening/switching never jumps to end!)
        await window.yummyAPI.updateProgress({
          animeId: 1506,
          title: 'Вайолет Эвергарден',
          episode: '1',
          currentTime: 1415,
          duration: 1422,
          fromPlayback: false
        });
        const stAfterFinish = await window.yummyAPI.getState();
        const finishedEpResetToZero = (stAfterFinish.animePreferences['1506']?.times?.['1'] || 0) === 0;
        await window.yummyAPI.removeFromStack(1506);

        // 5. Verify SVG HUD controls & Infinite Scroll sentinels
        const playBtnStyle = getComputedStyle(document.getElementById('hudPlayBtn'));
        const hasSvgHud =
          Boolean(document.querySelector('#hudPlayBtn svg')) &&
          (playBtnStyle.display === 'flex' || playBtnStyle.display === 'inline-flex') &&
          playBtnStyle.alignItems === 'center' &&
          playBtnStyle.justifyContent === 'center';
        const hasSmoothSkipOverlay = Boolean(document.getElementById('skipAnimOverlay'));
        const infiniteScrollReady =
          document.getElementById('catalogLoadMoreBtn') === null &&
          Boolean(document.getElementById('catalogInfiniteSentinel')) &&
          Boolean(document.getElementById('homeInfiniteSentinel')) &&
          Boolean(document.getElementById('similarInfiniteSentinel')) &&
          Boolean(document.getElementById('scheduleInfiniteSentinel'));

        const hdrStyle = getComputedStyle(document.querySelector('.settings-header-centered'));
        const updaterUiReady =
          Boolean(document.getElementById('navUpdateBtn')) &&
          Boolean(document.getElementById('updateModal')) &&
          Boolean(document.getElementById('view-watched')) &&
          Boolean(document.getElementById('watchedBulkInput')) &&
          Boolean(document.getElementById('stageEscapeToolbar')) &&
          Boolean(document.getElementById('stageErrorOverlay')) &&
          Boolean(document.getElementById('hudEpisodeSelect')) &&
          typeof window.yummyAPI.checkForUpdates === 'function' &&
          typeof window.yummyAPI.onWindowEscape === 'function' &&
          typeof window.yummyAPI.importWatchedBulk === 'function';

        // 6. Verify Fix #2 (Auto-Marathon keeps Custom Direct Player & HUD across Esc + manual episode switches!)
        // and Fix #1 (Error overlay + Esc always collapses fullscreen without hanging!)
        await window.__yummyOpenAnime(1506);
        await new Promise((r) => setTimeout(r, 900));

        // Start Auto-Marathon
        document.getElementById('marathonFullscreenBtn').click();
        for (let i = 0; i < 25 && document.getElementById('nativePlayerWrap').classList.contains('hidden'); i++) {
          await new Promise((r) => setTimeout(r, 200));
        }
        const ep1CustomActive =
          document.body.classList.contains('stage-fullscreen') &&
          !document.getElementById('nativePlayerWrap').classList.contains('hidden') &&
          !document.getElementById('hudMarathonBadge').classList.contains('hidden');

        // Press Esc to minimize fullscreen (like a user going to click an episode manually)
        document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
        await new Promise((r) => setTimeout(r, 300));
        const escMinimizedOk = !document.body.classList.contains('stage-fullscreen');
        const marathonSurvivedEsc =
          !document.getElementById('stopMarathonBtn').classList.contains('hidden') &&
          !document.getElementById('nativePlayerWrap').classList.contains('hidden');

        // Click Episode 2 tile manually -> Custom Player & HUD MUST stay active!
        const ep2Btn = Array.from(document.querySelectorAll('#episodesGrid .ep-btn')).find(
          (b) => b.textContent.trim() === '2'
        );
        if (ep2Btn) ep2Btn.click();
        await new Promise((r) => setTimeout(r, 350));
        for (let i = 0; i < 25 && document.getElementById('nativePlayerWrap').classList.contains('hidden'); i++) {
          await new Promise((r) => setTimeout(r, 200));
        }
        const ep2StayedCustom =
          !document.getElementById('nativePlayerWrap').classList.contains('hidden') &&
          !document.getElementById('hudMarathonBadge').classList.contains('hidden') &&
          document.getElementById('hudEpisodeSelect').value === '2';

        // Switch Episode 3 via in-HUD selector -> Custom Player & HUD MUST stay active!
        const hudSel = document.getElementById('hudEpisodeSelect');
        hudSel.value = '3';
        hudSel.onchange();
        await new Promise((r) => setTimeout(r, 350));
        for (let i = 0; i < 25 && document.getElementById('nativePlayerWrap').classList.contains('hidden'); i++) {
          await new Promise((r) => setTimeout(r, 200));
        }
        const ep3StayedCustom =
          !document.getElementById('nativePlayerWrap').classList.contains('hidden') &&
          document.getElementById('hudEpisodeSelect').value === '3';

        // Re-expand Marathon via toolbar button & verify iframe-forwarded Escape collapses immediately
        document.getElementById('marathonFullscreenBtn').click();
        await new Promise((r) => setTimeout(r, 250));
        window.postMessage({ __yummyBridgeKey: 'Escape' }, '*');
        await new Promise((r) => setTimeout(r, 250));
        const iframeEscForwardedOk = !document.body.classList.contains('stage-fullscreen');

        // Return to Home cleanly
        document.getElementById('animeBackBtn').click();
        await new Promise((r) => setTimeout(r, 150));
        const marathonFixesOk =
          ep1CustomActive &&
          escMinimizedOk &&
          marathonSurvivedEsc &&
          ep2StayedCustom &&
          ep3StayedCustom &&
          iframeEscForwardedOk;
        return {
          bodyBg: getComputedStyle(document.body).backgroundColor,
          idleStartup,
          isUnderPlayer,
          defaultOffClean,
          recommendedClean,
          customRevealed,
          turnedOffClean,
          noFrameGenUi,
          finishedEpResetToZero,
          wgslCompiledOk: err === null,
          wgslError: err ? err.message : null,
          hasSvgHud,
          hasSmoothSkipOverlay,
          infiniteScrollReady,
          updaterUiReady,
          marathonFixesOk,
          settingsHeaderAlign: hdrStyle.textAlign
        };
      })()
    `);
    results.ui = uiCheck;

    results.ok =
      results.adblockBlocksAds &&
      results.adblockAllowsMedia &&
      results.streamResolved &&
      results.parsedCountOk &&
      results.typoMatcherVerify.foundDeathNote &&
      results.typoMatcherVerify.foundViolet &&
      results.typoMatcherVerify.foundTitan &&
      results.typoMatcherVerify.flaggedUnknown &&
      results.autoWatchedVerify.notYetWatched &&
      results.autoWatchedVerify.autoMarkedWatchedAfterAllChecked &&
      gpu.hasAnime4KModels &&
      gpu.hasUpscaleShader &&
      !fs.existsSync(path.join(MODELS_ROOT, 'framegen')) &&
      uiCheck.bodyBg === 'rgb(0, 0, 0)' &&
      uiCheck.idleStartup.anime4kNotLoadedYet &&
      uiCheck.idleStartup.gpuDeviceNullOnBoot &&
      uiCheck.idleStartup.loopInactiveOnBoot &&
      uiCheck.isUnderPlayer &&
      uiCheck.defaultOffClean &&
      uiCheck.recommendedClean &&
      uiCheck.customRevealed &&
      uiCheck.turnedOffClean &&
      uiCheck.noFrameGenUi &&
      uiCheck.finishedEpResetToZero &&
      uiCheck.wgslCompiledOk &&
      uiCheck.hasSvgHud &&
      uiCheck.hasSmoothSkipOverlay &&
      uiCheck.infiniteScrollReady &&
      uiCheck.updaterUiReady &&
      uiCheck.marathonFixesOk &&
      uiCheck.settingsHeaderAlign === 'center';

    console.log('SELFTEST_RESULT:' + JSON.stringify(results));
    app.exit(results.ok ? 0 : 1);
  } catch (err) {
    console.error('SELFTEST_ERROR:', err);
    app.exit(2);
  }
}

async function runCaptureScreenshotsMode() {
  try {
    const outDir = path.join(PROJECT_BASE_DIR, 'assets', 'screenshots');
    fs.mkdirSync(outDir, { recursive: true });

    // Clear isolated screenshot profile for deterministic showcase state
    sessionStore.clearStack();
    sessionStore.state.watchedAnime = [];
    sessionStore.state.unresolvedWatched = [];

    // Seed realistic Active Stack & Watched showcase data via real API details & typo-tolerant matcher
    const violet = await apiService.getAnimeDetails(1506);
    const topItems = await apiService.queryCatalog({ sort: 'top', limit: 6, offset: 0 });
    const stackSeed1 = topItems[0] || violet;
    const stackSeed2 = topItems[1] || violet;

    sessionStore.updateProgress({
      animeId: violet.anime_id,
      animeUrl: violet.anime_url || '',
      title: violet.title,
      poster: violet.poster?.card || violet.poster?.big || '',
      year: violet.year,
      type: violet.type?.shortname || 'ТВ',
      rating: Number(violet.rating?.average || 0).toFixed(1),
      totalEpisodes: violet.episodes?.count || 13,
      airedEpisodes: violet.episodes?.aired || 13,
      episode: '5',
      dubbing: 'Студийная Банда',
      player: 'Плеер Kodik',
      currentTime: 764,
      duration: 1440,
      pinned: true,
      forceStack: true
    });

    if (stackSeed1 && stackSeed1.anime_id !== violet.anime_id) {
      sessionStore.updateProgress({
        animeId: stackSeed1.anime_id,
        animeUrl: stackSeed1.anime_url || '',
        title: stackSeed1.title,
        poster: stackSeed1.poster?.card || stackSeed1.poster?.big || '',
        year: stackSeed1.year,
        type: stackSeed1.type?.shortname || 'ТВ',
        rating: Number(stackSeed1.rating?.average || 0).toFixed(1),
        totalEpisodes: stackSeed1.episodes?.count || 12,
        airedEpisodes: stackSeed1.episodes?.aired || 12,
        episode: '3',
        dubbing: 'AniLibria',
        player: 'Плеер Kodik',
        currentTime: 412,
        duration: 1420,
        forceStack: true
      });
    }
    if (stackSeed2 && stackSeed2.anime_id !== violet.anime_id) {
      sessionStore.markAllEpisodesWatched({
        animeId: stackSeed2.anime_id,
        animeUrl: stackSeed2.anime_url || '',
        title: stackSeed2.title,
        poster: stackSeed2.poster?.card || stackSeed2.poster?.big || '',
        year: stackSeed2.year,
        type: stackSeed2.type?.shortname || 'ТВ',
        rating: Number(stackSeed2.rating?.average || 0).toFixed(1),
        totalEpisodes: stackSeed2.episodes?.count || 12,
        episodes: ['1', '2', '3', '4', '5', '6', '7', '8', '9', '10', '11', '12']
      });
    }

    // Run real typo-tolerant import to populate Watched + 1 realistic unresolved item
    watchedMatcher.enqueueBulkText(
      'Тетрать смерти (10/10), Атака тетанов, Магичекая битва; Клинок расекающий демонов\nНеизвестныйТайтлДляПримера2099'
    );
    const t0 = Date.now();
    while (watchedMatcher.getStatus().running && Date.now() - t0 < 25000) {
      await new Promise((r) => setTimeout(r, 200));
    }

    const waitImagesReady = async (delayMs = 1200) => {
      await new Promise((r) => setTimeout(r, delayMs));
      await mainWindow.webContents.executeJavaScript(`
        (async () => {
          if (document.activeElement && document.activeElement.blur) {
            document.activeElement.blur();
          }
          const imgs = Array.from(document.querySelectorAll('img')).filter((img) => img.src);
          for (const img of imgs) {
            img.loading = 'eager';
          }
          await Promise.all(
            imgs.map((img) =>
              img.complete && img.naturalWidth > 0
                ? img.decode().catch(() => {})
                : new Promise((res) => {
                    img.addEventListener('load', () => img.decode().catch(() => {}).finally(res), { once: true });
                    img.addEventListener('error', res, { once: true });
                    setTimeout(res, 4000);
                  })
            )
          );
        })()
      `);
      await new Promise((r) => setTimeout(r, 400));
    };

    const snap = async (fileName) => {
      const img = await mainWindow.webContents.capturePage();
      const target = path.join(outDir, fileName);
      fs.writeFileSync(target, img.toPNG());
      console.log('CAPTURED:', target, fs.statSync(target).size, 'bytes');
    };

    // Reload UI with seeded state
    await mainWindow.webContents.executeJavaScript(`window.location.reload()`);
    await waitImagesReady(2400);

    // 1. Home & Recommendations
    await snap('01-home.png');

    // 2. Catalog & Filters (set compact top scroll so both full filter controls AND full poster row are visible)
    await mainWindow.webContents.executeJavaScript(`
      document.querySelector('.nav-btn[data-view="catalog"]').click();
      document.getElementById('catalogFilterPanel').classList.remove('hidden');
    `);
    await waitImagesReady(2400);
    await mainWindow.webContents.executeJavaScript(`
      document.getElementById('mainViewport').scrollTop = 95;
    `);
    await waitImagesReady(500);
    await snap('02-catalog.png');

    // 3. Watched Section (with Smart Import Studio, Unresolved Alert, AND full Typo-Corrected Cards!)
    await mainWindow.webContents.executeJavaScript(`
      document.querySelector('.nav-btn[data-view="watched"]').click();
      document.getElementById('watchedImportCard').classList.remove('hidden');
      document.getElementById('watchedBulkInput').style.minHeight = '64px';
      document.getElementById('watchedBulkInput').rows = 2;
      document.getElementById('watchedBulkInput').value = 'Вайлет Эвергарден, Код Гиасс; 1. Фрирен 2. Человек бензопила';
      document.getElementById('watchedBulkInput').dispatchEvent(new Event('input'));
    `);
    await waitImagesReady(2200);
    await mainWindow.webContents.executeJavaScript(`
      document.getElementById('mainViewport').scrollTop = 75;
    `);
    await waitImagesReady(400);
    await snap('03-watched.png');

    // 4. Active Watch Stack
    await mainWindow.webContents.executeJavaScript(`
      document.querySelector('.nav-btn[data-view="stack"]').click();
    `);
    await waitImagesReady(1400);
    await snap('04-stack.png');

    // 5. Ongoing Schedule
    await mainWindow.webContents.executeJavaScript(`
      document.querySelector('.nav-btn[data-view="schedule"]').click();
    `);
    await waitImagesReady(2200);
    await snap('05-schedule.png');

    // 6. Anime Details, Multi-Player HUD, AI Anime4K Upscale Panel & Episodes Grid
    const epShotUrl =
      violet.random_screenshots?.[0]?.sizes?.full ||
      violet.random_screenshots?.[0]?.sizes?.common ||
      violet.poster?.huge ||
      violet.poster?.big ||
      '';
    await mainWindow.webContents.executeJavaScript(`
      document.querySelector('#fullStackList .btn-stack-play, #homeStackGrid .btn-stack-play')?.click();
    `);
    await waitImagesReady(2800);
    await mainWindow.webContents.executeJavaScript(`
      (function() {
        const shot = ${JSON.stringify(epShotUrl)};
        document.getElementById('animePlayerIframe')?.classList.add('hidden');
        document.getElementById('playerPlaceholder')?.classList.add('hidden');
        const wrap = document.getElementById('nativePlayerWrap');
        wrap.classList.remove('hidden', 'hud-idle');
        const vid = document.getElementById('nativeVideoEl');
        if (shot) {
          vid.poster = shot;
          wrap.style.backgroundImage = 'url(' + JSON.stringify(shot) + ')';
          wrap.style.backgroundSize = 'cover';
          wrap.style.backgroundPosition = 'center';
        }
        document.getElementById('hudEpTitle').textContent = 'Вайолет Эвергарден — Серия 5 (Студийная Банда)';
        document.getElementById('hudGpuBadge').classList.remove('hidden');
        document.getElementById('hudGpuBadge').textContent = '⚡ Anime4K HQ 2x (1440p)';
        document.getElementById('hudTimelineFill').style.width = '53%';
        document.getElementById('hudTimelineOp').classList.remove('hidden');
        document.getElementById('hudTimelineOp').style.left = '6%';
        document.getElementById('hudTimelineOp').style.width = '6.2%';
        document.getElementById('hudTimeText').textContent = '12:44 / 24:09';
        document.getElementById('hudQualitySelect').innerHTML = '<option>1080p FHD</option>';

        document.getElementById('aiPresetPillsWrap').classList.remove('hidden');
        document.getElementById('aiMasterToggle').checked = true;
        document.getElementById('aiUnderStatusText').textContent = 'Включено (Рекомендуемые: Anime4K HQ 2x) • WebGPU';
        document.getElementById('gpuLiveFpsBadge').classList.remove('hidden');
        document.getElementById('gpuLiveFpsBadge').textContent = '⚡ 1440p • Anime4K HQ 2x';
        document.getElementById('mainViewport').scrollTop = 365;
      })();
    `);
    await waitImagesReady(1000);
    await snap('06-player.png');

    // 7. Symmetrical Settings & Marathon Options
    await mainWindow.webContents.executeJavaScript(`
      document.querySelector('.nav-btn[data-view="settings"]').click();
    `);
    await waitImagesReady(900);
    await snap('07-settings.png');

    console.log('SCREENSHOTS_DONE');
    app.exit(0);
  } catch (err) {
    console.error('SCREENSHOT_ERROR:', err);
    app.exit(1);
  }
}

app.whenReady().then(async () => {
  sessionStore = new SessionStore(PORTABLE_DATA_ROOT);
  apiService = new ApiService();
  streamExtractor = new StreamExtractor();
  downloadManager = new DownloadManager({
    ffmpegPath: path.join(MODELS_ROOT, 'bin', 'ffmpeg.exe'),
    streamExtractor,
    onUpdate: (jobs) => {
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send('download:update', jobs);
      }
    }
  });
  updaterService = new UpdaterService({
    currentVersion: app.getVersion(),
    tempDir: TEMP_DIR,
    installDir: EXE_DIR,
    isPackaged: app.isPackaged,
    onStatus: (status) => {
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send('updater:status', status);
      }
    }
  });
  watchedMatcher = new WatchedMatcherService({
    apiService,
    sessionStore,
    onStatus: (status) => {
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send('watched:status', status);
      }
    }
  });
  if (!IS_SELFTEST && !IS_SCREENSHOT_MODE) {
    watchedMatcher.resumePendingOnStartup();
  }

  setupNetworkProtection(session.defaultSession, sessionStore, {
    onAdBlocked: (total, url) => {
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send('adblock:blocked', { total, url });
      }
    },
    onStreamCaptured: (streamUrl) => {
      lastCapturedStreamUrl = streamUrl;
    }
  });

  registerIpcHandlers();
  await createMainWindow();
});

app.on('before-quit', () => {
  if (bridgeInterval) clearInterval(bridgeInterval);
  if (sessionStore) sessionStore.saveNow();
  if (localServer) {
    try {
      localServer.close();
    } catch (_) {}
  }
});

app.on('window-all-closed', () => {
  app.quit();
});
