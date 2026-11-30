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

function findWebView2LoaderDll(releaseBuildDir) {
  if (!fs.existsSync(releaseBuildDir)) return null;
  // Layout A (Cargo 1.100+): build/webview2-com-sys/<hash>/out/x64/WebView2Loader.dll
  const nestedPkg = path.join(releaseBuildDir, 'webview2-com-sys');
  if (fs.existsSync(nestedPkg) && fs.statSync(nestedPkg).isDirectory()) {
    for (const sub of fs.readdirSync(nestedPkg, { withFileTypes: true })) {
      if (sub.isDirectory()) {
        const cand = path.join(nestedPkg, sub.name, 'out', 'x64', 'WebView2Loader.dll');
        if (fs.existsSync(cand)) return cand;
      }
    }
  }
  // Layout B (Cargo <=1.8x): build/webview2-com-sys-<hash>/out/x64/WebView2Loader.dll
  for (const entry of fs.readdirSync(releaseBuildDir, { withFileTypes: true })) {
    if (entry.isDirectory() && entry.name.startsWith('webview2-com-sys-')) {
      const candidate = path.join(releaseBuildDir, entry.name, 'out', 'x64', 'WebView2Loader.dll');
      if (fs.existsSync(candidate)) {
        return candidate;
      }
    }
  }
  return null;
}

function build() {
  const projectRoot = path.resolve(__dirname, '..');
  const rustManifest = path.join(projectRoot, 'src-rust', 'Cargo.toml');
  const rustTargetRelease = path.join(projectRoot, 'src-rust', 'target', 'release');
  const distAppDir = path.join(projectRoot, 'dist', 'YummyOLED-win32-x64');
  const iconPath = path.join(projectRoot, 'assets', 'icon.ico');
  const tmpDir = path.join(projectRoot, '.cache', 'tmp');

  fs.mkdirSync(tmpDir, { recursive: true });

  console.log('[1/3] Compiling native Rust + WebView2 binaries (YummyOLED.exe & YummyAnime.exe)...');
  execFileSync('cargo', ['build', '--release', '--manifest-path', rustManifest], {
    cwd: projectRoot,
    stdio: 'inherit',
    env: {
      ...process.env,
      TEMP: tmpDir,
      TMP: tmpDir
    }
  });

  const builtMainExe = path.join(rustTargetRelease, 'YummyOLED.exe');
  const builtLauncherExe = path.join(rustTargetRelease, 'YummyAnime.exe');
  if (!fs.existsSync(builtMainExe) || !fs.existsSync(builtLauncherExe)) {
    throw new Error('Expected release binaries not found in src-rust/target/release');
  }

  console.log('[2/3] Staging clean portable/installer directory dist/YummyOLED-win32-x64...');
  fs.rmSync(distAppDir, { recursive: true, force: true });
  fs.mkdirSync(distAppDir, { recursive: true });

  fs.copyFileSync(builtMainExe, path.join(distAppDir, 'YummyOLED.exe'));

  const loaderDirect = path.join(rustTargetRelease, 'WebView2Loader.dll');
  const loaderFromBuild = fs.existsSync(loaderDirect)
    ? loaderDirect
    : findWebView2LoaderDll(path.join(rustTargetRelease, 'build'));
  if (loaderFromBuild && fs.existsSync(loaderFromBuild)) {
    fs.copyFileSync(loaderFromBuild, path.join(distAppDir, 'WebView2Loader.dll'));
    if (!fs.existsSync(loaderDirect)) {
      fs.copyFileSync(loaderFromBuild, loaderDirect);
    }
  }

  copyDirRecursive(
    path.join(projectRoot, 'src', 'renderer'),
    path.join(distAppDir, 'src', 'renderer')
  );

  const modelsSrc = path.join(projectRoot, 'models');
  if (fs.existsSync(modelsSrc)) {
    copyDirRecursive(modelsSrc, path.join(distAppDir, 'models'));
  }
  if (fs.existsSync(iconPath)) {
    fs.copyFileSync(iconPath, path.join(distAppDir, 'icon.ico'));
  }

  console.log('[3/3] Staging root native launcher YummyAnime.exe...');
  const rootLauncherDest = path.join(projectRoot, 'YummyAnime.exe');
  fs.copyFileSync(builtLauncherExe, rootLauncherDest);

  const exeSizeMb = (fs.statSync(path.join(distAppDir, 'YummyOLED.exe')).size / (1024 * 1024)).toFixed(2);
  const launcherSizeKb = (fs.statSync(rootLauncherDest).size / 1024).toFixed(0);
  console.log(
    `Native Rust build complete: YummyOLED.exe (${exeSizeMb} MB), YummyAnime.exe (${launcherSizeKb} KB)`
  );
}

try {
  build();
} catch (err) {
  console.error('Build failed:', err);
  process.exit(1);
}
