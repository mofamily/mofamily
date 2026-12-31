// 主进程运行日志回归（2026-12-28）：关键事件写进 <dataDir>/logs/molens-YYYY-MM-DD.log，能读回；旧日志启动时清理。
import assert from 'node:assert/strict';
import { test } from 'node:test';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { initLog, logInfo, logError, readRecentLog, flushLog, logsDirOf } from '../src/main/log.ts';

test('运行日志：写入 logs/molens-日期.log、读回最近 N 行、7 天前的旧文件启动时清掉', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'molens-log-test-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  await fs.mkdir(path.join(dir, 'logs'), { recursive: true });
  const old = path.join(dir, 'logs', 'molens-2026-01-01.log');
  await fs.writeFile(old, 'old line\n', 'utf8');
  const past = new Date(Date.now() - 10 * 86_400_000);
  await fs.utimes(old, past, past);

  await initLog(dir);
  assert.equal(logsDirOf(), path.join(dir, 'logs'));
  assert.equal(await fs.stat(old).catch(() => null), null, '7 天前的旧日志启动时清掉');

  logInfo('boot', '启动测试');
  logError('ingest', '采集失败测试');
  await flushLog();
  const text = await readRecentLog(50);
  const lines = text.split('\n').filter(Boolean);
  assert.equal(lines.length, 2);
  assert.match(lines[0], /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}\.\d{3} \[INFO\] \[boot\] 启动测试$/);
  assert.match(lines[1], /\[ERROR\] \[ingest\] 采集失败测试$/);
  // 只读最近 1 行
  assert.equal((await readRecentLog(1)).split('\n').length, 1);
});
