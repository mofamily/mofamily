// 墨镜托盘：开发态读项目 resources，安装态读 extraResources。
import { app, Menu, nativeImage, nativeTheme, Tray } from 'electron';
import fs from 'node:fs';
import path from 'node:path';
import { taskbarIsDark } from './shell-theme.ts';
import { iconVariantForTaskbar, trayIconFileForTaskbar } from '../core/theme-icon.ts';

export interface AppTray {
  destroy(): void;
  /** 重新按任务栏主题加载图标（Windows 自定义模式下任务栏与原生应用主题可能相反）。 */
  refreshIcon(): void;
}

function firstExisting(candidates: string[]): string | null {
  return candidates.find(candidate => fs.existsSync(candidate)) ?? null;
}

function trayIconPath(darkTaskbar = taskbarIsDark()): string {
  const base = app.isPackaged ? path.join(process.resourcesPath, 'resources') : path.join(app.getAppPath(), 'resources');
  if (process.platform === 'darwin') return path.join(base, 'trayTemplate.png');
  return path.join(base, trayIconFileForTaskbar(darkTaskbar));
}

/**
 * 主窗口/任务栏图标路径。双形态自适应：
 * · 深色任务栏（Windows 模式=深色，含「自定义：Windows 深色 + 应用浅色」）→ 亮色形态 icon-light.png（瓷白底），
 *   避免深墨底图标在黑色任务栏上缩成一块黑；
 * · 浅色任务栏 → 默认深墨形态 build/icon.png。
 * 打包态优先 resources，开发态优先 resources / build；找不到时回退另一种形态。
 */
export function windowIconPath(darkTaskbar = taskbarIsDark()): string | null {
  const light = app.isPackaged
    ? [path.join(process.resourcesPath, 'resources', 'icon-light.png'), path.join(process.resourcesPath, 'icon-light.png')]
    : [path.join(app.getAppPath(), 'resources', 'icon-light.png'), path.join(__dirname, '../../resources/icon-light.png')];
  const fallback = app.isPackaged
    ? [path.join(process.resourcesPath, 'icon.png'), path.join(process.resourcesPath, 'resources', 'icon.png'), path.join(process.resourcesPath, 'build', 'icon.png')]
    : [path.join(app.getAppPath(), 'build', 'icon.png'), path.join(__dirname, '../../build/icon.png')];
  const preferLight = iconVariantForTaskbar(darkTaskbar) === 'light';
  return firstExisting(preferLight ? [...light, ...fallback] : [...fallback, ...light]);
}

/** 创建系统托盘（显示主窗口 / 退出，跟随任务栏深浅色换图标）；无图标资源时返回 null 静默降级。 */
export function createTray(onShow: () => void, onQuit: () => void): AppTray | null {
  const loadIcon = () => {
    const trayPath = trayIconPath();
    const image = nativeImage.createFromPath(fs.existsSync(trayPath) ? trayPath : windowIconPath() ?? '');
    if (process.platform === 'darwin') image.setTemplateImage(true);
    return image;
  };
  // 资源任务交付前静默降级，不创建空托盘。
  if (!fs.existsSync(trayIconPath()) && !windowIconPath()) return null;
  const tray = new Tray(loadIcon());
  tray.setToolTip('墨镜 MoLens');
  tray.setContextMenu(Menu.buildFromTemplate([
    { label: '显示主窗口', click: onShow },
    { type: 'separator' },
    { label: '退出', click: onQuit },
  ]));
  tray.on('click', onShow);
  const refreshIcon = () => { if (!tray.isDestroyed()) tray.setImage(loadIcon()); };
  // 非 Windows 平台任务栏主题跟 nativeTheme 走；Windows 由主进程定时读 SystemUsesLightTheme 后调 refreshIcon。
  const onUpdated = refreshIcon;
  nativeTheme.on('updated', onUpdated);
  return {
    refreshIcon,
    destroy() {
      nativeTheme.removeListener('updated', onUpdated);
      if (!tray.isDestroyed()) tray.destroy();
    },
  };
}
