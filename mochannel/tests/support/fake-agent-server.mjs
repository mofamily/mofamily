// 测试用的假 agent MCP 服务：按《墨家族MCP接入规范》在标准输入输出上说 JSON-RPC。
// 行为由环境变量 FAKE_AGENT_MODE 决定（测试通过参数把环境变量传给子进程）：
//   ok           正常：有两个工具，mofamily_agent_run 回一份合法的甄别结果
//   no-run-tool  tools/list 里没有 mofamily_agent_run（只有 chat）
//   is-error     mofamily_agent_run 返回 isError: true
//   empty        mofamily_agent_run 的 content 为空
//   hang         mofamily_agent_run 收到后不回应
//   garbage      不说 JSON-RPC，输出一行乱码后退出
//   exit         握手后立刻退出
//   structured   与 ok 相同，但结果放在 structuredContent 里
import readline from 'node:readline';

const mode = process.env.FAKE_AGENT_MODE ?? 'ok';
const log = message => process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`);
const text = value => ({ content: [{ type: 'text', text: JSON.stringify(value) }] });

if (mode === 'garbage') {
  process.stdout.write('this is not json rpc\n');
  process.exit(0);
}

readline.createInterface({ input: process.stdin }).on('line', line => {
  let message;
  try { message = JSON.parse(line); } catch { return; }
  if (message.method === 'notifications/initialized') return;
  if (message.id === undefined) return;
  if (message.method === 'initialize') {
    log({ id: message.id, result: { protocolVersion: '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'fake-agent', version: '0.0.1' } } });
    if (mode === 'exit') process.exit(3);
    return;
  }
  if (message.method === 'tools/list') {
    const tools = mode === 'no-run-tool' ? ['chat'] : ['mofamily_agent_info', 'mofamily_agent_run'];
    log({ id: message.id, result: { tools: tools.map(name => ({ name, description: name })) } });
    return;
  }
  if (message.method === 'tools/call') {
    if (message.params.name === 'mofamily_agent_info') {
      log({ id: message.id, result: text({ name: '假 agent', version: '0.0.1', steps: ['analyze', 'verify'], models: ['fake-model'] }) });
      return;
    }
    if (mode === 'hang') return;
    if (mode === 'is-error') {
      log({ id: message.id, result: { content: [{ type: 'text', text: '这台机器上没有可用的模型账号' }], isError: true } });
      return;
    }
    if (mode === 'empty') {
      log({ id: message.id, result: { content: [{ type: 'text', text: '   ' }] } });
      return;
    }
    const request = message.params?.arguments?.request ?? {};
    const anchor = /【([^】]+)】/.exec(request.messages?.at(-1)?.content ?? '')?.[1] ?? '段落#1';
    const answer = { content: JSON.stringify({ verdict: 'useful', reason: '假 agent 判为有用', points: [{ content: 'zvec 支持向量检索', anchor }], official: [], model: 'fake-model' }), model: 'fake-model' };
    log({ id: message.id, result: mode === 'structured' ? { content: [], structuredContent: answer } : text(answer) });
    return;
  }
  log({ id: message.id, error: { code: -32601, message: `Method not found: ${message.method}` } });
});
