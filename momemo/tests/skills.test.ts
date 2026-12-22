import assert from 'node:assert/strict';
import { test } from 'node:test';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { normalizeSkillPack, type SkillPack } from '@mofamily/kernel';
import { installSkill, skillChecksum, skillDestination, syncSkillStates, uninstallSkill } from '../src/core/skills.ts';

async function fixture(): Promise<{ root: string; home: string; ledger: string; pack: SkillPack }> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'momemo-skills-'));
  const home = path.join(root, 'home');
  const sourceDir = path.join(root, 'library', 'demo');
  const ledger = path.join(root, 'ledger.json');
  await fs.mkdir(sourceDir, { recursive: true });
  const text = '---\nname: demo\nversion: 1.0.0\n---\n# Demo\n';
  await fs.writeFile(path.join(sourceDir, 'SKILL.md'), text);
  const pack = normalizeSkillPack({
    id: 'demo', name: 'demo', description: 'test', version: '1.0.0',
    targets: ['workbuddy', 'mofang'], sourceDir, checksum: skillChecksum(text), owner: 'momemo',
  });
  return { root, home, ledger, pack };
}

test('技能双目标：WorkBuddy 目录与墨坊扁平 Markdown 使用同一账本', async () => {
  const { root, home, ledger, pack } = await fixture();
  try {
    assert.equal(skillDestination(pack, 'workbuddy', home), path.join(home, '.workbuddy', 'skills', 'demo', 'SKILL.md'));
    assert.equal(skillDestination(pack, 'mofang', home), path.join(home, '.mofang', 'skills', 'demo.md'));
    await installSkill(pack, 'workbuddy', home, ledger);
    await installSkill(pack, 'mofang', home, ledger);
    assert.match(await fs.readFile(skillDestination(pack, 'workbuddy', home), 'utf8'), /# Demo/);
    assert.match(await fs.readFile(skillDestination(pack, 'mofang', home), 'utf8'), /# Demo/);
    assert.deepEqual((await syncSkillStates([pack], 'mofang', home, ledger)).map(v => v.state), ['synced']);
    await uninstallSkill(pack.id, 'mofang', home, ledger, pack);
    assert.equal(await fs.stat(skillDestination(pack, 'mofang', home)).catch(() => null), null);
    assert.notEqual(await fs.stat(skillDestination(pack, 'workbuddy', home)).catch(() => null), null);
    await uninstallSkill(pack.id, 'workbuddy', home, ledger, pack);
  } finally { await fs.rm(root, { recursive: true, force: true }); }
});

test('卸载 WorkBuddy 技能保留目录内用户额外文件', async () => {
  const { root, home, ledger, pack } = await fixture();
  try {
    await installSkill(pack, 'workbuddy', home, ledger);
    const directory = path.dirname(skillDestination(pack, 'workbuddy', home));
    const userFile = path.join(directory, 'notes.md');
    await fs.writeFile(userFile, '用户自己的笔记');
    await uninstallSkill(pack.id, 'workbuddy', home, ledger, pack);
    assert.equal(await fs.readFile(userFile, 'utf8'), '用户自己的笔记');
    assert.equal(await fs.stat(skillDestination(pack, 'workbuddy', home)).catch(() => null), null);
  } finally { await fs.rm(root, { recursive: true, force: true }); }
});

test('技能安全：外部同名文件不覆盖、非法名称拒绝、损坏账本拒绝安装', async () => {
  const { root, home, ledger, pack } = await fixture();
  try {
    const external = skillDestination(pack, 'mofang', home);
    await fs.mkdir(path.dirname(external), { recursive: true });
    await fs.writeFile(external, '外部技能');
    await assert.rejects(installSkill(pack, 'mofang', home, ledger), /拒绝覆盖/);
    assert.equal(await fs.readFile(external, 'utf8'), '外部技能');
    assert.throws(() => skillDestination({ ...pack, name: '../escape' }, 'mofang', home), /非法/);
    await fs.writeFile(ledger, '{broken');
    await assert.rejects(installSkill(pack, 'workbuddy', home, ledger), /账本损坏/);
  } finally { await fs.rm(root, { recursive: true, force: true }); }
});
