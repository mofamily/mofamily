// 适配器只读探针（Codex / Qoder / AtomCode）：只列路径、文件名与 JSON 顶层键名，
// 不读取消息正文、不打印凭据、不臆造 usage 映射；实测通过后才编写专用适配器。
import { homeOf, appDataOf } from '../env-paths.ts';
// P2 适配器只读探针（Codex / Qoder / AtomCode）：只列路径、文件名与 JSON 顶层键名，
// 不读取消息正文、不打印凭据、不臆造 usage 映射；实测通过后才编写专用适配器。

import fs from 'node:fs/promises';
import path from 'node:path';

export interface ProbeReport {
  id: string;
  label: string;
  found: boolean;
  paths: string[];
  sampleKeys: string[];
  verdict: 'implemented' | 'ready' | 'needs-mapping' | 'empty';
  note: string;
}

async function sampleJsonKeys(file: string, maxLines = 10): Promise<string[]> {
  const text = await fs.readFile(file, 'utf8').catch(() => '');
  if (!text) return [];
  const keys = new Set<string>();
  for (const line of text.split('\n').slice(0, maxLines)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const obj = JSON.parse(trimmed) as unknown;
      if (obj && typeof obj === 'object' && !Array.isArray(obj)) {
        for (const k of Object.keys(obj as Record<string, unknown>)) keys.add(k);
      }
    } catch { /* 非 JSON 行跳过 */ }
  }
  return [...keys];
}

async function firstFileIn(dir: string, predicate: (name: string) => boolean): Promise<string | null> {
  const entries = await fs.readdir(dir, { withFileTypes: true }).catch(() => []);
  for (const e of entries) {
    if (e.isFile() && predicate(e.name)) return path.join(dir, e.name);
  }
  return null;
}

/** 只读探测各适配器数据目录是否存在、列出样例文件顶层键名（不读正文、不打印凭据）。 */
export async function probeAdapters(env: NodeJS.ProcessEnv = process.env): Promise<ProbeReport[]> {
  const home = homeOf(env);
  const appData = appDataOf(env);
  const reports: ProbeReport[] = [];

  // Codex：优先 sessions/*.jsonl，其次 logs_2.sqlite
  const codexSessions = path.join(home, '.codex', 'sessions');
  const codexFile = await firstFileIn(codexSessions, n => n.endsWith('.jsonl'));
  reports.push({
    id: 'codex', label: 'Codex', found: Boolean(codexFile),
    paths: [codexSessions],
    sampleKeys: codexFile ? await sampleJsonKeys(codexFile) : [],
    verdict: codexFile ? 'implemented' : 'ready',
    note: codexFile ? '已实现精确 usage 适配器（含缓存读/写与推理 token）' : '已实现适配器；本机暂无 sessions/*.jsonl（logs_2.sqlite 为运行日志）',
  });

  // Qoder：权益状态 json + logs
  const qoderEquity = path.join(appData, 'Qoder', 'User', 'aicoding-usage-equity-notice-state.json');
  const qoderRaw = await fs.readFile(qoderEquity, 'utf8').catch(() => '');
  let qoderKeys: string[] = [];
  try {
    const parsed = JSON.parse(qoderRaw) as unknown;
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) qoderKeys = Object.keys(parsed as Record<string, unknown>);
  } catch { /* 非 JSON */ }
  reports.push({
    id: 'qoder', label: 'Qoder', found: Boolean(qoderRaw),
    paths: [qoderEquity, path.join(home, '.qoder', 'logs')],
    sampleKeys: qoderKeys,
    verdict: 'implemented',
    note: '已实现精确 usage 适配器（chat_message.token_info，逐次请求 token；含缓存读/写与推理）',
  });

  // AtomCode：sessions/<项目哈希>/<sessionId>.events（新格式）；旧会话为 *.jsonl + *.meta
  const atomRoot = path.join(home, '.atomcode', 'sessions');
  const dirs = await fs.readdir(atomRoot, { withFileTypes: true }).catch(() => []);
  let atomFile: string | null = null;
  for (const d of dirs.filter(x => x.isDirectory())) {
    const dir = path.join(atomRoot, d.name);
    atomFile = await firstFileIn(dir, n => n.endsWith('.events')) ?? await firstFileIn(dir, n => n.endsWith('.jsonl'));
    if (atomFile) break;
  }
  reports.push({
    id: 'atomcode', label: 'AtomCode', found: Boolean(atomFile),
    paths: [atomRoot],
    sampleKeys: atomFile ? await sampleJsonKeys(atomFile) : [],
    verdict: atomFile ? 'implemented' : 'ready',
    note: atomFile ? '已实现精确 usage 适配器（.events 每轮 usage.prompt/completion/cached；旧会话 .meta turn_stats + .jsonl）' : '已实现适配器；本机暂无 sessions/*/*.events 或 *.jsonl',
  });

  // TeleAgent：Electron 应用，userData 在 ~/.local/share/TeleAgent，库在 users/<owner>/teleagent.db
  const teleUsers = path.join(home, '.local', 'share', 'TeleAgent', 'users');
  const teleDirs = await fs.readdir(teleUsers, { withFileTypes: true }).catch(() => []);
  let teleDb: string | null = null;
  for (const d of teleDirs.filter(x => x.isDirectory())) {
    const candidate = path.join(teleUsers, d.name, 'teleagent.db');
    if (await fs.stat(candidate).then(s => s.isFile()).catch(() => false)) { teleDb = candidate; break; }
  }
  reports.push({
    id: 'teleagent', label: 'TeleAgent', found: Boolean(teleDb),
    paths: [teleUsers],
    sampleKeys: [],
    verdict: teleDb ? 'implemented' : 'ready',
    note: teleDb ? '已实现精确 usage 适配器（message 表 assistant 行 tokens：input 已含 cache.read、output 含 reasoning；WAL 帧合并读取）' : '已实现适配器；本机暂无 users/*/teleagent.db',
  });

  return reports;
}
