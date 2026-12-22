// 记忆包随附（T4.1）：读墨忆 exports 目录 → 列表发现 / 读取渲染。
// 包文件是 momemo exportsMemoryPack 的落盘产物，结构按 kernel MemoryPack schema 归一化校验。
// 边界纪律：loadPackText 只允许读 exports 目录内的文件（IPC 输入是系统边界，防路径越界）。

import fs from 'node:fs/promises';
import path from 'node:path';
import { productDir, normalizeMemoryPack, memoryPackToText, pathWithin } from '@mofamily/kernel';

/** 墨忆导出目录（家族统一布局：productDir('momemo')\exports）。 */
export function momemoExportsDir(): string {
  return path.join(productDir('momemo'), 'exports');
}

export interface PackSummary {
  file: string;
  name: string;
  project: string;
  count: number;
  exportedAt: string;
}

/** 列出墨忆最近的导出包（新到旧；损坏包跳过——发现失败不拖垮派发）。 */
export async function listMomemoPacks(dir: string = momemoExportsDir(), limit = 30): Promise<PackSummary[]> {
  const names = await fs.readdir(dir).catch(() => [] as string[]);
  const picked = names.filter(name => name.endsWith('.json')).sort().reverse().slice(0, limit);
  const out: PackSummary[] = [];
  for (const name of picked) {
    try {
      const raw = await fs.readFile(path.join(dir, name), 'utf8');
      const pack = normalizeMemoryPack(JSON.parse(raw));
      out.push({
        file: path.join(dir, name),
        name,
        project: pack.project,
        count: pack.entries.length,
        exportedAt: pack.exportedAt,
      });
    } catch { /* 损坏包跳过 */ }
  }
  return out;
}

/**
 * 读取记忆包 → 渲染成随任务携带的文本（作为派发指令的【项目背景】前缀）。
 * 目录越界 / JSON 损坏 / 空包都抛明确错误——调用方（IPC 层）转为派发失败提示。
 */
export async function loadPackText(file: string, dir: string = momemoExportsDir()): Promise<string> {
  // 内核 pathWithin（path.relative 归一，兼容盘符大小写）——家族统一原语，不再用 startsWith 前缀判断。
  if (!pathWithin(dir, file)) {
    throw new Error(`记忆包路径越界（只允许 exports 目录内）: ${file}`);
  }
  const resolved = path.resolve(file);
  const raw = await fs.readFile(resolved, 'utf8');
  const pack = normalizeMemoryPack(JSON.parse(raw));
  if (!pack.entries.length) throw new Error('记忆包为空——没有可随附的条目');
  return memoryPackToText(pack);
}
