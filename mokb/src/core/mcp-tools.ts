// MCP 工具层（T5.1）：墨库知识能力 → MCP 工具的纯函数组装（可单测；server.ts 只做协议薄壳）。
// 工具返回 JSON 可序列化对象——AI 客户端（墨坊/其他）直接消费。
// V17 多源：检索走 zgQueryAll（按启用源并行），ctx.sources 与 kb-settings 同源。

import type { KbStore } from './kb-store.ts';
import { assembleAnswer } from './answer.ts';
import { gitHistoryOfDoc } from './git-history.ts';
import { zgQueryAll } from './zg.ts';
import { graphQuery } from './graph.ts';
import type { KbSource } from './kb-settings.ts';

export interface ToolContext {
  store: KbStore;
  sources: KbSource[];
}

/** 启用源（检索只对启用源生效）。 */
function activeSources(sources: KbSource[]): KbSource[] {
  return sources.filter(s => s.enabled);
}

/** kb_search：语义检索 → 四段式答案（最新内容/时间线/关联文档/路径直达）。 */
export async function kbSearchTool(ctx: ToolContext, query: string, limit = 7): Promise<unknown> {
  if (!query.trim()) throw new Error('query 必填');
  const hits = await zgQueryAll(activeSources(ctx.sources), query.trim(), Math.min(Math.max(limit, 1), 20));
  return assembleAnswer(ctx.store, query.trim(), hits);
}

/** kb_graph：以文档为中心的两跳关联子图（engine 如实标记）。 */
export async function kbGraphTool(ctx: ToolContext, docPath: string, hops: 1 | 2 = 2): Promise<unknown> {
  if (!docPath.trim()) throw new Error('docPath 必填');
  return graphQuery(ctx.store, `doc:${docPath.trim()}`, hops);
}

/** kb_timeline：文档变更事件（快照/git 归因）。 */
export function kbTimelineTool(ctx: ToolContext, docPath: string): unknown {
  if (!docPath.trim()) throw new Error('docPath 必填');
  return ctx.store.timelineOfDoc(docPath.trim());
}

/** kb_stats：知识库概览（分片/文档/项目分布/图规模）。 */
export function kbStatsTool(ctx: ToolContext): unknown {
  return { kb: ctx.store.stats(), graph: ctx.store.graphStats() };
}

/** kb_duplicates：跨目录重复内容。
 * 缺省 docPath → 全库重复分组（同一内容实体出现在 ≥2 个文档）；
 * 给 docPath → 该文档参与的副本清单（同一份内容还在哪些目录）。 */
export function kbDuplicatesTool(ctx: ToolContext, docPath?: string): unknown {
  const target = (docPath ?? '').trim();
  if (target) {
    return { doc: target, copies: ctx.store.copiesOfDoc(target) };
  }
  const groups = ctx.store.duplicateGroups(50);
  return { groups: groups.length, items: groups };
}

/** kb_git_history：某文档的 git 版本历史（**独立轨道**——git 的提交记录，
 * 与墨库变更史（扫描归因）不是一回事，agent 不要混用）。 */
export function kbGitHistoryTool(ctx: ToolContext, docPath: string): unknown {
  if (!docPath.trim()) throw new Error('docPath 必填');
  return gitHistoryOfDoc(ctx.store, docPath.trim());
}

/** kb_near_duplicates：近似重复族（向量层面"差一行"的同一份内容——
 * 精确指纹认不出的那类重复由它认出）。 */
export function kbNearDuplicatesTool(ctx: ToolContext, limit = 20): unknown {
  const n = Math.min(100, Math.max(1, Math.floor(limit)));
  const groups = ctx.store.nearGroups(n);
  return { groups: groups.length, items: groups };
}
