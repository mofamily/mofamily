// Trae 临时缓存归档器测试（2026-12-30 新增）
// 覆盖：可移植路径发现、只复制完整行、增量追加、删除后 finalized、适配器回读归档、watcher 自动复制。
import assert from 'node:assert/strict';
import { test } from 'node:test';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  discoverTraeCacheRoots,
  scanTraeArchiveOnce,
  startTraeArchiveWatcher,
  traeArchiveDir,
  traeCacheCandidates,
  traeDataDirOf,
} from '../src/core/sources/trae-archive.ts';
import { traeAdapter } from '../src/core/sources/adapters/trae.ts';
import { writeCursorState } from '../src/core/sources/adapters/state.ts';
import { discoverLocalSourcesDetailed } from '../src/core/sources/registry.ts';

const TASK = '6b34864b3ce91c294bc542ac';
const SESSION = '6b12ce63e7d686ee0e3dcb0d';

function metaRow() {
  return JSON.stringify({
    task_id: TASK, seq: 1, type: 'metadata',
    data: JSON.stringify({ session_id: SESSION, created_at: 1798604363613 }),
  });
}

function modelConfigRow(modelName: string, seq = 4) {
  return JSON.stringify({
    task_id: TASK, seq, type: 'model_config',
    data: JSON.stringify({ model_name: modelName, config_name: modelName.replace(/__\w+$/, '') }),
  });
}

function usageRow(seq = 71, promptTokens = 451624) {
  return JSON.stringify({
    task_id: TASK, seq, type: 'token_usage',
    data: JSON.stringify({
      prompt_tokens: promptTokens, completion_tokens: 1024, reasoning_tokens: 715,
      total_tokens: promptTokens + 1024, cache_read_input_tokens: 0, cache_creation_input_tokens: 0,
      max_tokens: 1000000, reply_to_message_id: TASK,
    }),
  });
}

async function fixture(t: { after: (fn: () => Promise<void> | void) => void }) {
  const base = await fs.mkdtemp(path.join(os.tmpdir(), 'molens-trae-arch-'));
  t.after(() => fs.rm(base, { recursive: true, force: true }));
  const home = path.join(base, 'home-zhangsan');
  const dataDir = path.join(base, 'data');
  const cacheRoot = path.join(home, '.trae-cn', 'hub_event_cache');
  const cacheDir = path.join(cacheRoot, 'TraeCode', 'user-1');
  await fs.mkdir(cacheDir, { recursive: true });
  const liveFile = path.join(cacheDir, TASK + '.jsonl');
  const env: NodeJS.ProcessEnv = {
    ...process.env, HOME: home, USERPROFILE: home, MOLENS_HOME: home, MOLENS_DATA_DIR: dataDir,
  };
  delete env.MOLENS_TRAE_CACHE_DIR;
  const archiveFile = path.join(traeArchiveDir(dataDir), 'trae-cn', 'TraeCode', 'user-1', TASK + '.jsonl');
  return { base, home, dataDir, cacheRoot, cacheDir, liveFile, env, archiveFile };
}

test('Trae 归档：按当前用户 home 发现源目录（换机/换用户名不写死路径，兼容国际版 .trae）', async t => {
  const fx = await fixture(t);
  const noHomeOverride = { ...fx.env };
  delete noHomeOverride.MOLENS_HOME;
  const roots = await discoverTraeCacheRoots(noHomeOverride);
  assert.deepEqual(roots, [{ channel: 'trae-cn', root: fx.cacheRoot }]);
  assert.equal(traeDataDirOf(fx.env), fx.dataDir);

  // 另一台机器：不同 home + 国际版 ~/.trae
  const otherHome = path.join(fx.base, 'home-lisi');
  const otherRoot = path.join(otherHome, '.trae', 'hub_event_cache');
  await fs.mkdir(path.join(otherRoot, 'TraeCode', 'user-9'), { recursive: true });
  const envOther = { ...fx.env, HOME: otherHome, USERPROFILE: otherHome, MOLENS_HOME: otherHome };
  const rootsOther = await discoverTraeCacheRoots(envOther);
  assert.deepEqual(rootsOther, [{ channel: 'trae', root: otherRoot }]);
  assert.ok(
    traeCacheCandidates(envOther).every(c => c.root.startsWith(otherHome)),
    '候选路径全部跟随当前用户 home，不写死用户名',
  );

  // MOLENS_TRAE_CACHE_DIR 可覆盖自定义/迁移后的缓存位置
  const custom = path.join(fx.base, 'custom-cache');
  await fs.mkdir(custom, { recursive: true });
  const rootsCustom = await discoverTraeCacheRoots({ ...envOther, MOLENS_TRAE_CACHE_DIR: custom });
  assert.ok(rootsCustom.some(r => r.root === custom && r.channel === 'custom'));
});

test('Trae 归档：只复制完整行（半行不复制），追加增量复制不重复', async t => {
  const fx = await fixture(t);
  const header = metaRow();
  const modelLine = modelConfigRow('deepseek-v4.1-flash-1214__max', 4);
  const usage = usageRow(71);

  // 只有半行：一个字节都不进归档
  await fs.writeFile(fx.liveFile, header.slice(0, 24), 'utf8');
  let scan = await scanTraeArchiveOnce({ dataDir: fx.dataDir, env: fx.env });
  assert.equal(scan.liveFiles, 1);
  assert.equal(scan.copiedBytes, 0);
  assert.equal(await fs.stat(fx.archiveFile).catch(() => null), null, '半行不创建归档文件');

  // 补全首行 + 第二行 + 第三行半行 ⇒ 只归档前两条完整行
  await fs.appendFile(fx.liveFile, header.slice(24) + '\n' + modelLine + '\n' + usage.slice(0, 30), 'utf8');
  scan = await scanTraeArchiveOnce({ dataDir: fx.dataDir, env: fx.env });
  const expectedFirst = header + '\n' + modelLine + '\n';
  assert.equal(await fs.readFile(fx.archiveFile, 'utf8'), expectedFirst);
  assert.equal(scan.copiedBytes, Buffer.byteLength(expectedFirst));
  assert.equal(scan.archiveFiles, 1);

  // 源未变化：重复扫描不追加
  const again = await scanTraeArchiveOnce({ dataDir: fx.dataDir, env: fx.env });
  assert.equal(again.copiedBytes, 0);

  // 补完后半行 ⇒ 只追加新增的完整行，不重复前两行
  await fs.writeFile(fx.liveFile, expectedFirst + usage + '\n', 'utf8');
  scan = await scanTraeArchiveOnce({ dataDir: fx.dataDir, env: fx.env });
  assert.equal(scan.copiedBytes, Buffer.byteLength(usage + '\n'));
  assert.equal(await fs.readFile(fx.archiveFile, 'utf8'), expectedFirst + usage + '\n');
});

test('Trae 归档：临时文件被删除后归档保留并标记 finalized；同名文件再现继续增量', async t => {
  const fx = await fixture(t);
  const lines = [metaRow(), modelConfigRow('deepseek-v4.1-flash-1214__max', 4), usageRow(71)];
  await fs.writeFile(fx.liveFile, lines.join('\n') + '\n', 'utf8');
  let scan = await scanTraeArchiveOnce({ dataDir: fx.dataDir, env: fx.env });
  assert.equal(scan.copiedFiles, 1);
  const archived = await fs.readFile(fx.archiveFile, 'utf8');

  await fs.rm(fx.liveFile);
  scan = await scanTraeArchiveOnce({ dataDir: fx.dataDir, env: fx.env });
  assert.equal(scan.finalized, 1);
  assert.equal(await fs.readFile(fx.archiveFile, 'utf8'), archived, '源文件删除不影响归档内容');
  const indexFile = path.join(traeArchiveDir(fx.dataDir), 'index.json');
  const index = JSON.parse(await fs.readFile(indexFile, 'utf8')) as {
    tasks: Record<string, { finalizedAt: string | null; bytes: number }>;
  };
  const entry = Object.values(index.tasks)[0];
  assert.ok(entry.finalizedAt, '源文件消失 = 任务结束，标记 finalizedAt');
  assert.equal(entry.bytes, Buffer.byteLength(archived));

  // 同名文件再次出现（任务续写/恢复）⇒ 清除 finalizedAt 并只追加新增完整行
  const extra = usageRow(101, 1000);
  await fs.writeFile(fx.liveFile, archived + extra + '\n', 'utf8');
  scan = await scanTraeArchiveOnce({ dataDir: fx.dataDir, env: fx.env });
  assert.equal(scan.copiedBytes, Buffer.byteLength(extra + '\n'));
  const index2 = JSON.parse(await fs.readFile(indexFile, 'utf8')) as {
    tasks: Record<string, { finalizedAt: string | null }>;
  };
  assert.equal(Object.values(index2.tasks)[0].finalizedAt, null);
});

test('Trae 归档：源文件被重写变小（同名任务重新生成）时归档跟随重建，不卡在旧偏移', async t => {
  const fx = await fixture(t);
  const first = [metaRow(), modelConfigRow('deepseek-v4.1-flash-1214__max', 4), usageRow(71)].join('\n') + '\n';
  await fs.writeFile(fx.liveFile, first, 'utf8');
  let scan = await scanTraeArchiveOnce({ dataDir: fx.dataDir, env: fx.env });
  assert.equal(scan.copiedFiles, 1);
  assert.equal(await fs.readFile(fx.archiveFile, 'utf8'), first);

  // 同名文件被重写为更短的新内容（如任务缓存重新生成）
  const rewritten = [metaRow(), usageRow(99, 1234)].join('\n') + '\n';
  assert.ok(Buffer.byteLength(rewritten) < Buffer.byteLength(first));
  await fs.writeFile(fx.liveFile, rewritten, 'utf8');
  scan = await scanTraeArchiveOnce({ dataDir: fx.dataDir, env: fx.env });
  assert.equal(scan.copiedFiles, 1, '源变小也必须触发重建复制');
  assert.equal(await fs.readFile(fx.archiveFile, 'utf8'), rewritten, '归档跟随新源内容（不再保留旧内容/卡在旧偏移）');
  const indexFile = path.join(traeArchiveDir(fx.dataDir), 'index.json');
  const index = JSON.parse(await fs.readFile(indexFile, 'utf8')) as { tasks: Record<string, { bytes: number }> };
  assert.equal(Object.values(index.tasks)[0].bytes, Buffer.byteLength(rewritten));
});

test('Trae 适配器：临时文件仍在时只读临时文件；删除后自动改读归档副本（幂等键不变）', async t => {
  const fx = await fixture(t);
  const modelName = 'deepseek-v4.1-flash-1214__max';
  await fs.writeFile(fx.liveFile, [metaRow(), modelConfigRow(modelName, 4), usageRow(71)].join('\n') + '\n', 'utf8');
  const scan = await scanTraeArchiveOnce({ dataDir: fx.dataDir, env: fx.env });
  assert.equal(scan.copiedFiles, 1);
  const stateFile = path.join(fx.dataDir, 'trae-state.json');

  // 临时文件 + 归档同时存在：只读临时文件，单轮不重复产出
  const liveRes = await traeAdapter.read({ stateFile, env: fx.env });
  assert.equal(liveRes.events.length, 1);
  assert.equal(liveRes.events[0].dedupeKey, `trae:${TASK}:71`);
  assert.equal(liveRes.events[0].model, modelName);
  await writeCursorState(stateFile, liveRes.state!);

  // Trae 删除临时文件：自动改读归档副本，历史不丢、幂等键一致（账本按 dedupeKey 去重）
  await fs.rm(fx.liveFile);
  const archRes = await traeAdapter.read({ stateFile, env: fx.env });
  assert.equal(archRes.events.length, 1);
  assert.equal(archRes.events[0].dedupeKey, `trae:${TASK}:71`);
  assert.equal(archRes.events[0].stableKey, `trae:${TASK}:71`);
  assert.equal(archRes.events[0].tokensIn, 451624);
  assert.equal(archRes.events[0].model, modelName);
  assert.equal(archRes.events[0].time, new Date(1798604363613).toISOString());
  assert.notEqual(archRes.pathsChanged, true, '任务结束切归档副本不算换机/路径变更');

  // 归档游标推进后不再重复产出
  await writeCursorState(stateFile, archRes.state!);
  const again = await traeAdapter.read({ stateFile, env: fx.env });
  assert.equal(again.events.length, 0);
});

test('Trae 适配器：临时缓存目录整个消失后 locate 仍返回归档位置可采', async t => {
  const fx = await fixture(t);
  await fs.writeFile(fx.liveFile, [metaRow(), modelConfigRow('m', 4), usageRow(71)].join('\n') + '\n', 'utf8');
  await scanTraeArchiveOnce({ dataDir: fx.dataDir, env: fx.env });
  await fs.rm(fx.cacheRoot, { recursive: true, force: true });
  assert.equal(await traeAdapter.locate(fx.env), traeArchiveDir(fx.dataDir));
  const res = await traeAdapter.read({ stateFile: path.join(fx.dataDir, 'trae-state.json'), env: fx.env });
  assert.equal(res.events.length, 1);
  assert.equal(res.events[0].dedupeKey, `trae:${TASK}:71`);
});

test('Trae 数据来源表展示路径 = 临时缓存目录 + 墨镜归档目录（不再显示 Trae 配置目录）', async t => {
  const fx = await fixture(t);
  const saved = {
    MOLENS_HOME: process.env.MOLENS_HOME, MOLENS_DATA_DIR: process.env.MOLENS_DATA_DIR,
    MOLENS_TRAE_CACHE_DIR: process.env.MOLENS_TRAE_CACHE_DIR,
  };
  t.after(() => {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k]; else process.env[k] = v;
    }
  });
  process.env.MOLENS_HOME = fx.home;
  process.env.MOLENS_DATA_DIR = fx.dataDir;
  delete process.env.MOLENS_TRAE_CACHE_DIR;
  await scanTraeArchiveOnce({ dataDir: fx.dataDir, env: fx.env });
  const detail = await discoverLocalSourcesDetailed();
  const trae = detail.find(d => d.id === 'trae');
  assert.ok(trae, 'Trae 在详细扫描结果中');
  assert.deepEqual(trae.paths, [fx.cacheRoot, traeArchiveDir(fx.dataDir)], '第一条是临时缓存 hub_event_cache，第二条是墨镜 trae-archive');
});

test('Trae 归档：watcher 运行中自动复制新写入的完整行', async t => {
  const fx = await fixture(t);
  const watcher = startTraeArchiveWatcher({ dataDir: fx.dataDir, env: fx.env, intervalMs: 120, debounceMs: 20 });
  t.after(() => watcher.stop());
  const line = usageRow(71) + '\n';
  await fs.writeFile(fx.liveFile, line, 'utf8');
  const deadline = Date.now() + 5000;
  let archived = '';
  while (Date.now() < deadline) {
    archived = await fs.readFile(fx.archiveFile, 'utf8').catch(() => '');
    if (archived === line) break;
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  assert.equal(archived, line);
});

test('Trae 归档：index.json 里的 ../ 路径被拒绝（不会写到归档根之外）', async t => {
  const fx = await fixture(t);
  // 在 dataDir 根下放一个「越界目标」文件：恶意 relative 若能逃出归档目录就会指向它
  const sentinel = path.join(fx.dataDir, 'evil.jsonl');
  await fs.mkdir(fx.dataDir, { recursive: true });
  await fs.writeFile(sentinel, 'sentinel', 'utf8');

  const archiveDir = traeArchiveDir(fx.dataDir);
  await fs.mkdir(archiveDir, { recursive: true });
  const maliciousIndex = {
    version: 1,
    tasks: {
      'trae-cn/../evil.jsonl': {
        channel: 'trae-cn', relative: '../evil.jsonl', bytes: 0, copiedAt: null, finalizedAt: null,
      },
      // channel 本身也带穿越
      'trae-cn/../../x.jsonl': {
        channel: '..', relative: 'x.jsonl', bytes: 0, copiedAt: null, finalizedAt: null,
      },
    },
  };
  await fs.writeFile(path.join(archiveDir, 'index.json'), JSON.stringify(maliciousIndex), 'utf8');

  const scan = await scanTraeArchiveOnce({ dataDir: fx.dataDir, env: fx.env });

  // 越界目标文件没有被改写，也没有多出越界产物
  assert.equal(await fs.readFile(sentinel, 'utf8'), 'sentinel', '越界目标文件不应被改写');
  assert.equal(await fs.stat(path.join(fx.dataDir, 'x.jsonl')).catch(() => null), null, '不应在归档根之外创建文件');
  assert.equal(scan.archiveFiles, 0, '恶意条目不应产生归档文件');

  // 再跑一轮（让索引有机会被写回）：越界目标仍不能被改写
  await scanTraeArchiveOnce({ dataDir: fx.dataDir, env: fx.env });
  assert.equal(await fs.readFile(sentinel, 'utf8'), 'sentinel', '多轮扫描后越界目标仍不能被改写');
  assert.equal(await fs.stat(path.join(fx.dataDir, 'x.jsonl')).catch(() => null), null, '多轮扫描仍不应在归档根之外创建文件');
});

