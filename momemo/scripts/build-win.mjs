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
