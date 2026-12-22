import assert from 'node:assert/strict';
import { after, mock, test } from 'node:test';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { ddgProvider, searxProvider, verifyTaskPoints, type SearchProvider } from '../src/core/verify.ts';
import type { PointRow, TaskRow } from '../src/core/store.ts';
import { chatOk, isPath, registerFakeMofang } from './support/fake-mofang.ts';

// 验证的最后一步靠 agent（墨坊）判断：这里把一个「墨坊」登记进测试用的 registry 分片（令牌文件 + 端口），
// 传输由各用例注入——不依赖本机真实的墨坊是否在运行，也不经过墨桥。
const registryDir = await fs.mkdtemp(path.join(os.tmpdir(), 'mochannel-verify-test-'));
const env = { ...process.env, APPDATA: registryDir, USERPROFILE: registryDir, LOCALAPPDATA: registryDir };
const unregisterMofang = await registerFakeMofang(env, registryDir);
after(async () => {
  await unregisterMofang();
  await fs.rm(registryDir, { recursive: true, force: true });
});
const task: TaskRow = {
  id: 't1', source_type: 'webpage', site: 'generic', source_url: 'https://origin.example.com/post', title: '事实',
  verdict: 'useful', user_decision: 'approved', status: 'verifying', detail: null, model: 'test-model',
  elapsed_ms: 1, created_at: new Date().toISOString(), batch_id: null,
};
const point: PointRow = { id: 't1#p1', task_id: 't1', content: '某框架支持向量检索', anchor: '段落#1', verify_state: 'unverified', verify_url: null, verify_note: null };
const hits = [
  { title: '官方文档', url: 'https://docs.example.com/vector', snippet: '' },
  { title: '独立证据', url: 'https://research.example.net/vector', snippet: '' },
];
const provider: SearchProvider = { id: 'fake', search: async () => hits };

function completion(content: string): typeof fetch {
  return (async (url: string | URL) => {
    if (isPath(String(url), '/family/chat')) return chatOk(content);
    return new Response('实际抓取的证据内容', { status: 200, headers: { 'content-type': 'text/plain' } });
  }) as typeof fetch;
}

test('M3：两个不同主机实抓证据 + 模型引用 → verified，URL 来自候选', async () => {
  const fetched: string[] = [];
  const base = completion(JSON.stringify({ results: [{ id: point.id, state: 'verified', evidence: [1, 2], note: '两处文档一致', url: 'https://evil.example/fabricated' }] }));
  const fetchImpl = (async (url: string | URL) => { fetched.push(String(url)); return base(url); }) as typeof fetch;
  const [result] = await verifyTaskPoints(env, task, [point], [{ anchor: '段落#1', text: '原文事实' }], [], undefined, { provider, fetchImpl });
  assert.equal(result.state, 'verified');
  assert.equal(result.url, hits[0].url);
  assert.match(result.note, /两处文档一致/);
  assert.notEqual(result.url, 'https://evil.example/fabricated');
  assert.deepEqual(fetched.slice(0, 2), hits.map(hit => hit.url));
});

test('M3：单主机、未知证据序号、模型造假 URL 均不得 verified', async () => {
  const oneHost: SearchProvider = { id: 'one', search: async () => hits.slice(0, 1) };
  const [single] = await verifyTaskPoints(env, task, [point], [], [], undefined, {
    provider: oneHost, fetchImpl: completion(JSON.stringify({ results: [{ id: point.id, state: 'verified', evidence: [1], note: '不足' }] })),
  });
  assert.equal(single.state, 'unverified');
  const [unknown] = await verifyTaskPoints(env, task, [point], [], [], undefined, {
    provider, fetchImpl: completion(JSON.stringify({ results: [{ id: point.id, state: 'verified', evidence: [999], note: '编造' }] })),
  });
  assert.equal(unknown.state, 'unverified');
  assert.equal(unknown.url, hits[0].url, '未验证时也只能保留真实候选');
});

test('M3：只引用一份证据时，即使抓到另一主机也不得 verified/conflict', async () => {
  for (const state of ['verified', 'conflict']) {
    const [result] = await verifyTaskPoints(env, task, [point], [], [], undefined, {
      provider,
      fetchImpl: completion(JSON.stringify({ results: [{ id: point.id, state, evidence: [1], note: '只引用一份' }] })),
    });
    assert.equal(result.state, 'unverified');
  }
});

test('M3：两个证据矛盾 → conflict；一个证据矛盾保持 unverified', async () => {
  const conflict = JSON.stringify({ results: [{ id: point.id, state: 'conflict', evidence: [2, 1], note: '参数不同' }] });
  const [result] = await verifyTaskPoints(env, task, [point], [], [], undefined, { provider, fetchImpl: completion(conflict) });
  assert.equal(result.state, 'conflict');
  assert.equal(result.url, hits[1].url);
  const [one] = await verifyTaskPoints(env, task, [point], [], [], undefined, {
    provider: { id: 'one', search: async () => hits.slice(0, 1) }, fetchImpl: completion(conflict),
  });
  assert.equal(one.state, 'unverified');
});

test('M3：搜索为空、抓取失败、模型失败均诚实保持 unverified', async () => {
  const [empty] = await verifyTaskPoints(env, task, [point], [], [], undefined, {
    provider: { id: 'empty', search: async () => [] }, fetchImpl: completion('{}'),
  });
  assert.equal(empty.state, 'unverified');
  assert.equal(empty.url, null);
  let modelCalled = false;
  const failedFetch = (async (url: string | URL) => {
    if (isPath(String(url), '/family/chat')) { modelCalled = true; return chatOk('{}'); }
    return new Response('failed', { status: 503 });
  }) as typeof fetch;
  const [failed] = await verifyTaskPoints(env, task, [point], [], [], undefined, { provider, fetchImpl: failedFetch });
  assert.equal(failed.state, 'unverified');
  assert.equal(modelCalled, false);
  const [modelFailure] = await verifyTaskPoints(env, task, [point], [], [], undefined, {
    provider,
    fetchImpl: (async (url: string | URL) => {
      if (isPath(String(url), '/family/chat')) return new Response('offline', { status: 503 });
      return new Response('证据', { headers: { 'content-type': 'text/plain' } });
    }) as typeof fetch,
  });
  assert.equal(modelFailure.state, 'unverified');
  assert.match(modelFailure.note, /模型调用失败/);
});

test('M3：过滤私网/凭据候选，验证模型输入为真实字符预算且保留全部知识点', async () => {
  const malicious: SearchProvider = { id: 'bad', search: async () => [
    { title: '本地', url: 'http://127.0.0.1/admin', snippet: '' },
    { title: '私网', url: 'https://user:pass@10.0.0.1/x', snippet: '' },
  ] };
  const [filtered] = await verifyTaskPoints(env, task, [point], [], [], undefined, { provider: malicious, fetchImpl: completion('{}') });
  assert.equal(filtered.url, null);

  const manyPoints = Array.from({ length: 20 }, (_, i) => ({ ...point, id: `t1#p${i}`, content: `知识点${i}` }));
  const manyHits = Array.from({ length: 40 }, (_, i) => ({ title: `证据${i}`, url: `https://h${i}.example.com/doc`, snippet: '' }));
  let payload = '';
  const fetchImpl = (async (url: string | URL, init?: RequestInit) => {
    if (isPath(String(url), '/family/chat')) {
      payload = String((JSON.parse(String(init?.body)) as { messages: Array<{ content: string }> }).messages[1].content);
      return chatOk('{"results":[]}');
    }
    return new Response('证'.repeat(1800), { headers: { 'content-type': 'text/plain' } });
  }) as typeof fetch;
  const manyProvider: SearchProvider = { id: 'many', search: async query => {
    const index = Number(/知识点(\d+)/.exec(query)?.[1] ?? 0);
    return manyHits.slice(index * 2, index * 2 + 2);
  } };
  const results = await verifyTaskPoints(env, task, manyPoints, [], [], undefined, { provider: manyProvider, fetchImpl });
  assert.equal(results.length, 20);
  assert.ok(results.every(result => result.state === 'unverified'));
  assert.ok(payload.length <= 60_000, `实际 payload 长度 ${payload.length}`);
  for (const item of manyPoints) assert.ok(payload.includes(item.id), `预算截断不得丢失 ${item.id}`);
});

test('M3：AbortSignal 在搜索后仍能硬中断', async () => {
  const controller = new AbortController();
  await assert.rejects(verifyTaskPoints(env, task, [point], [], [], controller.signal, {
    provider: { id: 'abort', search: async () => { controller.abort(); return hits; } },
    fetchImpl: completion('{}'),
  }), /停止/);
});

test('SearchProvider：DDG HTML 解析与 SearXNG JSON 解析', async () => {
  const html = `<div class="result"><a class="result__a" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fdocs.example.com%2Fa">文档</a><a class="result__snippet">摘要</a></div>`;
  const ddgFetch = (async (url: string | URL) => {
    assert.match(String(url), /html\.duckduckgo\.com/);
    return new Response(html);
  }) as typeof fetch;
  assert.deepEqual((await ddgProvider.search('query', undefined, ddgFetch))[0].url, 'https://docs.example.com/a');
  const searx = searxProvider('http://127.0.0.1:8080/search');
  const searxFetch = (async (url: string | URL) => {
    const parsed = new URL(String(url));
    assert.equal(parsed.pathname, '/search/search');
    assert.equal(parsed.searchParams.get('format'), 'json');
    return Response.json({ results: [{ title: '结果', url: 'https://docs.example.com/b', content: '摘要' }] });
  }) as typeof fetch;
  assert.equal((await searx.search('query', undefined, searxFetch))[0].title, '结果');
  assert.throws(() => searxProvider('file:///tmp/search'), /HTTP/);
});

// 上限没了的话这个用例会一直等下去：给它 5 秒真实时间，超时按失败算
test('搜索：带任务信号时同样最多等 12 秒——搜索引擎没响应就放弃这一条，任务本身不被中止', { timeout: 5000 }, async () => {
  // 真等 12 秒太慢：把计时器换成可以手动拨的假计时器
  mock.timers.enable({ apis: ['setTimeout'] });
  try {
    const providers: Array<[string, SearchProvider]> = [['DuckDuckGo', ddgProvider], ['SearXNG', searxProvider('http://127.0.0.1:8080')]];
    for (const [name, provider] of providers) {
      const task = new AbortController();
      // 模拟连不上的搜索引擎：请求发出去后一直不回话，直到被中止
      const neverAnswers = ((_url: string | URL, init?: RequestInit) => new Promise((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(init.signal?.reason), { once: true });
      })) as typeof fetch;
      let settled = false;
      const outcome = provider.search('查询词', task.signal, neverAnswers).then(() => '返回了', (error: Error) => error);
      void outcome.then(() => { settled = true; });
      await new Promise<void>(resolve => setImmediate(resolve)); // 让请求先发出去、开始计时
      mock.timers.tick(11_999);
      assert.equal(settled, false, `${name}：还不到 12 秒就不该放弃`);
      mock.timers.tick(1);
      const result = await outcome;
      assert.match(String((result as Error).message), /请求超时/, `${name}：等到上限才放弃`);
      assert.equal(task.signal.aborted, false, `${name}：放弃搜索不等于中止任务`);
    }
  } finally {
    mock.timers.reset();
  }
});
