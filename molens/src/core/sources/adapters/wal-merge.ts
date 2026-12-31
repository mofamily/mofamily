// SQLite WAL 合并读取（2026-12-28）：让 sql.js 也能看到 WAL 里的最新写入。
//
// 背景：Electron 33 内置 Node 20，没有 node:sqlite（Node 22+ 才有）⇒ 适配器统一用 sql.js
// 读主文件字节快照。WAL 模式的库（墨坊 / TeleAgent）最近写入都还在 -wal 里、尚未 checkpoint，
// 只读主文件会滞后到下次 checkpoint。这里把 -wal 的已提交帧合并进主文件字节，得到完整快照。
//
// 纪律：只读源文件；校验和不符的帧（写了一半/损坏）丢弃，不猜数据；WAL 不存在直接返回主文件字节。

import fs from 'node:fs/promises';

const WAL_HEADER_SIZE = 32;
const WAL_FRAME_HEADER_SIZE = 24;
const WAL_MAGIC_LE = 0x377f0682; // 小端校验和（实测 TeleAgent 的 -wal 即此值）
const WAL_MAGIC_BE = 0x377f0683; // 大端校验和

/** SQLite WAL 校验和（s1/s2 连续累积：下一帧接着上一帧的值继续算）。 */
function checksum(buf: Buffer, bigEndian: boolean, s1 = 0, s2 = 0): [number, number] {
  for (let i = 0; i + 8 <= buf.length; i += 8) {
    const w1 = bigEndian ? buf.readUInt32BE(i) : buf.readUInt32LE(i);
    const w2 = bigEndian ? buf.readUInt32BE(i + 4) : buf.readUInt32LE(i + 4);
    s1 = (s1 + w1 + s2) >>> 0;
    s2 = (s2 + w2 + s1) >>> 0;
  }
  return [s1, s2];
}

/**
 * 把 WAL 里已提交的帧合并进主文件字节，返回合并后的完整快照。
 * 读不到 -wal 或头部/校验和不合法时返回主文件字节（宁可滞后一次，不读坏数据）。
 */
export async function readSqliteWithWal(dbFile: string): Promise<Buffer | null> {
  const main = await fs.readFile(dbFile).catch(() => null);
  if (!main) return null;
  const wal = await fs.readFile(dbFile + '-wal').catch(() => null);
  if (!wal || wal.length < WAL_HEADER_SIZE) return main;

  const magic = wal.readUInt32BE(0);
  if (magic !== WAL_MAGIC_LE && magic !== WAL_MAGIC_BE) return main;
  const bigEndian = magic === WAL_MAGIC_BE;
  const pageSize = wal.readUInt32BE(8);
  if (!pageSize || (pageSize & (pageSize - 1)) !== 0) return main; // 必须是 2 的幂
  const salt1 = wal.readUInt32BE(16);
  const salt2 = wal.readUInt32BE(20);
  const [hck1, hck2] = checksum(wal.subarray(0, 24), bigEndian);
  if (hck1 !== wal.readUInt32BE(24) || hck2 !== wal.readUInt32BE(28)) return main;

  // 页数组：主文件按 pageSize 切页（末页不足补零），WAL 帧按页号覆盖。
  const pages: Buffer[] = [];
  for (let start = 0; start < main.length; start += pageSize) {
    const page = Buffer.alloc(pageSize);
    main.copy(page, 0, start, Math.min(main.length, start + pageSize));
    pages.push(page);
  }
  let commitPageCount = pages.length;
  let prev1 = hck1;
  let prev2 = hck2;
  let off = WAL_HEADER_SIZE;
  // P1-4：当前事务的帧先暂存，只有遇到 commitSize>0 的提交帧才应用到 pages；
  // 尾部未提交帧（写入中断/回滚）直接丢弃——旧实现逐帧直写 pages，未提交帧会覆盖已提交页。
  let staged = new Map<number, Buffer>();
  while (off + WAL_FRAME_HEADER_SIZE + pageSize <= wal.length) {
    const pageNo = wal.readUInt32BE(off);
    const commitSize = wal.readUInt32BE(off + 4);
    const frameSalt1 = wal.readUInt32BE(off + 8);
    const frameSalt2 = wal.readUInt32BE(off + 12);
    if (frameSalt1 !== salt1 || frameSalt2 !== salt2) break; // 属于更早的 WAL 段
    const frame = wal.subarray(off + WAL_FRAME_HEADER_SIZE, off + WAL_FRAME_HEADER_SIZE + pageSize);
    const [c1, c2] = checksum(Buffer.concat([wal.subarray(off, off + 8), frame]), bigEndian, prev1, prev2);
    if (c1 !== wal.readUInt32BE(off + 16) || c2 !== wal.readUInt32BE(off + 20)) break;
    prev1 = c1;
    prev2 = c2;
    if (pageNo > 0) staged.set(pageNo, Buffer.from(frame));
    if (commitSize > 0) {
      // 提交帧：把本事务暂存的页一次性应用，并按提交时的页数收尾
      for (const [pno, page] of staged) {
        while (pages.length < pno) pages.push(Buffer.alloc(pageSize)); // 稀疏页：空页补齐，避免 Buffer.concat 读到空洞
        pages[pno - 1] = page;
      }
      staged = new Map();
      commitPageCount = commitSize;
    }
    off += WAL_FRAME_HEADER_SIZE + pageSize;
  }
  while (pages.length < commitPageCount) pages.push(Buffer.alloc(pageSize)); // 提交页数超出已有页：补空页，避免稀疏数组
  pages.length = commitPageCount;
  return Buffer.concat(pages);
}
