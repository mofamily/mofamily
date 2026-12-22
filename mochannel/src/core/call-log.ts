// 调用记录：墨渠每调用一次兄弟产品（墨坊 / 墨库），就留一条可追溯的记录——
// 时间、阶段、目标产品、接口路径、模型、发出去的内容（提示词与输入）、收回的内容、成败、耗时。
// 边界：墨渠只记「自己发出去什么、收回什么」；对方内部怎么调用模型（它的提示词、token 数）由对方自己记录。
// 以前只有一句「甄别完成」，出问题时无从判断是提取错了、模型答错了还是对方没返回——这就是补这张表的原因。

export type CallStage = 'analyze' | 'verify' | 'refine' | 'mokb-sync' | 'source-agent';
/** 对方是谁：内置的三个产品名，或某个外部 agent 的标识（《外部Agent接入方案》：调用记录要能看出这一步换成了谁）。 */
export type CallTarget = 'mobridge' | 'mofang' | 'mokb' | (string & {});

export interface CallTrace {
  stage: CallStage;
  target: CallTarget;
  /** 调用的接口路径（与内核 contracts.ts 里的声明一致）。 */
  path: string;
  model: string | null;
  /** 墨渠实际发出的内容：提示词 + 输入（JSON 文本）。 */
  request: string;
  /** 对方返回的内容（超长截断，截断处有标记）。 */
  response: string | null;
  ok: boolean;
  error: string | null;
  elapsedMs: number;
  /** 用的是哪个技能的哪个版本（形如 mochannel.screen@1.0.0）；不是技能发出的调用为空。 */
  skill?: string | null;
}

/** 记录入口（管线把任务 id 绑定后传入；测试可不传）。 */
export type CallRecorder = (trace: CallTrace) => Promise<void> | void;

export interface CallTraceInput {
  stage: CallStage;
  target: CallTarget;
  path: string;
  request: string;
  model?: string | null;
  skill?: string;
}

const REQUEST_LIMIT = 80_000;
const RESPONSE_LIMIT = 30_000;

export function clipText(text: string, limit: number): string {
  return text.length > limit ? `${text.slice(0, limit)}\n…（已截断，原长 ${text.length} 字）` : text;
}

/**
 * 包住一次对外调用：计时、记成败、把发出去和收回的内容交给记录入口。
 * 记录失败不影响调用本身的结果，也不吞掉调用抛出的错误。
 */
export async function withTrace<R>(
  recorder: CallRecorder | undefined,
  input: CallTraceInput,
  run: () => Promise<{ result: R; model: string | null; response: string }>,
): Promise<R> {
  if (!recorder) {
    const outcome = await run();
    return outcome.result;
  }
  const started = Date.now();
  try {
    const outcome = await run();
    await safeRecord(recorder, {
      stage: input.stage, target: input.target, path: input.path, model: outcome.model ?? input.model ?? null,
      request: clipText(input.request, REQUEST_LIMIT), response: clipText(outcome.response, RESPONSE_LIMIT),
      ok: true, error: null, elapsedMs: Date.now() - started, skill: input.skill ?? null,
    });
    return outcome.result;
  } catch (error) {
    // 调用本身成功、但墨渠解析不了对方返回的内容时，把那份内容一并留下（挂在错误的 response 上）。
    const partial = (error as { response?: string }).response;
    await safeRecord(recorder, {
      stage: input.stage, target: input.target, path: input.path, model: input.model ?? null,
      request: clipText(input.request, REQUEST_LIMIT), response: partial ? clipText(partial, RESPONSE_LIMIT) : null,
      ok: false, error: (error as Error).message ?? String(error), elapsedMs: Date.now() - started, skill: input.skill ?? null,
    });
    throw error;
  }
}

async function safeRecord(recorder: CallRecorder, trace: CallTrace): Promise<void> {
  try { await recorder(trace); } catch { /* 记录失败不改变调用结果 */ }
}

export const CALL_STAGE_LABEL: Record<CallStage, string> = {
  analyze: '甄别',
  verify: '联网验证',
  refine: '墨坊梳理',
  'mokb-sync': '墨库入库',
  'source-agent': '来源获取 agent',
};

export const CALL_TARGET_LABEL: Record<string, string> = {
  mobridge: '墨桥', mofang: '墨坊', mokb: '墨库',
};

/** 调用记录里的「对方」显示成什么：内置产品用固定名字，外部 agent 用它的名称，查不到的如实显示标识。 */
export function callTargetLabel(target: string, agentNames: Record<string, string> = {}): string {
  return CALL_TARGET_LABEL[target] ?? agentNames[target] ?? target;
}
