// Windows 任务栏主题读取（主进程）：读 HKCU\...\Themes\Personalize 的 SystemUsesLightTheme。
// 应用主题 nativeTheme.shouldUseDarkColors 跟的是 AppsUseLightTheme，自定义模式下二者会相反；
// 托盘与任务栏图标需要跟随任务栏（SystemUsesLightTheme），读不到时回退 nativeTheme。

import { execFile, execFileSync } from 'node:child_process';
import { nativeTheme } from 'electron';
import { parseWindowsThemeRegistry, taskbarUsesDark } from '../core/theme-icon.ts';

const PERSONALIZE_KEY = 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Themes\\Personalize';

function darkFromRegistry(output: string | Buffer | undefined): boolean | null {
  if (!output) return null;
  const theme = parseWindowsThemeRegistry(String(output));
  return theme.systemUsesLightTheme === null ? null : taskbarUsesDark(theme, false);
}

/** 任务栏是否深色（同步；仅启动/主题事件/定时刷新时调用，耗时通常 < 50ms）。 */
export function taskbarIsDark(): boolean {
  if (process.platform === 'win32') {
    try {
      const out = execFileSync('reg', ['query', PERSONALIZE_KEY], {
        encoding: 'utf8', windowsHide: true, timeout: 1200, stdio: ['ignore', 'pipe', 'ignore'],
      });
      const dark = darkFromRegistry(out);
      if (dark !== null) return dark;
    } catch { /* 读失败回退应用主题 */ }
  }
  return nativeTheme.shouldUseDarkColors;
}

/** 任务栏是否深色（异步，给定时轮询用，不阻塞主进程）。 */
export function readTaskbarIsDark(): Promise<boolean> {
  if (process.platform !== 'win32') return Promise.resolve(nativeTheme.shouldUseDarkColors);
  return new Promise(resolve => {
    execFile('reg', ['query', PERSONALIZE_KEY], { encoding: 'utf8', windowsHide: true, timeout: 1200 }, (error, stdout) => {
      const dark = error ? null : darkFromRegistry(stdout);
      resolve(dark ?? nativeTheme.shouldUseDarkColors);
    });
  });
}
