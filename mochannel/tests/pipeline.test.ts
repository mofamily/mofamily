// 墨渠核心层隔离测试：不联网、不写真实数据目录；所有数据库/产物均位于临时目录。
import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { existsSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { analyze, parseAnalysis } from '../src/core/llm.ts';
import { ChannelStore } from '../src/core/store.ts';
import { createPipeline } from '../src/core/pipeline.ts';
import { chatOk, firstAnchor, healthOk, isPath, registerFakeMofang } from './support/fake-mofang.ts';

const ANALYSIS_JSON = JSON.stringify({
  verdict: 'useful', reason: '有可沉淀知识',
  points: [{ content: 'zvec 支持向量检索', anchor: '段落#1' }, { content: '', anchor: '' }],
  official: [], model: 'test-model',
});
const USEFUL = (anchor: string) => JSON.stringify({ verdict: 'useful', reason: '有可沉淀知识', points: [{ content: 'zvec 支持向量检索', anchor }], official: [] });

async function fixture(t: TestContext) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'mochannel-pipeline-'));
  const dataDir = path.join(dir, 'data');
  const env = {
    ...process.env,
    APPDATA: path.join(dir, 'appdata'), USERPROFILE: dir, LOCALAPPDATA: path.join(dir, 'localappdata'),
    MOCHANNEL_DATA_DIR: dataDir,
  };
  // 把一个「墨坊」按家族契约登记到测试用的 registry 分片（端口 + 数据目录里的 token 文件），墨渠经内核接口发现它。
  // 需要模拟「墨坊未运行」的用例把 APPDATA 指到没有登记分片的目录。
  const unregisterMofang = await registerFakeMofang(env, dir);
  const store = await ChannelStore.open(path.join(dataDir, 'channel.db'));
  const offlineEnv = { ...env, APPDATA: path.join(env.APPDATA, 'nowhere') };
  t.after(async () => {
    await unregisterMofang();
    store.close(); await fs.rm(dir, { recursive: true, force: true });
  });
  return { dir, dataDir, env, offlineEnv, store };
}

async function doc(file: string, text = 'zvec 支持向量检索'): Promise<string> {
  await fs.writeFile(file, `# 示例\n\n${text}\n`, 'utf8');
  return file;
}

/** 墨坊的标准回应：甄别每次都判「有用、一条知识点」；其余端点（梳理、墨库）一律当对方没运行。 */
function mofangFetch(onBody?: (body: string) => void): typeof fetch {
  return (async (url: string | URL, init?: RequestInit) => {
    const urlText = String(url);
    if (isPath(urlText, '/family/health')) return healthOk();
    if (!isPath(urlText, '/family/chat')) return new Response('mofang offline', { status: 503 });
    assert.match(urlText, /^http:\/\/127\.0\.0\.1:39999\/family\/chat$/, `甄别请求必须发往 registry 登记的墨坊端口：${urlText}`);
    assert.equal(new Headers(init?.headers).get('authorization'), 'Bearer test-token', '令牌取自墨坊登记的数据目录');
    const body = String(init?.body ?? '');
    onBody?.(body);
    assert.match(body, /【(?:段落#\d+|行\d+-\d+)】/);
    assert.match(body, /支持向量检索/);
    return chatOk(JSON.stringify({ ...JSON.parse(ANALYSIS_JSON), points: [{ content: 'zvec 支持向量检索', anchor: firstAnchor(init) }] }));
  }) as typeof fetch;
}

/** 甄别回应可以按次切换的墨坊：analyze() 决定第几轮返回什么；hang = true 时这一轮挂着不回，直到被中止。 */
function scriptedMofang(analyze: (round: number, init?: RequestInit | null) => string, state: { hang?: boolean } = {}): typeof fetch {
  let round = 0;
  return (async (url: string | URL, init?: RequestInit) => {
    const urlText = String(url);
    if (isPath(urlText, '/family/health')) return healthOk();
    if (!isPath(urlText, '/family/chat')) return new Response('mofang offline', { status: 503 });
    round += 1;
    if (state.hang) {
      return new Promise<Response>((_resolve, reject) => {
        const signal = init?.signal;
        if (!signal) { reject(new Error('测试需要请求带中止信号')); return; }
        if (signal.aborted) { reject(signal.reason); return; }
        signal.addEventListener('abort', () => reject(signal.reason ?? new Error('aborted')), { once: true });
      });
    }
    return chatOk(analyze(round, init));
  }) as typeof fetch;
}

const noSearch = { id: 'empty', search: async () => [] };

async function waitFor(check: () => boolean, label: string, timeoutMs = 5000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() >= deadline) throw new Error(`等待超时：${label}`);
    await new Promise(resolve => setTimeout(resolve, 10));
  }
}

async function absent(file: string): Promise<void> {
  await assert.rejects(fs.access(file), (error: NodeJS.ErrnoException) => error.code === 'ENOENT');
}

test('parseAnalysis：合法 JSON 解析 + 空知识点过滤 + 非法 URL 剔除', () => {
  const result = parseAnalysis(`好的，结论如下：${ANALYSIS_JSON}`, 'test-model');
  assert.equal(result.verdict, 'useful');
  assert.equal(result.points.length, 1);
  assert.equal(result.points[0].anchor, '段落#1');
});

test('parseAnalysis：非 JSON 或缺 verdict 如实抛错', () => {
  assert.throws(() => parseAnalysis('这不是 JSON 输出', 'test-model'), /甄别输出/);
  assert.throws(() => parseAnalysis('{"reason":"缺 verdict"}', 'test-model'), /verdict/);
});

test('analyze：模型编造的时间/段落锚点如实回落为未标注', async t => {
  const { env } = await fixture(t);
  const result = await analyze(
    env,
    { title: '本地文档', url: 'demo.md', segments: [{ anchor: '行1-2', text: 'zvec 支持向量检索' }] },
    undefined,
    mofangFetch(),
  );
  assert.equal(result.points[0].anchor, '未标注');
});

test('channel.db 整库恢复：任务、知识点、来源段与引用重开不丢', async t => {
  const { dataDir, store } = await fixture(t);
  await store.createTask({ id: 't1', sourceType: 'webpage', site: 'generic', url: 'https://example.com/x', title: '示例' });
  await store.saveAnalysis('t1', 'useful', { verdict: 'useful', reason: 'r', points: [{ content: 'p1', anchor: '段落#1' }], official: [], model: 'm' }, 100);
  await store.saveSegments('t1', [{ anchor: '段落#1', text: '原文' }]);
  await store.replaceReferences('t1', [{ target: 'https://example.com/x', anchor: '段落#1', state: 'unverified' }]);
  store.close();
  const reopened = await ChannelStore.open(path.join(dataDir, 'channel.db'));
  t.after(() => reopened.close());
  assert.equal(reopened.task('t1')?.status, 'gating');
  assert.equal(reopened.pointsOf('t1')[0].content, 'p1');
  assert.equal(reopened.segmentsOf('t1')[0].text, '原文');
  assert.equal(reopened.referencesOf('t1')[0].anchor, '段落#1');
});

test('重启恢复：非决策门在途任务统一停止并留痕，gating 任务保留', async t => {
  const { dataDir, store } = await fixture(t);
  await store.createTask({ id: 'r1', sourceType: 'webpage', site: 'generic', url: 'https://example.com/1', title: '在途' });
  await store.setTaskStatus('r1', 'analyzing');
  await store.createTask({ id: 'r2', sourceType: 'webpage', site: 'generic', url: 'https://example.com/2', title: '停门前' });
  await store.saveAnalysis('r2', 'useful', { verdict: 'useful', reason: 'r', points: [], official: [], model: 'm' }, 10);
  store.close();
  const reopened = await ChannelStore.open(path.join(dataDir, 'channel.db'));
  t.after(() => reopened.close());
  assert.equal(reopened.task('r1')?.status, 'stopped');
  assert.match(reopened.task('r1')?.detail ?? '', /上次退出/);
  assert.equal(reopened.task('r2')?.status, 'gating');
  assert.ok(reopened.listOps().some(op => op.kind === 'system' && op.task_id === 'r1'));
});

test('决策门：只有内部状态，拒绝及缺 target 均零产物', async t => {
  const { dir, dataDir, env, store } = await fixture(t);
  const source = await doc(path.join(dir, 'gate.md'));
  const pipeline = createPipeline(store, {}, { fetchImpl: mofangFetch(), verifyProvider: noSearch });
  const { taskId } = await pipeline.run(source, env);
  await waitFor(() => store.task(taskId)?.status === 'gating', '进入决策门');
  await absent(path.join(dataDir, 'out'));
  await absent(path.join(dataDir, 'archive'));

  const missing = await pipeline.decide(taskId, 'approved', undefined as unknown as 'archive', undefined, env);
  assert.equal(missing.ok, false);
  assert.match(missing.error ?? '', /target/);
  assert.equal(store.task(taskId)?.status, 'gating');
  await absent(path.join(dataDir, 'out'));
  await absent(path.join(dataDir, 'archive'));

  const rejected = await pipeline.decide(taskId, 'rejected', 'archive', undefined, env);
  assert.equal(rejected.ok, true);
  assert.equal(store.task(taskId)?.status, 'done');
  await absent(path.join(dataDir, 'out'));
  await absent(path.join(dataDir, 'archive'));
});

test('采纳：决策后验证、墨坊梳理降级、Markdown/HTML/引用边三件产物；调用记录写明对象是墨坊', async t => {
  const { dir, env, store } = await fixture(t);
  const source = await doc(path.join(dir, 'approved.md'));
  const pipeline = createPipeline(store, {}, { fetchImpl: mofangFetch(), verifyProvider: noSearch });
  const { taskId } = await pipeline.run(source, env);
  await waitFor(() => store.task(taskId)?.status === 'gating', '进入决策门');
  const result = await pipeline.decide(taskId, 'approved', 'archive', undefined, env);
  assert.equal(result.ok, true, result.error);
  assert.ok(result.file && result.htmlFile && result.referencesFile);
  const markdown = await fs.readFile(result.file, 'utf8');
  assert.match(markdown, /owner: mochannel/);
  assert.match(markdown, /user_decision: approved/);
  assert.match(await fs.readFile(result.htmlFile, 'utf8'), /<!DOCTYPE html>/);
  const sidecar = JSON.parse(await fs.readFile(result.referencesFile, 'utf8')) as { owner: string; edges: Array<{ to: string }> };
  assert.equal(sidecar.owner, 'mochannel');
  assert.ok(sidecar.edges.some(edge => edge.to === source));
  assert.equal(store.deliverablesOf(taskId).length, 3);
  assert.equal(store.referencesOf(taskId)[0].target, source);
  assert.ok(store.listOps().some(op => op.kind === 'verify'));
  assert.ok(store.listOps().some(op => op.kind === 'agent' && /未运行|不可用/.test(op.text)));

  // 调用留痕：墨渠每次调用兄弟产品都记下「发出什么、收回什么、多久、成败」，不再只有一个结论。
  const calls = store.callsOf(taskId);
  assert.deepEqual(calls.map(call => [call.stage, call.target, call.ok]), [['analyze', 'mofang', true], ['refine', 'mofang', false]]);
  const analyzeCall = calls[0];
  assert.equal(analyzeCall.path, '/family/chat', '甄别经内核接口交给墨坊，不出现墨桥的模型口');
  assert.equal(analyzeCall.model, 'test-model');
  assert.match(analyzeCall.request, /墨家族的内容甄别助手/, '请求里要有完整提示词');
  assert.match(analyzeCall.request, /zvec 支持向量检索/, '请求里要有送给墨坊的正文');
  assert.match(analyzeCall.response, /"verdict":"useful"/, '响应里要有原始输出');
  assert.equal(analyzeCall.elapsed_ms >= 0, true, '耗时应为不小于 0 的毫秒数');
  const refineCall = calls[1];
  assert.equal(refineCall.path, '/family/refine');
  assert.match(refineCall.request, /zvec 支持向量检索/, '请求里要有送给墨坊的知识点');
  assert.equal(refineCall.ok, false, '梳理这一次没成功：如实记为失败调用');
  assert.match(refineCall.error ?? '', /mofang/);
});

test('来源获取 agent：常规方法只取到界面文字时，由 agent 选出正文后继续甄别，并留痕', async t => {
  const { env, store } = await fixture(t);
  let chat = 0;
  const agentFetch = (async (url: string | URL | Request) => {
    const urlText = String(url);
    if (isPath(urlText, '/family/chat')) {
      chat += 1;
      const content = chat === 1
        ? '{"action":"finish","title":"脚本渲染页","paragraphs":["向量检索把文本转成数值向量再找最近邻。","页面里没有的一句话。"]}'
        : '{"verdict":"useful","reason":"有知识","points":[{"content":"向量检索把文本转成数值向量再找最近邻。","anchor":"段落#1"}],"official":[]}';
      return chatOk(content);
    }
    return new Response('<html><head><meta property="og:title" content="脚本渲染页"><meta name="description" content="向量检索把文本转成数值向量再找最近邻。这里是一段足够长的页面描述文字，用来满足界面文字判断对描述长度的要求，至少需要六十个字符才行。"></head><body><span>登录</span><span>注册</span></body></html>', { status: 200, headers: { 'content-type': 'text/html; charset=utf-8' } });
  }) as typeof fetch;
  const pipeline = createPipeline(store, {}, { fetchImpl: agentFetch, verifyProvider: noSearch });
  const { taskId } = await pipeline.run('https://example.com/agent-page', env);
  await waitFor(() => store.listOps().some(op => op.task_id === taskId && op.text.includes('甄别完成')), '进入决策门并留痕完成');
  const ops = store.listOps().map(op => op.text);
  assert.ok(ops.some(text => text.includes('常规方法未取到正文')), ops.join('\n'));
  assert.ok(ops.some(text => /来源获取 agent 取到正文：1 段（共 1 步）/.test(text)), ops.join('\n'));
  assert.ok(ops.some(text => text === '来源获取 agent 第 1 步：给出正文——1 段'), `agent 的每一步都要单独留痕：${ops.join('\n')}`);
  const saved = store.segmentsOf(taskId);
  assert.deepEqual(saved.map(segment => segment.text), ['向量检索把文本转成数值向量再找最近邻。'], '页面里没有的那句话不得进入正文');
  assert.deepEqual(store.pointsOf(taskId).map(point => point.anchor), ['段落#1']);
  const calls = store.callsOf(taskId).map(call => [call.stage, call.target, call.skill]);
  assert.deepEqual(calls, [['source-agent', 'mofang', 'mochannel.source-agent@1.1.0'], ['analyze', 'mofang', 'mochannel.screen@1.0.0']]);
});

test('来源获取 agent：需要在新客户端打开的页面不再让 agent 尝试', async t => {
  const { env, store } = await fixture(t);
  let chats = 0;
  const shellFetch = (async (url: string | URL | Request) => {
    if (isPath(String(url), '/family/chat')) { chats += 1; return chatOk('{}'); }
    return new Response('<html><head><meta property="og:title" content="受限内容"></meta></head><body><p>微信扫一扫可打开此内容</p></body></html>', { status: 200, headers: { 'content-type': 'text/html; charset=utf-8' } });
  }) as typeof fetch;
  const pipeline = createPipeline(store, {}, { fetchImpl: shellFetch });
  const { taskId } = await pipeline.run('https://mp.weixin.qq.com/s/shell', env);
  await waitFor(() => store.task(taskId)?.status === 'failed', '如实失败');
  assert.match(store.task(taskId)?.detail ?? '', /微信只返回了页面外壳/);
  assert.equal(chats, 0, '不应为已确定拿不到的页面调用墨坊');
  assert.equal(store.callsOf(taskId).length, 0);
  assert.equal(store.listOps().some(op => /来源获取 agent/.test(op.text)), false, '不应留下去源获取 agent 的记录');
});

test('M2 批量：同类型串行，每条独立停门前；混型整批零入队', async t => {
  const { dir, env, store } = await fixture(t);
  const a = await doc(path.join(dir, 'a.md'), '第一条 支持向量检索');
  const b = await doc(path.join(dir, 'b.md'), '第二条 支持向量检索');
  const pipeline = createPipeline(store, {}, { fetchImpl: mofangFetch(), verifyProvider: noSearch });
  await assert.rejects(pipeline.runBatch([a, 'https://example.com/page'], env), /同类型/);
  assert.equal(store.recentTasks().length, 0);

  const batch = await pipeline.runBatch([a, b], env);
  assert.equal(batch.taskIds.length, 2);
  assert.ok(store.task(batch.taskIds[0])?.batch_id);
  assert.equal(store.task(batch.taskIds[1])?.batch_id, store.task(batch.taskIds[0])?.batch_id);
  await waitFor(() => store.task(batch.taskIds[0])?.status === 'gating', '首条到决策门');
  assert.equal(store.task(batch.taskIds[1])?.status, 'queued', '首条未决策时第二条不得解析');
  pipeline.stop(batch.taskIds[1]);
  assert.equal((await pipeline.decide(batch.taskIds[0], 'rejected', 'archive', undefined, env)).ok, true);
  await waitFor(() => store.task(batch.taskIds[1])?.status === 'stopped', '排队任务独立停止');
  await waitFor(() => store.listOps().some(op => op.task_id === batch.taskIds[1] && op.text.includes('排队任务被停止')), '排队停止留痕完成');
  assert.equal(store.task(batch.taskIds[1])?.detail?.includes('未开始解析'), true);
});

test('M2 批量：首条决策完成后才启动第二条', async t => {
  const { dir, env, store } = await fixture(t);
  const a = await doc(path.join(dir, 'serial-a.md'), '第一条 支持向量检索');
  const b = await doc(path.join(dir, 'serial-b.md'), '第二条 支持向量检索');
  const pipeline = createPipeline(store, {}, { fetchImpl: mofangFetch(), verifyProvider: noSearch });
  const batch = await pipeline.runBatch([a, b], env);
  await waitFor(() => store.task(batch.taskIds[0])?.status === 'gating', '首条到决策门');
  await new Promise(resolve => setTimeout(resolve, 50));
  assert.equal(store.task(batch.taskIds[1])?.status, 'queued', '首条等待决策时第二条必须保持未解析');
  assert.equal((await pipeline.decide(batch.taskIds[0], 'rejected', 'archive', undefined, env)).ok, true);
  await waitFor(() => store.task(batch.taskIds[1])?.status === 'gating', '首条完成后启动第二条');
  await waitFor(() => store.listOps().some(op => op.task_id === batch.taskIds[1] && op.text.includes('甄别完成')), '第二条甄别留痕完成');
  assert.equal(store.task(batch.taskIds[0])?.status, 'done');
});

test('M2 批量：决策门停止首条后释放下一条', async t => {
  const { dir, dataDir, env, store } = await fixture(t);
  const a = await doc(path.join(dir, 'stop-gate-a.md'), '第一条 支持向量检索');
  const b = await doc(path.join(dir, 'stop-gate-b.md'), '第二条 支持向量检索');
  const pipeline = createPipeline(store, {}, { fetchImpl: mofangFetch(), verifyProvider: noSearch });
  const batch = await pipeline.runBatch([a, b], env);
  await waitFor(() => store.task(batch.taskIds[0])?.status === 'gating', '首条到决策门');
  pipeline.stop(batch.taskIds[0]);
  await waitFor(() => store.task(batch.taskIds[0])?.status === 'stopped', '首条在决策门停止');
  await waitFor(() => store.task(batch.taskIds[1])?.status === 'gating', '停止后释放第二条');
  await waitFor(() => store.listOps().some(op => op.task_id === batch.taskIds[1] && op.text.includes('甄别完成')), '第二条甄别留痕完成');
  await absent(path.join(dataDir, 'out'));
  await absent(path.join(dataDir, 'archive'));
});

test('停止：提取阶段硬中断且不落产物', async t => {
  const { dir, dataDir, env, store } = await fixture(t);
  const source = await doc(path.join(dir, 'unused.md'));
  const hangingFetch = (async (_url: string | URL, init?: RequestInit) => new Promise<Response>((_resolve, reject) => {
    if (init?.signal?.aborted) { reject(init.signal.reason); return; }
    init?.signal?.addEventListener('abort', () => reject(init.signal?.reason ?? new Error('aborted')), { once: true });
  })) as typeof fetch;
  const pipeline = createPipeline(store, {}, { fetchImpl: hangingFetch });
  const { taskId } = await pipeline.run('https://example.com/hang', env);
  await waitFor(() => store.task(taskId)?.status === 'extracting', '开始网页提取');
  pipeline.stop(taskId);
  await waitFor(() => store.task(taskId)?.status === 'stopped', '提取中止');
  assert.match(store.task(taskId)?.detail ?? '', /不落产物/);
  await absent(path.join(dataDir, 'out'));
  await absent(path.join(dataDir, 'archive'));
  assert.equal(existsSync(source), true);
});

test('停止：验证阶段中止 decide，不生成产物', async t => {
  const { dir, dataDir, env, store } = await fixture(t);
  const source = await doc(path.join(dir, 'stop-verify.md'));
  const pipeline = createPipeline(store, {}, {
    fetchImpl: mofangFetch(),
    verifyProvider: { id: 'hang', search: async (_query, signal) => new Promise(resolve => {
      signal?.addEventListener('abort', () => resolve([]), { once: true });
      if (signal?.aborted) resolve([]);
    }) },
  });
  const { taskId } = await pipeline.run(source, env);
  await waitFor(() => store.task(taskId)?.status === 'gating', '进入决策门');
  const deciding = pipeline.decide(taskId, 'approved', 'archive', undefined, env);
  await waitFor(() => store.task(taskId)?.status === 'verifying', '进入验证');
  pipeline.stop(taskId);
  const result = await deciding;
  assert.equal(result.ok, false);
  assert.equal(result.error, '任务已停止');
  assert.equal(store.task(taskId)?.status, 'stopped');
  await absent(path.join(dataDir, 'out'));
  await absent(path.join(dataDir, 'archive'));
});

test('决策门：拒绝保留模型的原始判定，流水不写成「留档」', async t => {
  const { dir, env, store } = await fixture(t);
  const source = await doc(path.join(dir, 'reject.md'));
  const pipeline = createPipeline(store, {}, { fetchImpl: mofangFetch(), verifyProvider: noSearch });
  const { taskId } = await pipeline.run(source, env);
  await waitFor(() => store.task(taskId)?.status === 'gating', '进入决策门');
  assert.equal(store.task(taskId)?.verdict, 'useful');
  // 模型判「有用」时，界面上的「拒绝」按钮带的出口是 archive——以前判定会因此被改写成「消遣」。
  const result = await pipeline.decide(taskId, 'rejected', 'archive', undefined, env);
  assert.equal(result.ok, true);
  assert.equal(result.mokb, undefined, '拒绝没有「同步墨库」这一步');
  assert.equal(store.task(taskId)?.user_decision, 'rejected');
  assert.equal(store.task(taskId)?.verdict, 'useful', '拒绝不改写模型判定');
  const gate = store.listOps().filter(op => op.task_id === taskId && op.kind === 'gate').map(op => op.text).join('\n');
  assert.match(gate, /拒绝 → 不产出任何产物/);
  assert.doesNotMatch(gate, /留档/, '什么都没留档，流水不能写「留档」');
});

test('步骤日志：任务失败时，开着的步骤行收尾为「失败」，不留「进行中」', async t => {
  const { dir, env, store } = await fixture(t);
  const source = await doc(path.join(dir, 'fail-log.md'));
  const rows: Array<{ stage: string; status: string }> = [];
  const failing = (async (url: string | URL) => {
    if (isPath(String(url), '/family/health')) return healthOk();
    if (isPath(String(url), '/family/chat')) return Response.json({ error: { message: '模型不可用' } }, { status: 500 });
    return new Response('offline', { status: 503 });
  }) as typeof fetch;
  const pipeline = createPipeline(store, {
    onLog: (_id, entry) => { rows.push({ stage: entry.stage, status: entry.status }); },
  }, { fetchImpl: failing, verifyProvider: noSearch });
  const { taskId } = await pipeline.run(source, env);
  await waitFor(() => store.task(taskId)?.status === 'failed', '甄别失败', 20_000);
  // 任务状态先落库，收尾的日志行随后才发出来——等到最后一行「任务」再核对。
  await waitFor(() => rows.some(row => row.stage === 'task'), '收尾日志', 5000);
  const open = new Set<string>();
  for (const row of rows) {
    if (row.status === 'start') open.add(row.stage);
    else open.delete(row.stage);
  }
  assert.deepEqual([...open], [], `不应有步骤停在「进行中」（日志行：${JSON.stringify(rows)}）`);
  assert.ok(rows.some(row => row.stage === 'analyze' && row.status === 'failed'), '失败的那一步要有一行「失败」');
});

test('停止：甄别结论写盘期间点停止，任务不会被写回决策门', async t => {
  const { dir, env, store } = await fixture(t);
  const source = await doc(path.join(dir, 'stop-at-gate.md'));
  const gates: string[] = [];
  let pipeline!: ReturnType<typeof createPipeline>;
  // 结论落库的那一刻任务已是「决策门」，这次写盘还没结束用户就点了停止——
  // 以前停止之后状态又被写回决策门：任务卡在决策门，界面先收到「已停止」又冒出决策卡片。
  const originalSave = store.saveAnalysis.bind(store);
  (store as unknown as { saveAnalysis: typeof store.saveAnalysis }).saveAnalysis = async (...args: Parameters<typeof store.saveAnalysis>) => {
    const pending = originalSave(...args);
    pipeline.stop(args[0]);
    await pending;
  };
  pipeline = createPipeline(store, { onGate: id => { gates.push(id); } }, { fetchImpl: mofangFetch(), verifyProvider: noSearch });
  const { taskId } = await pipeline.run(source, env);
  await waitFor(() => store.task(taskId)?.status === 'stopped', '写盘期间被停止');
  await new Promise(resolve => setTimeout(resolve, 150));
  assert.equal(store.task(taskId)?.status, 'stopped');
  assert.deepEqual(gates, [], '已停止的任务不再触发决策门事件');
});

// ── 2026-12-12：墨渠对接 agent、不对接墨桥；决策门补「重新甄别」与零知识点的出路 ──

test('墨坊未运行：任务如实失败并留痕（说的是墨坊，不提墨桥）；墨坊起来后重新甄别即可，不用重新接入', async t => {
  const { dir, env, offlineEnv, store } = await fixture(t);
  const source = await doc(path.join(dir, 'mofang-offline.md'));
  const pipeline = createPipeline(store, {}, { fetchImpl: mofangFetch(), verifyProvider: noSearch });
  const { taskId } = await pipeline.run(source, offlineEnv);
  await waitFor(() => store.task(taskId)?.status === 'failed', '墨坊未运行时如实失败');
  const detail = store.task(taskId)?.detail ?? '';
  assert.match(detail, /墨坊未运行——甄别需要墨坊/);
  assert.doesNotMatch(detail, /墨桥/);
  assert.match(detail, /重新甄别/);
  assert.equal(store.segmentsOf(taskId).length >= 1, true, '正文已经取到并存下，重新甄别靠它');
  const calls = store.callsOf(taskId);
  assert.equal(calls.length, 1, '失败的那次调用也要留痕');
  assert.equal(calls[0].target, 'mofang');
  assert.equal(calls[0].ok, false);
  assert.match(calls[0].error ?? '', /没有 mofang 的活跃端点/);

  // 「墨坊启动」后：重新甄别用的是已存下的正文，不重新读文件
  await fs.rm(source);
  const rerun = await pipeline.reanalyze(taskId, env);
  assert.deepEqual(rerun, { ok: true, taskId, queued: true });
  // 等「甄别完成」这条流水落下来再核对：状态变成决策门比这一轮收尾略早，收尾没完就关库会撞上。
  await waitFor(() => store.listOps().some(op => op.task_id === taskId && op.text.includes('甄别完成')), '重新甄别后回到决策门');
  assert.equal(store.task(taskId)?.verdict, 'useful');
  const again = store.callsOf(taskId);
  assert.deepEqual(again.map(call => [call.ok, call.skill]), [[false, 'mochannel.screen@1.0.0'], [true, 'mochannel.screen@1.0.0']], '两次甄别各有一条记录');
  assert.ok(store.listOps().some(op => op.task_id === taskId && op.text === '用户要求重新甄别（之前：没有得出结论，任务失败）'));
});

test('重新甄别：停在决策门的任务可以重判（它正占着队列位，也不能排到自己后面）；没有知识点时可以只留档', async t => {
  const { dir, dataDir, env, store } = await fixture(t);
  const source = await doc(path.join(dir, 'again.md'));
  const fetchImpl = scriptedMofang(round => round === 1 ? USEFUL(firstAnchor()) : JSON.stringify({ verdict: 'leisure', reason: '第二次判为消遣', points: [], official: [] }));
  const pipeline = createPipeline(store, {}, { fetchImpl, verifyProvider: noSearch });
  const { taskId } = await pipeline.run(source, env);
  const settled = () => store.listOps().filter(op => op.task_id === taskId && op.text.includes('甄别完成')).length;
  await waitFor(() => settled() === 1, '进入决策门');
  assert.equal(store.pointsOf(taskId).length, 1);

  const rerun = await pipeline.reanalyze(taskId, env);
  assert.equal(rerun.ok, true, rerun.error);
  await waitFor(() => settled() === 2, '重新甄别得出新结论', 5000);
  assert.equal(store.task(taskId)?.status, 'gating');
  assert.equal(store.task(taskId)?.verdict, 'leisure', '新结论替换旧结论');
  assert.equal(store.pointsOf(taskId).length, 0);

  // 零知识点：进墨库被拒绝并说明原因；只留档可以
  const refused = await pipeline.decide(taskId, 'approved', 'mokb', [], env);
  assert.equal(refused.ok, false);
  assert.match(refused.error ?? '', /进墨库至少需要一条知识点/);
  assert.equal(store.task(taskId)?.status, 'gating', '被拒绝后任务仍停在决策门');
  const kept = await pipeline.decide(taskId, 'approved', 'archive', [], env);
  assert.equal(kept.ok, true, kept.error);
  assert.match(kept.file ?? '', /[\\/]archive[\\/]/, '留档进 archive，不进墨库扫描源');
  assert.match(await fs.readFile(kept.file!, 'utf8'), /无知识点/);
  await absent(path.join(dataDir, 'out'));
  assert.ok(store.listOps().some(op => op.task_id === taskId && op.text === '没有知识点，跳过墨坊梳理'), '没有知识点时如实标「跳过」，不记成「墨坊未运行」');
});

test('决策门没有知识点：手动补一条后可以改判进墨库，流水写明知识点被调整过', async t => {
  const { dir, env, store } = await fixture(t);
  const source = await doc(path.join(dir, 'add-point.md'));
  const fetchImpl = scriptedMofang(() => JSON.stringify({ verdict: 'leisure', reason: '模型没提取到知识点', points: [], official: [] }));
  const pipeline = createPipeline(store, {}, { fetchImpl, verifyProvider: noSearch });
  const { taskId } = await pipeline.run(source, env);
  await waitFor(() => store.task(taskId)?.status === 'gating', '进入决策门');
  const added = await pipeline.decide(taskId, 'modified', 'mokb', [{ content: '手动补充的知识点', anchor: '未标注' }], env);
  assert.equal(added.ok, true, added.error);
  assert.match(added.file ?? '', /[\\/]out[\\/]/, '进墨库扫描源');
  const markdown = await fs.readFile(added.file!, 'utf8');
  assert.match(markdown, /手动补充的知识点/);
  assert.match(markdown, /verdict: useful/);
  assert.deepEqual(store.pointsOf(taskId).map(point => point.content), ['手动补充的知识点']);
  const gate = store.listOps().filter(op => op.task_id === taskId && op.kind === 'gate').map(op => op.text).join('\n');
  assert.match(gate, /改判 → 出口 墨库扫描源（知识点已调整：保留 1 条）/, '动过知识点就不记成原样采纳');
});

test('重新甄别被停止：任务回到决策门，上一次的判定保留；之后的任务照常处理', async t => {
  const { dir, env, store } = await fixture(t);
  const source = await doc(path.join(dir, 'stop-again.md'));
  const state = { hang: false };
  const fetchImpl = scriptedMofang((_round, init) => JSON.stringify({ verdict: 'useful', reason: '第一次的结论', points: [{ content: 'zvec 支持向量检索', anchor: firstAnchor(init) }], official: [] }), state);
  const pipeline = createPipeline(store, {}, { fetchImpl, verifyProvider: noSearch });
  const { taskId } = await pipeline.run(source, env);
  const settled = () => store.listOps().filter(op => op.task_id === taskId && op.text.includes('甄别完成')).length;
  await waitFor(() => settled() === 1, '进入决策门');
  assert.equal(store.pointsOf(taskId).length, 1);

  state.hang = true;
  assert.equal((await pipeline.reanalyze(taskId, env)).ok, true);
  await waitFor(() => store.task(taskId)?.status === 'analyzing', '重新甄别进行中');
  assert.match((await pipeline.reanalyze(taskId, env)).error ?? '', /正在处理中/, '在途时不能再次重新甄别');
  assert.match((await pipeline.decide(taskId, 'approved', 'archive', undefined, env)).error ?? '', /不在决策门|重新甄别/, '重新甄别期间不能决策');
  pipeline.stop(taskId);
  await waitFor(() => store.task(taskId)?.status === 'gating', '回到决策门');
  await new Promise(resolve => setTimeout(resolve, 100));
  assert.equal(store.task(taskId)?.status, 'gating');
  assert.equal(store.task(taskId)?.detail, '第一次的结论', '上一次的判定保留');
  assert.equal(store.pointsOf(taskId).length, 1);
  assert.ok(store.listOps().some(op => op.task_id === taskId && /重新甄别被用户停止——任务回到之前的状态/.test(op.text)));

  // 队列没有被卡住：决策之后，新接入的任务照常走到决策门
  state.hang = false;
  assert.equal((await pipeline.decide(taskId, 'rejected', 'archive', undefined, env)).ok, true);
  const next = await pipeline.run(await doc(path.join(dir, 'after.md'), '下一条 支持向量检索'), env);
  await waitFor(() => store.listOps().some(op => op.task_id === next.taskId && op.text.includes('甄别完成')), '队列继续往下走');
});

test('排队中的重新甄别被取消：任务回到之前的状态，队列不被卡住', async t => {
  const { dir, env, offlineEnv, store } = await fixture(t);
  const pipeline = createPipeline(store, {}, { fetchImpl: mofangFetch(), verifyProvider: noSearch });
  const first = await pipeline.run(await doc(path.join(dir, 'failed-first.md'), '第一条 支持向量检索'), offlineEnv);
  await waitFor(() => store.task(first.taskId)?.status === 'failed', '第一条：墨坊未运行，失败');
  const before = store.task(first.taskId);
  const second = await pipeline.run(await doc(path.join(dir, 'at-gate.md'), '第二条 支持向量检索'), env);
  await waitFor(() => store.task(second.taskId)?.status === 'gating', '第二条停在决策门（占着队列）');

  assert.equal((await pipeline.reanalyze(first.taskId, env)).ok, true);
  assert.equal(store.task(first.taskId)?.status, 'queued', '排在决策门任务后面，等待');
  pipeline.stop(first.taskId);
  await waitFor(() => store.task(first.taskId)?.status === 'failed', '取消后回到失败状态');
  assert.equal(store.task(first.taskId)?.detail, before?.detail, '原来的失败原因保留');

  assert.equal((await pipeline.decide(second.taskId, 'rejected', 'archive', undefined, env)).ok, true);
  await new Promise(resolve => setTimeout(resolve, 150));
  assert.equal(store.task(first.taskId)?.status, 'failed', '队列走到它时不会再改状态');
  assert.equal(store.callsOf(first.taskId).length, 1, '取消的重新甄别没有发出请求');
});

test('重新甄别的边界：不存在、已决策、没有正文的任务都会被拒绝', async t => {
  const { dir, env, store } = await fixture(t);
  const pipeline = createPipeline(store, {}, { fetchImpl: mofangFetch(), verifyProvider: noSearch });
  const { taskId } = await pipeline.run(await doc(path.join(dir, 'edge.md')), env);
  await waitFor(() => store.task(taskId)?.status === 'gating', '进入决策门');
  const refused = await pipeline.reanalyze('no-such-task', env);
  assert.equal(refused.ok, false);
  assert.match(refused.error ?? '', /任务不存在/);
  assert.equal((await pipeline.decide(taskId, 'rejected', 'archive', undefined, env)).ok, true);
  assert.match((await pipeline.reanalyze(taskId, env)).error ?? '', /已经决策完成/);
  await store.createTask({ id: 't-nobody', sourceType: 'doc', site: 'local', url: 'x.md', title: 'x' });
  await store.finishTask('t-nobody', 'stopped', '排队期间被用户停止');
  assert.match((await pipeline.reanalyze('t-nobody', env)).error ?? '', /没有取到正文/);
});
