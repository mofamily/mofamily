// 跨机器路径解析（2026-12-26）：所有采集路径以当前登录用户与系统环境变量为基准，
// 支持 MOLENS_HOME / MOLENS_APPDATA 覆盖；Windows 优先 USERPROFILE/os.homedir()，
// 避免 Git Bash/MSYS 的 HOME 把路径指到错误位置。

import os from 'node:os';
import path from 'node:path';

export function homeOf(env: NodeJS.ProcessEnv = process.env): string {
  if (env.MOLENS_HOME) return path.resolve(env.MOLENS_HOME);
  if (process.platform === 'win32') {
    const h = (env.HOME || '').trim();
    // 尊重 Windows 路径形态的 HOME（含测试隔离），忽略 Git Bash/MSYS 的 /c/Users/... POSIX 路径
    if (h && /^[a-zA-Z]:[\\/]/.test(h)) return path.resolve(h);
    return env.USERPROFILE || os.homedir();
  }
  return env.HOME || os.homedir();
}

export function appDataOf(env: NodeJS.ProcessEnv = process.env): string {
  if (env.MOLENS_APPDATA) return path.resolve(env.MOLENS_APPDATA);
  return env.APPDATA || path.join(homeOf(env), 'AppData', 'Roaming');
}

export function localAppDataOf(env: NodeJS.ProcessEnv = process.env): string {
  return env.LOCALAPPDATA || path.join(homeOf(env), 'AppData', 'Local');
}
