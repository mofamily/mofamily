// 墨库设置 IO（V19）：settings 迁入 kb.db（settings 表，单文件随库备份）；
// json（kb-settings.json）只作旧版存量一次性导入兜底，不再回写。
// 删除源三选（用户裁决）的共享实现：HTTP 服务与 Electron 壳 IPC 共用。

import path from 'node:path';
import type { KbStore } from './kb-store.ts';
import { normalizeKbSettings, readKbSettings, type KbSettings } from './kb-settings.ts';
import { extractGraph } from './edges.ts';

const SETTINGS_KEY = 'kb-settings';

/** 读设置：db 优先；空 → 读 json 一次性导入 db；都无 → 默认（env 覆盖默认源 root）。 */
export async function loadSettings(store: KbStore, settingsFile: string, env: NodeJS.ProcessEnv = process.env): Promise<KbSettings> {
  const fromDb = store.getSetting(SETTINGS_KEY);
  if (fromDb) {
    try {
      return normalizeKbSettings(JSON.parse(fromDb), env);
    } catch { /* 坏 JSON → 走 json 兜底 */ }
  }
  const fromJson = await readKbSettings(settingsFile, env);
  // 只读快照（MCP 服务未运行）：只返回归一化设置，绝不回写 kb.db。
  if (!store.isReadOnly) await store.setSetting(SETTINGS_KEY, JSON.stringify(fromJson));
  return fromJson;
}

/** 写设置：只写 db（归一化后）。 */
export async function saveSettings(store: KbStore, settings: KbSettings, env: NodeJS.ProcessEnv = process.env): Promise<KbSettings> {
  const normalized = normalizeKbSettings(settings, env);
  await store.setSetting(SETTINGS_KEY, JSON.stringify(normalized));
  return normalized;
}

/** 删除源三选模式：disable=停用；keep-data=删配置留数据；purge=删配置清数据。 */
export type SettingsMode = 'disable' | 'keep-data' | 'purge';

/** 删除源三选（V19，用户裁决）：disable=停用保留配置与数据；keep-data=删配置留数据；purge=删配置并清除已入库数据。
 * zg 索引按目录整体管理，无法按源清理——purge 后该源目录残留索引属已知边界（如实标注，不影响正确性：源已删不再查询）。 */
export async function deleteSource(
  store: KbStore,
  settings: KbSettings,
  prefix: string,
  mode: SettingsMode,
  env: NodeJS.ProcessEnv = process.env,
): Promise<KbSettings> {
  if (mode === 'disable') {
    return saveSettings(store, {
      ...settings,
      sources: settings.sources.map(s => s.prefix === prefix ? { ...s, enabled: false } : s),
    }, env);
  }
  const victim = settings.sources.find(s => s.prefix === prefix);
  const nextSources = settings.sources.filter(s => s.prefix !== prefix);
  if (mode === 'purge' && victim) {
    const otherPrefixes = nextSources.filter(s => s.prefix !== '').map(s => s.prefix);
    const victims = store.docsList()
      .map(d => d.doc_path)
      .filter(p => victim.prefix
        ? p.startsWith(`${victim.prefix}/`)
        : !otherPrefixes.some(pre => p.startsWith(`${pre}/`))); // 默认源：不归属其他前缀的都算它
    await store.purgeDocs(victims);
    // 图谱幂等重建（清掉指向已删文档的边与孤儿节点）
    const graph = await extractGraph(store, nextSources.filter(s => s.enabled).map(s => ({
      root: s.type === 'file' ? path.dirname(s.root) : s.root,
      prefix: s.prefix,
    })));
    await store.replaceGraph(graph.nodes, graph.edges);
  }
  return saveSettings(store, { ...settings, sources: nextSources }, env);
}
