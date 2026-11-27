const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');

const GITHUB_OWNER = 'ClearName666';
const GITHUB_REPO = 'Yummy';
const RELEASES_LATEST_API = `https://api.github.com/repos/${GITHUB_OWNER}/${GITHUB_REPO}/releases/latest`;
const REPO_URL = `https://github.com/${GITHUB_OWNER}/${GITHUB_REPO}`;

function parseVersionParts(verStr) {
  const cleaned = String(verStr || '0.0.0')
    .trim()
    .replace(/^v/i, '')
    .split('-')[0];
  return cleaned.split('.').map((x) => parseInt(x, 10) || 0);
}

function compareSemver(a, b) {
  const pa = parseVersionParts(a);
  const pb = parseVersionParts(b);
  const len = Math.max(pa.length, pb.length, 3);
  for (let i = 0; i < len; i++) {
    const va = pa[i] || 0;
    const vb = pb[i] || 0;
    if (va > vb) return 1;
    if (va < vb) return -1;
  }
  return 0;
}

class UpdaterService {
  constructor({ currentVersion, tempDir, installDir, isPackaged, onStatus }) {
    this.currentVersion = currentVersion || '1.0.0';
    this.tempDir = tempDir;
    this.installDir = installDir;
    this.isPackaged = Boolean(isPackaged);
    this.onStatus = onStatus;
    this.latestInfo = null;
    this.downloading = false;
  }

  _emit(statusObj) {
    if (typeof this.onStatus === 'function') {
      this.onStatus(statusObj);
    }
  }

  async checkForUpdates() {
    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 10000);
      const res = await fetch(RELEASES_LATEST_API, {
        headers: {
          Accept: 'application/vnd.github+json',
          'User-Agent': `YummyOLED-Updater/${this.currentVersion}`
        },
        signal: controller.signal
      });
      clearTimeout(timer);

      if (!res.ok) {
        return {
          checked: true,
          updateAvailable: false,
          currentVersion: this.currentVersion,
          latestVersion: this.currentVersion,
          repoUrl: REPO_URL
        };
      }

      const release = await res.json();
      const latestVersion = String(release.tag_name || this.currentVersion).replace(/^v/i, '');
      const assets = Array.isArray(release.assets) ? release.assets : [];
      const setupAsset =
        assets.find((a) => /\.exe$/i.test(a.name) && /setup/i.test(a.name) && !/uninstall/i.test(a.name)) ||
        assets.find((a) => /\.exe$/i.test(a.name) && !/uninstall/i.test(a.name)) ||
        null;

      const isNewer = compareSemver(latestVersion, this.currentVersion) > 0;
      this.latestInfo = {
        checked: true,
        updateAvailable: isNewer && Boolean(setupAsset?.browser_download_url),
        currentVersion: this.currentVersion,
        latestVersion,
        releaseName: release.name || `v${latestVersion}`,
        releaseNotes: release.body || '',
        releaseUrl: release.html_url || REPO_URL,
        repoUrl: REPO_URL,
        downloadUrl: setupAsset?.browser_download_url || '',
        assetName: setupAsset?.name || `YummyOLED-Setup-${latestVersion}.exe`,
        assetSize: setupAsset?.size || 0
      };

      this._emit({ stage: 'checked', ...this.latestInfo });
      return this.latestInfo;
    } catch (err) {
      return {
        checked: false,
        updateAvailable: false,
        currentVersion: this.currentVersion,
        latestVersion: this.currentVersion,
        repoUrl: REPO_URL,
        error: err.message
      };
    }
  }

  async downloadAndApplyUpdate(appQuitCallback) {
    if (this.downloading) {
      return { ok: false, message: 'Загрузка обновления уже выполняется' };
    }
    if (!this.latestInfo || !this.latestInfo.downloadUrl) {
      await this.checkForUpdates();
    }
    if (!this.latestInfo || !this.latestInfo.downloadUrl) {
      throw new Error('Установочный файл обновления в релизе GitHub не найден');
    }

    this.downloading = true;
    fs.mkdirSync(this.tempDir, { recursive: true });
    const safeName = (this.latestInfo.assetName || 'YummyOLED-Setup.exe').replace(/[^a-zA-Z0-9._-]/g, '_');
    const destExe = path.join(this.tempDir, safeName);
    const partExe = `${destExe}.part`;

    try {
      this._emit({ stage: 'downloading', percent: 0, latestVersion: this.latestInfo.latestVersion });

      const res = await fetch(this.latestInfo.downloadUrl, {
        headers: {
          'User-Agent': `YummyOLED-Updater/${this.currentVersion}`
        }
      });
      if (!res.ok || !res.body) {
        throw new Error(`Ошибка скачивания обновления: HTTP ${res.status}`);
      }

      const totalBytes = Number(res.headers.get('content-length')) || this.latestInfo.assetSize || 0;
      let downloaded = 0;
      let lastEmitTs = 0;

      const fileStream = fs.createWriteStream(partExe);
      const reader = res.body.getReader();

      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value) {
          fileStream.write(Buffer.from(value));
          downloaded += value.byteLength;
          const now = Date.now();
          if (now - lastEmitTs > 180) {
            lastEmitTs = now;
            const pct = totalBytes > 0 ? Math.min(99, Math.round((downloaded / totalBytes) * 100)) : 50;
            this._emit({
              stage: 'downloading',
              percent: pct,
              downloadedBytes: downloaded,
              totalBytes,
              latestVersion: this.latestInfo.latestVersion
            });
          }
        }
      }

      await new Promise((resolve, reject) => {
        fileStream.end((err) => (err ? reject(err) : resolve()));
      });

      // Verify Windows MZ PE header
      const headerBuf = Buffer.alloc(2);
      const fd = fs.openSync(partExe, 'r');
      fs.readSync(fd, headerBuf, 0, 2, 0);
      fs.closeSync(fd);
      if (headerBuf[0] !== 0x4d || headerBuf[1] !== 0x5a) {
        throw new Error('Скачанный файл не является корректным исполняемым файлом Windows (.exe)');
      }

      if (fs.existsSync(destExe)) {
        try { fs.unlinkSync(destExe); } catch (_) {}
      }
      fs.renameSync(partExe, destExe);

      this._emit({ stage: 'installing', percent: 100, latestVersion: this.latestInfo.latestVersion });

      // Launch Setup silently in auto-update + relaunch mode
      const args = [
        '/S',
        '/UPDATE',
        '/RELAUNCH',
        `/PID=${process.pid}`
      ];
      if (this.isPackaged && this.installDir) {
        args.push(`/D=${this.installDir}`);
      }

      const child = spawn(destExe, args, {
        detached: true,
        stdio: 'ignore',
        windowsHide: false
      });
      child.unref();

      setTimeout(() => {
        if (typeof appQuitCallback === 'function') {
          appQuitCallback();
        }
      }, 350);

      return { ok: true };
    } catch (err) {
      this._emit({ stage: 'error', error: err.message });
      throw err;
    } finally {
      this.downloading = false;
    }
  }
}

module.exports = { UpdaterService, compareSemver, REPO_URL };
