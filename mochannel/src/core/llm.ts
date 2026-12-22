// 甄别（M1）：把正文交给 agent 处理——统一走内核声明的家族接口 familyApi.mofang.chat（技能运行器发出），
// 墨渠不直接对接墨桥（墨桥是给 agent 用的模型通路，见《墨家族生态扩展蓝图》），也不自己写死端口和口令文件。
// 提示词不再是写在这里的常量，而是登记在 skills/registry.ts 里的技能（mochannel.screen）；这里只负责组装输入与解析输出。
// 设计文档 §四-3：解析失败如实报错不重试掩盖；AbortController 贯穿（硬中断）。

import type { CallRecorder } from './call-log.ts';
import type { TextSegment } from './extract.ts';
import { SKILLS } from './skills/registry.ts';
import { runSkillStep } from './skills/runner.ts';
import type { AgentPick } from './agents/router.ts';
import type { AgentRunner } from './agents/types.ts';

export interface AnalysisPoint {
  content: string;
  anchor: string;
}

export interface AnalysisResult {
  /** useful = 有用（进墨库）；leisure = 消遣（本地留档）。用户可在决策门改判。 */
  verdict: 'useful' | 'leisure';
  reason: string;
  points: AnalysisPoint[];
  /** 官方/权威来源候选（M3 验证管线的输入，M1 只收集不验证）。 */
  official: string[];
  /** 做出这个结论的模型（由 agent 决定用哪个；口径诚实：结论标注是谁判的）。 */
  model: string;
}

/** 文本段 → 甄别。输入拼段带上锚点，让模型回填锚点。每次调用都留痕（发出/收回/耗时/成败/技能版本）。
 *  agent：这一步由谁来做（不传 = 墨坊）；外部 agent 没回应时原样抛错，由管线如实记成任务失败，不换别人重试。 */
export async function analyze(
  env: NodeJS.ProcessEnv,
  input: { title: string; url: string; segments: TextSegment[]; note?: string },
  signal?: AbortSignal,
  fetchImpl?: typeof fetch,
  recorder?: CallRecorder,
  agent?: AgentPick,
  agentRunner?: AgentRunner,
): Promise<AnalysisResult> {
  // 甄别输入字符预算：免费模型上下文有限，几十万字符的原文会直接打爆——按段累加到预算为止，
  // 超出如实标注「已截断」（诚实口径），不送进模型硬挤。
  const BUDGET = 24000;
  const lines: string[] = [];
  let used = 0;
  let truncated = false;
  for (const seg of input.segments) {
    const line = `【${seg.anchor}】${seg.text}`;
    if (used + line.length > BUDGET) { truncated = true; break; }
    lines.push(line);
    used += line.length;
  }
  const user = [
    `标题：${input.title}`,
    `来源：${input.url}`,
    input.note ? `提取说明：${input.note}` : '',
    '正文（段落前 【锚点】 标记）：',
    ...lines,
    truncated ? '（正文过长：仅含预算内的前段，后续已截断）' : '',
  ].filter(Boolean).join('\n');
  const messages = [
    { role: 'system' as const, content: SKILLS.screen.systemPrompt },
    { role: 'user' as const, content: user },
  ];
  const step = await runSkillStep(SKILLS.screen, 'analyze', messages, 0.2, { env, signal, fetchImpl, recorder, ...(agent ? { agent } : {}), ...(agentRunner ? { agentRunner } : {}) });
  const analysis = parseAnalysis(step.content, step.model);
  const anchors = new Set(input.segments.map(segment => segment.anchor));
  return {
    ...analysis,
    // 时间戳/段落锚点必须来自真实文本化结果；模型编造的锚点一律如实回落为未标注。
    points: analysis.points.map(point => ({ ...point, anchor: anchors.has(point.anchor) ? point.anchor : '未标注' })),
  };
}

/** 从模型输出里提取第一个配平的 JSON 对象（括号计数 + 字符串感知——嵌套对象必须完整保留）。 */
export function extractJsonObject(text: string): string | null {
  const start = text.indexOf('{');
  if (start === -1) return null;
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = start; i < text.length; i++) {
    const ch = text[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') inString = false;
    } else if (ch === '"') inString = true;
    else if (ch === '{') depth++;
    else if (ch === '}') {
      depth--;
      if (depth === 0) return text.slice(start, i + 1);
    }
  }
  return null;
}

/** 模型输出 → 结构化结论。解析失败如实抛错（不重试掩盖——设计文档 §四-3）。 */
export function parseAnalysis(content: string, model: string): AnalysisResult {
  const jsonText = extractJsonObject(content);
  if (!jsonText) throw new Error(`甄别输出不含 JSON 对象（模型：${model}）——原文前 200 字：${content.slice(0, 200)}`);
  let parsed: Record<string, unknown>;
  try {
    parsed = JSON.parse(jsonText) as Record<string, unknown>;
  } catch {
    throw new Error(`甄别输出不是合法 JSON（模型：${model}）——原文前 200 字：${content.slice(0, 200)}`);
  }
  const verdict = parsed.verdict === 'leisure' ? 'leisure' : parsed.verdict === 'useful' ? 'useful' : null;
  if (!verdict) throw new Error(`甄别输出缺 verdict（useful|leisure）——模型：${model}`);
  const rawPoints = Array.isArray(parsed.points) ? parsed.points : [];
  const points = rawPoints
    .map(p => {
      const item = (p ?? {}) as Record<string, unknown>;
      const text = String(item.content ?? '').trim();
      if (!text) return null;
      return { content: text.slice(0, 500), anchor: String(item.anchor ?? '').trim() || '未标注' };
    })
    .filter((p): p is AnalysisPoint => p !== null)
    .slice(0, 12);
  const official = (Array.isArray(parsed.official) ? parsed.official : [])
    .map(u => String(u ?? '').trim())
    .filter(u => /^https?:\/\//i.test(u))
    .slice(0, 5);
  return {
    verdict,
    reason: String(parsed.reason ?? '').trim().slice(0, 300) || '（模型未给理由）',
    points,
    official,
    model,
  };
}
