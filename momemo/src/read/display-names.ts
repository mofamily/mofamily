// workspace-display-names.json 读取（与墨枢侧同款映射逻辑，momemo 独立持有避免跨包耦合）。

import fs from 'node:fs/promises';

/** workspace 路径 id（小写）→ displayName。 */
export async function readDisplayNames(file: string): Promise<Map<string, string>> {
  const map = new Map<string, string>();
  try {
    const raw = await fs.readFile(file, 'utf8');
    const doc = JSON.parse(raw) as { workspaces?: Record<string, { displayName?: string }> };
    for (const [id, ws] of Object.entries(doc.workspaces ?? {})) {
      if (ws?.displayName) map.set(id.toLowerCase(), ws.displayName);
    }
  } catch { /* 无映射文件时由调用方兜底 */ }
  return map;
}
