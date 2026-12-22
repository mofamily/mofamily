// 家族沉淀通道（V23）——把墨库从"墨忆的附属"定位为**家族产品的共同沉淀层**。
//
// 定位转变（2026-12-09 用户定案）：
//   · 最初的想法是"墨库 = 嵌入墨忆"（墨库做分片，交给别的 agent 操作——量很少，但可能用到）。
//   · 现在回看：**记忆本来就是文件**（墨忆的 MEMORY.md / 记忆目录）、**账本本来就是文件**
//     （墨镜的导出）、**墨渠的产物本来就是文件**——凡是文件，都能进墨库分片保存。
//   · 于是墨库不再是谁的附属，而是横切全家族的一层：**沉淀 → 分片 → 索引 → 检索 → 版本 → 图谱**。
//
// 沉淀目录（墨库自己管，不要求用户先配受管目录）：
//   %APPDATA%\MoFamily\mokb\library\<product>\
//     ├─ momemo\     墨忆沉淀（记忆导出）
//     ├─ molens\     墨镜沉淀（账本导出）
//     └─ mochannel\  墨渠沉淀（产物）
//   该目录会被登记为**受管目录** → 入库批次结束时自动 git init + 提交 → 版本天然可追溯。
//
// 纪律：
//   · 只沉淀**可读文本文件**（按扩展名白名单）——不搬运二进制、不执行内容。
//   · **幂等**：同产品同内容只沉淀一次（sha1(product+contentHash) 为主键）——重复调用不制造副本。
//   · 同名不同内容 → 文件名加序号（不覆盖别人的文件）。
//   · owner 标记 + 全部落库走原子写；扫描/索引/版本由既有链路接手（不重复造轮子）。

import fs from 'node:fs/promises';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { OWNER, atomicWrite } from '@mofamily/kernel';
import type { KbStore } from './kb-store.ts';

/** 可沉淀的文本扩展名（与墨库默认入片白名单一致——沉淀进来就该能被分片检索）。 */
export const DEPOSIT_EXTENSIONS = ['.md', '.markdown', '.txt', '.json', '.yaml', '.yml'];

export interface DepositInput {
  /** 来源产品 id（momemo / molens / mochannel / …）。 */
  product: string;
  /** 待沉淀文件（绝对路径）。 */
  files: string[];
  /** 可选标题/备注（写进沉淀账本，便于检索时回溯来源）。 */
  title?: string;
  note?: string;
}

export interface DepositItem {
  source_path: string;
  stored_path: string;
  content_hash: string;
}

export interface DepositResult {
  product: string;
  library_dir: string;
  deposited: DepositItem[];
  skipped: Array<{ source_path: string; reason: string }>;
  errors: Array<{ source_path: string; reason: string }>;
}

function sha1(text: string): string {
  return createHash('sha1').update(text, 'utf8').digest('hex');
}

function contentHash(buffer: Buffer): string {
  return createHash('sha1').update(buffer).digest('hex');
}

/** 受管目录里的唯一文件名（同名不同内容 → 加序号，不覆盖）。 */
async function uniquePath(dir: string, baseName: string): Promise<string> {
  const ext = path.extname(baseName);
  const stem = baseName.slice(0, baseName.length - ext.length);
  for (let i = 0; i < 999; i++) {
    const name = i === 0 ? baseName : `${stem}(${i})${ext}`;
    const target = path.join(dir, name);
    try {
      await fs.access(target);
    } catch {
      return target; // 不存在 → 用它
    }
  }
  return path.join(dir, `${stem}-${Date.now()}${ext}`);
}

/** 沉淀库目录（墨库自己管的目录）。 */
export function libraryDirFor(dataDir: string): string {
  return path.join(dataDir, 'library');
}

/** 把一族文件沉淀进墨库的家族沉淀层。
 *  幂等：同产品同内容已沉淀 → 跳过（不制造副本）；同名不同内容 → 文件名加序号。 */
export async function depositFiles(
  store: KbStore,
  input: DepositInput,
  opts: { libraryRoot?: string } = {},
): Promise<DepositResult> {
  // 护栏：内存库没有数据目录——沉淀会写盘，不能落到生产目录（%APPDATA%）里去。
  if (!opts.libraryRoot && !store.hasFile()) {
    return {
      product: (input.product ?? '').trim().toLowerCase(),
      library_dir: '',
      deposited: [],
      skipped: [],
      errors: [{ source_path: '', reason: '沉淀需要一个持久化库（内存库没有数据目录，写盘会污染生产数据目录）' }],
    };
  }
  const product = (input.product ?? '').trim().toLowerCase();
  const libraryRoot = opts.libraryRoot ?? libraryDirFor(store.dataDir());
  const targetDir = path.join(libraryRoot, product);
  const result: DepositResult = { product, library_dir: targetDir, deposited: [], skipped: [], errors: [] };

  if (!product) {
    result.errors.push({ source_path: '', reason: 'product 必填' });
    return result;
  }
  if (!/^[a-z][a-z0-9-]*$/.test(product)) {
    result.errors.push({ source_path: '', reason: `product 非法：${product}（只允许小写字母/数字/连字符）` });
    return result;
  }
  await fs.mkdir(targetDir, { recursive: true });

  for (const sourcePath of input.files ?? []) {
    const src = String(sourcePath ?? '').trim();
    if (!src) {
      result.errors.push({ source_path: '', reason: '空路径' });
      continue;
    }
    const ext = path.extname(src).toLowerCase();
    if (!DEPOSIT_EXTENSIONS.includes(ext)) {
      result.skipped.push({ source_path: src, reason: `非可沉淀文本格式（${ext || '无扩展名'}）` });
      continue;
    }
    let buffer: Buffer;
    try {
      buffer = await fs.readFile(src);
    } catch (error) {
      result.errors.push({ source_path: src, reason: `读取失败：${(error as Error).message}` });
      continue;
    }
    const hash = contentHash(buffer);
    const depositId = sha1(`${product}:${hash}`).slice(0, 24);
    // 幂等：同产品同内容已沉淀 → 跳过
    if (store.depositOf(depositId)) {
      result.skipped.push({ source_path: src, reason: '同内容已沉淀（幂等）' });
      continue;
    }
    try {
      const target = await uniquePath(targetDir, path.basename(src));
      // 原子写（家族纪律）：崩溃不能把沉淀文件写成半截
      await atomicWrite(target, buffer);
      await store.recordDeposit({
        id: depositId,
        product,
        source_path: src,
        stored_path: path.relative(libraryRoot, target).replace(/\\/g, '/'),
        content_hash: hash,
        title: input.title ?? null,
        note: input.note ?? null,
        created_at: new Date().toISOString(),
        owner: OWNER.mokb,
      });
      result.deposited.push({ source_path: src, stored_path: target, content_hash: hash });
    } catch (error) {
      result.errors.push({ source_path: src, reason: `落库失败：${(error as Error).message}` });
    }
  }
  return result;
}
