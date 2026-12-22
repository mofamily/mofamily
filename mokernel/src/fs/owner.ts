// owner 纪律工具：谁写进外部文件的条目就带谁的名字，摘除时只动自己的。
// 两种形态：JSON 条目数组（pruneByOwner）与 Markdown 区块（owner 区块标记，
// 墨忆写回 WorkBuddy/墨坊活文档时用——绝不触碰区块外的内容）。

import { OWNER, type Owner } from '../schema/constants.ts';

export { OWNER };
export type { Owner };

type Entry = Record<string, unknown>;

/** 强制条目带上 owner：写入侧的最后防线——忘带就补上并归一到合法取值。 */
export function withOwner<T extends Entry>(entry: T, owner: Owner): T & { owner: Owner } {
  return { ...entry, owner };
}

/**
 * 从 JSON 条目数组中摘除指定 owner 的条目（只动自己的）。
 * 返回保留与摘除两部分，调用方据此决定回写与提示。
 */
export function pruneByOwner(
  items: readonly Entry[],
  owner: string,
  field = 'owner',
): { kept: Entry[]; removed: Entry[] } {
  const kept: Entry[] = [];
  const removed: Entry[] = [];
  for (const item of items) {
    if (item && typeof item === 'object' && item[field] === owner) removed.push(item);
    else kept.push(item);
  }
  return { kept, removed };
}

const BLOCK_FLAG = 'mokernel:owner';

/** owner 区块的开头标记：<!-- mokernel:owner=<owner> begin v=<ISO 时间> --> */
export function ownerBlockBegin(owner: string, version: string = new Date().toISOString()): string {
  return `<!-- ${BLOCK_FLAG}=${owner} begin v=${version} -->`;
}

/** owner 区块的结尾标记：<!-- mokernel:owner=<owner> end --> */
export function ownerBlockEnd(owner: string): string {
  return `<!-- ${BLOCK_FLAG}=${owner} end -->`;
}

interface OwnerBlock {
  content: string;
}

/**
 * 从 Markdown 文本中摘出属于指定 owner 的全部区块内容。
 * 区块不配对（缺 end）时视为损坏，跳过到文本末尾——宁可少读不读脏。
 */
export function readOwnerBlocks(text: string, owner: string): OwnerBlock[] {
  const blocks: OwnerBlock[] = [];
  const begin = `<!-- ${BLOCK_FLAG}=${owner} begin`;
  const end = `<!-- ${BLOCK_FLAG}=${owner} end -->`;
  let cursor = 0;
  for (;;) {
    const start = text.indexOf(begin, cursor);
    if (start < 0) break;
    const from = text.indexOf('-->', start);
    if (from < 0) break; // begin 标记自身损坏
    const bodyStart = from + 3;
    const stop = text.indexOf(end, bodyStart);
    if (stop < 0) break; // 缺 end，丢弃残块
    blocks.push({ content: text.slice(bodyStart, stop).replace(/^\r?\n/, '').replace(/\r?\n$/, '') });
    cursor = stop + end.length;
  }
  return blocks;
}

/**
 * 区块化写回：把指定 owner 的既有区块替换为 newContent（没有则在文末追加）。
 * 区块外的内容一个字符都不动——WorkBuddy/墨坊的活文档由它们自己书写。
 * newContent 为空串时等价于摘除该 owner 的全部区块；区块外的字符与空行保持不变。
 */
export function upsertOwnerBlock(text: string, owner: string, newContent: string): string {
  const begin = `<!-- ${BLOCK_FLAG}=${owner} begin`;
  const end = `<!-- ${BLOCK_FLAG}=${owner} end -->`;
  const ranges: Array<[number, number]> = [];
  let cursor = 0;
  for (;;) {
    const start = text.indexOf(begin, cursor);
    if (start < 0) break;
    const from = text.indexOf('-->', start);
    if (from < 0) return text; // begin 损坏，不动文件
    const stop = text.indexOf(end, from + 3);
    if (stop < 0) return text; // 缺 end，不动文件（宁可保守）
    ranges.push([start, stop + end.length]);
    cursor = stop + end.length;
  }
  if (!ranges.length) {
    if (!newContent) return text;
    const glue = text.length && !text.endsWith('\n') ? '\n\n' : '';
    return `${text}${glue}${ownerBlockBegin(owner)}\n${newContent}\n${ownerBlockEnd(owner)}\n`;
  }
  // 同 owner 的多个区块（旧版本重复写入/手工复制）一并处理：首个替换为新内容，其余摘除。
  // 否则 readOwnerBlocks 会读到多份，而写入方只更新了第一份——两边看到的内容不一致。
  let out = '';
  let last = 0;
  ranges.forEach(([start, stop], index) => {
    out += text.slice(last, start);
    if (index === 0 && newContent) out += `${ownerBlockBegin(owner)}\n${newContent}\n${ownerBlockEnd(owner)}`;
    last = stop;
  });
  return out + text.slice(last);
}
