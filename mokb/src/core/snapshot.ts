// 快照归因（T3.2，M3 先行——git 模式暂缓）：非 git 目录的变更归因。
// 每次扫描比对 前版分片（kb.db）vs 新分片（当前文件内容）：
//   新分片在前版没有 → created；同 id 内容 hash 不同 → updated（保留前版摘要）；
//   前版有、新版没有 → removed。
// 注：分片 id 含 section 路径与同级序号——section 重命名 = 旧 removed + 新 created（M4 建 supersedes 边）。

import type { ChunkRow, TimelineEvent } from './kb-store.ts';
import type { ChunkDraft } from './chunks.ts';
import { chunkIdOf } from './chunks.ts';

function summaryOf(text: string, max = 80): string {
  const flat = text.replace(/\s+/g, ' ').trim();
  return flat.length > max ? `${flat.slice(0, max)}…` : flat;
}

/** 对比一个文档的前版分片与新版草稿 → 时间线事件（不落库，调用方 recordTimeline）。 */
export function diffDocChunks(oldRows: ChunkRow[], newDrafts: ChunkDraft[], docPath: string, now = new Date().toISOString()): TimelineEvent[] {
  const events: TimelineEvent[] = [];
  const oldById = new Map(oldRows.map(r => [r.id, r]));

  for (const draft of newDrafts) {
    const prev = oldById.get(draft.id);
    if (!prev) {
      events.push({
        chunk_id: draft.id,
        event: 'created',
        time: now,
        source: 'snapshot',
        summary: `新增分片「${draft.section}」：${summaryOf(draft.content)}`,
      });
      continue;
    }
    if (prev.content.trim() !== draft.content.trim()) {
      events.push({
        chunk_id: draft.id,
        event: 'updated',
        time: now,
        source: 'snapshot',
        summary: `内容变更「${draft.section}」：前版「${summaryOf(prev.content, 40)}」→ 现版「${summaryOf(draft.content, 40)}」`,
      });
    }
  }

  // 前版有、新版没有 → removed
  const newIds = new Set(newDrafts.map(d => chunkIdOf(d)));
  for (const old of oldRows) {
    if (!newIds.has(old.id)) {
      events.push({
        chunk_id: old.id,
        event: 'removed',
        time: now,
        source: 'snapshot',
        summary: `分片移除「${old.section ?? '(top)'}」：前版「${summaryOf(old.content, 40)}」`,
      });
    }
  }
  return events;
}
