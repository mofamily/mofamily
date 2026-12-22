// M4 技能分区测试：frontmatter 解析 / 源库扫描 / 安装卸载（账本纪律）/ 同步三态。

import assert from 'node:assert/strict';
import { test } from 'node:test';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { skillsRoot } from '@mofamily/kernel';
import { scanSkillLibrary, installSkill, uninstallSkill, syncSkillStates, parseSkillFrontmatter, skillChecksum, readLedger, skillTargetPaths } from '../src/core/skills.ts';
import { normalizeSkillPack } from '@mofamily/kernel';

/** 构造源库 fixture：两个技能 + 一个无 SKILL.md 的工具目录 + 一个 .bak 备份。 */
async function fixtureLibrary(): Promise<string> {
  const lib = path.join(os.tmpdir(), `momemo-m4-lib-${process.pid}-${Math.random().toString(36).slice(2)}`);
  await fs.mkdir(path.join(lib, 'alpha-skill'), { recursive: true });
  await fs.writeFile(path.join(lib, 'alpha-skill', 'SKILL.md'), [
    '---',
    'name: alpha-skill',
    'description: 测试技能 Alpha 的功能描述。',
    'version: 1.0.0',
    '---',
    '',
    '# Alpha 流程',
  ].join('\n'), 'utf8');
  await fs.writeFile(path.join(lib, 'alpha-skill', 'SKILL.v0.9.0.md.bak'), '旧版本备份', 'utf8');
  await fs.mkdir(path.join(lib, 'beta-skill'), { recursive: true });
  await fs.writeFile(path.join(lib, 'beta-skill', 'SKILL.md'), [
    '---',
    'name: beta-skill',
    'description: 测试技能 Beta。',
    'version: 2.1.3',
    '---',
    '',
    '# Beta 流程',
  ].join('\n'), 'utf8');
  await fs.mkdir(path.join(lib, 'not-a-skill'), { recursive: true });
  await fs.writeFile(path.join(lib, 'not-a-skill', 'README.md'), '这是工具目录，不是技能', 'utf8');
  return lib;
}

async function fixtureEnv() {
  const lib = await fixtureLibrary();
  const home = path.join(os.tmpdir(), `momemo-m4-home-${process.pid}-${Math.random().toString(36).slice(2)}`);
  await fs.mkdir(home, { recursive: true });
  const ledger = path.join(home, 'installed-skills.json');
  return { lib, home, ledger };
}

test('parseSkillFrontmatter：合法/缺失/脏输入', () => {
  const front = parseSkillFrontmatter(['---', 'name: x', 'description: 描述', 'version: 1.2.3', '---', '正文'].join('\n'));
  assert.deepEqual(front, { name: 'x', description: '描述', version: '1.2.3' });
  assert.deepEqual(parseSkillFrontmatter('无 frontmatter 正文'), {});
  assert.deepEqual(parseSkillFrontmatter('---\nbroken'), {});
});

test('skillChecksum：同文本恒同指纹，不同文本不同', () => {
  assert.equal(skillChecksum('abc'), skillChecksum('abc'));
  assert.notEqual(skillChecksum('abc'), skillChecksum('abd'));
});

test('scanSkillLibrary：只收 SKILL.md 技能（工具目录/.bak 跳过），字段齐整', async () => {
  const lib = await fixtureLibrary();
  const packs = await scanSkillLibrary(lib);
  assert.deepEqual(packs.map(p => p.id), ['alpha-skill', 'beta-skill'], '按 id 排序');
  const alpha = packs[0];
  assert.equal(alpha.version, '1.0.0');
  assert.equal(alpha.description, '测试技能 Alpha 的功能描述。');
  assert.equal(alpha.checksum, skillChecksum(await fs.readFile(path.join(lib, 'alpha-skill', 'SKILL.md'), 'utf8')), 'checksum = sha1(SKILL.md)');
  assert.ok(alpha.sourceDir.endsWith('alpha-skill'));
});

test('installSkill：复制到目标 + 记账；源缺失抛明确错误', async () => {
  const { lib, home, ledger } = await fixtureEnv();
  const packs = await scanSkillLibrary(lib);
  await installSkill(packs[0], 'workbuddy', home, ledger);
  const copied = await fs.readFile(path.join(skillTargetPaths(home).workbuddy, 'alpha-skill', 'SKILL.md'), 'utf8');
  assert.ok(copied.includes('name: alpha-skill'), '目标文件内容与源一致');
  const records = await readLedger(ledger);
  assert.equal(records.length, 1);
  assert.equal(records[0].id, 'alpha-skill');
  assert.equal(records[0].target, 'workbuddy');
  // 源缺失场景：伪造 pack 指向不存在的目录
  const ghost = normalizeSkillPack({ id: 'ghost', sourceDir: path.join(lib, 'gone') });
  await assert.rejects(() => installSkill(ghost, 'workbuddy', home, ledger), /源技能文件缺失/);
});

test('syncSkillStates：available → synced → drift（源更新）→ removed 全链路', async () => {
  const { lib, home, ledger } = await fixtureEnv();
  const packs = await scanSkillLibrary(lib);
  const alpha = packs.find(p => p.id === 'alpha-skill')!;

  let views = await syncSkillStates(packs, 'workbuddy', home, ledger);
  assert.equal(views.find(v => v.pack.id === 'alpha-skill')!.state, 'available');

  await installSkill(alpha, 'workbuddy', home, ledger);
  views = await syncSkillStates(packs, 'workbuddy', home, ledger);
  assert.equal(views.find(v => v.pack.id === 'alpha-skill')!.state, 'synced');

  // 源更新（内容+版本变化）→ drift「源库已更新」
  await fs.writeFile(path.join(lib, 'alpha-skill', 'SKILL.md'), '---\nname: alpha-skill\ndescription: 新版描述。\nversion: 1.1.0\n---\n# 新内容', 'utf8');
  const packsNew = await scanSkillLibrary(lib);
  views = await syncSkillStates(packsNew, 'workbuddy', home, ledger);
  const drift = views.find(v => v.pack.id === 'alpha-skill')!;
  assert.equal(drift.state, 'drift');
  assert.ok(drift.note?.includes('源库已更新'));

  // 目标被外部改动 → drift「目标被外部改动」
  await fs.writeFile(path.join(skillTargetPaths(home).workbuddy, 'alpha-skill', 'SKILL.md'), '被外部改过', 'utf8');
  views = await syncSkillStates(packsNew, 'workbuddy', home, ledger);
  assert.ok(views.find(v => v.pack.id === 'alpha-skill')!.note?.includes('外部改动'));

  // 目标文件删除 → removed
  await fs.rm(path.join(skillTargetPaths(home).workbuddy, 'alpha-skill'), { recursive: true });
  views = await syncSkillStates(packsNew, 'workbuddy', home, ledger);
  assert.equal(views.find(v => v.pack.id === 'alpha-skill')!.state, 'removed');
});

test('uninstallSkill：删目录 + 摘账；账本外技能拒绝删除（owner 纪律）', async () => {
  const { lib, home, ledger } = await fixtureEnv();
  const packs = await scanSkillLibrary(lib);
  const beta = packs.find(p => p.id === 'beta-skill')!;
  await installSkill(beta, 'workbuddy', home, ledger);
  const destDir = path.join(skillTargetPaths(home).workbuddy, 'beta-skill');
  assert.ok(await fs.stat(path.join(destDir, 'SKILL.md')).then(() => true).catch(() => false), '安装后目录存在');

  // 账本外条目拒绝删除
  await assert.rejects(() => uninstallSkill('alpha-skill', 'workbuddy', home, ledger), /不是墨忆安装的/);

  await uninstallSkill('beta-skill', 'workbuddy', home, ledger, beta);
  assert.equal(await fs.stat(destDir).then(() => true).catch(() => false), false, '目录已移除');
  assert.deepEqual(await readLedger(ledger), [], '账本已摘除');
});

const realLibExists = await fs.stat(skillsRoot()).then(() => true).catch(() => false);

test('scanSkillLibrary：真实 14_skills（skip 保护——源库不可达时跳过）', { skip: !realLibExists }, async () => {
  const packs = await scanSkillLibrary();
  assert.ok(packs.length >= 2, '真实源库至少 2 个技能（本机 code-style-java/commit-review 等）');
  assert.ok(packs.every(p => p.checksum.length === 40), 'checksum 为 sha1 hex');
  assert.ok(packs.every(p => p.sourceDir && p.id), 'sourceDir/id 形态完整');
});
