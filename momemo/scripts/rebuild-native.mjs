// 原生模块重建（Windows/Node 22 LTS）：
//   node scripts/rebuild-native.mjs          → Electron ABI（桌面端写回墨坊用，默认）
//   node scripts/rebuild-native.mjs --node   → 当前系统 Node ABI（跑 npm test 用）
//
// 背景：better-sqlite3@11 无 Node 24 预编译包，源码编译还依赖 ClangCL；
// 本机 Node 22 有预编译包。Node 测试与 Electron 主进程 ABI 不同，不能混用产物。
// 必须在非沙箱普通终端运行；若 electron-rebuild 失败，按提示安装 VS ClangCL 组件。

import fs from 'node:fs';
import os from 'node:os';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const forNode = process.argv.includes('--node');
const nodeBinDir = path.dirname(process.execPath);
// npm run 会把 node_modules/.bin 加到 PATH 前面；若由 Node 24 的 npm 启动，
// 仅用 Node 22 执行 npm-cli 仍不够，生命周期脚本会再次找到 Node 24。
const childEnv = {
  ...process.env,
  PATH: `${nodeBinDir}${path.delimiter}${process.env.PATH ?? ''}`,
  ...(forNode ? {} : {
    ELECTRON_RUN_AS_NODE: undefined,
    // 沙箱可能不允许写 %USERPROFILE%\.electron-gyp；头文件缓存放临时目录。
    npm_config_devdir: path.join(os.tmpdir(), 'mofamily-electron-gyp'),
  }),
};
// 直接用当前 Node 跑 npm-cli.js：Windows 下 spawnSync 调 .cmd 可能静默 EINVAL。
const npmCli = process.env.npm_execpath && fs.existsSync(process.env.npm_execpath)
  ? process.env.npm_execpath
  : path.join(nodeBinDir, 'node_modules', 'npm', 'bin', 'npm-cli.js');

if (forNode) {
  const result = spawnSync(process.execPath, [npmCli, 'rebuild', 'better-sqlite3'], { cwd: root, stdio: 'inherit', env: childEnv });
  if (result.error) console.error(`无法启动 npm：${result.error.message}`);
  process.exit(result.status ?? 1);
}

const cli = path.join(root, 'node_modules', '@electron', 'rebuild', 'lib', 'cli.js');
const result = spawnSync(process.execPath, [cli, '-f', '-w', 'better-sqlite3'], {
  cwd: root,
  stdio: 'inherit',
  env: childEnv,
});
process.exit(result.status ?? 1);
