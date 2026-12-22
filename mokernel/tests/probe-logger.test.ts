import assert from 'node:assert/strict';
import { test } from 'node:test';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { probeDir, probeProcess } from '../src/fs/probe.ts';
import { createLogger, type LogRecord } from '../src/log/logger.ts';

test('probeDir：识别目录、文件与不存在路径', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'mokernel-probe-'));
  try {
    const dir = await probeDir(root);
    assert.equal(dir.exists, true);
    assert.equal(dir.directory, true);
    assert.equal(dir.readable, true);
    assert.equal(dir.writable, true);
    const file = path.join(root, 'plain.txt');
    await fs.writeFile(file, 'x');
    assert.equal((await probeDir(file)).directory, false);
    assert.equal((await probeDir(path.join(root, 'missing'))).exists, false);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('probeProcess：使用结构化输出且不经过 shell', async () => {
  let command = '';
  let args: readonly string[] = [];
  const rows = await probeProcess(['qoder', 'missing'], {
    platform: 'win32',
    execFileImpl: (async (cmd: string, argv: readonly string[]) => {
      command = cmd;
      args = argv;
      return { stdout: '"Qoder.exe","123","Console","1","200 K"\r\n', stderr: '' };
    }) as never,
  });
  assert.equal(command, 'tasklist');
  assert.deepEqual(args, ['/FO', 'CSV', '/NH']);
  assert.deepEqual(rows[0], { name: 'qoder', running: true, pids: [123] });
  assert.deepEqual(rows[1], { name: 'missing', running: false, pids: [] });
});

test('logger：默认静默、脱敏、子作用域且 sink 异常不影响业务', () => {
  assert.doesNotThrow(() => createLogger().info('quiet'));
  const records: LogRecord[] = [];
  const logger = createLogger({ scope: 'mohub', sink: record => records.push(record) });
  logger.child('registry').info('registered', { token: 'secret', nested: { apiKey: 'secret' }, port: 31300 });
  assert.equal(records.length, 1);
  assert.equal(records[0].scope, 'mohub.registry');
  assert.equal(records[0].fields.token, '[Redacted]');
  assert.deepEqual(records[0].fields.nested, { apiKey: '[Redacted]' });
  assert.equal(records[0].fields.port, 31300);
  assert.doesNotThrow(() => createLogger({ sink: () => { throw new Error('disk full'); } }).error('ignored'));
});
