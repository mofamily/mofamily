// 墨忆 MCP 端点（T5.4 / 方案 A）：stdio MCP server——记忆检索暴露给外部 agent（Codex/Claude/Cursor/OpenCode）。
// 配置示例（v1 手动配置；写入各 agent 配置文件的自动发现待后续，参考 zg install 模式）：
//   { "command": "node", "args": ["--experimental-strip-types", "G:\\15_mofamily\\momemo\\src\\mcp\\server.ts"] }
// 暴露工具：memory_search（语义检索，衰减重排）/ memory_stats（概览：总量/待索引/待仲裁冲突）。
// 数据源策略（2026-12-09 方案 A）：墨忆服务在线 → 走 family HTTP（主进程持写锁并记命中）；
// 墨忆未运行 → MemoryStore.open(file,{readOnly:true}) + 标量检索快照，不抢 memory.db / zvec 锁。

import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import path from 'node:path';
import { familyApi, familyStatus, productDir, type FamilyResult } from '@mofamily/kernel';
import { MemoryStore } from '../core/store.ts';
import { memorySearchTool, memoryStatsTool, type MomemoToolContext, type SearchableVector } from './tools.ts';

const dataDir = process.env.MOMEMO_DATA_DIR || productDir('momemo');
const online = (await familyStatus(['momemo'], { timeoutMs: 1500, maxAgeMs: 5000 }))[0]?.online === true;

/** 标量降级：zvec 集合带 LOCK 文件，外部进程再开必撞锁；未运行场景只用 SQLite 只读快照。 */
class KeywordVector implements SearchableVector {
  private readonly store: MemoryStore;
  constructor(store: MemoryStore) {
    this.store = store;
  }
  async search(query: string, topk: number): Promise<Array<{ id: string; score: number }>> {
    const rows = this.store.list({ keyword: query, limit: topk, includeArchived: true });
    return rows.map((entry, index) => ({
      id: entry.id,
      score: Math.max(0.01, 1 - index / Math.max(topk, 1)),
    }));
  }
}

const store = await MemoryStore.open(path.join(dataDir, 'memory.db'), { readOnly: true });
const ctx: MomemoToolContext = { store, vector: new KeywordVector(store) };
console.error(`[momemo-mcp] 数据源：${online ? '墨忆 HTTP 服务（在线）' : '本地只读快照（标量检索）'}`);

async function fromHttpOrLocal<T>(
  label: string,
  http: () => Promise<FamilyResult<T>>,
  local: () => T | Promise<T>,
): Promise<T> {
  if (online) {
    const result = await http();
    if (result.ok) return result.data;
    console.error(`[momemo-mcp] ${label} HTTP 失败，降级本地只读：${result.error}`);
  }
  return local();
}

const server = new McpServer({
  name: 'momemo',
  version: '0.1.0',
});

server.registerTool('memory_search', {
  title: '墨忆语义检索',
  description: '检索墨忆记忆库（层级记忆：项目/软件/时间/置信度），衰减重排（新且常用者优先）',
  inputSchema: {
    query: z.string().describe('检索文本（语义检索，不必逐字匹配）'),
    topk: z.number().int().min(1).max(50).default(10).describe('返回条数上限'),
    project: z.string().optional().describe('按项目过滤'),
    software: z.string().optional().describe('按来源软件过滤'),
    includeArchived: z.boolean().default(false).describe('是否包含已归档条目'),
  },
}, async ({ query, topk, project, software, includeArchived }) => ({
  content: [{ type: 'text', text: JSON.stringify(await fromHttpOrLocal(
    'memory_search',
    () => familyApi.momemo.search({ query, topk, project, software, includeArchived }),
    () => memorySearchTool(ctx, query, { topk, project, software, includeArchived }),
  ), null, 2) }],
}));

server.registerTool('memory_stats', {
  title: '墨忆概览',
  description: '记忆库统计：总数/按软件/按项目/待索引/待仲裁冲突',
  inputSchema: {},
}, async () => ({
  content: [{ type: 'text', text: JSON.stringify(await fromHttpOrLocal(
    'memory_stats',
    () => familyApi.momemo.stats(),
    () => memoryStatsTool(ctx),
  ), null, 2) }],
}));

const transport = new StdioServerTransport();
await server.connect(transport);
console.error('[momemo-mcp] stdio MCP server 就绪（memory_search / memory_stats）');
