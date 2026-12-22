// 墨库 MCP 端点（T5.1 / 方案 A）：stdio MCP server——AI 客户端配置示例：
//   { "command": "node", "args": ["--experimental-strip-types", "G:\\15_mofamily\\mokb\\src\\mcp\\server.ts"] }
// 暴露工具：kb_search（四段式检索）/ kb_graph（两跳子图）/ kb_timeline（变更事件）/ kb_stats（概览）/
// kb_duplicates（重复内容）/ kb_git_history（git 版本历史）。
// 协议壳由 @modelcontextprotocol/sdk 承担，工具逻辑在 core/mcp-tools.ts（可单测）。
// 数据源策略（2026-12-09 方案 A）：墨库服务在线 → registry + token + HTTP（不打开本地库）；
// 未运行/HTTP 失败 → KbStore.open(file,{readOnly:true}) 只读快照，不抢 kb.db 进程锁。

import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import path from 'node:path';
import { familyApi, familyStatus, productDir, type FamilyResult } from '@mofamily/kernel';
import { KbStore } from '../core/kb-store.ts';
import { kbSearchTool, kbGraphTool, kbTimelineTool, kbStatsTool, kbDuplicatesTool, kbGitHistoryTool, kbNearDuplicatesTool, type ToolContext } from '../core/mcp-tools.ts';
import { kbSettingsFile } from '../core/kb-settings.ts';
import { loadSettings } from '../core/settings-io.ts';

const dataDir = process.env.MOKB_DATA_DIR || productDir('mokb');
const online = (await familyStatus(['mokb'], { timeoutMs: 1500, maxAgeMs: 5000 }))[0]?.online === true;

const store = await KbStore.open(path.join(dataDir, 'kb.db'), { readOnly: true });
// V17 多源 + V19.4：settings 的真源是 kb.db settings 表（json 只一次性导入兜底）。
// 只读快照下 loadSettings 不会回写 kb.db，避免与运行中的墨库抢锁。
const { sources } = await loadSettings(store, kbSettingsFile(dataDir));
const ctx: ToolContext = { store, sources };
console.error(`[mokb-mcp] 数据源：${online ? '墨库 HTTP 服务（在线）' : '本地只读快照'}`);

async function fromHttpOrLocal<T>(
  label: string,
  http: () => Promise<FamilyResult<T>>,
  local: () => T | Promise<T>,
): Promise<T> {
  if (online) {
    const result = await http();
    if (result.ok) return result.data;
    console.error(`[mokb-mcp] ${label} HTTP 失败，降级本地只读：${result.error}`);
  }
  return local();
}

const server = new McpServer({
  name: 'mokb',
  version: '0.1.0',
});

function text(value: unknown): { content: Array<{ type: 'text'; text: string }> } {
  return { content: [{ type: 'text', text: JSON.stringify(value, null, 2) }] };
}

server.registerTool('kb_search', {
  title: '墨库知识检索',
  description: '语义检索家族知识库（全部启用扫描源），返回四段式答案：最新内容/变更时间线/关联文档/路径直达',
  inputSchema: {
    query: z.string().describe('检索文本（语义检索，不必逐字匹配）'),
    limit: z.number().int().min(1).max(20).default(7).describe('返回段数上限'),
  },
}, async ({ query, limit }) => text(await fromHttpOrLocal(
  'kb_search',
  () => familyApi.mokb.search({ q: query, limit }),
  () => kbSearchTool(ctx, query, limit),
)));

server.registerTool('kb_graph', {
  title: '墨库关联图谱',
  description: '以文档为中心的两跳关联子图（references/belongs/supersedes 边）',
  inputSchema: {
    docPath: z.string().describe('中心文档相对路径（相对扫描根）'),
    hops: z.union([z.literal(1), z.literal(2)]).default(2).describe('跳数'),
  },
}, async ({ docPath, hops }) => text(await fromHttpOrLocal(
  'kb_graph',
  () => familyApi.mokb.graph(docPath, hops),
  () => kbGraphTool(ctx, docPath, hops),
)));

server.registerTool('kb_timeline', {
  title: '墨库变更时间线',
  description: '文档的变更事件流（快照/git 归因，含前版摘要）',
  inputSchema: {
    docPath: z.string().describe('文档相对路径'),
  },
}, async ({ docPath }) => text(await fromHttpOrLocal(
  'kb_timeline',
  () => familyApi.mokb.timeline(docPath),
  () => kbTimelineTool(ctx, docPath),
)));

server.registerTool('kb_stats', {
  title: '墨库概览',
  description: '知识库统计：分片/文档/项目分布/图谱规模',
  inputSchema: {},
}, async () => text(await fromHttpOrLocal(
  'kb_stats',
  () => familyApi.mokb.mcpStats(),
  () => kbStatsTool(ctx),
)));

// V20：重复内容（同一份内容被放在多个目录）——agent 可直接问"这段内容还有哪些地方有"
server.registerTool('kb_duplicates', {
  title: '墨库重复内容',
  description: '跨目录重复内容清单：缺省 docPath 返回全库重复分组；给 docPath 返回该文档的副本清单（同一内容实体还出现在哪些目录）',
  inputSchema: {
    docPath: z.string().optional().describe('文档相对路径（缺省=全库重复分组）'),
  },
}, async ({ docPath }) => text(await fromHttpOrLocal(
  'kb_duplicates',
  () => familyApi.mokb.duplicates(docPath),
  () => kbDuplicatesTool(ctx, docPath),
)));

// V21：git 版本历史（独立轨道——git 的提交记录，与墨库变更史不是一回事）
server.registerTool('kb_git_history', {
  title: '墨库版本历史（git）',
  description: '某文档的 git 提交历史（提交/作者/改动的行区间）——这是 git 自己的历史，不是墨库的变更轨迹；墨库变更史请用 kb_timeline',
  inputSchema: {
    docPath: z.string().describe('文档相对路径'),
  },
}, async ({ docPath }) => text(await fromHttpOrLocal(
  'kb_git_history',
  () => familyApi.mokb.gitHistory(docPath),
  () => kbGitHistoryTool(ctx, docPath),
)));

// V22：近似重复（向量层面"差一行"的同一份内容——精确指纹认不出的那类重复）
server.registerTool('kb_near_duplicates', {
  title: '墨库近似重复',
  description: '近似重复内容族：同一份内容改了标点/空格/个别字后散落在不同目录的分组（向量识别，相似度如实标注）',
  inputSchema: {
    limit: z.number().int().min(1).max(100).default(20).describe('返回族数上限'),
  },
}, async ({ limit }) => ({
  content: [{ type: 'text', text: JSON.stringify(kbNearDuplicatesTool(ctx, limit), null, 2) }],
}));

const transport = new StdioServerTransport();
await server.connect(transport);
console.error('[mokb-mcp] stdio MCP server 就绪（kb_search / kb_graph / kb_timeline / kb_stats / kb_duplicates / kb_git_history / kb_near_duplicates）');
