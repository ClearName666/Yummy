const packager = require('@electron/packager');
const { execFileSync } = require('child_process');
const fs = require('fs');
const path = require('path');

function copyDirRecursive(src, dest) {
  fs.mkdirSync(dest, { recursive: true });
  for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
    const srcPath = path.join(src, entry.name);
    const destPath = path.join(dest, entry.name);
    if (entry.isDirectory()) {
      copyDirRecursive(srcPath, destPath);
    } else {
      fs.copyFileSync(srcPath, destPath);
    }
  }
}

async function build() {
  const projectRoot = path.resolve(__dirname, '..');
  const distDir = path.join(projectRoot, 'dist');
  const electronCache = path.join(projectRoot, '.cache', 'electron');
  const tmpDir = path.join(projectRoot, '.cache', 'tmp-packager');
  const stageDir = path.join(projectRoot, '.cache', 'app-stage');
  const iconPath = path.join(projectRoot, 'assets', 'icon.ico');

  fs.rmSync(stageDir, { recursive: true, force: true });
  fs.mkdirSync(stageDir, { recursive: true });
  fs.mkdirSync(distDir, { recursive: true });
  fs.mkdirSync(electronCache, { recursive: true });
  fs.mkdirSync(tmpDir, { recursive: true });

  const rootPkg = JSON.parse(fs.readFileSync(path.join(projectRoot, 'package.json'), 'utf-8'));
  const runtimePkg = {
    name: rootPkg.name,
    productName: rootPkg.productName,
    version: rootPkg.version,
    description: rootPkg.description,
    main: rootPkg.main
  };
  fs.writeFileSync(path.join(stageDir, 'package.json'), JSON.stringify(runtimePkg, null, 2), 'utf-8');
  copyDirRecursive(path.join(projectRoot, 'src'), path.join(stageDir, 'src'));

  process.env.ELECTRON_CACHE = electronCache;

  console.log('[1/3] Packaging Chromium Electron application into dist/YummyOLED-win32-x64...');
  const appPaths = await packager({
    dir: stageDir,
    name: 'YummyOLED',
    platform: 'win32',
    arch: 'x64',
    icon: fs.existsSync(iconPath) ? iconPath : undefined,
    out: distDir,
    tmpdir: tmpDir,
    overwrite: true,
    asar: true,
    prune: false,
    win32metadata: {
      CompanyName: 'ClearName666',
      FileDescription: 'YummyOLED — Anime Desktop Client',
      ProductName: 'YummyOLED',
      OriginalFilename: 'YummyOLED.exe'
    },
    download: {
      cacheRoot: electronCache
    }
  });

  const builtAppDir = appPaths[0];
  console.log('Packaged at:', builtAppDir);

  // Bundle local AI upscaling models, HLS & FFmpeg inside dist/YummyOLED-win32-x64/models for standalone Setup deployment
  console.log('[2/3] Bundling local models/ and icon.ico into packaged folder...');
  const modelsSrc = path.join(projectRoot, 'models');
  if (fs.existsSync(modelsSrc)) {
    copyDirRecursive(modelsSrc, path.join(builtAppDir, 'models'));
  }
  if (fs.existsSync(iconPath)) {
    fs.copyFileSync(iconPath, path.join(builtAppDir, 'icon.ico'));
  }

  console.log('[3/3] Compiling root launcher YummyAnime.exe...');
  const cscCandidates = [
    'C:\\Windows\\Microsoft.NET\\Framework64\\v4.0.30319\\csc.exe',
    'C:\\Windows\\Microsoft.NET\\Framework64\\v3.5\\csc.exe'
  ];
  const cscPath = cscCandidates.find((p) => fs.existsSync(p));
  if (cscPath) {
    const outExe = path.join(projectRoot, 'YummyAnime.exe');
    const srcCs = path.join(__dirname, 'Launcher.cs');
    const cscArgs = ['/nologo', '/platform:x64', '/target:winexe', `/out:${outExe}`, '/r:System.Windows.Forms.dll'];
    if (fs.existsSync(iconPath)) {
      cscArgs.push(`/win32icon:${iconPath}`);
    }
    cscArgs.push(srcCs);
    execFileSync(cscPath, cscArgs, { stdio: 'inherit' });
    console.log('Compiled root launcher:', outExe);
  }
}

build().catch((err) => {
  console.error('Build failed:', err);
  process.exit(1);
});
