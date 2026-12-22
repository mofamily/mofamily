const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

module.exports = async function embedIcon(context) {
  if (context.electronPlatformName !== 'win32') return;
  const appDir = context.packager.projectDir;
  const png = fs.readFileSync(path.join(appDir, 'build', 'icon-256.png'));
  const icoPath = path.join(appDir, 'build', 'icon.ico');
  const header = Buffer.alloc(6);
  header.writeUInt16LE(1, 2);
  header.writeUInt16LE(1, 4);
  const entry = Buffer.alloc(16);
  entry.writeUInt16LE(1, 4);
  entry.writeUInt16LE(32, 6);
  entry.writeUInt32LE(png.length, 8);
  entry.writeUInt32LE(22, 12);
  fs.writeFileSync(icoPath, Buffer.concat([header, entry, png]));
  const exe = path.join(context.appOutDir, `${context.packager.appInfo.productName}.exe`);
  const rcedit = path.join(__dirname, 'bin', 'rcedit-x64.exe');
  const result = spawnSync(rcedit, [exe, '--set-icon', icoPath], { stdio: 'pipe' });
  if (result.status !== 0) {
    throw new Error(`应用图标嵌入失败：${result.stderr?.toString() || result.stdout?.toString() || `exit ${result.status}`}`);
  }
  console.log(`已嵌入应用图标：${exe}`);
};
