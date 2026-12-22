// 引用边抽取（T4.1）：chunks 内容 → nodes/edges（图谱数据源）。
// 节点模型（v1 文档级）：doc:<path>（kind=doc/req）/ project:<name>（kind=dir）。
// 边：
//   references —— Markdown 链接 [text](path.md)（相对源文档目录解析，目标必须在库内）
//   belongs    —— 文档 → 所属项目节点（目录即项目）
//   supersedes / evolved-to —— frontmatter 或正文声明（supersedes: <path> / evolved-to: <path>）
//   duplicate-of —— V20：同一内容实体的不同文档（副本 → 规范副本）——"这份内容还在别的目录"
//   evidence   —— V20：同一 git 提交触及的多个文档（共同变更线索，evidence=提交短 sha）
//   evidence 边（历史记录里"同 commit 触及"）随 git 归因（V20 已落地）补齐。

import path from 'node:path';
import fs from 'node:fs/promises';
import type { KbStore, ChunkRow } from './kb-store.ts';

export interface GraphNode {
  id: string;           // doc:<path> | project:<name>
  kind: 'doc' | 'req' | 'dir';
  title: string;
  path: string;
}

export interface GraphEdge {
  from_id: string;
  to_id: string;
  kind: 'references' | 'belongs' | 'supersedes' | 'evolved-to' | 'duplicate-of' | 'evidence';
  evidence: string;     // 出处：chunk:<id> | frontmatter | link:<text> | entity:<id> | git:<short>
}

/** 需求节点识别（设计文档规则三选一）：文件名含「需求/requirements」/ frontmatter type: requirement / 位于 requirements 目录。 */
function isRequirement(docPath: string, fullContent: string): boolean {
  const normalized = docPath.replace(/\\/g, '/');
  if (/需求|requirements/i.test(path.basename(normalized))) return true;
  if (/(^|\/)requirements\//i.test(normalized)) return true;
  if (/^---[\s\S]*?type:\s*requirement/m.test(fullContent)) return true;
  return false;
}

/** 解析 Markdown 链接目标 → 归一化到所属源的 doc_path（prefix + 相对路径，正斜杠）。
 * 多源规则（V17）：doc 在哪个源（prefix 匹配），链接就按该源 root 解析——跨源链接不连（越界）。 */
function resolveLink(docPath: string, linkTarget: string, root: string, prefix: string): string | null {
  const trimmed = linkTarget.trim().split('#')[0]; // 去锚点
  if (!trimmed || /^(https?:|mailto:)/i.test(trimmed)) return null;
  if (!/\.(md|markdown)$/i.test(trimmed)) return null; // v1 只连 Markdown 文档
  const relDoc = prefix ? docPath.slice(prefix.length + 1) : docPath;
  const srcDir = path.dirname(path.join(root, relDoc));
  const resolved = path.resolve(srcDir, trimmed);
  const rel = path.relative(root, resolved).replace(/\\/g, '/');
  if (rel.startsWith('..') || path.isAbsolute(rel)) return null; // 越出该源扫描根
  return prefix ? `${prefix}/${rel}` : rel;
}

/** frontmatter / 正文声明：supersedes / evolved-to 目标路径。 */
function extractDeclaredTargets(content: string): Array<{ kind: 'supersedes' | 'evolved-to'; target: string }> {
  const out: Array<{ kind: 'supersedes' | 'evolved-to'; target: string }> = [];
  for (const line of content.split(/\r?\n/)) {
    const sup = /^supersedes:\s*(\S+)\s*$/im.exec(line);
    if (sup) out.push({ kind: 'supersedes', target: sup[1] });
    const evo = /^evolved-to:\s*(\S+)\s*$/im.exec(line);
    if (evo) out.push({ kind: 'evolved-to', target: evo[1] });
  }
  return out;
}

/** 全库图抽取：chunks → 节点/边集（幂等重建）。
 * 多源（V17）：sources 为 kb-settings 的源清单——doc 按所属源解析链接（前缀归一），跨源不连。 */
export async function extractGraph(store: KbStore, sources: Array<{ root: string; prefix: string }>): Promise<{ nodes: GraphNode[]; edges: GraphEdge[] }> {
  const nodes = new Map<string, GraphNode>();
  const edges = new Map<string, GraphEdge>(); // key: from|to|kind
  const knownDocs = new Set(store.docsList().map(d => d.doc_path));
  // prefix → source（长前缀优先匹配——防源名互为前缀）
  const sortedSources = [...sources].sort((a, b) => b.prefix.length - a.prefix.length);

  function sourceOf(docPath: string): { root: string; prefix: string } | null {
    for (const s of sortedSources) {
      if (s.prefix === '') return s; // 默认源兜底（sortedSources 里 '' 排最后，前面都不中才轮到）
      if (docPath.startsWith(`${s.prefix}/`)) return s;
    }
    return null;
  }

  function addEdge(from: string, to: string, kind: GraphEdge['kind'], evidence: string): void {
    if (from === to) return;
    const key = `${from}|${to}|${kind}`;
    if (!edges.has(key)) edges.set(key, { from_id: from, to_id: to, kind, evidence });
  }

  for (const doc of store.docsList()) {
    const docId = `doc:${doc.doc_path}`;
    const projectId = `project:${doc.project}`;
    const rows: ChunkRow[] = store.chunksOfDoc(doc.doc_path);
    const fullContent = rows.map(r => r.content).join('\n');
    // M1 修复：chunks 已剥 frontmatter，fullContent 永远不含 frontmatter——
    // 需求识别第三路径（frontmatter type: requirement）需要读原文。
    const source = sourceOf(doc.doc_path);
    let rawContent = fullContent;
    if (source) {
      const relPath = source.prefix ? doc.doc_path.slice(source.prefix.length + 1) : doc.doc_path;
      const absPath = path.join(source.root, relPath);
      rawContent = (await fs.readFile(absPath, 'utf8').catch(() => fullContent));
    }
    const isReq = isRequirement(doc.doc_path, rawContent);
    nodes.set(docId, {
      id: docId,
      kind: isReq ? 'req' : 'doc',
      title: path.basename(doc.doc_path),
      path: doc.doc_path,
    });
    nodes.set(projectId, { id: projectId, kind: 'dir', title: doc.project, path: doc.project });
    addEdge(docId, projectId, 'belongs', 'directory');

    // Markdown 链接 → references（source 已在上面取过——读原文与解析链接共用同一个源）
    for (const row of rows) {
      const linkRe = /\[([^\]]*)\]\(([^)]+)\)/g;
      let m: RegExpExecArray | null;
      while ((m = linkRe.exec(row.content)) !== null) {
        if (!source) continue;
        const target = resolveLink(doc.doc_path, m[2], source.root, source.prefix);
        if (!target || !knownDocs.has(target) || target === doc.doc_path) continue;
        addEdge(docId, `doc:${target}`, 'references', `chunk:${row.id}`);
      }
      // 声明式边（supersedes/evolved-to）
      for (const declared of extractDeclaredTargets(row.content)) {
        if (!source) continue;
        const target = resolveLink(doc.doc_path, declared.target, source.root, source.prefix);
        if (!target || !knownDocs.has(target) || target === doc.doc_path) continue;
        addEdge(docId, `doc:${target}`, declared.kind, 'frontmatter');
      }
    }
  }

  // ── V20：副本边（同一内容实体 → 多个文档）──
  // 场景：同一份文档被复制/同步到另一个目录——之前是两个互不相识的文档节点，
  // 现在有 duplicate-of 边把它们连起来（副本 → 规范副本）。
  for (const group of store.duplicateGroups(200)) {
    if (!knownDocs.has(group.canonical_path)) continue;
    for (const docPath of group.docs) {
      if (docPath === group.canonical_path) continue;
      if (!knownDocs.has(docPath)) continue;
      addEdge(`doc:${docPath}`, `doc:${group.canonical_path}`, 'duplicate-of', `entity:${group.entity_id}`);
    }
  }

  // ── V21：共同变更边（同一 git 提交触及的多个文档）──
  // 数据源是 **git_commits 表（git 独立轨道）**，不是 timeline——墨库变更史与 git 版本历史两条线不混流。
  const byCommit = new Map<string, Set<string>>();
  for (const commit of store.gitCommitsAll(2000)) {
    if (!commit.doc_path) continue;
    const docs = byCommit.get(commit.sha) ?? new Set<string>();
    docs.add(commit.doc_path);
    byCommit.set(commit.sha, docs);
  }
  for (const [commit, docSet] of byCommit) {
    const docs = [...docSet].filter(d => knownDocs.has(d)).sort();
    // 一次提交触及过多文档时不铺全连接（防图爆炸）
    if (docs.length < 2) continue;
    const capped = docs.slice(0, 12);
    for (let i = 0; i < capped.length; i++) {
      for (let j = i + 1; j < capped.length; j++) {
        addEdge(`doc:${capped[i]}`, `doc:${capped[j]}`, 'evidence', commit.slice(0, 7));
      }
    }
  }

  return { nodes: [...nodes.values()], edges: [...edges.values()] };
}
