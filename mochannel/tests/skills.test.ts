import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { SKILLS } from '../src/core/skills/registry.ts';
import { acquireWithSourceAgent, describeAgentStep, SOURCE_AGENT_TIME_BUDGET_MS, type AgentStep } from '../src/core/skills/source-agent.ts';
import { analyze } from '../src/core/llm.ts';
import { inspectHtml } from '../src/core/extract.ts';
import type { CallTrace } from '../src/core/call-log.ts';
import { chatOk, isPath, lastUserMessage, registerFakeMofang } from './support/fake-mofang.ts';

// 把一个「墨坊」按家族契约登记到测试用的 registry 分片；页面内容由注入的传输返回（不访问外网）。
// 墨坊的回应按「第几步」给出，用来检查 agent 的循环、上限和「文字必须来自页面」这条约束。

async function fixture(t: TestContext, pages: Record<string, string>, replies: string[]): Promise<{ env: NodeJS.ProcessEnv; calls: string[]; traces: CallTrace[] }> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'mochannel-skills-test-'));
  const env = { ...process.env, APPDATA: dir, USERPROFILE: dir, LOCALAPPDATA: dir };
  const unregisterMofang = await registerFakeMofang(env, dir);
  const calls: string[] = [];
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    if (isPath(url, '/family/chat')) {
      calls.push(lastUserMessage(init));
      return chatOk(replies[calls.length - 1] ?? '{"action":"give_up","reason":"测试回应已用完"}');
    }
    const hit = Object.entries(pages).find(([key]) => url.includes(key));
    return new Response(hit ? hit[1] : 'not found', { status: hit ? 200 : 404, headers: { 'content-type': 'text/html; charset=utf-8' } });
  }) as typeof fetch;
  t.after(async () => {
    await unregisterMofang();
    await fs.rm(dir, { recursive: true, force: true });
  });
  const run = { env, fetchImpl };
  const traces: CallTrace[] = [];
  const acquire = (source: { url: string; failure: string }) => acquireWithSourceAgent(source, run.env, undefined, { fetchImpl: run.fetchImpl, recorder: trace => { traces.push(trace); } });
  return { env, calls, traces, acquire, fetchImpl };
}

const PAGE = '<html><head><title>站点</title><meta name="description" content="第一段正文。\\x0a\\x0a第二段正文。"></head><body><p>登录 注册</p><script>window.cgiDataNew = { picture_page_info_list: [] };</script></body></html>';

test('技能登记：编号、版本与提示词齐全，甄别与验证的提示词已迁入技能', () => {
  for (const skill of Object.values(SKILLS)) {
    assert.match(skill.id, /^mochannel\.[a-z-]+$/);
    assert.match(skill.version, /^\d+\.\d+\.\d+$/);
    assert.ok(skill.systemPrompt.length > 40 && skill.purpose && skill.tools.length > 0);
  }
  assert.match(SKILLS.screen.systemPrompt, /墨家族的内容甄别助手/);
  assert.match(SKILLS.verify.systemPrompt, /严格的事实核验员/);
  assert.ok(SKILLS.sourceAgent.tools.includes('inspect_page'));
});

test('甄别走技能 mochannel.screen，交给 agent（墨坊）处理，调用记录带技能编号与版本', async t => {
  const { env, fetchImpl, traces } = await fixture(t, {}, ['{"verdict":"useful","reason":"有知识","points":[{"content":"zvec 支持向量检索","anchor":"行1-1"}],"official":[]}']);
  const result = await analyze(env, { title: '本地文档', url: 'demo.md', segments: [{ anchor: '行1-1', text: 'zvec 支持向量检索' }] }, undefined, fetchImpl, trace => { traces.push(trace); });
  assert.equal(result.verdict, 'useful');
  assert.equal(result.model, 'test-model', '结论标注的是 agent 实际使用的模型');
  assert.equal(traces.length, 1);
  assert.equal(traces[0].stage, 'analyze');
  assert.equal(traces[0].target, 'mofang', '甄别交给 agent（墨坊），不直接调墨桥');
  assert.equal(traces[0].path, '/family/chat');
  assert.equal(traces[0].skill, 'mochannel.screen@1.0.0');
  assert.equal(traces[0].ok, true);
  assert.match(traces[0].request, /墨家族的内容甄别助手/, '请求里是技能的提示词');
});

test('墨坊没有回应时如实抛错，这一次失败也留痕', async t => {
  const { env, traces } = await fixture(t, {}, []);
  const offline = (async () => new Response('offline', { status: 503 })) as typeof fetch;
  await assert.rejects(
    analyze(env, { title: '本地文档', url: 'demo.md', segments: [{ anchor: '行1-1', text: 'zvec 支持向量检索' }] }, undefined, offline, trace => { traces.push(trace); }),
    /墨坊没有回应/,
  );
  assert.equal(traces.length, 1, '以前失败的那次不留痕，轨迹上只剩一句结论');
  assert.equal(traces[0].target, 'mofang');
  assert.equal(traces[0].ok, false);
  assert.match(traces[0].error ?? '', /墨坊没有回应/);
});

test('墨坊未运行：错误说的是墨坊（registry 里没有它），不回落别的通道', async t => {
  const { env } = await fixture(t, {}, []);
  const nowhere = { ...env, APPDATA: path.join(env.APPDATA, 'nowhere') };
  await assert.rejects(
    analyze(nowhere, { title: '本地文档', url: 'demo.md', segments: [{ anchor: '行1-1', text: 'zvec 支持向量检索' }] }),
    /墨坊没有回应（registry 中没有 mofang 的活跃端点/,
  );
});

test('页面结构摘要：给出标题、描述、可见段落与结构线索，不含整页 HTML', () => {
  const summary = inspectHtml(PAGE);
  assert.equal(summary.title, '站点');
  assert.equal(summary.description, '第一段正文。\n\n第二段正文。');
  assert.deepEqual(summary.paragraphs, ['登录 注册']);
  assert.ok(summary.hints.some(hint => /picture_page_info_list/.test(hint)));
  assert.ok(!JSON.stringify(summary).includes('<script'), '摘要里不应带 HTML 源码');
});

test('来源获取 agent：从页面摘要里选出 description 作为正文，只收确实来自页面的文字', async t => {
  const page = PAGE.replace('第一段正文。', 'HNSW 是一种近似最近邻索引。').replace('第二段正文。', '它用分层图换取查询速度。');
  const { acquire, calls, traces } = await fixture(t, { 'example.com/a': page }, [
    '{"thought":"正文在 description","action":"finish","title":"站点","paragraphs":["HNSW 是一种近似最近邻索引。","它用分层图换取查询速度。","这句话是我自己补充的，页面里没有。"],"note":"正文在描述字段"}',
  ]);
  const outcome = await acquire({ url: 'https://example.com/a', failure: '页面未提取到正文' });
  assert.equal(outcome.ok, true, outcome.ok ? '' : outcome.reason);
  if (!outcome.ok) return;
  assert.equal(outcome.title, '站点');
  assert.deepEqual(outcome.segments.map(segment => segment.text), ['HNSW 是一种近似最近邻索引。', '它用分层图换取查询速度。'], '页面里没有的那一句不得进入正文');
  assert.match(outcome.note, /来源获取 agent/);
  assert.equal(calls.length, 1);
  assert.match(calls[0], /常规提取失败原因/, '要告诉模型常规方法为什么失败');
  assert.equal(traces[0].stage, 'source-agent');
  assert.equal(traces[0].skill, 'mochannel.source-agent@1.1.0');
});

test('来源获取 agent：模型给出的文字都不在页面里时如实放弃', async t => {
  const { acquire } = await fixture(t, { 'example.com/a': PAGE }, ['{"action":"finish","title":"x","paragraphs":["完全编造的一段正文"]}']);
  const outcome = await acquire({ url: 'https://example.com/a', failure: '页面未提取到正文' });
  assert.equal(outcome.ok, false);
  if (!outcome.ok) assert.match(outcome.reason, /并非来自页面/);
});

test('来源获取 agent：可以先查看另一个地址再给出正文，查看次数与步数都有上限', async t => {
  const pages = { 'example.com/a': PAGE, 'example.com/m': PAGE.replace('第一段正文。', '移动版正文第一段。').replace('第二段正文。', '移动版正文第二段。') };
  const inspect = '{"action":"inspect","url":"https://example.com/m"}';
  // 前 3 步都要求查看页面（第 2 次起达到上限不再查看），第 4 步给出移动版正文。
  const { acquire, calls } = await fixture(t, pages, [inspect, inspect, inspect, '{"action":"finish","title":"站点","paragraphs":["移动版正文第一段。"]}']);
  const outcome = await acquire({ url: 'https://example.com/a', failure: '页面未提取到正文' });
  assert.equal(outcome.ok, true, outcome.ok ? '' : outcome.reason);
  assert.equal(calls.length, 4);
  const inspectSteps = (outcome as { steps: AgentStep[] }).steps.filter(step => step.action === 'inspect');
  assert.equal(inspectSteps.length, 3);
  assert.match(inspectSteps[2].detail, /上限/, '达到查看上限后不得继续访问新地址');
  assert.match(calls[3], /查看页面的次数已用完/, '达到查看上限后，要把「不能再查看」告诉模型');
});

test('来源获取 agent：不是公网地址的查看请求不执行；步数用尽与模型放弃都如实返回原因', async t => {
  const privateAsk = await fixture(t, {}, ['{"action":"inspect","url":"http://192.168.1.1/admin"}', '{"action":"give_up","reason":"正文在图片里"}']);
  const refused = await privateAsk.acquire({ url: 'https://example.com/a', failure: '页面未提取到正文' });
  assert.equal(refused.ok, false);
  if (!refused.ok) assert.equal(refused.reason, '正文在图片里');
  assert.match(privateAsk.calls[1], /不是可访问的公网/, '要告诉模型上一步的查看请求没有执行');

  const endless = await fixture(t, {}, ['不是 JSON', '{"action":"unknown"}', '{"action":"inspect","url":"https://example.com/a"}', '{"action":"inspect","url":"https://example.com/a"}']);
  const exhausted = await endless.acquire({ url: 'https://example.com/a', failure: '页面未提取到正文' });
  assert.equal(exhausted.ok, false);
  if (!exhausted.ok) assert.match(exhausted.reason, /4 步内没有给出正文/);
  assert.equal(endless.calls.length, 4, '达到步数上限后必须停止，不能继续调用模型');
});

test('来源获取 agent：墨坊未运行时如实返回原因，不抛错', async t => {
  const { env, fetchImpl } = await fixture(t, { 'example.com/a': PAGE }, []);
  const outcome = await acquireWithSourceAgent({ url: 'https://example.com/a', failure: 'x' }, { ...env, APPDATA: path.join(env.APPDATA, 'nowhere') }, undefined, { fetchImpl });
  assert.equal(outcome.ok, false);
  if (!outcome.ok) assert.match(outcome.reason, /来源获取 agent 未能完成/);
});

test('来源获取 agent：别的网站的地址不查看，也不能把别站内容当成本来源的正文', async t => {
  // 来源是 example.com；模型想去看 another.net 上「现成的正文」。
  const pages = { 'example.com/a': PAGE, 'another.net/article': PAGE.replace('第一段正文。', '别站上的一篇现成正文。') };
  const { env, fetchImpl, calls } = await fixture(t, pages, ['{"action":"inspect","url":"https://another.net/article"}', '{"action":"give_up","reason":"来源站点没有正文"}']);
  const outcome = await acquireWithSourceAgent({ url: 'https://example.com/a', failure: '页面未提取到正文' }, env, undefined, { fetchImpl });
  assert.equal(outcome.ok, false);
  assert.equal(outcome.steps[0].action, 'inspect');
  assert.match(outcome.steps[0].detail, /不属于来源站点/, '越站的查看请求必须被拒绝并记下');
  assert.match(calls[1], /只能查看来源站点自己的页面/, '要告诉模型为什么没有查看');
  assert.ok(!calls[0].includes('another.net'), '模型还没提出之前，页面上不应出现别站内容');
});

test('来源获取 agent：同一站点不看 www. 前缀，别的子域名仍然不行', async t => {
  const seenCalls: string[] = [];
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    if (isPath(url, '/family/chat')) {
      const first = !/"role":"assistant"/.test(String(init?.body));
      seenCalls.push(String(init?.body));
      const action = first ? { action: 'inspect', url: 'https://www.example.com/m' } : { action: 'inspect', url: 'https://mobile.example.com/m' };
      return chatOk(JSON.stringify(action));
    }
    if (url.includes('www.example.com')) return new Response(PAGE.replace('第一段正文。', '不带 www 的同站页面。'), { status: 200, headers: { 'content-type': 'text/html; charset=utf-8' } });
    return new Response(PAGE, { status: 200, headers: { 'content-type': 'text/html; charset=utf-8' } });
  }) as typeof fetch;
  const { env } = await fixture(t, {}, []);
  const outcome = await acquireWithSourceAgent({ url: 'https://example.com/a', failure: '页面未提取到正文' }, env, undefined, { fetchImpl });
  const inspectSteps = outcome.steps.filter(step => step.action === 'inspect');
  assert.match(inspectSteps[0].detail, /查看 https:\/\/www\.example\.com\/m$/, 'www.example.com 与 example.com 是同一个站，应当查看');
  assert.match(inspectSteps[1].detail, /不属于来源站点/, 'mobile.example.com 是另一个站，不应查看');
  assert.match(seenCalls[2], /只能查看来源站点自己的页面/);
});

test('来源获取 agent：短链接跳转到别的站点后，落地站点可以查看', async t => {
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    if (isPath(url, '/family/chat')) {
      // 第 1 次调用（没有历史）要求查看，第 2 次给出正文。
      const first = !/"role":"assistant"/.test(String(init?.body));
      return chatOk(first ? '{"action":"inspect","url":"https://example.com/m"}' : '{"action":"finish","title":"站点","paragraphs":["移动版正文第一段。"]}');
    }
    if (url.includes('short.com')) return new Response('', { status: 302, headers: { location: 'https://example.com/a' } });
    if (url.includes('example.com/m')) return new Response(PAGE.replace('第一段正文。', '移动版正文第一段。'), { status: 200, headers: { 'content-type': 'text/html; charset=utf-8' } });
    return new Response(PAGE, { status: 200, headers: { 'content-type': 'text/html; charset=utf-8' } });
  }) as typeof fetch;
  const { env } = await fixture(t, {}, []);
  const outcome = await acquireWithSourceAgent({ url: 'https://short.com/s', failure: '页面未提取到正文' }, env, undefined, { fetchImpl });
  assert.equal(outcome.ok, true, outcome.ok ? '' : outcome.reason);
  assert.ok(outcome.steps.some(step => step.action === 'inspect' && /查看 https:\/\/example\.com\/m/.test(step.detail)), '落地站点的页面应当被查看');
});

test('来源获取 agent：总时长有上限，用完就停并说明；每一步都即时通知调用方', async t => {
  const { env, fetchImpl } = await fixture(t, { 'example.com/a': PAGE }, ['{"action":"inspect","url":"https://example.com/a"}', '{"action":"finish","title":"站点","paragraphs":["登录 注册"]}']);
  // 取时间的次序：开始 → 第 1 步检查 → 第 2 步检查（这一次直接越过预算）。
  let ticks = 0;
  const seen: string[] = [];
  const outcome = await acquireWithSourceAgent({ url: 'https://example.com/a', failure: '页面未提取到正文' }, env, undefined, {
    fetchImpl,
    now: () => { ticks += 1; return ticks === 3 ? SOURCE_AGENT_TIME_BUDGET_MS + 10 : ticks; },
    onStep: step => { seen.push(step.action); },
  });
  assert.equal(outcome.ok, false);
  if (!outcome.ok) assert.match(outcome.reason, /时间预算/);
  assert.deepEqual(seen, ['inspect', 'out_of_budget'], '第一步完成后，第二步不应再调用模型');
});

test('来源获取 agent：给用户看的步骤说明是中文', () => {
  assert.equal(describeAgentStep({ action: 'give_up', detail: '正文在图片里' }, 0), '来源获取 agent 第 1 步：确认取不到——正文在图片里');
  assert.match(describeAgentStep({ action: 'mystery', detail: 'x' }, 2), /第 3 步：未知动作（mystery）——x/);
});

test('来源获取 agent：用户中止时原样抛出', async t => {
  const { env, fetchImpl } = await fixture(t, { 'example.com/a': PAGE }, ['{"action":"give_up","reason":"x"}']);
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(acquireWithSourceAgent({ url: 'https://example.com/a', failure: 'x' }, env, controller.signal, { fetchImpl }), /stop|abort/i);
});
