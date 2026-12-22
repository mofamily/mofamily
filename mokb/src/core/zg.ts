// zg 集成层（T1.3）：子进程封装（V1 结论——zg 是子进程不是依赖，CLI 契约锁定 0.3.1）。
// 职责分离：zg 管语义检索，墨库管关系与时间线——这里只做 index/query/文本解析。

import { spawn } from 'node:child_process';

export interface ZgHit {
  rank: number;
  doc_path: string;      // 相对扫描根的路径（正斜杠）
  line_start: number;
  line_end: number;
  heading: string;
  heading_level: number;
  scope: string;         // 文档::章节路径
  preview: string;       // 内容行（去行号前缀）
}

const ZG_TIMEOUT_MS = 60_000;

/** Windows 全局 npm 包是 .cmd shim：直接 spawn 报 ENOENT；Node ≥18.20 出于安全
 * （CVE-2024-27980）spawn .cmd 直接 EINVAL——统一走 cmd.exe /c（其余平台直接 zg）。
 * M2 修复：query 含 cmd.exe 元字符（& | < > ^ "）时可能被 cmd.exe 解析为命令分隔符——
 * 对每个 arg 做转义（^ 前缀），防止命令注入。 */
function escapeCmdArg(arg: string): string {
  return arg.replace(/([&|<>^"%])/g, '^$1');
}

function buildZgProcess(args: string[]): { command: string; args: string[] } {
  return process.platform === 'win32'
    ? { command: 'cmd.exe', args: ['/c', 'zg', ...args.map(escapeCmdArg)] }
    : { command: 'zg', args };
}

function runZg(args: string[], cwd: string, signal?: AbortSignal): Promise<string> {
  return new Promise((resolve, reject) => {
    const { command, args: spawnArgs } = buildZgProcess(args);
    const child = spawn(command, spawnArgs, { cwd, windowsHide: true });
    let stdout = '';
    let stderr = '';
    let aborted = false;
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error(`zg 超时（${ZG_TIMEOUT_MS}ms）: ${args.join(' ')}`));
    }, ZG_TIMEOUT_MS);
    // 硬中断（手册 S-20）：abort 掐断子进程——被掐断的请求不算结论
    if (signal) {
      if (signal.aborted) { aborted = true; child.kill(); }
      else signal.addEventListener('abort', () => { aborted = true; child.kill(); }, { once: true });
    }
    child.stdout.on('data', d => { stdout += String(d); });
    child.stderr.on('data', d => { stderr += String(d); });
    child.on('error', e => { clearTimeout(timer); reject(new Error(`zg 启动失败（未安装？npm i -g @zvec/zvec-grep）: ${e.message}`)); });
    child.on('close', code => {
      clearTimeout(timer);
      if (aborted) reject(new Error('已停止'));
      else if (code === 0) resolve(stdout);
      else reject(new Error(`zg 退出码 ${code}: ${stderr.slice(0, 200)}`));
    });
  });
}

/** 解析 zg 查询输出（V1 锁定的文本结构）：
 * #N <path>:<start>-<end> / heading: x / heading_level: n / scope: y / 行内容（"  12: text"） */
export function parseZgOutput(raw: string): ZgHit[] {
  const hits: ZgHit[] = [];
  const blocks = raw.split(/^#(?=\d+ )/m).filter(b => b.trim());
  for (const block of blocks) {
    const head = /^(\d+) (.*?):(\d+)-(\d+)/.exec(block.trim());
    if (!head) continue;
    const hit: ZgHit = {
      rank: Number(head[1]),
      doc_path: head[2].replace(/\\/g, '/'),
      line_start: Number(head[3]),
      line_end: Number(head[4]),
      heading: '',
      heading_level: 0,
      scope: '',
      preview: '',
    };
    let lastPreview = '';
    for (const line of block.split(/\r?\n/)) {
      const h = /^heading_level:\s*(\d+)/.exec(line);
      if (h) { hit.heading_level = Number(h[1]); continue; }
      const heading = /^heading:\s*(.*)$/.exec(line);
      if (heading) { hit.heading = heading[1]; continue; }
      const scope = /^scope:\s*(.*)$/.exec(line);
      if (scope) { hit.scope = scope[1]; continue; }
      const content = /^\s*\d+:\s?(.*)$/.exec(line);
      if (content && content[1].trim()) lastPreview = content[1];
    }
    hit.preview = lastPreview;
    hits.push(hit);
  }
  return hits;
}

/** 建索引（默认增量；rebuild=true 删除旧索引后全量重建，清除已删文件的向量）。
 *  includeGlob：单文件源传文件名——zg 以目录为工作区，不加 -g 会把整个父目录建索引
 *  （用户选了家目录下的单个文件时等于索引整个用户目录）。 */
export async function zgIndex(root: string, signal?: AbortSignal, rebuild = false, includeGlob?: string): Promise<string> {
  const args = ['--index', ...(rebuild ? ['--rebuild'] : [])];
  if (includeGlob) args.push('-g', includeGlob);
  return runZg(args, root, signal);
}

/** 语义查询：返回解析后的命中（zg 管检索——相关性排序由 zg 决定）。 */
export async function zgQuery(root: string, query: string, limit = 7, includeGlob?: string): Promise<ZgHit[]> {
  const args = [query, '--limit', String(limit)];
  if (includeGlob) args.push('-g', includeGlob);
  const raw = await runZg(args, root);
  return parseZgOutput(raw);
}

/** 单文件源的 -g 参数：文件名含 glob 元字符时无法可靠转义——退化为不加 -g（查询侧仍有 fileRel 后过滤兑底）。 */
function includeGlobOf(fileRel: string | undefined): string | undefined {
  return fileRel && !/[*?\[\]{}!]/.test(fileRel) ? fileRel : undefined;
}

// ── V17 多源：逐源索引/查询，hit.doc_path 加源前缀（与 kb.db doc_path 前缀规则一致）──

export interface ZgSourceLike {
  root: string;
  prefix: string;
  enabled: boolean;
  /** 单文件源（V19）：root=父目录，fileRel=文件名——查询后只保留该文件的命中。 */
  fileRel?: string;
}

/** 逐源建索引（并行；失败的源如实记录不阻塞其他源）。aborted 的源 error='已停止'（不算索引失败）。 */
export async function zgIndexAll(sources: ZgSourceLike[], signal?: AbortSignal, rebuild: boolean | Set<string> = false): Promise<Array<{ source: string; ok: boolean; error?: string; aborted?: boolean }>> {
  const results = await Promise.all(sources.map(async s => {
    try {
      // rebuild 可以是全局布尔，也可以是"需要重建的源"集合（key = prefix，无前缀源用 root）——
      // 只重建有删除的源，不再因为一个源删了文件就全库重嵌入。
      const rebuildThis = typeof rebuild === 'boolean' ? rebuild : rebuild.has(s.prefix || s.root);
      await zgIndex(s.root, signal, rebuildThis, includeGlobOf(s.fileRel));
      return { source: s.prefix || s.root, ok: true };
    } catch (error) {
      const aborted = (error as Error).message === '已停止';
      return { source: s.prefix || s.root, ok: false, error: (error as Error).message, ...(aborted ? { aborted: true } : {}) };
    }
  }));
  return results;
}

/** 多源查询：并行逐源查询 → hit.doc_path 加前缀 → 合并按 rank 排序截 limit。
 * 单文件源（fileRel）：索引/查询发生在父目录，命中只保留该文件（防父目录其他文件混入）。 */
export async function zgQueryAll(sources: ZgSourceLike[], query: string, limit = 7): Promise<ZgHit[]> {
  const perSource = await Promise.all(sources.map(async s => {
    try {
      const hits = await zgQuery(s.root, query, limit, includeGlobOf(s.fileRel));
      return hits
        .filter(h => !s.fileRel || h.doc_path === s.fileRel)
        .map(h => ({ ...h, doc_path: s.prefix ? `${s.prefix}/${h.doc_path}` : h.doc_path }));
    } catch {
      return []; // 单源失败不阻塞其他源（zg 未装的源静默跳过）
    }
  }));
  const merged = perSource.flat().sort((a, b) => a.rank - b.rank);
  return merged.slice(0, limit);
}
