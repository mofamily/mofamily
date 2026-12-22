// Qoder 记忆源适配器（V17 多源，调研 R2/R3 实探定案）：
//   存量记忆有两个根（Qoder 三变体里 .qoder / .qoder-cn 各持一份）：
//   1) ~/.qoder-cn/memory/feedback-*.md   一条一文件，YAML frontmatter（name/description/type=feedback）
//      + 正文 + **Why:** 段——用户反馈偏好记忆，全局性质（project=global）；
//   2) ~/.qoder/memories/<hash>/projects/<项目slug>/<分类>/*.md
//      一条一文件，frontmatter（title/usage_scenario/keywords）+ 正文；分类目录如
//      project_tech_stack / project_introduction / common_pitfalls（15 类）。
//   v1 内容取整文件（frontmatter 本身含 description 等可读信息），project 从路径 slug 取目录名；
//   幂等键 id = source_path（文件名稳定，重写=同条更新），time = 文件 mtime。
//   .qoder-cn/memories/db/memory.db（SQLite）当前 0 行——适配器不读它，表结构留档将来直接用。
//   铁律：只读，绝不修改源文件。

import fs from 'node:fs/promises';
import path from 'node:path';
import { normalizeMemoryEntry, type MemoryEntry } from '@mofamily/kernel';
import { mtimeIso, sourceRoot, throwIfAborted, type MomemoCollector } from './collector.ts';

/** feedback 根（~/.qoder-cn/memory）。 */
export function qoderFeedbackRoot(homeDir?: string): string {
  return sourceRoot('qoder', ['.qoder-cn', 'memory'], homeDir);
}

/** 项目记忆根（~/.qoder/memories）。 */
export function qoderMemoriesRoot(homeDir?: string): string {
  return sourceRoot('qoder', ['.qoder', 'memories'], homeDir);
}

/** 单条 md 文件 → MemoryEntry（content=全文，time=mtime；空文件跳过）。 */
async function mdFileToEntry(
  filePath: string,
  project: string,
  tags: string[],
): Promise<MemoryEntry | null> {
  let text: string;
  try {
    text = await fs.readFile(filePath, 'utf8');
  } catch {
    return null; // 单文件损坏跳过
  }
  if (!text.trim()) return null;
  return normalizeMemoryEntry({
    id: `qoder:${filePath}`,
    software: 'qoder',
    project,
    content: text,
    time: (await mtimeIso(filePath)) ?? new Date().toISOString(),
    collected_at: new Date().toISOString(),
    confidence: 'medium',
    tags,
    source_path: filePath,
    owner: 'momemo',
  });
}

/**
 * 采集 Qoder 全部记忆：
 *   1. feedback 根下 feedback-*.md（一文件一条，project=global）；
 *   2. memories 根下 <hash>/projects/<项目slug>/<分类>/*.md（project=项目 slug 目录名，tag 带分类）。
 * 任一根不存在静默跳过；坏文件跳过不抛错。
 */
export async function collectQoderMemory(
  feedbackRoot: string = qoderFeedbackRoot(),
  memoriesRoot: string = qoderMemoriesRoot(),
  signal?: AbortSignal,
): Promise<MemoryEntry[]> {
  const entries: MemoryEntry[] = [];

  // 1. feedback-*.md（全局反馈记忆）
  let feedbackFiles: string[];
  try {
    feedbackFiles = (await fs.readdir(feedbackRoot)).filter(f => f.startsWith('feedback-') && f.endsWith('.md'));
  } catch {
    feedbackFiles = [];
  }
  for (const name of feedbackFiles) {
    throwIfAborted(signal);
    const entry = await mdFileToEntry(path.join(feedbackRoot, name), 'global', ['qoder', 'feedback']);
    if (entry) entries.push(entry);
  }

  // 2. 项目记忆：<hash>/projects/<项目slug>/<分类>/*.md
  let hashDirs: string[];
  try {
    hashDirs = (await fs.readdir(memoriesRoot, { withFileTypes: true })).filter(d => d.isDirectory()).map(d => d.name);
  } catch {
    hashDirs = [];
  }
  for (const hashDir of hashDirs) {
    throwIfAborted(signal);
    const projectsDir = path.join(memoriesRoot, hashDir, 'projects');
    let projectDirs: string[];
    try {
      projectDirs = (await fs.readdir(projectsDir, { withFileTypes: true })).filter(d => d.isDirectory()).map(d => d.name);
    } catch {
      continue; // 该 hash 下无 projects（结构不合预期）跳过
    }
    for (const projectDir of projectDirs) {
      throwIfAborted(signal);
      let categoryDirs: string[];
      try {
        categoryDirs = (await fs.readdir(path.join(projectsDir, projectDir), { withFileTypes: true }))
          .filter(d => d.isDirectory()).map(d => d.name);
      } catch {
        continue;
      }
      for (const category of categoryDirs) {
        throwIfAborted(signal);
        const categoryDir = path.join(projectsDir, projectDir, category);
        let files: string[];
        try {
          files = (await fs.readdir(categoryDir)).filter(f => f.endsWith('.md'));
        } catch {
          continue;
        }
        for (const name of files) {
          throwIfAborted(signal);
          const entry = await mdFileToEntry(
            path.join(categoryDir, name), projectDir, ['qoder', 'memory', category],
          );
          if (entry) entries.push(entry);
        }
      }
    }
  }

  return entries;
}

/** Qoder 采集器（SPI）：两根目录任一存在即启用。 */
export function createQoderCollector(
  feedbackRoot: string = qoderFeedbackRoot(),
  memoriesRoot: string = qoderMemoriesRoot(),
): MomemoCollector {
  return {
    id: 'qoder',
    async probe() {
      for (const dir of [feedbackRoot, memoriesRoot]) {
        try {
          await fs.access(dir);
          return true;
        } catch { /* 试下一个根 */ }
      }
      return false;
    },
    collect: signal => collectQoderMemory(feedbackRoot, memoriesRoot, signal),
  };
}
