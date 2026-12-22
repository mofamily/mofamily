import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createMoChannelApi } from '../src/preload/api.ts';
import { assertPublicHttpUrl, externalHostAllowed, fetchPublicHttp, publicHttpUrl, resolvePublicAddress } from '../src/core/url-policy.ts';

test('URL 边界：只允许不含凭据的公网 HTTP(S)，拒绝私网/环回/保留地址', () => {
  for (const url of [
    'https://example.com/a', 'http://8.8.8.8/dns', 'https://docs.example.com.',
  ]) assert.ok(publicHttpUrl(url), url);
  for (const url of [
    'javascript:alert(1)', 'file:///etc/passwd', 'https://user:pass@example.com/',
    'http://localhost/', 'http://localhost./', 'http://api.localhost/',
    'http://127.0.0.1/', 'http://2130706433/', 'http://10.1.2.3/', 'http://172.16.0.1/',
    'http://172.31.255.255/', 'http://192.168.1.1/', 'http://169.254.1.1/',
    'http://100.64.0.1/', 'http://198.18.0.1/', 'http://198.51.100.2/',
    'http://203.0.113.2/', 'http://0.0.0.0/', 'http://224.0.0.1/', 'http://[::1]/',
  ]) assert.equal(publicHttpUrl(url), null, url);
  assert.throws(() => assertPublicHttpUrl('ftp://example.com/file'), /公网/);
});

test('resolvePublicAddress：解析结果混入私网即整体拒绝，字面私网 IP 拒绝', async () => {
  await assert.rejects(
    resolvePublicAddress('mixed.example', async () => [{ address: '93.184.216.34', family: 4 }, { address: '127.0.0.1', family: 4 }]),
    /非公网/,
  );
  await assert.rejects(resolvePublicAddress('10.0.0.1'), /不是公网/);
  const ok = await resolvePublicAddress('93.184.216.34');
  assert.equal(ok.address, '93.184.216.34');
});

test('resolvePublicAddress：公网 IPv6 不再被误拦，优先 IPv4，特殊用途 IPv6 段仍拒绝', async () => {
  // 双栈域名（中国移动 IPv6 + IPv4）：此前任一 IPv6 都被判非公网，整站被拦。
  const dual = await resolvePublicAddress('dual.example', async () => [
    { address: '2409:8c20:818:11d::123', family: 6 }, { address: '183.194.191.70', family: 4 },
  ]);
  assert.equal(dual.address, '183.194.191.70');
  // 只有 AAAA 记录时走 IPv6。
  const v6only = await resolvePublicAddress('v6.example', async () => [{ address: '240e:1::1', family: 6 }]);
  assert.equal(v6only.address, '240e:1::1');
  assert.equal(v6only.family, 6);
  // 解析结果混入非公网 IPv6 仍整体拒绝，且报错带出实际地址。
  await assert.rejects(
    resolvePublicAddress('bad.example', async () => [{ address: '183.194.191.70', family: 4 }, { address: 'fd00::1', family: 6 }]),
    /非公网地址（183\.194\.191\.70, fd00::1）/,
  );
  for (const public6 of ['2409:8c20:818:11d::123', '240e:1::1', '2001:4860:4860::8888', '::ffff:8.8.8.8', '64:ff9b::808:808', '2002:506:708::1']) {
    assert.equal((await resolvePublicAddress(public6)).address, public6, public6);
  }
  for (const blocked6 of ['::', '::1', 'fc00::1', 'fd00::1', 'fe80::1', 'ff02::1', '2001:db8::1', '2001::1', '3fff::1', '::ffff:127.0.0.1', '::ffff:10.0.0.1', '64:ff9b::a00:1', '2002:a00:1::']) {
    await assert.rejects(resolvePublicAddress(blocked6), /不是公网/, blocked6);
  }
});

test('fetchPublicHttp：注入传输下重定向逐跳复检，私网跳板被拒', async () => {
  const hops: string[] = [];
  const fetchImpl = (async (url: string | URL) => {
    hops.push(String(url));
    if (String(url) === 'https://example.com/start') {
      return new Response(null, { status: 302, headers: { location: 'http://127.0.0.1/admin' } });
    }
    return new Response('ok');
  }) as typeof fetch;
  await assert.rejects(fetchPublicHttp('https://example.com/start', {}, fetchImpl), /公网/);
  assert.deepEqual(hops, ['https://example.com/start']);

  const ok = await fetchPublicHttp('https://example.com/start', {}, (async (url: string | URL) => {
    if (String(url) === 'https://example.com/start') {
      return new Response(null, { status: 302, headers: { location: '/final' } });
    }
    return new Response('done');
  }) as typeof fetch);
  assert.equal(await ok.text(), 'done');
});

test('open-external：仅白名单主机及其子域，域名后缀伪造不放行', () => {
  const allowed = ['bilibili.com', 'docs.example.com', 'youtu.be'];
  assert.equal(externalHostAllowed('https://www.bilibili.com/video/BV1', allowed), true);
  assert.equal(externalHostAllowed('https://docs.example.com./guide', allowed), true);
  assert.equal(externalHostAllowed('https://sub.docs.example.com/guide', allowed), true);
  assert.equal(externalHostAllowed('https://evilbilibili.com/', allowed), false);
  assert.equal(externalHostAllowed('https://docs.example.com.evil.example/', allowed), false);
  assert.equal(externalHostAllowed('https://example.com/', allowed), false);
  assert.equal(externalHostAllowed('file:///tmp/a', allowed), false);
  assert.equal(externalHostAllowed('http://127.0.0.1/', allowed), false);
});

test('preload：固定动作集与固定通道，不暴露 invoke/任意 channel', async () => {
  const calls: Array<{ channel: string; payload?: unknown }> = [];
  const listeners = new Map<string, (event: unknown, payload: unknown) => void>();
  const api = createMoChannelApi({
    invoke: async (channel, payload) => { calls.push({ channel, payload }); return { ok: true }; },
    on: (channel, listener) => { listeners.set(channel, listener); },
  });
  assert.deepEqual(Object.keys(api).sort(), [
    'agentDelete', 'agentList', 'agentRoutes', 'agentSave', 'agentTest',
    'appSettingsGet', 'appSettingsSet', 'decide', 'detect', 'mofangBindings', 'mofangRebind', 'mofangSessions', 'mofangTest', 'mofangUnbind',
    'onNativeThemeChanged', 'onState', 'onStatus', 'onTaskLog', 'openExternal', 'pickDir', 'pickFile', 'reanalyze', 'run', 'runBatch', 'setTheme',
    'skillPrompts', 'snapshot', 'stop', 'taskDetail', 'workspaceStats',
  ].sort());
  assert.equal('invoke' in api, false);
  await api.detect('https://example.com');
  await api.run('a.md');
  await api.runBatch(['a.md', 'b.md']);
  await api.stop('t1');
  await api.decide({ taskId: 't1', decision: 'approved', target: 'archive' });
  await api.reanalyze('t1');
  await api.reanalyze('t1', 'mofang');
  await api.reanalyze('t1', 'qoder');
  await api.agentList();
  await api.agentSave({ id: 'qoder' });
  await api.agentDelete('qoder');
  await api.agentTest({ id: 'qoder' });
  await api.agentRoutes({ analyze: 'qoder' });
  await api.taskDetail('t1');
  await api.snapshot();
  await api.setTheme('dark');
  await api.openExternal('https://example.com');
  await api.pickFile();
  // 工具随安装包提供，不联网安装：渲染层没有「安装 / 下载工具」这类动作。
  assert.equal('prepareTools' in api, false);
  assert.equal('cancelTools' in api, false);
  assert.ok(!calls.some(call => /tools/i.test(call.channel)));
  assert.ok(calls.every(call => call.channel.startsWith('mochannel:')));
  let state: unknown = null;
  api.onState(value => { state = value; });
  listeners.get('mochannel:state')?.({}, { tasks: [] });
  assert.deepEqual(state, { tasks: [] });
  // 系统深浅色变化（2026-12 主题同步）：同样只挂固定通道，回调只收到一个布尔值
  let dark: unknown = null;
  api.onNativeThemeChanged(value => { dark = value; });
  listeners.get('mochannel:native-theme')?.({}, true);
  assert.equal(dark, true);
});

test('preload：缺 target/空来源/未知动作在 IPC 前拒绝', async () => {
  let invoked = 0;
  const api = createMoChannelApi({ invoke: async () => { invoked++; }, on: () => {} });
  assert.throws(() => api.decide({ taskId: 't1', decision: 'approved', target: undefined as unknown as 'archive' }), /target/);
  assert.throws(() => api.decide({ taskId: 't1', decision: 'invalid' as 'approved', target: 'mokb' }), /decision/);
  assert.throws(() => api.runBatch([]), /批量来源/);
  assert.throws(() => api.run('  '), /来源/);
  assert.throws(() => api.stop(''), /taskId/);
  assert.throws(() => api.reanalyze('', 'qoder'), /taskId/);
  assert.throws(() => api.reanalyze('t1', ''), /agentId/);
  assert.throws(() => api.agentSave(null), /档案/);
  assert.throws(() => api.agentDelete(''), /agent id/);
  assert.throws(() => api.agentRoutes({}), /只能修改/);
  assert.throws(() => api.agentRoutes({ refine: 'x' }), /只能修改/);
  assert.throws(() => api.mofangUnbind(''), /source/);
  assert.throws(() => api.mofangSessions(''), /workdir/);
  assert.throws(() => api.mofangRebind({ source: '' }), /source/);
  assert.equal(invoked, 0);
});
