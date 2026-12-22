// M4 墨坊对接：墨渠调用内核声明的「内容梳理」接口 familyApi.mofang.refine
// （接口定义在 mokernel/src/ipc/contracts.ts，实现是墨坊服务端的 POST /family/refine）。
// 墨坊未运行、契约不符时如实降级，不阻塞已产生的原文与验证结果。
// 梳理只允许重排已有知识点和生成摘要，不得改写事实或虚构时间锚点——墨坊侧已过滤，这里再做一次防御性核对。

import { FAMILY_API, familyApi } from '@mofamily/kernel';
import { withTrace, type CallRecorder } from './call-log.ts';
import { publicHttpUrl } from './url-policy.ts';
import type { PointRow, TaskRow } from './store.ts';

export interface AgentRefinement {
  summary: string;
  points: PointRow[];
  references: Array<{ title: string; url: string }>;
  /** 谁做的梳理（提供方与模型），写进产物口径。 */
  endpoint: string;
  /** 模型快照（2026-12-08 定案：墨渠不配模型但要保存「上次用什么跑的」）。 */
  model?: string;
  provider?: string;
}

export interface AgentIo {
  fetchImpl?: typeof fetch;
  /** 调用留痕入口：记下墨渠发给墨坊什么、墨坊返回什么、耗时与成败。 */
  recordCall?: CallRecorder;
}

export async function refineWithMofang(
  task: TaskRow,
  points: PointRow[],
  signal?: AbortSignal,
  io: AgentIo = {},
  env: NodeJS.ProcessEnv = process.env,
): Promise<AgentRefinement | null> {
  if (!points.length) return null;
  const request = {
    title: task.title ?? '',
    source_url: task.source_url ?? '',
    points: points.map(point => ({ anchor: point.anchor ?? '', content: point.content, verify_state: point.verify_state, verify_url: point.verify_url })),
  };
  let refinement: AgentRefinement | null = null;
  await withTrace(io.recordCall, {
    stage: 'refine', target: 'mofang', path: FAMILY_API.mofang.refine, request: JSON.stringify(request),
  }, async () => {
    const result = await familyApi.mofang.refine(request, { env, signal, timeoutMs: 150_000, ...(io.fetchImpl ? { fetchImpl: io.fetchImpl } : {}) });
    if (signal?.aborted) throw signal.reason;
    // 墨坊未运行 / 返回不合规：如实降级（记为一次失败调用），不阻塞交付。
    if (!result.ok) throw Object.assign(new Error(`墨坊梳理未成功：HTTP ${result.status} ${result.error}`), { degrade: true });
    // 防御性核对：墨坊侧已只回传入参里的锚点/引用，这里再按运行时实际形状过滤一次（协议不符不致崩溃、不放行虚构项）。
    const data = (result.data ?? {}) as Partial<typeof result.data>;
    const anchors = new Set(points.map(point => point.anchor ?? ''));
    const ordered = (Array.isArray(data.point_anchors) ? data.point_anchors : []).filter((anchor): anchor is string => typeof anchor === 'string' && anchors.has(anchor));
    const selected = [...new Set([...ordered, ...points.map(point => point.anchor ?? '')])];
    const sorted = selected.flatMap(anchor => points.filter(point => (point.anchor ?? '') === anchor));
    const allowedUrls = new Set(points.flatMap(point => [point.verify_url]).filter((url): url is string => !!url));
    if (task.source_url && publicHttpUrl(task.source_url)) allowedUrls.add(task.source_url);
    const references = (Array.isArray(data.references) ? data.references : []).flatMap(item => {
      const url = String(item?.url ?? '');
      return allowedUrls.has(url) && publicHttpUrl(url) ? [{ title: String(item?.title ?? url).slice(0, 160), url }] : [];
    });
    refinement = {
      summary: String(data.summary ?? '').slice(0, 2000),
      points: sorted.length ? sorted : points,
      references,
      endpoint: `墨坊（${String(data.provider ?? '未知提供方')} · ${String(data.model ?? '未知模型')}）`,
      model: String(data.model ?? '') || undefined,
      provider: String(data.provider ?? '') || undefined,
    };
    return { result: null, model: data.model ?? null, response: JSON.stringify(result.data) };
  }).catch((error: unknown) => {
    if (!(error as { degrade?: boolean }).degrade) throw error;
  });
  return refinement;
}

/**
 * 会话化梳理（2026-12-08 用户定案：一个数据源一个会话，多次分析上下文延续）：
 * 把梳理请求作为墨坊会话消息发出（要求模型输出与 /family/refine 相同的 JSON），
 * 回复解析后走与 refine 相同的防御性核对；解析失败返回 null（调用方回退 refine 端点）。
 * 每轮消息与回复都落墨坊会话——同一数据源的第 N 次分析能看到前 N-1 次的上下文。
 */
export async function refineWithSession(
  sessionId: string,
  task: TaskRow,
  points: PointRow[],
  signal?: AbortSignal,
  io: AgentIo = {},
  env: NodeJS.ProcessEnv = process.env,
): Promise<AgentRefinement | null> {
  if (!points.length) return null;
  const request = {
    title: task.title ?? '',
    source_url: task.source_url ?? '',
    points: points.map(point => ({ anchor: point.anchor ?? '', content: point.content, verify_state: point.verify_state, verify_url: point.verify_url })),
  };
  const prompt = [
    '你是内容梳理助手。只输出一个 JSON 对象（不要代码块标记、不要其他文字）：',
    '{"summary":"不超过200字的中文摘要","point_anchors":["仅重排下列锚点的顺序，不得新增"],"references":[{"title":"...","url":"..."}]}',
    'references 只能来自下列知识点已验证的 verify_url 或来源 URL；不得虚构。',
    `梳理请求：${JSON.stringify(request)}`,
  ].join('\n');
  let refinement: AgentRefinement | null = null;
  await withTrace(io.recordCall, {
    stage: 'refine', target: 'mofang', path: `${FAMILY_API.mofang.sessionMessages.replace(':id', sessionId)}（会话）`, request: prompt,
  }, async () => {
    const result = await familyApi.mofang.sessionMessage(sessionId, { content: prompt, temperature: 0.2, source: 'mochannel' }, { env, signal, timeoutMs: 150_000, ...(io.fetchImpl ? { fetchImpl: io.fetchImpl } : {}) });
    if (signal?.aborted) throw signal.reason;
    if (!result.ok) throw Object.assign(new Error(`墨坊会话梳理未成功：HTTP ${result.status} ${result.error}`), { degrade: true });
    const data = (result.data ?? {}) as { content?: string; model?: string; provider?: string };
    const text = String(data.content ?? '');
    // 从自由文本中截取 JSON（容忍杂质），解析失败按降级处理（调用方回退 refine 端点）
    const start = text.indexOf('{');
    const end = text.lastIndexOf('}');
    if (start < 0 || end <= start) throw Object.assign(new Error('会话回复未包含 JSON'), { degrade: true });
    let parsed: { summary?: unknown; point_anchors?: unknown; references?: unknown };
    try {
      parsed = JSON.parse(text.slice(start, end + 1)) as typeof parsed;
    } catch {
      throw Object.assign(new Error('会话回复 JSON 解析失败'), { degrade: true });
    }
    // 防御性核对（与 refine 同款）：锚点只重排、引用只收已验证 URL
    const anchors = new Set(points.map(point => point.anchor ?? ''));
    const ordered = (Array.isArray(parsed.point_anchors) ? parsed.point_anchors : []).filter((anchor): anchor is string => typeof anchor === 'string' && anchors.has(anchor));
    const selected = [...new Set([...ordered, ...points.map(point => point.anchor ?? '')])];
    const sorted = selected.flatMap(anchor => points.filter(point => (point.anchor ?? '') === anchor));
    const allowedUrls = new Set(points.flatMap(point => [point.verify_url]).filter((url): url is string => !!url));
    if (task.source_url && publicHttpUrl(task.source_url)) allowedUrls.add(task.source_url);
    const references = (Array.isArray(parsed.references) ? parsed.references : []).flatMap(item => {
      const url = String(item?.url ?? '');
      return allowedUrls.has(url) && publicHttpUrl(url) ? [{ title: String(item?.title ?? url).slice(0, 160), url }] : [];
    });
    refinement = {
      summary: String(parsed.summary ?? '').slice(0, 2000),
      points: sorted.length ? sorted : points,
      references,
      endpoint: `墨坊会话（${String(data.provider ?? '未知提供方')} · ${String(data.model ?? '未知模型')}）`,
      model: String(data.model ?? '') || undefined,
      provider: String(data.provider ?? '') || undefined,
    };
    return { result: null, model: data.model ?? null, response: text.slice(0, 2000) };
  }).catch((error: unknown) => {
    if (!(error as { degrade?: boolean }).degrade) throw error;
  });
  return refinement;
}
