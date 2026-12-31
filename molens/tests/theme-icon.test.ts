// 任务栏/托盘图标主题判定回归：Windows 自定义颜色模式（Windows 深色 + 应用浅色）下
// 必须按 SystemUsesLightTheme 选图标，而不是按 nativeTheme.shouldUseDarkColors（应用深浅）。
import assert from 'node:assert/strict';
import { test } from 'node:test';
import fs from 'node:fs';
import path from 'node:path';
import {
  parseWindowsThemeRegistry, taskbarUsesDark, iconVariantForTaskbar, trayIconFileForTaskbar,
} from '../src/core/theme-icon.ts';

const CUSTOM_MODE_REG_OUTPUT = `HKEY_CURRENT_USER\\Software\\Microsoft\\Windows\\CurrentVersion\\Themes\\Personalize
    ColorPrevalence    REG_DWORD    0x0
    EnableTransparency    REG_DWORD    0x1
    AppsUseLightTheme    REG_DWORD    0x1
    SystemUsesLightTheme    REG_DWORD    0x0
`;

test('解析 Windows 自定义颜色模式：任务栏深色 + 应用浅色，按任务栏判为深色', () => {
  const theme = parseWindowsThemeRegistry(CUSTOM_MODE_REG_OUTPUT);
  assert.deepEqual(theme, { systemUsesLightTheme: false, appsUseLightTheme: true });
  assert.equal(taskbarUsesDark(theme, false), true, '不能用应用浅色（nativeTheme=false）误判成浅色任务栏');
  assert.equal(taskbarUsesDark(theme, true), true);
});

test('浅色任务栏判定与读取失败回退应用主题', () => {
  const light = parseWindowsThemeRegistry('SystemUsesLightTheme REG_DWORD 0x1\nAppsUseLightTheme REG_DWORD 0x0');
  assert.deepEqual(light, { systemUsesLightTheme: true, appsUseLightTheme: false });
  assert.equal(taskbarUsesDark(light, true), false, '浅色任务栏 → 非深色');
  assert.deepEqual(parseWindowsThemeRegistry(''), { systemUsesLightTheme: null, appsUseLightTheme: null });
  assert.equal(taskbarUsesDark({ systemUsesLightTheme: null, appsUseLightTheme: true }, true), true, '读不到注册表时回退应用主题');
  assert.equal(taskbarUsesDark({ systemUsesLightTheme: null, appsUseLightTheme: true }, false), false);
});

test('双形态图标映射：深色任务栏 → 亮色图标 + 浅色托盘线条；浅色任务栏 → 默认深墨 + 深色托盘', () => {
  assert.equal(iconVariantForTaskbar(true), 'light');
  assert.equal(iconVariantForTaskbar(false), 'default');
  assert.equal(trayIconFileForTaskbar(true), 'tray-night.png');
  assert.equal(trayIconFileForTaskbar(false), 'tray-day.png');
  // 图标资产必须存在（构建/打包 extraResources 会携带 resources 目录）
  assert.ok(fs.existsSync(path.resolve('resources/icon-light.png')), '亮色形态 icon-light.png 存在');
  assert.ok(fs.existsSync(path.resolve('build/icon.png')), '默认深墨 build/icon.png 存在');
  assert.ok(fs.existsSync(path.resolve('resources/tray-night.png')));
  assert.ok(fs.existsSync(path.resolve('resources/tray-day.png')));
});
