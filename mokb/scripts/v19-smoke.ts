// V19 冒烟脚本（留档可复跑）——单页工作台端到端验证，隔离环境（临时库 + 临时文档 + 随机端口）。
// 覆盖：settings 入库与 notifyEnabled 回传 / 双源扫描（目录源 + 单文件源 + 深层目录）/
// 检索（zg + prefixes 源过滤）/ 文件树 / 操作历史 / 时间线分页 /
// 默认源 prefix='' 专项回归（source-reset 与 source-delete 三选）/ 显式空 sources 不复活傀儡源。
// 运行：node --experimental-strip-types scripts/v19-smoke.ts
// 依赖：zg CLI 全局可用（步骤 4 检索断言需要；zg 缺失会在该步 FAIL 并提示）。

import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { KbStore } from '../src/core/kb-store.ts';
import { startService, type ServiceHandle } from '../src/service/server.ts';

interface Envelope<T> { v: number; ts: number; payload: T }

async function api<T>(base: string, token: string, method: string, pathname: string, query = '', body?: unknown): Promise<T> {
  const res = await fetch(`${base}${pathname}${query}`, {
    method,
    headers: { Authorization: `Bearer ${token}`, ...(body ? { 'Content-Type': 'application/json' } : {}) },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  assert.equal(res.status, 200, `${method} ${pathname} → HTTP ${res.status}`);
  const json = await res.json() as Envelope<T>;
  return json.payload;
}

async function main(): Promise<void> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'mokb-v19-smoke-'));
  const notesRoot = path.join(dir, 'notes');
  await fs.mkdir(path.join(notesRoot, 'l1', 'l2'), { recursive: true });
  await fs.writeFile(path.join(notesRoot, 'l1', 'l2', 'deep.md'), '# 深层文档\n\nV19 冒烟深层文件——树渲染 depth>=3 不断层。\n');
  await fs.writeFile(path.join(notesRoot, 'intro.md'), '# 墨镜\n\n调用观测审计：跨 agent 渠道与 token 总账。\n');
  const singlePath = path.join(dir, 'single.md');
  await fs.writeFile(singlePath, '# 单文件源\n\nV19 单文件源冒烟内容：墨库分片字符制验证。\n');

  const store = await KbStore.open(path.join(dir, 'kb.db'));
  const token = 'c'.repeat(64);
  const handle: ServiceHandle = await startService({ store, settingsFile: path.join(dir, 'kb-settings.json'), port: 0, token, env: {} });
  const base = `http://127.0.0.1:${handle.port}`;
  try {
    // 1. 首启：无 sources 键 → 兜底 docs 源（root 未 env 覆盖指向家族默认，本冒烟不扫描它）
    const boot = await api<{ sources: Array<{ prefix: string }> }>(base, token, 'GET', '/api/settings-get');
    assert.equal(boot.sources.length, 1, '首启兜底单源');
    assert.equal(boot.sources[0].prefix, '', '兜底源 prefix=""');

    // 2. settings-set：双源（目录 + 单文件）+ notifyEnabled=false 持久化
    const saved = await api<{ sources: Array<{ prefix: string; type: string }>; chunking: { maxChunkChars: number }; notifyEnabled: boolean }>(
      base, token, 'POST', '/api/settings-set', '',
      {
        sources: [
          { name: 'notes', root: notesRoot, ignores: ['.git', 'node_modules'], enabled: true, prefix: '' },
          { name: 'single', root: singlePath, type: 'file', ignores: [], enabled: true, prefix: 'single' },
        ],
        chunking: { extensions: ['.md', '.txt'], maxChunkChars: 2000, overlapChars: 200, minChunkChars: 100, headingLevel: 6 },
        notifyEnabled: false,
      },
    );
    assert.equal(saved.sources.length, 2, '双源落库');
    assert.equal(saved.sources[1].type, 'file', '单文件源 type 保留');
    assert.equal(saved.notifyEnabled, false, 'notifyEnabled 随 settings-set 回传');

    // 3. 扫描：双源 3 文档（intro / l1/l2/deep / single.md）——首扫全 created
    const scan = await api<{ docs: number; chunks: number; events: number }>(base, token, 'POST', '/api/scan', '', {});
    assert.equal(scan.docs, 3, `双源共 3 文档（实际 ${scan.docs}）`);
    assert.ok(scan.chunks >= 3, '分片入账');
    assert.ok(scan.events >= 3, '首扫 created 事件');

    // 4. 检索（zg）：prefixes=single 只返回单文件源命中
    const hitSingle = await api<{ latest: Array<{ doc_path: string }> }>(base, token, 'GET', '/api/search', `?q=${encodeURIComponent('冒烟')}&prefixes=single&limit=5`);
    assert.ok(hitSingle.latest.length >= 1, 'zg 命中单文件源（0 命中 → 检查 zg CLI 是否全局可用）');
    assert.ok(hitSingle.latest.every(h => h.doc_path.startsWith('single/')), 'prefixes 源过滤生效');

    // 5. 文件树：两棵树，深层目录（l1/l2/deep.md depth>=3）不断层
    const tree = await api<Array<{ prefix: string; docs: number }>>(base, token, 'GET', '/api/tree');
    assert.equal(tree.length, 2, '两棵树');
    const notesTree = tree.find(t => t.prefix === '');
    assert.ok(notesTree && notesTree.docs === 2, '目录源 2 文档');

    // 6. 操作历史 + 时间线分页
    const ops = await api<Array<{ kind: string }>>(base, token, 'GET', '/api/ops');
    assert.ok(ops.length >= 2, 'scan/search 均入操作历史');
    const tl = await api<{ events: unknown[]; total: number }>(base, token, 'GET', '/api/timeline-page', '?offset=0&limit=2');
    assert.ok(tl.events.length >= 1 && tl.events.length <= 2, '分页 limit 生效');
    assert.equal(tl.total, 3, '时间线总数 = 3 created');

    // 7. 默认源全量重建回归：source-reset prefix=''（清 2 文档）→ 重扫恢复
    const reset = await api<{ purged: number }>(base, token, 'POST', '/api/source-reset', '', { prefix: '' });
    assert.equal(reset.purged, 2, '默认源 2 文档被清（prefix="" 不被拒）');
    const rescan = await api<{ docs: number }>(base, token, 'POST', '/api/scan', '', {});
    assert.equal(rescan.docs, 3, '重扫恢复（单文件源未受影响）');

    // 8. 默认源删除三选回归：source-delete prefix='' disable → 配置保留
    const del = await api<{ sources: Array<{ prefix: string; enabled: boolean }> }>(base, token, 'POST', '/api/source-delete', '', { prefix: '', mode: 'disable' });
    assert.equal(del.sources.length, 2, 'disable 保留配置');
    assert.equal(del.sources.find(s => s.prefix === '')?.enabled, false, '默认源停用成功');

    // 9. 显式空 sources = 尊重删除：不复活傀儡 docs 源（首启引导态可达）
    const emptied = await api<{ sources: unknown[] }>(base, token, 'POST', '/api/settings-set', '', { sources: [] });
    assert.equal(emptied.sources.length, 0, '显式空 sources 保持为空');

    console.log('V19 冒烟：9/9 PASS');
  } finally {
    await handle.close();
    store.close();
    await fs.rm(dir, { recursive: true, force: true });
  }
}

main().then(
  () => process.exit(0),
  (e: unknown) => { console.error('V19 冒烟 FAIL:', e); process.exit(1); },
);
