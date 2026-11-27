const { app, BrowserWindow, ipcMain, session, shell, dialog } = require('electron');
const http = require('http');
const fs = require('fs');
const path = require('path');
const { SessionStore } = require('./sessionStore');
const { ApiService } = require('./apiService');
const { StreamExtractor } = require('./streamExtractor');
const { DownloadManager } = require('./downloadManager');
const { UpdaterService } = require('./updaterService');
const { setupNetworkProtection, shouldBlockRequest, CHILD_FRAME_BRIDGE_SCRIPT } = require('./adblock');

const IS_SELFTEST = process.argv.includes('--selftest');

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

// Standard Windows LocalAppData storage when installed via Setup; project-local user_data/ when portable/dev
const PORTABLE_DATA_ROOT = IS_INSTALLED_APP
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
      allowRunningInsecureContent: false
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
  mainWindow.webContents.on('did-frame-finish-load', (_event, _isMainFrame, frameProcessId, frameRoutingId) => {
    if (!_isMainFrame) {
      injectBridgeIntoSubframes();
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
    if (!IS_SELFTEST) {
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
    streamExtractor.resolveEpisodeStream({
      ...payload,
      liveCapturedUrl: lastCapturedStreamUrl
    })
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
  ipcMain.handle('session:toggleEpisodeWatched', (_e, animeId, ep) =>
    sessionStore.toggleEpisodeWatched(animeId, ep)
  );
  ipcMain.handle('session:updateSettings', (_e, patch) => sessionStore.updateSettings(patch));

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
          typeof window.yummyAPI.checkForUpdates === 'function' &&
          typeof window.yummyAPI.applyUpdate === 'function';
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
          settingsHeaderAlign: hdrStyle.textAlign
        };
      })()
    `);
    results.ui = uiCheck;

    results.ok =
      results.adblockBlocksAds &&
      results.adblockAllowsMedia &&
      results.streamResolved &&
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
      uiCheck.settingsHeaderAlign === 'center';

    console.log('SELFTEST_RESULT:' + JSON.stringify(results));
    app.exit(results.ok ? 0 : 1);
  } catch (err) {
    console.error('SELFTEST_ERROR:', err);
    app.exit(2);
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
