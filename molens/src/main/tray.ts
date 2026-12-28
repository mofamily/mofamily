// 墨镜托盘：开发态读项目 resources，安装态读 extraResources。
import { app, Menu, nativeImage, nativeTheme, Tray } from 'electron';
import fs from 'node:fs';
import path from 'node:path';

export interface AppTray { destroy(): void }

function trayIconPath(): string {
  const base = app.isPackaged ? path.join(process.resourcesPath, 'resources') : path.join(app.getAppPath(), 'resources');
  if (process.platform === 'darwin') return path.join(base, 'trayTemplate.png');
  return path.join(base, nativeTheme.shouldUseDarkColors ? 'tray-night.png' : 'tray-day.png');
}

/** 主窗口图标路径（打包态优先 resources，开发态优先 build/icon.png；找不到返回 null）。 */
export function windowIconPath(): string | null {
  const root = app.isPackaged ? process.resourcesPath : app.getAppPath();
  const candidates = app.isPackaged
    ? [path.join(root, 'icon.png'), path.join(root, 'resources', 'icon.png'), path.join(root, 'build', 'icon.png')]
    : [path.join(root, 'build', 'icon.png'), path.join(__dirname, '../../build', 'icon.png')];
  return candidates.find(candidate => fs.existsSync(candidate)) ?? null;
}

/** 创建系统托盘（显示主窗口 / 退出，跟随系统深浅色换图标）；无图标资源时返回 null 静默降级。 */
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
  const onUpdated = () => { if (!tray.isDestroyed()) tray.setImage(loadIcon()); };
  nativeTheme.on('updated', onUpdated);
  return {
    destroy() {
      nativeTheme.removeListener('updated', onUpdated);
      if (!tray.isDestroyed()) tray.destroy();
    },
  };
}
