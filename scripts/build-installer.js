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
  const cacheDir = path.join(projectRoot, '.cache', 'installer-build');
  const releaseDir = path.join(projectRoot, 'release');
  fs.mkdirSync(cacheDir, { recursive: true });
  fs.mkdirSync(releaseDir, { recursive: true });

  // 1. Compile Modern Uninstaller/Reinstaller right inside dist/YummyOLED-win32-x64/Uninstall-YummyOLED.exe
  const uninstallerExe = path.join(builtAppDir, 'Uninstall-YummyOLED.exe');
  console.log('[1/4] Compiling modern OLED Uninstaller/Reinstaller ->', uninstallerExe);
  execFileSync(
    cscPath,
    [
      '/nologo',
      '/platform:x64',
      '/target:winexe',
      `/out:${uninstallerExe}`,
      `/win32icon:${iconPath}`,
      '/r:System.Windows.Forms.dll',
      '/r:System.Drawing.dll',
      path.join(projectRoot, 'installer', 'Uninstaller.cs')
    ],
    { stdio: 'inherit' }
  );

  // Also copy a standalone reference copy into release/
  fs.copyFileSync(uninstallerExe, path.join(releaseDir, 'Uninstall-YummyOLED.exe'));

  // 2. Compile Modern Setup Wizard Stub
  const setupStubExe = path.join(cacheDir, 'SetupStub.exe');
  console.log('[2/4] Compiling modern OLED Setup Wizard Stub ->', setupStubExe);
  execFileSync(
    cscPath,
    [
      '/nologo',
      '/platform:x64',
      '/target:winexe',
      `/out:${setupStubExe}`,
      `/win32icon:${iconPath}`,
      '/r:System.Windows.Forms.dll',
      '/r:System.Drawing.dll',
      '/r:System.IO.Compression.dll',
      '/r:System.IO.Compression.FileSystem.dll',
      path.join(projectRoot, 'installer', 'Installer.cs')
    ],
    { stdio: 'inherit' }
  );

  // 3. Create compressed payload.zip from dist/YummyOLED-win32-x64 using .NET ZipFile (Optimal compression)
  const payloadZip = path.join(cacheDir, 'payload.zip');
  if (fs.existsSync(payloadZip)) fs.unlinkSync(payloadZip);
  console.log('[3/4] Compressing application payload into archive (this takes ~10-20s)...');
  execFileSync(
    'powershell',
    [
      '-NoProfile',
      '-Command',
      `Add-Type -AssemblyName System.IO.Compression.FileSystem; [System.IO.Compression.ZipFile]::CreateFromDirectory('${builtAppDir.replace(/'/g, "''")}', '${payloadZip.replace(/'/g, "''")}', [System.IO.Compression.CompressionLevel]::Optimal, $false)`
    ],
    { stdio: 'inherit' }
  );

  // 4. Assemble single-file self-extracting YummyOLED-Setup-<version>.exe
  const outSetupExe = path.join(releaseDir, `YummyOLED-Setup-${version}.exe`);
  console.log('[4/4] Assembling single-file Setup executable ->', outSetupExe);

  const stubStat = fs.statSync(setupStubExe);
  const zipStat = fs.statSync(payloadZip);

  const footer = Buffer.alloc(28);
  footer.writeBigInt64LE(BigInt(stubStat.size), 0);
  footer.writeBigInt64LE(BigInt(zipStat.size), 8);
  footer.write('YUMMYSETUP01', 16, 12, 'ascii');

  const outStream = fs.createWriteStream(outSetupExe);
  await new Promise((resolve, reject) => {
    const s1 = fs.createReadStream(setupStubExe);
    s1.on('error', reject);
    s1.on('end', () => {
      const s2 = fs.createReadStream(payloadZip);
      s2.on('error', reject);
      s2.on('end', () => {
        outStream.write(footer);
        outStream.end(resolve);
      });
      s2.pipe(outStream, { end: false });
    });
    s1.pipe(outStream, { end: false });
  });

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
  fs.writeFileSync(sumsFile, `${sha256}  YummyOLED-Setup-${version}.exe\n`, 'utf-8');

  const sizeMb = (fs.statSync(outSetupExe).size / (1024 * 1024)).toFixed(2);
  console.log(`SUCCESS! Built ${outSetupExe} (${sizeMb} MB) | SHA256: ${sha256}`);
}

buildInstaller().catch((err) => {
  console.error('Installer build failed:', err);
  process.exit(1);
});
