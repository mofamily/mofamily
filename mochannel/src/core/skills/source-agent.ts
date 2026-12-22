// 来源获取 agent：常规方法取不到网页正文时的有界尝试（设计文档《技能化与Agent设计》第二阶段）。
// 做法：把页面结构摘要（不是整页 HTML）交给模型，由它决定下一步——换地址再看一次、给出正文、或确认取不到。
// 约束：
//   - 步数有上限（MAX_STEPS），查看的页面数有上限（MAX_INSPECTIONS），总时长有上限（TIME_BUDGET_MS）；
//   - 模型只能查看来源站点自己的页面（同一主机名），不能把别的网站的内容当成这个来源的正文；
//   - 模型给出的每一段正文都必须确实出现在工具取回的页面文字里，否则不算数（不能凭空补内容）；
//   - 每一步模型调用都进调用记录；墨桥不可用、步数用尽、模型放弃，都如实返回失败原因。
// 适用范围：网页地址。本地文件与视频取不到内容时缺的是解析工具（文档格式解析、语音转文字），不是判断，暂不走这里。
// 已知无解：正文由脚本另外请求加载的页面（返回的页面本身只有几 KB），这里没有浏览器，只能如实失败。

import type { CallRecorder } from '../call-log.ts';
import { extractJsonObject } from '../llm.ts';
import { inspectHtml, type PageInspection, type TextSegment } from '../extract.ts';
import { fetchPublicHttpTraced, publicHttpUrl } from '../url-policy.ts';
import { SKILLS } from './registry.ts';
import { runSkillStep } from './runner.ts';
import type { SkillMessage } from './types.ts';
import type { AgentPick } from '../agents/router.ts';
import type { AgentRunner } from '../agents/types.ts';

export const SOURCE_AGENT_MAX_STEPS = 4;
export const SOURCE_AGENT_MAX_INSPECTIONS = 3;
/** 一次尝试的总时长上限：每一步开始前检查，剩余时间不足就停，并把剩余时间作为该步模型调用的时限。 */
export const SOURCE_AGENT_TIME_BUDGET_MS = 240_000;
const MODEL_STEP_TIMEOUT_MS = 120_000;
const MIN_REMAINING_MS = 5_000;

export interface AgentStep {
  action: string;
  detail: string;
}

export type SourceAgentOutcome =
  | { ok: true; title: string; segments: TextSegment[]; note: string; steps: AgentStep[] }
  | { ok: false; reason: string; steps: AgentStep[] };

export interface SourceAgentIo {
  fetchImpl?: typeof fetch;
  recorder?: CallRecorder;
  /** 取当前时间（测试注入用）；生产不传。 */
  now?: () => number;
  /** 每完成一步的回调：index 从 0 开始。 */
  onStep?: (step: AgentStep, index: number) => void;
  /** 这几步由谁来做（不传 = 墨坊）；外部 agent 没回应时这次尝试按失败返回，原因里写明是谁没完成。 */
  agent?: AgentPick;
  agentRunner?: AgentRunner;
}

type Inspection = PageInspection & { url: string; status: number; bytes: number };

async function inspectPage(url: string, signal: AbortSignal | undefined, fetchImpl: typeof fetch | undefined): Promise<Inspection> {
  const { response, finalUrl } = await fetchPublicHttpTraced(url, {
    signal: signal ?? AbortSignal.timeout(30_000),
    headers: { 'user-agent': 'Mozilla/5.0 (MoChannel; family content ingest)' },
  }, fetchImpl);
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  const raw = await response.text();
  return { url: finalUrl.toString(), status: response.status, bytes: raw.length, ...inspectHtml(raw) };
}

const squash = (text: string): string => text.replace(/\s+/g, '');
const decodeEntities = (text: string): string => text
  .replace(/&amp;/g, '&').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>');

const siteKey = (host: string): string => host.replace(/^www\./i, '');

const STEP_LABELS: Record<string, string> = {
  inspect: '查看页面',
  finish: '给出正文',
  give_up: '确认取不到',
  invalid: '模型输出不是合法的动作',
  out_of_budget: '时间预算用完',
};

/** 把一步动作写成给用户看的一句话。 */
export function describeAgentStep(step: AgentStep, index: number): string {
  return `来源获取 agent 第 ${index + 1} 步：${STEP_LABELS[step.action] ?? `未知动作（${step.action}）`}——${step.detail}`;
}

interface AgentAction {
  action?: unknown;
  url?: unknown;
  title?: unknown;
  paragraphs?: unknown;
  note?: unknown;
  reason?: unknown;
}

/**
 * 让来源获取 agent 尝试取回一个网页的正文。
 * 失败不抛错（返回 ok:false 与原因），只有用户中止才抛出。
 */
export async function acquireWithSourceAgent(
  source: { url: string; failure: string },
  env: NodeJS.ProcessEnv,
  signal?: AbortSignal,
  io: SourceAgentIo = {},
): Promise<SourceAgentOutcome> {
  const steps: AgentStep[] = [];
  // 每走完一步就通知调用方（墨渠据此把这一步立刻写进操作记录，不用等整个尝试结束）。
  const mark = (step: AgentStep): void => {
    steps.push(step);
    io.onStep?.(step, steps.length - 1);
  };
  const inspections: Inspection[] = [];
  // 模型只能查看来源站点自己的页面：来源地址的主机名，加上首次查看跟随跳转后实际落地的主机名（短链接会跳到别的站点）。
  // 「www.」开头的主机名与不带它的视为同一个站（www.example.com 与 example.com 通常是同一个网站）。
  const allowedSites = new Set<string>();
  const allowedHosts = new Set<string>();
  const allowHost = (host: string): void => { allowedHosts.add(host); allowedSites.add(siteKey(host)); };
  const sourceHost = publicHttpUrl(source.url)?.host;
  if (sourceHost) allowHost(sourceHost);
  const now = io.now ?? Date.now;
  const startedAt = now();
  try {
    let view: Record<string, unknown> = {};
    try {
      const first = await inspectPage(source.url, signal, io.fetchImpl);
      inspections.push(first);
      if (publicHttpUrl(first.url)) allowHost(publicHttpUrl(first.url)!.host);
      view = { ...first };
    } catch (error) {
      signal?.throwIfAborted();
      view = { url: source.url, error: `页面没有取到：${(error as Error).message}` };
    }
    const history: SkillMessage[] = [];
    for (let step = 1; step <= SOURCE_AGENT_MAX_STEPS; step++) {
      signal?.throwIfAborted();
      const remainingMs = SOURCE_AGENT_TIME_BUDGET_MS - (now() - startedAt);
      if (remainingMs < MIN_REMAINING_MS) {
        mark({ action: 'out_of_budget', detail: `已用完 ${Math.round(SOURCE_AGENT_TIME_BUDGET_MS / 1000)} 秒的时间预算，未再调用模型` });
        return { ok: false, reason: `来源获取 agent 用完了 ${Math.round(SOURCE_AGENT_TIME_BUDGET_MS / 1000)} 秒的时间预算，还没有取到正文`, steps };
      }
      const user = JSON.stringify({ 来源地址: source.url, 常规提取失败原因: source.failure, 页面摘要: view, 要求: '请输出你的下一步动作（一个 JSON 对象）' });
      const messages: SkillMessage[] = [
        { role: 'system', content: SKILLS.sourceAgent.systemPrompt },
        ...history,
        { role: 'user', content: user },
      ];
      const output = await runSkillStep(SKILLS.sourceAgent, 'source-agent', messages, 0, {
        env, signal, fetchImpl: io.fetchImpl, recorder: io.recorder, timeoutMs: Math.min(MODEL_STEP_TIMEOUT_MS, remainingMs),
        ...(io.agent ? { agent: io.agent } : {}), ...(io.agentRunner ? { agentRunner: io.agentRunner } : {}),
      });
      const json = extractJsonObject(output.content);
      let action: AgentAction | null = null;
      try { action = json ? JSON.parse(json) as AgentAction : null; } catch { action = null; }
      if (!action || typeof action.action !== 'string') {
        mark({ action: 'invalid', detail: '模型输出不是合法的动作 JSON' });
        history.push({ role: 'user', content: user }, { role: 'assistant', content: output.content });
        continue;
      }

      if (action.action === 'inspect') {
        const url = typeof action.url === 'string' ? action.url.trim() : '';
        const target = publicHttpUrl(url);
        if (!target) {
          mark({ action: 'inspect', detail: '模型给出的地址不是可访问的公网 http(s) 地址，未执行' });
          view = { ...view, 上一步结果: '该地址不是可访问的公网 http(s) 地址，没有查看' };
        } else if (!allowedSites.has(siteKey(target.host))) {
          // 别的网站的内容不能当成这个来源的正文：不请求，如实记下，并告诉模型为什么。
          mark({ action: 'inspect', detail: `模型给出的地址不属于来源站点，未执行：${url}` });
          view = { ...view, 上一步结果: `只能查看来源站点自己的页面（${[...allowedHosts].join('、')}），没有查看该地址` };
        } else if (inspections.length >= SOURCE_AGENT_MAX_INSPECTIONS) {
          mark({ action: 'inspect', detail: `已达到查看页面上限（${SOURCE_AGENT_MAX_INSPECTIONS} 个），未再查看 ${url}` });
          view = { ...view, 上一步结果: '查看页面的次数已用完，请根据已有摘要给出结论' };
        } else {
          try {
            const next = await inspectPage(url, signal, io.fetchImpl);
            inspections.push(next);
            mark({ action: 'inspect', detail: `查看 ${url}` });
            view = { ...next };
          } catch (error) {
            signal?.throwIfAborted();
            mark({ action: 'inspect', detail: `查看 ${url} 失败：${(error as Error).message}` });
            view = { ...view, 上一步结果: `查看 ${url} 失败：${(error as Error).message}` };
          }
        }
        history.push({ role: 'user', content: user }, { role: 'assistant', content: output.content });
        continue;
      }

      if (action.action === 'give_up') {
        const reason = String(action.reason ?? '').trim().slice(0, 300) || '模型未说明原因';
        mark({ action: 'give_up', detail: reason });
        return { ok: false, reason, steps };
      }

      if (action.action === 'finish') {
        // 只认工具确实取回的文字：去掉所有空白后做包含判断，模型改写、拼接、补充的内容一律不收。
        const corpus = squash(inspections.map(item => [item.title, item.description, ...item.headings, ...item.paragraphs].join('\n')).join('\n'));
        const offered = Array.isArray(action.paragraphs) ? action.paragraphs.filter((item): item is string => typeof item === 'string') : [];
        const kept = [...new Set(offered.map(item => item.trim()).filter(item => item && corpus.includes(squash(item))))].slice(0, 200);
        if (!kept.length) {
          const reason = offered.length ? '模型给出的文字并非来自页面，已放弃' : '模型没有给出正文段落';
          mark({ action: 'finish', detail: reason });
          return { ok: false, reason, steps };
        }
        const wantedTitle = typeof action.title === 'string' ? action.title.trim() : '';
        const title = wantedTitle && corpus.includes(squash(wantedTitle))
          ? decodeEntities(wantedTitle).slice(0, 120)
          : inspections.find(item => item.title)?.title || '（无标题网页）';
        const note = String(action.note ?? '').trim().slice(0, 300);
        mark({ action: 'finish', detail: `${kept.length} 段${note ? `；${note}` : ''}` });
        return {
          ok: true,
          title,
          segments: kept.map((text, index) => ({ anchor: `段落#${index + 1}`, text: decodeEntities(text).slice(0, 4000) })),
          note: `正文由来源获取 agent 从页面中选取（第 ${step} 步）${inspections.length > 1 ? `，共查看了 ${inspections.length} 个页面` : ''}——请在决策门核对是否确为正文${note ? `。${note}` : ''}`,
          steps,
        };
      }

      mark({ action: action.action, detail: '未知动作，未执行' });
      history.push({ role: 'user', content: user }, { role: 'assistant', content: output.content });
    }
    return { ok: false, reason: `来源获取 agent 在 ${SOURCE_AGENT_MAX_STEPS} 步内没有给出正文`, steps };
  } catch (error) {
    if (signal?.aborted) throw error;
    return { ok: false, reason: `来源获取 agent 未能完成：${((error as Error).message ?? String(error)).slice(0, 300)}`, steps };
  }
}
