// 任务管线：识别 → 文本化 → 甄别（交给 agent：墨坊）→ 决策门 → 联网验证 → 墨坊梳理 → md/html 双交付。
// 墨渠对接的是 agent，不直接对接墨桥（墨桥是给 agent 用的模型通路，见《墨家族生态扩展蓝图》）。
// M2 同类型批量串行调度；每任务 AbortController 贯穿；决策门前零外部副作用。

import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { detectSource, type SourceDetect } from './detect.ts';
import { extractLocalDoc, extractWebPage, type ExtractResult, type OcrFunction } from './extract.ts';
import { extractVideo, type VideoIo } from './video.ts';
import { ocrImages } from './ocr.ts';
import { ocrInstalled } from './ocr.ts';
import { analyze, type AnalysisResult } from './llm.ts';
import type { CallRecorder } from './call-log.ts';
import { SPH_MESSAGE, SPH_SITE } from './detect.ts';
import { ChannelStore, type TaskRow } from './store.ts';
import { deliverableReferences, writeDeliverable } from './outbox.ts';
import { syncMokbSource } from './mokb-sync.ts';
import { verifyTaskPoints, type SearchProvider } from './verify.ts';
import { refineWithMofang, refineWithSession, type AgentRefinement } from './agent.ts';
import { acquireWithSourceAgent, describeAgentStep } from './skills/source-agent.ts';
import { agentLabel, stepAgentReady } from './skills/runner.ts';
import { describeFailure } from './failure.ts';
import { AgentStepError, pickAgent, type AgentCatalog, type AgentPick } from './agents/router.ts';
import { DEFAULT_AGENT_ROUTES, type AgentProfile, type AgentRunner } from './agents/types.ts';
import { ensureDataSourceDir, dataSourceDirName } from './workspace.ts';
import { familyApi } from '@mofamily/kernel';

export interface PipelineEvents {
  onStatus?: (taskId: string, status: string, detail?: string) => void;
  onGate?: (taskId: string, task: TaskRow, analysis: AnalysisResult) => void;
  onDone?: (taskId: string, task: TaskRow, file: string | null) => void;
  /** 步骤级日志事件（2026-12-08 定案：底部执行日志面板的实时流；历史走 ops/时间线）。 */
  onLog?: (taskId: string, entry: TaskLogEntry) => void;
}

/** 底部执行日志面板的单行结构（设计稿 §7.5.1）：步骤序号+名称、处理路径、状态、摘要、耗时、结构化错误码。 */
export interface TaskLogEntry {
  time: string;
  stage: string;
  stageLabel: string;
  pathMark: string;
  /** skipped：这一步没有做（前置条件不满足、对方没有运行）——如实标出来，不记成「完成」。 */
  status: 'start' | 'done' | 'failed' | 'stopped' | 'skipped';
  detail: string;
  elapsedMs?: number;
  errorCode?: string;
}

/** 步骤标签（面板展示用）：序号即流程位置。 */
const STAGE_LABELS: Record<string, string> = {
  extract: '① 采集/归一',
  analyze: '② 甄别',
  gate: '③ 决策门',
  verify: '④ 联网验证',
  refine: '⑤ 墨坊梳理',
  deliver: '⑥ 产物生成',
  mokb: '⑦ 墨库同步',
  task: '任务',
};

export interface PipelineControllers {
  run(input: string | string[], env?: NodeJS.ProcessEnv): Promise<{ taskId: string; taskIds: string[] }>;
  runBatch(inputs: string[], env?: NodeJS.ProcessEnv): Promise<{ taskId: string; taskIds: string[] }>;
  decide(taskId: string, decision: 'approved' | 'rejected' | 'modified', target: 'mokb' | 'archive', editedPoints?: Array<{ content: string; anchor: string }>, env?: NodeJS.ProcessEnv): Promise<{ ok: boolean; file?: string; htmlFile?: string; referencesFile?: string; mokb?: { ok: boolean; message: string }; mofangModel?: { model: string; provider: string }; error?: string }>;
  /**
   * 重新甄别（2026-12-12）：把已取到的正文再交给 agent 判一次，得出新结论后回到决策门。
   * 甄别失败的任务（例如当时墨坊没运行）、停在决策门或被停止且还没决策过的任务都可以——不用重新接入来源。
   * 进入同一条串行队列，不与在途任务并发；ok 表示已入队（queued）。
   * agentId：这一次让谁来重新甄别（'mofang' 或某个外部 agent 的标识）；不给就按默认安排。只对这一次生效。
   */
  reanalyze(taskId: string, env?: NodeJS.ProcessEnv, agentId?: string): Promise<{ ok: boolean; taskId: string; queued: boolean; error?: string }>;
  stop(taskId: string): void;
}

interface RunJob {
  id: string;
  /** run = 新接入（先文本化再甄别）；reanalyze = 用已存下的正文重新甄别。 */
  mode: 'run' | 'reanalyze';
  detected: SourceDetect;
  controller: AbortController;
  env: NodeJS.ProcessEnv;
  /** 首条到决策门后暂停队列；决策完成、失败或停止后才解除。 */
  finished: Promise<void>;
  /** 放行上面这个队列位（这一轮自己的）。 */
  release: () => void;
  /** 这个任务本轮开始的时刻（算耗时用）。同一任务可以先后进队多次（新接入 → 重新甄别），收尾时按它认领，不误删新一轮的记录。 */
  startedAt: number;
  /** 仅 reanalyze：入队前的状态——重新甄别被停止时，原本停在决策门的任务要回得去。 */
  previous?: { status: TaskRow['status']; detail: string | null };
  /** 仅 reanalyze：用户这一次点名让谁来做甄别；不给就按默认安排。 */
  agentOverride?: string;
}

export interface PipelineIo {
  fetchImpl?: typeof fetch;
  videoIo?: VideoIo;
  verifyProvider?: SearchProvider;
  /** 墨坊工作目录（2026-12-08 定案）：非空时决策后产出走「一个数据源一个会话」通道（上下文延续）。 */
  getMofangWorkdir?: () => string | null;
  /** 外部 agent 的清单与默认安排（《外部Agent接入方案》）。不传 = 没有外部 agent，三步都由墨坊做。 */
  getAgents?: () => AgentCatalog;
  /** 替换外部 agent 的实际运行方式（单元测试注入用）；生产不传。 */
  agentRunner?: AgentRunner;
}

export function createPipeline(store: ChannelStore, events: PipelineEvents = {}, io: PipelineIo = {}): PipelineControllers {
  const controllers = new Map<string, AbortController>();
  const startedMap = new Map<string, number>();
  const queue: RunJob[] = [];
  const deciding = new Set<string>();
  /** 正在重新甄别（含排队）的任务：期间不接受对它的决策，避免两条链同时改同一个任务。 */
  const reanalyzing = new Set<string>();
  const releases = new Map<string, () => void>();
  const stageStarts = new Map<string, number>();
  let draining = false;

  /** 步骤日志（面板实时流）：time 由这里统一盖；耗时从 stageStarts 算。 */
  function emitLog(id: string, stage: string, pathMark: string, status: TaskLogEntry['status'], detail: string, errorCode?: string): void {
    const key = `${id}:${stage}`;
    const elapsedMs = status === 'start' ? undefined : (() => {
      const started = stageStarts.get(key);
      stageStarts.delete(key);
      return started ? Date.now() - started : undefined;
    })();
    if (status === 'start') stageStarts.set(key, Date.now());
    events.onLog?.(id, {
      time: new Date().toISOString(),
      stage,
      stageLabel: STAGE_LABELS[stage] ?? stage,
      pathMark,
      status,
      detail,
      ...(elapsedMs !== undefined ? { elapsedMs } : {}),
      ...(errorCode ? { errorCode } : {}),
    });
  }

  /** 任务失败或被停止时，把还开着的步骤行（停在「进行中」）收尾——否则那一行永远显示「进行中」。 */
  function closeOpenStages(id: string, status: 'failed' | 'stopped', detail: string, errorCode?: string): void {
    const prefix = `${id}:`;
    for (const key of [...stageStarts.keys()]) {
      if (key.startsWith(prefix)) emitLog(id, key.slice(prefix.length), '', status, detail, errorCode);
    }
  }

  /** 每次调用兄弟产品都留痕到 channel.db 的 call_log（按任务 id 归档，界面可查看）。 */
  function recordCall(taskId: string): CallRecorder {
    return trace => store.recordCall(taskId, trace);
  }

  function catalog(): AgentCatalog {
    return io.getAgents?.() ?? { agents: [], routes: { ...DEFAULT_AGENT_ROUTES } };
  }

  /** 这一步由谁来做；默认安排失效时（指向的 agent 已删除、停用或做不了）如实记一条操作记录，由墨坊处理。 */
  async function choose(step: 'analyze' | 'verify' | 'source', taskId: string, override?: string): Promise<AgentPick> {
    const pick = pickAgent(catalog(), step, override);
    if (pick.kind === 'mofang' && pick.note) await store.recordOp('agent', pick.note, taskId).catch(() => {});
    return pick;
  }

  /** 把外部 agent 的失败说成「谁、哪一步、什么原因」；不是外部 agent 的错误原样返回。 */
  function failureOf(error: unknown, agent: AgentProfile | null, step: 'analyze' | 'verify' | 'source' | null): string {
    const message = (error as Error)?.message ?? String(error);
    if (!agent || !step) return message;
    if (error instanceof AgentStepError) return message;
    // agent 回了话，但回的内容不合要求（例如甄别结果不是要求的格式）：同样是它没有完成这次处理。
    return `外部 agent「${agent.name}」没有回应（它返回的内容不合要求：${message.slice(0, 200)}）`;
  }

  function releaseTask(id: string): void {
    releases.get(id)?.();
    releases.delete(id);
  }

  /** 某一轮结束时放行它自己的队列位。同一个任务可以先后进队多次（新接入 → 重新甄别 → …），
   *  旧一轮收尾时只放行自己那一轮的位——按任务 id 放会把新一轮的位提前放掉，新一轮就卡住了。 */
  function finishRound(job: RunJob): void {
    if (releases.get(job.id) === job.release) releases.delete(job.id);
    job.release();
  }

  function startedAt(id: string): number {
    return startedMap.get(id) ?? Date.now();
  }

  async function status(id: string, value: Parameters<ChannelStore['setTaskStatus']>[1], detail?: string): Promise<void> {
    await store.setTaskStatus(id, value, detail);
    events.onStatus?.(id, value, detail);
  }

  function resolvedSource(detected: SourceDetect): SourceDetect {
    if (detected.type === 'doc' && !/^([a-zA-Z]:[\\/]|\/)/.test(detected.url)) return { ...detected, url: resolveDocPath(detected.url) };
    return detected;
  }

  function validateBatch(inputs: string[]): SourceDetect[] {
    if (!inputs.length || inputs.length > 20) throw new Error('批量任务必须包含 1–20 条来源');
    const detected = inputs.map(input => {
      const result = detectSource(input);
      if (!result) throw new Error(`不支持的输入——请粘贴视频/网页链接或本地文档路径：${input.slice(0, 80)}`);
      return resolvedSource(result);
    });
    const type = detected[0].type;
    if (detected.some(item => item.type !== type)) throw new Error(`批量仅限同类型来源（D2）；首批为 ${type}，检测到其他类型，整批未入队`);
    return detected;
  }

  async function enqueue(inputs: string[], env: NodeJS.ProcessEnv): Promise<{ taskId: string; taskIds: string[] }> {
    const detected = validateBatch(inputs);
    const batchId = detected.length > 1 ? `b${Date.now()}-${randomUUID().slice(0, 8)}` : undefined;
    if (batchId) await store.createBatch(batchId, detected[0].type, detected.length);
    const jobs: RunJob[] = [];
    for (const source of detected) {
      const id = `t${Date.now()}-${randomUUID().slice(0, 8)}`;
      const controller = new AbortController();
      let release!: () => void;
      const finished = new Promise<void>(resolve => { release = resolve; });
      releases.set(id, release);
      controllers.set(id, controller);
      const began = Date.now();
      startedMap.set(id, began);
      await store.createTask({ id, sourceType: source.type, site: source.site, url: source.url, title: source.url, batchId });
      await store.recordOp('task', `接入来源：${source.type}/${source.site} ${source.url}${batchId ? `（批量 ${batchId}）` : ''}`, id);
      jobs.push({ id, mode: 'run', detected: source, controller, env, finished, release, startedAt: began });
    }
    queue.push(...jobs);
    events.onStatus?.(jobs[0].id, 'queued', detected.length > 1 ? `同类型批量 ${detected.length} 条，串行处理` : '已入队');
    void drain();
    return { taskId: jobs[0].id, taskIds: jobs.map(job => job.id) };
  }

  /** 任务在此之前的状态描述（重新甄别的留痕用）：上次判了什么、停在哪。 */
  function describeBefore(task: TaskRow): string {
    const verdict = task.verdict === 'useful' ? '判为有用' : task.verdict === 'leisure' ? '判为消遣' : '没有得出结论';
    const where = task.status === 'gating' ? '，停在决策门' : task.status === 'failed' ? '，任务失败' : task.status === 'stopped' ? '，已停止' : '';
    return `${verdict}${where}`;
  }

  /** 重新甄别被停止：没有得出新结论——任务回到之前的状态（停在决策门的回决策门，上一次的判定保留）；
   *  没有可回的状态时按「已停止」收尾。 */
  async function settleStoppedReanalyze(job: RunJob): Promise<void> {
    reanalyzing.delete(job.id);
    const previous = job.previous;
    if (previous) {
      await store.setTaskStatus(job.id, previous.status, previous.detail ?? undefined);
      await store.recordOp('gate', '重新甄别被用户停止——任务回到之前的状态，上一次的判定保留', job.id);
      events.onStatus?.(job.id, previous.status, previous.detail ?? undefined);
    } else {
      await store.finishTask(job.id, 'stopped', '用户停止——重新甄别没有做完，不落产物');
      await store.recordOp('task', '重新甄别被用户停止（不落产物）', job.id);
      events.onStatus?.(job.id, 'stopped', '已停止');
    }
    events.onDone?.(job.id, store.task(job.id)!, null);
  }

  async function reanalyze(taskId: string, env: NodeJS.ProcessEnv = process.env, agentId?: string): Promise<{ ok: boolean; taskId: string; queued: boolean; error?: string }> {
    const refused = (error: string) => ({ ok: false, taskId, queued: false, error });
    const task = store.task(taskId);
    if (!task) return refused('任务不存在');
    // 点名指定的 agent 现在就用不了（已删除、停用、做不了甄别）：直接拒绝并说明，不悄悄换人。
    let named: AgentPick;
    try {
      named = pickAgent(catalog(), 'analyze', agentId);
    } catch (error) {
      return refused((error as Error).message);
    }
    if (task.status === 'done') return refused('这个任务已经决策完成，不能重新甄别');
    // 决策过的任务（采纳/改判后被停止）已经进入过产出链，不回到甄别——重新接入来源最干净。
    if (task.user_decision !== 'pending') return refused('这个任务已经决策过，不能重新甄别——请重新接入来源');
    if (!store.segmentsOf(taskId).length) return refused('这个任务没有取到正文（文本化没有完成），请重新接入来源');
    // 停在决策门、已失败、已停止的任务都没有在跑，可以重新甄别；其余带着控制器、在队列里、在产出的都是在途。
    // （队列里已被中止的那一轮不算：它只剩清理，不会再发请求。）
    const idle = task.status === 'gating' || task.status === 'failed' || task.status === 'stopped';
    if (deciding.has(taskId) || reanalyzing.has(taskId) || queue.some(job => job.id === taskId && !job.controller.signal.aborted) || (!idle && controllers.has(taskId))) {
      return refused('这个任务正在处理中，请等它结束');
    }
    // 从认领到入队不经过 await：中间插不进「决策」或「停止」（库里的状态在 db.run 那一刻就变了，落盘在后台进行）。
    reanalyzing.add(taskId);
    const controller = new AbortController();
    let release!: () => void;
    const finished = new Promise<void>(resolve => { release = resolve; });
    const gateRelease = task.status === 'gating' ? releases.get(taskId) : undefined;
    releases.set(taskId, release);
    controllers.set(taskId, controller);
    const began = Date.now();
    startedMap.set(taskId, began);
    void store.setTaskStatus(taskId, 'queued', '等待重新甄别').catch(() => {});
    void store.setTaskFailure(taskId, null, null).catch(() => {});
    void store.recordOp('gate', `用户要求重新甄别${agentId && agentId !== 'mofang' ? `（这一次由${agentLabel(named)}处理）` : ''}（之前：${describeBefore(task)}）`, taskId).catch(() => {});
    // 插到队首：用户点名要重判的这一条，优先于还没轮到的新任务。
    queue.unshift({
      id: taskId, mode: 'reanalyze', controller, env, finished, release, startedAt: began,
      previous: { status: task.status, detail: task.detail },
      detected: { type: task.source_type as SourceDetect['type'], site: task.site ?? '', url: task.source_url ?? '' },
      ...(agentId ? { agentOverride: agentId } : {}),
    });
    events.onStatus?.(taskId, 'queued', '已排队，等待重新甄别');
    // 它正停在决策门、占着队列位：先放行，队列才会往下走到这条重新甄别。
    gateRelease?.();
    void drain();
    return { ok: true, taskId, queued: true };
  }

  /** 一轮结束后清掉它的控制器与开始时刻——只清属于这一轮的（同一任务可能已经开始了新一轮，比如重新甄别）。 */
  function forgetJob(job: RunJob): void {
    if (controllers.get(job.id) === job.controller) controllers.delete(job.id);
    if (startedMap.get(job.id) === job.startedAt) startedMap.delete(job.id);
  }

  async function drain(): Promise<void> {
    if (draining) return;
    draining = true;
    try {
      while (queue.length) {
        const job = queue.shift()!;
        if (job.controller.signal.aborted) {
          // stop() 可能已对排队中的任务即时落 stopped（不等排到队首）——已落盘就不重复记流水/事件。
          // 重新甄别的任务被停止时 stop() 已把它送回之前的状态；同一个任务已经开始新一轮的（这一轮只剩清理），都不再碰它的状态。
          if (job.mode === 'run' && startedMap.get(job.id) === job.startedAt && store.task(job.id)?.status !== 'stopped') {
            await store.finishTask(job.id, 'stopped', '排队期间被用户停止——未开始解析，不落产物');
            await store.recordOp('task', '排队任务被停止（未开始解析）', job.id);
            events.onStatus?.(job.id, 'stopped', '已停止');
            events.onDone?.(job.id, store.task(job.id)!, null);
          }
          finishRound(job);
          forgetJob(job);
          continue;
        }
        // execute 自己处理失败与停止；这里兜住「收尾时再出错」（例如退出关库的那一瞬间），不让它变成没人接的异常。
        try {
          await execute(job);
        } catch (error) {
          console.error(`[mochannel] 任务收尾异常（${job.id}）：${(error as Error).message}`);
          finishRound(job);
        }
        await job.finished;
        forgetJob(job);
      }
    } finally {
      draining = false;
    }
  }

  /** 文本化（新接入）：来源 → 带锚点的正文段；网页取不到时交给来源获取 agent 再试。 */
  async function extractSource(job: RunJob): Promise<ExtractResult> {
    const { id, detected, controller, env } = job;
    const signal = controller.signal;
    await status(id, 'extracting', `${detected.site} · ${detected.type}`);
    emitLog(id, 'extract', '[内置]', 'start', `${detected.site} · ${detected.type}`);
    // 视频号只在微信客户端内可播放：不去请求对方页面（只会拿到空壳页），直接如实说明并给出可行入口。
    if (detected.site === SPH_SITE) throw new Error(SPH_MESSAGE);
    let extracted: ExtractResult;
    try {
      // 本机装了文字识别工具时，网页和本地图片里清晰的文字也会读出来（结果会注明来自文字识别）；没装时如实说明读不到。
      const ocr: OcrFunction | undefined = ocrInstalled(env) ? (files, ocrSignal) => ocrImages(files, ocrSignal ?? signal, { env }) : undefined;
      if (detected.type === 'doc') extracted = await extractLocalDoc(detected.url, 1200, ocr);
      else if (detected.type === 'webpage') extracted = await extractWebPage(detected.url, signal, io.fetchImpl, ocr);
      else extracted = await extractVideo(detected.url, signal, io.videoIo, env);
    } catch (error) {
      if (signal.aborted || detected.type !== 'webpage') throw error;
      const message = (error as Error).message ?? String(error);
      // 已确定拿不到的情况（需要在微信里打开、内容已删除）不再让 agent 尝试。
      if (/需要在微信里打开|已被删除或不可查看/.test(message)) throw error;
      // 网页：常规方法取不到正文时，交给来源获取 agent 再试一次。
      // 它最多走固定几步、只看来源站点自己的页面，选出的每一段文字都必须确实来自页面；取不到就按原始错误如实失败。
      // 来源获取 agent 默认是墨坊；设置里可以把「取正文」这一步换成外部 agent。
      const sourcePick = await choose('source', id);
      await store.recordOp('task', `常规方法未取到正文：${message}`, id);
      emitLog(id, 'extract', '[内置→agent]', 'start', `常规方法未取到正文，来源获取 agent（${agentLabel(sourcePick)}）尝试中…`);
      await status(id, 'extracting', `常规方法未取到正文，来源获取 agent（${agentLabel(sourcePick)}）正在尝试…`);
      // agent 每走一步就留一条操作记录：它查看了什么、为什么放弃，都当场可见。写入按先后排队，不等它走完。
      let stepWrites: Promise<unknown> = Promise.resolve();
      const outcome = await acquireWithSourceAgent({ url: detected.url, failure: message }, env, signal, {
        fetchImpl: io.fetchImpl,
        recorder: recordCall(id),
        onStep: (step, index) => { stepWrites = stepWrites.then(() => store.recordOp('agent', describeAgentStep(step, index), id)); },
        ...(sourcePick.kind === 'agent' ? { agent: sourcePick } : {}),
        ...(io.agentRunner ? { agentRunner: io.agentRunner } : {}),
      });
      await stepWrites.catch(() => {});
      if (!outcome.ok) {
        await store.recordOp('agent', `来源获取 agent 未能取到正文：${outcome.reason}`, id);
        // 是外部 agent 没回应（而不是它判断取不到）：说清楚是谁没完成，并指引把「取正文」改回墨坊。
        if (sourcePick.kind === 'agent' && /未能完成/.test(outcome.reason)) {
          throw new Error(`外部 agent「${sourcePick.agent.name}」没有完成取正文（${outcome.reason.replace(/^来源获取 agent 未能完成：/, '')}）；常规方法也没有取到正文：${message}`);
        }
        throw error;
      }
      extracted = { title: outcome.title, segments: outcome.segments, via: 'source-agent', note: outcome.note };
      await store.recordOp('agent', `来源获取 agent 取到正文：${outcome.segments.length} 段（共 ${outcome.steps.length} 步）`, id);
    }
    signal.throwIfAborted();
    await store.saveSegments(id, extracted.segments);
    await store.setTaskTitle(id, extracted.title);
    await status(id, 'extracting', `${extracted.title} · ${extracted.segments.length} 段 · ${extracted.via}`);
    emitLog(id, 'extract', extracted.via === 'source-agent' ? '[agent]' : '[内置]', 'done', `${extracted.title} · ${extracted.segments.length} 段`);
    // 提取受限时如实留痕（例如图文消息只取到了文字、图片里的字读不到），并告诉模型，避免它把文字部分当成全文。
    if (extracted.note) await store.recordOp('task', `文本化说明：${extracted.note}`, id);
    return extracted;
  }

  /** 重新甄别的输入：上次文本化存下的正文。不重新抓取——来源页面可能已经变了，重新甄别判的仍是当时取到的内容。 */
  async function reloadExtracted(job: RunJob): Promise<ExtractResult> {
    const row = store.task(job.id);
    const segments = store.segmentsOf(job.id);
    if (!row || !segments.length) throw new Error('这个任务没有取到正文（文本化没有完成），请重新接入来源');
    return { title: row.title ?? row.source_url ?? job.id, segments, via: 'stored', note: store.textNoteOf(job.id) };
  }

  async function execute(job: RunJob): Promise<void> {
    const { id, detected, controller, env } = job;
    const signal = controller.signal;
    const again = job.mode === 'reanalyze';
    // 甄别由谁来做：按默认安排，或用户这一次点名指定的 agent。点名的用不了时如实失败（见 catch），不换人。
    let usedAgent: AgentProfile | null = null;
    try {
      const extracted = again ? await reloadExtracted(job) : await extractSource(job);
      signal.throwIfAborted();

      const pick = await choose('analyze', id, job.agentOverride);
      usedAgent = pick.kind === 'agent' ? pick.agent : null;
      await status(id, 'analyzing', again ? `重新甄别中（${agentLabel(pick)}）…` : `交给${agentLabel(pick)}甄别中…`);
      emitLog(id, 'analyze', '[agent]', 'start', `${again ? '重新甄别：' : ''}${extracted.segments.length} 段送甄别（${agentLabel(pick)}）`);
      let analysis: AnalysisResult;
      try {
        analysis = await analyze(env, { title: extracted.title, url: detected.url, segments: extracted.segments, note: extracted.note }, signal, io.fetchImpl, recordCall(id), pick.kind === 'agent' ? pick : undefined, io.agentRunner);
      } catch (error) {
        throw new Error(failureOf(error, usedAgent, 'analyze'), { cause: error });
      }
      signal.throwIfAborted();
      emitLog(id, 'analyze', '[agent]', 'done', `${analysis.verdict === 'useful' ? '有用' : '消遣'} · ${analysis.points.length} 个知识点（${analysis.model}）`);
      const elapsed = Date.now() - startedAt(id);
      await store.saveAnalysis(id, analysis.verdict, analysis, elapsed);
      // 结论落库要等一次写盘，这期间可能被用户停止。stop() 看到任务已在决策门，会自己把它落成 stopped 并放行下一条——
      // 这里不能再把状态写回决策门（否则任务卡在决策门：界面先收到「已停止」，随后又冒出决策卡片）。
      // 停止发生在结论入库之前时（stop() 那时看到的还是「甄别中」，没有收尾），走下面统一的「被停止」收尾。
      if (signal.aborted) {
        if (store.task(id)?.status === 'stopped') return;
        signal.throwIfAborted();
      }
      // 结论落库的那一瞬间，这个任务可能已经被要求重新甄别（新一轮接了手）：这一轮不再往回写决策门。
      if (controllers.get(id) !== controller) return;
      // 任务回到决策门：从现在起可以决策、也可以再次重新甄别——先解除「重新甄别中」的标记，再通知界面。
      if (again) reanalyzing.delete(id);
      await status(id, 'gating', analysis.reason);
      await store.recordOp('gate', `甄别完成（${analysis.verdict === 'useful' ? '有用' : '消遣'}，${analysis.points.length} 个知识点，${analysis.model}）——等待决策`, id);
      if (!signal.aborted) events.onGate?.(id, store.task(id)!, analysis);
    } catch (error) {
      // 外部 agent 没完成这次甄别：失败原因已写明是谁、为什么（见上）；失败记录里带上它的标识，失败卡据此给出「重新调用它 / 换一个」。
      const message = (error as Error).message ?? String(error);
      if (signal.aborted) {
        closeOpenStages(id, 'stopped', '任务被停止，这一步没有做完');
        if (again) {
          // 重新甄别被停止：没有得出新结论，任务回到之前的状态（见 settleStoppedReanalyze）。
          emitLog(id, 'task', '', 'stopped', '重新甄别被停止——保留上一次的判定');
          await settleStoppedReanalyze(job);
        } else {
          await store.finishTask(id, 'stopped', '用户停止——被中止的任务不算结论，不落产物');
          await store.recordOp('task', '任务被用户停止（不落产物）', id);
          emitLog(id, 'task', '', 'stopped', '用户停止——已完成步骤的产物保留，不落最终结论');
          events.onStatus?.(id, 'stopped', '已停止');
          events.onDone?.(id, store.task(id)!, null);
        }
      } else {
        const failure = describeFailure(message);
        await store.finishTask(id, 'failed', `${failure.summary} —— ${failure.advice}（原文：${message.slice(0, 140)}）`);
        const agentFailed = !!usedAgent && /外部 agent「/.test(message);
        await store.setTaskFailure(id, agentFailed ? 'analyze' : null, agentFailed ? usedAgent!.id : null);
        await store.recordOp('task', `任务失败：${failure.summary}`, id);
        closeOpenStages(id, 'failed', `这一步失败：${failure.summary}`, failure.code);
        emitLog(id, 'task', '', 'failed', `${failure.summary} · 建议：${failure.advice}（原文：${message.slice(0, 120)}）`, failure.code);
        events.onStatus?.(id, 'failed', failure.summary);
        events.onDone?.(id, store.task(id)!, null);
      }
      finishRound(job);
    } finally {
      if (again) reanalyzing.delete(id);
    }
  }

  async function decide(
    taskId: string,
    decision: 'approved' | 'rejected' | 'modified',
    target: 'mokb' | 'archive',
    editedPoints: Array<{ content: string; anchor: string }> | undefined,
    env: NodeJS.ProcessEnv = process.env,
  ): Promise<{ ok: boolean; file?: string; htmlFile?: string; referencesFile?: string; mokb?: { ok: boolean; message: string }; mofangModel?: { model: string; provider: string }; error?: string }> {
    if (target !== 'mokb' && target !== 'archive') return { ok: false, error: 'target 必须是 mokb 或 archive；拒绝未指定出口' };
    if (decision !== 'approved' && decision !== 'rejected' && decision !== 'modified') return { ok: false, error: 'decision 非法' };
    const task = store.task(taskId);
    if (!task) return { ok: false, error: '任务不存在' };
    if (task.status !== 'gating') return { ok: false, error: `任务状态为 ${task.status}，不在决策门` };
    if (deciding.has(taskId)) return { ok: false, error: '该任务正在产出，请勿重复决策' };
    if (reanalyzing.has(taskId)) return { ok: false, error: '该任务正在重新甄别，等它回到决策门再决策' };
    deciding.add(taskId);
    // 拿到互斥后复查：stop 的异步 finishTask 可能刚好在首次检查与入集之间把任务标成 stopped。
    const fresh = store.task(taskId);
    if (!fresh || fresh.status !== 'gating') {
      deciding.delete(taskId);
      return { ok: false, error: `任务状态为 ${fresh?.status ?? '未知'}，不在决策门` };
    }
    // 采纳 / 改判：用户选的出口就是最终判定（进墨库=有用，留档=消遣）。
    // 拒绝：什么都不产出，保留模型的原始判定——以前按出口反推，模型判有用、用户拒绝的任务被记成「消遣」。
    const byTarget: 'useful' | 'leisure' = target === 'mokb' ? 'useful' : 'leisure';
    const verdict = decision === 'rejected' ? (task.verdict ?? byTarget) : byTarget;
    // 出口纪律（R3a/R7）：进墨库的内容至少要有一条知识点（模型没提取到时，用户可以手动补）；
    // 只留档不需要——消遣内容本来就可能一条知识点都没有，照常留档。
    const keptPoints = editedPoints ?? store.pointsOf(taskId).map(point => ({ content: point.content, anchor: point.anchor ?? '' }));
    if (target === 'mokb' && !keptPoints.length) {
      deciding.delete(taskId);
      return { ok: false, error: '进墨库至少需要一条知识点——请先补上知识点，或改选「只留档」' };
    }
    // 知识点有没有被用户动过（增、删、改文字）：动过了就在流水里写明，不记成原样「采纳」。
    const original = store.pointsOf(taskId).map(point => `${point.content}\u0000${point.anchor ?? ''}`);
    const adjusted = !!editedPoints && (original.length !== editedPoints.length || original.some((item, index) => item !== `${editedPoints[index].content}\u0000${editedPoints[index].anchor}`));
    const controller = new AbortController();
    controllers.set(taskId, controller);
    startedMap.set(taskId, Date.now());
    let written: Awaited<ReturnType<typeof writeDeliverable>> | null = null;
    try {
      await store.decide(taskId, decision, verdict, editedPoints);
      // 拒绝时什么都不留档——流水不能写成「出口 archive 留档」。
      await store.recordOp('gate', decision === 'rejected'
        ? `用户决策：拒绝 → 不产出任何产物（模型判定：${verdict === 'useful' ? '有用' : '消遣'}）`
        : `用户决策：${decision === 'approved' ? '采纳' : '改判'} → 出口 ${target === 'mokb' ? '墨库扫描源' : 'archive 留档'}${adjusted ? `（知识点已调整：保留 ${editedPoints!.length} 条）` : ''}`, taskId);
      if (decision === 'rejected') {
        await store.finishTask(taskId, 'done', '用户拒绝——未产出任何产物');
        events.onStatus?.(taskId, 'done', '已拒绝，未产出');
        events.onDone?.(taskId, store.task(taskId)!, null);
        return { ok: true };
      }

      const signal = controller.signal;
      let points = store.pointsOf(taskId);
      // 联网验证的最后一步要靠 agent 判断，这一步该用的 agent 不在线就不做（不白跑检索），知识点如实保持「未验证」。
      const verifyPick = await choose('verify', taskId);
      const agent = points.length ? await stepAgentReady(verifyPick, env, signal, io.fetchImpl) : { ok: false, message: '' };
      if (agent.ok) {
        await status(taskId, 'verifying', `联网验证 ${points.length} 个知识点…`);
        emitLog(taskId, 'verify', '[内置]', 'start', `联网验证 ${points.length} 个知识点`);
        const verified = await verifyTaskPoints(env, store.task(taskId)!, points, store.segmentsOf(taskId), store.officialOf(taskId), signal, {
          fetchImpl: io.fetchImpl, provider: io.verifyProvider, recordCall: recordCall(taskId),
          ...(verifyPick.kind === 'agent' ? { agent: verifyPick } : {}), ...(io.agentRunner ? { agentRunner: io.agentRunner } : {}),
        });
        for (const point of verified) await store.setVerification(point.id, point.state, point.url, point.note);
        points = store.pointsOf(taskId);
        const counts = verified.reduce<Record<string, number>>((acc, point) => { acc[point.state] = (acc[point.state] ?? 0) + 1; return acc; }, {});
        emitLog(taskId, 'verify', '[内置]', 'done', `已验证 ${counts.verified ?? 0} / 存疑 ${counts.conflict ?? 0} / 未验证 ${counts.unverified ?? 0}`);
        await store.recordOp('verify', `验证完成：已验证 ${counts.verified ?? 0} / 存疑 ${counts.conflict ?? 0} / 未验证 ${counts.unverified ?? 0}`, taskId);
      } else if (points.length) {
        emitLog(taskId, 'verify', '[内置]', 'skipped', `墨坊未运行（${agent.message}），知识点保持未验证`);
        await store.recordOp('verify', `墨坊当前未运行（${agent.message}），知识点保持未验证（不编造结论）`, taskId);
      }
      signal.throwIfAborted();

      await status(taskId, 'refining', points.length ? '墨渠主控调用墨坊梳理…' : '没有知识点，跳过梳理…');
      // 没有知识点就没有东西可梳理（消遣内容常见）——如实标「跳过」，不记成「墨坊未运行」。
      let refinement: AgentRefinement | null = null;
      if (!points.length) {
        emitLog(taskId, 'refine', '[agent]', 'skipped', '没有知识点，跳过梳理');
        await store.recordOp('agent', '没有知识点，跳过墨坊梳理', taskId);
      } else {
        // 墨坊会话绑定（2026-12-08 定案：一个数据源=一个工作目录=一个会话）：
        // 已绑定的复用；未绑定的幂等创建（workdir=<mofangWorkdir>\<数据源名>，title=数据源名）并落绑定表。
        // 梳理优先走会话通道（上下文延续，同一数据源第 N 次分析看得到前 N-1 次）；会话不可用回退 refine 端点。
        let sessionId: string | null = null;
        const workdir = io.getMofangWorkdir?.() ?? null;
        const sourceKeyUrl = store.task(taskId)!.source_url;
        if (workdir && sourceKeyUrl) {
          try {
            const bound = store.getSessionBinding(sourceKeyUrl);
            if (bound) {
              sessionId = bound.session_id;
              emitLog(taskId, 'refine', '[agent]', 'start', `复用会话「${bound.session_title}」（${bound.session_id}）`);
            } else {
              const wsDir = await ensureDataSourceDir(workdir, sourceKeyUrl);
              const title = dataSourceDirName(sourceKeyUrl);
              const created = await familyApi.mofang.createSession({ workdir: wsDir, title }, { env, signal, ...(io.fetchImpl ? { fetchImpl: io.fetchImpl } : {}) });
              if (created.ok) {
                sessionId = created.data.session.id;
                await store.saveSessionBinding(sourceKeyUrl, { id: created.data.session.id, title: created.data.session.title, workdir: wsDir });
                emitLog(taskId, 'refine', '[agent]', 'start', `已绑定会话「${created.data.session.title}」${created.data.existed ? '（复用现有）' : '（新建）'}`);
                await store.recordOp('agent', `墨坊会话绑定：${created.data.session.title} → ${created.data.session.id}（workdir=${wsDir}）`, taskId);
              } else {
                emitLog(taskId, 'refine', '[agent]', 'start', `会话绑定未成功（${created.error}）——回退 refine 端点`);
              }
            }
          } catch (error) {
            emitLog(taskId, 'refine', '[agent]', 'start', `会话绑定异常：${(error as Error).message}——回退 refine 端点`);
          }
        }
        emitLog(taskId, 'refine', sessionId ? '[agent·会话]' : '[agent]', 'start', `${points.length} 个知识点送墨坊梳理`);
        refinement = sessionId
          ? (await refineWithSession(sessionId, store.task(taskId)!, points, signal, { fetchImpl: io.fetchImpl, recordCall: recordCall(taskId) }, env))
            ?? (await refineWithMofang(store.task(taskId)!, points, signal, { fetchImpl: io.fetchImpl, recordCall: recordCall(taskId) }, env))
          : await refineWithMofang(store.task(taskId)!, points, signal, { fetchImpl: io.fetchImpl, recordCall: recordCall(taskId) }, env);
        if (refinement) {
          points = refinement.points;
          emitLog(taskId, 'refine', '[agent]', 'done', `梳理完成（${refinement.endpoint}）`);
          await store.recordOp('agent', `墨坊梳理完成：${refinement.endpoint}`, taskId);
        } else {
          emitLog(taskId, 'refine', '[agent]', 'skipped', '墨坊未运行——保留原知识点与验证结果，不阻塞交付');
          await store.recordOp('agent', '墨坊未运行或契约不可用——保留原知识点与验证结果，不阻塞交付', taskId);
        }
      }
      signal.throwIfAborted();

      await status(taskId, 'generating', '生成 Markdown + HTML + 引用边…');
      emitLog(taskId, 'deliver', '[内置]', 'start', '生成 Markdown + HTML + 引用边');
      written = await writeDeliverable(store.task(taskId)!, points, target, env, { signal, summary: refinement?.summary, agentEndpoint: refinement?.endpoint });
      await store.saveDeliverables(taskId, written.files);
      await store.replaceReferences(taskId, deliverableReferences(store.task(taskId)!, points));
      emitLog(taskId, 'deliver', '[内置]', 'done', `${written.file} + ${written.htmlFile}`);
      await store.recordOp('deliver', `双格式产物落盘：${written.file} + ${written.htmlFile}；引用边：${written.referencesFile}`, taskId);
      let detail = `${verdict === 'useful' ? '已写入墨库扫描源' : '已本地留档'}：${written.file} + ${written.htmlFile}`;
      let mokb: { ok: boolean; message: string } | undefined;
      if (target === 'mokb') {
        emitLog(taskId, 'mokb', '[内置]', 'start', '同步到墨库扫描源');
        mokb = await syncMokbSource(path.dirname(written.file), env, signal, recordCall(taskId));
        // 没同步成功（墨库没运行、扫描没读到文档、被中止）不能记成「完成」——产物仍在 out/ 里，原因写在明细里。
        emitLog(taskId, 'mokb', '[内置]', mokb.ok ? 'done' : 'failed', mokb.message);
        await store.recordOp('mokb', mokb.message, taskId);
        detail += `；${mokb.message}`;
      }
      signal.throwIfAborted();
      await store.finishTask(taskId, 'done', detail);
      events.onStatus?.(taskId, 'done', detail);
      events.onDone?.(taskId, store.task(taskId)!, written.file);
      return { ok: true, file: written.file, htmlFile: written.htmlFile, referencesFile: written.referencesFile, mokb, ...(refinement?.model ? { mofangModel: { model: refinement.model, provider: refinement.provider ?? '未知提供方' } } : {}) };
    } catch (error) {
      const message = (error as Error).message ?? String(error);
      if (written) {
        await Promise.all([
          ...written.files.map(file => fsRm(file.path)),
          store.clearDeliverables(taskId),
          store.replaceReferences(taskId, []),
        ]);
      }
      if (controller.signal.aborted) {
        await store.finishTask(taskId, 'stopped', '用户停止——被中止的产物已清理，不算结论');
        await store.recordOp('task', '产出被用户停止，未完成交付', taskId);
        closeOpenStages(taskId, 'stopped', '产出被停止，这一步没有做完');
        emitLog(taskId, 'task', '', 'stopped', '产出被停止——已写产物已清理');
        events.onStatus?.(taskId, 'stopped', '已停止');
        events.onDone?.(taskId, store.task(taskId)!, null);
        return { ok: false, error: '任务已停止' };
      }
      const fail = describeFailure(message);
      await store.finishTask(taskId, 'failed', `产物交付失败：${message}`);
      closeOpenStages(taskId, 'failed', `这一步失败：${fail.summary}`, fail.code);
      emitLog(taskId, 'task', '', 'failed', `交付失败：${fail.summary}（原文：${message.slice(0, 120)}）`, fail.code);
      events.onStatus?.(taskId, 'failed', message);
      events.onDone?.(taskId, store.task(taskId)!, null);
      return { ok: false, error: message };
    } finally {
      deciding.delete(taskId);
      controllers.delete(taskId);
      startedMap.delete(taskId);
      releaseTask(taskId);
    }
  }

  function stop(taskId: string): void {
    controllers.get(taskId)?.abort();
    // L6 修复：stop 中也清理 controllers 条目，避免 gating 任务停止后条目残留
    controllers.delete(taskId);
    // 决策产出进行中的任务不在这里补 finishTask：stop 与 decide 的落盘交错会把已停止
    // 的任务又送回产出链。decide 自己的 abort 检查点会把任务标为 stopped 并清掉已写产物。
    if (deciding.has(taskId)) return;
    if (store.task(taskId)?.status === 'queued') {
      // 排队中（尚未开始）的任务：立即落 stopped，不等它排到队首；drain 到它时会看到已停止并跳过。
      const pending = queue.find(job => job.id === taskId);
      void (async () => {
        try {
          if (pending?.mode === 'reanalyze') {
            // 排队中的重新甄别被取消：没有得出新结论，任务回到它之前的状态。
            await settleStoppedReanalyze(pending);
          } else {
            await store.finishTask(taskId, 'stopped', '用户取消——排队中未开始解析，不落产物');
            await store.recordOp('task', '排队任务被停止（用户取消，未开始解析，不落产物）', taskId);
            events.onStatus?.(taskId, 'stopped', '已取消');
            events.onDone?.(taskId, store.task(taskId)!, null);
          }
        } finally {
          if (pending) finishRound(pending);
          else releaseTask(taskId);
        }
      })();
      return;
    }
    if (store.task(taskId)?.status === 'gating') {
      void (async () => {
        try {
          await store.finishTask(taskId, 'stopped', '用户停止——决策门未产出任何产物');
          await store.recordOp('task', '决策门任务被用户停止（不落产物）', taskId);
          events.onStatus?.(taskId, 'stopped', '已停止');
          events.onDone?.(taskId, store.task(taskId)!, null);
        } finally {
          releaseTask(taskId);
        }
      })();
    }
  }

  return {
    run: (input, env = process.env) => enqueue(Array.isArray(input) ? input : input.split(/\r?\n/).map(line => line.trim()).filter(Boolean), env),
    runBatch: (inputs, env = process.env) => enqueue(inputs, env),
    decide,
    reanalyze,
    stop,
  };
}

async function fsRm(file: string): Promise<void> {
  const { rm } = await import('node:fs/promises');
  await rm(file, { force: true }).catch(() => {});
}

export function resolveDocPath(input: string): string {
  return path.resolve(input);
}
