// 墨库 service 路由层（T5.5 + V19 单页工作台）：把 Electron 壳里的 IPC handler 逻辑抽成
// 可注入的 dispatch 函数——壳（preload IPC）与独立 Node 服务（HTTP）共用同一份业务。
// dispatch 只管"路径+参数 → 载荷"，鉴权/信封/静态托管在 server.ts；测试直接打 dispatch。

import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { FamilyError, familyApi, list as registryList, newToken } from '@mofamily/kernel';
import { KbStore, type TimelineEvent } from '../core/kb-store.ts';
import { listFiles, DEFAULT_IGNORES } from '../core/scanner.ts';
import { CHUNK_ID_SETTING_KEY, CHUNK_ID_VERSION, splitDocumentIntoChunks, type SplitOptions } from '../core/chunks.ts';
import { diffDocChunks } from '../core/snapshot.ts';
import { zgQueryAll, zgIndexAll } from '../core/zg.ts';
import { assembleAnswer, applyAnswerFilter } from '../core/answer.ts';
import { extractGraph } from '../core/edges.ts';
import { graphQuery, graphAll } from '../core/graph.ts';
import { memoSearch } from '../core/memo-bridge.ts';
import { enrich } from '../core/enrichment.ts';
import { gitHistoryOfDoc } from '../core/git-history.ts';
import { commitBatch, ensureRepo, isManagedDir, repoStatus } from '../core/managed-repo.ts';
import { hybridSearch } from '../core/hybrid-search.ts';
import { getVectorIndex, vectorStatus } from '../core/vector-runtime.ts';
import { embedText } from '../core/embedding.ts';
import { depositFiles, libraryDirFor } from '../core/deposit.ts';
import { saveSettings } from '../core/settings-io.ts';
import type { KbSettings } from '../core/kb-settings.ts';
import { sourceOfDoc, DEFAULT_CHUNKING, type KbSource, type ChunkingConfig } from '../core/kb-settings.ts';

/** 启用源（扫描/检索只对启用源生效）。 */
function enabledSources(sources: KbSource[]): KbSource[] {
  return sources.filter(s => s.enabled);
}

/** zg 源视图：目录源 root 即扫描根；单文件源 root=父目录 + fileRel 过滤命中。
 * （zg 子进程 cwd 必须是目录——单文件源绝不能把文件路径当 root 传下去。） */
export function zgSourcesOf(active: KbSource[]): Array<{ root: string; prefix: string; enabled: boolean; fileRel?: string }> {
  return active.map(s => s.type === 'file'
    ? { root: path.dirname(s.root), prefix: s.prefix, enabled: true, fileRel: path.basename(s.root) }
    : { root: s.root, prefix: s.prefix, enabled: true });
}

/** 源级分片合并：全局默认 ← 源覆盖（只覆盖给出的键）。 */
function chunkingFor(source: KbSource, global: ChunkingConfig): SplitOptions {
  const c = { ...global, ...(source.chunking ?? {}) };
  return { maxChunkChars: c.maxChunkChars, overlapChars: c.overlapChars, minChunkChars: c.minChunkChars, headingLevel: c.headingLevel };
}

/** 源级入片白名单：源覆盖扩展名优先，否则全局（md 恒含——归一化保证）。 */
function allowedExts(source: KbSource, global: ChunkingConfig): Set<string> {
  return new Set((source.chunking?.extensions ?? global.extensions).map(e => e.toLowerCase()));
}

/** 扫描进度（U-18 动态感知：不定态反馈——正在处理哪个源/文档、已处理量、耗时；不做百分比估算）。 */
export interface ScanProgress {
  phase: 'scan' | 'graph' | 'index' | 'done';
  /** 当前源名（scan 阶段）；graph/index 阶段为空。 */
  source: string;
  /** 当前文档相对路径（scan 阶段）。 */
  doc?: string;
  /** 已处理文档数 / 已见文件总数（scan 阶段）。 */
  docs: number;
  files: number;
  chunks: number;
  elapsedMs: number;
}

export interface ScanOpts {
  mode?: 'incremental' | 'full';
  /** 硬中断（手册 S-20）：被中止的扫描不算完整结论——已入库部分保留，结果标 aborted。 */
  signal?: AbortSignal;
  /** 进度回调（主进程节流后推给渲染层）。 */
  onProgress?: (p: ScanProgress) => void;
  /** 墨坊在线探测替身（测试注入）；缺省用 registry 心跳探测。 */
  mofangProbe?: () => Promise<boolean>;
}

/** agent 标注输出解析：从模型文本里截取 JSON 对象（容忍代码块标记等杂质），失败返回 null（如实留痕）。 */
function parseEnhanceJson(text: string): { summary: string; keywords: string[] } | null {
  const start = text.indexOf('{');
  const end = text.lastIndexOf('}');
  if (start < 0 || end <= start) return null;
  try {
    const raw = JSON.parse(text.slice(start, end + 1)) as { summary?: unknown; keywords?: unknown };
    const summary = typeof raw.summary === 'string' ? raw.summary.trim().slice(0, 120) : '';
    const keywords = Array.isArray(raw.keywords)
      ? raw.keywords.filter((k): k is string => typeof k === 'string' && !!k.trim()).map(k => k.trim().slice(0, 20)).slice(0, 6)
      : [];
    if (!summary && !keywords.length) return null;
    return { summary: summary || '（模型未给出摘要）', keywords };
  } catch {
    return null;
  }
}

/** 文档归属源：最长前缀优先，避免默认源清到其他源的文档。 */
function docsOfSource(store: KbStore, sources: KbSource[], source: KbSource): string[] {
  return store.docsList().map(d => d.doc_path).filter(docPath => {
    const owners = sources.filter(s => !s.prefix || docPath === `${s.prefix}/${path.basename(s.root)}` || docPath.startsWith(`${s.prefix}/`));
    const owner = owners.sort((a, b) => b.prefix.length - a.prefix.length)[0];
    return owner === source || (!owner && !source.prefix);
  });
}

/** 墨坊在线探测（agent 标注前置，2026-12-08 用户定案：无手拨开关——状态实时反映墨坊）：
 * registry 心跳 TTL（90s）内有 mofang 条目即视为在线；探测失败按离线处理（不猜）。
 * 可注入（opts.mofangProbe）供测试替身。 */
async function mofangOnline(): Promise<boolean> {
  try {
    const entries = await registryList();
    return entries.some(e => e.id === 'mofang');
  } catch {
    return false;
  }
}

/** 扫描 + 快照归因 + 图抽取（V17 多源 + V19 源级分片/单文件源/操作历史）：
 * 逐启用源 listFiles（dir 递归 / file 单文件）→ 白名单过滤 → splitDocumentIntoChunks 按格式分发 →
 * diff → 写 timeline → 整批替换 → 边抽取重建 nodes/edges → zg 逐源建索引 → 记操作历史。 */
export async function scanAndAttribute(store: KbStore, sources: KbSource[], chunking: ChunkingConfig = DEFAULT_CHUNKING, scanPrefixes?: string[], opts?: ScanOpts): Promise<{
  files: number; docs: number; chunks: number; events: number; removedDocs: number; aborted?: boolean;
  /** 本次是否执行了分片标识升级的一次性全量重建（版本差异触发）。 */
  chunkIdMigrated?: boolean;
  perSource: Array<{ source: string; root: string; files: number; docs: number; chunks: number; error?: string }>;
  graph: { nodes: number; edges: number }; stats: ReturnType<KbStore['stats']>;
}> {
  // scanPrefixes（V19 源卡「增量扫描」）：只扫指定源（zg 索引同样只对它们）——
  // 缺省 = 全部启用源（兼容旧调用与 MCP）。图重建仍读全库（doc 均在库内）。
  const active = enabledSources(sources).filter(s => !scanPrefixes?.length || scanPrefixes.includes(s.prefix));
  // #3 分片标识升级：kb.db 里记录的版本与当前算法版本不一致时，强制全量重建一次。
  // 历史库不关心，但要避免「hash 未变 → replaceDocChunks 跳过」让旧 id 长期残留。
  const chunkIdPrevious = store.getSetting(CHUNK_ID_SETTING_KEY);
  const versionNeedsWrite = chunkIdPrevious !== String(CHUNK_ID_VERSION);
  // 空库是首次入库（不是升级）：照常记 created 时间线，只在成功后打版本标记。
  const chunkIdMigration = versionNeedsWrite && store.stats().chunks > 0;
  const mode: 'incremental' | 'full' = chunkIdMigration ? 'full' : (opts?.mode ?? 'incremental');
  const suppressTimelineEvents = chunkIdMigration;
  const signal = opts?.signal;
  const onProgress = opts?.onProgress;
  const startedAt = Date.now();
  let lastPushAt = 0;
  const push = (p: Omit<ScanProgress, 'elapsedMs'>): void => {
    if (!onProgress) return;
    const now = Date.now();
    if (p.phase !== 'done' && now - lastPushAt < 300) return; // 节流（done 必达，保证浮层能收尾）
    lastPushAt = now;
    onProgress({ ...p, elapsedMs: now - startedAt });
  };
  const abortedNow = (): boolean => !!signal?.aborted;
  let docCount = 0;
  let chunkTotal = 0;
  let eventTotal = 0;
  let fileTotal = 0;
  let aborted = false;
  let removedDocs = 0;
  // 有删除的源（key 与 zgIndexAll 一致：prefix，无前缀源用 root）——只重建这些源的 zg 索引
  const removedSources = new Set<string>();
  const perSource: Array<{ source: string; root: string; files: number; docs: number; chunks: number; error?: string }> = [];
  const changedDocs = new Set<string>();
  // 批次 id（2026-12-08 用户定案：子事件显式关联父操作——时间线事件与本次扫描的全部流水共享同一 id，
  // 前端按 id 精确分组，不做时间推断）
  const opId = newToken();
  let scanFailed = false;
  try {
    for (const source of active) {
      if (abortedNow()) { aborted = true; break; }
      const allow = allowedExts(source, chunking);
      const files = await listFiles(source.root, source.type === 'dir' ? (source.ignores.length ? source.ignores : DEFAULT_IGNORES) : []);
      const preloaded = new Map<string, string>();
      if (mode === 'full') {
        for (const file of files) {
          if (!allow.has(path.extname(file.path).toLowerCase())) continue;
          try {
            preloaded.set(file.path, await readFile(source.type === 'file' ? source.root : path.join(source.root, file.path), 'utf8'));
          } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
          }
        }
      }
      if (mode === 'full') {
        const purged = await store.purgeDocs(docsOfSource(store, sources, source), false, { timeline: !suppressTimelineEvents });
        await store.recordOp('scan', `全量扫描：清空源「${source.name}」${purged} 篇旧文档后重建`, undefined, false, opId);
      }
      const currentDocs = new Set(files.filter(f => allow.has(path.extname(f.path).toLowerCase()))
        .map(f => source.prefix ? `${source.prefix}/${f.path}` : f.path));
      const staleDocs = docsOfSource(store, sources, source).filter(p => !currentDocs.has(p));
      if (staleDocs.length) {
        await store.purgeDocs(staleDocs, false, { timeline: !suppressTimelineEvents });
        // V22：向量索引同步摘除已删文档的向量（否则集合里留着死向量——命中不到但白占体积、还可能被当成近似对）
        try {
          const vectorIndex = getVectorIndex(store);
          for (const docPath of staleDocs) await vectorIndex.removeDoc(docPath);
        } catch (error) {
          await store.recordOp('scan', `向量索引摘除失败（${staleDocs.length} 篇已删文档的向量可能残留）：${(error as Error).message}`, undefined, false, opId);
        }
        // 分片标识升级期间不写 created/removed 噪声：这次重建不是内容变更。
        if (!suppressTimelineEvents) {
          const now = new Date().toISOString();
          for (const docPath of staleDocs) {
            await store.recordTimeline(docPath, [{
              chunk_id: `file:${docPath}`, event: 'removed', time: now, source: 'scan',
              summary: '文件已删除或不再符合扫描规则，旧分片已移除',
            }], false, opId);
          }
        }
        removedDocs += staleDocs.length;
        removedSources.add(source.prefix || (source.type === 'file' ? path.dirname(source.root) : source.root));
      }
      let srcDocs = 0;
      let srcChunks = 0;
      for (const file of files) {
        if (abortedNow()) { aborted = true; break; }
        const ext = path.extname(file.path).toLowerCase();
        if (!allow.has(ext)) continue;
        const docPath = source.prefix ? `${source.prefix}/${file.path}` : file.path;
        let content = preloaded.get(file.path);
        if (content === undefined) {
          try {
            content = await readFile(source.type === 'file' ? source.root : path.join(source.root, file.path), 'utf8');
          } catch (error) {
            if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue;
            throw error;
          }
        }
        const oldRows = store.chunksOfDoc(docPath);
        const drafts = splitDocumentIntoChunks(docPath, content, ext, chunkingFor(source, chunking));
        // 分片标识升级（内容 hash 未变、旧 id 与新草稿无交集）：静默重建分片，
        // 不记 created/removed 时间线噪声，也不触发富化（内容其实没变）。
        const idSchemeChanged = oldRows.length > 0 && oldRows[0].hash === file.hash && !oldRows.some(row => drafts.some(d => d.id === row.id));
        const events = suppressTimelineEvents || idSchemeChanged ? [] : diffDocChunks(oldRows, drafts, docPath);
        if (events.length) changedDocs.add(docPath);
        await store.replaceDocChunks(docPath, drafts, file.hash, false);
        await store.recordTimeline(docPath, events, false, opId);
        eventTotal += events.length;
        srcDocs++;
        srcChunks += drafts.length;
        push({ phase: 'scan', source: source.name, doc: file.path, docs: docCount + srcDocs, files: fileTotal + files.length, chunks: chunkTotal + srcChunks });
      }
      docCount += srcDocs;
      chunkTotal += srcChunks;
      fileTotal += files.length;
      perSource.push({ source: source.name, root: source.root, files: files.length, docs: srcDocs, chunks: srcChunks });
    }
  } catch (error) {
    scanFailed = true;
    throw error;
  } finally {
    if (scanFailed) await store.persist();
  }
  // 无启用源：不动库、不重建图、不碰 zg（保住 keep-data 残留数据的图边），如实记流水
  if (!active.length) {
    const gs = store.graphStats();
    await store.recordOp('scan', '扫描：0 文档（无启用源）', { perSource }, true, opId);
    push({ phase: 'done', source: '', docs: 0, files: 0, chunks: 0 });
    return { files: 0, docs: 0, chunks: 0, events: 0, removedDocs: 0, chunkIdMigrated: false, perSource, graph: { nodes: gs.nodes, edges: gs.edges }, stats: store.stats() };
  }
  // 硬中断（S-20）：被中止的扫描不重建图、不建 zg 索引、不记完整流水——已入库部分保留
  // （增量语义天然支持部分更新，下次扫描继续），结果带 aborted 标记由调用方如实反馈。
  if (aborted) {
    await store.recordOp('scan', `扫描已停止（部分完成）：${docCount} 文档 / ${chunkTotal} 分片——已入库部分保留，结果不作为完整结论`, { perSource }, true, opId);
    push({ phase: 'done', source: '', docs: docCount, files: fileTotal, chunks: chunkTotal });
    return {
      files: fileTotal, docs: docCount, chunks: chunkTotal, events: eventTotal, removedDocs, aborted: true,
      chunkIdMigrated: false,
      perSource, graph: store.graphStats(), stats: store.stats(),
    };
  }
  // V21：富化（内容实体 + git 版本采集）——必须在图抽取之前：
  // 副本边（duplicate-of）依赖内容实体表；共同变更边（evidence）依赖 git_commits 独立轨道。
  // git 版本**不写 timeline**：墨库变更史是扫描归因，git 版本历史是 git 的事，两条线不混流。
  push({ phase: 'graph', source: '', docs: docCount, files: fileTotal, chunks: chunkTotal });
  const enrichment = await enrich(store, {
    sources: active.map(s => ({ root: s.type === 'file' ? path.dirname(s.root) : s.root, prefix: s.prefix })),
    changed: [...changedDocs],
    persist: false,
    // V22：变更文档**增量**入索引 + 检测近似（不可用时如实降级不阻塞入库）
    //      护栏：只有持久化库才有数据目录——内存库（测试/只读快照）不做向量富化，
    //      否则会写进生产 %APPDATA%\MoFamily\mokb\vectors。
    vector: store.hasFile()
      ? { index: getVectorIndex(store), embed: embedText, docPaths: [...changedDocs] }
      : null,
  });
  // 图抽取（多源：doc 按所属源解析链接，跨源不连；单文件源按父目录解析）→ 幂等重建
  push({ phase: 'graph', source: '', docs: docCount, files: fileTotal, chunks: chunkTotal });
  const graph = await extractGraph(store, active.map(s => ({ root: s.type === 'file' ? path.dirname(s.root) : s.root, prefix: s.prefix })));
  await store.replaceGraph(graph.nodes, graph.edges, false);
  // zg 逐源建索引（Promise.all 保序，失败源如实记录——索引失败不影响 kb.db 真源）
  push({ phase: 'index', source: '', docs: docCount, files: fileTotal, chunks: chunkTotal });
  const zgResults = await zgIndexAll(zgSourcesOf(active), signal, mode === 'full' ? true : removedSources);
  zgResults.forEach((r, i) => {
    const row = perSource[i];
    if (row && !r.ok && !r.aborted) row.error = `zg 索引失败: ${r.error ?? '未知'}`;
  });
  if (signal?.aborted || zgResults.some(r => r.aborted)) aborted = true;
  if (aborted) {
    await store.recordOp('scan', `扫描已停止：分片已更新，但索引未完整完成——下次扫描可继续`, { perSource }, true, opId);
    push({ phase: 'done', source: '', docs: docCount, files: fileTotal, chunks: chunkTotal });
    return {
      files: fileTotal, docs: docCount, chunks: chunkTotal, events: eventTotal, removedDocs, aborted: true,
      chunkIdMigrated: false,
      perSource, graph: store.graphStats(), stats: store.stats(),
    };
  }
  // agent 增强标注（2026-12-08 用户定案：无手拨开关——墨坊在线即自动增强，状态实时反映墨坊，
  // 不是关闭检测）：本次扫描有文档变更时，registry 心跳 TTL 内判定墨坊在线 → 对变更文档
  // （最多 10 篇）走家族统一模型通道（墨坊 /family/chat）生成一行摘要+关键词追加进扫描流水；
  // 离线如实留痕跳过。切分永远确定性——agent 只做增强标注不做切分；通道失败即停止后续标注
  // 并如实留痕（不阻塞扫描）。
  let enhanceNote = '';
  if (changedDocs.size) {
    const online = await (opts?.mofangProbe ?? mofangOnline)();
    if (!online) {
      enhanceNote = '\n· agent 标注：墨坊离线，跳过（墨坊在线后的扫描将自动增强标注）';
    } else {
      const lines: string[] = [];
      for (const docPath of [...changedDocs].sort().slice(0, 10)) {
        const excerpt = store.chunksOfDoc(docPath).slice(0, 3).map(c => c.content).join('\n').slice(0, 2400);
        const chat = await familyApi.mofang.chat({
          messages: [
            { role: 'system', content: '你是知识库文档标注助手。只输出一个 JSON 对象：{"summary":"不超过60字的中文摘要","keywords":["关键词",...]}（关键词 3-6 个），不要输出任何其他文字或代码块标记。' },
            { role: 'user', content: `doc_path: ${docPath}\n内容片段：\n${excerpt}` },
          ],
          temperature: 0.2,
          max_tokens: 300,
          source: 'mokb',
        }, { timeoutMs: 60_000 });
        if (!chat.ok) {
          lines.push(`${docPath} → agent 标注失败（${chat.error}）——通道不可用，其余文档不再尝试`);
          break;
        }
        const parsed = parseEnhanceJson(chat.data.content);
        if (parsed) {
          lines.push(`${docPath} → ${parsed.summary}［${parsed.keywords.join('、')}］（${chat.data.model}）`);
        } else {
          lines.push(`${docPath} → agent 输出不符合约定 JSON，原文留痕：${chat.data.content.slice(0, 120)}`);
        }
      }
      enhanceNote = `\n· agent 标注：\n  ${lines.join('\n  ')}`;
    }
  }
  // ── V21：受管目录的批次提交（提交时机定案①：入库批次结束即提交）──
  // 只有受管目录才建仓/提交；用户指派的外部目录一律只读（不 init、不 commit、不写任何东西）。
  // 粒度 = 一批次一提交（不按文件拆）；无变更不提交；失败不阻塞入库（如实回报）。
  const managedDirs = store.managedDirs();
  const managedCommits: Array<{ dir: string; ok: boolean; sha: string | null; committed: number; reason?: string }> = [];
  if (managedDirs.length) {
    const message = `墨库入库：${docCount} 文档 / ${chunkTotal} 分片 / 移除 ${removedDocs} 篇（批次 ${opId.slice(0, 8)}）`;
    for (const source of active) {
      const dir = source.type === 'file' ? path.dirname(source.root) : source.root;
      if (!isManagedDir(dir, managedDirs)) continue;
      const ensured = await ensureRepo(dir);
      if (ensured.reason) {
        managedCommits.push({ dir, ok: false, sha: null, committed: 0, reason: ensured.reason });
        continue;
      }
      const result = await commitBatch(dir, message);
      managedCommits.push({ dir, ok: result.ok, sha: result.sha, committed: result.committed, reason: result.reason });
    }
  }
  const managedNote = managedCommits.length
    ? ` · 版本提交 ${managedCommits.filter(c => c.ok && c.sha).length}/${managedCommits.length} 个受管目录${managedCommits.some(c => !c.ok) ? '（有失败，如实见流水）' : ''}`
    : '';
  // 操作历史（V19）：每个用户操作都有流水。2026-12-07 起分片规则随流水留痕（用户要求：分片轨迹含规则/结果/文件名）
  // V21：富化结果也随流水留痕（内容实体数 / 副本组 / git 版本采集 / 受管目录版本提交）——如实可查。
  const enrichNote = enrichment.git.skipped.length
    ? ` · git 版本 ${enrichment.git.files} 文件/${enrichment.git.versions} 条（${enrichment.git.skipped.length} 处未采集：${enrichment.git.skipped.slice(0, 2).map(s => `${s.path}—${s.reason}`).join('；')}）`
    : ` · git 版本 ${enrichment.git.files} 文件/${enrichment.git.versions} 条`;
  // 首次入库/升级重建成功才写版本标记：中途取消/失败下次还会重试，不留下半成品的一致性假象。
  if (versionNeedsWrite) {
    await store.setSetting(CHUNK_ID_SETTING_KEY, String(CHUNK_ID_VERSION), false);
  }
  const migrationNote = chunkIdMigration
    ? ` · 分片标识升级 v${chunkIdPrevious ?? 1}→v${CHUNK_ID_VERSION}（一次性全量重建，时间线噪声已抑制）`
    : '';
  await store.recordOp('scan', `${mode === 'full' ? '全量扫描' : '扫描'}：${docCount} 文档 / ${chunkTotal} 分片 / 事件 ${eventTotal} 条 / 移除 ${removedDocs} 篇 · 分片规则 ${chunking.maxChunkChars} 字 · 重叠 ${chunking.overlapChars} · 标题级别 ${chunking.headingLevel} · 内容实体 ${enrichment.content.entities}（副本组 ${enrichment.content.duplicateGroups}）${enrichNote}${managedNote}${enhanceNote}${migrationNote}`, { perSource, removedDocs, chunking: { ...chunking }, enrichment, managedCommits, ...(chunkIdMigration ? { chunkIdMigration: { from: chunkIdPrevious ?? '1', to: String(CHUNK_ID_VERSION) } } : {}) }, false, opId);
  await store.persist();
  push({ phase: 'done', source: '', docs: docCount, files: fileTotal, chunks: chunkTotal });
  return {
    files: fileTotal, docs: docCount, chunks: chunkTotal, events: eventTotal, removedDocs,
    chunkIdMigrated: chunkIdMigration,
    perSource,
    graph: { nodes: graph.nodes.length, edges: graph.edges.length }, stats: store.stats(),
  };
}

/** 项目视图聚合（T4.4，与壳同款：docsList 按项目归组）。 */
function projectsOf(store: KbStore): Array<{ project: string; docs: number; chunks: number; items: Array<{ doc_path: string; chunks: number; updated_at: string }> }> {
  const docs = store.docsList();
  const byProject = new Map<string, Array<{ doc_path: string; chunks: number; updated_at: string }>>();
  for (const d of docs) {
    const list = byProject.get(d.project) ?? [];
    list.push({ doc_path: d.doc_path, chunks: d.chunks, updated_at: d.updated_at });
    byProject.set(d.project, list);
  }
  return [...byProject.entries()].map(([project, items]) => ({
    project, docs: items.length, chunks: items.reduce((s, i) => s + i.chunks, 0),
    items: items.sort((a, b) => b.updated_at.localeCompare(a.updated_at)),
  }));
}

/** 文件树（V19「浏览」）：每启用源一棵（源=根），目录/文件两级聚合，带分片数。壳 IPC 与 HTTP 共用。 */
export function treeOf(store: KbStore, sources: KbSource[]): Array<{
  name: string; prefix: string; type: 'dir' | 'file'; root: string; docs: number; chunks: number;
  tree: { name: string; path: string; chunks: number; children?: Array<{ name: string; path: string; chunks: number; children?: unknown[] }> };
}> {
  interface Node { name: string; path: string; chunks: number; children?: Node[] }
  const docs = store.docsList();
  const active = enabledSources(sources);
  // 前缀互斥集：用全部源（含停用）——停用源的数据仍归属该源，不得泄漏进默认源的树
  const otherPrefixes = sources.filter(s => s.prefix !== '').map(s => s.prefix);
  return active.map(s => {
    const scoped = docs
      .filter(d => s.prefix ? d.doc_path.startsWith(`${s.prefix}/`) : !otherPrefixes.some(pre => d.doc_path.startsWith(`${pre}/`)))
      .sort((a, b) => a.doc_path.localeCompare(b.doc_path));
    const root: Node = { name: s.name, path: '', chunks: 0, children: [] };
    const dirIndex = new Map<string, Node>([['', root]]);
    for (const d of scoped) {
      const rel = s.prefix ? d.doc_path.slice(s.prefix.length + 1) : d.doc_path;
      // 目录层级按归一化斜杠切分（doc_path 在 Windows 是反斜杠——不归一就没有目录层级，
      // 全部平铺在根下）；文件节点 path 保留原始 rel（树 key → pickDoc 必须与库中 doc_path 一致）
      const parts = rel.replace(/\\/g, '/').split('/');
      let dirPath = '';
      let parent = root;
      for (let i = 0; i < parts.length - 1; i++) {
        dirPath = dirPath ? `${dirPath}/${parts[i]}` : parts[i];
        let node = dirIndex.get(dirPath);
        if (!node) {
          node = { name: parts[i], path: dirPath, chunks: 0, children: [] };
          dirIndex.set(dirPath, node);
          parent.children!.push(node);
        }
        parent = node;
      }
      parent.children!.push({ name: parts[parts.length - 1], path: rel, chunks: d.chunks });
    }
    const sortRec = (n: Node): void => {
      if (!n.children) return;
      n.children.sort((a, b) => (!!b.children as boolean ? 1 : 0) - (!!a.children as boolean ? 1 : 0) || a.name.localeCompare(b.name));
      n.children.forEach(sortRec);
    };
    sortRec(root);
    return {
      name: s.name, prefix: s.prefix, type: s.type, root: s.root,
      docs: scoped.length, chunks: scoped.reduce((a, b) => a + b.chunks, 0), tree: root,
    };
  });
}

/** 全量重建前置（V19「修复」）：清空某源已入库数据（保留源配置），随后调用方触发扫描。 */
export async function resetSourceData(store: KbStore, sources: KbSource[], prefix: string): Promise<{ purged: number }> {
  const source = sources.find(s => s.prefix === prefix);
  if (!source) throw new FamilyError('源不存在', 400, 'invalid_request');
  const victims = docsOfSource(store, sources, source);
  const purged = await store.purgeDocs(victims);
  await store.recordOp('source', `清空源「${source.name}」已入库数据（${purged} 文档）——待全量重建`);
  return { purged };
}

/** 路径包含判断（兼容盘根 G:\ 与 Windows 大小写/分隔符）；禁止 ../ 逃逸。 */
export function pathWithin(root: string, file: string): boolean {
  const relative = path.relative(path.resolve(root), path.resolve(file));
  return relative === '' || (!relative.startsWith(`..${path.sep}`) && relative !== '..' && !path.isAbsolute(relative));
}

/** 打开文档（独立服务版）：Windows 直调 explorer，避免 cmd 解释路径中的元字符。 */
function openDocNative(resolved: string): Promise<{ ok: boolean; error?: string }> {
  return new Promise((resolve) => {
    const [cmd, args] = process.platform === 'win32'
      ? ['explorer.exe', [resolved]]
      : process.platform === 'darwin'
        ? ['open', [resolved]]
        : ['xdg-open', [resolved]];
    const child = spawn(cmd, args, { detached: true, stdio: 'ignore', windowsHide: true });
    // N4 修复：5s watchdog——error/spawn 均不触发时兜底 resolve，防止 Promise 永久挂起
    const watchdog = setTimeout(() => { child.kill(); resolve({ ok: false, error: '打开文档超时（5s）' }); }, 5_000);
    child.on('error', error => { clearTimeout(watchdog); resolve({ ok: false, error: error.message }); });
    child.on('spawn', () => { clearTimeout(watchdog); child.unref(); resolve({ ok: true }); });
  });
}

function requireParam(searchParams: URLSearchParams, key: string, body?: Record<string, unknown>): string {
  const value = searchParams.get(key) ?? (typeof body?.[key] === 'string' ? (body[key] as string) : '');
  if (!value.trim()) throw new FamilyError(`${key} 必填`, 400, 'invalid_request');
  return value.trim();
}

/**
 * 家族沉淀（V23）：把家族产品的产物（墨忆的记忆 / 墨镜的账本 / 墨渠的产物——**本质都是文件**）
 * 复制进墨库的沉淀层 → 分片 → 索引 → 版本 → 图谱。
 * 定位：墨库不是墨忆的附属，而是**横切全家族的一层**（见 core/deposit.ts 的定位说明）。
 *
 * 流程：受管目录登记 → 复制（幂等）→ 登记为扫描源 → 增量扫描该源 → 入库批次提交版本。
 */
export async function depositAndIndex(
  store: KbStore,
  settings: KbSettings,
  input: { product: string; files: string[]; title?: string; note?: string },
  opts: { env?: NodeJS.ProcessEnv; settingsFile?: string; save?: (next: KbSettings) => Promise<KbSettings> } = {},
): Promise<{ deposit: Awaited<ReturnType<typeof depositFiles>>; sources: KbSource[]; scan?: { docs: number; chunks: number; events: number } }> {
  const env = opts.env ?? process.env;
  const libraryRoot = libraryDirFor(store.dataDir());

  // ① 沉淀库根纳入受管目录 → 入库批次结束时自动 git init + 提交（版本天然可追溯）
  const managed = store.managedDirs();
  if (!managed.some(d => path.resolve(d) === path.resolve(libraryRoot))) {
    await store.setManagedDirs([...managed, libraryRoot]);
  }

  // ② 沉淀（复制 + 幂等 + 账本）
  const deposit = await depositFiles(store, input, { libraryRoot });
  if (!deposit.product || deposit.errors.some(e => !e.source_path)) {
    return { deposit, sources: settings.sources };
  }

  // ③ 登记为扫描源（prefix = product；已存在则复用）
  let next = settings;
  if (!settings.sources.some(s => s.prefix === deposit.product)) {
    const sources: KbSource[] = [...settings.sources, {
      name: `沉淀·${deposit.product}`,
      root: path.join(libraryRoot, deposit.product),
      type: 'dir',
      ignores: [],
      enabled: true,
      prefix: deposit.product,
    }];
    next = opts.save
      ? await opts.save({ ...settings, sources })
      : await saveSettings(store, { ...settings, sources }, env);
  }

  // ④ 增量扫描该源（分片 → zg 索引 → zvec 统一索引 → 近似重复 → 受管目录版本提交）
  //    agent 标注用**默认真实探测**（墨坊在线才标注）——不硬编码跳过。
  const scan = await scanAndAttribute(store, next.sources, next.chunking, [deposit.product], {
    mode: 'incremental',
  });

  await store.recordOp('source', `家族沉淀：${deposit.product} 入库 ${deposit.deposited.length} 件（跳过 ${deposit.skipped.length}）→ ${scan.docs} 文档 / ${scan.chunks} 分片`);
  return { deposit, sources: next.sources, scan: { docs: scan.docs, chunks: scan.chunks, events: scan.events } };
}

/**
 * API dispatch：method + pathname + query(+body) → 载荷（unknown = JSON 可序列化）。
 * 与壳的 IPC handler 一一对应。V19 新增：timeline-page（滚动分页）/ tree（文件树）/ ops（操作历史）；
 * search 加 prefixes 源过滤；open-doc 支持单文件源。
 */
export async function dispatchApi(opts: {
  store: KbStore;
  sources: KbSource[];
  /** 全局分片配置（V19）：/api/scan 用；缺省 = DEFAULT_CHUNKING。 */
  chunking?: ChunkingConfig;
  /** 墨坊在线探测替身（测试注入）：/api/scan 收尾 agent 标注的前置探测。 */
  mofangProbe?: () => Promise<boolean>;
  method: string;
  pathname: string;
  searchParams: URLSearchParams;
  body?: Record<string, unknown>;
  /** HTTP 扫描的硬中断与动态进度；Electron IPC 由 main 注入同款参数。 */
  signal?: AbortSignal;
  onProgress?: (p: ScanProgress) => void;
}): Promise<unknown> {
  const { store, sources, method, pathname, searchParams } = opts;
  const body = opts.body ?? {};
  const active = enabledSources(sources);
  switch (pathname) {
    case '/api/scan': {
      if (method !== 'POST') throw new FamilyError('scan 只支持 POST', 405, 'method_not_allowed');
      // prefixes（V19 源卡单源扫描）：数组或逗号分隔串——只扫指定源
      const rawPrefixes = body.prefixes;
      const scanPrefixes = Array.isArray(rawPrefixes)
        ? rawPrefixes.filter((v): v is string => typeof v === 'string')
        : typeof rawPrefixes === 'string' ? rawPrefixes.split(',').map(v => v.trim()).filter(Boolean) : undefined;
      const mode = body.mode === 'full' ? 'full' : 'incremental';
      return scanAndAttribute(store, sources, opts.chunking ?? DEFAULT_CHUNKING, scanPrefixes, {
        mode,
        signal: opts.signal,
        onProgress: opts.onProgress,
        mofangProbe: opts.mofangProbe,
      });
    }
    case '/api/search': {
      const query = requireParam(searchParams, 'q', body);
      const limitParam = Number(searchParams.get('limit') ?? body.limit ?? 7);
      const topk = Number.isInteger(limitParam) && limitParam > 0 ? limitParam : 7;
      // 源过滤（V19）：prefixes 逗号分隔；缺省 = 全部启用源
      const prefixesRaw = (searchParams.get('prefixes') ?? (typeof body.prefixes === 'string' ? body.prefixes : '')).trim();
      const scoped = prefixesRaw
        ? active.filter(s => prefixesRaw.split(',').map(v => v.trim()).includes(s.prefix))
        : active;
      // V22：混合检索（zvec 跨源向量 + zg 关键词 → RRF 合并）；向量路不可用时如实降级为纯关键词
      const search = await hybridSearch({
        query,
        topk,
        sources: zgSourcesOf(scoped),
        index: getVectorIndex(store),
        store,
        prefixes: scoped.map(s => s.prefix),
      });
      const answer = assembleAnswer(store, query, search.hits);
      // T2.3 过滤（文档类型 + 内容变更时间范围）——作用于"最新内容"与"路径直达"两段
      const docType = (searchParams.get('docType') ?? (typeof body.docType === 'string' ? body.docType : '')).trim();
      const since = (searchParams.get('since') ?? (typeof body.since === 'string' ? body.since : '')).trim();
      const until = (searchParams.get('until') ?? (typeof body.until === 'string' ? body.until : '')).trim();
      const filtered = applyAnswerFilter(store, answer, { docType, since, until });
      await store.recordOp('search', `「${query}」命中 ${filtered.latest.length} 段${search.degraded ? `（降级：${search.note}）` : ''}${docType || since || until ? ` · 过滤 类型=${docType || '全部'} 时间=${since || '不限'}~${until || '不限'}` : ''}`, { prefixes: prefixesRaw || '全部', ...search });
      return { ...filtered, search: { degraded: search.degraded, note: search.note, vectorHits: search.vectorHits, keywordHits: search.keywordHits } };
    }
    case '/api/filters': {
      // T2.3：过滤维度（文档类型分布 + 内容变更时间范围）——给界面填下拉与时间选择器
      return store.filterFacets();
    }
    case '/api/vector-status': {
      // V22：向量运行时状态（原生模块/ABI/集合规模）——如实展示，不假装可用
      return vectorStatus(store);
    }
    case '/api/near-duplicates': {
      // V22：近似重复族（向量层面"差一行"的同一份内容）
      const limit = Math.min(200, Math.max(1, Number(searchParams.get('limit') ?? body.limit ?? 50) || 50));
      return { groups: store.nearGroups(limit) };
    }
    case '/api/reindex-vector': {
      // V22：全量重建向量索引 + 近似重复检测（缺省全库；也可只对指定文档）
      if (method !== 'POST') throw new FamilyError('reindex-vector 只支持 POST', 405, 'method_not_allowed');
      const raw = body.docPaths ?? body.doc_paths;
      const docPaths = Array.isArray(raw) ? raw.filter((v: unknown): v is string => typeof v === 'string') : [];
      const result = await enrich(store, {
        sources: active.map(s => ({ root: s.type === 'file' ? path.dirname(s.root) : s.root, prefix: s.prefix })),
        changed: docPaths,
        vector: { index: getVectorIndex(store), embed: embedText, docPaths },
        persist: true,
      });
      await store.recordOp('config', `向量索引重建：${result.vector.indexed} 条向量 / 近似重复 ${result.vector.nearGroups} 组${result.vector.reason ? `（${result.vector.reason}）` : ''}`);
      return result.vector;
    }
    case '/api/timeline': {
      // docPath 可选：缺省 → 全库全局变更流
      const docPath = (searchParams.get('docPath') ?? (typeof body.docPath === 'string' ? body.docPath : '')).trim();
      return docPath ? store.timelineOfDoc(docPath) : store.timelineAll(200);
    }
    case '/api/timeline-page': {
      // 全局变更流滚动分页（V19）：历史全在库，按 offset 补齐
      const offset = Math.max(0, Number(searchParams.get('offset') ?? body.offset ?? 0) || 0);
      const limit = Math.min(200, Math.max(1, Number(searchParams.get('limit') ?? body.limit ?? 50) || 50));
      const docPath = (searchParams.get('docPath') ?? (typeof body.docPath === 'string' ? body.docPath : '')).trim() || undefined;
      return store.timelinePage(offset, limit, docPath);
    }
    case '/api/docs': {
      return store.docsList();
    }
    case '/api/duplicates': {
      // V20：重复内容分组（同一内容实体出现在 ≥2 个文档——跨目录同一份东西）
      const limit = Math.min(500, Math.max(1, Number(searchParams.get('limit') ?? body.limit ?? 50) || 50));
      return store.duplicateGroups(limit);
    }
    case '/api/copies': {
      // V20：某文档参与的副本（同一内容实体的其它文档 + 分片位置）
      const docPath = requireParam(searchParams, 'docPath', body);
      return store.copiesOfDoc(docPath);
    }
    case '/api/git-history': {
      // V21：git 版本历史（独立轨道——不是墨库变更史）
      const docPath = requireParam(searchParams, 'docPath', body);
      return gitHistoryOfDoc(store, docPath);
    }
    case '/api/managed-dirs': {
      // V21：受管目录清单（只有这些目录才由墨库 git init + 版本提交；外部目录一律只读）
      if (method === 'POST') {
        const raw = body.dirs ?? body.managedDirs;
        const list = Array.isArray(raw) ? raw.filter((v: unknown): v is string => typeof v === 'string') : [];
        await store.setManagedDirs(list);
        await store.recordOp('config', `受管目录更新：${list.length ? list.join('、') : '（清空）'}`);
        return { managedDirs: store.managedDirs() };
      }
      return { managedDirs: store.managedDirs() };
    }
    case '/api/managed-repo/status': {
      // V21：受管目录的 git 状态（是否建仓、是否有未提交变更、最近提交）
      const dirs = store.managedDirs();
      const dir = (searchParams.get('dir') ?? (typeof body.dir === 'string' ? body.dir : '')).trim();
      if (!dir) {
        const repos = [];
        for (const d of dirs) repos.push(await repoStatus(d, dirs));
        return { managedDirs: dirs, repos };
      }
      return repoStatus(dir, dirs);
    }
    case '/api/managed-repo/commit': {
      // V21 提交时机定案②：用户手动打标提交
      if (method !== 'POST') throw new FamilyError('managed-repo/commit 只支持 POST', 405, 'method_not_allowed');
      const dirs = store.managedDirs();
      const dir = (searchParams.get('dir') ?? (typeof body.dir === 'string' ? body.dir : '')).trim();
      if (!dir) throw new FamilyError('dir 必填', 400, 'bad_request');
      if (!isManagedDir(dir, dirs)) throw new FamilyError('该目录不是受管目录——墨库不写入外部目录', 403, 'not_managed');
      await ensureRepo(dir);
      const message = typeof body.message === 'string' && body.message.trim() ? body.message.trim() : '墨库入库：手动打标版本';
      const result = await commitBatch(dir, message);
      await store.recordOp('config', `版本提交：${dir} → ${result.ok ? (result.sha ? result.sha.slice(0, 7) : '无变更') : '失败'}${result.reason ? `（${result.reason}）` : ''}`);
      return result;
    }
    case '/api/graph': {
      const docPath = requireParam(searchParams, 'docPath', body);
      const rawHops = Number(searchParams.get('hops') ?? body.hops ?? 2);
      const hops: 1 | 2 = rawHops === 1 ? 1 : 2;
      return graphQuery(store, `doc:${docPath}`, hops);
    }
    case '/api/graph-all': {
      return graphAll(store);
    }
    case '/api/graph-stats': {
      return store.graphStats();
    }
    case '/api/doc-chunks': {
      return store.chunksOfDoc(requireParam(searchParams, 'docPath', body));
    }
    case '/api/projects': {
      return projectsOf(store);
    }
    case '/api/tree': {
      return treeOf(store, sources);
    }
    case '/api/ops': {
      const limit = Math.min(200, Math.max(1, Number(searchParams.get('limit') ?? body.limit ?? 50) || 50));
      return store.listOps(limit);
    }
    case '/api/source-reset': {
      if (method !== 'POST') throw new FamilyError('source-reset 只支持 POST', 405, 'method_not_allowed');
      // prefix='' 合法（默认源）——只拒绝未传
      const rawPrefix = searchParams.get('prefix') ?? (typeof body.prefix === 'string' ? body.prefix : null);
      if (rawPrefix === null) throw new FamilyError('prefix 必传', 400, 'invalid_request');
      return resetSourceData(store, sources, rawPrefix.trim());
    }
    case '/api/reindex': {
      if (method !== 'POST') throw new FamilyError('reindex 只支持 POST', 405, 'method_not_allowed');
      const results = await zgIndexAll(zgSourcesOf(active));
      const output = results.map(r => `${r.source}: ${r.ok ? 'ok' : `失败 ${r.error ?? ''}`}`);
      return { output };
    }
    case '/api/stats': {
      return store.stats();
    }
    case '/api/mcp-stats': {
      // MCP 的 kb_stats 要 kb + graph 两份概览；独立端点避免改动 /api/stats 既有契约。
      return { kb: store.stats(), graph: store.graphStats() };
    }
    case '/api/memo-search': {
      const keyword = requireParam(searchParams, 'q', body);
      const rawLimit = Number(searchParams.get('limit') ?? body.limit ?? 10);
      const topk = Number.isInteger(rawLimit) && rawLimit > 0 ? Math.min(rawLimit, 50) : 10;
      return memoSearch(keyword, topk);
    }
    case '/api/open-doc': {
      if (method !== 'POST') throw new FamilyError('open-doc 只支持 POST', 405, 'method_not_allowed');
      const docPath = requireParam(searchParams, 'docPath', body);
      const source = sourceOfDoc(docPath, sources);
      if (!source) throw new FamilyError('文档不属于任何已配置扫描源', 400, 'invalid_request');
      const rel = source.prefix ? docPath.slice(source.prefix.length + 1) : docPath;
      const resolved = source.type === 'file'
        ? source.root
        : path.resolve(source.root, rel);
      if (!pathWithin(source.root, resolved)) {
        throw new FamilyError('路径越界（只允许扫描源内文件）', 400, 'invalid_request');
      }
      return openDocNative(resolved);
    }
    default:
      throw new FamilyError(`未知端点：${pathname}`, 404, 'not_found');
  }
}

export type { TimelineEvent };
