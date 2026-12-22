import fs from 'node:fs/promises';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { atomicWrite, normalizeSkillPack, type SkillPack, type WriteResult } from '@mofamily/kernel';
import { inside } from './storage.ts';

export type SkillLayout = 'workbuddy' | 'mofang';
interface LedgerEntry { file: string; checksum: string; backupPath?: string }
type Ledger = Record<string, LedgerEntry>;
const ID = /^[\w\u4e00-\u9fa5.-]{1,80}$/;
const MAX_BYTES = 1024 * 1024;

export function skillId(value: string): string {
  const id = value.trim();
  if (!ID.test(id) || id === '.' || id === '..') throw new Error('技能 id 仅允许字母、数字、中文、点、横线和下划线');
  return id;
}

export function checksum(text: string): string {
  return createHash('sha256').update(text).digest('hex');
}

export function parseSkillMarkdown(raw: string, id: string): { name: string; description: string; content: string } {
  const text = raw.replace(/^\uFEFF/, '');
  let body = text;
  const meta: Record<string, string> = {};
  if (text.startsWith('---')) {
    const end = text.indexOf('\n---', 3);
    if (end >= 0) {
      for (const line of text.slice(3, end).split(/\r?\n/)) {
        const m = /^\s*([\w-]+)\s*:\s*(.+?)\s*$/.exec(line);
        if (m) meta[m[1].toLowerCase()] = m[2];
      }
      body = text.slice(end + 4).replace(/^\s*\n/, '');
    }
  }
  return {
    name: meta.name || id,
    description: meta.description || body.split(/\r?\n/).find(line => line.trim())?.trim().slice(0, 120) || '',
    content: body.trim(),
  };
}

export async function readSkillSource(pack: SkillPack): Promise<{ file: string; raw: string }> {
  const root = path.resolve(pack.sourceDir);
  const candidates = [path.join(root, 'SKILL.md'), `${root}.md`];
  for (const file of candidates) {
    if (!inside(root, file) && file !== `${root}.md`) throw new Error('技能源路径越界');
    try {
      const stat = await fs.lstat(file);
      if (!stat.isFile() || stat.isSymbolicLink() || stat.size > MAX_BYTES) continue;
      return { file, raw: await fs.readFile(file, 'utf8') };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
  }
  throw new Error(`技能源不存在或不是常规文件：${pack.sourceDir}`);
}

/** 外部技能文件安装/卸载。账本只记录墨枢写过的目标，绝不摘除外部技能。 */
export class ExternalSkills {
  private readonly root: string;
  private readonly layout: SkillLayout;
  private readonly ledgerFile: string;

  constructor(root: string, layout: SkillLayout, ledgerFile: string) {
    this.root = root;
    this.layout = layout;
    this.ledgerFile = ledgerFile;
  }

  private target(id: string): string {
    return this.layout === 'workbuddy' ? path.join(this.root, id, 'SKILL.md') : path.join(this.root, `${id}.md`);
  }

  private async ledger(): Promise<Ledger> {
    try {
      const doc = JSON.parse(await fs.readFile(this.ledgerFile, 'utf8')) as Ledger;
      return doc && typeof doc === 'object' && !Array.isArray(doc) ? doc : {};
    } catch { return {}; }
  }

  private async saveLedger(doc: Ledger): Promise<void> {
    await atomicWrite(this.ledgerFile, JSON.stringify(doc, null, 2));
  }

  async list(): Promise<SkillPack[]> {
    const ledger = await this.ledger();
    const names = await fs.readdir(this.root).catch(() => [] as string[]);
    const result: SkillPack[] = [];
    for (const name of names.sort()) {
      const id = this.layout === 'workbuddy' ? name : name.replace(/\.md$/i, '');
      if (!ID.test(id) || id === '.' || id === '..') continue;
      const file = this.target(id);
      try {
        const stat = await fs.lstat(file);
        if (!stat.isFile() || stat.isSymbolicLink() || stat.size > MAX_BYTES) continue;
        const raw = await fs.readFile(file, 'utf8');
        if (!raw.trim()) continue;
        const meta = parseSkillMarkdown(raw, id);
        result.push(normalizeSkillPack({
          id, name: meta.name, description: meta.description, version: '0.0.0',
          targets: [this.layout], sourceDir: this.layout === 'workbuddy' ? path.dirname(file) : file.replace(/\.md$/i, ''),
          checksum: checksum(raw), owner: ledger[id]?.file === file ? 'mohub' : 'external', schema_version: 1,
        }));
      } catch { /* 单个不可读技能不影响列表 */ }
    }
    return result;
  }

  async install(input: SkillPack): Promise<WriteResult> {
    const pack = normalizeSkillPack(input);
    if (!pack.sourceDir.trim()) return { ok: false, written: 0, error: '技能源路径不能为空' };
    let id: string;
    try { id = skillId(pack.id); } catch (error) { return { ok: false, written: 0, error: (error as Error).message }; }
    const file = this.target(id);
    if (!inside(this.root, file)) return { ok: false, written: 0, error: '技能目标越界' };
    const { raw } = await readSkillSource(pack);
    if (!raw.trim() || Buffer.byteLength(raw) > MAX_BYTES) return { ok: false, written: 0, error: '技能为空或超过 1MB' };
    const hash = checksum(raw);
    const ledger = await this.ledger();
    const old = ledger[id];
    let backupPath: string | undefined;
    try {
      const exists = await fs.lstat(file).then(() => true).catch(() => false);
      if (exists && old?.file !== file) return { ok: false, written: 0, error: '目标已存在且不属于墨枢；拒绝覆盖' };
      if (exists) {
        const current = await fs.readFile(file, 'utf8');
        if (checksum(current) === hash) return { ok: true, written: 0 };
        backupPath = `${file}.mohub.bak`;
        if (!await fs.lstat(backupPath).then(() => true).catch(() => false)) await fs.copyFile(file, backupPath);
      }
      await fs.mkdir(path.dirname(file), { recursive: true });
      await atomicWrite(file, raw);
      ledger[id] = { file, checksum: hash, backupPath };
      await this.saveLedger(ledger);
      return { ok: true, written: 1, backupPath };
    } catch (error) {
      return { ok: false, written: 0, error: `技能安装失败：${(error as Error).message}` };
    }
  }

  async uninstall(input: SkillPack): Promise<WriteResult> {
    let id: string;
    try { id = skillId(normalizeSkillPack(input).id); } catch (error) { return { ok: false, written: 0, error: (error as Error).message }; }
    const file = this.target(id);
    const ledger = await this.ledger();
    const owned = ledger[id];
    if (!owned || owned.file !== file) return { ok: false, written: 0, error: '该技能不属于墨枢，拒绝卸载' };
    let backupPath: string | undefined;
    try {
      backupPath = `${file}.mohub.bak`;
      if (!await fs.lstat(backupPath).then(() => true).catch(() => false)) await fs.copyFile(file, backupPath);
      await fs.rm(file);
      if (this.layout === 'workbuddy') await fs.rmdir(path.dirname(file)).catch(() => {});
      delete ledger[id];
      await this.saveLedger(ledger);
      return { ok: true, written: 1, backupPath };
    } catch (error) {
      return { ok: false, written: 0, error: `技能卸载失败：${(error as Error).message}` };
    }
  }
}
