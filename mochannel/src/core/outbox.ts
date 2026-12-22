// 产物双出口 + HTML 双格式 + M2 引用边 sidecar。
// useful → out/（墨库扫描源）；leisure → archive/。frontmatter/JSON 均带 owner: mochannel。
// target 必填且运行时校验：缺 target 绝不能悄悄写进真实 archive。

import fs from 'node:fs/promises';
import path from 'node:path';
import { atomicWrite, productDir } from '@mofamily/kernel';
import type { PointRow, ReferenceRow, TaskRow } from './store.ts';
import { publicHttpUrl } from './url-policy.ts';

export interface OutboxResult {
  file: string;
  htmlFile: string;
  referencesFile: string;
  files: Array<{ kind: 'markdown' | 'html' | 'references'; path: string }>;
  points: number;
}

export interface DeliverableOptions {
  signal?: AbortSignal;
  summary?: string;
  agentEndpoint?: string;
}

export function outboxDirs(env: NodeJS.ProcessEnv = process.env): { out: string; archive: string } {
  const root = dataRoot(env);
  return { out: path.join(root, 'out'), archive: path.join(root, 'archive') };
}

/** 产物出口目录覆盖（2026-12-07 用户反馈「出口没有配置」）：设置里的自定义目录。
 * 主进程在加载/保存设置时同步到这里——快照、写盘、墨库扫描源注册都走 dataRoot，一处生效。 */
let outboxRootOverride: string | null = null;
export function setOutboxRootOverride(root: string | null): void {
  outboxRootOverride = root && path.isAbsolute(root) ? root : null;
}
export function getOutboxRootOverride(): string | null {
  return outboxRootOverride;
}

function dataRoot(env: NodeJS.ProcessEnv): string {
  return outboxRootOverride || env.MOCHANNEL_DATA_DIR || productDir('mochannel', env);
}

function slugify(input: string, fallback: string): string {
  const cleaned = input.replace(/[\\/:*?"<>|#\s]+/g, '-').replace(/-+/g, '-').replace(/^-|-$/g, '').slice(0, 60);
  return cleaned || fallback;
}

export function timestampUrl(source: string | null, anchor: string | null): string | null {
  if (!source || !publicHttpUrl(source) || !anchor) return null;
  const match = /^(?:(\d+):)?(\d{1,2}):(\d{2})(?:–|$)/.exec(anchor);
  if (!match) return null;
  const seconds = Number(match[1] || 0) * 3600 + Number(match[2]) * 60 + Number(match[3]);
  try {
    const url = new URL(source);
    if (/(^|\.)bilibili\.com$/i.test(url.hostname)) url.searchParams.set('t', String(seconds));
    else if (/(^|\.)youtube\.com$/i.test(url.hostname) || url.hostname === 'youtu.be') url.searchParams.set('t', `${seconds}s`);
    else return null;
    return url.toString();
  } catch {
    return null;
  }
}

function escapeHtml(input: unknown): string {
  return String(input ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

function markdownText(input: unknown): string {
  return String(input ?? '').replace(/\\/g, '\\\\').replace(/([\[\]])/g, '\\$1').replace(/[\r\n]+/g, ' ');
}

function safeLink(url: string | null): string | null {
  return url && publicHttpUrl(url) ? url : null;
}

function verifyLabel(state: string): string {
  return state === 'verified' ? '已验证' : state === 'conflict' ? '存疑' : '未验证';
}

function referenceRows(task: TaskRow, points: PointRow[]): ReferenceRow[] {
  const now = new Date().toISOString();
  const rows: ReferenceRow[] = [];
  if (task.source_url) rows.push({ id: `${task.id}#source`, task_id: task.id, target: task.source_url, kind: 'references', anchor: null, verify_state: 'unverified', note: '原始来源', created_at: now });
  for (const point of points) {
    const timedSource = timestampUrl(task.source_url, point.anchor);
    if (timedSource) rows.push({ id: `${point.id}#source-anchor`, task_id: task.id, target: timedSource, kind: 'references', anchor: point.anchor, verify_state: 'unverified', note: '知识点原始时间锚点', created_at: now });
    const url = safeLink(point.verify_url);
    if (!url) continue;
    rows.push({
      id: `${point.id}#reference`, task_id: task.id, target: timestampUrl(url, point.anchor) ?? url, kind: 'references', anchor: point.anchor,
      verify_state: point.verify_state, note: point.verify_note, created_at: now,
    });
  }
  return rows;
}

/** 交付物与 channel.db 共用同一组来源边，避免数据库和 sidecar 口径漂移。 */
export function deliverableReferences(task: TaskRow, points: PointRow[]): Array<{ target: string; anchor: string | null; state: string; note: string | null }> {
  return referenceRows(task, points).map(ref => ({ target: ref.target, anchor: ref.anchor, state: ref.verify_state, note: ref.note }));
}

function markdown(task: TaskRow, points: PointRow[], target: 'mokb' | 'archive', refs: ReferenceRow[], options: DeliverableOptions): string {
  const verdict = target === 'mokb' ? 'useful' : 'leisure';
  const states = points.map(point => point.verify_state);
  const aggregate = states.includes('conflict') ? 'conflict' : states.length && states.every(state => state === 'verified') ? 'verified' : 'unverified';
  const fm = [
    '---',
    `title: ${JSON.stringify(task.title ?? task.id)}`,
    `source_url: ${JSON.stringify(task.source_url ?? '')}`,
    `source_type: ${JSON.stringify(task.source_type)}`,
    `site: ${JSON.stringify(task.site ?? '')}`,
    `collected_at: ${JSON.stringify(new Date().toISOString())}`,
    `verdict: ${verdict}`,
    `user_decision: ${task.user_decision}`,
    `model: ${JSON.stringify(task.model ?? '')}`,
    `verify_state: ${aggregate}`,
    `references: ${JSON.stringify(refs.map(ref => ref.target))}`,
    ...(options.agentEndpoint ? [`agent_endpoint: ${JSON.stringify(options.agentEndpoint)}`] : []),
    'owner: mochannel',
    '---',
  ].join('\n');
  const lines = [
    fm,
    '',
    `# ${task.title ?? task.id}`,
    '',
    `> 来源：${task.source_url ?? '—'}（${task.site ?? task.source_type}）　甄别：${verdict === 'useful' ? '有用' : '消遣'}（${task.model ?? '—'}）`,
    '',
    '## 摘要',
    '',
    options.summary || '（墨坊未参与梳理；以下保留甄别与验证原结论）',
    '',
    '## 知识点',
    '',
  ];
  if (points.length) {
    for (const point of points) {
      const sourceLink = timestampUrl(task.source_url, point.anchor);
      lines.push(`- ${markdownText(point.content)}${point.anchor ? `（${sourceLink ? `[${markdownText(point.anchor)}](${sourceLink})` : markdownText(point.anchor)}）` : ''}`);
    }
  } else lines.push('（无知识点——模型未提取或用户清空）');
  lines.push('', '## 验证结论', '');
  if (points.length) {
    for (const point of points) {
      // 引用链接只接受公网 http(s)（与 html() 的 safeLink 同纪律）；其余当纯文本，不生成可点链接。
      const cite = safeLink(point.verify_url);
      lines.push(`- **${verifyLabel(point.verify_state)}**：${markdownText(point.content)}${cite ? ` — [引用](${cite})` : ''}${point.verify_note ? `；${markdownText(point.verify_note)}` : ''}`);
    }
  } else lines.push('（无知识点可验证）');
  lines.push('', '## 来源链接', '');
  const unique = new Map<string, string>();
  for (const ref of refs) unique.set(ref.target, ref.target);
  if (task.source_url) unique.set(task.source_url, task.source_url);
  for (const url of unique.values()) lines.push(`- ${safeLink(url) ?? markdownText(url)}`);
  lines.push('');
  return lines.join('\n');
}

function html(task: TaskRow, points: PointRow[], target: 'mokb' | 'archive', options: DeliverableOptions): string {
  const verdict = target === 'mokb' ? '有用' : '消遣';
  const source = safeLink(task.source_url);
  const pointHtml = points.length ? points.map(point => {
    const timed = timestampUrl(task.source_url, point.anchor);
    const url = safeLink(point.verify_url);
    return `<article class="point"><h3>${escapeHtml(point.content)}</h3><p class="anchor">来源锚点：${timed ? `<a href="${escapeHtml(timed)}">${escapeHtml(point.anchor)}</a>` : escapeHtml(point.anchor ?? '未标注')}</p><p><span class="state ${escapeHtml(point.verify_state)}">${verifyLabel(point.verify_state)}</span> ${escapeHtml(point.verify_note ?? '')}</p>${url ? `<p><a href="${escapeHtml(url)}">验证引用</a></p>` : ''}</article>`;
  }).join('\n') : '<p>无知识点——模型未提取或用户清空。</p>';
  const refs = [...new Set([source, ...points.map(point => safeLink(point.verify_url))].filter((url): url is string => !!url))];
  return `<!DOCTYPE html>
<html lang="zh-CN"><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${escapeHtml(task.title ?? task.id)}</title>
<style>${htmlStyle}</style></head><body><main><header><p class="brand">墨渠 MoChannel · owner: mochannel</p><h1>${escapeHtml(task.title ?? task.id)}</h1><p>来源：${source ? `<a href="${escapeHtml(source)}">${escapeHtml(task.source_url)}</a>` : escapeHtml(task.source_url ?? '—')} · ${escapeHtml(task.site ?? task.source_type)}</p><p>甄别：${verdict} · 模型：${escapeHtml(task.model ?? '—')}</p></header><section><h2>摘要</h2><p>${escapeHtml(options.summary || '（墨坊未参与梳理；以下保留甄别与验证原结论）')}</p></section><section><h2>知识点</h2>${pointHtml}</section><section><h2>来源链接</h2><ul>${refs.map(url => `<li><a href="${escapeHtml(url)}">${escapeHtml(url)}</a></li>`).join('')}</ul></section><footer>仅限个人学习用途；所有结论可回溯至原来源。</footer></main></body></html>`;
}

const htmlStyle = `:root{color-scheme:light dark;--bg:#f4f6f8;--panel:#fff;--ink:#20242a;--muted:#657080;--line:#dce2e8;--accent:#237a68}*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--ink);font:15px/1.7 system-ui,"Microsoft YaHei",sans-serif}main{max-width:900px;margin:32px auto;padding:0 18px}header,section,footer{background:var(--panel);border:1px solid var(--line);border-radius:12px;padding:22px;margin-bottom:14px}h1{font-size:26px;margin:.2em 0}h2{font-size:19px;border-bottom:1px solid var(--line);padding-bottom:8px}.brand,.anchor,footer{color:var(--muted);font-size:13px}a{color:var(--accent);overflow-wrap:anywhere}.point{padding:10px 0;border-bottom:1px solid var(--line)}.point:last-child{border:0}.point h3{font-size:16px;margin:6px 0}.state{display:inline-block;border-radius:999px;padding:1px 9px;font-size:12px;background:#e8edf2}.state.verified{background:#dff3e9}.state.conflict{background:#fff0d6}@media(prefers-color-scheme:dark){:root{--bg:#141518;--panel:#1e1f22;--ink:#e7e9ec;--muted:#a8adb6;--line:#353941;--accent:#68c4af}}`;

export async function writeDeliverable(
  task: TaskRow,
  points: PointRow[],
  target: 'mokb' | 'archive',
  env: NodeJS.ProcessEnv = process.env,
  options: DeliverableOptions = {},
): Promise<OutboxResult> {
  if (target !== 'mokb' && target !== 'archive') throw new Error('target 必须是 mokb 或 archive；拒绝写入未指定出口');
  if (options.signal?.aborted) throw new Error('任务已停止');
  if (!env.MOCHANNEL_DATA_DIR && !env.APPDATA && !env.USERPROFILE) throw new Error('未指定数据目录：拒绝写入真实默认目录');
  const dir = path.join(dataRoot(env), target === 'mokb' ? 'out' : 'archive');
  await fs.mkdir(dir, { recursive: true, mode: 0o700 });
  const base = `${new Date().toISOString().slice(0, 10)}-${slugify(task.title ?? task.id, task.id)}-${task.id}`;
  const file = path.join(dir, `${base}.md`);
  const htmlFile = path.join(dir, `${base}.html`);
  const referencesFile = path.join(dir, `${base}.references.json`);
  const refs = referenceRows(task, points);
  const edges = {
    schema_version: 1,
    owner: 'mochannel',
    task_id: task.id,
    nodes: [{ id: `mochannel:${task.id}`, kind: 'doc', path: file, title: task.title ?? task.id }],
    edges: refs.map(ref => ({ from: `mochannel:${task.id}`, to: ref.target, kind: 'references', evidence: ref.id })),
  };
  const contents = [
    { kind: 'markdown' as const, path: file, text: markdown(task, points, target, refs, options) },
    { kind: 'html' as const, path: htmlFile, text: html(task, points, target, options) },
    { kind: 'references' as const, path: referencesFile, text: `${JSON.stringify(edges, null, 2)}\n` },
  ];
  try {
    for (const item of contents) {
      if (options.signal?.aborted) throw new Error('任务已停止');
      await atomicWrite(item.path, item.text);
    }
  } catch (error) {
    await Promise.all(contents.map(item => fs.rm(item.path, { force: true }).catch(() => {})));
    throw error;
  }
  return { file, htmlFile, referencesFile, files: contents.map(({ kind, path: filePath }) => ({ kind, path: filePath })), points: points.length };
}
