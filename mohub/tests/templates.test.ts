// T4.4 任务模板测试：回环 / 归一化清洗 / 增删 / 名称缺省 / 空指令拒绝。

import assert from 'node:assert/strict';
import { test } from 'node:test';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { readTemplates, addTemplate, removeTemplate, normalizeTemplates } from '../src/service/templates.ts';

function fixtureFile(): string {
  return path.join(os.tmpdir(), `mohub-tpl-${process.pid}-${Math.random().toString(36).slice(2)}.json`);
}

test('readTemplates：文件缺失 = 空列表（正常态不报错）', async () => {
  assert.deepEqual(await readTemplates(fixtureFile()), []);
});

test('addTemplate → readTemplates：回环持久化 + 名称缺省取指令前 15 字', async () => {
  const file = fixtureFile();
  const long = '继续开发 approval_mode 的回退逻辑并补齐测试用例';
  const list = await addTemplate('', long, file);
  assert.equal(list.length, 1);
  assert.equal(list[0].name, `${long.slice(0, 15)}…`, '名称缺省 = 指令前 15 字 + 省略号');
  assert.equal((await readTemplates(file))[0].instruction, long, '落盘后可读回');
});

test('addTemplate：空指令抛明确错误（不落空模板）', async () => {
  const file = fixtureFile();
  await assert.rejects(() => addTemplate('x', '   ', file), /不能为空/);
});

test('addTemplate ×2 → removeTemplate：删除按 id 幂等', async () => {
  const file = fixtureFile();
  await addTemplate('模板A', '指令A', file);
  const list = await addTemplate('模板B', '指令B', file);
  assert.equal(list.length, 2);
  const next = await removeTemplate(list[0].id, file);
  assert.deepEqual(next.map(t => t.name), ['模板B']);
  // 再删同一个 id——幂等不报错
  assert.deepEqual(await removeTemplate(list[0].id, file), next);
});

test('normalizeTemplates：脏数据清洗（非法条目过滤/缺字段回落）', () => {
  const cleaned = normalizeTemplates({
    templates: [
      { id: 'a', instruction: '合法指令', name: '  ', created_at: 'bad-date' },
      { instruction: '' }, // 无正文——过滤
      'not-an-object',
      { instruction: '  带空白的指令  ' }, // name 缺省、id 自动生成、指令 trim
      null,
    ],
  });
  assert.equal(cleaned.length, 2);
  assert.equal(cleaned[0].name, `${'合法指令'.slice(0, 15)}…`);
  assert.ok(!Number.isNaN(new Date(cleaned[0].created_at).getTime()));
  assert.ok(cleaned[1].id.length >= 32);
  assert.equal(cleaned[1].instruction, '带空白的指令');
});

test('normalizeTemplates：非对象输入按空处理', () => {
  assert.deepEqual(normalizeTemplates('garbage'), []);
  assert.deepEqual(normalizeTemplates({ templates: 'nope' }), []);
});
