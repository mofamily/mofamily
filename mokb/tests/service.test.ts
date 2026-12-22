// 墨库 service 测试（T5.5）：dispatch 路由 + HTTP 服务器（鉴权/信封/静态/错误映射）。
// fixture：临时 docs 根（一个 md 文件）+ 内存式 KbStore（sql.js 不落盘）——zg 检索
// 依赖全局 CLI，search 用例只断言结构（0 hits 也返回四段式）。

import assert from 'node:assert/strict';
import { test } from 'node:test';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { KbStore } from '../src/core/kb-store.ts';
import { dispatchApi, scanAndAttribute, pathWithin } from '../src/service/routes.ts';
import { startService, type ServiceHandle } from '../src/service/server.ts';
import { FamilyError, SCHEMA_VERSION } from '@mofamily/kernel';
import { DEFAULT_IGNORES } from '../src/core/scanner.ts';
import { splitDocumentIntoChunks } from '../src/core/chunks.ts';
import type { KbSource } from '../src/core/kb-settings.ts';

async function fixture(): Promise<{ dir: string; docsRoot: string; sources: KbSource[]; store: KbStore }> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'mokb-service-'));
  const docsRoot = path.join(dir, 'docs');
  await fs.mkdir(path.join(docsRoot, 'molens'), { recursive: true });
  await fs.writeFile(path.join(docsRoot, 'molens', '墨镜.md'), [
    '# 墨镜 MoLens', '', '调用观测审计：跨 agent 的渠道/模型/token/失败总账。', '',
    '## 渠道', '', '- opencode 主转发口', '- atomcode AtomCode 口', '',
  ].join('\n'));
  const store = await KbStore.open(); // 内存库
  // V17 多源：默认源 prefix=''（与旧版单源 doc_path 完全一致）
  const sources: KbSource[] = [{ name: 'docs', root: docsRoot, ignores: [...DEFAULT_IGNORES], enabled: true, prefix: '' }];
  return { dir, docsRoot, sources, store };
}

test('dispatch：scan 落库 → docs/stats/projects/timeline 全链路', async () => {
  const ctx = await fixture();
  try {
    const scan = await dispatchApi({ store: ctx.store, sources: ctx.sources, method: 'POST', pathname: '/api/scan', searchParams: new URLSearchParams(), mofangProbe: async () => false }) as { docs: number; chunks: number; events: number };
    assert.equal(scan.docs, 1);
    assert.ok(scan.chunks >= 1);
    assert.ok(scan.events >= 1, '首扫产生 created 事件');

    const stats = await dispatchApi({ store: ctx.store, sources: ctx.sources, method: 'GET', pathname: '/api/stats', searchParams: new URLSearchParams() }) as { chunks: number; docs: number };
    assert.equal(stats.docs, 1);

    const docs = await dispatchApi({ store: ctx.store, sources: ctx.sources, method: 'GET', pathname: '/api/docs', searchParams: new URLSearchParams() }) as Array<{ doc_path: string; project: string }>;
    assert.equal(docs.length, 1);
    assert.equal(docs[0].doc_path.replace(/\\/g, '/'), 'molens/墨镜.md');

    const projects = await dispatchApi({ store: ctx.store, sources: ctx.sources, method: 'GET', pathname: '/api/projects', searchParams: new URLSearchParams() }) as Array<{ project: string; docs: number }>;
    assert.equal(projects[0].project, 'molens');

    const timeline = await dispatchApi({
      store: ctx.store, sources: ctx.sources, method: 'GET', pathname: '/api/timeline',
      searchParams: new URLSearchParams({ docPath: 'molens/墨镜.md' }),
    }) as Array<{ event: string }>;
    assert.ok(timeline.length >= 1);
    assert.equal(timeline[0].event, 'created');

    // 幂等二扫：内容未变 → 0 事件
    const rescan = await dispatchApi({ store: ctx.store, sources: ctx.sources, method: 'POST', pathname: '/api/scan', searchParams: new URLSearchParams(), mofangProbe: async () => false }) as { events: number };
    assert.equal(rescan.events, 0);

    // V19：操作历史（每次扫描/检索一条流水）
    const ops = await dispatchApi({ store: ctx.store, sources: ctx.sources, method: 'GET', pathname: '/api/ops', searchParams: new URLSearchParams() }) as Array<{ kind: string; text: string }>;
    assert.ok(ops.length >= 2, '两次扫描均入历史');
    assert.ok(ops.every(o => o.kind === 'scan'));

    // V19：文件树（一源一棵）
    const tree = await dispatchApi({ store: ctx.store, sources: ctx.sources, method: 'GET', pathname: '/api/tree', searchParams: new URLSearchParams() }) as Array<{ name: string; docs: number; tree: { children?: unknown[] } }>;
    assert.equal(tree.length, 1);
    assert.ok(tree[0].docs >= 1);
    assert.ok(Array.isArray(tree[0].tree.children));

    // V19：时间线分页（滚动加载 + 总数）
    const tlPage = await dispatchApi({ store: ctx.store, sources: ctx.sources, method: 'GET', pathname: '/api/timeline-page', searchParams: new URLSearchParams({ offset: '0', limit: '2' }) }) as { events: unknown[]; total: number };
    assert.ok(tlPage.events.length >= 1 && tlPage.events.length <= 2);
    assert.ok(tlPage.total >= 1);
  } finally {
    ctx.store.close();
    await fs.rm(ctx.dir, { recursive: true, force: true });
  }
});

test('dispatch：多源扫描（追加源带 prefix）+ graph-all/doc-chunks/settings 端点', async () => {
  const ctx = await fixture();
  try {
    // 追加第二源（prefix 源）——docs 根下建一个 mofang-src 目录
    const src2Root = path.join(ctx.dir, 'src2');
    await fs.mkdir(path.join(src2Root, 'guide'), { recursive: true });
    await fs.writeFile(path.join(src2Root, 'guide', '墨坊.md'), [
      '# 墨坊 MoForge', '', '类 Claude Code 本地 AI 编程助手。', '',
      '## 架构', '', '- core 引擎', '',
    ].join('\n'));
    const sources: KbSource[] = [
      ...ctx.sources,
      { name: 'mofang', root: src2Root, ignores: [...DEFAULT_IGNORES], enabled: true, prefix: 'mofang' },
    ];

    const scan = await dispatchApi({ store: ctx.store, sources, method: 'POST', pathname: '/api/scan', searchParams: new URLSearchParams(), mofangProbe: async () => false }) as { docs: number; perSource: Array<{ source: string; docs: number; error?: string }> };
    assert.equal(scan.docs, 2, '两源各一文档');
    assert.equal(scan.perSource.length, 2);

    const docs = await dispatchApi({ store: ctx.store, sources, method: 'GET', pathname: '/api/docs', searchParams: new URLSearchParams() }) as Array<{ doc_path: string; project: string }>;
    const prefixed = docs.find(d => d.doc_path.startsWith('mofang/'));
    assert.ok(prefixed, '追加源 doc_path 带 prefix');
    assert.equal(prefixed!.project, 'mofang', 'prefix 源按源名归项目');

    const graphAll = await dispatchApi({ store: ctx.store, sources, method: 'GET', pathname: '/api/graph-all', searchParams: new URLSearchParams() }) as { nodes: Array<{ id: string; kind: string }>; edges: unknown[]; hubs: Array<{ id: string; degree: number }> };
    assert.ok(graphAll.nodes.length >= 4, '全局图：两 doc + 两 project 节点');
    assert.equal(graphAll.hubs.length, 0, '无引用边 → 无枢纽（V18：belongs 结构边不计入枢纽度数）');

    const chunks = await dispatchApi({ store: ctx.store, sources, method: 'GET', pathname: '/api/doc-chunks', searchParams: new URLSearchParams({ docPath: 'mofang/guide/墨坊.md' }) }) as Array<{ doc_path: string; line_start: number }>;
    assert.ok(chunks.length >= 1, 'doc-chunks 端点返回分片元数据');
    assert.ok(chunks[0].line_start >= 1);
  } finally {
    ctx.store.close();
    await fs.rm(ctx.dir, { recursive: true, force: true });
  }
});

test('增量扫描：磁盘删除目录后清除旧分片、时间线与图谱关系', async () => {
  const ctx = await fixture();
  try {
    await fs.mkdir(path.join(ctx.docsRoot, 'removed'));
    await fs.writeFile(path.join(ctx.docsRoot, 'removed', '墨匣.md'), '# 墨匣\n\n旧产品内容。');
    const first = await dispatchApi({ store: ctx.store, sources: ctx.sources, method: 'POST', pathname: '/api/scan', searchParams: new URLSearchParams(), mofangProbe: async () => false }) as { docs: number };
    assert.equal(first.docs, 2);
    await fs.rm(path.join(ctx.docsRoot, 'removed'), { recursive: true });

    const scan = await dispatchApi({ store: ctx.store, sources: ctx.sources, method: 'POST', pathname: '/api/scan', searchParams: new URLSearchParams(), mofangProbe: async () => false }) as { docs: number; removedDocs: number };
    assert.equal(scan.removedDocs, 1);
    assert.equal(scan.docs, 1);
    assert.deepEqual(ctx.store.chunksOfDoc('removed/墨匣.md'), []);
    assert.ok(ctx.store.timelineOfDoc('removed/墨匣.md').some(e => e.event === 'removed'));
    assert.ok(!JSON.stringify(await dispatchApi({ store: ctx.store, sources: ctx.sources, method: 'GET', pathname: '/api/graph-all', searchParams: new URLSearchParams() })).includes('removed/墨匣.md'));
  } finally {
    ctx.store.close();
    await fs.rm(ctx.dir, { recursive: true, force: true });
  }
});

test('全量扫描：清空源内孤儿数据并重建，不影响其他源', async () => {
  const ctx = await fixture();
  try {
    const sources: KbSource[] = [...ctx.sources, { name: 'other', root: ctx.docsRoot, ignores: [...DEFAULT_IGNORES], enabled: true, prefix: 'other' }];
    await dispatchApi({ store: ctx.store, sources, method: 'POST', pathname: '/api/scan', searchParams: new URLSearchParams(), mofangProbe: async () => false, body: { prefixes: [''] } });
    await ctx.store.replaceDocChunks('removed/墨匣.md', splitDocumentIntoChunks('removed/墨匣.md', '# 墨匣\n\n旧产品内容。', '.md'), 'orphan');
    await ctx.store.recordTimeline('removed/墨匣.md', [{ chunk_id: 'old', event: 'created', time: new Date().toISOString(), source: 'scan', summary: '墨匣旧记录' }]);
    await dispatchApi({ store: ctx.store, sources, method: 'POST', pathname: '/api/scan', searchParams: new URLSearchParams(), mofangProbe: async () => false, body: { prefixes: ['other'] } });

    const full = await dispatchApi({ store: ctx.store, sources, method: 'POST', pathname: '/api/scan', searchParams: new URLSearchParams(), mofangProbe: async () => false, body: { prefixes: [''], mode: 'full' } }) as { docs: number; removedDocs: number };
    assert.equal(full.docs, 1);
    assert.deepEqual(ctx.store.chunksOfDoc('removed/墨匣.md'), []);
    assert.deepEqual(ctx.store.timelineOfDoc('removed/墨匣.md'), []);
    assert.ok(ctx.store.chunksOfDoc('other/molens/墨镜.md').length >= 1, '其他源不受全量扫描影响');
    assert.equal(ctx.store.docsList().length, 2);
  } finally {
    ctx.store.close();
    await fs.rm(ctx.dir, { recursive: true, force: true });
  }
});

test('dispatch：GET 语义校验与坏参数 → FamilyError', async () => {
  const ctx = await fixture();
  try {
    await assert.rejects(
      () => dispatchApi({ store: ctx.store, sources: ctx.sources, method: 'GET', pathname: '/api/scan', searchParams: new URLSearchParams() }),
      (error: unknown) => error instanceof FamilyError && (error as FamilyError & { status: number }).status === 405,
    );
    // V18：timeline 无 docPath → 全库全局变更流（空库返回空数组，不再报错）
    const globalTimeline = await dispatchApi({ store: ctx.store, sources: ctx.sources, method: 'GET', pathname: '/api/timeline', searchParams: new URLSearchParams() }) as unknown[];
    assert.ok(Array.isArray(globalTimeline));
    await assert.rejects(
      () => dispatchApi({ store: ctx.store, sources: ctx.sources, method: 'GET', pathname: '/api/nope', searchParams: new URLSearchParams() }),
      (error: unknown) => error instanceof FamilyError && (error as FamilyError & { status: number }).status === 404,
    );
    // open-doc 越界防护（默认源内向上逃逸）
    await assert.rejects(
      () => dispatchApi({
        store: ctx.store, sources: ctx.sources, method: 'POST', pathname: '/api/open-doc',
        searchParams: new URLSearchParams(), body: { docPath: '..\\..\\escape.md' },
      }),
      (error: unknown) => error instanceof FamilyError && /越界/.test((error as Error).message),
    );
  } finally {
    ctx.store.close();
    await fs.rm(ctx.dir, { recursive: true, force: true });
  }
});

test('pathWithin：源内/同级目录/上溯逃逸/盘根四种边界', () => {
  const root = path.resolve('G:/15_mofamily/docs');
  assert.equal(pathWithin(root, path.join(root, 'mokb', 'a.md')), true);
  assert.equal(pathWithin(root, `${root}-evil/a.md`), false, '同级前缀目录不得误判为源内');
  assert.equal(pathWithin(root, path.resolve(root, '../outside.md')), false, '.. 逃逸必须拒绝');
  assert.equal(pathWithin(path.parse(root).root, path.join(path.parse(root).root, 'any', 'a.md')), true, '盘根不能因重复分隔符误拒');
});

test('HTTP open-doc：编码后的 ../ 不能打开源外文件', async () => {
  const ctx = await fixture();
  let handle: ServiceHandle | null = null;
  try {
    handle = await startService({ store: ctx.store, settingsFile: path.join(ctx.dir, 'kb-settings.json'), port: 0, token: 'c'.repeat(64), env: { MOKB_DOCS_ROOT: ctx.docsRoot } });
    const base = `http://127.0.0.1:${handle.port}`;
    const res = await fetch(`${base}/api/open-doc`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${'c'.repeat(64)}`, 'content-type': 'application/json' },
      body: JSON.stringify({ docPath: '../outside.md' }),
    });
    assert.equal(res.status, 400);
    const json = await res.json() as { payload: { error: { message: string } } };
    assert.match(json.payload.error.message, /越界/);
  } finally {
    await handle?.close();
    ctx.store.close();
    await fs.rm(ctx.dir, { recursive: true, force: true });
  }
});

test('HTTP 服务：Bearer/信封/静态降级/404 错误映射 + settings 端点', async () => {
  const ctx = await fixture();
  let handle: ServiceHandle | null = null;
  try {
    const settingsFile = path.join(ctx.dir, 'kb-settings.json');
    // env 隔离：readKbSettings 的默认源 root 指向 fixture docs（否则默认 G:\15_mofamily\docs 会扫真实 244 文档）
    handle = await startService({ store: ctx.store, settingsFile, port: 0, token: 'b'.repeat(64), env: { MOKB_DOCS_ROOT: ctx.docsRoot } });
    const base = `http://127.0.0.1:${handle.port}`;
    const auth = { Authorization: `Bearer ${'b'.repeat(64)}` };

    const statsRes = await fetch(`${base}/api/stats`, { headers: auth });
    assert.equal(statsRes.status, 200);
    const statsJson = await statsRes.json() as { v: number; payload: { chunks: number } };
    assert.equal(statsJson.v, SCHEMA_VERSION.envelope);
    assert.equal(statsJson.payload.chunks, 0, '未扫描 → 空库');

    const noAuth = await fetch(`${base}/api/stats`);
    assert.equal(noAuth.status, 401);
    const badAuth = await fetch(`${base}/api/stats`, { headers: { Authorization: 'Bearer wrong' } });
    assert.equal(badAuth.status, 401);

    const notFound = await fetch(`${base}/api/nope`, { headers: auth });
    assert.equal(notFound.status, 404);

    // scan 走 POST + JSON body（body 兜底 query 的路径）
    const scanRes = await fetch(`${base}/api/scan`, { method: 'POST', headers: { ...auth, 'Content-Type': 'application/json' }, body: '{}' });
    assert.equal(scanRes.status, 200);
    const scanJson = await scanRes.json() as { payload: { docs: number } };
    assert.equal(scanJson.payload.docs, 1);

    const progressRes = await fetch(`${base}/api/scan-progress`, { headers: auth });
    assert.equal(progressRes.status, 200);
    const progressJson = await progressRes.json() as { payload: { phase: string; docs: number } | null };
    assert.equal(progressJson.payload?.phase, 'done', 'HTTP 嵌入模式可读取真实扫描进度');
    assert.equal(progressJson.payload?.docs, 1);

    const stopRes = await fetch(`${base}/api/scan-stop`, { method: 'POST', headers: auth });
    assert.equal(stopRes.status, 200);
    const stopJson = await stopRes.json() as { payload: { ok: boolean; aborted: boolean } };
    assert.deepEqual(stopJson.payload, { ok: true, aborted: false }, '无在跑扫描时停止动作诚实返回');

    // settings：get → set（加一源）→ get 反映新源
    const getRes = await fetch(`${base}/api/settings-get`, { headers: auth });
    const getJson = await getRes.json() as { payload: { sources: KbSource[] } };
    assert.equal(getJson.payload.sources.length, 1, '默认单源');

    const setRes = await fetch(`${base}/api/settings-set`, {
      method: 'POST', headers: { ...auth, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        sources: [...getJson.payload.sources, { name: 'extra', root: ctx.dir, ignores: [], enabled: true, prefix: 'extra' }],
        chunking: { extensions: ['.md', '.txt'], maxChunkChars: 2000, overlapChars: 100, minChunkChars: 50, headingLevel: 3 },
      }),
    });
    assert.equal(setRes.status, 200);
    const setJson = await setRes.json() as { payload: { sources: KbSource[]; chunking: { maxChunkChars: number; overlapChars: number; headingLevel: number } } };
    assert.equal(setJson.payload.sources.length, 2, 'settings-set 生效');
    assert.equal(setJson.payload.chunking.maxChunkChars, 2000, 'V19：分片配置（字符制）随 settings-set 生效');
    assert.equal(setJson.payload.chunking.overlapChars, 100);
    assert.equal(setJson.payload.chunking.headingLevel, 3);

    const reGet = await fetch(`${base}/api/settings-get`, { headers: auth });
    const reGetJson = await reGet.json() as { payload: { sources: KbSource[] } };
    assert.equal(reGetJson.payload.sources.length, 2, '内存态已更新');

    // 删除源三选（V19）：disable=停用保留
    const delRes = await fetch(`${base}/api/source-delete`, {
      method: 'POST', headers: { ...auth, 'Content-Type': 'application/json' },
      body: JSON.stringify({ prefix: 'extra', mode: 'disable' }),
    });
    assert.equal(delRes.status, 200);
    const delJson = await delRes.json() as { payload: { sources: KbSource[] } };
    assert.equal(delJson.payload.sources.find(s => s.prefix === 'extra')?.enabled, false, 'disable=停用保留配置');

    // 静态：无 renderer 构建 → 提示 JSON（service 先行不阻塞 UI）
    const rootRes = await fetch(`${base}/`);
    assert.equal(rootRes.status, 200);
    const rootJson = await rootRes.json() as { payload: { service: string; ui: boolean } };
    assert.equal(rootJson.payload.service, 'mokb');
    assert.equal(rootJson.payload.ui, false);
  } finally {
    await handle?.close();
    ctx.store.close();
    await fs.rm(ctx.dir, { recursive: true, force: true });
  }
});
