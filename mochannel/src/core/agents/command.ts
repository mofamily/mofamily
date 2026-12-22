// 外部 agent 的接入方式②：一次性问答命令行。墨渠启动对方的命令行，把问题送进去（标准输入或参数），
// 把回答读出来（整段标准输出，或输出是 JSON 时取其中一项），进程退出即结束——不留后台连接、不进入对方的交互界面。
// 这类命令行大多不能单独指定系统提示词，所以技能说明和要处理的内容合并成一段文字送去。
// 每次运行在一个空的临时目录里进行，不占用墨渠或用户项目的目录。

import { readFileSync } from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { runProcess } from '../tools.ts';
import type { AgentProfile, AgentRunInput, AgentRunOptions, AgentRunResult, CommandAgentConfig } from './types.ts';

const OUTPUT_LIMIT = 2_000_000;

function errorOf(agent: AgentProfile, reason: string): Error {
  return new Error(`外部 agent「${agent.name}」没有回应（${reason}）`);
}

/** 把消息列表排成一段文字：技能说明在前，要处理的内容在后；有多轮往来时逐条标明是谁说的。 */
export function renderPrompt(messages: AgentRunInput['messages']): string {
  const system = messages.filter(message => message.role === 'system').map(message => message.content.trim()).filter(Boolean);
  const turns = messages.filter(message => message.role !== 'system');
  const body = turns.length <= 1
    ? turns.map(message => message.content).join('\n')
    : turns.map((message, index) => `【${index + 1} · ${message.role === 'user' ? '用户' : '你上一步的回答'}】\n${message.content.trim()}`).join('\n\n');
  return [system.join('\n\n'), body].filter(Boolean).join('\n\n');
}

/** 填参数：有 {prompt} 占位就替换它；没有就把问题追加为最后一个参数。 */
export function fillArgs(args: string[], prompt: string): string[] {
  if (args.some(arg => arg.includes('{prompt}'))) return args.map(arg => arg.split('{prompt}').join(prompt));
  return [...args, prompt];
}

/** 按「a.b.c」取出嵌套字段。 */
function pickField(value: unknown, field: string): unknown {
  let current = value;
  for (const key of field.split('.')) {
    if (current === null || typeof current !== 'object') return undefined;
    current = (current as Record<string, unknown>)[key];
  }
  return current;
}

/** 读回答：整段输出，或输出是 JSON 时取指定的一项。 */
export function readOutput(agent: AgentProfile, config: CommandAgentConfig, stdout: string): string {
  const trimmed = stdout.trim();
  if (config.output === 'text') {
    if (!trimmed) throw errorOf(agent, '命令执行完了，但标准输出里没有任何内容');
    return trimmed.slice(0, OUTPUT_LIMIT);
  }
  let parsed: unknown;
  try { parsed = JSON.parse(trimmed); } catch { throw errorOf(agent, `标准输出不是一份 JSON（设置里要求从 JSON 里取回答）：${trimmed.slice(0, 200) || '输出为空'}`); }
  const picked = pickField(parsed, config.outputField ?? '');
  if (typeof picked !== 'string' || !picked.trim()) throw errorOf(agent, `输出是 JSON，但其中「${config.outputField || '（未指定字段）'}」不是一段文字：${trimmed.slice(0, 200)}`);
  return picked.trim().slice(0, OUTPUT_LIMIT);
}

/** 把运行中的各种失败说成「什么原因」；用户停止照原样抛出，由管线按「被停止」收尾。 */
function describeRunError(message: string): string {
  if (/任务已停止/.test(message)) return message;
  if (/工具执行超时（(.+?)）/.test(message)) return `在限定时间内没有返回（${RegExp.$1}）`;
  if (message.startsWith('无法启动')) {
    const detail = message.replace(/^无法启动\s+\S+\s*：/, '').replace(/[（(]请先执行 npm run tools:runtime[^)）]*[)）]\s*$/, '');
    return `启动命令失败：${detail}`;
  }
  const exit = /^(?:.+?)\s+退出码\s+(-?\d+)：([\s\S]*)$/.exec(message);
  if (exit) return `退出码 ${exit[1]}：${exit[2].trim() || '错误输出里没有内容'}`;
  return message;
}

/** 运行一次：启动命令行 → 送问题 → 读回答。 */
export async function runCommandAgent(agent: AgentProfile, input: AgentRunInput, options: AgentRunOptions): Promise<AgentRunResult> {
  const config = agent.config as unknown as CommandAgentConfig;
  const prompt = renderPrompt(input.messages);
  let cwd: string | null = null;
  try {
    try { cwd = await fs.mkdtemp(path.join(os.tmpdir(), 'mochannel-agent-')); } catch { cwd = null; }
    const args = config.promptVia === 'arg' ? fillArgs(config.args ?? [], prompt) : [...(config.args ?? [])];
    const stdout = await runProcess(config.command, args, {
      env: options.env,
      signal: options.signal,
      timeoutMs: options.timeoutMs,
      ...(config.promptVia === 'stdin' ? { stdin: prompt } : {}),
      ...(cwd ? { cwd } : {}),
      launchHint: '请到设置里改成能直接启动的命令：可执行文件的名字或完整路径',
    });
    return { content: readOutput(agent, config, stdout), model: agent.name };
  } catch (error) {
    const message = (error as Error).message ?? String(error);
    if (/任务已停止/.test(message)) throw error;
    throw errorOf(agent, describeRunError(message));
  } finally {
    if (cwd) await fs.rm(cwd, { recursive: true, force: true, maxRetries: 2 }).catch(() => {});
  }
}

/** 设置页「从预设添加」的候选。qodercli 是可执行文件；DSH 在 Windows 上是脚本垫片，不能直接启动，
 *  填preset 时现查它真正的脚本入口。 */
export interface CommandPreset {
  id: string;
  name: string;
  /** 本机暂时用不了这个预设时说明原因（为空表示可以添加）。 */
  unavailable: string;
  /** 接入后要先知道的事。 */
  note: string;
  config: CommandAgentConfig;
}

/** 从 PATH 上的 dsh 垫片里找出它真正执行的脚本（node_modules\…\bin.js）；找不到返回 null。 */
export function dshEntryPath(env: NodeJS.ProcessEnv = process.env): string | null {
  const pathKey = Object.keys(env).find(key => key.toLowerCase() === 'path') ?? 'PATH';
  const dirs = (env[pathKey] ?? '').split(path.delimiter).filter(Boolean);
  for (const dir of dirs) {
    for (const name of ['dsh.cmd', 'dsh', 'dsh.ps1']) {
      const file = path.join(dir, name);
      let text: string;
      try { text = readFileSync(file, 'utf8'); } catch { continue; }
      const match = /node_modules[\\\/][^"%\r\n|]*?\.(?:js|mjs|cjs)/.exec(text);
      if (match) return path.join(dir, match[0]);
    }
  }
  return null;
}

export function commandPresets(env: NodeJS.ProcessEnv = process.env): CommandPreset[] {
  const dshEntry = process.platform === 'win32' ? dshEntryPath(env) : 'dsh';
  const windows = process.platform === 'win32';
  return [
    {
      id: 'qodercli',
      name: 'Qoder 命令行',
      unavailable: '',
      note: '需要先在本机登录（运行 qodercli login）。关掉工具、不留会话的写法按它的帮助信息填写，真实环境里还没有跑通过，接入后请先点「测试」。',
      config: { command: windows ? 'qodercli.exe' : 'qodercli', args: ['-p', '--tools', '', '--no-session-persistence', '--output-format', 'text'], promptVia: 'stdin', output: 'text' },
    },
    {
      id: 'dsh',
      name: 'DSH',
      unavailable: dshEntry ? '' : '没有在 PATH 里找到 DSH 的启动脚本（dsh）',
      note: '一次性问答模式读不到网页模式里配置的模型账号，需要先给一次性问答模式配好可用的模型；它每运行一次都会在自己的目录里留一份会话记录。',
      config: { command: 'node', args: dshEntry ? [dshEntry, 'headless', '-'] : ['headless', '-'], promptVia: 'stdin', output: 'text' },
    },
  ];
}
