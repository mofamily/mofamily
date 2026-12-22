// 任务模板（T4.4）：常用指令存档于本地设置（templates.json，atomicWrite 原子落盘）。
// 纯本地功能——模板 = 命名的指令文本，派发时选用填充，绝不上云。

import { randomUUID } from 'node:crypto';
import path from 'node:path';
import fs from 'node:fs/promises';
import { atomicWrite, productDir } from '@mofamily/kernel';

export interface TaskTemplate {
  id: string;
  name: string;
  instruction: string;
  created_at: string;
}

export function templatesFile(): string {
  return path.join(productDir('mohub'), 'templates.json');
}

/** 脏数据清洗：非对象输入/非法条目过滤，字段缺失回落——读取方永远拿到合法列表。 */
export function normalizeTemplates(input: unknown): TaskTemplate[] {
  const source = (input && typeof input === 'object' && !Array.isArray(input) ? input : {}) as Record<string, unknown>;
  const list = Array.isArray(source.templates) ? source.templates : [];
  const out: TaskTemplate[] = [];
  for (const item of list) {
    const t = (item && typeof item === 'object' && !Array.isArray(item) ? item : {}) as Record<string, unknown>;
    const instruction = typeof t.instruction === 'string' && t.instruction.trim() ? t.instruction.trim() : '';
    if (!instruction) continue; // 没有正文的模板没有意义
    const createdAt = typeof t.created_at === 'string' && !Number.isNaN(new Date(t.created_at).getTime())
      ? new Date(t.created_at).toISOString()
      : new Date().toISOString();
    out.push({
      id: typeof t.id === 'string' && t.id.trim() ? t.id.trim() : randomUUID(),
      name: typeof t.name === 'string' && t.name.trim() ? t.name.trim() : `${instruction.slice(0, 15)}…`,
      instruction,
      created_at: createdAt,
    });
  }
  return out;
}

async function writeTemplates(templates: TaskTemplate[], file: string): Promise<void> {
  await atomicWrite(file, Buffer.from(JSON.stringify({ templates }, null, 2), 'utf8'));
}

/** 读取全部模板（文件缺失 = 空列表，正常态）。 */
export async function readTemplates(file: string = templatesFile()): Promise<TaskTemplate[]> {
  try {
    const raw = await fs.readFile(file, 'utf8');
    return normalizeTemplates(JSON.parse(raw));
  } catch {
    return [];
  }
}

/** 新增模板：名称缺省取指令前 15 字；返回最新列表。 */
export async function addTemplate(name: string, instruction: string, file: string = templatesFile()): Promise<TaskTemplate[]> {
  const trimmed = instruction.trim();
  if (!trimmed) throw new Error('模板指令不能为空');
  const current = await readTemplates(file);
  const finalName = name.trim() || `${trimmed.slice(0, 15)}…`;
  current.push({
    id: randomUUID(),
    name: finalName,
    instruction: trimmed,
    created_at: new Date().toISOString(),
  });
  await writeTemplates(current, file);
  return current;
}

/** 删除模板（按 id，不存在也幂等返回）；返回最新列表。 */
export async function removeTemplate(id: string, file: string = templatesFile()): Promise<TaskTemplate[]> {
  const current = await readTemplates(file);
  const next = current.filter(t => t.id !== id);
  await writeTemplates(next, file);
  return next;
}
