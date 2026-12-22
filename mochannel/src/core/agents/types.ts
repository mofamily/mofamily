// 外部 agent 的数据形状（《外部Agent接入方案》第四节）。墨渠只认这里定义的形状：
// 每个外部 agent 是一条「档案」，说明它是谁、用哪种方式接入、能做哪几步。
// 接口由墨家族定义（《墨家族MCP接入规范》），不跟着某一家 agent 的私有协议走。

/** 接入方式：① 按家族规范提供 MCP 服务；② 一次性问答命令行；③ 领活；④ 经墨枢派发。 */
export type AgentMethod = 'mcp' | 'command' | 'pull' | 'hub';

/** 外部 agent 可以替墨渠做的步骤：甄别 / 联网验证的最后一步 / 网页取正文。 */
export type AgentStep = 'analyze' | 'verify' | 'source';

export interface AgentProfile {
  id: string;
  name: string;
  method: AgentMethod;
  enabled: boolean;
  /** 这个 agent 能做哪几步；为空表示哪一步都不能做。 */
  steps: AgentStep[];
  /** 接入参数，随方式而定（见下方 McpAgentConfig / CommandAgentConfig）。 */
  config: Record<string, unknown>;
  /** 最近一次「测试」的结果；从没测过为 null。 */
  lastTest: AgentTestResult | null;
  createdAt: string;
  updatedAt: string;
}

export interface AgentTestResult {
  at: string;
  ok: boolean;
  message: string;
  elapsedMs: number;
}

/** 方式①的参数：怎么启动对方的 MCP 服务（标准输入输出）。 */
export interface McpAgentConfig {
  command: string;
  args?: string[];
}

/** 方式②的参数：怎么把一个问题交给对方的命令行、怎么读回答案。 */
export interface CommandAgentConfig {
  command: string;
  args?: string[];
  /** 问题怎么送进去：stdin = 写标准输入；arg = 填进参数（{prompt} 占位，或追加为最后一个参数）。 */
  promptVia: 'stdin' | 'arg';
  /** 答案怎么读：text = 整个标准输出；json = 标准输出是 JSON，取 outputField 指定的那一项。 */
  output: 'text' | 'json';
  /** output=json 时必填：答案所在的字段，多级用点号（如 result.text）。 */
  outputField?: string;
  /** 单次最长等待；不填用统一时限（与墨坊调用一致）。 */
  timeoutMs?: number;
}

/** 三个可替换的步骤各自由谁来做的默认安排：'mofang' = 内置，否则是某个外部 agent 的 id。 */
export type AgentRoutes = Record<AgentStep, string>;

export const DEFAULT_AGENT_ROUTES: AgentRoutes = { analyze: 'mofang', verify: 'mofang', source: 'mofang' };
export const MOFANG_ID = 'mofang';
/** 外部 agent 一次请求的默认时限：与墨坊调用的默认时限一致（150 秒）——换谁来做事，等的时间一样。 */
export const DEFAULT_AGENT_TIMEOUT_MS = 150_000;

/** 交给 agent 的一次请求：做哪一步、用哪个技能、消息列表。 */
export interface AgentRunInput {
  step: AgentStep;
  skill: { id: string; version: string };
  messages: Array<{ role: 'system' | 'user' | 'assistant'; content: string }>;
  temperature?: number;
}

export interface AgentRunResult {
  content: string;
  model?: string;
}

export const AGENT_METHOD_LABEL: Record<AgentMethod, string> = {
  mcp: '按家族规范提供 MCP 服务',
  command: '一次性问答命令行',
  pull: '领活',
  hub: '经墨枢派发',
};

export const AGENT_STEP_LABEL: Record<AgentStep, string> = {
  analyze: '甄别',
  verify: '联网验证',
  source: '取正文',
};

/** 调用方可以直接用的一次运行参数。 */
export interface AgentRunOptions {
  env: NodeJS.ProcessEnv;
  signal?: AbortSignal;
  timeoutMs?: number;
  /** 替换真实的运行方式（单元测试注入用）；生产不传。 */
  runner?: AgentRunner;
}

/** 一个外部 agent 的实际运行方式：拿到档案和请求，交回答案；做不了就抛错（原因写清楚）。 */
export type AgentRunner = (agent: AgentProfile, input: AgentRunInput, options: { env: NodeJS.ProcessEnv; signal?: AbortSignal; timeoutMs: number }) => Promise<AgentRunResult>;
