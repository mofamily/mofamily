// T3.3 墨镜桥测试：registry 发现（fixture 分片）/ health 拉取（假端点）/ 余量映射。
// 假端点用 node:http 起真 HTTP（信封形态与墨镜 endpoints.ts 一致）——测试路径=生产路径。

import assert from 'node:assert/strict';
import { test } from 'node:test';
import http from 'node:http';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { envelope } from '@mofamily/kernel';
import {
  discoverMolens, fetchMolensHealth, healthToQuotaLevel, getMolensHealth, resetMolensHealthCache,
  type MolensHealthView,
} from '../src/service/molens-bridge.ts';

const NOW = new Date().toISOString();

/** registry entries fixture：molens 在跑（新鲜）+ 另一产品 + 过期条目。 */
async function fixtureRegistry(entries: Array<Record<string, unknown>>): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'mohub-registry-'));
  for (const [idx, entry] of entries.entries()) {
    await fs.writeFile(path.join(dir, `entry-${idx}.json`), JSON.stringify(entry), 'utf8');
  }
  return dir;
}

const FRESH_MOLENS = {
  id: 'molens', name: '墨镜 MoLens', port: 31330, capabilities: ['ledger'],
  dataDir: 'C:\\fake\\molens-data', lastSeen: NOW,
};

test('discoverMolens：新鲜分片命中墨镜，过期条目/坏分片跳过', async () => {
  const dir = await fixtureRegistry([
    FRESH_MOLENS,
    { id: 'momemo', port: 31310, dataDir: 'C:\\fake\\momemo', lastSeen: NOW },
    { id: 'molens-stale', port: 9999, dataDir: 'C:\\fake\\stale', lastSeen: '2020-01-01T00:00:00.000Z' },
    { bad: 'json 无 id 字段' },
  ]);
  const found = await discoverMolens(dir);
  assert.ok(found, '命中新鲜墨镜');
  assert.equal(found!.port, 31330);
  assert.equal(found!.tokenFile, path.join('C:\\fake\\molens-data', 'token'));
  // 只有过期墨镜 → null
  const staleOnly = await fixtureRegistry([{ id: 'molens', port: 1, dataDir: 'C:\\x', lastSeen: '2020-01-01T00:00:00.000Z' }]);
  assert.equal(await discoverMolens(staleOnly), null, '过期心跳不算运行中');
});

test('fetchMolensHealth：真信封端点拉取 + degraded→tight 建议', async () => {
  const server = http.createServer((req, res) => {
    const auth = req.headers.authorization ?? '';
    if (auth !== 'Bearer tok-123') {
      res.writeHead(401, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify(envelope({ error: { code: 'unauthorized', message: '令牌缺失或不匹配' } })));
      return;
    }
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify(envelope({ status: 'degraded', successRate: 0.72, calls: 50, windowHours: 24, lastTime: NOW })));
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as { port: number }).port;
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'mohub-token-'));
  const tokenFile = path.join(dir, 'token');
  await fs.writeFile(tokenFile, 'tok-123', 'utf8');

  try {
    const view = await fetchMolensHealth({ port, tokenFile });
    assert.equal(view.available, true);
    assert.equal(view.status, 'degraded');
    assert.equal(view.successRate, 0.72);
    assert.equal(view.suggestedLevel, 'tight', 'degraded → 余量感知建议 tight');
  } finally {
    server.close();
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('fetchMolensHealth：令牌缺失/端点不可达 → available:false 不抛', async () => {
  const missingToken = await fetchMolensHealth({ port: 1, tokenFile: path.join(os.tmpdir(), 'no-such-token-file') });
  assert.equal(missingToken.available, false);
  assert.ok(missingToken.error?.includes('令牌不可读'));

  const refused = await fetchMolensHealth({ port: 1, tokenFile: path.join(os.tmpdir(), 'no-such-token-file-2'), fetchFn: (async () => { throw new Error('ECONNREFUSED'); }) as typeof fetch });
  assert.equal(refused.available, false, '连接拒绝静默（墨镜没跑是常态）');
});

test('healthToQuotaLevel：映射纯函数（degraded→tight；healthy/no_data/未发现→保持手动）', () => {
  const view = (patch: Partial<MolensHealthView>): MolensHealthView => ({
    available: true, suggestedLevel: null, fetchedAt: NOW, ...patch,
  });
  assert.equal(healthToQuotaLevel(view({ status: 'degraded' })), 'tight');
  assert.equal(healthToQuotaLevel(view({ status: 'healthy' })), null, '健康不自动升档');
  assert.equal(healthToQuotaLevel(view({ status: 'no_data' })), null);
  assert.equal(healthToQuotaLevel(view({ available: false })), null);
  assert.equal(healthToQuotaLevel(null), null);
});

test('getMolensHealth：未发现墨镜 → available:false（60s 缓存生效）', async () => {
  resetMolensHealthCache();
  const dir = await fixtureRegistry([{ id: 'momemo', port: 31310, dataDir: 'C:\\x', lastSeen: NOW }]);
  const first = await getMolensHealth({ entriesDir: dir });
  assert.equal(first.available, false);
  assert.ok(first.error?.includes('registry 未发现墨镜'));
  const second = await getMolensHealth({ entriesDir: dir, force: false });
  assert.equal(second.fetchedAt, first.fetchedAt, '缓存命中（同一次拉取）');
  const forced = await getMolensHealth({ entriesDir: dir, force: true });
  assert.ok(forced.fetchedAt >= first.fetchedAt);
  resetMolensHealthCache();
});
