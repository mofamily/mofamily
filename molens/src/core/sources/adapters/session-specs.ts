// 参数化 JSONL 会话用量适配器引擎（2026-12-24）：每款软件一份提取规则，
// 统一只读、字节游标、dedupeKey 幂等、只入账非零 token 的真实用量行。

import fs from 'node:fs/promises';
import path from 'node:path';
import type { CallEvent } from '@mofamily/kernel';
import type { SourceAdapter, AdapterReadResult } from './types.ts';
import { fingerprintOfFiles } from './fingerprint.ts';
import { readJsonlIncremental, looksLikeUsageLine } from './jsonl-cursor.ts';

export interface SessionSpec {
  id: string;
  label: string;
  roots(env?: NodeJS.ProcessEnv): string[];
  /** 递归匹配文件后缀与路径片段。 */
  match(file: string): boolean;
  extract(row: Record<string, unknown>, file: string): CallEvent | null;
  capabilities: SourceAdapter['capabilities'];
  stateKey?: string;
}

function num(v: unknown): number | null {
  return typeof v === 'number' && Number.isFinite(v) ? v : null;
}

function iso(v: unknown): string | null {
  if (typeof v === 'string' && !Number.isNaN(new Date(v).getTime())) return new Date(v).toISOString();
  if (typeof v === 'number' && v > 1e11 && !Number.isNaN(new Date(v).getTime())) return new Date(v).toISOString();
  return null;
}

function findDict(root: Record<string, unknown>, keyTest: (k: string) => boolean, depth = 0): Record<string, unknown> | null {
  if (depth > 5) return null;
  for (const [k, v] of Object.entries(root)) {
    if (keyTest(k) && v && typeof v === 'object' && !Array.isArray(v)) return v as Record<string, unknown>;
    if (v && typeof v === 'object' && !Array.isArray(v)) {
      const found = findDict(v as Record<string, unknown>, keyTest, depth + 1);
      if (found) return found;
    }
  }
  return null;
}

function findScalar(root: Record<string, unknown>, keyTest: (k: string) => boolean, depth = 0): unknown {
  if (depth > 5) return undefined;
  for (const [k, v] of Object.entries(root)) {
    if (keyTest(k) && (typeof v === 'string' || typeof v === 'number')) return v;
    if (v && typeof v === 'object' && !Array.isArray(v)) {
      const found = findScalar(v as Record<string, unknown>, keyTest, depth + 1);
      if (found !== undefined) return found;
    }
  }
  return undefined;
}

function buildEvent(opts: {
  spec: SessionSpec; model: string; time: string; input: number | null; output: number | null;
  cacheRead?: number | null; cacheWrite?: number | null; reasoning?: number | null;
  latencyMs?: number | null; costAmount?: number | null; ok?: boolean; category?: string | null;
  sessionId?: string | null; dedupe: string; raw: Record<string, unknown>;
}): CallEvent | null {
  const input = opts.input ?? 0;
  const output = opts.output ?? 0;
  if (input + output + (opts.cacheRead ?? 0) + (opts.cacheWrite ?? 0) <= 0) return null; // 不造 0 token 噪音
  return {
    software: opts.spec.id, model: opts.model || 'unknown', upstream: opts.spec.id, source: opts.spec.id,
    tokensIn: input, tokensOut: output,
    tokensCacheRead: opts.cacheRead ?? null, tokensCacheWrite: opts.cacheWrite ?? null,
    tokensReasoning: opts.reasoning ?? null,
    latencyMs: opts.latencyMs ?? null, ok: opts.ok ?? true, time: opts.time, category: opts.category ?? null,
    sessionId: opts.sessionId ?? null, dedupeKey: `${opts.spec.id}:${opts.dedupe}`,
    rawPayload: JSON.stringify(opts.raw).slice(0, 16_000), schema_version: 1,
  };
}

async function listFiles(dir: string, match: (f: string) => boolean, out: string[] = [], depth = 0): Promise<string[]> {
  if (depth > 7) return out;
  const entries = await fs.readdir(dir, { withFileTypes: true }).catch(() => []);
  for (const e of entries) {
    const full = path.join(dir, e.name);
    if (e.isDirectory()) await listFiles(full, match, out, depth + 1);
    else if (e.isFile() && match(full)) out.push(full);
  }
  return out;
}

/** 把一份 SessionSpec 装配成只读 SourceAdapter（locate / fingerprint / read）。 */
export function makeSessionAdapter(spec: SessionSpec): SourceAdapter {
  return {
    id: spec.id, label: spec.label, granularity: 'single', capabilities: spec.capabilities,
    async locate(env = process.env) {
      for (const root of spec.roots(env)) {
        if ((await fs.stat(root).catch(() => null))?.isDirectory()) return root;
      }
      return null;
    },
    /** 源指纹：匹配到的文件集合（mtime+size 哈希）；算不出来就 null（不跳过）。 */
    async fingerprint({ env = process.env }): Promise<string | null> {
      const files: string[] = [];
      for (const root of spec.roots(env)) await listFiles(root, spec.match, files);
      return fingerprintOfFiles(files);
    },
    async read({ stateFile, env = process.env }): Promise<AdapterReadResult> {
      const files: string[] = [];
      for (const root of spec.roots(env)) {
        await listFiles(root, spec.match, files);
      }
      const read = await readJsonlIncremental({
        files,
        stateFile,
        parse: (row, _line, file) => spec.extract(row, file),
        // 会话文件里 user/tool/元数据行本来就该跳过：只有「带 usage 类字段、却连数值型 token 都没有」才算可疑
        // （以前写成 parsed !== null ⇒ 所有 JSON 行都判可疑 ⇒ 纯非用量文件永远零产出、游标停在 0）。
        isSuspicious: (line, parsed) => looksLikeUsageLine(line, parsed),
      });
      // 第一段只读：游标快照交主进程，入账成功后才落盘
      return {
        ok: true, emitted: read.events.length, rows: read.rows,
        events: read.events, state: read.state, pathsChanged: read.pathsChanged, stalled: read.stalled,
      };
    },
  };
}

import { homeOf, appDataOf } from '../env-paths.ts';
const HOME = (env?: NodeJS.ProcessEnv) => homeOf(env);
const APPDATA = (env?: NodeJS.ProcessEnv) => appDataOf(env);

export const CODEARTS_SPEC: SessionSpec = {
  id: 'codearts', label: 'CodeArts', capabilities: ['reasoningTokens', 'cacheTokens', 'backfill'],
  roots: (env) => [path.join(HOME(env), '.codearts', 'kernel', 'sessions')],
  match: f => f.endsWith('history.jsonl'),
  extract(row, file) {
    const u = row.token_usage as Record<string, unknown> | undefined;
    if (!u || typeof u !== 'object') return null;
    const time = iso(row.timestamp);
    if (!time) return null;
    const model = String((row.model_ref as Record<string, unknown> | undefined)?.model_id ?? 'unknown');
    const id = String(row.id ?? `${time}:${model}:${u.total_tokens}`);
    return buildEvent({
      spec: CODEARTS_SPEC, model, time,
      input: num(u.prompt_tokens), output: num(u.completion_tokens),
      cacheRead: num(u.cached_tokens), reasoning: num(u.reasoning_tokens),
      sessionId: path.basename(path.dirname(file)) || null,
      dedupe: id, raw: row,
    });
  },
};

export const QWEN_SPEC: SessionSpec = {
  id: 'qwen', label: '千问', capabilities: ['reasoningTokens', 'cacheTokens', 'backfill'],
  roots: (env) => [path.join(HOME(env), '.qwen', 'projects')],
  match: f => f.endsWith('.jsonl'),
  extract(row) {
    const u = findDict(row, k => k === 'token_usage' || k === 'usage' || k.includes('token_count') && k.endsWith('count'));
    // 实测（2026-12-28）：qwen-code 的用量行是平铺字段（systemPayload 里的 `qwen-code.api_response`：
    // input_token_count / output_token_count / cached_content_token_count / thoughts_token_count / duration_ms /
    // model / prompt_id），**没有任何字典包着它们** ⇒ findDict 恒为 null。
    // 以前 input/output/model/latency 靠下面的 findScalar 兜住了，但 cacheRead / reasoning 只读 u ⇒ 永远是 null
    // （账本里 qwen 367 条 tcr 全 0，而实测 195 行有缓存命中、合计 11,654,457）⇒ 这里同样补上 findScalar。
    // 注：u 仍保持原样（prompt_id 不参与去重键）⇒ dedupeKey 不变，重采不会造重复行。
    const input = num(u?.input_token_count) ?? num(findScalar(row, k => k === 'input_token_count'));
    const output = num(u?.output_token_count) ?? num(findScalar(row, k => k === 'output_token_count'));
    const time = iso(row.timestamp) ?? iso(findScalar(row, k => k === 'timestamp'));
    if (!time || (input === null && output === null)) return null;
    const model = String(u?.model ?? findScalar(row, k => k === 'model') ?? 'unknown');
    const latency = num(u?.duration_ms) ?? num(findScalar(row, k => k === 'duration_ms'));
    const id = String(u?.prompt_id ?? row.uuid ?? `${time}:${model}:${input}:${output}`);
    return buildEvent({
      spec: QWEN_SPEC, model, time, input, output,
      cacheRead: num(u?.cached_content_token_count) ?? num(findScalar(row, k => k === 'cached_content_token_count')),
      reasoning: num(u?.thoughts_token_count) ?? num(findScalar(row, k => k === 'thoughts_token_count')),
      latencyMs: latency, sessionId: typeof row.sessionId === 'string' ? row.sessionId : null,
      dedupe: id, raw: row,
    });
  },
};

export const ZCODE_SPEC: SessionSpec = {
  id: 'zcode', label: 'ZCode', capabilities: ['cacheTokens', 'backfill'],
  roots: (env) => [path.join(HOME(env), '.zcode', 'cli', 'rollout')],
  match: f => f.endsWith('.jsonl'),
  extract(row) {
    const u = findDict(row, k => k === 'usage') ?? findDict(row, k => k.includes('usage'));
    if (!u) return null;
    const input = num(u.input_tokens) ?? num(u.inputTokens);
    const output = num(u.output_tokens) ?? num(u.outputTokens);
    const time = iso(row.completedAt) ?? iso(row.startedAt);
    if (!time || (input === null && output === null)) return null;
    const model = String((row.model as Record<string, unknown> | undefined)?.modelId ?? row.modelId ?? 'unknown');
    const id = String(row.requestId ?? row.traceId ?? `${time}:${model}:${input}:${output}`);
    return buildEvent({
      spec: ZCODE_SPEC, model, time, input, output,
      cacheRead: num(u.cache_read_input_tokens) ?? num(u.cacheReadInputTokens),
      cacheWrite: num(u.cache_creation_input_tokens),
      latencyMs: num(row.durationMs),
      sessionId: typeof row.sessionId === 'string' ? row.sessionId : null,
      dedupe: id, raw: row,
    });
  },
};

export const MINIMAX_SPEC: SessionSpec = {
  // ⚠️ 这个 spec 只作**自定义来源的行解析模板**（SESSION_EXTRACTORS）用；
  // MiniMax 本体的适配器是 adapters/minimax.ts（独立实现）——因为它上报的 cacheRead 是**会话内累计值**，
  // 通用 spec 按行直存会把缓存读重复计几十到几百倍（实测比值中位数 254）。
  id: 'minimax', label: 'MiniMax Code', capabilities: ['cacheTokens', 'backfill'],
  roots: (env) => [path.join(HOME(env), '.minimax', 'v2', 'sessions')],
  match: f => f.endsWith('messages.jsonl'),
  extract(row) {
    const msg = row.message as Record<string, unknown> | undefined;
    const u = msg?.usage as Record<string, unknown> | undefined;
    if (!u) return null;
    const time = iso(msg?.timestamp);
    if (!time) return null;
    return buildEvent({
      spec: MINIMAX_SPEC, model: String(msg?.model ?? 'unknown'), time,
      input: num(u.input), output: num(u.output),
      cacheRead: num(u.cacheRead), cacheWrite: num(u.cacheWrite),
      sessionId: typeof row.turn_id === 'string' ? row.turn_id : null,
      dedupe: String(msg?.responseId ?? row.message_id ?? `${time}:${u.input}:${u.output}`),
      raw: row,
    });
  },
};

export const LINGXI_SPEC: SessionSpec = {
  id: 'lingxi', label: 'WPS 灵犀', capabilities: ['cacheTokens', 'backfill'],
  // 2026-12-28：只读 WPS 灵犀自己的落盘（%APPDATA%\WPS 灵犀\...rollout.jsonl）。
  // 原先这里同时读 ~/.office-raccoon/agent/log/sessions（小浣熊的旧格式副本）⇒ 两个软件被并成一行，
  // 归属也混在一起；现在商汤小浣熊 由独立适配器 xiaohuanxiong 负责（见 adapters/xiaohuanxiong.ts）。
  roots: (env = process.env) => [
    path.join(APPDATA(env), 'WPS 灵犀', 'app-server-data', 'state', 'accounts'),
  ],
  match: f => f.endsWith('rollout.jsonl'),
  extract(row) {
    // ⚠️ 事件类型过滤（2026-12-27 修正，详见 docs/molens/dev/多软件Token统计口径差异-补充取证与方案修正）：
    // WPS 灵犀的会话 trace 里 **5 类事件都带 usage**——
    //   llm.response  = 真实的一次模型调用       ✅ 该计
    //   llm.request   = 同一调用的请求侧 usage    ❌ 会与 response 重复
    //   turn.end      = 整轮汇总（= 该轮所有 response 之和）❌ 重复（当天整整多算一倍）
    //   component.end = 子 agent 汇总             ❌ 重复
    //   tool.response = 工具返回里透传的 usage    ❌ 重复
    // 旧口径用 findDict(row,'usage') 不看事件类型 ⇒ 汇总行被当成独立调用计入。
    const event = typeof row.event === 'string' ? row.event : null;
    if (event !== null && event !== 'llm.response') return null;
    const data = row.data && typeof row.data === 'object' && !Array.isArray(row.data)
      ? row.data as Record<string, unknown> : null;
    const u = findDict(row, k => k === 'usage') ?? (data ? findDict(data, k => k === 'usage') : null);
    if (!u) return null;
    const time = iso(row.create_time) ?? iso(row.timestamp) ?? iso(findScalar(row, k => k === 'create_time'));
    if (!time) return null;
    const model = String(row.model ?? data?.model ?? findScalar(row, k => k === 'model') ?? 'unknown');
    const sid = row.session_id ?? row.acp_session_id ?? data?.request_session_id;
    return buildEvent({
      spec: LINGXI_SPEC, model, time,
      input: num(u.input_tokens) ?? num(u.prompt_tokens),
      output: num(u.output_tokens) ?? num(u.completion_tokens),
      cacheRead: num(u.cached_tokens),
      sessionId: typeof sid === 'string' || typeof sid === 'number' ? String(sid) : null,
      dedupe: String(row.llm_call_id ?? row.id ?? `${sid}:${time}:${u.total_tokens}`),
      raw: row,
    });
  },
};

export const AUTOCLAW_SESSION_SPEC: SessionSpec = {
  id: 'autoclaw', label: 'AutoClaw', capabilities: ['cacheTokens', 'backfill'],
  roots: (env) => [path.join(HOME(env), '.openclaw-autoclaw', 'agents')],
  match: f => f.endsWith('.jsonl'),
  extract(row) {
    const msg = row.message as Record<string, unknown> | undefined;
    const u = msg?.usage as Record<string, unknown> | undefined;
    if (!u) return null;
    const time = iso(msg?.timestamp) ?? iso(row.timestamp);
    if (!time) return null;
    return buildEvent({
      spec: AUTOCLAW_SESSION_SPEC, model: String(msg?.model ?? 'unknown'), time,
      input: num(u.input), output: num(u.output), cacheRead: num(u.cacheRead), cacheWrite: num(u.cacheWrite),
      sessionId: typeof row.sessionId === 'string' ? row.sessionId : null,
      dedupe: String(row.id ?? `${time}:${msg?.model}:${u.input}:${u.output}`),
      raw: row,
    });
  },
};

export const JSONL_SPECS: SessionSpec[] = [
  CODEARTS_SPEC, QWEN_SPEC, ZCODE_SPEC, MINIMAX_SPEC, LINGXI_SPEC, AUTOCLAW_SESSION_SPEC,
];

/** 供 L4 自定义来源复用的行解析模板（选模板后填自己的路径即可采集）。 */
export const SESSION_EXTRACTORS: Record<string, SessionSpec['extract']> = Object.fromEntries(
  JSONL_SPECS.map(s => [s.id, s.extract]),
);
