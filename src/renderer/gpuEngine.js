/**
 * YummyOLED Real-Time WebGPU Anime Upscaler (Pure Artifact-Free Spatial Upscaling)
 * - Uses strictly project-local Anime4K CNN & Line-Art models in ./models/anime4k/
 * - Zero frame interpolation / zero ghosting / zero motion artifacts
 * - Event-driven via requestVideoFrameCallback (renders ONLY when a new video frame arrives;
 *   0% GPU/CPU when paused, hidden, turned off, or outside active playback!)
 */
(() => {
  const loadedScripts = new Map();

  function loadLocalScriptOnce(src) {
    if (loadedScripts.has(src)) return loadedScripts.get(src);
    const p = new Promise((resolve, reject) => {
      const s = document.createElement('script');
      s.src = src;
      s.async = true;
      s.onload = () => resolve(true);
      s.onerror = () => {
        loadedScripts.delete(src);
        reject(new Error(`Не удалось загрузить локальный модуль ${src}`));
      };
      document.head.appendChild(s);
    });
    loadedScripts.set(src, p);
    return p;
  }

  class GpuVideoEngine {
    constructor() {
      this.device = null;
      this.upscaleShaderCode = null;
      this.runId = 0;
      this.rvfcId = null;
      this.fallbackTimer = null;
      this.isLoopActive = false;
      this.cleanupFn = null;
      this.onStats = null;
      this._cachedSampler = null;
      this._cachedBlitPipeline = null;
      this._cachedBlitFormat = null;
    }

    async ensureHlsLoaded() {
      if (typeof window.Hls === 'function') return window.Hls;
      await loadLocalScriptOnce('/models/hls/hls.min.js');
      return window.Hls;
    }

    async ensureAnime4kLoaded() {
      if (typeof window.Anime4KWebGPU === 'object') return window.Anime4KWebGPU;
      await loadLocalScriptOnce('/models/anime4k/anime4k-bundle.js');
      return window.Anime4KWebGPU;
    }

    async ensureDevice() {
      if (this.device) return this.device;
      if (!navigator.gpu) {
        throw new Error('WebGPU не поддерживается на этом устройстве');
      }
      const adapter = await navigator.gpu.requestAdapter({
        powerPreference: 'high-performance'
      });
      if (!adapter) {
        throw new Error('Дискретный WebGPU-адаптер не найден');
      }
      this.device = await adapter.requestDevice();
      this.device.lost.then(() => {
        this.device = null;
        this._cachedSampler = null;
        this._cachedBlitPipeline = null;
        this._cachedBlitFormat = null;
      });
      return this.device;
    }

    _destroyStageResources(stage) {
      if (!stage || typeof stage !== 'object') return;
      const seen = new Set();
      const visit = (obj, depth) => {
        if (!obj || typeof obj !== 'object' || seen.has(obj) || depth > 3) return;
        seen.add(obj);
        if (typeof obj.destroy === 'function' && obj !== this.device) {
          try {
            obj.destroy();
          } catch (_) {}
        }
        if (Array.isArray(obj)) {
          for (const el of obj) visit(el, depth + 1);
          return;
        }
        for (const val of Object.values(obj)) {
          if (val && typeof val === 'object') visit(val, depth + 1);
        }
      };
      visit(stage, 0);
    }

    async ensureShadersLoaded() {
      if (!this.upscaleShaderCode) {
        const res = await fetch('/models/anime4k/lineart-cas-upscale.wgsl');
        if (!res.ok) throw new Error('Не найден локальный шейдер lineart-cas-upscale.wgsl');
        this.upscaleShaderCode = await res.text();
      }
    }

    stop() {
      this.runId++;
      this.isLoopActive = false;
      if (this.fallbackTimer) {
        clearInterval(this.fallbackTimer);
        this.fallbackTimer = null;
      }
      if (typeof this.cleanupFn === 'function') {
        try {
          this.cleanupFn();
        } catch (_) {}
        this.cleanupFn = null;
      }
    }

    _buildAnime4kStage(device, inputTex, upscaleMode, vw, vh) {
      const A4K = window.Anime4KWebGPU;
      if (!A4K) return null;

      if (upscaleMode === 'anime4k-fast' && A4K.CNNx2M) {
        return new A4K.CNNx2M({ device, inputTexture: inputTex });
      }
      if (upscaleMode === 'anime4k-ultra' && A4K.CNNx2UL) {
        return new A4K.CNNx2UL({ device, inputTexture: inputTex });
      }
      if (upscaleMode === 'anime4k-mode-a' && A4K.ModeA) {
        return new A4K.ModeA({
          device,
          inputTexture: inputTex,
          nativeDimensions: { width: vw, height: vh },
          targetDimensions: { width: vw * 2, height: vh * 2 }
        });
      }
      return null;
    }

    async start({ video, canvas, upscaleMode = 'anime4k-mode-a', onStats }) {
      this.stop();
      this.onStats = onStats;

      if (!upscaleMode || upscaleMode === 'off') {
        return { active: false };
      }

      const myRunId = ++this.runId;

      const isNeuralA4k =
        upscaleMode === 'anime4k-mode-a' ||
        upscaleMode === 'anime4k-fast' ||
        upscaleMode === 'anime4k-ultra';

      if (isNeuralA4k) {
        await this.ensureAnime4kLoaded();
      }
      const device = await this.ensureDevice();
      await this.ensureShadersLoaded();

      if (myRunId !== this.runId) return { active: false };

      if (!video.videoWidth || !video.videoHeight) {
        await new Promise((resolve) => {
          const onLoaded = () => {
            video.removeEventListener('loadeddata', onLoaded);
            resolve();
          };
          video.addEventListener('loadeddata', onLoaded);
          setTimeout(resolve, 3000);
        });
      }
      if (myRunId !== this.runId) return { active: false };

      const vw = Math.max(2, video.videoWidth || 1280);
      const vh = Math.max(2, video.videoHeight || 720);
      const outW = Math.min(3840, vw * 2);
      const outH = Math.min(2160, vh * 2);
      canvas.width = outW;
      canvas.height = outH;

      const ctx = canvas.getContext('webgpu');
      const format = navigator.gpu.getPreferredCanvasFormat();
      ctx.configure({
        device,
        format,
        alphaMode: 'opaque'
      });

      const rawTex = device.createTexture({
        size: [vw, vh, 1],
        format: 'rgba8unorm',
        usage:
          GPUTextureUsage.TEXTURE_BINDING |
          GPUTextureUsage.COPY_DST |
          GPUTextureUsage.RENDER_ATTACHMENT
      });

      const a4kStage = isNeuralA4k
        ? this._buildAnime4kStage(device, rawTex, upscaleMode, vw, vh)
        : null;
      const finalSourceTex = a4kStage ? a4kStage.getOutputTexture() : rawTex;

      const sampler =
        this._cachedSampler ||
        (this._cachedSampler = device.createSampler({
          magFilter: 'linear',
          minFilter: 'linear',
          addressModeU: 'clamp-to-edge',
          addressModeV: 'clamp-to-edge'
        }));

      let blitPipeline =
        this._cachedBlitPipeline && this._cachedBlitFormat === format
          ? this._cachedBlitPipeline
          : null;
      if (!blitPipeline) {
        const blitModule = device.createShaderModule({ code: this.upscaleShaderCode });
        blitPipeline = device.createRenderPipeline({
          layout: 'auto',
          vertex: { module: blitModule, entryPoint: 'vsMain' },
          fragment: {
            module: blitModule,
            entryPoint: 'fsMain',
            targets: [{ format }]
          },
          primitive: { topology: 'triangle-list' }
        });
        this._cachedBlitPipeline = blitPipeline;
        this._cachedBlitFormat = format;
      }

      const uniformBuffer = device.createBuffer({
        size: 16,
        usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST
      });
      const isShaderCas = upscaleMode === 'hybrid-cas';
      device.queue.writeBuffer(
        uniformBuffer,
        0,
        new Float32Array([isShaderCas ? 1.0 : 0.0, isShaderCas ? 1.15 : 0.0, vw, vh])
      );

      const blitBindGroup = device.createBindGroup({
        layout: blitPipeline.getBindGroupLayout(0),
        entries: [
          { binding: 0, resource: finalSourceTex.createView() },
          { binding: 1, resource: sampler },
          { binding: 2, resource: { buffer: uniformBuffer } }
        ]
      });

      const modeNames = {
        'anime4k-mode-a': 'Anime4K HQ 2x',
        'anime4k-fast': 'Anime4K Fast 2x',
        'anime4k-ultra': 'Anime4K Ultra 2x',
        'hybrid-cas': 'Line-Art 2x'
      };
      const modeLabel = modeNames[upscaleMode] || 'Upscale 2x';

      const renderCurrentVideoFrame = () => {
        if (myRunId !== this.runId || video.readyState < 2 || !video.videoWidth) return;
        try {
          device.queue.copyExternalImageToTexture({ source: video }, { texture: rawTex }, [vw, vh]);
        } catch (_) {
          return;
        }

        const encoder = device.createCommandEncoder();
        if (a4kStage) {
          a4kStage.pass(encoder);
        }

        const rPass = encoder.beginRenderPass({
          colorAttachments: [
            {
              view: ctx.getCurrentTexture().createView(),
              clearValue: { r: 0, g: 0, b: 0, a: 1 },
              loadOp: 'clear',
              storeOp: 'store'
            }
          ]
        });
        rPass.setPipeline(blitPipeline);
        rPass.setBindGroup(0, blitBindGroup);
        rPass.draw(6, 1, 0, 0);
        rPass.end();

        device.queue.submit([encoder.finish()]);
      };

      const cancelRvfc = () => {
        if (this.rvfcId !== null && typeof video.cancelVideoFrameCallback === 'function') {
          try {
            video.cancelVideoFrameCallback(this.rvfcId);
          } catch (_) {}
          this.rvfcId = null;
        }
      };

      const pauseLoop = () => {
        this.isLoopActive = false;
        cancelRvfc();
        if (this.fallbackTimer) {
          clearInterval(this.fallbackTimer);
          this.fallbackTimer = null;
        }
        if (typeof this.onStats === 'function') {
          this.onStats({ outW, outH, modeLabel, paused: true });
        }
      };

      const scheduleNextFrame = () => {
        if (myRunId !== this.runId || !this.isLoopActive) return;
        if (video.paused || video.ended || document.hidden) {
          pauseLoop();
          return;
        }
        if (typeof video.requestVideoFrameCallback === 'function') {
          this.rvfcId = video.requestVideoFrameCallback(() => {
            if (myRunId !== this.runId || !this.isLoopActive) return;
            if (video.paused || video.ended || document.hidden) {
              pauseLoop();
              return;
            }
            renderCurrentVideoFrame();
            scheduleNextFrame();
          });
        }
      };

      const resumeLoop = () => {
        if (myRunId !== this.runId) return;
        if (video.paused || video.ended || document.hidden) return;
        if (this.isLoopActive) return;

        this.isLoopActive = true;
        renderCurrentVideoFrame();

        if (typeof this.onStats === 'function') {
          this.onStats({ outW, outH, modeLabel, paused: false });
        }

        if (typeof video.requestVideoFrameCallback === 'function') {
          scheduleNextFrame();
        } else if (!this.fallbackTimer) {
          this.fallbackTimer = setInterval(() => {
            if (video.paused || video.ended || document.hidden) {
              pauseLoop();
              return;
            }
            renderCurrentVideoFrame();
          }, 41);
        }
      };

      const onSeeked = () => {
        if (myRunId === this.runId && !document.hidden) {
          renderCurrentVideoFrame();
        }
      };

      const onVisibilityChange = () => {
        if (document.hidden) pauseLoop();
        else if (!video.paused && !video.ended) resumeLoop();
      };

      video.addEventListener('play', resumeLoop);
      video.addEventListener('playing', resumeLoop);
      video.addEventListener('pause', pauseLoop);
      video.addEventListener('ended', pauseLoop);
      video.addEventListener('emptied', pauseLoop);
      video.addEventListener('seeked', onSeeked);
      document.addEventListener('visibilitychange', onVisibilityChange);

      this.cleanupFn = () => {
        cancelRvfc();
        video.removeEventListener('play', resumeLoop);
        video.removeEventListener('playing', resumeLoop);
        video.removeEventListener('pause', pauseLoop);
        video.removeEventListener('ended', pauseLoop);
        video.removeEventListener('emptied', pauseLoop);
        video.removeEventListener('seeked', onSeeked);
        document.removeEventListener('visibilitychange', onVisibilityChange);
        try { this._destroyStageResources(a4kStage); } catch (_) {}
        try { rawTex.destroy(); } catch (_) {}
        try { uniformBuffer.destroy(); } catch (_) {}
        try { ctx.unconfigure(); } catch (_) {}
      };

      if (!video.paused && !video.ended && !document.hidden) {
        resumeLoop();
      } else {
        renderCurrentVideoFrame();
        pauseLoop();
      }

      return { active: true, outW, outH, modeLabel };
    }
  }

  window.GpuVideoEngine = GpuVideoEngine;
})();
