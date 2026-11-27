const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');

function sanitizeFileName(name) {
  return String(name || 'Anime')
    .replace(/[<>:"/\\|?*\x00-\x1F]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 110);
}

class DownloadManager {
  constructor({ ffmpegPath, streamExtractor, onUpdate }) {
    this.ffmpegPath = ffmpegPath;
    this.streamExtractor = streamExtractor;
    this.onUpdate = onUpdate;
    this.jobs = [];
    this.activeProcs = new Map();
  }

  getJobs() {
    return this.jobs.map((j) => ({ ...j }));
  }

  _emit() {
    if (typeof this.onUpdate === 'function') {
      this.onUpdate(this.getJobs());
    }
  }

  /**
   * Queue and execute downloading an entire anime (all episodes in range) to a user-selected directory.
   */
  startAnimeDownload(payload) {
    const {
      animeId,
      title,
      poster,
      dubbing,
      quality = 'best',
      targetDir,
      episodes = [], // [{ number, duration, videoObj, allVideos }]
      allVideos = []
    } = payload;

    if (!targetDir) {
      throw new Error('Не выбрана папка для сохранения');
    }
    if (!episodes.length) {
      throw new Error('Нет доступных серий для скачивания');
    }

    const folderName = sanitizeFileName(
      `${title}${dubbing ? ` [${dubbing.replace(/^Озвучка\s+/i, '')}]` : ''}`
    );
    const outputDir = path.join(targetDir, folderName);
    fs.mkdirSync(outputDir, { recursive: true });

    const jobId = `dl_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
    const job = {
      id: jobId,
      animeId,
      title,
      poster: poster || '',
      dubbing: dubbing || '',
      quality,
      outputDir,
      status: 'running', // 'running' | 'completed' | 'cancelled' | 'error'
      totalEpisodes: episodes.length,
      completedEpisodes: 0,
      currentEpisode: String(episodes[0]?.number || '1'),
      currentEpisodePercent: 0,
      overallPercent: 0,
      error: null,
      createdAt: Date.now()
    };

    this.jobs.unshift(job);
    this._emit();

    this._runJob(job, episodes, allVideos).catch((err) => {
      if (job.status !== 'cancelled') {
        job.status = 'error';
        job.error = err.message || 'Ошибка загрузки';
        this._emit();
      }
    });

    return { ...job };
  }

  cancelJob(jobId) {
    const job = this.jobs.find((j) => j.id === jobId);
    if (!job) return false;
    job.status = 'cancelled';
    const proc = this.activeProcs.get(jobId);
    if (proc) {
      try {
        proc.kill('SIGKILL');
      } catch (_) {}
      this.activeProcs.delete(jobId);
    }
    this._emit();
    return true;
  }

  clearFinished() {
    this.jobs = this.jobs.filter((j) => j.status === 'running');
    this._emit();
    return this.getJobs();
  }

  async _runJob(job, episodes, allVideos) {
    const padLen = Math.max(2, String(episodes.length).length);

    for (let i = 0; i < episodes.length; i++) {
      if (job.status === 'cancelled') return;

      const epItem = episodes[i];
      const epNumStr = String(epItem.number);
      const paddedEp = /^\d+$/.test(epNumStr) ? epNumStr.padStart(padLen, '0') : sanitizeFileName(epNumStr);
      const safeTitle = sanitizeFileName(job.title);
      const finalFile = path.join(job.outputDir, `${paddedEp} - ${safeTitle} (Серия ${epNumStr}).mp4`);
      const partFile = `${finalFile}.part.mp4`;

      job.currentEpisode = epNumStr;
      job.currentEpisodePercent = 0;
      job.overallPercent = Math.round((i / episodes.length) * 100);
      this._emit();

      // Skip already completed episode file if > 1 MB
      if (fs.existsSync(finalFile) && fs.statSync(finalFile).size > 1024 * 1024) {
        job.completedEpisodes = i + 1;
        job.currentEpisodePercent = 100;
        job.overallPercent = Math.round(((i + 1) / episodes.length) * 100);
        this._emit();
        continue;
      }

      // Resolve stream URL (.m3u8 or .mp4)
      const streamInfo = await this.streamExtractor.resolveEpisodeStream({
        videoObj: epItem.videoObj,
        allVideos,
        preferredQuality: job.quality
      });

      if (job.status === 'cancelled') return;

      const durationSec = Math.max(1, Number(epItem.duration || epItem.videoObj?.duration || 1420));
      await this._downloadStreamWithFfmpeg({
        job,
        episodeIndex: i,
        totalEpisodes: episodes.length,
        streamUrl: streamInfo.chosenUrl || streamInfo.bestUrl,
        referer: streamInfo.referer || 'https://kodikplayer.com/',
        durationSec,
        partFile,
        finalFile
      });

      if (job.status === 'cancelled') return;

      job.completedEpisodes = i + 1;
      job.currentEpisodePercent = 100;
      job.overallPercent = Math.round(((i + 1) / episodes.length) * 100);
      this._emit();
    }

    if (job.status === 'running') {
      job.status = 'completed';
      job.overallPercent = 100;
      job.currentEpisodePercent = 100;
      this._emit();
    }
  }

  _downloadStreamWithFfmpeg({
    job,
    episodeIndex,
    totalEpisodes,
    streamUrl,
    referer,
    durationSec,
    partFile,
    finalFile
  }) {
    return new Promise((resolve, reject) => {
      if (!this.ffmpegPath || !fs.existsSync(this.ffmpegPath)) {
        return reject(new Error('Локальный модуль models/bin/ffmpeg.exe не найден'));
      }

      try {
        if (fs.existsSync(partFile)) fs.unlinkSync(partFile);
      } catch (_) {}

      const headersArg = `Referer: ${referer}\r\nUser-Agent: Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/134.0.0.0\r\n`;
      const args = [
        '-y',
        '-loglevel',
        'error',
        '-headers',
        headersArg,
        '-i',
        streamUrl,
        '-c',
        'copy',
        '-bsf:a',
        'aac_adtstoasc',
        '-movflags',
        '+faststart',
        '-progress',
        'pipe:1',
        partFile
      ];

      const proc = spawn(this.ffmpegPath, args, {
        windowsHide: true
      });
      this.activeProcs.set(job.id, proc);

      let stderrLog = '';
      let lastEmit = 0;

      proc.stdout.on('data', (chunk) => {
        const text = chunk.toString('utf8');
        const m = text.match(/out_time_us=(\d+)/) || text.match(/out_time_ms=(\d+)/);
        if (m) {
          const outSec = Number(m[1]) / 1_000_000;
          const pct = Math.min(99, Math.max(0, Math.round((outSec / durationSec) * 100)));
          job.currentEpisodePercent = pct;
          job.overallPercent = Math.min(
            99,
            Math.round(((episodeIndex + pct / 100) / totalEpisodes) * 100)
          );
          const now = Date.now();
          if (now - lastEmit > 350) {
            lastEmit = now;
            this._emit();
          }
        }
      });

      proc.stderr.on('data', (chunk) => {
        stderrLog += chunk.toString('utf8').slice(-600);
      });

      proc.on('error', (err) => {
        this.activeProcs.delete(job.id);
        reject(err);
      });

      proc.on('close', (code) => {
        this.activeProcs.delete(job.id);
        if (job.status === 'cancelled') {
          try {
            if (fs.existsSync(partFile)) fs.unlinkSync(partFile);
          } catch (_) {}
          return resolve();
        }
        if (code === 0 && fs.existsSync(partFile)) {
          try {
            if (fs.existsSync(finalFile)) fs.unlinkSync(finalFile);
            fs.renameSync(partFile, finalFile);
            return resolve();
          } catch (err) {
            return reject(err);
          }
        }
        reject(new Error(`FFmpeg завершился с кодом ${code}: ${stderrLog.trim() || 'ошибка потока'}`));
      });
    });
  }
}

module.exports = { DownloadManager };
