const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('yummyAPI', {
  // Data & Catalog API
  getFeed: (watches) => ipcRenderer.invoke('api:getFeed', watches),
  getGenres: () => ipcRenderer.invoke('api:getGenres'),
  queryCatalog: (filters) => ipcRenderer.invoke('api:queryCatalog', filters),
  searchQuick: (query, limit, offset) => ipcRenderer.invoke('api:searchQuick', query, limit, offset),
  getAnimeDetails: (idOrSlug) => ipcRenderer.invoke('api:getAnimeDetails', idOrSlug),
  getAnimeVideos: (animeId) => ipcRenderer.invoke('api:getAnimeVideos', animeId),
  getRecommendations: (animeId, limit, offset) =>
    ipcRenderer.invoke('api:getRecommendations', animeId, limit, offset),
  getSmartRecommendations: (stackIds) => ipcRenderer.invoke('api:getSmartRecommendations', stackIds),
  getSchedule: () => ipcRenderer.invoke('api:getSchedule'),

  // Direct Stream, Skip Timings & GPU Capabilities
  resolveStream: (payload) => ipcRenderer.invoke('stream:resolve', payload),
  resolveSkips: (payload) => ipcRenderer.invoke('stream:resolveSkips', payload),
  getGpuInfo: () => ipcRenderer.invoke('gpu:getInfo'),

  // Whole-Anime Batch Downloader
  pickDownloadFolder: () => ipcRenderer.invoke('download:pickFolder'),
  startAnimeDownload: (payload) => ipcRenderer.invoke('download:startAnime', payload),
  cancelDownload: (jobId) => ipcRenderer.invoke('download:cancel', jobId),
  clearFinishedDownloads: () => ipcRenderer.invoke('download:clearFinished'),
  getDownloadJobs: () => ipcRenderer.invoke('download:getJobs'),
  openPathInExplorer: (targetPath) => ipcRenderer.invoke('os:openPath', targetPath),

  // Session & Active Stack
  getState: () => ipcRenderer.invoke('session:getState'),
  updateProgress: (payload) => ipcRenderer.invoke('session:updateProgress', payload),
  addToStack: (animeItem) => ipcRenderer.invoke('session:addToStack', animeItem),
  removeFromStack: (animeId) => ipcRenderer.invoke('session:removeFromStack', animeId),
  togglePinStack: (animeId) => ipcRenderer.invoke('session:togglePinStack', animeId),
  clearStack: () => ipcRenderer.invoke('session:clearStack'),
  toggleEpisodeWatched: (animeId, ep, meta) =>
    ipcRenderer.invoke('session:toggleEpisodeWatched', animeId, ep, meta),
  recordEpisodeChecked: (animeId, ep, meta) =>
    ipcRenderer.invoke('session:recordEpisodeChecked', animeId, ep, meta),
  markAllEpisodesWatched: (payload) => ipcRenderer.invoke('session:markAllEpisodesWatched', payload),
  updateSettings: (patch) => ipcRenderer.invoke('session:updateSettings', patch),

  // Watched Anime Collection & Smart Background Import
  toggleWatchedAnime: (animePayload) => ipcRenderer.invoke('watched:toggle', animePayload),
  removeWatchedAnime: (animeId) => ipcRenderer.invoke('watched:remove', animeId),
  importWatchedBulk: (rawText) => ipcRenderer.invoke('watched:importBulk', rawText),
  retryUnresolvedWatched: (id, newQuery) => ipcRenderer.invoke('watched:retryUnresolved', id, newQuery),
  acceptUnresolvedGuess: (id) => ipcRenderer.invoke('watched:acceptGuess', id),
  removeUnresolvedWatched: (id) => ipcRenderer.invoke('watched:removeUnresolved', id),
  clearUnresolvedWatched: () => ipcRenderer.invoke('watched:clearUnresolved'),
  getWatchedMatcherStatus: () => ipcRenderer.invoke('watched:getStatus'),
  onWatchedMatcherStatus: (cb) => {
    const handler = (_event, status) => cb(status);
    ipcRenderer.on('watched:status', handler);
    return () => ipcRenderer.removeListener('watched:status', handler);
  },

  // Player iframe bridge commands (direct synchronous seek / deltaSeek / play inside cross-origin frames)
  playerCommand: (cmdPayload) => ipcRenderer.invoke('player:command', cmdPayload),

  // Window & Desktop controls
  windowMinimize: () => ipcRenderer.invoke('win:minimize'),
  windowMaximize: () => ipcRenderer.invoke('win:maximize'),
  windowClose: () => ipcRenderer.invoke('win:close'),
  windowToggleAlwaysOnTop: () => ipcRenderer.invoke('win:toggleAlwaysOnTop'),
  windowToggleFullscreen: () => ipcRenderer.invoke('win:toggleFullscreen'),
  windowSetFullscreen: (flag) => ipcRenderer.invoke('win:setFullscreen', flag),
  createDesktopShortcut: () => ipcRenderer.invoke('os:createDesktopShortcut'),
  openExternalUrl: (url) => ipcRenderer.invoke('os:openExternal', url),
  getPortableInfo: () => ipcRenderer.invoke('app:getPortableInfo'),

  // Auto-Updater (GitHub ClearName666/Yummy)
  checkForUpdates: () => ipcRenderer.invoke('updater:check'),
  applyUpdate: () => ipcRenderer.invoke('updater:apply'),
  onUpdaterStatus: (cb) => {
    const handler = (_event, status) => cb(status);
    ipcRenderer.on('updater:status', handler);
    return () => ipcRenderer.removeListener('updater:status', handler);
  },

  // Real-time Main -> Renderer events
  onAdBlocked: (cb) => {
    const handler = (_event, data) => cb(data);
    ipcRenderer.on('adblock:blocked', handler);
    return () => ipcRenderer.removeListener('adblock:blocked', handler);
  },
  onWindowState: (cb) => {
    const handler = (_event, state) => cb(state);
    ipcRenderer.on('win:state', handler);
    return () => ipcRenderer.removeListener('win:state', handler);
  },
  onWindowEscape: (cb) => {
    const handler = () => cb();
    ipcRenderer.on('win:escape', handler);
    return () => ipcRenderer.removeListener('win:escape', handler);
  },
  onWindowF11: (cb) => {
    const handler = () => cb();
    ipcRenderer.on('win:f11', handler);
    return () => ipcRenderer.removeListener('win:f11', handler);
  },
  onDownloadUpdate: (cb) => {
    const handler = (_event, jobs) => cb(jobs);
    ipcRenderer.on('download:update', handler);
    return () => ipcRenderer.removeListener('download:update', handler);
  }
});
