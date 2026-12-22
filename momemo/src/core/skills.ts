// 技能分区：源库扫描 → 多目标安装/卸载（owner=momemo 账本纪律）→ 同步三态。
// WorkBuddy 使用 <id>/SKILL.md，墨坊使用 <name>.md；确认与执行共用同一路径函数。

import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { createHash } from 'node:crypto';
import { atomicWrite, normalizeSkillPack, skillsRoot, productDir } from '@mofamily/kernel';
import type { SkillPack } from '@mofamily/kernel';

export type SkillTarget = 'workbuddy' | 'mofang';

/** 安装目标 agent 技能目录。 */
export function skillTargetPaths(home: string = os.homedir()): Record<SkillTarget, string> {
  return {
    workbuddy: path.join(home, '.workbuddy', 'skills'),
    mofang: path.join(home, '.mofang', 'skills'),
  };
}

function safeName(value: string): string {
  if (!value || value !== path.basename(value) || /[<>:"/\\|?*\x00-\x1f]/.test(value) || value === '.' || value === '..') {
    throw new Error(`技能文件名非法: ${value}`);
  }
  return value;
}

/** 目标技能文件的唯一物理映射；安装、卸载、状态检测均不得另行拼接。 */
export function skillDestination(pack: SkillPack, target: string, home: string = os.homedir()): string {
  const root = skillTargetPaths(home)[target as SkillTarget];
  if (!root) throw new Error(`未知安装目标: ${target}`);
  return target === 'mofang'
    ? path.join(root, `${safeName(pack.name)}.md`)
    : path.join(root, safeName(pack.id), 'SKILL.md');
}

/** 安装账本（momemo 私有）：familyRoot\momemo\installed-skills.json。 */
export function installedLedgerFile(): string {
  return path.join(productDir('momemo'), 'installed-skills.json');
}

export interface LedgerRecord {
  id: string;
  target: string;
  checksum: string;
  installed_at: string;
}

/** SKILL.md frontmatter 轻量解析（name/description/version 三字段，不引 yaml 依赖）。 */
export function parseSkillFrontmatter(text: string): { name?: string; description?: string; version?: string } {
  const match = /^---\r?\n([\s\S]*?)\r?\n---/.exec(text);
  if (!match) return {};
  const fields: Record<string, string> = {};
  for (const line of match[1].split(/\r?\n/)) {
    const m = /^(\w+)\s*:\s*(.+)$/.exec(line.trim());
    if (m) fields[m[1]] = m[2].trim();
  }
  return { name: fields.name, description: fields.description, version: fields.version };
}

/** sha1(SKILL.md 内容)——同步判断的唯一指纹（v1 技能 = 单 SKILL.md，.bak 备份不计入）。 */
export function skillChecksum(text: string): string {
  return createHash('sha1').update(text, 'utf8').digest('hex');
}

/** 源库扫描：<skillsRoot>/<dir>/SKILL.md → SkillPack[]；无 SKILL.md 的目录（工具目录/残骸）跳过。 */
export async function scanSkillLibrary(libDir: string = skillsRoot(), targets: string[] = ['workbuddy', 'mofang']): Promise<SkillPack[]> {
  const names = await fs.readdir(libDir).catch(() => [] as string[]);
  const packs: SkillPack[] = [];
  for (const dirName of names) {
    const sourceDir = path.join(libDir, dirName);
    const skillFile = path.join(sourceDir, 'SKILL.md');
    const text = await fs.readFile(skillFile, 'utf8').catch(() => null);
    if (text === null) continue;
    const front = parseSkillFrontmatter(text);
    const mtime = await fs.stat(skillFile).then(s => s.mtime.toISOString()).catch(() => new Date().toISOString());
    packs.push(normalizeSkillPack({
      id: front.name ?? dirName,
      name: front.name ?? dirName,
      description: front.description ?? '',
      version: front.version ?? '0.0.0',
      targets,
      sourceDir,
      checksum: skillChecksum(text),
      owner: 'momemo',
      updated_at: mtime,
    }));
  }
  return packs.sort((a, b) => a.id.localeCompare(b.id));
}

// ── 安装账本（owner=momemo 纪律的物理载体）────────────────────────────

export async function readLedger(file: string = installedLedgerFile()): Promise<LedgerRecord[]> {
  try {
    const raw = await fs.readFile(file, 'utf8');
    const doc = JSON.parse(raw) as { records?: unknown };
    if (!Array.isArray(doc.records)) return [];
    return doc.records.filter((r): r is LedgerRecord => {
      const rec = r as Record<string, unknown>;
      return typeof rec.id === 'string' && typeof rec.target === 'string' && typeof rec.checksum === 'string';
    });
  } catch {
    return []; // 文件缺失/损坏 = 从未装过或账本损坏——按空账本起步（可重装）
  }
}

async function readLedgerStrict(file: string): Promise<LedgerRecord[]> {
  try {
    const raw = await fs.readFile(file, 'utf8');
    const doc = JSON.parse(raw) as { records?: unknown };
    if (!Array.isArray(doc.records)) throw new Error('records 不是数组');
    const records = doc.records.filter((r): r is LedgerRecord => {
      const rec = r as Record<string, unknown>;
      return typeof rec.id === 'string' && typeof rec.target === 'string' && typeof rec.checksum === 'string';
    });
    if (records.length !== doc.records.length) throw new Error('存在不完整记录');
    return records;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw new Error(`安装账本损坏: ${file}；请先修复或移走该文件，再重试`);
  }
}

async function writeLedger(records: LedgerRecord[], file: string): Promise<void> {
  await atomicWrite(file, Buffer.from(JSON.stringify({ records }, null, 2), 'utf8'));
  await fs.chmod(file, 0o600);
}

/** 安装：读源 SKILL.md → atomicWrite 到目标 agent 技能目录 → 记账。目标/源缺失抛明确错误。 */
export async function installSkill(
  pack: SkillPack,
  target: string,
  home: string = os.homedir(),
  ledgerFile: string = installedLedgerFile(),
): Promise<LedgerRecord[]> {
  const destSkill = skillDestination(pack, target, home);
  const sourceFile = path.join(pack.sourceDir, 'SKILL.md');
  const text = await fs.readFile(sourceFile, 'utf8').catch(() => {
    throw new Error(`源技能文件缺失: ${sourceFile}`);
  });
  const records = await readLedgerStrict(ledgerFile);
  const owned = records.some(r => r.id === pack.id && r.target === target);
  if (!owned && await fs.stat(destSkill).catch(() => null)) {
    throw new Error(`目标已存在同名技能且不在墨忆账本中，拒绝覆盖：${destSkill}`);
  }
  await fs.mkdir(path.dirname(destSkill), { recursive: true });
  const root = await fs.realpath(skillTargetPaths(home)[target as SkillTarget]);
  const parent = await fs.realpath(path.dirname(destSkill));
  const relative = path.relative(root, parent);
  if (relative.startsWith('..') || path.isAbsolute(relative)) throw new Error('技能目标目录越界');
  await atomicWrite(destSkill, Buffer.from(text, 'utf8'));
  await fs.chmod(destSkill, 0o600);
  const next = records.filter(r => !(r.id === pack.id && r.target === target));
  next.push({
    id: pack.id,
    target,
    checksum: skillChecksum(text),
    installed_at: new Date().toISOString(),
  });
  await writeLedger(next, ledgerFile);
  return next;
}

/** 卸载：只摘除账本对应的技能文件；目录非空时保留用户后来添加的内容。 */
export async function uninstallSkill(
  packId: string,
  target: string,
  home: string = os.homedir(),
  ledgerFile: string = installedLedgerFile(),
  pack?: SkillPack,
): Promise<LedgerRecord[]> {
  const records = await readLedgerStrict(ledgerFile);
  const record = records.find(r => r.id === packId && r.target === target);
  if (!record) throw new Error(`「${packId}」不是墨忆安装的（账本无记录）——拒绝删除外部技能`);
  const sourcePack = pack ?? (await scanSkillLibrary(undefined, [target])).find(p => p.id === packId);
  if (!sourcePack) throw new Error(`源库已找不到「${packId}」，拒绝猜测卸载路径`);
  const destination = skillDestination(sourcePack, target, home);
  await fs.rm(destination, { force: true });
  if (target === 'workbuddy') {
    const directory = path.dirname(destination);
    const remaining = await fs.readdir(directory).catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return null;
      throw error;
    });
    if (remaining?.length === 0) await fs.rmdir(directory).catch(() => {});
  }
  const next = records.filter(r => r !== record);
  await writeLedger(next, ledgerFile);
  return next;
}

// ── 同步三态（T4.3）：源 vs 账本 vs 目标文件 ─────────────────────────

export type SyncState = 'available' | 'synced' | 'drift' | 'removed';

export interface SkillStateView {
  pack: SkillPack;
  target: string;
  state: SyncState;
  /** 差异说明：drift 时区分「源已更新（可升级）」/「目标被外部改动」。 */
  note?: string;
}

/** 计算每个技能在指定目标上的同步状态。 */
export async function syncSkillStates(
  packs: SkillPack[],
  target: string,
  home: string = os.homedir(),
  ledgerFile: string = installedLedgerFile(),
): Promise<SkillStateView[]> {
  if (!skillTargetPaths(home)[target as SkillTarget]) throw new Error(`未知安装目标: ${target}`);
  const records = await readLedger(ledgerFile);
  const views: SkillStateView[] = [];
  for (const pack of packs) {
    const record = records.find(r => r.id === pack.id && r.target === target);
    if (!record) {
      views.push({ pack, target, state: 'available' });
      continue;
    }
    const text = await fs.readFile(skillDestination(pack, target, home), 'utf8').catch(() => null);
    if (text === null) {
      views.push({ pack, target, state: 'removed', note: '目标文件已丢失（可能被外部删除）' });
      continue;
    }
    const installedChecksum = skillChecksum(text);
    if (installedChecksum !== record.checksum) {
      views.push({ pack, target, state: 'drift', note: '目标被外部改动——重装可恢复一致' });
      continue;
    }
    if (pack.checksum !== record.checksum) {
      views.push({ pack, target, state: 'drift', note: `源库已更新到 v${pack.version}——重装可升级` });
      continue;
    }
    views.push({ pack, target, state: 'synced' });
  }
  return views;
}
