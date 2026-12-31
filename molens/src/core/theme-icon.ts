// 任务栏/托盘图标主题判定（纯逻辑，无 Electron/Node 依赖，便于单测）。
//
// Windows「自定义颜色模式」会把两个主题分开：SystemUsesLightTheme 控制任务栏/托盘（黑或白底），
// AppsUseLightTheme 控制应用（Electron nativeTheme.shouldUseDarkColors 跟随它）。
// 因此托盘/任务栏图标必须按 SystemUsesLightTheme 判定，不能按应用深浅色——否则
// 「Windows 深色 + 应用浅色」时会选成黑色线条图标，落在黑色任务栏上几乎看不见。

export interface WindowsPersonalizeTheme {
  /** 1 = 浅色任务栏/托盘；0 = 深色（黑）任务栏；null = 未读到。 */
  systemUsesLightTheme: boolean | null;
  /** 1 = 浅色应用；0 = 深色应用；null = 未读到。 */
  appsUseLightTheme: boolean | null;
}

function parseDword(output: string, name: 'SystemUsesLightTheme' | 'AppsUseLightTheme'): boolean | null {
  const re = name === 'SystemUsesLightTheme'
    ? /SystemUsesLightTheme\s+REG_DWORD\s+0x([0-9a-fA-F]+)/
    : /AppsUseLightTheme\s+REG_DWORD\s+0x([0-9a-fA-F]+)/;
  const match = re.exec(output);
  if (!match) return null;
  const value = parseInt(match[1], 16);
  return Number.isFinite(value) ? value === 1 : null;
}

/** 解析 reg query HKCU\...\Themes\Personalize 输出；读不到对应值返回 null（调用方回退）。 */
export function parseWindowsThemeRegistry(output: string): WindowsPersonalizeTheme {
  return {
    systemUsesLightTheme: parseDword(output, 'SystemUsesLightTheme'),
    appsUseLightTheme: parseDword(output, 'AppsUseLightTheme'),
  };
}

/** 任务栏是否深色：优先 SystemUsesLightTheme，读不到时回退 Electron 应用主题。 */
export function taskbarUsesDark(theme: WindowsPersonalizeTheme, fallbackDark: boolean): boolean {
  return theme.systemUsesLightTheme === null ? fallbackDark : !theme.systemUsesLightTheme;
}

/** 窗口/任务栏图标形态：深色任务栏用亮色形态（瓷白底），浅色任务栏用默认深墨形态。 */
export function iconVariantForTaskbar(darkTaskbar: boolean): 'light' | 'default' {
  return darkTaskbar ? 'light' : 'default';
}

/** 托盘图标文件：深色任务栏用浅色线条（night），浅色任务栏用深色线条（day）。 */
export function trayIconFileForTaskbar(darkTaskbar: boolean): 'tray-night.png' | 'tray-day.png' {
  return darkTaskbar ? 'tray-night.png' : 'tray-day.png';
}
