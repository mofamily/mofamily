// 外部 agent 接入（《外部Agent接入方案》）的隔离测试：不联网、不写真实数据目录；
// 外部 agent 用本地子进程（假 MCP 服务 / 假命令行）代替，环境变量全部通过参数传给子进程。
import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ChannelStore } from '../src/core/store.ts';
import { createPipeline } from '../src/core/pipeline.ts';
import { describeFailure } from '../src/core/failure.ts';
import { candidatesFor, normalizeRoutes, pickAgent, runAgent, testAgent, AgentStepError, validateAgentProfile, DEFAULT_AGENT_TIMEOUT_MS } from '../src/core/agents/router.ts';
import { probeMcpAgent, closeAllAgentConnections } from '../src/core/agents/mcp.ts';
import { commandPresets, dshEntryPath, fillArgs, readOutput, renderPrompt } from '../src/core/agents/command.ts';
import { DEFAULT_AGENT_ROUTES, type AgentProfile } from '../src/core/agents/types.ts';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SERVER = path.join(HERE, 'support', 'fake-agent-server.mjs');
const CLI = path.join(HERE, 'support', 'fake-agent-cli.mjs');
const RUN_TIMEOUT = 20_000;

function profile(id: string, patch: Partial<AgentProfile> = {}): AgentProfile {
  return {
    id, name: `测试 agent ${id}`, method: 'mcp', enabled: true, steps: ['analyze'], config: { command: 'node', args: [SERVER] },
    lastTest: null, createdAt: '2026-12-20T00:00:00.000Z', updatedAt: '2026-12-20T00:00:00.000Z', ...patch,
  };
}

function cliProfile(id: string, mode: string, patch: Partial<AgentProfile> = {}): AgentProfile {
  return profile(id, { method: 'command', config: { command: 'node', args: [CLI, mode], promptVia: 'stdin', output: 'text' }, ...patch });
}

/** 跑外部 agent 用的环境：只带 PATH、系统目录这些启动必需的变量，再加测试指定的变量。 */
function childEnv(extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  const keep: NodeJS.ProcessEnv = {};
  for (const key of ['path', 'Path', 'PATH', 'SystemRoot', 'SYSTEMROOT', 'TEMP', 'TMP', 'HOME']) if (process.env[key] !== undefined) keep[key] = process.env[key];
  return { ...keep, ...extra };
}

async function tempDir(t: TestContext, prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  return dir;
}

async function doc(dir: string): Promise<string> {
  const file = path.join(dir, 'note.md');
  await fs.writeFile(file, '# 示例\n\nzvec 支持向量检索\n', 'utf8');
  return file;
}

const ANALYZE_INPUT = { step: 'analyze' as const, skill: { id: 'mochannel.screen', version: '1.0.0' }, messages: [{ role: 'system' as const, content: '甄别要求' }, { role: 'user' as const, content: '【段落#1】zvec 支持向量检索' }] };

async function fixture(t: TestContext) {
  const dir = await tempDir(t, 'mochannel-agents-');
  const store = await ChannelStore.open(path.join(dir, 'channel.db'));
  // 墨坊未运行的环境：registry 分片指向一个不存在的目录，三步只能靠外部 agent。
  const env = childEnv({ APPDATA: path.join(dir, 'nowhere'), USERPROFILE: dir, LOCALAPPDATA: dir, MOCHANNEL_DATA_DIR: dir });
  let agents: AgentProfile[] = [];
  let routes = { ...DEFAULT_AGENT_ROUTES };
  const pipeline = createPipeline(store, {}, { getAgents: () => ({ agents, routes }) });
  t.after(() => { closeAllAgentConnections(); store.close(); });
  return { dir, store, env, pipeline, setAgents: (list: AgentProfile[], next = { ...DEFAULT_AGENT_ROUTES }) => { agents = list; routes = next; } };
}

// ── 档案校验 ──

test('档案校验：合法的 MCP / 命令行档案照收，字段整理干净', () => {
  const mcp = validateAgentProfile({ id: ' qoder ', name: ' Qoder ', method: 'mcp', enabled: true, steps: ['analyze', 'analyze', 'verify'], config: { command: ' node ', args: ['a.js'] } });
  assert.equal(mcp.id, 'qoder');
  assert.equal(mcp.name, 'Qoder');
  assert.deepEqual(mcp.steps, ['analyze', 'verify']);
  assert.deepEqual(mcp.config, { command: 'node', args: ['a.js'] });
  assert.equal(mcp.enabled, true);
  const cli = validateAgentProfile({ id: 'dsh', name: 'DSH', method: 'command', enabled: false, steps: ['source'], config: { command: 'node', promptVia: 'arg', output: 'json', outputField: 'result.text', timeoutMs: 20_000 } });
  assert.equal(cli.enabled, false);
  assert.equal((cli.config as { timeoutMs: number }).timeoutMs, 20_000);
  assert.match(cli.createdAt, /^\d{4}-\d{2}-\d{2}T/);
});

test('档案校验：不合法的档案给出一句能照着改的说明', () => {
  const base = { id: 'x', name: 'x', method: 'mcp', enabled: true, steps: ['analyze'], config: { command: 'node' } };
  const reject = (patch: Record<string, unknown>) => assert.throws(() => validateAgentProfile({ ...base, ...patch }), Error);
  assert.throws(() => validateAgentProfile({ ...base, id: 'mofang' }), /保留的标识/);
  assert.throws(() => validateAgentProfile({ ...base, id: '有 空格' }), /标识/);
  assert.throws(() => validateAgentProfile({ ...base, name: '  ' }), /名称/);
  assert.throws(() => validateAgentProfile({ ...base, steps: [] }), /至少选一步/);
  assert.throws(() => validateAgentProfile({ ...base, steps: ['refine'] }), /步骤/);
  assert.throws(() => validateAgentProfile({ ...base, method: 'hub' }), /还没有接通/);
  assert.throws(() => validateAgentProfile({ ...base, config: {} }), /启动命令/);
  assert.throws(() => validateAgentProfile({ ...base, config: { command: 'node & calc' } }), /不经 shell/);
  assert.throws(() => validateAgentProfile({ ...base, config: { command: 'node', args: [1] } }), /参数/);
  reject({ method: 'pull' });
  const cliBase = { ...base, method: 'command', config: { command: 'cli', promptVia: 'stdin', output: 'text' } };
  assert.throws(() => validateAgentProfile({ ...cliBase, config: { command: 'cli', output: 'text' } }), /怎么送进去/);
  assert.throws(() => validateAgentProfile({ ...cliBase, config: { command: 'cli', promptVia: 'stdin' } }), /怎么读/);
  assert.throws(() => validateAgentProfile({ ...cliBase, config: { command: 'cli', promptVia: 'stdin', output: 'json' } }), /字段/);
  assert.throws(() => validateAgentProfile({ ...cliBase, config: { command: 'cli', promptVia: 'stdin', output: 'text', timeoutMs: 1000 } }), /5 秒到 30 分钟/);
  assert.throws(() => validateAgentProfile({ ...cliBase, config: { command: 'cli', promptVia: 'shell', output: 'text' } }), /怎么送进去/);
});

// ── 路由 ──

test('路由：默认三步都是墨坊；安排指向的 agent 可用时交给它', () => {
  const agents = [profile('a', { steps: ['analyze'] }), profile('b', { enabled: false, steps: ['analyze'] }), profile('c', { steps: ['source'] })];
  assert.deepEqual(pickAgent({ agents, routes: { ...DEFAULT_AGENT_ROUTES } }, 'analyze'), { kind: 'mofang' });
  const picked = pickAgent({ agents, routes: { analyze: 'a', verify: 'mofang', source: 'mofang' } }, 'analyze');
  assert.equal(picked.kind, 'agent');
  assert.equal((picked as { agent: AgentProfile }).agent.id, 'a');
  assert.deepEqual(candidatesFor({ agents, routes: { ...DEFAULT_AGENT_ROUTES } }, 'analyze'), ['mofang', 'a']);
  assert.deepEqual(candidatesFor({ agents, routes: { ...DEFAULT_AGENT_ROUTES } }, 'source'), ['mofang', 'c']);
  assert.deepEqual(candidatesFor({ agents, routes: { ...DEFAULT_AGENT_ROUTES } }, 'verify'), ['mofang']);
});

test('路由：默认安排失效（agent 已删除、停用、做不了这一步）时退回墨坊并说明原因', () => {
  const agents = [profile('b', { enabled: false, steps: ['analyze'] }), profile('c', { steps: ['source'] })];
  for (const [id, step, reason] of [['gone', 'analyze', '不存在'], ['b', 'analyze', '停用'], ['c', 'analyze', '不能做']] as const) {
    const picked = pickAgent({ agents, routes: { analyze: 'mofang', verify: 'mofang', source: 'mofang', [step]: id } }, step);
    assert.equal(picked.kind, 'mofang');
    assert.match((picked as { note: string }).note, new RegExp(reason));
  }
  // 设置文件里读出的安排在这里就整理成合法的：用不了的那一格是墨坊。
  assert.deepEqual(normalizeRoutes({ analyze: 'c', verify: 'b', source: 'c' }, agents), { analyze: 'mofang', verify: 'mofang', source: 'c' });
  assert.deepEqual(normalizeRoutes(null, agents), DEFAULT_AGENT_ROUTES);
});

test('路由：用户点名的 agent 用不了时直接报错，不悄悄换成别人', () => {
  const agents = [profile('a', { steps: ['analyze'] }), profile('b', { enabled: false })];
  const catalog = { agents, routes: { ...DEFAULT_AGENT_ROUTES } };
  assert.throws(() => pickAgent(catalog, 'analyze', 'gone'), /指定的外部 agent「gone」它已经不存在了，不能让它做「甄别」/);
  assert.throws(() => pickAgent(catalog, 'analyze', 'b'), /「测试 agent b」它已停用/);
  assert.throws(() => pickAgent(catalog, 'verify', 'a'), /不能做「联网验证」这一步/);
  assert.deepEqual(pickAgent(catalog, 'analyze', 'mofang'), { kind: 'mofang' });
  assert.deepEqual(pickAgent(catalog, 'analyze', ''), { kind: 'mofang' });
});

// ── 方式①：MCP ──

test('MCP 方式：启动对方 → 列工具 → 读能力 → 用 mofamily_agent_run 把问题交过去、把回答拿回来', { timeout: RUN_TIMEOUT }, async () => {
  const agent = profile('mcp-ok');
  const result = await runAgent(agent, ANALYZE_INPUT, { env: childEnv({ FAKE_AGENT_MODE: 'ok' }), timeoutMs: 10_000 });
  assert.equal(result.model, 'fake-model');
  assert.equal(JSON.parse(result.content).verdict, 'useful');
  assert.equal(JSON.parse(result.content).points[0].anchor, '段落#1');
  const probe = await probeMcpAgent(agent, { env: childEnv({ FAKE_AGENT_MODE: 'ok' }) });
  assert.equal(probe.info.name, '假 agent');
  assert.deepEqual(probe.tools, ['mofamily_agent_info', 'mofamily_agent_run']);
  // 回答放在 structuredContent 里也认。
  const structured = await runAgent(agent, ANALYZE_INPUT, { env: childEnv({ FAKE_AGENT_MODE: 'structured' }), timeoutMs: 10_000 });
  assert.equal(JSON.parse(structured.content).reason, '假 agent 判为有用');
  closeAllAgentConnections();
});

test('MCP 方式：对方没有 mofamily_agent_run 时，报出它实际提供的工具', { timeout: RUN_TIMEOUT }, async () => {
  await assert.rejects(
    runAgent(profile('mcp-norun'), ANALYZE_INPUT, { env: childEnv({ FAKE_AGENT_MODE: 'no-run-tool' }), timeoutMs: 10_000 }),
    (error: unknown) => error instanceof AgentStepError && /没有提供 mofamily_agent_run/.test(error.message) && /它实际提供的工具：chat/.test(error.message),
  );
});

test('MCP 方式：对方报错、回答为空、不说协议、握手后退出——都如实说成是谁、什么原因', { timeout: RUN_TIMEOUT }, async () => {
  const cases: Array<[string, RegExp]> = [
    ['is-error', /它报告自己做不了：这台机器上没有可用的模型账号/],
    ['empty', /没有回答正文/],
    ['garbage', /在限定时间内没有返回（\d+ 秒，等的是 initialize）|进程已经退出/],
    ['exit', /进程已经退出（退出码 3）/],
  ];
  for (const [mode, pattern] of cases) {
    await assert.rejects(
      runAgent(profile(`mcp-${mode}`), ANALYZE_INPUT, { env: childEnv({ FAKE_AGENT_MODE: mode }), timeoutMs: 4000 }),
      (error: unknown) => error instanceof AgentStepError && error.agentId === `mcp-${mode}` && error.step === 'analyze' && pattern.test(error.message),
      mode,
    );
  }
  // 启动不了（命令不存在）：给出能照着改的指引。
  await assert.rejects(
    runAgent(profile('mcp-nope', { config: { command: 'definitely-not-a-command-xyz', args: [] } }), ANALYZE_INPUT, { env: childEnv(), timeoutMs: 4000 }),
    (error: unknown) => error instanceof AgentStepError && /启动命令失败/.test(error.message) && /node 加脚本路径/.test(error.message),
  );
});

test('MCP 方式：等到时限没回就算超时；用户停止按「被停止」处理', { timeout: RUN_TIMEOUT }, async () => {
  await assert.rejects(
    runAgent(profile('mcp-hang'), ANALYZE_INPUT, { env: childEnv({ FAKE_AGENT_MODE: 'hang' }), timeoutMs: 1500 }),
    (error: unknown) => error instanceof AgentStepError && error.kind === 'timeout' && /在限定时间内没有返回/.test(error.message),
  );
  const controller = new AbortController();
  const pending = runAgent(profile('mcp-abort'), ANALYZE_INPUT, { env: childEnv({ FAKE_AGENT_MODE: 'hang' }), timeoutMs: 10_000, signal: controller.signal });
  setTimeout(() => controller.abort(), 400);
  await assert.rejects(pending, /任务已停止/);
});

// ── 方式②：一次性问答命令行 ──

test('命令行方式：问题从标准输入送进去，回答从标准输出读出来', { timeout: RUN_TIMEOUT }, async () => {
  const result = await runAgent(cliProfile('cli-echo', 'echo'), ANALYZE_INPUT, { env: childEnv(), timeoutMs: 10_000 });
  assert.equal(result.content, `回答：${renderPrompt(ANALYZE_INPUT.messages)}`);
  assert.equal(result.model, '测试 agent cli-echo');
  // 输出是 JSON：取指定的字段。
  const json = await runAgent(cliProfile('cli-json', 'json', { config: { command: 'node', args: [CLI, 'json'], promptVia: 'stdin', output: 'json', outputField: 'result.text' } }), ANALYZE_INPUT, { env: childEnv(), timeoutMs: 10_000 });
  assert.match(json.content, /^回答：甄别要求/);
  // 问题填进参数（有 {prompt} 就替换它，没有就追加为最后一个参数）。
  assert.deepEqual(fillArgs(['a', '{prompt}', 'b'], 'Q'), ['a', 'Q', 'b']);
  assert.deepEqual(fillArgs(['a'], 'Q'), ['a', 'Q']);
});

test('命令行方式：报出退出码与错误输出；没有输出、JSON 里没有要的字段、超时都如实说明', { timeout: RUN_TIMEOUT }, async () => {
  await assert.rejects(runAgent(cliProfile('cli-fail', 'fail'), ANALYZE_INPUT, { env: childEnv(), timeoutMs: 10_000 }), /退出码 2：MISSING_CREDENTIAL/);
  await assert.rejects(runAgent(cliProfile('cli-empty', 'empty'), ANALYZE_INPUT, { env: childEnv(), timeoutMs: 10_000 }), /标准输出里没有任何内容/);
  const wrongField = cliProfile('cli-field', 'json', { config: { command: 'node', args: [CLI, 'json'], promptVia: 'stdin', output: 'json', outputField: 'a.b' } });
  await assert.rejects(runAgent(wrongField, ANALYZE_INPUT, { env: childEnv(), timeoutMs: 10_000 }), /「a\.b」不是一段文字/);
  await assert.rejects(runAgent(cliProfile('cli-hang', 'hang'), ANALYZE_INPUT, { env: childEnv(), timeoutMs: 1500 }), /在限定时间内没有返回（2 秒）/);
  const notJson = cliProfile('cli-notjson', 'echo', { config: { command: 'node', args: [CLI, 'echo'], promptVia: 'stdin', output: 'json', outputField: 'x' } });
  await assert.rejects(runAgent(notJson, ANALYZE_INPUT, { env: childEnv(), timeoutMs: 10_000 }), /标准输出不是一份 JSON/);
  assert.throws(() => readOutput(cliProfile('c', 'echo'), { command: 'node', promptVia: 'stdin', output: 'json', outputField: '' }, '{"a":1}'), /未指定字段/);
});

test('命令行方式：问题的排法——技能说明在前、内容在后，多轮往来逐条标明', () => {
  assert.equal(renderPrompt([{ role: 'system', content: '要求' }, { role: 'user', content: '内容' }]), '要求\n\n内容');
  assert.equal(renderPrompt([{ role: 'system', content: '一' }, { role: 'system', content: '二' }, { role: 'user', content: '问' }, { role: 'assistant', content: '答' }, { role: 'user', content: '再问' }]), '一\n\n二\n\n【1 · 用户】\n问\n\n【2 · 你上一步的回答】\n答\n\n【3 · 用户】\n再问');
});

test('命令行预设：DSH 在 Windows 上是脚本垫片，预设里填它真正的脚本入口；找不到时如实说明', { skip: process.platform !== 'win32' }, async t => {
  const dir = await tempDir(t, 'mochannel-dsh-');
  // PATH 上只有一个空目录：找不到。
  const only = (folder: string): NodeJS.ProcessEnv => ({ PATH: folder, SystemRoot: process.env.SystemRoot });
  assert.equal(dshEntryPath(only(dir)), null, 'PATH 上没有 dsh 时找不到');
  await fs.writeFile(path.join(dir, process.platform === 'win32' ? 'dsh.cmd' : 'dsh'), '@ECHO off\r\n"%_prog%"  "%dp0%\\node_modules\\@deepseek-ai\\dsh\\lib\\bin.js" %*\r\n', 'utf8');
  const env = only(dir);
  const entry = dshEntryPath(env);
  assert.equal(entry, path.join(dir, 'node_modules', '@deepseek-ai', 'dsh', 'lib', 'bin.js'));
  const presets = commandPresets(env);
  assert.deepEqual(presets.map(item => item.id), ['qodercli', 'dsh']);
  assert.equal(presets[1].unavailable, '');
  assert.deepEqual((presets[1].config as { args: string[] }).args, [entry, 'headless', '-']);
  const without = commandPresets(childEnv());
  assert.equal(without[0].config.promptVia, 'stdin');
  assert.match(without[0].note, /qodercli login/);
});

// ── 测试、分发、失败翻译 ──

test('「测试」：真的调用一次——成功时记下对方报的名字与试问的回答，失败时记下原因', async () => {
  const ok = await testAgent(profile('t-ok'), { env: childEnv({ FAKE_AGENT_MODE: 'ok' }) });
  assert.equal(ok.ok, true);
  assert.match(ok.message, /握手成功：假 agent 0\.0\.1，对方声明能做 analyze、verify；试问一句用时 \d+ 秒，回答：「/);
  const bad = await testAgent(profile('t-bad'), { env: childEnv({ FAKE_AGENT_MODE: 'no-run-tool' }) });
  assert.equal(bad.ok, false);
  assert.match(bad.message, /没有提供 mofamily_agent_run/);
  assert.doesNotMatch(bad.message, /没有回应（/);
  const injected = await testAgent(cliProfile('t-cli', 'echo'), { env: childEnv(), runner: async () => ({ content: '收到' }) });
  assert.equal(injected.ok, true);
  assert.match(injected.message, /回答：「收到」/);
  const failed = await testAgent(cliProfile('t-cli2', 'echo'), { env: childEnv(), runner: async () => { throw new Error('没有账号'); } });
  assert.equal(failed.ok, false);
  assert.equal(failed.message, '没有账号');
  closeAllAgentConnections();
});

test('分发：领活、经墨枢派发还没有接通；命令行档案可以单独设置时限', { timeout: RUN_TIMEOUT }, async () => {
  await assert.rejects(runAgent(profile('hub', { method: 'hub' as AgentProfile['method'] }), ANALYZE_INPUT, { env: childEnv(), timeoutMs: 1000 }), /这种接入方式还没有接通/);
  let given = 0;
  await runAgent(cliProfile('slow', 'echo', { config: { command: 'node', promptVia: 'stdin', output: 'text', timeoutMs: 12_345 } }), ANALYZE_INPUT, {
    env: childEnv(), timeoutMs: DEFAULT_AGENT_TIMEOUT_MS, runner: async (_agent, _input, options) => { given = options.timeoutMs; return { content: 'ok' }; },
  });
  assert.equal(given, 12_345);
  await runAgent(profile('plain'), ANALYZE_INPUT, { env: childEnv(), timeoutMs: 5000, runner: async (_agent, _input, options) => { given = options.timeoutMs; return { content: 'ok' }; } });
  assert.equal(given, 5000);
});

test('失败翻译：外部 agent 的失败写明是谁，并指出可以重新调用或换一个', () => {
  const timeout = describeFailure('外部 agent「Qoder 命令行」没有回应（在限定时间内没有返回（150 秒，等的是 tools/call））');
  assert.equal(timeout.code, 'E-AGENT-TIMEOUT');
  assert.equal(timeout.summary, '「Qoder 命令行」在限定时间内没有返回——它太慢或卡住了（与来源网站无关）。');
  assert.match(timeout.advice, /重新调用「Qoder 命令行」，或换一个 agent 重试/);
  assert.match(timeout.advice, /换一个 agent 重试/);
  const error = describeFailure('外部 agent「DSH」没有回应（退出码 1：MISSING_CREDENTIAL: llm-deepseek: no API key for provider route "deepseek-official"）');
  assert.equal(error.code, 'E-AGENT-ERROR');
  assert.equal(error.summary, '「DSH」没有完成这次处理。');
  const source = describeFailure('外部 agent「DSH」没有完成取正文（来源获取 agent 未能完成：…）；常规方法也没有取到正文：页面只取到 12 字的界面文字');
  assert.equal(source.code, 'E-AGENT-SOURCE');
  assert.match(source.advice, /改回墨坊/);
  const unavailable = describeFailure('指定的外部 agent「gone」它已经不存在了，不能让它做「甄别」');
  assert.equal(unavailable.code, 'E-AGENT-UNAVAILABLE');
  assert.match(unavailable.summary, /「gone」现在用不了/);
  // 墨坊的三条规则原样保留。
  assert.equal(describeFailure('墨坊没有回应（registry 中没有 mofang 的活跃端点（对方可能未运行））').code, 'E-MOFANG-OFFLINE');
});

// ── 管线 ──

test('管线：甄别这一步默认安排给外部 agent 时，墨坊没运行也能得出结论；调用记录写明是哪个 agent', { timeout: RUN_TIMEOUT }, async t => {
  const { dir, store, env, pipeline, setAgents } = await fixture(t);
  setAgents([profile('mcp-ok')], { analyze: 'mcp-ok', verify: 'mofang', source: 'mofang' });
  const { taskId } = await pipeline.run(await doc(dir), { ...env, FAKE_AGENT_MODE: 'ok' });
  await waitForStatus(store, taskId, ['gating', 'failed']);
  const task = store.task(taskId)!;
  assert.equal(task.status, 'gating', task.detail ?? '');
  assert.equal(task.verdict, 'useful');
  assert.equal(task.model, 'fake-model');
  const calls = store.callsOf(taskId);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].target, 'mcp-ok');
  assert.equal(calls[0].path, 'mcp:mcp-ok');
  assert.equal(calls[0].ok, true);
  assert.equal(calls[0].skill, 'mochannel.screen@1.0.0');
});

test('管线：外部 agent 没回应时任务如实失败，写明是哪个 agent；不自动重试、不自动换墨坊', { timeout: RUN_TIMEOUT }, async t => {
  const { dir, store, env, pipeline, setAgents } = await fixture(t);
  const agent = profile('dsh', { name: 'DSH' });
  setAgents([agent], { analyze: 'dsh', verify: 'mofang', source: 'mofang' });
  const { taskId } = await pipeline.run(await doc(dir), { ...env, FAKE_AGENT_MODE: 'is-error' });
  await waitForStatus(store, taskId, ['gating', 'failed']);
  const task = store.task(taskId)!;
  assert.equal(task.status, 'failed');
  assert.match(task.detail ?? '', /「DSH」没有完成这次处理/);
  assert.match(task.detail ?? '', /重新调用「DSH」，或换一个 agent 重试/);
  assert.equal(task.fail_step, 'analyze');
  assert.equal(task.fail_agent, 'dsh');
  // 只调用了一次：没有自动重试，也没有换墨坊再试。
  const calls = store.callsOf(taskId);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].target, 'dsh');
  assert.equal(calls[0].ok, false);
  assert.match(calls[0].error ?? '', /它报告自己做不了/);
  const ops = store.listOps(20).map(op => op.text);
  assert.ok(ops.some(text => /任务失败：「DSH」没有完成这次处理/.test(text)));
});

test('管线：失败后由用户决定——「重新调用它」或「换一个」；点名用不了的 agent 会被拒绝', { timeout: RUN_TIMEOUT }, async t => {
  const { dir, store, env, pipeline, setAgents } = await fixture(t);
  const agents = [profile('dsh', { name: 'DSH' }), profile('ok', { name: '好的 agent' })];
  setAgents(agents, { analyze: 'dsh', verify: 'mofang', source: 'mofang' });
  const { taskId } = await pipeline.run(await doc(dir), { ...env, FAKE_AGENT_MODE: 'is-error' });
  await waitForStatus(store, taskId, ['gating', 'failed']);
  assert.equal(store.task(taskId)!.fail_agent, 'dsh');
  // 换一个：这一次点名让「好的 agent」重判。
  const switched = await pipeline.reanalyze(taskId, { ...env, FAKE_AGENT_MODE: 'ok' }, 'ok');
  assert.equal(switched.ok, true, switched.error);
  await waitForStatus(store, taskId, ['gating']);
  // 结论落库与「重新甄别中」标记的解除之间有一小段间隙（界面上是在收到决策门通知后才出现按钮），这里等它收尾。
  await new Promise(resolve => setTimeout(resolve, 200));
  assert.equal(store.task(taskId)!.status, 'gating');
  assert.equal(store.task(taskId)!.fail_agent, null, '得出结论后清掉失败记录');
  const targets = store.callsOf(taskId).map(call => call.target);
  assert.deepEqual(targets, ['dsh', 'ok']);
  assert.ok(store.listOps(20).some(op => /用户要求重新甄别（这一次由好的 agent处理）/.test(op.text)));
  // 重新调用它：同一个 agent 再来一次（点名 dsh）。
  const again = await pipeline.reanalyze(taskId, { ...env, FAKE_AGENT_MODE: 'ok' }, 'dsh');
  assert.equal(again.ok, true, again.error);
  await waitForStatus(store, taskId, ['gating']);
  assert.deepEqual(store.callsOf(taskId).map(call => call.target), ['dsh', 'ok', 'dsh']);
  // 点名一个不存在的 agent：拒绝并说明原因，任务不动。
  const refused = await pipeline.reanalyze(taskId, env, 'ghost');
  assert.equal(refused.ok, false);
  assert.match(refused.error ?? '', /指定的外部 agent「ghost」它已经不存在了/);
  assert.equal(store.task(taskId)!.status, 'gating');
});

test('管线：默认安排失效时退回墨坊并留一条操作记录；墨坊也没运行则按墨坊未运行如实失败', { timeout: RUN_TIMEOUT }, async t => {
  const { dir, store, env, pipeline, setAgents } = await fixture(t);
  // 安排指向的 agent 做不了甄别。
  setAgents([profile('src', { steps: ['source'] })], { analyze: 'src', verify: 'mofang', source: 'mofang' });
  const { taskId } = await pipeline.run(await doc(dir), env);
  await waitForStatus(store, taskId, ['gating', 'failed']);
  assert.equal(store.task(taskId)!.status, 'failed');
  assert.match(store.task(taskId)!.detail ?? '', /墨坊未运行/);
  assert.equal(store.task(taskId)!.fail_agent, null);
  assert.ok(store.listOps(20).some(op => op.kind === 'agent' && /默认安排指向的外部 agent「测试 agent src」它不能做「甄别」这一步，这一步由墨坊处理/.test(op.text)));
  assert.deepEqual(store.callsOf(taskId).map(call => call.target), ['mofang']);
});

test('数据层：旧表 agent_mcp_servers 的行迁进 agents 表（接入方式 = MCP，旧表保留）；任务记下失败在哪一步、交给谁', async t => {
  const dir = await tempDir(t, 'mochannel-legacy-');
  const file = path.join(dir, 'channel.db');
  const first = await ChannelStore.open(file);
  const raw = (store: ChannelStore) => (store as unknown as { db: { exec(sql: string, params?: unknown[]): Array<{ values: unknown[][] }> } }).db;
  raw(first).exec("INSERT INTO agent_mcp_servers (id, name, command, args, enabled) VALUES ('workbuddy', 'WorkBuddy', 'node', 'a.js, --mcp', 1)");
  await first.persist();
  first.close();
  const second = await ChannelStore.open(file);
  t.after(() => second.close());
  const agents = second.agents();
  assert.equal(agents.length, 1);
  assert.equal(agents[0].method, 'mcp');
  assert.equal(agents[0].enabled, true);
  assert.deepEqual(agents[0].config, { command: 'node', args: ['a.js', '--mcp'] });
  assert.deepEqual(agents[0].steps, []);
  assert.equal(raw(second).exec('SELECT COUNT(*) FROM agent_mcp_servers')[0]?.values[0]?.[0], 1, '旧表保留');
  // 再开一次不重复迁。
  second.close();
  const third = await ChannelStore.open(file);
  assert.equal(third.agents().length, 1);
  await third.saveAgent(profile('x'));
  await third.setTaskFailure('nope', 'analyze', 'x').catch(() => {});
  assert.equal(third.agents().length, 2);
  await third.deleteAgent('x');
  assert.equal(third.agents().length, 1);
  third.close();
});

async function waitForStatus(store: ChannelStore, taskId: string, statuses: string[], timeoutMs = 15_000): Promise<void> {
  const began = Date.now();
  while (Date.now() - began < timeoutMs) {
    if (statuses.includes(store.task(taskId)?.status ?? '')) return;
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  assert.fail(`任务没有在 ${timeoutMs} 毫秒内进入 ${statuses.join('/')}：${store.task(taskId)?.status} ${store.task(taskId)?.detail ?? ''}`);
}
