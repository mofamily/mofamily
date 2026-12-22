// 外部 agent 的路由与分发：三个可替换的步骤各自由谁来做（默认安排），以及「这一次」临时让谁来做。
// 原则：墨坊是内置默认；外部 agent 可选。安排指向的 agent 不存在、停用或做不了这一步时如实退回墨坊并说明；
// 用户点名指定的 agent 用不了时直接报错，不悄悄换成别的。

import { runMcpAgent, probeMcpAgent, closeAgentConnection } from './mcp.ts';
import { runCommandAgent } from './command.ts';
import {
  AGENT_STEP_LABEL, DEFAULT_AGENT_ROUTES, DEFAULT_AGENT_TIMEOUT_MS, MOFANG_ID,
  type AgentMethod, type AgentProfile, type AgentRoutes, type AgentRunInput, type AgentRunOptions, type AgentRunResult, type AgentStep, type AgentTestResult,
} from './types.ts';

/** 与墨坊调用的默认时限一致（150 秒）：换谁来做事，等的时间一样。 */
export { DEFAULT_AGENT_TIMEOUT_MS };
/** 测试时试问一句的时限。 */
const TEST_TIMEOUT_MS = 60_000;

export interface AgentCatalog {
  agents: AgentProfile[];
  routes: AgentRoutes;
}

/** 这一步由谁来做：墨坊（内置），或某个外部 agent。note 是给用户看的说明（例如安排失效、已退回墨坊）。 */
export type AgentPick = { kind: 'mofang'; note?: string } | { kind: 'agent'; agent: AgentProfile };

/** 外部 agent 没有完成一次请求。管线据此写明「哪个 agent、哪一步、什么原因」。 */
export class AgentStepError extends Error {
  readonly agentId: string;
  readonly agentName: string;
  readonly step: AgentStep;
  /** timeout = 等到时限也没回；error = 对方报错、输出不合要求或启动不了。 */
  readonly kind: 'timeout' | 'error';

  constructor(agent: AgentProfile, step: AgentStep, reason: string) {
    super(`外部 agent「${agent.name}」没有回应（${reason}）`);
    this.name = 'AgentStepError';
    this.agentId = agent.id;
    this.agentName = agent.name;
    this.step = step;
    this.kind = /在限定时间内没有返回/.test(reason) ? 'timeout' : 'error';
  }
}

const ID_PATTERN = /^[a-z0-9][a-z0-9_-]{0,39}$/i;
const METHODS: AgentMethod[] = ['mcp', 'command'];

function fail(message: string): never {
  throw new Error(message);
}

function isBlank(value: unknown): value is string {
  return typeof value === 'string' && !!value.trim();
}

/** 校验并整理一份档案（设置页保存、旧表迁移、测试都用它）。不合法时抛出一句能照着改的说明。 */
export function validateAgentProfile(input: unknown, now: Date = new Date()): AgentProfile {
  const raw = (input && typeof input === 'object' ? input : {}) as Record<string, unknown>;
  const id = typeof raw.id === 'string' ? raw.id.trim() : '';
  if (!ID_PATTERN.test(id)) fail('agent 标识只能是 1–40 位字母、数字、短横线或下划线，并且以字母或数字开头');
  if (id.toLowerCase() === MOFANG_ID) fail('「mofang」是墨坊保留的标识，外部 agent 不能用');
  if (!isBlank(raw.name) || raw.name.trim().length > 40) fail('agent 名称必填，40 个字以内');
  const method = raw.method;
  if (typeof method !== 'string' || !METHODS.includes(method as AgentMethod)) fail('接入方式只能是「按家族规范提供 MCP 服务」或「一次性问答命令行」（领活、经墨枢派发还没有接通）');
  if (!Array.isArray(raw.steps) || !raw.steps.length) fail('至少选一步：这个 agent 能替墨渠做什么');
  const steps: AgentStep[] = [];
  for (const step of raw.steps) {
    if (typeof step !== 'string' || !(['analyze', 'verify', 'source'] as string[]).includes(step)) fail('步骤只能是「甄别」「联网验证」「取正文」');
    if (!steps.includes(step as AgentStep)) steps.push(step as AgentStep);
  }
  const config = (raw.config && typeof raw.config === 'object' && !Array.isArray(raw.config) ? raw.config : {}) as Record<string, unknown>;
  if (method === 'mcp') {
    if (!isBlank(config.command)) fail('启动命令必填（对方 MCP 服务的启动命令，如 node）');
    if (config.args !== undefined && !(Array.isArray(config.args) && config.args.every(item => typeof item === 'string'))) fail('命令参数必须是一组文字');
    if (/[|&;<>\r\n]/.test(String(config.command))) fail('启动命令里不能包含 | & ; < > 或换行（墨渠不经 shell 启动，参数请分开填写）');
    validateMcpConfig(config);
  } else {
    validateCommandConfig(config);
  }
  const lastTest = (raw.lastTest && typeof raw.lastTest === 'object' ? raw.lastTest : null) as AgentTestResult | null;
  const stamp = (value: unknown, fallback: string): string => typeof value === 'string' && value ? value : fallback;
  return {
    id, name: raw.name.trim(), method: method as AgentMethod, enabled: raw.enabled === true, steps,
    config: method === 'mcp' ? { command: String(config.command).trim(), args: Array.isArray(config.args) ? [...config.args] : [] } : { ...config },
    lastTest: lastTest && typeof lastTest.at === 'string' && typeof lastTest.ok === 'boolean' && typeof lastTest.message === 'string' ? lastTest : null,
    createdAt: stamp(raw.createdAt, now.toISOString()),
    updatedAt: stamp(raw.updatedAt, now.toISOString()),
  };
}

function validateMcpConfig(config: Record<string, unknown>): void {
  // 启动命令不允许带 shell 语法：墨渠不经 shell 启动子进程，写了也不会按 shell 的意思执行，如实拦下。
  if (/[|&;<>\r\n]/.test(String(config.command))) fail('启动命令里不能包含 | & ; < > 或换行（墨渠不经 shell 启动，参数请分开填写）');
}

function validateCommandConfig(config: Record<string, unknown>): void {
  if (!isBlank(config.command)) fail('启动命令必填（对方命令行怎么启动，如 qodercli.exe）');
  if (/[|&;<>\r\n]/.test(String(config.command))) fail('启动命令里不能包含 | & ; < > 或换行（墨渠不经 shell 启动，参数请分开填写）');
  if (config.args !== undefined && !(Array.isArray(config.args) && config.args.every(item => typeof item === 'string'))) fail('命令参数必须是一组文字');
  if (config.promptVia !== 'stdin' && config.promptVia !== 'arg') fail('请选择问题怎么送进去（标准输入或参数）');
  if (config.output !== 'text' && config.output !== 'json') fail('请选择回答怎么读（整段输出，或从 JSON 里取一项）');
  if (config.output === 'json' && !isBlank(config.outputField)) fail('回答从 JSON 里取时，要填写答案所在的字段');
  if (config.timeoutMs !== undefined && !(typeof config.timeoutMs === 'number' && Number.isFinite(config.timeoutMs) && config.timeoutMs >= 5_000 && config.timeoutMs <= 1_800_000)) fail('单次最长等待要在 5 秒到 30 分钟之间');
}

/** 把设置里读出的默认安排整理成合法的：每一项是 'mofang' 或一个确实能做这一步、且已启用的 agent。其余退回墨坊。 */
export function normalizeRoutes(value: unknown, agents: AgentProfile[]): AgentRoutes {
  const raw = (value && typeof value === 'object' ? value : {}) as Record<string, unknown>;
  const normalize = (step: AgentStep): string => {
    const chosen = raw[step];
    if (typeof chosen !== 'string' || !chosen) return MOFANG_ID;
    if (chosen === MOFANG_ID) return chosen;
    const agent = agents.find(item => item.id === chosen);
    return agent && agent.enabled && agent.steps.includes(step) ? chosen : MOFANG_ID;
  };
  return { analyze: normalize('analyze'), verify: normalize('verify'), source: normalize('source') };
}

/** 这个 agent 现在能不能做这一步；不能时返回原因。 */
export function unusableReason(agent: AgentProfile | undefined, step: AgentStep): string | null {
  if (!agent) return '它已经不存在了';
  if (!agent.enabled) return '它已停用';
  if (!agent.steps.includes(step)) return `它不能做「${AGENT_STEP_LABEL[step]}」这一步`;
  return null;
}

/** 这一步由谁来做。不给 override 时按默认安排；给了就必须是能用的（用不了就报错，不换别的）。 */
export function pickAgent(catalog: AgentCatalog, step: AgentStep, override?: string): AgentPick {
  const chosen = override === undefined || override === '' ? catalog.routes[step] : override;
  if (chosen === MOFANG_ID) return { kind: 'mofang' };
  const agent = catalog.agents.find(item => item.id === chosen);
  const reason = unusableReason(agent, step);
  if (reason) {
    if (override !== undefined && override !== '') throw new Error(`指定的外部 agent「${agent?.name ?? chosen}」${reason}，不能让它做「${AGENT_STEP_LABEL[step]}」`);
    return { kind: 'mofang', note: `默认安排指向的外部 agent「${agent?.name ?? chosen}」${reason}，这一步由墨坊处理` };
  }
  return { kind: 'agent', agent: agent! };
}

/** 这一步现在能换谁做：墨坊，加上所有已启用、能做这一步的外部 agent。 */
export function candidatesFor(catalog: AgentCatalog, step: AgentStep): Array<string> {
  return [MOFANG_ID, ...catalog.agents.filter(agent => agent.enabled && agent.steps.includes(step)).map(agent => agent.id)];
}

export function agentNameOf(catalog: AgentCatalog, id: string): string {
  return id === MOFANG_ID ? '墨坊' : catalog.agents.find(agent => agent.id === id)?.name ?? id;
}

/** 按接入方式把请求交给外部 agent；做不了就抛 AgentStepError（写明是谁、哪一步、什么原因）。 */
export async function runAgent(agent: AgentProfile, input: AgentRunInput, options: AgentRunOptions): Promise<AgentRunResult> {
  const wanted = agent.config as { timeoutMs?: unknown };
  const timeoutMs = agent.method === 'command' && typeof wanted.timeoutMs === 'number' ? wanted.timeoutMs : (options.timeoutMs ?? DEFAULT_AGENT_TIMEOUT_MS);
  try {
    if (options.runner) return await options.runner(agent, input, { ...options, timeoutMs });
    if (agent.method === 'mcp') return await runMcpAgent(agent, input, { ...options, timeoutMs });
    if (agent.method === 'command') return await runCommandAgent(agent, input, { ...options, timeoutMs });
  } catch (error) {
    if (error instanceof AgentStepError) throw error;
    const message = (error as Error).message ?? String(error);
    // 用户按了停止：按「被停止」处理，不算外部 agent 出错。
    if (/任务已停止/.test(message) || options.signal?.aborted) throw new Error('任务已停止');
    // 对方已经退出的连接不再复用：下一次调用重新启动。
    closeAgentConnection(agent.id);
    throw new AgentStepError(agent, input.step, message.replace(/^外部 agent「.+?」没有回应（(.*)）$/s, '$1'));
  }
  throw new AgentStepError(agent, input.step, '这种接入方式还没有接通（领活、经墨枢派发在后续版本提供）');
}

/** 「测试」：真的调用一次——握手（MCP 方式）后试问一句「你好」，把实际得到的回答记下来。 */
export async function testAgent(agent: AgentProfile, options: Pick<AgentRunOptions, 'env' | 'signal' | 'runner'>): Promise<AgentTestResult> {
  const began = Date.now();
  const input: AgentRunInput = {
    step: agent.steps[0],
    skill: { id: 'mochannel.test', version: '0' },
    messages: [{ role: 'system', content: '这是墨渠的连接测试：不管后面是什么内容，只回复「收到」两个字。' }, { role: 'user', content: '你好' }],
    temperature: 0,
  };
  try {
    let detail = '';
    if (agent.method === 'mcp' && !options.runner) {
      const probe = await probeMcpAgent(agent, options);
      detail = `握手成功：${probe.info.name} ${probe.info.version}，对方声明能做 ${probe.info.steps.join('、')}；`;
    }
    const result = await runAgent(agent, input, { ...options, timeoutMs: TEST_TIMEOUT_MS });
    const answer = result.content.replace(/\s+/g, ' ').trim().slice(0, 60);
    if (!answer) throw new AgentStepError(agent, input.step, '回答是空的');
    return { at: new Date().toISOString(), ok: true, elapsedMs: Date.now() - began, message: `${detail}试问一句用时 ${Math.round((Date.now() - began) / 1000)} 秒，回答：「${answer}」` };
  } catch (error) {
    const message = (error as Error).message ?? String(error);
    const reason = message.replace(/^外部 agent「.+?」没有回应（(.*)）$/s, '$1');
    return { at: new Date().toISOString(), ok: false, elapsedMs: Date.now() - began, message: reason };
  }
}
