// WorkBuddyMemorySource：WorkBuddy 记忆采集器（M1）。
// 数据源（调研 R1 实探）：~/.workbuddy/memory/<uuid>_memory.md（每工作空间一份）
//   + 根 MEMORY.md（全局用户记忆）。
// 格式：双区结构——人类 Markdown 区 + <!-- RAW_JSON_START {...} RAW_JSON_END --> 机器块。
// RAW_JSON 字段：{ uid, memoryBlock, version, updatedAt }——version 单调递增，采集增量判断依据。
// 铁律：只读采集，绝不修改源文件（统一规范数据纪律 5）。

import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { normalizeMemoryEntry, type MemoryEntry } from '@mofamily/kernel';
import { readDisplayNames } from '../read/display-names.ts';
import { sourceRoot, throwIfAborted, type MomemoCollector } from './collector.ts';

export interface WorkbuddyMemoryPaths {
  home: string;         // ~/.workbuddy
  memoryDir: string;    // memory\
  globalMemory: string; // MEMORY.md
  displayNames: string; // workspace-display-names.json
}

export function workbuddyMemoryPaths(homeDir: string = path.join(os.homedir(), '.workbuddy')): WorkbuddyMemoryPaths {
  return {
    home: homeDir,
    memoryDir: path.join(homeDir, 'memory'),
    globalMemory: path.join(homeDir, 'MEMORY.md'),
    displayNames: path.join(homeDir, 'workspace-display-names.json'),
  };
}

interface WorkbuddyRawJson {
  uid: string;
  memoryBlock: string;
  version: number;
  updatedAt: string;
}

/** 解析双区格式中的 RAW_JSON 块；损坏/缺失返回 null（宁可少读不读脏）。 */
export function parseRawJsonBlock(text: string): WorkbuddyRawJson | null {
  const match = /<!--\s*RAW_JSON_START\s*([\s\S]*?)\s*RAW_JSON_END\s*-->/.exec(text);
  if (!match) return null;
  try {
    const parsed = JSON.parse(match[1]) as Record<string, unknown>;
    if (typeof parsed.uid !== 'string' || typeof parsed.memoryBlock !== 'string') return null;
    return {
      uid: parsed.uid,
      memoryBlock: parsed.memoryBlock,
      version: typeof parsed.version === 'number' ? parsed.version : 0,
      updatedAt: typeof parsed.updatedAt === 'string' ? parsed.updatedAt : new Date().toISOString(),
    };
  } catch {
    return null;
  }
}

/** 记忆文件 → MemoryEntry[]（RAW_JSON 优先；损坏/无块时把 Markdown 正文当一条，标记 low 置信度）。 */
export function memoryTextToEntries(
  text: string,
  sourcePath: string,
  project: string,
  uuid: string | null,
  projectLabel: string | null = null,
): MemoryEntry[] {
  const raw = parseRawJsonBlock(text);
  if (raw) {
    return [normalizeMemoryEntry({
      id: `${raw.uid}#v${raw.version}`,
      software: 'workbuddy',
      project,
      project_label: projectLabel,
      content: raw.memoryBlock,
      time: raw.updatedAt,
      collected_at: new Date().toISOString(),
      confidence: 'high',
      tags: ['workbuddy', 'memory', `v${raw.version}`],
      source_path: sourcePath,
      owner: 'momemo',
    })];
  }
  const markdown = text
    .replace(/<!--\s*mokernel:owner=momemo\s+begin\b[\s\S]*?<!--\s*mokernel:owner=momemo\s+end\s*-->/g, '')
    .trim();
  if (markdown) {
    return [normalizeMemoryEntry({
      id: `md:${sourcePath}`,
      software: 'workbuddy',
      project,
      project_label: projectLabel,
      content: markdown,
      time: new Date().toISOString(),
      confidence: 'low',
      tags: ['workbuddy', 'markdown-fallback'],
      source_path: sourcePath,
      owner: 'momemo',
    })];
  }
  return [];
}

/**
 * 采集 WorkBuddy 全部记忆：
 *   1. memory\<uuid>_memory.md → project = uuid 前 8 位；project_label = 可读工作区名（能映射到才填）
 *   2. 根 MEMORY.md → project = 'global'，project_label = '全局记忆'
 * 幂等：id = uid#version，version 不变则 upsert 原条目（无变化）。
 */
export async function collectWorkbuddyMemory(
  paths: WorkbuddyMemoryPaths = workbuddyMemoryPaths(),
  signal?: AbortSignal,
): Promise<MemoryEntry[]> {
  const displayNames = await readDisplayNames(paths.displayNames);
  const entries: MemoryEntry[] = [];

  // 1. 各工作空间记忆
  let files: string[];
  try {
    files = (await fs.readdir(paths.memoryDir)).filter(f => f.endsWith('_memory.md') && !f.endsWith('.bak'));
  } catch {
    files = [];
  }
  for (const name of files) {
    throwIfAborted(signal);
    const uuid = name.replace(/_memory\.md$/, '');
    try {
      const text = await fs.readFile(path.join(paths.memoryDir, name), 'utf8');
      // project 维度说明：memory 文件名的 uuid 与 workspace 路径**在数据中无直接映射**
      // （workspaces 表只有 path 无 uuid；sessions 表有 cwd 无 uuid；displayNames 的键是路径）——
      // v1 用 uuid 前 8 位做项目标识（不猜数），project_label 单独记录：
      // 现在只在键恰好对齐时填上（防御性查找），映射不到就留空、UI 回退 project。
      const project = uuid.slice(0, 8);
      const projectLabel = displayNames.get(uuid.toLowerCase()) ?? null;
      entries.push(...memoryTextToEntries(text, path.join(paths.memoryDir, name), project, uuid, projectLabel));
    } catch { /* 单文件损坏跳过 */ }
  }

  // 2. 全局记忆（根 MEMORY.md）
  throwIfAborted(signal);
  try {
    const text = await fs.readFile(paths.globalMemory, 'utf8');
    entries.push(...memoryTextToEntries(text, paths.globalMemory, 'global', null, '全局记忆'));
  } catch { /* 无全局记忆 */ }

  return entries;
}

// displayNames 供墨枢侧映射使用（这里 import 仅为保持类型链路有效）
void readDisplayNames;

/** WorkBuddy 采集器（SPI 对齐，V17 多源）：根目录可被 MOMEMO_SRC_WORKBUDDY 覆盖。 */
export function createWorkbuddyCollector(paths: WorkbuddyMemoryPaths = workbuddyMemoryPaths(sourceRoot('workbuddy', ['.workbuddy']))): MomemoCollector {
  return {
    id: 'workbuddy',
    async probe() {
      try {
        await fs.access(paths.memoryDir);
        return true;
      } catch { /* memory 目录没了再看全局记忆文件 */ }
      try {
        await fs.access(paths.globalMemory);
        return true;
      } catch {
        return false;
      }
    },
    collect: signal => collectWorkbuddyMemory(paths, signal),
  };
}
