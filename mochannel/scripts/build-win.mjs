import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import path from 'node:path';

const root = process.cwd();
const pad = value => String(value).padStart(2, '0');
const now = new Date();
const stamp = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}_${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
const output = `release/${stamp}`;
const cli = [
  path.join(root, 'node_modules/electron-builder/cli.js'),
  path.join(root, 'node_modules/electron-builder/out/cli/cli.js'),
].find(candidate => existsSync(candidate));
if (!cli) throw new Error('未找到 electron-builder，请先执行 npm install');
// 工具运行环境随安装包一起提供：没有它，装好的墨渠就不能识别图片文字、转写视频（见 build-tools-runtime.mjs）。
const runtime = path.join(root, 'vendor', 'tools-runtime');
if (!existsSync(path.join(runtime, 'runtime.json')) || !existsSync(path.join(runtime, 'python', 'python.exe'))) {
  console.error('没有找到工具运行环境（vendor/tools-runtime），不能打包。\n请先执行 npm run tools:runtime 生成它，再打包。');
  process.exit(1);
}
const result = spawnSync(process.execPath, [
  cli, '--win', 'nsis', '--x64', '--publish', 'never',
  `--config.directories.output=${output}`,
  ...process.argv.slice(2),
], {
  stdio: 'inherit',
  env: {
    ...process.env,
    ELECTRON_BUILDER_BINARIES_MIRROR: process.env.ELECTRON_BUILDER_BINARIES_MIRROR || 'https://npmmirror.com/mirrors/electron-builder-binaries/',
  },
});
if (result.error) throw result.error;
process.exit(result.status ?? 1);
