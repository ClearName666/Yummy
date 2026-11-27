const fs = require('fs');
const path = require('path');

const projectRoot = path.resolve(__dirname, '..');
const modelsDir = path.join(projectRoot, 'models');

fs.mkdirSync(path.join(modelsDir, 'anime4k'), { recursive: true });
fs.mkdirSync(path.join(modelsDir, 'hls'), { recursive: true });
fs.mkdirSync(path.join(modelsDir, 'bin'), { recursive: true });

// 1. Copy hls.min.js into models/hls/hls.min.js
fs.copyFileSync(
  path.join(projectRoot, 'node_modules', 'hls.js', 'dist', 'hls.min.js'),
  path.join(modelsDir, 'hls', 'hls.min.js')
);
console.log('Copied models/hls/hls.min.js');

// 2. Copy ffmpeg.exe into models/bin/ffmpeg.exe
const ffmpegSrc = require('ffmpeg-static');
const ffmpegDest = path.join(modelsDir, 'bin', 'ffmpeg.exe');
if (!fs.existsSync(ffmpegDest)) {
  fs.copyFileSync(ffmpegSrc, ffmpegDest);
}
console.log('Staged models/bin/ffmpeg.exe:', fs.statSync(ffmpegDest).size, 'bytes');

// 3. Bundle anime4k-webgpu CommonJS tree into a self-contained browser global window.Anime4KWebGPU in models/anime4k/anime4k-bundle.js
function bundleCommonJsPackage(entryDir) {
  const modules = {};
  function walk(dir) {
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) walk(full);
      else if (ent.name.endsWith('.js')) {
        const rel = './' + path.relative(entryDir, full).replace(/\\/g, '/');
        modules[rel] = fs.readFileSync(full, 'utf8');
      }
    }
  }
  walk(entryDir);

  let out = '(function() {\n  const __modules = {\n';
  for (const [id, code] of Object.entries(modules)) {
    out += `    ${JSON.stringify(id)}: function(module, exports, require) {\n${code}\n    },\n`;
  }
  out += `  };
  const __cache = {};
  function __resolve(fromId, req) {
    if (!req.startsWith('.')) return req;
    const baseParts = fromId.split('/').slice(0, -1);
    for (const part of req.split('/')) {
      if (part === '.' || part === '') continue;
      if (part === '..') baseParts.pop();
      else baseParts.push(part);
    }
    const cand = './' + baseParts.filter(Boolean).join('/');
    if (__modules[cand]) return cand;
    if (__modules[cand + '.js']) return cand + '.js';
    if (__modules[cand + '/index.js']) return cand + '/index.js';
    throw new Error('Cannot resolve module ' + req + ' from ' + fromId);
  }
  function __require(id) {
    if (__cache[id]) return __cache[id].exports;
    if (!__modules[id]) throw new Error('Module not found: ' + id);
    const module = { exports: {} };
    __cache[id] = module;
    __modules[id](module, module.exports, function(req) {
      return __require(__resolve(id, req));
    });
    return module.exports;
  }
  window.Anime4KWebGPU = __require('./index.js');
})();\n`;
  return out;
}

const a4kLibDir = path.join(projectRoot, 'node_modules', 'anime4k-webgpu', 'lib');
const bundleCode = bundleCommonJsPackage(a4kLibDir);
const bundlePath = path.join(modelsDir, 'anime4k', 'anime4k-bundle.js');
fs.writeFileSync(bundlePath, bundleCode, 'utf8');
console.log('Built models/anime4k/anime4k-bundle.js:', fs.statSync(bundlePath).size, 'bytes');
