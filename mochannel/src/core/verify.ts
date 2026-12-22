// M3 联网验证：SearchProvider 可切换（DuckDuckGo HTML / 自建 SearXNG）。
// 搜索只提供候选；结论由模型对原文与已抓取证据交叉比对，URL 只能从真实候选中选择。
// 抓取不到、证据不足或模型失效一律 unverified，绝不编造“已验证”。

import { extractJsonObject } from './llm.ts';
import type { CallRecorder } from './call-log.ts';
import { SKILLS } from './skills/registry.ts';
import { runSkillStep } from './skills/runner.ts';
import type { AgentPick } from './agents/router.ts';
import type { AgentRunner } from './agents/types.ts';
import { htmlToSegments, type TextSegment } from './extract.ts';
import type { PointRow, TaskRow } from './store.ts';
import { assertPublicHttpUrl, fetchPublicHttp, publicHttpUrl } from './url-policy.ts';

export type VerifyState = 'verified' | 'unverified' | 'conflict';
export interface SearchHit {
  title: string;
  url: string;
  snippet: string;
}
export interface SearchProvider {
  id: string;
  search(query: string, signal?: AbortSignal, fetchImpl?: typeof fetch): Promise<SearchHit[]>;
}
export interface Evidence {
  index: number;
  pointId: string;
  url: string;
  title: string;
  text: string;
}
export interface VerifiedPoint {
  id: string;
  state: VerifyState;
  url: string | null;
  note: string;
  sources: SearchHit[];
}

function decodeHtml(input: string): string {
  return input.replace(/&amp;/g, '&').replace(/&quot;/g, '"').replace(/&#39;|&apos;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&nbsp;/g, ' ');
}

function ddgLink(href: string): string | null {
  const value = decodeHtml(href.replace(/&amp;/g, '&'));
  if (/^\/\/duckduckgo\.com\/l\//i.test(value)) {
    try { return new URL(`https:${value}`).searchParams.get('uddg'); } catch { return null; }
  }
  return value;
}

/** 一次搜索最长等多久。带任务信号时也要有这个上限：搜索引擎连不上（或被墙）时不能等到系统连接超时，几条知识点就卡上好几分钟。 */
const SEARCH_TIMEOUT_MS = 12_000;

export const ddgProvider: SearchProvider = {
  id: 'duckduckgo-html',
  async search(query, signal, fetchImpl = globalThis.fetch) {
    const scope = withTimeout(signal, SEARCH_TIMEOUT_MS);
    try {
      const response = await fetchPublicHttp(`https://html.duckduckgo.com/html/?q=${encodeURIComponent(query)}`, {
        signal: scope.signal,
        headers: { 'user-agent': 'Mozilla/5.0 (MoChannel; personal knowledge verification)' },
      }, fetchImpl);
      if (!response.ok) throw new Error(`DuckDuckGo HTTP ${response.status}`);
      const html = await response.text();
      const hits: SearchHit[] = [];
      const blocks = html.match(/<div[^>]+class="[^"]*result[^"]*"[\s\S]*?(?=<div[^>]+class="[^"]*result[^"]*"|$)/gi) ?? [];
      for (const block of blocks) {
        const anchor = /<a[^>]+class="[^"]*result__a[^"]*"[^>]+href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/i.exec(block);
        if (!anchor) continue;
        const url = ddgLink(anchor[1]);
        if (!url || !publicHttpUrl(url)) continue;
        const snippet = /<a[^>]+class="[^"]*result__snippet[^"]*"[^>]*>([\s\S]*?)<\/a>/i.exec(block)?.[1] ?? '';
        hits.push({ title: decodeHtml(anchor[2].replace(/<[^>]+>/g, '')).trim(), url, snippet: decodeHtml(snippet.replace(/<[^>]+>/g, '')).trim() });
        if (hits.length >= 5) break;
      }
      return hits;
    } finally { scope.dispose(); }
  },
};

export function searxProvider(baseUrl: string): SearchProvider {
  let base: URL;
  try {
    base = new URL(baseUrl);
    if (base.protocol !== 'http:' && base.protocol !== 'https:') throw new Error();
    if (base.username || base.password) throw new Error();
  } catch {
    throw new Error('MOCHANNEL_SEARX_URL 必须是 HTTP(S) 地址且不含凭据');
  }
  return {
    id: 'searxng',
    async search(query, signal, fetchImpl = globalThis.fetch) {
      const scope = withTimeout(signal, SEARCH_TIMEOUT_MS);
      try {
        const url = new URL(base);
        url.pathname = `${url.pathname.replace(/\/$/, '')}/search`;
        url.searchParams.set('q', query);
        url.searchParams.set('format', 'json');
        const response = await fetchImpl(url, { signal: scope.signal, headers: { accept: 'application/json' } });
        if (!response.ok) throw new Error(`SearXNG HTTP ${response.status}`);
        const data = (await response.json()) as { results?: Array<{ title?: string; url?: string; content?: string }> };
        return (data.results ?? []).flatMap(item => {
          const hitUrl = String(item.url ?? '');
          return publicHttpUrl(hitUrl) ? [{ title: String(item.title ?? ''), url: hitUrl, snippet: String(item.content ?? '') }] : [];
        }).slice(0, 5);
      } finally { scope.dispose(); }
    },
  };
}

export function searchProvider(env: NodeJS.ProcessEnv = process.env): SearchProvider {
  if ((env.MOCHANNEL_SEARCH_PROVIDER || 'duckduckgo').toLowerCase() === 'searxng') {
    if (!env.MOCHANNEL_SEARX_URL) throw new Error('已选择 SearXNG，但 MOCHANNEL_SEARX_URL 未配置');
    return searxProvider(env.MOCHANNEL_SEARX_URL);
  }
  return ddgProvider;
}

function withTimeout(signal: AbortSignal | undefined, timeoutMs: number): { signal: AbortSignal; dispose(): void } {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error('请求超时')), timeoutMs);
  const abort = (): void => controller.abort(signal?.reason);
  if (signal?.aborted) abort();
  else signal?.addEventListener('abort', abort, { once: true });
  return { signal: controller.signal, dispose: () => { clearTimeout(timer); signal?.removeEventListener('abort', abort); } };
}

async function fetchEvidence(hit: SearchHit, pointId: string, index: number, signal: AbortSignal | undefined, fetchImpl: typeof fetch): Promise<Evidence | null> {
  const scope = withTimeout(signal, 12_000);
  try {
    const url = assertPublicHttpUrl(hit.url);
    const response = await fetchPublicHttp(url, { signal: scope.signal, headers: { 'user-agent': 'Mozilla/5.0 (MoChannel; source verification)' } }, fetchImpl);
    if (!response.ok || !/text\/html|text\/plain/i.test(response.headers.get('content-type') ?? '')) return null;
    const raw = await response.text();
    const text = /text\/plain/i.test(response.headers.get('content-type') ?? '')
      ? raw.slice(0, 1800)
      : htmlToSegments(raw).segments.map(segment => segment.text).join('\n').slice(0, 1800);
    if (!text.trim()) return null;
    return { index, pointId, url: url.toString(), title: hit.title || url.hostname, text };
  } catch {
    return null;
  } finally {
    scope.dispose();
  }
}

function sourceExcerpt(point: PointRow, segments: TextSegment[]): string {
  const exact = segments.find(segment => segment.anchor === point.anchor);
  return (exact?.text ?? segments.map(segment => segment.text).join('\n')).slice(0, 1600);
}

/** 按字符预算保留全部知识点 id，再装入完整证据；绝不按数组长度误截断。 */
function verificationPayload(points: PointRow[], segments: TextSegment[], evidence: Evidence[]): string {
  const lines = points.map(point => JSON.stringify({ id: point.id, content: point.content, original: sourceExcerpt(point, segments) }));
  let used = lines.join('\n').length + 20;
  for (const item of evidence) {
    const line = JSON.stringify({ index: item.index, point_id: item.pointId, url: item.url, title: item.title, text: item.text });
    if (used + line.length + 1 > 60_000) break;
    lines.push(line);
    used += line.length + 1;
  }
  return lines.join('\n');
}

/** 逐点检索、抓取、交叉验证。返回的 URL 全部来自候选，模型无法凭空创造引用。验证提示词是登记的技能 mochannel.verify。 */
export async function verifyTaskPoints(
  env: NodeJS.ProcessEnv,
  task: TaskRow,
  points: PointRow[],
  segments: TextSegment[],
  official: string[],
  signal?: AbortSignal,
  io: { fetchImpl?: typeof fetch; provider?: SearchProvider; recordCall?: CallRecorder; agent?: AgentPick; agentRunner?: AgentRunner } = {},
): Promise<VerifiedPoint[]> {
  const fetchImpl = io.fetchImpl ?? globalThis.fetch;
  const provider = io.provider ?? searchProvider();
  const evidence: Evidence[] = [];
  const candidates = new Map<string, SearchHit[]>();
  let nextEvidence = 1;
  for (const point of points) {
    if (signal?.aborted) throw new Error('任务已停止');
    let hits: SearchHit[] = [];
    try {
      hits = await provider.search(`${point.content} ${official.slice(0, 2).join(' ')}`.trim(), signal, fetchImpl);
    } catch {
      hits = [];
    }
    const unique = new Map<string, SearchHit>();
    for (const hit of hits) if (publicHttpUrl(hit.url)) unique.set(new URL(hit.url).hostname, hit);
    for (const url of official) {
      if (publicHttpUrl(url) && !unique.has(new URL(url).hostname)) unique.set(new URL(url).hostname, { title: '甄别阶段候选来源', url, snippet: '' });
    }
    const selected = [...unique.values()].slice(0, 3);
    candidates.set(point.id, selected);
    const before = evidence.length;
    for (const hit of selected.slice(0, 2)) {
      const item = await fetchEvidence(hit, point.id, nextEvidence++, signal, fetchImpl);
      if (item) evidence.push(item);
    }
    if (evidence.length === before) {
      // 无证据也必须让模型看到该点，输出会因 evidence 缺失被强制回落 unverified。
    }
  }

  const byId = new Map<string, VerifiedPoint>();
  for (const point of points) {
    const hits = candidates.get(point.id) ?? [];
    byId.set(point.id, { id: point.id, state: 'unverified', url: hits[0]?.url ?? null, note: hits.length ? '证据不足或抓取失败，未验证' : '搜索未返回可用来源，未验证', sources: hits });
  }
  if (signal?.aborted) throw new Error('任务已停止');
  signal?.throwIfAborted();
  if (!points.length || !evidence.length) return points.map(point => byId.get(point.id)!);

  const payload = verificationPayload(points, segments, evidence);
  try {
    const completion = await runSkillStep(SKILLS.verify, 'verify', [
      { role: 'system', content: SKILLS.verify.systemPrompt },
      { role: 'user', content: payload },
    ], 0, { env, signal, fetchImpl, recorder: io.recordCall, ...(io.agent ? { agent: io.agent } : {}), ...(io.agentRunner ? { agentRunner: io.agentRunner } : {}) });
    const json = extractJsonObject(completion.content);
    if (!json) return points.map(point => byId.get(point.id)!);
    const parsed = JSON.parse(json) as { results?: Array<{ id?: string; state?: string; evidence?: number[]; note?: string }> };
    for (const result of parsed.results ?? []) {
      const current = result.id ? byId.get(result.id) : null;
      if (!current || (result.state !== 'verified' && result.state !== 'conflict') || !Array.isArray(result.evidence)) continue;
      const cited = [...new Set(result.evidence)]
        .map(index => evidence.find(item => item.index === index && item.pointId === current.id))
        .filter((item): item is Evidence => !!item);
      const hosts = new Set(cited.map(item => new URL(item.url).hostname));
      if (hosts.size < 2) continue;
      current.state = result.state;
      current.url = cited[0].url;
      current.note = String(result.note ?? '').trim().slice(0, 500) || (result.state === 'verified' ? '模型依据所列证据确认' : '证据之间存在冲突，详见说明');
      current.sources = cited.map(item => ({ title: item.title, url: item.url, snippet: '' }));
    }
  } catch (error) {
    if (signal?.aborted) throw error;
    for (const point of points) {
      const current = byId.get(point.id)!;
      // 写明是哪一方没完成（墨坊，或安排/点名的外部 agent）；知识点保持未验证，不编造结论。
      current.note = io.agent?.kind === 'agent' ? `外部 agent「${io.agent.agent.name}」调用失败，保持未验证：${(error as Error).message.slice(0, 160)}` : `验证模型调用失败，保持未验证：${(error as Error).message.slice(0, 160)}`;
    }
  }
  return points.map(point => byId.get(point.id)!);
}
