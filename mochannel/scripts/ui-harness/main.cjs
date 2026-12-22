'use strict';
// 墨渠 UI 自检宿主：用真实 Electron 按正式窗口参数（1280×860，最小 1080×680，隐藏标题栏 + 系统悬浮按钮）
// 加载渲染层。不启动主进程真实管线，不连数据库、注册表与兄弟产品。
// 由 scripts/verify-ui.mjs 拉起，不单独使用。
const { app, BrowserWindow, ipcMain } = require('electron');
const path = require('node:path');

const rendererDir = process.env.MOCHANNEL_VERIFY_RENDERER_DIR || path.join(__dirname, '../../out/renderer');
const userData = process.env.MOCHANNEL_VERIFY_USER_DATA;
if (userData) app.setPath('userData', userData);
// 窗口被别的窗口完全挡住时，系统会判定它「不可见」并停止出画面，截图就会一直等。
// 自检窗口需要持续出画面，关掉按遮挡判定可见性的机制。
app.commandLine.appendSwitch('disable-features', 'CalculateNativeWinOcclusion');
app.commandLine.appendSwitch('disable-backgrounding-occluded-windows');
app.commandLine.appendSwitch('disable-renderer-backgrounding');

app.whenReady().then(() => {
  const window = new BrowserWindow({
    width: 1280,
    height: 860,
    minWidth: 1080,
    minHeight: 680,
    show: false,
    title: '墨渠 UI 自检',
    backgroundColor: '#eef2f6',
    titleBarStyle: 'hidden',
    titleBarOverlay: { color: '#ffffff', symbolColor: '#718094', height: 56 },
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      sandbox: false,
      backgroundThrottling: false,
    },
  });
  window.setMenu(null);
  // 隐藏窗口不出帧、截不了图；用不抢焦点的方式显示（用户正在用别的窗口时不被打断）。
  window.once('ready-to-show', () => window.showInactive());
  window.loadFile(path.join(rendererDir, 'index.html'));
});

app.on('window-all-closed', () => app.quit());
