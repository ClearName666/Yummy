const { execFileSync } = require('child_process');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

async function buildInstaller() {
  const projectRoot = path.resolve(__dirname, '..');
  const pkg = JSON.parse(fs.readFileSync(path.join(projectRoot, 'package.json'), 'utf-8'));
  const version = pkg.version || '1.0.0';

  const builtAppDir = path.join(projectRoot, 'dist', 'YummyOLED-win32-x64');
  if (!fs.existsSync(path.join(builtAppDir, 'YummyOLED.exe'))) {
    throw new Error('dist/YummyOLED-win32-x64/YummyOLED.exe not found. Run npm run pack first.');
  }

  const cscPath = 'C:\\Windows\\Microsoft.NET\\Framework64\\v4.0.30319\\csc.exe';
  if (!fs.existsSync(cscPath)) {
    throw new Error('.NET v4.0.30319 x64 csc.exe not found.');
  }

  const iconPath = path.join(projectRoot, 'assets', 'icon.ico');
  const manifestPath = path.join(projectRoot, 'installer', 'app.manifest');
  const cacheDir = path.join(projectRoot, '.cache', 'installer-build');
  const releaseDir = path.join(projectRoot, 'release');
  fs.mkdirSync(cacheDir, { recursive: true });
  fs.mkdirSync(releaseDir, { recursive: true });

  // 1. Compile Uninstaller/Maintenance utility inside dist/YummyOLED-win32-x64/Uninstall-YummyOLED.exe
  const uninstallerExe = path.join(builtAppDir, 'Uninstall-YummyOLED.exe');
  console.log('[1/3] Compiling Yummy Uninstaller ->', uninstallerExe);
  execFileSync(
    cscPath,
    [
      '/nologo',
      '/platform:x64',
      '/target:winexe',
      `/out:${uninstallerExe}`,
      `/win32icon:${iconPath}`,
      `/win32manifest:${manifestPath}`,
      '/r:System.Windows.Forms.dll',
      '/r:System.Drawing.dll',
      path.join(projectRoot, 'installer', 'Uninstaller.cs')
    ],
    { stdio: 'inherit' }
  );

  // 2. Create compressed payload.zip from dist/YummyOLED-win32-x64 using .NET ZipFile (Optimal compression)
  const payloadZip = path.join(cacheDir, 'payload.zip');
  if (fs.existsSync(payloadZip)) fs.unlinkSync(payloadZip);
  console.log('[2/3] Compressing application payload into archive...');
  execFileSync(
    'powershell',
    [
      '-NoProfile',
      '-Command',
      `Add-Type -AssemblyName System.IO.Compression.FileSystem; [System.IO.Compression.ZipFile]::CreateFromDirectory('${builtAppDir.replace(/'/g, "''")}', '${payloadZip.replace(/'/g, "''")}', [System.IO.Compression.CompressionLevel]::Optimal, $false)`
    ],
    { stdio: 'inherit' }
  );

  // 3. Compile Setup executable with payload embedded as a standard .NET PE managed resource (no raw overlay)
  const outSetupExe = path.join(releaseDir, `Yummy-Setup-${version}.exe`);
  if (fs.existsSync(outSetupExe)) fs.unlinkSync(outSetupExe);
  console.log('[3/3] Compiling single-file Setup PE executable ->', outSetupExe);
  execFileSync(
    cscPath,
    [
      '/nologo',
      '/platform:x64',
      '/target:winexe',
      `/out:${outSetupExe}`,
      `/win32icon:${iconPath}`,
      `/win32manifest:${manifestPath}`,
      `/resource:${payloadZip},Yummy.Payload.zip`,
      '/r:System.Windows.Forms.dll',
      '/r:System.Drawing.dll',
      '/r:System.IO.Compression.dll',
      '/r:System.IO.Compression.FileSystem.dll',
      path.join(projectRoot, 'installer', 'Installer.cs')
    ],
    { stdio: 'inherit' }
  );

  // Compute SHA256 checksum for GitHub Release integrity verification
  const hash = crypto.createHash('sha256');
  await new Promise((resolve, reject) => {
    const rs = fs.createReadStream(outSetupExe);
    rs.on('data', (chunk) => hash.update(chunk));
    rs.on('error', reject);
    rs.on('end', resolve);
  });
  const sha256 = hash.digest('hex');
  const sumsFile = path.join(releaseDir, 'SHA256SUMS.txt');
  fs.writeFileSync(sumsFile, `${sha256}  Yummy-Setup-${version}.exe\n`, 'utf-8');

  const sizeMb = (fs.statSync(outSetupExe).size / (1024 * 1024)).toFixed(2);
  console.log(`SUCCESS! Built ${outSetupExe} (${sizeMb} MB) | SHA256: ${sha256}`);
}

buildInstaller().catch((err) => {
  console.error('Installer build failed:', err);
  process.exit(1);
});
